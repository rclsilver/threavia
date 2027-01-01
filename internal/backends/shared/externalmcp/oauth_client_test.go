package externalmcp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rclsilver/threavia/pkg/mcpconfig"
)

const fixtureSecret = "fixture-client-secret-ONLY-AT-TOKEN-ENDPOINT"

type oauthFixture struct {
	host          *httptest.Server
	v             mcpconfig.Server
	method        string
	methods       []string
	tokenEndpoint string
	issuer        string
	failure       bool
	redirect      string
	registrations atomic.Int64
	exchanges     atomic.Int64
	refreshes     atomic.Int64
}

func newOAuthFixture(t *testing.T, methods []string) *oauthFixture {
	t.Helper()
	f := &oauthFixture{methods: methods, method: "client_secret_post"}
	f.host = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path != "/token" && (strings.Contains(r.URL.String(), fixtureSecret) || strings.Contains(r.Header.Get("Authorization"), fixtureSecret)) {
			t.Error("secret sent outside token endpoint")
		}
		switch r.URL.Path {
		case "/.well-known/oauth-protected-resource/mcp":
			_ = json.NewEncoder(w).Encode(map[string]any{"resource": f.v.URL, "authorization_servers": []string{f.issuer}, "scopes_supported": []string{"fixture.read"}})
		case "/.well-known/oauth-authorization-server":
			metadata := map[string]any{"issuer": f.issuer, "authorization_endpoint": f.host.URL + "/authorize", "token_endpoint": f.tokenEndpoint, "registration_endpoint": f.host.URL + "/register", "code_challenge_methods_supported": []string{"S256"}}
			if f.methods != nil {
				metadata["token_endpoint_auth_methods_supported"] = f.methods
			}
			_ = json.NewEncoder(w).Encode(metadata)
		case "/register":
			f.registrations.Add(1)
			var input map[string]any
			_ = json.NewDecoder(r.Body).Decode(&input)
			if input["token_endpoint_auth_method"] != "none" {
				t.Error("public DCR changed")
			}
			_, _ = w.Write([]byte(`{"client_id":"dynamic-public"}`))
		case "/token":
			_ = r.ParseForm()
			if f.method == "client_secret_basic" {
				id, secret, ok := r.BasicAuth()
				if !ok || id != "registered" || secret != fixtureSecret || r.Form.Has("client_secret") {
					t.Error("incorrect basic client authentication")
				}
			} else if f.method == "client_secret_post" {
				if r.Form.Get("client_id") != "registered" || r.Form.Get("client_secret") != fixtureSecret || r.Header.Get("Authorization") != "" {
					t.Error("incorrect post client authentication")
				}
			} else if r.Form.Has("client_secret") || r.Header.Get("Authorization") != "" {
				t.Error("public client sent a secret")
			}
			if r.Form.Get("resource") != f.v.URL {
				t.Error("missing resource binding")
			}
			if r.Form.Get("grant_type") == "refresh_token" {
				f.refreshes.Add(1)
				if r.Form.Get("refresh_token") != "fixture-refresh" {
					t.Error("refresh token lost")
				}
			} else {
				f.exchanges.Add(1)
				if r.Form.Get("code_verifier") == "" {
					t.Error("PKCE missing")
				}
			}
			if f.redirect != "" {
				w.Header().Set("Location", f.redirect)
				w.WriteHeader(http.StatusTemporaryRedirect)
				return
			}
			if f.failure {
				w.WriteHeader(400)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "invalid_client", "error_description": fixtureSecret})
				return
			}
			if r.Form.Get("grant_type") == "refresh_token" {
				_, _ = w.Write([]byte(`{"access_token":"refreshed-access","token_type":"Bearer","expires_in":3600}`))
			} else {
				_, _ = w.Write([]byte(`{"access_token":"fixture-access","refresh_token":"fixture-refresh","token_type":"Bearer","expires_in":3600}`))
			}
		default:
			if r.URL.Path != "/resource" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if r.Header.Get("Authorization") != "Bearer fixture-access" {
				t.Error("resource did not receive only access token")
			}
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	f.v = mcpconfig.Server{ID: "fixture", Name: "fixture", Transport: "http", URL: f.host.URL + "/mcp", OAuth: true, OAuthClientID: "registered"}
	f.issuer, f.tokenEndpoint = f.host.URL, f.host.URL+"/token"
	t.Cleanup(f.host.Close)
	return f
}

func (f *oauthFixture) configure(t *testing.T, root string) {
	t.Helper()
	info, err := OAuthClient(context.Background(), root, f.v, "inspect", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	result, err := OAuthClient(context.Background(), root, f.v, "replace", fixtureSecret, info["issuer"].(string), info["tokenEndpoint"].(string))
	if err != nil {
		t.Fatal(err)
	}
	assertNoClientSecret(t, result)
}

func assertNoClientSecret(t *testing.T, v any) {
	t.Helper()
	raw, _ := json.Marshal(v)
	if strings.Contains(string(raw), fixtureSecret) {
		t.Fatal("client secret disclosed")
	}
}

func beginFixtureAuth(t *testing.T, f *oauthFixture, root string) (string, string) {
	t.Helper()
	started, err := StartAuthOnBackend(context.Background(), root, f.v, "http://127.0.0.1:9999/settings/mcp")
	if err != nil {
		t.Fatal(err)
	}
	assertNoClientSecret(t, started)
	u, _ := url.Parse(started["authorizationUrl"].(string))
	if u.Query().Get("code_challenge_method") != "S256" || u.Query().Get("access_type") != "" || u.Query().Get("prompt") != "" {
		t.Fatal("PKCE missing or non-Google authorization changed")
	}
	state := started["state"].(string)
	return state, "http://127.0.0.1:9999/settings/mcp?code=fixture-code&state=" + state
}

func TestConfidentialClientExchangeRefreshAndPrivateLifecycle(t *testing.T) {
	for _, method := range []string{"client_secret_post", "client_secret_basic", "default_basic"} {
		t.Run(method, func(t *testing.T) {
			methods := []string{method}
			if method == "default_basic" {
				methods = nil
				method = "client_secret_basic"
			}
			f := newOAuthFixture(t, methods)
			f.method = method
			root := t.TempDir()
			f.configure(t, root)
			for path, perm := range map[string]os.FileMode{tokenPath(root, f.v.ID): 0600, filepath.Dir(tokenPath(root, f.v.ID)): 0700} {
				info, err := os.Stat(path)
				if err != nil || info.Mode().Perm() != perm {
					t.Fatalf("private permissions: %v", err)
				}
			}
			state, response := beginFixtureAuth(t, f, root)
			result, err := FinishAuth(context.Background(), root, f.v, state, response)
			if err != nil {
				t.Fatal(err)
			}
			assertNoClientSecret(t, result)
			if f.registrations.Load() != 0 {
				t.Fatal("registered client performed DCR")
			}
			tr, err := tokenTransport(context.Background(), root, f.v)
			if err != nil {
				t.Fatal(err)
			}
			req, _ := http.NewRequest("GET", f.host.URL+"/resource", nil)
			res, err := tr.RoundTrip(req)
			if err != nil {
				t.Fatal(err)
			}
			_ = res.Body.Close()
			g, _ := readGrant(root, f.v.ID)
			g.Token.Expiry = time.Now().Add(-time.Hour)
			if err := writeGrant(root, f.v, g); err != nil {
				t.Fatal(err)
			}
			source := &savedSource{ctx: context.Background(), root: root, server: f.v, generation: g.Generation}
			token, err := source.Token()
			if err != nil || token.RefreshToken != "fixture-refresh" {
				t.Fatalf("refresh failed: %v", err)
			}
			if f.exchanges.Load() != 1 || f.refreshes.Load() != 1 {
				t.Fatal("unexpected token request count")
			}
			g, _ = readGrant(root, f.v.ID)
			if g.Token.AccessToken != "refreshed-access" {
				t.Fatal("refreshed grant not persisted")
			}
			if err := Logout(root, f.v); err != nil {
				t.Fatal(err)
			}
			if _, err := source.Token(); err == nil {
				t.Fatal("logout retained token")
			}
			info, err := OAuthClient(context.Background(), root, f.v, "inspect", "", "", "")
			if err != nil || info["configured"] != true {
				t.Fatal("logout removed client configuration")
			}
			assertNoClientSecret(t, info)
			state, response = beginFixtureAuth(t, f, root)
			if _, err := OAuthClient(context.Background(), root, f.v, "remove", "", "", ""); err != nil {
				t.Fatal(err)
			}
			if _, err := FinishAuth(context.Background(), root, f.v, state, response); err == nil {
				t.Fatal("pending flow survived secret removal")
			}
			g, _ = readGrant(root, f.v.ID)
			if g.Client != nil || g.Config.ClientSecret != "" || g.Token != nil {
				t.Fatal("secret removal left private material")
			}
		})
	}
}

func TestConfidentialClientBindingsAndDiscoveryChanges(t *testing.T) {
	f := newOAuthFixture(t, []string{"client_secret_post"})
	root := t.TempDir()
	f.configure(t, root)
	for _, change := range []string{"resource", "client", "issuer", "endpoint", "method"} {
		t.Run(change, func(t *testing.T) {
			oldV, oldIssuer, oldEndpoint, oldMethods := f.v, f.issuer, f.tokenEndpoint, f.methods
			defer func() { f.v, f.issuer, f.tokenEndpoint, f.methods = oldV, oldIssuer, oldEndpoint, oldMethods }()
			switch change {
			case "resource":
				f.v.URL = f.host.URL + "/other"
			case "client":
				f.v.OAuthClientID = "other"
			case "issuer":
				f.issuer = f.host.URL + "/other-issuer"
			case "endpoint":
				f.tokenEndpoint = f.host.URL + "/other-token"
			case "method":
				f.methods = []string{"client_secret_basic"}
			}
			_, err := StartAuthOnBackend(context.Background(), root, f.v, "http://localhost/settings/mcp")
			if err == nil {
				t.Fatal("changed binding accepted")
			}
			assertNoClientSecret(t, err.Error())
			if f.exchanges.Load() != 0 {
				t.Fatal("credentials sent after discovery changed")
			}
		})
	}
	if _, err := OAuthClient(context.Background(), root, f.v, "replace", fixtureSecret, f.issuer, f.host.URL+"/unreviewed"); err == nil {
		t.Fatal("unreviewed token endpoint accepted")
	}
	state, response := beginFixtureAuth(t, f, root)
	f.configure(t, root)
	if _, err := FinishAuth(context.Background(), root, f.v, state, response); err == nil {
		t.Fatal("pending flow survived secret replacement")
	}
}

func TestConfidentialRefreshKeepsPinnedTargetAndRejectsChangedConfiguration(t *testing.T) {
	f := newOAuthFixture(t, []string{"client_secret_post"})
	root := t.TempDir()
	f.configure(t, root)
	state, response := beginFixtureAuth(t, f, root)
	// Changes during browser authorization must not retarget the exchange.
	f.tokenEndpoint = f.host.URL + "/untrusted-token"
	if _, err := FinishAuth(context.Background(), root, f.v, state, response); err != nil {
		t.Fatal(err)
	}
	g, _ := readGrant(root, f.v.ID)
	g.Token.Expiry = time.Now().Add(-time.Hour)
	if err := writeGrant(root, f.v, g); err != nil {
		t.Fatal(err)
	}
	for _, change := range []string{"url", "client_id", "removed_client_id", "oauth_disabled"} {
		v := f.v
		switch change {
		case "url":
			v.URL += "/changed"
		case "client_id":
			v.OAuthClientID = "other"
		case "removed_client_id":
			v.OAuthClientID = ""
		case "oauth_disabled":
			v.OAuth = false
		}
		if _, err := (&savedSource{ctx: context.Background(), root: root, server: v, generation: g.Generation}).Token(); err == nil {
			t.Fatalf("refresh accepted %s", change)
		}
	}
	if f.refreshes.Load() != 0 {
		t.Fatal("changed configuration sent credentials")
	}
	source := &savedSource{ctx: context.Background(), root: root, server: f.v, generation: g.Generation}
	if _, err := source.Token(); err != nil {
		t.Fatal(err)
	} // refresh still uses original trusted endpoint
	f.tokenEndpoint = f.host.URL + "/token"
	f.configure(t, root)
	if _, err := source.Token(); err == nil {
		t.Fatal("old Job survived client replacement")
	}
}

func TestConfidentialClientRedirectsAndErrorsNeverDiscloseSecret(t *testing.T) {
	var leaked atomic.Int64
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { leaked.Add(1); w.WriteHeader(500) }))
	defer target.Close()
	for _, failure := range []string{"exchange_error", "exchange_redirect", "refresh_error", "refresh_redirect"} {
		t.Run(failure, func(t *testing.T) {
			f := newOAuthFixture(t, []string{"client_secret_post"})
			root := t.TempDir()
			f.configure(t, root)
			state, response := beginFixtureAuth(t, f, root)
			if strings.HasPrefix(failure, "refresh") {
				if _, err := FinishAuth(context.Background(), root, f.v, state, response); err != nil {
					t.Fatal(err)
				}
				g, _ := readGrant(root, f.v.ID)
				g.Token.Expiry = time.Now().Add(-time.Hour)
				if err := writeGrant(root, f.v, g); err != nil {
					t.Fatal(err)
				}
			}
			if strings.HasSuffix(failure, "redirect") {
				f.redirect = target.URL + "/stolen?echo=" + fixtureSecret
			} else {
				f.failure = true
			}
			var err error
			if strings.HasPrefix(failure, "refresh") {
				g, _ := readGrant(root, f.v.ID)
				_, err = (&savedSource{ctx: context.Background(), root: root, server: f.v, generation: g.Generation}).Token()
			} else {
				_, err = FinishAuth(context.Background(), root, f.v, state, response)
			}
			if err == nil {
				t.Fatal("failure accepted")
			}
			assertNoClientSecret(t, err.Error())
		})
	}
	if leaked.Load() != 0 {
		t.Fatal("OAuth token redirect followed")
	}
}

func TestPublicClientsAndDynamicRegistrationRemainCompatible(t *testing.T) {
	for _, id := range []string{"registered", ""} {
		t.Run(fmt.Sprintf("client_%s", id), func(t *testing.T) {
			f := newOAuthFixture(t, []string{"none"})
			f.method = "none"
			f.v.OAuthClientID = id
			root := t.TempDir()
			state, response := beginFixtureAuth(t, f, root)
			if _, err := FinishAuth(context.Background(), root, f.v, state, response); err != nil {
				t.Fatal(err)
			}
			if id == "" && f.registrations.Load() != 1 || id != "" && f.registrations.Load() != 0 {
				t.Fatal("DCR behavior changed")
			}
		})
	}
	f := newOAuthFixture(t, []string{"private_key_jwt"})
	if _, err := OAuthClient(context.Background(), t.TempDir(), f.v, "replace", fixtureSecret, f.issuer, f.tokenEndpoint); err == nil {
		t.Fatal("unsupported method accepted")
	}
}

type oauthRoundTripFunc func(*http.Request) (*http.Response, error)

func (f oauthRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Every Google URL is intercepted in memory. This test never contacts Google.
func TestGoogleDiscoveryOfflineConsentExchangeAndRefreshWithoutNetwork(t *testing.T) {
	const resource = "https://tasksmcp.googleapis.com/mcp/v1"
	var exchanges, refreshes int
	previous := authHTTP
	authHTTP = &http.Client{Timeout: time.Second, CheckRedirect: previous.CheckRedirect, Transport: oauthRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		body := ""
		status := 200
		switch r.URL.String() {
		case "https://tasksmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1":
			body = `{"resource":"https://tasksmcp.googleapis.com/mcp/v1","authorization_servers":["https://accounts.google.com/"],"scopes_supported":["https://www.googleapis.com/auth/tasks"]}`
		case "https://accounts.google.com/.well-known/oauth-authorization-server":
			status = 404
		case "https://accounts.google.com/.well-known/openid-configuration":
			body = `{"issuer":"https://accounts.google.com","authorization_endpoint":"https://accounts.google.com/o/oauth2/v2/auth","token_endpoint":"https://oauth2.googleapis.com/token","token_endpoint_auth_methods_supported":["client_secret_post","client_secret_basic"],"code_challenge_methods_supported":["plain","S256"]}`
		case "https://oauth2.googleapis.com/token":
			_ = r.ParseForm()
			if r.Form.Get("client_secret") != fixtureSecret || r.Form.Get("client_id") != "fixture-google-client" || r.Form.Get("resource") != resource {
				t.Error("incorrect Google token request")
			}
			if r.Form.Get("grant_type") == "refresh_token" {
				refreshes++
				if r.Form.Get("refresh_token") != "fixture-refresh" {
					t.Error("refresh token lost")
				}
				body = `{"access_token":"refreshed-access","token_type":"Bearer","expires_in":3600}`
			} else {
				exchanges++
				if r.Form.Get("code_verifier") == "" {
					t.Error("missing PKCE")
				}
				body = `{"access_token":"fixture-access","refresh_token":"fixture-refresh","token_type":"Bearer","expires_in":3600}`
			}
		default:
			t.Fatalf("unexpected network destination: %s", r.URL.Redacted())
		}
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	})}
	t.Cleanup(func() { authHTTP = previous })
	root := t.TempDir()
	v := mcpconfig.Server{ID: "google-fixture", Name: "google_fixture", Transport: "http", URL: resource, OAuth: true, OAuthClientID: "fixture-google-client"}
	if _, err := OAuthClient(context.Background(), root, v, "replace", fixtureSecret, "https://accounts.google.com", "https://oauth2.googleapis.com/token"); err != nil {
		t.Fatal(err)
	}
	redirect := "https://threavia.example.test/settings/mcp"
	started, err := StartAuthOnBackend(context.Background(), root, v, redirect)
	if err != nil {
		t.Fatal(err)
	}
	assertNoClientSecret(t, started)
	u, _ := url.Parse(started["authorizationUrl"].(string))
	if u.Query().Get("access_type") != "offline" || u.Query().Get("prompt") != "consent" || u.Query().Get("code_challenge_method") != "S256" {
		t.Fatal("Google offline consent or PKCE missing")
	}
	state := started["state"].(string)
	if _, err := FinishAuth(context.Background(), root, v, state, redirect+"?code=fake&state="+state+"&iss=https%3A%2F%2Faccounts.google.com%2F"); err != nil {
		t.Fatal(err)
	}
	g, _ := readGrant(root, v.ID)
	g.Token.Expiry = time.Now().Add(-time.Hour)
	if err := writeGrant(root, v, g); err != nil {
		t.Fatal(err)
	}
	token, err := (&savedSource{ctx: context.Background(), root: root, server: v, generation: g.Generation}).Token()
	if err != nil || token.RefreshToken != "fixture-refresh" || exchanges != 1 || refreshes != 1 {
		t.Fatalf("Google exchange/refresh failed: %v", err)
	}
}
