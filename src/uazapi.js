// Cliente HTTP mínimo para a API uazapiGO (v2). Autenticação via header "token".
import { sleep, isNetworkError, isTimeout, neverReachedServer, describeNetError, fetchRetry } from './net.js';

export class UazapiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Chamadas que só leem: podem ser repetidas com segurança em 429/5xx.
// Envios nunca se repetem, porque um envio com timeout pode já ter saído.
const READ_PATHS = new Set([
  '/group/list', '/group/info', '/message/find', '/chat/find', '/chat/details', '/chat/check',
  '/message/status', '/message/download', '/instance/status', '/labels', '/webhook',
]);
// Escritas que podem ser repetidas sem efeito duplicado (o resultado é o mesmo).
const IDEMPOTENT_WRITES = new Set([
  '/message/react', '/message/markread', '/message/edit', '/message/pin',
  '/chat/read', '/chat/pin', '/chat/archive', '/chat/mute',
]);
// Envios de texto: numa falha de rede no meio do caminho, confere na conversa se a mensagem
// já saiu antes de tentar de novo (nunca manda duas vezes).
const VERIFY_SEND_PATHS = new Set(['/send/text']);
const MIN_GAP_MS = Number(process.env.UAZAPI_MIN_GAP_MS || 150);
const NET_RETRIES = Number(process.env.UAZAPI_NET_RETRIES || 3);

export function createUazapiClient({ baseUrl, token, timeoutMs = 30_000, minGapMs = MIN_GAP_MS, retryBaseMs = 500, verifyWaitsMs = [1500, 3000] }) {
  // Fila por token: no mínimo minGapMs entre chamadas (a uazapi aceita ~10 por segundo).
  let last = Promise.resolve();
  let lastAt = 0;
  function slot() {
    const turn = last.then(async () => {
      const wait = lastAt + minGapMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
    });
    last = turn.catch(() => {});
    return turn;
  }

  async function request(method, path, opts = {}) {
    const isRead = method === 'GET' || (READ_PATHS.has(path) && path !== '/webhook');
    const canRetryHttp = method === 'GET' || READ_PATHS.has(path);
    const canRetryNet = isRead || IDEMPOTENT_WRITES.has(path);
    // Chamada com prazo curto (ex.: conferência antes de enviar): no máximo 1 repetição e sem repetir timeout.
    const budgeted = opts.timeoutMs && opts.timeoutMs < 10_000;
    const maxNet = budgeted ? 1 : NET_RETRIES;
    const startedAt = Date.now();
    let verified = false;
    for (let attempt = 0; ; attempt++) {
      await slot();
      try {
        return await once(method, path, opts);
      } catch (err) {
        if (err instanceof UazapiError && !err.network) {
          const status = err.status;
          // 503 = número desconectado: repetir não ajuda.
          const retryable = canRetryHttp && attempt < 3 && (status === 429 || (status >= 500 && status !== 503));
          if (!retryable) throw err;
          const after = Number(err.retryAfter);
          await sleep(after > 0 ? Math.min(after * 1000, 10_000) : retryBaseMs * 2 ** attempt);
          continue;
        }
        if (!err.network) throw err;
        const timedOut = isTimeout(err.cause);
        let retry = false;
        if (attempt < maxNet) {
          if (neverReachedServer(err.cause)) retry = true; // não chegou à uazapi: seguro até para envio
          else if (canRetryNet) retry = !(timedOut && (budgeted || attempt >= 1));
          else if (VERIFY_SEND_PATHS.has(path) && !verified && verifySent) {
            // Pode ter saído: confere na conversa antes de mandar de novo.
            verified = true;
            const found = await verifySent(opts.body, startedAt).catch(() => undefined);
            if (found === undefined) {
              err.message += ' Não deu para conferir se a mensagem saiu: veja a conversa (read_messages) antes de mandar de novo.';
              throw err;
            }
            if (found) {
              console.warn(`[rede] uazapi ${method} ${path}: ${describeNetError(err.cause)}; a mensagem já tinha saído (${found.messageid || found.id}), não reenviada`);
              return { ...found, recoveredAfterNetworkError: true };
            }
            retry = true;
          }
        }
        if (!retry) {
          if (!canRetryNet && !neverReachedServer(err.cause) && method !== 'GET') {
            err.message += ' A ação pode ter sido feita mesmo assim: confira antes de repetir.';
          }
          throw err;
        }
        console.warn(`[rede] uazapi ${method} ${path}: ${describeNetError(err.cause)}; tentando de novo (${attempt + 1}/${maxNet})`);
        await sleep(retryBaseMs * 2 ** attempt);
      }
    }
  }

  // Depois de uma falha de rede num envio de texto: procura nas últimas mensagens da conversa uma
  // enviada por este número com o mesmo texto desde o início da tentativa.
  // Devolve a mensagem (já saiu), null (não saiu) ou lança erro (não deu para conferir).
  async function verifySentText(body, startedAt) {
    const number = String(body?.number || '');
    const text = String(body?.text || '').trim();
    if (!number || !text) throw new Error('sem destino/texto');
    const chatid = number.includes('@') ? number : `${number.replace(/\D/g, '')}@s.whatsapp.net`;
    const since = startedAt - 5_000;
    for (const wait of verifyWaitsMs) {
      await sleep(wait);
      await slot();
      const r = await once('POST', '/message/find', { body: { chatid, limit: 20, offset: 0 }, timeoutMs: 10_000 });
      const hit = (r?.messages || []).find((m) => {
        if (!m?.fromMe) return false;
        const t = Number(m.messageTimestamp) || 0;
        const ms = t && t < 1e12 ? t * 1000 : t;
        return (!ms || ms >= since) && String(m.text ?? m.content?.text ?? '').trim() === text;
      });
      if (hit) return hit;
    }
    return null;
  }
  const verifySent = verifySentText;

  async function once(method, path, { body, query, timeoutMs: perCall } = {}) {
    const url = new URL(baseUrl + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    const limit = perCall || timeoutMs;
    let res, text;
    try {
      res = await fetch(url, {
        method,
        headers: {
          token,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(limit),
      });
      text = await res.text();
    } catch (err) {
      // Falha de rede (conexão caiu, DNS, timeout): vira erro claro com o motivo real.
      if (!isNetworkError(err)) throw err;
      const e = new UazapiError(`uazapi ${method} ${path}: falha de rede (${describeNetError(err, limit)})`, 0, null);
      e.network = true;
      e.cause = err;
      throw e;
    }
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const detail = (data && typeof data === 'object' && (data.error || data.message)) || (typeof data === 'string' ? data.slice(0, 300) : '');
      const hint = res.status === 503 ? ' (o número provavelmente está desconectado do WhatsApp: reconecte pelo QR code no painel da uazapi; veja whatsapp_status)' : '';
      const e = new UazapiError(`uazapi ${method} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}${hint}`, res.status, data);
      e.retryAfter = res.headers.get('retry-after');
      throw e;
    }
    return data;
  }

  return {
    // Chamada genérica (usada pela gestão de instâncias: connect, disconnect, delete).
    request,
    status: () => request('GET', '/instance/status'),

    // Lista paginada (recomendada). Se a versão do servidor não tiver o POST, usa o GET legado.
    async listGroups({ search, limit = 50, offset = 0, force = false } = {}) {
      try {
        return await request('POST', '/group/list', { body: { search, limit, offset, force, noParticipants: true } });
      } catch (err) {
        if (!(err instanceof UazapiError) || ![404, 405].includes(err.status)) throw err;
        const legacy = await request('GET', '/group/list', { query: { force, noparticipants: true } });
        let groups = Array.isArray(legacy) ? legacy : legacy?.groups || [];
        if (search) {
          const q = search.toLowerCase();
          groups = groups.filter((g) => `${g.Name || ''} ${g.Topic || ''} ${g.JID || ''}`.toLowerCase().includes(q));
        }
        const page = groups.slice(offset, offset + limit);
        return {
          groups: page,
          pagination: { totalRecords: groups.length, limit, offset, hasMore: offset + limit < groups.length, nextOffset: offset + limit },
        };
      }
    },

    groupInfo: (groupjid, { force = false } = {}) => request('POST', '/group/info', { body: { groupjid, force } }),

    findMessages: ({ chatid, id, messageType, limit = 50, offset = 0, timeoutMs }) =>
      request('POST', '/message/find', { body: { chatid, id, messageType, limit, offset }, timeoutMs }),

    findChats: (filters) => request('POST', '/chat/find', { body: filters }),

    sendText: (payload) => request('POST', '/send/text', { body: payload }),

    react: ({ number, id, text }) => request('POST', '/message/react', { body: { number, id, text } }),

    markRead: (ids) => request('POST', '/message/markread', { body: { id: ids } }),

    // Edição e exclusão (para todos) de mensagens enviadas por este número.
    editMessage: ({ id, text }) => request('POST', '/message/edit', { body: { id, text } }),
    deleteMessage: ({ id }) => request('POST', '/message/delete', { body: { id } }),

    // Mídia por URL pública (ou base64): type = image | video | audio | ptt | document | sticker.
    sendMedia: (payload) => request('POST', '/send/media', { body: payload, timeoutMs: 90_000 }),
    sendLocation: (payload) => request('POST', '/send/location', { body: payload }),
    sendContact: (payload) => request('POST', '/send/contact', { body: payload }),

    // Conversas.
    chatDetails: (number) => request('POST', '/chat/details', { body: { number, preview: false } }),
    checkNumbers: (numbers) => request('POST', '/chat/check', { body: { numbers } }),
    readChat: (number, read = true) => request('POST', '/chat/read', { body: { number, read } }),
    pinChat: (number, pin) => request('POST', '/chat/pin', { body: { number, pin } }),
    archiveChat: (number, archive) => request('POST', '/chat/archive', { body: { number, archive } }),
    muteChat: (number, hours) => request('POST', '/chat/mute', { body: { number, muteEndTime: hours } }),
    labels: () => request('GET', '/labels'),

    // Menu interativo: type = button | list | poll. choices segue o formato da uazapi
    // (botão/lista: "texto|id"; seção de lista: "[Seção]"; enquete: só o texto da opção).
    sendMenu: (payload) => request('POST', '/send/menu', { body: payload }),
    // Fixar ou desafixar uma mensagem (duration em dias: 1, 7 ou 30).
    pinMessage: ({ id, pin, duration }) => request('POST', '/message/pin', { body: { id, pin, ...(pin ? { duration } : {}) } }),
    // Confirmações de entrega e leitura de uma mensagem enviada.
    messageStatus: ({ id, limit = 50 }) => request('POST', '/message/status', { body: { id, limit } }),
    // Cria um grupo (o próprio número entra como dono). Nunca se repete: um timeout pode já ter criado.
    createGroup: ({ name, participants }) => request('POST', '/group/create', { body: { name, participants }, timeoutMs: 60_000 }),
    // Participantes de grupo: add | remove | promote | demote | approve | reject.
    updateParticipants: ({ groupjid, action, participants }) =>
      request('POST', '/group/updateParticipants', { body: { groupjid, action, participants } }),
    // Salva um contato na agenda do número (o campo muda entre versões: manda os dois).
    addContact: ({ number, name }) => request('POST', '/contact/add', { body: { number, phone: number, name } }),

    // Ligações: toca o telefone do contato (com fileUrl, toca o áudio quando atendem). Nunca se repete.
    makeCall: (payload) => request('POST', '/call/make', { body: payload, timeoutMs: 60_000 }),
    rejectCall: (payload) => request('POST', '/call/reject', { body: payload || {} }),

    getWebhooks: () => request('GET', '/webhook'),
    addWebhook: (cfg) => request('POST', '/webhook', { body: { action: 'add', ...cfg } }),
    updateWebhook: (cfg) => request('POST', '/webhook', { body: { action: 'update', ...cfg } }),

    // Pede ao celular mensagens mais antigas do chat (antes da âncora). Com sync, já devolve o lote.
    historySync: (body) => {
      const { requestId, sync, ...rest } = body || {};
      return request('POST', '/message/history-sync', { body: { count: 100, ...rest, sync: true, timeoutMs: 25000 }, timeoutMs: 45000 });
    },
    download: ({ id, transcribe = false, generate_mp3 }) =>
      request('POST', '/message/download', {
        body: { id, return_link: true, return_base64: false, transcribe, ...(generate_mp3 === undefined ? {} : { generate_mp3 }) },
      }),
  };
}

const normName = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// Resolve uma instância pelo nome (exato ou parcial) dentro de uma lista. Se só houver uma, ela é o padrão.
export function pickInstance(list, name, emptyMessage = 'Nenhuma instância da uazapi disponível.') {
  if (!list.length) throw new Error(emptyMessage);
  if (!name) {
    if (list.length === 1) return list[0];
    throw new Error(`Informe o parâmetro "instance". Instâncias disponíveis: ${list.map((i) => i.name).join(', ')}`);
  }
  const q = normName(name);
  const exact = list.find((i) => normName(i.name) === q || normName(i.profileName) === q);
  if (exact) return exact;
  const partial = list.filter((i) => normName(i.name).includes(q) || normName(i.profileName).includes(q));
  if (partial.length === 1) return partial[0];
  throw new Error(`Instância "${name}" ${partial.length ? 'ambígua' : 'não encontrada'}. Disponíveis: ${list.map((i) => i.name).join(', ')}`);
}

// Registro de instâncias. Com admin token, lista as instâncias do servidor
// (GET /instance/all) e cria um cliente para cada uma usando o token dela.
// O admin token só é usado para essa listagem e nunca sai do servidor.
// Com admin token, TODAS as instâncias do servidor entram no registro (o dono/master vê todas; convidados são
// filtrados em scope.js). UAZAPI_INSTANCES passa a dizer só quais são os números principais ("core"), onde rodam as
// rotinas de fundo (webhook de ligações, aprender estilo). extraAllowed(name) também marca como principal
// (ex.: números de convidados).
export function createInstanceRegistry({ baseUrl, adminToken, instanceToken, allowedNames = [], extraAllowed = null, cacheMs = 60_000 }) {
  const allowed = allowedNames.map((n) => n.toLowerCase());
  let cache = null;
  let cacheAt = 0;

  async function load() {
    const list = [];
    if (adminToken) {
      const res = await fetchRetry(
        `${baseUrl}/instance/all`,
        { headers: { admintoken: adminToken, Accept: 'application/json' }, signal: AbortSignal.timeout(30_000) },
        { label: 'uazapi GET /instance/all' },
      );
      const text = await res.text();
      if (!res.ok) throw new UazapiError(`uazapi GET /instance/all -> HTTP ${res.status}: ${text.slice(0, 200)}`, res.status, text);
      const data = JSON.parse(text);
      const items = Array.isArray(data) ? data : data?.instances || [];
      for (const inst of items) {
        if (!inst?.token) continue;
        const core = !allowed.length || allowed.includes(String(inst.name || '').toLowerCase()) || Boolean(extraAllowed && extraAllowed(inst.name));
        list.push({
          core,
          name: inst.name || inst.id,
          profileName: inst.profileName,
          status: inst.status,
          number: inst.owner && /^\d+$/.test(String(inst.owner)) ? String(inst.owner) : undefined,
          token: inst.token, // uso interno (validar webhooks); nunca é devolvido pelas ferramentas
          client: createUazapiClient({ baseUrl, token: inst.token }),
        });
      }
    }
    if (instanceToken && !list.length) {
      const client = createUazapiClient({ baseUrl, token: instanceToken });
      let name = 'principal';
      let status;
      try {
        const s = await client.status();
        name = s?.instance?.name || name;
        status = s?.instance?.status;
      } catch {
        /* status consultado de novo nas ferramentas */
      }
      list.push({ name, status, token: instanceToken, client });
    }
    return list;
  }

  async function all({ refresh = false } = {}) {
    if (!cache || refresh || Date.now() - cacheAt > cacheMs) {
      try {
        cache = await load();
        cacheAt = Date.now();
      } catch (err) {
        // Rede instável: segue com a lista anterior (os tokens não mudam) em vez de falhar a ferramenta.
        if (!cache || refresh) throw err;
        console.warn(`[rede] não deu para atualizar a lista de instâncias (${err.message}); usando a anterior`);
      }
    }
    return cache;
  }

  async function get(name) {
    return pickInstance(await all(), name);
  }

  // Lista de instâncias a consultar: a pedida, ou todas.
  async function select(name) {
    return name ? [await get(name)] : all();
  }

  async function byToken(token) {
    if (!token) return null;
    return (await all()).find((i) => i.token === token) || null;
  }

  // Só os números principais (UAZAPI_INSTANCES + convidados), para rotinas de fundo.
  async function core(opts) {
    return (await all(opts)).filter((i) => i.core !== false);
  }

  return { all, core, get, select, byToken };
}
