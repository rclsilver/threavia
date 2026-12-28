package updates_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rclsilver/threavia/internal/core/updates"
)

// fakeRegistry answers npm's latest-version requests and counts them.
func fakeRegistry(t *testing.T, latest map[string]string) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		version, ok := latest[r.URL.EscapedPath()]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write([]byte(`{"name":"x","version":"` + version + `"}`))
	}))
	t.Cleanup(server.Close)
	return server, &calls
}

func TestProviderCLIsArePlacedAgainstNpmsLatestOncePerInterval(t *testing.T) {
	registry, calls := fakeRegistry(t, map[string]string{
		"/@anthropic-ai%2Fclaude-code/latest": "2.1.0",
		"/@openai%2Fcodex/latest":             "0.50.0",
	})
	c := updates.New("0.49.0", updates.Options{Enabled: true, Repository: "o/r", RegistryURL: registry.URL, Interval: time.Hour})
	ctx := context.Background()

	for _, tc := range []struct {
		provider, version string
		want              updates.Status
	}{
		{"claude", "2.0.9", updates.Outdated},
		{"claude", "2.1.0", updates.Current},
		{"claude", "2.1.0-beta.1", updates.Outdated},
		{"claude", "2.2.0", updates.Newer},
		{"codex", "0.50.0", updates.Current},
	} {
		got, ok := c.Provider(ctx, tc.provider, tc.version)
		if !ok || got.Status != tc.want || got.Name != tc.provider || got.Version != tc.version {
			t.Errorf("%s %s = %+v %v, want %s", tc.provider, tc.version, got, ok, tc.want)
		}
	}
	if calls.Load() != 2 {
		t.Fatalf("the registry was asked %d times, want once per package", calls.Load())
	}
	if _, ok := c.Provider(ctx, "ollama", "0.12.0"); ok {
		t.Fatal("a provider that is not a known CLI was placed")
	}
	if _, ok := c.Provider(ctx, "claude", ""); ok {
		t.Fatal("a backend without a CLI version was placed")
	}
}

func TestProviderCLIsAreUnknownWhenTheCheckIsOffOrTheRegistryFails(t *testing.T) {
	registry, calls := fakeRegistry(t, nil)
	ctx := context.Background()

	off := updates.New("0.49.0", updates.Options{Enabled: false, RegistryURL: registry.URL})
	if got, ok := off.Provider(ctx, "claude", "2.0.0"); !ok || got.Status != updates.Unknown || got.Latest != "" {
		t.Fatalf("disabled = %+v %v", got, ok)
	}
	if calls.Load() != 0 {
		t.Fatal("the registry was asked with the check disabled")
	}

	failing := updates.New("0.49.0", updates.Options{Enabled: true, Repository: "o/r", RegistryURL: registry.URL, Interval: time.Hour})
	for range 2 {
		if got, _ := failing.Provider(ctx, "claude", "2.0.0"); got.Status != updates.Unknown {
			t.Fatalf("failing registry = %+v", got)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("a failed check was repeated %d times within a tenth of the interval", calls.Load()-1)
	}
}
