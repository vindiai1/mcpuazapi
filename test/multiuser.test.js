// Multiusuário: convite de uso único, login de convidado, cada um só vê os próprios números, revogação.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PASSWORD = crypto.randomBytes(12).toString('hex');
const GUEST_PASSWORD = crypto.randomBytes(9).toString('hex');
const ADMIN_TOKEN = crypto.randomUUID();
const TOKENS = { 'denis vindi': crypto.randomUUID(), 'denis paraguay': crypto.randomUUID(), outra: crypto.randomUUID() };
const nameByToken = Object.fromEntries(Object.entries(TOKENS).map(([n, t]) => [t, n]));
const state = { 'denis vindi': 'connected', 'denis paraguay': 'connected', outra: 'connected' };
const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = 'http://localhost:9999/callback';
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpuazapi-mu-'));
const QR = `data:image/png;base64,${Buffer.from('PNG-FALSO-'.repeat(40)).toString('base64')}`;
const sent = [];
let mock, child, logs = '';

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      const b = body ? JSON.parse(body) : {};
      if (req.url === '/instance/all') {
        if (req.headers.admintoken !== ADMIN_TOKEN) return res.writeHead(401).end('{}');
        return json(Object.entries(TOKENS).map(([name, token]) => ({ name, token, status: state[name], profileName: name.toUpperCase() })));
      }
      if (req.url === '/instance/init') {
        if (req.headers.admintoken !== ADMIN_TOKEN) return res.writeHead(401).end('{}');
        TOKENS[b.name] = crypto.randomUUID();
        nameByToken[TOKENS[b.name]] = b.name;
        state[b.name] = 'disconnected';
        return json({ instance: { name: b.name, status: 'disconnected' } });
      }
      const inst = nameByToken[req.headers.token];
      if (!inst) return res.writeHead(401).end('{"error":"Invalid token."}');
      const st = () => ({ instance: { name: inst, status: state[inst], qrcode: state[inst] === 'connecting' ? QR : '' }, status: { connected: state[inst] === 'connected' } });
      if (req.url === '/instance/status') return json(st());
      if (req.url === '/instance/connect') {
        state[inst] = 'connecting';
        return json(st());
      }
      if (req.url === '/group/list') return json({ groups: [{ JID: `${inst.replace(/\W/g, '')}@g.us`, Name: `Grupo ${inst}` }], pagination: { totalRecords: 1, hasMore: false } });
      if (req.url === '/webhook' && req.method === 'GET') return json([]);
      if (req.url === '/webhook') return json([]);
      if (req.url === '/message/find') return json({ messages: [] });
      if (req.url === '/send/text') {
        sent.push({ inst, ...b });
        return json({ messageid: 'NEW', chatid: b.number, status: 'Pending' });
      }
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
      PUBLIC_URL: BASE,
      DATA_DIR,
      STYLE_AUTO_LEARN: 'false',
      UAZAPI_MIN_GAP_MS: '10',
      INSTANCE_WATCH: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      logs += d;
      if (d.toString().includes('ouvindo')) resolve();
    });
    child.stderr.on('data', (d) => (logs += d));
    child.on('exit', (code) => reject(new Error(`servidor saiu: ${code}\n${logs}`)));
  });
});

after(() => {
  child?.kill();
  mock?.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

async function login(fields, expect = 302) {
  const reg = await fetch(`${BASE}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Teste' }) });
  const { client_id } = await reg.json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = { response_type: 'code', client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's' };
  const r = await fetch(`${BASE}/authorize`, { method: 'POST', body: new URLSearchParams({ ...params, ...fields }), redirect: 'manual' });
  assert.equal(r.status, expect);
  if (expect !== 302) return null;
  const code = new URL(r.headers.get('location')).searchParams.get('code');
  const tok = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: verifier }) });
  assert.equal(tok.status, 200);
  return { ...(await tok.json()), client_id };
}

let rpcId = 0;
async function rpc(token, method, params) {
  return fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
}
function caller(token) {
  const raw = async (name, args = {}) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.equal(r.status, 200);
    return (await r.json()).result;
  };
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const tools = async () => (await (await rpc(token, 'tools/list', {})).json()).result.tools.map((t) => t.name);
  return { raw, call, tools };
}

test('convite, login do convidado, isolamento e revogação', async () => {
  const owner = caller((await login({ password: PASSWORD })).access_token);
  const ownerTools = await owner.tools();
  for (const t of ['create_invite', 'list_users', 'revoke_user', 'assign_instance', 'list_instances', 'openrouter_credits'].filter((x) => x !== 'openrouter_credits')) {
    assert.ok(ownerTools.includes(t), `dono tem ${t}`);
  }
  assert.ok(!ownerTools.includes('connect_my_whatsapp'));

  // Dono cria o convite
  const inv = await owner.call('create_invite', { name: 'Amigo Teste' });
  assert.match(inv.link, new RegExp(`^${BASE}/invite/[A-Za-z0-9_-]{30,}$`));
  assert.equal(inv.status, 'aberto');

  // Página do convite
  const page = await fetch(inv.link);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Amigo Teste/);
  const mismatch = await fetch(inv.link, { method: 'POST', body: new URLSearchParams({ username: 'amigo', password: GUEST_PASSWORD, password2: 'outra-coisa' }) });
  assert.equal(mismatch.status, 400);
  const reserved = await fetch(inv.link, { method: 'POST', body: new URLSearchParams({ username: 'denis', password: GUEST_PASSWORD, password2: GUEST_PASSWORD }) });
  assert.equal(reserved.status, 400);
  const accepted = await fetch(inv.link, { method: 'POST', body: new URLSearchParams({ username: 'amigo', password: GUEST_PASSWORD, password2: GUEST_PASSWORD }) });
  assert.equal(accepted.status, 200);
  const html = await accepted.text();
  assert.match(html, /\/connect\//, 'já manda para o QR Code');
  assert.ok(html.includes(`${BASE}/mcp`), 'mostra o endereço do conector');
  assert.equal(state['convidado-amigo'], 'connecting', 'instância do convidado criada e conectando');
  const again = await fetch(inv.link, { method: 'POST', body: new URLSearchParams({ username: 'amigo2', password: GUEST_PASSWORD, password2: GUEST_PASSWORD }) });
  assert.equal(again.status, 404, 'convite é de uso único');
  assert.ok(!fs.readFileSync(path.join(DATA_DIR, 'users.json'), 'utf8').includes(GUEST_PASSWORD), 'senha não fica em texto');

  // Login do convidado
  await login({ username: 'amigo', password: 'senha-errada' }, 401);
  const guestTok = await login({ username: 'amigo', password: GUEST_PASSWORD });
  const guest = caller(guestTok.access_token);
  const guestTools = await guest.tools();
  assert.ok(guestTools.includes('connect_my_whatsapp') && guestTools.includes('my_account') && guestTools.includes('send_message'));
  for (const t of ['list_instances', 'create_instance', 'delete_instance', 'connect_instance', 'create_invite', 'list_users', 'openrouter_credits']) {
    assert.ok(!guestTools.includes(t), `convidado não tem ${t}`);
  }

  // Cada um só vê os próprios números
  state['convidado-amigo'] = 'connected';
  const gGroups = await guest.call('list_groups', {});
  assert.deepEqual([...new Set(gGroups.groups.map((g) => g.instance))], ['convidado-amigo']);
  const oGroups = await owner.call('list_groups', {});
  assert.deepEqual([...new Set(oGroups.groups.map((g) => g.instance))].sort(), ['convidado-amigo', 'denis paraguay', 'denis vindi', 'outra'], 'master vê todas as instâncias do servidor');
  const denied = await guest.raw('send_message', { instance: 'denis vindi', chat_id: '5511999999999', text: 'oi', force: true });
  assert.ok(denied.isError && /não encontrada/.test(denied.content[0].text), 'convidado não usa número do dono');
  assert.equal(sent.length, 0);
  const mine = await guest.call('send_message', { chat_id: '5511999999999', text: 'oi', force: true });
  assert.equal(mine.instance, 'convidado-amigo');
  assert.equal(sent.at(-1).inst, 'convidado-amigo');
  const asMaster = await owner.call('send_message', { instance: 'convidado-amigo', chat_id: '5511999999999', text: 'oi', force: true });
  assert.equal(asMaster.instance, 'convidado-amigo', 'master age no número do convidado');

  const acct = await guest.call('my_account', {});
  assert.equal(acct.username, 'amigo');
  assert.equal(acct.whatsapp[0].instance, 'convidado-amigo');
  const again2 = await guest.call('connect_my_whatsapp', {});
  assert.equal(again2.alreadyConnected, true);
  assert.equal(again2.created, false);

  // Admin do dono vê quem é dono do número
  const all = await owner.call('list_instances', {});
  assert.equal(all.instances.find((i) => i.name === 'convidado-amigo').guest, 'amigo');

  // Base de conhecimento separada
  await guest.call('save_knowledge', { title: 'Loja do amigo', match: ['*'], content: 'Horário: 9h às 18h, segunda a sábado.' });
  await owner.call('save_knowledge', { title: 'Vindi', match: ['vindi'], content: 'Sistemas sob medida com IA para empresas.' });
  assert.deepEqual((await guest.call('list_knowledge', {})).entries.map((e) => e.title), ['Loja do amigo']);
  assert.deepEqual((await owner.call('list_knowledge', {})).entries.map((e) => e.title).sort(), ['Loja do amigo', 'Vindi'], 'master vê tudo');

  const users = await owner.call('list_users', {});
  assert.equal(users.users[0].username, 'amigo');
  assert.deepEqual(users.users[0].instances, ['convidado-amigo']);
  assert.equal(users.invites[0].status, 'usado');

  // Revogar corta na hora (token de acesso e refresh)
  await owner.call('revoke_user', { user: 'amigo' });
  assert.equal((await rpc(guestTok.access_token, 'tools/list', {})).status, 401);
  const refresh = await fetch(`${BASE}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: guestTok.refresh_token, client_id: guestTok.client_id }) });
  assert.equal(refresh.status, 400);
  await login({ username: 'amigo', password: GUEST_PASSWORD }, 401);

  // Convite cancelado não abre
  const inv2 = await owner.call('create_invite', { name: 'Outro', create_whatsapp: false });
  await owner.call('cancel_invite', { id: inv2.id });
  assert.equal((await fetch(inv2.link)).status, 404);

  // Dono continua funcionando normalmente
  assert.ok((await owner.tools()).includes('send_message'));
  assert.ok(!logs.includes(GUEST_PASSWORD) && !logs.includes(PASSWORD), 'senhas não vão para o log');
});
