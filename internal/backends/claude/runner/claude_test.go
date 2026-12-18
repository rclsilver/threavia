package runner_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/internal/backends/claude/runner"
	"github.com/rclsilver/threavia/internal/backends/shared/mcp"
	"github.com/rclsilver/threavia/internal/backends/shared/policy"
	"github.com/rclsilver/threavia/internal/backends/shared/workspace"
)

// recordingSink captures everything the runner normalises out of provider
// output.
type recordingSink struct {
	mu        sync.Mutex
	events    []string
	messages  []string
	tools     []string
	native    string
	workspace workspace.Summary
	usage     *backendv1.Usage
	summary   string
	failure   string
	// progress holds the kinds of the liveness signals, apart from events:
	// they are not history, and other tests compare the timeline exactly.
	progress []string
}

func (s *recordingSink) record(format string, args ...any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, fmt.Sprintf(format, args...))
}

func (s *recordingSink) JobStarted(context.Context, string, string) error {
	s.record("job.started")
	return nil
}

func (s *recordingSink) NativeSessionBound(_ context.Context, _, _, nativeSessionID string) error {
	s.mu.Lock()
	s.native = nativeSessionID
	s.mu.Unlock()
	s.record("native.bound")
	return nil
}

func (s *recordingSink) AgentMessage(_ context.Context, _, _, text string) error {
	s.mu.Lock()
	s.messages = append(s.messages, text)
	s.mu.Unlock()
	s.record("agent.message")
	return nil
}

func (s *recordingSink) ToolStarted(_ context.Context, _, _, callID, name string, input map[string]any) error {
	s.mu.Lock()
	s.tools = append(s.tools, "started:"+name+":"+fmt.Sprint(input["file_path"]))
	s.mu.Unlock()
	s.record("tool.started")
	return nil
}

func (s *recordingSink) ToolCompleted(_ context.Context, _, _, callID, name string, output map[string]any) error {
	s.mu.Lock()
	s.tools = append(s.tools, "completed:"+name+":"+fmt.Sprint(output["output"]))
	s.mu.Unlock()
	s.record("tool.completed")
	return nil
}

func (s *recordingSink) ToolFailed(_ context.Context, _, _, callID, name, message string) error {
	s.mu.Lock()
	s.tools = append(s.tools, "failed:"+name+":"+message)
	s.mu.Unlock()
	s.record("tool.failed")
	return nil
}

func (s *recordingSink) WorkspaceChanged(_ context.Context, _, _ string, summary workspace.Summary) error {
	s.mu.Lock()
	s.workspace = summary
	s.mu.Unlock()
	s.record("workspace.changed files=%d +%d -%d", len(summary.Files), summary.Additions, summary.Deletions)
	return nil
}

func (s *recordingSink) JobCompleted(_ context.Context, _, _, summary string, usage *backendv1.Usage) error {
	s.mu.Lock()
	s.summary = summary
	s.usage = usage
	s.mu.Unlock()
	s.record("job.completed")
	return nil
}

func (s *recordingSink) JobFailed(_ context.Context, _, _, code, message string, usage *backendv1.Usage) error {
	s.mu.Lock()
	s.failure = code + ": " + message
	s.usage = usage
	s.mu.Unlock()
	s.record("job.failed")
	return nil
}

func (s *recordingSink) JobCancelled(_ context.Context, _, _ string, usage *backendv1.Usage) error {
	s.mu.Lock()
	s.usage = usage
	s.mu.Unlock()
	s.record("job.cancelled")
	return nil
}

func (s *recordingSink) Progress(_ context.Context, _, _, kind, _ string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.progress = append(s.progress, kind)
}

func (s *recordingSink) progresses() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.progress...)
}

func (s *recordingSink) timeline() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.events...)
}

// fakeClaude writes a stand-in for the Claude Code CLI that records its
// arguments and prints canned stream-json, so the parsing and the process
// lifecycle are tested without spending a real provider session.
func fakeClaude(t *testing.T, script string) (binary, argsFile string) {
	t.Helper()

	dir := t.TempDir()
	argsFile = filepath.Join(dir, "args")
	binary = filepath.Join(dir, "claude")

	// The first message only: stdin stays open while the Job runs, and reading
	// to its end would wait for a result this script has not printed yet.
	content := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + argsFile + "\nIFS= read -r first\n" + script
	if err := os.WriteFile(binary, []byte(content), 0o700); err != nil {
		t.Fatalf("writing the fake provider: %v", err)
	}
	return binary, argsFile
}

func newRunner(t *testing.T, binary string, options ...runner.Options) *runner.Claude {
	t.Helper()

	tools := mcp.New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	tools.SetAsker(nil)
	if err := tools.Start(); err != nil {
		t.Fatalf("starting the tool endpoint: %v", err)
	}
	t.Cleanup(func() { _ = tools.Close(context.Background()) })

	var opts runner.Options
	if len(options) > 0 {
		opts = options[0]
	}
	return runner.NewClaude(binary, tools, opts, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

func readArgs(t *testing.T, path string) []string {
	t.Helper()
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading the provider arguments: %v", err)
	}
	return strings.Split(strings.TrimRight(string(content), "\n"), "\n")
}

func hasFlag(args []string, flag, value string) bool {
	for i, arg := range args {
		if arg == flag && i+1 < len(args) && args[i+1] == value {
			return true
		}
	}
	return false
}

// TestRunNormalisesProviderOutput pins the translation from Claude Code
// stream-json into the provider-independent Threavia vocabulary.
func TestRunNormalisesProviderOutput(t *testing.T) {
	t.Parallel()

	script := `
cat <<'OUT'
{"type":"system","subtype":"init","session_id":"ignored","tools":[]}
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Je regarde le projet."}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"call-1","name":"Read","input":{"file_path":"/tmp/foo"}}]}}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"call-1","content":"contenu"}]}}
{"type":"result","subtype":"success","is_error":false,"result":"termine","session_id":"ignored"}
OUT
`
	binary, argsFile := fakeClaude(t, script)
	sink := &recordingSink{}

	err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", Prompt: "Analyse ce projet",
		WorkingDirectory: t.TempDir(), ProjectName: "homelab",
	}, sink)
	if err != nil {
		t.Fatalf("running the job: %v", err)
	}

	want := []string{"job.started", "native.bound", "agent.message", "tool.started", "tool.completed", "job.completed"}
	got := sink.timeline()
	if len(got) != len(want) {
		t.Fatalf("timeline = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("timeline = %v, want %v", got, want)
		}
	}

	if len(sink.messages) != 1 || sink.messages[0] != "Je regarde le projet." {
		t.Errorf("agent messages = %v", sink.messages)
	}
	if len(sink.tools) != 2 || sink.tools[0] != "started:Read:/tmp/foo" || sink.tools[1] != "completed:Read:contenu" {
		t.Errorf("tool events = %v", sink.tools)
	}
	if sink.summary != "termine" {
		t.Errorf("summary = %q, want %q", sink.summary, "termine")
	}

	// A fresh Run gets a provider session id minted by the backend, so the Run
	// is resumable from its very first message.
	args := readArgs(t, argsFile)
	if !hasFlag(args, "--session-id", sink.native) {
		t.Errorf("args %v must create the session %q", args, sink.native)
	}
	for _, flag := range []string{"--print", "--verbose", "--strict-mcp-config"} {
		if !contains(args, flag) {
			t.Errorf("args %v must contain %s", args, flag)
		}
	}
	if !hasFlag(args, "--permission-prompt-tool", mcp.PermissionTool) {
		t.Errorf("args %v must route permission prompts through threavia", args)
	}
	if !hasFlag(args, "--output-format", "stream-json") {
		t.Errorf("args %v must request stream-json", args)
	}
}

// The memory switch belongs to the provider process, not the service or the
// user's settings. Exercise the actual process environment for fresh and
// resumed sessions, including an inherited value that enables auto-memory.
func TestRunDisablesNativeMemoryWithoutChangingTheParentEnvironment(t *testing.T) {
	t.Setenv("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "0")
	t.Setenv("THREAVIA_MEMORY_TEST_KEEP", "kept")

	for _, mode := range []backendv1.ExecutionMode{
		backendv1.ExecutionMode_EXECUTION_MODE_INTERACTIVE,
		backendv1.ExecutionMode_EXECUTION_MODE_GUARDED,
		backendv1.ExecutionMode_EXECUTION_MODE_AUTONOMOUS,
		backendv1.ExecutionMode_EXECUTION_MODE_SUPERVISED,
	} {
		for _, native := range []string{"", "native-42"} {
			t.Run(fmt.Sprintf("%s/resume=%t", mode, native != ""), func(t *testing.T) {
				binary, _ := fakeClaude(t, `printf '{"type":"result","subtype":"success","is_error":false,"result":"%s:%s"}\n' "$CLAUDE_CODE_DISABLE_AUTO_MEMORY" "$THREAVIA_MEMORY_TEST_KEEP"`)
				sink := &recordingSink{}
				if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
					RunID: "run-1", JobID: "job-1", Prompt: "Retiens cette préférence",
					WorkingDirectory: t.TempDir(), NativeSessionID: native,
					Policy: policy.Policy{Mode: mode},
				}, sink); err != nil {
					t.Fatal(err)
				}
				if sink.summary != "1:kept" {
					t.Fatalf("provider environment = %q, want disabled memory and inherited environment", sink.summary)
				}
			})
		}
	}
	if got := os.Getenv("CLAUDE_CODE_DISABLE_AUTO_MEMORY"); got != "0" {
		t.Fatalf("the runner changed the parent's memory setting to %q", got)
	}
}

// TestRunResumesTheNativeSession pins that a second Job continues the same
// provider session rather than starting a new one.
func TestRunResumesTheNativeSession(t *testing.T) {
	t.Parallel()

	binary, argsFile := fakeClaude(t, `echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'`)
	sink := &recordingSink{}

	err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-2", NativeSessionID: "native-42", Prompt: "Et maintenant",
		WorkingDirectory: t.TempDir(),
	}, sink)
	if err != nil {
		t.Fatalf("running the job: %v", err)
	}

	args := readArgs(t, argsFile)
	if !hasFlag(args, "--resume", "native-42") {
		t.Fatalf("args %v must resume the existing provider session", args)
	}
	if contains(args, "--session-id") {
		t.Fatalf("args %v must not create a session while resuming", args)
	}
	if sink.native != "native-42" {
		t.Errorf("bound native session = %q, want native-42", sink.native)
	}
}

// TestTheEndpointTokenStaysOffTheCommandLine pins that the token guarding a
// Job's endpoint reaches the provider through a file only this account can
// read. A command line is readable by every account on the machine, and the
// token is what keeps another local process away from the Job's prompts and
// project knowledge.
func TestTheEndpointTokenStaysOffTheCommandLine(t *testing.T) {
	t.Parallel()

	for _, scratch := range []string{"", t.TempDir()} {
		// What the provider saw is recorded while it runs, since the file is
		// meant to be gone afterwards.
		seen := t.TempDir()
		binary, argsFile := fakeClaude(t, `
prev=""
for arg in "$@"; do
  [ "$prev" = "--mcp-config" ] && config="$arg"
  prev="$arg"
done
if [ "$(uname -s)" = Darwin ]; then stat -f %Lp "$config"; else stat -c %a "$config"; fi > `+filepath.Join(seen, "mode")+`
cat "$config" > `+filepath.Join(seen, "config")+`
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'
`)
		tools := mcp.New(slog.New(slog.NewTextHandler(io.Discard, nil)))
		tools.SetAsker(nil)
		if err := tools.Start(); err != nil {
			t.Fatalf("starting the tool endpoint: %v", err)
		}
		t.Cleanup(func() { _ = tools.Close(context.Background()) })
		claude := runner.NewClaude(binary, tools, runner.Options{Scratch: scratch},
			slog.New(slog.NewTextHandler(io.Discard, nil)))

		if err := claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", Prompt: "Bonjour", WorkingDirectory: t.TempDir(),
		}, &recordingSink{}); err != nil {
			t.Fatalf("scratch %q: running the job: %v", scratch, err)
		}

		args := readArgs(t, argsFile)
		path := ""
		for i, arg := range args {
			if arg == "--mcp-config" && i+1 < len(args) {
				path = args[i+1]
			}
		}
		config, err := os.ReadFile(filepath.Join(seen, "config"))
		if err != nil {
			t.Fatalf("scratch %q: reading what the provider was configured with: %v", scratch, err)
		}
		_, token, found := strings.Cut(strings.TrimSpace(string(config)), "/mcp/")
		token, _, _ = strings.Cut(token, `"`)
		if !found || token == "" {
			t.Fatalf("scratch %q: the provider read %q from --mcp-config %q, not a tool configuration",
				scratch, config, path)
		}
		for _, arg := range args {
			if strings.Contains(arg, token) {
				t.Errorf("scratch %q: the endpoint token is on the command line: %q", scratch, arg)
			}
		}

		mode, err := os.ReadFile(filepath.Join(seen, "mode"))
		if err != nil || strings.TrimSpace(string(mode)) != "600" {
			t.Errorf("scratch %q: the configuration was mode %q (%v), want 600", scratch, mode, err)
		}
		if scratch != "" && filepath.Dir(path) != filepath.Join(scratch, "run-1") {
			t.Errorf("the configuration was written at %s, want the Run's scratch directory", path)
		}
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("scratch %q: the configuration %s outlived the job: %v", scratch, path, err)
		}
		if scratch == "" {
			if _, err := os.Stat(filepath.Dir(path)); !os.IsNotExist(err) {
				t.Errorf("the private directory %s outlived the job: %v", filepath.Dir(path), err)
			}
		}
	}
}

// TestStartupKeepsOldScratch pins that starting the backend deletes no scratch.
// It used to delete every directory untouched for a week, the scratch of an
// active Session included: work inside a worktree does not change the date of
// the Run's directory. Core now says which ones may go.
func TestStartupKeepsOldScratch(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	file := filepath.Join(root, "old-run", "file")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-30 * 24 * time.Hour)
	for _, path := range []string{file, filepath.Dir(file), root} {
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
	}

	runner.NewClaude("claude", nil, runner.Options{Scratch: root}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	if _, err := os.Stat(file); err != nil {
		t.Fatalf("starting the runner deleted an old scratch: %v", err)
	}
}

// TestProviderErrorBecomesAFailedJob pins that a provider error is reported as
// a failure rather than as a completion.
func TestProviderErrorBecomesAFailedJob(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t, `echo '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"boom"}'`)
	sink := &recordingSink{}

	if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
	}, sink); err != nil {
		t.Fatalf("running the job: %v", err)
	}
	if !strings.Contains(sink.failure, "boom") {
		t.Fatalf("failure = %q, want the provider error", sink.failure)
	}
}

// TestProviderCrashIsReported pins that a process dying without a result is a
// failure, not a silent success.
func TestProviderCrashIsReported(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t, `echo "something went very wrong" >&2; exit 3`)
	sink := &recordingSink{}

	if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
	}, sink); err != nil {
		t.Fatalf("running the job: %v", err)
	}
	if !strings.Contains(sink.failure, "something went very wrong") {
		t.Fatalf("failure = %q, want the provider diagnostics", sink.failure)
	}
}

// TestCancelStopsTheProcess covers the backend half of acceptance criterion 11:
// cancelling actually stops the work, and only then is CANCELLED reported.
func TestCancelStopsTheProcess(t *testing.T) {
	t.Parallel()

	// A provider that would run forever, and a child that would outlive a naive
	// kill of the direct process only.
	binary, _ := fakeClaude(t, `sleep 300 & sleep 300`)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
		}, sink)
	}()

	waitFor(t, "the job to start", func() bool {
		return contains(sink.timeline(), "job.started")
	})

	if err := claude.Cancel("job-1"); err != nil {
		t.Fatalf("cancelling the job: %v", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the cancelled run returned %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the cancelled process did not stop")
	}

	timeline := sink.timeline()
	if !contains(timeline, "job.cancelled") {
		t.Fatalf("timeline = %v, want a cancellation", timeline)
	}
	if contains(timeline, "job.completed") || contains(timeline, "job.failed") {
		t.Fatalf("timeline = %v, a cancelled job must not also complete or fail", timeline)
	}
}

// TestCancelUnknownJob pins that cancelling something this backend never ran is
// reported, not silently swallowed: reconciliation depends on the distinction.
func TestCancelUnknownJob(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t, `true`)
	if err := newRunner(t, binary).Cancel("job-unknown"); err != runner.ErrUnknownJob {
		t.Fatalf("got %v, want ErrUnknownJob", err)
	}
}

// TestMissingProviderIsAFailedJob pins that an absent CLI fails the Job with an
// explanation rather than hanging.
func TestMissingProviderIsAFailedJob(t *testing.T) {
	t.Parallel()

	sink := &recordingSink{}
	claude := newRunner(t, filepath.Join(t.TempDir(), "does-not-exist"))

	if err := claude.Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
	}, sink); err != nil {
		t.Fatalf("running the job: %v", err)
	}
	if !strings.Contains(sink.failure, "PROVIDER_UNAVAILABLE") {
		t.Fatalf("failure = %q, want PROVIDER_UNAVAILABLE", sink.failure)
	}
}

func contains(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func waitFor(t *testing.T, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// TestActionLimitStopsTheRun pins the half of a policy no permission gate can
// enforce: a Run that asks for nothing can still take too many steps.
func TestActionLimitStopsTheRun(t *testing.T) {
	t.Parallel()

	// Three tool calls, where the policy allows two.
	script := `
cat <<'OUT'
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"c1","name":"Read","input":{}}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"c2","name":"Read","input":{}}]}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"c3","name":"Read","input":{}}]}}
{"type":"result","subtype":"success","is_error":false,"result":"done"}
OUT
`
	binary, _ := fakeClaude(t, script)
	sink := &recordingSink{}

	err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
		Policy: policy.Policy{
			Mode:       backendv1.ExecutionMode_EXECUTION_MODE_AUTONOMOUS,
			MaxActions: 2,
		},
	}, sink)
	if err != nil {
		t.Fatalf("running the job: %v", err)
	}

	if !strings.Contains(sink.failure, "POLICY_LIMIT") {
		t.Fatalf("failure = %q, want a policy limit", sink.failure)
	}
	if !strings.Contains(sink.failure, "2 actions") {
		t.Errorf("failure = %q, want it to name the limit", sink.failure)
	}
	// It stopped at the limit rather than running to completion.
	if contains(sink.timeline(), "job.completed") {
		t.Error("a run stopped by its policy must not also complete")
	}
	if count := countEntries(sink.timeline(), "tool.started"); count != 2 {
		t.Errorf("%d actions were taken, want the 2 the policy allowed", count)
	}
}

// TestDurationLimitStopsTheRun pins the other limit: wall-clock time.
func TestDurationLimitStopsTheRun(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t, `sleep 300`)
	sink := &recordingSink{}

	err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
		Policy: policy.Policy{
			Mode:               backendv1.ExecutionMode_EXECUTION_MODE_AUTONOMOUS,
			MaxDurationSeconds: 1,
		},
	}, sink)
	if err != nil {
		t.Fatalf("running the job: %v", err)
	}
	if !strings.Contains(sink.failure, "POLICY_LIMIT") {
		t.Fatalf("failure = %q, want a policy limit", sink.failure)
	}
}

func countEntries(values []string, want string) int {
	count := 0
	for _, value := range values {
		if value == want {
			count++
		}
	}
	return count
}

// TestRunReportsWhatTheJobConsumed pins the accounting of a Job: Core shows
// what a turn cost, and it can only do that if the runner normalises what the
// provider reported on its result line.
func TestRunReportsWhatTheJobConsumed(t *testing.T) {
	t.Parallel()

	script := `
cat <<'OUT'
{"type":"result","subtype":"success","is_error":false,"result":"fait","total_cost_usd":0.0736,"usage":{"input_tokens":2,"output_tokens":4,"cache_read_input_tokens":10811,"cache_creation_input_tokens":8920}}
OUT
`
	binary, _ := fakeClaude(t, script)
	sink := &recordingSink{}

	if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", Prompt: "Analyse", WorkingDirectory: t.TempDir(),
	}, sink); err != nil {
		t.Fatalf("running the job: %v", err)
	}

	usage := sink.usage
	if usage == nil {
		t.Fatal("the job reported no usage although the provider did")
	}
	if usage.GetInputTokens() != 2 || usage.GetOutputTokens() != 4 {
		t.Errorf("tokens = %d in, %d out; want 2 and 4", usage.GetInputTokens(), usage.GetOutputTokens())
	}
	// The cache halves are kept apart: in a long Session they dwarf fresh input,
	// and reading them as input would make every turn look enormous.
	if usage.GetCacheReadTokens() != 10811 || usage.GetCacheWriteTokens() != 8920 {
		t.Errorf("cache = %d read, %d written; want 10811 and 8920",
			usage.GetCacheReadTokens(), usage.GetCacheWriteTokens())
	}
	if usage.GetCostUsd() != 0.0736 {
		t.Errorf("cost = %v, want 0.0736", usage.GetCostUsd())
	}
}

// TestAJobWithoutAccountingReportsNone pins the distinction that matters: a
// provider that says nothing must not produce a Job that looks free.
func TestAJobWithoutAccountingReportsNone(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t,
		`echo '{"type":"result","subtype":"success","is_error":false,"result":"fait"}'`)
	sink := &recordingSink{}

	if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
		RunID: "run-1", JobID: "job-1", Prompt: "Analyse", WorkingDirectory: t.TempDir(),
	}, sink); err != nil {
		t.Fatalf("running the job: %v", err)
	}
	if sink.usage != nil {
		t.Fatalf("usage = %v, want none reported", sink.usage)
	}
}

// TestAMessageReachesTheTurnUnderWay pins the "next" delivery: a message sent
// while the Job runs is written to the same process, the Job ends with the
// turn that read it, and the process is then told to finish.
func TestAMessageReachesTheTurnUnderWay(t *testing.T) {
	t.Parallel()

	received := filepath.Join(t.TempDir(), "received")
	script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
IFS= read -r second
printf '%s\n' "$second" > ` + received + `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"also this"}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"both read"}'
# The runner closes stdin once every message was read: anything else here
# would hang the test rather than pass it.
if IFS= read -r more; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin left open"}'; fi
`
	binary, argsFile := fakeClaude(t, script)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
		}, sink)
	}()
	waitFor(t, "the agent to speak", func() bool { return contains(sink.timeline(), "agent.message") })

	if err := claude.Inject("job-1", "also this", false); err != nil {
		t.Fatalf("injecting a message: %v", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("running the job: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the job did not finish once its last message was answered")
	}

	if sink.summary != "both read" {
		t.Errorf("summary = %q, want the turn that read the second message", sink.summary)
	}
	line, err := os.ReadFile(received)
	if err != nil {
		t.Fatalf("reading what the provider received: %v", err)
	}
	if !strings.Contains(string(line), `"type":"user"`) || !strings.Contains(string(line), "also this") {
		t.Errorf("the provider received %s, want a user message", line)
	}
	args := readArgs(t, argsFile)
	if !hasFlag(args, "--input-format", "stream-json") || !contains(args, "--replay-user-messages") {
		t.Errorf("args %v must keep stdin open as stream-json and echo what was read", args)
	}

	if err := claude.Inject("job-1", "too late", false); err != runner.ErrUnknownJob {
		t.Errorf("injecting into a finished job: got %v, want ErrUnknownJob", err)
	}
}

// TestAMessageCanInterruptTheTurn pins the "now" delivery: the turn under way
// is interrupted, the message starts the next one in the same process, and
// the Job is judged on that last turn rather than on the interruption.
func TestAMessageCanInterruptTheTurn(t *testing.T) {
	t.Parallel()

	received := filepath.Join(t.TempDir(), "received")
	script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"working"}]}}'
IFS= read -r control
IFS= read -r message
printf '%s\n%s\n' "$control" "$message" > ` + received + `
echo '{"type":"result","subtype":"error_during_execution","is_error":true,"total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}'
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"do this instead"}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"redirected","total_cost_usd":0.03,"usage":{"input_tokens":4,"output_tokens":2}}'
if IFS= read -r more; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin left open"}'; fi
`
	binary, _ := fakeClaude(t, script)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
		}, sink)
	}()
	waitFor(t, "the agent to speak", func() bool { return contains(sink.timeline(), "agent.message") })

	if err := claude.Inject("job-1", "do this instead", true); err != nil {
		t.Fatalf("interrupting with a message: %v", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("running the job: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the job did not finish once its last message was answered")
	}

	lines, err := os.ReadFile(received)
	if err != nil {
		t.Fatalf("reading what the provider received: %v", err)
	}
	sent := strings.Split(strings.TrimSpace(string(lines)), "\n")
	if len(sent) != 2 || !strings.Contains(sent[0], `"subtype":"interrupt"`) || !strings.Contains(sent[1], "do this instead") {
		t.Fatalf("the provider received %q, want an interrupt then the message", sent)
	}

	if !contains(sink.timeline(), "job.completed") || sink.summary != "redirected" {
		t.Errorf("timeline = %v, summary = %q: an interrupted turn followed by an answer is a completed job",
			sink.timeline(), sink.summary)
	}
	if sink.usage == nil || sink.usage.InputTokens != 14 || sink.usage.CostUsd != 0.03 {
		t.Errorf("usage = %v, want the tokens of both turns and the process cost so far", sink.usage)
	}
}

// TestAMessageTheProviderQueuedItselfDoesNotEndTheInput pins that only the
// messages the runner wrote count as read. Claude Code also echoes what it
// queued on its own, such as a subagent's hand-back report. Counted as one of
// ours, that echo made the interrupted turn look like the last one: stdin was
// closed while the next turn ran, and every later message to the Job, an
// interruption of a pending question included, was refused without reaching
// the agent.
func TestAMessageTheProviderQueuedItselfDoesNotEndTheInput(t *testing.T) {
	t.Parallel()

	received := filepath.Join(t.TempDir(), "received")
	script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
printf '%s\n' '{"type":"user","isReplay":true,"message":{"role":"user","content":"<agent-message from=\"a1\">\n[Subagent hand-back] report</agent-message>"}}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"asking"}]}}'
IFS= read -r control
IFS= read -r message
echo '{"type":"result","subtype":"error_during_execution","is_error":true}'
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"do this instead"}}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"redirected"}]}}'
IFS= read -r more
printf '%s\n' "$more" > ` + received + `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"and this too"}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"both handled"}'
if IFS= read -r extra; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin left open"}'; fi
`
	binary, _ := fakeClaude(t, script)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
		}, sink)
	}()
	waitFor(t, "the agent to ask", func() bool { return countEntries(sink.timeline(), "agent.message") == 1 })

	if err := claude.Inject("job-1", "do this instead", true); err != nil {
		t.Fatalf("interrupting with a message: %v", err)
	}
	waitFor(t, "the redirected turn", func() bool { return countEntries(sink.timeline(), "agent.message") == 2 })

	if err := claude.Inject("job-1", "and this too", false); err != nil {
		t.Fatalf("a message to the redirected turn: %v, want it to reach the provider", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("running the job: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the job did not finish once its last message was answered")
	}
	line, err := os.ReadFile(received)
	if err != nil {
		t.Fatalf("reading what the provider received: %v", err)
	}
	if !strings.Contains(string(line), "and this too") {
		t.Errorf("the provider received %q, want the message sent to the redirected turn", line)
	}
	if sink.summary != "both handled" {
		t.Errorf("summary = %q, want the turn that read the last message", sink.summary)
	}
}

// TestABackgroundAgentKeepsTheInputOpen pins that a turn ending while a
// subagent works in the background does not end the Job. Once its stdin is
// closed, Claude Code waits ten minutes at most for such a subagent, then kills
// it and exits: an agent that handed control back while its subagents worked
// lost their work, and a message sent meanwhile was refused. So the input stays
// open until the provider says no such task is left, and the turn the last
// report starts is the one that ends the Job.
func TestABackgroundAgentKeepsTheInputOpen(t *testing.T) {
	t.Parallel()

	received := filepath.Join(t.TempDir(), "received")
	script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
echo '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"a1","task_type":"local_agent","subagent_type":"general-purpose","description":"review"}]}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"review launched"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"review launched"}'
echo '{"type":"assistant","parent_tool_use_id":"toolu_1","message":{"role":"assistant","content":[{"type":"text","text":"reviewing"}]}}'
if ! IFS= read -r message; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin closed while the subagent worked"}'; exit 0; fi
printf '%s\n' "$message" > ` + received + `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"is it done?"}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"not yet"}'
echo '{"type":"system","subtype":"task_notification","task_id":"a1","status":"completed"}'
echo '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"review read"}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"review read"}'
if IFS= read -r more; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin left open"}'; fi
`
	binary, _ := fakeClaude(t, script)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
		}, sink)
	}()
	// The subagent speaks after the turn ended: by then the runner has read
	// the result line.
	waitFor(t, "the subagent to work", func() bool { return countEntries(sink.timeline(), "agent.message") == 2 })

	if err := claude.Inject("job-1", "is it done?", false); err != nil {
		t.Fatalf("a message while the subagent works: %v, want it to reach the provider", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("running the job: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the job did not finish once the subagent's report was answered")
	}
	line, err := os.ReadFile(received)
	if err != nil {
		t.Fatalf("reading what the provider received: %v", err)
	}
	if !strings.Contains(string(line), "is it done?") {
		t.Errorf("the provider received %q, want the message sent while the subagent worked", line)
	}
	if sink.summary != "review read" {
		t.Errorf("summary = %q, want the turn that read the subagent's report", sink.summary)
	}
}

// TestOtherBackgroundTasksDoNotHoldTheJob pins which background tasks the Job
// does not wait for. A shell command stops with the Job, as the system prompt
// tells the agent: waited for, a dev server left running would keep the
// Session busy until its timeout. The provider marks the others: a watcher is
// not activity, work done elsewhere does not need the process, and a run a
// tool call waits for ends within that call, with no turn after it.
func TestOtherBackgroundTasksDoNotHoldTheJob(t *testing.T) {
	t.Parallel()

	for name, task := range map[string]string{
		"a shell command":             `{"task_id":"b1","task_type":"local_bash","description":"dev server"}`,
		"a watcher":                   `{"task_id":"w1","task_type":"local_agent","description":"watch","ambient":true}`,
		"work done elsewhere":         `{"task_id":"r1","task_type":"remote_agent","description":"remote","off_host":true}`,
		"a run its tool call awaited": `{"task_id":"a1","task_type":"local_agent","description":"resumed","awaited":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
echo '{"type":"system","subtype":"background_tasks_changed","tasks":[` + task + `]}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
if IFS= read -r more; then echo '{"type":"result","subtype":"success","is_error":false,"result":"stdin left open"}'; fi
`
			binary, _ := fakeClaude(t, script)
			sink := &recordingSink{}
			claude := newRunner(t, binary)

			done := make(chan error, 1)
			go func() {
				done <- claude.Run(context.Background(), runner.StartParams{
					RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
				}, sink)
			}()
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("running the job: %v", err)
				}
			case <-time.After(30 * time.Second):
				t.Fatal("the job did not finish with its turn")
			}
			if sink.summary != "done" {
				t.Errorf("summary = %q, want the turn that ended the job", sink.summary)
			}
		})
	}
}

// TestThinkingReachesTheClients pins that a thought shows on the clients.
// Claude Code reports thinking about once a second while the model reasons,
// and nothing else reaches the timeline meanwhile: a long thought looked like
// a stalled Job. The frames become one thinking signal per five seconds, and
// what follows ends it at once: the agent's text or tool call, or the end of
// the turn, interrupted or not. The thought itself arrives as a message of its
// own, often empty, which ends nothing: a frame after it is the same thought.
func TestThinkingReachesTheClients(t *testing.T) {
	t.Parallel()

	for name, end := range map[string]string{
		"an answer": `echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}'`,
		"a tool call": `echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}'
echo '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]}}'`,
		"the end of the turn": ``,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			script := `
echo '{"type":"user","isReplay":true,"message":{"role":"user","content":"first"}}'
echo '{"type":"system","subtype":"init","session_id":"s1"}'
echo '{"type":"system","subtype":"thinking_tokens","estimated_tokens":50}'
echo '{"type":"system","subtype":"thinking_tokens","estimated_tokens":300}'
echo '{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"","signature":"x"}]}}'
echo '{"type":"system","subtype":"thinking_tokens","estimated_tokens":700}'
` + end + `
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`
			binary, _ := fakeClaude(t, script)
			sink := &recordingSink{}
			if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
				RunID: "run-1", JobID: "job-1", Prompt: "first", WorkingDirectory: t.TempDir(),
			}, sink); err != nil {
				t.Fatalf("running the job: %v", err)
			}

			want := []string{"agent.working", "thinking", "agent.working"}
			if got := sink.progresses(); !slices.Equal(got, want) {
				t.Errorf("liveness signals = %v, want %v: ready, one signal for the thought, then %s ending it", got, want, name)
			}
		})
	}
}

// TestAToolThatNeedsValidationIsAskedInEveryMode pins that a Core Tool which
// widens where future runs execute reaches the permission tool even in
// SUPERVISED, where the provider's own reviewer would otherwise settle the
// call: an ask rule is answered before the reviewer and before any allow.
func TestAToolThatNeedsValidationIsAskedInEveryMode(t *testing.T) {
	t.Parallel()

	for _, mode := range []backendv1.ExecutionMode{
		backendv1.ExecutionMode_EXECUTION_MODE_INTERACTIVE,
		backendv1.ExecutionMode_EXECUTION_MODE_SUPERVISED,
		backendv1.ExecutionMode_EXECUTION_MODE_AUTONOMOUS,
	} {
		binary, argsFile := fakeClaude(t, `echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'`)
		if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
			Policy: policy.Policy{Mode: mode},
			CoreTools: []mcp.CoreTool{
				{Name: "working_directory_set", RequiresValidation: true},
				{Name: "task_create"},
			},
		}, &recordingSink{}); err != nil {
			t.Fatalf("%s: running the job: %v", mode, err)
		}

		args := readArgs(t, argsFile)
		settings := ""
		for i, arg := range args {
			if arg == "--settings" && i+1 < len(args) {
				settings = args[i+1]
			}
		}
		if !strings.Contains(settings, `"mcp__threavia__working_directory_set"`) {
			t.Errorf("%s: settings %s must ask about working_directory_set", mode, settings)
		}
		if strings.Contains(settings, "task_create") {
			t.Errorf("%s: settings %s must not ask about task_create", mode, settings)
		}
		for _, name := range []string{"CronCreate", "CronDelete", "CronList", "ScheduleWakeup"} {
			if !strings.Contains(settings, `"`+name+`"`) {
				t.Errorf("%s: settings must deny %s: %s", mode, name, settings)
			}
		}
	}
}

// TestAToolThatValidatesItselfBypassesTheReviewer pins that monitor_start, which
// asks the user to approve its exact command, is not handed to the provider's
// reviewer in SUPERVISED: the reviewer refused one with no explanation, and the
// user was never asked. A refusal in the policy must still reach the provider.
func TestAToolThatValidatesItselfBypassesTheReviewer(t *testing.T) {
	t.Parallel()

	const tool = "mcp__threavia__monitor_start"
	for _, mode := range []backendv1.ExecutionMode{
		backendv1.ExecutionMode_EXECUTION_MODE_INTERACTIVE,
		backendv1.ExecutionMode_EXECUTION_MODE_SUPERVISED,
		backendv1.ExecutionMode_EXECUTION_MODE_AUTONOMOUS,
	} {
		binary, argsFile := fakeClaude(t, `echo '{"type":"result","subtype":"success","is_error":false,"result":"ok"}'`)
		if err := newRunner(t, binary).Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
			Policy: policy.Policy{Mode: mode, Rules: []policy.Rule{{
				Effect:     backendv1.PermissionEffect_PERMISSION_EFFECT_DENY,
				Capability: backendv1.PermissionCapability_PERMISSION_CAPABILITY_TOOL,
				Match:      tool,
			}}},
			CoreTools: []mcp.CoreTool{{Name: "monitor_start", ValidatesItself: true}},
		}, &recordingSink{}); err != nil {
			t.Fatalf("%s: running the job: %v", mode, err)
		}

		args := readArgs(t, argsFile)
		var settings struct {
			Permissions struct{ Allow, Ask, Deny []string }
		}
		for i, arg := range args {
			if arg == "--settings" && i+1 < len(args) {
				if err := json.Unmarshal([]byte(args[i+1]), &settings); err != nil {
					t.Fatalf("%s: settings %s: %v", mode, args[i+1], err)
				}
			}
		}
		if !slices.Contains(settings.Permissions.Allow, tool) {
			t.Errorf("%s: settings must allow %s: %+v", mode, tool, settings.Permissions)
		}
		if slices.Contains(settings.Permissions.Ask, tool) {
			t.Errorf("%s: settings must not ask about %s, it asks the user itself: %+v", mode, tool, settings.Permissions)
		}
		if !slices.Contains(settings.Permissions.Deny, tool) {
			t.Errorf("%s: the policy refusal of %s was lost: %+v", mode, tool, settings.Permissions)
		}
	}
}

func TestExecutionContextCancellationStillReportsTheOutcome(t *testing.T) {
	t.Parallel()
	binary, _ := fakeClaude(t, "sleep 300")
	sink := &recordingSink{}
	claude := newRunner(t, binary)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- claude.Run(ctx, runner.StartParams{RunID: "run-ctx", JobID: "job-ctx", WorkingDirectory: t.TempDir()}, sink)
	}()
	waitFor(t, "the job to start", func() bool { return contains(sink.timeline(), "job.started") })
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		// Cancellation may use the ten-second grace period before SIGKILL.
		t.Fatal("context cancellation did not stop the provider")
	}
	events := sink.timeline()
	if !contains(events, "job.cancelled") || contains(events, "job.failed") || contains(events, "job.completed") {
		t.Fatalf("unexpected outcome: %v", events)
	}
}

func TestCancelEscalatesChildrenThatIgnoreSIGTERM(t *testing.T) {
	t.Parallel()
	ready := filepath.Join(t.TempDir(), "ready")
	binary, _ := fakeClaude(t, `
trap '' TERM
sleep 300 &
echo "$!" > '`+ready+`'
wait
`)
	sink := &recordingSink{}
	claude := newRunner(t, binary)
	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{RunID: "run-force", JobID: "job-force", WorkingDirectory: t.TempDir()}, sink)
	}()
	waitFor(t, "the SIGTERM-ignoring child to start", func() bool { raw, err := os.ReadFile(ready); return err == nil && len(raw) > 0 })
	raw, err := os.ReadFile(ready)
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 1 {
		t.Fatal("invalid descendant PID")
	}
	if err := claude.Cancel("job-force"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("cancellation left the SIGTERM-ignoring process group alive")
	}
	events := sink.timeline()
	if !contains(events, "job.cancelled") || contains(events, "job.failed") || contains(events, "job.completed") {
		t.Fatalf("unexpected cancellation outcome: %v", events)
	}
	waitFor(t, "the cancelled descendant to stop", func() bool {
		if syscall.Kill(pid, 0) == syscall.ESRCH {
			return true
		}
		// A container PID 1 may retain a reparented zombie, which cannot do work.
		if raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
			if end := strings.LastIndex(string(raw), ") "); end >= 0 && strings.HasPrefix(string(raw)[end+2:], "Z ") {
				return true
			}
		}
		return false
	})
}

// TestCancelReportsWhatTheJobConsumed covers a Job stopped mid-turn: the turns
// that ended count with their cost, and the API calls of the one in flight
// count by message, a repeated message replacing its earlier report.
func TestCancelReportsWhatTheJobConsumed(t *testing.T) {
	t.Parallel()

	binary, _ := fakeClaude(t, `
echo '{"type":"system","subtype":"init","session_id":"s"}'
echo '{"type":"result","subtype":"success","is_error":false,"result":"first","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":0},"total_cost_usd":0.25}'
echo '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"a"}],"usage":{"input_tokens":3,"output_tokens":1,"cache_read_input_tokens":20,"cache_creation_input_tokens":0}}}'
echo '{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"b"}],"usage":{"input_tokens":3,"output_tokens":2,"cache_read_input_tokens":20,"cache_creation_input_tokens":0}}}'
echo '{"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"c"}],"usage":{"input_tokens":4,"output_tokens":6,"cache_read_input_tokens":0,"cache_creation_input_tokens":7}}}'
sleep 300`)
	sink := &recordingSink{}
	claude := newRunner(t, binary)

	done := make(chan error, 1)
	go func() {
		done <- claude.Run(context.Background(), runner.StartParams{
			RunID: "run-1", JobID: "job-1", WorkingDirectory: t.TempDir(),
		}, sink)
	}()
	waitFor(t, "the turn in flight", func() bool {
		sink.mu.Lock()
		defer sink.mu.Unlock()
		return len(sink.messages) == 3
	})
	if err := claude.Cancel("job-1"); err != nil {
		t.Fatalf("cancelling the job: %v", err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("the cancelled run returned %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the cancelled process did not stop")
	}

	sink.mu.Lock()
	usage := sink.usage
	sink.mu.Unlock()
	if !contains(sink.timeline(), "job.cancelled") || usage == nil {
		t.Fatalf("timeline = %v, usage = %v", sink.timeline(), usage)
	}
	if usage.InputTokens != 17 || usage.OutputTokens != 13 || usage.CacheReadTokens != 120 ||
		usage.CacheWriteTokens != 7 || usage.CostUsd != 0.25 {
		t.Fatalf("cancelled usage = %+v", usage)
	}
}
