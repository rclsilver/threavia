import { ApiError } from '@/api/client';
import type { MCPBinding, MCPRestriction, MCPServer } from '@/api/mcp';

const initial: MCPServer = { id: '90000000-0000-4000-8000-000000000001', revision: 1, name: 'documentation', transport: 'http', url: 'https://docs.example.test/mcp', enabled: true, oauth: false, tools: ['search_docs'], readTools: ['search_docs'], resources: true, prompts: false };
let servers: MCPServer[] = [initial];
const bindings: Record<string, MCPBinding[]> = {};
const restrictions: Record<string, string[] | null> = {};
let next = 2;
const clientSecrets = new Map<string, { url?: string; clientId?: string }>(); // Binding only; never retain the submitted value.
type Body = Record<string, unknown>;
const missing = () => { throw new ApiError(404, 'not_found', 'This MCP server was not found'); };
export function demoMCP(action: string, id: string, body: Body): unknown {
  switch (action) {
    case 'list': return { items: servers };
    case 'create': {
      const v = { ...body, id: `90000000-0000-4000-8000-${String(next++).padStart(12, '0')}`, revision: 1 } as unknown as MCPServer;
      if (!v.name || servers.some(s => s.name === v.name)) throw new ApiError(409, 'conflict', 'Choose a unique server name');
      servers.push(v); return v;
    }
    case 'update': {
      const old = servers.find(s => s.id === id); if (!old) return missing();
      if (old.revision !== body.revision) throw new ApiError(409, 'conflict', 'Reload the latest declaration before saving');
      const updated = { ...body, id, revision: (old.revision || 0) + 1 } as unknown as MCPServer; servers = servers.map(s => s.id === id ? updated : s); return updated;
    }
    case 'delete': if (!servers.some(s => s.id === id)) return missing(); servers = servers.filter(s => s.id !== id); for (const project of Object.keys(bindings)) bindings[project] = bindings[project].filter(b => b.serverId !== id); return;
    case 'bindings': return { items: bindings[id] || [] };
    case 'bind': { const v = body as unknown as MCPBinding; if (!servers.some(s => s.id === v.serverId)) return missing(); bindings[id] = [...(bindings[id] || []).filter(b => b.serverId !== v.serverId), v]; return; }
    case 'restriction': return { restricted: restrictions[id] != null, serverIds: restrictions[id] ?? null } satisfies MCPRestriction;
    case 'restrict': restrictions[id] = body.serverIds as string[] | null; return;
    case 'operation':
      if (body.operation === 'oauth_client') {
        const server = servers.find(s => s.id === body.serverId); if (!server) return missing();
        const key = `${id}:${server.id}`;
        if (body.clientAction !== 'inspect' && body.declarationRevision !== server.revision) throw new ApiError(409, 'conflict', 'Reload the latest declaration before changing credentials');
        if (body.clientAction === 'replace') {
          if (!server.oauth || !server.oauthClientId || server.transport !== 'http' || !body.clientSecret || body.issuer !== 'https://accounts.example.test' || body.tokenEndpoint !== 'https://accounts.example.test/token') throw new ApiError(400, 'invalid_request', 'Review the registered client and token endpoint first');
          clientSecrets.set(key, { url: server.url, clientId: server.oauthClientId });
        }
        else if (body.clientAction === 'remove') clientSecrets.delete(key);
        else if (body.clientAction !== 'inspect') throw new ApiError(400, 'invalid_request', 'Unknown OAuth client action');
        const saved = clientSecrets.get(key);
        return { configured: !!saved, matches: !saved || saved.url === server.url && saved.clientId === server.oauthClientId, issuer: 'https://accounts.example.test', tokenEndpoint: 'https://accounts.example.test/token', authenticationMethod: 'client_secret_post' };
      }
      if (body.operation === 'import') return { preview: true, servers: [{ declaration: { ...initial, id: undefined, revision: undefined, name: 'imported_docs', tools: [], readTools: [], enabled: false }, notes: ['Fictitious import preview; no backend files were read.'] }] };
      if (body.operation === 'probe') { if (!servers.some(s => s.id === body.serverId)) return missing(); return { state: 'CONNECTED', serverId: body.serverId, tools: [{ name: 'search_docs', description: 'Fictitious documentation search for trying explicit tool selection.' }, { name: 'publish_note', description: 'Fictitious write tool requiring approval.' }], resources: true, prompts: false }; }
      throw new ApiError(503, 'unavailable', 'OAuth sign-in is unavailable in the browser-only demo');
  }
  throw new ApiError(400, 'invalid_request', 'Unknown MCP demo action');
}
