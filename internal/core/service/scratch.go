package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/internal/core/domain"
)

// scratchArchiveGrace is how long the scratch of an archived Session survives,
// in case the Session is unarchived.
const scratchArchiveGrace = 7 * 24 * time.Hour

// scratchCandidates keeps the canonical uuids, once each, in the order
// received. Anything else would fail the uuid cast of the whole query
// ("urn:uuid:"), or come back in another spelling than the backend's name.
func scratchCandidates(ids []string) []domain.RunID {
	seen := make(map[string]bool, len(ids))
	var out []domain.RunID
	for _, id := range ids {
		if seen[id] {
			continue
		}
		if u, err := uuid.Parse(id); err != nil || u.String() != id {
			continue
		}
		seen[id] = true
		out = append(out, domain.RunID(id))
	}
	return out
}

// ScratchInventory tells a backend which of its scratch directories it may
// delete: those of its own Runs whose deletion Core recorded, and those of its
// own Runs whose Session has been archived for scratchArchiveGrace. A Run Core
// does not know without a recorded deletion is kept. backend is the
// authenticated connection's instance, never a value of the message.
func (s *Service) ScratchInventory(ctx context.Context, backend domain.BackendInstanceID, inventory *backendv1.ScratchInventory) (*backendv1.ScratchVerdict, error) {
	ids, err := s.store.ScratchRunsToDelete(ctx, backend, scratchCandidates(inventory.GetRunIds()), s.now().Add(-scratchArchiveGrace))
	if err != nil {
		return nil, translate(err)
	}
	verdict := &backendv1.ScratchVerdict{}
	for _, id := range ids {
		verdict.DeleteRunIds = append(verdict.DeleteRunIds, string(id))
	}
	return verdict, nil
}
