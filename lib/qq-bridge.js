// [DSH 本地补丁 v10] QQ 侧记忆只读检索桥（2026-11-17）
// 背景：v8 已把 SurfCore 的 memory-card-prompt-qq.md（约 5KB 精选卡）只读注入客户端系统提示，
// 解决「客户端不知道 QQ 侧发生过什么」的 95%；但精选卡只留初次相遇/最近/和主人相关的几条，
// 客户端会话想回忆「三天前 QQ 私聊里具体说过啥」时查不到——SurfCore 的 514 条事件只在 QQ 桥接进程里。
//
// 本模块给客户端补一个只读检索入口：直接读 SurfCore 的 memory-card.json，在本地做
// 「关键词覆盖 + 重要度 + 新鲜度」打分，返回 top-N 摘要。**不写回、不镜像、不双写**：
//  - 不做全量镜像进 224 条精炼归档的理由：会稀释刚修好的检索质量（偏好类 miss 已是词面问题），
//    且 SurfCore 每 10 分钟自己整理一次（归档→遗忘→压缩），重复整理是白干。
//  - 权威源仍是 SurfCore；这里只读，任何写入都走 memory_write 落到客户端归档。
//
// 路径可配：环境变量 DSH_QQ_MEMORY_CARD 优先，否则用默认 SurfCore 角色目录。
import { readFileSync } from 'node:fs';

const DEFAULT_CARD = 'G:\\dsh-home\\surfcore\\characters\\char-yandere1\\memory\\memory-card.json';
const CACHE_TTL_MS = 30000;
const MAX_LIMIT = 20;
// 安全边界（2026-12-21 主人确认）：DSH 客户端侧只读取 owner 464659947 的私聊记忆；
// 群聊/他人私聊记忆只在 QQ 桥接侧按 conversationKey 隔离存放，不得进入客户端提示或检索。
export const OWNER_PRIVATE_KEY = 'private:464659947';

let cache = { at: 0, path: '', records: [], error: '' };

export function qqCardPath() {
  const env = process.env.DSH_QQ_MEMORY_CARD;
  return env && env.trim() ? env.trim() : DEFAULT_CARD;
}

function loadRecords() {
  const path = qqCardPath();
  const now = Date.now();
  if (cache.path === path && now - cache.at < CACHE_TTL_MS) return cache;
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw);
    const records = Array.isArray(parsed.records) ? parsed.records : [];
    cache = { at: now, path, records, error: '' };
  } catch (e) {
    cache = { at: now, path, records: [], error: String((e && e.message) || e) };
  }
  return cache;
}

// 中文没有空格：短查询整体成词，再补 2-gram；英文/数字按词。
// 同时记录「整词段」（seg）：2~7 字的连续段，用于判定「是不是真的提到这件事」——
// 只靠 2-gram 命中会把「电脑」这种泛词算进来，导致「睡觉 关电脑」返回一堆开机/云端闲聊。
function tokensOf(query) {
  const q = String(query || '').toLowerCase().trim();
  if (!q) return { tokens: [], segs: [] };
  const tokens = new Set();
  const segs = [];
  for (const m of q.matchAll(/[a-z0-9_]{2,}/g)) { tokens.add(m[0]); if (m[0].length >= 3) segs.push(m[0]); }
  const cjk = q.replace(/[^\u4e00-\u9fa5]+/g, ' ');
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    if (seg.length >= 2 && seg.length <= 7) segs.push(seg);
    if (seg.length <= 4) tokens.add(seg);
    for (let i = 0; i + 1 < seg.length; i++) tokens.add(seg.slice(i, i + 2));
  }
  return { tokens: [...tokens], segs: [...new Set(segs)] };
}

function ageScore(iso) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return 0.1;
  const days = (Date.now() - t) / 86400000;
  if (days <= 7) return 1.5;
  if (days <= 30) return 0.8;
  if (days <= 90) return 0.4;
  return 0.1;
}

function scoreRecord(rec, toks, rawQuery) {
  const hay = ((rec.title || '') + ' ' + (rec.text || '') + ' ' + (rec.detail || '') + ' ' + ((rec.tags || []).join(' '))).toLowerCase();
  if (!hay.trim()) return { score: 0, matched: [] };
  const exact = rawQuery ? hay.includes(rawQuery.toLowerCase()) : false;
  // 有整词段但没有一个命中 → 判定为「没提到这件事」，直接 0 分（除非整串精确命中）
  const segHit = toks.segs.some((s) => hay.includes(s));
  if (toks.segs.length && !segHit && !exact) return { score: 0, matched: [] };
  const matched = [];
  let hit = 0;
  for (const t of toks.tokens) {
    if (t.length >= 2 && hay.includes(t)) {
      hit += Math.min(t.length, 4);
      matched.push(t);
    }
  }
  if (exact) hit += 10;
  if (!matched.length) return { score: 0, matched };
  const cover = matched.length / Math.max(1, toks.tokens.length);
  const importance = typeof rec.importance === 'number' ? rec.importance / 100 : 0.3;
  const score = hit * (0.6 + 0.4 * cover) + importance * 3 + ageScore(rec.lastSeenAt || rec.createdAt);
  return { score, matched };
}

/**
 * 检索 QQ 侧记忆（只读）。
 * @param {string} query 检索词
 * @param {number} limit 最多返回条数（默认 6，上限 20）
 * @param {{minImportance?: number}} [opts]
 */
export function searchQqMemory(query, limit, opts) {
  const c = loadRecords();
  if (c.error) return { ok: false, error: c.error, path: c.path, total: 0, rows: [] };
  const { tokens, segs } = tokensOf(query);
  if (!tokens.length) return { ok: false, error: 'query 为空', path: c.path, total: c.records.length, rows: [] };
  const minImp = opts && typeof opts.minImportance === 'number' ? opts.minImportance : 0;
  const cap = Math.max(1, Math.min(MAX_LIMIT, typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 6));
  const toks = { tokens, segs };
  const ownerRecords = c.records.filter(isOwnerPrivateRecord);
  const rows = ownerRecords
    .filter((r) => !r.sensitive)
    .filter((r) => (typeof r.importance === 'number' ? r.importance : 0) >= minImp)
    .map((r) => { const { score, matched } = scoreRecord(r, toks, query); return { rec: r, score, matched }; })
    .filter((x) => x.score >= 3.0)
    .sort((a, b) => b.score - a.score)
    .slice(0, cap);
  return { ok: true, error: '', path: c.path, total: ownerRecords.length, rows };
}

/** 仅 owner 私聊：显式 private:464659947，或旧数据里 qq-owner 且未带会话键。 */
export function isOwnerPrivateRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const key = String(record.conversationKey ?? '').trim();
  if (key) return key === OWNER_PRIVATE_KEY;
  return record.source === 'qq-owner';
}

function clip(text, n) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export function formatQqHits(result, query) {
  if (!result.ok) return 'QQ 侧记忆不可用（' + result.error + '）。路径：' + result.path;
  if (!result.rows.length) {
    return 'QQ 侧记忆没有匹配「' + query + '」的条目（共 ' + result.total + ' 条，来源：' + result.path + '）。可换关键词再试。';
  }
  const lines = result.rows.map(({ rec }) => {
    const when = String(rec.createdAt || rec.lastSeenAt || '').slice(0, 10);
    const who = rec.speaker ? rec.speaker + (rec.platform ? '（' + rec.platform + '）' : '') : (rec.platform || '');
    const imp = typeof rec.importance === 'number' ? ' 重要度' + rec.importance : '';
    const pin = rec.pinned ? ' 📌钉住' : '';
    // title 常带「和主人：」「speaker：」前缀，输出时去掉避免和 who 重复
    const title = String(rec.title || '');
    let titleClean = title;
    for (const p of [rec.speaker ? rec.speaker + '：' : '', '和主人：']) {
      if (p && titleClean.startsWith(p)) { titleClean = titleClean.slice(p.length); break; }
    }
    const bodyRaw = clip(rec.detail || rec.text || '', 160);
    // 正文和标题高度重复就不重复展示，省 token
    const dupBody = !bodyRaw || titleClean.indexOf(bodyRaw.replace(/…$/, '')) >= 0 || bodyRaw.indexOf(titleClean.slice(0, 20)) === 0;
    return '[' + when + '] ' + (who ? who + '：' : '') + titleClean + imp + pin + (dupBody ? '' : '\n  ' + bodyRaw);
  });
  return 'QQ 侧记忆命中 ' + result.rows.length + ' 条（共 ' + result.total + ' 条，只读，来源：' + result.path + '）：\n\n' + lines.join('\n\n');
}

// 供单测使用
export const __test = { tokensOf, scoreRecord, loadRecords, searchQqMemory, formatQqHits, qqCardPath, isOwnerPrivateRecord, OWNER_PRIVATE_KEY };
