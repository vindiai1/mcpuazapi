// Envio de arquivos do computador (ou de qualquer sessão com terminal) para o WhatsApp,
// sem precisar de link público e sem passar o arquivo pela conversa.
//
// Fluxo:
// 1. send_media é chamada SEM file_url e SEM file_base64, já com destino, instância, tipo,
//    legenda e nome do arquivo. A resposta traz um link de upload assinado (30 min, uso único).
//    O destino fica gravado DENTRO do link: quem tem o link não consegue mudar para quem vai.
// 2. O cliente manda o arquivo nesse link:
//      curl -sS -F file=@"video.mp4" "<link>"
//      curl -sS --data-binary @"video.mp4" "<link>?name=video.mp4"
// 3. O servidor guarda o arquivo só em memória e entrega para a uazapi por um segundo link
//    assinado e curto (/outbox/<token>, 10 min, poucas leituras), que só a uazapi conhece.
//    Se a uazapi não conseguir baixar, tenta de novo mandando o arquivo em base64.
// 4. Depois do envio (certo ou errado) o arquivo é apagado da memória. Nada vai para o disco
//    e não existe nenhuma rota que liste arquivos.
import express from 'express';
import path from 'node:path';
import { createSigner, randomId } from './tokens.js';

const LINK_TTL = 30 * 60; // link de upload: 30 min
const OUTBOX_TTL = 10 * 60; // link que a uazapi usa para baixar: 10 min
const OUTBOX_MAX_READS = 3;

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
};

export function guessMime(filename, fallback) {
  const given = String(fallback || '').split(';')[0].trim().toLowerCase();
  if (given && !/^(application\/octet-stream|application\/x-www-form-urlencoded|multipart\/)/.test(given)) return given;
  const ext = path.extname(String(filename || '')).slice(1).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

// Nome seguro para mostrar no WhatsApp (sem pastas, sem caracteres de controle).
export function safeName(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  return base.slice(0, 200);
}

export function createFileUpload({ config, registry, sendToWhatsApp }) {
  const signer = createSigner(config.authSecret, config.loginPassword);
  const maxBytes = Math.max(1, Number(config.maxUploadMb || 100)) * 1024 * 1024;
  const usedLinks = new Map(); // jti -> expira em (ms)
  const outbox = new Map(); // id -> { bytes, mime, name, reads, timer }

  function forget(id) {
    const item = outbox.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    outbox.delete(id);
  }

  function baseUrl(fallback) {
    return (config.publicUrl || fallback || '').replace(/\/+$/, '');
  }

  // Link de upload com o destino gravado dentro (assinado).
  function link({ instance, chat_id, type, caption, file_name, reply_to_message_id }, reqBase) {
    const jti = randomId(9);
    const token = signer.sign(
      'up',
      { jti, i: instance, c: chat_id, t: type, cap: caption || undefined, fn: file_name || undefined, r: reply_to_message_id || undefined },
      LINK_TTL,
    );
    return { url: `${baseUrl(reqBase)}/send-file/${token}`, expiresInMinutes: LINK_TTL / 60, maxMb: maxBytes / 1024 / 1024 };
  }

  const router = express.Router();

  // A uazapi baixa o arquivo daqui. Só existe enquanto o envio está acontecendo.
  router.get('/outbox/:token', (req, res) => {
    const claims = signer.verify('ob', req.params.token);
    const item = claims && outbox.get(claims.id);
    if (!item) return res.status(404).json({ error: 'não encontrado' });
    item.reads += 1;
    if (item.reads > OUTBOX_MAX_READS) {
      forget(claims.id);
      return res.status(404).json({ error: 'não encontrado' });
    }
    res.set({
      'Content-Type': item.mime,
      'Content-Length': String(item.bytes.length),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(item.name || 'arquivo')}`,
      'Cache-Control': 'no-store',
    });
    res.end(Buffer.from(item.bytes.buffer, item.bytes.byteOffset, item.bytes.length));
  });

  router.post('/send-file/:token', express.raw({ type: () => true, limit: maxBytes + 1024 * 1024 }), async (req, res) => {
    const claims = signer.verify('up', req.params.token);
    if (!claims) return res.status(401).json({ error: 'link inválido ou expirado: peça um novo chamando send_media sem file_url/file_base64' });
    const now = Date.now();
    for (const [k, exp] of usedLinks) if (exp < now) usedLinks.delete(k);
    if (usedLinks.has(claims.jti)) return res.status(409).json({ error: 'este link já foi usado: peça um novo' });

    let bytes;
    let name = String(req.query.name || req.headers['x-filename'] || '');
    let mime = String(req.headers['content-type'] || '');
    try {
      if (/^multipart\/form-data/i.test(mime)) {
        const form = await new Request('http://local/', { method: 'POST', headers: { 'content-type': mime }, body: req.body }).formData();
        const file = form.get('file') || [...form.values()].find((v) => typeof v === 'object');
        if (!file || typeof file !== 'object') return res.status(400).json({ error: 'mande o arquivo no campo "file" (curl -F file=@arquivo)' });
        bytes = new Uint8Array(await file.arrayBuffer());
        name = name || file.name || '';
        mime = file.type || '';
      } else {
        bytes = new Uint8Array(req.body || []);
      }
    } catch {
      return res.status(400).json({ error: 'não consegui ler o arquivo enviado' });
    }
    if (!bytes.length) return res.status(400).json({ error: 'nenhum arquivo recebido (use -F file=@arquivo ou --data-binary @arquivo)' });
    if (bytes.length > maxBytes) return res.status(413).json({ error: `arquivo grande demais (máximo ${maxBytes / 1024 / 1024} MB)` });

    // Daqui em diante o link conta como usado, mesmo se o envio falhar (peça um novo).
    usedLinks.set(claims.jti, (claims.exp || 0) * 1000 + 60_000);

    const fileName = safeName(claims.fn || name) || 'arquivo';
    const fileMime = guessMime(fileName, mime);
    const id = randomId(18);
    const timer = setTimeout(() => forget(id), OUTBOX_TTL * 1000);
    timer.unref?.();
    outbox.set(id, { bytes, mime: fileMime, name: fileName, reads: 0, timer });
    const outboxUrl = `${baseUrl(`${req.protocol}://${req.get('host')}`)}/outbox/${signer.sign('ob', { id }, OUTBOX_TTL)}`;

    try {
      const inst = await registry.get(claims.i);
      const payload = { chat_id: claims.c, type: claims.t || 'document', caption: claims.cap, file_name: fileName, reply_to_message_id: claims.r };
      let result;
      let via = 'link';
      try {
        result = await sendToWhatsApp(inst, { ...payload, file: outboxUrl, mimetype: fileMime });
      } catch (err) {
        // A uazapi não conseguiu baixar do link: tenta mandando o arquivo inteiro em base64.
        console.warn(`[send-file] envio por link falhou (${err.message}); tentando base64`);
        via = 'base64';
        const b64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64');
        result = await sendToWhatsApp(inst, { ...payload, file: `data:${fileMime};base64,${b64}`, mimetype: fileMime });
      }
      console.log(`[send-file] enviado (${via}) instância="${inst.name}" ${bytes.length} bytes tipo=${payload.type}`);
      res.json({ sent: true, instance: inst.name, id: result?.messageid || result?.id, chat: result?.chatid, status: result?.status, fileName, bytes: bytes.length, mime: fileMime, via });
    } catch (err) {
      res.status(502).json({ error: err?.message || String(err), fileName, bytes: bytes.length });
    } finally {
      forget(id);
    }
  });

  return { router, link, maxBytes };
}
