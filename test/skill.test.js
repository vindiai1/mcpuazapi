// vindi__skill: a skill entregue pelo MCP e o lock que obriga versão nova quando as ferramentas mudam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { z } from 'zod';
import { lockProblems, mcpSkill, parseChangelog, parseFrontmatter, SKILL_DIR, skillAnswer, toolsFingerprint } from '../src/skill.js';
import { allToolsForFingerprint } from './skill-tools.js';

test('skill: o lock está em dia com as ferramentas e a skill (senão: versão nova + npm run skill:lock)', () => {
  const lock = JSON.parse(fs.readFileSync(`${SKILL_DIR}skill.lock.json`, 'utf8'));
  assert.deepEqual(lockProblems(mcpSkill(), lock, toolsFingerprint(allToolsForFingerprint())), []);
});

test('skill: vindi__skill é listada e responde com versão, changelog e SKILL.md', async () => {
  const tools = allToolsForFingerprint();
  assert.ok(tools.vindi__skill);
  const out = JSON.parse((await tools.vindi__skill.handler({}, {})).content[0].text);
  assert.equal(out.name, 'assistente-whatsapp');
  assert.ok(out.skillMd.includes(`version: "${out.version}"`));
  const same = skillAnswer(mcpSkill(), { sinceVersion: out.version, includeSkill: false });
  assert.equal(same.upToDate, true);
  assert.deepEqual(same.changelog, []);
  assert.equal(same.skillMd, undefined);
  assert.equal(skillAnswer(mcpSkill(), { sinceVersion: '0.0.1' }).upToDate, false);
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
