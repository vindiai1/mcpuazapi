// Caixa de saída dos textos: depois que um envio aprovado chega ao servidor, ele é do servidor.
//
// - Falha passageira (rede, 429, 5xx, número desconectado): tenta de novo sozinho, por cerca de 15 min.
// - Nunca manda duas vezes: se um envio anterior pode ter saído, confere na conversa antes de repetir; e o mesmo
//   texto pedido de novo para a mesma conversa (chamada repetida porque a resposta se perdeu) devolve o envio anterior.
// - Nunca falha calado: o estado fica gravado e, se desistir, abre um alerta (list_alerts) com o motivo.
// - Reinício do servidor no meio: o que ficou aberto é retomado ao subir.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sleep, neverReachedServer } from './net.js';

const OPEN = ['sending', 'retrying'];
const KEEP = 500;
const RETRY_STEPS_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 180_000, 240_000, 240_000];

const tsMs = (m) => {
  const n = Number(m?.messageTimestamp || 0);
  return n && n < 1e12 ? n * 1000 : n;
};
const textOf = (m) => String(m?.text ?? m?.content?.text ?? '').trim();
const isTalk = (m) => !/call|reaction|protocol/i.test(String(m?.messageType || ''));

// Mensagem de erro que nunca vem vazia.
export function errorText(err) {
  const parts = [err?.message, err?.cause?.message, err?.cause?.code, err?.code, typeof err === 'string' ? err : '', err?.name];
  return String(parts.find((p) => typeof p === 'string' && p.trim()) || 'erro sem descrição');
}

export function createOutbox({
  dataDir,
  registry,
  store = null,
  alerts = null,
  onSent = () => {},
  retryStepsMs = RETRY_STEPS_MS,
  waitMs = 25_000, // quanto a chamada espera antes de responder "ainda tentando"
  confirmMs = 20_000, // depois de sair, quando conferir se o WhatsApp recusou (0 = não confere)
  duplicateWindowMs = 10 * 60_000,
  now = () => Date.now(),
}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'outbox.json');
  let items = [];
  try {
    items = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    items = [];
  }
  const running = new Map(); // id -> promessa da tentativa em andamento
  const timers = new Map(); // id -> timer da próxima tentativa
  const stats = { sent: 0, retried: 0, recovered: 0, duplicatesAvoided: 0, failed: 0, lastError: undefined };

  function save() {
    const open = items.filter((i) => OPEN.includes(i.status));
    const done = items.filter((i) => !OPEN.includes(i.status)).slice(-KEEP);
    items = [...done, ...open].sort((a, b) => a.createdAt - b.createdAt);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items));
    fs.renameSync(tmp, file);
  }

  const keyOf = (instance, payload) =>
    crypto
      .createHash('sha256')
      .update(JSON.stringify([instance, payload.number, String(payload.text || '').trim(), payload.replyid || '']))
      .digest('hex')
      .slice(0, 24);

  function patch(item, data) {
    Object.assign(item, data, { updatedAt: now() });
    save();
    if (item.suggestionId && store) {
      const s = { status: item.status, error: item.status === 'sent' ? undefined : item.error, sentText: item.payload.text };
      if (item.status === 'sent') Object.assign(s, { sentMessageId: item.messageId, decidedAt: new Date(item.sentAt).toISOString() });
      if (item.status === 'failed') s.decidedAt = new Date().toISOString();
      store.update(item.suggestionId, s);
    }
  }

  const log = (item, msg) => console.log(`[envio ${item.id}] ${item.instance} ${item.payload.number}: ${msg}`);

  // Olha a conversa: a mensagem já saiu? Mudou alguma coisa desde o primeiro envio?
  async function inspect(inst, item) {
    const r = await inst.client.findMessages({ chatid: item.payload.number, limit: 30, offset: 0, timeoutMs: 9_000 });
    const list = r?.messages || [];
    // Conversa por LID pode estar guardada pelo número: vazia não prova que não saiu.
    if (!list.length && String(item.payload.number).endsWith('@lid')) throw new Error('conversa não encontrada para conferir');
    const since = item.createdAt - 5_000;
    const recent = list.filter((m) => tsMs(m) >= since);
    const text = String(item.payload.text).trim();
    const mine = recent.find((m) => m.fromMe && textOf(m) === text && !known(m, item));
    // Conversa andou: a pessoa escreveu (só em conversa individual; grupo sempre tem gente falando) ou o dono respondeu pelo celular.
    const isGroup = String(item.payload.number).endsWith('@g.us');
    const changed = recent.some((m) => isTalk(m) && tsMs(m) >= (item.askedAt || since) && !known(m, item) && (m.fromMe ? !m.wasSentByApi : !isGroup));
    return { found: mine || null, changed };
  }
  // Mensagem de outro envio desta caixa (não conta como "este já saiu").
  function known(m, item) {
    const id = m.messageid || m.id;
    return items.some((i) => i !== item && i.messageId && i.messageId === id);
  }

  function markSent(item, r, recovered) {
    clearTimeout(timers.get(item.id));
    timers.delete(item.id);
    patch(item, { status: 'sent', messageId: r?.messageid || r?.id, sentAt: now(), waStatus: r?.status, error: undefined, nextTryAt: undefined });
    stats.sent++;
    if (recovered) stats.recovered++;
    alerts?.closeByKey?.(`envio:${item.key}`, 'a mensagem saiu');
    onSent(item.instance, item.payload.number, item.messageId);
    log(item, `${recovered ? 'já tinha saído' : 'saiu'} (tentativa ${item.attempts}, id ${item.messageId || '?'})`);
    if (confirmMs && item.messageId) setTimeout(() => confirm(item).catch(() => {}), confirmMs).unref?.();
  }

  // A uazapi aceitou, mas o WhatsApp pode recusar depois (status "Failed"): avisa em vez de ficar como enviada.
  async function confirm(item) {
    const inst = await registry.get(item.instance);
    const r = await inst.client.findMessages({ chatid: item.payload.number, limit: 30, offset: 0, timeoutMs: 9_000 });
    const m = (r?.messages || []).find((x) => (x.messageid || x.id) === item.messageId);
    if (!m || !/fail|error/i.test(String(m.status || '')) || item.status !== 'sent') return;
    item.maybeSent = false;
    giveUp(item, `O WhatsApp recusou a entrega (status ${m.status}). Confira o número da conversa antes de mandar de novo`, { alert: true });
  }

  function giveUp(item, error, { alert = Boolean(item.retries) } = {}) {
    clearTimeout(timers.get(item.id));
    timers.delete(item.id);
    patch(item, { status: 'failed', error, nextTryAt: undefined });
    stats.failed++;
    stats.lastError = `${new Date().toISOString()} ${error}`;
    console.error(`[envio ${item.id}] ${item.instance} ${item.payload.number}: NÃO SAIU: ${error}`);
    if (alert) {
      alerts?.addSystem?.({
        key: `envio:${item.key}`,
        kind: 'envio_falhou',
        instance: item.instance,
        chatName: item.chatName || item.payload.number,
        text: `Mensagem aprovada que não saiu: ${item.payload.text}`,
        reason: error,
      });
    }
  }

  function later(item, error) {
    const step = retryStepsMs[item.retries || 0];
    if (step === undefined) {
      return giveUp(item, `${error}. Tentei ${item.attempts} vez(es) e parei.${item.maybeSent ? ' Não deu para confirmar na conversa se ela saiu: confira antes de mandar de novo.' : ''}`);
    }
    patch(item, { status: 'retrying', error, retries: (item.retries || 0) + 1, nextTryAt: now() + step });
    stats.lastError = `${new Date().toISOString()} ${error}`;
    log(item, `falhou (${error}); nova tentativa em ${Math.round(step / 1000)} s`);
    clearTimeout(timers.get(item.id));
    const t = setTimeout(() => run(item), step);
    t.unref?.();
    timers.set(item.id, t);
    return undefined;
  }

  const passing = (err) => Boolean(err?.network) || err?.status === 429 || err?.status >= 500;

  async function attempt(item) {
    let inst;
    try {
      inst = await registry.get(item.instance);
    } catch (err) {
      return later(item, errorText(err));
    }
    // Uma tentativa anterior: confere a conversa antes de mandar de novo.
    if (item.attempts > 0) {
      let seen;
      try {
        seen = await inspect(inst, item);
      } catch (err) {
        return later(item, `${item.error || 'envio sem confirmação'}; não deu para conferir a conversa (${errorText(err)})`);
      }
      if (seen.found) return markSent(item, seen.found, true);
      if (seen.changed && !item.force) {
        return giveUp(item, `Chegou mensagem nova na conversa antes de ela sair, então não mandei (motivo da primeira falha: ${item.error})`);
      }
      stats.retried++;
    }
    patch(item, { status: 'sending', attempts: item.attempts + 1 });
    try {
      return markSent(item, await inst.client.sendText(item.payload), false);
    } catch (err) {
      const error = errorText(err);
      if (!neverReachedServer(err?.cause) && err?.status !== 429) item.maybeSent = true;
      if (passing(err)) return later(item, error);
      return giveUp(item, error);
    }
  }

  function run(item) {
    if (running.has(item.id)) return running.get(item.id);
    clearTimeout(timers.get(item.id));
    timers.delete(item.id);
    const p = attempt(item)
      .catch((err) => giveUp(item, errorText(err)))
      .finally(() => running.delete(item.id));
    running.set(item.id, p);
    return p;
  }

  // Espera o desfecho (inclui as primeiras repetições); passou do prazo, devolve como está e o servidor segue tentando.
  async function settle(item, extra = {}) {
    const end = Date.now() + waitMs;
    while (OPEN.includes(item.status) && Date.now() < end) {
      const p = running.get(item.id);
      const tick = sleep(Math.min(p ? 1000 : 100, Math.max(1, end - Date.now())));
      await (p ? Promise.race([p, tick]) : tick);
    }
    return { ...item, ...extra };
  }

  const last = (fn) => items.filter(fn).at(-1);

  return {
    // Manda (ou devolve o envio igual já feito). Não lança erro por falha de envio: olhe "status".
    async send({ inst, payload, chatName, suggestionId, force = false, repeat = false }) {
      const key = keyOf(inst.name, payload);
      const same = repeat
        ? null
        : last((i) => i.key === key && !i.moved && (OPEN.includes(i.status) || (i.status !== 'failed' && now() - i.updatedAt < duplicateWindowMs)));
      if (same) {
        stats.duplicatesAvoided++;
        if (suggestionId && !same.suggestionId) same.suggestionId = suggestionId;
        if (force) same.force = true;
        patch(same, {});
        log(same, `pedido repetido (${same.status}); nada mandado de novo`);
        return settle(same, { duplicate: true });
      }
      // Tentativa anterior que falhou sem certeza: retoma a mesma, conferindo a conversa antes.
      const unsure = repeat ? null : last((i) => i.key === key && i.status === 'failed' && i.maybeSent && now() - i.createdAt < 24 * 3600_000);
      let item = unsure;
      if (item) {
        Object.assign(item, { retries: 0, askedAt: now(), force: force || undefined, suggestionId: suggestionId || item.suggestionId });
        patch(item, { status: 'sending' });
      } else {
        item = { id: crypto.randomBytes(4).toString('hex'), key, instance: inst.name, chatName, payload, suggestionId, force: force || undefined, status: 'sending', attempts: 0, createdAt: now() };
        items.push(item);
        patch(item, {});
      }
      run(item);
      return settle(item);
    },
    // Envio ligado a uma sugestão, esperando se estiver em andamento.
    async forSuggestion(id) {
      const item = last((i) => i.suggestionId === id);
      return item ? settle(item) : null;
    },
    // A conversa andou (o Claude viu mensagem nova): o mesmo texto mandado depois disso é um envio novo.
    // Devolve o último envio recente nessa conversa com o mesmo texto, para avisar.
    moved(instance, payload) {
      const key = keyOf(instance, payload);
      const prev = last((i) => i.key === key && i.status === 'sent' && now() - i.updatedAt < duplicateWindowMs) || null;
      let changed = false;
      for (const i of items) {
        if (i.instance === instance && i.payload.number === payload.number && !OPEN.includes(i.status) && !i.moved) {
          i.moved = true;
          changed = true;
        }
      }
      if (changed) save();
      return prev;
    },
    // Ao subir: retoma o que estava aberto quando o servidor parou.
    resume(delayMs = 5_000) {
      const open = items.filter((i) => OPEN.includes(i.status));
      for (const item of open) {
        if (item.status === 'sending' && item.attempts > 0) item.maybeSent = true;
        const t = setTimeout(() => run(item), delayMs);
        t.unref?.();
        timers.set(item.id, t);
      }
      if (open.length) {
        save();
        console.log(`[envio] retomando ${open.length} envio(s) aberto(s)`);
      }
      // Sugestões presas em "sending" de versões antigas, sem registro aqui.
      for (const s of store?.list({ status: 'sending', limit: 1000 }) || []) {
        if (!items.some((i) => i.suggestionId === s.id)) store.update(s.id, { status: 'failed', error: 'o servidor reiniciou no meio do envio; confira a conversa antes de mandar de novo' });
      }
      return open.length;
    },
    notSent({ sinceMs = 24 * 3600_000, canSee = () => true } = {}) {
      return items.filter((i) => ['retrying', 'failed'].includes(i.status) && now() - i.createdAt < sinceMs && canSee(i.instance)).reverse();
    },
    status(canSee = () => true) {
      const c = {};
      for (const i of items) if (canSee(i.instance)) c[i.status] = (c[i.status] || 0) + 1;
      return { now: c, sinceStart: stats };
    },
    _items: () => items,
    _idle: async () => {
      while (running.size) await Promise.all([...running.values()]);
      await sleep(0);
    },
  };
}
