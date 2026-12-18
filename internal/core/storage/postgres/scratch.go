package postgres

import (
	"context"
	"time"

	"github.com/rclsilver/threavia/internal/core/domain"
)

// ScratchRunsToDelete returns, among runIDs, the Runs whose scratch directory a
// backend may delete: a deleted Run of this backend, known from the trace its
// deletion left, and a Run of this backend whose Session was archived at or
// before archivedBefore. A Run of another backend is kept whatever its Session,
// since that backend's scratch is not this one's to judge. A Run Core does not
// know without a trace is kept too: it may come from another Core or from a
// restored database. Every identifier must be a valid UUID.
//
// Two guards keep a Run whatever its Session. A Job of the Run not yet ended,
// as Core sees it: the backend's own record of a Job Core cancelled directly
// may never end. And a directory bound on this backend whose path goes through
// the Run's scratch directory: a session may work in a worktree there.
func (s *Store) ScratchRunsToDelete(ctx context.Context, backendID domain.BackendInstanceID, runIDs []domain.RunID, archivedBefore time.Time) ([]domain.RunID, error) {
	if len(runIDs) == 0 {
		return nil, nil
	}
	ids := make([]string, 0, len(runIDs))
	for _, id := range runIDs {
		ids = append(ids, string(id))
	}
	rows, err := s.q.Query(ctx, `
		SELECT ids.id
		FROM unnest($1::uuid[]) AS ids (id)
		LEFT JOIN runs r ON r.id = ids.id
		LEFT JOIN sessions s ON s.id = r.session_id
		WHERE ((r.id IS NULL AND EXISTS (
				SELECT 1 FROM deleted_runs d WHERE d.run_id = ids.id AND d.backend_instance_id = $2))
			OR (r.backend_instance_id = $2 AND s.status = 'ARCHIVED' AND s.archived_at <= $3
				AND NOT EXISTS (
					SELECT 1 FROM jobs j
					WHERE j.run_id = r.id AND j.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED'))))
			AND NOT EXISTS (
				SELECT 1 FROM known_directory_bindings b
				WHERE b.backend_instance_id = $2
					AND strpos(b.path || '/', '/' || ids.id::text || '/') > 0)`,
		ids, backendID, archivedBefore)
	if err != nil {
		return nil, classify(err, "scratch runs to delete")
	}
	defer rows.Close()

	var out []domain.RunID
	for rows.Next() {
		var id domain.RunID
		if err := rows.Scan(&id); err != nil {
			return nil, classify(err, "scratch runs to delete")
		}
		out = append(out, id)
	}
	return out, classify(rows.Err(), "scratch runs to delete")
}
