# Update detection

Threavia says when something should be updated: Core, one of your backends,
the VS Code extension, or a Web page still running the previous version.

## What is compared with what

| Component | Compared with | Source |
|---|---|---|
| Core | the latest GitHub release of `THREAVIA_UPDATES_REPOSITORY` | `GET /repos/{repo}/releases/latest` |
| A backend | the version of the Core it talks to | its version, reported on every connection |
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

## Requests to GitHub

None until a client asks. The latest release is kept for
`THREAVIA_UPDATES_INTERVAL` (6 h by default), a failed check is not repeated
for a tenth of it, and the place of a revision is kept for good. Only the
public API is read, without a token, and nothing about the installation is
sent beyond the usual request headers (`User-Agent: threavia-core/<version>`).

Set `THREAVIA_UPDATES_ENABLED=false` (Helm: `updates.enabled: false`) to never
ask GitHub. Release versions are still compared with Core's; revisions are
then `UNKNOWN`.

## Where it shows

- **Web**: an *Updates* section at the top of Notifications, counted in the
  bell; *Update needed* on the backend in Settings. Dismissing a notice hides
  it in this browser until the next version.
- **VS Code**: the same notices at the top of the sidebar's Notifications,
  each announced once per target version; *update needed* on the backend in
  the Backends view. The status bar counts agents' notifications only.

`GET /api/v1/updates` is described in `api/openapi.yaml`.
