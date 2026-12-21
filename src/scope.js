// Visão por usuário: embrulha o registro de instâncias e os armazenamentos para que cada pessoa
// (dono ou convidado) só veja e mexa no que é das instâncias dela. As ferramentas em tools.js
// recebem estas versões e não precisam saber de usuários.
import { pickInstance } from './uazapi.js';

const ALL = 1_000_000;

export function scopedRegistry(registry, scope) {
  const empty = scope.isOwner
    ? 'Nenhuma instância da uazapi disponível.'
    : 'Você ainda não tem um WhatsApp conectado. Use connect_my_whatsapp para conectar o seu pelo QR Code.';
  async function all(opts) {
    return (await registry.all(opts)).filter((i) => scope.canSee(i.name));
  }
  async function get(name) {
    return pickInstance(await all(), name, empty);
  }
  return {
    all,
    get,
    select: async (name) => (name ? [await get(name)] : all()),
    byToken: async (token) => {
      const i = await registry.byToken(token);
      return i && scope.canSee(i.name) ? i : null;
    },
  };
}

const visible = (scope, item) => Boolean(item) && scope.canSee(item.instance);

function filterList(scope, listFn, opts = {}) {
  const limit = opts.limit ?? 50;
  return listFn({ ...opts, limit: ALL }).filter((i) => scope.canSee(i.instance)).slice(0, limit);
}

export function scopedStore(store, scope) {
  if (!store) return store;
  return {
    ...store,
    list: (opts = {}) => filterList(scope, store.list, opts),
    get: (id) => {
      const i = store.get(id);
      return visible(scope, i) ? i : null;
    },
    update: (id, patch) => (visible(scope, store.get(id)) ? store.update(id, patch) : null),
    counts: () => {
      const c = {};
      for (const i of store.list({ status: 'all', limit: ALL })) if (scope.canSee(i.instance)) c[i.status] = (c[i.status] || 0) + 1;
      return c;
    },
  };
}

export function scopedAlerts(alerts, scope) {
  if (!alerts) return alerts;
  const byId = (id) => alerts.list({ status: 'all', limit: ALL }).find((a) => a.id === id);
  return {
    ...alerts,
    list: (opts = {}) => filterList(scope, alerts.list, opts),
    dismiss: (id, note) => (visible(scope, byId(id)) ? alerts.dismiss(id, note) : null),
    counts: () => {
      const c = { open: 0, dismissed: 0 };
      for (const a of alerts.list({ status: 'all', limit: ALL })) if (scope.canSee(a.instance)) c[a.status] = (c[a.status] || 0) + 1;
      return c;
    },
  };
}

// Base de conhecimento: cada entrada tem dono (owner = id do convidado; sem owner = do dono do servidor).
export function scopedKnowledge(knowledge, scope, registry) {
  if (!knowledge) return knowledge;
  // Master (dono) vê e edita todas as entradas; convidado só as dele.
  const mine = (e) => Boolean(e) && (scope.isOwner || (e.owner || 'owner') === scope.uid);
  return {
    ...knowledge,
    list: () => knowledge.list().filter(mine),
    get: (id) => {
      const e = knowledge.get(id);
      return mine(e) ? e : null;
    },
    async save(args) {
      if (args.id && !mine(knowledge.get(args.id))) throw new Error(`Não existe conhecimento com id "${args.id}".`);
      let instance = args.instance;
      if (instance) instance = (await registry.get(instance)).name; // só instâncias suas
      const prev = args.id ? knowledge.get(args.id) : null;
      return knowledge.save({ ...args, instance, owner: scope.isOwner ? prev?.owner : scope.uid });
    },
    remove: (id) => (mine(knowledge.get(id)) ? knowledge.remove(id) : false),
  };
}

export function scopedStyles(styles, scope) {
  if (!styles) return styles;
  return {
    ...styles,
    get: (instance) => (scope.canSee(instance) ? styles.get(instance) : null),
    list: () => styles.list().filter((s) => scope.canSee(s.instance)),
  };
}

export function scopedCalls(calls, scope) {
  if (!calls) return calls;
  return {
    ...calls,
    get: (id) => {
      const c = calls.get(id);
      return visible(scope, c) ? c : null;
    },
    list: (opts = {}) => filterList(scope, calls.list, { ...opts, limit: opts.limit ?? 20 }),
    waitFor: async (id, secs) => {
      const c = await calls.waitFor(id, secs);
      return visible(scope, c) ? c : null;
    },
    status: () => (scope.isOwner ? calls.status() : { enabled: calls.status().enabled }),
  };
}

export function scopedNudges(nudges, scope) {
  if (!nudges) return nudges;
  return {
    ...nudges,
    get: (id) => {
      const n = nudges.get(id);
      return visible(scope, n) ? n : null;
    },
    list: (opts = {}) => filterList(scope, nudges.list, { ...opts, limit: opts.limit ?? 20 }),
    cancel: (id, reason) => (visible(scope, nudges.get(id)) ? nudges.cancel(id, reason) : null),
  };
}

export function scopedMonitor(monitor, scope) {
  if (!monitor || scope.isOwner) return monitor;
  return {
    ...monitor,
    status: () => {
      const s = monitor.status();
      return {
        enabled: s.enabled,
        rules: (s.rules || []).filter((r) => scope.canSee(r.instance)),
        note: 'Sugestões automáticas de resposta só funcionam nos números que o dono do servidor liberou no monitoramento.',
      };
    },
  };
}

// Caixa de saída: cada pessoa só vê os envios dos números dela (as sugestões já chegam filtradas pelo scopedStore).
export function scopedOutbox(outbox, scope) {
  if (!outbox || scope.isOwner) return outbox;
  const canSee = (name) => scope.canSee(name);
  return {
    ...outbox,
    notSent: (opts = {}) => outbox.notSent({ ...opts, canSee }),
    status: () => ({ now: outbox.status(canSee).now }),
  };
}
