// Teste ponta a ponta: uazapi simulada + fluxo OAuth completo + chamadas MCP.
// Credenciais são geradas aleatoriamente a cada execução (nada fixo no código).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const PASSWORD = crypto.randomBytes(12).toString('hex');
const ADMIN_TOKEN = crypto.randomUUID();
const TOKENS = { 'denis vindi': crypto.randomUUID(), 'denis paraguay': crypto.randomUUID(), outra: crypto.randomUUID() };
const nameByToken = Object.fromEntries(Object.entries(TOKENS).map(([n, t]) => [t, n]));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = 'http://localhost:9999/callback';
const calls = [];
let mock, child;

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      if (req.url === '/instance/all') {
        if (req.headers.admintoken !== ADMIN_TOKEN) return res.writeHead(401).end('{"error":"bad admin token"}');
        return json(Object.entries(TOKENS).map(([name, token]) => ({ name, token, status: 'connected', profileName: name.toUpperCase() })));
      }
      const inst = nameByToken[req.headers.token];
      calls.push({ method: req.method, url: req.url, inst, admintoken: req.headers.admintoken, body: body ? JSON.parse(body) : null });
      if (!inst) return res.writeHead(401).end('{"error":"Invalid token."}');
      if (req.url === '/instance/status') return json({ instance: { status: 'connected', name: inst, token: 'NAO-VAZAR' }, status: { connected: true, loggedIn: true } });
      if (req.url === '/group/list') return json({ groups: [{ JID: inst === 'denis vindi' ? '120363000000000001@g.us' : '120363000000000002@g.us', Name: `Equipe ${inst}`, Participants: null }], pagination: { totalRecords: 1, hasMore: false } });
      if (req.url === '/group/info') return json({ JID: '120363000000000001@g.us', Name: 'Equipe', Participants: [{ JID: '1@lid', PhoneNumber: '5511999999999@s.whatsapp.net', DisplayName: 'Ana', IsAdmin: true }, { JID: '2@lid', DisplayName: 'Beto' }] });
      if (req.url === '/message/find') return json({ messages: [{ messageid: 'B', chatid: '120363000000000001@g.us', senderName: 'Beto', text: 'segunda', messageTimestamp: 1765000100000, fromMe: false, isGroup: true }, { messageid: 'A', senderName: 'Ana', text: 'primeira', messageTimestamp: 1765000000000, fromMe: false, isGroup: true }], pagination: { hasMore: false } });
      if (req.url === '/send/text') return json({ messageid: 'NEW1', chatid: body && JSON.parse(body).number, status: 'Pending' });
      res.writeHead(404).end('{"error":"not found"}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  child = spawn(process.execPath, ['src/server.js'], {
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      UAZAPI_URL: `http://127.0.0.1:${mock.address().port}`,
      UAZAPI_ADMIN_TOKEN: ADMIN_TOKEN,
      UAZAPI_INSTANCES: 'denis vindi, denis paraguay',
      LOGIN_PASSWORD: PASSWORD,
      AUTH_SECRET: crypto.randomBytes(32).toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => d.toString().includes('ouvindo') && resolve());
    child.on('exit', (code) => reject(new Error(`servidor saiu: ${code}`)));
  });
});

after(() => {
  child?.kill();
  mock?.close();
});

async function oauthLogin() {
  const reg = await fetch(`${BASE}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Teste' }) });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };

  const page = await fetch(`${BASE}/authorize?${new URLSearchParams(params)}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /type="password"/);

  const wrong = await fetch(`${BASE}/authorize`, { method: 'POST', body: new URLSearchParams({ ...params, password: 'errada' }), redirect: 'manual' });
  assert.equal(wrong.status, 401);

  const good = await fetch(`${BASE}/authorize`, { method: 'POST', body: new URLSearchParams({ ...params, password: PASSWORD }), redirect: 'manual' });
  assert.equal(good.status, 302);
  const loc = new URL(good.headers.get('location'));
  assert.equal(loc.searchParams.get('state'), 'xyz');
  const code = loc.searchParams.get('code');

  const badPkce = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: 'x'.repeat(43) }) });
  assert.equal(badPkce.status, 400);

  const tok = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier }) });
  assert.equal(tok.status, 200);
  const tokens = await tok.json();

  const reuse = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier }) });
  assert.equal(reuse.status, 400, 'código não pode ser reutilizado');

  const refreshed = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id }) });
  assert.equal(refreshed.status, 200);
  return (await refreshed.json()).access_token;
}

let rpcId = 0;
async function rpc(token, method, params) {
  const r = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  assert.equal(r.status, 200);
  return (await r.json()).result;
}

test('fluxo completo', async () => {
  const meta = await (await fetch(`${BASE}/.well-known/oauth-protected-resource`)).json();
  assert.equal(meta.resource, `${BASE}/mcp`);

  const unauth = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate'), /resource_metadata=/);

  const badRedirect = await fetch(`${BASE}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://evil.example.com/cb'] }) });
  assert.equal(badRedirect.status, 400);

  const token = await oauthLogin();

  const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.serverInfo.name, 'whatsapp-uazapi');

  const { tools } = await rpc(token, 'tools/list', {});
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['get_group', 'get_media_link', 'list_chats', 'list_group_members', 'list_groups', 'mark_as_read', 'react_to_message', 'read_messages', 'send_message', 'whatsapp_status']);

  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };

  const status = await call('whatsapp_status', {});
  assert.deepEqual(status.instances.map((i) => i.instance).sort(), ['denis paraguay', 'denis vindi'], 'só as instâncias liberadas');
  assert.ok(!JSON.stringify(status).includes('NAO-VAZAR'), 'token da instância não pode vazar');

  const groups = await call('list_groups', { search: 'Equ' });
  assert.equal(groups.groups.length, 2, 'busca em todas as instâncias');
  const vindiGroup = groups.groups.find((g) => g.instance === 'denis vindi');
  assert.equal(vindiGroup.name, 'Equipe denis vindi');

  const onlyPy = await call('list_groups', { instance: 'paraguay' });
  assert.deepEqual(onlyPy.groups.map((g) => g.instance), ['denis paraguay'], 'nome parcial da instância');

  const noInst = await rpc(token, 'tools/call', { name: 'read_messages', arguments: { chat_id: '120363000000000001' } });
  assert.ok(noInst.isError && /Informe o parâmetro "instance"/.test(noInst.content[0].text));

  const members = await call('list_group_members', { group_id: vindiGroup.id, instance: 'denis vindi', admins_only: true });
  assert.deepEqual(members.members.map((m) => m.name), ['Ana']);
  assert.equal(members.members[0].phone, '5511999999999');

  const msgs = await call('read_messages', { chat_id: '120363000000000001', instance: 'Denis Vindi', limit: 10 });
  assert.equal(msgs.chat, '120363000000000001@g.us');
  assert.deepEqual(msgs.messages.map((m) => m.text), ['primeira', 'segunda']);

  const sent = await call('send_message', { chat_id: '120363000000000001@g.us', text: 'oi', reply_to_message_id: 'B', instance: 'vindi' });
  assert.equal(sent.id, 'NEW1');
  const sendCall = calls.find((c) => c.url === '/send/text');
  assert.deepEqual({ i: sendCall.inst, n: sendCall.body.number, t: sendCall.body.text, r: sendCall.body.replyid }, { i: 'denis vindi', n: '120363000000000001@g.us', t: 'oi', r: 'B' });
  assert.ok(calls.every((c) => c.inst !== 'outra'), 'instância não liberada nunca é usada');
  assert.ok(calls.every((c) => !c.admintoken), 'admin token só é usado em /instance/all');
});
