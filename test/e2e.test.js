// Teste ponta a ponta: uazapi simulada + fluxo OAuth completo + chamadas MCP.
// Credenciais são geradas aleatoriamente a cada execução (nada fixo no código).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { skill } from './skill-tools.js';

const PASSWORD = crypto.randomBytes(12).toString('hex');
const ADMIN_TOKEN = crypto.randomUUID();
const TOKENS = { 'denis vindi': crypto.randomUUID(), 'denis paraguay': crypto.randomUUID(), outra: crypto.randomUUID() };
const nameByToken = Object.fromEntries(Object.entries(TOKENS).map(([n, t]) => [t, n]));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const REDIRECT = 'http://localhost:9999/callback';
const WEBHOOK_SECRET = crypto.randomBytes(16).toString('hex');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpuazapi-test-'));
const GROUP_NAMES = { '120363000000000001@g.us': 'Vindi - Cliente X', '120363000000000003@g.us': 'Família' };
const webhooks = { 'denis vindi': [{ id: 'w0', url: 'https://outro-sistema.example/hook', enabled: true, events: ['messages'] }], 'denis paraguay': [] };
const aiCalls = [];
const styleCalls = [];
const sttCalls = [];
const visionCalls = [];
const historyCalls = [];
const creditCalls = [];
const historyStored = [{ messageid: 'H4', chatid: 'H1@g.us', senderName: 'GIBA', text: 'chegou a 4521?', messageTimestamp: 1765000000000 }];
const nextAiReply = [];
const ANA = '5511999999999@s.whatsapp.net';
const calls = [];
const outboxDownloads = [];
const flaky = {};
const nudgeChat = []; // mensagens da conversa usada no teste do toque
const freshChats = {}; // conversas do teste de mensagem nova antes de enviar
const sendPlan = {}; // número -> o que a uazapi simulada faz em cada /send/text
// Estado das instâncias na uazapi simulada (gestão de instâncias e vigia de quedas)
const instState = { 'denis vindi': 'connected', 'denis paraguay': 'connected', outra: 'connected' };
const adminCalls = [];
const BIG_PDF = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7 + 3) % 256));
const QR = `data:image/png;base64,${Buffer.from('PNG-FALSO-'.repeat(40)).toString('base64')}`;
let mock, child, logs = '';

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      // OpenRouter falso: lista de modelos + chat/completions
      if (req.url === '/openrouter/models') {
        return json({ data: [
          { id: 'deepseek/deepseek-chat-v3.1', name: 'DeepSeek V3.1', created: 1755000000, supported_parameters: ['response_format'] },
          { id: 'deepseek/deepseek-v4.1', name: 'DeepSeek V4.1', created: 1790000000, supported_parameters: ['response_format', 'structured_outputs'] },
          { id: 'deepseek/deepseek-v4.1:free', name: 'DeepSeek V4.1 (free)', created: 1790000000, supported_parameters: [] },
          { id: 'openai/gpt-x', name: 'Outro', created: 1795000000 },
          { id: 'openai/whisper-large-v3', name: 'Whisper Large v3', created: 1780000000, pricing: { prompt: '0.000002' } },
          { id: 'openai/whisper-large-v3-turbo', name: 'Whisper Large v3 Turbo', created: 1785000000, pricing: { prompt: '0.000001' } },
          { id: 'google/gemini-3-flash', name: 'Gemini 3 Flash', created: 1788000000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
          { id: 'google/gemini-3-flash-lite', name: 'Gemini 3 Flash Lite', created: 1789000000, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
        ] });
      }
      if (req.url === '/openrouter/credits') {
        creditCalls.push(req.headers.authorization);
        if (req.headers.authorization !== 'Bearer mgmt-falsa-de-teste') return res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 403, message: 'Only management keys can perform this operation' } }));
        return json({ data: { total_credits: 120.5, total_usage: 107.25 } });
      }
      if (req.url === '/openrouter/audio/transcriptions') {
        sttCalls.push({ auth: req.headers.authorization, type: req.headers['content-type'], hasModel: body.includes('openai/whisper-large-v3-turbo'), hasAudio: body.includes('AUDIO-FALSO'), m4a: body.includes('filename="audio.m4a"') && body.includes('audio/mp4') });
        return json({ text: 'pode mandar o orçamento até sexta?' });
      }
      if (req.url === '/files/img1.jpg') return res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('IMAGEM-FALSA');
      if (req.url === '/files/nota1.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-FALSO');
      if (req.url === '/files/big.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(BIG_PDF);
      if (req.url === '/files/aud1.mp3') return res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('AUDIO-FALSO');
      if (req.url === '/openrouter/chat/completions') {
        const parsed = JSON.parse(body);
        if (parsed.model === 'google/gemini-3-flash') {
          visionCalls.push(parsed);
          if (parsed.messages[0].content.some((c) => c.type === 'file')) return json({ choices: [{ message: { content: 'Nota fiscal 4521, emitida em 01/11/2026 por GIBA para Crown Mobile; 50 iPhones; total US$ 30.000' } }] });
          return json({ choices: [{ message: { content: 'DADOS DE PAGAMENTO: comprovante de PIX de R$ 1.500,00 para a chave 7d2c9a10-1234-4abc-9def-0123456789ab' } }] });
        }
        if (/COMO uma pessoa escreve/.test(parsed.messages[0].content)) {
          styleCalls.push(parsed);
          return json({ choices: [{ message: { content: '- Escreve curto, sem saudação\n- Quase nunca usa emoji\n- Usa "blz" e "show"' } }] });
        }
        aiCalls.push({ auth: req.headers.authorization, ...parsed });
        const reply = nextAiReply.shift() || { needs_reply: true, reply: 'Olá! Já verifico isso para você.', reason: 'pergunta direta', summary: 'cliente pediu status' };
        return json({ id: 'gen-1', model: 'deepseek/deepseek-v4.1', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '```json\n' + JSON.stringify(reply) + '\n```' } }] });
      }
      if (req.url === '/instance/all') {
        if (req.headers.admintoken !== ADMIN_TOKEN) return res.writeHead(401).end('{"error":"bad admin token"}');
        return json(Object.entries(TOKENS).map(([name, token]) => ({ name, token, status: instState[name] === 'connecting' ? 'connecting' : instState[name], profileName: name.toUpperCase(), lastDisconnectReason: instState[name] === 'disconnected' ? 'logged out' : '' })));
      }
      if (req.url === '/instance/init') {
        adminCalls.push({ url: req.url, admintoken: req.headers.admintoken, body: JSON.parse(body) });
        if (req.headers.admintoken !== ADMIN_TOKEN) return res.writeHead(401).end('{"error":"bad admin token"}');
        const name = JSON.parse(body).name;
        TOKENS[name] = crypto.randomUUID();
        nameByToken[TOKENS[name]] = name;
        instState[name] = 'disconnected';
        return json({ response: 'Instance created', instance: { name, status: 'disconnected', token: TOKENS[name] }, token: TOKENS[name] });
      }
      const inst = nameByToken[req.headers.token];
      calls.push({ method: req.method, url: req.url, inst, admintoken: req.headers.admintoken, body: body ? JSON.parse(body) : null });
      if (!inst) return res.writeHead(401).end('{"error":"Invalid token."}');
      const stateOf = (n) => {
        const st = instState[n];
        const pairing = typeof st === 'object';
        const status = pairing ? 'connecting' : st;
        return { instance: { status, name: n, token: 'NAO-VAZAR', qrcode: status === 'connecting' && !pairing ? QR : '', paircode: pairing ? st.code : '', owner: status === 'connected' ? '5511900000000' : '' }, status: { connected: status === 'connected', loggedIn: status === 'connected' } };
      };
      if (req.url === '/instance/status') return json(stateOf(inst));
      if (req.url === '/instance/connect') {
        const phone = JSON.parse(body || '{}').phone;
        instState[inst] = phone ? { code: 'ABCD-1234' } : 'connecting';
        return json({ connected: false, ...stateOf(inst) });
      }
      if (req.url === '/instance/disconnect') {
        instState[inst] = 'disconnected';
        return json({ response: 'Disconnected' });
      }
      if (req.url === '/instance' && req.method === 'DELETE') {
        delete TOKENS[inst];
        delete instState[inst];
        return json({ response: 'Instance Deleted' });
      }
      if (req.url === '/group/list' && inst === 'denis paraguay' && JSON.parse(body || '{}').limit === 200) {
        return json({ groups: [
          { JID: 'R1@g.us', Name: 'Movimentação PY' }, { JID: 'R2@g.us', Name: 'Pagamentos Local' }, { JID: 'R3@g.us', Name: 'PAGAMENTOS' }, { JID: 'R4@g.us', Name: 'Clientes' },
        ], pagination: { hasMore: false } });
      }
      if (req.url === '/message/find' && JSON.parse(body || '{}').chatid === 'R2@g.us') return json({ messages: [{ messageid: 'R2M', fromMe: false, senderName: 'Crown Mobile', text: 'Pedido CM-123 US$ 1.500,00', messageTimestamp: Date.now() - 60000 }] });
      if (req.url === '/message/find' && ['R3@g.us', 'R4@g.us'].includes(JSON.parse(body || '{}').chatid)) return json({ messages: [{ messageid: 'R3M', fromMe: true, text: 'bom dia', messageTimestamp: Date.now() - 60000 }] });
      if (req.url === '/group/list') return json({ groups: [{ JID: inst === 'denis vindi' ? '120363000000000001@g.us' : '120363000000000002@g.us', Name: `Equipe ${inst}`, Participants: null }], pagination: { totalRecords: 1, hasMore: false } });
      if (req.url === '/webhook' && req.method === 'GET') return json(webhooks[inst] || []);
      if (req.url === '/webhook' && req.method === 'POST') {
        const b = JSON.parse(body);
        if (b.action === 'add') webhooks[inst].push({ id: `w${Date.now()}`, ...b });
        return json(webhooks[inst]);
      }
      const reqBody = body ? JSON.parse(body) : {};
      if (req.url === '/group/info' && reqBody.groupjid !== '120363000000000001@g.us') return json({ JID: reqBody.groupjid, Name: GROUP_NAMES[reqBody.groupjid] || 'Outro', Participants: [] });
      if (req.url === '/group/info') return json({ JID: '120363000000000001@g.us', Name: GROUP_NAMES['120363000000000001@g.us'], Participants: [{ JID: '1@lid', PhoneNumber: '5511999999999@s.whatsapp.net', DisplayName: 'Ana', IsAdmin: true }, { JID: '2@lid', DisplayName: 'Beto' }] });
      if (req.url === '/message/find' && reqBody.id === 'BIGPDF') return json({ messages: [{ messageid: 'BIGPDF', chatid: 'ENT@g.us', senderName: 'MOVIMENTAÇÃO', messageType: 'DocumentMessage', content: { fileName: '../../tmp/ROMANEIO MARJOR.pdf', mimetype: 'application/pdf', caption: 'romaneio' }, messageTimestamp: 1766000000000 }] });
      if (req.url === '/message/download' && reqBody.id === 'BIGPDF') return json({ fileURL: `http://127.0.0.1:${mock.address().port}/files/big.pdf`, mimetype: 'application/pdf' });
      if (req.url === '/message/find' && reqBody.chatid === 'STYLE@g.us') return json({ messages: [
        ...Array.from({ length: 20 }, (_, i) => ({ messageid: `S${i}`, fromMe: true, text: i === 0 ? 'me liga no +55 11 98888-7777 blz' : `show, manda ${i}`, messageTimestamp: 1765000000000 + i })),
        { messageid: 'SAPI', fromMe: true, wasSentByApi: true, text: 'Fico à disposição!', messageTimestamp: 1765000000100 },
        { messageid: 'SOUT', fromMe: false, text: 'mensagem de outra pessoa', messageTimestamp: 1765000000200 },
      ] });
      if (req.url === '/message/find' && reqBody.chatid === 'H1@g.us') {
        const stored = historyStored.slice().sort((a, b) => b.messageTimestamp - a.messageTimestamp);
        return json({ messages: stored.slice(reqBody.offset, reqBody.offset + reqBody.limit), pagination: { hasMore: reqBody.offset + reqBody.limit < stored.length, nextOffset: reqBody.offset + reqBody.limit } });
      }
      if (req.url === '/message/history-sync') {
        historyCalls.push(reqBody);
        const page = reqBody.messageid === 'H3'
          ? { messages: [
            { messageid: 'H1', chatid: 'H1@g.us', senderName: 'GIBA', messageType: 'DocumentMessage', content: { fileName: 'nota-4521.pdf', mimetype: 'application/pdf' }, messageTimestamp: 1761998400000 },
            { messageid: 'H0I', chatid: 'H1@g.us', senderName: 'GIBA', messageType: 'ImageMessage', text: 'fatura 1474 pcs', fileURL: `http://127.0.0.1:${mock.address().port}/files/img1.jpg`, messageTimestamp: 1761998300000 },
            { messageid: 'H0A', chatid: 'H1@g.us', senderName: 'GIBA', messageType: 'AudioMessage', messageTimestamp: 1761998200000 },
          ], has_more: false, next_request: null, status: 'completed' }
          : { messages: [{ messageid: 'H2', chatid: 'H1@g.us', senderName: 'GIBA', text: 'segue a nota 4521', messageTimestamp: 1762000000000 }, { messageid: 'H3', chatid: 'H1@g.us', senderName: 'GIBA', text: 'pedido 4521 saindo', messageTimestamp: 1761999000000 }], has_more: true, next_request: { number: 'H1@g.us', messageid: 'H3', timestamp: 1761999000000, fromMe: false, requestId: 'x' }, status: 'completed' };
        historyStored.push(...page.messages);
        return json({ success: true, sync: true, ...page });
      }
      if (req.url === '/message/download' && reqBody.id === 'H0I') return res.writeHead(500).end('{"error":"failed to download media: no url present"}');
      if (req.url === '/message/download' && reqBody.id === 'H0A') return json({ fileURL: `http://127.0.0.1:${mock.address().port}/files/aud1.mp3`, mimetype: 'audio/mpeg' });
      if (req.url === '/message/download' && reqBody.id === 'H1') return json({ fileURL: `http://127.0.0.1:${mock.address().port}/files/nota1.pdf`, mimetype: 'application/pdf' });
      if (req.url === '/message/find' && reqBody.messageType === 'call') {
        return json({ messages: [{ messageid: 'CALL1', chatid: ANA, messageType: 'call', fromMe: true, callPeer: { jid: ANA, name: 'Ana' }, content: { duration: 300, isVideo: false }, messageTimestamp: Date.now() - 10 * 60 * 1000 }] });
      }
      if (req.url === '/message/find' && reqBody.chatid === '5511955554444@s.whatsapp.net') {
        return json({ messages: [
          { messageid: 'IMG1', chatid: reqBody.chatid, senderName: 'Fornecedor', messageType: 'ImageMessage', text: 'segue o comprovante', messageTimestamp: Date.now() - 60 * 1000, fromMe: false },
          { messageid: 'T1', chatid: reqBody.chatid, senderName: 'Fornecedor', text: 'mudamos a conta, agora o pix é 7d2c9a10-1234-4abc-9def-0123456789ab', messageTimestamp: Date.now() - 30 * 1000, fromMe: false },
        ] });
      }
      if (req.url === '/message/find' && reqBody.chatid === '595981666666@s.whatsapp.net') return json({ messages: nudgeChat.slice().reverse() });
      if (req.url === '/message/find' && reqBody.chatid === 'SLOW@s.whatsapp.net') return void setTimeout(() => json({ messages: [] }), 5000);
      if (req.url === '/message/find' && freshChats[reqBody.chatid]) return json({ messages: freshChats[reqBody.chatid].slice().reverse().slice(0, reqBody.limit), pagination: { hasMore: freshChats[reqBody.chatid].length > reqBody.limit } });
      if (req.url === '/message/find' && reqBody.chatid === ANA) {
        return json({ messages: [{ messageid: 'P1', chatid: ANA, fromMe: true, text: 'Ana, te liguei e já resolvemos o orçamento', messageTimestamp: Date.now() - 5 * 60 * 1000 }] });
      }
      if (req.url === '/message/find') return json({ messages: [
        { messageid: 'B', chatid: '120363000000000001@g.us', senderName: 'Beto', text: 'segunda', messageTimestamp: 1765000100000, fromMe: false, isGroup: true },
        { messageid: 'AUD1', chatid: '120363000000000001@g.us', sender: '9@lid', sender_pn: ANA, senderName: 'Ana', messageType: 'AudioMessage', messageTimestamp: 1765000050000, fromMe: false, isGroup: true },
        { messageid: 'A', sender: '9@lid', sender_pn: ANA, senderName: 'Ana', text: 'primeira', messageTimestamp: 1765000000000, fromMe: false, isGroup: true },
      ], pagination: { hasMore: false } });
      if (req.url === '/message/download' && reqBody.id === 'IMG1') return json({ fileURL: `http://127.0.0.1:${mock.address().port}/files/img1.jpg`, mimetype: 'image/jpeg' });
      if (req.url === '/message/download') return json({ fileURL: `http://127.0.0.1:${mock.address().port}/files/aud1.mp3`, mimetype: 'audio/mpeg', _req: reqBody });
      if (req.url === '/chat/find') return json({ chats: [{ wa_chatid: 'STYLE@g.us', wa_name: 'Equipe' }, { wa_chatid: 'status@broadcast' }], pagination: { hasMore: false } });
      if (['/message/edit', '/message/delete', '/chat/read', '/chat/pin', '/chat/archive', '/chat/mute'].includes(req.url)) return json({ status: 'ok' });
      if (req.url === '/send/media' && /\/outbox\//.test(String(reqBody.file || ''))) {
        // uazapi simulada: baixa o arquivo do link do servidor, como a real faria
        return fetch(reqBody.file).then(async (r) => {
          const buf = Buffer.from(await r.arrayBuffer());
          outboxDownloads.push({ status: r.status, type: r.headers.get('content-type'), bytes: buf.length, text: buf.toString('utf8') });
          if (reqBody.docName === 'falha-link.pdf' || !r.ok) return res.writeHead(500).end('{"error":"download failed"}');
          json({ messageid: 'NEWF', chatid: reqBody.number, status: 'Pending' });
        });
      }
      if (['/send/media', '/send/location', '/send/contact'].includes(req.url)) return json({ messageid: 'NEW2', chatid: reqBody.number, status: 'Pending' });
      if (req.url === '/chat/details') return json({ wa_chatid: reqBody.number, wa_contactName: 'Ana', wa_isBusiness: true, wa_unreadCount: 2, wa_isPinned: false });
      if (req.url === '/chat/check') return json(reqBody.numbers.map((n) => ({ query: n, isInWhatsapp: true, jid: `${n}@s.whatsapp.net` })));
      if (req.url === '/labels') return json([{ id: '1', name: 'Cliente' }]);
      if (req.url === '/message/status') {
        flaky[reqBody.id] = (flaky[reqBody.id] || 0) + 1;
        if (reqBody.id === 'FLAKY' && flaky[reqBody.id] === 1) return res.writeHead(500).end('{"error":"tente de novo"}');
        return json([{ participant: '5511999999999@s.whatsapp.net', delivered: true, read: true }]);
      }
      if (req.url === '/send/menu') {
        if (reqBody.text === 'FALHA') return res.writeHead(500).end('{"error":"falhou"}');
        return json({ messageid: 'NEW3', chatid: reqBody.number, status: 'Pending' });
      }
      if (['/message/pin', '/contact/add'].includes(req.url)) return json({ status: 'ok' });
      if (req.url === '/group/create') {
        if (reqBody.name === 'FALHA') return res.writeHead(500).end('{"error":"Failed to create group"}');
        const jid = (n) => `${n}@s.whatsapp.net`;
        return setTimeout(() => json({
          group: { JID: '120363000000000099@g.us', Name: reqBody.name, Participants: [{ JID: 'dono@lid', PhoneNumber: jid('595900000000'), IsAdmin: true, IsSuperAdmin: true }, { JID: 'a@lid', PhoneNumber: jid(reqBody.participants[0]) }, ...reqBody.participants.slice(1).map((n) => ({ JID: jid(n), PhoneNumber: jid(n), Error: 403 }))] },
          failed: reqBody.participants.slice(1).map(jid),
        }), 150);
      }
      if (req.url === '/group/updateParticipants') return json({ participants: reqBody.participants.map((p) => ({ jid: p, status: 200 })) });
      if (req.url === '/call/make') return json({ response: 'Call request accepted locally, awaiting WhatsApp confirmation', confirmed: false, ...(reqBody.fileUrl ? { audio: { requested: true, playback: 'starts_when_call_is_ready' } } : {}) });
      if (req.url === '/call/reject') return json({ response: 'Call rejected' });
      if (req.url === '/send/text' && sendPlan[reqBody.number]?.length) {
        const step = sendPlan[reqBody.number].shift();
        if (step.send) (freshChats[reqBody.number] ||= []).push({ messageid: step.send, chatid: reqBody.number, fromMe: true, wasSentByApi: true, text: reqBody.text, status: step.waStatus || 'Sent', messageTimestamp: Date.now() });
        if (step.drop) return req.socket.destroy();
        if (step.status) return res.writeHead(step.status, { 'Content-Type': 'application/json' }).end(step.empty ? '' : '{"error":"falha simulada"}');
        return json({ messageid: step.send, chatid: reqBody.number, status: 'Pending' });
      }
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
      PUBLIC_URL: BASE,
      MONITOR_RULES: 'denis paraguay=*;denis vindi=group:vindi;denis vindi=contact:bilal;denis paraguay=contact:Bilal',
      WEBHOOK_SECRET,
      DEBOUNCE_SECONDS: '1',
      WAIT_POLL_MS: '2000',
      SEND_CHECK_TIMEOUT_MS: '600',
      RELAY_RULES: 'denis paraguay|comprovante|comprovante,pix,@imagem|pagamento|movimenta|0.02;denis paraguay|transferencia|transfer|movimenta|pagamento|0.02;denis paraguay|pedido|pedido,@documento|movimenta,pagamento||0.02',
      RELAY_SENDERS: 'crown mobile',
      KNOWLEDGE_TESTE_ENV: 'Crown Mobile | * | denis paraguay\n\nTransferência PY → SP: Logística > Nova transferência.',
      DATA_DIR,
      STYLE_AUTO_LEARN: 'false',
      UAZAPI_MIN_GAP_MS: '20',
      OPENROUTER_API_KEY: 'chave-falsa-de-teste',
      OPENROUTER_MANAGEMENT_KEY: 'mgmt-falsa-de-teste',
      OPENROUTER_BASE_URL: `http://127.0.0.1:${mock.address().port}/openrouter`,
      INSTANCE_WATCH_SECONDS: '1',
      INSTANCE_WATCH_GRACE_SECONDS: '1',
      INSTANCE_ALERT_NOTIFY: 'denis vindi|5511988887777',
      NUDGE_TEST_FAST: 'true',
      OUTBOX_TEST_STEPS_MS: '100,200,300',
      SKILL_MD: skill.skillMd,
      SKILL_CHANGELOG: '## 1.2.0 (2026-12-20)\n- segunda\n\n## 1.0.0 (2026-12-19)\n- primeira',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => {
      logs += d;
      if (d.toString().includes('ouvindo')) resolve();
    });
    child.stderr.on('data', (d) => (logs += d));
    child.on('exit', (code) => reject(new Error(`servidor saiu: ${code}`)));
  });
});

after(() => {
  child?.kill();
  mock?.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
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
  assert.deepEqual(names, ['approve_reply', 'assign_instance', 'call_status', 'cancel_invite', 'cancel_nudge', 'chat_details', 'check_numbers', 'connect_instance', 'create_group', 'create_instance', 'create_invite', 'delete_instance', 'delete_knowledge', 'delete_message', 'discard_reply', 'disconnect_instance', 'dismiss_alert', 'edit_message', 'fetch_history', 'get_group', 'get_knowledge', 'get_media_file', 'get_media_link', 'get_style', 'learn_style', 'list_alerts', 'list_calls', 'list_chats', 'list_group_members', 'list_groups', 'list_instances', 'list_knowledge', 'list_labels', 'list_nudges', 'list_pending_replies', 'list_users', 'make_call', 'mark_as_read', 'message_status', 'monitor_status', 'nudge', 'openrouter_credits', 'pin_message', 'react_to_message', 'reactivate_user', 'read_messages', 'reject_call', 'reset_user_password', 'revoke_user', 'save_contact', 'save_knowledge', 'save_style', 'send_contact', 'send_location', 'send_media', 'send_menu', 'send_message', 'transcribe_audio', 'unassign_instance', 'update_chat', 'update_group_members', 'vindi__skill', 'wait_for_reply', 'whatsapp_status']);
  const sk = JSON.parse((await rpc(token, 'tools/call', { name: 'vindi__skill', arguments: { sinceVersion: '1.0.0' } })).content[0].text);
  assert.equal(sk.version, '1.2.0');
  assert.equal(sk.skillMd, skill.skillMd);
  globalThis.__token = token;

  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };

  const saldo = await call('openrouter_credits', {});
  assert.deepEqual([saldo.total_credits, saldo.total_usage, saldo.remaining, saldo.low], [120.5, 107.25, 13.25, true]);
  assert.equal((await call('openrouter_credits', { alert_below: 10 })).low, false);
  assert.ok(creditCalls.every((a) => a === 'Bearer mgmt-falsa-de-teste'), 'usa a management key');
  assert.ok(!JSON.stringify(saldo).includes('mgmt-falsa'), 'a chave não pode vazar');

  const status = await call('whatsapp_status', {});
  assert.deepEqual(status.instances.map((i) => i.instance).sort(), ['denis paraguay', 'denis vindi', 'outra'], 'master vê todas as instâncias do servidor');
  assert.ok(!JSON.stringify(status).includes('NAO-VAZAR'), 'token da instância não pode vazar');

  const groups = await call('list_groups', { search: 'Equ' });
  assert.equal(groups.groups.length, 3, 'busca em todas as instâncias');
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
  assert.deepEqual(msgs.messages.map((m) => m.text), ['primeira', undefined, 'segunda']);
  assert.equal(msgs.messages[1].transcription, 'pode mandar o orçamento até sexta?');
  assert.equal(sttCalls.length, 1);
  assert.ok(sttCalls[0].hasModel && sttCalls[0].hasAudio && sttCalls[0].auth === 'Bearer chave-falsa-de-teste' && /multipart/.test(sttCalls[0].type));
  assert.ok(calls.some((c) => c.url === '/message/download' && c.body.id === 'AUD1' && c.body.generate_mp3 === true));
  // arquivo original em partes (get_media_file)
  const dlBefore = calls.filter((c) => c.url === '/message/download' && c.body.id === 'BIGPDF').length;
  const parts = [];
  let off = 0;
  for (let i = 0; i < 10; i++) {
    const r = await call('get_media_file', { message_id: 'BIGPDF', chat_id: 'ENT@g.us', instance: 'paraguay', offset: off, max_bytes: 2048 });
    assert.equal(r.file.encoding, 'base64');
    parts.push(r.file);
    if (r.file.done) break;
    off = r.file.nextOffset;
  }
  assert.equal(parts.length, 3);
  const joined = Buffer.concat(parts.map((f) => Buffer.from(f.base64, 'base64')));
  assert.ok(joined.equals(BIG_PDF), 'o arquivo juntado é igual ao original');
  assert.equal(parts[0].sha256, crypto.createHash('sha256').update(BIG_PDF).digest('hex'));
  assert.equal(parts[0].sizeBytes, 5000);
  assert.equal(parts[0].name, 'ROMANEIO MARJOR.pdf', 'nome sem pastas');
  assert.equal(parts[0].mimeType, 'application/pdf');
  assert.equal(parts[0].documentId, 'BIGPDF');
  assert.equal(calls.filter((c) => c.url === '/message/download' && c.body.id === 'BIGPDF').length - dlBefore, 1, 'baixa uma vez só (cache entre as partes)');
  const imgFile = await call('get_media_file', { message_id: 'IMG1', instance: 'Denis Vindi' });
  assert.equal(Buffer.from(imgFile.file.base64, 'base64').toString(), 'IMAGEM-FALSA');
  assert.equal(imgFile.file.done, true);
  assert.match(imgFile.file.name, /^imagem-IMG1\.jpg$|^documento-IMG1\.jpg$/);
  const badOff = await rpc(token, 'tools/call', { name: 'get_media_file', arguments: { message_id: 'BIGPDF', instance: 'paraguay', offset: 9999 } });
  assert.ok(badOff.isError && /passa do fim/.test(badOff.content[0].text));

  // lendo de novo não transcreve outra vez (cache)
  await call('read_messages', { chat_id: '120363000000000001', instance: 'Denis Vindi', limit: 10 });
  assert.equal(sttCalls.length, 1);
  await sleep(1300); // o cache é gravado em disco com um pequeno atraso
  assert.ok(fs.readFileSync(path.join(DATA_DIR, 'transcriptions.json'), 'utf8').includes('orçamento'));

  const sent = await call('send_message', { chat_id: '120363000000000001@g.us', text: 'oi', reply_to_message_id: 'B', instance: 'vindi' });
  assert.equal(sent.id, 'NEW1');
  const sendCall = calls.find((c) => c.url === '/send/text');
  assert.deepEqual({ i: sendCall.inst, n: sendCall.body.number, t: sendCall.body.text, r: sendCall.body.replyid }, { i: 'denis vindi', n: '120363000000000001@g.us', t: 'oi', r: 'B' });
  // master vê todas as instâncias do servidor, mas só manda por onde foi pedido e não mexe nos webhooks das que não são principais
  assert.ok(calls.filter((c) => c.inst === 'outra').every((c) => c.url !== '/send/text' && !(c.url === '/webhook' && c.method === 'POST')), 'outra: nada enviado nem webhook cadastrado');
  assert.ok(calls.every((c) => !c.admintoken), 'admin token só é usado em /instance/all');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hook = (secret, payload) =>
  fetch(`${BASE}/webhook/uazapi/${secret}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
const event = (inst, chatid, msg = {}) => ({
  EventType: 'messages',
  token: TOKENS[inst],
  owner: 'x',
  BaseUrl: 'x',
  message: { messageid: crypto.randomUUID(), chatid, isGroup: chatid.endsWith('@g.us'), fromMe: false, senderName: 'Cliente', text: 'tem novidade?', messageTimestamp: Date.now(), messageType: 'Conversation', ...msg },
});

test('monitoramento: webhook, escopo, espera e aprovação', async () => {
  // webhook foi ADICIONADO (sem apagar o que já existia)
  for (let i = 0; i < 20 && !webhooks['denis paraguay'].length; i++) await sleep(100);
  const myUrl = `${BASE}/webhook/uazapi/${WEBHOOK_SECRET}`;
  assert.ok(webhooks['denis vindi'].some((w) => w.url === 'https://outro-sistema.example/hook'), 'webhook existente preservado');
  assert.ok(webhooks['denis vindi'].some((w) => w.url === myUrl && w.action === 'add'));
  assert.ok(webhooks['denis paraguay'].some((w) => w.url === myUrl));

  assert.equal((await hook('segredo-errado', event('denis vindi', '120363000000000001@g.us'))).status, 404);
  assert.equal((await hook(WEBHOOK_SECRET, { ...event('denis vindi', '120363000000000001@g.us'), token: 'falso' })).status, 200);

  // dentro do escopo: grupo "Vindi - Cliente X" no denis vindi (duas mensagens seguidas = uma sugestão)
  await hook(WEBHOOK_SECRET, event('denis vindi', '120363000000000001@g.us', { text: 'oi' }));
  await hook(WEBHOOK_SECRET, event('denis vindi', '120363000000000001@g.us'));
  // fora do escopo: grupo "Família" e conversa individual no denis vindi
  await hook(WEBHOOK_SECRET, event('denis vindi', '120363000000000003@g.us'));
  await hook(WEBHOOK_SECRET, event('denis vindi', '5511988887777@s.whatsapp.net'));
  // denis paraguay: tudo (conversa individual)
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981000000@s.whatsapp.net'));
  // instância não liberada
  await hook(WEBHOOK_SECRET, event('outra', '5511000000000@s.whatsapp.net'));
  await sleep(2500);

  assert.equal(aiCalls.length, 2, `IA chamada 2 vezes (vindi cliente X + paraguay), logs:\n${logs}`);
  assert.ok(
    aiCalls.every((c) => c.model === 'deepseek/deepseek-v4.1' && c.response_format?.type === 'json_schema' && c.auth === 'Bearer chave-falsa-de-teste'),
    JSON.stringify(aiCalls.map((c) => [c.model, c.response_format?.type])),
  );
  assert.ok(logs.includes('modelo "deepseek/deepseek-v4.1"'));
  assert.ok(logs.includes('[transcrição] OpenRouter: modelo "openai/whisper-large-v3-turbo"'), logs);
  // a IA recebe o áudio transcrito e, no grupo, a conversa privada + ligação com quem falou (Ana)
  const groupCall = aiCalls.find((c) => c.messages[1].content.includes('Vindi - Cliente X'));
  const prompt = groupCall.messages[1].content;
  assert.ok(prompt.includes('[áudio] "pode mandar o orçamento até sexta?"'), prompt);
  assert.ok(prompt.includes('<contexto_privado>') && prompt.includes('Conversa privada e ligações de Denis com Ana'), prompt);
  assert.ok(prompt.includes('te liguei e já resolvemos') && prompt.includes('[ligação feita por Denis, 5 min]'), prompt);
  assert.ok(!logs.includes('chave-falsa-de-teste'), 'a chave nunca aparece no log');
  const sendsBefore = calls.filter((c) => c.url === '/send/text').length;

  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const pending = (await call('list_pending_replies', {})).data;
  assert.equal(pending.count, 2);
  const vindi = pending.replies.find((r) => r.instance === 'denis vindi');
  const py = pending.replies.find((r) => r.instance === 'denis paraguay');
  assert.equal(vindi.chat, 'Vindi - Cliente X');
  assert.equal(vindi.suggestion, 'Olá! Já verifico isso para você.');
  assert.ok(vindi.recentMessages.length > 0);
  assert.equal(calls.filter((c) => c.url === '/send/text').length, sendsBefore, 'nada é enviado sem aprovação');

  // aprova com texto editado
  const ok = await call('approve_reply', { id: vindi.id, text: 'Oi! Vou conferir e te retorno.' });
  assert.equal(ok.data.sent, true);
  const send = calls.filter((c) => c.url === '/send/text').at(-1);
  assert.deepEqual({ i: send.inst, n: send.body.number, t: send.body.text }, { i: 'denis vindi', n: '120363000000000001@g.us', t: 'Oi! Vou conferir e te retorno.' });
  // repetir a chamada (a resposta se perdeu): devolve o envio anterior e não manda de novo
  const again = await call('approve_reply', { id: vindi.id, text: 'Oi! Vou conferir e te retorno.' });
  assert.equal(again.data.alreadySent, true);
  assert.equal(again.data.messageId, 'NEW1');
  const other = await call('approve_reply', { id: vindi.id, text: 'outro texto' });
  assert.equal(other.data.text, 'Oi! Vou conferir e te retorno.');
  assert.match(other.data.note, /NÃO foi enviado/);
  assert.equal(calls.filter((c) => c.url === '/send/text' && c.body.number === '120363000000000001@g.us' && /retorno/.test(c.body.text)).length, 1);

  // descarta a do paraguay
  assert.equal((await call('discard_reply', { id: py.id })).data.discarded, true);
  assert.match((await call('approve_reply', { id: py.id })).error, /descartada.*Nada foi enviado/);
  assert.equal((await call('list_pending_replies', {})).data.count, 0);

  // você responde manualmente: nova sugestão pendente é descartada
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981000000@s.whatsapp.net'));
  await sleep(1500);
  assert.equal((await call('list_pending_replies', {})).data.count, 1);
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981000000@s.whatsapp.net', { fromMe: true }));
  await sleep(200);
  assert.equal((await call('list_pending_replies', {})).data.count, 0);

  const st = (await call('monitor_status', {})).data;
  assert.equal(st.enabled, true);
  assert.equal(st.aiConfigured, true);
  assert.equal(st.ai.model, 'deepseek/deepseek-v4.1');
  assert.equal(st.transcription.enabled, true);
  assert.equal(st.transcription.model, 'openai/whisper-large-v3-turbo');
  assert.ok(!JSON.stringify(st).includes('chave-falsa-de-teste'));
  assert.ok(!JSON.stringify(st).includes(TOKENS['denis vindi']));

  // persistência: as decisões foram gravadas no arquivo
  const saved = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'suggestions.json'), 'utf8'));
  assert.ok(saved.some((i) => i.status === 'sent' && i.edited));
});

test('monitoramento: contatos com "Bilal" no nome são importantes nos dois números', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const before = aiCalls.length;
  // denis vindi, conversa individual: nome salvo na agenda contém "Bilal" (maiúsculas/acentos ignorados)
  await hook(WEBHOOK_SECRET, { ...event('denis vindi', '971500000001@s.whatsapp.net'), chat: { wa_chatid: '971500000001@s.whatsapp.net', wa_contactName: 'Fornecedor BÍLAL', wa_isGroup: false } });
  // denis vindi: só o nome de perfil (senderName) contém "bilal"
  await hook(WEBHOOK_SECRET, event('denis vindi', '971500000002@s.whatsapp.net', { senderName: 'bilal ahmed' }));
  // denis vindi: contato comum continua fora do escopo
  await hook(WEBHOOK_SECRET, event('denis vindi', '5511977776666@s.whatsapp.net', { senderName: 'Carlos' }));
  // denis paraguay: entra (já entrava por "*") e sai marcada como importante
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981000099@s.whatsapp.net', { senderName: 'Bilal' }));
  await sleep(2500);
  assert.equal(aiCalls.length - before, 3, logs);

  const pending = (await call('list_pending_replies', {})).data;
  assert.equal(pending.count, 3);
  assert.ok(pending.replies.every((r) => r.important?.startsWith('IMPORTANTE')));
  assert.ok(pending.replies.some((r) => r.instance === 'denis vindi' && r.chat === 'Fornecedor BÍLAL'));
  assert.ok(pending.replies.some((r) => r.instance === 'denis paraguay'));

  // importante aparece antes das comuns
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981000123@s.whatsapp.net', { senderName: 'Outro' }));
  await sleep(1500);
  const list = (await call('list_pending_replies', {})).data.replies;
  assert.equal(list.length, 4);
  assert.ok(!list.at(-1).important && list.slice(0, 3).every((r) => r.important));

  // resposta manual (fromMe, sem nome no evento) ainda descarta a pendente do contato importante
  await hook(WEBHOOK_SECRET, event('denis vindi', '971500000002@s.whatsapp.net', { fromMe: true, senderName: '' }));
  await sleep(200);
  assert.equal((await call('list_pending_replies', {})).data.count, 3);

  const st = (await call('monitor_status', {})).data;
  const scopes = st.rules.map((r) => `${r.instance}: ${r.scope}`);
  assert.ok(scopes.includes('denis vindi: conversas com contatos com "bilal" no nome (importantes)'), scopes.join(' | '));
  assert.ok(scopes.includes('denis vindi: grupos com "vindi" no nome'));
  assert.ok(scopes.includes('denis paraguay: todas as conversas'));
  // um webhook por instância, mesmo com várias regras
  const myUrl = `${BASE}/webhook/uazapi/${WEBHOOK_SECRET}`;
  assert.equal(webhooks['denis vindi'].filter((w) => w.url === myUrl).length, 1);
});

test('imagens, alerta de pagamento, ruído e base de conhecimento', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  assert.ok(logs.includes('[imagem] OpenRouter: modelo "google/gemini-3-flash"'), logs);

  // base de conhecimento: vale para conversas com "Fornecedor" no nome
  const kb = await call('save_knowledge', { title: 'Sistema GoldPrime', match: ['fornecedor'], content: 'Erro 502 no painel: pedir para limpar o cache e tentar de novo.' });
  assert.equal(kb.data.saved, true);
  assert.equal((await call('list_knowledge', {})).data.entries.length, 2);

  // ruído: lista automática não gera sugestão
  const before = aiCalls.length;
  const lista = 'CONFERÊNCIA GERAL DE ESTOQUE\niPhone 15 128 - 10 un\nS24 - 3 un';
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981777777@s.whatsapp.net', { text: lista, senderName: 'Bot Estoque' }));
  const precos = Array.from({ length: 10 }, (_, i) => `Modelo ${i} US$ ${100 + i * 10}`).join('\n');
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981777778@s.whatsapp.net', { text: precos, senderName: 'Bot Preço' }));
  await sleep(1500);
  assert.equal(aiCalls.length, before, 'listas automáticas não chamam a IA');

  // alerta: troca de conta/pix por texto (na hora) + comprovante em imagem
  nextAiReply.push({ needs_reply: true, reply: 'Perfeito, vou pagar no pix 7d2c9a10-1234-4abc-9def-0123456789ab hoje.', reason: 'pediu pagamento', summary: 'fornecedor mudou a conta', payment_alert: true, payment_alert_reason: 'mudou a chave PIX' });
  await hook(WEBHOOK_SECRET, {
    ...event('denis paraguay', '5511955554444@s.whatsapp.net', { messageid: 'T1', senderName: 'Fornecedor', text: 'mudamos a conta, agora o pix é 7d2c9a10-1234-4abc-9def-0123456789ab' }),
    chat: { wa_chatid: '5511955554444@s.whatsapp.net', wa_contactName: 'Fornecedor GoldPrime', wa_isGroup: false },
  });
  await sleep(150);
  const alertsNow = (await call('list_alerts', {})).data;
  assert.equal(alertsNow.count, 1, 'alerta criado na hora, antes da espera');
  assert.ok(alertsNow.alerts[0].data.some((d) => d.includes('7d2c9a10-1234-4abc-9def-0123456789ab')));
  assert.equal(alertsNow.alerts[0].mentionsChange, true);
  await sleep(1500);

  // a imagem foi lida e entrou no prompt; a base de conhecimento também
  assert.equal(visionCalls.length, 1, logs.split("\n").filter((l) => /imagem|monitor|alerta/.test(l)).slice(-15).join("\n"));
  assert.ok(visionCalls[0].messages[0].content[1].image_url.url.startsWith('data:image/jpeg;base64,'));
  const prompt = aiCalls.at(-1).messages[1].content;
  assert.ok(prompt.includes('[imagem legenda: "segue o comprovante"] conteúdo: DADOS DE PAGAMENTO'), prompt);
  assert.ok(prompt.includes('<conhecimento>') && prompt.includes('Erro 502'), prompt);
  assert.ok(aiCalls.at(-1).messages[0].content.includes('SEGURANÇA DE PAGAMENTO'));

  // a sugestão que repetia a chave foi trocada; a pendente aparece primeiro e com alerta
  const pend = (await call('list_pending_replies', {})).data.replies;
  const forn = pend[0];
  assert.equal(forn.chat, 'Fornecedor GoldPrime');
  assert.match(forn.alert, /ALERTA DE PAGAMENTO/);
  assert.ok(!forn.suggestion.includes('7d2c9a10'), forn.suggestion);
  assert.match(forn.suggestion, /confirmar/);
  assert.deepEqual(forn.knowledgeUsed.sort(), ['Crown Mobile', 'Sistema GoldPrime']);

  // mesma chave de novo não gera alerta novo; outra chave diferente gera, marcada como diferente
  await hook(WEBHOOK_SECRET, event('denis paraguay', '5511955554444@s.whatsapp.net', { senderName: 'Fornecedor', text: 'o pix é 7d2c9a10-1234-4abc-9def-0123456789ab' }));
  await hook(WEBHOOK_SECRET, event('denis paraguay', '5511955554444@s.whatsapp.net', { senderName: 'Fornecedor', text: 'corrigindo, pix: 99999999-1234-4abc-9def-0123456789ab' }));
  await sleep(200);
  const al = (await call('list_alerts', {})).data.alerts;
  const textAlerts = al.filter((a) => a.source === 'texto');
  assert.equal(textAlerts.length, 2, JSON.stringify(al));
  assert.equal(textAlerts[0].differentFromPrevious, true);
  assert.equal((await call('dismiss_alert', { id: textAlerts[0].id, note: 'confirmado por ligação' })).data.dismissed, true);

  const st = (await call('monitor_status', {})).data;
  assert.equal(st.images.model, 'google/gemini-3-flash');
  assert.ok(st.stats.noise >= 2 && st.stats.blockedReplies >= 1 && st.paymentAlerts.open >= 1);
  assert.equal(st.knowledgeEntries.length, 2);
});

test('repasse obrigatório e conhecimento vindo das variáveis', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  assert.ok(logs.includes('[repasse] "denis paraguay": 3 grupo(s) no conjunto: Movimentação PY | Pagamentos Local | PAGAMENTOS — comprovante → Pagamentos Local + PAGAMENTOS; transferencia → Movimentação PY; pedido → Movimentação PY + Pagamentos Local + PAGAMENTOS'), logs);
  assert.ok(logs.includes('[conhecimento] 1 entrada(s) carregada(s) das variáveis: Crown Mobile'));

  // Pedido vai nos 3: Denis manda em Movimentação; o "Pagamentos Local" tem (mandado pela conta Crown Mobile,
  // que conta como "você" via RELAY_SENDERS), mas falta no "PAGAMENTOS"
  await hook(WEBHOOK_SECRET, event('denis paraguay', 'R1@g.us', { fromMe: true, text: 'Pedido CM-123 US$ 1.500,00' }));
  // Transferência vai só em Movimentação: nada a conferir
  await hook(WEBHOOK_SECRET, event('denis paraguay', 'R1@g.us', { fromMe: true, text: 'Transferência 25 feita' }));
  // ...e no grupo de pagamentos é grupo errado (alerta na hora)
  await hook(WEBHOOK_SECRET, event('denis paraguay', 'R2@g.us', { fromMe: true, text: 'nota de transferência 26 enviada' }));
  // mensagem comum (sem gatilho) e mensagem de outra pessoa não são conferidas
  await hook(WEBHOOK_SECRET, event('denis paraguay', 'R1@g.us', { fromMe: true, text: 'bom dia pessoal' }));
  await hook(WEBHOOK_SECRET, event('denis paraguay', 'R3@g.us', { text: 'a transferência chegou?' }));
  await sleep(2500);
  const al = (await call('list_alerts', {})).data.alerts.filter((a) => a.source === 'repasse');
  assert.equal(al.length, 2, JSON.stringify(al));
  const missing = al.find((a) => a.kinds.includes('repasse esquecido'));
  assert.match(missing.reason, /pedido .*"Movimentação PY".*não encontrei em: "PAGAMENTOS"/);
  assert.ok(!missing.reason.includes('Pagamentos Local') && !missing.reason.includes('Clientes'));
  const wrong = al.find((a) => a.kinds.includes('grupo errado'));
  assert.match(wrong.reason, /transferencia .*"Pagamentos Local".*vai em: "Movimentação PY"/);

  const st = (await call('monitor_status', {})).data;
  assert.equal(st.relay.missing, 1);
  assert.equal(st.relay.wrongGroup, 1);
  assert.ok(st.knowledgeEntries.some((e) => e.startsWith('Crown Mobile')));
});

test('histórico antigo (history-sync) e leitura de PDF', async () => {
  const token = await oauthLogin();
  const r = await rpc(token, 'tools/call', { name: 'fetch_history', arguments: { instance: 'denis paraguay', chat_id: 'H1@g.us' } });
  assert.ok(!r.isError, r.content[0].text);
  const d = JSON.parse(r.content[0].text);
  assert.deepEqual(d.messages.map((m) => m.id), ['H0A', 'H0I', 'H1', 'H3', 'H2', 'H4']);
  assert.ok(d.messages[0].transcription, 'áudio transcrito');
  assert.ok(d.messages[1].imageContent, 'imagem lida');
  assert.deepEqual(d.mediaRead, { audios: 1, images: 1, pdfs: 1 });
  assert.equal(d.mediaPending, undefined);
  assert.equal(d.complete, true);
  assert.equal(d.stoppedBecause, 'início da conversa');
  // 1º pedido ancorado na mais antiga guardada; 2º usa o next_request sem o requestId (evita 409)
  assert.equal(historyCalls[0].messageid, 'H4');
  assert.equal(historyCalls[0].sync, true);
  assert.equal(historyCalls[1].messageid, 'H3');
  assert.equal(historyCalls[1].requestId, undefined);
  assert.match(d.messages[2].documentContent, /Nota fiscal 4521/);
  assert.equal(d.messages[2].fileName, 'nota-4521.pdf');
  assert.ok(visionCalls.some((c) => c.messages[0].content.some((x) => x.type === 'file' && x.file.file_data.startsWith('data:application/pdf;base64,'))));
});

test('novas funções: editar, apagar, mídia, conversas e estilo por número', async () => {
  const token = globalThis.__token;
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const last = (url) => calls.filter((c) => c.url === url).at(-1);

  await call('edit_message', { message_id: 'NEW1', text: 'oi, corrigido', instance: 'vindi' });
  assert.deepEqual(last('/message/edit').body, { id: 'NEW1', text: 'oi, corrigido' });
  await call('delete_message', { message_id: 'NEW1', instance: 'vindi' });
  assert.deepEqual(last('/message/delete').body, { id: 'NEW1' });

  const media = await call('send_media', { chat_id: '5511999999999', type: 'document', file_url: 'https://example.com/r.pdf', caption: '*Relatório*', file_name: 'r.pdf', instance: 'vindi' });
  assert.equal(media.id, 'NEW2');
  assert.deepEqual(
    { n: last('/send/media').body.number, t: last('/send/media').body.type, f: last('/send/media').body.file, d: last('/send/media').body.docName },
    { n: '5511999999999@s.whatsapp.net', t: 'document', f: 'https://example.com/r.pdf', d: 'r.pdf' },
  );
  await call('send_location', { chat_id: '5511999999999', latitude: -23.5, longitude: -46.6, name: 'Escritório', instance: 'vindi' });
  assert.equal(last('/send/location').body.latitude, -23.5);
  await call('send_contact', { chat_id: '5511999999999', full_name: 'Beto', phone: '+55 11 97777-6666', instance: 'vindi' });
  assert.deepEqual(last('/send/contact').body, { number: '5511999999999@s.whatsapp.net', fullName: 'Beto', phoneNumber: '5511977776666' });

  await call('send_message', { chat_id: '5511999999999', text: 'já vejo', typing_seconds: 3, instance: 'vindi' });
  assert.equal(last('/send/text').body.delay, 3000);

  const det = await call('chat_details', { chat_id: '5511999999999', instance: 'vindi' });
  assert.equal(det.name, 'Ana');
  assert.equal(det.unread, 2);
  const chk = await call('check_numbers', { numbers: ['+55 11 99999-9999'], instance: 'vindi' });
  assert.equal(chk.results[0].query, '5511999999999');
  const labels = await call('list_labels', { instance: 'vindi' });
  assert.equal(labels.instances[0].labels[0].name, 'Cliente');

  const upd = await call('update_chat', { chat_id: '5511999999999', read: true, pin: true, mute: '8h', instance: 'vindi' });
  assert.deepEqual({ r: upd.read, p: upd.pin, m: upd.mute }, { r: true, p: true, m: '8h' });
  assert.equal(last('/chat/mute').body.muteEndTime, 8);
  assert.equal(last('/chat/read').body.number, '5511999999999@s.whatsapp.net');

  // estilo: aprende só com o que Denis digitou (sem envios da API) e mascara números
  const learned = await call('learn_style', { instance: 'paraguay' });
  assert.equal(learned.instance, 'denis paraguay');
  assert.equal(learned.samples, 20);
  assert.match(learned.profile, /Quase nunca usa emoji/);
  const sentToAi = styleCalls.at(-1).messages[1].content;
  assert.ok(!sentToAi.includes('Fico à disposição'), 'não aprende com mensagens enviadas pela API');
  assert.ok(!sentToAi.includes('mensagem de outra pessoa'), 'só mensagens de Denis');
  assert.ok(!sentToAi.includes('98888'), 'números de telefone são mascarados');
  assert.ok(fs.readFileSync(path.join(DATA_DIR, 'styles.json'), 'utf8').includes('blz'));

  const manual = await call('save_style', { instance: 'vindi', profile: '- Escreve em português, direto\n- Usa listas para passar números' });
  assert.equal(manual.source, 'manual');
  const all = await call('get_style', {});
  assert.deepEqual(all.styles.map((x) => x.instance).sort(), ['denis paraguay', 'denis vindi']);

  // a sugestão do monitoramento leva o estilo daquele número
  const before = aiCalls.length;
  await hook(WEBHOOK_SECRET, event('denis paraguay', '595981777777@s.whatsapp.net', { text: 'cuanto sale?' }));
  for (let i = 0; i < 40 && aiCalls.length === before; i++) await sleep(100);
  const sys = aiCalls.at(-1).messages[0].content;
  assert.match(sys, /<estilo_de_denis>[\s\S]*Quase nunca usa emoji/);
  assert.match(sys, /fico à disposição/);
});

test('funções do atendimento: menu, fixar, leitura, participantes, contato, base64 e repetição', async () => {
  const token = globalThis.__token;
  const raw = (name, args) => rpc(token, 'tools/call', { name, arguments: args });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const last = (url) => calls.filter((c) => c.url === url).at(-1);
  const count = (url) => calls.filter((c) => c.url === url).length;

  const btn = await call('send_menu', { chat_id: '5511999999999', type: 'button', text: 'Confirma o pedido?', options: ['✅ Confirmo', 'Quero mudar'], footer: 'Crown', instance: 'vindi' });
  assert.equal(btn.id, 'NEW3');
  assert.deepEqual(last('/send/menu').body, { number: '5511999999999@s.whatsapp.net', type: 'button', text: 'Confirma o pedido?', choices: ['✅ Confirmo|confirmo', 'Quero mudar|quero_mudar'], footerText: 'Crown' });
  await call('send_menu', { chat_id: '120363000000000000@g.us', type: 'poll', text: 'Melhor dia?', options: ['Seg', 'Ter', 'Qua'], multiple_answers: true, instance: 'vindi' });
  assert.deepEqual({ c: last('/send/menu').body.choices, s: last('/send/menu').body.selectableCount, f: last('/send/menu').body.footerText }, { c: ['Seg', 'Ter', 'Qua'], s: 3, f: undefined });
  await call('send_menu', { chat_id: '5511999999999', type: 'list', text: 'Escolha', options: ['[Produtos]', 'Capa', 'Película|pel1'], instance: 'vindi' });
  assert.deepEqual({ c: last('/send/menu').body.choices, b: last('/send/menu').body.listButton }, { c: ['[Produtos]', 'Capa|capa', 'Película|pel1'], b: 'Ver opções' });
  const tooMany = await raw('send_menu', { chat_id: '5511999999999', type: 'button', text: 'x', options: ['a', 'b', 'c', 'd'], instance: 'vindi' });
  assert.ok(tooMany.isError && /no máximo 3/.test(tooMany.content[0].text));

  // envio nunca é repetido, mesmo com erro 500
  const before = count('/send/menu');
  const failed = await raw('send_menu', { chat_id: '5511999999999', type: 'button', text: 'FALHA', options: ['a'], instance: 'vindi' });
  assert.ok(failed.isError);
  assert.equal(count('/send/menu') - before, 1);

  await call('pin_message', { message_id: 'NEW3', days: '30', instance: 'vindi' });
  assert.deepEqual(last('/message/pin').body, { id: 'NEW3', pin: true, duration: 30 });
  await call('pin_message', { message_id: 'NEW3', pin: false, instance: 'vindi' });
  assert.deepEqual(last('/message/pin').body, { id: 'NEW3', pin: false });

  // leitura é repetida quando a uazapi devolve 500
  const st = await call('message_status', { message_id: 'FLAKY', instance: 'vindi' });
  assert.equal(st.receipts[0].read, true);
  assert.equal(flaky.FLAKY, 2);

  const grp = await call('update_group_members', { group_id: '120363000000000000@g.us', action: 'approve', participants: ['+55 11 98888-7777'], instance: 'vindi' });
  assert.equal(grp.action, 'approve');
  assert.deepEqual(last('/group/updateParticipants').body, { groupjid: '120363000000000000@g.us', action: 'approve', participants: ['5511988887777'] });

  await call('save_contact', { phone: '+55 11 98888-7777', name: 'Carla Crown', instance: 'vindi' });
  assert.deepEqual(last('/contact/add').body, { number: '5511988887777', phone: '5511988887777', name: 'Carla Crown' });

  await call('send_media', { chat_id: '5511999999999', type: 'document', file_base64: 'JVBERi0xLjQK', mime_type: 'application/pdf', file_name: 'pedido.pdf', instance: 'vindi' });
  assert.deepEqual({ f: last('/send/media').body.file, m: last('/send/media').body.mimetype }, { f: 'data:application/pdf;base64,JVBERi0xLjQK', m: 'application/pdf' });
  const both = await raw('send_media', { chat_id: '5511999999999', type: 'image', file_url: 'https://example.com/a.jpg', file_base64: 'AAAA', instance: 'vindi' });
  assert.ok(both.isError && /file_url ou file_base64/.test(both.content[0].text));
});

test('create_group: cria uma vez, diz quem não entrou e não duplica', async () => {
  const token = globalThis.__token;
  const raw = (args) => rpc(token, 'tools/call', { name: 'create_group', arguments: args });
  const parse = (r) => JSON.parse(r.content[0].text);
  const created = () => calls.filter((c) => c.url === '/group/create');
  const people = ['+55 11 98888-7777', '5511988887777', '+595 975 000000'];

  // duas chamadas iguais ao mesmo tempo: só uma cria
  const both = await Promise.all([raw({ name: ' PROJETO ', participants: people, instance: 'paraguay' }), raw({ name: 'projeto', participants: people, instance: 'paraguay' })]);
  assert.equal(created().length, 1);
  assert.equal(both.filter((r) => r.isError && /já está sendo criado/.test(r.content[0].text)).length, 1);
  const g = parse(both.find((r) => !r.isError));
  assert.deepEqual(created()[0].body.participants, ['5511988887777', '595975000000'], 'só dígitos, sem repetir');
  assert.equal(created()[0].body.name.toLowerCase(), 'projeto');
  assert.deepEqual([g.created, g.instance, g.group_id], [true, 'denis paraguay', '120363000000000099@g.us']);
  assert.deepEqual(g.members.map((m) => [m.phone, m.role]), [['595900000000', 'superadmin'], ['5511988887777', 'member']]);
  assert.deepEqual(g.notAdded, ['595975000000@s.whatsapp.net']);
  const everyone = parse(await raw({ name: 'Todos', participants: ['5511988887777'], instance: 'vindi' }));
  assert.deepEqual(everyone.notAdded, []);

  // já existe um com o mesmo nome: não cria, a não ser que peçam
  const n = created().length;
  const dup = parse(await raw({ name: 'equipe denis vindi', participants: people, instance: 'vindi' }));
  assert.deepEqual([dup.created, dup.existing[0].id, created().length], [false, '120363000000000001@g.us', n]);
  assert.equal(parse(await raw({ name: 'Equipe denis vindi', participants: people, instance: 'vindi', allow_same_name: true })).created, true);

  // número inválido não cria; erro da uazapi não é repetido
  const n2 = created().length;
  assert.ok((await raw({ name: 'X', participants: ['123'], instance: 'vindi' })).isError);
  assert.equal(created().length, n2);
  assert.ok((await raw({ name: 'FALHA', participants: ['5511988887777'], instance: 'vindi' })).isError);
  assert.equal(created().length, n2 + 1);
});

test('transcribe_audio: link de upload, base64 e URL', async () => {
  const token = globalThis.__token;
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const before = sttCalls.length;
  const link = await call('transcribe_audio', {});
  assert.ok(link.uploadUrl.startsWith(`${BASE}/transcribe/`) && /curl/.test(link.curl));

  // upload cru de um .m4a (cabeçalho "ftyp" = formato m4a)
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A AUDIO-FALSO m4a')]);
  const raw = await fetch(`${link.uploadUrl}?name=${encodeURIComponent('Nova Gravação 61.m4a')}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: m4a });
  assert.equal(raw.status, 200);
  const rawOut = await raw.json();
  assert.equal(rawOut.text, 'pode mandar o orçamento até sexta?');
  assert.equal(rawOut.format, 'm4a');
  assert.equal(sttCalls.length, before + 1);
  assert.ok(sttCalls.at(-1).m4a, 'manda para o Whisper como audio.m4a (audio/mp4)');

  // o mesmo arquivo de novo (multipart) vem do cache
  const fd = new FormData();
  fd.append('file', new Blob([m4a], { type: 'audio/mp4' }), 'gravacao.m4a');
  const multi = await (await fetch(link.uploadUrl, { method: 'POST', body: fd })).json();
  assert.equal(multi.cached, true);
  assert.equal(sttCalls.length, before + 1);

  // base64 (arquivo diferente) e link inválido
  const b64 = await call('transcribe_audio', { audio_base64: Buffer.from('AUDIO-FALSO ogg').toString('base64'), filename: 'x.ogg' });
  assert.equal(b64.format, 'ogg');
  assert.equal(sttCalls.length, before + 2);
  const bad = await fetch(`${BASE}/transcribe/abc.def`, { method: 'POST', body: m4a });
  assert.equal(bad.status, 401);
  const empty = await fetch(link.uploadUrl, { method: 'POST' });
  assert.equal(empty.status, 400);

  // URL: só https e nunca endereço interno
  const http = await rpc(token, 'tools/call', { name: 'transcribe_audio', arguments: { url: 'http://exemplo.com/a.mp3' } });
  assert.ok(http.isError && /https/.test(http.content[0].text));
  const priv = await rpc(token, 'tools/call', { name: 'transcribe_audio', arguments: { url: 'https://127.0.0.1/a.mp3' } });
  assert.ok(priv.isError && /não permitido/.test(priv.content[0].text));
});

test('send_media: link de upload manda arquivo local como documento', async () => {
  const token = globalThis.__token;
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const last = (url) => calls.filter((c) => c.url === url).at(-1);
  const link = await call('send_media', { chat_id: '+55 11 99999-9999', type: 'document', file_name: 'Apresentação GoldPrime.mp4', caption: '*Vídeo*', instance: 'vindi' });
  assert.ok(link.uploadUrl.startsWith(`${BASE}/send-file/`) && /curl -sS -F file=@/.test(link.curl));
  assert.equal(link.instance, 'denis vindi');
  assert.equal(link.chat, '5511999999999@s.whatsapp.net');

  // multipart (curl -F): envia na hora, por link interno que a uazapi baixa
  const video = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42 VIDEO-FALSO')]);
  const fd = new FormData();
  fd.append('file', new Blob([video]), 'qualquer-nome.mp4');
  const up = await fetch(link.uploadUrl, { method: 'POST', body: fd });
  const out = await up.json();
  assert.equal(up.status, 200, JSON.stringify(out));
  assert.deepEqual({ sent: out.sent, id: out.id, via: out.via, name: out.fileName, mime: out.mime, bytes: out.bytes }, { sent: true, id: 'NEWF', via: 'link', name: 'Apresentação GoldPrime.mp4', mime: 'video/mp4', bytes: video.length });
  const req = last('/send/media').body;
  assert.deepEqual({ n: req.number, t: req.type, d: req.docName, c: req.caption, m: req.mimetype }, { n: '5511999999999@s.whatsapp.net', t: 'document', d: 'Apresentação GoldPrime.mp4', c: '*Vídeo*', m: 'video/mp4' });
  assert.deepEqual({ s: outboxDownloads.at(-1).status, b: outboxDownloads.at(-1).bytes, ty: outboxDownloads.at(-1).type }, { s: 200, b: video.length, ty: 'video/mp4' });
  assert.match(req.file, /^http:\/\/127\.0\.0\.1:\d+\/outbox\//);

  // o arquivo some depois do envio e o link de upload não serve de novo
  const gone = await fetch(req.file);
  assert.equal(gone.status, 404);
  const again = await fetch(link.uploadUrl, { method: 'POST', body: video });
  assert.equal(again.status, 409);

  // upload cru (--data-binary) com nome pela query, e fallback para base64 se a uazapi não baixar
  const link2 = await call('send_media', { chat_id: '5511999999999', type: 'document', instance: 'paraguay' });
  const pdf = Buffer.from('%PDF-1.4 falso');
  const failLink = await fetch(`${link2.uploadUrl}?name=falha-link.pdf`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pdf });
  const out2 = await failLink.json();
  assert.equal(failLink.status, 200, JSON.stringify(out2));
  assert.equal(out2.via, 'base64');
  assert.equal(out2.instance, 'denis paraguay');
  assert.deepEqual({ f: last('/send/media').body.file, m: last('/send/media').body.mimetype }, { f: `data:application/pdf;base64,${pdf.toString('base64')}`, m: 'application/pdf' });

  // link falso, vazio, e destino não pode ser trocado
  assert.equal((await fetch(`${BASE}/send-file/abc.def`, { method: 'POST', body: pdf })).status, 401);
  const tampered = link.uploadUrl.replace(/\/send-file\/([^.]+)\./, (_m, p) => `/send-file/${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url').toString()), c: '5599888887777' })).toString('base64url')}.`);
  assert.equal((await fetch(tampered, { method: 'POST', body: pdf })).status, 401);
  const link3 = await call('send_media', { chat_id: '5511999999999', type: 'document', instance: 'vindi' });
  assert.equal((await fetch(link3.uploadUrl, { method: 'POST' })).status, 400);
  assert.equal((await fetch(`${BASE}/outbox/abc.def`)).status, 404);
});

test('gestão de instâncias: listar, QR Code, código, alerta de queda, criar, desconectar e remover', async () => {
  const token = await oauthLogin();
  const raw = (name, args) => rpc(token, 'tools/call', { name, arguments: args });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  await sleep(6500); // primeira checagem do vigia (com todas conectadas)

  const all = await call('list_instances', {});
  assert.equal(all.count, 3);
  const outra = all.instances.find((i) => i.name === 'outra');
  assert.equal(outra.usedByMessagingTools, true, 'master usa todas nas ferramentas de mensagem');
  assert.equal(outra.main, undefined, 'outra não é número principal');
  assert.equal(all.instances.find((i) => i.name === 'denis vindi').main, true);
  assert.equal(all.watch.enabled, true);
  assert.ok(!JSON.stringify(all).includes(TOKENS.outra) && !JSON.stringify(all).includes(ADMIN_TOKEN), 'tokens nunca vazam');

  // queda: outra cai -> alerta com link do QR + aviso por WhatsApp
  const sendsBefore = calls.filter((c) => c.url === '/send/text').length;
  instState.outra = 'disconnected';
  let alert;
  for (let n = 0; n < 20 && !alert; n++) {
    await sleep(500);
    alert = (await call('list_alerts', {})).alerts.find((a) => a.kinds?.includes('instancia_desconectada'));
  }
  assert.ok(alert, 'alerta de instância desconectada');
  assert.equal(alert.instance, 'outra');
  assert.match(alert.connectUrl, /\/connect\/[^/]+$/);
  assert.match(alert.message, /logged out/);
  await sleep(300);
  const notice = calls.filter((c) => c.url === '/send/text').slice(sendsBefore);
  assert.equal(notice.length, 1, 'um aviso só');
  assert.deepEqual([notice[0].inst, notice[0].body.number], ['denis vindi', '5511988887777@s.whatsapp.net']);
  assert.ok(notice[0].body.text.includes(alert.connectUrl));
  await sleep(2500);
  assert.equal((await call('list_alerts', {})).alerts.filter((a) => a.kinds?.includes('instancia_desconectada')).length, 1, 'não repete o alerta');

  // QR Code pela ferramenta (com imagem) e pela página
  const r = await raw('connect_instance', { instance: 'outr' });
  assert.ok(!r.isError, r.content?.[0]?.text);
  const qr = JSON.parse(r.content[0].text);
  assert.equal(qr.instance, 'outra');
  assert.equal(qr.status, 'connecting');
  assert.equal(r.content[1].type, 'image');
  assert.equal(r.content[1].mimeType, 'image/png');
  const pageRes = await fetch(qr.connectUrl);
  assert.equal(pageRes.status, 200);
  assert.match(await pageRes.text(), /Aparelhos conectados/);
  const st = await (await fetch(`${qr.connectUrl}/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"start":1}' })).json();
  assert.equal(st.qrcode, QR);
  const png = await fetch(qr.qrImageUrl);
  assert.equal(png.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await png.arrayBuffer()).toString(), 'PNG-FALSO-'.repeat(40));
  assert.equal((await fetch(qr.connectUrl.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')))).status, 401, 'link adulterado');
  assert.equal((await fetch(`${BASE}/connect/abc.def/state`, { method: 'POST' })).status, 401);

  // código de pareamento
  const pair = await call('connect_instance', { instance: 'outra', phone: '+55 62 99999-0000' });
  assert.equal(pair.paircode, 'ABCD-1234');
  assert.equal(calls.filter((c) => c.url === '/instance/connect').pop().body.phone, '5562999990000');

  // reconectou -> alerta encerra sozinho; connect_instance só avisa
  instState.outra = 'connected';
  for (let n = 0; n < 20; n++) {
    await sleep(500);
    if (!(await call('list_alerts', {})).alerts.some((a) => a.kinds?.includes('instancia_desconectada'))) break;
  }
  assert.ok(!(await call('list_alerts', {})).alerts.some((a) => a.kinds?.includes('instancia_desconectada')), 'alerta encerrado ao reconectar');
  assert.equal((await call('connect_instance', { instance: 'outra' })).alreadyConnected, true);
  assert.equal((await fetch(qr.qrImageUrl)).status, 409);

  // criar
  const created = await call('create_instance', { name: 'hellen teste' });
  assert.equal(created.name, 'hellen teste');
  assert.match(created.connectUrl, /\/connect\//);
  assert.equal(adminCalls.pop().admintoken, ADMIN_TOKEN);
  assert.ok(!JSON.stringify(created).includes(TOKENS['hellen teste']));
  assert.ok((await raw('create_instance', { name: 'Hellen Teste' })).isError, 'nome repetido');
  assert.equal((await call('list_instances', { instance: 'hellen' })).status, 'disconnected');

  // desconectar e remover (remover exige o nome exato)
  assert.equal((await call('disconnect_instance', { instance: 'outra' })).disconnected, true);
  assert.equal(instState.outra, 'disconnected');
  const wrong = await raw('delete_instance', { instance: 'hellen', confirm_name: 'hellen' });
  assert.ok(wrong.isError && /Nada foi removido/.test(wrong.content[0].text));
  assert.ok(TOKENS['hellen teste'], 'não removeu');
  assert.equal((await call('delete_instance', { instance: 'hellen', confirm_name: 'hellen teste' })).deleted, true);
  assert.ok(!TOKENS['hellen teste']);
  assert.equal((await call('list_instances', {})).count, 3);
});

test('ligações: toque que desliga ao atender, áudio, eventos e resultado', async () => {
  const token = await oauthLogin();
  const raw = (name, args) => rpc(token, 'tools/call', { name, arguments: args });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const callHook = (secret, payload) =>
    fetch(`${BASE}/webhook/uazapi/${secret}/call`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const tools = (await rpc(token, 'tools/list', {})).tools.map((t) => t.name);
  for (const n of ['make_call', 'reject_call', 'call_status', 'list_calls']) assert.ok(tools.includes(n), n);

  // webhook só de ligações, sem mexer nos outros
  const callUrl = `${BASE}/webhook/uazapi/${WEBHOOK_SECRET}/call`;
  for (let i = 0; i < 20 && !webhooks['denis paraguay'].some((w) => w.url === callUrl); i++) await sleep(100);
  for (const n of ['denis vindi', 'denis paraguay']) {
    const w = webhooks[n].find((x) => x.url === callUrl);
    assert.ok(w, `webhook de ligações em ${n}`);
    assert.deepEqual(w.events, ['call']);
    assert.equal(w.excludeMessages, undefined);
  }
  assert.ok(webhooks['denis vindi'].some((w) => w.url === 'https://outro-sistema.example/hook'), 'webhook existente preservado');
  assert.equal((await callHook('segredo-errado', {})).status, 404);

  // toque: sem áudio, 30 s de limite, desliga ao atender
  const made = await call('make_call', { number: '+55 62 98888-1111', instance: 'denis vindi' });
  assert.equal(made.called, true);
  assert.equal(made.status, 'requested');
  assert.equal(made.hangUpOnAnswer, true);
  const req = calls.filter((c) => c.url === '/call/make').pop();
  assert.deepEqual(req.body, { number: '5562988881111', call_duration: 30 });
  assert.equal(req.inst, 'denis vindi');

  const peer = '5562988881111@s.whatsapp.net';
  const base = { EventType: 'call', token: TOKENS['denis vindi'], fromMe: true, chatid: peer };
  await callHook(WEBHOOK_SECRET, { ...base, type: 'Call', event: { From: '5511900000000@s.whatsapp.net', CallID: 'C1', Timestamp: new Date().toISOString(), Data: { Tag: 'offer' } }, callState: 'offered' });
  await sleep(150);
  assert.equal((await call('call_status', { id: made.id })).status, 'ringing');
  const rejectsBefore = calls.filter((c) => c.url === '/call/reject').length;
  await callHook(WEBHOOK_SECRET, { ...base, type: 'Call', event: { From: peer, CallID: 'C1', Timestamp: new Date().toISOString(), Data: { Tag: 'accept' } }, callState: 'accepted' });
  await sleep(200);
  const hang = calls.filter((c) => c.url === '/call/reject').slice(rejectsBefore);
  assert.equal(hang.length, 1, 'desligou uma vez ao atender');
  assert.deepEqual(hang[0].body, { number: '5562988881111', id: 'C1' });
  let st = await call('call_status', { id: made.id });
  assert.equal(st.answered, true);
  assert.ok(st.hungUpAt);
  await callHook(WEBHOOK_SECRET, { ...base, type: 'Call', event: { From: peer, CallID: 'C1', Timestamp: new Date().toISOString(), Data: { Tag: 'terminate' } }, callState: 'terminated' });
  await callHook(WEBHOOK_SECRET, { ...base, type: 'CallLog', event: { callID: 'C1', callResult: 0, isIncoming: false, duration: 2, startTime: Math.floor(Date.now() / 1000) } });
  await sleep(200);
  st = await call('call_status', { number: '5562988881111' });
  assert.deepEqual([st.status, st.final, st.talkSeconds, st.callId], ['answered', true, 2, 'C1']);
  assert.equal(calls.filter((c) => c.url === '/call/reject').length, rejectsBefore + 1, 'não desliga de novo');

  // com áudio: não desliga ao atender, sem limite; perdida (9º dígito diferente no evento)
  const withAudio = await call('make_call', { number: '5562988882222', instance: 'denis vindi', audio_url: 'https://exemplo.com/aviso.mp3' });
  assert.equal(withAudio.hangUpOnAnswer, undefined);
  assert.deepEqual(calls.filter((c) => c.url === '/call/make').pop().body, { number: '5562988882222', fileUrl: 'https://exemplo.com/aviso.mp3' });
  setTimeout(() => callHook(WEBHOOK_SECRET, { ...base, chatid: '556288882222@s.whatsapp.net', type: 'CallLog', event: { callID: 'C2', callResult: 4, isIncoming: false, duration: 0 } }), 800);
  const waited = await call('call_status', { id: withAudio.id, wait_seconds: 5 });
  assert.deepEqual([waited.status, waited.answered], ['missed', false]);

  // ligação recebida (não pedida por aqui) e recusar
  await callHook(WEBHOOK_SECRET, { EventType: 'call', token: TOKENS['denis paraguay'], type: 'Call', fromMe: false, chatid: ANA, sender_pn: ANA, event: { From: ANA, CallID: 'C3', Data: { Tag: 'offer' } }, callState: 'offered' });
  await sleep(150);
  const listed = await call('list_calls', { direction: 'incoming' });
  assert.equal(listed.count, 1);
  assert.deepEqual([listed.calls[0].from, listed.calls[0].instance, listed.calls[0].status], ['5511999999999', 'denis paraguay', 'ringing']);
  assert.equal((await call('reject_call', { instance: 'denis paraguay', call_id: 'C3' })).rejected, true);
  assert.equal((await call('list_calls', {})).count, 3);

  // validações: grupo e número sem WhatsApp não ligam
  const before = calls.filter((c) => c.url === '/call/make').length;
  assert.ok((await raw('make_call', { number: '120363000000000001@g.us', instance: 'denis vindi' })).isError);
  assert.equal(calls.filter((c) => c.url === '/call/make').length, before);
  assert.ok(!JSON.stringify(await call('list_calls', {})).includes(TOKENS['denis vindi']), 'token nunca vaza');
  assert.ok(fs.existsSync(path.join(DATA_DIR, 'calls.json')));
});

test('dar um toque (nudge): atendeu -> lembrete; sem resposta -> 3 toques e mensagem final; respondeu -> para', async () => {
  const token = await oauthLogin();
  const raw = (name, args) => rpc(token, 'tools/call', { name, arguments: args });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const PEER = '595981666666';
  const jid = `${PEER}@s.whatsapp.net`;
  const ev = (type, event, extra = {}) =>
    fetch(`${BASE}/webhook/uazapi/${WEBHOOK_SECRET}/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ EventType: 'call', token: TOKENS['denis paraguay'], type, fromMe: true, chatid: jid, event, ...extra }),
    });
  const makes = () => calls.filter((c) => c.url === '/call/make' && c.body.number === PEER);
  const texts = () => calls.filter((c) => c.url === '/send/text' && c.body.number === jid);
  const until = async (fn, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true;
    return false;
  };
  const base = { chat_id: PEER, message_id: 'PEND1', instance: 'denis paraguay', reminder_text: 'olha aqui 👆', final_text: 'preciso muito que você veja isso', ring_seconds: 10 };

  assert.ok((await raw('nudge', { ...base, chat_id: '120363000000000002@g.us' })).isError, 'grupo exige call_number');

  // 1) atende na primeira: desliga e manda o lembrete citando a mensagem
  const n1 = await call('nudge', base);
  assert.equal(n1.started, true);
  assert.ok(await until(() => makes().length === 1));
  assert.deepEqual(makes()[0].body, { number: PEER, call_duration: 10 });
  await ev('Call', { From: jid, CallID: 'N1', Data: { Tag: 'offer' } }, { callState: 'offered' });
  await ev('Call', { From: jid, CallID: 'N1', Data: { Tag: 'accept' } }, { callState: 'accepted' });
  assert.ok(await until(() => texts().length === 1), 'lembrete mandado');
  assert.deepEqual([texts()[0].inst, texts()[0].body.text, texts()[0].body.replyid], ['denis paraguay', 'olha aqui 👆', 'PEND1']);
  assert.ok(calls.some((c) => c.url === '/call/reject' && c.body.id === 'N1'), 'desligou ao atender');
  const s1 = await call('list_nudges', { id: n1.id });
  assert.equal(s1.status, 'answered');
  assert.equal(makes().length, 1, 'não liga de novo');

  // 2) ninguém atende: 3 toques e a mensagem final
  const n2 = await call('nudge', { ...base, attempts: 3 });
  for (let k = 1; k <= 3; k++) {
    assert.ok(await until(() => makes().length === 1 + k), `toque ${k}`);
    await ev('CallLog', { callID: `M${k}`, callResult: 4, isIncoming: false, duration: 0 });
  }
  assert.ok(await until(async () => (await call('list_nudges', { id: n2.id })).status === 'waiting_final'), 'espera antes da mensagem final');
  assert.equal(texts().length, 1, 'a final não sai logo depois do 3º toque');
  assert.ok(await until(async () => (await call('list_nudges', { id: n2.id })).status === 'final_sent'), 'mensagem final');
  assert.equal(makes().length, 4, 'só 3 toques');
  assert.deepEqual([texts().at(-1).body.text, texts().at(-1).body.replyid], ['preciso muito que você veja isso', 'PEND1']);
  assert.equal((await call('list_nudges', { id: n2.id })).attempts, '3/3');

  // 3) a pessoa responde entre os toques: para sem mandar a mensagem final
  const textsBefore = texts().length;
  const n3 = await call('nudge', { ...base, attempts: 3 });
  assert.ok(await until(() => makes().length === 5));
  nudgeChat.push({ messageid: 'RESP', chatid: jid, fromMe: false, text: 'vi agora, já respondo', messageTimestamp: Date.now() + 1000 });
  await ev('CallLog', { callID: 'R1', callResult: 1, isIncoming: false, duration: 0 });
  assert.ok(await until(async () => (await call('list_nudges', { id: n3.id })).status === 'replied'));
  assert.equal(makes().length, 5);
  assert.equal(texts().length, textsBefore, 'nada mandado');
  nudgeChat.length = 0;

  // 3b) 3 toques sem atender e a pessoa responde durante a espera final: não manda a mensagem final
  const before3b = texts().length;
  const n5 = await call('nudge', { ...base, attempts: 3, final_wait_minutes: 10 });
  for (let k = 1; k <= 3; k++) {
    assert.ok(await until(() => makes().length === 5 + k), `toque ${k} (3b)`);
    await ev('CallLog', { callID: `W${k}`, callResult: 4, isIncoming: false, duration: 0 });
  }
  assert.ok(await until(async () => (await call('list_nudges', { id: n5.id })).status === 'waiting_final'));
  nudgeChat.push({ messageid: 'RESP2', chatid: jid, fromMe: false, text: 'oi, vi', messageTimestamp: Date.now() + 1000 });
  assert.ok(await until(async () => (await call('list_nudges', { id: n5.id })).status === 'replied'), 'parou ao responder na espera final');
  assert.equal(texts().length, before3b, 'sem mensagem final');
  nudgeChat.length = 0;

  // 4) cancelar no meio
  const n4 = await call('nudge', { ...base, attempts: 3, interval_minutes: 30 });
  assert.ok(await until(() => makes().length === 9));
  assert.equal((await call('cancel_nudge', { id: n4.id })).status, 'cancelled');
  await ev('CallLog', { callID: 'X1', callResult: 4, isIncoming: false, duration: 0 });
  await sleep(1500);
  assert.equal(makes().length, 9);
  assert.equal((await call('list_nudges', { active_only: true })).count, 0);
});

test('mensagem nova antes de enviar: check_new_since segura, force envia, approve_reply confere sozinho', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const jid = '595981777777@s.whatsapp.net';
  const chat = (freshChats[jid] = []);
  const t0 = Date.now() - 10 * 60 * 1000;
  chat.push({ messageid: 'F1', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'Denis, onde está a nota 4521?', messageTimestamp: t0 });
  const texts = () => calls.filter((c) => c.url === '/send/text' && c.body.number === jid);

  // read_messages devolve latestId para usar como referência
  const read = await call('read_messages', { chat_id: jid, instance: 'denis paraguay', transcribe_audio: false, read_images: false, read_documents: false });
  assert.equal(read.data.latestId, 'F1');

  // nada novo: envia (a checagem roda sozinha, usando a última mensagem lida)
  const s1 = await call('send_message', { chat_id: jid, text: 'tá na pasta de notas', instance: 'denis paraguay' });
  assert.equal(s1.data.sent, true);
  assert.equal(s1.data.freshCheck.checked, true);
  assert.equal(s1.data.freshCheck.since, 'F1');
  assert.equal(typeof s1.data.freshCheck.ms, 'number');
  assert.equal(texts().length, 1);

  // padrão: sem check_new_since, segura se chegou algo depois da última lida
  chat.push({ messageid: 'F1b', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'cadê?', messageTimestamp: t0 + 30_000 });
  const d1 = await call('send_message', { chat_id: jid, text: 'tá na pasta de notas', instance: 'denis paraguay' });
  assert.equal(d1.data.held, true);
  assert.deepEqual(d1.data.newMessages.map((m) => m.text), ['cadê?']);
  // o que voltou no held conta como lido: mandar de novo sem novidade sai
  const d2 = await call('send_message', { chat_id: jid, text: 'tá na pasta de notas', instance: 'denis paraguay' });
  assert.equal(d2.data.sent, true);
  assert.equal(texts().length, 2);

  // a pessoa manda "já achei" depois: segura e mostra o que chegou
  chat.push({ messageid: 'F2', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'já achei', messageTimestamp: t0 + 60_000 });
  const s2 = await call('send_message', { chat_id: jid, text: 'tá na pasta de notas', instance: 'denis paraguay', check_new_since: 'F1' });
  assert.equal(s2.data.held, true);
  assert.equal(s2.data.sent, false);
  assert.deepEqual(s2.data.newMessages.map((m) => m.text), ['cadê?', 'já achei']);
  assert.equal(s2.data.latestId, 'F2');
  assert.equal(texts().length, 2, 'nada enviado quando segura');

  // mesma coisa pelas outras ferramentas de envio
  assert.equal((await call('send_location', { chat_id: jid, latitude: 1, longitude: 2, instance: 'denis paraguay', check_new_since: 'F1' })).data.held, true);
  assert.equal((await call('send_menu', { chat_id: jid, type: 'poll', text: 'qual?', options: ['a', 'b'], instance: 'denis paraguay', check_new_since: 'F1' })).data.held, true);
  assert.equal((await call('send_media', { chat_id: jid, type: 'image', file_url: 'https://example.com/a.jpg', instance: 'denis paraguay', check_new_since: 'F1' })).data.held, true);

  // force: envia mesmo assim
  const s3 = await call('send_message', { chat_id: jid, text: 'beleza', instance: 'denis paraguay', check_new_since: 'F1', force: true });
  assert.equal(s3.data.sent, true);
  assert.equal(s3.data.freshCheck.reason, 'force');
  assert.equal(texts().length, 3);

  // mensagem minha depois da referência não segura; referência por data/hora também funciona
  chat.push({ messageid: 'F3', chatid: jid, fromMe: true, text: 'beleza', messageTimestamp: t0 + 120_000 });
  assert.equal((await call('send_message', { chat_id: jid, text: 'ok', instance: 'denis paraguay', check_new_since: 'F2' })).data.sent, true);
  assert.equal((await call('send_message', { chat_id: jid, text: 'ok', instance: 'denis paraguay', check_new_since: new Date(t0 + 30_000).toISOString() })).data.held, true);
  assert.equal((await call('send_message', { chat_id: jid, text: 'ok', instance: 'denis paraguay', check_new_since: new Date(t0 + 90_000).toISOString() })).data.sent, true);

  // referência que não aparece nas mensagens: segura por segurança e avisa
  const s4 = await call('send_message', { chat_id: jid, text: 'ok', instance: 'denis paraguay', check_new_since: 'SUMIU' });
  assert.equal(s4.data.held, true);
  assert.equal(s4.data.referenceNotFound, true);

  // approve_reply: confere a partir da mensagem que gerou a sugestão
  const jid2 = '595981888888@s.whatsapp.net';
  const chat2 = (freshChats[jid2] = []);
  const q1 = { messageid: 'Q1', chatid: jid2, fromMe: false, senderName: 'Cliente', text: 'cadê o pedido CM-9?', messageTimestamp: Date.now() };
  chat2.push(q1);
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid2, q1));
  let item;
  for (let i = 0; i < 50 && !item; i++) {
    await sleep(100);
    item = ((await call('list_pending_replies', {})).data.replies || []).find((r) => r.chatId === jid2);
  }
  assert.ok(item, `sugestão criada, logs:\n${logs.slice(-2000)}`);
  chat2.push({ messageid: 'Q2', chatid: jid2, fromMe: false, senderName: 'Cliente', text: 'já achei, valeu', messageTimestamp: Date.now() + 1000 });
  const a1 = await call('approve_reply', { id: item.id });
  assert.equal(a1.data.held, true);
  assert.equal(a1.data.pendingStill, true);
  assert.deepEqual(a1.data.newMessages.map((m) => m.text), ['já achei, valeu']);
  assert.equal(texts().length, 5);
  assert.ok((await call('list_pending_replies', {})).data.replies.some((r) => r.id === item.id), 'continua pendente');
  const a2 = await call('approve_reply', { id: item.id, text: 'show, qualquer coisa me chama', force: true });
  assert.equal(a2.data.sent, true);
  assert.equal(calls.filter((c) => c.url === '/send/text' && c.body.number === jid2).at(-1).body.text, 'show, qualquer coisa me chama');

  // uazapi lenta: não trava, envia e avisa
  const t = Date.now();
  const slow = await call('send_message', { chat_id: 'SLOW@s.whatsapp.net', text: 'oi', instance: 'denis paraguay', check_new_since: 'X1' });
  assert.equal(slow.data.sent, true);
  assert.equal(slow.data.freshCheck.checked, false);
  assert.match(slow.data.freshCheck.reason, /enviado assim mesmo/);
  assert.ok(Date.now() - t < 2500, `não travou (${Date.now() - t} ms)`);
  // sem nada lido daquela conversa: envia e avisa que não havia referência
  const nr = await call('send_message', { chat_id: '595981999999', text: 'oi', instance: 'denis paraguay' });
  assert.equal(nr.data.sent, true);
  assert.match(nr.data.freshCheck.reason, /sem referência/);
  const st = (await call('monitor_status', {})).data.sendCheck;
  assert.ok(st.checks >= 8 && st.held >= 6 && st.skipped >= 1 && st.noReference >= 1 && typeof st.avgMs === 'number', JSON.stringify(st));
});

test('esperar a resposta: acorda pelo webhook, espera a pessoa terminar, para se Denis responder e continua de olho', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const jid = '595981444444@s.whatsapp.net';
  const chat = (freshChats[jid] = []);
  const t0 = Date.now() - 60_000;
  chat.push({ messageid: 'W1', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'tem o 15 pro?', messageTimestamp: t0 });
  const read = await call('read_messages', { chat_id: jid, instance: 'denis paraguay', transcribe_audio: false, read_images: false, read_documents: false });
  assert.equal(read.data.latestId, 'W1');
  const sent = await call('send_message', { chat_id: jid, text: 'tenho sim, qual cor?', instance: 'denis paraguay' });
  assert.equal(sent.data.sent, true);
  chat.push({ messageid: 'NEW1', chatid: jid, fromMe: true, wasSentByApi: true, text: 'tenho sim, qual cor?', messageTimestamp: Date.now() });

  // a pessoa manda duas mensagens seguidas: a espera só volta depois de quiet_seconds sem nada novo
  const started = Date.now();
  const waiting = call('wait_for_reply', { chat_id: jid, instance: 'denis paraguay', quiet_seconds: 3, timeout_seconds: 30 });
  await sleep(600);
  const w2 = { messageid: 'W2', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'preto', messageTimestamp: Date.now() };
  chat.push(w2);
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid, w2));
  await sleep(1500);
  const w3 = { messageid: 'W3', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'e quanto fica?', messageTimestamp: Date.now() };
  chat.push(w3);
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid, w3));
  const res = await waiting;
  const took = Date.now() - started;
  assert.equal(res.error, null, res.error);
  assert.equal(res.data.replied, true);
  assert.deepEqual(res.data.newMessages.map((m) => m.text), ['preto', 'e quanto fica?']);
  assert.equal(res.data.latestId, 'W3');
  assert.ok(took >= 2100 + 3000 && took < 2100 + 3000 + 2000, `respondeu ~3 s depois da última (${took} ms)`);
  // o que a espera trouxe conta como lido: o envio seguinte sai sem segurar
  const s2 = await call('send_message', { chat_id: jid, text: 'R$ 5.000', instance: 'denis paraguay', reply_to_message_id: 'W3' });
  assert.equal(s2.data.sent, true);
  assert.equal(s2.data.freshCheck.since, 'W3');

  // se a resposta chegou antes de chamar a espera, volta logo depois da pausa
  const w4 = { messageid: 'W4', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'fechado', messageTimestamp: Date.now() + 10 };
  chat.push(w4);
  const quick = await call('wait_for_reply', { chat_id: jid, instance: 'denis paraguay', quiet_seconds: 3, timeout_seconds: 20 });
  assert.deepEqual(quick.data.newMessages.map((m) => m.text), ['fechado']);
  assert.ok(quick.data.waitedSeconds <= 4, `waited ${quick.data.waitedSeconds}`);

  // Denis responde pelo celular no meio da espera: para e avisa
  const waiting2 = call('wait_for_reply', { chat_id: jid, instance: 'denis paraguay', quiet_seconds: 10, timeout_seconds: 30 });
  await sleep(500);
  const w5 = { messageid: 'W5', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'manda o pix', messageTimestamp: Date.now() };
  chat.push(w5);
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid, w5));
  await sleep(300);
  const w6 = { messageid: 'W6', chatid: jid, fromMe: true, text: 'te mando já', messageTimestamp: Date.now() };
  chat.push(w6);
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid, w6));
  const r2 = await waiting2;
  assert.equal(r2.data.youReplied.text, 'te mando já');
  assert.deepEqual(r2.data.newMessages.map((m) => m.text), ['manda o pix']);
  assert.ok(r2.data.waitedSeconds < 5);

  // ninguém responde: volta replied:false e o servidor continua de olho (conversa fora do escopo do monitoramento)
  const jid2 = '5562900001111@s.whatsapp.net';
  const chat2 = (freshChats[jid2] = []);
  chat2.push({ messageid: 'V1', chatid: jid2, fromMe: true, text: 'te mandei o link', messageTimestamp: Date.now() - 5000 });
  const none = await call('wait_for_reply', { chat_id: jid2, instance: 'denis vindi', quiet_seconds: 3, timeout_seconds: 5, keep_watching_minutes: 10 });
  assert.equal(none.data.replied, false);
  assert.equal(none.data.timedOut, true);
  assert.equal(none.data.keepWatching.active, true);
  assert.ok((await call('monitor_status', {})).data.watching.some((w) => w.chat === jid2));
  const v2 = { messageid: 'V2', chatid: jid2, fromMe: false, senderName: 'Cliente', text: 'vi agora, pode ser amanhã?', messageTimestamp: Date.now() };
  chat2.push(v2);
  await hook(WEBHOOK_SECRET, event('denis vindi', jid2, v2));
  let item;
  for (let i = 0; i < 80 && !item; i++) {
    await sleep(100);
    item = ((await call('list_pending_replies', {})).data.replies || []).find((r) => r.chatId === jid2);
  }
  assert.ok(item, `sugestão criada pela vigia, logs:\n${logs.slice(-1500)}`);
  // sem vigia, a mesma conversa fora do escopo não gera sugestão
  const jid3 = '5562900002222@s.whatsapp.net';
  freshChats[jid3] = [];
  await hook(WEBHOOK_SECRET, event('denis vindi', jid3, { text: 'oi' }));
  await sleep(1500);
  assert.ok(!((await call('list_pending_replies', {})).data.replies || []).some((r) => r.chatId === jid3));
  const st = (await call('monitor_status', {})).data.waitForReply;
  assert.ok(st.waits >= 4 && st.replied >= 3 && st.timedOut >= 1 && st.wakeups >= 2 && st.active === 0, JSON.stringify(st));
});

test('envio garantido: repete falha passageira, não duplica, avisa quando não sai e nunca volta erro vazio', async () => {
  const token = await oauthLogin();
  const call = async (name, args) => {
    const r = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: r.isError ? r.content[0].text : null, data: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  const sends = (n) => calls.filter((c) => c.url === '/send/text' && c.body.number === n).length;
  const send = (n, text, extra = {}) => call('send_message', { chat_id: n, text, instance: 'denis paraguay', ...extra });
  const j = (n) => `5959820000${n}@s.whatsapp.net`;

  // erro 500 e número desconectado passam; a mensagem sai na mesma chamada
  sendPlan[j(1)] = [{ status: 500, empty: true }, { status: 503 }, { send: 'G1' }];
  freshChats[j(1)] = [];
  const a = await send(j(1), 'fechado, 21:30');
  assert.equal(a.data.sent, true, JSON.stringify(a));
  assert.equal(a.data.id, 'G1');
  assert.equal(sends(j(1)), 3);

  // saiu, mas a resposta se perdeu com erro 500: acha na conversa e não manda de novo
  sendPlan[j(2)] = [{ status: 500, send: 'G2' }];
  const b = await send(j(2), 'já mandei a nota');
  assert.equal(b.data.sent, true);
  assert.equal(b.data.id, 'G2');
  assert.equal(sends(j(2)), 1);

  // a mesma chamada de novo (interrompida no cliente): não duplica; com repeat: true manda
  const b2 = await send(j(2), 'já mandei a nota');
  assert.equal(b2.data.alreadySent, true);
  assert.equal(b2.data.id, 'G2');
  assert.equal(sends(j(2)), 1);
  assert.equal((await send(j(2), 'já mandei a nota', { repeat: true })).data.alreadySent, undefined);
  assert.equal(sends(j(2)), 2);

  // duas chamadas iguais ao mesmo tempo: uma mensagem só
  freshChats[j(3)] = [];
  const both = await Promise.all([send(j(3), 'oi, tudo certo?'), send(j(3), 'oi, tudo certo?')]);
  assert.ok(both.every((r) => r.data.sent));
  assert.equal(sends(j(3)), 1);

  // cliente desiste no meio: o servidor termina, e repetir devolve o que saiu
  freshChats[j(4)] = [];
  sendPlan[j(4)] = [{ status: 500 }, { send: 'G4' }];
  const ctl = new AbortController();
  const cut = fetch(`${BASE}/mcp`, {
    method: 'POST',
    signal: ctl.signal,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: 'send_message', arguments: { chat_id: j(4), text: 'chego às 10', instance: 'denis paraguay' } } }),
  }).catch((e) => e);
  for (let i = 0; i < 50 && !sends(j(4)); i++) await sleep(20);
  ctl.abort();
  assert.equal((await cut).name, 'AbortError');
  await sleep(600);
  assert.equal(sends(j(4)), 2);
  assert.match(logs, /desconectou antes da resposta \(send_message\)/);
  assert.equal((await send(j(4), 'chego às 10')).data.alreadySent, true);
  assert.equal(sends(j(4)), 2);

  // não sai de jeito nenhum: erro com motivo, notSent e alerta; aprovar de novo depois funciona e encerra o alerta
  freshChats[j(5)] = [];
  sendPlan[j(5)] = Array.from({ length: 4 }, () => ({ status: 500 }));
  const f = await send(j(5), 'segue o valor');
  assert.match(f.error, /NÃO saiu.*HTTP 500: falha simulada.*Tentei 4 vez/);
  assert.equal(sends(j(5)), 4);
  assert.ok((await call('list_pending_replies', {})).data.notSent.some((x) => x.chatId === j(5) && x.state === 'failed' && /HTTP 500/.test(x.error)));
  const alertOf = async () => (await call('list_alerts', {})).data.alerts.find((x) => x.kinds?.includes('envio_falhou') && x.chat === j(5));
  assert.match((await alertOf()).message, /segue o valor/);
  assert.equal((await send(j(5), 'segue o valor')).data.sent, true);
  assert.equal(await alertOf(), undefined);

  // erro definitivo (número inválido): não insiste
  sendPlan[j(6)] = [{ status: 400 }];
  assert.match((await send(j(6), 'x')).error, /HTTP 400: falha simulada/);
  assert.equal(sends(j(6)), 1);

  // a pessoa escreveu entre as tentativas: não manda por cima
  freshChats[j(7)] = [{ messageid: 'P7', chatid: j(7), fromMe: false, text: 'já resolvi', messageTimestamp: Date.now() + 60_000 }];
  sendPlan[j(7)] = [{ status: 500 }];
  assert.match((await send(j(7), 'vou ver')).error, /Chegou mensagem nova/);
  assert.equal(sends(j(7)), 1);

  // o WhatsApp recusou depois de aceito: vira alerta
  freshChats[j(8)] = [];
  sendPlan[j(8)] = [{ send: 'G8', waStatus: 'Failed' }];
  assert.equal((await send(j(8), 'bom dia')).data.sent, true);
  await sleep(700);
  assert.ok((await call('list_alerts', {})).data.alerts.some((x) => x.chat === j(8) && /recusou/.test(x.reason)));

  // approve_reply: falhou, continua podendo ser aprovada
  const jid = j(9);
  const q = { messageid: 'QG', chatid: jid, fromMe: false, senderName: 'Cliente', text: 'fecha às 21:30?', messageTimestamp: Date.now() };
  freshChats[jid] = [q];
  await hook(WEBHOOK_SECRET, event('denis paraguay', jid, q));
  let item;
  for (let i = 0; i < 50 && !item; i++) {
    await sleep(100);
    item = ((await call('list_pending_replies', {})).data.replies || []).find((r) => r.chatId === jid);
  }
  sendPlan[jid] = Array.from({ length: 4 }, () => ({ status: 502 }));
  const text = 'Pode ser 21:30 então, fechado 👍\nFazemos por WhatsApp msm';
  assert.match((await call('approve_reply', { id: item.id, text })).error, /NÃO saiu.*HTTP 502/);
  assert.ok((await call('list_pending_replies', { status: 'failed' })).data.replies.some((r) => r.id === item.id));
  const okNow = await call('approve_reply', { id: item.id, text });
  assert.equal(okNow.data.sent, true, JSON.stringify(okNow));
  assert.equal((await call('approve_reply', { id: item.id, text })).data.alreadySent, true);
  assert.equal(sends(jid), 5);
  assert.equal(calls.filter((c) => c.url === '/send/text' && c.body.number === jid).at(-1).body.text, text);

  const st = (await call('monitor_status', {})).data.outbox;
  assert.ok(st.sinceStart.duplicatesAvoided >= 3 && st.sinceStart.recovered >= 1, JSON.stringify(st));
  assert.match(logs, /\[tool\] send_message: ok em \d+ ms/);
  assert.ok(!/\[tool\][^\n]*segue o valor/.test(logs), 'o log das chamadas não leva o texto');
});
