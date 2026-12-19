// Gestão das instâncias do servidor uazapi (usa o admin token): listar todas, criar, conectar por
// QR Code ou código de pareamento, desconectar, remover. Também vigia as instâncias e abre um
// alerta (list_alerts) quando uma que estava conectada cai, com o link do QR Code para reconectar.
//
// Segurança: o admin token e os tokens das instâncias nunca saem do servidor. O QR Code é mostrado
// numa página com link assinado e com validade (/connect/<token>), que só conecta aquela instância.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createSigner } from './tokens.js';
import { createUazapiClient, UazapiError } from './uazapi.js';
import { fetchRetry } from './net.js';

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Normaliza o QR Code da uazapi para data URL (vem com ou sem o prefixo).
export function qrDataUrl(qr) {
  const s = String(qr || '').trim();
  if (!s) return '';
  if (s.startsWith('data:image')) return s;
  if (/^[A-Za-z0-9+/=\s]+$/.test(s) && s.length > 200) return `data:image/png;base64,${s.replace(/\s+/g, '')}`;
  return '';
}

// Lê o estado de uma resposta de /instance/status ou /instance/connect.
export function readState(r) {
  const i = r?.instance || {};
  const connected = Boolean(r?.status?.connected ?? r?.connected ?? i.status === 'connected') && i.status !== 'disconnected';
  return {
    status: connected ? 'connected' : i.status || (r?.connected === false ? 'disconnected' : undefined),
    connected,
    qrcode: qrDataUrl(i.qrcode || r?.qrcode),
    paircode: i.paircode || r?.paircode || undefined,
    profileName: i.profileName || undefined,
    number: i.owner && /^\d+$/.test(String(i.owner)) ? String(i.owner) : r?.status?.jid?.user ? String(r.status.jid.user) : undefined,
  };
}

export function createInstanceAdmin({ config, registry, alerts, users = null }) {
  const baseUrl = config.uazapiUrl;
  const adminToken = config.uazapiAdminToken;
  const signer = createSigner(config.authSecret, config.loginPassword);
  const allowed = (config.uazapiInstances || []).map((n) => n.toLowerCase());
  const clients = new Map(); // token -> cliente (fila própria por token)
  const enabled = Boolean(adminToken);

  function clientFor(token) {
    if (!clients.has(token)) clients.set(token, createUazapiClient({ baseUrl, token }));
    return clients.get(token);
  }

  async function adminCall(method, p, body) {
    if (!adminToken) throw new Error('UAZAPI_ADMIN_TOKEN não configurado no servidor: sem ele não dá para gerenciar instâncias.');
    const res = await (method === 'GET' ? fetchRetry : fetch)(`${baseUrl}${p}`, {
      method,
      headers: { admintoken: adminToken, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const detail = (data && typeof data === 'object' && (data.error || data.message)) || String(text || '').slice(0, 200);
      throw new UazapiError(`uazapi ${method} ${p} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status, data);
    }
    return data;
  }

  // Todas as instâncias do servidor (inclusive as que não estão liberadas para mensagens).
  async function listRaw() {
    const data = await adminCall('GET', '/instance/all');
    const items = Array.isArray(data) ? data : data?.instances || [];
    return items.filter((i) => i && i.token);
  }

  const summary = (i) => ({
    name: i.name || i.id,
    status: i.status || 'desconhecido',
    connected: i.status === 'connected',
    profileName: i.profileName || undefined,
    number: i.owner && /^\d+$/.test(String(i.owner)) ? String(i.owner) : undefined,
    isBusiness: i.isBusiness || undefined,
    lastDisconnect: i.lastDisconnect || undefined,
    lastDisconnectReason: i.lastDisconnectReason || undefined,
    usedByMessagingTools: true, // o master usa todas nas ferramentas de mensagem
    main: !allowed.length || allowed.includes(String(i.name || '').toLowerCase()) || undefined, // número principal (UAZAPI_INSTANCES)
    guest: users?.ownerOf(i.name)?.username, // convidado dono deste número (só ele o vê nas ferramentas de mensagem)
  });

  // Acha uma instância pelo nome (exato, nome de perfil ou parte do nome).
  async function find(name) {
    const list = await listRaw();
    const q = norm(name);
    if (!q) throw new Error('Informe o nome da instância.');
    const exact = list.filter((i) => norm(i.name) === q);
    if (exact.length === 1) return exact[0];
    const byProfile = list.filter((i) => norm(i.profileName) === q);
    if (byProfile.length === 1) return byProfile[0];
    const partial = list.filter((i) => norm(i.name).includes(q) || norm(i.profileName).includes(q));
    if (partial.length === 1) return partial[0];
    const names = list.map((i) => i.name).join(', ');
    throw new Error(`Instância "${name}" ${partial.length ? `ambígua (${partial.map((i) => i.name).join(', ')})` : 'não encontrada'}. No servidor: ${names}`);
  }

  async function status(inst) {
    return readState(await clientFor(inst.token).status());
  }

  // Inicia a conexão: sem phone = QR Code; com phone = código de pareamento.
  async function startConnect(inst, phone) {
    const body = phone ? { phone: String(phone).replace(/\D/g, '') } : {};
    const r = await clientFor(inst.token).request('POST', '/instance/connect', { body });
    let state = readState(r);
    // Às vezes o QR/código só aparece no status logo depois.
    for (let n = 0; n < 4 && !state.connected && !(phone ? state.paircode : state.qrcode); n++) {
      await new Promise((res) => setTimeout(res, 1200));
      state = await status(inst);
    }
    return state;
  }

  function connectLink(name, minutes = 60) {
    const ttl = Math.max(5, Math.min(Number(minutes) || 60, 24 * 60)) * 60;
    const token = signer.sign('qr', { n: name }, ttl);
    const base = (config.publicUrl || '').replace(/\/+$/, '');
    return { connectUrl: `${base}/connect/${token}`, qrImageUrl: `${base}/connect/${token}/qr.png`, expiresInMinutes: ttl / 60 };
  }

  async function create(name) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Informe o nome da nova instância.');
    const existing = (await listRaw()).find((i) => norm(i.name) === norm(clean));
    if (existing) throw new Error(`Já existe uma instância chamada "${existing.name}" (status ${existing.status}).`);
    let r;
    try {
      r = await adminCall('POST', '/instance/init', { name: clean, systemName: 'mcpuazapi' });
    } catch (err) {
      if (!(err instanceof UazapiError) || ![404, 405].includes(err.status)) throw err;
      r = await adminCall('POST', '/instance/create', { name: clean });
    }
    await registry.all({ refresh: true }).catch(() => {});
    return { name: r?.instance?.name || r?.name || clean, status: r?.instance?.status || 'disconnected' };
  }

  async function disconnect(inst) {
    await clientFor(inst.token).request('POST', '/instance/disconnect', { body: {} });
    await registry.all({ refresh: true }).catch(() => {});
  }

  async function remove(inst) {
    await clientFor(inst.token).request('DELETE', '/instance');
    clients.delete(inst.token);
    watchState.forget(inst.name);
    await registry.all({ refresh: true }).catch(() => {});
  }

  // ---------- Vigia: alerta quando uma instância conectada cai ----------
  const watchState = (() => {
    const file = path.join(config.dataDir, 'instance-watch.json');
    let d = { instances: {} };
    try {
      d = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* começa vazio */
    }
    const save = () => {
      try {
        fs.mkdirSync(config.dataDir, { recursive: true });
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(d, null, 2));
        fs.renameSync(`${file}.tmp`, file);
      } catch (err) {
        console.warn(`[instâncias] não gravou o estado: ${err.message}`);
      }
    };
    return {
      get: (n) => d.instances[n],
      set(n, v) {
        d.instances[n] = v;
        save();
      },
      forget(n) {
        delete d.instances[n];
        save();
      },
      all: () => d.instances,
    };
  })();

  const watchCfg = String(config.instanceWatch || 'on').toLowerCase();
  const watchOn = enabled && !['off', 'false', '0', 'no'].includes(watchCfg);
  const graceMs = Math.max(0, Number(config.instanceWatchGraceSeconds ?? 120)) * 1000;
  const notify = parseNotify(config.instanceAlertNotify);
  let lastCheck = null;
  let lastError = null;
  let notifier = null; // função (texto) => Promise, ligada pelo servidor

  function parseNotify(spec) {
    // "instância|número" — manda um aviso por WhatsApp quando uma instância cair (opcional).
    const [instance, number] = String(spec || '').split('|').map((s) => s.trim());
    return instance && number ? { instance, number: number.replace(/[^\d@.a-z]/gi, '') } : null;
  }

  async function check() {
    const now = Date.now();
    let list;
    try {
      list = await listRaw();
      lastError = null;
    } catch (err) {
      lastError = err.message;
      return;
    }
    if (!lastCheck) console.log(`[instâncias] servidor tem ${list.length} instância(s): ${list.map((i) => `"${i.name}"=${i.status}`).join(', ')}`);
    lastCheck = new Date(now).toISOString();
    for (const i of list) {
      const name = i.name || i.id;
      const prev = watchState.get(name) || {};
      const connected = i.status === 'connected';
      if (connected) {
        if (prev.down) {
          const closed = alerts?.closeByKey?.(`instance_down:${name}`, 'reconectou');
          console.log(`[instâncias] "${name}" reconectou${closed ? ' (alerta encerrado)' : ''}`);
        }
        watchState.set(name, { wasConnected: true, lastConnectedAt: new Date(now).toISOString() });
        continue;
      }
      if (!prev.wasConnected) {
        // Nunca vimos conectada. Se a uazapi mostra que já esteve conectada antes (lastDisconnect ou número),
        // é uma queda de antes do vigia: alerta também. Instância nova (nunca conectada) só é registrada.
        const hadSession = Boolean(i.lastDisconnect || (i.owner && /^\d+$/.test(String(i.owner))));
        if (!hadSession || prev.seenAt) {
          if (!prev.seenAt) watchState.set(name, { ...prev, seenAt: new Date(now).toISOString(), status: i.status });
          continue;
        }
        prev.wasConnected = true;
      }
      if (prev.down) continue; // já alertado
      const since = prev.offSince ? Date.parse(prev.offSince) : now;
      if (!prev.offSince) {
        watchState.set(name, { ...prev, offSince: new Date(now).toISOString() });
        if (graceMs > 0) continue;
      }
      if (now - since < graceMs) continue;
      const link = connectLink(name, 24 * 60);
      const reason = i.lastDisconnectReason ? ` Motivo informado pela uazapi: ${i.lastDisconnectReason}.` : '';
      alerts?.addSystem?.({
        key: `instance_down:${name}`,
        kind: 'instancia_desconectada',
        instance: name,
        chatName: `Instância ${name}`,
        text: `A instância "${name}"${i.profileName ? ` (${i.profileName})` : ''} desconectou do WhatsApp (status: ${i.status}).${reason} Para reconectar, abra o link num computador e escaneie o QR Code com o celular dessa conta (WhatsApp > Aparelhos conectados > Conectar aparelho), ou peça um código de pareamento na mesma página.`,
        connectUrl: link.connectUrl,
        qrImageUrl: link.qrImageUrl,
        reason: i.lastDisconnectReason || undefined,
      });
      watchState.set(name, { ...prev, offSince: new Date(since).toISOString(), down: true, alertedAt: new Date(now).toISOString() });
      console.log(`[instâncias] ALERTA: "${name}" desconectou (status ${i.status})`);
      if (notify && notifier) {
        notifier(notify, `⚠️ *WhatsApp desconectado*\n\nA instância *${name}*${i.profileName ? ` (${i.profileName})` : ''} caiu.\n\nPara reconectar, abra o link num computador e escaneie o QR Code com o celular dessa conta:\n${link.connectUrl}`).catch((err) =>
          console.warn(`[instâncias] aviso por WhatsApp falhou: ${err.message}`),
        );
      }
    }
  }

  function startWatch(intervalSeconds = Number(config.instanceWatchSeconds || 60)) {
    if (!watchOn) return;
    const ms = Math.max(1, intervalSeconds) * 1000;
    setTimeout(() => check().catch(() => {}), Math.min(5_000, ms)).unref();
    setInterval(() => check().catch(() => {}), ms).unref();
    console.log(`[instâncias] vigia ligado: checa a cada ${ms / 1000}s, alerta depois de ${graceMs / 1000}s desconectada`);
  }

  function watchStatus() {
    return {
      enabled: watchOn,
      lastCheck,
      lastError: lastError || undefined,
      graceSeconds: graceMs / 1000,
      whatsappNotice: notify ? `${notify.instance} → ${notify.number}` : 'desligado (defina INSTANCE_ALERT_NOTIFY="instância|número")',
      down: Object.entries(watchState.all())
        .filter(([, v]) => v.down)
        .map(([n, v]) => ({ instance: n, since: v.offSince })),
    };
  }

  // ---------- Página do QR Code ----------
  const router = express.Router();
  const noStore = (res) => res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });

  async function fromToken(req, res) {
    noStore(res);
    const claims = signer.verify('qr', req.params.token);
    if (!claims && req.method === 'POST') {
      res.status(401).json({ error: 'link expirado: peça um novo ao Claude' });
      return null;
    }
    if (!claims) {
      res.status(401).type('html').send(page('Link expirado', '<p>Este link expirou ou é inválido. Peça um novo ao Claude.</p>'));
      return null;
    }
    try {
      return await find(claims.n);
    } catch (err) {
      if (req.method === 'POST') {
        res.status(404).json({ error: err.message });
        return null;
      }
      res.status(404).type('html').send(page('Instância não encontrada', `<p>${esc(err.message)}</p>`));
      return null;
    }
  }

  router.get('/connect/:token', async (req, res) => {
    const inst = await fromToken(req, res);
    if (!inst) return;
    res.type('html').send(page(`Conectar ${inst.name}`, connectHtml(inst.name)));
  });

  // Estado atual (a página consulta a cada poucos segundos). start=1 gera um QR novo se preciso.
  router.post('/connect/:token/state', express.json({ limit: '4kb' }), async (req, res) => {
    const inst = await fromToken(req, res);
    if (!inst) return;
    try {
      let s = await status(inst);
      const phone = req.body?.phone ? String(req.body.phone).replace(/\D/g, '') : '';
      if (!s.connected && (req.body?.start || phone)) {
        if (phone && phone.length < 10) return res.status(400).json({ error: 'Número inválido: use DDI + DDD + número, ex.: 5562999999999' });
        if (phone || !(s.status === 'connecting' && s.qrcode)) s = await startConnect(inst, phone);
      }
      res.json({ status: s.status, connected: s.connected, qrcode: s.qrcode || undefined, paircode: s.paircode || undefined, profileName: s.profileName, number: s.number });
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  // QR Code atual como imagem PNG (para mandar como foto pelo WhatsApp). Gera um se precisar.
  router.get('/connect/:token/qr.png', async (req, res) => {
    const claims = signer.verify('qr', req.params.token);
    noStore(res);
    if (!claims) return res.status(401).type('text/plain').send('link expirado');
    try {
      const inst = await find(claims.n);
      let s = await status(inst);
      if (s.connected) return res.status(409).type('text/plain').send('a instância já está conectada');
      if (!s.qrcode) s = await startConnect(inst);
      if (!s.qrcode) return res.status(503).type('text/plain').send('a uazapi não devolveu QR Code; tente de novo');
      const b64 = s.qrcode.replace(/^data:image\/\w+;base64,/, '');
      res.type('image/png').send(Buffer.from(b64, 'base64'));
    } catch (err) {
      res.status(502).type('text/plain').send(err.message);
    }
  });

  return { enabled, listRaw, summary, find, status, startConnect, connectLink, create, disconnect, remove, check, startWatch, watchStatus, router, setNotifier: (fn) => (notifier = fn) };
}

function page(title, body) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:520px;margin:32px auto;padding:0 16px;color:#111;background:#fafafa}
h1{font-size:22px}#qr{width:300px;height:300px;display:block;margin:16px auto;background:#fff;border:1px solid #ddd;border-radius:12px;padding:8px}
.box{background:#fff;border:1px solid #e3e3e3;border-radius:12px;padding:16px;margin:16px 0}.ok{color:#0a7a32;font-weight:600}.warn{color:#a15c00}
.code{font-size:32px;letter-spacing:4px;font-weight:700;text-align:center;font-family:ui-monospace,monospace}
button{font-size:16px;padding:10px 16px;border-radius:8px;border:0;background:#128c7e;color:#fff;cursor:pointer}input{font-size:16px;padding:9px;border:1px solid #ccc;border-radius:8px;width:60%}
small{color:#666}</style></head><body>${body}</body></html>`;
}

function connectHtml(name) {
  return `<h1>Conectar o WhatsApp: ${esc(name)}</h1>
<div id="state" class="box">Carregando…</div>
<div id="qrbox" class="box" style="display:none">
  <p><b>Escaneie com o celular desta conta:</b><br>WhatsApp › Configurações (ou ⋮) › <b>Aparelhos conectados</b> › <b>Conectar aparelho</b>.</p>
  <img id="qr" alt="QR Code"><small>O QR Code se renova sozinho. Deixe esta página aberta.</small>
</div>
<div id="pairbox" class="box">
  <p><b>Sem outra tela para escanear?</b> Gere um código de 8 letras e digite no celular: Aparelhos conectados › Conectar aparelho › <i>Conectar com número de telefone</i>.</p>
  <input id="phone" inputmode="tel" placeholder="5562999999999"> <button id="pairbtn">Gerar código</button>
  <div id="pair" class="code"></div>
</div>
<script>
const base = location.pathname.replace(/\\/$/, '');
let busy = false, pairing = false, tries = 0;
async function post(body){ const r = await fetch(base + '/state', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body||{})}); const j = await r.json(); if(!r.ok) throw new Error(j.error||('HTTP '+r.status)); return j; }
function show(s){
  const st = document.getElementById('state');
  if (s.connected) { st.innerHTML = '<p class="ok">✅ Conectado' + (s.profileName ? ' como ' + s.profileName.replace(/[<>&]/g,'') : '') + '.</p><p>Pode fechar esta página.</p>'; document.getElementById('qrbox').style.display='none'; document.getElementById('pairbox').style.display='none'; return true; }
  st.innerHTML = '<p class="warn">Status: ' + (s.status||'desconectado') + '</p>';
  if (s.qrcode) { document.getElementById('qr').src = s.qrcode; document.getElementById('qrbox').style.display='block'; }
  if (s.paircode) document.getElementById('pair').textContent = s.paircode;
  return false;
}
async function tick(){
  if (busy) return; busy = true;
  try {
    const s = await post(pairing ? {} : {start:1});
    tries++;
    if (show(s)) return clearInterval(timer);
    if (tries > 200) { clearInterval(timer); document.getElementById('state').innerHTML += '<p>O tempo acabou. <a href="">Recarregue a página</a> para gerar um QR Code novo.</p>'; }
  } catch(e){ document.getElementById('state').innerHTML = '<p class="warn">Erro: ' + String(e.message).replace(/[<>&]/g,'') + '</p>'; }
  finally { busy = false; }
}
document.getElementById('pairbtn').onclick = async () => {
  const phone = document.getElementById('phone').value.replace(/\\D/g,'');
  pairing = true;
  document.getElementById('pair').textContent = 'gerando…';
  try { const s = await post({phone}); if (!show(s) && !s.paircode) document.getElementById('pair').textContent = 'a uazapi não devolveu código; tente de novo'; }
  catch(e){ document.getElementById('pair').textContent = e.message; }
};
const timer = setInterval(tick, 3000); tick();
</script>`;
}
