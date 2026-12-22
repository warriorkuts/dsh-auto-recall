// dsh-auto-recall — 跨会话持久记忆（OpenClaw 风格：Auto recall 常驻注入 + 归档记忆按需检索）
// 由动态插件 dshmem-3 原型固化而来；静态 host 插件，Node 原生 fs 直读直写。
//
// 布局（<dshHome>/memory/，默认 ~/.dsh/memory）：
//   MEMORY.md   Auto recall：每个会话系统提示常驻注入（order 60 节，同步读、永远新鲜）
//   notes/      归档记忆：一条一文件，front-matter（id/title/tags/created/updated）
//   index.json  元数据索引（list/search 的真相源；损坏时从 notes/ 重建）
import { readFile, writeFile, rename, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { readFileSync, readdirSync, statSync, appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildPersonaText,
  listPresets,
  readPersona,
  renderPersonaFile,
  normalizePersonaInput,
  personaPath,
  MAX_CUSTOM_TEXT,
  PRESETS,
} from './persona.js';
// [DSH 本地补丁] 归档检索换成 CJK 友好 BM25（search.js 纯函数，便于单测/替换）
import { rankNotes, duplicateCandidates, applyDecay, assessMatchConfidence } from './search.js';
// [DSH 本地补丁] 可选向量层（复用 SurfCore 本地 embedding 服务；不可用则纯 BM25）
import { resolveEmbeddingService, embedTexts, cosine, noteText, textHash } from './vector.js';
// [DSH 本地补丁 v10] QQ 侧记忆只读检索桥（v8 只读注入的按需补充，不写回）
import { searchQqMemory, formatQqHits } from './qq-bridge.js';
// [DSH 本地补丁 v11] 会话自动摄取（旁听 session/event，阈值触发抽取，写 notes/）
import { registerIngest } from './ingest.js';
// [autosession 2026-12-22] 常驻记忆到预警线时自动开草稿会话 + 主人确认后应用（只写草稿，不写 live）
import { AutosessionManager } from './autosession.js';

// 由 apply(ctx) 赋值；memory_autorecall 工具用它拦截草稿会话对 live 的误写。
let autosession = null;
// [DSH 本地补丁 v12 2026-12-05] 会话原文检索桥：memory/archive.db（tools/session-archive.mjs 建），
// 纯本地 FTS5 trigram，不调模型。714 题实测：留原文+关键词检索 654/714，抽取成笔记只有 309/714。
import { renderArchiveHits, archiveAvailable } from './archive.js';

export const name = 'dsh-auto-recall';
export const inject = ['tools', 'systemPrompt'];

// [DSH 本地补丁] Auto recall 常驻记忆容量口径（2026-12-22 用户拍板）：
//   硬上限 5000 字符：<=5000 允许写入；>5000 的 append/replace 在 atomicWrite 前拒绝，文件保持原样、绝不截断后落盘。
//   预警线 4800 字符：>=4800 写 core-capacity.log 并在工具返回里给出可读预警，仍允许写入 <=5000 的内容。
//   4000 / 4500 不是预警线，别再按旧档位报警。
//   字符数按 String.length（UTF-16 单元，与 fitCoreText 同口径）；字节数（UTF-8）只记录、不设阈值。
//   2000–3800 只是「瘦身候选目标」（B 方案），不是运行阈值。
// 口径来源分两级（2026-12-03 逐条核对）：
//   硬口径（官方/源码级）：Claude Code 官方文档建议单文件 ≤200 行，>4MiB 的文件直接跳过；
//     OpenAI Codex 默认 project_doc_max_bytes = 32768（32KiB），超出部分直接丢弃且不提示模型。
//   软口径（社区经验，仅参考）：某 4★ 评分 skill 的四档表 — 行 🟢<150/🟡150-400/🔴>400；
//     Bytes 🟢小(<6 KiB)/🟡中(6-16 KiB)/🔴大(>16 KiB)；分节 🟢<6/🟡6-10/🔴>10；Tokens 🟢<600/🟡600-2000/🔴>2000。
//     该仓库 2026-01-05 建库当天推送一次后即静止、无外部背书，不能当行业标准引用。
// 实测换算（别按"中文 3 字节/字"硬推）：本机 MEMORY.md 1.72 字节/字符（含大量 ASCII），
// 2493 字符 = 4.2KB；故上限 5000 字符 ≈ 8.4KB，远在 32KiB 硬截断之下。
// 读取回退：若文件已被外部改到 >5000，注入时 fitCoreText 仍会按行省略并显式标注（非静默），不会全量注入。
// 改这个值要同步 maintenance/gates.json 的 autorecall-quarterly-audit 阈值（threshold=4800 预警、硬上限 5000）。
const MAX_CORE_CHARS = 5000;
const CORE_WARN_CHARS = 4800;
function coreBytes(text) { return Buffer.byteLength(String(text ?? ''), 'utf8'); }
function coreCapacity(text) {
  const chars = String(text ?? '').length;
  const bytes = coreBytes(text ?? '');
  return { chars, bytes, limit: MAX_CORE_CHARS, warnAt: CORE_WARN_CHARS, warn: chars >= CORE_WARN_CHARS, over: chars > MAX_CORE_CHARS };
}
// [DSH 本地补丁 v11 · 容量守卫] >=4800 字符告警写日志；>5000 的写入由 coreWriteGuard 在写前拒绝，不自动裁。
// 参数接受整段文本（算字符+字节）或纯字符数（启动旧调用兼容）。
function warnCoreCapacity(value) {
  try {
    const isText = typeof value === 'string';
    const chars = isText ? value.length : (typeof value === 'number' ? value : 0);
    if (!(chars >= CORE_WARN_CHARS)) return;
    const bytes = isText ? coreBytes(value) : null;
    const p = join(dshHome(), 'maintenance', 'core-capacity.log');
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify({
      time: new Date().toISOString(),
      warn: 'core-capacity',
      chars,
      bytes,
      limit: MAX_CORE_CHARS,
      warnAt: CORE_WARN_CHARS,
      pct: Math.round((chars / MAX_CORE_CHARS) * 1000) / 10,
      over: chars > MAX_CORE_CHARS,
      hint: chars > MAX_CORE_CHARS
        ? 'Auto recall 常驻记忆 ' + chars + ' 字符，超过硬上限 ' + MAX_CORE_CHARS + '：写入会被拒绝且不落盘，请先精简或 remove 分节'
        : 'Auto recall 常驻记忆已用 ' + Math.round((chars / MAX_CORE_CHARS) * 100) + '%（' + chars + ' / ' + MAX_CORE_CHARS + ' 字符，预警线 ' + CORE_WARN_CHARS + '）；请精简 MEMORY.md，细节挪到归档记忆',
    }) + '\n', 'utf8');
  } catch { /* 日志写不了不影响主流程 */ }
}
// 写前容量护栏：只拦 append/replace 且结果 >5000；remove（缩容）永不拦。
// 返回 null=放行；返回字符串=可读拒绝原因（调用方直接返回，不落盘、不截断）。
function coreWriteGuard(action, nextText) {
  const cap = coreCapacity(nextText);
  if (action === 'remove') return null;
  if (action === 'append' || action === 'replace') {
    if (cap.chars > cap.limit) {
      return '写入被拒绝：Auto recall 常驻记忆将为 ' + cap.chars + ' 字符（' + cap.bytes + ' 字节），超过硬上限 ' + cap.limit
        + ' 字符 ' + (cap.chars - cap.limit) + ' 字符。文件未改动、未落盘（不做任何截断）。请先精简 MEMORY.md 或 remove 分节；建议降到 ≤ ' + cap.warnAt + ' 字符（预警线）。';
    }
    return null;
  }
  return '写入被拒绝：未知 action「' + action + '」，文件未改动。';
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh');
}
const corePath = () => join(dshHome(), 'memory', 'MEMORY.md');
const notesDir = () => join(dshHome(), 'memory', 'notes');
const indexPath = () => join(dshHome(), 'memory', 'index.json');
// [DSH 本地补丁 v3] 墓碑 id 记录：删除时追加，索引自愈据此发现「已删但索引还留着」的漂移
const tombstonesPath = () => join(dshHome(), 'memory', 'tombstones.json');
// [DSH 本地补丁 v12] 可逆删除：删除时把原文整体挪到 trash/<id>.md，墓碑只占位。
// 为什么不是「原地留 .bak」：notes/ 下任何 .md 都会被 rebuildIndex 当活笔记扫到，
// 备份必须放在索引不扫的目录；trash/ 不在 notes/ 里，且 memory_restore 会校验原文哈希。
const trashDir = () => join(dshHome(), 'memory', 'trash');
// 保留策略：只按天数清理，不按条数（条数上限会让「刚删的反而留不住」）。
const TRASH_RETAIN_DAYS = 90;

function sha256(text) { return createHash('sha256').update(String(text), 'utf8').digest('hex'); }

const TEMPLATE = [
  '# DSH Auto recall',
  '',
  '> 由 dsh-auto-recall 插件维护，并注入每个会话的系统提示。硬上限 5000 字符（超过拒绝写入）；到 4800 字符预警，请保持精炼。',
  '> 可用 memory_autorecall 工具增删改，也可手工编辑（插件每次组装时同步读取，立即可见）。',
  '',
  '## 用户',
  '- （长期有效的用户画像与偏好，用 memory_autorecall append 追加）',
  '',
  '## 环境',
  '- （机器、部署、常用路径等长期事实）',
  '',
  '## 项目',
  '- （进行中的项目、关键决策与约定）',
  '',
].join('\n');

// ---------- 纯函数 ----------
function noteSort(a, b) { return (b.created || '').localeCompare(a.created || '') }

// [DSH 本地补丁 v4 · 借鉴 DeepTutor services/memory/recall.py]
// 「多久以前」在这里算一次，输出给模型/人看。让模型自己对 ISO 时间戳做减法会算错，
// 而且每次渲染都重算一遍没有意义。返回空串表示时间不可解析（不要去猜）。
function whenText(iso, nowMs) {
  const t = Date.parse(String(iso || ''));
  if (!Number.isFinite(t)) return '';
  const days = Math.floor(((nowMs || Date.now()) - t) / 86400000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 30) return days + '天前';
  if (days < 365) return Math.floor(days / 30) + '个月前';
  return Math.floor(days / 365) + '年前';
}

// [DSH 本地补丁 v4] source 是单行字符串：parseNoteFile 按行切 key: value，
// 带换行会把 front-matter 解析坏，所以写入前就地压平。
// [DSH 本地补丁 v7] validUntil 判定：「这条记忆自己算不算过期」。
// 只做标注（检索结果与 memory_read 里加一句），不删不降权——过期不等于错，
// 经常是「当时是这么定的」，历史正好需要它。
function validUntilState(validUntil, nowMs) {
  const raw = String(validUntil || '').trim();
  if (!raw) return { expired: false, text: '' };
  const t = Date.parse(raw.length === 10 ? raw + 'T23:59:59' : raw);
  if (!Number.isFinite(t)) return { expired: false, text: '' };
  const now = nowMs || Date.now();
  const days = Math.ceil((t - now) / 86400000);
  if (t >= now) return { expired: false, text: days <= 1 ? '今天到期' : days + ' 天后到期' };
  return { expired: true, text: '已过期' };
}

function cleanSource(src) {
  const s = String(src == null ? '' : src).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > 200 ? s.slice(0, 200) + '…' : s;
}

// [DSH 本地补丁 v14 2026-12-07] refs：机器可读出处坐标（哪次会话的第几句原话）。
// 和 source（给人看的自由文本）并列存在：source 半年后可能看不懂，refs 能直接回 archive.db 捞原文。
// 格式固定 `<sid>#<seq>`，逗号分隔；单个 ref 去掉空白与逗号，防止把 front-matter 写坏。
const REF_RE = /^[^\s,#]+#\d+$/;
function cleanRefs(refs) {
  const list = Array.isArray(refs) ? refs : (typeof refs === 'string' ? refs.split(',') : []);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const s = String(raw == null ? '' : raw).replace(/[\s,]+/g, '');
    if (!s || !REF_RE.test(s) || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 20) break; // 一条记忆最多指 20 处，再多也不是「出处」而是搬家
  }
  return out;
}
function refsText(refs) { return cleanRefs(refs).join(', '); }
// 渲染用：只显示前 max 个，剩下的折成「等 N 处」，避免检索行被坐标撑长。
function refsBrief(refs, max = 3) {
  const list = cleanRefs(refs);
  if (!list.length) return '';
  const head = list.slice(0, max).join(' ');
  return list.length > max ? head + ' 等 ' + list.length + ' 处' : head;
}
function parseRefsLine(raw) {
  return cleanRefs(String(raw || '').split(','));
}

function parseNoteFile(text) {
  const out = { meta: {}, body: text };
  if (typeof text === 'string' && text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end >= 0) {
      const fm = text.slice(3, end);
      out.body = text.slice(end + 4).replace(/^\n+/, '');
      for (const line of fm.split('\n')) {
        const at = line.indexOf(':');
        if (at > 0) out.meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
      }
    }
  }
  return out;
}

function parseCoreSections(text) {
  const lines = String(text).split('\n');
  const header = [];
  const sections = [];
  let current = null;
  let body = [];
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current !== null) sections.push({ title: current, body: body.join('\n') });
      current = m[1];
      body = [];
    } else if (current !== null) {
      body.push(line);
    } else {
      header.push(line);
    }
  }
  if (current !== null) sections.push({ title: current, body: body.join('\n') });
  return { header: header.join('\n'), sections };
}

function renderCore(parsed) {
  let text = parsed.header;
  for (const s of parsed.sections) {
    const body = s.body.replace(/^\n+/, '').replace(/\n+\s*$/, '');
    text += '\n## ' + s.title + '\n' + (body ? body + '\n' : '');
  }
  return text;
}

function makeId(title, existing) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  const slug = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/g, '');
  const base = stamp + (slug ? '-' + slug : '');
  const taken = new Set(existing.map((n) => n.id));
  let candidate = base;
  let n = 2;
  while (taken.has(candidate)) { candidate = base + '-' + n; n++; }
  return candidate;
}

function noteFileText(meta, content) {
  // [DSH 本地补丁 v3] 可选元数据：factKey（同键取代）、importance（1~5）、
  // status / supersededBy / supersededAt（被取代只标记不删，memory_read 仍可读全）。
  let out = '---\n' +
    'id: ' + meta.id + '\n' +
    'title: ' + meta.title + '\n' +
    'tags: ' + ((meta.tags || []).join(', ')) + '\n' +
    'created: ' + meta.created + '\n' +
    'updated: ' + meta.updated + '\n';
  if (meta.factKey) out += 'factKey: ' + meta.factKey + '\n';
  if (typeof meta.importance === 'number') out += 'importance: ' + meta.importance + '\n';
  // [DSH 本地补丁 v4 · 借鉴 DeepTutor 脚注→L1 条目 id] 记下这条记忆是「从哪来的」：
  // 哪个会话、谁说的哪句话。没有出处的笔记半年后无法复核，只能盲信。
  if (meta.source) out += 'source: ' + cleanSource(meta.source) + '\n';
  // [DSH 本地补丁 v14] refs 必须能过 parseNoteFile 的行切分，所以压成单行逗号表。
  const refsLine = refsText(meta.refs);
  if (refsLine) out += 'refs: ' + refsLine + '\n';
  // [DSH 本地补丁 v7 · 时间戳三件套的第三件] validUntil：这条记忆「有效期到什么时候」。
  // created 已经有了，supersededBy 已经在 v3 里；缺的是「什么时候它自己就不算数了」——
  // 临时结论（「这周先用 X 方案」）不写有效期，三个月后会被当成现在的决定读进来。
  if (meta.validUntil) out += 'validUntil: ' + meta.validUntil + '\n';
  if (meta.status && meta.status !== 'active') out += 'status: ' + meta.status + '\n';
  if (meta.supersededBy) out += 'supersededBy: ' + meta.supersededBy + '\n';
  if (meta.supersededAt) out += 'supersededAt: ' + meta.supersededAt + '\n';
  // [DSH 本地补丁 v8 · 借鉴 WikiSkill「失败的修改可以回滚，失败的经验却不必丢掉」]
  // supersededReason：被取代的那条为什么不行。老账只标了「被谁取代」还没说「为什么不行」，
  // 补这句是为了下次别走同一条路（提案被拒也留教训）。单行，写前压平。
  if (meta.supersededReason) out += 'supersededReason: ' + cleanSource(meta.supersededReason) + '\n';
  return out + '---\n\n' + content + '\n';
}

// [DSH 本地补丁 v3] 重要度规则映射（不调 LLM）：
//   用户明确偏好/纠正 = 5，项目决策/环境事实 = 4，过程细节 = 3，其余 = 2。
function estimateImportance(title, content, tags) {
  const all = String(title || '') + '\n' + String(content || '') + '\n' + (Array.isArray(tags) ? tags.join(' ') : '');
  if (/(偏好|纠正|不要再|别再|永远|绝不|铁律|一定要|记住|禁止|禁用)/.test(all)) return 5;
  if (/(决策|决定|项目|环境|端口|路径|配置|版本|方案|结论|约定|迁移|部署|安装)/.test(all)) return 4;
  if (/(过程|排查|日志|细节|试了|失败|踩坑|临时)/.test(all)) return 3;
  return 2;
}

// [DSH 本地补丁] 同义词表：<dshHome>/memory/synonyms.json 的 groups 数组，
// 每组装一组近义/中英对照词，查询其中任意一个都会扩展到整组。按 mtime 缓存。
let synCache = { key: '', map: null };
function loadSynonyms() {
  try {
    const p = join(dshHome(), 'memory', 'synonyms.json');
    const st = statSync(p);
    const key = String(st.mtimeMs) + ':' + st.size;
    if (synCache.key === key) return synCache.map;
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    const map = new Map();
    for (const group of (Array.isArray(raw.groups) ? raw.groups : [])) {
      if (!Array.isArray(group)) continue;
      const words = group.filter((s) => typeof s === 'string' && s.trim());
      for (const a of words) {
        const others = words.filter((b) => b !== a).join(' ');
        map.set(a, (map.get(a) || []).concat(others));
      }
    }
    synCache = { key, map };
    return map;
  } catch { synCache = { key: '', map: null }; return null; }
}

// 检索主体在 search.js：rankNotes（BM25）/ duplicateCandidates（写时查重）

// prompt 组装对 {{variable}} 严格插值——注入前把字面 {{ 拆开，避免撞变量语法
function sanitize(text) { return String(text).split('{{').join('{ {') }

// ---------- fs 辅助 ----------
function readFileSyncOrNull(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}

async function atomicWrite(path, content) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, path);
}

// ---------- 可逆删除（trash） ----------
// 一条 trash 文件同时承担「备份」和「元数据」两个角色：front-matter 记哈希/删除时间，
// 正文是**原始笔记全文**（连 front-matter 一起），恢复时逐字节写回，不做任何重排。
function trashFile(id) { return join(trashDir(), id + '.md'); }

async function writeTrashEntry(note, originalText) {
  const text = [
    '---',
    'id: ' + note.id,
    'title: ' + (note.title || note.id),
    'deletedAt: ' + new Date().toISOString(),
    'sha256: ' + sha256(originalText),
    'size: ' + originalText.length,
    '---',
    '',
    originalText,
  ].join('\n');
  await atomicWrite(trashFile(note.id), text);
}

async function readTrashEntry(id) {
  const text = await readFile(trashFile(id), 'utf8');
  const parsed = parseNoteFile(text);
  return {
    meta: parsed.meta,
    body: parsed.body,
    ok: !parsed.meta.sha256 || parsed.meta.sha256 === sha256(parsed.body),
  };
}

async function listTrash() {
  let names = [];
  try { names = await readdir(trashDir()); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    try {
      const parsed = parseNoteFile(await readFile(join(trashDir(), name), 'utf8'));
      out.push({ id: parsed.meta.id || name.slice(0, -3), title: parsed.meta.title || '', deletedAt: parsed.meta.deletedAt || '' });
    } catch { /* 坏文件跳过 */ }
  }
  return out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
}

/** 过期清理：只删超过 TRASH_RETAIN_DAYS 的，返回删掉的条数（activate 时跑一次 + 每次删除时顺手跑）。 */
async function pruneTrash(log = null) {
  const cutoff = Date.now() - TRASH_RETAIN_DAYS * 86400_000;
  let names = [];
  try { names = await readdir(trashDir()); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    const full = join(trashDir(), name);
    try {
      const st = await stat(full);
      if (st.mtimeMs >= cutoff) continue;
      await unlink(full);
      removed++;
    } catch { /* 单个失败不影响其余 */ }
  }
  if (removed > 0 && log) { try { log('trash：清理 ' + removed + ' 条超过 ' + TRASH_RETAIN_DAYS + ' 天的删除备份'); } catch { /* ignore */ } }
  return removed;
}

// ---------- 写入门禁（v13） ----------
// 起因：自动摄取 + memory_write 都能写，缺省没有任何门槛。低质量条目（乱码、复读、
// 只抄标题、几行无信息量占位）会挤占 notes/ 并污染检索，而它们一旦写进来只能靠人肉清。
// 设计原则：**只拦确定的垃圾，不拦"看起来不重要"的内容**——重要度判断是启发式，
// 宁可放过一条弱记忆，也不能悄悄丢掉一条真事实。
const MIN_CONTENT_CHARS = 24;
// 每日写入配额：默认 120，DSH_MEMORY_DAILY_WRITES 可覆盖（0 = 不限制）。
// 为什么是配额而不是限速：真正的问题是"一整夜摄取跑飞了把库灌满"，配额能兜住总量。
const DAILY_WRITE_LIMIT = (() => {
  const n = Number(process.env.DSH_MEMORY_DAILY_WRITES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120;
})();
const quotaPath = () => join(dshHome(), 'maintenance', 'memory-write-quota.json');

/** 内容质量门禁。返回 '' 表示通过，否则返回给模型的拒绝原因（要可执行）。 */
function validateNoteInput(title, content) {
  const body = String(content || '').trim();
  const plain = body.replace(/[#>*\-`|\[\]()]/g, ' ').replace(/\s+/g, ' ').trim();
  if (plain.length < MIN_CONTENT_CHARS) {
    return '正文只有 ' + plain.length + ' 字，少于 ' + MIN_CONTENT_CHARS + ' 字下限。'
      + '如果这真是长期有效的事实，请补一句「它是什么 + 为什么重要 + 出处」，否则不值得占一条归档。';
  }
  // 乱码：Unicode 替换符或连续问号方块（常见于编码错误 / 二进制被当文本读取）
  const bad = (body.match(/\uFFFD/g) || []).length;
  if (bad >= 2) return '正文含 ' + bad + ' 个解码失败字符（U+FFFD），是乱码。请重新用 UTF-8 文本写入。';
  // 复读：同一行重复 ≥3 次，或整段只有 1~2 种字符反复
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 3) {
    const uniq = new Set(lines);
    if (uniq.size === 1) return '正文是同一行重复 ' + lines.length + ' 次，没有信息量。';
    if (uniq.size <= 2 && lines.length >= 6) return '正文 ' + lines.length + ' 行里只有 ' + uniq.size + ' 种内容，疑似复读/占位。';
  }
  const chars = new Set(plain.replace(/\s/g, '').split(''));
  if (chars.size <= 3 && plain.length > MIN_CONTENT_CHARS) return '正文只由 ' + chars.size + ' 种字符组成，疑似占位符而不是内容。';
  // 正文只是把标题又抄一遍（差 20% 以内）
  const t = String(title || '').replace(/\s+/g, '').split('');
  if (t.length >= 8 && plain.replace(/\s/g, '').indexOf(t.join('')) >= 0 && plain.replace(/\s/g, '').length <= t.length * 1.2) {
    return '正文基本只是重复标题，没有补充任何事实。请写清「结论 + 依据/出处」。';
  }
  return '';
}

// 配额记账放在 maintenance/（不在 memory/ 里，免得被当记忆文件扫到）。
async function consumeWriteQuota() {
  if (DAILY_WRITE_LIMIT <= 0) return { ok: true, used: 0 };
  const today = new Date().toISOString().slice(0, 10);
  let state = { date: '', used: 0 };
  try {
    const raw = JSON.parse(await readFile(quotaPath(), 'utf8'));
    if (raw && raw.date === today) state = { date: today, used: Number(raw.used) || 0 };
    else state = { date: today, used: 0 };
  } catch { state = { date: today, used: 0 }; }
  if (state.used >= DAILY_WRITE_LIMIT) {
    return { ok: false, used: state.used, limit: DAILY_WRITE_LIMIT };
  }
  state.used += 1;
  try { await atomicWrite(quotaPath(), JSON.stringify(state, null, 2)); } catch { /* 记账失败不阻塞写入 */ }
  return { ok: true, used: state.used, limit: DAILY_WRITE_LIMIT };
}

async function rebuildIndex() {
  const out = [];
  let entries = [];
  // [DSH 本地补丁 v5] 行为信号（lastAccessAt / lastInjectAt）只存在 index.json 里，不在笔记文件中。
  // 重建前先记住旧索引的这些字段，重建后按 id 贴回去，否则一次自愈就把曝光轮转记录清零，
  // 轮转退化成「永远注入同一批」。（v4 加的 source 写在 md 里，所以能重建；这两个不行。）
  const prior = new Map();
  try {
    const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
    for (const n of (Array.isArray(raw.notes) ? raw.notes : [])) {
      if (n && typeof n.id === 'string') prior.set(n.id, n);
    }
  } catch { /* 旧索引不可读 → 没有可继承的行为信号 */ }
  try { entries = await readdir(notesDir()); } catch { return out; }
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    try {
      const text = await readFile(join(notesDir(), name), 'utf8');
      const parsed = parseNoteFile(text);
      if (parsed.meta.deleted === 'true') continue; // 墓碑文件不复活
      const id = name.slice(0, -3);
      const entry = {
        id,
        title: parsed.meta.title || id,
        tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
        created: parsed.meta.created || '',
        updated: parsed.meta.updated || parsed.meta.created || '',
        size: text.length,
      };
      // [DSH 本地补丁 v3] 重建索引时保住 v3 元数据，否则漂移自愈会把取代关系/重要度清零
      const imp = Number(parsed.meta.importance);
      if (Number.isFinite(imp)) entry.importance = imp;
      if (parsed.meta.factKey) entry.factKey = parsed.meta.factKey;
      if (parsed.meta.status) entry.status = parsed.meta.status;
      if (parsed.meta.supersededBy) entry.supersededBy = parsed.meta.supersededBy;
      if (parsed.meta.supersededAt) entry.supersededAt = parsed.meta.supersededAt;
      // [DSH 本地补丁 v8] 被取代原因也要能重建，否则索引自愈一次教训就没了
      if (parsed.meta.supersededReason) entry.supersededReason = parsed.meta.supersededReason;
      // [DSH 本地补丁 v7] 有效期也要能重建，否则索引自愈一次就丢
      if (parsed.meta.validUntil) entry.validUntil = parsed.meta.validUntil;
      // [DSH 本地补丁 v4] 出处也要保住，否则索引漂移自愈后「这条为什么会被记住」就断了
      if (parsed.meta.source) entry.source = parsed.meta.source;
      // [DSH 本地补丁 v14] 指针也要能重建，否则索引自愈一次 refs 就静默丢（和 source 同理）
      const refs = parseRefsLine(parsed.meta.refs);
      if (refs.length) entry.refs = refs;
      // [DSH 本地补丁 v5] 行为信号没有 md 来源，只能从旧索引继承（见函数顶部 prior）
      const oldEntry = prior.get(id);
      if (oldEntry) {
        if (oldEntry.lastAccessAt) entry.lastAccessAt = oldEntry.lastAccessAt;
        if (oldEntry.lastInjectAt) entry.lastInjectAt = oldEntry.lastInjectAt;
      }
      out.push(entry);
    } catch { /* 跳过无法解析的文件 */ }
  }
  return out.sort(noteSort);
}

// [DSH 本地补丁] 索引自愈：index.json 与 notes/ 漂移时重建并落盘。
// 原实现只在 JSON 解析失败时重建，导致「文件在、索引漏」的笔记对 search/list 永久不可见。
// [DSH 本地补丁] 索引写入串行化：memory_search 触发的自愈重建与 memory_write 可能并发，
// 后写覆盖会丢掉刚写入的一条。串行 + 重建前复查，避免静默丢记忆。
let indexChain = Promise.resolve();
function serialIndex(job) {
  const p = indexChain.then(job, job);
  indexChain = p.then(() => undefined, () => undefined);
  return p;
}

async function persistIndex(notes) {
  return serialIndex(async () => {
    try { await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes }, null, 2)); }
    catch (e) { console.error('dsh-auto-recall: 写回索引失败', e); }
  });
}

// 自愈专用：真正落盘前再读一次索引，把「重建时还不存在、随后被 memory_write 写进来」的条目补回。
// 关键区别：索引里多出来的 id 是否保留，看**磁盘上有没有对应文件**，而不是一律放弃重建
// （一律放弃会被一个幽灵 id 永久卡死自愈，2026-11-15 审计发现）。
async function persistHealed(notes) {
  return serialIndex(async () => {
    try {
      let cur = [];
      try {
        const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
        cur = Array.isArray(raw.notes) ? raw.notes : [];
      } catch { /* 索引不可读 → 照常重建 */ }
      const healedIds = new Set(notes.map((n) => n.id));
      const merged = notes.slice();
      for (const n of cur) {
        if (!n || typeof n.id !== 'string' || healedIds.has(n.id)) continue;
        try {
          const text = await readFile(join(notesDir(), n.id + '.md'), 'utf8');
          if (parseNoteFile(text).meta.deleted === 'true') continue; // 墓碑不进索引
          merged.push(n); // 并发窗口里刚写入的，文件在 → 保留
        } catch { /* 幽灵 id（文件不存在）→ 丢弃 */ }
      }
      merged.sort(noteSort);
      await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: merged }, null, 2));
    } catch (e) { console.error('dsh-auto-recall: 自愈写回索引失败', e); }
  });
}

async function healIndex(notes) {
  try {
    const files = (await readdir(notesDir())).filter((n) => n.endsWith('.md'));
    const fileIds = new Set(files.map((n) => n.slice(0, -3)));
    const indexIds = new Set(notes.map((n) => n.id));
    let drift = false;
    for (const id of indexIds) if (!fileIds.has(id)) { drift = true; break; }
    // [DSH 本地补丁 v3] 已删除（墓碑）的 id 若还留在索引里，也视为漂移 → 强制重建。
    // 之前只靠「目录 mtime 比索引新」来发现，删除后索引被其他操作刷新过就永远漏掉。
    if (!drift) {
      try {
        const raw = JSON.parse(await readFile(tombstonesPath(), 'utf8'));
        const ids = Array.isArray(raw.ids) ? raw.ids : [];
        for (const id of ids) if (indexIds.has(id)) { drift = true; break; }
      } catch { /* 无墓碑记录 → 跳过 */ }
    }
    if (!drift) {
      for (const id of fileIds) {
        if (indexIds.has(id)) continue;
        try {
          const text = await readFile(join(notesDir(), id + '.md'), 'utf8');
          if (parseNoteFile(text).meta.deleted !== 'true') { drift = true; break; }
        } catch { drift = true; break; }
      }
    }
    if (!drift) {
      // 廉价的名称级检查通过后再看时间戳：notes/ 比 index.json 新，说明有人手改过目录
      // （新建文件、或把某条改写成墓碑）。此时逐条核对 front-matter，把已墓碑的 id 剔除。
      try {
        const [dirStat, idxStat] = await Promise.all([stat(notesDir()), stat(indexPath())]);
        if (dirStat.mtimeMs > idxStat.mtimeMs + 1000) {
          const liveIds = new Set();
          for (const name of files) {
            try {
              const text = await readFile(join(notesDir(), name), 'utf8');
              if (parseNoteFile(text).meta.deleted !== 'true') liveIds.add(name.slice(0, -3));
            } catch { drift = true; break; }
          }
          if (!drift) for (const id of indexIds) if (!liveIds.has(id)) { drift = true; break; }
        }
      } catch { /* stat 失败 → 跳过深度检查 */ }
    }
    if (!drift) return notes;
    console.warn('dsh-auto-recall: index.json 与 notes/ 漂移，自动重建索引');
    const rebuilt = await rebuildIndex();
    await persistHealed(rebuilt);
    return rebuilt;
  } catch { return notes; }
}

async function loadIndex() {
  let notes = null;
  try {
    const raw = await readFile(indexPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.notes)) {
      notes = parsed.notes.filter((n) => n && typeof n.id === 'string').sort(noteSort);
    }
  } catch { /* 缺失或损坏 → 从 notes/ 重建 */ }
  if (notes === null) {
    const rebuilt = await rebuildIndex();
    await persistHealed(rebuilt);
    return rebuilt;
  }
  return healIndex(notes);
}

// [DSH 本地补丁 v6 · 正文缓存] 检索/查重要看全文，旧实现每次调用都重读并重解析 207 个 .md，
// 实测 memory_search 每次都吃满 p50 33.9ms / p95 45.8ms，其中大半是读盘+正则解析。
// 笔记文件只在 memory_write / 索引重建时变化，按 stat 的 mtimeMs+size 失效即可；
// 并发读盘（16 路）把冷启动那一次从串行 RTT 里救出来。失效永不误判：文件一改 key 就变。
const bodiesCache = new Map(); // id -> { key, body }
const BODY_CONCURRENCY = 16;

async function readBodyCached(note) {
  const file = join(notesDir(), note.id + '.md');
  const st = await stat(file);
  const key = String(st.mtimeMs) + ':' + st.size;
  const hit = bodiesCache.get(note.id);
  if (hit && hit.key === key) return hit.body;
  const text = await readFile(file, 'utf8');
  const body = parseNoteFile(text).body;
  bodiesCache.set(note.id, { key, body });
  return body;
}

async function loadBodies(notes) {
  const map = new Map();
  const list = Array.isArray(notes) ? notes : [];
  for (let i = 0; i < list.length; i += BODY_CONCURRENCY) {
    const slice = list.slice(i, i + BODY_CONCURRENCY);
    const bodies = await Promise.all(slice.map((n) => readBodyCached(n).catch(() => '')));
    slice.forEach((n, j) => map.set(n.id, bodies[j]));
  }
  // 缓存只留还活着的 id：长期运行下墓碑/删掉的笔记不该一直占内存
  if (bodiesCache.size > list.length * 2 + 64) {
    const live = new Set(list.map((n) => n.id));
    for (const id of Array.from(bodiesCache.keys())) if (!live.has(id)) bodiesCache.delete(id);
  }
  return map;
}

// [DSH 本地补丁] 向量检索（可选）：复用 SurfCore 本地 Embedding 服务（bge-small-zh，512 维），
// 向量缓存在 memory/vectors.json；文本 hash 变了才重算。服务不可用 → 返回 null，退回纯 BM25。
const vectorsPath = () => join(dshHome(), 'memory', 'vectors.json');
const VECTOR_BATCH = 24;
let vecCache = { key: '', data: null };

async function loadVectorCache() {
  try {
    const st = await stat(vectorsPath());
    const key = String(st.mtimeMs) + ':' + st.size;
    if (vecCache.key === key && vecCache.data) return vecCache.data;
    const raw = JSON.parse(await readFile(vectorsPath(), 'utf8'));
    const data = {
      model: String(raw.model || ''),
      dim: Number(raw.dim) || 0,
      notes: (raw.notes && typeof raw.notes === 'object') ? raw.notes : {},
    };
    vecCache = { key, data };
    return data;
  } catch {
    vecCache = { key: '', data: null };
    return { model: '', dim: 0, notes: {} };
  }
}

async function buildVectorScores(query, notes, bodies) {
  const service = await resolveEmbeddingService(dshHome());
  if (!service) return null;
  const cache = await loadVectorCache();
  const want = new Map();
  for (const n of notes) want.set(n.id, noteText(n, bodies.get(n.id)));
  const need = [];
  for (const [id, text] of want) {
    const cur = cache.notes[id];
    if (!cur || cur.h !== textHash(text)) need.push(id);
  }
  if (need.length) {
    for (let i = 0; i < need.length; i += VECTOR_BATCH) {
      const batch = need.slice(i, i + VECTOR_BATCH);
      const vecs = await embedTexts(service, batch.map((id) => want.get(id)));
      batch.forEach((id, j) => {
        cache.notes[id] = { h: textHash(want.get(id)), v: (vecs[j] || []).map((x) => Math.round(x * 1e4) / 1e4) };
      });
    }
    const ids = new Set(notes.map((n) => n.id));
    for (const id of Object.keys(cache.notes)) if (!ids.has(id)) delete cache.notes[id];
    cache.model = service.model;
    const first = cache.notes[need[0]];
    if (first && Array.isArray(first.v)) cache.dim = first.v.length;
    vecCache = { key: '', data: cache };
    await atomicWrite(vectorsPath(), JSON.stringify({ model: cache.model, dim: cache.dim, notes: cache.notes }));
  }
  const qv = (await embedTexts(service, [query]))[0];
  const out = new Map();
  for (const n of notes) {
    const cur = cache.notes[n.id];
    if (cur && Array.isArray(cur.v)) out.set(n.id, cosine(qv, cur.v));
  }
  return out;
}

async function vectorStatus() {
  let service = null;
  try { service = await resolveEmbeddingService(dshHome()); } catch { /* 忽略 */ }
  if (!service) return '未启用（找不到 SurfCore embedding-service.json，检索只用 BM25）';
  const cache = await loadVectorCache();
  let notes = [];
  try { notes = await loadIndex(); } catch { /* 忽略 */ }
  let have = 0;
  for (const n of notes) if (cache.notes[n.id]) have++;
  return service.model + ' / 已缓存 ' + have + '/' + notes.length + ' 条' + (cache.dim ? '（' + cache.dim + ' 维）' : '（尚未建缓存）');
}

// [DSH 本地补丁 v3] 三因子权重可用环境变量覆盖：DSH_MEMORY_DECAY_WEIGHTS="1,1,1"
// （依次为 relevance, recency, importance）；DSH_MEMORY_DECAY=0 可整体退回纯相关度排序。
function decayWeights() {
  const raw = process.env.DSH_MEMORY_DECAY_WEIGHTS;
  if (!raw) return undefined;
  const parts = String(raw).split(/[,:\s]+/).map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  return { relevance: parts[0], recency: parts[1], importance: parts[2] };
}

// 命中即刷新 lastAccessAt（衰减时钟 = 上次「被检索」，不是写入时间）。
// 只写 index.json：索引重建时该字段会缺失、退回 created，不影响正确性，只影响精度。
async function touchAccess(ids, nowIso) {
  if (!ids || !ids.length) return;
  try {
    await serialIndex(async () => {
      let cur = [];
      try {
        const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
        cur = Array.isArray(raw.notes) ? raw.notes : [];
      } catch { return; }
      const set = new Set(ids);
      let changed = false;
      for (const n of cur) {
        if (!n || !set.has(n.id)) continue;
        if (n.lastAccessAt === nowIso) continue;
        n.lastAccessAt = nowIso;
        changed = true;
      }
      if (!changed) return;
      await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: cur }, null, 2));
    });
  } catch { /* 刷新失败不影响检索结果 */ }
}

// [DSH 本地补丁 v5 · 曝光轮换] 记录「这几条被注入进 prompt 了」，供下一轮轮转挑选。
// 与 touchAccess 的区别：access = 被 memory_search/read 命中（主动找），inject = 被自动列进提示（被动露脸）。
// 只写 index.json，不碰笔记文件（每天几十次注入，写 md 会把笔记目录刷成噪音）。
// 节流 60s：注入发生在每次组装 prompt 时，没必要每轮都落盘；丢一次不影响轮转正确性。
let injectQueue = new Set();
let injectFlushAt = 0;
// [v7] force=true 跳过节流：每个会话只在「挑选时」调用一次，写入量很低，必须立即落盘，
// 否则同一分钟内开的第二个会话会读到旧的 lastInjectAt，轮转挑的还是同一批（已被实测复现）。
function touchInject(ids, force = false) {
  if (!ids || !ids.length) return;
  for (const id of ids) injectQueue.add(id);
  if (!force && Date.now() - injectFlushAt < 60000) return;
  injectFlushAt = Date.now();
  const batch = Array.from(injectQueue);
  injectQueue = new Set();
  const stamp = new Date().toISOString();
  serialIndex(async () => {
    try {
      let cur = [];
      try {
        const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
        cur = Array.isArray(raw.notes) ? raw.notes : [];
      } catch { return; }
      const set = new Set(batch);
      let changed = false;
      for (const n of cur) {
        if (!n || !set.has(n.id)) continue;
        if (n.lastInjectAt === stamp) continue;
        n.lastInjectAt = stamp;
        changed = true;
      }
      if (changed) await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: cur }, null, 2));
    } catch { /* 曝光记录失败不影响注入 */ }
  });
}

// 写串行化：同进程多 agent 并发写也按序落盘
let tail = Promise.resolve();
function enqueue(job) {
  const run = tail.then(job, job);
  tail = run.then(() => undefined, () => undefined);
  return run;
}

function errText(e) { return '操作失败：' + (e && e.message ? e.message : String(e)); }

/** 读取并限制请求体大小（防误用），返回 UTF-8 文本。 */
function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体过大')); try { req.destroy(); } catch { /* 忽略 */ } return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// [DSH 本地补丁 v7] 从 systemPrompt 组装上下文里取会话 id（context.agent.session.id）。
// 任何一层缺失都返回 undefined，调用方退回不冻结行为。
function sessionIdOf(context) {
  try {
    const id = context && context.agent && context.agent.session && context.agent.session.id;
    return typeof id === 'string' && id ? id : undefined;
  } catch { return undefined; }
}

// ---------- 召回节（同步读，每次模型组装永远新鲜） ----------
// [DSH 本地补丁 v3] Auto recall 常驻记忆预算：按行截断（不再切半个字），并显式标注溢出多少、去哪读全文。
function fitCoreText(core, budget = MAX_CORE_CHARS) {
  if (core.length <= budget) return { text: core, note: '' };
  const lines = core.split('\n');
  const head = [];
  let used = 0;
  const reserve = 200; // 给溢出提示留位置
  for (const line of lines) {
    const add = (head.length ? 1 : 0) + line.length;
    if (used + add > budget - reserve) break;
    head.push(line);
    used += add;
  }
  let text = head.join('\n');
  if (text.length > budget - reserve) text = text.slice(0, budget - reserve);
  const omittedLines = lines.length - head.length;
  const omittedChars = Math.max(0, core.length - text.length);
  return {
    text,
  note: '\n（Auto recall 常驻记忆超出 ' + budget + ' 字符预算：另有 ' + omittedLines + ' 行 / 约 ' + omittedChars
      + ' 字未注入，完整内容见 ' + corePath() + '；被省略部分不算已读，需要时读文件或用 memory_autorecall 精简）',
  };
}

// [DSH 本地补丁 v3] 归档索引预算：按「重要度→新旧」挑选，超出时显式报告条数与字数。
// [DSH 本地补丁 v5 · 曝光轮换] 旧实现按「重要度→创建时间」取 8 条。实测 199 条活跃笔记里
// 187 条没有 importance 字段（退化成 2 分），11 条 4 分永远占满 8 个位置 → 其余 188 条
// 永远进不了 prompt。而模型没见过标题就不会去 memory_search，等于永久隐身。
// 现在把 8 个位置拆成两池：HOT_SLOTS 条「重要/新近」+ 其余给「最久没被注入过」的轮转池。
// 轮转池按 lastInjectAt 升序排（从未注入过的排最前，同批再按重要度→新旧），
// 保证老笔记按轮次露脸，同时真的重要的（4 分）每轮都在。
const RECENT_LIMIT = 8;
const RECENT_BUDGET = 1600;
const HOT_SLOTS = 4;
function pickRecentNotes(notes) {
  const lineOf = (n) => '- [' + n.id + '] ' + n.title + ((n.tags && n.tags.length) ? '  #' + n.tags.join(' #') : '');
  // 热池：重要度 → 新旧
  const hot = notes.slice().sort((a, b) => (b.importance || 2) - (a.importance || 2) || noteSort(a, b));
  // 轮转池：从未注入（无 lastInjectAt）的最先；其次注入时间早的；
  // 同一批（比如从没注入过的那 188 条）按重要度 → 创建时间正序，从最老的开始补，
  // 这样轮转真的会把「沉底的老笔记」捞上来，而不是又变成「最新的那几条」。
  const rotate = notes.slice().sort((a, b) => {
    const ta = a.lastInjectAt || '';
    const tb = b.lastInjectAt || '';
    if (ta !== tb) return ta < tb ? -1 : 1;
    return (b.importance || 2) - (a.importance || 2) || noteSort(b, a);
  });
  const picked = [];
  const seen = new Set();
  let used = 0;
  const take = (n) => {
    if (!n || picked.length >= RECENT_LIMIT || seen.has(n.id)) return false;
    const line = lineOf(n);
    if (used + line.length + 1 > RECENT_BUDGET) return false;
    picked.push(n);
    seen.add(n.id);
    used += line.length + 1;
    return true;
  };
  let hotTaken = 0;
  for (const n of hot) {
    if (hotTaken >= HOT_SLOTS) break;
    if (take(n)) hotTaken++;
  }
  for (const n of rotate) { if (picked.length >= RECENT_LIMIT) break; take(n); }
  // 极端情况（笔记数很少 / 预算卡住）：热池补齐
  for (const n of hot) { if (picked.length >= RECENT_LIMIT) break; take(n); }
  picked.sort(noteSort);
  const pickedIds = new Set(picked.map((n) => n.id));
  let omittedChars = 0;
  let omitted = 0;
  for (const n of notes) {
    if (pickedIds.has(n.id)) continue;
    omitted++;
    omittedChars += Number(n.size) || lineOf(n).length;
  }
  return { lines: picked.map(lineOf).join('\n'), omitted, omittedChars, ids: Array.from(pickedIds) };
}

// [DSH 本地补丁 v7 · P0-1 会话冻结] 同一会话内 4 条轮转索引只挑一次，之后复用同一段文本。
// 原因：系统提示每次组装都会重算；轮转每次换 4 条标题会让 system prompt 前缀每分钟变一次，
// DeepSeek 磁盘缓存只认从第 0 个 token 起相同的前缀 → 其后全部历史按未命中价重付（实测 38% 输入 token）。
// 冻结粒度 = 会话：同会话内前缀稳定；跨会话（新会话 = 新 sessionId）仍按轮转池露脸，老笔记照样轮到。
// 内存 Map，进程重启即清空（重启后各会话各挑一次，可接受）。上限 200 个会话，超出清最早的。
const frozenRecent = new Map(); // sessionId -> { lines, omitted, omittedChars }
const FROZEN_LIMIT = 200;
// [DSH 本地补丁 v7 · P3] 归档地图只在小时粒度刷新：写入一条归档不再立刻改变系统提示。
let archiveMapCache = { hour: '', text: '' };
// [DSH 本地补丁 2026-11-19 · 前缀缓存] 归档地图同一会话内冻结：
// 「归档 N 条（…→…）」这行在 systemPrompt 里，写一条归档就改字节会让整段历史重付。
// 会话内首次算完就锁定，跨会话（新 sessionId）才重新取。
const frozenArchiveMap = new Map(); // sessionId -> mapText
const FROZEN_MAP_LIMIT = 200;

function buildSectionText(sessionId) {
  try {
    let core = '';
    const coreRaw = readFileSyncOrNull(corePath());
    if (coreRaw !== null) core = coreRaw.trim();
    let coreNote = '';
    const fitted = fitCoreText(core, MAX_CORE_CHARS);
    core = fitted.text;
    coreNote = fitted.note;
    let notes = [];
    const indexRaw = readFileSyncOrNull(indexPath());
    if (indexRaw) {
      try {
        const p = JSON.parse(indexRaw);
        if (p && Array.isArray(p.notes)) notes = p.notes.filter((n) => n && typeof n.id === 'string').sort(noteSort);
      } catch { /* 索引损坏时本节不列归档，工具侧会重建 */ }
    }
    // 索引里可能有还没被自愈清掉的幽灵 id：注入节只列磁盘上真实存在的笔记
    if (notes.length) {
      try {
        const files = new Set(readdirSync(notesDir()).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)));
        notes = notes.filter((n) => files.has(n.id));
      } catch { /* notes/ 不可读 → 保留原样 */ }
    }
    // [DSH 本地补丁 v15 · 2026-12-07 只砍尾巴] 归档地图与最近归档默认不再注入。
    // 依据 maintenance/patches/dsh-auto-recall-20261207-tailcut.md 的实测：
    //   1) 尾巴（归档地图 + 最近 8 条）实测 1393 字符 ≈ 905 token，占整块 16.4%；
    //   2) 120 条真实原话 vs 注入的 8 条，只有 20% 有重叠 → 80% 的会话里这 8 条与当下无关；
    //   3) memory_search 真实使用率 0.19%（107/57181），且 49.2% 的 memory_read 读的是
    //      「注入块里已有的 id」→ 动态检索替代注入只省 10~11%，还砍掉索引入口，故不做。
    // 只砍尾巴、不补动态注入；保留两个显式开关，需要时一键开回来：
    //   DSH_MEMORY_MAP=1    → 恢复归档地图段
    //   DSH_MEMORY_RECENT=1 → 恢复最近归档 8 条 + 轮转曝光记录
// Auto recall 常驻记忆正文（MEMORY.md）、回复风格段、共享记忆块、使用政策、memory_* 工具与
    // archive.db 检索全部不受影响（本改动只动这两段的拼接）。
    const mapOn = process.env.DSH_MEMORY_MAP === '1';
    const recentOn = process.env.DSH_MEMORY_RECENT === '1';
    // v7 P3：归档地图按小时缓存（同一小时内文本不变，避免每写一条就改前缀）
    const hourKey = new Date().toISOString().slice(0, 13);
    let mapText = '';
    if (mapOn && sessionId && frozenArchiveMap.has(sessionId)) {
      mapText = frozenArchiveMap.get(sessionId);
    } else if (mapOn && archiveMapCache.hour === hourKey) {
      mapText = archiveMapCache.text;
      if (sessionId) {
        if (frozenArchiveMap.size >= FROZEN_MAP_LIMIT) frozenArchiveMap.delete(frozenArchiveMap.keys().next().value);
        frozenArchiveMap.set(sessionId, mapText);
      }
    } else if (mapOn && notes.length) {
      const tagCount = new Map();
      for (const n of notes) for (const t of (n.tags || [])) tagCount.set(t, (tagCount.get(t) || 0) + 1);
      const topTags = [...tagCount.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8).map(([t, c]) => t + '×' + c).join(' · ');
      let oldest = '';
      let latest = '';
      for (const n of notes) {
        const d = (n.created || '').slice(0, 10);
        if (!d) continue;
        if (!oldest || d < oldest) oldest = d;
        if (!latest || d > latest) latest = d;
      }
      mapText = '归档 ' + notes.length + ' 条' + (oldest ? '（' + oldest + ' → ' + latest + '）' : '')
        + (topTags ? '；高频标签：' + topTags : '')
        + '。全量标签用 memory_list；具体细节用 memory_search。';
      archiveMapCache = { hour: hourKey, text: mapText };
      if (sessionId && mapText) {
        if (frozenArchiveMap.size >= FROZEN_MAP_LIMIT) frozenArchiveMap.delete(frozenArchiveMap.keys().next().value);
        frozenArchiveMap.set(sessionId, mapText);
      }
    }
    // [DSH 本地补丁 v15 · 2026-12-07 只砍尾巴] 默认不注入最近归档，也不再记曝光轮转。
    // 开关 DSH_MEMORY_RECENT=1 时行为与 v7 完全一致（同会话冻结 + touchInject）。
    let recent = '';
    let overflowLine = '';
    if (recentOn) {
      // [DSH 本地补丁 v7 · P0-1] 同会话冻结：已挑过就直接复用，不再重新轮转。
      let frozen = sessionId ? frozenRecent.get(sessionId) : undefined;
      if (!frozen) {
        const recentPick = pickRecentNotes(notes);
        // [DSH 本地补丁 v5] 记下本轮露脸的 id，下一轮轮转才会轮到别人（节流落盘，不影响本次注入）
        try { touchInject(recentPick.ids, Boolean(sessionId)); } catch { /* 曝光记录失败不影响注入 */ }
        frozen = {
          lines: recentPick.lines,
          omitted: recentPick.omitted,
          omittedChars: recentPick.omittedChars,
        };
        if (sessionId) {
          if (frozenRecent.size >= FROZEN_LIMIT) frozenRecent.delete(frozenRecent.keys().next().value);
          frozenRecent.set(sessionId, frozen);
        }
      }
      recent = frozen.lines;
      overflowLine = frozen.omitted > 0
        ? '另有 ' + frozen.omitted + ' 条（约 ' + frozen.omittedChars + ' 字）本轮没轮到露脸：4 个位置给重要/新近，4 个位置按「最久没被注入」轮转。需要时用 memory_search / memory_list。'
        : '';
    }
    const persona = buildPersonaText();
    return [
      '# Auto recall',
      '',
      // [DSH 本地补丁 v16] v15 起默认不再列归档索引/最近记忆（省常驻 token），原文案「归档记忆仅列索引」已不成立
      '你在本机的所有会话共享以下持久记忆。Auto recall 常驻注入；归档记忆不常驻，需要时用 memory_search / memory_read 检索。',
      '',
      '## Auto recall（MEMORY.md）',
      sanitize(core) || '（空）',
      coreNote,
      ...(persona ? ['', '## 回复风格（用户设置）', sanitize(persona)] : []),
      ...(mapText ? ['', '## 归档地图', mapText] : []),
      // [v15 只砍尾巴] 两段都关时不输出标题，避免留下空壳标题白占 token。
      ...(recentOn
        ? ['', '## 最近归档记忆（4 条重要/新近 + 4 条久未曝光轮转，最多 8 条）', recent || '（暂无归档记忆）',
           ...(overflowLine ? [overflowLine] : [])]
        : []),
      '',
      '## 使用政策',
      '- 当用户表达长期偏好、纠正你的做法、给出长期有效的环境/项目事实或重要决策时：立即用 memory_write（归档）或 memory_autorecall（写进 Auto recall）保存，不要等用户要求。',
      '- 保存的内容必须自包含：未来会话看不到当前对话，要写清楚背景。',
      '- 不要保存：一次性细节、敏感信息（密码/凭据/token）、能从代码或文件轻易恢复的信息。',
      '- 需要回忆细节时主动 memory_search；需要浏览时 memory_list。',
      '- 用户要求改变回复风格时：用 persona 工具（action=set 切预设 / action=custom 写自定义），不要写进 MEMORY.md。',
    ].join('\n');
  } catch {
    return '（跨会话记忆：暂不可用）';
  }
}

// ---------- 共享记忆块（v8 · 只读引用 SurfCore 记忆卡） ----------
// [DSH 本地补丁 v8] 把 SurfCore 侧 memory-card-prompt-qq.md（每 QQ 消息注入的裁剪版，约 4.3KB）
// 以「只读引用」形式注入到客户端系统提示里，让两边共享同一份经历。
// 硬约束（DeepSeek 自动前缀缓存）：system prompt 任何字节一变，后面全部历史重付。
// 所以：同一会话首次组装时读一次并冻结，会话中途即使文件 mtime 变化也绝不改写已冻结内容；
// 跨会话（新 sessionId）才会读到新内容。拿不到 sessionId 时退回进程内 memo（重启才刷新）。
// 只读：这段文字明确标注「引用，不在这里改」；写记忆仍走 memory_write。不做双向同步。
const SHARED_CARD_MAX_CHARS = 6000;
const SHARED_OWNER_PRIVATE_KEY = 'private:464659947';
const SHARED_FROZEN_LIMIT = 200;
const sharedCardPath = () => {
  const env = process.env.DSH_SHARED_MEMORY_CARD;
  if (env) return env;
  return 'G:\\dsh-home\\surfcore\\characters\\char-yandere1\\memory\\memory-card-prompt-qq.md';
};
const frozenShared = new Map(); // sessionId -> 冻结文本（已经过 sanitize 之前的原文）
let sharedProcessMemo = null;   // 无 sessionId 时的进程级冻结

function readSharedCardRaw() {
  // 断路器：任何失败（不存在 / 读错 / 空）都返回 ''，绝不抛出
  try {
    const cardPath = sharedCardPath();
    // 安全边界（2026-12-21 主人确认）：只读取 owner 464659947 私聊的渲染块；
    // 群聊/他人私聊记忆不得进入 DSH 客户端。旧版只有全局 prompt 文件时仅在其旁无分组文件可回退。
    const groupsFile = join(dirname(cardPath), 'memory-card-prompt-qq-groups.json');
    const groupsRaw = readFileSyncOrNull(groupsFile);
    let text = '';
    if (groupsRaw !== null) {
      const parsed = JSON.parse(String(groupsRaw));
      const own = parsed && parsed.blocks ? parsed.blocks[SHARED_OWNER_PRIVATE_KEY] : '';
      text = typeof own === 'string' ? own.trim() : '';
    } else {
      const raw = readFileSyncOrNull(cardPath);
      text = raw === null ? '' : String(raw).trim();
    }
    if (!text) return '';
    if (text.length > SHARED_CARD_MAX_CHARS) {
      return text.slice(0, SHARED_CARD_MAX_CHARS) + '\n…（共享记忆超出 ' + SHARED_CARD_MAX_CHARS + ' 字符上限，已截断；完整内容见 SurfCore 记忆卡文件）';
    }
    return text;
  } catch { return ''; }
}

function buildSharedText(sessionId) {
  try {
    let body;
    if (sessionId) {
      if (frozenShared.has(sessionId)) body = frozenShared.get(sessionId);
      else {
        body = readSharedCardRaw();
        if (frozenShared.size >= SHARED_FROZEN_LIMIT) frozenShared.delete(frozenShared.keys().next().value);
        frozenShared.set(sessionId, body);
      }
    } else {
      if (sharedProcessMemo === null) sharedProcessMemo = readSharedCardRaw();
      body = sharedProcessMemo;
    }
    if (!body) return '';
    return [
      '## 共享记忆（来自 SurfCore，只读）',
      '以下是 QQ 侧的记忆卡，属于同一个你的经历，供参考。这里是只读引用：不要以为可以在这里改它；要新增归档仍用 memory_write。',
      sanitize(body),
    ].join('\n');
  } catch { return ''; }
}

// ---------- 写入入口（工具与自动摄取共用） ----------
/**
 * 写一条归档记忆。
 *
 * memory_write 工具和 lib/ingest.js（会话自动摄取）都走这里：
 * 同一条 enqueue 串行队列 → 判重提示 → atomicWrite notes/<id>.md → 同 factKey 的旧条标记 superseded
 * → 重建索引。判重只提示不拦截（写入方自己决定要不要写）。
 *
 * @param {{title:string, content:string, tags?:string[], factKey?:string, importance?:number, source?:string}} input
 * @returns {Promise<{id:string, importance:number, superseded:string[], dupes:{id:string,title:string}[]}>}
 */
export async function writeNoteInternal(input) {
  const title = typeof input.title === 'string' ? input.title.replace(/\s+/g, ' ').trim() : '';
  const content = typeof input.content === 'string' ? input.content : '';
  if (!title || !content.trim()) throw new Error('title 和 content 均不能为空');
  // [DSH 本地补丁 v13] 质量门禁：只拦确定的垃圾（乱码/复读/空占位/只抄标题）。
  // 返回 rejected 而不是抛错：摄取这条路把「被拒」当跳过，不当失败（免得日志里一片写失败）。
  const rejection = validateNoteInput(title, content);
  if (rejection) return { id: '', importance: 0, superseded: [], dupes: [], rejected: rejection };
  const tags = Array.isArray(input.tags)
    ? input.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : [];
  const factKey = typeof input.factKey === 'string' ? input.factKey.trim() : '';
  const importance = typeof input.importance === 'number' && input.importance >= 1 && input.importance <= 5
    ? Math.round(input.importance)
    : estimateImportance(title, content, tags);
  const source = cleanSource(input.source);
  // [DSH 本地补丁 v14] 机器可读出处坐标（session-xxx#seq 列表）
  const refs = cleanRefs(input.refs);
  // [DSH 本地补丁 v7] 可选失效时间（ISO 或 YYYY-MM-DD）。空 = 长期有效。
  const validUntil = typeof input.validUntil === 'string' ? input.validUntil.trim() : '';
  // [DSH 本地补丁 v8] 新条取代旧条时，附一句「旧条当初为什么不行」留给老账。
  const supersededReason = typeof input.supersededReason === 'string' ? input.supersededReason.trim() : '';

  return enqueue(async () => {
    // [DSH 本地补丁 v13] 每日配额：兜「一整夜摄取跑飞把库灌满」，超了就明确拒绝并给出解法。
    const quota = await consumeWriteQuota();
    if (!quota.ok) {
      return {
        id: '', importance: 0, superseded: [], dupes: [], rejected:
          '今日写入已达配额 ' + quota.limit + ' 条（maintenance/memory-write-quota.json）。'
          + '这不是错误：配额是为了防止某一夜摄取跑飞把库灌满。真要突破请设环境变量 DSH_MEMORY_DAILY_WRITES，'
          + '或确实重要的话明天再写。',
      };
    }
    const existing = await loadIndex();
    let dupes = [];
    try {
      dupes = duplicateCandidates(existing, await loadBodies(existing), title, content);
    } catch { /* 查重失败不阻塞写入 */ }
    const id = makeId(title, existing);
    const now = new Date().toISOString();
    const meta = { id, title, tags, created: now, updated: now, importance, size: 0, lastAccessAt: now };
    if (factKey) meta.factKey = factKey;
    if (source) meta.source = source;
    if (refs.length) meta.refs = refs;
    if (validUntil) meta.validUntil = validUntil;
    const fileText = noteFileText(meta, content);
    meta.size = fileText.length;
    await atomicWrite(join(notesDir(), id + '.md'), fileText);
    // [DSH 本地补丁 v3] 同 factKey 的旧条目：只标记 superseded（保留文件与历史）
    const superseded = [];
    if (factKey) {
      const key = factKey.toLowerCase();
      for (const old of existing) {
        if (!old || old.id === id || !old.factKey || String(old.factKey).toLowerCase() !== key) continue;
        if (old.status === 'superseded') continue;
        try {
          const oldParsed = parseNoteFile(await readFile(join(notesDir(), old.id + '.md'), 'utf8'));
          const oldMeta = {
            id: old.id,
            title: old.title,
            tags: old.tags || [],
            created: old.created,
            updated: now,
            importance: old.importance,
            factKey: old.factKey,
            source: old.source,
            // [DSH 本地补丁 v14] 旧条被取代时重写 front-matter，refs 必须带上，否则一取代就丢指针
            refs: (old.refs && old.refs.length) ? old.refs : parseRefsLine(oldParsed.meta.refs),
            validUntil: old.validUntil,
            status: 'superseded',
            supersededBy: id,
            supersededAt: now,
            // [DSH 本地补丁 v8] 失败经验不丢：新条带来的「旧条为什么不行」写进老账。
            supersededReason: cleanSource(supersededReason || ('被 [' + id + '] ' + title + ' 取代')),
          };
          await atomicWrite(join(notesDir(), old.id + '.md'), noteFileText(oldMeta, oldParsed.body));
          old.status = 'superseded';
          old.supersededBy = id;
          old.supersededAt = now;
          old.supersededReason = oldMeta.supersededReason;
          if (oldMeta.refs && oldMeta.refs.length) old.refs = oldMeta.refs;
          old.updated = now;
          superseded.push(old.id);
        } catch { /* 单条标记失败不影响新条落盘 */ }
      }
    }
    const notes = [meta, ...existing].sort(noteSort);
    await persistIndex(notes);
    return { id, importance, superseded, dupes };
  });
}

// ---------- 六个记忆工具 ----------
const outputText = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] };

const toolDefs = [
  {
    name: 'memory_write',
    description: '保存一条归档记忆（episodic note），跨所有会话持久。适用：用户偏好/纠正、项目决策、环境事实、重要结论等未来会话可能需要的内容。内容要自包含（未来会话看不到当前对话）。保存后立刻进入索引，所有会话可用 memory_search 检索。强烈建议同时填 source：写下这条记忆的出处（谁在什么时候、因为哪句话/哪个文件），它是未来复核这条记忆真伪的唯一线索。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title: { type: 'string', description: '简短标题（用于生成文件名与检索）' },
        content: { type: 'string', description: '记忆正文，自包含，可多行 Markdown' },
        tags: { type: 'array', items: { type: 'string' }, description: '可选标签数组，便于检索' },
        factKey: { type: 'string', description: '可选：事实键（「对象.方面」，如「QQ代理.地址」）。同键写入时旧条只标记 superseded、不删除，检索降权但仍可 memory_read。' },
        supersededReason: { type: 'string', description: '可选：配合 factKey 用——新条取代旧条时，写一句「旧的那条当初为什么不行」，留作教训。失败经验不丢，下次别走同一条路。' },
        importance: { type: 'integer', description: '可选：重要度 1~5（不填按规则推断：偏好/纠正=5、决策/环境=4、过程=3、其余=2）' },
        source: { type: 'string', description: '可选但强烈建议：这条记忆的出处，单行。写清「谁说/在哪看到 → 原话或文件路径」，例如「用户 2026-11-16 会话内：『不要再动 C 盘』」或「G:\\\\dsh-home\\\\AGENTS.md:12」。' },
        refs: { type: 'array', items: { type: 'string' }, description: '可选但强烈建议：机器可读出处坐标，格式「会话id#消息序号」，如 "session-573ecda4-…#1234"。memory_search 的「会话原文」块末尾括号里就是现成的坐标，直接抄过来。有 refs 就能拿原话回来复核；source 是给人看的自由文本，refs 是给程序用的。' },
        validUntil: { type: 'string', description: '可选：有效期截止（ISO 时间或 YYYY-MM-DD）。只给「会过时」的结论用（临时方案、待验证判断、当周口径）——到点后检索会标「已过期」。长期有效的偏好/环境事实不要填。' },
      },
      required: ['title', 'content'],
    },
    output: outputText,
    async execute(args) {
      const title = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim() : '';
      const content = typeof args.content === 'string' ? args.content : '';
      if (!title || !content.trim()) return '保存失败：title 和 content 均不能为空。';
      const tags = Array.isArray(args.tags)
        ? args.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
        : [];
      const factKey = typeof args.factKey === 'string' ? args.factKey.trim() : '';
      const supersededReason = typeof args.supersededReason === 'string' ? args.supersededReason.trim() : '';
      const importance = typeof args.importance === 'number' && args.importance >= 1 && args.importance <= 5
        ? Math.round(args.importance)
        : estimateImportance(title, content, tags);
      const source = cleanSource(args.source);
      const refs = cleanRefs(args.refs);
      const validUntil = typeof args.validUntil === 'string' ? args.validUntil.trim() : '';
      try {
        const r = await writeNoteInternal({ title, content, tags, factKey, supersededReason, importance, source, refs, validUntil });
        if (r.rejected) return '未写入：' + r.rejected;
        const dupHint = r.dupes.length
          ? '\n注意：与已有记忆高度相似，建议先 memory_read 核对该条、补充差异后重新写入：\n'
            + r.dupes.map((d) => '  - [' + d.id + '] ' + d.title).join('\n')
          : '';
        const supHint = r.superseded.length
          ? '\n已取代 ' + r.superseded.length + ' 条同 factKey（' + factKey + '）旧记忆：' + r.superseded.join('、') + '（旧条仍可 memory_read，检索时降权）'
          : '';
        const srcHint = source ? '' : '\n提示：未填 source（出处）。半年后没人知道这条是从哪句话来的，建议补 memory_write 时写上。';
        const refHint = refs.length ? '' : '\n提示：未填 refs（机器可读坐标）。只写 source 的话，半年后要回原文只能人工翻会话；建议把「会话原文」块末尾的 会话id#序号 抄进 refs。';
        return '已保存归档记忆 [' + r.id + '] ' + title + (tags.length ? ' #' + tags.join(' #') : '') + '（重要度 ' + r.importance + (validUntil ? '，有效期至 ' + validUntil : '') + '）' + (refs.length ? '，出处坐标 ' + refs.length + ' 处' : '') + '。已进入索引，所有会话可见。' + dupHint + supHint + srcHint + refHint;
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_autorecall',
    description: '编辑 Auto recall 的常驻记忆 MEMORY.md——它在每个会话的系统提示里常驻注入，务必保持精炼。action=append 在指定分节末尾追加要点；action=replace 用 text 整体替换指定分节；action=remove 删除指定分节。适合：用户画像/偏好、环境事实、项目约定这类需要"每次都记得"的长期信息。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['append', 'replace', 'remove'], description: 'append=追加到分节末尾；replace=整体替换分节；remove=删除分节' },
        section: { type: 'string', description: '分节名（MEMORY.md 里的 ## 标题），如：用户 / 环境 / 项目' },
        text: { type: 'string', description: '要写入的内容（append/replace 时必填）' },
      },
      required: ['action', 'section'],
    },
    output: outputText,
    async execute(args, exec) {
      // [autosession] 草稿会话只准写草稿目录：禁止它用工具改 live 的常驻记忆。
      if (autosession && autosession.isDraftSession(exec?.agent?.session?.id)) {
        return '拒绝：当前是记忆瘦身草稿会话，只能把候选产物写到它自己的草稿目录，不能修改 live 的 Auto recall 常驻记忆。';
      }
      const action = args.action;
      if (action !== 'append' && action !== 'replace' && action !== 'remove') {
        return '编辑失败：action 必须是 append / replace / remove。';
      }
      const section = typeof args.section === 'string' ? args.section.trim() : '';
      const text = typeof args.text === 'string' ? args.text : '';
      if (!section) return '编辑失败：section 不能为空。';
      if ((action === 'append' || action === 'replace') && !text.trim()) return '编辑失败：append/replace 需要提供 text。';
      try {
        return await enqueue(async () => {
          let raw = null;
          try { raw = await readFile(corePath(), 'utf8'); } catch { /* 不存在 → 用模板 */ }
          const parsed = parseCoreSections(raw !== null ? raw : TEMPLATE);
          const target = parsed.sections.find((s) => s.title.toLowerCase() === section.toLowerCase());
          const titles = parsed.sections.map((s) => s.title).join('、') || '（无）';
          if (action === 'remove') {
            if (!target) return '删除失败：找不到分节「' + section + '」。现有分节：' + titles;
            parsed.sections = parsed.sections.filter((s) => s !== target);
          } else if (action === 'append') {
            if (target) target.body = (target.body.replace(/\s+$/, '') ? target.body.replace(/\s+$/, '') + '\n' : '') + text;
            else parsed.sections.push({ title: section, body: text });
          } else {
            if (!target) return '替换失败：找不到分节「' + section + '」。现有分节：' + titles;
            target.body = text;
          }
          const next = renderCore(parsed);
          // [2026-12-22 容量护栏] 写前检查：append/replace 结果 >5000 直接返回可读拒绝，不调用 atomicWrite（文件保持原样）。
          const blocked = coreWriteGuard(action, next);
          if (blocked) return blocked;
          await atomicWrite(corePath(), next);
          warnCoreCapacity(next);
          // [autosession] 达到预警线（>=4800 且 <=5000）时异步开草稿会话；不阻塞本轮工具结果。
          try { if (autosession) autosession.onCapacity(next.length); } catch { /* 忽略 */ }
          const verb = action === 'append' ? '追加' : (action === 'replace' ? '替换' : '删除');
          const cap = coreCapacity(next);
          let warn = '';
          if (action === 'remove' && cap.over) {
            warn = '（提醒：当前 ' + cap.chars + ' 字符仍超过硬上限 ' + MAX_CORE_CHARS + '；remove 属于缩容，已放行；后续 append/replace 需先降到 ≤ ' + MAX_CORE_CHARS + ' 字符）';
          } else if (cap.warn) {
            warn = '（预警：Auto recall 常驻记忆 ' + cap.chars + ' 字符 / ' + cap.bytes + ' 字节，已达预警线 ' + CORE_WARN_CHARS + '；硬上限 ' + MAX_CORE_CHARS + '，超过硬上限的 append/replace 会被拒绝且不落盘，建议尽快精简）';
          }
          // 成功文案只在真正 >=预警线 时才带预警字样；正常（<4800）只报硬上限/当前占用，避免 4799 被误判为预警。
          // 注意：verify 的 WARN_RE 是 /预警|警告|⚠|warn/i，普通成功文案不得出现这些词或 4800。
          return '已' + verb + ' Auto recall 分节「' + section + '」。当前 Auto recall ' + cap.chars + ' 字符 / ' + cap.bytes + ' 字节（硬上限 ' + MAX_CORE_CHARS + '）。' + warn;
        });
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_search',
    description: '按关键词检索归档记忆（标题/标签/正文），返回相关度排序的摘要。需要回忆过往会话保存的细节时主动使用。默认每条只给一行摘要 + 截断片段；需要完整命中片段传 full=true，需要正文用 memory_read。结果末尾还会附「会话原文」命中（全量历史原话，带日期，最多 3 条），适合找某天具体说过什么。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '检索关键词，可多个（空格分隔）' },
        limit: { type: 'integer', description: '最多返回条数，默认 8' },
        full: { type: 'boolean', description: '可选：默认 false=精简（命中片段截断 120 字符）；true=完整命中片段。正文一律用 memory_read 取。' },
      },
      required: ['query'],
    },
    output: outputText,
    async execute(args) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return '搜索失败：query 不能为空。';
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 30) : 8;
      const full = args.full === true;
      // [DSH 本地补丁 v12] 会话原文命中最先算：即使笔记一条没有，也能从全量历史里捞回原话。
      // 每次最多 3 条 × 160 字，成本可控；库不存在时返回 null，行为与打补丁前完全一致。
      let archiveBlock = null;
      try { archiveBlock = renderArchiveHits(query, { limit: 3 }); } catch { archiveBlock = null; }
      try {
        const notes = await loadIndex();
        const bodies = await loadBodies(notes);
        const nowMs = Date.now();
        const opts = {
          synonyms: loadSynonyms(),
          now: nowMs,
          weights: decayWeights(),
          decay: process.env.DSH_MEMORY_DECAY !== '0',
        };
        let semantic = false;
        try {
          const vec = await buildVectorScores(query, notes, bodies);
          if (vec) { opts.vectors = vec; semantic = true; }
        } catch { /* 向量服务不可用 → 纯关键词 */ }
        // [DSH 本地补丁 v3.1] rankNotes 内部会先按衰减分 slice 到 limit，若直接传 limit，
        // 被 ×0.3 降权的 superseded 旧条根本没机会进入阈值/豁免判断。而真实库里弱相关条目
        // 很多（limit=4 时第 16 名仍 50+ 分），4 倍窗口也不够，所以直接给全量候选，
        // 过滤（阈值 25% + 取代豁免）后再截到 limit（rankNotes 本来就要给全部文档打分）。
        const candLimit = Math.min(notes.length, 500);
        const hits = rankNotes(notes, bodies, query, candLimit, opts);
        if (hits.length === 0) {
          if (archiveBlock) return archiveBlock + '\n\n（归档笔记里没有匹配「' + query + '」的条目；以上是会话原文命中）';
          return '没有匹配「' + query + '」的记忆。可尝试其他关键词，或用 memory_list 浏览全部。';
        }
        // 相关度截断：低于最高分 25% 的基本是噪声，宁可少给几条也不刷屏。
        // 例外：被 factKey 取代的旧条整体 ×0.3 降权后容易被阈值吞掉，但若它本身是强命中
        // （惩罚前得分 ≥ 最高条的 60%），就保留下来并打「⚠已被取代」，保证「降权但仍可检索」。
        const topScore = hits[0].score;
        const topRaw = Number.isFinite(hits[0].relScore) ? hits[0].relScore : topScore;
        const isExempt = (h) => h.note.status === 'superseded'
          && Number.isFinite(h.relScore) && h.relScore >= topRaw * 0.6;
        const passed = hits.filter((h) => h.score >= topScore * 0.25 || isExempt(h));
        // 豁免项按降权后的分数排在最后，直接 slice 会被截掉：先给豁免项留位，再补普通命中。
        const exempt = passed.filter(isExempt);
        const normal = passed.filter((h) => !isExempt(h)).slice(0, Math.max(1, limit - exempt.length));
        const kept = [...normal, ...exempt].sort((a, b) => b.score - a.score);
        // [DSH 本地补丁 v10 2026-12-03] 弱匹配闸：top 既没有多字/短语命中、余弦也低于阈值时，
        // 如实说「没找到直接相关」，只留 3 条最接近的做参考。依据：372 条真实归档 × 16 query 实测，
        // 真命中 top-cos 0.58~0.70、无匹配噪声 0.28~0.53；25% 分数阈值无判别力（分数区间重叠）。
        // 阈值可用 DSH_MEMORY_MIN_COS 覆盖；关掉本闸：DSH_MEMORY_MIN_COS=0。
        const conf = assessMatchConfidence(hits, { query });
        const weak = conf.weak;
        const keptFinal = weak ? kept.slice(0, Math.min(3, kept.length)) : kept;
        // [DSH 本地补丁 v3] 命中即刷新衰减时钟（上次被检索时间）
        await touchAccess(keptFinal.map((h) => h.note.id), new Date(nowMs).toISOString());
        const lines = keptFinal.map((hit) => {
          // [DSH 本地补丁 v6] 默认精简：片段截 120 字符、命中词最多 5 个。
          // 实测一次回忆 2,551 字符/8 条，而真实用法通常只要其中 1~2 条，其余是付费噪音；
          // full=true 恢复原始完整片段，正文仍走 memory_read（那段 8,000 字符上限才是贵的地方）。
          const snippet = full
            ? hit.snippet
            : (hit.snippet.length > 120 ? hit.snippet.slice(0, 120) + '…' : hit.snippet);
          const matched = hit.matched.slice(0, full ? 8 : 5).join(' ');
          return '[' + hit.note.id + '] ' + hit.note.title + '（' + (hit.note.created || '').slice(0, 10) + (whenText(hit.note.created) ? '，' + whenText(hit.note.created) : '') + '）'
            + ((hit.note.tags && hit.note.tags.length) ? '  #' + hit.note.tags.join(' #') : '')
            + (hit.note.status === 'superseded' ? '  ⚠已被 [' + (hit.note.supersededBy || '?') + '] 取代' : '')
            + (hit.note.status === 'superseded' && hit.note.supersededReason ? '（原因：' + String(hit.note.supersededReason).slice(0, 40) + '）' : '')
            + (validUntilState(hit.note.validUntil, nowMs).expired ? '  ⚠已过期（有效期至 ' + hit.note.validUntil + '）' : '')
            // [DSH 本地补丁 v14] 出处坐标直接跟在标题行后面：检索时就能判断「这条要不要回原文核」
            + (refsBrief(hit.note.refs) ? '  ↳ ' + refsBrief(hit.note.refs) : '')
            + '\n  命中：' + matched
            + '\n  ' + snippet;
        });
        if (weak) {
          return '没有找到与「' + query + '」直接相关的记忆（最高余弦 ' + (conf.cos || 0).toFixed(2)
            + ' < 阈值 ' + conf.minCos + '，且没有多字词/整串命中）。下面 ' + keptFinal.length
            + ' 条只是最接近的，仅供参考，不要当结论用。\n建议换关键词，或用 memory_list 浏览全部 ' + notes.length + ' 条。\n\n'
            + lines.join('\n\n')
            + (archiveBlock ? '\n\n' + archiveBlock : '');
        }
        return '共命中 ' + hits.length + ' 条，展示相关度最高的 ' + keptFinal.length + ' 条（相关度阈值 25%，' + (semantic ? 'BM25 + 语义' : '纯关键词') + '，三因子衰减排序'
          + (full ? '' : '，片段已截断，完整片段用 full=true，正文用 memory_read') + '）：\n\n' + lines.join('\n\n')
          + (archiveBlock ? '\n\n' + archiveBlock : '');
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_read',
    description: '按 id 读取一条归档记忆的完整内容。id 来自 memory_list / memory_search 的结果（或注入索引里的 [id]）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '记忆 id（可带 .md 后缀；支持唯一前缀匹配）' },
      },
      required: ['id'],
    },
    output: outputText,
    async execute(args) {
      const ref = typeof args.id === 'string' ? args.id.trim() : '';
      if (!ref) return '读取失败：id 不能为空。可用 memory_list 获取 id。';
      try {
        const notes = await loadIndex();
        const clean = ref.replace(/\.md$/, '');
        let matches = notes.filter((n) => n.id === clean);
        if (matches.length === 0) matches = notes.filter((n) => n.id.indexOf(clean) === 0);
        if (matches.length === 0) return '未找到记忆「' + ref + '」。可用 memory_list 浏览全部 ' + notes.length + ' 条归档记忆。';
        if (matches.length > 1) return 'id 有歧义，候选：\n' + matches.map((n) => '- [' + n.id + '] ' + n.title).join('\n');
        const note = matches[0];
        let text = '';
        try {
          text = await readFile(join(notesDir(), note.id + '.md'), 'utf8');
        } catch (e) {
          return '记忆 [' + note.id + '] 在索引中存在但文件读取失败：' + errText(e);
        }
        const parsed = parseNoteFile(text);
        // [DSH 本地补丁 v4] 输出出处：优先读文件里的 source（权威），退回首索引里的。
        const src = cleanSource(parsed.meta.source || note.source);
        // [DSH 本地补丁 v14] 指针优先读文件（权威），退回首索引
        const readRefs = cleanRefs(parsed.meta.refs).length ? parseRefsLine(parsed.meta.refs) : cleanRefs(note.refs);
        const rel = whenText(note.created);
        let out = '[' + note.id + '] ' + note.title + '\n创建：' + note.created + (rel ? '（' + rel + '）' : '')
          + ((note.tags && note.tags.length) ? '\n标签：' + note.tags.join(', ') : '')
          + (src ? '\n出处：' + src : '\n出处：（未记录）')
          + (readRefs.length ? '\n坐标：' + readRefs.join(', ') : '')
          + (note.status === 'superseded' ? '\n状态：已被 [' + (note.supersededBy || '?') + '] 取代于 ' + (note.supersededAt || '') + '（历史版本，仍可读）' : '')
          + (note.supersededReason ? '\n取代原因：' + note.supersededReason : '')
          + (note.validUntil ? '\n有效期：' + note.validUntil + (validUntilState(note.validUntil).text ? '（' + validUntilState(note.validUntil).text + '）' : '') : '')
          + '\n\n' + parsed.body;
        // 读取也算一次「访问」，刷新衰减时钟
        try { await touchAccess([note.id], new Date().toISOString()); } catch { /* 忽略 */ }
        if (out.length > 8000) out = out.slice(0, 8000) + '\n…（内容过长已截断）';
        return out;
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_list',
    description: '列出归档记忆（新→旧），可按标签过滤。用于浏览记忆库全貌。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', description: '最多返回条数，默认 15' },
        tag: { type: 'string', description: '可选：只列带此标签的记忆' },
      },
      required: [],
    },
    output: outputText,
    async execute(args) {
      const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.min(Math.floor(args.limit), 100) : 15;
      const tag = typeof args.tag === 'string' ? args.tag.trim().toLowerCase() : '';
      try {
        let notes = await loadIndex();
        if (tag) notes = notes.filter((n) => (n.tags || []).some((t) => String(t).toLowerCase() === tag));
        if (notes.length === 0) return tag ? '没有带标签 #' + tag + ' 的记忆。' : '暂无归档记忆。';
        const lines = notes.slice(0, limit).map((n) =>
          '- [' + n.id + '] ' + n.title + ((n.tags && n.tags.length) ? '  #' + n.tags.join(' #') : '')
          + '（' + (n.created || '').slice(0, 10) + (whenText(n.created) ? '，' + whenText(n.created) : '') + '）'
          // [DSH 本地补丁 v14] 有指针才显示，旧条输出逐字节不变
          + (refsBrief(n.refs, 2) ? '  ↳ ' + refsBrief(n.refs, 2) : '')
        );
        return '归档记忆共 ' + notes.length + ' 条（显示前 ' + Math.min(limit, notes.length) + ' 条，新→旧）：\n' + lines.join('\n');
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_delete',
    description: '删除一条归档记忆：从索引移除并把文件改写为墓碑占位。用于清理过时或错误的记忆。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要删除的记忆 id' },
      },
      required: ['id'],
    },
    output: outputText,
    async execute(args) {
      const ref = typeof args.id === 'string' ? args.id.trim() : '';
      if (!ref) return '删除失败：id 不能为空。';
      try {
        return await enqueue(async () => {
          const notes = await loadIndex();
          const clean = ref.replace(/\.md$/, '');
          const matches = notes.filter((n) => n.id === clean || n.id.indexOf(clean) === 0);
          if (matches.length === 0) return '删除失败：未找到「' + ref + '」。可用 memory_list 浏览全部。';
          if (matches.length > 1) return 'id 有歧义，请精确指定：\n' + matches.map((n) => '- [' + n.id + '] ' + n.title).join('\n');
          const note = matches[0];
          const tombstone = '---\ndeleted: true\nid: ' + note.id + '\n---\n\n（此记忆已删除）\n';
          // [DSH 本地补丁 v12] 先备份原文到 trash/，再写墓碑：顺序反了的话删完就再也捞不回正文。
          let originalText = '';
          try {
            originalText = await readFile(join(notesDir(), note.id + '.md'), 'utf8');
          } catch (e) {
            return '删除失败：读不到原文件，索引未改动（' + (e && e.message ? e.message : e) + '）';
          }
          let trashed = false;
          try {
            await writeTrashEntry(note, originalText);
            trashed = true;
          } catch (e) {
            return '删除失败：备份到 trash/ 失败，索引未改动（' + (e && e.message ? e.message : e) + '）。'
              + '不写备份就删等于永久丢正文，这里选择整体放弃。';
          }
          // 先写墓碑再改索引：顺序反过来的话，中间窗口里的检索自愈会把 id 加回索引，
          // 而墓碑写失败又被吞掉 → 删除静默失效（2026-11-15 审计发现）。
          try {
            await atomicWrite(join(notesDir(), note.id + '.md'), tombstone);
          } catch (e) {
            return '删除失败：墓碑写入失败，索引未改动（' + (e && e.message ? e.message : e) + '）';
          }
          // 索引移除放进串行队列并重读，避免覆盖这期间 memory_write 刚加进来的条目
          await serialIndex(async () => {
            let cur = [];
            try {
              const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
              cur = Array.isArray(raw.notes) ? raw.notes : [];
            } catch { cur = notes; }
            const out = cur.filter((n) => n && n.id !== note.id).sort(noteSort);
            // [DSH 本地补丁 v3] 记下墓碑 id：索引自愈据此发现「删了但索引还留着」的漂移
            try {
              let ids = [];
              try {
                const raw = JSON.parse(await readFile(tombstonesPath(), 'utf8'));
                if (Array.isArray(raw.ids)) ids = raw.ids;
              } catch { /* 首次删除，无记录 */ }
              if (!ids.includes(note.id)) {
                ids.push(note.id);
                await atomicWrite(tombstonesPath(), JSON.stringify({ version: 1, ids }, null, 2));
              }
            } catch { /* 墓碑记录失败不影响删除本身 */ }
            await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: out }, null, 2));
          });
          try { void pruneTrash(); } catch { /* 清理是尽力而为 */ }
          return '已删除记忆 [' + note.id + '] ' + note.title + '。'
            + (trashed ? '\n正文已备份到 memory/trash/（保留 ' + TRASH_RETAIN_DAYS + ' 天）；要恢复用 memory_restore id=' + note.id : '');
        });
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_restore',
    description: '恢复一条被 memory_delete 删掉的归档记忆（正文从 memory/trash/ 取回，逐字节还原并校验哈希）。用于误删、或删完发现还需要。省略 id 时只列出可恢复的条目。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '要恢复的记忆 id（可省略：省略则列出 trash 里全部可恢复条目）' },
      },
    },
    output: outputText,
    async execute(args) {
      const ref = typeof args.id === 'string' ? args.id.trim().replace(/\.md$/, '') : '';
      try {
        const items = await listTrash();
        if (!ref) {
          if (items.length === 0) return '可恢复记忆：0 条（trash/ 为空）。';
          return '可恢复记忆共 ' + items.length + ' 条（新→旧，保留 ' + TRASH_RETAIN_DAYS + ' 天）：\n'
            + items.slice(0, 50).map((n) => '- [' + n.id + '] ' + n.title + '（删除于 ' + (n.deletedAt || '?') + '）').join('\n');
        }
        const exact = items.find((n) => n.id === ref);
        const prefixed = exact ? [exact] : items.filter((n) => n.id.indexOf(ref) === 0);
        if (prefixed.length === 0) return '恢复失败：trash/ 里没有「' + ref + '」。用 memory_restore 不带 id 可列出全部。';
        if (prefixed.length > 1) return 'id 有歧义，请精确指定：\n' + prefixed.map((n) => '- [' + n.id + '] ' + n.title).join('\n');
        const target = prefixed[0];
        return await enqueue(async () => {
          const entry = await readTrashEntry(target.id);
          if (!entry.ok) return '恢复失败：trash 备份哈希校验不通过（文件可能损坏或被手改），拒绝写回。';
          // 目标位置可能被新笔记占了同名 id（概率极低但存在），先检查，绝不覆盖活笔记。
          try {
            const cur = await readFile(join(notesDir(), target.id + '.md'), 'utf8');
            if (parseNoteFile(cur).meta.deleted !== 'true') {
              return '恢复失败：notes/ 里已有同 id 且未删除的笔记，拒绝覆盖现有内容。';
            }
          } catch { /* 文件不存在 → 正常路径 */ }
          await atomicWrite(join(notesDir(), target.id + '.md'), entry.body);
          // 从墓碑名单里摘掉，否则下一次 healIndex 会把它当漂移再删一次。
          await serialIndex(async () => {
            try {
              const raw = JSON.parse(await readFile(tombstonesPath(), 'utf8'));
              const ids = (Array.isArray(raw.ids) ? raw.ids : []).filter((i) => i !== target.id);
              await atomicWrite(tombstonesPath(), JSON.stringify({ version: 1, ids }, null, 2));
            } catch { /* 没有墓碑记录 → 无需摘 */ }
            // 索引就地补回，省一次全量重建；失败也没关系，下次 loadIndex 会自愈。
            try {
              const raw = JSON.parse(await readFile(indexPath(), 'utf8'));
              const notes = Array.isArray(raw.notes) ? raw.notes : [];
              if (!notes.some((n) => n && n.id === target.id)) {
                const parsed = parseNoteFile(entry.body);
                const meta = {
                  id: target.id,
                  title: parsed.meta.title || target.id,
                  tags: (parsed.meta.tags || '').split(',').map((s) => s.trim()).filter(Boolean),
                  created: parsed.meta.created || '',
                  updated: parsed.meta.updated || parsed.meta.created || '',
                  size: entry.body.length,
                };
                const imp = Number(parsed.meta.importance);
                if (Number.isFinite(imp)) meta.importance = imp;
                for (const k of ['factKey', 'status', 'supersededBy', 'supersededAt', 'supersededReason', 'validUntil', 'source']) {
                  if (parsed.meta[k]) meta[k] = parsed.meta[k];
                }
                notes.push(meta);
                notes.sort(noteSort);
                await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes }, null, 2));
              }
            } catch { /* 索引补写失败 → 交给自愈 */ }
          });
          try { await unlink(trashFile(target.id)); } catch { /* 备份留着也无害 */ }
          return '已恢复记忆 [' + target.id + '] ' + (entry.meta.title || '') + '（哈希校验通过，已回到索引）。';
        });
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_history',
    description: '查看一条记忆的「事实键版本链」：同一个 factKey 上被取代过的所有旧版、谁取代了谁、每次为什么被取代。想知道「这个结论以前是什么、为什么改」或怀疑自己在重走老路时用；只看单条的正文用 memory_read。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '记忆 id（可省略后缀 .md；也可传 factKey 本身，例如「QQ代理.地址」）' },
      },
      required: ['id'],
    },
    output: outputText,
    async execute(args) {
      const ref = typeof args.id === 'string' ? args.id.trim().replace(/\.md$/, '') : '';
      if (!ref) return '查询失败：id 不能为空。';
      try {
        const notes = await loadIndex();
        let note = notes.find((n) => n.id === ref);
        let key = note && note.factKey ? String(note.factKey) : '';
        if (!note) {
          // 允许直接传 factKey：同一个键可能有多条，链就都出来了
          key = ref;
          const sameKey = notes.filter((n) => n.factKey && String(n.factKey).toLowerCase() === key.toLowerCase());
          if (sameKey.length === 0) return '查询失败：没有 id 或 factKey 叫「' + ref + '」。用 memory_search / memory_list 先定位。';
          note = sameKey[sameKey.length - 1];
        }
        if (!key) return '记忆 [' + note.id + '] ' + note.title + ' 没有 factKey，没有版本链（它是独立一条）。';
        const chain = notes
          .filter((n) => n.factKey && String(n.factKey).toLowerCase() === key.toLowerCase())
          .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
        if (chain.length <= 1) {
          return '事实键「' + key + '」目前只有 1 条，还没有被取代过：\n- [' + chain[0].id + '] ' + chain[0].title
            + '（' + (chain[0].created || '?') + '）';
        }
        const lines = chain.map((n, i) => {
          const live = n.status === 'superseded' ? '（旧版，已被取代）' : '（当前有效）';
          const mark = n.id === note.id ? ' ← 你查的这条' : '';
          const why = n.supersededReason ? '\n    取代原因：' + n.supersededReason : '';
          return (i + 1) + '. [' + n.id + '] ' + n.title + live + ' · ' + String(n.created || '?').slice(0, 16) + mark + why;
        });
        return '事实键「' + key + '」的版本链（旧→新，共 ' + chain.length + ' 条）：\n' + lines.join('\n')
          + '\n\n提示：旧版仍可 memory_read 读全文；若要复用旧结论，先看清「为什么被取代」。';
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'memory_stats',
    description: '查看记忆系统健康与全貌：Auto recall 常驻记忆字数/余量、归档条数、标签分布、索引与磁盘是否一致、最近备份。怀疑记忆写入异常或想了解库内容时用。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: outputText,
    async execute() {
      try {
        const coreRaw = readFileSyncOrNull(corePath());
        const coreTrim = coreRaw === null ? '' : coreRaw.trim();
        const coreLen = coreTrim.length;
        const coreBytesLen = Buffer.byteLength(coreTrim, 'utf8');
        const coreCap = { warn: coreLen >= CORE_WARN_CHARS, over: coreLen > MAX_CORE_CHARS };
        const notes = await loadIndex(); // 顺手自愈索引
        const tagCount = new Map();
        for (const n of notes) for (const t of (n.tags || [])) tagCount.set(t, (tagCount.get(t) || 0) + 1);
        const topTags = [...tagCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 12);
        let files = 0;
        let tombstones = 0;
        try {
          for (const name of await readdir(notesDir())) {
            if (!name.endsWith('.md')) continue;
            files++;
            try {
              if (parseNoteFile(await readFile(join(notesDir(), name), 'utf8')).meta.deleted === 'true') tombstones++;
            } catch { /* 坏文件单独算进 files */ }
          }
        } catch { /* 目录还没建立 */ }
        let indexBytes = 0;
        try { indexBytes = (await stat(indexPath())).size; } catch { indexBytes = 0; }
        let backups = [];
        try {
          const dir = join(dshHome(), 'backups', 'memory');
          const names = await readdir(dir);
          backups = names.sort().slice(-2).reverse();
        } catch { /* 无备份目录 */ }
        let vecLine = '';
        try { vecLine = '向量：' + await vectorStatus(); } catch { vecLine = '向量：状态读取失败'; }
        // [DSH 本地补丁 v12] 删除备份也是健康指标：条数突然涨说明近期误删，涨到上限会开始淘汰。
        let trashLine = '可恢复：0 条';
        try {
          const items = await listTrash();
          const oldest = items.length ? items[items.length - 1].deletedAt : '';
          trashLine = '可恢复（trash/）：' + items.length + ' 条，保留 ' + TRASH_RETAIN_DAYS + ' 天'
            + (oldest ? '（最早 ' + oldest.slice(0, 10) + '）' : '')
            + (items.length ? '；恢复用 memory_restore' : '');
        } catch { /* trash 不可读 → 报 0 */ }
        return [
          'Auto recall 常驻记忆：' + coreLen + ' / ' + MAX_CORE_CHARS + ' 字符（预警线 ' + CORE_WARN_CHARS + '，余量 ' + Math.max(0, MAX_CORE_CHARS - coreLen) + '；' + coreBytesLen + ' 字节）'
            + (coreCap.over ? ' ⚠ 超过硬上限：append/replace 会被拒绝，需先精简或 remove 分节' : (coreCap.warn ? ' ⚠ 已达预警线，该瘦身' : '')),
          '归档记忆：' + notes.length + ' 条；notes/ 文件 ' + files + ' 个（墓碑 ' + tombstones + '）；index.json ' + indexBytes + ' B',
          '标签 Top：' + (topTags.map(([t, c]) => t + '×' + c).join(' · ') || '（无）'),
          '检索：CJK-BM25 + 同义词/错字容错 + 三因子衰减（相关度/新鲜度/重要度，默认 1:0.35:0.25，只重排不过滤；superseded ×0.3，强命中仍列出）',
          vecLine,
          trashLine,
          '最近备份：' + (backups.length ? backups.join('、') : '（未找到 G:\\dsh-home\\backups\\memory）'),
        ].join('\n');
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'persona',
    description: '读取或设置 AI 的回复风格（与 MEMORY.md 并列的持久偏好，注入每个会话的系统提示）。action=get 查看当前风格与全部预设；action=set 切换到某个预设；action=custom 写入自定义风格文本；action=disable 停用风格注入。仅在用户明确要求改变回复风格、或表达长期语气偏好时调用。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'custom', 'disable'], description: 'get=查看；set=切预设；custom=写自定义；disable=停用' },
        preset: { type: 'string', description: 'action=set 时的预设 id，如 warm / concise / rigorous / humorous / gentle / default' },
        text: { type: 'string', description: 'action=custom 时的风格正文（建议 200 字内，上限 ' + MAX_CUSTOM_TEXT + ' 字符）' },
      },
      required: ['action'],
    },
    output: outputText,
    async execute(args) {
      const action = args.action;
      try {
        if (action === 'get') {
          const state = readPersona();
          const current = state.enabled
            ? (state.preset === 'custom' ? '自定义' : ((PRESETS.find((p) => p.id === state.preset) || {}).name || state.preset))
            : '（已停用）';
          return '当前回复风格：' + current +
            (state.enabled && state.preset === 'custom' && state.custom ? '（正文 ' + state.custom.length + ' 字符）' : '') +
            '\n生效文本：' + (buildPersonaText() || '（默认：不注入风格指令）') +
            '\n\n可选预设：\n' + PRESETS.map((p) => '- ' + p.id + '（' + p.name + '）：' + p.summary).join('\n') +
            '\n\n提示：改动将在下一次模型组装时生效。';
        }

        if (action === 'disable') {
          return await enqueue(async () => {
            const cur = readPersona();
            await atomicWrite(personaPath(), renderPersonaFile({ enabled: false, preset: cur.preset, custom: cur.custom }));
            return '已停用回复风格注入（预设选择「' + cur.preset + '」已保留，重新启用即可恢复）。';
          });
        }

        if (action !== 'set' && action !== 'custom') {
          return '设置失败：action 必须是 get / set / custom / disable。';
        }

        const patch = { enabled: true, preset: action === 'custom' ? 'custom' : (typeof args.preset === 'string' ? args.preset.trim() : '') };
        if (action === 'set' && !patch.preset) {
          return '设置失败：action=set 需要提供 preset。可用：' + PRESETS.map((p) => p.id).join(' / ');
        }
        if (action === 'custom') patch.custom = typeof args.text === 'string' ? args.text : '';

        return await enqueue(async () => {
          const cur = readPersona();
          const incoming = { enabled: true, preset: patch.preset, custom: patch.custom !== undefined ? patch.custom : cur.custom };
          const check = normalizePersonaInput(incoming, cur);
          if (!check.ok) return '设置失败：' + check.error;
          await atomicWrite(personaPath(), renderPersonaFile(check.value));
          const preset = PRESETS.find((p) => p.id === check.value.preset);
          return '已切换回复风格为「' + (preset ? preset.name : check.value.preset) + '」。已在后续模型组装中生效。';
        });
      } catch (e) { return errText(e); }
    },
  },
  {
    name: 'qq_memory_search',
    description: '检索 QQ/B 站侧记忆（SurfCore 权威记忆卡，约 514 条事件，只读）。当客户端会话需要回忆 QQ 群里或私聊里发生过的事、主人 QQ 侧说过的话、B 站刷过的视频时用；查本机排障、项目决策、客户端归档仍用 memory_search。只读：不写回、不镜像；新增记忆仍用 memory_write。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '检索词，可空格分隔多个；给具体事件词/人名效果最好' },
        limit: { type: 'integer', description: '最多返回条数，默认 6，上限 20' },
        minImportance: { type: 'integer', description: '可选：只看重要度 ≥ 该值的条目（0~100），用来过滤闲聊' },
      },
      required: ['query'],
    },
    output: outputText,
    async execute(args) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) return '检索失败：query 不能为空。';
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 6;
      const minImportance = typeof args.minImportance === 'number' ? args.minImportance : undefined;
      try {
        return formatQqHits(searchQqMemory(query, limit, { minImportance }), query);
      } catch (e) { return errText(e); }
    },
  },
];

// 公开给离线工具（memory-backup 等）重建索引；与在线写入共用同一套解析/继承逻辑。
export async function rebuildMemoryIndex() {
  return rebuildIndex();
}

// 供单测/健康检查使用（生产路径不依赖这些导出）
export const __test = { cleanRefs, refsText, refsBrief, parseRefsLine, buildSectionText, loadIndex, healIndex, rebuildIndex, rankNotes, duplicateCandidates, toolDefs, loadSynonyms, buildVectorScores, vectorStatus, MAX_CORE_CHARS, CORE_WARN_CHARS, coreCapacity, coreWriteGuard, warnCoreCapacity, parseCoreSections, renderCore, fitCoreText, pickRecentNotes, estimateImportance, touchAccess, decayWeights, applyDecay, whenText, cleanSource, parseNoteFile, noteFileText, loadBodies, buildSharedText, frozenShared, sharedCardPath, writeNoteInternal, listTrash, readTrashEntry, pruneTrash, TRASH_RETAIN_DAYS };

// [autosession] 把 DSH 的会话控制/工作区服务包成 AutosessionManager 需要的 ctxApi。
// 用 ctx.get(name) 取服务（auto-recall 没有把 sessionController 写进 inject，避免缺服务时整个插件不激活）；
// 真正要开新会话时才解析，缺服务会在触发流程里被捕获并如实通知 QQ（不会静默降级成写 live）。
function createAutosessionForCtx(ctx) {
  const service = (name) => (typeof ctx.get === 'function' ? ctx.get(name) : undefined) || ctx[name];
  const sessionController = () => {
    const sc = service('sessionController');
    if (!sc) throw new Error('sessionController 服务未挂载');
    return sc;
  };
  const ctxApi = {
    listWorkspaces() {
      try { return service('workspaceRegistry')?.list?.() || []; } catch { return []; }
    },
    findWorkspace(cwd) {
      try {
        const list = service('workspaceRegistry')?.list?.() || [];
        return list.find((w) => w && (w.path === cwd || w.cwd === cwd)) || null;
      } catch { return null; }
    },
    create(request) { return sessionController().create(request); },
    selectModel(request) { return sessionController().selectModel(request); },
    prompt(request, signal) { return sessionController().prompt(request, signal); },
    rename(request) { return sessionController().rename(request); },
  };
  return new AutosessionManager({
    home: dshHome(),
    ctxApi,
    log: (m) => console.warn('dsh-auto-recall: ' + m),
  });
}

export function apply(ctx) {
  // [autosession] 单例：工具拦截、会话事件、HTTP 确认、启动检查共用。
  autosession = createAutosessionForCtx(ctx);
  // 引导创建（不阻塞激活；失败仅告警）
  enqueue(async () => {
    await mkdir(notesDir(), { recursive: true });
    await mkdir(trashDir(), { recursive: true });
    if (readFileSyncOrNull(corePath()) === null) await atomicWrite(corePath(), TEMPLATE);
    if (readFileSyncOrNull(indexPath()) === null) await atomicWrite(indexPath(), JSON.stringify({ version: 1, notes: [] }, null, 2));
// v11 容量守卫：插件启动时就看一眼 Auto recall 常驻记忆够不够用
    try {
      const coreNow = readFileSyncOrNull(corePath());
      if (coreNow !== null) warnCoreCapacity(coreNow.length);
    } catch { /* 忽略 */ }
    // [autosession] 启动检查：补触发（错过写入事件也能开草稿）、清理过期/超时并补发 QQ。
    try { if (autosession) autosession.startupCheck(); } catch { /* 忽略 */ }
    // v12 删除备份过期清理：只在启动与删除时跑，不做定时器（DSH 会话里定时器不可靠）。
    try { await pruneTrash((m) => console.warn('dsh-auto-recall: ' + m)); } catch { /* 忽略 */ }
  }).catch((e) => console.error('dsh-auto-recall: bootstrap failed', e));

  for (const def of toolDefs) {
    ctx.tools.register(def);
  }

  // [DSH 本地补丁 v6 · 冷启动预热] 首次 memory_search 实测 801ms，成本不在算法而在冷读：
  // index.json(106KB) + vectors.json(800KB) 首次 parse、embedding 服务发现、207 个 .md 首次落页缓存。
  // 这些只在激活后发生一次，挪到后台把它们从关键路径上摘掉；任何失败都静默（退纯 BM25 照样能用）。
  enqueue(async () => {
    try { await loadIndex(); } catch { /* 忽略 */ }
    try { await loadVectorCache(); } catch { /* 忽略 */ }
    try { await resolveEmbeddingService(dshHome()); } catch { /* 忽略 */ }
    try { await loadBodies(await loadIndex()); } catch { /* 忽略 */ }
  }).catch(() => { /* 预热失败不影响插件 */ });

  // [DSH 本地补丁 v11] 会话自动摄取：旁听 session/event，攒够阈值后用便宜模型抽事实写 notes/。
  // 任何失败都静默（落 maintenance/ingest.log），不影响记忆读写主路径。
  // 配置：G:\dsh-home\maintenance\ingest-config.json（enabled=false 或环境变量 DSH_INGEST=off 可关）。
  try {
    registerIngest(ctx, {
      writeNote: writeNoteInternal,
      loadIndex,
      loadBodies,
      rankNotes,
      log: (m) => console.warn('dsh-auto-recall: ' + m),
    });
  } catch (e) {
    console.warn('dsh-auto-recall: ingest 注册失败（已忽略）', e && e.message ? e.message : e);
  }

  // [autosession] 草稿会话结束（turn/end）即验草稿并通知；任何失败只落日志，不影响主流程。
  try {
    ctx.on('session/event', (session, event) => {
      if (autosession) autosession.onSessionEvent(session, event);
    });
  } catch (e) {
    console.warn('dsh-auto-recall: autosession 事件订阅失败（已忽略）', e && e.message ? e.message : e);
  }
  // [autosession] 兜底定时器：处理确认码过期 / 草稿超时并补发 QQ（DSH 会话里定时器不可靠，
  // 所以启动、写入、会话事件、HTTP 请求入口也都会跑 tick；这里只是 best-effort）。
  try {
    const timer = setInterval(() => { if (autosession) autosession.tick(); }, 30000);
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch { /* 忽略 */ }

  // 自动召回：常驻注入每个会话的每次模型组装（同步读取，永远最新）
  ctx.systemPrompt.section({
    name: 'dsh-auto-recall:recall',
    order: 60,
    // v7：text(context) 的 context.agent.session.id 即会话 id（dsh-agent assembleContextFor 注入）。
    // 取不到（如 undefined）时 buildSectionText 退回不冻结的旧行为，不会报错。
    text: (context) => buildSectionText(sessionIdOf(context)),
  });
  // [DSH 本地补丁 v8] 共享记忆块：独立 section（order 61，紧随 recall 之后），不改 recall 文本本身。
  // 空串 = 断路器触发，DSH 侧不输出该段，不影响已有注入。
  ctx.systemPrompt.section({
    name: 'dsh-auto-recall:shared',
    order: 61,
    text: (context) => buildSharedText(sessionIdOf(context)),
  });

  // 设置页读写接口：风格页（client.js）经同源 fetch 调用。
  // webServer 是可选依赖——缺席时插件照常工作，只是设置页不可用。
  ctx.inject(['webServer'], (c) => {
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-auto-recall/persona',
      async handler(req, res) {
        const sendJson = (code, payload) => {
          try {
            const body = JSON.stringify(payload);
            res.statusCode = code;
            res.setHeader('content-type', 'application/json; charset=utf-8');
            res.end(body);
          } catch { /* 响应已发出时忽略 */ }
        };
        try {
          if (req.method === 'POST') {
            const body = await readBody(req);
            const patch = JSON.parse(body || '{}');
            if (!patch || typeof patch !== 'object') throw new Error('请求体必须是对象');
            const result = await enqueue(async () => {
              const cur = readPersona();
              const check = normalizePersonaInput(patch, cur);
              if (!check.ok) return { ok: false, error: check.error };
              await atomicWrite(personaPath(), renderPersonaFile(check.value));
              return { ok: true, persona: readPersona() };
            });
            if (!result.ok) { sendJson(400, { error: result.error }); return; }
            sendJson(200, { persona: result.persona, presets: listPresets() });
            return;
          }
          sendJson(200, { persona: readPersona(), presets: listPresets(), maxCustom: MAX_CUSTOM_TEXT });
        } catch (error) {
          sendJson(400, { error: (error && error.message) ? error.message : String(error) });
        }
      },
    }), 'dsh-auto-recall: persona settings route');
    // [autosession] QQ 确认入口（SurfCore 桥接用带鉴权的 doFetch POST 到这里）：应用/放弃/回滚/状态。
    c.effect(() => c.webServer.register({
      kind: 'exact',
      path: '/dsh-auto-recall/autosession/confirm',
      async handler(req, res) {
        if (autosession) await autosession.handleHttp(req, res, readBody);
        else {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, message: 'autosession 未初始化' }));
        }
      },
    }), 'dsh-auto-recall: autosession confirm route');
  });

  console.log('dsh-auto-recall: 已激活，记忆库 ' + join(dshHome(), 'memory'));
}
