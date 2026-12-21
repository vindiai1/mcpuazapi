// Atualiza skill.lock.json depois de mudar as ferramentas ou a skill, e só com uma versão nova
// (metadata.version do SKILL.md = entrada mais nova do CHANGELOG.md, maior que a do lock).
// O texto da skill fica fora do repositório: passe a pasta que tem SKILL.md e CHANGELOG.md.
// Rodar: npm run skill:lock -- PASTA   ·   só conferir: npm run skill:lock -- PASTA --check
import fs from 'node:fs';
import path from 'node:path';
import { buildSkill, compareVersions, LOCK_PATH, lockProblems, readLock, toolsFingerprint } from '../src/skill.js';
import { allToolsForFingerprint } from '../test/skill-tools.js';

const dir = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!dir) {
  console.error('Uso: npm run skill:lock -- PASTA (com SKILL.md e CHANGELOG.md) [--check]');
  process.exit(2);
}
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const skill = buildSkill(read('SKILL.md'), read('CHANGELOG.md'));
const fp = toolsFingerprint(allToolsForFingerprint());
const lock = readLock();
const problems = lock ? lockProblems(skill, lock, fp) : ['skill.lock.json não existe.'];
if (process.argv.includes('--check')) {
  console.log(problems.length ? problems.join('\n') : `skill ${skill.name} ${skill.version} em dia com as ferramentas`);
  process.exit(problems.length ? 1 : 0);
}
if (lock && !problems.length) {
  console.log(`skill.lock.json já está em dia (${skill.version})`);
  process.exit(0);
}
if (lock && compareVersions(skill.version, lock.version) <= 0) {
  console.error(`As ferramentas ou a skill mudaram e a versão continua ${skill.version}. Ponha uma versão nova no CHANGELOG.md e no metadata.version do SKILL.md e rode de novo.`);
  process.exit(1);
}
fs.writeFileSync(LOCK_PATH, `${JSON.stringify({ version: skill.version, toolsFingerprint: fp, skillSha256: skill.sha256 }, null, 2)}\n`);
console.log(`skill.lock.json -> ${skill.version}`);
