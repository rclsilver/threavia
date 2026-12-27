package api_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/rclsilver/threavia/internal/core/domain"
)

func TestPreferencesAreSharedByClientsAndIsolatedByAccount(t *testing.T) {
	c := newCore(t)
	var preferences domain.Preferences
	c.mustDo(http.MethodGet, "/api/v1/me/preferences", nil, &preferences, http.StatusOK)
	if preferences.ShowSessionModel {
		t.Fatal("the model shows in session lists by default")
	}

	editor, closeEditor := c.openStream(t, "")
	defer closeEditor()
	c.mustDo(http.MethodPatch, "/api/v1/me/preferences", map[string]any{"showSessionModel": true}, &preferences, http.StatusOK)
	if !preferences.ShowSessionModel {
		t.Fatal("the preference was not applied")
	}
	frame := awaitFrame(t, editor, "preferences.changed")
	var told domain.Preferences
	if err := json.Unmarshal(frame.event.Payload, &told); err != nil || !told.ShowSessionModel {
		t.Fatalf("other clients were told %s", frame.event.Payload)
	}

	// A patch naming nothing keeps what was chosen.
	c.mustDo(http.MethodPatch, "/api/v1/me/preferences", map[string]any{}, &preferences, http.StatusOK)
	c.mustDo(http.MethodGet, "/api/v1/me/preferences", nil, &preferences, http.StatusOK)
	if !preferences.ShowSessionModel {
		t.Fatal("an empty patch reset the preference")
	}

	var theirs domain.Preferences
	c.asUser("stranger").mustDo(http.MethodGet, "/api/v1/me/preferences", nil, &theirs, http.StatusOK)
	if theirs.ShowSessionModel {
		t.Fatal("one account's preference reached another")
	}
	c.mustDo(http.MethodPatch, "/api/v1/me/preferences", map[string]any{"showSessionModel": "yes"}, nil, http.StatusBadRequest)
}

func TestSessionsNameTheBackendOfTheirNextJob(t *testing.T) {
	c, _, projectID, _ := setup(t)
	sessionID := c.startSession(projectID, c.backendID, "", "hello")
	var list struct{ Items []domain.Session }
	c.mustDo(http.MethodGet, "/api/v1/projects/"+projectID+"/sessions", nil, &list, http.StatusOK)
	if len(list.Items) != 1 || list.Items[0].BackendInstanceID == nil || string(*list.Items[0].BackendInstanceID) != c.backendID {
		t.Fatalf("listed sessions = %+v", list.Items)
	}
	var snapshot struct{ Session domain.Session }
	c.mustDo(http.MethodGet, "/api/v1/sessions/"+sessionID, nil, &snapshot, http.StatusOK)
	if got := snapshot.Session.BackendInstanceID; got == nil || string(*got) != c.backendID {
		t.Fatalf("snapshot session = %+v", snapshot.Session)
	}
}
