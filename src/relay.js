// Repasse obrigatório entre grupos, por TIPO de mensagem. Cada tipo diz em quais grupos precisa
// estar e em quais NÃO deve ir. Quando Denis manda uma mensagem de um tipo num grupo obrigatório,
// depois de alguns minutos o servidor confere se ela também chegou nos outros obrigatórios; se
// faltar, cria um alerta ("repasse esquecido"). Se ela cair num grupo errado, alerta na hora
// ("grupo errado"). Nada é enviado automaticamente.
//
// RELAY_RULES (várias separadas por ";"); a primeira regra cujo gatilho bate decide o tipo:
//   "instância|tipo|gatilhos|grupos obrigatórios|grupos errados|minutos"
//   gatilhos: palavras (sem acento/maiúsculas) e/ou @imagem, @documento
//   grupos: termos contidos no nome do grupo (ex.: movimenta,pagamento)
//   ex.: "denis paraguay|comprovante|comprovante,pix,@imagem|pagamento|movimenta|15;
//         denis paraguay|transferencia|transfer|movimenta|pagamento|15;
//         denis paraguay|pedido|pedido,invoice,@documento|movimenta,pagamento||15"
// O formato antigo (4 campos) continua aceito: "instância|grupos|gatilhos|minutos" = tudo em todos.
// RELAY_SENDERS: nomes de outros remetentes que contam como "você" (ex.: "crown mobile").
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const tsMs = (v) => {
  const n = Number(v || 0);
  return n < 1e12 ? n * 1000 : n;
};
const list = (s) => String(s || '').split(',').map(norm).filter(Boolean);

export function parseRelayRules(spec) {
  const out = [];
  for (const part of String(spec || '').split(';')) {
    const f = part.split('|').map((s) => s?.trim());
    if (f.length >= 6) {
      const [instance, type, triggers, required, wrong, minutes] = f;
      if (!instance || !type || !required) continue;
      out.push({ instance, type: norm(type), triggers: list(triggers), required: list(required), wrong: list(wrong), minutes: Number(minutes) > 0 ? Number(minutes) : 15 });
    } else {
      const [instance, groups, triggers, minutes] = f;
      if (!instance || !groups) continue;
      out.push({
        instance,
        type: 'repasse',
        triggers: [...list(triggers || 'transfer,transferencia,pago,pagamento,deposito,giro,comprovante,enviado'), '@imagem', '@documento'],
        required: list(groups),
        wrong: [],
        minutes: Number(minutes) > 0 ? Number(minutes) : 15,
      });
    }
  }
  return out;
}

// Valores citados na mensagem (1.500,00 / 1500 / 2,500.50 / 1.5k não) → números inteiros ≥ 10.
export function parseAmounts(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/\d[\d.,]*\d|\d/g)) {
    let s = m[0];
    const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    let num;
    if (lastSep >= 0 && s.length - lastSep - 1 === 2) {
      num = Number(s.slice(0, lastSep).replace(/[.,]/g, '') + '.' + s.slice(lastSep + 1));
    } else {
      num = Number(s.replace(/[.,]/g, ''));
    }
    if (Number.isFinite(num) && num >= 10 && !/^\d{9,}$/.test(s)) out.add(Math.round(num));
  }
  return out;
}

const mediaKind = (m) => {
  const t = String(m?.messageType || m?.type || '');
  if (/image/i.test(t)) return 'imagem';
  if (/document/i.test(t)) return 'documento';
  return null;
};
const textOf = (m) => {
  if (m?.text) return m.text;
  const c = m?.content;
  if (c && typeof c === 'object') return c.text || c.caption || c.conversation || c.fileName || '';
  return '';
};

export function createRelay({ spec, senders = '', registry, alerts, hhmm = (t) => new Date(tsMs(t)).toISOString() }) {
  const rules = parseRelayRules(spec);
  const extraSenders = list(senders);
  const groupCache = new Map(); // inst -> { at, groups: [{jid, name}] }
  const reported = new Map(); // "inst|grupo|assinatura" -> ts
  const stats = { checks: 0, ok: 0, missing: 0, wrongGroup: 0, lastCheckAt: null, lastError: null };
  const pending = new Set();

  async function groupsOf(inst) {
    const c = groupCache.get(inst.name);
    if (c && Date.now() - c.at < 30 * 60 * 1000) return c.groups;
    const groups = [];
    for (let offset = 0; offset < 1000; offset += 200) {
      const r = await inst.client.listGroups({ limit: 200, offset });
      for (const g of r?.groups || []) groups.push({ jid: g.JID, name: g.Name || g.Subject || '' });
      if (!r?.pagination?.hasMore) break;
    }
    groupCache.set(inst.name, { at: Date.now(), groups });
    return groups;
  }

  const rulesFor = (inst) => rules.filter((r) => norm(r.instance) === norm(inst.name));
  const matches = (terms, name) => terms.some((t) => norm(name).includes(t));
  const isOurs = (m) => Boolean(m?.fromMe) || (extraSenders.length > 0 && matches(extraSenders, m?.senderName || ''));

  // Qual regra (tipo) a mensagem dispara: a primeira cujo gatilho bate. byText diz se foi por palavra.
  function classify(instRules, m) {
    const text = norm(textOf(m));
    const kind = mediaKind(m);
    for (const r of instRules) {
      const word = r.triggers.find((t) => !t.startsWith('@') && text.includes(t));
      if (word) return { rule: r, byText: true };
      if (kind && r.triggers.includes(`@${kind}`)) return { rule: r, byText: false };
    }
    return null;
  }

  const once = (k) => {
    const at = reported.get(k);
    if (at && Date.now() - at < 2 * 60 * 60 * 1000) return false;
    reported.set(k, Date.now());
    return true;
  };

  async function check(inst, rule, trigger, fromGroup) {
    stats.checks++;
    stats.lastCheckAt = new Date().toISOString();
    const instRules = rulesFor(inst);
    const t0 = tsMs(trigger.messageTimestamp) || Date.now();
    const amounts = parseAmounts(textOf(trigger));
    const kind = mediaKind(trigger);
    const sig = amounts.size ? [...amounts].sort().join('+') : `${rule.type}@${Math.round(t0 / 600000)}`;
    const targets = (await groupsOf(inst)).filter((g) => g.jid !== fromGroup.jid && matches(rule.required, g.name));
    const missing = [];
    for (const g of targets) {
      let msgs = [];
      try {
        const r = await inst.client.findMessages({ chatid: g.jid, limit: 40, offset: 0 });
        msgs = r?.messages || [];
      } catch (err) {
        stats.lastError = `${new Date().toISOString()} ${g.name}: ${err.message}`;
        continue;
      }
      const near = msgs.filter((m) => isOurs(m) && Math.abs(tsMs(m.messageTimestamp) - t0) <= 45 * 60 * 1000);
      const found = near.some((m) => {
        if (amounts.size) {
          const a = parseAmounts(textOf(m));
          if ([...amounts].some((x) => a.has(x))) return true;
        }
        if (kind && mediaKind(m) === kind) return true; // mesmo comprovante/PDF perto do horário
        return classify(instRules, m)?.rule === rule;
      });
      if (!found) missing.push(g);
    }
    const fresh = missing.filter((g) => once(`${inst.name}|${g.jid}|${sig}`));
    if (!fresh.length) {
      stats.ok++;
      return null;
    }
    stats.missing++;
    const what = textOf(trigger) ? `"${textOf(trigger).slice(0, 160)}"` : `[${kind || 'mídia'}]`;
    const alert = alerts?.add({
      instance: inst.name,
      chatId: fromGroup.jid,
      chatName: fromGroup.name,
      messageId: `relay-${trigger.messageid || trigger.id}`,
      sender: 'Denis (você)',
      text: textOf(trigger) || `[${kind || 'mídia'}]`,
      identifiers: [],
      kinds: ['repasse esquecido'],
      changeLanguage: false,
      source: 'repasse',
      reason: `${rule.type === 'repasse' ? 'Você mandou' : `Você mandou um(a) ${rule.type}`} ${what} em "${fromGroup.name}" às ${hhmm(trigger.messageTimestamp)}, mas não encontrei em: ${fresh.map((g) => `"${g.name}"`).join(', ')} (conferido ${rule.minutes} min depois).`,
    });
    console.warn(`[repasse] ${inst.name}: ${rule.type} de "${fromGroup.name}" não encontrado(a) em ${fresh.length} grupo(s): ${fresh.map((g) => g.name).join(', ')}`);
    return alert;
  }

  async function wrongGroup(inst, rule, m, g) {
    const id = m.messageid || m.id;
    if (!once(`${inst.name}|errado|${id}`)) return null;
    stats.wrongGroup++;
    const right = (await groupsOf(inst)).filter((x) => matches(rule.required, x.name)).map((x) => `"${x.name}"`);
    const what = textOf(m) ? `"${textOf(m).slice(0, 160)}"` : `[${mediaKind(m) || 'mídia'}]`;
    console.warn(`[repasse] ${inst.name}: ${rule.type} no grupo errado "${g.name}"`);
    return alerts?.add({
      instance: inst.name,
      chatId: g.jid,
      chatName: g.name,
      messageId: `wrong-${id}`,
      sender: 'Denis (você)',
      text: textOf(m) || `[${mediaKind(m) || 'mídia'}]`,
      identifiers: [],
      kinds: ['grupo errado'],
      changeLanguage: false,
      source: 'repasse',
      reason: `Parece um(a) ${rule.type} ${what}, mandado(a) em "${g.name}" às ${hhmm(m.messageTimestamp)}, que não é grupo de ${rule.type}. Esse tipo vai em: ${right.join(', ') || '(nenhum grupo encontrado)'}.`,
    });
  }

  // Chamado para cada mensagem de grupo recebida pelo webhook.
  async function onMessage(inst, m, chatId) {
    const instRules = rulesFor(inst);
    if (!instRules.length || !isOurs(m) || !chatId.endsWith('@g.us')) return;
    const hit = classify(instRules, m);
    if (!hit) return;
    const { rule } = hit;
    const g = (await groupsOf(inst)).find((x) => x.jid === chatId);
    if (!g) return;
    const isRequired = matches(rule.required, g.name);
    // Grupo errado só por palavra (uma foto solta no grupo errado pode ser outra coisa).
    if (!isRequired && hit.byText && matches(rule.wrong, g.name)) return wrongGroup(inst, rule, m, g);
    if (!isRequired) return;
    const others = (await groupsOf(inst)).filter((x) => x.jid !== g.jid && matches(rule.required, x.name));
    if (!others.length) return; // tipo que vai num grupo só (ex.: transferência)
    const key = `${inst.name}|${m.messageid || m.id}`;
    if (pending.has(key)) return;
    pending.add(key);
    const t = setTimeout(() => {
      pending.delete(key);
      check(inst, rule, m, g).catch((err) => {
        stats.lastError = `${new Date().toISOString()} ${err.message}`;
        console.error(`[repasse] erro na conferência: ${err.message}`);
      });
    }, rule.minutes * 60 * 1000);
    t.unref?.();
  }

  return {
    enabled: rules.length > 0,
    onMessage,
    isOurs,
    _check: check,
    status: () => ({
      rules: rules.map((r) => ({ instance: r.instance, type: r.type, triggers: r.triggers, mustBeIn: r.required, neverIn: r.wrong, checkAfterMinutes: r.minutes })),
      alsoCountsAsYou: extraSenders,
      waiting: pending.size,
      ...stats,
    }),
    // Grupos envolvidos (obrigatórios de algum tipo) da instância.
    async groupsFor(inst) {
      const instRules = rulesFor(inst);
      if (!instRules.length) return [];
      return (await groupsOf(inst)).filter((g) => instRules.some((r) => matches(r.required, g.name)));
    },
    async layout(inst) {
      const gs = await groupsOf(inst);
      return rulesFor(inst).map((r) => `${r.type} → ${gs.filter((g) => matches(r.required, g.name)).map((g) => g.name).join(' + ') || 'nenhum'}`);
    },
  };
}
