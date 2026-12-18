package adapter

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/types/known/timestamppb"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/internal/backends/shared/runner"
	"github.com/rclsilver/threavia/pkg/backend-sdk/client"
	"github.com/rclsilver/threavia/pkg/backend-sdk/state"
)

// newScratchAdapter returns an adapter whose Core announced scratch retention,
// and its scratch root, empty and inside a directory of its own so that a
// sentinel can sit next to it.
func newScratchAdapter(t *testing.T) (*Adapter, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "scratch")
	mkdir(t, root)
	return &Adapter{
		cfg:            Config{Provider: ProviderConfig{ScratchPath: root}},
		store:          state.NewMemoryStore(),
		logger:         discardLogger(),
		scratchEnabled: true,
	}, root
}

// scratchOf creates a Run's scratch directory with a file in it.
func scratchOf(t *testing.T, root, runID string) string {
	t.Helper()
	dir := filepath.Join(root, runID)
	mkdir(t, dir)
	write(t, filepath.Join(dir, "file"), runID)
	return dir
}

func saveRuns(t *testing.T, a *Adapter, runIDs ...string) {
	t.Helper()
	for _, runID := range runIDs {
		if err := a.store.SaveRun(context.Background(), state.RunRecord{RunID: runID}); err != nil {
			t.Fatalf("saving run %q: %v", runID, err)
		}
	}
}

func localJob(t *testing.T, a *Adapter, runID, jobID string, status backendv1.JobStatus) {
	t.Helper()
	if err := a.store.SaveJob(context.Background(), state.JobRecord{JobID: jobID, RunID: runID, Status: status}); err != nil {
		t.Fatalf("saving job %q: %v", jobID, err)
	}
}

func requireExists(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); err != nil {
		t.Fatalf("%s was removed: %v", path, err)
	}
}

// TestVerdictDeletesOnlyKnownIdleRuns pins what a verdict may delete: the
// scratch of a Run this backend served, once no Job of it runs here, and
// nothing else, whatever Core names.
func TestVerdictDeletesOnlyKnownIdleRuns(t *testing.T) {
	a, root := newScratchAdapter(t)
	idle := scratchOf(t, root, "A")
	foreign := scratchOf(t, root, "B")
	busy := scratchOf(t, root, "C")
	nested := scratchOf(t, busy, "x")
	outside := filepath.Join(filepath.Dir(root), "outside")
	mkdir(t, outside)
	write(t, filepath.Join(outside, "keep.txt"), "keep\n")

	// B may be another backend's, sharing the path: it is not in the state.
	saveRuns(t, a, "A", "C")
	// The state records whatever run id a StartJob carried, so a broken or
	// hostile Core can make it know names that lead out of the scratch root.
	hostile := []string{"../outside", "", ".", "..", "C/x"}
	saveRuns(t, a, hostile...)
	// The session of C was archived or deleted while its Job was working.
	a.jobs = map[string]*jobState{"c-job": {runID: "C"}}

	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{
		DeleteRunIds: append([]string{"A", "B", "C"}, hostile...),
	})

	requireGone(t, idle)
	requireExists(t, filepath.Join(foreign, "file"))
	requireExists(t, filepath.Join(busy, "file"))
	requireExists(t, filepath.Join(nested, "file"))
	requireExists(t, filepath.Join(outside, "keep.txt"))
}

// TestStaleLocalJobRecordDoesNotHoldTheScratch pins that only a Job running
// here holds its Run's scratch, not the local record of one. The backend only
// writes RUNNING and WAITING_BACKEND there, and a WAITING_BACKEND record stays
// for good when Core cancels the Job directly: it would keep the scratch for
// ever. Core does not name a Run that still has an unfinished Job.
func TestStaleLocalJobRecordDoesNotHoldTheScratch(t *testing.T) {
	a, root := newScratchAdapter(t)
	verdict := &backendv1.ScratchVerdict{}
	statuses := []backendv1.JobStatus{
		backendv1.JobStatus_JOB_STATUS_RUNNING,
		backendv1.JobStatus_JOB_STATUS_WAITING_BACKEND,
	}
	for _, status := range statuses {
		run := status.String()
		scratchOf(t, root, run)
		saveRuns(t, a, run)
		localJob(t, a, run, run+"-job", status)
		verdict.DeleteRunIds = append(verdict.DeleteRunIds, run)
	}

	a.OnScratchVerdict(context.Background(), verdict)

	for _, status := range statuses {
		if _, err := os.Lstat(filepath.Join(root, status.String())); !os.IsNotExist(err) {
			t.Errorf("a stale %s record kept its Run's scratch (lstat: %v)", status, err)
		}
	}
}

// TestVerdictIsIgnoredWithoutRetention pins that only a Core which announced
// scratch retention can have anything deleted.
func TestVerdictIsIgnoredWithoutRetention(t *testing.T) {
	a, root := newScratchAdapter(t)
	a.scratchEnabled = false
	run := scratchOf(t, root, "A")
	saveRuns(t, a, "A")

	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A"}})

	requireExists(t, filepath.Join(run, "file"))
}

// TestVerdictAfterDisconnectIsIgnored pins that a verdict still in flight when
// the connection drops deletes nothing: the next Core may not announce
// retention.
func TestVerdictAfterDisconnectIsIgnored(t *testing.T) {
	a, root := newScratchAdapter(t)
	run := scratchOf(t, root, "A")
	saveRuns(t, a, "A")

	a.OnDisconnected(context.Background(), nil)
	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A"}})

	requireExists(t, filepath.Join(run, "file"))
}

// TestVerdictWithoutScratchPathIsIgnored pins that a backend with no scratch
// path deletes nothing: the Run's name alone would be taken from the working
// directory of the process.
func TestVerdictWithoutScratchPathIsIgnored(t *testing.T) {
	a, _ := newScratchAdapter(t)
	a.cfg.Provider.ScratchPath = ""
	cwd := t.TempDir()
	t.Chdir(cwd)
	run := scratchOf(t, cwd, "A")
	saveRuns(t, a, "A")

	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A"}})

	requireExists(t, filepath.Join(run, "file"))
}

// TestRetentionFollowsTheWelcome pins that each connection decides for itself:
// a backend reconnected to an older Core neither reports nor deletes, and
// deletes again once a Core announces retention.
func TestRetentionFollowsTheWelcome(t *testing.T) {
	a, root := newScratchAdapter(t)
	a.scratchEnabled = false
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	run := scratchOf(t, root, "A")
	saveRuns(t, a, "A")
	verdict := &backendv1.ScratchVerdict{DeleteRunIds: []string{"A"}}

	a.startScratchRetention(ctx, true)
	a.startScratchRetention(ctx, false) // reconnected to an older Core
	a.mu.Lock()
	reporting := a.scratchCancel != nil
	a.mu.Unlock()
	if reporting {
		t.Fatal("the inventory is still reported to a Core that does not answer it")
	}
	a.OnScratchVerdict(ctx, verdict)
	requireExists(t, filepath.Join(run, "file"))

	a.startScratchRetention(ctx, true)
	a.OnScratchVerdict(ctx, verdict)
	requireGone(t, run)
}

// TestRunningJobKeepsItsScratch pins that a Job running here holds its Run's
// scratch even without a local record: OnStartJob only logs a record it could
// not write, as on a full disk.
func TestRunningJobKeepsItsScratch(t *testing.T) {
	a, root := newScratchAdapter(t)
	var log bytes.Buffer
	a.logger = slog.New(slog.NewTextHandler(&log, nil))
	run := scratchOf(t, root, "A")
	saveRuns(t, a, "A")
	a.jobs = map[string]*jobState{"job": {runID: "A"}}

	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A"}})

	requireExists(t, filepath.Join(run, "file"))
	if !strings.Contains(log.String(), "scratch kept, a job of this run is running") {
		t.Fatalf("nothing says why the scratch was kept: %q", log.String())
	}
}

// TestScratchAJobWorksInIsKept pins the worktree case: a Job of another session
// may work in a worktree that lives in this Run's scratch. Directories are
// compared as absolute paths with links resolved, whatever the configured
// scratch path looks like, and not as strings: a Job in BC does not hold B.
func TestScratchAJobWorksInIsKept(t *testing.T) {
	for _, configured := range []string{"as is", "through a link", "relative"} {
		t.Run(configured, func(t *testing.T) {
			a, root := newScratchAdapter(t)
			switch configured {
			case "through a link":
				link := filepath.Join(filepath.Dir(root), "link")
				if err := os.Symlink(root, link); err != nil {
					t.Fatal(err)
				}
				a.cfg.Provider.ScratchPath = link
			case "relative":
				t.Chdir(filepath.Dir(root))
				a.cfg.Provider.ScratchPath = filepath.Base(root)
			}
			worked := scratchOf(t, root, "A")
			mkdir(t, filepath.Join(worked, "wt"))
			neighbour := scratchOf(t, root, "B")
			scratchOf(t, root, "BC")
			saveRuns(t, a, "A", "B")
			sep := string(filepath.Separator)
			a.jobs = map[string]*jobState{
				// As written, not cleaned: it only reaches A through "..".
				"in-a":  {runID: "other", workingDirectory: root + sep + "C" + sep + ".." + sep + "A" + sep + "wt"},
				"in-bc": {runID: "other", workingDirectory: filepath.Join(root, "BC")},
			}

			a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A", "B"}})

			requireExists(t, filepath.Join(worked, "file"))
			requireGone(t, neighbour)
		})
	}
}

// disconnectOnRemoval loses the connection as soon as a scratch is removed, the
// way a Core outage in the middle of a long verdict would.
type disconnectOnRemoval struct {
	slog.Handler
	adapter *Adapter
}

func (h disconnectOnRemoval) Handle(ctx context.Context, record slog.Record) error {
	if record.Message == "scratch removed" {
		h.adapter.OnDisconnected(ctx, nil)
	}
	return nil
}

// TestDisconnectStopsAVerdictUnderWay pins that a connection lost during a
// verdict stops the deletions left: the next Core may not announce retention.
func TestDisconnectStopsAVerdictUnderWay(t *testing.T) {
	a, root := newScratchAdapter(t)
	first := scratchOf(t, root, "A")
	second := scratchOf(t, root, "B")
	a.logger = slog.New(disconnectOnRemoval{Handler: slog.NewTextHandler(io.Discard, nil), adapter: a})
	saveRuns(t, a, "A", "B")

	a.OnScratchVerdict(context.Background(), &backendv1.ScratchVerdict{DeleteRunIds: []string{"A", "B"}})

	requireGone(t, first)
	requireExists(t, filepath.Join(second, "file"))
}

// retainingCore is the least of a Core that announces scratch retention: it
// welcomes the backend, then hands over everything the backend sends.
type retainingCore struct {
	backendv1.UnimplementedBackendControlServer
	received chan *backendv1.BackendToCore
}

func (c *retainingCore) Connect(stream backendv1.BackendControl_ConnectServer) error {
	if _, err := stream.Recv(); err != nil {
		return err
	}
	if err := stream.Send(&backendv1.CoreToBackend{Message: &backendv1.CoreToBackend_Welcome{Welcome: &backendv1.Welcome{
		ConnectionId:             "lease-1",
		BackendInstanceId:        "backend-1",
		ServerTime:               timestamppb.Now(),
		HeartbeatIntervalSeconds: 1,
		ScratchRetention:         true,
	}}}); err != nil {
		return err
	}
	for {
		msg, err := stream.Recv()
		if err != nil {
			return err
		}
		select {
		case c.received <- msg:
		case <-stream.Context().Done():
			return stream.Context().Err()
		}
	}
}

// idleProvider is a provider that is there and runs nothing.
type idleProvider struct{}

func (idleProvider) Run(context.Context, runner.StartParams, runner.Sink) error { return nil }
func (idleProvider) Cancel(string) error                                        { return runner.ErrUnknownJob }
func (idleProvider) Inject(string, string, bool) error                          { return runner.ErrUnknownJob }
func (idleProvider) Available() error                                           { return nil }

// TestWelcomeStartsTheInventory pins the way from the Welcome to Core: once a
// Core announces retention, it hears at once about the scratch directories of
// the Runs this backend served, and of no other directory.
func TestWelcomeStartsTheInventory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "scratch")
	scratchOf(t, root, "A")
	// B may be another backend's, sharing the path: it is not in the state.
	scratchOf(t, root, "B")
	cfg := Default()
	cfg.StatePath = filepath.Join(t.TempDir(), "state.db")
	cfg.Provider.ScratchPath = root
	store := state.NewMemoryStore()
	a := New(cfg, idleProvider{}, store, discardLogger())
	// C has no scratch directory here.
	saveRuns(t, a, "A", "C")

	core := &retainingCore{received: make(chan *backendv1.BackendToCore, 64)}
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer()
	backendv1.RegisterBackendControlServer(server, core)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	clientCfg := cfg.Client
	clientCfg.CoreAddress = "passthrough:///bufnet"
	clientCfg.Token = "t0ken"
	clientCfg.InstanceName = "laptop"
	clientCfg.TLS.Enabled = false
	clientCfg.DialOptions = []grpc.DialOption{grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
		return listener.DialContext(ctx)
	})}
	sdk, err := client.New(clientCfg, a, store, discardLogger())
	if err != nil {
		t.Fatalf("building the sdk client: %v", err)
	}
	a.Bind(sdk)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = sdk.Run(ctx) }()

	deadline := time.After(5 * time.Second)
	for {
		select {
		case msg := <-core.received:
			inventory := msg.GetScratchInventory()
			if inventory == nil {
				continue
			}
			if got, want := inventory.GetRunIds(), []string{"A"}; !reflect.DeepEqual(got, want) {
				t.Fatalf("inventory = %v, want %v", got, want)
			}
			return
		case <-deadline:
			t.Fatal("no scratch inventory reached Core")
		}
	}
}
