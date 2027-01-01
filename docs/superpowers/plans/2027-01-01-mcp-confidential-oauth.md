# Optional confidential MCP OAuth clients

Goal: connect pre-registered public or confidential OAuth clients, including Google Tasks, without exposing credentials to agents or Core persistence.

Architecture: retain portable declarations and backend-local private credential files (0700 directory, atomic 0600 files). A dedicated owner-only MCP backend operation inspects discovery, then replaces/removes a secret bound to the exact resource, client ID, issuer and token endpoint. No secret field exists on a declaration. Keep means making no credential mutation. Logout removes tokens but preserves the configured client. Secret changes invalidate grants and pending flows.

Constraints: separate worktree from origin/master; one local commit; no push, merge, release or production mutation. All tests use fictitious credentials. Core forwards credentials transiently only. PKCE S256, state, resource and callback checks remain. Token requests prohibit redirects and fix the advertised authentication method. Discovery cannot retarget an existing secret. Google alone requests offline access and consent; authorization metadata supports OIDC fallback with Google-specific issuer normalization.

- [x] Backend: extract discovery; credential management and binding; explicit post/basic authentication; pinned refresh; secret lifecycle and logout.
- [x] API: write-only backend credential operation fields, strict validation, optimistic declaration revision check; no database secret column or job context fields.
- [x] Clients: Web client ID control and separate backend credential form with endpoint review, keep/replace/remove; VS Code native credential controls; demo never retains secret input.
- [x] Tests: fake-provider exchange/refresh, public/DCR compatibility, stale flows and configuration, discovery/redirect changes, secret non-disclosure and private permissions; Core integration tests for owner checks and no persistence.
- [x] Documentation: direct Google Tasks setup, exact callback, offline refresh, personal mode/testing restrictions and remaining real-provider/visual validation.
- [x] Verify Go and clients, review diff. Deliver as one local commit and record the handoff.

Validation evidence: complete Go suite with disposable PostgreSQL passed (CGO disabled because the host has no C compiler); go vet and go mod tidy -diff passed. Both clients' typecheck/lint and 501 tests passed, with all 116 demo calls covered. Web production build passed, including a final build of the last wrapping-class adjustment. Browser testing remains unverified: the container Chromium network subprocess crashes with an FD ownership violation before any intercepted page request. DOM interaction tests cover keep/replace/remove, password clearing, cache non-disclosure and invalidation of trust on discovery change. Real Google accounts and actual Tasks operations were deliberately not used. Form elicitation is unsupported and documented.
