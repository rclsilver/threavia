package runner

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/pkg/backend-sdk/resume"

	"github.com/rclsilver/threavia/internal/backends/shared/mcp"
	"github.com/rclsilver/threavia/internal/backends/shared/policy"
	"github.com/rclsilver/threavia/internal/backends/shared/runner"
	"github.com/rclsilver/threavia/internal/backends/shared/workspace"
)

// stopGrace is how long a cancelled process gets to exit on its own before it
// is killed.
const stopGrace = 10 * time.Second

// maxLine bounds one line of provider output. Claude Code emits whole JSON
// objects per line and a tool result can be large.
const maxLine = 8 << 20

// Claude runs the Claude Code CLI.
type Claude struct {
	binary string
	tools  *mcp.Server
	// readable are the directories a Job may read beyond the one it works in.
	readable []string
	// scratch is where each Run gets a directory of its own to write in.
	scratch string
	// available is what a Job can run by name, read from PATH at start.
	available []string
	version   *runner.VersionProbe
	logger    *slog.Logger

	mu      sync.Mutex
	running map[string]*execution
}

// execution is one live provider process.
type execution struct {
	stop      context.CancelFunc
	cancelled bool

	// The provider reads its messages from stdin as stream-json, which is what
	// lets a message reach a turn already under way. Guarded by the runner
	// mutex, like the fields above.
	stdin io.WriteCloser
	// unread holds the messages written after the first that the provider has
	// not echoed back as read yet. The process is told to finish only once a
	// turn ends with none left. An echo is matched to what was written rather
	// than counted, because the provider also echoes the messages it queued
	// itself, such as a subagent's hand-back report.
	unread []string
	// background counts the provider's background tasks the Job waits for,
	// such as a subagent started with run_in_background. Once stdin is closed,
	// Claude Code waits ten minutes at most for them, then kills them and
	// exits. So stdin stays open while one runs: its report starts a turn of
	// its own, and that turn may end the Job.
	background int
	// closed is set once stdin is closed: the process is finishing its last
	// turn and nothing more can reach it.
	closed bool
	// interrupts numbers the control requests, which the provider answers by
	// id.
	interrupts int
	// policy is the one the Job started with, whose supervision statement goes
	// in front of every message the Job receives.
	policy policy.Policy
}

// ErrJobFinishing is returned when a message arrives after the provider was
// told the Job is over: it can no longer reach that process.
var ErrJobFinishing = errors.New("the job is finishing and takes no more input")

// Inject hands a message to a Job that is running.
//
// Without interrupt, the provider reads it at its next step and the current
// turn carries on with it in mind: the "next" delivery of the spec. With
// interrupt, the current turn is stopped first and the message starts a new
// one in the same process and the same provider session: "now".
func (c *Claude) Inject(jobID, text string, interrupt bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	live, ok := c.running[jobID]
	if !ok {
		return ErrUnknownJob
	}
	if live.closed || live.stdin == nil {
		return ErrJobFinishing
	}
	if interrupt {
		live.interrupts++
		request, err := json.Marshal(map[string]any{
			"type":       "control_request",
			"request_id": fmt.Sprintf("interrupt-%d", live.interrupts),
			"request":    map[string]any{"subtype": "interrupt"},
		})
		if err != nil {
			return err
		}
		if _, err := live.stdin.Write(append(request, '\n')); err != nil {
			return fmt.Errorf("interrupt the provider: %w", err)
		}
	}
	message := supervised(live.policy, text)
	if err := writeUserMessage(live.stdin, message); err != nil {
		return err
	}
	live.unread = append(live.unread, message)
	return nil
}

// writeUserMessage writes one user message in the provider's stream-json input
// format.
func writeUserMessage(stdin io.Writer, text string, attachments ...*backendv1.PromptAttachment) error {
	var content any = text
	if len(attachments) > 0 {
		blocks := []any{map[string]any{"type": "text", "text": text}}
		for _, attachment := range attachments {
			if runner.IsVisualAttachment(attachment) {
				blocks = append(blocks, map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": attachment.GetMimeType(), "data": base64.StdEncoding.EncodeToString(attachment.GetContent())}})
			}
		}
		content = blocks
	}
	line, err := json.Marshal(map[string]any{
		"type":    "user",
		"message": map[string]any{"role": "user", "content": content},
	})
	if err != nil {
		return err
	}
	if _, err := stdin.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("write to the provider: %w", err)
	}
	return nil
}

// consumedInput records that the provider read a message it was sent, from the
// echo of a message after the first. An echo that matches nothing written is
// one the provider queued itself and leaves the input open: counted as ours,
// it would end the input while the next turn still runs, and every later
// message to the Job would be refused.
func (c *Claude) consumedInput(jobID string, raw []byte) {
	// Inject writes plain text, so an echo whose content is blocks is not one
	// of its messages.
	var echo struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(raw, &echo) != nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	live, ok := c.running[jobID]
	if !ok {
		return
	}
	if i := slices.Index(live.unread, echo.Message.Content); i >= 0 {
		live.unread = slices.Delete(live.unread, i, i+1)
	}
}

// backgroundChanged records how many background tasks the Job waits for, from
// the provider's list of every live one.
func (c *Claude) backgroundChanged(jobID string, tasks []backgroundTask) {
	waited := 0
	for _, task := range tasks {
		if task.holdsTheJob() {
			waited++
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if live, ok := c.running[jobID]; ok {
		live.background = waited
	}
}

// turnEnded closes stdin when a turn ends with every message read and no
// background task left to wait for, which tells the provider to exit once it
// is done. A message written but not read yet keeps the process open: it
// starts the next turn, or it is the one an interrupt made room for.
func (c *Claude) turnEnded(jobID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	live, ok := c.running[jobID]
	if !ok || live.closed || len(live.unread) > 0 || live.background > 0 {
		return
	}
	live.closed = true
	if live.stdin != nil {
		_ = live.stdin.Close()
	}
}

// NewClaude builds the runner. The MCP server is where permission prompts and
// agent questions are turned into Threavia requests.
// Options are what the runner needs from the machine it runs on.
type Options struct {
	// Readable names the directories the agent may read without asking, beyond
	// the one a Job works in. They are the backend's discovery roots: the trees
	// this machine keeps its projects in, which is where a Job legitimately
	// looks when the answer is in the repository next door.
	Readable []string
	// Scratch is where a Run writes the files it will read back.
	Scratch string
}

// NewClaude builds the runner.
func NewClaude(binary string, tools *mcp.Server, opts Options, logger *slog.Logger) *Claude {
	if binary == "" {
		binary = "claude"
	}
	return &Claude{
		binary:    binary,
		tools:     tools,
		readable:  opts.Readable,
		scratch:   opts.Scratch,
		available: executablesOnPath(),
		version:   runner.NewVersionProbe(binary),
		logger:    logger,
		running:   make(map[string]*execution),
	}
}

// ScratchDir names the directory a Run writes its intermediate files in,
// without making it. The permission gate needs the name to say where a file
// belongs, and saying so must not create directories as a side effect.
func ScratchDir(root, runID string) string {
	if root == "" || runID == "" {
		return ""
	}
	return filepath.Join(root, runID)
}

// scratchFor returns the directory this Run writes its intermediate files in,
// making it if it is not there yet.
//
// Per Run rather than per Job, because that is the lifetime the agent works to:
// it writes a file in answer to one message and reads it back in answer to the
// next. A directory emptied between the two would be worse than none, since it
// would fail only sometimes.
func (c *Claude) scratchFor(runID string) string {
	dir := ScratchDir(c.scratch, runID)
	if dir == "" {
		return ""
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		c.logger.Warn("cannot make the scratch directory, the agent will use its own",
			slog.String("path", dir), slog.String("error", err.Error()))
		return ""
	}
	return dir
}

// executablesOnPath lists, once, what a Job can run by name.
func executablesOnPath() []string { return runner.ExecutablesOnPath() }

// Binary returns the configured executable.
func (c *Claude) Binary() string { return c.binary }

// Available implements Runner. A missing CLI is a DEGRADED condition, not a
// fatal startup error: the backend stays connected and reports why it cannot
// work.
func (c *Claude) Available() error { return lookPath(c.binary) }

// ProviderVersion implements runner.ProviderVersionSource: the version
// `claude --version` reports.
func (c *Claude) ProviderVersion() string { return c.version.Version() }

// Cancel implements Runner. It stops the whole process group, because the
// provider spawns children of its own.
func (c *Claude) Cancel(jobID string) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	live, ok := c.running[jobID]
	if !ok {
		return ErrUnknownJob
	}
	live.cancelled = true
	live.stop()
	return nil
}

// Run implements Runner: it executes one Job to completion.
func (c *Claude) Run(ctx context.Context, params StartParams, sink Sink) error {
	executionCtx := ctx
	// Reporting and cleanup outlive execution cancellation.
	ctx = context.WithoutCancel(ctx)
	if executionCtx.Err() != nil {
		return sink.JobCancelled(ctx, params.RunID, params.JobID, nil)
	}
	if err := c.Available(); err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "PROVIDER_UNAVAILABLE", err.Error(), nil)
	}

	// A per-Job endpoint token: the only process that can reach this Job's
	// prompts is the one started for it.
	token := uuid.NewString()
	endpoint := c.tools.Register(params.JobID, token, params.CoreTools)
	c.tools.RegisterLocalTools(token, params.ExternalTools)
	defer c.tools.Unregister(token)

	mcpConfig, err := mcp.Config(endpoint)
	if err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "INTERNAL", err.Error(), nil)
	}
	scratch := c.scratchFor(params.RunID)
	if err := runner.PrepareAttachments(&params, scratch); err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "ATTACHMENT_ERROR", err.Error(), nil)
	}
	mcpConfigPath, removeConfig, err := writeMCPConfig(scratch, mcpConfig)
	if err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "INTERNAL", err.Error(), nil)
	}
	defer removeConfig()

	// The backend mints the native session id rather than discovering it, so a
	// Run is resumable from its very first message.
	nativeSessionID := params.NativeSessionID
	resuming := nativeSessionID != ""
	if !resuming {
		nativeSessionID = uuid.NewString()
	}

	// The duration limit is enforced here because no permission gate can see
	// time passing: a Run that asks for nothing can still run forever.
	attemptStarted := time.Now()
	runCtx, stop := context.WithCancel(executionCtx)
	if seconds := params.Policy.MaxDurationSeconds; seconds > 0 {
		remaining := seconds - int(params.ActiveSecondsUsed)
		if remaining <= 0 {
			return sink.JobFailed(ctx, params.RunID, params.JobID, "POLICY_LIMIT", "execution duration limit reached across provider attempts", nil)
		}
		runCtx, stop = context.WithTimeout(executionCtx, time.Duration(remaining)*time.Second)
	}
	defer stop()

	live := &execution{stop: stop}
	c.mu.Lock()
	c.running[params.JobID] = live
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.running, params.JobID)
		c.mu.Unlock()
	}()

	// Captured before the process starts, so what the agent changed is told
	// apart from what was already dirty in the working directory.
	before := workspace.Observe(ctx, params.WorkingDirectory)

	cmd := c.command(runCtx, params, scratch, nativeSessionID, resuming, mcpConfigPath)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "INTERNAL", err.Error(), nil)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "INTERNAL", err.Error(), nil)
	}
	// Kept open while the Job runs: a message sent to it travels the same way
	// as the first one, and the process exits once stdin is closed.
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "INTERNAL", err.Error(), nil)
	}
	defer func() { _ = stdin.Close() }()

	c.logger.Info("starting claude code",
		slog.String("jobId", params.JobID),
		slog.String("nativeSessionId", nativeSessionID),
		slog.Bool("resume", resuming),
		slog.String("cwd", params.WorkingDirectory))

	if err := cmd.Start(); err != nil {
		if errors.Is(runCtx.Err(), context.Canceled) {
			return sink.JobCancelled(ctx, params.RunID, params.JobID, nil)
		}
		return sink.JobFailed(ctx, params.RunID, params.JobID, "SPAWN_FAILED", err.Error(), nil)
	}
	finishCancellationWatch := boundCancellation(runCtx, cmd, stdout, stderr)
	defer finishCancellationWatch()
	if err := writeUserMessage(stdin, supervised(params.Policy, params.Prompt), params.Attachments...); err != nil {
		c.logger.Error("cannot hand the message to the provider", slog.String("error", err.Error()))
	}
	c.mu.Lock()
	live.stdin = stdin
	live.policy = params.Policy
	c.mu.Unlock()

	if err := runner.ReportJobStarted(ctx, sink, params.RunID, params.JobID, params.Model, params.Effort); err != nil {
		c.logger.Error("cannot report the job start", slog.String("error", err.Error()))
	}
	// A minted id is not yet a resumable conversation: an initial auth/quota
	// refusal can leave no session on disk. Bind once real assistant work starts.
	params.NativeSessionID = nativeSessionID

	var diagnostics strings.Builder
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		c.drainStderr(stderr, &diagnostics)
	}()

	outcome := c.consume(ctx, stdout, params, sink)
	if outcome.stoppedBy != "" || outcome.blocked != nil {
		// Stopped mid-stream: nothing reads the output any more, and a process
		// left waiting on its next message would never exit.
		stop()
	}
	wg.Wait()
	waitErr := cmd.Wait()
	finishCancellationWatch()

	// Reported before the terminal event, so a client that reacts to the end of
	// a Job already has the change summary in hand.
	if summary := workspace.Since(ctx, params.WorkingDirectory, before); !summary.Empty() {
		if err := sink.WorkspaceChanged(ctx, params.RunID, params.JobID, summary); err != nil {
			c.logger.Error("cannot report the workspace changes", slog.String("error", err.Error()))
		}
	}

	c.mu.Lock()
	cancelled := live.cancelled
	c.mu.Unlock()

	// Cancellation wins over whatever the process said on its way out: the user
	// asked for it to stop, and it did.
	if cancelled || errors.Is(executionCtx.Err(), context.Canceled) {
		c.logger.Info("claude code cancelled", slog.String("jobId", params.JobID))
		return sink.JobCancelled(ctx, params.RunID, params.JobID, outcome.stoppedUsage())
	}

	// A policy stop is not a user cancellation and not a provider failure: the
	// Run was stopped because it reached a limit someone set, and the agent and
	// the timeline should both say so.
	if outcome.stoppedBy != "" {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "POLICY_LIMIT", outcome.stoppedBy, outcome.stoppedUsage())
	}
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
		return sink.JobFailed(ctx, params.RunID, params.JobID, "POLICY_LIMIT",
			fmt.Sprintf("stopped by the execution policy after %d seconds", params.Policy.MaxDurationSeconds), outcome.stoppedUsage())
	}

	if outcome.blocked != nil {
		outcome.blocked.ActiveSeconds = runner.ProviderAttemptSeconds(attemptStarted)
		if outcome.inputDelivered && (resuming || outcome.nativeBound) {
			outcome.blocked.InputReceipt = resume.InputReceipt(params.JobID, nativeSessionID)
		}
		return runner.ReportProviderBlock(ctx, sink, params.RunID, params.JobID, outcome.blocked, outcome.stoppedUsage())
	}
	if resuming && !outcome.bound && (!outcome.completed || outcome.failed) {
		diagnostic := outcome.summary
		if diagnostic == "" {
			diagnostic = strings.TrimSpace(diagnostics.String())
		}
		if reason := runner.NativeResumeFailure("claude", diagnostic); reason != "" {
			return sink.JobFailed(ctx, params.RunID, params.JobID, resume.FailureCode(reason),
				"The native provider conversation is no longer resumable. Core history is preserved; the next message starts a fresh conversation.", outcome.usage)
		}
		if runner.ProviderBlockFor("claude", "", diagnostic) == nil {
			return sink.JobFailed(ctx, params.RunID, params.JobID, resume.AttemptFailureCode("UNKNOWN"),
				"The native provider conversation could not be resumed. Its binding is retained; the next message will retry it.", outcome.usage)
		}
	}
	switch {
	case outcome.completed && !outcome.failed:
		return sink.JobCompleted(ctx, params.RunID, params.JobID, outcome.summary, outcome.usage)
	case outcome.completed:
		return sink.JobFailed(ctx, params.RunID, params.JobID, "PROVIDER_ERROR", outcome.summary, outcome.usage)
	default:
		// The process ended without a result line: report what it printed,
		// rather than pretending the Job finished.
		message := strings.TrimSpace(diagnostics.String())
		if message == "" && waitErr != nil {
			message = waitErr.Error()
		}
		if message == "" {
			message = "claude code exited without producing a result"
		}
		if block := runner.ProviderBlockFor("claude", "", message); block != nil {
			block.ActiveSeconds = runner.ProviderAttemptSeconds(attemptStarted)
			if outcome.inputDelivered && (resuming || outcome.nativeBound) {
				block.InputReceipt = resume.InputReceipt(params.JobID, nativeSessionID)
			}
			return runner.ReportProviderBlock(ctx, sink, params.RunID, params.JobID, block, outcome.usage)
		}
		if resuming {
			message = "could not resume the provider session: " + message
		}
		return sink.JobFailed(ctx, params.RunID, params.JobID, "PROVIDER_ERROR", message, outcome.usage)
	}
}

// writeMCPConfig puts the --mcp-config value in a file only this account can
// read, and returns its path and what removes it once the Job is over.
//
// A file rather than the argument itself, because the configuration carries
// the Job's endpoint token and a command line is readable by every account on
// the machine, in /proc and in ps. The token is what keeps another local
// process away from this Job's prompts and project knowledge.
//
// In the Run's scratch directory when there is one, which is private already;
// otherwise in a private directory of its own.
func writeMCPConfig(scratch, config string) (string, func(), error) {
	dir, cleanup := scratch, func() {}
	if dir == "" {
		temp, err := os.MkdirTemp("", "threavia-mcp-")
		if err != nil {
			return "", nil, fmt.Errorf("make a private directory for the tool configuration: %w", err)
		}
		dir, cleanup = temp, func() { _ = os.RemoveAll(temp) }
	}
	// CreateTemp makes the file 0600 whatever the umask, and a name of its own
	// keeps two Jobs of one Run apart.
	file, err := os.CreateTemp(dir, ".mcp-*.json")
	if err != nil {
		cleanup()
		return "", nil, fmt.Errorf("write the tool configuration: %w", err)
	}
	path := file.Name()
	_, err = file.WriteString(config)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
		cleanup()
		return "", nil, fmt.Errorf("write the tool configuration: %w", err)
	}
	return path, func() { _ = os.Remove(path); cleanup() }, nil
}

// command builds the provider invocation.
func (c *Claude) command(ctx context.Context, params StartParams, scratch, nativeSessionID string, resuming bool, mcpConfigPath string) *exec.Cmd {
	native := params.Policy.Native()
	// A tool Core says needs validation is asked about whatever the mode. The
	// permission tool asks it, but only if the provider calls it: in SUPERVISED
	// its own reviewer settles a call first, and an allow rule would settle it
	// in any mode. An ask rule is answered before either.
	//
	// A tool that asks the user itself is allowed instead. In SUPERVISED the
	// reviewer would settle it first, and its refusal kept the user from ever
	// being asked. The policy's deny and ask rules are still answered first.
	for _, tool := range params.CoreTools {
		switch {
		case tool.RequiresValidation:
			native.Ask = append(native.Ask, "mcp__"+mcp.ServerName+"__"+tool.Name)
		case tool.ValidatesItself:
			native.Allow = append(native.Allow, "mcp__"+mcp.ServerName+"__"+tool.Name)
		}
	}
	// A FILE_READ refusal in the policy still wins: deny is answered first.
	native.AdditionalDirectories = c.readable
	if scratch != "" {
		native.AdditionalDirectories = append(native.AdditionalDirectories, scratch)
	}

	args := []string{
		"--print",
		"--output-format", "stream-json",
		// Messages arrive on stdin as stream-json, so one can reach a turn
		// under way; each is echoed back once read, which is how the runner
		// knows when the last one has been answered.
		"--input-format", "stream-json",
		"--replay-user-messages",
		"--verbose",
		// Permission prompts travel to Threavia instead of blocking a terminal.
		"--permission-prompt-tool", mcp.PermissionTool,
		"--mcp-config", mcpConfigPath,
		"--strict-mcp-config",
		"--append-system-prompt", systemPrompt(params, c.available, scratch),
		// The policy, in the provider's own vocabulary. What it can settle from
		// these it settles itself — its read-only set is better at reading a
		// shell command than anything maintained here — and the permission tool
		// above hears only what is left.
		"--permission-mode", native.Mode,
	}

	if params.Model != "" {
		args = append(args, "--model", params.Model)
	}
	if params.Effort != "" {
		args = append(args, "--effort", params.Effort)
	}

	// Which of this machine's settings the provider may read. None, as a rule:
	// a Session runs under the policy Core states. SUPERVISED is the exception,
	// and the Native translation is where that is argued.
	args = append(args, "--setting-sources", native.SettingSources)
	if settings, err := native.Settings(); err != nil {
		// Running without them costs prompts, not safety: every refusal in the
		// policy is enforced a second time by the permission gate, which is
		// where the ones that matter are read properly anyway.
		c.logger.Error("cannot render the provider permissions, falling back to the gate alone",
			slog.String("jobId", params.JobID), slog.String("error", err.Error()))
	} else {
		if endpoint := c.tools.ReviewEndpoint(params.JobID); endpoint != "" {
			if executable, err := os.Executable(); err == nil {
				var settingsMap map[string]any
				if json.Unmarshal([]byte(settings), &settingsMap) == nil {
					command := "'" + strings.ReplaceAll(executable, "'", "'\"'\"'") + "' --review-hook '" + endpoint + "'"
					settingsMap["hooks"] = map[string]any{"PreToolUse": []any{map[string]any{"matcher": "*", "hooks": []any{map[string]any{"type": "command", "command": command, "timeout": 20}}}}}
					if encoded, err := json.Marshal(settingsMap); err == nil {
						settings = string(encoded)
					}
				}
			}
		}
		args = append(args, "--settings", settings)
	}
	if params.SkillDirectory != "" {
		// A session-scoped plugin is the one mechanism that adds Skills for a
		// single run without writing into the user repository or into their own
		// Claude Code configuration.
		args = append(args, "--plugin-dir", params.SkillDirectory)
	}
	if resuming {
		args = append(args, "--resume", nativeSessionID)
	} else {
		args = append(args, "--session-id", nativeSessionID)
	}

	cmd := exec.CommandContext(ctx, c.binary, args...)
	cmd.Dir = params.WorkingDirectory
	// Threavia owns project memory. Disable Claude's automatic local memory
	// for this process, including resumed sessions, without changing the user's
	// settings or the environment of unrelated Claude invocations. The last
	// value wins even when the service environment explicitly enables it.
	cmd.Env = append(cmd.Environ(), "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1")
	// Its own process group, so cancelling stops the children the provider
	// spawned too.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return stopGroup(cmd) }
	cmd.WaitDelay = stopGrace
	return cmd
}

// stopGroup asks the whole process group to stop.
func stopGroup(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM); err != nil {
		return cmd.Process.Kill()
	}
	return nil
}

// systemPrompt tells the agent about the Threavia-specific tool and about the
// project it is working on. Both providers receive the same text.
func systemPrompt(params StartParams, available []string, scratch string) string {
	return runner.SystemPrompt(params, available, scratch)
}

// drainStderr keeps the pipe moving and remembers the tail for diagnostics.
func (c *Claude) drainStderr(stderr io.Reader, into *strings.Builder) {
	scanner := bufio.NewScanner(stderr)
	scanner.Buffer(make([]byte, 0, 64<<10), maxLine)
	for scanner.Scan() {
		line := scanner.Text()
		c.logger.Debug("claude code stderr", slog.String("line", line))
		if into.Len() < 4096 {
			into.WriteString(line)
			into.WriteString("\n")
		}
	}
}

// withSupervision puts what the reviewer needs in front of the message.
//
// It goes in the message rather than in the system prompt because that is the
// only place the reviewer reads: it sees the user's messages and the
// repository's own instruction file, never the system prompt a backend
// appends. So the statement travels as something the user said, which is what
// it is.
//
// In front of every message, not once at the start. The reviewer re-reads the
// conversation on each check, and a long session loses its oldest messages to
// compaction: a boundary stated once would quietly stop applying, at no visible
// moment. Repeating it costs a few lines and keeps it true.
//
// Only in SUPERVISED. The other modes have no reviewer to address, and putting
// it there would be saying something to nobody while spending the agent's
// context on it.
func withSupervision(params StartParams) string {
	return supervised(params.Policy, params.Prompt)
}

// supervised is withSupervision for any message of the Job, including one
// sent while it runs: that one is read by the reviewer like the first.
func supervised(p policy.Policy, text string) string {
	statement := strings.TrimSpace(p.Supervision)
	if statement == "" || p.Mode != backendv1.ExecutionMode_EXECUTION_MODE_SUPERVISED {
		return text
	}
	return "Standing instructions for this project, which apply to everything below:\n" +
		statement + "\n\n" + text
}

// boundCancellation escalates the whole group after the grace period. Cmd's
// WaitDelay kills only the direct process; a child that inherited stdout can
// otherwise keep consume (and therefore Wait itself) blocked indefinitely.
func boundCancellation(ctx context.Context, cmd *exec.Cmd, stdout, stderr io.Closer) func() {
	finished := make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(finished) }) }
	go func() {
		select {
		case <-finished:
			return
		case <-ctx.Done():
		}
		timer := time.NewTimer(stopGrace)
		defer timer.Stop()
		select {
		case <-finished:
			return
		case <-timer.C:
			select {
			case <-finished:
				return
			default:
			}
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			// Bound the readers too, even if an inherited descriptor escaped the group.
			_ = stdout.Close()
			_ = stderr.Close()
		}
	}()
	return finish
}
