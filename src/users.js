// Contas de convidados (multiusuário).
// - O dono do servidor (Denis) continua entrando só com LOGIN_PASSWORD; ele não tem registro aqui (id "owner").
// - Cada convidado entra por um convite de uso único que o dono cria e pode revogar. No convite ele escolhe
//   usuário e senha (guardada como hash scrypt). Nada de senha compartilhada.
// - Cada convidado só enxerga as instâncias (números) atribuídas a ele. As instâncias de convidados somem da
//   visão do dono nas ferramentas de mensagem (o dono continua vendo tudo nas ferramentas de admin).
// Estado em DATA_DIR/users.json (volume persistente na Railway).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';

export const OWNER_ID = 'owner';
const RESERVED = new Set(['owner', 'admin', 'root', 'denis', 'dono', 'sistema', 'system']);
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const SCRYPT = { N: 16384, r: 8, p: 1 };

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function hashPassword(password, salt = crypto.randomBytes(16).toString('base64url')) {
  const hash = crypto.scryptSync(String(password), salt, 32, SCRYPT).toString('base64url');
  return { salt, hash };
}

function checkHash(password, salt, hash) {
  if (typeof password !== 'string' || !salt || !hash) return false;
  const a = crypto.scryptSync(password, salt, 32, SCRYPT);
  const b = Buffer.from(hash, 'base64url');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createUsers({ dataDir, publicUrl = '' }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'users.json');
  let d = { users: [], invites: [] };
  try {
    d = { users: [], invites: [], ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    /* começa vazio */
  }
  const listeners = new Set();
  function save() {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(d, null, 2));
    fs.renameSync(`${file}.tmp`, file);
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        /* ignora */
      }
    }
  }

  const base = () => String(publicUrl || '').replace(/\/+$/, '');
  const pub = (u) =>
    u && {
      id: u.id,
      username: u.username,
      name: u.name,
      instances: [...(u.instances || [])],
      active: !u.revokedAt,
      createdAt: u.createdAt,
      revokedAt: u.revokedAt,
      lastLoginAt: u.lastLoginAt,
    };
  const pubInvite = (i) => ({
    id: i.id,
    name: i.name,
    kind: i.userId ? 'nova senha' : 'convite',
    forUser: i.userId ? find(i.userId)?.username : undefined,
    createInstance: i.userId ? undefined : i.createInstance,
    status: i.usedAt ? 'usado' : i.revokedAt ? 'cancelado' : Date.parse(i.expiresAt) < Date.now() ? 'vencido' : 'aberto',
    createdAt: i.createdAt,
    expiresAt: i.expiresAt,
    usedAt: i.usedAt,
    usedBy: i.usedBy ? find(i.usedBy)?.username : undefined,
  });

  // Acha um convidado pelo id, usuário ou nome.
  function find(ref) {
    const q = norm(ref);
    if (!q) return null;
    return d.users.find((u) => u.id === ref) || d.users.find((u) => norm(u.username) === q) || d.users.find((u) => norm(u.name) === q) || null;
  }
  function mustFind(ref) {
    const u = find(ref);
    if (!u) throw new Error(`Convidado "${ref}" não encontrado. Convidados: ${d.users.map((x) => x.username).join(', ') || 'nenhum'}`);
    return u;
  }

  function createInvite({ name, days = 7, createInstance = true, userRef } = {}) {
    const forUser = userRef ? mustFind(userRef) : null;
    const label = String(name || forUser?.name || '').trim().slice(0, 80);
    if (!label) throw new Error('Informe o nome do convidado.');
    const code = crypto.randomBytes(24).toString('base64url');
    const ttlDays = Math.max(1, Math.min(Number(days) || 7, 30));
    const inv = {
      id: crypto.randomBytes(4).toString('hex'),
      hash: sha256(code),
      name: label,
      createInstance: Boolean(createInstance),
      userId: forUser?.id,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
    };
    d.invites.push(inv);
    d.invites = d.invites.slice(-200);
    save();
    return { ...pubInvite(inv), link: `${base()}/invite/${code}` };
  }

  function openInvite(code) {
    if (typeof code !== 'string' || code.length < 20 || code.length > 100) return null;
    const h = sha256(code);
    const inv = d.invites.find((i) => i.hash === h);
    if (!inv || inv.usedAt || inv.revokedAt || Date.parse(inv.expiresAt) < Date.now()) return null;
    if (inv.userId) {
      const u = find(inv.userId);
      if (!u || u.revokedAt) return null;
    }
    return inv;
  }

  function revokeInvite(id) {
    const inv = d.invites.find((i) => i.id === id);
    if (!inv) throw new Error(`Convite ${id} não encontrado.`);
    if (inv.usedAt) throw new Error('Esse convite já foi usado. Para tirar o acesso, use revoke_user.');
    inv.revokedAt = inv.revokedAt || new Date().toISOString();
    save();
    return pubInvite(inv);
  }

  function checkPasswordRule(password) {
    if (typeof password !== 'string' || password.length < 8) throw new Error('A senha precisa ter pelo menos 8 caracteres.');
    if (password.length > 200) throw new Error('Senha longa demais.');
  }

  // Usa o convite: cria a conta (ou troca a senha, se for convite de nova senha). Uso único.
  function acceptInvite(code, { username, password }) {
    const inv = openInvite(code);
    if (!inv) throw new Error('Este link de convite não vale mais (já foi usado, venceu ou foi cancelado). Peça um novo.');
    checkPasswordRule(password);
    let user;
    if (inv.userId) {
      user = mustFind(inv.userId);
      Object.assign(user, hashPassword(password));
      user.ver = (user.ver || 1) + 1; // derruba as sessões antigas
    } else {
      const uname = String(username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(uname)) throw new Error('Usuário: de 3 a 32 letras minúsculas, números, ponto, hífen ou sublinhado, começando por letra ou número.');
      if (RESERVED.has(uname) || d.users.some((u) => u.username === uname)) throw new Error('Esse usuário já existe. Escolha outro.');
      user = {
        id: `u_${crypto.randomBytes(6).toString('hex')}`,
        username: uname,
        name: inv.name,
        ...hashPassword(password),
        ver: 1,
        instances: [],
        createdAt: new Date().toISOString(),
      };
      d.users.push(user);
    }
    inv.usedAt = new Date().toISOString();
    inv.usedBy = user.id;
    save();
    return { user: pub(user), invite: inv };
  }

  function authenticate(username, password) {
    const u = d.users.find((x) => x.username === String(username || '').trim().toLowerCase());
    // Faz o scrypt mesmo sem usuário, para não revelar quais usuários existem pelo tempo de resposta.
    const ok = checkHash(String(password ?? ''), u?.salt || 'x', u?.hash || 'AAAA');
    if (!u || !ok || u.revokedAt) return null;
    u.lastLoginAt = new Date().toISOString();
    save();
    return { id: u.id, ver: u.ver || 1 };
  }

  // Sessão (token) ainda vale? Dono sempre; convidado só se existir, não estiver revogado e a versão bater.
  function sessionValid(uid, ver) {
    if (!uid || uid === OWNER_ID) return true;
    const u = d.users.find((x) => x.id === uid);
    return Boolean(u && !u.revokedAt && (u.ver || 1) === ver);
  }

  function revokeUser(ref) {
    const u = mustFind(ref);
    u.revokedAt = u.revokedAt || new Date().toISOString();
    u.ver = (u.ver || 1) + 1;
    for (const inv of d.invites) if (inv.userId === u.id && !inv.usedAt) inv.revokedAt = inv.revokedAt || u.revokedAt;
    save();
    return pub(u);
  }

  function reactivateUser(ref) {
    const u = mustFind(ref);
    delete u.revokedAt;
    save();
    return pub(u);
  }

  function ownerOf(instanceName) {
    const q = norm(instanceName);
    if (!q) return null;
    return d.users.find((u) => (u.instances || []).some((n) => norm(n) === q)) || null;
  }

  function assignInstance(ref, instanceName) {
    const u = mustFind(ref);
    const name = String(instanceName || '').trim();
    if (!name) throw new Error('Informe a instância.');
    const other = ownerOf(name);
    if (other && other.id !== u.id) throw new Error(`A instância "${name}" já é de ${other.username}.`);
    if (!other) u.instances = [...(u.instances || []), name];
    save();
    return pub(u);
  }

  function unassignInstance(ref, instanceName) {
    const u = mustFind(ref);
    const before = (u.instances || []).length;
    u.instances = (u.instances || []).filter((n) => norm(n) !== norm(instanceName));
    if (u.instances.length === before) throw new Error(`A instância "${instanceName}" não é de ${u.username}.`);
    save();
    return pub(u);
  }

  const memberInstance = (name) => Boolean(ownerOf(name));

  // Escopo de quem está usando o MCP: o que pode ver.
  function scopeFor(uid) {
    if (!uid || uid === OWNER_ID) {
      return { uid: OWNER_ID, isOwner: true, user: null, canSee: (name) => !memberInstance(name) };
    }
    const u = d.users.find((x) => x.id === uid);
    const mine = () => (u?.instances || []).map(norm);
    return { uid, isOwner: false, user: pub(u), canSee: (name) => mine().includes(norm(name)) };
  }

  return {
    createInvite,
    listInvites: () => d.invites.map(pubInvite).reverse(),
    revokeInvite,
    openInvite,
    acceptInvite,
    authenticate,
    sessionValid,
    list: () => d.users.map(pub),
    get: (ref) => pub(find(ref)),
    revokeUser,
    reactivateUser,
    assignInstance,
    unassignInstance,
    ownerOf: (name) => pub(ownerOf(name)),
    isMemberInstance: memberInstance,
    scopeFor,
    onChange: (fn) => listeners.add(fn),
  };
}

// ---------- Páginas do convite ----------
function page(title, body) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:32px auto;padding:0 16px;color:#111;background:#fafafa}
h1{font-size:22px}.box{background:#fff;border:1px solid #e3e3e3;border-radius:12px;padding:16px;margin:16px 0}
label{display:block;font-weight:600;font-size:14px;margin:12px 0 6px}input{font-size:16px;padding:10px;border:1px solid #ccc;border-radius:8px;width:100%;box-sizing:border-box}
button,.btn{display:inline-block;margin-top:16px;font-size:16px;padding:11px 16px;border-radius:8px;border:0;background:#128c7e;color:#fff;cursor:pointer;text-decoration:none}
.err{background:#ffebe9;color:#a40e26;padding:10px 12px;border-radius:8px}.url{font-family:ui-monospace,monospace;background:#f0f0f0;padding:8px;border-radius:6px;word-break:break-all}
ol li{margin:6px 0}small{color:#666}</style></head><body>${body}</body></html>`;
}

const SEC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'",
};

// onAccepted({ user, invite }) pode devolver { connectUrl } para já conectar o WhatsApp.
export function createInviteRouter({ users, publicUrl = '', onAccepted }) {
  const router = express.Router();
  const mcpUrl = (req) => `${(publicUrl || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '')}/mcp`;

  function form(inv, code, error, username = '') {
    const reset = Boolean(inv.userId);
    return page(
      reset ? 'Nova senha' : 'Convite',
      `<h1>${reset ? 'Criar nova senha' : `Olá, ${esc(inv.name)}!`}</h1>
<p>${reset ? 'Escolha a nova senha do seu acesso ao WhatsApp no Claude.' : 'Você foi convidado(a) a usar o WhatsApp dentro do Claude. Escolha seu usuário e sua senha.'}</p>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="post" action="/invite/${esc(code)}" autocomplete="off" class="box">
${reset ? '' : `<label for="u">Usuário</label><input id="u" name="username" required minlength="3" maxlength="32" value="${esc(username)}" autocapitalize="none"><small>letras minúsculas, números, ponto ou hífen</small>`}
<label for="p">Senha</label><input id="p" name="password" type="password" required minlength="8">
<label for="p2">Repita a senha</label><input id="p2" name="password2" type="password" required minlength="8">
<button type="submit">${reset ? 'Salvar senha' : 'Criar meu acesso'}</button>
</form><p><small>O link vale uma vez só.</small></p>`,
    );
  }

  const invalid = () =>
    page('Convite inválido', '<h1>Este convite não vale mais</h1><p>O link já foi usado, venceu ou foi cancelado. Peça um novo para quem te convidou.</p>');

  router.get('/invite/:code', (req, res) => {
    res.set(SEC_HEADERS);
    const inv = users.openInvite(req.params.code);
    if (!inv) return res.status(404).type('html').send(invalid());
    res.type('html').send(form(inv, req.params.code));
  });

  const hits = new Map();
  router.post('/invite/:code', express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    res.set(SEC_HEADERS);
    const ip = req.ip || 'x';
    const h = hits.get(ip) || { n: 0, reset: Date.now() + 15 * 60_000 };
    if (h.reset < Date.now()) Object.assign(h, { n: 0, reset: Date.now() + 15 * 60_000 });
    if (++h.n > 20) return res.status(429).type('html').send(page('Aguarde', '<h1>Muitas tentativas</h1><p>Aguarde 15 minutos.</p>'));
    hits.set(ip, h);

    const inv = users.openInvite(req.params.code);
    if (!inv) return res.status(404).type('html').send(invalid());
    const { username, password, password2 } = req.body || {};
    if (password !== password2) return res.status(400).type('html').send(form(inv, req.params.code, 'As senhas não conferem.', username));
    let result;
    try {
      result = users.acceptInvite(req.params.code, { username, password });
    } catch (err) {
      return res.status(400).type('html').send(form(inv, req.params.code, err.message, username));
    }
    console.log(`[convite] ${result.invite.userId ? 'senha nova para' : 'conta criada:'} ${result.user.username}`);
    if (result.invite.userId) {
      return res.type('html').send(page('Senha salva', `<h1>Senha salva</h1><p>Entre de novo no conector do WhatsApp no Claude com o usuário <b>${esc(result.user.username)}</b> e a senha nova.</p>`));
    }
    let wa = null;
    if (result.invite.createInstance && onAccepted) {
      wa = await Promise.resolve(onAccepted(result)).catch((err) => {
        console.warn(`[convite] não deu para criar a instância de ${result.user.username}: ${err.message}`);
        return { error: err.message };
      });
    }
    res.type('html').send(
      page(
        'Acesso criado',
        `<h1>Pronto, ${esc(result.user.name)}!</h1>
<div class="box"><b>Seu usuário:</b> ${esc(result.user.username)}</div>
${wa?.connectUrl ? `<div class="box"><b>1. Conecte seu WhatsApp</b><p>Abra o link abaixo e leia o QR Code com o WhatsApp do seu celular (Aparelhos conectados &gt; Conectar um aparelho).</p><a class="btn" href="${esc(wa.connectUrl)}">Conectar meu WhatsApp</a></div>` : ''}
<div class="box"><b>${wa?.connectUrl ? '2' : '1'}. Adicione no Claude</b><ol>
<li>No Claude, abra Configurações &gt; Conectores &gt; Adicionar conector personalizado.</li>
<li>Cole este endereço: <div class="url">${esc(mcpUrl(req))}</div></li>
<li>Clique em Conectar e entre com seu usuário e sua senha.</li></ol>
${wa?.connectUrl ? '' : '<p>Depois é só pedir ao Claude: <i>"conecta meu WhatsApp"</i>. Ele te manda o QR Code.</p>'}</div>`,
      ),
    );
  });

  return router;
}
