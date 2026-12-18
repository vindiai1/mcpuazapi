// Saldo de créditos da conta OpenRouter (GET /credits).
// O OpenRouter só responde esse endpoint com uma "management key" (permissão Billing: Read Only).
// Use OPENROUTER_MANAGEMENT_KEY; sem ela, tenta a OPENROUTER_API_KEY normal e explica o que falta.
// Nunca devolve nem loga a chave.
import { fetchRetry } from './net.js';

const round = (n) => Math.round(Number(n) * 100) / 100;

export function createCreditsChecker({ managementKey, apiKey, baseUrl = 'https://openrouter.ai/api/v1' }) {
  const key = managementKey || apiKey;
  const usingManagementKey = Boolean(managementKey);

  async function check({ alertBelow = 15 } = {}) {
    if (!key) throw new Error('Nenhuma chave do OpenRouter configurada. Defina OPENROUTER_MANAGEMENT_KEY na Railway.');
    const res = await fetchRetry(`${baseUrl.replace(/\/$/, '')}/credits`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        usingManagementKey
          ? `O OpenRouter recusou a OPENROUTER_MANAGEMENT_KEY (HTTP ${res.status}). Confira se ela tem a permissão Billing: Read Only e não expirou.`
          : `O OpenRouter só mostra o saldo da conta com uma management key (HTTP ${res.status} com a chave normal). ` +
              'Crie uma em openrouter.ai/settings/management-keys (Access level: Custom, Billing: Read Only) e salve na Railway como OPENROUTER_MANAGEMENT_KEY.',
      );
    }
    if (!res.ok) throw new Error(`OpenRouter respondeu HTTP ${res.status} ao consultar o saldo.`);
    const body = await res.json();
    const data = body?.data || {};
    const total = Number(data.total_credits);
    const usage = Number(data.total_usage);
    if (!Number.isFinite(total) || !Number.isFinite(usage)) throw new Error('Resposta inesperada do OpenRouter (sem total_credits/total_usage).');
    const remaining = round(total - usage);
    return {
      currency: 'USD',
      total_credits: round(total),
      total_usage: round(usage),
      remaining,
      alert_below: alertBelow,
      low: remaining <= alertBelow,
      checked_at: new Date().toISOString(),
    };
  }

  check.info = () => ({ configured: Boolean(key), usingManagementKey });
  return check;
}
