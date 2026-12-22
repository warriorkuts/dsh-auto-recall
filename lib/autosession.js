// [autosession 候选模块 · 2026-12-22]
// 常驻记忆到预警线（>=4800 且 <=5000 字符）时的「自动开新会话准备瘦身草稿 + 主人确认后应用」全流程。
//
// 设计底线（与 research/auto-compress-feasibility.md 的 D 路线一致）：
//  1. 自动阶段只读 live、只写草稿目录；绝不写 G:\dsh-home\memory\MEMORY.md 或 topics/。
//  2. 只有主人通过 QQ 发 `/记忆草稿 应用 <确认码>`（或等价本机确认入口）后才应用；
//     应用前重新核对 live 的 sha256（CAS）与全部校验，任一不符就拒绝写。
//  3. 应用前备份、写后回读校验；失败自动从备份恢复。任何失败/超时都发 QQ，不静默。
//  4. 同一时间只允许一个 pending 草稿；失败/放弃/应用后有冷却（默认 30 分钟），同内容不重复开。
//
// 所有状态/草稿/备份都在 `<DSH_HOME>\maintenance\autorecall-autosession\` 下，便于整目录清理与审计。
// 本模块只依赖 node 内置模块；会话控制、QQ 发送、时钟都可由外部注入，便于在临时目录里做端到端测试。

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
  appendFileSync, unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const AUTOSESSION_DEFAULTS = Object.freeze({
  enabled: true,
  triggerMin: 4800,       // 与 guard 候选 CORE_WARN_CHARS 一致
  triggerMax: 5000,       // 与 guard 候选 MAX_CORE_CHARS 一致：超过 5000 不自动开（先由护栏/人工处理）
  targetMaxChars: 4200,   // 草稿目标上限（研究建议留 ~800 字符余量）
  minReduction: 100,      // 至少少 100 字符才算有效瘦身
  cooldownMs: 30 * 60 * 1000,
  openTimeoutMs: 15 * 60 * 1000,
  confirmTtlMs: 30 * 60 * 1000,
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  reasoningEffort: null,
  agentPreset: null,
  cwd: null,
  timeZone: 'Asia/Shanghai',
  httpRoute: '/dsh-auto-recall/autosession/confirm',
});

const MAX_EVENTS_KEPT = 40;
const MAX_NOTIFIED_KEPT = 80;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function nowIso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function shortError(error) {
  const msg = error && error.message ? String(error.message) : String(error);
  return msg.length > 160 ? msg.slice(0, 157) + '…' : msg;
}

function stampFor(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function displayStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 路径必须留在 base 内（防 `..`、盘符、绝对路径、UNC 逃逸）。
function isInside(base, candidate) {
  const rel = relative(resolve(base), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel);
}

// 把文本压成可比较形态：空白折叠（保留正文符号，不做语义改写）。
function normalize(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// 从 live MEMORY.md 抽「锚点」：所有顶层 `- ` 要点行的正文（去 `- ` 前缀）。
// 确定性规则，供草稿校验逐条核对：锚点原文必须原样留在 draft MEMORY.md 或被搬进的 topics 草稿里。
export function extractAnchors(coreText) {
  const anchors = [];
  const lines = String(coreText).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/^- /.test(line)) continue;
    const text = line.slice(2).trim();
    if (!text) continue;
    anchors.push({ id: 'A' + (anchors.length + 1), line: i + 1, text });
  }
  return anchors;
}

function capacityOf(text) {
  return { chars: text.length, bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text) };
}

function readTextOrNull(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp-' + process.pid + '-' + randomBytes(3).toString('hex');
  writeFileSync(tmp, text, 'utf8');
  try { renameSync(tmp, path); } catch (error) {
    try { unlinkSync(tmp); } catch { /* 忽略 */ }
    throw error;
  }
}

// ── QQ 通知：默认走本机 OneBot 通道（与 G:\dsh-home\tools\qq-notify.ps1 等价）──────────────
// 真实 G:\surfcore\config.json 形状：令牌在 `snowluma.accessToken`（48 字符），地址在 `snowluma.wsUrl`
// （如 ws://127.0.0.1:18600）；顶层没有 accessToken / oneBotPort。兼容旧形状顶层 accessToken /
// oneBotPort 与环境变量 DSH_QQ_ACCESS_TOKEN / DSH_QQ_ONEBOT_PORT / DSH_QQ_OWNER_QQ。
// 令牌只在 send() 内内存使用：不写日志、不落 state、不进错误文案与消息正文。
const SURFCORE_CONFIG_DEFAULT = 'G:\\surfcore\\config.json';

function portFromUrl(value) {
  if (!value || typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    if (u.port && /^\d+$/.test(u.port)) return Number(u.port);
  } catch { /* 不是合法 URL */ }
  return null;
}

// 解析 OneBot 连接参数：显式 options > 环境变量 > 真实形状 snowluma.* > 旧顶层字段 > 默认值。
// 返回的 token 只给调用方在内存里拼 URL；不要把返回值整体写日志。
export function resolveOneBotConfig(cfg = {}, options = {}, env = process.env) {
  const safeCfg = cfg && typeof cfg === 'object' ? cfg : {};
  const snow = safeCfg.snowluma && typeof safeCfg.snowluma === 'object' ? safeCfg.snowluma : {};
  const token = options.token || env.DSH_QQ_ACCESS_TOKEN || snow.accessToken || safeCfg.accessToken || '';
  const ownerQQ = options.ownerQQ ?? env.DSH_QQ_OWNER_QQ ?? safeCfg.ownerQQ ?? 464659947;
  // 端口：snowluma.wsUrl/httpUrl 是真实配置里的地址来源，优先于旧顶层 oneBotPort。
  const port = options.port ?? env.DSH_QQ_ONEBOT_PORT
    ?? portFromUrl(snow.wsUrl) ?? portFromUrl(snow.httpUrl) ?? safeCfg.oneBotPort ?? 18600;
  return {
    token: String(token || ''),
    hasToken: Boolean(token),
    ownerQQ: Number(ownerQQ) || ownerQQ,
    port: Number(port) || 18600,
  };
}

function redactSecrets(text, secrets) {
  let out = String(text);
  for (const s of secrets) {
    if (!s || typeof s !== 'string' || s.length < 4) continue;
    out = out.split(s).join('***');
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join('***');
  }
  return out;
}

export function createOneBotNotifier(options = {}) {
  const configPath = options.configPath || process.env.DSH_SURFCORE_CONFIG || SURFCORE_CONFIG_DEFAULT;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 8000;
  return {
    async send(text) {
      let cfg = {};
      let configError = null;
      try {
        cfg = JSON.parse(readFileSync(configPath, 'utf8'));
      } catch (error) {
        cfg = {};
        configError = error && error.code ? String(error.code) : 'read/parse failed';
      }
      const resolved = resolveOneBotConfig(cfg, options);
      const token = resolved.token;
      if (!token) {
        const why = configError ? ('（配置文件读取失败：' + configError + '）') : '';
        throw new Error('QQ 通知发不出：SurfCore accessToken 不存在' + why
          + '（已查 ' + configPath + ' 的 snowluma.accessToken、顶层 accessToken 与环境变量 DSH_QQ_ACCESS_TOKEN）；现用记忆没动。');
      }
      const url = options.url || process.env.DSH_QQ_ONEBOT_URL
        || `http://127.0.0.1:${resolved.port}/send_private_msg?access_token=${encodeURIComponent(token)}`;
      const body = JSON.stringify({ user_id: Number(resolved.ownerQQ), message: [{ type: 'text', data: { text: String(text) } }] });
      const secrets = [token];
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const cause = error && error.cause ? (' (' + (error.cause.code || error.cause.message || String(error.cause)) + ')') : '';
        throw new Error(redactSecrets('OneBot 连接失败: ' + (error && error.message ? error.message : String(error)) + cause, secrets));
      }
      const raw = await res.text();
      if (!res.ok) throw new Error(redactSecrets(`OneBot HTTP ${res.status}: ${String(raw).slice(0, 120)}`, secrets));
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { /* 忽略非 JSON */ }
      if (parsed && typeof parsed.retcode === 'number' && parsed.retcode !== 0) {
        throw new Error('OneBot retcode=' + parsed.retcode + (parsed.message ? ' (' + redactSecrets(String(parsed.message).slice(0, 80), secrets) + ')' : ''));
      }
      return { messageId: parsed?.data?.message_id ?? null };
    },
  };
}

// ── 给草稿会话的 prompt（完整、可执行、带硬边界）──────────────────────────────────────
export function buildDraftPrompt({ draftDir, corePath, topicsDir, baseline, anchors, cfg, draftId }) {
  const anchorList = anchors.map((a) => `${a.id}: ${a.text}`).join('\n');
  return [
    '你在执行「Auto Recall 常驻记忆瘦身」草稿任务。只产出草稿，绝对不要应用到现用记忆。',
    '',
    '【目标】把常驻记忆从 ' + baseline.chars + ' 字符压到 ≤' + cfg.targetMaxChars + ' 字符（至少少 ' + cfg.minReduction + ' 字），',
    '只保留结论和指针；细项迁到 topics 草稿；不得静默丢掉任何规则。',
    '',
    '【只准写这里】' + draftDir + '（可写 MEMORY.md、topics\\ 子目录、manifest.json）。',
    '【严禁】修改或覆盖 ' + corePath + '、' + topicsDir + '、DETAILS.md、index.json、notes\\ 下任何文件；',
    '不要调用 memory_autorecall / memory_write 等写记忆的工具；不要写草稿目录之外任何路径；不要删除文件。',
    '',
    '【输入（只读）】现用常驻记忆：' + corePath,
    '  基线：' + baseline.chars + ' 字符 / ' + baseline.bytes + ' 字节 / sha256=' + baseline.sha256,
    '  基线锚点：' + join(draftDir, 'anchors.json') + '（共 ' + anchors.length + ' 条，下面也列出；每条是现用记忆里 `- ` 开头的要点原文）',
    anchorList,
    '',
    '【硬要求】',
    '1. 写 ' + join(draftDir, 'MEMORY.md') + '：保留 `# DSH Auto recall` 标题与 `## 分节` 结构；字符数 ≤' + cfg.targetMaxChars + '；',
    '   只压缩表达/合并重复，不新增事实、不改口径、不改数字阈值。',
    '2. 每条锚点正文必须原样出现在 draft MEMORY.md 或你写入的某个 topics 草稿文件里（可改行首 `- ` 与空白，正文逐字保留）。',
    '   只放 topics 的规则，draft MEMORY.md 里必须出现 `topics/<文件名>.md` 形式指针。锚点不得消失。',
    '3. 可选：把细项写进 ' + join(draftDir, 'topics', '<名称>.md') + '。应用时由插件合入 memory\\topics\\，你不要直接写 topics 目录。',
    '4. 写 ' + join(draftDir, 'manifest.json') + '，格式：',
    '{"version":1,"draftId":"' + draftId + '","baseline":{"chars":' + baseline.chars + ',"bytes":' + baseline.bytes + ',"sha256":"' + baseline.sha256 + '"},',
    ' "draft":{"chars":<draft MEMORY.md 字符数>,"bytes":<字节数>,"sha256":"<小写 sha256>"},',
    ' "files":[{"kind":"replace","target":"MEMORY.md","source":"MEMORY.md","sha256":"<sha256>"}],  // 每个 topics 草稿再加一条 {"kind":"append"或"replace","target":"topics/<名称>.md","source":"topics/<名称>.md","sha256":"<sha256>"}',
    ' "anchors":[{"id":"A1","kept":true}, ... 覆盖全部 ' + anchors.length + ' 条],',
    ' "checks":{"anchorsOk":true,"liveUntouched":true,"charsOk":true,"filesOk":true,"topicsOk":true}}',
    '   sha256 用小写十六进制；可用 node -e "const c=require(\'node:crypto\'),f=require(\'node:fs\');console.log(c.createHash(\'sha256\').update(f.readFileSync(process.argv[1])).digest(\'hex\'))" <文件>',
    '5. 完成后只回复一句「草稿完成：' + baseline.chars + '→<after> 字，topics 草稿 N 个」，不要等用户确认、不要应用。',
    '6. 做不完就直接说明原因，不要写假 manifest；失败也会被如实汇报。',
  ].join('\n');
}

// ── 管理器 ───────────────────────────────────────────────────────────────────────
export class AutosessionManager {
  /**
   * @param {object} opts
   * @param {string} opts.home               DSH_HOME（测试里用 mkdtemp 临时目录）
   * @param {object} opts.ctxApi             { create({workspaceId|cwd,agentPreset}), selectModel({sessionId,provider,model,reasoningEffort}), prompt(req,signal), rename({sessionId,title}), findWorkspace(cwd) }
   * @param {object} [opts.notifier]         { send(text) }
   * @param {function} [opts.log]            诊断日志
   * @param {function} [opts.now]            时钟（测试注入）
   * @param {object} [opts.config]           覆盖配置（测试用）
   * @param {string} [opts.configPath]       配置文件路径
   */
  constructor(opts = {}) {
    if (!opts.home) throw new Error('autosession: 需要 home(DSH_HOME)');
    this.home = opts.home;
    this.log = opts.log || (() => {});
    this.now = opts.now || (() => Date.now());
    this._configOverride = opts.config || null;
    this._configPath = opts.configPath || join(this.home, 'maintenance', 'autosession-config.json');
    this.notifier = opts.notifier || createOneBotNotifier({ log: this.log });
    this.ctxApi = opts.ctxApi || null;
    this.paths = {
      memoryDir: join(this.home, 'memory'),
      core: join(this.home, 'memory', 'MEMORY.md'),
      topics: join(this.home, 'memory', 'topics'),
      root: join(this.home, 'maintenance', 'autorecall-autosession'),
      state: join(this.home, 'maintenance', 'autorecall-autosession', 'state.json'),
      events: join(this.home, 'maintenance', 'autorecall-autosession', 'events.jsonl'),
      drafts: join(this.home, 'maintenance', 'autorecall-autosession', 'drafts'),
      backups: join(this.home, 'maintenance', 'autorecall-autosession', 'backups'),
    };
    this._chain = Promise.resolve();
  }

  // 串行化所有状态变更（插件内单进程；跨进程靠 state 文件 + CAS，见 design.md 风险）。
  _run(fn) {
    const p = this._chain.then(fn, fn);
    this._chain = p.then(() => undefined, () => undefined);
    return p;
  }

  _cfg() {
    let fileCfg = {};
    try { fileCfg = JSON.parse(readFileSync(this._configPath, 'utf8')); } catch { fileCfg = {}; }
    const cfg = { ...AUTOSESSION_DEFAULTS, ...fileCfg, ...(this._configOverride || {}) };
    if (process.env.DSH_AUTOSESSION === 'off') cfg.enabled = false;
    return cfg;
  }

  _defaultState() {
    return {
      version: 1,
      status: 'idle', // idle | opening | awaiting_draft | draft_ready | applying | applied | rolled_back | failed | expired
      draftId: null,
      triggeredAt: null,
      openedAt: null,
      baseline: null,
      sessionId: null,
      draftDir: null,
      draftResult: null,
      draftSummary: null,
      confirmCodeHash: null,
      confirmExpiresAt: null,
      notifyFailure: null,
      suppressSha: null,
      suppressUntil: 0,
      lastError: null,
      lastApplied: null,
      backupDir: null,
      notified: [],
      events: [],
    };
  }

  _readState() {
    const raw = readTextOrNull(this.paths.state);
    if (raw === null) return this._defaultState();
    try {
      const parsed = JSON.parse(raw);
      return { ...this._defaultState(), ...parsed };
    } catch {
      return this._defaultState();
    }
  }

  _writeState(st) {
    writeAtomic(this.paths.state, JSON.stringify(st, null, 2));
  }

  _event(st, type, data = {}) {
    const entry = { ts: nowIso(this.now()), type, ...data };
    try {
      mkdirSync(this.paths.root, { recursive: true });
      appendFileSync(this.paths.events, JSON.stringify(entry) + '\n', 'utf8');
    } catch (error) { this.log('autosession: event log 写入失败 ' + shortError(error)); }
    st.events = [...(st.events || []), entry].slice(-MAX_EVENTS_KEPT);
  }

  _readCore() {
    return readTextOrNull(this.paths.core);
  }

  // 通知只发一次（同一 key 记在 state.notified）：避免重试/重启后重复刷屏。
  // 发送失败不记 notified（下次可重试），只落 notifyFailure 供 status 如实说明「没发出去」。
  async _notifyOnce(st, key, text) {
    if (!key) key = 'msg:' + sha256(text).slice(0, 12);
    if ((st.notified || []).includes(key)) return { skipped: true };
    try {
      await this.notifier.send(text);
      st.notified = [...(st.notified || []), key].slice(-MAX_NOTIFIED_KEPT);
      if (st.notifyFailure) st.notifyFailure = null;
      this._writeState(st);
      return { sent: true };
    } catch (error) {
      st.notifyFailure = { key, error: shortError(error), at: nowIso(this.now()) };
      this._event(st, 'notify_failed', { key, error: shortError(error) });
      this._writeState(st);
      this.log('autosession: QQ 通知失败（' + key + '）: ' + shortError(error));
      return { failed: true, error: shortError(error) };
    }
  }

  // 当前是否正在运行「草稿会话」（用于在 memory_autorecall 工具里拦截对 live 的误写）。
  isDraftSession(sessionId) {
    if (!sessionId) return false;
    const st = this._readState();
    return Boolean(st.sessionId) && st.sessionId === sessionId
      && ['awaiting_draft', 'draft_ready'].includes(st.status);
  }

  // 触发入口之一：常驻记忆写入成功后调用（不阻塞工具返回；异步失败只落日志+QQ）。
  onCapacity(chars) {
    return this._run(() => this._onCapacityLocked(chars)).catch((error) => {
      this.log('autosession: onCapacity 异常 ' + shortError(error));
      return { triggered: false, reason: 'error:' + shortError(error) };
    });
  }

  // 启动时检查（插件重新激活、错过写入事件时也能补触发/补超时通知）。
  startupCheck() {
    return this._run(async () => {
      const st = this._readState();
      await this._tickLocked(st);
      const cfg = this._cfg();
      if (!cfg.enabled) return { triggered: false, reason: 'disabled' };
      const live = this._readCore();
      if (live === null) return { triggered: false, reason: 'no-core' };
      return this._maybeTriggerLocked(st, live, cfg);
    }).catch((error) => {
      this.log('autosession: startupCheck 异常 ' + shortError(error));
      return { triggered: false, reason: 'error:' + shortError(error) };
    });
  }

  async _onCapacityLocked(chars) {
    const st = this._readState();
    await this._tickLocked(st);
    const cfg = this._cfg();
    if (!cfg.enabled) return { triggered: false, reason: 'disabled' };
    const live = this._readCore();
    if (live === null) return { triggered: false, reason: 'no-core' };
    return this._maybeTriggerLocked(st, live, cfg);
  }

  async _maybeTriggerLocked(st, liveText, cfg) {
    const now = this.now();
    const cap = capacityOf(liveText);
    if (cap.chars < cfg.triggerMin) return { triggered: false, reason: 'below-warn', chars: cap.chars };
    if (cap.chars > cfg.triggerMax) return { triggered: false, reason: 'above-trigger-max', chars: cap.chars };
    if (!['idle', 'applied', 'rolled_back', 'failed', 'expired'].includes(st.status)) {
      return { triggered: false, reason: 'pending:' + st.status, draftId: st.draftId };
    }
    // 冷却：失败/放弃/刚应用后，同一份内容（同 sha）在冷却期内不重复开；内容变了可立即触发。
    if (st.suppressSha === cap.sha256 && now < (st.suppressUntil || 0)) {
      return { triggered: false, reason: 'cooldown', suppressUntil: nowIso(st.suppressUntil) };
    }

    // 开新草稿：先落 pending 状态（opening），保证单飞与可审计。
    const draftId = 'd' + stampFor(now) + '-' + randomBytes(2).toString('hex');
    const draftDir = join(this.paths.drafts, draftId);
    const anchors = extractAnchors(liveText);
    st.status = 'opening';
    st.draftId = draftId;
    st.triggeredAt = nowIso(now);
    st.openedAt = null;
    st.baseline = cap;
    st.sessionId = null;
    st.draftDir = draftDir;
    st.draftResult = null;
    st.confirmCodeHash = null;
    st.confirmExpiresAt = null;
    st.lastError = null;
    st.suppressSha = null;
    st.suppressUntil = 0;
    this._writeState(st);
    this._event(st, 'trigger', { draftId, chars: cap.chars, bytes: cap.bytes, sha256: cap.sha256, anchors: anchors.length });

    try {
      mkdirSync(join(draftDir, 'topics'), { recursive: true });
      writeFileSync(join(draftDir, 'anchors.json'), JSON.stringify({
        draftId, baseline: cap, anchors,
      }, null, 2), 'utf8');
    } catch (error) {
      return this._failOpenLocked(st, cfg, '草稿目录准备失败：' + shortError(error), 'draft_dir_failed');
    }

    if (!this.ctxApi || typeof this.ctxApi.create !== 'function') {
      return this._failOpenLocked(st, cfg, '会话控制接口不可用（sessionController 未挂载）', 'no_session_api');
    }

    // 选 cwd：配置优先 → 现有工作区 → 插件进程 cwd。
    let cwd = cfg.cwd;
    if (!cwd) {
      try {
        const workspaces = typeof this.ctxApi.listWorkspaces === 'function' ? this.ctxApi.listWorkspaces() : [];
        cwd = Array.isArray(workspaces) && workspaces.length ? (workspaces[0].path || workspaces[0].cwd) : null;
      } catch { cwd = null; }
    }
    if (!cwd) cwd = process.cwd();

    let sessionId;
    try {
      const request = { cwd };
      let workspace = null;
      try { workspace = typeof this.ctxApi.findWorkspace === 'function' ? this.ctxApi.findWorkspace(cwd) : null; } catch { workspace = null; }
      if (workspace && workspace.id) {
        request.workspaceId = workspace.id;
        delete request.cwd;
      }
      if (cfg.agentPreset) request.agentPreset = cfg.agentPreset;
      const created = await this.ctxApi.create(request);
      sessionId = created && created.sessionId;
      if (!sessionId) throw new Error('sessionController.create 未返回 sessionId');
      if (cfg.provider && cfg.model) {
        try {
          await this.ctxApi.selectModel({
            sessionId,
            provider: cfg.provider,
            model: cfg.model,
            ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
          });
        } catch (error) {
          this._event(st, 'select_model_failed', { draftId, error: shortError(error) });
          this._writeState(st);
        }
      }
      const promptText = buildDraftPrompt({
        draftDir, corePath: this.paths.core, topicsDir: this.paths.topics,
        baseline: cap, anchors, cfg, draftId,
      });
      writeFileSync(join(draftDir, 'prompt.txt'), promptText, 'utf8');
      await this.ctxApi.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: promptText }],
        clientTimeZone: cfg.timeZone,
      }, AbortSignal.timeout(30000));
      const title = '记忆瘦身草稿 · ' + displayStamp(now);
      try { await this.ctxApi.rename({ sessionId, title }); } catch (error) {
        this._event(st, 'rename_failed', { draftId, error: shortError(error) });
      }
      st.status = 'awaiting_draft';
      st.sessionId = sessionId;
      st.openedAt = nowIso(this.now());
      this._writeState(st);
      this._event(st, 'opened', { draftId, sessionId, title, cwd, chars: cap.chars });
      await this._notifyOnce(st, 'trigger:' + draftId, [
        '【Auto recall 提醒】常驻记忆已到 ' + cap.chars + ' 字（预警线 ' + cfg.triggerMin + '）。',
        '已自动开新会话准备精简草稿：' + title + '（id ' + sessionId.slice(0, 8) + '）。',
        '现用记忆没动；草稿好了会再通知你，你确认后才应用。',
      ].join('\n'));
      return { triggered: true, draftId, sessionId };
    } catch (error) {
      return this._failOpenLocked(st, cfg, '开新会话失败：' + shortError(error), 'open_failed', { draftId, sessionId: sessionId || null });
    }
  }

  async _failOpenLocked(st, cfg, reason, eventType, extra = {}) {
    const now = this.now();
    st.status = 'failed';
    st.lastError = reason;
    st.suppressSha = st.baseline ? st.baseline.sha256 : null;
    st.suppressUntil = now + cfg.cooldownMs;
    this._writeState(st);
    this._event(st, eventType, { draftId: st.draftId, error: reason, ...extra });
    const text = [
      '【Auto recall 未开成】' + reason + '。',
      '现用记忆没动；' + Math.round(cfg.cooldownMs / 60000) + ' 分钟后或记忆再变化时会重试。',
    ].join('\n');
    await this._notifyOnce(st, eventType + ':' + st.draftId, text);
    return { triggered: false, reason: eventType, error: reason, draftId: st.draftId };
  }

  // 草稿会话事件入口：只关心目标会话的 turn/end，随后立刻验草稿（不等用户/不等轮询）。
  onSessionEvent(session, event) {
    const sessionId = session && session.id;
    if (!sessionId || !event || event.type !== 'turn/end') return Promise.resolve();
    return this._run(async () => {
      const st = this._readState();
      if (st.status !== 'awaiting_draft' || st.sessionId !== sessionId) return;
      const reasonKind = event?.data?.reason?.kind || 'completed';
      await this._evaluateDraftLocked(st, reasonKind);
    }).catch((error) => this.log('autosession: onSessionEvent 异常 ' + shortError(error)));
  }

  async _evaluateDraftLocked(st, reasonKind = 'completed') {
    const cfg = this._cfg();
    const draftDir = st.draftDir;
    const failAndNotify = async (reason, eventType, extra = {}) => {
      this._failDraftLocked(st, cfg, reason);
      this._event(st, eventType, { draftId: st.draftId, error: reason, ...extra });
      this._writeState(st);
      await this._notifyOnce(st, 'draft_fail:' + st.draftId, [
        '【Auto recall 草稿失败】' + reason + '。',
        '现用记忆没动；' + Math.round(cfg.cooldownMs / 60000) + ' 分钟后或记忆再变化时会重试，也可手动处理。',
      ].join('\n'));
    };

    if (!draftDir || !existsSync(draftDir)) { await failAndNotify('草稿目录不存在', 'draft_invalid'); return; }
    if (reasonKind !== 'completed') {
      await failAndNotify('草稿会话未正常结束（' + reasonKind + '）', 'draft_incomplete');
      return;
    }
    const manifestRaw = readTextOrNull(join(draftDir, 'manifest.json'));
    if (manifestRaw === null) { await failAndNotify('草稿会话结束但没有 manifest.json', 'draft_invalid'); return; }
    let manifest;
    try { manifest = JSON.parse(manifestRaw); } catch { await failAndNotify('manifest.json 不是合法 JSON', 'draft_invalid'); return; }

    const check = this._validateDraft(manifest, draftDir, st.baseline, cfg);
    if (!check.ok) {
      await failAndNotify('草稿未通过检查：' + check.errors.slice(0, 3).join('；'), 'draft_invalid', { errors: check.errors });
      return;
    }

    const now = this.now();
    const code = randomBytes(3).toString('hex');
    st.status = 'draft_ready';
    st.draftResult = { chars: check.draft.chars, bytes: check.draft.bytes, sha256: check.draft.sha256 };
    st.draftSummary = manifest.summary ? String(manifest.summary).slice(0, 120) : '';
    st.confirmCodeHash = sha256(code);
    st.confirmExpiresAt = nowIso(now + cfg.confirmTtlMs);
    this._writeState(st);
    this._event(st, 'draft_ready', {
      draftId: st.draftId, before: st.baseline.chars, after: check.draft.chars,
      preview: manifest.preview || null, files: check.fileTargets,
    });
    await this._notifyOnce(st, 'ready:' + st.draftId, this._readyText(st, code, cfg));
  }

  // 「草稿好了」文案：首次通知和通知失败后的定时重试共用，保证字数/确认码/说明一致。
  _readyText(st, code, cfg) {
    const reduced = st.baseline.chars - st.draftResult.chars;
    const ttlMin = Math.round(cfg.confirmTtlMs / 60000);
    return [
      '【Auto recall 草稿好了】' + st.baseline.chars + ' → ' + st.draftResult.chars + ' 字（少 ' + reduced + ' 字）。检查全过。'
        + (st.draftSummary ? '\n摘要：' + st.draftSummary : ''),
      '想应用：QQ 发「/记忆草稿 应用 ' + code + '」（' + ttlMin + ' 分钟内有效）',
      '不想用：发「/记忆草稿 放弃」；查状态：发「/记忆草稿 状态」。现用记忆还没动。',
    ].join('\n');
  }

  _failDraftLocked(st, cfg, reason) {
    const now = this.now();
    st.status = 'failed';
    st.lastError = reason;
    st.confirmCodeHash = null;
    st.confirmExpiresAt = null;
    st.suppressSha = st.baseline ? st.baseline.sha256 : null;
    st.suppressUntil = now + cfg.cooldownMs;
  }

  // 草稿校验（全部自己重算，不信任 manifest 里的 checks；只把它当必须齐全的声明）。
  _validateDraft(manifest, draftDir, baseline, cfg) {
    const errors = [];
    const liveText = this._readCore();
    if (liveText === null) errors.push('现用 MEMORY.md 不存在');
    else if (capacityOf(liveText).sha256 !== baseline.sha256) errors.push('现用记忆在草稿期间被改过（基线 sha 不符）');
    if (!manifest || typeof manifest !== 'object') {
      return { ok: false, errors: ['manifest 不是对象'] };
    }
    const mb = manifest.baseline || {};
    if (mb.sha256 !== baseline.sha256 || mb.chars !== baseline.chars) errors.push('manifest 基线（sha/字符）与触发时不一致');
    const files = Array.isArray(manifest.files) ? manifest.files : [];
    if (!files.length) errors.push('manifest.files 为空');
    const draftCorePath = join(draftDir, 'MEMORY.md');
    const draftCore = readTextOrNull(draftCorePath);
    if (draftCore === null) {
      errors.push('草稿目录缺少 MEMORY.md');
      return { ok: false, errors };
    }
    const draftCap = capacityOf(draftCore);
    const md = manifest.draft || {};
    if (md.sha256 !== draftCap.sha256) errors.push('manifest.draft.sha256 与 draft MEMORY.md 实际内容不符');
    if (Number(md.chars) !== draftCap.chars) errors.push('manifest.draft.chars 与 draft MEMORY.md 实际字符数不符');
    if (Number(md.bytes) !== draftCap.bytes) errors.push('manifest.draft.bytes 与 draft MEMORY.md 实际字节数不符');
    if (draftCap.chars > cfg.targetMaxChars) errors.push('草稿 ' + draftCap.chars + ' 字符超过目标上限 ' + cfg.targetMaxChars);
    const reduction = baseline.chars - draftCap.chars;
    if (reduction < cfg.minReduction) errors.push('瘦身幅度不足（仅少 ' + reduction + ' 字，至少需 ' + cfg.minReduction + ' 字）');
    if (!manifest.checks || typeof manifest.checks !== 'object') errors.push('manifest 缺少 checks');
    else {
      for (const [k, v] of Object.entries(manifest.checks)) {
        if (v !== true) errors.push('manifest.checks.' + k + ' 不为 true');
      }
      for (const k of ['anchorsOk', 'liveUntouched', 'charsOk', 'filesOk', 'topicsOk']) {
        if (manifest.checks[k] !== true) errors.push('manifest.checks 缺少 ' + k + '=true');
      }
    }

    // 文件白名单与内容哈希
    const fileTargets = [];
    const topicTexts = [];
    let hasCore = false;
    const seen = new Set();
    for (const f of files) {
      if (!f || typeof f !== 'object') { errors.push('files 条目格式错误'); continue; }
      const target = String(f.target || '');
      const source = String(f.source || '');
      if (seen.has(target)) errors.push('files 目标重复：' + target);
      seen.add(target);
      if (!['replace', 'append'].includes(f.kind)) errors.push('files.kind 非法：' + target);
      if (!(target === 'MEMORY.md' || /^topics\/[^/\\]+\.md$/.test(target))) { errors.push('files.target 不在白名单：' + target); continue; }
      const srcPath = resolve(draftDir, source);
      if (!isInside(draftDir, srcPath)) { errors.push('files.source 越出草稿目录：' + source); continue; }
      const content = readTextOrNull(srcPath);
      if (content === null) { errors.push('files.source 不存在：' + source); continue; }
      if (f.sha256 && f.sha256 !== sha256(content)) { errors.push('files.sha256 与草稿文件不符：' + target); }
      if (target === 'MEMORY.md') {
        if (f.kind !== 'replace' || source !== 'MEMORY.md') errors.push('MEMORY.md 必须是 replace + source MEMORY.md');
        else if (sha256(content) !== draftCap.sha256) errors.push('MEMORY.md 草稿内容与 draft 摘要不一致');
        hasCore = true;
      } else {
        topicTexts.push({ target, content });
        // 指针：MEMORY.md 里必须出现 topics/<名称>.md
        const pointer = target.replace(/\//g, '\\');
        if (!draftCore.includes(target) && !draftCore.includes(pointer)) errors.push('MEMORY.md 缺少指向 ' + target + ' 的指针');
      }
      fileTargets.push({ target, kind: f.kind });
    }
    if (!hasCore) errors.push('files 里没有 MEMORY.md 的 replace 条目');

    // 锚点覆盖：每条锚点原文必须原样留在 draft MEMORY 或某个草稿 topics 文件（空白折叠后比较）
    const anchors = extractAnchors(liveText || '');
    const haystacks = [normalize(draftCore), ...topicTexts.map((t) => normalize(t.content))];
    const missing = [];
    for (const a of anchors) {
      const needle = normalize(a.text);
      if (!haystacks.some((h) => h.includes(needle))) missing.push(a.id);
    }
    if (missing.length) errors.push('锚点丢失 ' + missing.length + ' 条（' + missing.slice(0, 6).join(',') + '）');

    return { ok: errors.length === 0, errors, draft: draftCap, fileTargets, anchorsTotal: anchors.length, anchorsMissing: missing };
  }

  // 草稿校验通过后由定时/事件触发的过期清理（也负责超时通知）。
  async _tickLocked(st) {
    const now = this.now();
    const cfg = this._cfg();
    let changed = false;
    // 确认码通知没发出去（token 缺失/OneBot 故障）：每 30s 换新码重试，直到原定有效期。
    // 成功才通知并给足完整确认窗口；失败只更新 notifyFailure，不误报「已发码」。
    const readyKey = 'ready:' + st.draftId;
    if (st.status === 'draft_ready' && st.draftResult && st.confirmExpiresAt
      && !(st.notified || []).includes(readyKey) && now <= Date.parse(st.confirmExpiresAt)) {
      const code = randomBytes(3).toString('hex');
      st.confirmCodeHash = sha256(code);
      const notify = await this._notifyOnce(st, readyKey, this._readyText(st, code, cfg));
      if (notify.sent) {
        st.confirmExpiresAt = nowIso(now + cfg.confirmTtlMs);
        this._event(st, 'ready_resent', { draftId: st.draftId, chars: st.draftResult.chars });
        this._writeState(st);
      }
      changed = true;
    }
    if (st.status === 'draft_ready' && st.confirmExpiresAt && now > Date.parse(st.confirmExpiresAt)) {
      st.status = 'expired';
      st.lastError = '草稿确认码已过期';
      st.confirmCodeHash = null;
      st.confirmExpiresAt = null;
      st.suppressSha = st.baseline ? st.baseline.sha256 : null;
      st.suppressUntil = now + cfg.cooldownMs;
      this._writeState(st);
      this._event(st, 'expired', { draftId: st.draftId });
      await this._notifyOnce(st, 'expired:' + st.draftId, [
        '【Auto recall 草稿过期】确认码超时没用，草稿已作废。现用记忆没动。',
        Math.round(cfg.cooldownMs / 60000) + ' 分钟后或记忆再变化时会重新准备。',
      ].join('\n'));
      changed = true;
    }
    if (st.status === 'awaiting_draft' && st.openedAt && now - Date.parse(st.openedAt) > cfg.openTimeoutMs) {
      const reason = '草稿会话超时未交付（超过 ' + Math.round(cfg.openTimeoutMs / 60000) + ' 分钟）';
      this._failDraftLocked(st, cfg, reason);
      this._writeState(st);
      this._event(st, 'timeout', { draftId: st.draftId, sessionId: st.sessionId });
      await this._notifyOnce(st, 'timeout:' + st.draftId, [
        '【Auto recall 草稿超时】' + reason + '。现用记忆没动。',
        Math.round(cfg.cooldownMs / 60000) + ' 分钟后或记忆再变化时会重试。',
      ].join('\n'));
      changed = true;
    }
    if (changed) this._writeState(st);
    return changed;
  }

  // 定时器（best-effort）：处理过期/超时，返回状态摘要。
  tick() {
    return this._run(async () => {
      const st = this._readState();
      const changed = await this._tickLocked(st);
      if (changed) this._writeState(st);
      return { status: st.status, draftId: st.draftId };
    }).catch((error) => { this.log('autosession: tick 异常 ' + shortError(error)); return null; });
  }

  // 确认入口（QQ 命令 / 本机 HTTP 都走这里）。action: status | apply | dismiss | rollback
  confirm(input = {}) {
    return this._run(async () => {
      const st = this._readState();
      const cfg = this._cfg();
      const now = this.now();
      const action = String(input.action || 'status');
      const source = String(input.source || 'local');

      if (action === 'status') return this._statusLocked(st, cfg);

      if (action === 'dismiss') {
        if (st.status !== 'draft_ready') {
          return { ok: true, message: '现在没有待确认的草稿（状态：' + this._statusZh(st.status) + '）。现用记忆没动。' };
        }
        st.status = 'idle';
        st.lastError = '主人放弃';
        st.confirmCodeHash = null;
        st.confirmExpiresAt = null;
        st.suppressSha = st.baseline ? st.baseline.sha256 : null;
        st.suppressUntil = now + cfg.cooldownMs;
        this._writeState(st);
        this._event(st, 'dismissed', { draftId: st.draftId });
        return { ok: true, message: '已放弃这次草稿（' + st.baseline.chars + ' 字未动）。冷却 ' + Math.round(cfg.cooldownMs / 60000) + ' 分钟后或记忆再变化时才会重新准备。' };
      }

      if (action === 'rollback') return this._rollbackLocked(st, cfg, now, source);

      if (action !== 'apply') return { ok: false, message: '未知操作。' };

      if (st.status !== 'draft_ready') {
        return { ok: false, message: '现在没有可应用的草稿（状态：' + this._statusZh(st.status) + '）。现用记忆没动。' };
      }
      if (st.confirmExpiresAt && now > Date.parse(st.confirmExpiresAt)) {
        await this._tickLocked(st);
        return { ok: false, message: '确认码已过期，草稿作废。现用记忆没动；稍后会重新准备。' };
      }
      const code = String(input.code || '').trim().toLowerCase();
      if (!code || sha256(code) !== st.confirmCodeHash) {
        return { ok: false, message: '确认码不对。照上一条消息里的 6 位码发，例如：/记忆草稿 应用 3f9a1c。现用记忆没动。' };
      }

      // 应用前重新核对：草稿完整校验 + live 未变 + 仍处预警区间。
      const manifestRaw = readTextOrNull(join(st.draftDir, 'manifest.json'));
      let manifest = null;
      try { manifest = manifestRaw === null ? null : JSON.parse(manifestRaw); } catch { manifest = null; }
      const check = manifest ? this._validateDraft(manifest, st.draftDir, st.baseline, cfg) : { ok: false, errors: ['manifest 缺失/损坏'] };
      const liveText = this._readCore();
      const liveCap = liveText === null ? null : capacityOf(liveText);
      const errors = [...check.errors];
      if (!liveCap) errors.push('现用 MEMORY.md 不存在');
      else {
        if (liveCap.sha256 !== st.baseline.sha256) errors.push('现用记忆已变化（基线 sha 不符，拒绝覆盖）');
        if (liveCap.chars < cfg.triggerMin) errors.push('现用记忆已低于预警线 ' + cfg.triggerMin + ' 字符，不需要应用');
        if (liveCap.chars > cfg.triggerMax) errors.push('现用记忆已超过 ' + cfg.triggerMax + ' 字符，请先人工处理');
      }
      if (errors.length) {
        this._failDraftLocked(st, cfg, '应用前校验失败：' + errors.slice(0, 3).join('；'));
        this._event(st, 'apply_rejected', { draftId: st.draftId, errors, source });
        this._writeState(st);
        const msg = '没应用：' + errors.slice(0, 2).join('；') + '。现用记忆没动；草稿作废，稍后会重新准备。';
        if (source !== 'qq') await this._notifyOnce(st, 'apply_rejected:' + st.draftId, '【Auto recall 应用被拒】' + msg);
        return { ok: false, message: msg };
      }

      // 备份 + 应用（失败自动恢复）
      const backupDir = join(this.paths.backups, st.draftId + '-' + stampFor(now));
      const files = manifest.files.map((f) => ({ kind: f.kind, target: f.target, source: f.source }));
      const backupInfo = [];
      try {
        mkdirSync(backupDir, { recursive: true });
        for (const f of files) {
          const targetPath = resolve(this.paths.memoryDir, f.target);
          if (!isInside(this.paths.memoryDir, targetPath)) throw new Error('目标越出 memory 目录：' + f.target);
          if (existsSync(targetPath)) {
            const dest = join(backupDir, f.target);
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(targetPath, dest);
            backupInfo.push({ target: f.target, existed: true });
          } else {
            backupInfo.push({ target: f.target, existed: false });
          }
        }
        writeFileSync(join(backupDir, 'backup-info.json'), JSON.stringify({
          draftId: st.draftId, baseline: st.baseline, draft: check.draft, files: backupInfo, createdAt: nowIso(now),
        }, null, 2), 'utf8');
      } catch (error) {
        const msg = '备份失败，未应用：' + shortError(error) + '。现用记忆没动。';
        this._failDraftLocked(st, cfg, '备份失败：' + shortError(error));
        this._event(st, 'backup_failed', { draftId: st.draftId, error: shortError(error), source });
        this._writeState(st);
        if (source !== 'qq') await this._notifyOnce(st, 'backup_failed:' + st.draftId, '【Auto recall 应用失败】' + msg);
        return { ok: false, message: msg };
      }

      st.status = 'applying';
      st.backupDir = backupDir;
      this._writeState(st);
      this._event(st, 'applying', { draftId: st.draftId, backupDir, source });

      try {
        for (const f of files) {
          const targetPath = resolve(this.paths.memoryDir, f.target);
          const content = readFileSync(resolve(st.draftDir, f.source), 'utf8');
          let next;
          if (f.target === 'MEMORY.md' || f.kind === 'replace') next = content;
          else {
            const existing = readTextOrNull(targetPath);
            next = existing === null || existing === ''
              ? content
              : existing.replace(/\s+$/, '') + '\n' + content;
          }
          writeAtomic(targetPath, next);
        }
        // 写后回读校验：live 必须等于草稿摘要
        const afterText = this._readCore();
        const afterCap = afterText === null ? null : capacityOf(afterText);
        if (!afterCap || afterCap.sha256 !== check.draft.sha256 || afterCap.chars !== check.draft.chars) {
          throw new Error('写后回读与草稿摘要不一致');
        }
        st.status = 'applied';
        st.lastApplied = {
          draftId: st.draftId,
          before: st.baseline,
          after: check.draft,
          backupDir,
          postSha: check.draft.sha256,
          appliedAt: nowIso(this.now()),
        };
        st.backupDir = backupDir;
        st.lastError = null;
        st.confirmCodeHash = null;
        st.confirmExpiresAt = null;
        st.suppressSha = check.draft.sha256;
        st.suppressUntil = this.now() + cfg.cooldownMs;
        this._writeState(st);
        this._event(st, 'applied', {
          draftId: st.draftId, before: st.baseline.chars, after: check.draft.chars,
          backupDir, source,
        });
        const reduced = st.baseline.chars - check.draft.chars;
        const msg = [
          '已应用：常驻记忆 ' + st.baseline.chars + ' → ' + check.draft.chars + ' 字（少 ' + reduced + ' 字）。',
          '备份在：' + backupDir,
          '要回滚：QQ 发「/记忆草稿 回滚」。',
        ].join('\n');
        if (source !== 'qq') {
          await this._notifyOnce(st, 'applied:' + st.draftId, '【Auto recall 已应用】' + msg);
        }
        return { ok: true, message: msg, before: st.baseline, after: check.draft, backupDir };
      } catch (error) {
        // 应用失败：立刻从备份恢复（尽最大努力），然后如实汇报。
        let restored = true;
        try {
          for (const b of backupInfo) {
            const targetPath = resolve(this.paths.memoryDir, b.target);
            if (b.existed) copyFileSync(join(backupDir, b.target), targetPath);
            else if (existsSync(targetPath)) unlinkSync(targetPath);
          }
          const cur = this._readCore();
          if (!cur || capacityOf(cur).sha256 !== st.baseline.sha256) restored = false;
        } catch { restored = false; }
        const reason = shortError(error);
        st.status = 'failed';
        st.lastError = '应用失败' + (restored ? '（已自动恢复原样）' : '（自动恢复未完全成功，请手动用备份恢复）') + '：' + reason;
        st.confirmCodeHash = null;
        st.confirmExpiresAt = null;
        st.suppressSha = st.baseline ? st.baseline.sha256 : null;
        st.suppressUntil = this.now() + cfg.cooldownMs;
        this._writeState(st);
        this._event(st, 'apply_failed', { draftId: st.draftId, error: reason, restored, backupDir, source });
        const msg = '应用失败' + (restored ? '，已自动恢复原样' : '，自动恢复未完全成功，请用备份恢复') + '：' + reason + '。备份：' + backupDir;
        if (source !== 'qq') await this._notifyOnce(st, 'apply_failed:' + st.draftId, '【Auto recall 应用失败】' + msg);
        return { ok: false, message: msg, restored, backupDir };
      }
    }).catch((error) => ({ ok: false, message: '处理失败：' + shortError(error) }));
  }

  async _rollbackLocked(st, cfg, now, source) {
    const last = st.lastApplied;
    if (!last || st.status !== 'applied') {
      return { ok: false, message: '没有可回滚的已应用草稿（状态：' + this._statusZh(st.status) + '）。备份目录：' + (st.backupDir || (last && last.backupDir) || '无') };
    }
    const curText = this._readCore();
    const curCap = curText === null ? null : capacityOf(curText);
    if (!curCap || curCap.sha256 !== last.postSha) {
      return {
        ok: false,
        message: '现用记忆在应用后又被改过，不能自动回滚（避免覆盖新改动）。备份在：' + last.backupDir + '，请人工比对恢复。',
      };
    }
    let info = null;
    try { info = JSON.parse(readFileSync(join(last.backupDir, 'backup-info.json'), 'utf8')); } catch { info = null; }
    if (!info || !Array.isArray(info.files)) {
      return { ok: false, message: '备份清单缺失，不能自动回滚。备份在：' + last.backupDir };
    }
    try {
      for (const b of info.files) {
        const targetPath = resolve(this.paths.memoryDir, b.target);
        if (!isInside(this.paths.memoryDir, targetPath)) throw new Error('目标越出 memory 目录：' + b.target);
        if (b.existed) copyFileSync(join(last.backupDir, b.target), targetPath);
        else if (existsSync(targetPath)) unlinkSync(targetPath);
      }
      const cur = this._readCore();
      if (!cur || capacityOf(cur).sha256 !== last.before.sha256) throw new Error('回滚后回读与基线不一致');
      st.status = 'rolled_back';
      st.lastError = null;
      st.lastApplied = { ...last, rolledBackAt: nowIso(now) };
      st.suppressSha = last.before.sha256;
      st.suppressUntil = now + cfg.cooldownMs;
      this._writeState(st);
      this._event(st, 'rolled_back', { draftId: last.draftId, backupDir: last.backupDir, source });
      const msg = '已回滚到应用前（' + last.before.chars + ' 字）。备份仍保留：' + last.backupDir + '。';
      if (source !== 'qq') await this._notifyOnce(st, 'rolled_back:' + last.draftId + ':' + stampFor(now), '【Auto recall 已回滚】' + msg);
      return { ok: true, message: msg };
    } catch (error) {
      this._event(st, 'rollback_failed', { draftId: last.draftId, error: shortError(error), source });
      this._writeState(st);
      return { ok: false, message: '回滚失败：' + shortError(error) + '。备份在：' + last.backupDir };
    }
  }

  _statusZh(status) {
    return ({
      idle: '空闲', opening: '正在开新会话', awaiting_draft: '等草稿', draft_ready: '草稿待确认',
      applying: '正在应用', applied: '已应用', rolled_back: '已回滚', failed: '失败', expired: '已过期',
    })[status] || status;
  }

  _statusLocked(st, cfg) {
    const liveText = this._readCore();
    const live = liveText === null ? null : capacityOf(liveText);
    const parts = [];
    if (live) parts.push('Auto recall：' + live.chars + ' 字（预警线 ' + cfg.triggerMin + '，硬上限 ' + cfg.triggerMax + '）');
    else parts.push('Auto recall：找不到 MEMORY.md');
    parts.push('状态：' + this._statusZh(st.status));
    if (st.status === 'draft_ready' && st.draftResult) {
      parts.push('草稿：' + st.baseline.chars + ' → ' + st.draftResult.chars + ' 字，确认码有效期至 ' + st.confirmExpiresAt);
    } else if (st.status === 'awaiting_draft' && st.openedAt) {
      parts.push('草稿会话已开：' + String(st.sessionId || '').slice(0, 8) + '（' + st.openedAt + '）');
    } else if (st.status === 'applied' && st.lastApplied) {
      parts.push('已应用：' + st.lastApplied.before.chars + ' → ' + st.lastApplied.after.chars + ' 字；备份 ' + st.lastApplied.backupDir);
    } else if (st.status === 'failed' || st.status === 'expired') {
      parts.push('原因：' + (st.lastError || '未知') + '；冷却到 ' + nowIso(st.suppressUntil || 0));
    }
    if (st.suppressUntil && this.now() < st.suppressUntil && ['failed', 'expired', 'idle', 'applied', 'rolled_back'].includes(st.status)) {
      parts.push('冷却到 ' + nowIso(st.suppressUntil));
    }
    const readyKey = 'ready:' + st.draftId;
    if (st.status === 'draft_ready' && !(st.notified || []).includes(readyKey)) {
      parts.push('⚠ 确认码还没送到你 QQ（原因：' + (st.notifyFailure ? st.notifyFailure.error : 'QQ 通知未发送')
        + '）；现用记忆没动。插件每 30 秒会自动重发，' + (st.confirmExpiresAt || '') + ' 前修好 QQ 通道仍能收到；'
        + '也可先检查 ' + SURFCORE_CONFIG_DEFAULT + ' 的 snowluma.accessToken 与 OneBot 端口。');
    } else if (st.notifyFailure) {
      parts.push('⚠ 最近一条 QQ 通知没发出去（' + st.notifyFailure.error + '）；现用记忆没动。');
    }
    return { ok: true, status: st.status, draftId: st.draftId, chars: live ? live.chars : null, message: parts.join('；') };
  }

  // 本机 HTTP 路由处理：POST JSON {action, code, source} → confirm()；GET → 状态。
  async handleHttp(req, res, readBody) {
    const sendJson = (code, payload) => {
      try {
        res.statusCode = code;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify(payload));
      } catch { /* 响应已发出时忽略 */ }
    };
    try {
      if (req.method === 'GET') {
        const out = await this.confirm({ action: 'status' });
        sendJson(200, out);
        return;
      }
      if (req.method !== 'POST') { sendJson(405, { ok: false, message: 'method not allowed' }); return; }
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      if (!body || typeof body !== 'object') body = {};
      const action = String(body.action || 'status');
      if (!['status', 'apply', 'dismiss', 'rollback'].includes(action)) {
        sendJson(400, { ok: false, message: '未知操作' });
        return;
      }
      const out = await this.confirm({ action, code: body.code, source: body.source || 'local' });
      sendJson(out.ok ? 200 : 400, out);
    } catch (error) {
      sendJson(500, { ok: false, message: shortError(error) });
    }
  }
}

export const __test = {
  sha256, capacityOf, extractAnchors, normalize, isInside, writeAtomic, readTextOrNull,
  buildDraftPrompt, AUTOSESSION_DEFAULTS,
};
