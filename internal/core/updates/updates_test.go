package updates_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rclsilver/threavia/internal/core/updates"
)

// fakeGitHub answers the two requests the checker makes and counts them.
func fakeGitHub(t *testing.T, latest string, compare map[string]string) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch {
		case r.URL.Path == "/repos/o/r/releases/latest":
			if latest == "" {
				http.Error(w, "down", http.StatusBadGateway)
				return
			}
			_, _ = w.Write([]byte(`{"tag_name":"` + latest + `","html_url":"https://example/releases/` + latest + `"}`))
		case strings.HasPrefix(r.URL.Path, "/repos/o/r/compare/"):
			status, ok := compare[strings.TrimPrefix(r.URL.Path, "/repos/o/r/compare/")]
			if !ok {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(`{"status":"` + status + `"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server, &calls
}

func checker(core, url string) *updates.Checker {
	return updates.New(core, updates.Options{Enabled: true, Repository: "o/r", APIURL: url, Interval: time.Hour})
}

func TestCoreIsPlacedAgainstTheLatestReleaseOnce(t *testing.T) {
	server, calls := fakeGitHub(t, "v0.50.0", nil)
	c := checker("0.49.0", server.URL)
	ctx := context.Background()
	got := c.Core(ctx)
	if got.Status != updates.Outdated || got.Latest == nil || got.Latest.Version != "0.50.0" || got.Latest.URL == "" {
		t.Fatalf("core = %+v", got)
	}
	c.Core(ctx)
	if calls.Load() != 1 {
		t.Fatalf("GitHub asked %d times within the interval", calls.Load())
	}
	if got := checker("0.50.0", server.URL).Core(ctx).Status; got != updates.Current {
		t.Fatalf("same version = %s", got)
	}
	if got := checker("0.51.0", server.URL).Core(ctx).Status; got != updates.Newer {
		t.Fatalf("newer version = %s", got)
	}
}

func TestAFailedCheckSaysWhyAndIsNotRepeatedAtOnce(t *testing.T) {
	server, calls := fakeGitHub(t, "", nil)
	c := checker("0.49.0", server.URL)
	got := c.Core(context.Background())
	if got.Status != updates.Unknown || got.Error == "" {
		t.Fatalf("core = %+v", got)
	}
	c.Core(context.Background())
	if calls.Load() != 1 {
		t.Fatalf("a failure was retried at once: %d calls", calls.Load())
	}
}

func TestBackendsArePlacedAgainstCore(t *testing.T) {
	server, calls := fakeGitHub(t, "v0.50.0", map[string]string{
		"aaaaaaa...v0.49.0": "ahead",
		"bbbbbbb...v0.49.0": "behind",
		"ccccccc...v0.49.0": "identical",
		"ddddddd...v0.49.0": "diverged",
	})
	c := checker("0.49.0", server.URL)
	ctx := context.Background()
	for version, want := range map[string]updates.Status{
		"0.48.2": updates.Outdated, "0.49.0": updates.Current, "0.50.0": updates.Newer,
		"aaaaaaa": updates.Outdated, "bbbbbbb": updates.Newer, "ccccccc": updates.Current, "ddddddd": updates.Outdated,
		"eeeeeee": updates.Unknown, "dev": updates.Unknown, "9a1be3b-dirty": updates.Unknown,
	} {
		got, reference := c.Backend(ctx, version)
		if got != want || reference != "0.49.0" {
			t.Errorf("%s = %s against %s, want %s against 0.49.0", version, got, reference, want)
		}
	}
	before := calls.Load()
	c.Backend(ctx, "aaaaaaa")
	c.Backend(ctx, "eeeeeee")
	if calls.Load() != before {
		t.Fatal("a placed revision was asked about again")
	}
}

func TestADevelopmentCoreComparesBackendsWithTheLatestRelease(t *testing.T) {
	server, _ := fakeGitHub(t, "v0.50.0", nil)
	got, reference := checker("dev", server.URL).Backend(context.Background(), "0.49.0")
	if got != updates.Outdated || reference != "0.50.0" {
		t.Fatalf("got %s against %s", got, reference)
	}
}

func TestDisabledNeverAsksGitHub(t *testing.T) {
	server, calls := fakeGitHub(t, "v0.50.0", map[string]string{"aaaaaaa...v0.49.0": "ahead"})
	c := updates.New("0.49.0", updates.Options{Repository: "o/r", APIURL: server.URL})
	if got := c.Core(context.Background()).Status; got != updates.Unknown {
		t.Fatalf("core = %s", got)
	}
	if got, _ := c.Backend(context.Background(), "0.48.0"); got != updates.Outdated {
		t.Fatalf("a release version needs no GitHub: %s", got)
	}
	if got, _ := c.Backend(context.Background(), "aaaaaaa"); got != updates.Unknown {
		t.Fatalf("revision = %s", got)
	}
	if calls.Load() != 0 {
		t.Fatal("a disabled checker asked GitHub")
	}
}
