// A skill do Claude que este MCP recomenda, com versão e changelog (ferramenta vindi__skill), para o Claude
// comparar com a skill salva na conta e propor a atualização.
//
// O texto NÃO fica no repositório (tem preferências pessoais): vem de duas variáveis do servidor, como as KNOWLEDGE_*.
//   SKILL_MD          o SKILL.md inteiro; metadata.version no frontmatter é a versão
//   SKILL_CHANGELOG   "## 1.2.0 (2026-12-19)", mais nova primeiro, linhas "- " embaixo
// No repositório fica só skill.lock.json: para qual versão as ferramentas foram feitas (impressão digital das
// ferramentas e hash do SKILL.md). test/skill.test.js falha quando as ferramentas mudam e o lock não;
// npm run skill:lock -- PASTA só atualiza o lock com uma versão nova.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LOCK_PATH = fileURLToPath(new URL('../skill.lock.json', import.meta.url));
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function compareVersions(a, b) {
  const pa = SEMVER.exec(a);
  const pb = SEMVER.exec(b);
  if (!pa || !pb) throw new Error(`versão inválida (x.y.z): ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return d;
  }
  return 0;
}

export function parseFrontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
  if (!m) throw new Error('SKILL.md sem frontmatter');
  const unquote = (v) => v.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  const out = { name: '', description: '', version: '' };
  let inMetadata = false;
  for (const line of m[1].split(/\r?\n/)) {
    const top = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
    if (top) {
      inMetadata = top[1] === 'metadata';
      if (top[1] === 'name') out.name = unquote(top[2]);
      if (top[1] === 'description') out.description = unquote(top[2]);
      continue;
    }
    const nested = /^\s+version:\s*(.*)$/.exec(line);
    if (inMetadata && nested) out.version = unquote(nested[1]);
  }
  return out;
}

export function parseChangelog(md) {
  const out = [];
  for (const line of md.split(/\r?\n/)) {
    const h = /^##\s+(\d+\.\d+\.\d+)\s+\((\d{4}-\d{2}-\d{2})\)\s*$/.exec(line);
    if (h) {
      out.push({ version: h[1], date: h[2], changes: [] });
      continue;
    }
    const cur = out[out.length - 1];
    if (!cur) continue;
    if (/^\s*-\s+/.test(line)) cur.changes.push(line.replace(/^\s*-\s+/, '').trim());
    else if (line.trim() && cur.changes.length && /^\s+/.test(line)) cur.changes[cur.changes.length - 1] += ` ${line.trim()}`;
  }
  return out;
}

// Mesmo texto com fim de linha ou espaço final diferente (colado na variável) é a mesma skill.
const tidy = (text) => `${String(text || '').replace(/\r\n/g, '\n').trim()}\n`;
export const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

export function buildSkill(md, changelogMd) {
  const skillMd = tidy(md);
  const changelog = parseChangelog(tidy(changelogMd));
  const fm = parseFrontmatter(skillMd);
  if (!fm.name) throw new Error('SKILL.md: frontmatter sem name');
  if (!changelog.length) throw new Error("CHANGELOG.md sem entrada '## x.y.z (AAAA-MM-DD)'");
  if (fm.version !== changelog[0].version) throw new Error(`SKILL.md metadata.version (${fm.version || 'faltando'}) não é a entrada mais nova do CHANGELOG (${changelog[0].version})`);
  for (let i = 1; i < changelog.length; i++) {
    if (compareVersions(changelog[i - 1].version, changelog[i].version) <= 0) throw new Error(`CHANGELOG.md: ${changelog[i - 1].version} tem que ser mais nova que ${changelog[i].version} (mais nova primeiro)`);
  }
  return { name: fm.name, description: fm.description, version: fm.version, updatedAt: changelog[0].date, changelog, skillMd, sha256: sha256(skillMd) };
}

export const readLock = () => (fs.existsSync(LOCK_PATH) ? JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8')) : null);

// A skill configurada no servidor, ou null (o MCP funciona igual sem ela, só não oferece vindi__skill).
export function skillFromEnv(env = process.env) {
  if (!env.SKILL_MD?.trim()) return null;
  try {
    const skill = buildSkill(env.SKILL_MD, env.SKILL_CHANGELOG);
    const lock = readLock();
    console.log(`[skill] ${skill.name} ${skill.version} (${skill.updatedAt}) carregada`);
    if (lock && lock.skillSha256 !== skill.sha256) console.warn(`[skill] ATENÇÃO: as ferramentas foram feitas para a skill ${lock.version} e a do servidor (${skill.version}) tem outro texto: atualize SKILL_MD e SKILL_CHANGELOG`);
    return skill;
  } catch (err) {
    console.error(`[skill] SKILL_MD/SKILL_CHANGELOG com problema, vindi__skill desligada: ${err.message}`);
    return null;
  }
}

/** Nome e nomes dos argumentos de cada ferramenta registrada (McpServer): o que a skill tem que acompanhar. */
export function toolsFingerprint(registered) {
  const lines = Object.entries(registered)
    .map(([name, t]) => {
      const s = t.inputSchema;
      const keys = Object.keys(s?.shape ?? (s && !s.def ? s : {}) ?? {});
      return `${name}(${keys.sort().join(',')})`;
    })
    .sort();
  return sha256(lines.join('\n'));
}

export function lockProblems(bundle, lock, fingerprint) {
  const fix = 'Atualize o SKILL.md, ponha uma versão nova no CHANGELOG.md e no metadata.version, rode npm run skill:lock -- PASTA e troque SKILL_MD e SKILL_CHANGELOG no servidor.';
  const p = [];
  if (lock.toolsFingerprint !== fingerprint) p.push(`As ferramentas do MCP mudaram desde a skill ${lock.version}. ${fix}`);
  if (!bundle) return p; // sem o texto (caso do repositório), só as ferramentas são conferidas
  if (lock.skillSha256 !== bundle.sha256) p.push(`O SKILL.md mudou desde a ${lock.version}. ${fix}`);
  if (lock.version !== bundle.version) p.push(`skill.lock.json é da ${lock.version}, a skill é ${bundle.version}: rode npm run skill:lock.`);
  return p;
}

export function skillAnswer(bundle, args = {}) {
  const since = typeof args.sinceVersion === 'string' && SEMVER.test(args.sinceVersion.trim()) ? args.sinceVersion.trim() : null;
  const changelog = since ? bundle.changelog.filter((c) => compareVersions(c.version, since) > 0) : bundle.changelog;
  return {
    name: bundle.name,
    version: bundle.version,
    updatedAt: bundle.updatedAt,
    sha256: bundle.sha256,
    ...(since ? { sinceVersion: since, upToDate: compareVersions(bundle.version, since) <= 0 } : {}),
    changelog,
    ...(args.includeSkill === false ? {} : { skillMd: bundle.skillMd }),
    next: 'Compare version com o metadata.version da skill salva no Claude da pessoa (sem versão = mais antiga que 1.0.0). Se for diferente, proponha trocar a skill salva pelo skillMd, mostrando as entradas do changelog mais novas que a dela; salve só depois do sim.',
  };
}
