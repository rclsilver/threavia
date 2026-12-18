package adapter

import (
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// scratchInventory lists the Runs that have a scratch directory under root.
// Only directories named after a Run this backend knows are listed: another
// backend may share root, and its directories are not this one's to report.
// Files and links are skipped. The names come out sorted, as os.ReadDir
// returns them.
func scratchInventory(root string, known map[string]bool) ([]string, error) {
	entries, err := os.ReadDir(root)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var runs []string
	for _, entry := range entries {
		if entry.IsDir() && known[entry.Name()] {
			runs = append(runs, entry.Name())
		}
	}
	return runs, nil
}

// removeScratch deletes a Run's scratch directory and returns the size of the
// regular files it held.
//
// Agents leave read-only trees behind (the Go module cache, downloaded tools),
// so every directory is made writable first. Links are never followed: what a
// link points to lives outside the Run and is left exactly as it is. A worktree
// of the Run also has an entry in its clone, which keeps its branch checked
// out: once the Run is gone, that entry goes too, and nothing else of the
// clone is touched.
//
// Nothing is touched when dir is not a directory, a link to one included, or
// when dir is or holds a mount point: os.RemoveAll would empty what is mounted
// there.
func removeScratch(dir string, logger *slog.Logger) (freed int64, err error) {
	// A trailing slash would make Lstat, then WalkDir, follow a link.
	dir = filepath.Clean(dir)
	root, err := os.Lstat(dir)
	if err != nil {
		return 0, err
	}
	if !root.IsDir() {
		return 0, fmt.Errorf("%s is not a directory", dir)
	}
	// Stat, not Lstat: a scratch root that is a link to another disk holds its
	// Runs on that disk.
	parent, err := os.Stat(filepath.Dir(dir))
	if err != nil {
		return 0, err
	}
	if !sameDevice(root, parent) {
		return 0, fmt.Errorf("%s is on another filesystem, nothing was removed", dir)
	}

	var worktrees []worktree
	var mount string
	// WalkDir does not follow links, and visits a directory before reading it,
	// so a directory made writable here can then be listed and emptied.
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil {
			return nil
		}
		switch {
		case d.IsDir():
			if !sameDevice(info, root) {
				mount = path
				return filepath.SkipAll
			}
			if perm := info.Mode().Perm(); perm&0o700 != 0o700 {
				_ = os.Chmod(path, perm|0o700)
			}
		case info.Mode().IsRegular():
			freed += info.Size()
			// A worktree's .git is a file, at dir/*/.git or dir/*/*/.git.
			rel, _ := filepath.Rel(dir, path)
			if depth := strings.Count(rel, string(filepath.Separator)); d.Name() == ".git" && (depth == 1 || depth == 2) {
				if found, ok := linkedWorktree(path); ok {
					worktrees = append(worktrees, found)
				}
			}
		}
		return nil
	})
	if mount != "" {
		return 0, fmt.Errorf("%s is on another filesystem, nothing was removed", mount)
	}

	if err = os.RemoveAll(dir); err != nil {
		return freed, err
	}
	for _, found := range worktrees {
		found.unregister(logger)
	}
	return freed, nil
}

// sameDevice reports whether two files live on the same filesystem. What it
// cannot tell counts as another one. A variable, so that a test can stand for
// a mount point, which it cannot make without privileges.
var sameDevice = func(a, b fs.FileInfo) bool {
	statA, okA := a.Sys().(*syscall.Stat_t)
	statB, okB := b.Sys().(*syscall.Stat_t)
	return okA && okB && statA.Dev == statB.Dev
}

// worktree is a linked worktree found in a Run.
type worktree struct {
	// gitFile is the path of its .git file as git records it: the worktree's
	// real path, links resolved.
	gitFile string
	// entry is the directory its clone keeps for it, <clone>/worktrees/<name>.
	entry string
}

// linkedWorktree reads a .git file, "gitdir: <clone>/worktrees/<name>", taken
// before the Run is removed: the real path of the worktree can only be
// resolved while it exists.
func linkedWorktree(gitFile string) (worktree, bool) {
	content, err := os.ReadFile(gitFile)
	if err != nil {
		return worktree{}, false
	}
	target, ok := strings.CutPrefix(strings.TrimSpace(string(content)), "gitdir: ")
	if !ok {
		return worktree{}, false
	}
	real, err := filepath.EvalSymlinks(filepath.Dir(gitFile))
	if err == nil {
		real, err = filepath.Abs(real)
	}
	if err != nil {
		return worktree{}, false
	}
	// git may write the path relative to the worktree (worktree.useRelativePaths,
	// git 2.48), and ".." in it climbs the physical directories.
	if !filepath.IsAbs(target) {
		target = filepath.Join(real, target)
	}
	return worktree{gitFile: filepath.Join(real, ".git"), entry: filepath.Clean(target)}, true
}

// unregister removes the clone's entry for a worktree that was just removed,
// once the entry's gitdir file confirms it belongs to that worktree: the .git
// file of a copied worktree names the entry of the original, which must stay.
// git worktree prune would do more: it also drops the entries of the clone's
// other worktrees that are missing for now, on a disk not mounted yet, and
// their index and HEAD with them.
func (w worktree) unregister(logger *slog.Logger) {
	content, err := os.ReadFile(filepath.Join(w.entry, "gitdir"))
	if errors.Is(err, fs.ErrNotExist) {
		// The clone is gone, with the Run or before it: nothing is left to free.
		return
	}
	if err != nil {
		logger.Warn("cannot prune worktrees", slog.String("path", w.entry), slog.String("error", err.Error()))
		return
	}
	recorded := strings.TrimSpace(string(content))
	if !filepath.IsAbs(recorded) {
		// Relative to the entry, from its real path (worktree.useRelativePaths).
		base, err := filepath.EvalSymlinks(w.entry)
		if err != nil {
			base = w.entry
		}
		recorded = filepath.Join(base, recorded)
	}
	if filepath.Clean(recorded) != w.gitFile {
		return
	}
	if err := os.RemoveAll(w.entry); err != nil {
		logger.Warn("cannot prune worktrees", slog.String("path", w.entry), slog.String("error", err.Error()))
	}
}
