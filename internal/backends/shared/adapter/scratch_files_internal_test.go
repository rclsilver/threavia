package adapter

import (
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func mkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatalf("creating %s: %v", path, err)
	}
}

// writableAgain gives back write permission on every directory under root, so
// t.TempDir can clean up even when a test stops before removeScratch ran.
func writableAgain(t *testing.T, root string) {
	t.Helper()
	t.Cleanup(func() {
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err == nil && d.IsDir() {
				_ = os.Chmod(path, 0o755)
			}
			return nil
		})
	})
}

func TestInventoryListsOnlyKnownRuns(t *testing.T) {
	root := t.TempDir()
	mkdir(t, filepath.Join(root, "E"))
	mkdir(t, filepath.Join(root, "A"))
	mkdir(t, filepath.Join(root, "B"))
	write(t, filepath.Join(root, "C"), "not a directory")
	target := t.TempDir()
	if err := os.Symlink(target, filepath.Join(root, "D")); err != nil {
		t.Fatalf("linking D: %v", err)
	}
	known := map[string]bool{"A": true, "C": true, "D": true, "E": true}

	got, err := scratchInventory(root, known)
	if err != nil {
		t.Fatalf("scratchInventory: %v", err)
	}
	// B may belong to another backend sharing the path; C and D are not
	// directories this backend created, and a link would lead removal elsewhere.
	// The order is fixed so that the inventory reads the same every hour.
	if want := []string{"A", "E"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("inventory = %v, want %v", got, want)
	}
}

// TestInventoryOfMissingRootIsEmpty pins that a backend which never created a
// scratch directory has nothing to report, rather than an error every hour.
func TestInventoryOfMissingRootIsEmpty(t *testing.T) {
	got, err := scratchInventory(filepath.Join(t.TempDir(), "missing"), map[string]bool{"A": true})
	if err != nil || got != nil {
		t.Fatalf("inventory = %v, %v; want nil, nil", got, err)
	}
}

// TestReadOnlyScratchIsRemoved pins the Go module cache case: its files and
// directories are read-only, and a plain os.RemoveAll left them for ever.
func TestReadOnlyScratchIsRemoved(t *testing.T) {
	scratch := t.TempDir()
	writableAgain(t, scratch)
	run := filepath.Join(scratch, "run")
	module := filepath.Join(run, "gomodcache", "mod@v1")
	mkdir(t, module)
	write(t, filepath.Join(module, "file.go"), "package mod\n")
	if err := os.Chmod(filepath.Join(module, "file.go"), 0o444); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{module, filepath.Dir(module), run} {
		if err := os.Chmod(dir, 0o555); err != nil {
			t.Fatal(err)
		}
	}

	freed, err := removeScratch(run, discardLogger())
	if err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	if freed <= 0 {
		t.Fatalf("freed = %d, want the size of file.go", freed)
	}
}

// gitRepository builds a repository with one commit. Every git command of the
// test runs without the user's configuration, which may sign commits.
func gitRepository(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is required for the worktree tests")
	}
	for key, value := range map[string]string{
		"GIT_CONFIG_GLOBAL":   os.DevNull,
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_AUTHOR_NAME":     "threavia",
		"GIT_AUTHOR_EMAIL":    "threavia@example.invalid",
		"GIT_COMMITTER_NAME":  "threavia",
		"GIT_COMMITTER_EMAIL": "threavia@example.invalid",
	} {
		t.Setenv(key, value)
	}

	repo := t.TempDir()
	mustGit(t, "-C", repo, "init", "--initial-branch", "main")
	write(t, filepath.Join(repo, "README.md"), "one\n")
	mustGit(t, "-C", repo, "add", ".")
	mustGit(t, "-C", repo, "commit", "-m", "initial")
	return repo
}

func runGit(args ...string) error {
	if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("git %v: %w: %s", args, err, out)
	}
	return nil
}

func mustGit(t *testing.T, args ...string) {
	t.Helper()
	if err := runGit(args...); err != nil {
		t.Fatal(err)
	}
}

// worktreeRun puts a worktree of repo on branch topic at worktree, a path
// inside a Run's scratch, the way an agent does, and returns the Run's
// directory.
func worktreeRun(t *testing.T, repo, worktree string) string {
	t.Helper()
	run := filepath.Join(t.TempDir(), "run")
	mkdir(t, run)
	mustGit(t, "-C", repo, "worktree", "add", filepath.Join(run, worktree), "-b", "topic")
	return run
}

func requireGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("%s still exists (lstat: %v)", path, err)
	}
}

// requireBranchFree checks that topic can be checked out again, which git
// refuses while the clone still lists the removed worktree.
func requireBranchFree(t *testing.T, repo string) {
	t.Helper()
	elsewhere := filepath.Join(t.TempDir(), "again")
	if err := runGit("-C", repo, "worktree", "add", elsewhere, "topic"); err != nil {
		t.Fatalf("the branch is still held by the removed worktree: %v", err)
	}
}

// TestRemovedWorktreeFreesItsBranch pins the removal of the worktree's entry:
// without it the clone still lists the deleted worktree, and git refuses to
// check its branch out again.
func TestRemovedWorktreeFreesItsBranch(t *testing.T) {
	repo := gitRepository(t)
	run := worktreeRun(t, repo, "wt")

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	requireBranchFree(t, repo)
}

// TestNestedWorktreeFreesItsBranch covers worktrees an agent groups one level
// down, such as run/pr/wt.
func TestNestedWorktreeFreesItsBranch(t *testing.T) {
	repo := gitRepository(t)
	run := worktreeRun(t, repo, filepath.Join("pr", "wt"))

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	requireBranchFree(t, repo)
}

// TestRelativeWorktreeFreesItsBranch covers git 2.48's
// worktree.useRelativePaths, where the .git file points to its entry with a
// path relative to the worktree, and the entry back to the .git file with a
// path relative to the entry. The Run is reached through a link that skips a
// level, as a linked home or scratch path would: the ".." of those paths climb
// the physical directories.
func TestRelativeWorktreeFreesItsBranch(t *testing.T) {
	repo := gitRepository(t)
	base := t.TempDir()
	physical := filepath.Join(base, "a", "b")
	mkdir(t, physical)
	if err := os.Symlink(physical, filepath.Join(base, "alias")); err != nil {
		t.Fatalf("linking: %v", err)
	}
	run := filepath.Join(base, "alias", "run")
	mkdir(t, run)
	mustGit(t, "-C", repo, "worktree", "add", filepath.Join(run, "wt"), "-b", "topic")
	worktree, err := filepath.EvalSymlinks(filepath.Join(run, "wt"))
	if err != nil {
		t.Fatal(err)
	}
	clone, err := filepath.EvalSymlinks(filepath.Join(repo, ".git"))
	if err != nil {
		t.Fatal(err)
	}
	relative, err := filepath.Rel(worktree, filepath.Join(clone, "worktrees", "wt"))
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(worktree, ".git"), "gitdir: "+relative+"\n")
	entry := filepath.Join(clone, "worktrees", "wt")
	back, err := filepath.Rel(entry, filepath.Join(worktree, ".git"))
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(entry, "gitdir"), back+"\n")

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	requireBranchFree(t, repo)
}

// TestMissingCloneDoesNotBlockRemoval pins that the clone a worktree came from
// may be gone: the scratch must still go.
func TestMissingCloneDoesNotBlockRemoval(t *testing.T) {
	repo := gitRepository(t)
	run := worktreeRun(t, repo, "wt")
	if err := os.RemoveAll(repo); err != nil {
		t.Fatalf("removing the clone: %v", err)
	}

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
}

// TestUnremovableWorktreeEntryOnlyWarns pins that the clone cannot hold the
// Run back: an entry that cannot be removed is reported, and the scratch is
// gone all the same.
func TestUnremovableWorktreeEntryOnlyWarns(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root removes entries from a read-only directory")
	}
	repo := gitRepository(t)
	run := worktreeRun(t, repo, "wt")
	writableAgain(t, repo)
	if err := os.Chmod(filepath.Join(repo, ".git", "worktrees"), 0o555); err != nil {
		t.Fatal(err)
	}

	var log bytes.Buffer
	if _, err := removeScratch(run, slog.New(slog.NewTextHandler(&log, nil))); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	if !strings.Contains(log.String(), "cannot prune worktrees") {
		t.Fatalf("the entry left behind was not reported: %q", log.String())
	}
}

// TestUnrelatedMissingWorktreeKeepsItsEntry pins that only the Run's own entry
// goes. Another worktree of the same clone may be missing for a while, on a
// disk not mounted yet or in a pod's /tmp: git worktree prune would drop its
// entry, and its index and HEAD with it.
func TestUnrelatedMissingWorktreeKeepsItsEntry(t *testing.T) {
	repo := gitRepository(t)
	run := worktreeRun(t, repo, "wt")
	other := filepath.Join(t.TempDir(), "other")
	mustGit(t, "-C", repo, "worktree", "add", other, "-b", "elsewhere")
	away := other + ".away"
	if err := os.Rename(other, away); err != nil {
		t.Fatal(err)
	}

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	requireBranchFree(t, repo)

	if err := os.Rename(away, other); err != nil {
		t.Fatal(err)
	}
	if err := runGit("-C", other, "status", "--short"); err != nil {
		t.Fatalf("the unrelated worktree lost its entry: %v", err)
	}
}

// TestCopiedWorktreeLeavesTheOriginalAlone pins the check on the entry: a
// worktree copied into the Run keeps a .git file naming the entry of the
// original, which must survive the removal of the copy.
func TestCopiedWorktreeLeavesTheOriginalAlone(t *testing.T) {
	repo := gitRepository(t)
	original := filepath.Join(t.TempDir(), "original")
	mustGit(t, "-C", repo, "worktree", "add", original, "-b", "topic")
	run := filepath.Join(t.TempDir(), "run")
	mkdir(t, filepath.Join(run, "copy"))
	gitFile, err := os.ReadFile(filepath.Join(original, ".git"))
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(run, "copy", ".git"), string(gitFile))

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	if err := runGit("-C", original, "status", "--short"); err != nil {
		t.Fatalf("the original worktree lost its entry: %v", err)
	}
}

// TestCloneInsideTheRunIsNotPruned pins that a clone removed with the Run gives
// no warning: its entries went with it.
func TestCloneInsideTheRunIsNotPruned(t *testing.T) {
	repo := gitRepository(t)
	run := filepath.Join(t.TempDir(), "run")
	inner := filepath.Join(run, "clone")
	mustGit(t, "clone", "--quiet", repo, inner)
	mustGit(t, "-C", inner, "worktree", "add", filepath.Join(run, "wt"), "-b", "topic")

	var log bytes.Buffer
	if _, err := removeScratch(run, slog.New(slog.NewTextHandler(&log, nil))); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
	if strings.Contains(log.String(), "cannot prune worktrees") {
		t.Fatalf("a clone removed with the Run was pruned: %q", log.String())
	}
}

// TestSymlinkTargetSurvives pins that removal stays inside the Run: a link to a
// clone elsewhere must neither delete nor loosen what it points to.
func TestSymlinkTargetSurvives(t *testing.T) {
	base := t.TempDir()
	writableAgain(t, base)
	outside := filepath.Join(base, "outside")
	mkdir(t, outside)
	write(t, filepath.Join(outside, "keep.txt"), "keep\n")
	if err := os.Chmod(outside, 0o555); err != nil {
		t.Fatal(err)
	}
	run := filepath.Join(base, "run")
	mkdir(t, run)
	if err := os.Symlink(outside, filepath.Join(run, "link")); err != nil {
		t.Fatalf("linking: %v", err)
	}

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
		t.Fatalf("the link target lost keep.txt: %v", err)
	}
	info, err := os.Stat(outside)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o555 {
		t.Fatalf("outside permissions = %o, want 555", perm)
	}
}

// TestLinkedRunIsLeftAlone pins that a Run directory replaced by a link is
// refused outright. With a trailing slash, the walk would otherwise start in
// the link's target and loosen its permissions.
func TestLinkedRunIsLeftAlone(t *testing.T) {
	for name, suffix := range map[string]string{"plain": "", "trailing slash": "/"} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			writableAgain(t, base)
			outside := filepath.Join(base, "outside")
			mkdir(t, outside)
			write(t, filepath.Join(outside, "keep.txt"), "keep\n")
			if err := os.Chmod(outside, 0o555); err != nil {
				t.Fatal(err)
			}
			run := filepath.Join(base, "run")
			if err := os.Symlink(outside, run); err != nil {
				t.Fatalf("linking: %v", err)
			}

			if _, err := removeScratch(run+suffix, discardLogger()); err == nil {
				t.Fatal("removeScratch accepted a link")
			}
			if info, err := os.Lstat(run); err != nil || info.Mode()&fs.ModeSymlink == 0 {
				t.Fatalf("the link itself was touched (lstat: %v)", err)
			}
			if _, err := os.Stat(filepath.Join(outside, "keep.txt")); err != nil {
				t.Fatalf("the link target lost keep.txt: %v", err)
			}
			info, err := os.Stat(outside)
			if err != nil {
				t.Fatal(err)
			}
			if perm := info.Mode().Perm(); perm != 0o555 {
				t.Fatalf("outside permissions = %o, want 555", perm)
			}
		})
	}
}

// standInMount makes sameDevice see the directory named mounted as the root of
// another filesystem, for the length of the test: mounting one takes
// privileges a test does not have.
func standInMount(t *testing.T, mounted string) {
	t.Helper()
	real := sameDevice
	t.Cleanup(func() { sameDevice = real })
	sameDevice = func(a, b fs.FileInfo) bool {
		return (a.Name() == mounted) == (b.Name() == mounted)
	}
}

// TestMountedRunIsLeftAlone pins that a Run directory which is itself a mount
// point is refused: removing it would empty the filesystem mounted there.
func TestMountedRunIsLeftAlone(t *testing.T) {
	run := filepath.Join(t.TempDir(), "run")
	mkdir(t, run)
	write(t, filepath.Join(run, "file"), "mounted\n")
	standInMount(t, "run")

	if _, err := removeScratch(run, discardLogger()); err == nil || !strings.Contains(err.Error(), "another filesystem") {
		t.Fatalf("removeScratch = %v, want a refusal", err)
	}
	if _, err := os.Stat(filepath.Join(run, "file")); err != nil {
		t.Fatalf("the mounted filesystem was emptied: %v", err)
	}
}

// TestScratchRootLinkedToAnotherDisk pins that a scratch root which is a link
// to another filesystem, a larger disk say, still has its Runs removed: they
// are on that disk, like the directory the link leads to.
func TestScratchRootLinkedToAnotherDisk(t *testing.T) {
	other, err := os.MkdirTemp("/dev/shm", "threavia-scratch-")
	if err != nil {
		t.Skip("no /dev/shm to stand for another disk")
	}
	t.Cleanup(func() { _ = os.RemoveAll(other) })
	base := t.TempDir()
	if here, there := mustStat(t, base), mustStat(t, other); sameDevice(here, there) {
		t.Skip("/dev/shm is on the same filesystem as the test directory")
	}
	root := filepath.Join(base, "scratch")
	if err := os.Symlink(other, root); err != nil {
		t.Fatal(err)
	}
	run := filepath.Join(root, "run")
	mkdir(t, run)
	write(t, filepath.Join(run, "file"), "run\n")

	if _, err := removeScratch(run, discardLogger()); err != nil {
		t.Fatalf("removeScratch: %v", err)
	}
	requireGone(t, run)
}

func mustStat(t *testing.T, path string) fs.FileInfo {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

// TestMountInsideTheRunIsLeftAlone pins the same refusal for a mount point
// anywhere in the Run, before anything is removed.
func TestMountInsideTheRunIsLeftAlone(t *testing.T) {
	run := filepath.Join(t.TempDir(), "run")
	mkdir(t, filepath.Join(run, "mnt"))
	write(t, filepath.Join(run, "file"), "run\n")
	write(t, filepath.Join(run, "mnt", "file"), "mounted\n")
	standInMount(t, "mnt")

	if _, err := removeScratch(run, discardLogger()); err == nil || !strings.Contains(err.Error(), "another filesystem") {
		t.Fatalf("removeScratch = %v, want a refusal", err)
	}
	for _, path := range []string{filepath.Join(run, "file"), filepath.Join(run, "mnt", "file")} {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("%s was removed: %v", path, err)
		}
	}
}
