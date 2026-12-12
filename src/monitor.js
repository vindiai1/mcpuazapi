// Monitoramento em tempo real: recebe o webhook da uazapi, aplica o escopo de cada
// instância, espera a conversa "assentar" (debounce) e gera uma resposta sugerida,
// que fica PENDENTE até a usuária aprovar pelo Claude. Nada é enviado aqui.
import crypto from 'node:crypto';
import express from 'express';

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const TZ = process.env.TIMEZONE || 'America/Sao_Paulo';

// "denis paraguay=*;denis vindi=group:vindi;denis vindi=contact:bilal"
//   *              todas as conversas (individuais e grupos)
//   groups         todos os grupos
//   group:texto    grupos cujo nome contém "texto"
//   contact:texto  conversas individuais com contato cujo nome salvo ou nome de perfil
//                  contém "texto" (essas sugestões saem marcadas como importantes)
// Uma instância pode ter várias regras (repita "nome=regra"); basta uma bater.
// Maiúsculas e acentos são ignorados.
export function parseRules(spec) {
  const rules = [];
  for (const part of String(spec || '').split(';')) {
    const [name, rule] = part.split('=').map((s) => s?.trim());
    if (!name || !rule) continue;
    if (rule === '*') rules.push({ instance: name, kind: 'all' });
    else if (rule === 'groups') rules.push({ instance: name, kind: 'groups' });
    else if (rule.startsWith('group:')) rules.push({ instance: name, kind: 'groupName', text: rule.slice(6).trim() });
    else if (rule.startsWith('contact:')) rules.push({ instance: name, kind: 'contactName', text: rule.slice(8).trim() });
    else console.warn(`[monitor] regra ignorada (formato desconhecido): "${part.trim()}"`);
  }
  return rules;
}

function describeRule(r) {
  if (r.kind === 'all') return 'todas as conversas';
  if (r.kind === 'groups') return 'todos os grupos';
  if (r.kind === 'groupName') return `grupos com "${r.text}" no nome`;
  return `conversas com contatos com "${r.text}" no nome (importantes)`;
}

function hhmm(ms) {
  const n = Number(ms);
  const d = new Date(n < 1e12 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? '??:??' : d.toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function msgText(m) {
  if (m.text) return m.text;
  const c = m.content;
  if (c && typeof c === 'object') return c.text || c.caption || c.conversation || '';
  return '';
}

function msgLabel(m) {
  const t = msgText(m);
  const type = String(m.messageType || '');
  if (t) return t;
  if (/audio|ptt/i.test(type)) return '[áudio]';
  if (/image/i.test(type)) return '[imagem]';
  if (/video/i.test(type)) return '[vídeo]';
  if (/document/i.test(type)) return '[documento]';
  if (/sticker/i.test(type)) return '[figurinha]';
  if (/reaction/i.test(type)) return null; // reações não entram no contexto
  return `[${type || 'mensagem'}]`;
}

export function createMonitor({ config, registry, store, suggest }) {
  const rules = parseRules(config.monitorRules);
  const debounceMs = config.debounceSeconds * 1000;
  const timers = new Map(); // "inst|chat" -> timeout
  const seen = new Map(); // messageid -> ts (dedupe)
  const groupNames = new Map(); // "inst|chat" -> { name, at }
  const contactNames = new Map(); // "inst|chat" -> { names: [], at }
  const stats = { received: 0, inScope: 0, generated: 0, noReply: 0, errors: 0, lastEventAt: null, lastError: null };

  setInterval(() => {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [k, t] of seen) if (t < cutoff) seen.delete(k);
  }, 10 * 60 * 1000).unref();

  const enabled = rules.length > 0 && Boolean(config.webhookSecret);
  const rulesFor = (instanceName) => rules.filter((r) => norm(r.instance) === norm(instanceName));
  const webhookUrl = () => (config.publicUrl ? `${config.publicUrl}/webhook/uazapi/${config.webhookSecret}` : null);

  async function chatName(inst, chatId, payloadName) {
    if (payloadName) return payloadName;
    const key = `${inst.name}|${chatId}`;
    const cached = groupNames.get(key);
    if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.name;
    let name = '';
    try {
      if (chatId.endsWith('@g.us')) name = (await inst.client.groupInfo(chatId))?.Name || '';
    } catch {
      /* sem nome */
    }
    groupNames.set(key, { name, at: Date.now() });
    return name;
  }

  // Nomes do contato de uma conversa individual: nome salvo na agenda e nome de perfil.
  // Vêm do próprio webhook; se faltarem, consulta a uazapi uma vez (cache de 30 min).
  async function contactNamesOf(inst, chatId, body) {
    const key = `${inst.name}|${chatId}`;
    const c = body?.chat || {};
    const m = body?.message || {};
    const fromPayload = [c.wa_contactName, c.wa_name, c.name, c.lead_name, c.lead_fullName, m.fromMe ? '' : m.senderName].filter(Boolean);
    const cached = contactNames.get(key);
    let names = fromPayload;
    if (!names.length && cached && Date.now() - cached.at < 30 * 60 * 1000) names = cached.names;
    if (!names.length) {
      try {
        const r = await inst.client.findChats({ wa_chatid: chatId, limit: 1 });
        const chat = (r?.chats || [])[0] || {};
        names = [chat.wa_contactName, chat.wa_name, chat.name, chat.lead_name].filter(Boolean);
      } catch {
        /* sem nome */
      }
    }
    if (names.length) contactNames.set(key, { names: [...new Set([...(cached?.names || []), ...names])].slice(-6), at: Date.now() });
    return contactNames.get(key)?.names || names;
  }

  // Devolve a primeira regra que bate (ou null).
  async function matchRule(instRules, inst, chatId, isGroup, body) {
    if (!instRules.length) return null;
    if (chatId.endsWith('@broadcast') || chatId.endsWith('@newsletter') || chatId === 'status@broadcast') return null;
    // as regras de contato importante vêm primeiro, para marcar a sugestão como importante
    const ordered = [...instRules].sort((a, b) => (b.kind === 'contactName') - (a.kind === 'contactName'));
    for (const rule of ordered) {
      if (rule.kind === 'contactName') {
        if (isGroup) continue;
        const names = await contactNamesOf(inst, chatId, body);
        if (names.some((n) => norm(n).includes(norm(rule.text)))) return rule;
        continue;
      }
      if (rule.kind === 'all') return rule;
      if (!isGroup) continue;
      if (rule.kind === 'groups') return rule;
      if (norm(await chatName(inst, chatId, body?.chat?.name)).includes(norm(rule.text))) return rule;
    }
    return null;
  }

  async function generate(inst, chatId, isGroup, rule) {
    const key = `${inst.name}|${chatId}`;
    timers.delete(key);
    if (!suggest) return;
    try {
      const r = await inst.client.findMessages({ chatid: chatId, limit: 40, offset: 0 });
      const messages = (r?.messages || []).slice().sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0));
      if (!messages.length) return;
      const last = messages[messages.length - 1];
      if (last.fromMe) {
        console.log(`[monitor] ${inst.name} ${chatId}: última mensagem já é sua; nada a sugerir`);
        return;
      }
      const lines = [];
      for (const m of messages) {
        const label = msgLabel(m);
        if (label === null) continue;
        const who = m.fromMe ? 'Denis (você)' : m.senderName || m.sender || 'contato';
        lines.push(`[${hhmm(m.messageTimestamp)}] ${who}: ${label}`);
      }
      const important = rule?.kind === 'contactName';
      const name = isGroup ? await chatName(inst, chatId, '') : (contactNames.get(`${inst.name}|${chatId}`)?.names || [])[0] || '';
      const out = await suggest({
        instanceLabel: `${inst.name}${inst.profileName ? ` (${inst.profileName})` : ''}`,
        chatName: name,
        isGroup,
        transcript: lines.join('\n'),
      });
      if (!out.needsReply || !out.reply) {
        stats.noReply++;
        console.log(`[monitor] ${inst.name} "${name || chatId}": sem resposta necessária (${out.reason})`);
        return;
      }
      const item = store.add({
        instance: inst.name,
        chatId,
        chatName: name,
        isGroup,
        lastMessageId: last.messageid || last.id,
        context: lines.slice(-10),
        summary: out.summary,
        suggestion: out.reply,
        reason: out.reason,
        model: out.model,
        ...(important ? { important: true, importantReason: `contato com "${rule.text}" no nome` } : {}),
      });
      stats.generated++;
      console.log(`[monitor] sugestão ${item.id}${important ? ' (IMPORTANTE)' : ''} criada para ${inst.name} "${name || chatId}"`);
    } catch (err) {
      stats.errors++;
      stats.lastError = `${new Date().toISOString()} ${err.message}`;
      console.error(`[monitor] erro ao gerar sugestão (${inst.name} ${chatId}): ${err.message}`);
    }
  }

  function schedule(inst, chatId, isGroup, rule) {
    const key = `${inst.name}|${chatId}`;
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => generate(inst, chatId, isGroup, rule), debounceMs),
    );
  }

  async function handleEvent(body) {
    if (body?.EventType !== 'messages' || !body.message) return;
    const inst = await registry.byToken(body.token);
    if (!inst) return;
    const m = body.message;
    const chatId = m.chatid || body.chat?.wa_chatid;
    if (!chatId) return;
    const msgId = m.messageid || m.id;
    if (msgId) {
      if (seen.has(msgId)) return;
      seen.set(msgId, Date.now());
    }
    stats.received++;
    stats.lastEventAt = new Date().toISOString();
    if (m.wasSentByApi) return; // envios feitos pela API (inclusive os aprovados aqui)
    const isGroup = Boolean(m.isGroup ?? body.chat?.wa_isGroup ?? chatId.endsWith('@g.us'));
    const rule = await matchRule(rulesFor(inst.name), inst, chatId, isGroup, body);
    if (!rule) return;
    stats.inScope++;
    const key = `${inst.name}|${chatId}`;
    if (m.fromMe) {
      // Denis respondeu manualmente: cancela espera e descarta sugestão pendente dessa conversa
      clearTimeout(timers.get(key));
      timers.delete(key);
      const n = store.supersedeChat(inst.name, chatId, 'respondido manualmente');
      if (n) console.log(`[monitor] ${inst.name} ${chatId}: você respondeu; ${n} sugestão(ões) descartada(s)`);
      return;
    }
    if (/reaction/i.test(String(m.messageType || ''))) return;
    schedule(inst, chatId, isGroup, rule);
  }

  // Rota do webhook: URL secreta + token da instância no corpo precisam conferir.
  const router = express.Router();
  router.post('/webhook/uazapi/:secret', express.json({ limit: '5mb' }), (req, res) => {
    const given = Buffer.from(String(req.params.secret || ''));
    const expected = Buffer.from(String(config.webhookSecret || ''));
    if (!enabled || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
      return res.status(404).end();
    }
    res.status(200).json({ ok: true });
    handleEvent(req.body).catch((err) => console.error('[monitor] erro no webhook:', err.message));
  });

  // Cadastra (sem sobrescrever os existentes) o webhook nas instâncias monitoradas.
  async function ensureWebhooks() {
    if (!enabled) {
      console.log('[monitor] desativado (defina MONITOR_RULES e WEBHOOK_SECRET para ativar)');
      return [];
    }
    if (!suggest) console.warn('[monitor] OPENROUTER_API_KEY ausente: eventos serão recebidos, mas nenhuma sugestão será gerada');
    else suggest.resolveModel?.().catch((err) => console.error(`[ia] não foi possível escolher o modelo: ${err.message}`));
    const url = webhookUrl();
    if (!url) {
      console.error('[monitor] PUBLIC_URL desconhecida; não foi possível cadastrar o webhook');
      return [];
    }
    const results = [];
    const instanceNames = [...new Map(rules.map((r) => [norm(r.instance), r.instance])).values()];
    for (const instanceName of instanceNames) {
      const rule = { instance: instanceName };
      let inst;
      try {
        inst = await registry.get(rule.instance);
        const current = await inst.client.getWebhooks();
        const list = Array.isArray(current) ? current : current ? [current] : [];
        const mine = list.find((w) => w?.url === url);
        const others = list.filter((w) => w?.url && w.url !== url).length;
        const cfg = { url, events: ['messages'], excludeMessages: ['wasSentByApi'], enabled: true };
        if (!mine) {
          await inst.client.addWebhook(cfg);
          const after = await inst.client.getWebhooks();
          const afterList = Array.isArray(after) ? after : after ? [after] : [];
          let othersAfter = afterList.filter((w) => w?.url && w.url !== url).length;
          if (othersAfter < others) {
            // Proteção: se a uazapi substituiu em vez de adicionar, recadastra os webhooks que sumiram.
            console.error(`[monitor] ATENÇÃO: "${inst.name}" tinha ${others} outro(s) webhook(s) e ficou com ${othersAfter}; restaurando`);
            const afterUrls = new Set(afterList.map((w) => w?.url));
            for (const w of list) {
              if (!w?.url || w.url === url || afterUrls.has(w.url)) continue;
              const { url: wUrl, events, excludeMessages, addUrlEvents, addUrlTypesMessages, enabled: wEnabled } = w;
              await inst.client.addWebhook({ url: wUrl, events, excludeMessages, addUrlEvents, addUrlTypesMessages, enabled: wEnabled });
            }
            const restored = await inst.client.getWebhooks();
            othersAfter = (Array.isArray(restored) ? restored : [restored]).filter((w) => w?.url && w.url !== url).length;
          }
          console.log(`[monitor] webhook adicionado em "${inst.name}" (outros webhooks mantidos: ${othersAfter})`);
          results.push({ instance: inst.name, action: 'added', otherWebhooks: othersAfter });
        } else if (!mine.enabled || !(mine.events || []).includes('messages')) {
          await inst.client.updateWebhook({ id: mine.id, ...cfg });
          console.log(`[monitor] webhook reativado em "${inst.name}"`);
          results.push({ instance: inst.name, action: 'updated', otherWebhooks: others });
        } else {
          console.log(`[monitor] webhook já ativo em "${inst.name}" (outros webhooks: ${others})`);
          results.push({ instance: inst.name, action: 'ok', otherWebhooks: others });
        }
      } catch (err) {
        console.error(`[monitor] falha ao configurar webhook em "${rule.instance}": ${err.message}`);
        results.push({ instance: rule.instance, action: 'error', error: err.message });
      }
    }
    return results;
  }

  function status() {
    return {
      enabled,
      aiConfigured: Boolean(suggest),
      ai: suggest?.info ? suggest.info() : { provider: 'openrouter', model: null, note: 'defina OPENROUTER_API_KEY na Railway' },
      debounceSeconds: config.debounceSeconds,
      rules: rules.map((r) => ({ instance: r.instance, scope: describeRule(r) })),
      waiting: [...timers.keys()].length,
      stats,
      suggestions: store.counts(),
    };
  }

  return { router, ensureWebhooks, status, _handleEvent: handleEvent };
}
