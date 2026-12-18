// Ferramentas de contas: o dono convida, lista, revoga e atribui números; o convidado vê a própria conta e
// conecta o próprio WhatsApp. Registradas por cima do servidor MCP criado em tools.js.
import { z } from 'zod';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const json = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
function wrap(fn) {
  return async (args) => {
    try {
      return json(await fn(args || {}));
    } catch (err) {
      console.error('[tool] erro:', err?.message || err);
      return { isError: true, content: [{ type: 'text', text: `Erro: ${err?.message || err}` }] };
    }
  };
}
const slug = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);

// Cria (se preciso) a instância do convidado, atribui a ele e inicia a conexão. Usado pela ferramenta e pela página do convite.
export async function connectMemberWhatsApp({ users, instanceAdmin, registry, userId, phone, linkMinutes = 60 }) {
  if (!instanceAdmin?.enabled) throw new Error('Este servidor não tem o token de admin da uazapi; peça ao dono para conectar o seu número.');
  const user = users.get(userId);
  if (!user || !user.active) throw new Error('Conta não encontrada ou revogada.');
  let name = user.instances[0];
  let created = false;
  if (!name) {
    const taken = new Set((await instanceAdmin.listRaw()).map((i) => String(i.name || '').toLowerCase()));
    const baseName = `convidado-${slug(user.username)}`;
    name = baseName;
    for (let n = 2; taken.has(name); n++) name = `${baseName}-${n}`;
    const c = await instanceAdmin.create(name);
    name = c.name;
    users.assignInstance(user.id, name);
    created = true;
    await registry.all({ refresh: true }).catch(() => {});
  }
  const inst = await instanceAdmin.find(name);
  const before = await instanceAdmin.status(inst).catch(() => ({}));
  if (before.connected) return { instance: inst.name, created, alreadyConnected: true, number: before.number, profileName: before.profileName };
  const s = await instanceAdmin.startConnect(inst, phone);
  const link = instanceAdmin.connectLink(inst.name, linkMinutes);
  return {
    instance: inst.name,
    created,
    status: s.status,
    paircode: phone ? s.paircode || 'a uazapi não devolveu código; tente de novo ou use o QR Code' : undefined,
    qrcode: phone ? undefined : s.qrcode,
    connectUrl: link.connectUrl,
    qrImageUrl: phone ? undefined : link.qrImageUrl,
    linkExpiresInMinutes: link.expiresInMinutes,
  };
}

export function registerAccountTools(server, { scope, users, instanceAdmin, registry }) {
  if (scope.isOwner) {
    server.registerTool(
      'create_invite',
      {
        title: 'Convidar alguém para usar o WhatsApp no Claude',
        description:
          'Cria um link de convite de uso único (vale "days" dias, padrão 7) para outra pessoa usar este MCP com o WhatsApp DELA. ' +
          'No link ela escolhe usuário e senha; com create_whatsapp=true (padrão) a página já cria um número (instância) para ela na uazapi e mostra o QR Code. ' +
          'Ela só enxerga os números dela; você (master) vê tudo, inclusive os dela. Mostre o link ao usuário; mandar o link para alguém por mensagem precisa do ok dele.',
        inputSchema: {
          name: z.string().min(2).max(80).describe('Nome do convidado (ex.: "Thulaif")'),
          days: z.number().int().min(1).max(30).default(7),
          create_whatsapp: z.boolean().default(true).describe('Criar a instância dele na uazapi ao aceitar (ocupa uma instância do servidor)'),
        },
        annotations: WRITE,
      },
      wrap(async ({ name, days, create_whatsapp }) => users.createInvite({ name, days, createInstance: create_whatsapp })),
    );

    server.registerTool(
      'list_users',
      {
        title: 'Convidados e convites',
        description: 'Lista os convidados (usuário, números atribuídos, ativo ou revogado, último login) e os convites (aberto, usado, vencido, cancelado).',
        inputSchema: {},
        annotations: READ,
      },
      wrap(async () => ({ users: users.list(), invites: users.listInvites().slice(0, 30) })),
    );

    server.registerTool(
      'revoke_user',
      {
        title: 'Tirar o acesso de um convidado',
        description:
          'Revoga o acesso de um convidado na hora: o conector dele para de funcionar e os convites abertos dele são cancelados. ' +
          'O número (instância) dele continua no servidor e atribuído a ele (use unassign_instance ou delete_instance para mexer). Confirme com o usuário antes.',
        inputSchema: { user: z.string().describe('Usuário, nome ou id do convidado') },
        annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      },
      wrap(async ({ user }) => ({ revoked: true, user: users.revokeUser(user) })),
    );

    server.registerTool(
      'reactivate_user',
      {
        title: 'Devolver o acesso de um convidado',
        description: 'Reativa um convidado revogado. Ele precisa entrar de novo no conector.',
        inputSchema: { user: z.string() },
        annotations: WRITE,
      },
      wrap(async ({ user }) => ({ reactivated: true, user: users.reactivateUser(user) })),
    );

    server.registerTool(
      'cancel_invite',
      {
        title: 'Cancelar convite',
        description: 'Cancela um convite ainda não usado (o link deixa de funcionar).',
        inputSchema: { id: z.string().describe('Id do convite (de list_users)') },
        annotations: { ...WRITE, idempotentHint: true },
      },
      wrap(async ({ id }) => ({ cancelled: true, invite: users.revokeInvite(id) })),
    );

    server.registerTool(
      'reset_user_password',
      {
        title: 'Link de senha nova para um convidado',
        description: 'Gera um link de uso único para o convidado criar uma senha nova (quando ele esqueceu). As sessões antigas dele caem quando ele salvar.',
        inputSchema: { user: z.string(), days: z.number().int().min(1).max(30).default(3) },
        annotations: WRITE,
      },
      wrap(async ({ user, days }) => users.createInvite({ userRef: user, days })),
    );

    server.registerTool(
      'assign_instance',
      {
        title: 'Dar um número (instância) a um convidado',
        description:
          'Atribui uma instância que já existe no servidor uazapi a um convidado. A partir daí só ele a vê nas ferramentas de mensagem ' +
          '(você, como master, continua vendo e usando). Confirme com o usuário antes, principalmente se for um número que ele usa.',
        inputSchema: { user: z.string(), instance: z.string().describe('Nome da instância (veja list_instances)') },
        annotations: WRITE,
      },
      wrap(async ({ user, instance }) => {
        if (!instanceAdmin?.enabled) throw new Error('Precisa do UAZAPI_ADMIN_TOKEN.');
        const inst = await instanceAdmin.find(instance);
        const u = users.assignInstance(user, inst.name);
        await registry.all({ refresh: true }).catch(() => {});
        return { assigned: true, instance: inst.name, user: u };
      }),
    );

    server.registerTool(
      'unassign_instance',
      {
        title: 'Tirar um número de um convidado',
        description: 'Desfaz a atribuição: o convidado deixa de ver a instância. Não desconecta nem apaga nada.',
        inputSchema: { user: z.string(), instance: z.string() },
        annotations: WRITE,
      },
      wrap(async ({ user, instance }) => {
        const u = users.unassignInstance(user, instance);
        await registry.all({ refresh: true }).catch(() => {});
        return { unassigned: true, instance, user: u };
      }),
    );
    return;
  }

  // ---------- Convidado ----------
  server.registerTool(
    'my_account',
    {
      title: 'Minha conta',
      description: 'Mostra seu usuário e seus números de WhatsApp (instâncias) com o status de cada um.',
      inputSchema: {},
      annotations: READ,
    },
    wrap(async () => {
      const me = users.get(scope.uid);
      const list = await registry.all({ refresh: true }).catch(() => []);
      return {
        username: me?.username,
        name: me?.name,
        whatsapp: (me?.instances || []).map((n) => {
          const i = list.find((x) => x.name === n);
          return { instance: n, status: i?.status || 'desconhecido', number: i?.number, profileName: i?.profileName };
        }),
        hint: me?.instances?.length ? undefined : 'Você ainda não tem WhatsApp conectado: use connect_my_whatsapp.',
      };
    }),
  );

  server.registerTool(
    'connect_my_whatsapp',
    {
      title: 'Conectar meu WhatsApp',
      description:
        'Conecta (ou reconecta) o SEU WhatsApp. Se você ainda não tem número no servidor, cria um. Sem "phone": devolve o QR Code (imagem e connectUrl, ' +
        'uma página que renova o QR sozinha); escaneie no celular em WhatsApp > Aparelhos conectados > Conectar aparelho. ' +
        'Com "phone" (DDI+DDD+número): devolve um código de 8 caracteres para digitar no celular (Conectar com número de telefone).',
      inputSchema: {
        phone: z.string().optional(),
        link_minutes: z.number().int().min(5).max(1440).default(60),
      },
      annotations: { ...WRITE, openWorldHint: true },
    },
    async ({ phone, link_minutes }) => {
      try {
        const r = await connectMemberWhatsApp({ users, instanceAdmin, registry, userId: scope.uid, phone, linkMinutes: link_minutes });
        const { qrcode, ...data } = r;
        const out = json({
          ...data,
          howTo: r.alreadyConnected
            ? undefined
            : phone
              ? 'No celular: WhatsApp > Aparelhos conectados > Conectar aparelho > Conectar com número de telefone, e digite o código.'
              : 'Abra connectUrl e escaneie com o celular: WhatsApp > Aparelhos conectados > Conectar aparelho. O QR se renova sozinho na página.',
        });
        if (qrcode) out.content.push({ type: 'image', data: qrcode.replace(/^data:image\/\w+;base64,/, ''), mimeType: 'image/png' });
        return out;
      } catch (err) {
        console.error('[tool] erro:', err?.message || err);
        return { isError: true, content: [{ type: 'text', text: `Erro: ${err?.message || err}` }] };
      }
    },
  );
}
