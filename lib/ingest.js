/**
 * lib/ingest.js —— 会话自动摄取（v11）
 *
 * 解决的问题：dsh-auto-recall 原来只靠模型「自觉」调 memory_write，
 * 实际使用中经常聊了很久一句都没存。这个模块在客户端会话里旁听事件流，
 * 攒够一定量真实对话后，用便宜模型抽成候选事实，判重后写进 notes/。
 *
 * 设计原则（与 SurfCore memory-card 一致，但更保守）：
 *   1. 只旁听，不改会话；任何失败静默记日志，绝不抛给用户。
 *   2. 阈值触发，不是每轮触发：攒够 minUserTurns 条真实用户消息 / minChars 字，
 *      或空闲 idleMs 后触发一次。
 *   3. 只写高置信度、够重要的条目（confidence/importance 双门槛）。
 *   4. 写前判重：与已有记忆相似度 >= dupSkip 的直接跳过，避免同一件事反复归档。
 *   5. 隐私黑名单：命中即丢，不进模型、不进库。
 *   6. 与 memory_write 共用同一条串行写入队列（index.js 的 writeNoteInternal）。
 *
 * 配置：G:\dsh-home\maintenance\ingest-config.json（缺字段用下面的 DEFAULTS）
 * 日志：G:\dsh-home\maintenance\ingest.log（JSONL，一行一次运行）
 */

import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplicateCandidates } from './search.js';
import { archiveDbReadOnly } from './archive.js';

const HOME = process.env.DSH_HOME || 'G:\\dsh-home';
const CONFIG_PATH = join(HOME, 'maintenance', 'ingest-config.json');
const LOG_PATH = join(HOME, 'maintenance', 'ingest.log');

export const DEFAULTS = {
  enabled: true,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  /** 抽取调用的推理档位（opencode-go/deepseek-v4.1-flash 只支持 low/high/max，不支持 off） */
  reasoningEffort: 'low',
  /** 攒够多少条真实用户消息后触发 */
  minUserTurns: 3,
  /** 或攒够多少字符（用户文本 + 助手文本）后触发 */
  minChars: 1500,
  /** 或空闲多久后触发（毫秒） */
  idleMs: 15 * 60 * 1000,
  /** 低于这个置信度不写 */
  minConfidence: 0.8,
  /** 低于这个重要度不写 */
  minImportance: 3,
  /** 与已有记忆相似度 >= 此值视为重复，跳过（0.7 起：措辞变了的同一件事也能拦住） */
  dupSkip: 0.7,
  /** 单次最多写几条（防模型一次吐太多） */
  maxNotesPerRun: 5,
  /** 单次抽取调用超时（毫秒） */
  timeoutMs: 90000,
};

let cachedConfig = { at: 0, value: null };
function getConfig() {
  const now = Date.now();
  if (cachedConfig.value && now - cachedConfig.at < 30000) return cachedConfig.value;
  let cfg = { ...DEFAULTS };
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (raw && typeof raw === 'object') cfg = { ...cfg, ...raw };
  } catch { /* 没有配置文件或坏了 → 用默认值 */ }
  if (process.env.DSH_INGEST === 'off') cfg.enabled = false;
  cachedConfig = { at: now, value: cfg };
  return cfg;
}

function logLine(obj) {
  try { appendFileSync(LOG_PATH, JSON.stringify({ time: new Date().toISOString(), ...obj }) + '\n', 'utf8'); } catch { /* 日志写不了也不能影响主流程 */ }
}

// ---------- 抽取 prompt（与 maintenance/eval-ingest-extract.mjs 保持一致） ----------
export const EXTRACT_SYSTEM = `你是记忆抽取器，负责把一段对话里「值得跨会话长期记住」的事实抽成条目。

只抽这四类：
- preference：用户明确表达的偏好、口味、纠正、禁令（「以后别用 X」「我喜欢 Y」）
- decision：已经拍板的项目/技术决策（选了什么、为什么不要另一个）
- fact：长期有效的环境/项目事实（路径、端口、账号、机制、约定）
- lesson：踩过的坑与教训（做 X 会导致 Y）

不要抽：一次性任务进度、闲聊、问候、可从代码或文件轻易恢复的信息、临时数值、密码/token/住址等敏感信息。
判定标准一句话：未来会话不知道这条，会不会重新犯同样的错或重复问同样的问题？

硬规则（违反即视为错误抽取）：
1. 只输出对话结束时的最终状态。后文推翻了前文的，只写最后结论，绝不输出中间态或被撤回的内容。
2. 角色扮演、玩笑、夸张威胁、情绪化气话不算事实（例如「我妈妈会发现」这类表演性表达）。
3. 用户属性（语言、身份、作息）只能来自用户自己的明确陈述，不能从一次请求或助手的猜测反推。
4. 同一主题的多条合并成一条，不要拆成多条重复记录。
5. 只对某一具体任务有效的一次性细节（某个文件的条目数、某次数据明细），importance 不得超过 2，或干脆不抽。
6. 如果输入里附带「已有记忆（判重用）」清单：候选若与其中某条是同一事实（只是措辞不同），不要输出；若是对它的更新（数值或结论变了），照常输出并沿用它的 factKey；若只是同一主题的补充（不取代旧结论），不要沿用旧 factKey，用新的键或留空，避免把旧条覆盖掉。
7. title 是给未来检索和索引看的短结论，不是正文的截断：写清「对象 + 结论」（例：「B站评论区发言已默认全关」），不超过 24 字，不要用「关于…的说明」这类空话。

每条输出一个对象：
{ "title": "短结论标题，≤24 字，写清对象+结论",
  "text": "自包含的陈述句，不出现「他/上面说的/这个」，最长 200 字",
  "type": "preference|decision|fact|lesson",
  "importance": 1-5 的整数,
  "confidence": 0-1 的小数（0.9+=用户明确说过；0.7=强推断；<0.6 不要输出）,
  "factKey": "可选，稳定的键，形如 对象.方面（如 QQ代理.地址），同一事实换版本时用它覆盖",
  "tags": ["可选", "标签"] }

最多 5 条。没有值得记的就输出 []。只输出 JSON 数组，不要解释、不要 Markdown 代码块。`;

/** 容错解析模型输出：允许 ```json 包裹、前后带解释。 */
export function parseCandidates(raw) {
  let s = String(raw || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(s);
  if (fence) s = fence[1].trim();
  const a = s.indexOf('[');
  const b = s.lastIndexOf(']');
  if (a >= 0 && b > a) s = s.slice(a, b + 1);
  let arr;
  try { arr = JSON.parse(s); } catch { return []; }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x) => x && typeof x.text === 'string' && x.text.trim())
    .map((x) => ({
      // [DSH 本地补丁 v16] 模型自带短标题优先；没给或格式不对时回退到旧的首句规则
      title: typeof x.title === 'string' && x.title.trim() ? cleanTitle(x.title) : '',
      text: String(x.text).trim().slice(0, 400),
      type: ['preference', 'decision', 'fact', 'lesson'].includes(x.type) ? x.type : 'fact',
      importance: Number.isFinite(x.importance) ? Math.min(5, Math.max(1, Math.round(x.importance))) : 3,
      confidence: Number.isFinite(x.confidence) ? Math.min(1, Math.max(0, x.confidence)) : 0.7,
      factKey: typeof x.factKey === 'string' && x.factKey.trim() ? x.factKey.trim() : '',
      tags: Array.isArray(x.tags) ? x.tags.filter((t) => typeof t === 'string').slice(0, 5) : [],
    }));
}

/** 隐私/凭据黑名单：命中直接丢弃（连模型都不送）。 */
const NEVER_STORE = /(密码|口令|passw(or)?d|api[_\s-]?key|apikey|secret[_\s-]?key|私钥|身份证|银行卡|住址|家庭住址)/i;
const CRED_LIKE = /\b(?:sk|oc_sk|ghp|xoxb)[-_][A-Za-z0-9_-]{16,}\b|\b[0-9a-f]{32,}\b/;
export function looksPrivate(text) {
  return NEVER_STORE.test(text) || CRED_LIKE.test(text);
}

/** [DSH 本地补丁 v16] 清洗模型给的短标题：去引号/方括号、压空白、最长 40 字。只用来展示和检索，不参与正文。 */
export function cleanTitle(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim()
    .replace(/^[\s"'“”‘’「」『』【】\[\]《》]+|[\s"'“”‘’「」『』【】\[\]《》]+$/g, '')
    .trim();
  return t.length > 40 ? t.slice(0, 40) : t;
}

/** 从正文生成标题：取第一句，去掉标点，最长 40 字。 */
export function titleFromText(text) {
  const first = String(text).split(/[。！？\n]/)[0].trim();
  const t = (first || String(text)).replace(/[，、；：\s]+/g, ' ').trim();
  return (t.length > 40 ? t.slice(0, 40) : t) || '自动摄取';
}

/** 明显是提示注入/系统产物，不是用户真正说的话。 */
export function isInjectedUserText(t) {
  const s = String(t).trimStart();
  return /^【当前时间】|^<system-reminder>|^\[SCHEDULE|^【你是谁】|^［统一人设卡/.test(s)
    || (t.length > 1500 && t.includes('角色卡：超级无敌'))
    || (t.length > 1500 && (t.includes('# DSH Auto recall') || t.includes('# DSH 核心记忆')));
}

function textOfContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('\n').trim();
}

// ---------------- 启动补扫（v15） ----------------
// 要解决的问题（2026-12-13 实测）：摄取状态全在内存里（sessions Map），DSH 一重启就清零。
// 重启前不到阈值的那段对话既没到 minUserTurns、也没机会走 dispose，重启后会话 id 不再来事件，
// 于是一次都不会被抽取 —— dreaming 的 B 类「真异常」里就冒出这种会话
// （session-d5439663 4 条用户发言、13:34 被重启打断，ingest.log 里一条记录都没有）。
//
// 修法：每次插件 boot（以及之后每 30 分钟）从会话原文库（memory/archive.db）挑出
// 「已结束但抽取器从没跑过」的会话，重放给同一套抽取管线。只读、只挑旧会话、有上限。
const EXTERNAL_WS_RE = /surfcore-state-agents|surfcore-state-session-create|temp-qq-|temp-vision-probe/;

/**
 * 外部工作区判定：dreaming.mjs 里比对的是「会话目录名」（--G-surfcore-state-agents--），
 * 这里拿到的是 cwd（G:\surfcore\state\agents）。把分隔符统一成 '-' 再比，两种写法都能命中。
 */
export function isExternalWorkspace(cwd) {
  const norm = String(cwd || '').toLowerCase().replace(/[\\/_]+/g, '-');
  return EXTERNAL_WS_RE.test(norm);
}

/**
 * 从 archive.db 挑出该补扫的会话（纯函数，单测直接喂假库）。
 * @param {{ prepare: Function }} db 只读 archive.db 连接
 * @param {Set<string>} seenSids 已经在 ingest.log 里出现过的 session id
 * @param {{ now?: number, windowMs?: number, minAgeMs?: number,
 *           minUserTurns?: number, minChars?: number, max?: number }} [opts]
 */
export function pickBackfillCandidates(db, seenSids, opts = {}) {
  const now = opts.now || Date.now();
  const windowMs = opts.windowMs ?? 7 * 24 * 3600 * 1000;
  const minAgeMs = opts.minAgeMs ?? 5 * 60 * 1000;
  const minUserTurns = opts.minUserTurns ?? 3;
  const minChars = opts.minChars ?? 1500;
  const max = opts.max ?? 3;
  const seen = seenSids instanceof Set ? seenSids : new Set(seenSids || []);
  const rows = db.prepare(
    `SELECT s.sid, s.cwd, s.last_time,
       (SELECT COUNT(*) FROM events e WHERE e.sid = s.sid AND e.role = 'user') AS user_turns,
       (SELECT COALESCE(SUM(LENGTH(e.text)), 0) FROM events e WHERE e.sid = s.sid) AS chars
     FROM sessions s
     WHERE s.last_time >= ? AND s.last_time <= ?
     ORDER BY s.last_time DESC`,
  ).all(now - windowMs, now - minAgeMs);
  const out = [];
  for (const r of rows) {
    if (out.length >= max) break;
    if (!r.sid || seen.has(r.sid)) continue;
    // 外部程序驱动的会话不归本插件管（和 dreaming 的 EXTERNAL_WS 同口径）
    if (isExternalWorkspace(r.cwd)) continue;
    // 一条用户发言都没有的会话（机器人/外部写入的长文本）抽不出「他说过什么」，不补
    if (!r.user_turns) continue;
    if (r.user_turns < minUserTurns && r.chars < minChars) continue;
    out.push({ sid: r.sid, lastTime: r.last_time, userTurns: r.user_turns, chars: r.chars });
  }
  return out;
}

/**
 * 把某个会话在 archive.db 里的原话重放成抽取器要的缓冲区形状。
 * user 取用户原话（archive 入库时已滤掉注入文本），refs 记 sid#seq 坐标，
 * assistant 只留最后一段助手文本（和实时旁听的语义一致）。
 */
export function loadBackfillTurns(db, sid) {
  const rows = db.prepare('SELECT seq, role, text FROM events WHERE sid = ? ORDER BY seq, id').all(sid);
  const user = [];
  const refs = [];
  let userTurns = 0;
  let assistant = '';
  for (const r of rows) {
    const t = String(r.text || '').trim();
    if (!t) continue;
    if (r.role === 'user') {
      user.push(t);
      userTurns++;
      if (typeof r.seq === 'number' && r.seq > 0 && refs.length < 40) refs.push(sid + '#' + r.seq);
    } else if (r.role === 'assistant') {
      assistant = t;
    }
  }
  return { user, refs, userTurns, assistant };
}

/** 读 ingest.log，收集「抽取器已经处理过」的 session id（含 written=0 的）。 */
export function readIngestedSids(logPath) {
  const out = new Set();
  let text = '';
  try { text = readFileSync(logPath, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j && typeof j.session === 'string' && j.session) out.add(j.session);
  }
  return out;
}

/**
 * 采集器主体。
 * @param {{ writeNote: Function, log?: Function }} deps
 *   writeNote = index.js 的 writeNoteInternal；log 可选，默认写 maintenance/ingest.log
 */
export function createIngest(deps) {
  const writeNote = deps.writeNote;
  let llm = null;
  const sessions = new Map(); // sessionId -> state
  const stats = { runs: 0, written: 0, skipped: 0, failed: 0 };
  // 连续失败计数：≥3 写一条醒目告警，避免「自动摄取悄悄死了没人知道」
  let failStreak = 0;
  // [DSH 本地补丁 v15 2026-12-13] 补扫串行闸：boot 与 30 分钟定时可能撞在一起
  let backfillRunning = false;

  function stateOf(sessionId) {
    let st = sessions.get(sessionId);
    if (!st) {
      // [DSH 本地补丁 v14 2026-12-07] refs：这一批用户原话的机器可读坐标（sid#seq）。
      // 抽取出来的笔记靠它指回 archive.db，半年后能拿原话复核，而不是只信一句自由文本出处。
      st = { user: [], refs: [], assistant: '', userTurns: 0, busy: false, timer: null, lastAt: Date.now() };
      sessions.set(sessionId, st);
    }
    return st;
  }

  function clearTimer(st) {
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  }

  function reset(st) {
    clearTimer(st);
    st.user = [];
    st.refs = [];
    st.assistant = '';
    st.userTurns = 0;
  }

  function charsOf(st) {
    return st.user.join('\n').length + st.assistant.length;
  }

  function scheduleIdle(sessionId, st, cfg) {
    clearTimer(st);
    if (!cfg.enabled) return;
    st.timer = setTimeout(() => { void maybeRun(sessionId, 'idle'); }, cfg.idleMs);
    if (typeof st.timer.unref === 'function') st.timer.unref();
  }

  async function maybeRun(sessionId, reason) {
    const cfg = getConfig();
    if (!cfg.enabled) return;
    const st = stateOf(sessionId);
    if (st.busy) return;
    if (!st.userTurns) return;
    const byTurns = st.userTurns >= cfg.minUserTurns;
    const byChars = charsOf(st) >= cfg.minChars;
    if (reason !== 'dispose' && !byTurns && !byChars) return;
    await run(sessionId, cfg, reason);
  }

  async function run(sessionId, cfg, reason) {
    const st = stateOf(sessionId);
    if (st.busy) return;
    if (!llm) { logLine({ session: sessionId, ok: false, error: 'llm 服务未就绪，跳过' }); return; }
    st.busy = true;
    const snapshot = {
      user: st.user.join('\n').slice(-6000),
      // refs 先于 reset 拷出来：reset 会把 st.refs 清空
      refs: st.refs.slice(),
      assistant: st.assistant.slice(-6000),
      userTurns: st.userTurns,
    };
    reset(st);
    stats.runs++;
    const started = Date.now();
    try {
      // 先加载索引，把「可能相关的已有记忆」带给模型做判重（Mem0 的 extract + update 一次做）
      const { loadIndex, loadBodies, rankNotes } = deps;
      const existing = await loadIndex();
      const bodies = await loadBodies(existing);
      let relatedText = '';
      try {
        const related = rankNotes(existing, bodies, snapshot.user.slice(0, 1000), 4)
          .filter((h) => h && h.note && h.score > 0);
        if (related.length) {
          relatedText = '【已有记忆（判重用）】\n'
            + related.map((h) => '[' + h.note.id + '] ' + h.note.title
              + (h.note.factKey ? '（factKey=' + h.note.factKey + '）' : '')
              + '\n' + String(bodies.get(h.note.id) || '').slice(0, 300)).join('\n\n')
            + '\n\n';
        }
      } catch { /* 检索失败就不带判重清单，退化成纯抽取 */ }

      const prompt = relatedText
        + '【用户】\n' + snapshot.user + '\n\n【助手】\n' + (snapshot.assistant || '(无文本回复)') + '\n\n请抽取。';
      // 抽取调用：显式推理档位必须是该 provider/model 支持的档位。
      // opencode-go 的 deepseek-v4.1-flash 支持 low/high/max，不支持 off；传 off 会被宿主直接拒绝，
      // 流里只回一个 finish(error)，最终 candidates:0 —— 2026-12-30 连续 46 次零产出就是这个原因。
      const callOnce = async (reasoningEffort) => {
        let text = '';
        let finish = null;
        const types = [];
        const stream = llm.stream({
          provider: cfg.provider,
          model: cfg.model,
          messages: [
            { role: 'system', content: [{ type: 'text', text: EXTRACT_SYSTEM }] },
            { role: 'user', content: [{ type: 'text', text: prompt }] },
          ],
          maxTokens: 2000,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          sessionId,
          purpose: 'autorecall-ingest',
        });
        for await (const chunk of stream) {
          if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
          if (chunk && chunk.type === 'finish') finish = chunk.reason || null;
          if (chunk && chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && typeof chunk.block.text === 'string' && !text) {
            text = chunk.block.text;
          }
          types.push(chunk && chunk.type ? chunk.type : '?');
        }
        return { text, finish, types };
      };
      let attempt = await callOnce(cfg.reasoningEffort || undefined);
      const firstFailure = attempt.finish && attempt.finish.failure && attempt.finish.failure.message
        ? String(attempt.finish.failure.message) : '';
      // 换线路/换模型后档位表可能变：宿主报「不支持该推理档位」时退回不指定档位再试一次，
      // 而不是让整条摄取链路静默归零。
      if (cfg.reasoningEffort && /does not support reasoning effort/i.test(firstFailure)) {
        logLine({
          session: sessionId, ev: 'ingest-debug', reason,
          note: 'reasoningEffort 不被当前 provider/model 支持，改回不指定档位重试',
          reasoningEffort: cfg.reasoningEffort, finishFailure: firstFailure,
        });
        attempt = await callOnce(undefined);
      }
      const raw = attempt.text;
      const finishInfo = attempt.finish;
      const chunkTypes = attempt.types;
      const candidates = parseCandidates(raw);
      // [DSH 诊断] 只在「看起来不对」时记一笔：空响应、或 finish 报了错。
      // 正常返回 [] 是合法的（这段对话确实没有值得长期记的东西），不记，免得日志被刷爆。
      const finishKind = finishInfo && finishInfo.kind ? finishInfo.kind : null;
      const finishFailed = finishKind === 'error' || finishKind === 'aborted';
      if ((!raw.trim() && candidates.length === 0) || finishFailed) {
        logLine({
          session: sessionId, ev: 'ingest-debug', reason,
          rawLen: raw.length,
          rawHead: raw.slice(0, 300),
          chunkTypes: Array.from(new Set(chunkTypes)).join(','),
          finish: finishKind,
          finishFailure: finishInfo && finishInfo.failure && finishInfo.failure.message ? finishInfo.failure.message : null,
          hint: finishFailed
            ? '宿主 llm 调用失败：看 finishFailure。content 必须是块数组（传字符串会抛 content.some is not a function）'
            : '模型返回空：maxTokens 可能被 reasoning 吃光，或 provider 抽风',
        });
      }
      // 宿主 llm 失败（finish 是 error/aborted）必须记成失败，不能算一次「成功但 0 条」，
      // 否则链路上游（selfcheck / 夜间复盘）又把故障当成「没东西可记」。
      if (finishFailed) {
        const msg = finishInfo && finishInfo.failure && finishInfo.failure.message
          ? String(finishInfo.failure.message)
          : 'llm finish ' + finishKind;
        stats.failed++;
        failStreak++;
        logLine({
          session: sessionId, ok: false, reason,
          error: msg, finish: finishKind,
          candidates: candidates.length, written: 0, skipped: 0,
          userTurns: snapshot.userTurns, ms: Date.now() - started,
        });
        if (failStreak === 3 || failStreak % 10 === 0) {
          logLine({
            warn: 'ingest-failing',
            consecutiveFailures: failStreak,
            lastError: msg,
            hint: '连续抽取失败：查 maintenance\\ingest-config.json 的 provider/model/reasoningEffort 与 key；不想用就 DSH_INGEST=off',
          });
        }
        if (deps.log) deps.log('会话自动摄取失败（已静默）：' + msg);
        return;
      }

      let written = 0;
      let skipped = 0;
      const seenKeys = new Set();
      for (const c of candidates) {
        if (written >= cfg.maxNotesPerRun) break;
        if (c.confidence < cfg.minConfidence || c.importance < cfg.minImportance) { skipped++; continue; }
        if (looksPrivate(c.text)) { skipped++; continue; }
        const key = c.factKey ? c.factKey.toLowerCase() : '';
        if (key) {
          if (seenKeys.has(key)) { skipped++; continue; }
          seenKeys.add(key);
        }
        // [DSH 本地补丁 v16] 优先用模型给的短结论标题，缺失时回退到正文首句
        const title = c.title || titleFromText(c.text);
        // 判重：相似的跳过，避免同一件事反复归档
        const dupes = duplicateCandidates(existing, bodies, title, c.text, 1);
        if (dupes.length && Math.max(dupes[0].titleSim, dupes[0].contentSim) >= cfg.dupSkip) { skipped++; continue; }
        try {
          const r = await writeNote({
            title,
            content: c.text,
            tags: ['auto-ingest', c.type, ...c.tags],
            factKey: c.factKey || undefined,
            importance: c.importance,
            source: 'auto-ingest · 会话 ' + sessionId + '（' + snapshot.userTurns + ' 条用户消息，' + reason + '）',
            // [DSH 本地补丁 v14] 坐标写进 refs 字段，source 保持原样（不破坏老格式的可读性）
            refs: snapshot.refs,
          });
          // [DSH 本地补丁 v13] 写入门禁会以 rejected 回执拒绝（乱码/复读/配额满），
          // 对摄取来说这是「跳过」而不是「写失败」——否则日志里会一片 failed 掩盖真故障。
          if (r && r.rejected) { skipped++; continue; }
          // [DSH 本地补丁 v16] 同一次抽取里后写的条目也要能看见前面的：同步进内存索引，
          // 否则同一轮里两条说的是同一件事时，第二条不会被判重（模型一次吐 3 条同主题是常态）。
          existing.push({ id: r.id, title, tags: ['auto-ingest', c.type], created: new Date().toISOString(), importance: c.importance, factKey: c.factKey || undefined });
          bodies.set(r.id, c.text);
          // 被本次写入按 factKey 取代的旧条也在内存里标成 superseded，避免同批后面的候选又拿旧条去判重
          if (Array.isArray(r.superseded)) {
            for (const oldId of r.superseded) {
              const om = existing.find((n) => n && n.id === oldId);
              if (om) om.status = 'superseded';
            }
          }
          written++;
        } catch (e) {
          failedWrite(e);
        }
      }
      stats.written += written;
      stats.skipped += skipped;
      failStreak = 0;
      logLine({
        session: sessionId, ok: true, reason,
        candidates: candidates.length, written, skipped,
        userTurns: snapshot.userTurns, ms: Date.now() - started,
      });
    } catch (e) {
      stats.failed++;
      failStreak++;
      const msg = e && e.message ? e.message : String(e);
      logLine({ session: sessionId, ok: false, reason, error: msg, ms: Date.now() - started });
      if (failStreak === 3 || failStreak % 10 === 0) {
        logLine({
          warn: 'ingest-failing',
          consecutiveFailures: failStreak,
          lastError: msg,
          hint: '连续抽取失败：查 provider/key（opencode-go → .credentials.yaml）或 maintenance\\ingest-config.json；不想用就 DSH_INGEST=off',
        });
      }
      if (deps.log) deps.log('会话自动摄取失败（已静默）：' + msg);
    } finally {
      st.busy = false;
    }
  }

  function failedWrite(e) {
    stats.failed++;
    logLine({ ok: false, error: 'writeNote: ' + (e && e.message ? e.message : String(e)) });
  }

  /** 事件入口：由 index.js 的 ctx.on('session/event') 调用。 */
  function feed(sessionId, event) {
    if (!sessionId || !event || typeof event.type !== 'string') return;
    const cfg = getConfig();
    if (!cfg.enabled) return;
    const st = stateOf(sessionId);
    if (event.type === 'user/message') {
      const src = event.data && event.data.source;
      if (src && src.kind && src.kind !== 'user') return;
      const text = textOfContent(event.data && event.data.content);
      if (!text || isInjectedUserText(text)) return;
      st.user.push(text);
      st.userTurns++;
      // [DSH 本地补丁 v14] 记下这句原话在会话里的坐标。event.seq 与 archive.db 的 events.seq 同源
      // （session-archive.mjs 也是取 e.seq），所以 sid#seq 能直接回库定位。
      if (typeof event.seq === 'number' && event.seq > 0 && st.refs.length < 40) {
        st.refs.push(sessionId + '#' + event.seq);
      }
      st.lastAt = Date.now();
      scheduleIdle(sessionId, st, cfg);
      void maybeRun(sessionId, 'threshold');
    } else if (event.type === 'assistant/message') {
      const text = textOfContent(event.data && event.data.message && event.data.message.content);
      if (!text) return; // 纯工具调用轮次不覆盖
      st.assistant = text;
      st.lastAt = Date.now();
      scheduleIdle(sessionId, st, cfg);
    } else if (event.type === 'turn/end') {
      void maybeRun(sessionId, 'turn-end');
    } else if (event.type === 'session/end-seed') {
      void maybeRun(sessionId, 'seed-end');
    }
  }

  /** 会话销毁：尽力把剩下的写掉。 */
  function dispose(sessionId) {
    if (sessionId) void maybeRun(sessionId, 'dispose').finally(() => sessions.delete(sessionId));
  }

  /** 注入 llm 服务（由 index.js 在 ctx.inject(['llm']) 回调里调用）。 */
  function setLlm(service) { llm = service; }

  /** 立即把某个会话的缓冲区抽一次（测试/调试用）。会等当前那次跑完。 */
  async function flush(sessionId) {
    const st = sessions.get(sessionId);
    if (!st) return { skipped: true };
    // 阈值触发的 run 可能是异步在跑的：等它结束，避免两次并发
    while (st.busy) await new Promise((r) => setTimeout(r, 100));
    if (!st.userTurns) return { skipped: true };
    await run(sessionId, getConfig(), 'flush');
    return { skipped: false };
  }

  /**
   * [DSH 本地补丁 v15] 启动补扫：把「已结束但抽取器一次没跑过」的会话补进抽取管线。
   * 触发点：插件 boot 后 llm ready 时一次 + 之后每 30 分钟一次（见 registerIngest）。
   * 只挑 5 分钟前 ~ 7 天内的旧会话，单轮最多 3 个；DSH_INGEST_BACKFILL=dry 只记候选不抽取。
   */
  async function backfill() {
    const cfg = getConfig();
    if (!cfg.enabled || !llm) return { skipped: true };
    if (backfillRunning) return { skipped: true };
    const db = archiveDbReadOnly();
    if (!db) return { skipped: true }; // 库不存在/不可用：只退化成实时旁听
    backfillRunning = true;
    try {
      const seen = readIngestedSids(LOG_PATH);
      const picks = pickBackfillCandidates(db, seen, {
        minUserTurns: cfg.minUserTurns,
        minChars: cfg.minChars,
      });
      if (!picks.length) return { picked: 0 };
      logLine({ ok: true, ev: 'backfill-pick', count: picks.length, sessions: picks.map((p) => p.sid) });
      if (process.env.DSH_INGEST_BACKFILL === 'dry') return { picked: picks.length, dry: true };
      let ran = 0;
      for (const p of picks) {
        // 同一进程里正在旁听的会话不补（避免覆盖实时缓冲区）
        const existing = sessions.get(p.sid);
        if (existing && (existing.userTurns || existing.busy)) continue;
        const turn = loadBackfillTurns(db, p.sid);
        if (!turn.userTurns) continue;
        const st = stateOf(p.sid);
        st.user = turn.user;
        st.refs = turn.refs;
        st.assistant = turn.assistant;
        st.userTurns = turn.userTurns;
        try {
          await run(p.sid, cfg, 'backfill');
          ran++;
        } finally {
          clearTimer(st);
          sessions.delete(p.sid);
        }
      }
      logLine({ ok: true, ev: 'backfill-done', picked: picks.length, ran });
      return { picked: picks.length, ran };
    } catch (e) {
      logLine({ ok: false, ev: 'backfill-error', error: e && e.message ? e.message : String(e) });
      return { error: true };
    } finally {
      backfillRunning = false;
    }
  }

  return { feed, dispose, setLlm, flush, backfill, stats, sessions };
}

/**
 * 在插件 apply 里调用：接上事件流与 llm 服务。
 * @param {any} ctx DSH plugin context
 * @param {{ writeNote: Function, loadIndex: Function, loadBodies: Function, log?: Function }} deps
 */
export function registerIngest(ctx, deps) {
  const cfg = getConfig();
  if (!cfg.enabled) {
    logLine({ ok: true, disabled: true, note: '配置里 enabled=false 或 DSH_INGEST=off，会话自动摄取未启用' });
    return null;
  }
  const ingest = createIngest(deps);
  // 启动标记：没有这行就无法从外部证明「摄取模块真的被加载了」（排查靠猜）
  logLine({
    ok: true, ev: 'boot', version: 'v11',
    provider: cfg.provider, model: cfg.model,
    minUserTurns: cfg.minUserTurns, minChars: cfg.minChars, idleMs: cfg.idleMs,
  });
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = (session && (session.id || (session.header && session.header.id))) || '';
      ingest.feed(sessionId, event);
    } catch (e) {
      logLine({ ok: false, error: 'feed: ' + (e && e.message ? e.message : String(e)) });
    }
  });
  ctx.effect(() => {
    const offDisposed = ctx.on('session/disposed', (session) => {
      try { ingest.dispose(session && (session.id || (session.header && session.header.id))); } catch { /* 忽略 */ }
    });
    return () => { try { if (typeof offDisposed === 'function') offDisposed(); } catch { /* 忽略 */ } };
  });
  ctx.inject(['llm'], (sub) => {
    ingest.setLlm(sub.llm);
    // llama 服务到位才能抽取；这行是「boot 有了但从不触发」的分诊依据
    logLine({ ok: true, ev: 'llm-ready' });
    // [DSH 本地补丁 v15 2026-12-13] 启动补扫：重启前被拦腰截断、不到阈值的会话靠这一步补进来。
    // 先等 20 秒再跑：boot 阶段 archive 增量重建/其他插件都在抢 IO，不必凑这个热闹。
    const kick = setTimeout(() => { void ingest.backfill(); }, 20000);
    if (typeof kick.unref === 'function') kick.unref();
    const timer = setInterval(() => { void ingest.backfill(); }, 30 * 60 * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return ingest;
}
