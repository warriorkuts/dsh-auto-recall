// 会话原文检索桥：把 G:\dsh-home\memory\archive.db（由 tools/session-archive.mjs 建）接进 memory_search。
// 设计要点：
//   - 只读打开，库不存在/损坏一律安静降级，绝不影响原有的笔记检索。
//   - 输出压到最多 limit 条、每条 160 字，避免一条检索吃掉几千 token。
//   - 纯本地 FTS5，不调任何模型、不花钱。
//   - 分词口径必须和 tools/session-archive.mjs 的 tokens() 完全一致（中文两字滑窗），
//     否则索引和查询对不上，查两字词会永远空结果。
//   - 命中后会顺带把同一轮/相邻轮的原话带上：一句话常常是「问 + 答」两半，
//     只给命中那一半，模型经常答不全。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { /* Node < 22.5 没有内置 sqlite */ }

const HOME = process.env.DSH_HOME || 'G:\\dsh-home';
// [DSH 本地补丁 v14 2026-12-07] 允许显式指定库路径：单测要在临时 home 里造一个只有几条
// 记录的迷你 archive.db 验证渲染，不能拿真库当夹具（真库 21MB 且随时被后台增量重建）。
const DB_PATH = () => process.env.DSH_MEMORY_ARCHIVE_DB || path.join(HOME, 'memory', 'archive.db');

let dbCache = null;   // { db, mtimeMs }
let lastFail = 0;
let lastRefreshCheck = 0;
let dfCache = null;
let dfCacheKey = '';

// 会话库里一旦出现比 archive.db 更新的文件，就说明有新的对话没入库。
// 这里不挂定时任务：检索时顺带看一眼（最多每 10 分钟一次），过期就后台起一个增量重建，
// 子进程 detached + stdio ignore，失败也不影响任何东西。
const SESSIONS_ROOT = () => path.join(HOME, 'sessions');
// 增量重建实测 0.3~0.5 秒（699 个文件里只解变过的那几个），所以不用等太久：
// 库超过 30 分钟就允许后台补一次，检查本身 10 分钟最多一次 → 最差情况落后约 40 分钟。
const REFRESH_STALE_MS = 30 * 60 * 1000;
const DB_BUSY_MS = 60 * 1000;

function newestSessionMtime(dir, depth = 0) {
  let newest = 0;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth < 3) newest = Math.max(newest, newestSessionMtime(p, depth + 1));
    } else if (e.name.endsWith('.zstd')) {
      try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch { /* ignore */ }
    }
  }
  return newest;
}

function maybeRefresh() {
  if (process.env.DSH_MEMORY_ARCHIVE_AUTOREFRESH === '0') return;
  const now = Date.now();
  if (now - lastRefreshCheck < 10 * 60 * 1000) return;
  lastRefreshCheck = now;
  try {
    const dbStat = fs.statSync(DB_PATH());
    if (now - dbStat.mtimeMs < REFRESH_STALE_MS) return;
    const newest = newestSessionMtime(SESSIONS_ROOT());
    if (!newest || newest <= dbStat.mtimeMs + 60 * 1000) return;
    const script = path.join(HOME, 'tools', 'session-archive.mjs');
    if (!fs.existsSync(script)) return;
    const child = spawn(process.execPath, [script, 'rebuild', '--incremental'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  } catch { /* 自愈失败就等下次 */ }
}

function openDb() {
  if (!DatabaseSync) return null;
  maybeRefresh();
  const p = DB_PATH();
  let st;
  try { st = fs.statSync(p); } catch { return null; }
  if (dbCache && dbCache.mtimeMs === st.mtimeMs) return dbCache.db;
  try {
    const db = new DatabaseSync(p, { readOnly: true });
    dbCache = { db, mtimeMs: st.mtimeMs };
    dfCache = null; dfCacheKey = '';
    return db;
  } catch {
    // 重建过程中文件被替换时会短暂打不开，60 秒内不再重试，避免每次都吃一次异常
    lastFail = Date.now();
    return null;
  }
}

export function archiveAvailable() {
  if (process.env.DSH_MEMORY_ARCHIVE === '0') return false;
  if (!DatabaseSync) return false;
  try { return fs.statSync(DB_PATH()).size > 0; } catch { return false; }
}

// [DSH 本地补丁 v15 2026-12-13] 给 ingest.js 的「启动补扫」用：
// 复用同一个只读连接与 30 分钟过期自动增量重建，避免另开一条读库路径又踩到陈旧数据。
// 库不存在 / Node 没有内置 sqlite / 正被重建替换时返回 null，调用方安静降级。
export function archiveDbReadOnly() {
  if (process.env.DSH_MEMORY_ARCHIVE === '0') return null;
  return openDb();
}

// 和 tools/session-archive.mjs 的 tokens() 逐字一致：英文/数字词 + 中文两字滑窗。
export function tokensFor(text) {
  const out = [];
  const s = String(text || '').toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_]{2,}/g)) out.push(m[0]);
  for (const r of s.match(/[\u3400-\u4fff\u4e00-\u9fff]+/g) || []) {
    if (r.length === 1) out.push(r);
    else for (let i = 0; i < r.length - 1; i++) out.push(r.slice(i, i + 2));
  }
  return out;
}

export function splitTerms(query) {
  return [...new Set(tokensFor(query))].slice(0, 32);
}

export function toFtsQuery(query) {
  const toks = splitTerms(query);
  if (!toks.length) return '';
  return toks.map((t) => '"' + t.replace(/"/g, '') + '"').join(' OR ');
}

// 问句和陈述句的词面经常对不上：用户问「我全名怎么写/多大」，档案里存的是
// 「我叫xxx，24」。两字滑窗在这类问句上几乎全是不相干的噪声（「全名你还」→全名/名你/你还…），
// 所以要按「概念 → 陈述句里常见的说法」补一轮召回。只补召回，不参与覆盖率打分，
// 免得把覆盖率的分母撑大反而压掉真正的命中。
// 只用通用说法，不写任何人的具体名字——否则等于对着题库过拟合。
const EXPAND = {
  全名: ['我叫', '姓名', '名字是', '本名', '怎么写'],
  名字: ['我叫', '姓名', '本名', '名字是'],
  叫什么: ['我叫', '名字是', '姓名'],
  年龄: ['今年', '岁', '出生', '多大'],
  多大: ['岁', '年龄', '今年'],
  生日: ['生日', '出生', '过生'],
  住: ['住在', '搬家', '地址'],
  工作: ['上班', '公司', '职业'],
  职业: ['上班', '公司', '工作'],
  喜欢: ['爱吃', '讨厌', '偏好', '最爱'],
  讨厌: ['不爱', '受不了'],
  家人: ['我爸', '我妈', '老公', '老婆', '孩子'],
  约定: ['说好', '答应', '欠你', '下次'],
  上次: ['之前', '上回', '那次'],
  // 同一件事的两种说法：问句用书面词、聊天里用大白话，词面完全不重叠
  下雨: ['雨天', '地面湿', '阴着'],
  雨: ['雨天', '地面湿'],
  晨练: ['拉伸', '锻炼', '跑步', '运动'],
  锻炼: ['拉伸', '跑步', '运动'],
  滑: ['湿', '打滑'],
  游泳: ['泳池', '下水', '池子'],
  接: ['接她', '接他', '接人'],
};

function expandTokens(q) {
  const out = [];
  for (const [k, list] of Object.entries(EXPAND)) {
    if (q.includes(k)) for (const w of list) out.push(...tokensFor(w));
  }
  return [...new Set(out)].slice(0, 16);
}

// 两字滑窗的副作用：「我去帮我生成」里会命中「我生」这种跨词噪声。
// 所以先用 FTS 的 OR 粗召回，再在 JS 里按「命中多少个不同的词 + 稀有词权重」重排。
// 词的文档频率（df）从同一个库现算，缓存在内存里，库一换（mtime 变）就清空。
function docFreqs(db, toks, key) {
  if (dfCache && dfCacheKey === key) return dfCache;
  const m = new Map();
  const stmt = db.prepare('SELECT count(*) AS n FROM ev_fts WHERE ev_fts MATCH ?');
  for (const t of toks) {
    try { m.set(t, stmt.get('"' + t.replace(/"/g, '') + '"').n || 0); } catch { m.set(t, 0); }
  }
  dfCache = m; dfCacheKey = key;
  return m;
}

function rerank(rows, toks, limit, extra = []) {
  if (!rows.length) return [];
  const TOTAL = 7000; // 只用于把 df 压成 0~1 的权重，不需要精确
  const df = dfCache || new Map();
  // main = 用户问题里的原词；extra = 概念扩展词（权重减半，只用于把「我叫X」这种陈述句捞上来）
  const score1 = (text, role) => {
    let hitSum = 0, covered = 0, occurrences = 0, extraHit = 0, maxIdf = 0;
    for (const t of toks) {
      const n = text.split(t).length - 1;
      if (n > 0) {
        const idf = Math.log(1 + TOTAL / Math.max(1, df.get(t) || 1)) / 10;
        hitSum += idf * Math.min(n, 3);
        covered++;
        occurrences += n;
        if (idf > maxIdf) maxIdf = idf;
      }
    }
    for (const t of extra) {
      const n = text.split(t).length - 1;
      if (n > 0) {
        const idf = Math.log(1 + TOTAL / Math.max(1, df.get(t) || 1)) / 10;
        hitSum += idf * Math.min(n, 2) * 0.5;
        extraHit++;
      }
    }
    const coverage = covered / toks.length;
    // 覆盖率高优先；同覆盖率下短文本（更聚焦）优先；人说的原话略加权
    let score = coverage * 100 + Math.min(covered, 6) * 2 + hitSum * 12 + Math.min(extraHit, 3) * 6;
    score += Math.min(3, occurrences / Math.max(1, text.length / 120));
    if (role === 'user' || role === 'self') score += 2;
    // 只靠扩展词命中的（原词一个都没中）压低，排在真正命中之后
    if (covered === 0) score -= 40;
    return { score, covered, extraHit, maxIdf };
  };
  // 按「轮」聚合：一问一答是一个整体，答案往往在回答里而问题词在提问里。
  const turns = new Map();
  for (const r of rows) {
    const k = r.sid + '#' + r.seq;
    // [DSH 本地补丁 v14] 顺手带上会话标题：指针光有 sid#seq 人能定位，但看不出「这是哪场对话」。
    if (!turns.has(k)) turns.set(k, { sid: r.sid, seq: r.seq, time: r.time, title: r.title || '', parts: [] });
    const t = turns.get(k);
    t.parts.push(r);
    if (r.time && (!t.time || r.time < t.time)) t.time = r.time;
  }
  const scored = [...turns.values()].map((t) => {
    const text = t.parts.map((p) => p.text).join('\n');
    const r = score1(text, t.parts.some((p) => p.role === 'user' || p.role === 'self') ? 'user' : '');
    return { t, score: r.score, covered: r.covered, extraHit: r.extraHit, maxIdf: r.maxIdf };
  });
  // 原词命中 ≥2 一定留；只中 1 个原词但还命中了扩展词（换了说法的同一件事）也留；
  // 单靠一个稀有原词（IDF 高，比如「游泳」）也留；避免「我/你/还」这类高频两字词把噪声顶上来。
  const kept = scored.filter((s) => s.covered >= 2 || (s.covered >= 1 && s.extraHit >= 1)
    || s.maxIdf >= 0.42 || (s.covered === 0 && s.extraHit >= 2));
  kept.sort((a, b) => b.score - a.score);
  // 返回展开后的消息行（先按轮序、轮内先用户后助手）
  const out = [];
  for (const s of kept.slice(0, limit)) {
    const parts = s.t.parts.slice().sort((a, b) => (a.role === 'user' ? -1 : 1) - (b.role === 'user' ? -1 : 1));
    out.push({ turn: true, sid: s.t.sid, seq: s.t.seq, time: s.t.time, title: s.t.title || '', parts });
  }
  return out;
}

// 命中一轮后：①把这一轮里没进候选的另半边补上（「用户说名字」常在回答里被复述）；
// ②把紧邻的前后一轮也带上——很多事实的上下文是「铺垫一句、下句才说清」。
function fillTurn(db, groups, until, neighbors = 1) {
  const stmt = db.prepare(`SELECT e.time, e.role, e.who, e.text, e.sid, e.seq
    FROM events e WHERE e.sid = ? AND e.seq = ? ${until ? 'AND e.time <= ?' : ''}
    ORDER BY e.role DESC`);
  const seen = new Set(groups.map((g) => g.sid + '#' + g.seq));
  const extra = [];
  for (const g of groups) {
    const have = new Set(g.parts.map((p) => p.role));
    let more = [];
    try { more = stmt.all(...(until ? [g.sid, g.seq, until] : [g.sid, g.seq])); } catch { more = []; }
    for (const m of more) if (!have.has(m.role)) { g.parts.push(m); have.add(m.role); }
    for (let d = 1; d <= neighbors; d++) {
      for (const seq of [g.seq - d, g.seq + d]) {
        const k = g.sid + '#' + seq;
        if (seen.has(k)) continue;
        seen.add(k);
        let around = [];
        try { around = stmt.all(...(until ? [g.sid, seq, until] : [g.sid, seq])); } catch { around = []; }
        if (around.length) extra.push({ sid: g.sid, seq, time: around[0].time, title: g.title || '', parts: around, neighbor: true });
      }
    }
  }
  return [...groups, ...extra];
}

/**
 * @param {string} query 用户原话/关键词
 * @param {{limit?:number, days?:number, role?:string, until?:number, expand?:boolean}} opts
 * @returns {{rows:Array, total:number}|null}
 */
export function searchArchive(query, opts = {}) {
  if (process.env.DSH_MEMORY_ARCHIVE === '0') return null;
  if (Date.now() - lastFail < DB_BUSY_MS) return null;
  const q = String(query || '').trim();
  if (!q) return null;
  const toks = splitTerms(q);
  if (!toks.length) return null;
  const extra = opts.noExpand ? [] : expandTokens(q);
  // 召回用「原词 + 概念扩展」的并集；打分只用原词，避免覆盖面被稀释
  const recall = [...new Set([...toks, ...extra])].slice(0, 48);
  const fts = recall.map((t) => '"' + t.replace(/"/g, '') + '"').join(' OR ');
  const db = openDb();
  if (!db) return null;
  const limit = Math.max(1, Math.min(opts.limit || 3, 8));
  const where = [];
  const params = [fts];
  if (opts.days) { where.push('e.time >= ?'); params.push(Date.now() - opts.days * 86400000); }
  // until：只让更早的消息可见（评测回放时严格不看未来）。生产调用不传。
  if (opts.until) { where.push('e.time <= ?'); params.push(opts.until); }
  if (opts.role) { where.push('e.role = ?'); params.push(opts.role); }
  const CAND = 400;
  try {
    docFreqs(db, recall, recall.join(","));
    let sql = `SELECT e.time, e.role, e.who, e.text, e.sid, e.seq, s.title
               FROM ev_fts f JOIN events e ON e.id = f.rowid JOIN sessions s ON s.sid = e.sid
               WHERE ev_fts MATCH ?`;
    if (where.length) sql += ' AND ' + where.join(' AND ');
    sql += ' ORDER BY rank LIMIT ?';
    const cand = db.prepare(sql).all(...params, CAND);
    let groups = rerank(cand, toks, limit, extra);
    if (opts.expand !== false) groups = fillTurn(db, groups, opts.until);
    return { groups, total: cand.length };
  } catch {
    // 查询语法问题（比如引号、运算符）不能把整个 memory_search 拖垮
    return null;
  }
}

/** 把命中结果渲染成紧凑文本；没有命中返回 null */
export function renderArchiveHits(query, opts = {}) {
  const res = searchArchive(query, opts);
  if (!res || !res.groups.length) return null;
  const lines = [];
  for (const g of res.groups) {
    const d = new Date(g.time);
    const p2 = (x) => String(x).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
    // [DSH 本地补丁 v14 2026-12-07] 每条原文末尾挂机器可读坐标 `（sid#seq）`：
    // 光看「某天谁说了什么」无法复核，也没法从记忆指回原话。sid 用全量（截断就定位不到行），
    // 每「轮」只挂一次（同轮的多行共享同一个 seq），控制增长在 +40 字符/轮左右。
    const ptr = g.sid ? `（${g.sid}#${g.seq}）` : '';
    let lastLine = -1;
    for (const r of g.parts) {
      const who = r.role === 'self' ? '我' : (r.who || (r.role === 'user' ? '对方' : r.role === 'assistant' ? '助手' : r.role));
      const body = String(r.text).replace(/\s+/g, ' ');
      const cut = body.length > 160 ? body.slice(0, 160) + '…' : body;
      lines.push(`· ${ts} ${who}：${cut}`);
      lastLine = lines.length - 1;
    }
    if (ptr && lastLine >= 0) lines[lastLine] += ptr;
  }
  return '会话原文（本地全量历史，按相关度取前 ' + res.groups.length + ' 轮）：\n' + lines.join('\n');
}
