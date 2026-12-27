package api

import (
	"net/http"

	"github.com/rclsilver/threavia/internal/core/auth"
	"github.com/rclsilver/threavia/internal/core/domain"
)

func (h *handler) registerPreferences(mux *http.ServeMux) {
	h.handle(mux, "GET /api/v1/me/preferences", h.preferences)
	h.handle(mux, "PATCH /api/v1/me/preferences", h.updatePreferences)
}

func (h *handler) preferences(w http.ResponseWriter, r *http.Request, identity auth.Identity) {
	preferences, err := h.svc.Preferences(r.Context(), identity)
	if err != nil {
		h.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, preferences)
}

func (h *handler) updatePreferences(w http.ResponseWriter, r *http.Request, identity auth.Identity) {
	patch, ok := decode[domain.PreferencesPatch](w, r)
	if !ok {
		return
	}
	preferences, err := h.svc.UpdatePreferences(r.Context(), identity, patch)
	if err != nil {
		h.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, preferences)
}
