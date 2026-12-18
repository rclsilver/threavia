package service

import (
	"slices"
	"strings"
	"testing"

	"github.com/rclsilver/threavia/internal/core/domain"
)

// TestScratchCandidates pins that a name the database cannot cast to a uuid is
// dropped before the query: one stray directory must not fail the whole
// verdict and keep every other scratch on disk. Only the canonical form is
// kept: Postgres rejects "urn:uuid:", and it answers in lower case, which would
// not match another spelling of the name the backend sent. A duplicate is asked
// once.
func TestScratchCandidates(t *testing.T) {
	t.Parallel()

	u1, u2 := string(domain.NewRunID()), string(domain.NewRunID())
	got := scratchCandidates([]string{
		"not-a-uuid", "", u1, u2, u1, "../x",
		"urn:uuid:" + u1, "{" + u1 + "}", strings.ToUpper(u2),
	})
	want := []domain.RunID{domain.RunID(u1), domain.RunID(u2)}
	if !slices.Equal(got, want) {
		t.Errorf("scratchCandidates = %v, want %v", got, want)
	}
}
