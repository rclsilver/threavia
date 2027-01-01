// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '../../../web/ui/node_modules/@tanstack/react-query';
import type { MCPServer } from '../../../web/ui/src/api/mcp';

const requireUI = createRequire(resolve(process.cwd(), '../../web/ui/package.json'));
const { createElement: h, act } = requireUI('react') as {
  createElement: (component: unknown, props?: unknown, ...children: unknown[]) => unknown;
  act: (work: () => void | Promise<void>) => Promise<void>;
};
const { createRoot } = requireUI('react-dom/client') as { createRoot: (container: HTMLElement) => { render(node: unknown): void; unmount(): void } };
const mocks = vi.hoisted(() => ({ query: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ api: mocks }));
let root: ReturnType<typeof createRoot> | undefined;
let client: QueryClient;
afterEach(async () => { if (root) await act(() => root!.unmount()); root = undefined; client?.clear(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
async function settle(work?: () => void) { await act(async () => { work?.(); await new Promise(resolve => setTimeout(resolve, 30)); }); }
function button(text: string) { const result = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === text); expect(result).toBeDefined(); return result!; }
const server: MCPServer = { id: 'fixture', revision: 3, name: 'fixture', transport: 'http', url: 'https://mcp.example.test/mcp', oauth: true, oauthClientId: 'registered', tools: [], readTools: [], resources: false, prompts: false, enabled: true };

async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe = vi.fn(); unobserve = vi.fn(); disconnect = vi.fn(); });
  mocks.query.mockResolvedValue({ configured: true, matches: true, issuer: 'https://auth.example.test', tokenEndpoint: 'https://auth.example.test/token', authenticationMethod: 'client_secret_post' });
  const { MCPOAuthClient } = await import('../../../web/ui/src/components/mcp-oauth-client');
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const close = vi.fn();
  await settle(() => root!.render(h(QueryClientProvider, { client }, h(MCPOAuthClient, { server, backend: 'backend', onClose: close }))));
  await settle();
  return close;
}

it('preserves credentials on close without reading or resending the saved secret', async () => {
  const close = await mount();
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('');
  expect(document.body.textContent).toContain('https://auth.example.test/token');
  await settle(() => button('Keep credentials and close').click());
  expect(close).toHaveBeenCalledOnce(); expect(mocks.post).not.toHaveBeenCalled();
});

it('sends a replacement only to the backend operation and clears input and shared caches on failure', async () => {
  await mount();
  mocks.post.mockRejectedValue(new Error('Provider changed; review its endpoint again'));
  const secret = 'fixture-browser-secret';
  const field = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  field.value = secret;
  await settle(() => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  await settle(() => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(mocks.post).toHaveBeenCalledWith('/api/v1/backends/backend/mcp', { operation: 'oauth_client', serverId: 'fixture', clientAction: 'replace', declarationRevision: 3, clientSecret: secret, issuer: 'https://auth.example.test', tokenEndpoint: 'https://auth.example.test/token' });
  expect(field.value).toBe('');
  expect(document.body.textContent).toContain('Provider changed');
  expect(document.body.textContent).not.toContain(secret);
  expect(JSON.stringify(client.getQueryCache().getAll().map(q => q.state.data))).not.toContain(secret);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(secret);
});

it('requires explicit removal confirmation and sends no secret', async () => {
  const close = await mount(); mocks.post.mockResolvedValue({ configured: false });
  await settle(() => button('Remove client secret…').click());
  expect(mocks.post).not.toHaveBeenCalled();
  await settle(() => button('Remove client secret').click());
  expect(mocks.post).toHaveBeenCalledWith('/api/v1/backends/backend/mcp', { operation: 'oauth_client', serverId: 'fixture', clientAction: 'remove', declarationRevision: 3 });
  expect(close).toHaveBeenCalledOnce();
});

it('does not send credentials until the discovered endpoint is explicitly trusted', async () => {
  await mount();
  expect(button('Save / replace client secret').disabled).toBe(true);
  document.querySelector<HTMLInputElement>('input[type="password"]')!.value = 'fixture-browser-secret';
  await settle(() => document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(mocks.post).not.toHaveBeenCalled();
});

it('requires a new trust decision when discovery changes after the form was reviewed', async () => {
  await mount();
  await settle(() => document.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  expect(button('Save / replace client secret').disabled).toBe(false);
  mocks.query.mockResolvedValue({ configured: true, matches: false, issuer: 'https://auth.example.test', tokenEndpoint: 'https://changed.example.test/token', authenticationMethod: 'client_secret_post' });
  await act(async () => { await client.invalidateQueries({ queryKey: ['mcp', 'oauth-client'] }); });
  await settle();
  expect(document.body.textContent).toContain('https://changed.example.test/token');
  expect(button('Save / replace client secret').disabled).toBe(true);
  expect(document.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
});
