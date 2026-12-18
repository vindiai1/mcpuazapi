// Transcrição de áudios que NÃO vêm do WhatsApp (ex.: um áudio mandado no chat do Claude).
//
// Três jeitos de mandar o áudio (todos usam o mesmo Whisper do OpenRouter e o mesmo cache):
// 1. Link de upload: a ferramenta transcribe_audio (sem argumentos) devolve um link assinado,
//    válido por 30 min. Um POST com o arquivo nesse link já devolve a transcrição:
//      curl -sS --data-binary @audio.m4a -H "Content-Type: audio/mp4" "<link>"
//      curl -sS -F file=@audio.m4a "<link>"
//    É o jeito certo para quem tem terminal (o Claude tem): o arquivo não passa pela conversa.
// 2. URL https de um arquivo de áudio (a ferramenta baixa e transcreve).
// 3. Base64 direto na ferramenta (só para áudios pequenos; base64 é ~33% maior que o arquivo).
import express from 'express';
import net from 'node:net';
import { createSigner } from './tokens.js';
import { MAX_AUDIO_BYTES } from './transcribe.js';
import { fetchRetry } from './net.js';

const LINK_TTL = 30 * 60; // 30 min
const MAX_USES = 10; // por link (em memória)

// Bloqueia endereços internos (o servidor não deve baixar nada da rede privada da Railway).
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h.startsWith('::ffff:');
  return false;
}

async function readLimited(res) {
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_AUDIO_BYTES) throw new Error('áudio grande demais (máximo 20 MB)');
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_AUDIO_BYTES) throw new Error('áudio grande demais (máximo 20 MB)');
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export function createAudioUpload({ config, transcriber }) {
  const signer = createSigner(config.authSecret, config.loginPassword);
  const uses = new Map(); // jti -> nº de usos

  function link(baseUrl) {
    const jti = Math.random().toString(36).slice(2, 12);
    const token = signer.sign('stt', { jti }, LINK_TTL);
    const base = (config.publicUrl || baseUrl || '').replace(/\/+$/, '');
    return { url: `${base}/transcribe/${token}`, expiresInMinutes: LINK_TTL / 60 };
  }

  // Baixa um áudio de uma URL https pública.
  async function fromUrl(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new Error('URL inválida');
    }
    if (u.protocol !== 'https:') throw new Error('só aceito URL https');
    if (isPrivateHost(u.hostname)) throw new Error('endereço não permitido');
    const res = await fetchRetry(u, { redirect: 'follow', signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`download do áudio falhou (HTTP ${res.status})`);
    if (isPrivateHost(new URL(res.url).hostname)) throw new Error('endereço não permitido');
    const bytes = await readLimited(res);
    const name = decodeURIComponent(u.pathname.split('/').pop() || '');
    return { bytes, filename: name, mime: res.headers.get('content-type') || '' };
  }

  const router = express.Router();
  router.post('/transcribe/:token', express.raw({ type: () => true, limit: MAX_AUDIO_BYTES + 1024 * 1024 }), async (req, res) => {
    const claims = signer.verify('stt', req.params.token);
    if (!claims) return res.status(401).json({ error: 'link inválido ou expirado: peça um novo com a ferramenta transcribe_audio' });
    const n = (uses.get(claims.jti) || 0) + 1;
    if (n > MAX_USES) return res.status(429).json({ error: 'este link já foi usado muitas vezes: peça um novo' });
    uses.set(claims.jti, n);
    setTimeout(() => uses.delete(claims.jti), LINK_TTL * 1000).unref();
    if (!transcriber) return res.status(503).json({ error: 'transcrição desativada (defina OPENROUTER_API_KEY e TRANSCRIBE_AUDIO)' });
    try {
      const type = String(req.headers['content-type'] || '');
      let bytes;
      let filename = String(req.query.name || req.headers['x-filename'] || '');
      let mime = type;
      if (/^multipart\/form-data/i.test(type)) {
        // curl -F file=@audio.m4a: usa o parser de formulário do próprio Node.
        const form = await new Request('http://local/', { method: 'POST', headers: { 'content-type': type }, body: req.body }).formData();
        const file = form.get('file') || [...form.values()].find((v) => typeof v === 'object');
        if (!file || typeof file !== 'object') return res.status(400).json({ error: 'mande o arquivo no campo "file"' });
        bytes = new Uint8Array(await file.arrayBuffer());
        filename = filename || file.name || '';
        mime = file.type || '';
      } else {
        bytes = new Uint8Array(req.body || []);
      }
      if (!bytes.length) return res.status(400).json({ error: 'nenhum arquivo recebido (use --data-binary @arquivo ou -F file=@arquivo)' });
      const out = await transcriber.transcribeFile(bytes, { filename, mime });
      res.json({ ...out, bytes: bytes.length });
    } catch (err) {
      res.status(/grande demais/.test(err.message) ? 413 : 502).json({ error: err.message });
    }
  });

  return { router, link, fromUrl };
}

export { isPrivateHost };
