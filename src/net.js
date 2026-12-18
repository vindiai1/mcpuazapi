// Erros de rede do fetch do Node (undici) e repetição segura.
//
// O fetch do Node joga um TypeError genérico "fetch failed" quando a conexão cai antes da
// resposta (conexão resetada, socket keep-alive fechado pelo outro lado, DNS, recusa, timeout
// de conexão). O motivo real fica em err.cause (code: ECONNRESET, UND_ERR_SOCKET, ...).

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Erros em que a requisição com certeza não chegou ao servidor (falhou ao conectar).
const CONNECT_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CONNECT',
]);

function causeOf(err) {
  let c = err?.cause;
  // conexão a vários IPs (happy eyeballs) vem como AggregateError
  if (c && !c.code && Array.isArray(c.errors) && c.errors.length) c = c.errors[0];
  return c;
}

export function isTimeout(err) {
  return err?.name === 'TimeoutError' || (err?.name === 'AbortError' && /timeout/i.test(String(err?.message)));
}

// Falha de rede (não é resposta HTTP do servidor).
export function isNetworkError(err) {
  if (!err || err.status) return false;
  if (isTimeout(err)) return true;
  if (err.name === 'TypeError' && /fetch failed|terminated|other side closed/i.test(String(err.message))) return true;
  const c = causeOf(err);
  return Boolean(c && (c.code || /socket|ECONN/i.test(String(c.message))));
}

// A requisição com certeza não saiu (pode repetir até envio).
export function neverReachedServer(err) {
  const c = causeOf(err);
  return Boolean(c && CONNECT_CODES.has(c.code));
}

// "ECONNRESET: read ECONNRESET", "timeout de 30 s", ...
export function describeNetError(err, timeoutMs) {
  if (isTimeout(err)) return `sem resposta em ${Math.round((timeoutMs || 0) / 1000) || '?'} s (timeout)`;
  const c = causeOf(err);
  if (!c) return err?.message || String(err);
  const code = c.code ? `${c.code}: ` : '';
  return `${code}${c.message || err.message}`.slice(0, 200);
}

// fetch com repetição só para falhas de rede (nunca para respostas HTTP). Use em chamadas que
// podem ser repetidas sem efeito colateral: GET de arquivos e modelos, chamadas à IA.
export async function fetchRetry(url, init = {}, { retries = 2, baseMs = 500, label } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err) {
      const retry = attempt < retries && isNetworkError(err) && !isTimeout(err);
      if (!retry) {
        if (isNetworkError(err)) {
          const e = new Error(`${label ? `${label}: ` : ''}falha de rede (${describeNetError(err)})`);
          e.cause = err;
          throw e;
        }
        throw err;
      }
      console.warn(`[rede] ${label || 'fetch'} falhou (${describeNetError(err)}), tentando de novo (${attempt + 1}/${retries})`);
      await sleep(baseMs * 2 ** attempt);
    }
  }
}
