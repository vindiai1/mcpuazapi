// Tokens assinados (HMAC-SHA256) e sem estado: sobrevivem a reinícios/deploys
// sem precisar de banco de dados. Trocar AUTH_SECRET ou LOGIN_PASSWORD invalida todos.
import crypto from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function createSigner(authSecret, loginPassword) {
  const key = crypto.createHash('sha256').update(`mcpuazapi:${authSecret}`).digest();
  // "versão" das credenciais: muda se a senha mudar, derrubando sessões antigas.
  const credVersion = crypto
    .createHmac('sha256', key)
    .update(`pw:${loginPassword}`)
    .digest('base64url')
    .slice(0, 16);

  function mac(data) {
    return crypto.createHmac('sha256', key).update(data).digest('base64url');
  }

  function sign(typ, payload, ttlSeconds) {
    const now = Math.floor(Date.now() / 1000);
    const body = { ...payload, typ, v: credVersion, iat: now };
    if (ttlSeconds) body.exp = now + ttlSeconds;
    const encoded = b64url(JSON.stringify(body));
    return `${encoded}.${mac(`${typ}.${encoded}`)}`;
  }

  function verify(typ, token) {
    if (typeof token !== 'string' || token.length > 8192) return null;
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return null;
    const encoded = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(mac(`${typ}.${encoded}`));
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
    let body;
    try {
      body = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (body.typ !== typ || body.v !== credVersion) return null;
    if (body.exp && body.exp < Math.floor(Date.now() / 1000)) return null;
    return body;
  }

  function checkPassword(candidate) {
    if (typeof candidate !== 'string') return false;
    const a = crypto.createHmac('sha256', key).update(candidate).digest();
    const b = crypto.createHmac('sha256', key).update(loginPassword).digest();
    return crypto.timingSafeEqual(a, b);
  }

  return { sign, verify, checkPassword };
}

export function pkceS256(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('base64url');
}
