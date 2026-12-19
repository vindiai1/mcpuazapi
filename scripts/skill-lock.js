// Atualiza skill/skill.lock.json depois de mudar as ferramentas ou a skill, e só com uma versão nova
// (metadata.version do SKILL.md = entrada mais nova do CHANGELOG.md, maior que a do lock).
// Rodar: npm run skill:lock   ·   só conferir: npm run skill:lock -- --check
import fs from 'node:fs';
import { compareVersions, loadSkill, lockProblems, SKILL_DIR, toolsFingerprint } from '../src/skill.js';
import { allToolsForFingerprint } from '../test/skill-tools.js';

const lockPath = `${SKILL_DIR}skill.lock.json`;
const skill = loadSkill();
const fp = toolsFingerprint(allToolsForFingerprint());
const lock = fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : null;
const problems = lock ? lockProblems(skill, lock, fp) : ['skill/skill.lock.json não existe: rode npm run skill:lock.'];
if (process.argv.includes('--check')) {
  console.log(problems.length ? problems.join('\n') : `skill ${skill.name} ${skill.version} em dia com as ferramentas`);
  process.exit(problems.length ? 1 : 0);
}
if (lock && !problems.length) {
  console.log(`skill.lock.json já está em dia (${skill.version})`);
  process.exit(0);
}
if (lock && (lock.toolsFingerprint !== fp || lock.skillSha256 !== skill.sha256) && compareVersions(skill.version, lock.version) <= 0) {
  console.error(`As ferramentas ou a skill mudaram e a versão continua ${skill.version}. Ponha uma versão nova no CHANGELOG.md e no metadata.version do SKILL.md e rode de novo.`);
  process.exit(1);
}
fs.writeFileSync(lockPath, `${JSON.stringify({ version: skill.version, toolsFingerprint: fp, skillSha256: skill.sha256 }, null, 2)}\n`);
console.log(`skill.lock.json -> ${skill.version}`);
