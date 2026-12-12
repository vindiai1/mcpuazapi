// Sinais tirados do texto das mensagens (sem IA):
//  - dados de pagamento (chave PIX, conta, carteira de cripto, IBAN, alias) → alerta de golpe
//  - listas automáticas de estoque/preço → ruído, não geram sugestão
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const PAY_CONTEXT = /\b(pix|chave|pagamento|pagar|pague|paga|deposit\w*|transfer\w*|transfi\w*|conta|cuenta|banco|carteira|wallet|usdt|btc|bitcoin|ted|doc|boleto|giro|alias|iban|swift|recebedor|favorecido|titular)\b/;
const CHANGE = /\b(nov[ao]s?|nuev[ao]s?|mud(ou|amos|ar|ei|aram)|troc(ou|amos|ar|aram)|alter(ou|amos|ar|ado|ada)|atualiz\w*|cambi\w*|outra|otra|diferente)\b[^.\n]{0,40}\b(conta|chave|pix|carteira|wallet|cuenta|dados banc\w*|datos banc\w*|alias|iban|banco)\b/;

const PATTERNS = [
  { kind: 'chave PIX aleatória', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, needsContext: false },
  { kind: 'carteira USDT/TRON', re: /\bT[1-9A-HJ-NP-Za-km-z]{33}\b/g, needsContext: false },
  { kind: 'carteira ETH/USDT', re: /\b0x[a-fA-F0-9]{40}\b/g, needsContext: false },
  { kind: 'carteira BTC', re: /\bbc1[a-z0-9]{25,59}\b/g, needsContext: false },
  { kind: 'IBAN', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/g, needsContext: true },
  { kind: 'CNPJ', re: /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, needsContext: true },
  { kind: 'CPF', re: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b|\b\d{11}\b/g, needsContext: true },
  { kind: 'e-mail', re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, needsContext: true, contextRe: /\b(pix|chave)\b/ },
  { kind: 'telefone (PIX)', re: /\+?\b\d{2}\s?\(?\d{2}\)?\s?9?\d{4}-?\d{4}\b/g, needsContext: true, contextRe: /\b(pix|chave)\b/ },
  { kind: 'agência/conta', re: /\b(?:ag(?:[eê]ncia)?\.?|c\/?c|conta(?: corrente| poupan[cç]a)?|cuenta(?: corriente)?|nro\.? de cuenta)\s*(?:n[ºo°]?\.?)?\s*:?\s*\d[\d.\-/ ]{2,20}\d/gi, needsContext: false },
  { kind: 'alias bancário', re: /\balias\s*:?\s*[\w.\-@]{4,}/gi, needsContext: true },
];

const idNorm = (s) => String(s).replace(/[\s.\-/()+:]/g, '').toLowerCase();

// Devolve { found, identifiers, kinds, changeLanguage } para um texto.
export function detectPayment(text) {
  const raw = String(text || '');
  if (!raw.trim()) return { found: false, identifiers: [], kinds: [], changeLanguage: false };
  const n = norm(raw);
  const hasContext = PAY_CONTEXT.test(n);
  const changeLanguage = CHANGE.test(n);
  const ids = new Map();
  for (const p of PATTERNS) {
    if (p.needsContext && !(p.contextRe ? p.contextRe.test(n) : hasContext)) continue;
    for (const m of raw.matchAll(p.re)) {
      const v = m[0].trim();
      const key = idNorm(v.replace(/^(ag[eê]ncia|ag\.?|c\/?c|conta( corrente| poupan[cç]a)?|cuenta( corriente)?|nro\.? de cuenta|alias)\s*(n[ºo°]?\.?)?\s*:?/i, ''));
      if (key.length < 5) continue;
      if (!ids.has(key)) ids.set(key, { value: v, kind: p.kind });
    }
  }
  const all = [...ids.entries()].map(([key, v]) => ({ key, value: v.value, kind: v.kind }));
  // descarta pedaços de um identificador maior (ex.: o fim de uma chave aleatória lido como telefone)
  const identifiers = all.filter((i) => !all.some((o) => o !== i && o.key.length > i.key.length && o.key.includes(i.key)));
  return {
    found: identifiers.length > 0 || changeLanguage,
    identifiers,
    kinds: [...new Set(identifiers.map((i) => i.kind))],
    changeLanguage,
  };
}

// true se a resposta sugerida repete algum dos dados de pagamento.
export function repeatsIdentifiers(reply, identifiers) {
  const r = idNorm(reply);
  return identifiers.some((i) => i.key.length >= 5 && r.includes(i.key));
}

const NOISE_TITLES = [
  'conferencia geral de estoque',
  'lista disponivel',
  'lista de precos',
  'tabela de precos',
  'lista atualizada',
  'lista actualizada',
  'lista de precios',
  'stock disponible',
  'precios actualizados',
  'estoque disponivel',
  'estoque atualizado',
  'pronta entrega',
];
const PRICE_LINE = /(r\$|us\$|u\$s|usd|gs\.?|₲|\$)\s?\d|\d[\d.,]*\s?(usd|us\$|\$|gs)\b|\b\d{1,3}(?:[.,]\d{3})*[.,]\d{2}\b/i;

// true para listas automáticas de estoque/preço (não geram sugestão).
export function isNoise(text, extraPatterns = []) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  const n = norm(raw);
  const head = n.split('\n').slice(0, 4).join(' ');
  if (NOISE_TITLES.some((t) => head.includes(t))) return true;
  if (extraPatterns.some((p) => p && n.includes(norm(p)))) return true;
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 8) {
    const priced = lines.filter((l) => PRICE_LINE.test(l)).length;
    if (priced / lines.length >= 0.5) return true;
  }
  return false;
}
