// vindi__skill: a skill entregue pelo MCP e o lock que obriga versão nova quando as ferramentas mudam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { buildSkill, lockProblems, parseChangelog, parseFrontmatter, readLock, skillAnswer, skillFromEnv, toolsFingerprint } from '../src/skill.js';
import { allToolsForFingerprint, skill } from './skill-tools.js';

test('skill: o lock está em dia com as ferramentas (senão: versão nova + npm run skill:lock)', () => {
  assert.deepEqual(lockProblems(null, readLock(), toolsFingerprint(allToolsForFingerprint())), []);
});

test('skill: vindi__skill responde com versão, changelog e SKILL.md', async () => {
  const out = JSON.parse((await allToolsForFingerprint().vindi__skill.handler({}, {})).content[0].text);
  assert.equal(out.name, 'skill-de-teste');
  assert.equal(out.version, '1.2.0');
  assert.deepEqual(out.changelog.map((c) => c.version), ['1.2.0', '1.0.0']);
  assert.ok(out.skillMd.includes('# Título'));
  const same = skillAnswer(skill, { sinceVersion: '1.2.0', includeSkill: false });
  assert.equal(same.upToDate, true);
  assert.deepEqual(same.changelog, []);
  assert.equal(same.skillMd, undefined);
  const old = skillAnswer(skill, { sinceVersion: '1.0.0' });
  assert.equal(old.upToDate, false);
  assert.deepEqual(old.changelog.map((c) => c.version), ['1.2.0']);
});

test('skill: vem das variáveis; sem elas, ou com erro, o servidor segue sem a ferramenta', () => {
  assert.equal(skillFromEnv({}), null);
  assert.equal(skillFromEnv({ SKILL_MD: 'sem frontmatter', SKILL_CHANGELOG: '' }), null);
  assert.equal(skillFromEnv({ SKILL_MD: skill.skillMd, SKILL_CHANGELOG: '## 9.9.9 (2026-12-20)\n- outra' }), null);
  const s = skillFromEnv({ SKILL_MD: `\n${skill.skillMd.replace(/\n/g, '\r\n')}\n\n`, SKILL_CHANGELOG: '## 1.2.0 (2026-12-20)\n- x' });
  assert.equal(s.sha256, skill.sha256, 'fim de linha e espaço nas pontas não mudam a skill');
  assert.throws(() => buildSkill(skill.skillMd, '## 1.2.0 (2026-12-20)\n- x\n\n## 1.3.0 (2026-12-21)\n- y'), /mais nova primeiro/);
});

test('skill: ferramenta nova ou argumento novo muda a impressão digital', () => {
  const base = { a: { inputSchema: z.object({ x: z.string() }) } };
  const fp = toolsFingerprint(base);
  assert.notEqual(toolsFingerprint({ ...base, b: { inputSchema: z.object({}) } }), fp);
  assert.notEqual(toolsFingerprint({ a: { inputSchema: z.object({ x: z.string(), y: z.string() }) } }), fp);
});

test('skill: lê frontmatter e changelog', () => {
  assert.equal(parseFrontmatter('---\nname: "x"\ndescription: y\nmetadata:\n  version: "1.2.3"\n---\n').version, '1.2.3');
  assert.deepEqual(parseChangelog('## 1.1.0 (2026-12-20)\n- a\n  mais\n\n## 1.0.0 (2026-12-19)\n- b\n'), [
    { version: '1.1.0', date: '2026-12-20', changes: ['a mais'] },
    { version: '1.0.0', date: '2026-12-19', changes: ['b'] },
  ]);
});
