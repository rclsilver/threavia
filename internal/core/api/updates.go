package api

import (
	"net/http"

	"github.com/rclsilver/threavia/internal/core/auth"
	"github.com/rclsilver/threavia/internal/core/domain"
	"github.com/rclsilver/threavia/internal/core/updates"
)

func (h *handler) registerUpdates(mux *http.ServeMux) {
	h.handle(mux, "GET /api/v1/updates", h.getUpdates)
}

type backendUpdate struct {
	BackendInstanceID domain.BackendInstanceID `json:"backendInstanceId"`
	Name              string                   `json:"name"`
	Version           string                   `json:"version,omitempty"`
	Status            updates.Status           `json:"status"`
	// Target is the version the backend is compared with: Core's.
	Target string `json:"target,omitempty"`
	// Provider places the CLI the backend drives against the latest one.
	Provider *updates.ProviderStatus `json:"provider,omitempty"`
}

// getUpdates says what lags behind: Core against the latest release, each
// of the caller's backends against Core, and the CLI each drives against the
// latest one published. Clients compare themselves
// with core.version.
func (h *handler) getUpdates(w http.ResponseWriter, r *http.Request, identity auth.Identity) {
	instances, err := h.svc.ListBackendInstances(r.Context(), identity)
	if err != nil {
		h.fail(w, err)
		return
	}
	checker := h.updates
	if checker == nil {
		checker = updates.New(h.version, updates.Options{})
	}
	backends := make([]backendUpdate, 0, len(instances))
	for _, instance := range instances {
		// One that never connected has nothing to compare yet.
		if instance.Version == "" {
			continue
		}
		status, target := checker.Backend(r.Context(), instance.Version)
		update := backendUpdate{BackendInstanceID: instance.ID, Name: instance.Name, Version: instance.Version, Status: status, Target: target}
		if provider, ok := checker.Provider(r.Context(), instance.Backend, instance.ProviderVersion); ok {
			update.Provider = &provider
		}
		backends = append(backends, update)
	}
	writeJSON(w, http.StatusOK, map[string]any{"core": checker.Core(r.Context()), "backends": backends})
}
