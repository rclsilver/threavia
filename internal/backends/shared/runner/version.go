package runner

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

// ProviderVersionSource is a provider whose CLI reports a version, which Core
// compares with the latest published one. It is read again each time
// Available is.
type ProviderVersionSource interface {
	ProviderVersion() string
}

// VersionProbe reads the version of a provider's CLI with `<binary>
// --version`. It runs the CLI only when the executable changed since the last
// time: same resolved path, size and modification time is the same version,
// and a CLI that updates itself in place, as Claude Code does, is a new file.
type VersionProbe struct {
	binary string
	// run is replaced in tests.
	run func(ctx context.Context, path string) ([]byte, error)

	mu      sync.Mutex
	key     string
	version string
}

// NewVersionProbe returns a probe of the given executable, named or a path.
func NewVersionProbe(binary string) *VersionProbe {
	return &VersionProbe{binary: binary, run: func(ctx context.Context, path string) ([]byte, error) {
		return exec.CommandContext(ctx, path, "--version").Output()
	}}
}

var versionNumber = regexp.MustCompile(`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`)

// Version is the CLI's version, X.Y.Z with any pre-release suffix, or empty
// when the CLI is missing or does not say. A nil probe knows nothing.
func (p *VersionProbe) Version() string {
	if p == nil {
		return ""
	}
	path, err := exec.LookPath(p.binary)
	if err != nil {
		return ""
	}
	// A link that moves to another version, as Claude Code's native install
	// does, is a new executable.
	resolved := path
	if target, err := filepath.EvalSymlinks(path); err == nil {
		resolved = target
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return ""
	}
	key := fmt.Sprintf("%s\x00%d\x00%d", resolved, info.ModTime().UnixNano(), info.Size())
	p.mu.Lock()
	defer p.mu.Unlock()
	if key == p.key {
		return p.version
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := p.run(ctx, path)
	if err != nil {
		// Not kept: the next report tries again.
		return p.version
	}
	p.key, p.version = key, versionNumber.FindString(string(out))
	return p.version
}
