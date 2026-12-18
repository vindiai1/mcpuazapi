// Servidor de autorização OAuth 2.1 mínimo para conectores MCP do Claude:
// - Metadados (RFC 8414) e Protected Resource Metadata (RFC 9728)
// - Registro dinâmico de clientes (RFC 7591), sem estado
// - Authorization Code + PKCE (S256) obrigatório, com tela de login por senha
// - Refresh token
import express from 'express';
import { createSigner, pkceS256, randomId } from './tokens.js';
import { OWNER_ID } from './users.js';

const CODE_TTL = 300; // 5 min
const SCOPE = 'whatsapp';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function loginPage({ params, error, clientName, username }) {
  const hidden = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n      ');
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Autorizar acesso ao WhatsApp</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background:#f4f5f7; margin:0; display:flex; min-height:100vh; align-items:center; justify-content:center; color:#1f2328; }
    main { background:#fff; padding:32px; border-radius:12px; box-shadow:0 2px 12px rgba(0,0,0,.08); width:100%; max-width:380px; }
    h1 { font-size:20px; margin:0 0 8px; }
    p { font-size:14px; color:#57606a; margin:0 0 20px; line-height:1.4; }
    label { display:block; font-size:14px; font-weight:600; margin-bottom:6px; }
    input[type=password], input[type=text] { width:100%; box-sizing:border-box; padding:10px 12px; font-size:16px; border:1px solid #d0d7de; border-radius:8px; }
    button { margin-top:16px; width:100%; padding:11px; font-size:16px; font-weight:600; color:#fff; background:#1a7f37; border:0; border-radius:8px; cursor:pointer; }
    .err { background:#ffebe9; color:#a40e26; padding:10px 12px; border-radius:8px; font-size:14px; margin-bottom:16px; }
  </style>
</head>
<body>
  <main>
    <h1>Conectar WhatsApp (uazapi)</h1>
    <p><strong>${escapeHtml(clientName || 'Um aplicativo')}</strong> quer acesso para ler e responder suas conversas e grupos do WhatsApp. Entre com seu usuário e sua senha para autorizar.</p>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
    <form method="post" action="/authorize" autocomplete="off">
      ${hidden}
      <label for="username">Usuário</label>
      <input id="username" name="username" type="text" autocapitalize="none" autocomplete="username" value="${escapeHtml(username || '')}" placeholder="quem recebeu convite">
      <label for="password" style="margin-top:12px">Senha</label>
      <input id="password" name="password" type="password" required autofocus>
      <button type="submit">Autorizar</button>
    </form>
  </main>
</body>
</html>`;
}

// Limite simples de tentativas de senha por IP (em memória).
function createRateLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of hits) if (entry.reset < now) hits.delete(ip);
  }, 60_000).unref();
  return {
    blocked(ip) {
      const e = hits.get(ip);
      return e && e.reset > Date.now() && e.count >= max;
    },
    fail(ip) {
      const now = Date.now();
      const e = hits.get(ip);
      if (!e || e.reset < now) hits.set(ip, { count: 1, reset: now + windowMs });
      else e.count += 1;
    },
    clear(ip) {
      hits.delete(ip);
    },
  };
}

export function createOAuth(config, users = null) {
  const signer = createSigner(config.authSecret, config.loginPassword);
  const limiter = createRateLimiter();
  const usedCodes = new Map(); // jti -> exp (impede reutilização do código)
  setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const [jti, exp] of usedCodes) if (exp < now) usedCodes.delete(jti);
  }, 60_000).unref();

  // Quem é o dono do token. Tokens antigos (sem uid) são do dono: o conector do Denis continua funcionando.
  const userClaims = (c) => (c && c.uid && c.uid !== OWNER_ID ? { uid: c.uid, uv: c.uv ?? c.ver } : {});
  const sessionValid = (c) => !c?.uid || c.uid === OWNER_ID || Boolean(users && users.sessionValid(c.uid, c.uv));

  const baseUrl = (req) => config.publicUrl || `${req.protocol}://${req.get('host')}`;
  const resourceUrl = (req) => `${baseUrl(req)}/mcp`;

  function redirectAllowed(uri) {
    let u;
    try {
      u = new URL(uri);
    } catch {
      return false;
    }
    if (u.hash) return false;
    const host = u.hostname.toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return false;
    return config.allowedRedirectHosts.some((h) => host === h || host.endsWith(`.${h}`));
  }

  function authServerMetadata(req) {
    const base = baseUrl(req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
    };
  }

  function protectedResourceMetadata(req) {
    return {
      resource: resourceUrl(req),
      authorization_servers: [baseUrl(req)],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'WhatsApp (uazapi) MCP',
    };
  }

  function oauthError(res, status, error, description) {
    res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: description });
  }

  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: '32kb' }));
  router.use(express.json({ limit: '32kb' }));

  router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration'], (req, res) => {
    res.json(authServerMetadata(req));
  });
  router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => {
    res.json(protectedResourceMetadata(req));
  });

  // Registro dinâmico (RFC 7591). O client_id é um token assinado que carrega
  // as redirect_uris, então não é preciso guardar nada no servidor.
  router.post('/register', (req, res) => {
    const body = req.body || {};
    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
      return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris é obrigatório');
    }
    for (const uri of redirectUris) {
      if (typeof uri !== 'string' || !redirectAllowed(uri)) {
        return oauthError(res, 400, 'invalid_redirect_uri', `redirect_uri não permitida: ${uri}`);
      }
    }
    const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined;
    const clientId = signer.sign('client', { r: redirectUris, n: clientName, j: randomId(6) });
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    });
  });

  function validateAuthorizeParams(p) {
    const client = signer.verify('client', p.client_id);
    if (!client) return { fatal: 'client_id inválido ou expirado. Remova e adicione o conector novamente.' };
    if (!p.redirect_uri || !client.r.includes(p.redirect_uri)) return { fatal: 'redirect_uri não registrada para este cliente.' };
    const redirectError = (error, description) => {
      const u = new URL(p.redirect_uri);
      u.searchParams.set('error', error);
      if (description) u.searchParams.set('error_description', description);
      if (p.state) u.searchParams.set('state', p.state);
      return { redirect: u.toString() };
    };
    if (p.response_type !== 'code') return redirectError('unsupported_response_type', 'Use response_type=code');
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return redirectError('invalid_request', 'PKCE S256 é obrigatório');
    return { client };
  }

  const pickParams = (src) => ({
    response_type: src.response_type,
    client_id: src.client_id,
    redirect_uri: src.redirect_uri,
    code_challenge: src.code_challenge,
    code_challenge_method: src.code_challenge_method,
    state: src.state,
    scope: src.scope,
    resource: src.resource,
  });

  const securityHeaders = (res) =>
    res.set({
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    });

  router.get('/authorize', (req, res) => {
    const params = pickParams(req.query);
    const v = validateAuthorizeParams(params);
    securityHeaders(res);
    if (v.fatal) return res.status(400).type('text/plain').send(v.fatal);
    if (v.redirect) return res.redirect(302, v.redirect);
    res.type('html').send(loginPage({ params, clientName: v.client.n }));
  });

  router.post('/authorize', (req, res) => {
    const params = pickParams(req.body || {});
    const v = validateAuthorizeParams(params);
    securityHeaders(res);
    if (v.fatal) return res.status(400).type('text/plain').send(v.fatal);
    if (v.redirect) return res.redirect(302, v.redirect);

    const ip = req.ip || 'unknown';
    if (limiter.blocked(ip)) {
      return res.status(429).type('html').send(loginPage({ params, clientName: v.client.n, error: 'Muitas tentativas. Aguarde 15 minutos.' }));
    }
    // Sem usuário = dono (LOGIN_PASSWORD), como sempre foi. Com usuário = convidado (conta criada pelo convite).
    const username = String(req.body.username || '').trim();
    let who = null;
    if (!username) who = signer.checkPassword(req.body.password) ? { id: OWNER_ID, ver: 0 } : null;
    else who = users ? users.authenticate(username, req.body.password) : null;
    if (!who) {
      limiter.fail(ip);
      console.warn(`[oauth] login recusado (ip=${ip}${username ? ', com usuário' : ''})`);
      return res.status(401).type('html').send(loginPage({ params, clientName: v.client.n, username, error: username ? 'Usuário ou senha incorretos.' : 'Senha incorreta.' }));
    }
    limiter.clear(ip);

    const code = signer.sign(
      'code',
      { cid: params.client_id, ru: params.redirect_uri, cc: params.code_challenge, res: params.resource, jti: randomId(), ...userClaims({ uid: who.id, uv: who.ver }) },
      CODE_TTL,
    );
    const u = new URL(params.redirect_uri);
    u.searchParams.set('code', code);
    if (params.state) u.searchParams.set('state', params.state);
    console.log(`[oauth] autorização concedida para "${v.client.n || 'cliente'}"${who.id === OWNER_ID ? '' : ` (convidado ${username.toLowerCase()})`}`);
    res.redirect(302, u.toString());
  });

  function issueTokens(req, clientId, resource, claims) {
    const aud = resource || resourceUrl(req);
    const who = userClaims(claims);
    const accessToken = signer.sign('access', { cid: clientId.slice(0, 32), aud, scope: SCOPE, ...who }, config.accessTokenTtl);
    const refreshToken = signer.sign('refresh', { cid: clientId, aud, jti: randomId(), ...who }, config.refreshTokenTtl);
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: config.accessTokenTtl,
      refresh_token: refreshToken,
      scope: SCOPE,
    };
  }

  router.post('/token', (req, res) => {
    const body = req.body || {};
    if (body.grant_type === 'authorization_code') {
      const code = signer.verify('code', body.code);
      if (!code) return oauthError(res, 400, 'invalid_grant', 'Código inválido ou expirado');
      if (usedCodes.has(code.jti)) return oauthError(res, 400, 'invalid_grant', 'Código já utilizado');
      if (body.client_id && body.client_id !== code.cid) return oauthError(res, 400, 'invalid_grant', 'client_id não confere');
      if (body.redirect_uri && body.redirect_uri !== code.ru) return oauthError(res, 400, 'invalid_grant', 'redirect_uri não confere');
      if (!body.code_verifier || pkceS256(body.code_verifier) !== code.cc) {
        return oauthError(res, 400, 'invalid_grant', 'code_verifier inválido');
      }
      if (!sessionValid(code)) return oauthError(res, 400, 'invalid_grant', 'Acesso revogado');
      usedCodes.set(code.jti, code.exp);
      return res.set('Cache-Control', 'no-store').json(issueTokens(req, code.cid, code.res, code));
    }
    if (body.grant_type === 'refresh_token') {
      const rt = signer.verify('refresh', body.refresh_token);
      if (!rt) return oauthError(res, 400, 'invalid_grant', 'Refresh token inválido ou expirado');
      if (body.client_id && body.client_id !== rt.cid) return oauthError(res, 400, 'invalid_grant', 'client_id não confere');
      if (!sessionValid(rt)) return oauthError(res, 400, 'invalid_grant', 'Acesso revogado ou senha trocada. Conecte de novo.');
      return res.set('Cache-Control', 'no-store').json(issueTokens(req, rt.cid, rt.aud, rt));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code ou refresh_token');
  });

  // Middleware que protege o endpoint MCP.
  function requireBearer(req, res, next) {
    const header = req.get('authorization') || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    let token = match ? signer.verify('access', match[1].trim()) : null;
    if (token && !sessionValid(token)) token = null; // convidado revogado: corta na hora
    if (!token) {
      const metadataUrl = `${baseUrl(req)}/.well-known/oauth-protected-resource`;
      res.set(
        'WWW-Authenticate',
        `Bearer resource_metadata="${metadataUrl}"${match ? ', error="invalid_token"' : ''}`,
      );
      return res.status(401).json({ error: 'unauthorized', error_description: 'Token de acesso ausente ou inválido' });
    }
    req.auth = { ...token, uid: token.uid || OWNER_ID };
    next();
  }

  return { router, requireBearer };
}
