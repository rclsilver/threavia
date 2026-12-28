package api_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/internal/core/domain"
)

// A Core without an update checker still answers, from what it knows: its own
// version and each connected backend's, which it cannot place.
func TestUpdatesListTheCallersBackendsWithTheirVersion(t *testing.T) {
	c := newCore(t)
	id, credential := c.registerBackend("versioned")
	c.connectBackend(credential)

	var backend struct{ Version string }
	if status := c.do(http.MethodGet, "/api/v1/backends/"+id, nil, &backend); status != http.StatusOK || backend.Version != "test" {
		t.Fatalf("backend = %d %+v, want its reported version", status, backend)
	}

	var report struct {
		Core     struct{ Version, Status string }
		Backends []struct {
			BackendInstanceID, Name, Version, Status string
		}
	}
	if status := c.do(http.MethodGet, "/api/v1/updates", nil, &report); status != http.StatusOK {
		t.Fatalf("updates = %d", status)
	}
	if report.Core.Version != "test" || report.Core.Status != "UNKNOWN" {
		t.Fatalf("core = %+v", report.Core)
	}
	if len(report.Backends) != 1 || report.Backends[0].BackendInstanceID != id || report.Backends[0].Version != "test" || report.Backends[0].Status != "UNKNOWN" {
		t.Fatalf("backends = %+v", report.Backends)
	}

	var stranger struct{ Backends []any }
	c.asUser("stranger").do(http.MethodGet, "/api/v1/updates", nil, &stranger)
	if len(stranger.Backends) != 0 {
		t.Fatal("another user's backend was listed")
	}
}

// versionedRunner is an idle provider whose CLI reports a version.
type versionedRunner struct{ *idleRunner }

func (versionedRunner) ProviderVersion() string { return "2.0.14" }

// The real adapter reports the version of the CLI it drives, and Core places
// it against the latest one published. A Core without a checker cannot.
func TestUpdatesPlaceTheCLIEachBackendDrives(t *testing.T) {
	c := newCore(t)
	id, credential := c.registerBackend("claude-cli")
	local := versionedRunner{newIdleRunner()}
	t.Cleanup(func() { close(local.release) })
	c.connectBackendWith(local, credential, t.TempDir())

	var backend struct{ ProviderVersion string }
	waitUntil(t, "the CLI version", func() bool {
		c.do(http.MethodGet, "/api/v1/backends/"+id, nil, &backend)
		return backend.ProviderVersion == "2.0.14"
	})
	var report struct {
		Backends []struct {
			Provider *struct{ Name, Version, Status string }
		}
	}
	c.do(http.MethodGet, "/api/v1/updates", nil, &report)
	if len(report.Backends) != 1 || report.Backends[0].Provider == nil {
		t.Fatalf("backends = %+v", report.Backends)
	}
	if provider := *report.Backends[0].Provider; provider.Name != "claude" || provider.Version != "2.0.14" || provider.Status != "UNKNOWN" {
		t.Fatalf("provider = %+v", provider)
	}
}

// A CLI that updated itself while the backend runs reaches Core with the next
// status report, without a reconnection; a report without a version keeps it.
func TestAnUpdatedCLIReachesCoreWithTheNextStatus(t *testing.T) {
	ctx := context.Background()
	c := newCore(t)
	id, credential := c.registerBackend("cli")
	backend := c.connectBackend(credential)
	version := func() string {
		instance, err := c.store.GetBackendInstance(ctx, domain.UserID("thomas"), domain.BackendInstanceID(id))
		if err != nil {
			return "?"
		}
		return instance.ProviderVersion
	}
	ready := backendv1.BackendOperationalStatus_BACKEND_OPERATIONAL_STATUS_READY
	authenticated := backendv1.ProviderAuthState_PROVIDER_AUTH_STATE_AUTHENTICATED
	for _, next := range []string{"0.179.0", "0.180.0"} {
		backend.sdk.UpdateProviderVersion(next)
		if err := backend.sdk.SendStatus(ctx, ready, authenticated); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, "CLI "+next, func() bool { return version() == next })
	}
	backend.sdk.UpdateProviderVersion("")
	if err := backend.sdk.SendStatus(ctx, ready, authenticated); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if got := version(); got != "0.180.0" {
		t.Fatalf("after a report without a version = %q", got)
	}
}
