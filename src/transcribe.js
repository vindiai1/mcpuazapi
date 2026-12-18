// Transcrição de áudios do WhatsApp via OpenRouter (Whisper), com cache em disco para não
// transcrever o mesmo áudio duas vezes.
//
// Modelo: TRANSCRIBE_MODEL (id exato do OpenRouter). Sem ele, o servidor consulta a lista de
// modelos do OpenRouter e escolhe o Whisper "turbo" mais novo/barato. Se o OpenRouter não
// oferecer nenhum Whisper, a transcrição fica DESATIVADA (não usa outro provedor) e o log
// lista os modelos com entrada de áudio disponíveis, para a usuária decidir.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fetchRetry } from './net.js';

const MAX_CACHE = 5000;
const FAIL_RETRY_MS = 30 * 60 * 1000;

// Formatos que o Whisper aceita, pela extensão do arquivo.
const AUDIO_TYPES = {
  mp3: 'audio/mpeg', mpga: 'audio/mpeg', mpeg: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac',
  wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac',
};
export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

// Descobre extensão e tipo de um arquivo de áudio (pelo nome, pelo tipo informado ou pelos bytes).
export function audioFormat(filename, mime, bytes) {
  let ext = String(filename || '').toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1];
  if (!AUDIO_TYPES[ext]) ext = Object.keys(AUDIO_TYPES).find((k) => AUDIO_TYPES[k] === String(mime || '').split(';')[0].trim().toLowerCase());
  if (!ext && bytes?.length > 12) {
    const head = Buffer.from(bytes.slice(0, 12));
    if (head.slice(4, 8).toString('latin1') === 'ftyp') ext = 'm4a';
    else if (head.slice(0, 4).toString('latin1') === 'OggS') ext = 'ogg';
    else if (head.slice(0, 4).toString('latin1') === 'RIFF') ext = 'wav';
    else if (head.slice(0, 4).toString('latin1') === 'fLaC') ext = 'flac';
    else if (head[0] === 0x1a && head[1] === 0x45) ext = 'webm';
    else if (head.slice(0, 3).toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) ext = 'mp3';
  }
  ext = ext || 'mp3';
  return { ext, mime: AUDIO_TYPES[ext] || 'audio/mpeg', name: `audio.${ext}` };
}

export const isAudio = (m) => /audio|ptt/i.test(String(m?.messageType || m?.mediaType || ''));

export function pickWhisper(models) {
  const w = models.filter((m) => /whisper/i.test(`${m.id} ${m.name || ''}`) && !/:free$/i.test(m.id));
  if (!w.length) return null;
  const price = (m) => {
    const p = m.pricing || {};
    const v = Number(p.audio ?? p.prompt ?? p.request ?? NaN);
    return Number.isFinite(v) ? v : Infinity;
  };
  const turbo = (m) => (/turbo/i.test(`${m.id} ${m.name || ''}`) ? 0 : 1);
  return [...w].sort((a, b) => turbo(a) - turbo(b) || (b.created || 0) - (a.created || 0) || price(a) - price(b))[0];
}

export function createTranscriber({ apiKey, baseUrl = 'https://openrouter.ai/api/v1', model, dataDir }) {
  if (!apiKey) return null;
  const base = baseUrl.replace(/\/+$/, '');
  const file = path.join(dataDir, 'transcriptions.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let cache = {};
  try {
    cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    cache = {};
  }
  const failures = new Map(); // chave -> ts
  const inflight = new Map(); // chave -> promise
  let resolved = null; // { id, name } | { id: null }
  let resolving = null;
  let method = null; // 'transcriptions' | 'chat'
  let lastError = null;
  let saveTimer = null;
  let active = 0;
  const queue = [];

  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const keys = Object.keys(cache);
      if (keys.length > MAX_CACHE) {
        keys.sort((a, b) => (cache[a].at || '').localeCompare(cache[b].at || ''));
        for (const k of keys.slice(0, keys.length - MAX_CACHE)) delete cache[k];
      }
      try {
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(cache));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        console.error(`[transcrição] não foi possível salvar o cache: ${err.message}`);
      }
    }, 1000);
    saveTimer.unref?.();
  }

  async function fetchModels() {
    const out = new Map();
    for (const q of ['', '?output_modalities=all']) {
      try {
        const res = await fetchRetry(`${base}/models${q}`, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) continue;
        const body = await res.json();
        for (const m of body?.data || []) out.set(m.id, m);
      } catch {
        /* tenta a próxima */
      }
    }
    return [...out.values()];
  }

  async function resolveModel() {
    if (resolved) return resolved;
    if (!resolving) {
      resolving = (async () => {
        const models = await fetchModels();
        if (model) {
          const found = models.find((m) => m.id === model);
          if (models.length && !found) console.warn(`[transcrição] ATENÇÃO: TRANSCRIBE_MODEL="${model}" não aparece na lista do OpenRouter`);
          resolved = { id: model, name: found?.name || model };
        } else {
          const whispers = models.filter((m) => /whisper/i.test(`${m.id} ${m.name || ''}`)).map((m) => m.id);
          if (whispers.length) console.log(`[transcrição] modelos Whisper no OpenRouter: ${whispers.join(', ')}`);
          const m = pickWhisper(models);
          if (m) {
            resolved = { id: m.id, name: m.name || m.id };
          } else {
            const audioIn = models
              .filter((x) => (x.architecture?.input_modalities || []).includes('audio'))
              .map((x) => x.id)
              .slice(0, 15);
            console.warn(
              `[transcrição] o OpenRouter não oferece Whisper (modelos consultados: ${models.length}); transcrição DESATIVADA. ` +
                `Modelos com entrada de áudio: ${audioIn.join(', ') || 'nenhum'}. Para usar um deles, defina TRANSCRIBE_MODEL.`,
            );
            resolved = { id: null, name: null, alternatives: audioIn };
          }
        }
        if (resolved.id) console.log(`[transcrição] OpenRouter: modelo "${resolved.id}" (${resolved.name})${model ? ' definido em TRANSCRIBE_MODEL' : ' escolhido automaticamente'}`);
        return resolved;
      })()
        .catch((err) => {
          lastError = err.message;
          throw err;
        })
        .finally(() => {
          resolving = null;
        });
    }
    return resolving;
  }

  // Limita a 2 transcrições simultâneas.
  function limited(fn) {
    return new Promise((resolve, reject) => {
      const run = async () => {
        active++;
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        } finally {
          active--;
          queue.shift()?.();
        }
      };
      if (active < 2) run();
      else queue.push(run);
    });
  }

  async function viaTranscriptions(modelId, bytes, fmt) {
    const form = new FormData();
    form.append('model', modelId);
    form.append('file', new Blob([bytes], { type: fmt.mime }), fmt.name);
    const res = await fetchRetry(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'X-Title': 'mcp-uazapi' },
      body: form,
      signal: AbortSignal.timeout(120000),
    });
    if (res.status === 404 || res.status === 405) return { unsupported: true };
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.error) return { error: body?.error?.message || `HTTP ${res.status}`, status: res.status };
    return { text: String(body?.text ?? '').trim() };
  }

  async function viaChat(modelId, bytes, fmt) {
    const res = await fetchRetry(`${base}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'mcp-uazapi' },
      body: JSON.stringify({
        model: modelId,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Transcreva este áudio literalmente, no idioma original. Responda só com a transcrição.' },
              { type: 'input_audio', input_audio: { data: Buffer.from(bytes).toString('base64'), format: fmt.ext } },
            ],
          },
        ],
        temperature: 0,
      }),
      signal: AbortSignal.timeout(120000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.error) return { error: body?.error?.message || `HTTP ${res.status}`, status: res.status };
    return { text: String(body?.choices?.[0]?.message?.content ?? '').trim() };
  }

  async function doTranscribe(inst, msgId, directUrl) {
    const m = await resolveModel();
    if (!m.id) return null;
    let url;
    try {
      url = (await inst.client.download({ id: msgId, generate_mp3: true }))?.fileURL;
    } catch (err) {
      if (!directUrl) throw err; // mensagem antiga que não ficou salva: usa o link que veio nela
    }
    url = url || directUrl;
    if (!url) throw new Error('a uazapi não devolveu o arquivo do áudio');
    const res = await fetchRetry(url, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`download do áudio falhou (HTTP ${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return sendAudio(m, bytes, audioFormat('audio.mp3'));
  }

  // Manda os bytes de um áudio para o OpenRouter e devolve o texto.
  async function sendAudio(m, bytes, fmt) {
    if (bytes.length > MAX_AUDIO_BYTES) throw new Error('áudio grande demais para transcrever (máximo 20 MB)');
    let out;
    if (method !== 'chat') {
      out = await viaTranscriptions(m.id, bytes, fmt);
      if (!out.unsupported && !out.error && method !== 'transcriptions') {
        method = 'transcriptions';
        console.log('[transcrição] usando o endpoint /audio/transcriptions do OpenRouter');
      }
    }
    if (method === 'chat' || out?.unsupported || (out?.error && [400, 404, 405].includes(out.status) && method !== 'transcriptions')) {
      out = await viaChat(m.id, bytes, fmt);
      if (!out.error && method !== 'chat') {
        method = 'chat';
        console.log('[transcrição] usando /chat/completions (input_audio) do OpenRouter');
      }
    }
    if (out.error) throw new Error(`OpenRouter: ${out.error}`);
    return out.text;
  }

  // Devolve a transcrição (do cache ou nova), ou null se não der.
  async function transcribe(inst, message) {
    const msgId = message?.messageid || message?.id;
    if (!msgId || !isAudio(message)) return null;
    const key = `${inst.name}|${msgId}`;
    if (cache[key]) return cache[key].text;
    const failedAt = failures.get(key);
    if (failedAt && Date.now() - failedAt < FAIL_RETRY_MS) return null;
    if (inflight.has(key)) return inflight.get(key);
    const p = limited(() => doTranscribe(inst, msgId, message.fileURL))
      .then((text) => {
        if (text == null) return null;
        cache[key] = { text, model: resolved?.id, at: new Date().toISOString() };
        saveSoon();
        lastError = null;
        return text;
      })
      .catch((err) => {
        failures.set(key, Date.now());
        lastError = `${new Date().toISOString()} ${err.message}`;
        console.error(`[transcrição] ${inst.name} ${msgId}: ${err.message}`);
        return null;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  // Transcreve os áudios de uma lista de mensagens (os mais recentes primeiro, até `max`).
  // spread: todos os já transcritos (cache, grátis) + até `max` novos, dos mais antigos para os mais novos
  async function transcribeAll(inst, messages, max = 10, { spread = false } = {}) {
    const all = messages.filter(isAudio);
    const cached = (m) => Boolean(cache[`${inst.name}|${m.messageid || m.id}`]);
    const audios = spread ? [...all.filter(cached), ...all.filter((m) => !cached(m)).slice(0, max)] : all.slice(-max);
    const map = new Map();
    await Promise.all(
      audios.map(async (m) => {
        const t = await transcribe(inst, m);
        if (t != null) map.set(m.messageid || m.id, t);
      }),
    );
    return map;
  }

  // Transcreve um arquivo de áudio qualquer (ex.: um áudio mandado no chat do Claude).
  // Cache pelo conteúdo (sha256): o mesmo arquivo não é transcrito duas vezes.
  async function transcribeFile(input, { filename, mime } = {}) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (!bytes.length) throw new Error('o arquivo de áudio veio vazio');
    if (bytes.length > MAX_AUDIO_BYTES) throw new Error('áudio grande demais para transcrever (máximo 20 MB)');
    const fmt = audioFormat(filename, mime, bytes);
    const key = `file|${crypto.createHash('sha256').update(bytes).digest('hex')}`;
    if (cache[key]) return { text: cache[key].text, model: cache[key].model, format: fmt.ext, cached: true };
    if (inflight.has(key)) return inflight.get(key);
    const p = limited(async () => {
      const m = await resolveModel();
      if (!m.id) throw new Error('transcrição desativada: o OpenRouter não ofereceu nenhum modelo Whisper (veja monitor_status)');
      return sendAudio(m, bytes, fmt);
    })
      .then((text) => {
        cache[key] = { text, model: resolved?.id, at: new Date().toISOString() };
        saveSoon();
        lastError = null;
        return { text, model: resolved?.id, format: fmt.ext, cached: false };
      })
      .catch((err) => {
        lastError = `${new Date().toISOString()} ${err.message}`;
        console.error(`[transcrição] arquivo (${fmt.ext}, ${bytes.length} bytes): ${err.message}`);
        throw err;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  return {
    transcribe,
    transcribeAll,
    transcribeFile,
    resolveModel,
    info: () => ({
      enabled: resolved ? Boolean(resolved.id) : null,
      model: resolved?.id ?? (model || '(automático: Whisper turbo)'),
      method,
      cached: Object.keys(cache).length,
      alternatives: resolved && !resolved.id ? resolved.alternatives : undefined,
      lastError,
    }),
  };
}
