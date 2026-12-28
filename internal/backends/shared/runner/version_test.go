package runner

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestVersionProbeRunsTheCLIAgainOnlyWhenItChanged(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "claude")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	probe := NewVersionProbe(binary)
	runs := 0
	answer := "2.0.14 (Claude Code)\n"
	probe.run = func(context.Context, string) ([]byte, error) {
		runs++
		return []byte(answer), nil
	}

	if got := probe.Version(); got != "2.0.14" {
		t.Fatalf("version = %q", got)
	}
	if got := probe.Version(); got != "2.0.14" || runs != 1 {
		t.Fatalf("unchanged CLI: version %q after %d runs, want one run", got, runs)
	}

	// The CLI updated itself in place.
	answer = "codex-cli 2.1.0-beta.2"
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(binary, later, later); err != nil {
		t.Fatal(err)
	}
	if got := probe.Version(); got != "2.1.0-beta.2" || runs != 2 {
		t.Fatalf("updated CLI: version %q after %d runs", got, runs)
	}

	if got := NewVersionProbe(filepath.Join(dir, "missing")).Version(); got != "" {
		t.Fatalf("missing CLI = %q", got)
	}
	var none *VersionProbe
	if got := none.Version(); got != "" {
		t.Fatalf("nil probe = %q", got)
	}
}
