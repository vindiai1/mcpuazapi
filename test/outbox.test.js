// Caixa de saída: retomada depois de reinício, conversa que não dá para conferir e prazo de resposta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOutbox, errorText } from '../src/outbox.js';

const httpError = (status, message = 'x') => Object.assign(new Error(message), { status });
function setup({ dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-')), plan = [], chat = [], ...opts } = {}) {
  const sends = [];
  const alerts = [];
  const client = {
    async sendText(p) {
      sends.push(p);
      const step = plan.shift() || {};
      if (step.hang) await new Promise((r) => setTimeout(r, step.hang));
      if (step.sent !== false) chat.push({ messageid: `M${sends.length}`, fromMe: true, wasSentByApi: true, text: p.text, messageTimestamp: Date.now() });
      if (step.err) throw step.err;
      return chat.at(-1);
    },
    async findMessages() {
      if (opts.findFails) throw new Error('fora do ar');
      return { messages: chat.slice().reverse() };
    },
  };
  const inst = { name: 'n1', client };
  const box = createOutbox({
    dataDir: dir,
    registry: { get: async () => inst },
    alerts: { addSystem: (a) => alerts.push(a), closeByKey: () => 0 },
    retryStepsMs: [10, 10],
    waitMs: 400,
    confirmMs: 0,
    ...opts,
  });
  return { dir, box, sends, alerts, chat, inst };
}
const payload = { number: '5511900000001@s.whatsapp.net', text: 'oi' };

test('reinício no meio: já tinha saído, então não manda de novo', async () => {
  const first = setup();
  fs.writeFileSync(path.join(first.dir, 'outbox.json'), JSON.stringify([{ id: 'a1', key: 'k', instance: 'n1', payload, status: 'sending', attempts: 1, createdAt: Date.now() - 2000, updatedAt: Date.now() - 2000 }]));
  const chat = [{ messageid: 'OLD', fromMe: true, wasSentByApi: true, text: 'oi', messageTimestamp: Date.now() - 1500 }];
  const { box, sends } = setup({ dir: first.dir, chat });
  assert.equal(box.resume(5), 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sends.length, 0);
  assert.equal(box._items()[0].status, 'sent');
  assert.equal(box._items()[0].messageId, 'OLD');
});

test('reinício no meio: não tinha saído, então manda uma vez', async () => {
  const first = setup();
  fs.writeFileSync(path.join(first.dir, 'outbox.json'), JSON.stringify([{ id: 'a1', key: 'k', instance: 'n1', payload, status: 'retrying', attempts: 1, retries: 1, createdAt: Date.now() - 2000, updatedAt: Date.now() - 2000 }]));
  const { box, sends } = setup({ dir: first.dir });
  box.resume(5);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sends.length, 1);
  assert.equal(box._items()[0].status, 'sent');
});

test('sem conseguir conferir a conversa: não arrisca duplicar e avisa que não sabe', async () => {
  const { box, inst, sends, alerts } = setup({ plan: [{ err: httpError(500, 'caiu') }], findFails: true });
  const r = await box.send({ inst, payload });
  assert.equal(r.status, 'failed');
  assert.match(r.error, /não deu para conferir/i);
  assert.match(r.error, /confira antes de mandar de novo/);
  assert.equal(sends.length, 1);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'envio_falhou');
});

test('demorou: responde que ainda está mandando, termina sozinho e a repetição pega o mesmo envio', async () => {
  const { box, inst, sends } = setup({ plan: [{ hang: 700 }] });
  const r = await box.send({ inst, payload });
  assert.equal(r.status, 'sending');
  const again = await box.send({ inst, payload });
  assert.equal(again.duplicate, true);
  assert.equal(again.status, 'sent');
  assert.equal(sends.length, 1);
});

test('mesmo texto em outra conversa, citando outra mensagem ou depois da janela é envio novo', async () => {
  let t = Date.now();
  const { box, inst, sends } = setup({ now: () => t });
  await box.send({ inst, payload });
  await box.send({ inst, payload: { ...payload, number: 'G@g.us' } });
  await box.send({ inst, payload: { ...payload, replyid: 'Z' } });
  assert.equal(sends.length, 3);
  t += 11 * 60_000;
  await box.send({ inst, payload });
  assert.equal(sends.length, 4);
});

test('grupo: conversa dos outros não impede a nova tentativa', async () => {
  const chat = [{ messageid: 'X', fromMe: false, text: 'oi gente', messageTimestamp: Date.now() + 1000 }];
  const { box, inst, sends } = setup({ plan: [{ err: httpError(500), sent: false }], chat });
  const r = await box.send({ inst, payload: { number: 'G@g.us', text: 'segue' } });
  assert.equal(r.status, 'sent');
  assert.equal(sends.length, 2);
});

test('texto do erro nunca vem vazio', () => {
  assert.equal(errorText(new Error('')), 'Error');
  assert.equal(errorText(undefined), 'erro sem descrição');
  assert.equal(errorText(Object.assign(new AggregateError([]), { code: 'ETIMEDOUT' })), 'ETIMEDOUT');
});
