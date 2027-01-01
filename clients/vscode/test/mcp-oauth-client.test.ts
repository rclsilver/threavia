import { afterEach, expect, it, vi } from 'vitest';
import type { Core } from '../src/cores/core';
import { manageMCP } from '../src/mcp/manage';

const ui = vi.hoisted(() => ({ showQuickPick: vi.fn(), showInputBox: vi.fn(), showWarningMessage: vi.fn(), showInformationMessage: vi.fn() }));
const backend = vi.hoisted(() => ({ pickBackend: vi.fn() }));
vi.mock('vscode', () => ({ window: ui }));
vi.mock('../src/start/pickers', () => backend);
afterEach(() => vi.resetAllMocks());

const server = { id: 'fixture', revision: 2, name: 'fixture', transport: 'http', oauth: true, oauthClientId: 'registered', tools: [] };
function core() {
  const client = { get: vi.fn().mockResolvedValue({ items: [server] }), request: vi.fn().mockResolvedValue({ ...server, oauthClientId: 'replacement-id', revision: 3 }), post: vi.fn().mockResolvedValue({ issuer: 'https://auth.example.test', tokenEndpoint: 'https://auth.example.test/token', authenticationMethod: 'client_secret_post' }) };
  backend.pickBackend.mockResolvedValue({ id: 'backend', name: 'Fixture backend' });
  return { client, core: { client } as unknown as Core };
}

it('uses a native password prompt after endpoint review and keeps the secret out of declarations and notifications', async () => {
  const c = core();
  ui.showQuickPick.mockResolvedValueOnce('Configure OAuth client credentials').mockResolvedValueOnce({ server }).mockResolvedValueOnce('Replace client secret').mockResolvedValueOnce(undefined);
  ui.showInputBox.mockResolvedValueOnce('replacement-id').mockResolvedValueOnce('fixture-native-secret');
  ui.showWarningMessage.mockResolvedValue('Continue');
  await manageMCP(c.core);
  expect(c.client.request).toHaveBeenCalledWith('PUT', '/api/v1/mcp/fixture', expect.objectContaining({ oauthClientId: 'replacement-id' }));
  expect(JSON.stringify(c.client.request.mock.calls)).not.toContain('fixture-native-secret');
  expect(ui.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('https://auth.example.test/token'), { modal: true }, 'Continue');
  expect(ui.showInputBox).toHaveBeenLastCalledWith(expect.objectContaining({ password: true }));
  expect(c.client.post).toHaveBeenLastCalledWith('/api/v1/backends/backend/mcp', expect.objectContaining({ clientAction: 'replace', clientSecret: 'fixture-native-secret', declarationRevision: 3, tokenEndpoint: 'https://auth.example.test/token' }));
  expect(JSON.stringify(ui.showInformationMessage.mock.calls)).not.toContain('fixture-native-secret');
});

it('keeps existing credentials without sending a secret or contacting a backend', async () => {
  const c = core();
  ui.showQuickPick.mockResolvedValueOnce('Configure OAuth client credentials').mockResolvedValueOnce({ server }).mockResolvedValueOnce('Keep saved client secret').mockResolvedValueOnce(undefined);
  ui.showInputBox.mockResolvedValue('registered');
  await manageMCP(c.core);
  expect(c.client.post).not.toHaveBeenCalled(); expect(backend.pickBackend).not.toHaveBeenCalled(); expect(c.client.request).not.toHaveBeenCalled();
});
