// Arquivo original de uma mídia do WhatsApp (PDF, imagem, áudio, vídeo, documento), para o
// Claude ler o próprio arquivo em vez do resumo feito por outro modelo.
//
// O servidor baixa o arquivo da uazapi (o ambiente do Claude não alcança o link direto) e devolve
// os bytes em base64, em partes para arquivos grandes. Cada parte traz name, mimeType, sizeBytes e
// sha256 do arquivo inteiro e offset/nextOffset/done, no mesmo formato do vindi__file do Crown
// (encoding: "base64"), para o mesmo script de salvar juntar as partes e conferir o SHA-256.
// O arquivo fica guardado em memória por alguns minutos, para as partes seguintes não baixarem de novo.
import crypto from 'node:crypto';
import { fetchRetry } from './net.js';

export const MAX_FILE_BYTES = Number(process.env.MEDIA_FILE_MAX_MB || 64) * 1024 * 1024;
export const DEFAULT_CHUNK = 2 * 1024 * 1024;
export const MAX_CHUNK = 6 * 1024 * 1024;
const CACHE_MS = 15 * 60 * 1000;
const CACHE_MAX_BYTES = 200 * 1024 * 1024;

const EXT = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'video/mp4': 'mp4',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'text/csv': 'csv', 'text/plain': 'txt', 'application/zip': 'zip',
};

function contentOf(m) {
  let c = m?.content;
  if (typeof c === 'string' && c.trim().startsWith('{')) {
    try {
      c = JSON.parse(c);
    } catch {
      c = {};
    }
  }
  return c && typeof c === 'object' ? c : {};
}

// Nome seguro: sem pastas, sem caracteres de controle.
export function safeName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base.slice(0, 180);
}

function nameFor({ fileName, mimeType, messageId, messageType }) {
  const n = safeName(fileName);
  if (n) return n;
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = EXT[mime] || (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  const kind = /image/i.test(messageType || mime) ? 'imagem' : /audio|ptt/i.test(messageType || mime) ? 'audio' : /video/i.test(messageType || mime) ? 'video' : 'documento';
  return `${kind}-${String(messageId).replace(/[^A-Za-z0-9_-]/g, '').slice(-24) || 'whatsapp'}.${ext}`;
}

export function createMediaFiles() {
  const cache = new Map(); // "instância|id" -> { at, bytes, meta }
  let cacheBytes = 0;

  function prune() {
    const now = Date.now();
    for (const [k, v] of cache) {
      if (now - v.at > CACHE_MS || cacheBytes > CACHE_MAX_BYTES) {
        cache.delete(k);
        cacheBytes -= v.bytes.length;
      }
    }
  }

  async function load(inst, messageId, chatId) {
    prune();
    const key = `${inst.name}|${messageId}`;
    const hit = cache.get(key);
    if (hit) return hit;

    // Metadados da mensagem (nome do arquivo, tipo, link guardado) — ajuda, mas não é obrigatório.
    let msg = null;
    try {
      const r = await inst.client.findMessages({ id: messageId, ...(chatId ? { chatid: chatId } : {}), limit: 1, timeoutMs: 15000 });
      const list = Array.isArray(r) ? r : r?.messages || [];
      msg = list.find((m) => m.id === messageId || m.messageid === messageId || (m.messageid && messageId.endsWith(`:${m.messageid}`))) || null;
    } catch {
      /* segue só com o download */
    }

    let dl = null;
    let dlErr = null;
    try {
      dl = await inst.client.download({ id: messageId });
    } catch (err) {
      dlErr = err;
    }
    const url = dl?.fileURL || msg?.fileURL;
    if (!url) throw new Error(`a uazapi não devolveu o arquivo dessa mensagem${dlErr ? ` (${dlErr.message})` : ''}`);
    const res = await fetchRetry(url, { signal: AbortSignal.timeout(120000) }, { label: 'download da mídia' });
    if (!res.ok) throw new Error(`download do arquivo falhou (HTTP ${res.status})`);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > MAX_FILE_BYTES) throw new Error(`arquivo grande demais (${Math.round(declared / 1048576)} MB; limite ${Math.round(MAX_FILE_BYTES / 1048576)} MB)`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`arquivo grande demais (${Math.round(bytes.length / 1048576)} MB)`);
    if (!bytes.length) throw new Error('o arquivo veio vazio');

    const c = contentOf(msg);
    const mimeType = String(dl?.mimetype || c.mimetype || c.mimeType || msg?.mimetype || res.headers.get('content-type') || 'application/octet-stream')
      .split(';')[0]
      .trim();
    const meta = {
      messageId,
      name: nameFor({ fileName: c.fileName || c.title || msg?.fileName, mimeType, messageId, messageType: msg?.messageType }),
      mimeType,
      sizeBytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      messageType: msg?.messageType,
      caption: c.caption || msg?.text || undefined,
      sender: msg?.senderName,
      chatId: msg?.chatid || chatId,
      timestamp: msg?.messageTimestamp,
    };
    const entry = { at: Date.now(), bytes, meta };
    cache.set(key, entry);
    cacheBytes += bytes.length;
    prune();
    return entry;
  }

  // Uma parte do arquivo. offset em bytes do arquivo original.
  async function part(inst, { messageId, chatId, offset = 0, maxBytes = DEFAULT_CHUNK }) {
    const { bytes, meta } = await load(inst, messageId, chatId);
    const size = Math.min(Math.max(1024, Number(maxBytes) || DEFAULT_CHUNK), MAX_CHUNK);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (start >= bytes.length && bytes.length) throw new Error(`offset ${start} passa do fim do arquivo (${bytes.length} bytes)`);
    const end = Math.min(bytes.length, start + size);
    const done = end >= bytes.length;
    return {
      file: {
        ...meta,
        documentId: messageId, // chave usada pelo script de salvar (o mesmo do vindi__file do Crown)
        encoding: 'base64',
        offset: start,
        length: end - start,
        nextOffset: done ? undefined : end,
        done,
        base64: bytes.subarray(start, end).toString('base64'),
      },
    };
  }

  return { part, load, stats: () => ({ cached: cache.size, cacheBytes }) };
}
