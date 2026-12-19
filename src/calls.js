// Ligações do WhatsApp (uazapi): fazer ligação (toque ou com áudio), recusar ligação recebida
// e acompanhar o resultado (tocou, atendeu, recusou, perdeu) pelos eventos "call" do webhook.
// Os eventos NÃO trazem o áudio da ligação: não dá para ouvir nem gravar o que a pessoa fala.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

const KEEP = 300;
const LINK_WINDOW_MS = 5 * 60 * 1000; // evento até 5 min depois do pedido é ligado a ele

// event.callResult do CallLog (registro final, chega uns segundos depois que a ligação termina).
export const CALL_RESULTS = {
  0: { code: 'answered', label: 'atendida' },
  1: { code: 'rejected', label: 'recusada' },
  2: { code: 'cancelled', label: 'cancelada' },
  3: { code: 'answered_elsewhere', label: 'atendida em outro aparelho' },
  4: { code: 'missed', label: 'não atendida (perdida)' },
  5: { code: 'invalid', label: 'inválida' },
  6: { code: 'unavailable', label: 'indisponível' },
  8: { code: 'failed', label: 'falhou' },
  9: { code: 'abandoned', label: 'abandonada' },
};

const digits = (s) => String(s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
// Compara números tolerando o 9º dígito do Brasil e o DDI: bate pelos últimos 8 dígitos.
export function samePhone(a, b) {
  const x = digits(a);
  const y = digits(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length >= 8 && y.length >= 8 && x.slice(-8) === y.slice(-8);
}

const toIso = (v) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  }
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
};

// Todos os identificadores de pessoa que aparecem num evento de ligação.
function peersOf(body) {
  const e = body?.event || {};
  return [body?.chatid, body?.sender_pn, body?.chatlid, body?.sender_lid, e.From, e.CallCreator, e.callCreatorJID, e.CallCreatorAlt, e.FromAlt]
    .filter((v) => typeof v === 'string' && v && !v.endsWith('@g.us'));
}

// Situação de uma ligação a partir dos eventos guardados.
export function describeCall(c) {
  if (!c) return { status: 'unknown', label: 'sem informação' };
  if (c.result !== undefined && CALL_RESULTS[c.result]) {
    const r = CALL_RESULTS[c.result];
    return { status: r.code, label: r.label, final: true };
  }
  if (c.result !== undefined) return { status: 'other', label: `resultado ${c.result}`, final: true };
  if (c.rejectedAt) return { status: 'rejected', label: 'recusada', final: true };
  if (c.acceptedAt && c.endedAt) return { status: 'answered', label: 'atendida (já encerrada)', final: true };
  if (c.acceptedAt) return { status: 'in_progress', label: 'atendida, em andamento' };
  if (c.endedAt) return { status: 'not_answered', label: `encerrada sem atender${c.endReason ? ` (${c.endReason})` : ''}` };
  if (c.offeredAt) return { status: 'ringing', label: 'tocando' };
  return { status: 'requested', label: 'pedido aceito pela uazapi, aguardando o WhatsApp' };
}

export function createCalls({ config, registry, dataDir }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'calls.json');
  let items = [];
  try {
    items = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }
  const stats = { events: 0, lastEventAt: null, lastError: null };
  let saveTimer = null;

  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    items = items.slice(-KEEP);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }
  const save = () => {
    if (!saveTimer) saveTimer = setTimeout(saveNow, 300);
  };

  const enabled = Boolean(config.webhookSecret && config.publicUrl);
  const webhookUrl = () => (enabled ? `${config.publicUrl}/webhook/uazapi/${config.webhookSecret}/call` : null);

  // Registra um pedido de ligação feito por aqui (make_call).
  function recordRequest(data) {
    const item = {
      id: crypto.randomBytes(4).toString('hex'),
      direction: 'outgoing',
      viaApi: true,
      requestedAt: new Date().toISOString(),
      events: [],
      ...data,
    };
    items.push(item);
    saveNow();
    return item;
  }

  function findByCallId(instance, callId) {
    if (!callId) return null;
    return items.find((i) => i.instance === instance && i.callId === callId) || null;
  }

  // Pedido nosso (ainda sem CallID) para o mesmo número, feito há pouco.
  function findOpenRequest(instance, peers) {
    const cutoff = Date.now() - LINK_WINDOW_MS;
    for (let k = items.length - 1; k >= 0; k--) {
      const i = items[k];
      if (i.instance !== instance || !i.viaApi || i.callId) continue;
      if (Date.parse(i.requestedAt) < cutoff) break;
      if (peers.some((p) => samePhone(p, i.jid || i.number) || samePhone(p, i.number))) return i;
    }
    return null;
  }

  async function handleEvent(body) {
    if (String(body?.EventType || '').toLowerCase() !== 'call') return;
    const inst = await registry.byToken(body.token);
    if (!inst) return;
    stats.events++;
    stats.lastEventAt = new Date().toISOString();
    const e = body.event || {};
    const type = String(body.type || '');
    const callId = e.CallID || e.callID || e.CallId || e.callId;
    const own = inst.number;
    const peers = peersOf(body).filter((p) => !(own && samePhone(p, own)));
    const at = toIso(e.Timestamp) || new Date().toISOString();

    let item = findByCallId(inst.name, callId);
    if (!item) item = findOpenRequest(inst.name, peers);
    if (!item) {
      // Ligação que não foi pedida por aqui (recebida ou feita no celular).
      const incoming = type === 'CallLog' ? Boolean(e.isIncoming) : !body.fromMe;
      item = { id: crypto.randomBytes(4).toString('hex'), direction: incoming ? 'incoming' : 'outgoing', viaApi: false, events: [], instance: inst.name };
      items.push(item);
    }
    if (callId && !item.callId) item.callId = callId;
    if (!item.peer && peers.length) item.peer = peers.find((p) => p.endsWith('@s.whatsapp.net')) || peers[0];
    if (!item.contactName && body.chat?.name) item.contactName = body.chat.name;

    if (type === 'CallLog') {
      item.result = Number(e.callResult);
      item.duration = Number(e.duration || 0);
      if (e.startTime) item.startedAt = toIso(e.startTime);
      if (e.isVideo !== undefined) item.isVideo = Boolean(e.isVideo);
      item.events.push({ at: new Date().toISOString(), type: 'CallLog', result: item.result, duration: item.duration });
    } else {
      const tag = String(e.Data?.Tag || e.data?.tag || '').toLowerCase();
      const state = String(body.callState || '').toLowerCase();
      if (tag === 'offer' || state === 'offered') item.offeredAt = item.offeredAt || at;
      if (tag === 'accept' || state === 'accepted') item.acceptedAt = item.acceptedAt || at;
      if (tag === 'reject' || state === 'rejected') item.rejectedAt = item.rejectedAt || at;
      if (tag === 'terminate' || state === 'terminated') {
        item.endedAt = item.endedAt || at;
        if (e.Reason) item.endReason = String(e.Reason);
        if (/accepted_elsewhere/i.test(String(e.Reason || ''))) item.acceptedElsewhere = true;
      }
      // Só os sinais que mudam o estado (latência e avisos ficam de fora).
      if (['offer', 'accept', 'reject', 'terminate'].includes(tag) || ['offered', 'accepted', 'rejected', 'terminated'].includes(state)) {
        item.events.push({ at, type: tag || state, ...(e.Reason ? { reason: String(e.Reason) } : {}) });
      }
    }
    // "Toque": desliga assim que a pessoa atende (para ela ver a mensagem rápido).
    if (item.hangupOnAnswer && item.acceptedAt && !item.endedAt && !item.hangupAt && item.result === undefined) {
      item.hangupAt = new Date().toISOString();
      inst.client
        .rejectCall({ number: digits(item.jid || item.number || item.peer), ...(item.callId ? { id: item.callId } : {}) })
        .then(() => console.log(`[ligação] ${inst.name}: desliguei ao atender (toque)`))
        .catch((err) => {
          item.hangupError = err.message;
          save();
          console.warn(`[ligação] ${inst.name}: não consegui desligar ao atender: ${err.message}`);
        });
    }
    item.events = item.events.slice(-20);
    item.updatedAt = new Date().toISOString();
    const d = describeCall(item);
    console.log(`[ligação] ${inst.name} ${item.direction === 'incoming' ? 'de' : 'para'} ${digits(item.peer || item.number) || '?'}: ${d.label}`);
    save();
  }

  const router = express.Router();
  router.post('/webhook/uazapi/:secret/call', express.json({ limit: '1mb' }), (req, res) => {
    const given = Buffer.from(String(req.params.secret || ''));
    const expected = Buffer.from(String(config.webhookSecret || ''));
    if (!config.webhookSecret || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.status(404).end();
    res.status(200).json({ ok: true });
    handleEvent(req.body).catch((err) => {
      stats.lastError = `${new Date().toISOString()} ${err.message}`;
      console.error('[ligação] erro no webhook:', err.message);
    });
  });

  // Cadastra (sem mexer nos outros) um webhook só para eventos de ligação em cada instância.
  async function ensureWebhook(inst) {
    const url = webhookUrl();
    if (!url) return { instance: inst.name, action: 'disabled' };
    const current = await inst.client.getWebhooks();
    const list = Array.isArray(current) ? current : current ? [current] : [];
    const mine = list.find((w) => w?.url === url);
    const cfg = { url, events: ['call'], enabled: true };
    if (mine && mine.enabled !== false && (mine.events || []).includes('call')) return { instance: inst.name, action: 'ok' };
    if (mine) {
      await inst.client.updateWebhook({ id: mine.id, ...cfg });
      return { instance: inst.name, action: 'updated' };
    }
    const others = list.filter((w) => w?.url && w.url !== url);
    await inst.client.addWebhook(cfg);
    const after = await inst.client.getWebhooks();
    const afterList = Array.isArray(after) ? after : after ? [after] : [];
    const afterUrls = new Set(afterList.map((w) => w?.url));
    // Proteção: se a uazapi substituiu em vez de adicionar, recadastra os que sumiram.
    for (const w of others) {
      if (afterUrls.has(w.url)) continue;
      console.error(`[ligação] ATENÇÃO: o webhook ${w.id || ''} de "${inst.name}" sumiu ao cadastrar o de ligações; restaurando`);
      const { url: wUrl, events, excludeMessages, addUrlEvents, addUrlTypesMessages, enabled: wEnabled } = w;
      await inst.client.addWebhook({ url: wUrl, events, excludeMessages, addUrlEvents, addUrlTypesMessages, enabled: wEnabled });
    }
    return { instance: inst.name, action: 'added' };
  }

  const ensured = new Map(); // instância -> horário da última checagem
  async function ensureWebhookOnce(inst) {
    const last = ensured.get(inst.name);
    if (last && Date.now() - last < 10 * 60 * 1000) return { instance: inst.name, action: 'ok' };
    const r = await ensureWebhook(inst);
    ensured.set(inst.name, Date.now());
    if (r.action !== 'ok') console.log(`[ligação] webhook de ligações ${r.action === 'added' ? 'adicionado' : r.action === 'updated' ? 'atualizado' : r.action} em "${inst.name}"`);
    return r;
  }

  async function ensureWebhooks() {
    if (!enabled) {
      console.log('[ligação] eventos de ligação desligados (defina WEBHOOK_SECRET e PUBLIC_URL)');
      return [];
    }
    const out = [];
    // Ao subir, só nos números principais; nos outros o webhook é cadastrado antes da primeira ligação.
    for (const inst of await (registry.core ? registry.core() : registry.all())) {
      try {
        out.push(await ensureWebhookOnce(inst));
      } catch (err) {
        console.error(`[ligação] falha ao cadastrar o webhook de ligações em "${inst.name}": ${err.message}`);
        out.push({ instance: inst.name, action: 'error', error: err.message });
      }
    }
    return out;
  }

  // Faz a ligação (usada por make_call e pelo toque automático).
  async function dial(inst, { number, ringSeconds, fileUrl, hangupOnAnswer, audioLabel, nudgeId }) {
    const num = digits(number);
    if (num.length < 8) throw new Error(`Número inválido: "${number}". Use DDI + DDD + número.`);
    // Confere se o número tem WhatsApp (e pega o JID certo, com ou sem o 9º dígito).
    let jid;
    try {
      const chk = await inst.client.checkNumbers([num]);
      const row = (Array.isArray(chk) ? chk : chk?.numbers || [])[0];
      if (row && row.isInWhatsapp === false) throw new Error(`O número ${num} não tem WhatsApp. Nada foi feito.`);
      jid = row?.jid;
    } catch (err) {
      if (/não tem WhatsApp/.test(err.message)) throw err;
    }
    const callDuration = ringSeconds ?? (fileUrl ? undefined : 30);
    // Liga os eventos de ligação nessa instância antes de ligar (para saber se atenderam).
    try {
      await ensureWebhookOnce(inst);
    } catch (err) {
      console.warn(`[ligação] webhook de ligações indisponível em "${inst.name}": ${err.message}`);
    }
    const body = { number: num };
    if (callDuration !== undefined) body.call_duration = callDuration;
    if (fileUrl) body.fileUrl = fileUrl;
    const r = await inst.client.makeCall(body);
    const item = recordRequest({
      instance: inst.name,
      number: num,
      jid,
      callDuration,
      hangupOnAnswer: hangupOnAnswer ?? !fileUrl,
      audio: fileUrl ? audioLabel || 'link' : 'sem áudio (só toque)',
      confirmed: r?.confirmed,
      callId: r?.call?.id || r?.call?.ID || r?.call?.callId || r?.call?.CallID || undefined,
      uazapiResponse: r?.response,
      ...(nudgeId ? { nudgeId } : {}),
    });
    return { item, raw: r };
  }

  function get(id) {
    return items.find((i) => i.id === id || (i.callId && i.callId === id)) || null;
  }

  function list({ instance, number, direction, limit = 20 } = {}) {
    let l = items;
    if (instance) l = l.filter((i) => i.instance === instance);
    if (direction && direction !== 'all') l = l.filter((i) => i.direction === direction);
    if (number) l = l.filter((i) => samePhone(i.peer, number) || samePhone(i.number, number) || samePhone(i.jid, number));
    return l.slice(-limit).reverse();
  }

  // Espera um resultado final (ou o tempo acabar).
  async function waitFor(id, seconds) {
    const end = Date.now() + seconds * 1000;
    while (Date.now() < end) {
      const c = get(id);
      if (describeCall(c).final) return c;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return get(id);
  }

  function status() {
    return { enabled, webhook: enabled ? 'cadastrado nas instâncias ao subir e antes de cada ligação' : 'desligado', stored: items.length, ...stats };
  }

  return { router, handleEvent, ensureWebhooks, ensureWebhookOnce, recordRequest, dial, get, list, waitFor, status, update: (item, patch) => (Object.assign(item, patch), saveNow(), item) };
}
