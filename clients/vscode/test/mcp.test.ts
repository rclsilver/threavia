import { expect, it } from 'vitest';
import { demoRequest } from '../../../web/ui/src/demo/server';
import { IDS } from '../../../web/ui/src/demo/data';
import type { MCPBinding, MCPServer } from '../../../web/ui/src/api/mcp';
import { effectsOf } from '../src/api/events';
import type { Event } from '../src/api/types';

it('plays MCP import as a preview, applies explicit project activation and refuses stale edits', async () => {
  const before = await demoRequest('GET', '/api/v1/me/mcp', null) as { items: MCPServer[] };
  const imported = await demoRequest('POST', `/api/v1/backends/${IDS.laptop}/mcp`, { operation: 'import', source: 'codex' }) as { preview: boolean; servers: { declaration: MCPServer }[] };
  expect(imported.preview).toBe(true);
  expect((await demoRequest('GET', '/api/v1/me/mcp', null) as { items: MCPServer[] }).items).toHaveLength(before.items.length);
  const created = await demoRequest('POST', '/api/v1/me/mcp', imported.servers[0].declaration) as MCPServer;
  await demoRequest('PUT', `/api/v1/projects/${IDS.homelab}/mcp`, { serverId: created.id, enabled: true, required: true });
  expect((await demoRequest('GET', `/api/v1/projects/${IDS.homelab}/mcp`, null) as { items: MCPBinding[] }).items).toContainEqual({ serverId: created.id, enabled: true, required: true });
  await demoRequest('PUT', `/api/v1/mcp/${created.id}`, { ...created, enabled: true });
  await expect(demoRequest('PUT', `/api/v1/mcp/${created.id}`, created)).rejects.toMatchObject({ status: 409 });
  await demoRequest('DELETE', `/api/v1/mcp/${created.id}`, null);
  expect((await demoRequest('GET', `/api/v1/projects/${IDS.homelab}/mcp`, null) as { items: MCPBinding[] }).items.some(b => b.serverId === created.id)).toBe(false);
});

it('exposes a dedicated cross-client MCP invalidation effect', () => {
  expect(effectsOf({ type: 'mcp.changed', payload: {} } as Event)).toEqual([{ kind: 'mcp' }]);
});

it('simulates secret presence per backend and binding without retaining or returning secret values', async () => {
  const server = await demoRequest('POST', '/api/v1/me/mcp', { name: 'oauth_fixture', transport: 'http', url: 'https://mcp.example.test/mcp', oauth: true, oauthClientId: 'registered', tools: [], readTools: [], resources: false, prompts: false, enabled: false }) as MCPServer;
  const endpoint = `/api/v1/backends/${IDS.laptop}/mcp`;
  const body = { operation: 'oauth_client', serverId: server.id, clientAction: 'replace', declarationRevision: server.revision, clientSecret: 'fictional-demo-secret', issuer: 'https://accounts.example.test', tokenEndpoint: 'https://accounts.example.test/token' };
  const result = await demoRequest('POST', endpoint, body);
  expect(result).toMatchObject({ configured: true, matches: true });
  expect(JSON.stringify(result)).not.toContain('fictional-demo-secret');
  const declarations = await demoRequest('GET', '/api/v1/me/mcp', null);
  expect(JSON.stringify(declarations)).not.toContain('fictional-demo-secret');
  expect(await demoRequest('POST', '/api/v1/backends/another/mcp', { operation: 'oauth_client', serverId: server.id, clientAction: 'inspect' })).toMatchObject({ configured: false });
  const updated = await demoRequest('PUT', `/api/v1/mcp/${server.id}`, { ...server, oauthClientId: 'other-client' }) as MCPServer;
  expect(await demoRequest('POST', endpoint, { operation: 'oauth_client', serverId: server.id, clientAction: 'inspect' })).toMatchObject({ configured: true, matches: false });
  expect(await demoRequest('POST', endpoint, { operation: 'oauth_client', serverId: server.id, clientAction: 'remove', declarationRevision: updated.revision })).toMatchObject({ configured: false });
  await demoRequest('DELETE', `/api/v1/mcp/${server.id}`, null);
});
