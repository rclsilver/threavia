# Update detection

Threavia says when something should be updated: Core, one of your backends,
the CLI a backend drives (Claude Code, Codex), the VS Code extension, or a Web
page still running the previous version.

## What is compared with what

| Component | Compared with | Source |
|---|---|---|
| Core | the latest GitHub release of `THREAVIA_UPDATES_REPOSITORY` | `GET /repos/{repo}/releases/latest` |
| A backend | the version of the Core it talks to | its version, reported on every connection |
| The CLI a backend drives | the latest version published on npm (`@anthropic-ai/claude-code`, `@openai/codex`) | `claude --version` or `codex --version`, reported on connection and whenever it changes |
| The VS Code extension | the version of the Core it talks to | `core.version` of `GET /api/v1/updates` |
| A Web page | the Core version it loaded with | `core.version`, read again every half hour |

A backend is compared with Core rather than with the latest release, because
that is what breaks: a feature Core and the clients offer that an older
backend does not announce (`@` files without `WORKSPACE_FILES`, a model
catalog, a review checkpoint).

A release build reports `X.Y.Z` and is compared as such. A build from a
commit, such as the Nix packages, reports its short revision; Core asks
GitHub's compare API where that commit sits relative to its own release tag:

| GitHub says | Status |
|---|---|
| identical | `CURRENT` |
| the tag is ahead | `OUTDATED` |
| the tag is behind (a build from master) | `NEWER` |
| diverged | `OUTDATED` |
| unknown commit, `dev`, `-dirty` | `UNKNOWN` |

When Core itself is not a release build, the latest release stands in for
its version.

## The CLI a backend drives

A backend reads `<cli> --version` when it starts, and again whenever the
executable changes (another file behind the link, another size or
modification time): Claude Code updating itself in place is seen within a
minute, with the next status report, without restarting the backend. A backend
whose CLI runs in Kubernetes execution pods reads it from their probe. Core
compares it with the version under npm's `latest` tag. A pre-release is
older than its release. A model server such as Ollama is not compared.

Threavia only says it: updating the CLI is done where the backend runs, with
the tool that installed it (`claude update`, npm, Nix…).

## Requests to GitHub and npm

None until a client asks. The latest release, and the latest version of each
CLI on the npm registry (`THREAVIA_UPDATES_REGISTRY_URL`, by default
`https://registry.npmjs.org`), are kept for
`THREAVIA_UPDATES_INTERVAL` (6 h by default), a failed check is not repeated
for a tenth of it, and the place of a revision is kept for good. Only the
public API is read, without a token, and nothing about the installation is
sent beyond the usual request headers (`User-Agent: threavia-core/<version>`).

Set `THREAVIA_UPDATES_ENABLED=false` (Helm: `updates.enabled: false`) to never
ask GitHub or npm. Release versions are still compared with Core's;
revisions and CLIs are then `UNKNOWN`.

## Where it shows

- **Web**: an *Updates* section at the top of Notifications, counted in the
  bell; *Update needed* on the backend in Settings, and the CLI's version
  next to its provider, with a badge when a newer one is out. Dismissing a
  notice hides it in this browser until the next version.
- **VS Code**: the same notices at the top of the sidebar's Notifications,
  each announced once per target version; *update needed* or *CLI update*
  on the backend in the Backends view, whose tooltip gives the CLI's version. The status bar counts agents' notifications only.

`GET /api/v1/updates` is described in `api/openapi.yaml`.
