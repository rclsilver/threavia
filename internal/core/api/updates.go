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
}

// getUpdates says what lags behind: Core against the latest release, and
// each of the caller's backends against Core. Clients compare themselves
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
		backends = append(backends, backendUpdate{BackendInstanceID: instance.ID, Name: instance.Name, Version: instance.Version, Status: status, Target: target})
	}
	writeJSON(w, http.StatusOK, map[string]any{"core": checker.Core(r.Context()), "backends": backends})
}
