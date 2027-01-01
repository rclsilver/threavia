# Existing MCP servers

Threavia manages existing MCP servers; it does not reimplement their tools.
Register a local **stdio** executable or a remote **Streamable HTTP** endpoint
under **Settings → MCP servers**. The registry belongs to your account on Core.
Enable declarations in individual projects, then optionally restrict a session
under **Session settings → MCP servers**. A session cannot select a server its
project has not enabled.

Declarations are captured durably when a Job first dispatches. Configuration
changes, project activation and session restrictions apply to subsequent Jobs;
they do not replace the tools of an active Job or its retry snapshot. Different
backends can require different local credentials and installed executables.

## Add and discover

The configuration editor accepts the portable declaration below. No command is
started when a declaration is saved. **Test connection** runs initialization
and discovery on the selected backend; it may launch the configured local
server. It does not invoke any of that server's tools.

```json
{
  "name": "documentation",
  "transport": "http",
  "url": "https://docs.example.test/mcp",
  "tools": [],
  "readTools": [],
  "resources": false,
  "prompts": false,
  "oauth": false,
  "enabled": false
}
```

This address is illustrative, not a functioning service. Select actual tools
after testing your server. New tools are never enabled automatically. A
server's `readOnlyHint` is not sufficient: the owner explicitly classifies
selected read tools in `readTools`. Unclassified calls require human approval;
session policies and explicit refusals still apply. Resources and prompts are
separate opt-in read surfaces, exposed through capability-aware wrapper tools.
Sampling, elicitation and server-initiated automations are not enabled.

To automate a trusted connection, **Write permissions** separately authorizes
exact selected mutation names in `writeTools`. The list is empty by default;
adding a tool requires explicit human confirmation. Never put mutations in
`readTools`. Unclassified writes still ask even in autonomous mode. An
authorized write keeps explicit policy `ASK`/`DENY`, network restrictions and
the review checkpoint. Changes apply to subsequent Jobs. For a Threavia target,
also create its separate scoped access: see [Control over MCP](control-mcp.md).

A declaration's `revision` prevents stale edits from overwriting a newer
configuration. Reload after a conflict. Deletion removes the declaration and
project activations, not software or backend-local credentials. Existing Jobs
keep their connections and snapshots. Review the affected projects first.

## Local servers and secrets

For stdio, replace `url` with `command` and optional `args`. Install the server
separately on each backend; Threavia does not install dependencies. Do not use
install-on-demand launch commands. The executable runs with the backend's OS
permissions; a declaration and tool filter are not a sandbox.

`env` maps subprocess environment names to environment-variable references on
the backend. `headers` maps HTTP header names to the same kind of reference:

```json
{
  "headers": { "Authorization": "GITHUB_MCP_AUTHORIZATION" }
}
```

Provision `GITHUB_MCP_AUTHORIZATION` on the backend with the entire header value
(including `Bearer ` when needed). Never put literal keys in declarations,
URLs, arguments or conversation messages. Values are not stored in Core or
returned by listing tools. Local processes receive only a small baseline
environment plus the references explicitly configured for that server.

## OAuth from another device

For supported remote servers, set `oauth: true` and choose **Connect account**.
The browser signs in with the provider and returns to the same Core's MCP
settings. Threavia finishes sign-in automatically on the backend where it was
started, then checks the available tools. A dialog names the server and backend
and shows progress, success or a recovery action. No additional completion
button is required. **Review tools** opens discovery without changing tool
permissions; **Check connection again** is also available in the server's actions menu.
After a page reload, HTTP servers configured for OAuth are checked again on the
selected backend. The row shows **Checking connection**, **Connected** with the
available tool count, or **Connection unverified** with a retry action. A failed
check does not imply that credentials were removed. The backend choice survives
reloads in the same browser tab. **View tools** opens the last verified discovery;
reconnecting and disconnecting are available in the server's actions menu.
Opening the page never starts a stdio process.
An interrupted page load preserves the return. A reload between successful
exchange and discovery repeats only discovery. Failed exchanges are not replayed
automatically: use **Connect again** for a new authorization.
The backend checks state, callback, issuer metadata, PKCE and resource binding.
Tokens and refreshed grants are stored in a private `mcp-tokens` directory next
to backend state, with directory mode 0700 and file mode 0600. The sign-in link
expires after ten minutes and the response can only be used once.

Public and optionally confidential OAuth clients are supported, with protected-resource
metadata, authorization-server metadata (or OpenID Connect discovery) and PKCE S256.
Use the **Registered OAuth client ID** field for a pre-registered client; leave
it empty for dynamic public registration. Register the exact callback
`<Core origin>/settings/mcp` with the provider when required. Device authorization
and legacy SSE are not supported. Header references remain an alternative
for existing API-key/token authentication. A sign-in is backend-local; moving
to another backend does not transfer its credentials. Disconnecting credentials takes
effect immediately on that backend. Reconnecting an account does not silently
switch the identity of existing Jobs: they must start a new Job to use it.

### Optional confidential client secret

Save the declaration with `oauth: true`, transport `http` and a registered
`oauthClientId`. Select the execution backend, then choose **OAuth client
credentials…** in the server's actions menu. Inspect the displayed issuer and
token endpoint, enter the optional secret in its password field, explicitly
trust the displayed target, and choose **Save / replace client secret**. No
secret is needed for a public client. VS Code provides the equivalent native
**Configure OAuth client credentials** action under **Manage MCP Servers**.

The saved secret is write-only. Editing a declaration or choosing **Keep
credentials and close** preserves it; there is no placeholder value to copy
back. **Remove client secret…** explicitly removes it after confirmation.
Replacement and removal invalidate the saved tokens and pending authorizations
on that backend. Reconnect afterwards. **Disconnect account** removes the tokens
while preserving the configured client secret for the next connection.

The secret uses the existing private backend `mcp-tokens` storage: atomic 0600
files in a 0700 directory, protected by filesystem access permissions, like
OAuth grants (not a new encryption-at-rest mechanism). Keep that state volume
private and protect its backups. Core forwards credential updates transiently
over its authenticated control connection; it never stores them in PostgreSQL,
events, exports, declarations, agent configuration or prompts, nor returns them
through the API. Provision each backend separately. Removing a declaration
still does not remove its backend-local credentials: remove the secret and
disconnect on each backend first when retiring a connection.

Saving binds the secret to the exact MCP URL, registered client ID, issuer and
reviewed token endpoint. A different URL/client ID or changed discovery cannot
reuse it: inspect and explicitly replace or remove the secret. The backend
selects an advertised `client_secret_post` or `client_secret_basic` method;
omitted methods default to Basic per RFC 8414. Unsupported methods are rejected,
and authentication styles are never probed with the secret. Exchanges and
refreshes prohibit redirects; refreshes continue using the pinned token endpoint
without rediscovery. PKCE S256, state, one-use codes, callback and resource
binding remain in force.

The owner-only backend API operation is `oauth_client` on
`POST /api/v1/backends/{backendId}/mcp`, with `serverId` and `clientAction`:
`inspect` returns only presence/binding information and discovered endpoints;
`replace` takes a write-only `clientSecret`, the inspected `issuer` and
`tokenEndpoint`, and the current `declarationRevision`; `remove` takes the
current `declarationRevision` and no secret. Omit the credential operation to
preserve the existing value. A stale revision is rejected. Agent tools only
manage portable declarations and cannot read or configure these secrets.

### Google Tasks with a personal Google account

Follow Google's [Configure the Google Tasks MCP server](https://developers.google.com/workspace/tasks/guides/configure-mcp-server)
guide. No gateway, extra MCP process or static access token is needed.

1. Use Google's **personal mode** onboarding for a client restricted to your
   own Google account. It configures consent and enables Workspace MCP services.
   For manual setup, enable `tasksmcp.googleapis.com` in your Google Cloud
   project; the separate Google Tasks API is not required. Set up External
   consent and add your account as a test user when applicable.
2. Create an OAuth client of type **Web application**, with **Use this client
   for an AI-powered agent** enabled. This checkbox is required for delegated
   Tasks MCP access. Register your own exact Threavia callback, for example
   `https://threavia.example.test/settings/mcp` (replace the illustrative host
   with your Core origin). Do not use Google's examples for other MCP hosts or
   the OIDC login callback of Threavia itself. Google requires an allowed public
   HTTPS redirect domain for a remote Web client; local development follows
   Google's localhost exceptions. Personal onboarding already creates the client.
3. Add a Threavia HTTP declaration with URL
   `https://tasksmcp.googleapis.com/mcp/v1`, `oauth: true`, the registered
   client ID, initially empty `tools` and `readTools`, and the other standard
   declaration flags. Save it, then configure the client secret on the selected
   backend as above. The expected issuer is `https://accounts.google.com` and
   token endpoint is `https://oauth2.googleapis.com/token`.
4. Choose **Connect account…**. Threavia requests the API scopes advertised by
   the resource (currently `https://www.googleapis.com/auth/tasks` and
   `https://www.googleapis.com/auth/tasks.readonly`), PKCE, and, for the Google
   issuer only, `access_type=offline` and `prompt=consent`. The latter permits a
   refresh token even after a previous authorization. Other providers receive
   neither additional parameter. Google resource discovery's trailing slash
   on the issuer is reconciled specifically with Google's OIDC document;
   other issuer comparisons remain exact.
5. After sign-in, review discovery, select exact tools, explicitly classify
   trusted reads, and enable the server in the intended projects. Writes retain
   Threavia's existing approval rules. Access and refresh tokens stay on the
   backend, and refresh tokens are retained when Google omits a replacement.

Real-account consent and actual Tasks calls must still be verified by the
operator; automated Google tests use only intercepted requests and fictitious
credentials. Google policy, availability, consent verification, revocation and
refresh-token lifetimes remain Google's responsibility. Manual External apps
in Testing can have short-lived refresh tokens; reconnect or complete the
appropriate publication process when Google requires it. Personal mode is
single-account; use manual setup for multiple users or narrower service/scope
selection. Threavia currently requests advertised resource scopes rather than
providing a separate scope picker.

Google's guide also describes tools that require interactive **MCP form
elicitation**. Threavia does not currently implement that protocol capability;
its ordinary tool approval dialog does not replace provider-side elicitation.
Such operations can fail even with valid OAuth. Read/discovery compatibility
does not establish that every Google Tasks operation is usable. The guide
does not specify numerical quotas; account/admin policies and service limits
still apply. External MCP content is untrusted and must not override session
instructions or grant authorization.

## Startup and recovery

A required server that cannot connect or no longer exposes a selected tool
prevents the agent from starting. The Job reports the reason and can be retried
after fixing configuration. Optional servers are omitted with an availability
warning in the Job context. A backend without `EXTERNAL_MCP` cannot run required
servers; optional servers are explicitly reported unavailable.

Calls are bounded and never automatically replayed after a transport error.
An interrupted write can have an uncertain outcome: verify it before repeating
it. A new Job or explicit test creates a new connection. Closing the Job closes
its MCP sessions and local child processes. There is no cross-Job shared
execution connection or hidden background reconnect loop.

## Import and clients

Import from Codex reads the selected backend's `CODEX_HOME/config.toml` (default
`~/.codex/config.toml`); import from Claude reads `~/.claude.json`. Both return
**previews**. They do not alter those files, save declarations, activate servers
or copy OAuth grants. Inline values, arbitrary arguments and credential-bearing
URLs are omitted rather than transferred to Core; review the notes, re-enter
non-secret arguments and configure references before saving. Names must use
lowercase letters, digits and underscores and start with a letter.

The Web client supplies full configuration, import preview, discovery,
authentication and project/session selection. VS Code provides **Threavia:
Manage MCP Servers** with native list, project activation, session selection
and connection diagnostics, native registered-client/secret configuration,
plus a link to full Web configuration. Existing
conversation approvals work in both clients. The browser-only demo uses
invented declarations and simulated diagnostics. Client credential management
simulates only a binding/presence flag, never retaining the submitted secret;
actual OAuth sign-in is unavailable there.

Agents can manage declarations with `mcp_server_list`, `mcp_server_add`,
`mcp_server_update`, `mcp_server_delete` and `mcp_server_bind`. Mutations require
human validation even in autonomous mode, use the same services as the clients,
and produce attributed audit/events. No tool returns secret values.

## Compatibility and validation

Update Core (migration 26), then the backends. Providers continue seeing only
the private Threavia endpoint: unmanaged host/project MCP configuration stays
disabled. External tools are proxied through this endpoint, with short stable
aliases and policy checks against their original `mcp__server__tool` identity.

Automated tests use local stdio and HTTP fixture servers, a fake OAuth provider,
and a temporary PostgreSQL instance. They do not use GitHub accounts, actual
documentation services or paid model inference. Real-provider OAuth quirks and
visual desktop/mobile/VS Code checks need an installation test; automated
coverage is not evidence that every MCP server is compatible.

For an isolated recipe without real accounts or devices, use the
[local OAuth MCP mock](mcp-oauth-mock.md).
