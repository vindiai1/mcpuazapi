// Todas as ferramentas que o servidor pode listar (dono + convidado, com todos os recursos ligados), para a
// impressão digital da skill (src/skill.js). Os stubs só servem para registrar: nada aqui chama a uazapi.
import { buildSkill } from '../src/skill.js';
import { createMcpServer } from '../src/tools.js';
import { registerAccountTools } from '../src/account-tools.js';

// Skill inventada: o texto de verdade não fica no repositório.
export const skill = buildSkill(
  '---\nname: "skill-de-teste"\ndescription: "x"\nmetadata:\n  version: "1.2.0"\n---\n\n# Título\n',
  '# Changelog\n\n## 1.2.0 (2026-12-20)\n- segunda\n\n## 1.0.0 (2026-12-19)\n- primeira\n',
);

export function allToolsForFingerprint() {
  const deps = { registry: {}, allowSend: true, store: {}, monitor: {}, transcriber: {}, vision: {}, knowledge: {}, alerts: {}, styles: {}, audioUpload: {}, fileUpload: {}, credits: {}, instanceAdmin: {}, calls: {}, nudges: {}, outbox: {}, skill };
  const tools = {};
  for (const scope of [{ isOwner: true }, { isOwner: false, user: { id: 'u' } }]) {
    const server = createMcpServer(deps);
    registerAccountTools(server, { scope, users: {}, instanceAdmin: {}, registry: {} });
    Object.assign(tools, server._registeredTools);
  }
  return tools;
}
