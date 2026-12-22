import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isAudio } from './transcribe.js';
import { isImage, isPdf } from './vision.js';
import { describeCall } from './calls.js';
import { createMediaFiles, DEFAULT_CHUNK, MAX_CHUNK } from './media-file.js';
import { errorText } from './outbox.js';
import { skillAnswer } from './skill.js';

// Arquivo original das mídias (cache em memória compartilhado entre as sessões MCP).
const mediaFiles = createMediaFiles();

const TZ = process.env.TIMEZONE || 'America/Sao_Paulo';

function fmtTime(ms) {
  if (!ms) return undefined;
  const n = Number(ms);
  const date = new Date(n < 1e12 ? n * 1000 : n); // aceita segundos ou milissegundos
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString('sv-SE', { timeZone: TZ }).replace(' ', 'T') + ` (${TZ})`;
}

// Normaliza o identificador do chat para o formato JID aceito pela uazapi.
export function toChatId(input) {
  const raw = String(input || '').trim();
  if (raw.includes('@')) return raw;
  const digits = raw.replace(/\D/g, '');
  if (!digits) return raw;
  // IDs de grupo modernos começam com 120363 e têm 18+ dígitos; os antigos têm formato "numero-timestamp".
  if (/^\d+-\d+$/.test(raw) || (digits.startsWith('120363') && digits.length >= 18)) return `${digits.length === raw.length ? digits : raw}@g.us`;
  return `${digits}@s.whatsapp.net`;
}

function clean(obj) {
  if (Array.isArray(obj)) return obj.map(clean);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      out[k] = clean(v);
    }
    return out;
  }
  return obj;
}

function formatGroupSummary(g) {
  return clean({
    id: g.JID,
    name: g.Name,
    description: g.Topic ? String(g.Topic).slice(0, 300) : undefined,
    members: Array.isArray(g.Participants) ? g.Participants.length : undefined,
    isCommunity: g.IsParent || undefined,
    community: g.parent_community?.name,
    onlyAdminsCanSend: g.IsAnnounce || undefined,
    iAmAdmin: g.OwnerIsAdmin || undefined,
    canSend: g.OwnerCanSendMessage,
  });
}

function formatMember(p) {
  const phone = p.PhoneNumber ? String(p.PhoneNumber).split('@')[0] : undefined;
  return clean({
    id: p.JID,
    name: p.DisplayName,
    phone,
    lid: p.LID,
    role: p.IsSuperAdmin ? 'superadmin' : p.IsAdmin ? 'admin' : 'member',
  });
}

// Grupos sendo criados agora ("instância|nome"): uma chamada repetida no meio não cria outro.
const creatingGroups = new Set();

function messageText(m) {
  if (m.text) return m.text;
  const c = m.content;
  if (c && typeof c === 'object') return c.text || c.caption || c.conversation || c.Text || c.Caption || undefined;
  if (typeof c === 'string' && c.length < 2000 && !c.trim().startsWith('{')) return c;
  return undefined;
}

function callLabel(m) {
  let c = m.content;
  if (typeof c === 'string') {
    try {
      c = JSON.parse(c);
    } catch {
      c = {};
    }
  }
  const secs = Number(c?.duration ?? c?.Duration ?? 0);
  const dur = secs > 0 ? `, ${secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs} s`}` : '';
  return `${c?.isVideo ? 'chamada de vídeo' : 'ligação'} ${m.fromMe ? 'feita' : 'recebida'}${dur}`;
}

function formatMessage(m, transcription, imageDescription, documentContent) {
  const isCall = /call/i.test(String(m.messageType || ''));
  return clean({
    id: m.messageid || m.id,
    chat: m.chatid,
    time: fmtTime(m.messageTimestamp),
    from: m.fromMe ? 'eu' : m.senderName || m.sender,
    senderId: m.fromMe ? undefined : m.sender,
    type: m.messageType,
    text: isCall ? callLabel(m) : messageText(m),
    transcription: transcription || undefined,
    imageContent: imageDescription || undefined,
    documentContent: documentContent || undefined,
    fileName: m.content && typeof m.content === 'object' ? m.content.fileName || undefined : undefined,
    replyTo: m.quoted || undefined,
    reactionTo: m.reaction || undefined,
    edited: m.edited ? true : undefined,
    file: m.fileURL,
    status: m.fromMe ? m.status : undefined,
  });
}

function formatChat(c) {
  return clean({
    id: c.wa_chatid,
    name: c.wa_name || c.name || c.wa_contactName,
    isGroup: c.wa_isGroup,
    unread: c.wa_unreadCount || undefined,
    lastMessageTime: fmtTime(c.wa_lastMsgTimestamp),
    lastMessageType: c.wa_lastMessageType,
    lastMessageSender: c.wa_lastMessageSender,
    lastMessage: c.wa_lastMessageTextVote ? String(c.wa_lastMessageTextVote).slice(0, 200) : undefined,
    archived: c.wa_archived || undefined,
  });
}

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: `Erro: ${errorText(err)}` }] });

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      console.error('[tool] erro:', err?.message || err);
      return fail(err);
    }
  };
}

// Checagem de mensagem nova antes de enviar: o que o Claude já viu em cada conversa e estatísticas de velocidade.
// Fica no nível do módulo porque cada sessão MCP cria um servidor novo.
const CHECK_TIMEOUT_MS = Number(process.env.SEND_CHECK_TIMEOUT_MS || 3000);
const seenByChat = new Map(); // "instância|chat" -> { id, time }
const checkStats = { checks: 0, held: 0, skipped: 0, noReference: 0, totalMs: 0, lastMs: undefined, maxMs: 0, lastSkipReason: undefined };
function markSeen(instName, chatid, m) {
  if (!m) return;
  const id = m.messageid || m.id;
  const n = Number(m.messageTimestamp || 0);
  const time = n < 1e12 ? n * 1000 : n;
  const key = `${instName}|${chatid}`;
  const prev = seenByChat.get(key);
  if (prev && prev.time > time) return;
  seenByChat.set(key, { id, time });
  if (seenByChat.size > 2000) seenByChat.delete(seenByChat.keys().next().value);
}
export function sendCheckStats() {
  const { totalMs, ...rest } = checkStats;
  const timed = checkStats.checks - checkStats.skipped;
  return { ...rest, avgMs: timed > 0 ? Math.round(totalMs / timed) : undefined, timeoutMs: CHECK_TIMEOUT_MS, chatsWithReference: seenByChat.size };
}

// ---- Esperar a resposta (wait_for_reply) ----
// O webhook acorda quem está esperando numa conversa assim que chega mensagem nova; sem webhook, a espera consulta
// a uazapi a cada WAIT_POLL_MS. Fica no nível do módulo porque cada chamada MCP cria um servidor novo.
const WAIT_POLL_MS = Number(process.env.WAIT_POLL_MS || 2500);
const WAIT_MAX_SECONDS = Number(process.env.WAIT_MAX_SECONDS || 280);
const waiters = new Map(); // "instância|chat" -> Set<() => void>
const lastSentByChat = new Map(); // "instância|chat" -> ms do último envio pelo MCP
const waitStats = { waits: 0, replied: 0, timedOut: 0, cancelled: 0, wakeups: 0, active: 0, lastAt: undefined };
const chatKeys = (instName, chatid) => {
  const keys = [`${instName}|${chatid}`];
  const user = String(chatid || '').split('@')[0];
  if (user) keys.push(`${instName}|${user}`); // número ou LID sem o sufixo, para casar @s.whatsapp.net com @lid
  return keys;
};
// Chamado pelo webhook (monitor) para cada mensagem que chega, de qualquer conversa da instância.
export function notifyChatMessage(instName, chatid, m) {
  const ids = [chatid, m?.sender, m?.sender_pn, m?.sender_lid, m?.chatid].filter((v) => typeof v === 'string' && v);
  const keys = new Set(ids.flatMap((id) => chatKeys(instName, id)));
  for (const k of keys) {
    const set = waiters.get(k);
    if (!set) continue;
    waitStats.wakeups++;
    for (const wake of [...set]) wake();
  }
}
function addWaiter(keys, wake) {
  for (const k of keys) {
    if (!waiters.has(k)) waiters.set(k, new Set());
    waiters.get(k).add(wake);
  }
  return () => {
    for (const k of keys) {
      const set = waiters.get(k);
      set?.delete(wake);
      if (set && !set.size) waiters.delete(k);
    }
  };
}
const sentIds = new Set(); // ids das mensagens enviadas pelo MCP (para distinguir de respostas de Denis pelo celular)
export function markSent(instName, chatid, id) {
  if (id) {
    sentIds.add(String(id));
    if (sentIds.size > 5000) sentIds.delete(sentIds.values().next().value);
  }
  lastSentByChat.set(`${instName}|${chatid}`, Date.now());
  if (lastSentByChat.size > 2000) lastSentByChat.delete(lastSentByChat.keys().next().value);
}
export function waitReplyStats() {
  return { ...waitStats, pollMs: WAIT_POLL_MS, maxSeconds: WAIT_MAX_SECONDS };
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const instanceParam = z
  .string()
  .optional()
  .describe('Nome da instância/número do WhatsApp (ex.: "denis vindi"). Veja whatsapp_status.');

// Monta o pedido /send/media da uazapi (usado pela ferramenta e pelo upload de arquivos).
export function sendMediaVia(inst, { chat_id, type, file, mimetype, caption, file_name, reply_to_message_id }) {
  return inst.client.sendMedia(
    clean({
      number: toChatId(chat_id),
      type,
      file,
      mimetype,
      text: caption,
      caption,
      docName: file_name,
      replyid: reply_to_message_id,
    }),
  );
}

export function createMcpServer({ registry, allowSend, store, monitor, transcriber, vision, knowledge, alerts, styles, audioUpload, fileUpload, credits, instanceAdmin, calls, nudges, outbox, skill }) {
  const server = new McpServer(
    { name: 'whatsapp-uazapi', version: '1.3.0' },
    {
      instructions:
        'Acesso ao WhatsApp via uazapi, com uma ou mais instâncias (números). whatsapp_status lista as instâncias. ' +
        'list_groups e list_chats buscam em todas as instâncias se "instance" não for informado; o campo "instance" de cada resultado ' +
        'diz em qual número o grupo/conversa está — passe esse valor nas outras ferramentas. ' +
        'Leia mensagens com read_messages usando o id do chat (ex.: 120363...@g.us ou 5511999999999@s.whatsapp.net). ' +
        'Antes de enviar qualquer mensagem com send_message, mostre o texto ao usuário e confirme o destino e a instância. ' +
        'Respostas sugeridas automaticamente pelo monitoramento ficam pendentes: liste com list_pending_replies, mostre cada uma ao usuário ' +
        'e só chame approve_reply depois que ele aprovar explicitamente ("ok") ou ditar um texto editado; "não" = discard_reply. ' +
        'Antes das sugestões, veja list_alerts: alertas de dados de pagamento novos/diferentes (possível golpe) devem ser mostrados primeiro, ' +
        'com destaque; nunca confirme nem repita esses dados numa resposta. ' +
        'A base de conhecimento (list_knowledge / save_knowledge) guarda informações de cada cliente/sistema usadas nas sugestões. ' +
        'Gestão de instâncias (admin): list_instances mostra todas as instâncias do servidor uazapi; connect_instance gera o link do QR Code ' +
        '(ou código de pareamento) para conectar/reconectar; create_instance cria; disconnect_instance desconecta e delete_instance remove — ' +
        'estas duas só depois de o usuário confirmar explicitamente. Quando uma instância cai, list_alerts traz o alerta com o link do QR Code. ' +
        'Ligações: make_call liga para um contato (sem áudio é só um toque; com áudio, toca o áudio quando a pessoa atende). Cada ligação precisa do ok ' +
        'explícito do usuário para aquele número e aquela instância, como send_message. call_status / list_calls dizem se a ligação tocou, foi atendida, ' +
        'recusada ou perdida. Não dá para ouvir nem gravar o que a pessoa fala na ligação. ' +
        'nudge ("dar um toque") roda sozinho no servidor: liga, desliga quando atendem e responde citando a mensagem pendente com um lembrete; ' +
        'se não atender, tenta de novo (padrão 3 vezes) e no fim manda uma mensagem final. Mostre os textos e peça o ok antes. ' +
        'Mensagem nova antes de enviar: todo envio numa conversa confere antes, sozinho e rápido, se a outra pessoa mandou algo depois da última ' +
        'mensagem que você leu (read_messages) ou da que gerou a sugestão (approve_reply). Se mandou, nada é enviado e volta held: true com as ' +
        'mensagens novas (áudio transcrito, imagem descrita). Decida: se muda a resposta, refaça e mostre de novo; se não muda, envie com force: true. ' +
        'Se a conferência falhar ou demorar, o envio sai assim mesmo e o resultado avisa em freshCheck. ' +
        'Envio garantido (send_message e approve_reply): se a chamada voltar com erro vazio, interrompida ou cancelada, ela quase sempre nem chegou aqui ' +
        '(acontece quando o usuário manda outra mensagem no chat no meio). O ok do usuário continua valendo: chame de novo na hora, com os mesmos ' +
        'argumentos, sem perguntar outra vez, a não ser que a mensagem nova dele mude o texto ou mande parar. Repetir é seguro: a mesma mensagem não sai ' +
        'duas vezes (volta alreadySent: true). Com retrying: true o servidor segue tentando sozinho por cerca de 15 minutos: não mande de novo por outro ' +
        'caminho. O que não saiu aparece em notSent (list_pending_replies) e em list_alerts, com o motivo: conte ao usuário.' +
        (skill
          ? ` Skill deste MCP: ${skill.name} ${skill.version} (${skill.updatedAt}); vindi__skill entrega o SKILL.md com o changelog: se a skill salva no Claude da pessoa tiver outra versão, proponha a atualização.`
          : ''),
    },
  );

  // Registro de cada chamada (nome, desfecho e tempo; nunca o conteúdo) e garantia de que nenhum erro volta sem texto.
  const register = server.registerTool.bind(server);
  server.registerTool = (name, cfg, handler) =>
    register(name, cfg, async (...a) => {
      const started = Date.now();
      const r = await handler(...a);
      if (r?.isError && !String(r.content?.[0]?.text || '').trim()) r.content = [{ type: 'text', text: `Erro em ${name} (sem descrição).` }];
      console.log(`[tool] ${name}: ${r?.isError ? 'ERRO' : 'ok'} em ${Date.now() - started} ms`);
      return r;
    });

  // ---- Checagem de "mensagem nova antes de enviar" ----
  // check_new_since = id da última mensagem que o Claude leu (ou data/hora). Antes de enviar, olha se a outra pessoa
  // mandou algo depois disso. Se mandou, NÃO envia e devolve o que chegou (held). force:true envia mesmo assim.
  const tsOf = (m) => {
    const n = Number(m?.messageTimestamp || 0);
    return n < 1e12 ? n * 1000 : n;
  };
  const idMatches = (m, ref) => {
    const ids = [m?.messageid, m?.id].filter(Boolean).map(String);
    return ids.some((id) => id === ref || id.endsWith(`:${ref}`) || ref.endsWith(`:${id}`));
  };
  function parseSince(ref) {
    const raw = String(ref || '').trim();
    if (/^\d{10,13}$/.test(raw)) {
      const n = Number(raw);
      return { time: n < 1e12 ? n * 1000 : n };
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw) && !Number.isNaN(Date.parse(raw))) return { time: Date.parse(raw) };
    return { id: raw };
  }

  async function newSince(inst, chatid, ref, fallbackTime) {
    const since = parseSince(ref);
    let raw = [];
    let refFound = !since.id;
    for (const limit of since.id ? [20, 60] : [20]) {
      const r = await inst.client.findMessages({ chatid, limit, offset: 0, timeoutMs: CHECK_TIMEOUT_MS });
      raw = (r?.messages || []).slice().sort((a, b) => tsOf(a) - tsOf(b));
      if (!since.id || raw.some((m) => idMatches(m, since.id))) {
        refFound = true;
        break;
      }
      if (!r?.pagination?.hasMore && (r?.messages || []).length < limit) break;
    }
    let after;
    if (!refFound && fallbackTime) {
      since.time = fallbackTime;
      refFound = true;
    }
    if (since.time) after = raw.filter((m) => tsOf(m) > since.time);
    else if (refFound) {
      const idx = raw.findIndex((m) => idMatches(m, since.id));
      const refTs = tsOf(raw[idx]);
      after = raw.slice(idx + 1).filter((m) => tsOf(m) >= refTs);
    } else after = raw.slice(-10); // referência sumiu (muita coisa depois dela): por segurança, mostra as últimas
    const incoming = after.filter((m) => !m.fromMe);
    return { incoming, refFound, mineAfter: after.filter((m) => m.fromMe).length };
  }

  // Confere se chegou mensagem nova antes de enviar. Roda SEMPRE que há um ponto de referência: o que foi passado em
  // check_new_since, ou senão a mensagem mais nova que o Claude já recebeu daquela conversa (read_messages, fetch_history, held).
  // Rápido: uma consulta leve (últimas 20 mensagens, sem mídia). Só quando há mensagem nova é que áudio/imagem/PDF são lidos.
  // Se a consulta falhar ou passar do tempo, NÃO trava: envia e avisa em freshCheck.
  // Devolve { held } (nada enviado) ou { check } (resumo para juntar ao resultado do envio).
  async function freshCheck(inst, chat_id, ref, force, fallbackTime) {
    const chatid = toChatId(chat_id);
    if (force) return { check: { checked: false, reason: 'force' } };
    const seen = seenByChat.get(`${inst.name}|${chatid}`);
    const reference = ref || seen?.id || (seen?.time ? new Date(seen.time).toISOString() : undefined);
    if (!reference) {
      checkStats.noReference++;
      return { check: { checked: false, reason: 'sem referência: leia a conversa com read_messages antes, ou passe check_new_since' } };
    }
    checkStats.checks++;
    const started = Date.now();
    let found;
    try {
      found = await Promise.race([
        newSince(inst, chatid, String(reference), fallbackTime ?? (ref ? undefined : seen?.time)),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`passou de ${CHECK_TIMEOUT_MS} ms`)), CHECK_TIMEOUT_MS + 500)),
      ]);
    } catch (err) {
      checkStats.skipped++;
      checkStats.lastSkipReason = `${new Date().toISOString()} ${err.message}`;
      console.warn(`[checagem] ${inst.name} ${chatid}: não deu para conferir (${err.message}); enviando assim mesmo`);
      return { check: { checked: false, reason: `não deu para conferir mensagem nova (${err.message}); enviado assim mesmo` } };
    }
    const ms = Date.now() - started;
    checkStats.totalMs += ms;
    checkStats.lastMs = ms;
    checkStats.maxMs = Math.max(checkStats.maxMs, ms);
    if (!found.incoming.length) return { check: { checked: true, newMessages: 0, ms, since: reference } };
    checkStats.held++;
    console.log(`[checagem] ${inst.name} ${chatid}: ${found.incoming.length} mensagem(ns) nova(s) depois de ${reference}; envio segurado (${ms} ms)`);
    const msgs = found.incoming.slice(-10);
    const [transcripts, images, docs] = await Promise.all([
      transcriber ? transcriber.transcribeAll(inst, msgs, 5).catch(() => new Map()) : new Map(),
      vision ? vision.describeAll(inst, msgs, 3, (m) => messageText(m) || '').catch(() => new Map()) : new Map(),
      vision ? vision.readDocuments(inst, msgs, 3, (m) => messageText(m) || '').catch(() => new Map()) : new Map(),
    ]);
    const newMessages = msgs.map((m) => {
      const id = m.messageid || m.id;
      const f = formatMessage(m, transcripts.get(id), images.get(id), docs.get(id));
      delete f.chat;
      delete f.status;
      return f;
    });
    markSeen(inst.name, chatid, msgs.at(-1)); // o Claude acabou de ver estas
    return {
      held: clean({
        sent: false,
        held: true,
        instance: inst.name,
        chat: chatid,
        newMessageCount: found.incoming.length,
        newMessages,
        referenceNotFound: found.refFound ? undefined : true,
        checkMs: ms,
        note:
          'NADA FOI ENVIADO: chegou mensagem nova depois da última que você leu. Leia o que chegou e decida. ' +
          'Se muda a resposta (ex.: "já achei", nova pergunta, mudou de assunto): refaça o texto e mostre de novo ao usuário. ' +
          'Se não muda (ex.: "cadê?", "e aí?", "ainda não achei"): chame de novo com o mesmo texto e force: true — o ok do usuário continua valendo.',
        latestId: newMessages.at(-1)?.id,
      }),
    };
  }

  const checkParam = z
    .string()
    .optional()
    .describe(
      'Opcional. Ponto de referência: id de mensagem ("latestId" de read_messages) ou data/hora ISO. Sem ele, o servidor usa a mensagem mais nova que você já leu desta conversa. Antes de todo envio o servidor confere (rápido) se a outra pessoa mandou algo depois; se mandou, NÃO envia e devolve held: true com as mensagens novas (áudio transcrito, imagem descrita).',
    );
  const forceParam = z
    .boolean()
    .default(false)
    .describe('Enviar mesmo com mensagem nova (depois de um held, quando a resposta continua valendo)');

  // Executa em várias instâncias e junta os resultados, marcando a origem.
  async function across(instance, fn) {
    const list = await registry.select(instance);
    const results = await Promise.all(
      list.map(async (inst) => {
        try {
          return { inst, data: await fn(inst.client) };
        } catch (err) {
          return { inst, error: err?.message || String(err) };
        }
      }),
    );
    if (results.every((r) => r.error)) throw new Error(results.map((r) => `[${r.inst.name}] ${r.error}`).join(' | '));
    return results;
  }

  server.registerTool(
    'transcribe_audio',
    {
      title: 'Transcrever um arquivo de áudio',
      description:
        'Transcreve um áudio que NÃO está no WhatsApp (ex.: um áudio que a pessoa mandou como anexo no chat: .m4a, .mp3, .ogg, .opus, .wav, .webm; até 20 MB), ' +
        'com o mesmo Whisper usado nos áudios do WhatsApp. ' +
        'Jeito recomendado quando você tem terminal: chame SEM argumentos; a resposta traz um link de upload (30 min) e o comando curl. ' +
        'Rode o curl com o caminho do arquivo e a transcrição volta direto na resposta do curl (o arquivo não passa pela conversa). ' +
        'Também aceita "url" (link https do arquivo) ou "audio_base64" (só para áudios pequenos).',
      inputSchema: {
        url: z.string().optional().describe('Link https público do arquivo de áudio'),
        audio_base64: z.string().optional().describe('Conteúdo do áudio em base64 (só para áudios pequenos, até ~15 MB)'),
        filename: z.string().optional().describe('Nome do arquivo com extensão (ex.: "Nova Gravação 61.m4a"), ajuda a saber o formato'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    wrap(async ({ url, audio_base64, filename }) => {
      if (!transcriber) throw new Error('transcrição desativada no servidor (defina OPENROUTER_API_KEY e TRANSCRIBE_AUDIO)');
      if (audio_base64) {
        const b64 = audio_base64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
        const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
        return { ...(await transcriber.transcribeFile(bytes, { filename })), bytes: bytes.length };
      }
      if (url) {
        const file = await audioUpload.fromUrl(url);
        return { ...(await transcriber.transcribeFile(file.bytes, { filename: filename || file.filename, mime: file.mime })), bytes: file.bytes.length };
      }
      const { url: uploadUrl, expiresInMinutes } = audioUpload.link();
      return {
        uploadUrl,
        expiresInMinutes,
        howTo: 'Mande o arquivo com POST nesse link; a resposta (JSON) já traz "text" com a transcrição.',
        curl: `curl -sS --data-binary @"CAMINHO/DO/ARQUIVO.m4a" "${uploadUrl}?name=audio.m4a"`,
        curlMultipart: `curl -sS -F file=@"CAMINHO/DO/ARQUIVO.m4a" "${uploadUrl}"`,
      };
    }),
  );

  server.registerTool(
    'whatsapp_status',
    {
      title: 'Instâncias e status do WhatsApp',
      description: 'Lista as instâncias (números de WhatsApp) disponíveis e se cada uma está conectada.',
      inputSchema: { instance: instanceParam },
      annotations: READ,
    },
    wrap(async ({ instance }) => {
      const results = await across(instance, (c) => c.status());
      return {
        instances: results.map(({ inst, data: s, error }) => {
          const i = s?.instance || {};
          return clean({
            instance: inst.name,
            connected: error ? false : s?.status?.connected ?? i.status === 'connected',
            status: i.status || inst.status,
            profileName: i.profileName || inst.profileName,
            number: inst.number || (s?.status?.jid?.user ? String(s.status.jid.user) : undefined),
            isBusiness: i.isBusiness,
            error,
          });
        }),
      };
    }),
  );

  server.registerTool(
    'list_groups',
    {
      title: 'Listar grupos',
      description:
        'Lista os grupos do WhatsApp, com busca opcional por nome, descrição ou id. Sem "instance", busca em todas as instâncias. ' +
        'Use o "id" e a "instance" retornados nas outras ferramentas.',
      inputSchema: {
        search: z.string().optional().describe('Trecho do nome do grupo (ou id) para filtrar'),
        instance: instanceParam,
        limit: z.number().int().min(1).max(200).default(50).describe('Quantidade por página (por instância)'),
        offset: z.number().int().min(0).default(0).describe('Deslocamento para paginação (use nextOffset)'),
        refresh: z.boolean().default(false).describe('Força atualizar a lista direto do WhatsApp (mais lento; use só se faltar algum grupo)'),
      },
      annotations: READ,
    },
    wrap(async ({ search, instance, limit, offset, refresh }) => {
      const results = await across(instance, (c) => c.listGroups({ search, limit, offset, force: refresh }));
      const groups = [];
      const pages = [];
      for (const { inst, data, error } of results) {
        if (error) {
          pages.push({ instance: inst.name, error });
          continue;
        }
        for (const g of data?.groups || []) groups.push({ instance: inst.name, ...formatGroupSummary(g) });
        const p = data?.pagination || {};
        pages.push(clean({ instance: inst.name, total: p.totalRecords, hasMore: p.hasMore, nextOffset: p.hasMore ? p.nextOffset : undefined }));
      }
      return { groups, pagination: pages };
    }),
  );

  server.registerTool(
    'get_group',
    {
      title: 'Detalhes do grupo',
      description: 'Mostra os detalhes de um grupo: nome, descrição, configurações, data de criação e quantidade de membros/admins.',
      inputSchema: {
        group_id: z.string().describe('Id do grupo (ex.: 120363153742561022@g.us)'),
        instance: instanceParam,
      },
      annotations: READ,
    },
    wrap(async ({ group_id, instance }) => {
      const inst = await registry.get(instance);
      const g = await inst.client.groupInfo(toChatId(group_id));
      const members = Array.isArray(g?.Participants) ? g.Participants : [];
      return clean({
        instance: inst.name,
        id: g.JID,
        name: g.Name,
        description: g.Topic,
        createdAt: g.GroupCreated,
        owner: g.OwnerPN || g.OwnerJID,
        memberCount: members.length,
        adminCount: members.filter((p) => p.IsAdmin || p.IsSuperAdmin).length,
        onlyAdminsCanSend: g.IsAnnounce,
        onlyAdminsCanEditInfo: g.IsLocked,
        disappearingMessagesSeconds: g.IsEphemeral ? g.DisappearingTimer : undefined,
        community: g.parent_community?.name || g.LinkedParentJID,
        isCommunity: g.IsParent || undefined,
        iAmAdmin: g.OwnerIsAdmin || false,
        canSend: g.OwnerCanSendMessage,
      });
    }),
  );

  server.registerTool(
    'list_group_members',
    {
      title: 'Listar membros do grupo',
      description: 'Lista os membros de um grupo com nome, telefone (quando disponível) e papel (admin/membro).',
      inputSchema: {
        group_id: z.string().describe('Id do grupo (ex.: 120363153742561022@g.us)'),
        instance: instanceParam,
        admins_only: z.boolean().default(false).describe('Retornar só administradores'),
        search: z.string().optional().describe('Filtrar por trecho do nome ou telefone'),
      },
      annotations: READ,
    },
    wrap(async ({ group_id, instance, admins_only, search }) => {
      const inst = await registry.get(instance);
      const g = await inst.client.groupInfo(toChatId(group_id));
      let members = (Array.isArray(g?.Participants) ? g.Participants : []).map(formatMember);
      if (admins_only) members = members.filter((m) => m.role !== 'member');
      if (search) {
        const q = search.toLowerCase();
        members = members.filter((m) => `${m.name || ''} ${m.phone || ''} ${m.id || ''}`.toLowerCase().includes(q));
      }
      return { instance: inst.name, group: g?.Name, total: members.length, members };
    }),
  );

  server.registerTool(
    'list_chats',
    {
      title: 'Listar conversas',
      description:
        'Lista as conversas (grupos e contatos) ordenadas pela mensagem mais recente. Sem "instance", busca em todas as instâncias. Bom para ver o que chegou de novo.',
      inputSchema: {
        search: z.string().optional().describe('Trecho do nome do contato/grupo'),
        instance: instanceParam,
        only_groups: z.boolean().default(false).describe('Somente grupos'),
        only_contacts: z.boolean().default(false).describe('Somente conversas individuais'),
        only_unread: z.boolean().default(false).describe('Somente conversas com mensagens não lidas'),
        limit: z.number().int().min(1).max(100).default(20).describe('Quantidade por página (por instância)'),
        offset: z.number().int().min(0).default(0),
      },
      annotations: READ,
    },
    wrap(async ({ search, instance, only_groups, only_contacts, only_unread, limit, offset }) => {
      const filters = { sort: '-wa_lastMsgTimestamp', limit, offset, compact: true };
      if (only_groups) filters.wa_isGroup = true;
      else if (only_contacts) filters.wa_isGroup = false;
      if (only_unread) filters.wa_unreadCount = '>0';
      if (search) filters.wa_name = `~${search}`;
      const results = await across(instance, (c) => c.findChats(filters));
      const chats = [];
      const pages = [];
      for (const { inst, data, error } of results) {
        if (error) {
          pages.push({ instance: inst.name, error });
          continue;
        }
        for (const c of data?.chats || []) chats.push({ instance: inst.name, ...formatChat(c), _ts: Number(c.wa_lastMsgTimestamp || 0) });
        const p = data?.pagination || {};
        pages.push(clean({ instance: inst.name, total: p.totalRecords, hasMore: p.hasMore, nextOffset: p.hasMore ? p.nextOffset : undefined }));
      }
      chats.sort((a, b) => b._ts - a._ts);
      return { chats: chats.map(({ _ts, ...c }) => c), pagination: pages };
    }),
  );

  server.registerTool(
    'read_messages',
    {
      title: 'Ler mensagens',
      description:
        'Lê as mensagens de um grupo ou conversa, das mais antigas para as mais recentes dentro da página. offset=0 traz as mais recentes; use nextOffset para voltar no histórico. ' +
        'Áudios vêm com o texto em "transcription", imagens com o conteúdo lido em "imageContent", PDFs em "documentContent"; ligações aparecem como mensagens do tipo call. ' +
        'Para mensagens mais antigas do que as guardadas, use fetch_history. ' +
        'O servidor guarda a mais nova que você leu (latestId) e confere antes de cada envio se chegou algo depois.',
      inputSchema: {
        chat_id: z.string().describe('Id do grupo (…@g.us) ou do contato (número com DDI ou …@s.whatsapp.net)'),
        instance: instanceParam,
        limit: z.number().int().min(1).max(200).default(30).describe('Quantidade de mensagens'),
        offset: z.number().int().min(0).default(0).describe('0 = mais recentes'),
        transcribe_audio: z
          .boolean()
          .default(true)
          .describe('Transcrever os áudios (até 15 por chamada; ficam em cache, então ler de novo não custa nada)'),
        read_images: z.boolean().default(true).describe('Ler o conteúdo das imagens (até 8 por chamada; com cache)'),
        read_documents: z.boolean().default(true).describe('Ler o conteúdo dos PDFs (notas, pedidos; até 5 por chamada; com cache)'),
      },
      annotations: READ,
    },
    wrap(async ({ chat_id, instance, limit, offset, transcribe_audio, read_images, read_documents }) => {
      const inst = await registry.get(instance);
      const chatid = toChatId(chat_id);
      const r = await inst.client.findMessages({ chatid, limit, offset });
      const raw = (r?.messages || []).slice().sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0));
      const [transcripts, images, docs] = await Promise.all([
        transcribe_audio && transcriber ? transcriber.transcribeAll(inst, raw, 15) : new Map(),
        read_images && vision ? vision.describeAll(inst, raw, 8, (m) => messageText(m) || '') : new Map(),
        read_documents && vision ? vision.readDocuments(inst, raw, 5, (m) => messageText(m) || '') : new Map(),
      ]);
      const messages = raw.map((m) => {
        const id = m.messageid || m.id;
        return formatMessage(m, transcripts.get(id), images.get(id), docs.get(id));
      });
      if (offset === 0) markSeen(inst.name, chatid, raw.at(-1));
      return clean({
        instance: inst.name,
        chat: chatid,
        count: messages.length,
        latestId: offset === 0 ? messages.at(-1)?.id : undefined,
        messages,
        hasMore: r?.pagination?.hasMore,
        nextOffset: r?.pagination?.hasMore ? r.pagination.nextOffset : undefined,
      });
    }),
  );

  server.registerTool(
    'wait_for_reply',
    {
      title: 'Esperar a resposta da pessoa',
      description:
        'Numa conversa ao vivo: depois de enviar, espera a outra pessoa responder e devolve o que ela mandou assim que ela parar de escrever. ' +
        'Fica esperando até chegar mensagem nova da outra pessoa (o webhook acorda na hora; sem webhook, confere a cada poucos segundos) e, depois da ' +
        'primeira, espera "quiet_seconds" sem mensagem nova (padrão 20 s) para pegar as que vêm em seguida. Devolve as mensagens novas já lidas ' +
        '(áudio transcrito, imagem descrita, PDF lido), o latestId para responder citando e conta como lidas para a checagem antes de enviar. ' +
        'Não envia nada. Se ninguém responder até timeout_seconds, volta replied: false; chame de novo para continuar esperando. ' +
        'Se Denis responder pelo celular no meio, para e avisa (youReplied).',
      inputSchema: {
        chat_id: z.string().describe('Id do grupo (…@g.us) ou do contato (número com DDI ou …@s.whatsapp.net)'),
        instance: instanceParam,
        since: z
          .string()
          .optional()
          .describe('Opcional. Esperar mensagens depois deste ponto: id de mensagem ou data/hora ISO. Padrão: a última mensagem que você leu desta conversa (ou o seu último envio).'),
        quiet_seconds: z.number().int().min(3).max(120).default(20).describe('Segundos sem mensagem nova, depois da primeira, para considerar que a pessoa terminou'),
        timeout_seconds: z
          .number()
          .int()
          .min(5)
          .max(600)
          .default(120)
          .describe(`Tempo máximo de espera nesta chamada (limitado a ${WAIT_MAX_SECONDS} s). Sem resposta até lá, volta replied: false.`),
        keep_watching_minutes: z
          .number()
          .int()
          .min(0)
          .max(720)
          .default(30)
          .describe(
            'Se ninguém responder até o timeout: por quantos minutos o servidor continua de olho nesta conversa e, quando a resposta chegar, já deixa uma sugestão pendente (list_pending_replies) depois de quiet_seconds. 0 = não continuar. Só nas instâncias com monitoramento.',
          ),
        transcribe_audio: z.boolean().default(true).describe('Transcrever os áudios que chegarem'),
        read_images: z.boolean().default(true).describe('Ler as imagens que chegarem'),
        read_documents: z.boolean().default(true).describe('Ler os PDFs que chegarem'),
      },
      annotations: READ,
    },
    async (args, extra) => {
      try {
        return ok(await waitForReply(args, extra?.signal));
      } catch (err) {
        console.error('[espera] erro:', err?.message || err);
        return fail(err);
      }
    },
  );

  async function waitForReply({ chat_id, instance, since, quiet_seconds, timeout_seconds, keep_watching_minutes, transcribe_audio, read_images, read_documents }, signal) {
    const inst = await registry.get(instance);
    const chatid = toChatId(chat_id);
    const key = `${inst.name}|${chatid}`;
    const started = Date.now();
    const timeoutMs = Math.min(timeout_seconds, WAIT_MAX_SECONDS) * 1000;
    const quietMs = quiet_seconds * 1000;
    const fetchRecent = async (limit = 30) => {
      const r = await inst.client.findMessages({ chatid, limit, offset: 0, timeoutMs: 8000 });
      return (r?.messages || []).slice().sort((a, b) => tsOf(a) - tsOf(b));
    };

    // Ponto de partida: hora da mensagem de referência (ou do último envio, ou agora).
    const seen = seenByChat.get(key);
    const sentAt = lastSentByChat.get(key);
    let refTime;
    let refId;
    let reference;
    const parsed = since ? parseSince(since) : seen?.id ? { id: seen.id } : null;
    if (parsed?.time) {
      refTime = parsed.time;
      reference = since;
    } else if (parsed?.id) {
      refId = parsed.id;
      reference = parsed.id;
      const recent = await fetchRecent(60);
      const hit = recent.find((m) => idMatches(m, refId));
      refTime = hit ? tsOf(hit) : !since && seen?.time ? seen.time : undefined;
      if (refTime === undefined) throw new Error(`Mensagem de referência "${since}" não encontrada nas últimas 60 da conversa. Passe uma data/hora ISO em "since".`);
    } else {
      refTime = sentAt ? sentAt - 2000 : Date.now() - 2000;
      reference = new Date(refTime).toISOString();
    }

    waitStats.waits++;
    waitStats.active++;
    waitStats.lastAt = new Date().toISOString();
    let wake = () => {};
    let woken = false; // chegou aviso do webhook enquanto consultava: não dorme na próxima volta
    const unsubscribe = addWaiter(chatKeys(inst.name, chatid), () => {
      woken = true;
      wake();
    });
    const sleep = (ms) =>
      new Promise((resolve) => {
        if (woken) {
          woken = false;
          return resolve();
        }
        const t = setTimeout(done, ms);
        function done() {
          woken = false;
          clearTimeout(t);
          wake = () => {};
          signal?.removeEventListener?.('abort', done);
          resolve();
        }
        wake = done;
        signal?.addEventListener?.('abort', done, { once: true });
      });

    let incoming = [];
    let lastSig = '';
    let lastChangeAt = 0;
    let youReplied = null;
    let outcome = 'timeout';
    try {
      while (true) {
        if (signal?.aborted) {
          outcome = 'cancelled';
          break;
        }
        let raw;
        try {
          raw = await fetchRecent(30);
        } catch (err) {
          console.warn(`[espera] ${inst.name} ${chatid}: consulta falhou (${err.message}); tentando de novo`);
          raw = null;
        }
        if (raw) {
          const after = raw.filter((m) => tsOf(m) > refTime && !(refId && idMatches(m, refId)));
          incoming = after.filter((m) => !m.fromMe && !/reaction/i.test(String(m.messageType || '')));
          const sig = incoming.map((m) => m.messageid || m.id).join(',');
          if (sig && sig !== lastSig) {
            lastSig = sig;
            lastChangeAt = Date.now();
          }
          if (incoming.length) {
            const firstTs = tsOf(incoming[0]);
            youReplied = after.find(
              (m) => m.fromMe && tsOf(m) >= firstTs && !m.wasSentByApi && !sentIds.has(String(m.messageid || m.id)) && !/reaction/i.test(String(m.messageType || '')),
            );
            if (youReplied) {
              outcome = 'youReplied';
              break;
            }
            if (Date.now() - lastChangeAt >= quietMs) {
              outcome = 'replied';
              break;
            }
          }
        }
        const left = started + timeoutMs - Date.now();
        if (left <= 0) break;
        const untilQuiet = incoming.length ? lastChangeAt + quietMs - Date.now() : Infinity;
        await sleep(Math.max(250, Math.min(WAIT_POLL_MS, left, untilQuiet)));
      }
    } finally {
      unsubscribe();
      waitStats.active--;
    }

    const waitedSeconds = Math.round((Date.now() - started) / 1000);
    if (outcome === 'cancelled') waitStats.cancelled++;
    if (!incoming.length) {
      if (outcome !== 'cancelled') waitStats.timedOut++;
      let watching;
      if (outcome === 'timeout' && keep_watching_minutes > 0 && monitor?.watch) {
        watching = monitor.watch(inst.name, chatid, keep_watching_minutes, quiet_seconds);
      }
      return clean({
        replied: false,
        timedOut: outcome === 'timeout' || undefined,
        cancelled: outcome === 'cancelled' || undefined,
        instance: inst.name,
        chat: chatid,
        since: reference,
        waitedSeconds,
        keepWatching: watching || undefined,
        note:
          outcome === 'cancelled'
            ? 'Espera cancelada.'
            : 'Ninguém respondeu ainda. Para continuar esperando, chame wait_for_reply de novo (mesmo chat). ' +
              (watching?.until
                ? `O servidor continua de olho até ${fmtTime(watching.until)}: se a pessoa responder, a sugestão aparece em list_pending_replies.`
                : ''),
      });
    }

    waitStats.replied++;
    const msgs = incoming.slice(-15);
    const [transcripts, images, docs] = await Promise.all([
      transcribe_audio && transcriber ? transcriber.transcribeAll(inst, msgs, 10).catch(() => new Map()) : new Map(),
      read_images && vision ? vision.describeAll(inst, msgs, 5, (m) => messageText(m) || '').catch(() => new Map()) : new Map(),
      read_documents && vision ? vision.readDocuments(inst, msgs, 3, (m) => messageText(m) || '').catch(() => new Map()) : new Map(),
    ]);
    const newMessages = msgs.map((m) => {
      const id = m.messageid || m.id;
      const f = formatMessage(m, transcripts.get(id), images.get(id), docs.get(id));
      delete f.chat;
      delete f.status;
      return f;
    });
    markSeen(inst.name, chatid, youReplied || msgs.at(-1)); // conta como lidas para a checagem antes de enviar
    monitor?.unwatch?.(inst.name, chatid);
    const stillArriving = outcome === 'timeout' && Date.now() - lastChangeAt < quietMs;
    return clean({
      replied: true,
      instance: inst.name,
      chat: chatid,
      newMessageCount: incoming.length,
      newMessages,
      latestId: newMessages.at(-1)?.id,
      waitedSeconds,
      quietSeconds: quiet_seconds,
      stillArriving: stillArriving || undefined,
      youReplied: youReplied ? formatMessage(youReplied) : undefined,
      note: youReplied
        ? 'Denis respondeu pelo celular no meio da espera: não responda por cima; mostre o que chegou e o que ele mandou.'
        : stillArriving
          ? 'A pessoa ainda estava mandando mensagens quando o tempo acabou: chame wait_for_reply de novo (since = latestId) antes de responder.'
          : 'A pessoa terminou de escrever. Leia tudo (áudio, imagem, PDF), veja se muda a resposta planejada e responda citando o latestId.',
    });
  }

  server.registerTool(
    'fetch_history',
    {
      title: 'Buscar histórico antigo',
      description:
        'Pede ao celular conectado mensagens MAIS ANTIGAS de um grupo ou conversa (além das que a uazapi já guardou) e devolve tudo, ' +
        'das mais antigas para as mais recentes, em formato compacto. Só leitura: nada é enviado. Pode levar até ~2 minutos. ' +
        'Se "complete" vier false, chame de novo para continuar voltando no tempo. ' +
        'Lê tudo por padrão: áudios transcritos ("transcription"), imagens ("imageContent") e PDFs ("documentContent"), com cache; ' +
        'o que ficar sem ler por limite aparece em "mediaPending" — chame de novo para ler o resto.',
      inputSchema: {
        chat_id: z.string().describe('Id do grupo (…@g.us) ou do contato'),
        instance: instanceParam,
        max_messages: z.number().int().min(50).max(5000).default(1000).describe('Quantas mensagens antigas pedir ao celular nesta chamada'),
        since: z.string().optional().describe('Parar ao chegar nesta data (AAAA-MM-DD); também filtra o resultado'),
        transcribe_audio: z.boolean().default(true).describe('Transcrever os áudios (com cache)'),
        read_images: z.boolean().default(true).describe('Ler o conteúdo das imagens (faturas, comprovantes; com cache)'),
        read_documents: z.boolean().default(true).describe('Ler o conteúdo dos PDFs (com cache)'),
        max_media: z.number().int().min(1).max(80).default(30).describe('Máximo de mídias NOVAS (sem cache) de cada tipo lidas nesta chamada; as já lidas vêm sempre'),
        types: z.array(z.string()).optional().describe('Só estes tipos no resultado (ex.: ["DocumentMessage","Conversation","ExtendedTextMessage"])'),
      },
      annotations: READ,
    },
    wrap(async ({ chat_id, instance, max_messages, since, transcribe_audio, read_images, read_documents, max_media, types }) => {
      const inst = await registry.get(instance);
      const chatid = toChatId(chat_id);
      const started = Date.now();
      const deadline = started + 110_000;
      const sinceMs = since ? Date.parse(`${since}T00:00:00-03:00`) : 0;
      const tsMs = (v) => {
        const n = Number(v || 0);
        return n < 1e12 ? n * 1000 : n;
      };
      const all = new Map();
      const add = (m) => {
        const id = m?.messageid || m?.id;
        if (id && !all.has(id)) all.set(id, m);
      };
      async function readStored() {
        for (let offset = 0; offset < 20000; offset += 200) {
          const r = await inst.client.findMessages({ chatid, limit: 200, offset });
          for (const m of r?.messages || []) all.set(m.messageid || m.id, m);
          if (!r?.pagination?.hasMore || Date.now() > deadline + 20_000) break;
        }
      }
      await readStored();
      const oldest = () => [...all.values()].reduce((o, m) => (!o || tsMs(m.messageTimestamp) < tsMs(o.messageTimestamp) ? m : o), null);
      const o = oldest();
      let body = { number: chatid, ...(o ? { messageid: o.messageid || o.id, timestamp: tsMs(o.messageTimestamp), fromMe: Boolean(o.fromMe) } : {}) };
      let requested = 0;
      let pages = 0;
      let stop = null;
      let slowRetries = 0;
      while (!stop) {
        if (requested >= max_messages) stop = 'limite desta chamada';
        else if (Date.now() > deadline) stop = 'tempo desta chamada';
        if (stop) break;
        let r;
        try {
          r = await inst.client.historySync({ ...body, count: Math.min(100, max_messages - requested) });
        } catch (err) {
          stop = `erro: ${err.message}`;
          break;
        }
        pages++;
        const got = r?.messages || [];
        requested += Math.max(got.length, 1);
        got.forEach(add);
        if (r?.status === 'blocked' || r?.success === false) stop = `o celular não entregou mais (${r?.error || r?.status})`;
        else if (r?.has_more === false) stop = 'início da conversa';
        else if (r?.history_access === 'unavailable') stop = 'o celular não dá acesso a mensagens mais antigas';
        else if (!got.length && (r?.status === 'timeout' || r?.status === 'pending')) {
          // celular lento: tenta de novo a mesma âncora algumas vezes antes de desistir
          slowRetries++;
          if (slowRetries > 3) stop = 'o celular demorou a responder (tente de novo mais tarde, com o celular online)';
        } else if (!r?.next_request) stop = 'sem próxima página';
        else {
          slowRetries = 0;
          body = r.next_request;
        }
        const ol = oldest();
        if (!stop && sinceMs && ol && tsMs(ol.messageTimestamp) < sinceMs) stop = `chegou em ${since}`;
      }
      // as mensagens sincronizadas ficam salvas na uazapi: relê para pegar o formato completo
      await readStored().catch(() => {});
      let raw = [...all.values()].sort((a, b) => tsMs(a.messageTimestamp) - tsMs(b.messageTimestamp));
      if (sinceMs) raw = raw.filter((m) => tsMs(m.messageTimestamp) >= sinceMs);
      markSeen(inst.name, chatid, raw.at(-1));
      const cap = (m) => messageText(m) || '';
      const [transcripts, images, docs] = await Promise.all([
        transcribe_audio && transcriber ? transcriber.transcribeAll(inst, raw, max_media, { spread: true }) : new Map(),
        read_images && vision ? vision.describeAll(inst, raw, max_media, cap, { spread: true }) : new Map(),
        read_documents && vision ? vision.readDocuments(inst, raw, max_media, cap, { spread: true }) : new Map(),
      ]);
      const pending = { audio: 0, image: 0, pdf: 0 };
      for (const m of raw) {
        const id = m.messageid || m.id;
        if (transcribe_audio && isAudio(m) && !transcripts.has(id)) pending.audio++;
        if (read_images && isImage(m) && !images.has(id)) pending.image++;
        if (read_documents && isPdf(m) && !docs.has(id)) pending.pdf++;
      }
      let messages = raw.map((m) => {
        const id = m.messageid || m.id;
        const f = formatMessage(m, transcripts.get(id), images.get(id), docs.get(id));
        delete f.chat;
        delete f.senderId;
        delete f.status;
        if (f.text && f.text.length > 600) f.text = `${f.text.slice(0, 600)}…`;
        return f;
      });
      if (types?.length) messages = messages.filter((m) => types.some((t) => String(m.type || '').toLowerCase() === t.toLowerCase()));
      const complete = /início da conversa|não dá acesso|chegou em/.test(stop || '');
      return clean({
        instance: inst.name,
        chat: chatid,
        count: messages.length,
        oldest: raw[0] ? fmtTime(raw[0].messageTimestamp) : undefined,
        newest: raw.length ? fmtTime(raw[raw.length - 1].messageTimestamp) : undefined,
        historyRequests: pages,
        stoppedBecause: stop,
        complete,
        tip: complete ? undefined : 'Chame fetch_history de novo para continuar voltando no tempo.',
        mediaRead: { audios: transcripts.size, images: images.size, pdfs: docs.size },
        mediaPending: pending.audio + pending.image + pending.pdf
          ? { ...pending, note: 'mídias sem conteúdo: passaram do limite desta chamada (chame de novo) ou a uazapi não conseguiu baixar (ver monitor_status → lastError)' }
          : undefined,
        messages,
      });
    }),
  );

  server.registerTool(
    'get_media_link',
    {
      title: 'Link da mídia de uma mensagem',
      description: 'Obtém o link para baixar a mídia (imagem, áudio, vídeo, documento) de uma mensagem.',
      inputSchema: {
        message_id: z.string().describe('Id da mensagem (campo "id" retornado por read_messages)'),
        instance: instanceParam,
      },
      annotations: READ,
    },
    wrap(async ({ message_id, instance }) => {
      const inst = await registry.get(instance);
      const r = await inst.client.download({ id: message_id });
      return clean({ fileURL: r?.fileURL, mimetype: r?.mimetype, transcription: r?.transcription });
    }),
  );

  server.registerTool(
    'get_media_file',
    {
      title: 'Arquivo original de uma mídia',
      description:
        'Baixa pelo servidor e devolve o ARQUIVO ORIGINAL da mídia de uma mensagem (PDF, imagem, áudio, vídeo, documento), ' +
        'para você ler o próprio arquivo em vez do resumo de documentContent/imageContent (que é feito por outro modelo e pode errar). ' +
        'Resposta: file { name, mimeType, sizeBytes, sha256 (do arquivo inteiro), encoding: "base64", base64, offset, length, nextOffset, done }. ' +
        'Arquivo grande vem em partes: chame de novo com offset = nextOffset até done: true, junte as partes em ordem e confira o sha256. ' +
        'Só leitura: nada é enviado.',
      inputSchema: {
        message_id: z.string().describe('Id da mensagem (campo "id" retornado por read_messages ou fetch_history)'),
        chat_id: z.string().optional().describe('Id do grupo ou conversa da mensagem (ajuda a achar o nome do arquivo)'),
        instance: instanceParam,
        offset: z.number().int().min(0).default(0).describe('Byte do arquivo onde começa esta parte (use nextOffset da parte anterior)'),
        max_bytes: z
          .number()
          .int()
          .min(1024)
          .max(MAX_CHUNK)
          .default(DEFAULT_CHUNK)
          .describe(`Tamanho máximo desta parte em bytes do arquivo (padrão ${DEFAULT_CHUNK}, máx. ${MAX_CHUNK})`),
      },
      annotations: READ,
    },
    wrap(async ({ message_id, chat_id, instance, offset, max_bytes }) => {
      const inst = await registry.get(instance);
      const r = await mediaFiles.part(inst, { messageId: message_id, chatId: chat_id ? toChatId(chat_id) : undefined, offset, maxBytes: max_bytes });
      return clean({ instance: inst.name, ...r, file: { ...r.file, timestamp: fmtTime(r.file.timestamp) } });
    }),
  );

  // Resultado de um envio de texto. Falha definitiva vira erro com o motivo; "ainda tentando" volta com retrying: true.
  function delivery(o, extra = {}) {
    if (o.status === 'failed') throw new Error(`A mensagem NÃO saiu para ${o.chatName || o.payload.number} (${o.instance}): ${o.error}`);
    if (o.status !== 'sent') {
      return clean({
        sent: false,
        retrying: true,
        instance: o.instance,
        chat: o.chatName || o.payload.number,
        text: o.payload.text,
        lastError: o.error,
        nextTryAt: fmtTime(o.nextTryAt),
        note: 'AINDA NÃO SAIU. O servidor continua tentando sozinho e confere a conversa antes de cada tentativa, para não duplicar. Se desistir, abre um alerta em list_alerts. Para ver o estado, chame de novo com os mesmos argumentos.',
        ...extra,
      });
    }
    return clean({
      sent: true,
      alreadySent: o.duplicate || undefined,
      instance: o.instance,
      messageId: o.messageId,
      chat: o.chatName || o.payload.number,
      time: fmtTime(o.sentAt),
      status: o.waStatus,
      text: o.payload.text,
      note: o.duplicate ? 'Esta mesma mensagem já tinha saído nesta conversa; não mandei de novo. Se o usuário quer mesmo repetir, use send_message com repeat: true.' : undefined,
      ...extra,
    });
  }
  // Depois de um held, o mesmo texto vira um envio novo; avisa se ele já tinha saído há pouco.
  function sameTextNote(instName, payload) {
    const prev = outbox?.moved(instName, payload);
    return prev ? { sameTextAlreadySentAt: fmtTime(prev.sentAt), sameTextNote: 'Este mesmo texto já saiu nesta conversa há pouco. Só mande de novo se a ideia for repetir.' } : {};
  }

  const fmtPending = (i, withContext) =>
    clean({
      id: i.id,
      status: i.status,
      instance: i.instance,
      chat: i.chatName || i.chatId,
      chatId: i.chatId,
      isGroup: i.isGroup,
      alert: i.alert?.length ? `ALERTA DE PAGAMENTO nesta conversa (veja list_alerts: ${i.alert.join(', ')})` : undefined,
      important: i.important ? `IMPORTANTE: ${i.importantReason || 'contato importante'}` : undefined,
      knowledgeUsed: i.knowledgeUsed,
      createdAt: fmtTime(Date.parse(i.createdAt)),
      summary: i.summary,
      suggestion: i.suggestion,
      reason: i.reason,
      recentMessages: withContext ? i.context : undefined,
      privateContext: withContext ? i.relatedContext : undefined,
      sentText: i.sentText,
      decidedAt: i.decidedAt ? fmtTime(Date.parse(i.decidedAt)) : undefined,
      note: i.note,
      error: i.error,
    });

  if (store && monitor) {
    server.registerTool(
      'monitor_status',
      {
        title: 'Status do monitoramento',
        description: 'Mostra o que está sendo monitorado em tempo real (instâncias e filtros), quantas sugestões estão pendentes e erros recentes.',
        inputSchema: {},
        annotations: READ,
      },
      wrap(async () => ({ ...monitor.status(), sendCheck: clean(sendCheckStats()), waitForReply: clean(waitReplyStats()), outbox: outbox ? clean(outbox.status()) : undefined })),
    );

    server.registerTool(
      'list_pending_replies',
      {
        title: 'Respostas sugeridas pendentes',
        description:
          'Lista as respostas que a IA sugeriu para conversas monitoradas e que aguardam aprovação. Mostre ao usuário a conversa, as últimas mensagens e a sugestão; destaque primeiro as marcadas como IMPORTANTE. ' +
          'Use status="all" para ver também as já enviadas/descartadas. "notSent" traz mensagens aprovadas nas últimas 24 h que não saíram ou ainda estão sendo tentadas: mostre primeiro.',
        inputSchema: {
          status: z.enum(['pending', 'sent', 'retrying', 'discarded', 'superseded', 'expired', 'failed', 'all']).default('pending'),
          include_messages: z.boolean().default(true).describe('Incluir as últimas mensagens da conversa'),
          limit: z.number().int().min(1).max(100).default(20),
        },
        annotations: READ,
      },
      wrap(async ({ status, include_messages, limit }) => {
        // importantes primeiro (ex.: contatos com "Bilal" no nome), depois as mais recentes
        const rank = (i) => (i.alert?.length ? 2 : 0) + (i.important ? 1 : 0);
        const items = store.list({ status, limit }).sort((a, b) => rank(b) - rank(a));
        // Mensagens aprovadas que ainda não saíram: aparecem sempre, para nenhuma falha passar calada.
        const waiting = outbox
          ? outbox.notSent().map((i) =>
              clean({ instance: i.instance, chat: i.chatName, chatId: i.payload.number, text: i.payload.text, state: i.status, error: i.error, suggestionId: i.suggestionId, nextTryAt: fmtTime(i.nextTryAt) }),
            )
          : [];
        return { count: items.length, replies: items.map((i) => fmtPending(i, include_messages)), ...(waiting.length ? { notSent: waiting } : {}) };
      }),
    );

    server.registerTool(
      'discard_reply',
      {
        title: 'Descartar sugestão',
        description: 'Descarta uma resposta sugerida (nada é enviado). Use quando o usuário disser "não".',
        inputSchema: { id: z.string().describe('Id da sugestão (de list_pending_replies)') },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      wrap(async ({ id }) => {
        const item = store.get(id);
        if (!item) throw new Error(`Sugestão ${id} não encontrada.`);
        if (item.status !== 'pending') throw new Error(`Sugestão ${id} não está pendente (status: ${item.status}).`);
        store.update(id, { status: 'discarded', decidedAt: new Date().toISOString() });
        return { discarded: true, id };
      }),
    );

    if (alerts) {
      server.registerTool(
        'list_alerts',
        {
          title: 'Alertas (pagamento, repasse e WhatsApp desconectado)',
          description:
            'Lista alertas: dados de pagamento novos ou diferentes (chave PIX, conta, carteira, alias) recebidos nas conversas monitoradas — possível golpe — ' +
            'e repasses esquecidos (uma transferência/comprovante que Denis mandou num grupo e faltou mandar nos outros do mesmo conjunto). ' +
            'Também avisa quando uma instância (número) que estava conectada cai (kinds: instancia_desconectada): o alerta traz connectUrl (página com o QR Code ' +
            'que se renova sozinho e opção de código de pareamento) e qrImageUrl (o QR em PNG); ele se encerra sozinho quando a instância reconecta. ' +
            'Mostre-os ao usuário com destaque, antes das sugestões. Nunca confirme os dados por mensagem: o certo é confirmar por ligação ou canal conhecido.',
          inputSchema: {
            status: z.enum(['open', 'dismissed', 'all']).default('open'),
            limit: z.number().int().min(1).max(100).default(30),
          },
          annotations: READ,
        },
        wrap(async ({ status, limit }) => {
          const list = alerts.list({ status, limit }).map((a) =>
            clean({
              id: a.id,
              status: a.status,
              when: fmtTime(Date.parse(a.createdAt)),
              instance: a.instance,
              chat: a.chatName || a.chatId,
              chatId: a.chatId,
              from: a.sender,
              data: a.data?.length ? a.data : undefined,
              differentFromPrevious: a.differentFromPrevious || undefined,
              mentionsChange: a.changeLanguage || undefined,
              source: a.source,
              kinds: a.kinds?.length ? a.kinds : undefined,
              reason: a.reason || undefined,
              message: a.excerpt,
              connectUrl: a.status === 'open' ? a.connectUrl : undefined,
              qrImageUrl: a.status === 'open' ? a.qrImageUrl : undefined,
              note: a.note,
            }),
          );
          return { count: list.length, alerts: list };
        }),
      );

      server.registerTool(
        'dismiss_alert',
        {
          title: 'Encerrar alerta de pagamento',
          description: 'Marca um alerta de pagamento como verificado/encerrado (depois que o usuário confirmar que está tudo certo ou que já tratou).',
          inputSchema: { id: z.string(), note: z.string().optional().describe('Observação (ex.: "confirmado por ligação")') },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        wrap(async ({ id, note }) => {
          const a = alerts.dismiss(id, note);
          if (!a) throw new Error(`Alerta ${id} não encontrado.`);
          return { dismissed: true, id };
        }),
      );
    }

    if (knowledge) {
      server.registerTool(
        'list_knowledge',
        {
          title: 'Base de conhecimento',
          description:
            'Lista as entradas da base de conhecimento (informações de cada cliente/sistema, ex.: GoldPrime, Vindi System) que o monitoramento usa para sugerir respostas técnicas.',
          inputSchema: {},
          annotations: READ,
        },
        wrap(async () => ({ entries: knowledge.list() })),
      );

      server.registerTool(
        'get_knowledge',
        {
          title: 'Ler entrada da base de conhecimento',
          description: 'Mostra o conteúdo completo de uma entrada da base de conhecimento.',
          inputSchema: { id: z.string() },
          annotations: READ,
        },
        wrap(async ({ id }) => {
          const e = knowledge.get(id);
          if (!e) throw new Error(`Entrada ${id} não encontrada.`);
          return e;
        }),
      );

      server.registerTool(
        'save_knowledge',
        {
          title: 'Salvar entrada na base de conhecimento',
          description:
            'Cria ou atualiza (com id) uma entrada de conhecimento. "match" diz em quais conversas ela vale: partes do nome do grupo/conversa ' +
            '(ex.: ["goldprime"]), ids de conversa, ou ["*"] para todas. Escreva o conteúdo em texto/markdown: o que o sistema faz, telas, ' +
            'erros comuns e como resolver, prazos e procedimentos. Não coloque senhas, tokens ou chaves.',
          inputSchema: {
            id: z.string().optional().describe('Id para atualizar uma entrada existente'),
            title: z.string().min(2).max(120),
            match: z.array(z.string()).min(1),
            instance: z.string().optional().describe('Restringe a uma instância (opcional)'),
            content: z.string().min(10).max(40000),
          },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
        wrap(async (args) => {
          const e = await knowledge.save(args);
          return { saved: true, id: e.id, title: e.title, match: e.match };
        }),
      );

      server.registerTool(
        'delete_knowledge',
        {
          title: 'Apagar entrada da base de conhecimento',
          description: 'Apaga uma entrada da base de conhecimento. Confirme com o usuário antes.',
          inputSchema: { id: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
        },
        wrap(async ({ id }) => {
          if (!knowledge.remove(id)) throw new Error(`Entrada ${id} não encontrada.`);
          return { deleted: true, id };
        }),
      );
    }

    if (allowSend) {
      server.registerTool(
        'approve_reply',
        {
          title: 'Aprovar e enviar sugestão',
          description:
            'ENVIA no WhatsApp uma resposta sugerida, pela instância e conversa dela. Só chame depois que o usuário aprovar explicitamente. ' +
            'Sem "text", envia a sugestão como está ("ok"); com "text", envia o texto editado pelo usuário no lugar. ' +
            'Antes de enviar, confere sozinho se a pessoa mandou algo depois da mensagem que gerou a sugestão; se mandou, NÃO envia e devolve held: true ' +
            'com as mensagens novas (a sugestão continua pendente). Se a resposta ainda vale, chame de novo com force: true; se não, refaça o texto e mostre ao usuário. ' +
            'Se a chamada for interrompida ou voltar com erro vazio, chame de novo com o mesmo id e o mesmo texto: a mesma mensagem não sai duas vezes.',
          inputSchema: {
            id: z.string().describe('Id da sugestão (de list_pending_replies)'),
            text: z.string().min(1).max(4096).optional().describe('Texto editado pelo usuário (opcional)'),
            quote_last_message: z.boolean().default(false).describe('Enviar como resposta citando a última mensagem da conversa'),
            check_new_since: z
              .string()
              .optional()
              .describe('Ponto de referência (id de mensagem ou data/hora). Padrão: a mensagem que gerou a sugestão. Passe o latestId se você já leu mensagens mais novas.'),
            force: forceParam,
          },
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        },
        wrap(async ({ id, text, quote_last_message, check_new_since, force }) => {
          const item = store.get(id);
          if (!item) throw new Error(`Sugestão ${id} não encontrada.`);
          const finalText = (text || (item.status === 'pending' ? item.suggestion : item.sentText || item.suggestion)).trim();
          // Chamada repetida (a resposta anterior se perdeu): devolve o que aconteceu, sem mandar de novo.
          if (['sent', 'sending', 'retrying'].includes(item.status)) {
            const o = await outbox.forSuggestion(id);
            const wentText = o?.payload.text ?? item.sentText;
            const other = wentText !== finalText;
            if (o && o.status !== 'sent') return delivery(o, { id, ...(other ? { otherText: 'O servidor está tentando mandar o texto de "text", não o que você passou agora.' } : {}) });
            const note = other ? 'O texto que saiu é o de "text", diferente do que você passou agora. O texto novo NÃO foi enviado: use edit_message ou send_message.' : undefined;
            return clean({ sent: true, alreadySent: true, id, instance: item.instance, chat: item.chatName || item.chatId, text: wentText, messageId: o?.messageId || item.sentMessageId, time: fmtTime(o?.sentAt || Date.parse(item.decidedAt || '')), note });
          }
          if (item.status === 'discarded') throw new Error(`Sugestão ${id} foi descartada (status: discarded), não está pendente. Nada foi enviado.`);
          if (item.status === 'superseded' && item.note && !force) {
            throw new Error(`Sugestão ${id} não está pendente (você já tinha respondido nesta conversa pelo celular). Nada foi enviado. Se o usuário quer mandar mesmo assim, chame de novo com force: true.`);
          }
          // pending, failed (nova tentativa) e superseded/expired (chegou mensagem depois ou passou de 24 h): a conferência abaixo mostra o que mudou.
          const created = item.createdAt ? Date.parse(item.createdAt) : undefined;
          const seen = seenByChat.get(`${item.instance}|${item.chatId}`);
          const ref =
            check_new_since ||
            (seen?.id && seen.time > (created || 0) ? seen.id : undefined) ||
            item.lastMessageId ||
            (created ? new Date(created).toISOString() : undefined);
          const inst = await registry.get(item.instance);
          const payload = clean({ number: item.chatId, text: finalText, replyid: quote_last_message ? item.lastMessageId : undefined, linkPreview: true });
          // se a mensagem de referência não for achada, usa a hora em que a sugestão foi criada
          const { held, check } = await freshCheck(inst, item.chatId, ref, force, check_new_since ? undefined : created);
          if (held) return { ...held, ...sameTextNote(inst.name, payload), id, suggestion: item.suggestion, pendingStill: true };
          if (store.get(id)?.status === 'discarded') throw new Error(`Sugestão ${id} foi descartada agora há pouco. Nada foi enviado.`);
          store.update(id, { edited: Boolean(text) });
          const o = await outbox.send({ inst, payload, chatName: item.chatName, suggestionId: id, force });
          return delivery(o, { id, chat: item.chatName || item.chatId, edited: Boolean(text) || undefined, freshCheck: check });
        }),
      );
    }
  }

  if (styles) {
    server.registerTool(
      'get_style',
      {
        title: 'Jeito de escrever por número',
        description:
          'Mostra o perfil de escrita de Denis em cada número (como ele cumprimenta, tamanho das mensagens, gírias, emojis, formatação). ' +
          'As respostas sugeridas seguem esse perfil.',
        inputSchema: { instance: instanceParam },
        annotations: { ...READ, openWorldHint: false },
      },
      wrap(async ({ instance }) => {
        if (instance) return styles.get(instance) ? { instance, ...styles.get(instance) } : { instance, profile: null, hint: 'Sem perfil ainda; use learn_style.' };
        return { styles: styles.list() };
      }),
    );

    server.registerTool(
      'learn_style',
      {
        title: 'Aprender o jeito de escrever de um número',
        description:
          'Lê as mensagens recentes que Denis digitou neste número (não as enviadas pela API) e cria um perfil só da forma de escrever, ' +
          'sem nomes, valores ou assunto. Substitui o perfil aprendido anterior. Não envia nada. Leva até 1 a 2 minutos.',
        inputSchema: { instance: z.string().describe('Nome da instância (veja whatsapp_status)') },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      wrap(async ({ instance }) => styles.learn(await registry.get(instance))),
    );

    server.registerTool(
      'save_style',
      {
        title: 'Ajustar o jeito de escrever de um número',
        description:
          'Grava à mão o perfil de escrita de um número (uma regra por linha começando com "- "). Use quando Denis corrigir o tom, ' +
          'ex.: "no número do Paraguai escrevo em espanhol e sem emoji". Perfil manual não é sobrescrito pelo aprendizado automático.',
        inputSchema: {
          instance: z.string(),
          profile: z.string().min(5).max(4000),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      wrap(async ({ instance, profile }) => styles.set((await registry.get(instance)).name, profile)),
    );
  }

  if (credits) {
    server.registerTool(
      'openrouter_credits',
      {
        title: 'Saldo de créditos do OpenRouter',
        description:
          'Mostra o saldo da conta OpenRouter em dólares: total_credits (comprado), total_usage (gasto) e remaining (o que sobra). ' +
          'low = true quando remaining está em alert_below ou menos (padrão US$ 15). Só lê, não muda nada.',
        inputSchema: {
          alert_below: z.number().min(0).optional().describe('Limite em US$ para marcar low = true (padrão 15)'),
        },
        annotations: READ,
      },
      wrap(async ({ alert_below }) => credits({ alertBelow: alert_below ?? 15 })),
    );
  }

  server.registerTool(
    'chat_details',
    {
      title: 'Detalhes de um contato ou grupo',
      description:
        'Mostra os detalhes de uma conversa: nome salvo, nome do perfil, se é empresa, etiquetas, se está fixada, arquivada ou silenciada, e mensagens não lidas.',
      inputSchema: {
        chat_id: z.string().describe('Id do grupo (…@g.us) ou número do contato com DDI'),
        instance: instanceParam,
      },
      annotations: READ,
    },
    wrap(async ({ chat_id, instance }) => {
      const inst = await registry.get(instance);
      const d = await inst.client.chatDetails(toChatId(chat_id));
      const pick = (...keys) => keys.map((k) => d?.[k]).find((v) => v !== undefined && v !== null && v !== '');
      return clean({
        instance: inst.name,
        id: pick('wa_chatid', 'id'),
        name: pick('wa_contactName', 'name', 'wa_name'),
        profileName: pick('wa_name', 'name'),
        isGroup: pick('wa_isGroup'),
        isBusiness: pick('wa_isBusiness'),
        labels: pick('wa_label', 'labels'),
        unread: pick('wa_unreadCount'),
        pinned: pick('wa_isPinned'),
        archived: pick('wa_archived'),
        mutedUntil: pick('wa_muteEndTime'),
        lastMessage: fmtTime(pick('wa_lastMsgTimestamp')),
        raw: Object.keys(d || {}).length && !pick('wa_chatid', 'id') ? d : undefined,
      });
    }),
  );

  server.registerTool(
    'check_numbers',
    {
      title: 'Verificar números no WhatsApp',
      description: 'Verifica se um ou mais números de telefone têm WhatsApp e devolve o id (JID) de cada um. Não envia nada.',
      inputSchema: {
        numbers: z.array(z.string()).min(1).max(50).describe('Números com DDI, ex.: 5511999999999'),
        instance: instanceParam,
      },
      annotations: READ,
    },
    wrap(async ({ numbers, instance }) => {
      const inst = await registry.get(instance);
      const r = await inst.client.checkNumbers(numbers.map((n) => String(n).replace(/\D/g, '')));
      const list = Array.isArray(r) ? r : r?.numbers || r?.results || r;
      return { instance: inst.name, results: list };
    }),
  );

  server.registerTool(
    'list_labels',
    {
      title: 'Etiquetas do WhatsApp Business',
      description: 'Lista as etiquetas (labels) do número, quando for WhatsApp Business.',
      inputSchema: { instance: instanceParam },
      annotations: READ,
    },
    wrap(async ({ instance }) => {
      const results = await across(instance, (c) => c.labels());
      return { instances: results.map(({ inst, data, error }) => clean({ instance: inst.name, labels: data, error })) };
    }),
  );

  server.registerTool(
    'message_status',
    {
      title: 'Entregue e lida?',
      description:
        'Mostra quem recebeu e quem leu uma mensagem enviada por este número (em grupo, por participante). Não envia nada.',
      inputSchema: {
        message_id: z.string().describe('Id da mensagem enviada por este número'),
        instance: instanceParam,
      },
      annotations: READ,
    },
    wrap(async ({ message_id, instance }) => {
      const inst = await registry.get(instance);
      const r = await inst.client.messageStatus({ id: message_id });
      const list = Array.isArray(r) ? r : r?.receipts || r?.status || r?.messages || r;
      return clean({ instance: inst.name, message_id, receipts: list });
    }),
  );

  if (allowSend) {
    const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
    const sent = (inst, r, check) => {
      if (r?.chatid) markSent(inst.name, r.chatid, r?.messageid || r?.id);
      return clean({ sent: true, instance: inst.name, id: r?.messageid || r?.id, chat: r?.chatid, time: fmtTime(r?.messageTimestamp), status: r?.status, freshCheck: check });
    };

    server.registerTool(
      'edit_message',
      {
        title: 'Editar mensagem enviada',
        description:
          'Edita o texto de uma mensagem que este número enviou (o WhatsApp só permite editar por cerca de 15 minutos). ' +
          'Mostre o texto novo ao usuário e só edite depois do ok dele.',
        inputSchema: {
          message_id: z.string().describe('Id da mensagem enviada por este número (from: "eu")'),
          text: z.string().min(1).max(4096).describe('Texto novo completo'),
          instance: instanceParam,
        },
        annotations: { ...WRITE, idempotentHint: true },
      },
      wrap(async ({ message_id, text, instance }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.editMessage({ id: message_id, text });
        return clean({ edited: true, instance: inst.name, message_id, status: r?.status });
      }),
    );

    server.registerTool(
      'delete_message',
      {
        title: 'Apagar mensagem para todos',
        description:
          'Apaga para todos uma mensagem que este número enviou. Não dá para desfazer: diga ao usuário qual mensagem será apagada e só apague depois do ok dele.',
        inputSchema: {
          message_id: z.string().describe('Id da mensagem enviada por este número'),
          instance: instanceParam,
        },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      wrap(async ({ message_id, instance }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.deleteMessage({ id: message_id });
        return clean({ deleted: true, instance: inst.name, message_id, status: r?.status });
      }),
    );

    server.registerTool(
      'send_media',
      {
        title: 'Enviar imagem, vídeo, áudio ou documento',
        description:
          'Envia um arquivo a partir de um link público (https), em base64, ou por link de upload. Tipos: image, video, audio, ptt (áudio de voz), document, sticker. ' +
          'Arquivo que está no computador ou na sessão (vídeo, PDF, planilha; até ~100 MB), sem link público: chame SEM file_url e SEM file_base64, ' +
          'já com chat_id, instance, type (use "document" para mandar sem perder qualidade), file_name e caption. ' +
          'A resposta traz um link de upload (30 min, uso único) com o destino gravado nele e o comando curl; rode o curl com o caminho do arquivo ' +
          'e o envio acontece na hora (a resposta do curl confirma o envio). O arquivo não passa pela conversa. ' +
          'Mostre ao usuário o destino, o arquivo e a legenda e só envie (ou peça o link) depois do ok dele. ' +
          'Antes do envio (ou da criação do link de upload) confere sozinho se chegou mensagem nova; se chegou, devolve held: true e não envia.',
        inputSchema: {
          chat_id: z.string().describe('Id do grupo (…@g.us) ou número do contato com DDI'),
          type: z.enum(['image', 'video', 'audio', 'ptt', 'document', 'sticker']),
          file_url: z.string().url().optional().describe('Link público do arquivo'),
          file_base64: z
            .string()
            .max(20_000_000)
            .optional()
            .describe('Arquivo em base64, quando não há link público (ex.: um PDF gerado agora). Use este ou file_url.'),
          mime_type: z.string().max(100).optional().describe('Tipo do arquivo em base64, ex.: application/pdf, image/png'),
          caption: z.string().max(1024).optional().describe('Legenda (aceita *negrito*, _itálico_)'),
          file_name: z.string().max(200).optional().describe('Nome do arquivo, para documentos (ex.: relatorio.pdf)'),
          reply_to_message_id: z.string().optional().describe('Id da mensagem a ser respondida/citada'),
          instance: instanceParam,
          check_new_since: checkParam,
          force: forceParam,
        },
        annotations: WRITE,
      },
      wrap(async ({ chat_id, type, file_url, file_base64, mime_type, caption, file_name, reply_to_message_id, instance, check_new_since, force }) => {
        if (file_url && file_base64) throw new Error('Informe file_url ou file_base64 (um dos dois), ou nenhum para receber um link de upload.');
        const { held, check } = await freshCheck(await registry.get(instance), chat_id, check_new_since, force);
        if (held) return held;
        if (!file_url && !file_base64) {
          if (!fileUpload) throw new Error('Envio por link de upload indisponível neste servidor.');
          const inst = await registry.get(instance);
          const { url: uploadUrl, expiresInMinutes, maxMb } = fileUpload.link({ instance: inst.name, chat_id, type, caption, file_name, reply_to_message_id });
          const name = file_name || 'ARQUIVO.pdf';
          return {
            uploadUrl,
            expiresInMinutes,
            maxMb,
            instance: inst.name,
            chat: toChatId(chat_id),
            type,
            howTo: 'Mande o arquivo com POST nesse link (uso único). O envio para o WhatsApp acontece na hora e a resposta do curl confirma (sent, id).',
            freshCheck: check,
            curl: `curl -sS -F file=@"CAMINHO/DO/${name}" "${uploadUrl}"`,
            curlRaw: `curl -sS --data-binary @"CAMINHO/DO/${name}" "${uploadUrl}?name=${encodeURIComponent(name)}"`,
          };
        }
        let file = file_url;
        if (file_base64) {
          const b64 = file_base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
          const mime = mime_type || (file_base64.match(/^data:([^;]+);base64,/) || [])[1] || 'application/octet-stream';
          file = `data:${mime};base64,${b64}`;
        }
        const inst = await registry.get(instance);
        const r = await sendMediaVia(inst, {
          chat_id,
          type,
          file,
          mimetype: file_base64 ? file.slice(5, file.indexOf(';')) : undefined,
          caption,
          file_name,
          reply_to_message_id,
        });
        return sent(inst, r, check);
      }),
    );

    server.registerTool(
      'send_location',
      {
        title: 'Enviar localização',
        description: 'Envia uma localização (pino no mapa). Confirme o destino e o endereço com o usuário antes de enviar.',
        inputSchema: {
          chat_id: z.string(),
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
          name: z.string().max(200).optional().describe('Nome do local'),
          address: z.string().max(300).optional(),
          instance: instanceParam,
          check_new_since: checkParam,
          force: forceParam,
        },
        annotations: WRITE,
      },
      wrap(async ({ chat_id, latitude, longitude, name, address, instance, check_new_since, force }) => {
        const inst = await registry.get(instance);
        const { held, check } = await freshCheck(inst, chat_id, check_new_since, force);
        if (held) return held;
        const r = await inst.client.sendLocation(clean({ number: toChatId(chat_id), latitude, longitude, name, address }));
        return sent(inst, r, check);
      }),
    );

    server.registerTool(
      'send_contact',
      {
        title: 'Enviar cartão de contato',
        description: 'Envia um cartão de contato (vCard). Confirme com o usuário qual contato e para quem antes de enviar.',
        inputSchema: {
          chat_id: z.string(),
          full_name: z.string().min(1).max(200),
          phone: z.string().describe('Telefone do contato com DDI'),
          instance: instanceParam,
          check_new_since: checkParam,
          force: forceParam,
        },
        annotations: WRITE,
      },
      wrap(async ({ chat_id, full_name, phone, instance, check_new_since, force }) => {
        const inst = await registry.get(instance);
        const { held, check } = await freshCheck(inst, chat_id, check_new_since, force);
        if (held) return held;
        const r = await inst.client.sendContact({ number: toChatId(chat_id), fullName: full_name, phoneNumber: String(phone).replace(/\D/g, '') });
        return sent(inst, r, check);
      }),
    );

    server.registerTool(
      'send_menu',
      {
        title: 'Enviar botões, lista ou enquete',
        description:
          'Envia uma mensagem interativa: botões de resposta rápida (button), lista de opções (list) ou enquete (poll). ' +
          'Os toques e votos chegam como mensagens normais na conversa. Mostre ao usuário o texto, as opções e o destino e só envie depois do ok dele.',
        inputSchema: {
          chat_id: z.string().describe('Id do grupo (…@g.us) ou número do contato com DDI'),
          type: z.enum(['button', 'list', 'poll']),
          text: z.string().min(1).max(4096).describe('Texto principal (aceita *negrito*)'),
          options: z
            .array(z.string().min(1).max(100))
            .min(1)
            .max(12)
            .describe('Opções. Botões: até 3. Enquete: 2 a 12. Lista: itens; uma linha "[Nome da seção]" abre uma seção.'),
          footer: z.string().max(60).optional().describe('Rodapé pequeno (botões e lista)'),
          list_button: z.string().max(20).optional().describe('Texto do botão que abre a lista (só para list), ex.: "Ver opções"'),
          multiple_answers: z.boolean().optional().describe('Enquete: permitir votar em mais de uma opção (padrão: não)'),
          instance: instanceParam,
          check_new_since: checkParam,
          force: forceParam,
        },
        annotations: WRITE,
      },
      wrap(async ({ chat_id, type, text, options, footer, list_button, multiple_answers, instance, check_new_since, force }) => {
        if (type === 'button' && options.length > 3) throw new Error('Botões: no máximo 3 opções.');
        if (type === 'poll' && options.length < 2) throw new Error('Enquete: pelo menos 2 opções.');
        const slug = (t) =>
          t
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_|_$/g, '')
            .slice(0, 40) || 'opcao';
        const choices =
          type === 'poll'
            ? options
            : options.map((o) => (/^\[.*\]$/.test(o) || o.includes('|') ? o : `${o}|${slug(o)}`));
        const inst = await registry.get(instance);
        const { held, check } = await freshCheck(inst, chat_id, check_new_since, force);
        if (held) return held;
        const r = await inst.client.sendMenu(
          clean({
            number: toChatId(chat_id),
            type,
            text,
            choices,
            footerText: type === 'poll' ? undefined : footer,
            listButton: type === 'list' ? list_button || 'Ver opções' : undefined,
            selectableCount: type === 'poll' ? (multiple_answers ? options.length : 1) : undefined,
          }),
        );
        return sent(inst, r, check);
      }),
    );

    server.registerTool(
      'pin_message',
      {
        title: 'Fixar mensagem na conversa',
        description:
          'Fixa (ou desafixa) uma mensagem no topo da conversa ou do grupo, para todos verem. Confirme com o usuário antes.',
        inputSchema: {
          message_id: z.string().describe('Id da mensagem'),
          pin: z.boolean().default(true).describe('true fixa, false desafixa'),
          days: z.enum(['1', '7', '30']).default('7').describe('Por quanto tempo fica fixada'),
          instance: instanceParam,
        },
        annotations: { ...WRITE, idempotentHint: true },
      },
      wrap(async ({ message_id, pin, days, instance }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.pinMessage({ id: message_id, pin, duration: Number(days) });
        return clean({ pinned: pin, days: pin ? Number(days) : undefined, instance: inst.name, message_id, status: r?.status });
      }),
    );

    server.registerTool(
      'create_group',
      {
        title: 'Criar grupo',
        description:
          'Cria um grupo no WhatsApp a partir de uma instância, que entra como dona do grupo. As pessoas são adicionadas e avisadas na hora: ' +
          'antes, mostre ao usuário o nome do grupo, cada participante (nome e número) e a instância, e só crie depois do ok dele. ' +
          'Não manda mensagem no grupo. Se a instância já tiver um grupo com o mesmo nome, nada é criado e volta created: false com o grupo existente. ' +
          'A resposta traz quem entrou (members) e quem não pôde ser adicionado (notAdded): conte ao usuário. ' +
          'Se der erro de rede, veja list_groups com refresh: true antes de repetir.',
        inputSchema: {
          name: z.string().trim().min(1).max(100).describe('Nome do grupo'),
          participants: z.array(z.string()).min(1).max(50).describe('Números com DDI, ex.: 5511999999999. Não precisa incluir o número da instância'),
          instance: instanceParam,
          allow_same_name: z.boolean().default(false).describe('Criar mesmo que já exista um grupo com esse nome nesta instância (só se o usuário pedir)'),
        },
        annotations: WRITE,
      },
      wrap(async ({ name, participants, instance, allow_same_name }) => {
        const numbers = [...new Set(participants.map((n) => (String(n).includes('@') ? String(n).trim() : String(n).replace(/\D/g, ''))))];
        const bad = participants.filter((n) => !String(n).includes('@') && !/^\d{8,15}$/.test(String(n).replace(/\D/g, '')));
        if (bad.length) throw new Error(`Número inválido (use DDI + número): ${bad.join(', ')}. Nada foi criado.`);
        const inst = await registry.get(instance);
        const norm = (s) => String(s || '').trim().toLowerCase();
        const key = `${inst.name}|${norm(name)}`;
        if (creatingGroups.has(key)) throw new Error(`O grupo "${name}" já está sendo criado em ${inst.name}. Veja list_groups com refresh: true daqui a pouco, sem repetir.`);
        creatingGroups.add(key);
        try {
          if (!allow_same_name) {
            const found = await inst.client.listGroups({ search: name, limit: 200, force: true });
            const same = (found?.groups || []).filter((g) => norm(g.Name) === norm(name));
            if (same.length) {
              return { created: false, instance: inst.name, reason: 'Já existe grupo com esse nome nesta instância; nada foi criado.', existing: same.map(formatGroupSummary) };
            }
          }
          const r = await inst.client.createGroup({ name, participants: numbers });
          const g = r?.group || r || {};
          const all = Array.isArray(g.Participants) ? g.Participants : [];
          const notAdded = [...new Set([...(r?.failed || []), ...all.filter((p) => p.Error).map((p) => p.PhoneNumber || p.JID)])];
          return {
            ...clean({ created: true, instance: inst.name, group_id: g.JID, name: g.Name || name, members: all.filter((p) => !p.Error).map(formatMember) }),
            notAdded,
          };
        } finally {
          creatingGroups.delete(key);
        }
      }),
    );

    server.registerTool(
      'update_group_members',
      {
        title: 'Gerenciar participantes do grupo',
        description:
          'Adiciona, remove, promove a admin, tira de admin, aprova ou recusa pedidos de entrada num grupo (o número precisa ser admin). ' +
          'Isso aparece para o grupo todo: diga ao usuário quem e o quê e só faça depois do ok dele.',
        inputSchema: {
          group_id: z.string().describe('Id do grupo (…@g.us)'),
          action: z.enum(['add', 'remove', 'promote', 'demote', 'approve', 'reject']),
          participants: z.array(z.string()).min(1).max(50).describe('Números com DDI'),
          instance: instanceParam,
        },
        annotations: { ...WRITE, destructiveHint: true },
      },
      wrap(async ({ group_id, action, participants, instance }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.updateParticipants({
          groupjid: toChatId(group_id),
          action,
          participants: participants.map((n) => (String(n).includes('@') ? n : String(n).replace(/\D/g, ''))),
        });
        return clean({ done: true, instance: inst.name, group_id: toChatId(group_id), action, result: r?.participants || r?.result || r });
      }),
    );

    server.registerTool(
      'save_contact',
      {
        title: 'Salvar contato na agenda',
        description: 'Salva um número na agenda do próprio WhatsApp com um nome. Não envia nada para ninguém.',
        inputSchema: {
          phone: z.string().describe('Telefone com DDI'),
          name: z.string().min(1).max(100),
          instance: instanceParam,
        },
        annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
      },
      wrap(async ({ phone, name, instance }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.addContact({ number: String(phone).replace(/\D/g, ''), name });
        return clean({ saved: true, instance: inst.name, phone: String(phone).replace(/\D/g, ''), name, status: r?.status });
      }),
    );

    server.registerTool(
      'update_chat',
      {
        title: 'Organizar conversa',
        description:
          'Organiza uma conversa no próprio WhatsApp: marcar como lida, fixar, arquivar ou silenciar. Não envia nada para ninguém. Informe só o que quer mudar.',
        inputSchema: {
          chat_id: z.string(),
          read: z.boolean().optional().describe('true = marcar a conversa toda como lida'),
          pin: z.boolean().optional(),
          archive: z.boolean().optional(),
          mute: z.enum(['off', '8h', '1week', 'always']).optional(),
          instance: instanceParam,
        },
        annotations: { ...WRITE, openWorldHint: false, idempotentHint: true },
      },
      wrap(async ({ chat_id, read, pin, archive, mute, instance }) => {
        const inst = await registry.get(instance);
        const number = toChatId(chat_id);
        const done = {};
        if (read !== undefined) done.read = (await inst.client.readChat(number, read), read);
        if (pin !== undefined) done.pin = (await inst.client.pinChat(number, pin), pin);
        if (archive !== undefined) done.archive = (await inst.client.archiveChat(number, archive), archive);
        if (mute !== undefined) done.mute = (await inst.client.muteChat(number, { off: 0, '8h': 8, '1week': 168, always: -1 }[mute]), mute);
        if (!Object.keys(done).length) throw new Error('Nada para mudar: informe read, pin, archive ou mute.');
        return { instance: inst.name, chat: number, ...done };
      }),
    );

    server.registerTool(
      'send_message',
      {
        title: 'Enviar mensagem',
        description:
          'Envia uma mensagem de texto para um grupo ou contato do WhatsApp, pela instância indicada. Pode responder (citar) uma mensagem específica. ' +
          'Mostre o texto ao usuário e confirme antes de enviar. Em grupos, "@5511999999999" no texto vira menção. ' +
          'Antes de enviar confere sozinho se a pessoa mandou algo depois da última mensagem que você leu; se mandou, nada é enviado e volta held: true com as mensagens novas. ' +
          'Se a chamada for interrompida ou voltar com erro vazio, chame de novo com os mesmos argumentos: a mesma mensagem não sai duas vezes.',
        inputSchema: {
          chat_id: z.string().describe('Id do grupo (…@g.us) ou número do contato com DDI'),
          text: z.string().min(1).max(4096).describe('Texto da mensagem (aceita *negrito*, _itálico_, ~riscado~)'),
          instance: instanceParam,
          reply_to_message_id: z.string().optional().describe('Id da mensagem a ser respondida/citada'),
          mentions: z.string().optional().describe('Números para mencionar, separados por vírgula, ou "all" para todos do grupo'),
          typing_seconds: z.number().int().min(0).max(20).optional().describe('Mostra "digitando..." por alguns segundos antes de enviar'),
          check_new_since: checkParam,
          force: forceParam,
          repeat: z
            .boolean()
            .default(false)
            .describe('Mandar de novo um texto idêntico ao que acabou de sair nesta conversa. Sem isso, o mesmo texto pedido outra vez em até 10 min é tratado como repetição da chamada e não sai em dobro.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      wrap(async ({ chat_id, text, instance, reply_to_message_id, mentions, typing_seconds, check_new_since, force, repeat }) => {
        const inst = await registry.get(instance);
        const payload = clean({
          number: toChatId(chat_id),
          text,
          replyid: reply_to_message_id,
          mentions,
          linkPreview: true,
          delay: typing_seconds ? typing_seconds * 1000 : undefined,
        });
        const { held, check } = await freshCheck(inst, chat_id, check_new_since, force);
        if (held) return { ...held, ...sameTextNote(inst.name, payload) };
        const o = await outbox.send({ inst, payload, force, repeat });
        const r = delivery(o, { freshCheck: check });
        return r.sent ? { ...r, id: o.messageId } : r;
      }),
    );

    server.registerTool(
      'react_to_message',
      {
        title: 'Reagir a mensagem',
        description: 'Reage a uma mensagem com um emoji (ou remove a reação com emoji vazio).',
        inputSchema: {
          chat_id: z.string().describe('Id do grupo ou contato onde está a mensagem'),
          message_id: z.string().describe('Id da mensagem'),
          emoji: z.string().max(16).describe('Emoji da reação, ex.: 👍. Vazio remove.'),
          instance: instanceParam,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      wrap(async ({ chat_id, message_id, emoji, instance }) => {
        const inst = await registry.get(instance);
        await inst.client.react({ number: toChatId(chat_id), id: message_id, text: emoji });
        return { reacted: true, instance: inst.name, message_id, emoji };
      }),
    );

    server.registerTool(
      'mark_as_read',
      {
        title: 'Marcar como lidas',
        description: 'Marca uma ou mais mensagens como lidas no WhatsApp.',
        inputSchema: {
          message_ids: z.array(z.string()).min(1).max(100).describe('Ids das mensagens'),
          instance: instanceParam,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      wrap(async ({ message_ids, instance }) => {
        const inst = await registry.get(instance);
        await inst.client.markRead(message_ids);
        return { instance: inst.name, markedAsRead: message_ids.length };
      }),
    );
  }

  if (instanceAdmin?.enabled) {
    server.registerTool(
      'list_instances',
      {
        title: 'Todas as instâncias do servidor uazapi',
        description:
          'Lista TODAS as instâncias (números) do servidor uazapi, com status ' +
          '(connected, connecting, disconnected), número, nome do perfil e última desconexão. Com "instance", mostra só ela (status ao vivo). ' +
          'Também mostra o vigia de quedas (watch).',
        inputSchema: { instance: z.string().optional().describe('Nome (ou parte do nome) de uma instância para ver só ela') },
        annotations: READ,
      },
      wrap(async ({ instance }) => {
        if (instance) {
          const inst = await instanceAdmin.find(instance);
          const live = await instanceAdmin.status(inst).catch((err) => ({ error: err.message }));
          return clean({ ...instanceAdmin.summary(inst), status: live.status || inst.status, connected: live.connected ?? inst.status === 'connected', number: live.number || instanceAdmin.summary(inst).number, error: live.error });
        }
        const list = await instanceAdmin.listRaw();
        return { count: list.length, instances: list.map((i) => clean(instanceAdmin.summary(i))), watch: clean(instanceAdmin.watchStatus()) };
      }),
    );

    server.registerTool(
      'connect_instance',
      {
        title: 'Conectar/reconectar instância (QR Code ou código)',
        description:
          'Gera a conexão de uma instância ao WhatsApp. Sem "phone": QR Code. Devolve connectUrl, uma página que mostra o QR Code e se renova sozinha ' +
          '(abra num computador e escaneie com o celular da conta em WhatsApp > Aparelhos conectados > Conectar aparelho), e qrImageUrl (o QR atual em PNG, ' +
          'para mandar como imagem). Com "phone" (DDI+DDD+número da conta que vai conectar): devolve um código de pareamento de 8 caracteres para digitar ' +
          'no celular (Conectar aparelho > Conectar com número de telefone). Se a instância já estiver conectada, só avisa. O link vale link_minutes (padrão 60).',
        inputSchema: {
          instance: z.string().describe('Nome (ou parte do nome) da instância, veja list_instances'),
          phone: z.string().optional().describe('Número da conta do WhatsApp que vai conectar, com DDI (ex.: 5562999999999), para usar código de pareamento'),
          link_minutes: z.number().int().min(5).max(1440).default(60).describe('Validade do link da página do QR Code, em minutos'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      async ({ instance, phone, link_minutes }) => {
        try {
          const inst = await instanceAdmin.find(instance);
          const before = await instanceAdmin.status(inst);
          if (before.connected) return ok(clean({ instance: inst.name, alreadyConnected: true, status: 'connected', profileName: before.profileName, number: before.number }));
          const s = await instanceAdmin.startConnect(inst, phone);
          const link = instanceAdmin.connectLink(inst.name, link_minutes);
          const data = clean({
            instance: inst.name,
            status: s.status,
            connected: s.connected || undefined,
            paircode: phone ? s.paircode || 'a uazapi não devolveu código; tente de novo ou use o QR Code' : undefined,
            connectUrl: link.connectUrl,
            qrImageUrl: phone ? undefined : link.qrImageUrl,
            linkExpiresInMinutes: link.expiresInMinutes,
            howTo: phone
              ? 'No celular da conta: WhatsApp > Aparelhos conectados > Conectar aparelho > Conectar com número de telefone, e digite o código.'
              : 'Abra connectUrl num computador (ou outra tela) e escaneie com o celular da conta: WhatsApp > Aparelhos conectados > Conectar aparelho. O QR se renova sozinho na página.',
            note: 'O QR Code expira em cerca de 1 minuto; a página gera outro sozinha. Confira depois com list_instances.',
          });
          const content = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
          if (!phone && s.qrcode) content.push({ type: 'image', data: s.qrcode.replace(/^data:image\/\w+;base64,/, ''), mimeType: 'image/png' });
          return { content };
        } catch (err) {
          console.error('[tool] erro:', err?.message || err);
          return fail(err);
        }
      },
    );

    server.registerTool(
      'create_instance',
      {
        title: 'Criar instância',
        description:
          'Cria uma instância nova no servidor uazapi (um número novo a conectar) e devolve o link do QR Code para conectar. ' +
          'Assim que conectar, ela já aparece nas ferramentas de mensagem (todas as instâncias do servidor aparecem para o dono).',
        inputSchema: {
          name: z.string().min(2).max(60).describe('Nome da instância (ex.: "hellen vindi")'),
          link_minutes: z.number().int().min(5).max(1440).default(60),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      wrap(async ({ name, link_minutes }) => {
        const created = await instanceAdmin.create(name);
        const link = instanceAdmin.connectLink(created.name, link_minutes);
        return { created: true, ...created, connectUrl: link.connectUrl, qrImageUrl: link.qrImageUrl, linkExpiresInMinutes: link.expiresInMinutes };
      }),
    );

    server.registerTool(
      'disconnect_instance',
      {
        title: 'Desconectar instância (logout)',
        description:
          'Desconecta (faz logout) uma instância do WhatsApp. A instância continua existindo e pode ser conectada de novo com connect_instance, ' +
          'mas para tudo nela até alguém escanear o QR Code de novo. Só chame depois que o usuário confirmar explicitamente.',
        inputSchema: { instance: z.string().describe('Nome da instância') },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      },
      wrap(async ({ instance }) => {
        const inst = await instanceAdmin.find(instance);
        await instanceAdmin.disconnect(inst);
        return { disconnected: true, instance: inst.name };
      }),
    );

    server.registerTool(
      'delete_instance',
      {
        title: 'Remover instância (permanente)',
        description:
          'REMOVE uma instância do servidor uazapi para sempre (desconecta e apaga; não dá para desfazer). Só chame depois que o usuário confirmar ' +
          'explicitamente essa instância. "confirm_name" precisa ser o nome EXATO da instância (veja list_instances).',
        inputSchema: {
          instance: z.string().describe('Nome da instância'),
          confirm_name: z.string().describe('Repita o nome exato da instância para confirmar'),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      wrap(async ({ instance, confirm_name }) => {
        const inst = await instanceAdmin.find(instance);
        if (String(confirm_name).trim() !== inst.name) throw new Error(`Confirmação não bate: o nome exato é "${inst.name}". Nada foi removido.`);
        await instanceAdmin.remove(inst);
        return { deleted: true, instance: inst.name };
      }),
    );
  }

  // ---------- Ligações ----------
  const fmtCall = (c) => {
    const d = describeCall(c);
    return clean({
      id: c.id,
      instance: c.instance,
      direction: c.direction === 'incoming' ? 'recebida' : 'feita',
      viaMcp: c.viaApi || undefined,
      to: c.direction === 'incoming' ? undefined : (c.number || String(c.peer || '').split('@')[0]),
      from: c.direction === 'incoming' ? String(c.peer || '').split('@')[0] : undefined,
      contact: c.contactName,
      status: d.status,
      result: d.label,
      final: d.final || false,
      answered: ['answered', 'answered_elsewhere', 'in_progress'].includes(d.status) ? true : d.final ? false : undefined,
      talkSeconds: c.duration || undefined,
      requestedAt: c.requestedAt ? fmtTime(Date.parse(c.requestedAt)) : undefined,
      ringingAt: c.offeredAt ? fmtTime(Date.parse(c.offeredAt)) : undefined,
      answeredAt: c.acceptedAt ? fmtTime(Date.parse(c.acceptedAt)) : undefined,
      endedAt: c.endedAt ? fmtTime(Date.parse(c.endedAt)) : undefined,
      endReason: c.endReason,
      audio: c.audio,
      ringLimitSeconds: c.callDuration,
      hangUpOnAnswer: c.hangupOnAnswer || undefined,
      hungUpAt: c.hangupAt ? fmtTime(Date.parse(c.hangupAt)) : undefined,
      hangUpError: c.hangupError,
      callId: c.callId,
      confirmedByWhatsApp: c.confirmed,
    });
  };

  if (calls) {
    server.registerTool(
      'call_status',
      {
        title: 'Situação de uma ligação',
        description:
          'Diz o que aconteceu com uma ligação: tocando, atendida (e quanto tempo durou), recusada, não atendida/perdida, indisponível etc., com os horários. ' +
          'Use o "id" devolvido por make_call, ou passe só o número para ver a última ligação com ele. Vem dos eventos de ligação do WhatsApp; ' +
          'o resultado final (com a duração) chega alguns segundos depois que a ligação termina. Não traz o áudio: não dá para ouvir o que a pessoa falou.',
        inputSchema: {
          id: z.string().optional().describe('Id devolvido por make_call (ou o callId do WhatsApp)'),
          number: z.string().optional().describe('Número do contato com DDI, para ver a última ligação com ele'),
          instance: instanceParam,
          wait_seconds: z.number().int().min(0).max(55).default(0).describe('Espera até este tempo por um resultado final antes de responder'),
        },
        annotations: READ,
      },
      wrap(async ({ id, number, instance, wait_seconds }) => {
        let c = id ? calls.get(id) : null;
        if (!c && number) c = calls.list({ number, instance: instance ? (await registry.get(instance)).name : undefined, limit: 1 })[0] || null;
        if (!c) throw new Error(id ? `Ligação ${id} não encontrada.` : 'Informe "id" (de make_call) ou "number".');
        if (wait_seconds && !describeCall(c).final) c = await calls.waitFor(c.id, wait_seconds);
        const out = fmtCall(c);
        if (!c.events?.length && c.viaApi && Date.now() - Date.parse(c.requestedAt) > 60_000) {
          out.note = 'Nenhum evento de ligação chegou ainda. Confira se o número está no WhatsApp e se a instância está conectada (whatsapp_status).';
        }
        return out;
      }),
    );

    server.registerTool(
      'list_calls',
      {
        title: 'Ligações recentes',
        description:
          'Lista as ligações recentes (feitas pelo MCP, feitas no celular e recebidas) com a situação de cada uma: atendida, recusada, perdida etc. ' +
          'Só aparecem ligações que aconteceram depois que os eventos de ligação foram ligados no servidor.',
        inputSchema: {
          instance: instanceParam,
          number: z.string().optional().describe('Filtrar por número do contato'),
          direction: z.enum(['all', 'outgoing', 'incoming']).default('all'),
          limit: z.number().int().min(1).max(100).default(20),
        },
        annotations: READ,
      },
      wrap(async ({ instance, number, direction, limit }) => {
        const name = instance ? (await registry.get(instance)).name : undefined;
        const list = calls.list({ instance: name, number, direction, limit });
        return { count: list.length, calls: list.map(fmtCall), events: clean(calls.status()) };
      }),
    );
  }

  if (calls && allowSend) {
    server.registerTool(
      'make_call',
      {
        title: 'Fazer ligação (toque ou áudio)',
        description:
          'Liga para um contato do WhatsApp pela instância indicada. ANTES de chamar, confirme com o usuário o número, a instância e o áudio: ' +
          'cada ligação precisa do ok explícito dele, como uma mensagem. Sem áudio é só um TOQUE: o telefone toca, mas não há voz nos dois sentidos ' +
          'e, por padrão, desliga assim que a pessoa atende (hang_up_on_answer), para ela ver a mensagem rápido; se ninguém atender, cai sozinha em ' +
          'ring_seconds (padrão 30). Use para chamar atenção para uma mensagem importante ou quando a pessoa demora a responder. Com áudio (audio_url ou audio_message_id), o áudio ' +
          'toca quando a pessoa atende e a ligação cai quando ele termina. Não dá para ouvir nem gravar o que a pessoa fala. A resposta da uazapi é só ' +
          '"pedido aceito"; para saber se tocou/foi atendida, use call_status com o id devolvido (ou wait_seconds aqui).',
        inputSchema: {
          number: z.string().describe('Número do contato com DDI (ex.: 5562999999999). Não liga para grupos.'),
          instance: instanceParam,
          ring_seconds: z
            .number()
            .int()
            .min(5)
            .max(600)
            .optional()
            .describe('Duração máxima da ligação em segundos (a ligação cai sozinha). Padrão: 30 sem áudio; sem limite com áudio (cai no fim do áudio).'),
          audio_url: z
            .string()
            .optional()
            .describe('Áudio para tocar quando atenderem: link http(s) público, data URI ou base64 (MP3, WAV ou OGG/Opus, até 25 MB)'),
          audio_message_id: z.string().optional().describe('Id de uma mensagem de áudio do WhatsApp (de read_messages) para tocar na ligação'),
          hang_up_on_answer: z.boolean().optional().describe('Desligar assim que a pessoa atender (o "toque"). Padrão: sim sem áudio, não com áudio.'),
          wait_seconds: z.number().int().min(0).max(55).default(0).describe('Espera até este tempo pelo resultado (atendeu, recusou...) antes de responder'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      wrap(async ({ number, instance, ring_seconds, audio_url, audio_message_id, hang_up_on_answer, wait_seconds }) => {
        if (String(number).includes('@g.us')) throw new Error('Não dá para ligar para grupo.');
        if (audio_url && audio_message_id) throw new Error('Use audio_url ou audio_message_id, não os dois.');
        const inst = await registry.get(instance);
        let fileUrl = audio_url;
        if (audio_message_id) {
          const r = await inst.client.download({ id: audio_message_id, generate_mp3: true });
          fileUrl = r?.fileURL;
          if (!fileUrl) throw new Error('Não consegui o link do áudio dessa mensagem.');
        }
        const { item, raw: r } = await calls.dial(inst, {
          number,
          ringSeconds: ring_seconds,
          fileUrl,
          hangupOnAnswer: hang_up_on_answer,
          audioLabel: audio_message_id ? `mensagem ${audio_message_id}` : 'link',
        });
        const c = wait_seconds ? await calls.waitFor(item.id, wait_seconds) : item;
        return clean({
          called: true,
          ...fmtCall(c),
          uazapi: r?.response,
          audioPlayback: r?.audio?.playback,
          next: describeCall(c).final ? undefined : `Use call_status com id "${item.id}" para ver se tocou e se a pessoa atendeu.`,
        });
      }),
    );

    server.registerTool(
      'reject_call',
      {
        title: 'Recusar ligação recebida',
        description:
          'Recusa uma ligação que está chegando agora na instância. Sem number/call_id, recusa a ligação que está tocando. ' +
          'Só chame quando o usuário pedir.',
        inputSchema: {
          instance: instanceParam,
          number: z.string().optional().describe('Número de quem está ligando (DDI + número)'),
          call_id: z.string().optional().describe('callId da ligação (de list_calls)'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      wrap(async ({ instance, number, call_id }) => {
        const inst = await registry.get(instance);
        const r = await inst.client.rejectCall(clean({ number: number ? String(number).split('@')[0].replace(/\D/g, '') : undefined, id: call_id }));
        return clean({ rejected: true, instance: inst.name, response: r?.response || r?.message });
      }),
    );
  }

  if (calls && nudges && allowSend) {
    const fmtNudge = (n) =>
      clean({
        id: n.id,
        status: n.status,
        instance: n.instance,
        chat: n.chatId,
        calling: n.callNumber,
        message: n.messageId,
        attempts: `${n.attemptsDone}/${n.attempts}`,
        intervalSeconds: n.intervalSeconds,
        nextAttemptAt: n.nextAttemptAt ? fmtTime(Date.parse(n.nextAttemptAt)) : undefined,
        finalWaitMinutes: n.finalText ? (n.finalWaitSeconds ?? 300) / 60 : undefined,
        finalAt: n.finalAt && n.status === 'waiting_final' ? fmtTime(Date.parse(n.finalAt)) : undefined,
        reminderText: n.reminderText,
        finalText: n.finalText,
        reminderSentId: n.reminderMessageId,
        finalSentId: n.finalMessageId,
        startedAt: fmtTime(Date.parse(n.createdAt)),
        calls: n.callIds?.map((id) => {
          const c = calls.get(id);
          return c ? `${fmtTime(Date.parse(c.requestedAt))}: ${describeCall(c).label}` : id;
        }),
        log: n.log?.map((l) => `${fmtTime(Date.parse(l.at))} ${l.text}`),
        error: n.error,
        note: n.note,
      });

    server.registerTool(
      'nudge',
      {
        title: 'Dar um toque (ligar e lembrar de uma mensagem)',
        description:
          'Padrão para notificar alguém rápido sobre uma mensagem que espera resposta (ex.: precisa de uma informação para terminar uma tarefa, ' +
          'ou a pessoa está demorando a responder). Roda sozinho no servidor, sem precisar acompanhar: ' +
          '1) liga para a pessoa (só toque, sem voz) e DESLIGA assim que ela atende; 2) logo que ela atende, responde CITANDO message_id com reminder_text ' +
          '(lembrete curto, ex.: "olha aqui 👆"), para ela entender que a ligação era sobre aquilo; 3) se não atender, espera a ligação cair, espera ' +
          'interval_minutes e liga de novo, até attempts tentativas (padrão 3); se atender em qualquer toque, não liga mais; 4) depois do último toque sem atender, ' +
          'espera final_wait_minutes (padrão 5) e, se ela ainda não respondeu, manda final_text citando a mesma mensagem. ' +
          'Para sozinho se a pessoa responder na conversa (confere também durante as esperas). ANTES de chamar: mostre ao usuário quem vai receber as ligações, de qual instância, ' +
          'o lembrete e a mensagem final (escritos no jeito daquele número, veja get_style) e só chame depois do ok explícito dele; esse ok vale para a sequência toda. ' +
          'Acompanhe com list_nudges; cancel_nudge para no meio.',
        inputSchema: {
          chat_id: z.string().describe('Conversa onde está a mensagem pendente: número do contato com DDI ou id do grupo (…@g.us)'),
          message_id: z.string().describe('Id da mensagem que espera resposta (a que será citada no lembrete)'),
          instance: instanceParam,
          call_number: z.string().optional().describe('Número para ligar (DDI + número). Padrão: o da conversa. Obrigatório se chat_id for grupo.'),
          reminder_text: z.string().min(1).max(1000).describe('Lembrete mandado citando a mensagem assim que a pessoa atende'),
          final_text: z.string().max(1000).optional().describe('Mensagem final citando a mensagem, se depois das tentativas ela não respondeu'),
          attempts: z.number().int().min(1).max(5).default(3).describe('Quantas ligações no máximo'),
          interval_minutes: z.number().min(0.5).max(30).default(2).describe('Espera entre uma ligação que não foi atendida e a próxima'),
          ring_seconds: z.number().int().min(10).max(60).default(30).describe('Quanto tempo cada ligação toca antes de cair'),
          final_wait_minutes: z.number().min(0).max(60).default(5).describe('Depois do último toque sem atender, quanto esperar antes da mensagem final'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      },
      wrap(async ({ chat_id, message_id, instance, call_number, reminder_text, final_text, attempts, interval_minutes, ring_seconds, final_wait_minutes }) => {
        const inst = await registry.get(instance);
        const chatId = toChatId(chat_id);
        const isGroup = chatId.endsWith('@g.us');
        if (isGroup && !call_number) throw new Error('Em grupo, informe call_number (o número da pessoa que vai receber as ligações).');
        const callNumber = call_number || chatId;
        const n = nudges.start({
          instance: inst.name,
          chatId,
          callNumber,
          messageId: message_id,
          reminderText: reminder_text,
          finalText: final_text,
          attempts,
          intervalSeconds: Math.round(interval_minutes * 60),
          ringSeconds: ring_seconds,
          finalWaitSeconds: Math.round(final_wait_minutes * 60),
        });
        return { started: true, ...fmtNudge(n), next: `Rodando no servidor. Veja com list_nudges (id "${n.id}").` };
      }),
    );

    server.registerTool(
      'list_nudges',
      {
        title: 'Toques em andamento e recentes',
        description: 'Mostra os toques (nudge): em andamento, atendidos (lembrete mandado), respondidos, sem resposta (mensagem final mandada) ou cancelados, com cada ligação.',
        inputSchema: {
          id: z.string().optional(),
          active_only: z.boolean().default(false),
          limit: z.number().int().min(1).max(50).default(10),
        },
        annotations: READ,
      },
      wrap(async ({ id, active_only, limit }) => {
        if (id) {
          const n = nudges.get(id);
          if (!n) throw new Error(`Toque ${id} não encontrado.`);
          return fmtNudge(n);
        }
        const list = nudges.list({ active: active_only, limit });
        return { count: list.length, nudges: list.map(fmtNudge) };
      }),
    );

    server.registerTool(
      'cancel_nudge',
      {
        title: 'Cancelar toque',
        description: 'Para um toque em andamento (não liga mais e não manda a mensagem final).',
        inputSchema: { id: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      wrap(async ({ id }) => {
        const n = nudges.cancel(id);
        if (!n) throw new Error(`Toque ${id} não encontrado.`);
        return { id, status: n.status };
      }),
    );
  }

  if (skill) {
    server.registerTool(
      'vindi__skill',
      {
        title: 'Skill deste MCP',
        description:
          'A skill do Claude recomendada para este MCP (o SKILL.md), com versão e changelog (mais nova primeiro). ' +
          'Compare a versão com o metadata.version da skill salva no Claude da pessoa; se for diferente, proponha a atualização com as mudanças no meio. ' +
          'sinceVersion = a versão salva (só as entradas mais novas e upToDate); includeSkill false deixa o texto do SKILL.md de fora.',
        inputSchema: {
          sinceVersion: z.string().optional().describe('Versão da skill salva no Claude (x.y.z)'),
          includeSkill: z.boolean().optional().describe('false = só versão e changelog (padrão true)'),
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      wrap(async (args) => skillAnswer(skill, args)),
    );
  }

  return server;


}
