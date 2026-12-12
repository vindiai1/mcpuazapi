// Repasse obrigatório: certas mensagens (ex.: transferência/comprovante) precisam ser mandadas em
// TODOS os grupos de um conjunto. Quando Denis manda uma delas num grupo do conjunto, depois de
// alguns minutos o servidor confere se ela também chegou nos outros; se faltar algum, cria um
// alerta ("repasse esquecido"). Nada é enviado automaticamente.
//
// RELAY_RULES="instância|termos dos grupos|palavras-gatilho|minutos" (várias separadas por ";")
//   ex.: "denis paraguay|movimenta,pagamento|transfer,transferencia,pago,deposito,giro,comprovante|15"
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const tsMs = (v) => {
  const n = Number(v || 0);
  return n < 1e12 ? n * 1000 : n;
};

export function parseRelayRules(spec) {
  const out = [];
  for (const part of String(spec || '').split(';')) {
    const [instance, groups, triggers, minutes] = part.split('|').map((s) => s?.trim());
    if (!instance || !groups) continue;
    const list = (s) => String(s || '').split(',').map(norm).filter(Boolean);
    out.push({
      instance,
      groupTerms: list(groups),
      triggers: list(triggers || 'transfer,transferencia,pago,pagamento,deposito,giro,comprovante,enviado'),
      minutes: Number(minutes) > 0 ? Number(minutes) : 15,
    });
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

const isMedia = (m) => /image|document/i.test(String(m?.messageType || ''));
const textOf = (m) => {
  if (m?.text) return m.text;
  const c = m?.content;
  if (c && typeof c === 'object') return c.text || c.caption || c.conversation || '';
  return '';
};

export function createRelay({ spec, registry, alerts, hhmm = (t) => new Date(tsMs(t)).toISOString() }) {
  const rules = parseRelayRules(spec);
  const groupCache = new Map(); // inst -> { at, groups: [{jid, name}] }
  const reported = new Map(); // "inst|grupoFaltando|assinatura" -> ts
  const stats = { checks: 0, ok: 0, missing: 0, lastCheckAt: null, lastError: null };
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

  const ruleFor = (inst) => rules.find((r) => norm(r.instance) === norm(inst.name));
  const inSet = (rule, name) => rule.groupTerms.some((t) => norm(name).includes(t));
  const isTrigger = (rule, m) => isMedia(m) || rule.triggers.some((t) => norm(textOf(m)).includes(t));

  async function check(inst, rule, trigger, fromGroup) {
    stats.checks++;
    stats.lastCheckAt = new Date().toISOString();
    const t0 = tsMs(trigger.messageTimestamp) || Date.now();
    const amounts = parseAmounts(textOf(trigger));
    const sig = amounts.size ? [...amounts].sort().join('+') : `midia@${Math.round(t0 / 600000)}`;
    const targets = (await groupsOf(inst)).filter((g) => g.jid !== fromGroup.jid && inSet(rule, g.name));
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
      const near = msgs.filter((m) => m.fromMe && Math.abs(tsMs(m.messageTimestamp) - t0) <= 45 * 60 * 1000);
      const found = near.some((m) => {
        if (amounts.size) {
          const a = parseAmounts(textOf(m));
          if ([...amounts].some((x) => a.has(x))) return true;
          return isMedia(m) && !textOf(m); // comprovante sem legenda perto do horário
        }
        return isTrigger(rule, m);
      });
      if (!found) missing.push(g);
    }
    const fresh = missing.filter((g) => {
      const k = `${inst.name}|${g.jid}|${sig}`;
      const at = reported.get(k);
      if (at && Date.now() - at < 2 * 60 * 60 * 1000) return false;
      reported.set(k, Date.now());
      return true;
    });
    if (!fresh.length) {
      stats.ok++;
      return null;
    }
    stats.missing++;
    const what = textOf(trigger) ? `"${textOf(trigger).slice(0, 160)}"` : '[comprovante/imagem]';
    const alert = alerts?.add({
      instance: inst.name,
      chatId: fromGroup.jid,
      chatName: fromGroup.name,
      messageId: `relay-${trigger.messageid || trigger.id}`,
      sender: 'Denis (você)',
      text: textOf(trigger) || '[imagem/documento]',
      identifiers: [],
      kinds: ['repasse esquecido'],
      changeLanguage: false,
      source: 'repasse',
      reason: `Você mandou ${what} em "${fromGroup.name}" às ${hhmm(trigger.messageTimestamp)}, mas não encontrei em: ${fresh.map((g) => `"${g.name}"`).join(', ')} (conferido ${rule.minutes} min depois).`,
    });
    console.warn(`[repasse] ${inst.name}: mensagem de "${fromGroup.name}" não encontrada em ${fresh.length} grupo(s): ${fresh.map((g) => g.name).join(', ')}`);
    return alert;
  }

  // Chamado para cada mensagem recebida pelo webhook.
  async function onMessage(inst, m, chatId) {
    const rule = ruleFor(inst);
    if (!rule || !m?.fromMe || !chatId.endsWith('@g.us')) return;
    if (!isTrigger(rule, m)) return;
    const g = (await groupsOf(inst)).find((x) => x.jid === chatId);
    if (!g || !inSet(rule, g.name)) return;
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
    _check: check,
    status: () => ({
      rules: rules.map((r) => ({ instance: r.instance, groupsContaining: r.groupTerms, triggers: r.triggers, checkAfterMinutes: r.minutes })),
      waiting: pending.size,
      ...stats,
    }),
    async groupsFor(inst) {
      const rule = ruleFor(inst);
      if (!rule) return [];
      return (await groupsOf(inst)).filter((g) => inSet(rule, g.name));
    },
  };
}
