package api_test

import (
	"context"
	"net/http"
	"slices"
	"testing"
)

// TestScratchVerdictHonoursTheArchiveGrace pins, through the real control
// stream, that the scratch of an archived session survives seven days, so
// that unarchiving it within that delay finds the agent's working files again,
// and that it is named for deletion once they have passed. Every inventory
// also names a Run archived long ago, so that each one gets a verdict and an
// absence is read from its content rather than from a wait.
func TestScratchVerdictHonoursTheArchiveGrace(t *testing.T) {
	c, backend, projectID, dirID := setup(t)
	ctx := context.Background()
	session := c.startSession(projectID, c.backendID, dirID, "renew the certificates")
	start := receive(t, "the dispatched job", backend.starts)
	completeDelegatedJob(t, c, backend, start)
	run := start.GetRunId()
	stale := c.startSession(projectID, c.backendID, dirID, "rotate the logs")
	start = receive(t, "the dispatched job", backend.starts)
	completeDelegatedJob(t, c, backend, start)
	staleRun := start.GetRunId()

	archivedHoursAgo := func(id string, hours int) {
		t.Helper()
		if _, err := c.db.Pool().Exec(ctx, `UPDATE sessions SET archived_at = now() - make_interval(hours => $2) WHERE id = $1`, id, hours); err != nil {
			t.Fatalf("dating the archive: %v", err)
		}
	}
	verdict := func() []string {
		t.Helper()
		if err := backend.sdk.SendScratchInventory(ctx, []string{run, staleRun}); err != nil {
			t.Fatalf("sending the scratch inventory: %v", err)
		}
		got := receive(t, "the scratch verdict", backend.verdicts).GetDeleteRunIds()
		slices.Sort(got)
		return got
	}
	for _, id := range []string{session, stale} {
		c.mustDo(http.MethodPost, "/api/v1/sessions/"+id+"/archive", nil, nil, http.StatusOK)
	}
	archivedHoursAgo(stale, 30*24)

	archivedHoursAgo(session, 7*24-1)
	if got, want := verdict(), []string{staleRun}; !slices.Equal(got, want) {
		t.Fatalf("an hour before the grace ends, verdict = %v, want %v", got, want)
	}

	archivedHoursAgo(session, 7*24+1)
	want := []string{run, staleRun}
	slices.Sort(want)
	if got := verdict(); !slices.Equal(got, want) {
		t.Fatalf("an hour after the grace ended, verdict = %v, want %v", got, want)
	}
}
