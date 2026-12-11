// Cliente HTTP mínimo para a API uazapiGO (v2). Autenticação via header "token".

export class UazapiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function createUazapiClient({ baseUrl, token, timeoutMs = 30_000 }) {
  async function request(method, path, { body, query } = {}) {
    const url = new URL(baseUrl + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    const res = await fetch(url, {
      method,
      headers: {
        token,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const detail = (data && typeof data === 'object' && (data.error || data.message)) || (typeof data === 'string' ? data.slice(0, 300) : '');
      throw new UazapiError(`uazapi ${method} ${path} -> HTTP ${res.status}${detail ? `: ${detail}` : ''}`, res.status, data);
    }
    return data;
  }

  return {
    status: () => request('GET', '/instance/status'),

    // Lista paginada (recomendada). Se a versão do servidor não tiver o POST, usa o GET legado.
    async listGroups({ search, limit = 50, offset = 0, force = false } = {}) {
      try {
        return await request('POST', '/group/list', { body: { search, limit, offset, force, noParticipants: true } });
      } catch (err) {
        if (!(err instanceof UazapiError) || ![404, 405].includes(err.status)) throw err;
        const legacy = await request('GET', '/group/list', { query: { force, noparticipants: true } });
        let groups = Array.isArray(legacy) ? legacy : legacy?.groups || [];
        if (search) {
          const q = search.toLowerCase();
          groups = groups.filter((g) => `${g.Name || ''} ${g.Topic || ''} ${g.JID || ''}`.toLowerCase().includes(q));
        }
        const page = groups.slice(offset, offset + limit);
        return {
          groups: page,
          pagination: { totalRecords: groups.length, limit, offset, hasMore: offset + limit < groups.length, nextOffset: offset + limit },
        };
      }
    },

    groupInfo: (groupjid, { force = false } = {}) => request('POST', '/group/info', { body: { groupjid, force } }),

    findMessages: ({ chatid, id, limit = 50, offset = 0 }) =>
      request('POST', '/message/find', { body: { chatid, id, limit, offset } }),

    findChats: (filters) => request('POST', '/chat/find', { body: filters }),

    sendText: (payload) => request('POST', '/send/text', { body: payload }),

    react: ({ number, id, text }) => request('POST', '/message/react', { body: { number, id, text } }),

    markRead: (ids) => request('POST', '/message/markread', { body: { id: ids } }),

    download: ({ id, transcribe = false }) =>
      request('POST', '/message/download', { body: { id, return_link: true, return_base64: false, transcribe } }),
  };
}
