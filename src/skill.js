// A skill do Claude que este MCP recomenda (skill/SKILL.md), com versão e changelog (ferramenta vindi__skill),
// para o Claude comparar com a skill salva na conta e propor a atualização.
//
// skill/SKILL.md          a skill; metadata.version no frontmatter é a versão
// skill/CHANGELOG.md      "## 1.2.0 (2026-12-19)", mais nova primeiro, linhas "- " embaixo
// skill/skill.lock.json   para o que a skill foi escrita: impressão digital das ferramentas e hash do SKILL.md.
//                         test/skill.test.js falha quando as ferramentas ou a skill mudam e o lock não;
//                         npm run skill:lock só atualiza o lock com uma versão nova.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SKILL_DIR = fileURLToPath(new URL('../skill/', import.meta.url));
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

export const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

export function loadSkill(dir = SKILL_DIR) {
  const skillMd = fs.readFileSync(`${dir}SKILL.md`, 'utf8');
  const changelog = parseChangelog(fs.readFileSync(`${dir}CHANGELOG.md`, 'utf8'));
  const fm = parseFrontmatter(skillMd);
  if (!fm.name) throw new Error('SKILL.md: frontmatter sem name');
  if (!changelog.length) throw new Error("CHANGELOG.md sem entrada '## x.y.z (AAAA-MM-DD)'");
  if (fm.version !== changelog[0].version) throw new Error(`SKILL.md metadata.version (${fm.version || 'faltando'}) não é a entrada mais nova do CHANGELOG (${changelog[0].version})`);
  for (let i = 1; i < changelog.length; i++) {
    if (compareVersions(changelog[i - 1].version, changelog[i].version) <= 0) throw new Error(`CHANGELOG.md: ${changelog[i - 1].version} tem que ser mais nova que ${changelog[i].version} (mais nova primeiro)`);
  }
  return { name: fm.name, description: fm.description, version: fm.version, updatedAt: changelog[0].date, changelog, skillMd, sha256: sha256(skillMd) };
}

let cached;
export const mcpSkill = () => (cached ??= loadSkill());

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
  const fix = 'Atualize skill/SKILL.md, ponha uma versão nova no skill/CHANGELOG.md e no metadata.version do SKILL.md e rode npm run skill:lock.';
  const p = [];
  if (lock.toolsFingerprint !== fingerprint) p.push(`As ferramentas do MCP mudaram desde a skill ${lock.version}. ${fix}`);
  if (lock.skillSha256 !== bundle.sha256) p.push(`skill/SKILL.md mudou desde a ${lock.version}. ${fix}`);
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
