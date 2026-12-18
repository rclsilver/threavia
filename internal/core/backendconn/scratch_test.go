package backendconn

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/internal/core/domain"
)

// scratchSink answers every inventory with a fixed verdict and notes which
// backend instance it judged.
type scratchSink struct {
	NopSink
	verdict *backendv1.ScratchVerdict
	err     error
	judged  domain.BackendInstanceID
}

func (s *scratchSink) ScratchInventory(_ context.Context, backend domain.BackendInstanceID, _ *backendv1.ScratchInventory) (*backendv1.ScratchVerdict, error) {
	s.judged = backend
	return s.verdict, s.err
}

func newScratchServer(sink Sink) *Server {
	return NewServer(NewRegistry(), NewStaticTokenResolver(nil), sink, Options{},
		slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func scratchInventory(runIDs ...string) *backendv1.BackendToCore {
	return &backendv1.BackendToCore{Message: &backendv1.BackendToCore_ScratchInventory{
		ScratchInventory: &backendv1.ScratchInventory{RunIds: runIDs},
	}}
}

// TestScratchInventoryIsAnswered pins that the verdict goes back on the
// connection the inventory came from, and that Core judges the inventory as the
// authenticated instance: a backend must not delete scratch on the word of
// another instance's Runs.
func TestScratchInventoryIsAnswered(t *testing.T) {
	t.Parallel()

	sink := &scratchSink{verdict: &backendv1.ScratchVerdict{DeleteRunIds: []string{"r1"}}}
	server := newScratchServer(sink)
	conn, _ := server.registry.Register("b1")

	if err := server.handle(context.Background(), "b1", conn, scratchInventory("r1", "r2"), server.logger); err != nil {
		t.Fatalf("handling the inventory: %v", err)
	}

	select {
	case msg := <-conn.Outbound():
		if got := msg.GetScratchVerdict().GetDeleteRunIds(); !slices.Equal(got, []string{"r1"}) {
			t.Errorf("verdict = %v, want [r1]", got)
		}
	default:
		t.Fatal("a verdict naming Runs must be sent to the backend")
	}
	if sink.judged != "b1" {
		t.Errorf("judged as %q, want the connection's instance %q", sink.judged, "b1")
	}
}

// TestEmptyScratchVerdictIsNotSent pins that the backend hears nothing when it
// has nothing to delete, and that a failed verdict deletes nothing and keeps the
// connection: the next inventory retries.
func TestEmptyScratchVerdictIsNotSent(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name string
		sink *scratchSink
	}{
		{"empty verdict", &scratchSink{verdict: &backendv1.ScratchVerdict{}}},
		{"failed verdict", &scratchSink{err: errors.New("database is down")}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			server := newScratchServer(tc.sink)
			conn, _ := server.registry.Register("b1")

			if err := server.handle(context.Background(), "b1", conn, scratchInventory("r1"), server.logger); err != nil {
				t.Fatalf("handling the inventory must not drop the connection: %v", err)
			}

			select {
			case msg := <-conn.Outbound():
				t.Fatalf("nothing must be sent, got %v", msg)
			default:
			}
		})
	}
}
