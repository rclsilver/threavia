package service

import (
	"context"

	"github.com/rclsilver/threavia/internal/core/auth"
	"github.com/rclsilver/threavia/internal/core/domain"
	"github.com/rclsilver/threavia/internal/core/events"
)

// Preferences are the person's, with their defaults when never changed.
func (s *Service) Preferences(ctx context.Context, identity auth.Identity) (domain.Preferences, error) {
	preferences, err := s.store.Preferences(ctx, identity.UserID)
	return preferences, translate(err)
}

// UpdatePreferences changes the preferences the patch names, and tells the
// person's other clients, which follow at once.
func (s *Service) UpdatePreferences(ctx context.Context, identity auth.Identity, patch domain.PreferencesPatch) (domain.Preferences, error) {
	preferences, err := s.store.UpdatePreferences(ctx, identity.UserID, patch)
	if err != nil {
		return domain.Preferences{}, translate(err)
	}
	s.emit(ctx, identity.UserID, events.TypePreferencesChanged, domain.Scope{}, preferences)
	return preferences, nil
}
