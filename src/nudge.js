// "Dar um toque": roda no próprio servidor (sem gastar token do Claude).
// 1) liga para a pessoa e desliga assim que ela atende;
// 2) logo que atendeu, responde citando a mensagem que espera resposta, com um lembrete curto;
// 3) se não atendeu, espera a ligação cair, espera um pouco e tenta de novo (padrão: 3 tentativas);
// 4) depois do último toque sem atender, espera mais alguns minutos (padrão 5) e, se ela ainda não respondeu,
//    manda a mensagem final citando a mesma mensagem;
// para na hora em que a pessoa responder na conversa.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describeCall, samePhone } from './calls.js';

const KEEP = 200;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tsMs = (v) => {
  const n = Number(v || 0);
  return n < 1e12 ? n * 1000 : n;
};
const digits = (s) => String(s || '').split('@')[0].replace(/\D/g, '');

export function createNudges({ dataDir, registry, calls, timing = {} }) {
  const answerGraceMs = timing.answerGraceMs ?? 20_000; // tempo extra além do toque para os eventos chegarem
  const pollMs = timing.pollMs ?? 1000;
  const intervalScale = timing.intervalScale ?? 1; // só nos testes
  const replyCheckMs = timing.replyCheckMs ?? 20_000; // de quanto em quanto tempo olha se a pessoa respondeu durante as esperas
  const ACTIVE = ['calling', 'waiting', 'waiting_final', 'starting'];
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'nudges.json');
  let items = [];
  try {
    items = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(items)) items = [];
  } catch {
    items = [];
  }
  const running = new Map(); // id -> { cancel: bool }

  function save() {
    items = items.slice(-KEEP);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }
  const log = (n, text) => {
    n.log.push({ at: new Date().toISOString(), text });
    n.log = n.log.slice(-30);
    n.updatedAt = new Date().toISOString();
    save();
    console.log(`[toque ${n.id}] ${n.instance} ${n.callNumber}: ${text}`);
  };

  // A pessoa respondeu na conversa depois que o toque começou?
  async function replied(inst, n) {
    try {
      const r = await inst.client.findMessages({ chatid: n.chatId, limit: 25, offset: 0 });
      const since = Date.parse(n.createdAt);
      return (r?.messages || []).some((m) => {
        if (m.fromMe || tsMs(m.messageTimestamp) <= since) return false;
        if (/call|reaction/i.test(String(m.messageType || ''))) return false;
        if (!n.chatId.endsWith('@g.us')) return true;
        return [m.sender_pn, m.sender].some((s) => samePhone(s, n.callNumber));
      });
    } catch (err) {
      console.warn(`[toque ${n.id}] não consegui ler a conversa: ${err.message}`);
      return false;
    }
  }

  async function sendQuoted(inst, n, text) {
    const r = await inst.client.sendText({ number: n.chatId, text, replyid: n.messageId, delay: 1500, linkPreview: false });
    return r?.messageid || r?.id;
  }

  // Espera a pessoa atender (accept) ou a ligação terminar sem atender.
  async function waitAnswer(callId, n, ctl) {
    const end = Date.now() + (n.ringSeconds * 1000 + answerGraceMs);
    while (Date.now() < end && !ctl.cancel) {
      const c = calls.get(callId);
      const d = describeCall(c);
      if (c?.acceptedAt || ['answered', 'answered_elsewhere', 'in_progress'].includes(d.status)) return 'answered';
      if (d.final || d.status === 'not_answered') return d.status;
      await sleep(pollMs);
    }
    return ctl.cancel ? 'cancelled' : 'no_answer';
  }

  // Espera até `untilMs`, olhando de tempos em tempos se a pessoa respondeu. Devolve true se respondeu.
  async function waitOrReply(inst, n, ctl, untilMs) {
    let nextCheck = Date.now() + replyCheckMs * intervalScale;
    while (Date.now() < untilMs && !ctl.cancel) {
      await sleep(Math.max(1, Math.min(pollMs * 5, untilMs - Date.now(), nextCheck - Date.now())));
      if (Date.now() >= nextCheck) {
        nextCheck = Date.now() + replyCheckMs * intervalScale;
        if (await replied(inst, n)) return true;
      }
    }
    return false;
  }

  async function run(n) {
    if (running.has(n.id)) return;
    const ctl = { cancel: false };
    running.set(n.id, ctl);
    try {
      const inst = await registry.get(n.instance);
      while (!ctl.cancel && n.attemptsDone < n.attempts) {
        if (await replied(inst, n)) {
          n.status = 'replied';
          log(n, 'a pessoa respondeu; parei os toques');
          return;
        }
        n.attemptsDone++;
        n.status = 'calling';
        const { item: made } = await calls.dial(inst, { number: n.callNumber, ringSeconds: n.ringSeconds, hangupOnAnswer: true, nudgeId: n.id });
        n.callIds.push(made.id);
        log(n, `toque ${n.attemptsDone} de ${n.attempts}`);
        const outcome = await waitAnswer(made.id, n, ctl);
        if (ctl.cancel) break;
        if (outcome === 'answered') {
          const id = await sendQuoted(inst, n, n.reminderText);
          n.reminderMessageId = id;
          n.status = 'answered';
          log(n, 'atendeu: desliguei e mandei o lembrete citando a mensagem');
          return;
        }
        log(n, `não atendeu (${describeCall(calls.get(made.id)).label})`);
        if (n.attemptsDone < n.attempts) {
          n.status = 'waiting';
          n.nextAttemptAt = new Date(Date.now() + n.intervalSeconds * 1000 * intervalScale).toISOString();
          save();
          const until = Date.now() + n.intervalSeconds * 1000 * intervalScale;
          const answered = await waitOrReply(inst, n, ctl, until);
          n.nextAttemptAt = undefined;
          if (answered) {
            n.status = 'replied';
            log(n, 'a pessoa respondeu; parei os toques');
            return;
          }
        }
      }
      if (ctl.cancel) {
        n.status = 'cancelled';
        log(n, 'cancelado');
        return;
      }
      if (n.finalText) {
        // Depois do último toque, dá mais um tempo para a pessoa responder antes da mensagem final.
        const waitSec = n.finalWaitSeconds ?? 300;
        if (!n.finalAt) n.finalAt = new Date(Date.now() + waitSec * 1000 * intervalScale).toISOString();
        n.status = 'waiting_final';
        save();
        log(n, `${n.attempts} toques sem atender: espero até ${n.finalAt} antes da mensagem final`);
        if (await waitOrReply(inst, n, ctl, Date.parse(n.finalAt))) {
          n.status = 'replied';
          log(n, 'a pessoa respondeu; não mandei a mensagem final');
          return;
        }
        if (ctl.cancel) {
          n.status = 'cancelled';
          log(n, 'cancelado');
          return;
        }
      }
      if (await replied(inst, n)) {
        n.status = 'replied';
        log(n, 'a pessoa respondeu; não mandei a mensagem final');
        return;
      }
      if (n.finalText) {
        n.finalMessageId = await sendQuoted(inst, n, n.finalText);
        n.status = 'final_sent';
        log(n, `${n.attempts} toques sem resposta: mandei a mensagem final`);
      } else {
        n.status = 'no_answer';
        log(n, `${n.attempts} toques sem resposta`);
      }
    } catch (err) {
      n.status = 'failed';
      n.error = err.message;
      log(n, `falhou: ${err.message}`);
    } finally {
      running.delete(n.id);
      save();
    }
  }

  function start({ instance, chatId, callNumber, messageId, reminderText, finalText, attempts, intervalSeconds, ringSeconds, finalWaitSeconds }) {
    // Um toque por pessoa/conversa de cada vez: o novo substitui o anterior.
    for (const old of items) {
      if (old.instance === instance && old.chatId === chatId && ACTIVE.includes(old.status)) cancel(old.id, 'substituído por um toque novo');
    }
    const n = {
      id: crypto.randomBytes(4).toString('hex'),
      createdAt: new Date().toISOString(),
      status: 'starting',
      instance,
      chatId,
      callNumber: digits(callNumber),
      messageId,
      reminderText,
      finalText,
      attempts,
      intervalSeconds,
      ringSeconds,
      finalWaitSeconds: finalWaitSeconds ?? 300,
      attemptsDone: 0,
      callIds: [],
      log: [],
    };
    items.push(n);
    save();
    run(n);
    return n;
  }

  function cancel(id, reason = 'cancelado pelo usuário') {
    const n = items.find((i) => i.id === id);
    if (!n) return null;
    const ctl = running.get(id);
    if (ctl) ctl.cancel = true;
    if (ACTIVE.includes(n.status)) {
      n.status = 'cancelled';
      n.note = reason;
      save();
    }
    return n;
  }

  // Depois de reiniciar o servidor, retoma os toques que estavam no meio.
  function resume() {
    for (const n of items) {
      if (ACTIVE.includes(n.status)) {
        if (Date.now() - Date.parse(n.createdAt) > 2 * 60 * 60 * 1000) {
          n.status = 'expired';
          continue;
        }
        console.log(`[toque ${n.id}] retomando depois de reiniciar (${n.attemptsDone}/${n.attempts})`);
        run(n);
      }
    }
    save();
  }

  const get = (id) => items.find((i) => i.id === id) || null;
  const list = ({ active = false, limit = 20 } = {}) =>
    (active ? items.filter((i) => ACTIVE.includes(i.status)) : items).slice(-limit).reverse();

  return { start, cancel, get, list, resume };
}
