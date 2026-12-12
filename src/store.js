// Armazena as respostas sugeridas (pendentes de aprovação) num arquivo JSON.
// Em produção o diretório fica num volume persistente (DATA_DIR=/data).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const EXPIRE_MS = 24 * 60 * 60 * 1000;
const KEEP_DECIDED = 500;

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'suggestions.json');
  let items = [];
  try {
    items = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    items = [];
  }

  function save() {
    // mantém todas as pendentes e só as últimas decididas
    const pending = items.filter((i) => i.status === 'pending');
    const decided = items.filter((i) => i.status !== 'pending').slice(-KEEP_DECIDED);
    items = [...decided, ...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
    fs.renameSync(tmp, file);
  }

  function expireOld() {
    const now = Date.now();
    let changed = false;
    for (const i of items) {
      if (i.status === 'pending' && now - Date.parse(i.createdAt) > EXPIRE_MS) {
        i.status = 'expired';
        i.decidedAt = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) save();
  }

  return {
    add(data) {
      // uma pendência por conversa: a nova substitui a anterior
      for (const i of items) {
        if (i.status === 'pending' && i.instance === data.instance && i.chatId === data.chatId) {
          i.status = 'superseded';
          i.decidedAt = new Date().toISOString();
        }
      }
      const item = { id: crypto.randomBytes(4).toString('hex'), status: 'pending', createdAt: new Date().toISOString(), ...data };
      items.push(item);
      save();
      return item;
    },
    get(id) {
      expireOld();
      return items.find((i) => i.id === id) || null;
    },
    list({ status = 'pending', limit = 50 } = {}) {
      expireOld();
      const list = status === 'all' ? items : items.filter((i) => i.status === status);
      return list.slice(-limit).reverse();
    },
    update(id, patch) {
      const item = items.find((i) => i.id === id);
      if (!item) return null;
      Object.assign(item, patch);
      save();
      return item;
    },
    // Quando a própria pessoa responde manualmente na conversa, a sugestão perde o sentido.
    supersedeChat(instance, chatId, reason) {
      let n = 0;
      for (const i of items) {
        if (i.status === 'pending' && i.instance === instance && i.chatId === chatId) {
          i.status = 'superseded';
          i.decidedAt = new Date().toISOString();
          i.note = reason;
          n++;
        }
      }
      if (n) save();
      return n;
    },
    counts() {
      expireOld();
      const c = {};
      for (const i of items) c[i.status] = (c[i.status] || 0) + 1;
      return c;
    },
  };
}
