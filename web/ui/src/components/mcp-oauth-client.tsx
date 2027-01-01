import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/api/client';
import type { MCPServer } from '@/api/mcp';
import { ActionError } from '@/components/ui/action-error';
import { Button } from '@/components/ui/button';
import { ConfirmLine } from '@/components/record-list';
import { CheckboxField } from '@/components/ui/checkbox';

export interface OAuthClientInfo { configured: boolean; matches?: boolean; issuer?: string; tokenEndpoint?: string; authenticationMethod?: string }

/** The secret is an uncontrolled password input: never declaration JSON, query
 * data, mutation variables, browser storage or a diagnostic. */
export function MCPOAuthClient({ server, backend, onClose }: { server: MCPServer; backend: string; onClose: () => void }) {
  const client = useQueryClient();
  const password = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [trusted, setTrusted] = useState('');
  const endpoint = `/api/v1/backends/${backend}/mcp`;
  const info = useQuery({ queryKey: ['mcp', 'oauth-client', backend, server.id, server.revision], enabled: !!backend,
    queryFn: () => api.query<OAuthClientInfo>(endpoint, { operation: 'oauth_client', serverId: server.id, clientAction: 'inspect' }) });
  const target = info.data?.issuer && info.data.tokenEndpoint ? `${info.data.issuer}\n${info.data.tokenEndpoint}` : '';
  const reviewed = !!target && trusted === target;
  async function save(action: 'replace' | 'remove') {
    if (pending || action === 'replace' && (!reviewed || info.isFetching)) return;
    const secret = action === 'replace' ? password.current?.value || '' : '';
    if (password.current) password.current.value = '';
    setPending(true); setError(null);
    try {
      await api.post(endpoint, { operation: 'oauth_client', serverId: server.id, clientAction: action, declarationRevision: server.revision,
        ...(action === 'replace' ? { clientSecret: secret, issuer: info.data?.issuer, tokenEndpoint: info.data?.tokenEndpoint } : {}) });
      await client.invalidateQueries({ queryKey: ['mcp'] });
      await client.invalidateQueries({ queryKey: ['mcp-connection'] });
      onClose();
    } catch (e) { setError(e instanceof Error ? e : new Error('OAuth client credentials could not be saved')); } finally { setPending(false); }
  }
  return <section aria-label="OAuth client credentials" className="border-border space-y-3 rounded-md border p-3">
    <h3 className="font-medium break-words">OAuth client credentials · {server.name}</h3>
    <p className="text-muted text-sm break-words">Client ID: {server.oauthClientId || 'dynamic public client'}. Set a registered client ID in the declaration first. The optional secret is stored privately on the selected backend. Leaving this form preserves it. Replacing or removing it disconnects the account on this backend.</p>
    <ActionError error={error || info.error} outcome="OAuth client credentials could not be updated" />
    {info.isPending && !!backend && <p role="status">Inspecting OAuth provider…</p>}
    {info.data && <div className="text-sm break-all"><p>{info.data.configured ? 'A client secret is saved on this backend.' : 'No client secret is saved on this backend.'}</p>{info.data.matches === false && <p>Configuration or provider changed. Review the endpoint, then replace or remove the saved secret.</p>}<p>Issuer: {info.data.issuer}</p><p>Trusted token endpoint: {info.data.tokenEndpoint}</p><p>Authentication: {info.data.authenticationMethod || 'No supported method'}</p></div>}
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); void save('replace'); }}>
      <label className="flex flex-col gap-1 text-sm">New client secret<input ref={password} aria-label="New OAuth client secret" type="password" autoComplete="new-password" maxLength={8192} required disabled={pending || !backend || !info.data?.authenticationMethod || !server.oauthClientId} className="border-border bg-surface min-h-11 rounded-md border px-3 py-2" /></label>
      <p className="text-muted text-sm">Saving authorizes sending this secret only to the token endpoint shown above. The saved value can never be displayed.</p>
      <CheckboxField checked={reviewed} disabled={pending || !target || info.isFetching} onCheckedChange={checked => setTrusted(checked ? target : '')}>Trust this issuer and token endpoint for this client secret</CheckboxField>
      <div className="flex flex-wrap gap-2"><Button size="lg" type="submit" disabled={pending || !backend || !reviewed || info.isFetching || !info.data?.authenticationMethod || !server.oauthClientId}>Save / replace client secret</Button><Button size="lg" type="button" disabled={pending || !backend} onClick={() => setRemoving(true)}>Remove client secret…</Button><Button size="lg" type="button" disabled={pending} onClick={onClose}>Keep credentials and close</Button></div>
    </form>
    {removing && <ConfirmLine pending={pending} question="Remove the client secret and disconnect the account on this backend?" confirm="Remove client secret" onConfirm={() => { void save('remove'); }} onCancel={() => setRemoving(false)} />}
  </section>;
}
