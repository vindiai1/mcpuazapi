// Todas as ferramentas que o servidor pode listar (dono + convidado, com todos os recursos ligados), para a
// impressão digital da skill (src/skill.js). Os stubs só servem para registrar: nada aqui chama a uazapi.
import { createMcpServer } from '../src/tools.js';
import { registerAccountTools } from '../src/account-tools.js';

export function allToolsForFingerprint() {
  const deps = { registry: {}, allowSend: true, store: {}, monitor: {}, transcriber: {}, vision: {}, knowledge: {}, alerts: {}, styles: {}, audioUpload: {}, fileUpload: {}, credits: {}, instanceAdmin: {}, calls: {}, nudges: {} };
  const tools = {};
  for (const scope of [{ isOwner: true }, { isOwner: false, user: { id: 'u' } }]) {
    const server = createMcpServer(deps);
    registerAccountTools(server, { scope, users: {}, instanceAdmin: {}, registry: {} });
    Object.assign(tools, server._registeredTools);
  }
  return tools;
}
