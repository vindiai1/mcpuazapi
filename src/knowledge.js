// Base de conhecimento por cliente/sistema/grupo e alertas de pagamento, em JSON no DATA_DIR.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

function jsonFile(dataDir, name, fallback) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, name);
  let data = fallback;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* começa vazio */
  }
  return {
    get: () => data,
    set(v) {
      data = v;
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

// Entradas: { id, title, match: ["goldprime", "120363…@g.us", "*"], instance?, content, updatedAt }
// Uma entrada vale para a conversa se algum termo de "match" aparecer no nome da conversa
// (sem diferenciar maiúsculas/acentos), for igual ao id da conversa, ou for "*".
export function createKnowledge(dataDir) {
  const f = jsonFile(dataDir, 'knowledge.json', []);
  const MAX_CONTEXT = 24000;

  // Dono da instância ('owner' = dono do servidor; senão o id do convidado). Entradas sem owner são do dono do servidor.
  let ownerOfInstance = () => 'owner';
  const applies = (e, { instance, chatId, chatName }) => {
    if (e.instance && norm(e.instance) !== norm(instance)) return false;
    if ((e.owner || 'owner') !== (ownerOfInstance(instance) || 'owner')) return false;
    return (e.match || []).some((t) => t === '*' || t === chatId || (norm(t) && norm(chatName).includes(norm(t))));
  };

  return {
    list: () => f.get().map(({ content, ...rest }) => ({ ...rest, chars: content.length })),
    get: (id) => f.get().find((e) => e.id === id) || null,
    setOwnerResolver(fn) {
      ownerOfInstance = fn;
    },
    save({ id, title, match, instance, content, owner }) {
      const items = f.get();
      const terms = (Array.isArray(match) ? match : String(match || '').split(',')).map((t) => t.trim()).filter(Boolean);
      if (!terms.length) throw new Error('Informe pelo menos um termo em "match" (parte do nome do grupo/conversa, id da conversa ou "*").');
      const now = new Date().toISOString();
      let item = id ? items.find((e) => e.id === id) : null;
      if (id && !item) throw new Error(`Não existe conhecimento com id "${id}".`);
      if (item) Object.assign(item, { title, match: terms, instance: instance || undefined, content, updatedAt: now });
      else {
        item = { id: crypto.randomBytes(4).toString('hex'), title, match: terms, instance: instance || undefined, content, updatedAt: now, ...(owner ? { owner } : {}) };
        items.push(item);
      }
      f.set(items);
      return item;
    },
    // Carrega entradas de variáveis de ambiente privadas KNOWLEDGE_<NOME>: JSON {"title","match","instance?","content"}
    // ou texto (1ª linha "título | termos | instância", linha em branco, conteúdo). Atualiza a entrada "env-<nome>" a cada inicialização; edições feitas pelo Claude nessas
    // entradas são sobrescritas no próximo deploy (edite a variável na Railway).
    loadFromEnv(env = process.env) {
      const items = f.get();
      const loaded = [];
      for (const [k, v] of Object.entries(env)) {
        const mm = k.match(/^KNOWLEDGE_([A-Z0-9_]+)$/);
        if (!mm || !v) continue;
        try {
          // JSON, ou texto: 1ª linha "título | termo1, termo2 | instância (opcional)", linha em branco, conteúdo
          let e;
          if (v.trim().startsWith('{')) e = JSON.parse(v);
          else {
            const [head, ...rest] = v.replace(/\r/g, '').split('\n');
            const [title, match, instance] = head.split('|').map((x) => x?.trim());
            e = { title, match, instance, content: rest.join('\n').trim() };
          }
          const id = `env-${mm[1].toLowerCase()}`;
          const match = (Array.isArray(e.match) ? e.match : String(e.match || '').split(',')).map((t) => t.trim()).filter(Boolean);
          if (!e.title || !e.content || !match.length) throw new Error('precisa de title, match e content');
          const entry = { id, title: e.title, match, instance: e.instance || undefined, content: String(e.content), updatedAt: new Date().toISOString(), source: k };
          const i = items.findIndex((x) => x.id === id);
          if (i >= 0) items[i] = entry;
          else items.push(entry);
          loaded.push(`${e.title} (${String(e.content).length} caracteres)`);
        } catch (err) {
          console.error(`[conhecimento] variável ${k} inválida: ${err.message}`);
        }
      }
      if (loaded.length) {
        f.set(items);
        console.log(`[conhecimento] ${loaded.length} entrada(s) carregada(s) das variáveis: ${loaded.join('; ')}`);
      }
      return loaded.length;
    },
    remove(id) {
      const items = f.get();
      const next = items.filter((e) => e.id !== id);
      if (next.length === items.length) return false;
      f.set(next);
      return true;
    },
    // Texto para a IA com as entradas que valem para a conversa (limitado em tamanho).
    contextFor(chat) {
      let out = '';
      const used = [];
      for (const e of f.get().filter((x) => applies(x, chat))) {
        const block = `## ${e.title}\n${e.content.trim()}\n\n`;
        if (out.length + block.length > MAX_CONTEXT) break;
        out += block;
        used.push(e.title);
      }
      return { text: out.trim(), used };
    },
  };
}

// Alertas de dados de pagamento (possível golpe). Guarda também os dados já vistos por conversa,
// para dizer se um dado é novo ou diferente do anterior.
export function createAlerts(dataDir) {
  const f = jsonFile(dataDir, 'alerts.json', { alerts: [], known: {} });
  const KEEP = 300;

  return {
    // Registra (uma vez por mensagem). Devolve o alerta criado ou null se já existia.
    add({ instance, chatId, chatName, messageId, sender, text, identifiers = [], kinds = [], changeLanguage, source, reason }) {
      const d = f.get();
      if (messageId && d.alerts.some((a) => a.instance === instance && a.messageId === messageId)) return null;
      const key = `${instance}|${chatId}`;
      const known = d.known[key] || [];
      const fresh = identifiers.filter((i) => !known.includes(i.key));
      // dado já conhecido nesta conversa e sem linguagem de troca → não é novidade
      if (identifiers.length && !fresh.length && !changeLanguage && source !== 'IA') return null;
      const alert = {
        id: crypto.randomBytes(4).toString('hex'),
        status: 'open',
        createdAt: new Date().toISOString(),
        instance,
        chatId,
        chatName,
        messageId,
        sender,
        excerpt: String(text || '').slice(0, 500),
        data: identifiers.map((i) => `${i.kind}: ${i.value}`),
        keys: identifiers.map((i) => i.key),
        kinds,
        differentFromPrevious: known.length > 0 && fresh.length > 0,
        previous: known.length && fresh.length ? known.slice(-3) : undefined,
        changeLanguage: Boolean(changeLanguage),
        source,
        reason,
      };
      d.known[key] = [...new Set([...known, ...identifiers.map((i) => i.key)])].slice(-20);
      d.alerts.push(alert);
      const open = d.alerts.filter((a) => a.status === 'open');
      const closed = d.alerts.filter((a) => a.status !== 'open').slice(-KEEP);
      d.alerts = [...closed, ...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      f.set(d);
      return alert;
    },
    // Alerta do próprio sistema (ex.: instância desconectada). Um só aberto por "key".
    addSystem({ key, kind, instance, chatName, text, reason, ...extra }) {
      const d = f.get();
      if (key && d.alerts.some((a) => a.status === 'open' && a.key === key)) return null;
      const alert = {
        id: crypto.randomBytes(4).toString('hex'),
        status: 'open',
        createdAt: new Date().toISOString(),
        key,
        kinds: kind ? [kind] : [],
        instance,
        chatName,
        excerpt: String(text || '').slice(0, 800),
        source: 'sistema',
        reason,
        ...extra,
      };
      d.alerts.push(alert);
      f.set(d);
      return alert;
    },
    // Encerra o alerta aberto com essa "key" (ex.: a instância reconectou).
    closeByKey(key, note) {
      const d = f.get();
      const open = d.alerts.filter((a) => a.status === 'open' && a.key === key);
      for (const a of open) Object.assign(a, { status: 'dismissed', decidedAt: new Date().toISOString(), note });
      if (open.length) f.set(d);
      return open.length;
    },
    list({ status = 'open', limit = 30 } = {}) {
      const all = f.get().alerts;
      return (status === 'all' ? all : all.filter((a) => a.status === status)).slice(-limit).reverse();
    },
    openForChat: (instance, chatId) => f.get().alerts.filter((a) => a.status === 'open' && a.instance === instance && a.chatId === chatId),
    dismiss(id, note) {
      const d = f.get();
      const a = d.alerts.find((x) => x.id === id);
      if (!a) return null;
      Object.assign(a, { status: 'dismissed', decidedAt: new Date().toISOString(), note });
      f.set(d);
      return a;
    },
    counts() {
      const c = { open: 0, dismissed: 0 };
      for (const a of f.get().alerts) c[a.status] = (c[a.status] || 0) + 1;
      return c;
    },
  };
}
