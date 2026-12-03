// dsh-auto-recall — 归档记忆检索（CJK 友好 BM25 + 置信度闸）
//
// 为什么自带一套：原实现是「空白切词 + 子串计数」，中文查询会退化成一个整词子串，
// 一次查询动辄命中一百多条、排序没有区分度。这里换成：
//   * 分词：拉丁词/数字整词 + 中文 unigram + bigram（bigram 是主要信号）
//   * 打分：BM25（k1=1.2, b=0.75）+ 字段权重（标题/标签 ×3，正文 ×1）
//   * 短语：查询原串在标题/正文出现时给一个小加成
// 纯函数、零依赖、不读盘，便于单测和以后替换（比如接向量检索时保留它做回退）。

const K1 = 1.2;
const B = 0.75;
const FIELD_WEIGHT = { title: 3, tags: 3, body: 1 };
const CJK_UNIGRAM_WEIGHT = 0.35;
const CJK_BIGRAM_WEIGHT = 1;
// 向量（可选）：余弦 0.30 以上按此系数折算成 BM25 分；纯语义命中至少 0.45
const VECTOR_WEIGHT = 12;
const VECTOR_FLOOR = 0.45;

// [DSH 本地补丁 v10 2026-12-03] 「到底有没有匹配」的判别信号是余弦，不是 BM25 分。
// 实测 372 条真实归档 × 16 条 query：真命中 top-cos 0.58~0.70，无匹配噪声 0.28~0.53；
// 分数两边完全重叠（真 120~155 / 噪 112~130），拿分数当闸只会误伤。阈值样本还小，
// 可用环境变量 DSH_MEMORY_MIN_COS 覆盖。低置信时调用方应如实说「没找到」，别硬凑列表。
const MIN_MATCH_COS = 0.55;

// 把 query 拆成「概念词」：拉丁词整词、CJK 相邻二字组、混合段（如 B站）整段。
// 只撞上其中 1 个通用词（代码 / 做法 / 明天）不算强信号，撞上 2 个或拉丁词才算。
export function queryConcepts(query) {
  const out = new Set();
  const segs = String(query).split(/[\s,，、;；/|()（）\[\]{}<>"'`~!@#$%^&*+=?？!！:：.。]+/);
  for (const seg of segs) {
    if (!seg) continue;
    const low = seg.toLowerCase();
    const hasCjk = /[\u4e00-\u9fff]/.test(low);
    const hasLatin = /[a-z0-9]/.test(low);
    if (!hasCjk) { if (hasLatin && low.length >= 2) out.add(low); continue; }
    if (hasLatin) out.add(low);
    const chars = [...low].filter((c) => /[\u4e00-\u9fff]/.test(c));
    for (let i = 0; i + 1 < chars.length; i++) out.add(chars[i] + chars[i + 1]);
    if (chars.length === 1) out.add(chars[0]);
  }
  return out;
}

// 命中词里有没有「强信号」：整串短语、拉丁概念词，或 ≥2 个查询概念词命中。
export function hasStrongTermHit(hit, concepts) {
  if (!hit) return { strong: 0, latinHit: false, exactPhrase: false };
  const matched = new Set((Array.isArray(hit.matched) ? hit.matched : []).map((t) => String(t).toLowerCase()));
  let strong = 0;
  let latinHit = false;
  for (const c of concepts || []) {
    if (!matched.has(c)) continue;
    strong += 1;
    if (/[a-z0-9]/.test(c)) latinHit = true;
  }
  return { strong, latinHit, exactPhrase: !!hit.exactPhrase };
}

// 判断 hits（已排序）是否算「找到相关记忆」。
// 判定（任一成立即算找到）：整串短语命中；拉丁概念词命中；≥2 个查询概念词命中；余弦 ≥ 阈值。
// 只撞上 1 个词（做法 / 计划 / 方法）不算——实测 8 条无匹配 query 顶一条余弦 0.22~0.47，
// 且只命中 1 个概念词；真实 query 要么有拉丁词、要么至少 2 个概念词、要么余弦 ≥0.55。
// 返回 { weak, reason, cos, minCos, strong }；weak=true 表示只找到噪声级重合。
export function assessMatchConfidence(hits, opts = {}) {
  const top = hits && hits[0];
  if (!top) return { weak: true, reason: 'empty', cos: 0, strong: 0 };
  const envCos = Number.parseFloat(process.env.DSH_MEMORY_MIN_COS || '');
  const minCos = Number.isFinite(opts.minCos)
    ? opts.minCos
    : (Number.isFinite(envCos) ? envCos : MIN_MATCH_COS);
  const cos = Number.isFinite(top.cos) ? top.cos : 0;
  const concepts = opts.concepts || queryConcepts(opts.query || '');
  const { strong, latinHit, exactPhrase } = hasStrongTermHit(top, concepts);
  if (exactPhrase || latinHit) return { weak: false, reason: 'keyword', cos, minCos, strong };
  if (strong >= 2) return { weak: false, reason: 'keyword', cos, minCos, strong };
  if (cos >= minCos) return { weak: false, reason: 'semantic', cos, minCos, strong };
  return { weak: true, reason: 'low-confidence', cos, minCos, strong };
}

// [DSH 本地补丁 v3] 三因子排序参数（Generative Agents / MemoRizz 做法，2026-11-16 调研）：
//   recency = 0.995 ^ 距上次「被检索」的小时数（lastAccessAt，缺失时退回 created）；
//   三项各自 min-max 归一化后按权重加权，默认 1:0.35:0.25（相关性主导），只重排不过滤。
//   被 factKey 取代的旧条目（status=superseded）整体 ×0.3 降权，但仍可被检索到。
export const DECAY = {
  rate: 0.995,
  // [DSH 本地补丁 v3.1] 实测 1:1:1 会让「10 天前的高相关旧笔记」输给「1 天前的弱相关新笔记」
  // （真实库正文首 60 字当查询 top1 从 99.5% 掉到 93.6%）。相关性必须主导、新旧/重要度只做
  // 次级加权，故默认 1 : 0.35 : 0.25：只要相关度有明显差距，精确命中不会被陈旧度翻盘；
  // 同等相关时仍是新笔记/高重要度优先（temp\decay-probe2.mjs 实测 99.5% + tie/importance 均通过）。
  weights: { relevance: 1, recency: 0.35, importance: 0.25 },
  supersededPenalty: 0.3,
};

function minMax(values) {
  if (!values.length) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) { if (v < min) min = v; if (v > max) max = v; }
  const span = max - min;
  return values.map((v) => (span > 0 ? (v - min) / span : (v > 0 ? 1 : 0)));
}

// 输入已按相关度初排的 hits，返回按三因子加权重排后的新数组（就地改 h.score）。
export function applyDecay(hits, opts = {}) {
  if (!hits || !hits.length) return hits || [];
  if (opts.decay === false) {
    // 关闭衰减时仍要按相关度排好序（调用方不再单独排序）
    hits.sort((a, b) => b.score - a.score || String(b.note.created || '').localeCompare(String(a.note.created || '')));
    return hits;
  }
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const w = { ...DECAY.weights, ...(opts.weights || {}) };
  const rel = hits.map((h) => (Number.isFinite(h.score) ? h.score : 0));
  const rec = hits.map((h) => {
    const t = Date.parse(h.note.lastAccessAt || h.note.created || '');
    if (!Number.isFinite(t)) return 0;
    return Math.pow(DECAY.rate, Math.max(0, now - t) / 3600000);
  });
  const imp = hits.map((h) => (typeof h.note.importance === 'number' ? h.note.importance : 2) / 5);
  const relN = minMax(rel);
  // recency / importance 本身已在 0~1（0.995^小时；importance/5），不再 min-max：
  // 对候选集做强归一化会把「10 天没被检索」放大成和相关性一样的区分度，
  // 实测真实库 top1 从 99.5% 掉到 79.7%（temp\decay-probe.mjs 对比），故只归一化相关度。
  const out = hits.map((h, i) => {
    let v = w.relevance * relN[i] + w.recency * rec[i] + w.importance * imp[i];
    // 记下惩罚前的加权分：被取代的旧条虽然降权，但若本身就是强命中，
    // 调用方应让它带着「⚠已被取代」标记露脸，而不是被 25% 阈值整个吞掉。
    h.relScore = v;
    if (h.note.status === 'superseded') v *= DECAY.supersededPenalty;
    h.decay = { relevance: relN[i], recency: rec[i], importance: imp[i] };
    h.score = Math.round(v * 10000) / 100;
    return h;
  });
  out.sort((a, b) => b.score - a.score || String(b.note.created || '').localeCompare(String(a.note.created || '')));
  return out;
}

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const WORD_RE = /[a-z0-9][a-z0-9_.\/+-]*/g;

// 全角字母/数字/标点折半角（用户中文输入法下常打出 ＡＩ、（）这类字符），逐字符 1:1 不改变长度
function foldWidth(text) {
  const s = String(text || '');
  if (!/[\uff01-\uff5e\u3000]/.test(s)) return s;
  return s.replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');
}

// 文本 → 词项数组（保留重复，调用方决定怎么计数）
export function tokenize(text) {
  const s = foldWidth(text).toLowerCase();
  const out = [];
  for (const m of s.matchAll(WORD_RE)) out.push(m[0]);
  const runs = s.match(CJK_RE) || [];
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) out.push(run[i]);
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

// 文本 → Map<term, weight>；中文 unigram 降权，避免单字噪声压过 bigram
function termWeights(text) {
  const map = new Map();
  const s = foldWidth(text).toLowerCase();
  for (const m of s.matchAll(WORD_RE)) {
    map.set(m[0], (map.get(m[0]) || 0) + 1);
  }
  for (const run of s.match(CJK_RE) || []) {
    for (let i = 0; i < run.length; i++) {
      const t = run[i];
      map.set(t, (map.get(t) || 0) + CJK_UNIGRAM_WEIGHT);
    }
    for (let i = 0; i + 1 < run.length; i++) {
      const t = run.slice(i, i + 2);
      map.set(t, (map.get(t) || 0) + CJK_BIGRAM_WEIGHT);
    }
  }
  return map;
}

// 一条记忆的加权词频（标题/标签分别 ×3，正文 ×1）
export function docTerms(note, bodyText) {
  const out = new Map();
  const add = (map, weight) => {
    for (const [term, tf] of map) out.set(term, (out.get(term) || 0) + tf * weight);
  };
  add(termWeights(note && note.title), FIELD_WEIGHT.title);
  add(termWeights((note && note.tags || []).join(' ')), FIELD_WEIGHT.tags);
  add(termWeights(bodyText), FIELD_WEIGHT.body);
  return out;
}

function docLength(terms) {
  let n = 0;
  for (const tf of terms.values()) n += tf;
  return n;
}

// 查询词项：去重后保留权重（正文/标题共享同一份查询权重）
export function queryTerms(query) {
  const map = termWeights(query);
  const out = [];
  for (const [term, weight] of map) {
    // 单字 term 只保留权重上限，避免查询里同字重复被放太大
    out.push({ term, weight: Math.min(weight, 2) });
  }
  return out;
}

// notes: [{id,title,tags,created,updated}]；bodies: Map<id, body>
// opts: { synonyms?: Map<term, string[]>, vectors?: Map<id, cosine>, now?: number }
// 返回按相关度降序的 [{note, score, snippet, matched}]
// [DSH 本地补丁] 语义近邻提权：把余弦最高的前 N 条（默认 5）提到最前，其它保持原序。
// 只提「词面零命中、纯靠语义捞上来」的更保险：fromKw 不参与（由调用方传入的 hits 里 score<=0 判定）。
// 关掉：DSH_MEMORY_VECPROMOTE=off；改成加性提权：=boost（score +15）。
function promoteByVec(ordered, allHits, opts = {}) {
  const mode = opts.vecPromote || process.env.DSH_MEMORY_VECPROMOTE || 'front5';
  if (mode === 'off' || !Array.isArray(ordered) || ordered.length < 2) return ordered;
  const sem = allHits
    .filter((h) => h.cos >= VECTOR_FLOOR && h.note && h.note.id)
    .sort((a, b) => b.cos - a.cos)
    .slice(0, 5);
  if (!sem.length) return ordered;
  if (mode === 'boost') {
    const set = new Set(sem.map((h) => h.note.id));
    for (const h of ordered) if (set.has(h.note.id)) h.score = Math.min(100, h.score + 15);
    return ordered.sort((a, b) => b.score - a.score);
  }
  const byId = new Map(ordered.map((h) => [h.note.id, h]));
  let head = sem.map((h) => byId.get(h.note.id)).filter(Boolean);
  if (head.length < 2) return ordered;
  // 整串精确命中的那条不许被挤下去（用户搜的就是它，语义近邻只是补充）
  const keepIdx = ordered.findIndex((h) => h.exactPhrase && h.score > 0);
  let keep = null;
  if (keepIdx >= 0 && keepIdx < 5) {
    keep = ordered[keepIdx];
    head = head.filter((h) => h.note.id !== keep.note.id);
  }
  // [DSH 本地补丁 v9.1 2026-11-17] 词面第一名保位：长尾关键词只在某条笔记里有词面命中
  // （但整串没出现、exactPhrase=false），此前会被纯语义近邻挤到后面（反例实测 s1,s2,kw）。
  // 只在第一名确实有词面得分（score>0）时生效；纯改述查询（全 score<=0、全靠余弦）不受影响。
  const first = ordered[0];
  let kwTop = null;
  if (first && first.score > 0 && first !== keep && !head.some((h) => h.note.id === first.note.id)) {
    // 只有词面强度明显压过语义头名时才保位（长尾关键词：语义条目词面 0 分）；
    // 多主题都有词面命中时 relScore 接近，让 v9 的语义提权继续生效，避免把本该第 1 的语义近邻压回第 2。
    const semTop = head[0] && Number.isFinite(head[0].relScore) ? head[0].relScore : 0;
    if (semTop <= 0 || (Number.isFinite(first.relScore) ? first.relScore : 0) >= semTop * 1.5) kwTop = first;
  }
  const headSet = new Set([
    ...head.map((h) => h.note.id),
    ...(keep ? [keep.note.id] : []),
    ...(kwTop ? [kwTop.note.id] : []),
  ]);
  const rest = ordered.filter((h) => !headSet.has(h.note.id));
  const front = [keep, kwTop].filter(Boolean);
  return [...front, ...head, ...rest];}

export function rankNotes(notes, bodies, query, limit = 8, opts = {}) {
  const baseTerms = queryTerms(query);
  const vectors = opts.vectors instanceof Map ? opts.vectors : null;
  if ((!baseTerms.length && !vectors) || !notes.length) return [];
  const docs = notes.map((note) => {
    const body = bodies instanceof Map ? (bodies.get(note.id) || '') : '';
    const terms = docTerms(note, body);
    return { note, body, terms, len: docLength(terms) };
  });
  const N = docs.length;
  let totalLen = 0;
  for (const d of docs) totalLen += d.len;
  const avgdl = totalLen / N || 1;

  const vocab = new Set();
  for (const d of docs) for (const t of d.terms.keys()) vocab.add(t);

  // [DSH 本地补丁] 查询扩展，补「同义词」「错别字」两类语义召回缺口：
  //   ① synonyms.json 里的同义词组，每个替代词给 0.6 权重；
  //   ② 中文词不在词表时，找同长度、只差一个字的词表词，给 0.5 权重（打字/同音错字）。
  const wmap = new Map();
  for (const { term, weight } of baseTerms) wmap.set(term, Math.max(wmap.get(term) || 0, weight));
  const syn = opts.synonyms instanceof Map ? opts.synonyms : null;
  if (syn) {
    for (const term of [...wmap.keys()]) {
      const list = syn.get(term);
      if (!Array.isArray(list)) continue;
      let added = 0;
      for (const alt of list) {
        for (const t of new Set(tokenize(alt))) {
          if (wmap.has(t) || added >= 6) continue;
          wmap.set(t, 0.6);
          added++;
        }
      }
    }
  }
  const CJK_TERM = /^[\u3400-\u4fff\u4e00-\u9fff]{2,}$/;
  for (const term of [...wmap.keys()]) {
    if (wmap.size >= 24) break;
    if (vocab.has(term) || !CJK_TERM.test(term)) continue;
    for (const v of vocab) {
      if (v.length !== term.length || !CJK_TERM.test(v)) continue;
      let diff = 0;
      for (let i = 0; i < v.length; i++) if (v[i] !== term[i]) diff++;
      if (diff === 1) { wmap.set(v, 0.5); break; }
    }
  }
  const qTerms = [...wmap.entries()].map(([term, weight]) => ({ term, weight }));

  const df = new Map();
  for (const { term } of qTerms) {
    let count = 0;
    for (const d of docs) if ((d.terms.get(term) || 0) > 0) count++;
    df.set(term, count);
  }

  const qLower = foldWidth(query).toLowerCase();
  // [DSH 本地补丁 v10] 查询里是否含有「有结构的词」（多字词）；单字查询不做单字降权。
  const queryHasStrongTerm = baseTerms.some((t) => String(t.term).length > 1);
  const nowMs = typeof opts.now === 'number' ? opts.now : Date.now();
  const hits = [];
  for (const d of docs) {
    let score = 0;
    const matched = [];
    for (const { term, weight } of qTerms) {
      const tf = d.terms.get(term) || 0;
      if (tf <= 0) continue;
      const n = df.get(term) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      // BM25：tf 已带字段权重，长度归一化用加权长度
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (d.len / avgdl)))) * weight;
      matched.push(term);
    }
    const cos = vectors ? (vectors.get(d.note.id) || 0) : 0;
    if (score <= 0 && cos < VECTOR_FLOOR) continue;
    // 短语加成：整串出现在标题/正文，说明命中的不是零散字
    let exactPhrase = false;
    if (qLower.length >= 2) {
      const title = foldWidth(d.note.title).toLowerCase();
      if (title.includes(qLower)) { score += 2.5; exactPhrase = true; }
      else if (foldWidth(d.body).toLowerCase().includes(qLower)) { score += 1.2; exactPhrase = true; }
    }
    // [DSH 本地补丁 v10] 只靠 CJK 单字命中、且不是整串短语 → 大幅降权（×0.25）。
    // 原因：查询给出的是有结构的词，文档只撞上一个字（小/儿/园），属于单字 BM25 噪声；
    // 实测「小葱 幼儿园」正是靠 小/儿/园 把无关笔记顶上来的。降权而非删除，语义余弦仍可救回。
    if (score > 0 && !exactPhrase && queryHasStrongTerm && matched.length > 0 && matched.every((t) => String(t).length === 1)) {
      score *= 0.25;
    }
    // 时效加成：同样相关时新记忆略优（今天约 +12%，一年前约 +3%）
    const created = Date.parse(d.note.created || '');
    if (Number.isFinite(created)) {
      const days = Math.max(0, (nowMs - created) / 86400000);
      score *= 1 + 0.12 / (1 + days / 120);
    }

    hits.push({ note: d.note, score, cos, exactPhrase, snippet: snippetOf(d.body, matched), matched });
  }
  // [DSH 本地补丁] 两路召回 + RRF 融合（工程上的常见做法）：
  //   ① 关键词路：BM25（含同义词/错字扩展、短语加成、时效加成）；
  //   ② 语义路：余弦相似度 ≥ VECTOR_FLOOR，只保留距最佳 0.12 以内的候选（压噪声）。
  // 两路各自排序，按 1/(60+rank) 相加（Reciprocal Rank Fusion），再归一化成 0~100 展示。
  // 之前那版是「单路加权相加」：BM25 量纲无上界（几十），余弦加成（≤5）被淹没，语义等于白做。
  if (vectors && opts.fusion === 'rrf') {
    const K = 60;
    const semWeight = typeof opts.semWeight === 'number' ? opts.semWeight : 1.0;
    const semTopK = typeof opts.semTopK === 'number' ? Math.max(1, Math.min(60, opts.semTopK)) : 20;
    const kw = hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score);
    const sem = hits.filter((h) => h.cos >= VECTOR_FLOOR).sort((a, b) => b.cos - a.cos);
    const semTop = sem.length ? sem[0].cos : 0;
    const semKept = sem.filter((h) => h.cos >= semTop - 0.08).slice(0, semTopK);
    // 线性加权（Weaviate hybrid alpha 的等价做法）：先各自归一化到 0~1 再插值。
    // 向量侧用余弦归一，关键词侧用本查询最高分归一；alpha 越大越信语义。
    if (opts.fusion !== 'rrf') {
      const alpha = typeof opts.alpha === 'number' ? Math.max(0, Math.min(1, opts.alpha)) : 0.35;
      let maxKw = 0;
      let maxCos = 0;
      for (const h of hits) { if (h.score > maxKw) maxKw = h.score; if (h.cos > maxCos) maxCos = h.cos; }
      const out = [];
      for (const h of hits) {
        const kwN = maxKw > 0 ? h.score / maxKw : 0;
        const cosN = maxCos > 0 ? h.cos / maxCos : 0;
        if (h.score <= 0 && h.cos < VECTOR_FLOOR) continue;
        h.score = Math.round(((1 - alpha) * kwN + alpha * cosN) * 10000) / 100;
        h.semantic = h.cos >= VECTOR_FLOOR && h.score > 0 && kwN < cosN;
        if (h.score <= 0 && h.cos >= VECTOR_FLOOR) h.matched = ['≈语义'];
        out.push(h);
      }
      return applyDecay(out, opts).slice(0, Math.max(1, limit));
    }
    const merged = new Map();
    // 语义路权重 1.4：bge-small 对中文长笔记的余弦分布很挤（相关 0.5~0.62、无关 0.43~0.46），
    // 等权时语义路只能和关键词路打平，而关键词路对中文短句误判多 —— 所以让语义略占优。
    const put = (h, i, fromKw, fromSem, w = 1) => {
      const m = merged.get(h.note.id) || { hit: h, rrf: 0, fromKw: false, fromSem: false };
      m.rrf += w / (K + i + 1);
      if (fromKw && !m.fromKw) m.hit = h;
      m.fromKw = m.fromKw || fromKw;
      m.fromSem = m.fromSem || fromSem;
      merged.set(h.note.id, m);
    };
    const take = Math.max(20, Math.max(1, limit) * 4);
    kw.slice(0, take).forEach((h, i) => put(h, i, true, false));
    semKept.slice(0, take).forEach((h, i) => put(h, i, false, true, semWeight));
    const list = [...merged.values()].sort((a, b) => b.rrf - a.rrf);
    const top = list.length ? list[0].rrf : 1;
    const ranked = list.map((m) => {
      const h = m.hit;
      h.score = Math.round((m.rrf / top) * 10000) / 100;
      h.semantic = m.fromSem;
      if (m.fromSem && !m.fromKw) h.matched = ['≈语义'];
      return h;
    });
    // [DSH 本地补丁] 语义近邻提权（2026-11-17 实测）：
    // 向量路的前几名经常被关键词路挤到 5 名外 —— 它们命中同义/改述的问法，词面一个都不重合，
    // BM25 给 0 分，纯靠余弦才捞起来。实测 50 条 held-out 里有 3 条这类被挤掉；
    // 把向量 top5 提到最前：hit@5 0.82 → 0.88、MRR 0.69 → 0.80。
    return promoteByVec(applyDecay(ranked, opts), hits, opts).slice(0, Math.max(1, limit));
  }
  return promoteByVec(applyDecay(hits, opts), hits, opts).slice(0, Math.max(1, limit));
}

// 片段：围绕最早命中的词项取 ±70 字符，多命中时取覆盖最靠前的窗口
export function snippetOf(bodyText, matched, span = 70) {
  const flat = String(bodyText || '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const lower = foldWidth(flat).toLowerCase();
  let at = -1;
  for (const term of matched) {
    const i = lower.indexOf(term);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return flat.slice(0, 160) + (flat.length > 160 ? '…' : '');
  const start = Math.max(0, at - span);
  const end = Math.min(flat.length, at + span);
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

// 近似重复：标题 Jaccard 或 正文 Jaccard（bigram+latin 词集合）
function setOf(text) {
  return new Set(tokenize(text));
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const small = a.size <= b.size ? a : b;
  const big = a.size <= b.size ? b : a;
  for (const t of small) if (big.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

// 给 memory_write 用：找最像的旧记忆，返回 [] 或 [{id,title,titleSim,contentSim}]
export function duplicateCandidates(notes, bodies, title, content, max = 2) {
  const tSet = setOf(title);
  const cSet = setOf(content);
  const out = [];
  for (const note of notes) {
    const body = bodies instanceof Map ? (bodies.get(note.id) || '') : '';
    const titleSim = jaccard(tSet, setOf(note.title));
    const contentSim = jaccard(cSet, setOf(note.title + '\n' + body));
    if (titleSim >= 0.6 || contentSim >= 0.55) {
      out.push({ id: note.id, title: note.title, titleSim, contentSim });
    }
  }
  out.sort((a, b) => Math.max(b.titleSim, b.contentSim) - Math.max(a.titleSim, a.contentSim));
  return out.slice(0, max);
}
