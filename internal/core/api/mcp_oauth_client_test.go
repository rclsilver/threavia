package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/rclsilver/threavia/internal/core/domain"
	"github.com/rclsilver/threavia/pkg/mcpconfig"
)

type mcpLogBuffer struct {
	mu sync.Mutex
	bytes.Buffer
}

func (b *mcpLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.Buffer.Write(p)
}
func (b *mcpLogBuffer) text() string { b.mu.Lock(); defer b.mu.Unlock(); return b.Buffer.String() }

func TestMCPOAuthClientSecretIsBackendLocalWriteOnlyAndAbsentFromCore(t *testing.T) {
	logs := &mcpLogBuffer{}
	c := newCoreWithLogger(t, slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	ctx := context.Background()
	const secret = "fictional-secret-not-in-Core-or-Job"
	var host *httptest.Server
	var resource string
	var exchanges atomic.Int64
	host = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/oauth-protected-resource/mcp":
			_ = json.NewEncoder(w).Encode(map[string]any{"resource": resource, "authorization_servers": []string{host.URL}})
		case "/.well-known/oauth-authorization-server":
			_ = json.NewEncoder(w).Encode(map[string]any{"issuer": host.URL, "authorization_endpoint": host.URL + "/authorize", "token_endpoint": host.URL + "/token", "code_challenge_methods_supported": []string{"S256"}, "token_endpoint_auth_methods_supported": []string{"client_secret_post"}})
		case "/token":
			_ = r.ParseForm()
			if r.Form.Get("client_secret") != secret || r.Form.Get("code_verifier") == "" {
				t.Error("backend did not authenticate the confidential client with PKCE")
			}
			exchanges.Add(1)
			_, _ = w.Write([]byte(`{"access_token":"fake-access","refresh_token":"fake-refresh","token_type":"Bearer","expires_in":3600}`))
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(host.Close)
	resource = host.URL + "/mcp"
	backendID, credential := c.registerBackend("OAuth fixture")
	root := t.TempDir()
	c.connectBackendWithStatePath(newIdleRunner(), credential, t.TempDir(), filepath.Join(root, "backend.db"))
	waitUntil(t, "external MCP support", func() bool {
		b, e := c.store.GetBackendInstance(ctx, "thomas", domain.BackendInstanceID(backendID))
		return e == nil && b.HasFeature(domain.FeatureExternalMCP)
	})
	v := mcpconfig.Server{Name: "oauth_fixture", Transport: "http", URL: resource, OAuth: true, OAuthClientID: "registered-fixture", Enabled: true, Tools: []string{}, ReadTools: []string{}}
	c.mustDo(http.MethodPost, "/api/v1/me/mcp", v, &v, http.StatusCreated)
	endpoint := "/api/v1/backends/" + backendID + "/mcp"
	request := map[string]any{"operation": "oauth_client", "serverId": v.ID, "clientAction": "inspect"}
	var info map[string]any
	c.mustDo(http.MethodPost, endpoint, request, &info, http.StatusOK)
	if info["configured"] != false {
		t.Fatal("unexpected saved credentials")
	}
	request["clientAction"], request["clientSecret"], request["issuer"], request["tokenEndpoint"] = "replace", secret, info["issuer"], info["tokenEndpoint"]
	c.mustDo(http.MethodPost, endpoint, request, nil, http.StatusConflict) // revision required
	request["declarationRevision"] = v.Revision
	c.asUser("other-owner").mustDo(http.MethodPost, endpoint, request, nil, http.StatusNotFound)
	request["tokenEndpoint"] = host.URL + "/unreviewed"
	c.mustDo(http.MethodPost, endpoint, request, nil, http.StatusConflict)
	if strings.Contains(c.lastBody, secret) {
		t.Fatal("secret in credential validation error")
	}
	request["tokenEndpoint"] = host.URL + "/token"
	c.mustDo(http.MethodPost, endpoint, request, &info, http.StatusOK)
	if info["configured"] != true || strings.Contains(c.lastBody, secret) {
		t.Fatal("secret was not write-only")
	}
	// An unrelated declaration edit must preserve the backend secret.
	v.Resources = true
	c.mustDo(http.MethodPut, "/api/v1/mcp/"+v.ID, v, &v, http.StatusOK)
	c.mustDo(http.MethodPost, endpoint, request, nil, http.StatusConflict) // stale revision
	c.mustDo(http.MethodPost, endpoint, map[string]any{"operation": "oauth_client", "serverId": v.ID, "clientAction": "inspect"}, &info, http.StatusOK)
	if info["configured"] != true || info["matches"] != true {
		t.Fatal("editing lost client configuration")
	}
	redirect := "https://threavia.example.test/settings/mcp"
	var started map[string]any
	c.mustDo(http.MethodPost, endpoint, map[string]any{"operation": "auth_start", "serverId": v.ID, "redirectUri": redirect}, &started, http.StatusOK)
	if strings.Contains(c.lastBody, secret) {
		t.Fatal("secret leaked in authorization response")
	}
	c.mustDo(http.MethodPost, endpoint, map[string]any{"operation": "auth_finish", "serverId": v.ID, "state": started["state"], "response": redirect + "?code=fake-code&state=" + started["state"].(string)}, nil, http.StatusOK)
	if exchanges.Load() != 1 {
		t.Fatal("exchange missing")
	}
	// Declarations reject a secret rather than echoing it in a save response.
	bad, _ := json.Marshal(v)
	var badDeclaration map[string]any
	_ = json.Unmarshal(bad, &badDeclaration)
	badDeclaration["clientSecret"] = secret
	c.mustDo(http.MethodPut, "/api/v1/mcp/"+v.ID, badDeclaration, nil, http.StatusBadRequest)
	if strings.Contains(c.lastBody, secret) {
		t.Fatal("secret echoed by invalid declaration")
	}
	c.mustDo(http.MethodGet, "/api/v1/me/mcp", nil, nil, http.StatusOK)
	if strings.Contains(c.lastBody, secret) {
		t.Fatal("secret in registry")
	}
	project := c.createProject("OAuth snapshot")
	c.mustDo(http.MethodPut, "/api/v1/projects/"+project+"/mcp", mcpconfig.Binding{ServerID: v.ID, Enabled: true}, nil, http.StatusNoContent)
	jobBackendID, jobCredential := c.registerBackend("Job snapshot fixture")
	backend := c.connectBackend(jobCredential)
	c.startSession(project, jobBackendID, "", "fixture")
	start := receive(t, "MCP Job snapshot", backend.starts)
	raw, _ := json.Marshal(start)
	if strings.Contains(string(raw), secret) || strings.Contains(string(raw), "clientSecret") {
		t.Fatal("secret in agent job configuration")
	}
	for _, table := range []string{"mcp_servers", "jobs", "events", "audit_entries"} {
		var found bool
		if err := c.db.Pool().QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM "+table+" AS row WHERE strpos(row_to_json(row)::text,$1)>0)", secret).Scan(&found); err != nil {
			t.Fatal(err)
		}
		if found {
			t.Fatalf("secret persisted in %s", table)
		}
	}
	c.mustDo(http.MethodPost, endpoint, map[string]any{"operation": "oauth_client", "serverId": v.ID, "clientAction": "remove", "declarationRevision": v.Revision}, &info, http.StatusOK)
	if info["configured"] != false {
		t.Fatal("explicit removal failed")
	}
	if strings.Contains(logs.text(), secret) {
		t.Fatal("secret in Core/API/control logs")
	}
}
