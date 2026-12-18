package adapter

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	backendv1 "github.com/rclsilver/threavia/gen/threavia/backend/v1"
	"github.com/rclsilver/threavia/pkg/backend-sdk/client"
)

// The SDK finds the verdict handler by type assertion: a signature that drifts
// would turn retention off without a word.
var _ client.ScratchManager = (*Adapter)(nil)

// scratchInventoryEvery is how often Core is told which scratch directories
// this backend keeps, so that a session archived a week ago loses its scratch
// even if the backend never restarts.
const scratchInventoryEvery = time.Hour

// startScratchRetention reports the scratch inventory now, then every
// scratchInventoryEvery, for as long as the connection lasts. A Core that did
// not announce scratch retention gets nothing, and its verdicts are ignored.
func (a *Adapter) startScratchRetention(ctx context.Context, enabled bool) {
	a.mu.Lock()
	if a.scratchCancel != nil {
		a.scratchCancel()
		a.scratchCancel = nil
	}
	a.scratchEnabled = enabled
	if !enabled {
		a.mu.Unlock()
		return
	}
	reporting, cancel := context.WithCancel(ctx)
	a.scratchCancel = cancel
	a.mu.Unlock()
	go func() {
		ticker := time.NewTicker(scratchInventoryEvery)
		defer ticker.Stop()
		for {
			a.reportScratch(reporting)
			select {
			case <-reporting.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

// reportScratch sends Core the Runs of this backend that have a scratch
// directory. Core answers with a ScratchVerdict.
func (a *Adapter) reportScratch(ctx context.Context) {
	root := a.cfg.Provider.ScratchPath
	sdk := a.sdk()
	if root == "" || sdk == nil {
		return
	}
	known, err := a.knownRuns(ctx)
	if err != nil {
		a.logger.Warn("cannot read the local runs", slog.String("error", err.Error()))
		return
	}
	runIDs, err := scratchInventory(root, known)
	if err != nil {
		a.logger.Warn("cannot list scratch directories", slog.String("path", root), slog.String("error", err.Error()))
		return
	}
	if len(runIDs) == 0 {
		return
	}
	_ = sdk.SendScratchInventory(ctx, runIDs)
}

// OnScratchVerdict deletes the scratch directories Core says the sessions no
// longer need.
//
// Core's word is not enough: the name must be a direct child of the scratch
// root and a Run this backend served, and no Job running here may belong to
// that Run or work inside its scratch. Verdicts may arrive together, so they
// are applied one at a time.
func (a *Adapter) OnScratchVerdict(ctx context.Context, verdict *backendv1.ScratchVerdict) {
	a.scratchMu.Lock()
	defer a.scratchMu.Unlock()
	root := a.cfg.Provider.ScratchPath
	// Without a root, a Run's name would be a path in the working directory.
	if root == "" {
		return
	}
	known, err := a.knownRuns(ctx)
	if err != nil {
		a.logger.Warn("cannot read the local runs", slog.String("error", err.Error()))
		return
	}
	for _, runID := range verdict.GetDeleteRunIds() {
		// filepath.Base of an empty name is ".", so it is refused here too.
		if runID == "." || runID == ".." || runID != filepath.Base(runID) || !known[runID] {
			continue
		}
		dir := filepath.Join(root, runID)
		if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
			continue
		}
		// Accepted race: a Job that starts for this Run during the removal is not
		// held off. It takes a session unarchived after a week, and a message
		// sent in that window.
		if jobID := a.runningJobOf(runID); jobID != "" {
			a.logger.Info("scratch kept, a job of this run is running",
				slog.String("runId", runID), slog.String("path", dir), slog.String("jobId", jobID))
			continue
		}
		if jobID := a.jobWorkingIn(dir); jobID != "" {
			a.logger.Info("scratch kept, a running job works in it",
				slog.String("runId", runID), slog.String("path", dir), slog.String("jobId", jobID))
			continue
		}
		// Read again for every Run: a connection lost during a long verdict
		// stops the deletions left.
		if !a.retainingScratch() {
			return
		}
		freed, err := removeScratch(dir, a.logger)
		if err != nil {
			a.logger.Warn("cannot remove scratch",
				slog.String("runId", runID), slog.String("path", dir), slog.String("error", err.Error()))
			continue
		}
		a.logger.Info("scratch removed",
			slog.String("runId", runID), slog.String("path", dir), slog.Int64("freedBytes", freed))
	}
}

// knownRuns returns the Runs in the local state.
func (a *Adapter) knownRuns(ctx context.Context) (map[string]bool, error) {
	runs, err := a.store.Runs(ctx)
	if err != nil {
		return nil, err
	}
	known := make(map[string]bool, len(runs))
	for _, run := range runs {
		known[run.RunID] = true
	}
	return known, nil
}

// retainingScratch reports whether the current connection announced scratch
// retention.
func (a *Adapter) retainingScratch() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.scratchEnabled
}

// runningJobOf returns a Job of the Run running here, or "". The local state
// is not consulted: the backend records only RUNNING and WAITING_BACKEND
// there, and a WAITING_BACKEND record stays for good when Core cancels the Job
// directly. Core itself does not name a Run that has an unfinished Job.
func (a *Adapter) runningJobOf(runID string) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	for jobID, job := range a.jobs {
		if job.runID == runID {
			return jobID
		}
	}
	return ""
}

// jobWorkingIn returns a Job running here whose working directory is dir or
// inside it: a worktree another session works in may live in this scratch. A
// Job whose working directory is not resolved yet is not seen.
func (a *Adapter) jobWorkingIn(dir string) string {
	a.mu.Lock()
	working := make(map[string]string, len(a.jobs))
	for jobID, job := range a.jobs {
		if job.workingDirectory != "" {
			working[jobID] = job.workingDirectory
		}
	}
	a.mu.Unlock()
	dir = resolvedPath(dir)
	for jobID, path := range working {
		path = resolvedPath(path)
		if path == dir || strings.HasPrefix(path, dir+string(filepath.Separator)) {
			return jobID
		}
	}
	return ""
}

// resolvedPath makes a path absolute, with its links resolved when it exists,
// so that a relative or linked scratch path compares with a working directory.
func resolvedPath(path string) string {
	if absolute, err := filepath.Abs(path); err == nil {
		path = absolute
	}
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return filepath.Clean(path)
}
