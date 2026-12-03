// dsh-auto-recall 向量层（可选增强，纯本地）：复用本机 OpenAI 兼容的 Embedding 服务
// （bge-small-zh-v1.5，512 维）。服务不在时由调用方降级成纯 BM25，绝不阻塞记忆读写。
//
// 服务发现（按优先级）：$DSH_EMBEDDING_SERVICE、<dshHome>/surfcore/embedding-service.json、
// ~/.dsh/surfcore/embedding-service.json。文件不存在或服务不可用 → 静默退回纯 BM25。
// 协议 = OpenAI 兼容 /v1/embeddings；这是可选增强，不配置也能正常用。
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const VECTOR_MODEL = 'bge-small-zh-v1.5';
export const MAX_EMBED_CHARS = 400;
export const VECTOR_WEIGHT = 12;   // 余弦超过 0.30 的部分按此系数折算成 BM25 分
export const VECTOR_FLOOR = 0.45;  // 没有 BM25 命中时，余弦至少这么高才算语义命中

export function noteText(note, body) {
  const tags = Array.isArray(note.tags) ? note.tags.join(' ') : '';
  return (String(note.title || '') + ' ' + tags + '\n' + String(body || '').slice(0, MAX_EMBED_CHARS)).trim();
}

export function textHash(text) {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 16);
}

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

function discoveryFiles(dshHome) {
  const list = [];
  if (process.env.DSH_EMBEDDING_SERVICE) list.push(process.env.DSH_EMBEDDING_SERVICE);
  if (dshHome) list.push(join(dshHome, 'surfcore', 'embedding-service.json'));
  list.push(join(homedir(), '.dsh', 'surfcore', 'embedding-service.json'));
  return list;
}

export async function resolveEmbeddingService(dshHome) {
  for (const file of discoveryFiles(dshHome)) {
    try {
      const raw = JSON.parse(await readFile(file, 'utf8'));
      if (!raw || !Number(raw.port)) continue;
      return {
        url: 'http://127.0.0.1:' + Number(raw.port) + '/v1/embeddings',
        token: String(raw.token || ''),
        model: VECTOR_MODEL,
        modelSpace: String(raw.modelSpace || ''),
      };
    } catch { /* 试下一个 */ }
  }
  return null;
}

export async function embedTexts(service, texts, { timeoutMs = 20000 } = {}) {
  const list = texts.map((t) => String(t || '').trim() || '（空）');
  const res = await fetch(service.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(service.token ? { Authorization: 'Bearer ' + service.token } : {}),
    },
    body: JSON.stringify({ model: service.model, input: list, encoding_format: 'float' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('embedding HTTP ' + res.status);
  const body = await res.json();
  const rows = Array.isArray(body && body.data) ? body.data.slice().sort((a, b) => Number(a && a.index || 0) - Number(b && b.index || 0)) : [];
  if (rows.length !== list.length) throw new Error('embedding 返回数量不符');
  return rows.map((r) => (Array.isArray(r && r.embedding) ? r.embedding : []));
}
