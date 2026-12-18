package postgres_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/rclsilver/threavia/internal/core/domain"
	"github.com/rclsilver/threavia/internal/core/storage/postgres/pgtest"
)

// TestScratchRunsToDelete pins which scratch directories Core lets a backend
// delete. The scratch holds the agent's working files, so deleting it for a
// session still in use loses work: an active session is never named, however
// old, and an archived one only once the grace delay since its archiving has
// passed, so that unarchiving within it finds the files again. A Run of another
// backend instance is never named either: two backends may share one scratch
// path, and the other one's session state is not this backend's to judge. A
// deleted Run is named only to the instance it ran on, from the trace its
// deletion left. A Run Core does not know without such a trace is kept: it may
// come from another Core or from a restored database, and its session may be
// active.
//
// Two guards hold whatever the session: a Run with a Job Core has not seen end
// may still be worked in, and a Run whose scratch holds a directory bound on
// this backend, such as a worktree another session works in, is still in use.
func TestScratchRunsToDelete(t *testing.T) {
	store, db := pgtest.New(t)
	ctx := context.Background()

	// finish ends the fixture's queued Job, so that only the case under test
	// keeps its scratch.
	finish := func(f fixture) {
		t.Helper()
		if _, err := store.TransitionJob(ctx, f.job.ID, domain.JobQueued, domain.JobCancelled, nil); err != nil {
			t.Fatalf("cancelling the queued job: %v", err)
		}
	}
	// bind registers a directory of the fixture's project at path on backend.
	bind := func(f fixture, backend domain.BackendInstanceID, path string) {
		t.Helper()
		dir := domain.KnownDirectory{ID: domain.NewKnownDirectoryID(), ProjectID: f.project.ID, Name: "dir-" + domain.NewUUID()}
		if err := store.CreateKnownDirectory(ctx, &dir); err != nil {
			t.Fatalf("creating the known directory: %v", err)
		}
		binding := domain.KnownDirectoryBinding{KnownDirectoryID: dir.ID, BackendInstanceID: backend, Path: path}
		if err := store.BindKnownDirectory(ctx, &binding); err != nil {
			t.Fatalf("binding the known directory: %v", err)
		}
	}
	const scratch = "/home/thomas/.threavia/claude/scratch/"

	active := newFixture(t, store, ctx)
	recent := newFixture(t, store, ctx)
	old := newFixture(t, store, ctx)
	other := newFixture(t, store, ctx)
	busy := newFixture(t, store, ctx)
	hosting := newFixture(t, store, ctx)
	for _, f := range []fixture{active, recent, old, other, hosting} {
		finish(f)
	}
	for _, f := range []fixture{recent, old, other, busy, hosting} {
		if _, err := store.SetSessionStatus(ctx, f.owner, f.session.ID, domain.SessionArchived); err != nil {
			t.Fatalf("archiving the session: %v", err)
		}
	}
	for _, f := range []fixture{old, other, busy, hosting} {
		if _, err := db.Pool().Exec(ctx, `UPDATE sessions SET archived_at = now() - interval '8 days' WHERE id = $1`, f.session.ID); err != nil {
			t.Fatalf("backdating the archive: %v", err)
		}
	}
	// A worktree in hosting's scratch is another session's working directory.
	bind(hosting, hosting.backend.ID, scratch+string(hosting.run.ID)+"/threavia")
	// Neither a name that only starts with the Run nor another backend's
	// binding keeps old's scratch.
	bind(old, old.backend.ID, scratch+string(old.run.ID)+"-copy/threavia")
	bind(old, other.backend.ID, scratch+string(old.run.ID)+"/threavia")
	// Defence in depth: an active session keeps its scratch even if its row
	// inconsistently carries an old archive date.
	if _, err := db.Pool().Exec(ctx, `UPDATE sessions SET archived_at = now() - interval '30 days' WHERE id = $1`, active.session.ID); err != nil {
		t.Fatalf("dating the active session: %v", err)
	}
	deletedSession := newFixture(t, store, ctx)
	if err := store.DeleteSession(ctx, deletedSession.owner, deletedSession.session.ID); err != nil {
		t.Fatalf("deleting the session: %v", err)
	}
	// The scratch of a deleted session may hold a directory still bound too:
	// here the binding is the Run's directory itself.
	deletedHosting := newFixture(t, store, ctx)
	bind(deletedHosting, deletedHosting.backend.ID, scratch+string(deletedHosting.run.ID))
	if err := store.DeleteSession(ctx, deletedHosting.owner, deletedHosting.session.ID); err != nil {
		t.Fatalf("deleting the session: %v", err)
	}
	// Deleting a project removes its Runs by cascade, which must leave the
	// same trace. Queued work prevents the deletion, so it is cancelled first.
	deletedProject := newFixture(t, store, ctx)
	if _, err := store.TransitionJob(ctx, deletedProject.job.ID, domain.JobQueued, domain.JobCancelled, nil); err != nil {
		t.Fatalf("cancelling the queued job: %v", err)
	}
	if err := store.DeleteProject(ctx, deletedProject.owner, deletedProject.project.ID); err != nil {
		t.Fatalf("deleting the project: %v", err)
	}
	gone := domain.NewRunID()
	cutoff := time.Now().Add(-7 * 24 * time.Hour)

	cases := []struct {
		name    string
		backend domain.BackendInstanceID
		runs    []domain.RunID
		want    []domain.RunID
	}{
		{"an active session is kept however old", active.backend.ID, []domain.RunID{active.run.ID}, nil},
		{"a session archived within the grace is kept", recent.backend.ID, []domain.RunID{recent.run.ID}, nil},
		{"a session archived past the grace is deleted", old.backend.ID, []domain.RunID{old.run.ID}, []domain.RunID{old.run.ID}},
		{"an archived session with an unfinished job is kept", busy.backend.ID, []domain.RunID{busy.run.ID}, nil},
		{"an archived run hosting a bound directory is kept", hosting.backend.ID, []domain.RunID{hosting.run.ID}, nil},
		{"another instance's run is kept", old.backend.ID, []domain.RunID{other.run.ID}, nil},
		{"an unknown run without a deletion trace is kept", old.backend.ID, []domain.RunID{gone}, nil},
		{"a run of a deleted session is deleted", deletedSession.backend.ID, []domain.RunID{deletedSession.run.ID}, []domain.RunID{deletedSession.run.ID}},
		{"a run of a deleted project is deleted", deletedProject.backend.ID, []domain.RunID{deletedProject.run.ID}, []domain.RunID{deletedProject.run.ID}},
		{"another instance's deleted run is kept", old.backend.ID, []domain.RunID{deletedSession.run.ID}, nil},
		{"a deleted run hosting a bound directory is kept", deletedHosting.backend.ID, []domain.RunID{deletedHosting.run.ID}, nil},
		{"no runs", old.backend.ID, nil, nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, err := store.ScratchRunsToDelete(ctx, c.backend, c.runs, cutoff)
			if err != nil {
				t.Fatalf("ScratchRunsToDelete: %v", err)
			}
			slices.Sort(got)
			slices.Sort(c.want)
			if !slices.Equal(got, c.want) {
				t.Fatalf("ScratchRunsToDelete = %v, want %v", got, c.want)
			}
		})
	}
}

// TestDeletedRunsMigrationRollsBack pins that rolling back the deletion traces
// takes their trigger along, so that deleting a session still works without
// them, and that a Run deleted while they were absent keeps its scratch: Core
// cannot tell it from a Run of another Core.
func TestDeletedRunsMigrationRollsBack(t *testing.T) {
	store, db := pgtest.New(t)
	ctx := context.Background()
	before := newFixture(t, store, ctx)
	after := newFixture(t, store, ctx)

	migrationFile(t, db, "000040_deleted_runs.down.sql")
	if err := store.DeleteSession(ctx, before.owner, before.session.ID); err != nil {
		t.Fatalf("deleting a session without the traces: %v", err)
	}
	migrationFile(t, db, "000040_deleted_runs.up.sql")
	if err := store.DeleteSession(ctx, after.owner, after.session.ID); err != nil {
		t.Fatalf("deleting a session: %v", err)
	}

	cutoff := time.Now().Add(-7 * 24 * time.Hour)
	if got, err := store.ScratchRunsToDelete(ctx, before.backend.ID, []domain.RunID{before.run.ID}, cutoff); err != nil || got != nil {
		t.Fatalf("a run deleted without the traces = %v, %v, want it kept", got, err)
	}
	if got, err := store.ScratchRunsToDelete(ctx, after.backend.ID, []domain.RunID{after.run.ID}, cutoff); err != nil || !slices.Equal(got, []domain.RunID{after.run.ID}) {
		t.Fatalf("a run deleted with the traces = %v, %v, want it deleted", got, err)
	}
}
