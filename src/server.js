import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { loadConfig } from './config.js';
import { createOAuth } from './oauth.js';
import { createInstanceRegistry } from './uazapi.js';
import { createMcpServer, sendMediaVia, notifyChatMessage, markSent } from './tools.js';
import { createOutbox } from './outbox.js';
import { skillFromEnv } from './skill.js';
import { createStore } from './store.js';
import { createSuggester } from './ai.js';
import { createMonitor } from './monitor.js';
import { createTranscriber } from './transcribe.js';
import { createVision } from './vision.js';
import { createKnowledge, createAlerts } from './knowledge.js';
import { createStyles } from './style.js';
import { createRelay } from './relay.js';
import { createAudioUpload } from './audio-upload.js';
import { createFileUpload } from './file-upload.js';
import { createCreditsChecker } from './credits.js';
import { createInstanceAdmin } from './instances.js';
import { createCalls } from './calls.js';
import { createNudges } from './nudge.js';
import { toChatId } from './tools.js';
import { createUsers, createInviteRouter } from './users.js';
import { scopedRegistry, scopedStore, scopedAlerts, scopedKnowledge, scopedStyles, scopedCalls, scopedNudges, scopedMonitor, scopedOutbox } from './scope.js';
import { registerAccountTools, connectMemberWhatsApp } from './account-tools.js';

const config = loadConfig();
// Convidados (multiusuário): cada um só vê os números dele. O dono entra com LOGIN_PASSWORD, como antes.
const users = createUsers({ dataDir: config.dataDir, publicUrl: config.publicUrl });
const registry = createInstanceRegistry({
  baseUrl: config.uazapiUrl,
  adminToken: config.uazapiAdminToken,
  instanceToken: config.uazapiToken,
  allowedNames: config.uazapiInstances,
  extraAllowed: (name) => users.isMemberInstance(name),
});
users.onChange(() => registry.all({ refresh: true }).catch(() => {}));
const { router: oauthRouter, requireBearer } = createOAuth(config, users);
const store = createStore(config.dataDir);
const suggest = createSuggester({
  apiKey: config.openrouterApiKey,
  model: config.aiModel,
  baseUrl: config.openrouterBaseUrl,
  extraInstructions: config.aiInstructions,
});
const transcriber = config.transcribeEnabled
  ? createTranscriber({ apiKey: config.openrouterApiKey, baseUrl: config.openrouterBaseUrl, model: config.transcribeModel, dataDir: config.dataDir })
  : null;
const vision = config.readImages
  ? createVision({ apiKey: config.openrouterApiKey, baseUrl: config.openrouterBaseUrl, model: config.visionModel, dataDir: config.dataDir })
  : null;
const knowledge = createKnowledge(config.dataDir);
knowledge.loadFromEnv();
knowledge.setOwnerResolver((instance) => users.ownerOf(instance)?.id || 'owner');
const alerts = createAlerts(config.dataDir);
const relay = createRelay({
  spec: config.relayRules,
  senders: config.relaySenders,
  registry,
  alerts,
  hhmm: (t) => {
    const n = Number(t || 0);
    return new Date(n < 1e12 ? n * 1000 : n).toLocaleTimeString('pt-BR', { timeZone: process.env.TIMEZONE || 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  },
});
const styles = createStyles({
  dataDir: config.dataDir,
  apiKey: config.openrouterApiKey,
  baseUrl: config.openrouterBaseUrl,
  resolveModel: suggest ? suggest.resolveModel : null,
});
const audioUpload = createAudioUpload({ config, transcriber });
const fileUpload = config.allowSend ? createFileUpload({ config, registry, sendToWhatsApp: sendMediaVia }) : null;
const credits = createCreditsChecker({
  managementKey: config.openrouterManagementKey,
  apiKey: config.openrouterApiKey,
  baseUrl: config.openrouterBaseUrl,
});
// Textos aprovados: o servidor garante a entrega (repete sem duplicar, retoma após reinício, alerta se desistir).
const testSteps = process.env.OUTBOX_TEST_STEPS_MS; // só para os testes
const outbox = createOutbox({
  dataDir: config.dataDir,
  registry,
  store,
  alerts,
  onSent: markSent,
  ...(testSteps ? { retryStepsMs: testSteps.split(',').map(Number), confirmMs: 300 } : {}),
});
const skill = skillFromEnv();
const instanceAdmin = createInstanceAdmin({ config, registry, alerts, users });
// Aviso opcional por WhatsApp quando uma instância cai (INSTANCE_ALERT_NOTIFY="instância|número").
instanceAdmin.setNotifier(async ({ instance, number }, text) => {
  const inst = await registry.get(instance);
  await inst.client.sendText({ number: toChatId(number), text, linkPreview: false });
});
const calls = createCalls({ config, registry, dataDir: config.dataDir });
const nudges = createNudges({
  dataDir: config.dataDir,
  registry,
  calls,
  timing: process.env.NUDGE_TEST_FAST === 'true' ? { answerGraceMs: 1500, pollMs: 100, intervalScale: 0.01 } : {},
});
const monitor = createMonitor({ config, registry, store, suggest, transcriber, vision, knowledge, alerts, relay, styles, onMessage: notifyChatMessage });
// Aprende o jeito de escrever de cada número 1 min depois de subir (só onde ainda não há perfil recente).
if (process.env.STYLE_AUTO_LEARN !== 'false' && suggest) setTimeout(() => styles.autoLearn(registry).catch(() => {}), 60_000).unref();

const app = express();
app.set('trust proxy', 1); // Railway fica atrás de um proxy HTTPS
app.disable('x-powered-by');

// CORS (clientes MCP baseados em navegador)
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/', (_req, res) => {
  res.type('text/plain').send('WhatsApp (uazapi) MCP server. Endpoint MCP: /mcp');
});
app.get('/health', (_req, res) => res.json({ ok: true }));

app.use(monitor.router);
app.use(audioUpload.router);
app.use(instanceAdmin.router);
app.use(calls.router);
if (fileUpload) app.use(fileUpload.router);
app.use(
  createInviteRouter({
    users,
    publicUrl: config.publicUrl,
    // Ao aceitar o convite, já cria o número do convidado e manda para a página do QR Code.
    onAccepted: async ({ user }) => connectMemberWhatsApp({ users, instanceAdmin, registry, userId: user.id, linkMinutes: 120 }),
  }),
);
app.use(oauthRouter);

// Endpoint MCP (Streamable HTTP, modo sem sessão: um servidor por requisição).
app.post('/mcp', requireBearer, express.json({ limit: '30mb' }), async (req, res) => {
  const scope = users.scopeFor(req.auth?.uid);
  if (!scope.isOwner && !scope.user) return res.status(401).json({ error: 'unauthorized', error_description: 'Conta não encontrada' });
  const reg = scopedRegistry(registry, scope);
  const server = createMcpServer({
    registry: reg,
    allowSend: config.allowSend,
    store: scopedStore(store, scope),
    monitor: scopedMonitor(monitor, scope),
    transcriber,
    vision,
    knowledge: scopedKnowledge(knowledge, scope, reg),
    alerts: scopedAlerts(alerts, scope),
    styles: scopedStyles(styles, scope),
    audioUpload,
    fileUpload,
    // Saldo do OpenRouter e gestão do servidor uazapi: só o dono.
    credits: scope.isOwner ? credits : null,
    instanceAdmin: scope.isOwner ? instanceAdmin : null,
    calls: scopedCalls(calls, scope),
    nudges: scopedNudges(nudges, scope),
    outbox: scopedOutbox(outbox, scope),
    skill,
  });
  registerAccountTools(server, { scope, users, instanceAdmin, registry: reg });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    if (!res.writableFinished) console.warn(`[mcp] o cliente desconectou antes da resposta (${req.body?.params?.name || req.body?.method || '?'}); o que já começou continua`);
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] erro:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Erro interno' }, id: null });
    }
  }
});

const methodNotAllowed = (_req, res) =>
  res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
app.get('/mcp', requireBearer, methodNotAllowed);
app.delete('/mcp', requireBearer, methodNotAllowed);

app.listen(config.port, () => {
  console.log(`[server] ouvindo na porta ${config.port}`);
  console.log(`[server] URL pública: ${config.publicUrl || '(derivada da requisição)'}`);
  console.log(`[server] uazapi: ${config.uazapiUrl} | envio ${config.allowSend ? 'habilitado' : 'DESABILITADO'}`);
  // Checagem na inicialização (não interrompe o servidor se falhar). Nunca loga tokens.
  registry
    .all({ refresh: true })
    .then((list) => {
      console.log(`[uazapi] ${list.length} instância(s) disponível(is):`);
      for (const i of list) console.log(`[uazapi]  - "${i.name}" (${i.profileName || 'sem nome de perfil'}) status=${i.status || '?'}`);
    })
    .catch((err) => console.error(`[uazapi] falha ao listar instâncias: ${err.message}`))
    .then(() => monitor.ensureWebhooks())
    .then(() => calls.ensureWebhooks())
    .then(() => nudges.resume());
  outbox.resume();
  instanceAdmin.startWatch();
  // Saldo do OpenRouter no log da inicialização (só números, nunca a chave).
  credits()
    .then((c) => console.log(`[openrouter] saldo: US$ ${c.remaining} (créditos ${c.total_credits} - uso ${c.total_usage})${c.low ? ' — BAIXO' : ''}`))
    .catch((err) => console.warn(`[openrouter] saldo indisponível: ${err.message}`));
});
