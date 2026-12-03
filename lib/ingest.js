/**
 * lib/ingest.js —— 会话自动摄取（v11）
 *
 * 解决的问题：上游 dsh-core-memory 只靠模型「自觉」调 memory_write，
 * 实际使用中经常聊了很久一句都没存。这个模块在客户端会话里旁听事件流，
 * 攒够一定量真实对话后，用便宜模型抽成候选事实，判重后写进 notes/。
 *
 * 设计原则（保守优先，宁可漏记不可乱记）：
 *   1. 只旁听，不改会话；任何失败静默记日志，绝不抛给用户。
 *   2. 阈值触发，不是每轮触发：攒够 minUserTurns 条真实用户消息 / minChars 字，
 *      或空闲 idleMs 后触发一次。
 *   3. 只写高置信度、够重要的条目（confidence/importance 双门槛）。
 *   4. 写前判重：与已有记忆相似度 >= dupSkip 的直接跳过，避免同一件事反复归档。
 *   5. 隐私黑名单：命中即丢，不进模型、不进库。
 *   6. 与 memory_write 共用同一条串行写入队列（index.js 的 writeNoteInternal）。
 *
 * 配置：$DSH_HOME/maintenance/ingest-config.json（缺字段用下面的 DEFAULTS）
 * 日志：$DSH_HOME/maintenance/ingest.log（JSONL，一行一次运行）
 */

import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { duplicateCandidates } from './search.js';

const HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const CONFIG_PATH = join(HOME, 'maintenance', 'ingest-config.json');
const LOG_PATH = join(HOME, 'maintenance', 'ingest.log');

export const DEFAULTS = {
  enabled: true,
  provider: '',
  model: '',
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
6. 如果输入里附带「已有记忆（判重用）」清单：候选若与其中某条是同一事实（只是措辞不同），不要输出；若是对它的更新（数值或结论变了），照常输出并沿用它的 factKey。

每条输出一个对象：
{ "text": "自包含的陈述句，不出现「他/上面说的/这个」，最长 200 字",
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
    || (t.length > 1500 && t.includes('# DSH 核心记忆'));
}

function textOfContent(content) {
  return (Array.isArray(content) ? content : [])
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text).join('\n').trim();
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

  function stateOf(sessionId) {
    let st = sessions.get(sessionId);
    if (!st) {
      st = { user: [], assistant: '', userTurns: 0, busy: false, timer: null, lastAt: Date.now() };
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
            + related.map((h) => '[' + h.note.id + '] ' + h.note.title + '\n' + String(bodies.get(h.note.id) || '').slice(0, 300)).join('\n\n')
            + '\n\n';
        }
      } catch { /* 检索失败就不带判重清单，退化成纯抽取 */ }

      const prompt = relatedText
        + '【用户】\n' + snapshot.user + '\n\n【助手】\n' + (snapshot.assistant || '(无文本回复)') + '\n\n请抽取。';
      let raw = '';
      const stream = llm.stream({
        provider: cfg.provider,
        model: cfg.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 1200,
        sessionId,
        purpose: 'core-memory-ingest',
      });
      for await (const chunk of stream) {
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text;
      }
      const candidates = parseCandidates(raw);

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
        // 判重：相似的跳过，避免同一件事反复归档
        const dupes = duplicateCandidates(existing, bodies, titleFromText(c.text), c.text, 1);
        if (dupes.length && Math.max(dupes[0].titleSim, dupes[0].contentSim) >= cfg.dupSkip) { skipped++; continue; }
        try {
          const r = await writeNote({
            title: titleFromText(c.text),
            content: c.text,
            tags: ['auto-ingest', c.type, ...c.tags],
            factKey: c.factKey || undefined,
            importance: c.importance,
            source: 'auto-ingest · 会话 ' + sessionId + '（' + snapshot.userTurns + ' 条用户消息，' + reason + '）',
          });
          // [DSH 本地补丁 v13] 写入门禁会以 rejected 回执拒绝（乱码/复读/配额满），
          // 对摄取来说这是「跳过」而不是「写失败」——否则日志里会一片 failed 掩盖真故障。
          if (r && r.rejected) { skipped++; continue; }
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
          hint: '连续抽取失败：查 provider/model 配置（ingest-config.json）或 maintenance\\ingest-config.json；不想用就 DSH_INGEST=off',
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

  return { feed, dispose, setLlm, flush, stats, sessions };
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
  });
  return ingest;
}
