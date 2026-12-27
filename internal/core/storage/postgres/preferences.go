package postgres

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/rclsilver/threavia/internal/core/domain"
)

// Preferences returns the owner's preferences, their defaults when they never
// changed one.
func (s *Store) Preferences(ctx context.Context, ownerID domain.UserID) (domain.Preferences, error) {
	var raw []byte
	err := s.q.QueryRow(ctx, `SELECT preferences FROM user_preferences WHERE owner_id = $1`, ownerID).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Preferences{}, nil
	}
	if err != nil {
		return domain.Preferences{}, classify(err, "read preferences")
	}
	var preferences domain.Preferences
	if err := json.Unmarshal(raw, &preferences); err != nil {
		return domain.Preferences{}, classify(err, "decode preferences")
	}
	return preferences, nil
}

// UpdatePreferences applies a patch under a row lock, so two clients changing
// two preferences at once both keep theirs.
func (s *Store) UpdatePreferences(ctx context.Context, ownerID domain.UserID, patch domain.PreferencesPatch) (domain.Preferences, error) {
	var updated domain.Preferences
	err := s.WithTx(ctx, func(tx *Store) error {
		if _, err := tx.q.Exec(ctx, `INSERT INTO user_preferences (owner_id) VALUES ($1) ON CONFLICT DO NOTHING`, ownerID); err != nil {
			return classify(err, "create preferences")
		}
		var raw []byte
		if err := tx.q.QueryRow(ctx, `SELECT preferences FROM user_preferences WHERE owner_id = $1 FOR UPDATE`, ownerID).Scan(&raw); err != nil {
			return classify(err, "lock preferences")
		}
		var current domain.Preferences
		if err := json.Unmarshal(raw, &current); err != nil {
			return classify(err, "decode preferences")
		}
		updated = current.Apply(patch)
		encoded, err := json.Marshal(updated)
		if err != nil {
			return err
		}
		_, err = tx.q.Exec(ctx, `UPDATE user_preferences SET preferences = $2, updated_at = now() WHERE owner_id = $1`, ownerID, encoded)
		return classify(err, "write preferences")
	})
	return updated, err
}
