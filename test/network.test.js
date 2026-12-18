// Falhas de rede na conversa com a uazapi: repetição segura e envio sem duplicar.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createUazapiClient } from '../src/uazapi.js';
import { fetchRetry, isNetworkError, neverReachedServer } from '../src/net.js';

let server, base;
const hits = {};
const sent = []; // mensagens que a "uazapi" registrou como enviadas
const plan = {}; // path -> lista de ações por chamada: 'drop' (derruba a conexão), 'drop-after-send', 'ok'

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const path = req.url.split('?')[0];
      hits[path] = (hits[path] || 0) + 1;
      const action = (plan[path] || []).shift() || 'ok';
      const json = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      const b = body ? JSON.parse(body) : {};
      if (path === '/send/text') {
        const msg = { messageid: `M${sent.length + 1}`, chatid: b.number, fromMe: true, text: b.text, messageTimestamp: Date.now() };
        if (action === 'drop') return req.socket.destroy(); // caiu antes de enviar
        sent.push(msg);
        if (action === 'drop-after-send') return req.socket.destroy(); // enviou, mas a resposta se perdeu
        return json(msg);
      }
      if (action === 'drop') return req.socket.destroy();
      if (path === '/message/find') return json({ messages: sent.filter((m) => m.chatid === b.chatid).slice().reverse() });
      if (path === '/instance/status') return json({ instance: { name: 'teste', status: 'connected' } });
      return json({ ok: true });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const client = () => createUazapiClient({ baseUrl: base, token: 't', minGapMs: 0, retryBaseMs: 5, verifyWaitsMs: [5, 5] });
const reset = () => {
  for (const k of Object.keys(hits)) delete hits[k];
  for (const k of Object.keys(plan)) delete plan[k];
};

test('leitura: conexão cai e a chamada é repetida sozinha', async () => {
  reset();
  plan['/message/find'] = ['drop', 'drop'];
  const r = await client().findMessages({ chatid: 'X@g.us' });
  assert.ok(Array.isArray(r.messages));
  assert.equal(hits['/message/find'], 3);
});

test('status: conexão cai uma vez e volta', async () => {
  reset();
  plan['/instance/status'] = ['drop'];
  const r = await client().status();
  assert.equal(r.instance.status, 'connected');
  assert.equal(hits['/instance/status'], 2);
});

test('envio de texto: resposta perdida mas mensagem saiu -> não reenvia', async () => {
  reset();
  sent.length = 0;
  plan['/send/text'] = ['drop-after-send'];
  const r = await client().sendText({ number: '5511999999999@s.whatsapp.net', text: 'oi, tudo bem?' });
  assert.equal(hits['/send/text'], 1);
  assert.equal(sent.length, 1);
  assert.equal(r.messageid, 'M1');
  assert.equal(r.recoveredAfterNetworkError, true);
});

test('envio de texto: caiu antes de sair -> confere e envia de novo uma vez', async () => {
  reset();
  sent.length = 0;
  plan['/send/text'] = ['drop'];
  const r = await client().sendText({ number: '5511999999999', text: 'segunda tentativa' });
  assert.equal(hits['/send/text'], 2);
  assert.equal(sent.length, 1);
  assert.equal(r.text, 'segunda tentativa');
  assert.ok(hits['/message/find'] >= 1);
});

test('envio de texto: mensagem igual antiga não conta como enviada', async () => {
  reset();
  sent.length = 0;
  sent.push({ messageid: 'OLD', chatid: 'Y@g.us', fromMe: true, text: 'ok', messageTimestamp: Date.now() - 10 * 60 * 1000 });
  plan['/send/text'] = ['drop'];
  const r = await client().sendText({ number: 'Y@g.us', text: 'ok' });
  assert.equal(hits['/send/text'], 2);
  assert.notEqual(r.messageid, 'OLD');
});

test('envio de mídia: falha de rede não repete e explica', async () => {
  reset();
  plan['/send/media'] = ['drop'];
  await assert.rejects(client().sendMedia({ number: 'Z@g.us', type: 'image', file: 'https://x/y.jpg' }), (err) => {
    assert.match(err.message, /falha de rede/);
    assert.match(err.message, /pode ter sido feita/);
    return true;
  });
  assert.equal(hits['/send/media'], 1);
});

test('servidor fora do ar (conexão recusada): erro claro com o motivo', async () => {
  const port = await new Promise((r) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
  const c = createUazapiClient({ baseUrl: `http://127.0.0.1:${port}`, token: 't', minGapMs: 0, retryBaseMs: 1 });
  await assert.rejects(c.sendText({ number: 'A@g.us', text: 'x' }), (err) => {
    assert.match(err.message, /ECONNREFUSED/);
    assert.equal(err.network, true);
    return true;
  });
});

test('fetchRetry repete só falha de rede', async () => {
  reset();
  plan['/arquivo'] = ['drop'];
  const res = await fetchRetry(`${base}/arquivo`, {}, { baseMs: 1 });
  assert.equal(res.status, 200);
  assert.equal(hits['/arquivo'], 2);
});

test('classificação de erros de rede', () => {
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const reset_ = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  assert.equal(isNetworkError(refused), true);
  assert.equal(neverReachedServer(refused), true);
  assert.equal(isNetworkError(reset_), true);
  assert.equal(neverReachedServer(reset_), false);
  assert.equal(isNetworkError(new Error('outra coisa')), false);
});
