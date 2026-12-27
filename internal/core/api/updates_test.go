package api_test

import (
	"net/http"
	"testing"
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
