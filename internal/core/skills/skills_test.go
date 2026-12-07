package skills

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	backendskills "github.com/rclsilver/threavia/internal/backends/shared/skills"
	"github.com/rclsilver/threavia/internal/core/domain"
)

const manifest = `---
name: deploy-helm
description: How this project deploys its Helm charts.
---

Always run the chart tests before packaging.
`

func writeSkill(t *testing.T, directory string) {
	t.Helper()

	if err := os.MkdirAll(filepath.Join(directory, "scripts"), 0o755); err != nil {
		t.Fatalf("creating the skill directory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(directory, Manifest), []byte(manifest), 0o644); err != nil {
		t.Fatalf("writing the manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(directory, "scripts", "check.sh"), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("writing a skill asset: %v", err)
	}
}

// entries reads back the paths a packed bundle carries.
func entries(t *testing.T, bundle Bundle) map[string]string {
	t.Helper()

	gz, err := gzip.NewReader(bytes.NewReader(bundle.Content))
	if err != nil {
		t.Fatalf("reading the bundle: %v", err)
	}
	defer func() { _ = gz.Close() }()

	found := make(map[string]string)
	reader := tar.NewReader(gz)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return found
		}
		if err != nil {
			t.Fatalf("reading the bundle: %v", err)
		}
		content, err := io.ReadAll(reader)
		if err != nil {
			t.Fatalf("reading %s: %v", header.Name, err)
		}
		found[header.Name] = string(content)
	}
}

func TestAcquireFromAnUploadedTarGz(t *testing.T) {
	t.Parallel()

	source := t.TempDir()
	writeSkill(t, source)

	archive := tarGz(t, source, "skill/")
	bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "skill.tar.gz"}, bytes.NewReader(archive))
	if err != nil {
		t.Fatalf("acquiring the skill: %v", err)
	}

	if bundle.Name != "deploy-helm" {
		t.Fatalf("name = %q, want the one the manifest declares", bundle.Name)
	}
	if !strings.Contains(bundle.Description, "Helm charts") {
		t.Fatalf("description = %q, want the one the manifest declares", bundle.Description)
	}
	// Nothing upstream identifies an upload, so the content does.
	if bundle.InstalledRevision != bundle.SHA256 {
		t.Fatalf("installed revision = %q, want the bundle checksum", bundle.InstalledRevision)
	}

	files := entries(t, bundle)
	if _, ok := files[Manifest]; !ok {
		t.Fatalf("bundle = %v, want the manifest at its root", files)
	}
	if _, ok := files["scripts/check.sh"]; !ok {
		t.Fatalf("bundle = %v, want the skill assets", files)
	}
}

func TestAcquireFromAnUploadedZip(t *testing.T) {
	t.Parallel()

	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	add := func(name, content string) {
		t.Helper()
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatalf("building the zip: %v", err)
		}
		if _, err := entry.Write([]byte(content)); err != nil {
			t.Fatalf("building the zip: %v", err)
		}
	}
	add("skill/"+Manifest, manifest)
	add("skill/reference.md", "details\n")
	if err := writer.Close(); err != nil {
		t.Fatalf("closing the zip: %v", err)
	}

	bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "skill.zip"}, bytes.NewReader(archive.Bytes()))
	if err != nil {
		t.Fatalf("acquiring the skill: %v", err)
	}
	if _, ok := entries(t, bundle)["reference.md"]; !ok {
		t.Fatal("the single wrapping directory must be unwrapped")
	}
}

// TestPackIsDeterministic pins what the checksum is for: the same content gives
// the same bundle, so a backend can tell a cached copy from a stale one.
func TestPackIsDeterministic(t *testing.T) {
	t.Parallel()

	source := t.TempDir()
	writeSkill(t, source)
	archive := tarGz(t, source, "skill/")

	acquirer := NewAcquirer(DefaultLimits())
	first, err := acquirer.Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "a.tar.gz"}, bytes.NewReader(archive))
	if err != nil {
		t.Fatalf("first acquisition: %v", err)
	}
	second, err := acquirer.Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "a.tar.gz"}, bytes.NewReader(archive))
	if err != nil {
		t.Fatalf("second acquisition: %v", err)
	}
	if first.SHA256 != second.SHA256 {
		t.Fatalf("checksums differ for the same content: %s and %s", first.SHA256, second.SHA256)
	}
}

// TestFilesReadsTheBundleBack pins what a person is shown of an installed
// Skill: every file, the text of the readable ones, and nothing of the rest.
func TestFilesReadsTheBundleBack(t *testing.T) {
	t.Parallel()

	source := t.TempDir()
	writeSkill(t, source)
	if err := os.WriteFile(filepath.Join(source, "logo.bin"), []byte{0x89, 0x50, 0x00, 0xff}, 0o644); err != nil {
		t.Fatalf("writing a binary asset: %v", err)
	}
	bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "a.tar.gz"},
		bytes.NewReader(tarGz(t, source, "skill/")))
	if err != nil {
		t.Fatalf("acquiring: %v", err)
	}

	files, err := Files(bytes.NewReader(bundle.Content), 1<<20)
	if err != nil {
		t.Fatalf("reading the files back: %v", err)
	}
	byPath := make(map[string]File)
	for _, file := range files {
		byPath[file.Path] = file
	}
	if len(byPath) != 3 {
		t.Fatalf("got %d files, want SKILL.md, scripts/check.sh and logo.bin: %+v", len(byPath), files)
	}
	if got := byPath[Manifest].Text; got == nil || *got != manifest {
		t.Fatalf("the manifest must come back as written, got %v", got)
	}
	if byPath["scripts/check.sh"].Text == nil {
		t.Fatal("a script is text and must be shown")
	}
	if byPath["logo.bin"].Text != nil || byPath["logo.bin"].Size != 4 {
		t.Fatalf("a binary file is listed with its size and no text, got %+v", byPath["logo.bin"])
	}

	// Past the limit, a text file is listed but not shown.
	small, err := Files(bytes.NewReader(bundle.Content), 8)
	if err != nil {
		t.Fatalf("reading with a small limit: %v", err)
	}
	for _, file := range small {
		if file.Path == Manifest && file.Text != nil {
			t.Fatal("a file over the limit must carry no text")
		}
	}
}

// TestAcquireRefusesAnArchiveThatEscapesItsRoot pins that a third-party archive
// cannot write outside the directory it is unpacked into.
func TestAcquireRefusesAnArchiveThatEscapesItsRoot(t *testing.T) {
	t.Parallel()

	var packed bytes.Buffer
	gz := gzip.NewWriter(&packed)
	writer := tar.NewWriter(gz)
	content := []byte("owned\n")
	if err := writer.WriteHeader(&tar.Header{
		Name: "../../escaped.txt", Mode: 0o644, Size: int64(len(content)), Typeflag: tar.TypeReg,
	}); err != nil {
		t.Fatalf("building the archive: %v", err)
	}
	if _, err := writer.Write(content); err != nil {
		t.Fatalf("building the archive: %v", err)
	}
	_ = writer.Close()
	_ = gz.Close()

	_, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "evil.tar.gz"}, bytes.NewReader(packed.Bytes()))
	if !errors.Is(err, ErrInvalidSkill) {
		t.Fatalf("got %v, want ErrInvalidSkill", err)
	}
}

// TestAcquireRefusesSomethingThatIsNotASkill pins that Core checks the shape
// before it stores anything.
func TestAcquireRefusesSomethingThatIsNotASkill(t *testing.T) {
	t.Parallel()

	source := t.TempDir()
	if err := os.WriteFile(filepath.Join(source, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("writing the file: %v", err)
	}

	_, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "a.tar.gz"},
		bytes.NewReader(tarGz(t, source, "")))
	if !errors.Is(err, ErrInvalidSkill) {
		t.Fatalf("got %v, want ErrInvalidSkill", err)
	}
}

func TestAcquireFromGit(t *testing.T) {
	t.Parallel()

	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is required for the git acquisition test")
	}

	repository := t.TempDir()
	writeSkill(t, repository)
	run := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repository
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=threavia", "GIT_AUTHOR_EMAIL=threavia@example.invalid",
			"GIT_COMMITTER_NAME=threavia", "GIT_COMMITTER_EMAIL=threavia@example.invalid")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	run("init", "--initial-branch", "main")
	run("add", ".")
	run("commit", "-m", "the skill")

	limits := DefaultLimits()
	// The fixture repository is on disk, which production refuses by default.
	limits.AllowLocalSources = true

	bundle, err := NewAcquirer(limits).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceGit, URL: "file://" + repository}, nil)
	if err != nil {
		t.Fatalf("acquiring from git: %v", err)
	}

	// A commit, not a checksum: a repository identifies its own revision.
	if len(bundle.InstalledRevision) != 40 {
		t.Fatalf("installed revision = %q, want the commit", bundle.InstalledRevision)
	}
	files := entries(t, bundle)
	if _, ok := files[Manifest]; !ok {
		t.Fatalf("bundle = %v, want the manifest", files)
	}
	for name := range files {
		if strings.HasPrefix(name, ".git/") {
			t.Fatalf("bundle carries repository metadata: %s", name)
		}
	}
	// git records a script as 100755: the bundle keeps it runnable.
	if got := modes(t, bundle); got["scripts/check.sh"] != 0o755 || got[Manifest] != 0o644 {
		t.Fatalf("scripts/check.sh packed as %o and %s as %o, want 755 and 644",
			got["scripts/check.sh"], Manifest, got[Manifest])
	}

	// A raw commit takes the checkout path, which must still read it as a
	// revision and not as a path.
	pinned, err := NewAcquirer(limits).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceGit, URL: "file://" + repository, Revision: bundle.InstalledRevision}, nil)
	if err != nil || pinned.InstalledRevision != bundle.InstalledRevision {
		t.Fatalf("acquiring a commit: %v, revision %q", err, pinned.InstalledRevision)
	}

	// A revision is a person's input on git's command line: one that reads as
	// an option is refused before git sees it.
	_, err = NewAcquirer(limits).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceGit, URL: "file://" + repository, Revision: "--orphan=x"}, nil)
	if !errors.Is(err, ErrInvalidSkill) || !strings.Contains(fmt.Sprint(err), "dash") {
		t.Fatalf("a revision starting with a dash: got %v, want it refused as one", err)
	}
}

// tarGz packs a directory, optionally under a wrapping prefix.
func tarGz(t *testing.T, directory, prefix string) []byte {
	t.Helper()

	var packed bytes.Buffer
	gz := gzip.NewWriter(&packed)
	writer := tar.NewWriter(gz)

	err := filepath.WalkDir(directory, func(current string, entry os.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		relative, err := filepath.Rel(directory, current)
		if err != nil {
			return err
		}
		content, err := os.ReadFile(current)
		if err != nil {
			return err
		}
		if err := writer.WriteHeader(&tar.Header{
			Name: prefix + filepath.ToSlash(relative), Mode: 0o644,
			Size: int64(len(content)), Typeflag: tar.TypeReg,
		}); err != nil {
			return err
		}
		_, err = writer.Write(content)
		return err
	})
	if err != nil {
		t.Fatalf("packing the fixture: %v", err)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("packing the fixture: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("packing the fixture: %v", err)
	}
	return packed.Bytes()
}

// TestLocalGitSourcesAreRefusedByDefault pins the default: a Skill source names
// a third party, and a local path would reach the filesystem Core runs on.
func TestLocalGitSourcesAreRefusedByDefault(t *testing.T) {
	t.Parallel()

	_, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceGit, URL: "file:///etc"}, nil)
	if !errors.Is(err, ErrInvalidSkill) {
		t.Fatalf("got %v, want ErrInvalidSkill", err)
	}
}

// modes reads back the tar mode of every entry of a packed bundle.
func modes(t *testing.T, bundle Bundle) map[string]int64 {
	t.Helper()

	gz, err := gzip.NewReader(bytes.NewReader(bundle.Content))
	if err != nil {
		t.Fatalf("reading the bundle: %v", err)
	}
	defer func() { _ = gz.Close() }()

	found := make(map[string]int64)
	reader := tar.NewReader(gz)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return found
		}
		if err != nil {
			t.Fatalf("reading the bundle: %v", err)
		}
		found[header.Name] = header.Mode
	}
}

// archiveFile is one entry of a test archive, with the Unix mode its source
// gave it, special bits included.
type archiveFile struct {
	name    string
	content string
	mode    int64
}

// archive packs files as a .tar.gz or a .zip, recording each mode as a tool on
// Unix does.
func archive(t *testing.T, format string, files []archiveFile) []byte {
	t.Helper()

	var packed bytes.Buffer
	if format == "zip" {
		writer := zip.NewWriter(&packed)
		for _, file := range files {
			entry, err := writer.CreateHeader(&zip.FileHeader{
				Name: file.name, Method: zip.Deflate,
				// Made on Unix, with S_IFREG and the mode in the high bits, as
				// Info-ZIP writes them.
				CreatorVersion: 3 << 8,
				ExternalAttrs:  uint32(0o100000|file.mode) << 16,
			})
			if err != nil {
				t.Fatalf("building the zip: %v", err)
			}
			if _, err := entry.Write([]byte(file.content)); err != nil {
				t.Fatalf("building the zip: %v", err)
			}
		}
		if err := writer.Close(); err != nil {
			t.Fatalf("closing the zip: %v", err)
		}
		return packed.Bytes()
	}

	gz := gzip.NewWriter(&packed)
	writer := tar.NewWriter(gz)
	for _, file := range files {
		if err := writer.WriteHeader(&tar.Header{
			Name: file.name, Mode: file.mode, Size: int64(len(file.content)), Typeflag: tar.TypeReg,
		}); err != nil {
			t.Fatalf("building the archive: %v", err)
		}
		if _, err := writer.Write([]byte(file.content)); err != nil {
			t.Fatalf("building the archive: %v", err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("closing the archive: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("closing the archive: %v", err)
	}
	return packed.Bytes()
}

// forgejoManifest is the front matter of the forgejo Skill installed on
// 2026-12-07, whose description Core recorded as ">-". Only its internal host
// and file names are replaced: the shape is the point, a folded block over
// sixteen lines with colons inside it, then a nested metadata map.
const forgejoManifest = `---
name: forgejo
description: >-
  Forgejo (forgejo.example.invalid) assistant. Migrates a repository from
  Bitbucket (bitbucket.example.invalid) to Forgejo: imports it through the Forgejo API
  (code, branches, tags, pull requests), registers it in its CDS project,
  rewrites the files that reference Bitbucket (clone and web URLs, CDS
  references, sonar.properties, security.yml, Go settings) in a
  pull request, then guides the remaining manual changes. Also protects a
  Forgejo repository: rule of the default branch (pull requests only, signed
  commits, who can merge, required status checks and approvals) and tag rule,
  chosen with the user from the teams of the organization. Uses the bundled
  ` + "`forgejo-helper`" + ` script. Use when the user wants to migrate, move or
  transfer a repository from Bitbucket or stash to Forgejo, asks what to
  change in a repository after such a migration, or wants to protect a
  Forgejo repository, its default branch or its tags (branch protection,
  merge permissions, required checks, tag protection).
metadata:
  status: Experimental
  category: Community
---

Run ` + "`<skill-dir>/forgejo-helper`" + ` for every Forgejo call.
`

// forgejoArchive packs the forgejo Skill with the modes its archive carried:
// group-writable files, and a helper script the manifest tells the agent to run
// directly.
func forgejoArchive(t *testing.T, format string) []byte {
	t.Helper()

	return archive(t, format, []archiveFile{
		{name: "forgejo/" + Manifest, content: forgejoManifest, mode: 0o664},
		{name: "forgejo/forgejo-helper", content: "#!/usr/bin/env python3\nprint('ok')\n", mode: 0o775},
		{name: "forgejo/references/migration.md", content: "details\n", mode: 0o664},
	})
}

// TestAFoldedDescriptionIsReadAsText pins what a person sees of a Skill in the
// lists and what an agent is told it is for: the whole description, not the
// YAML indicator that introduces it.
func TestAFoldedDescriptionIsReadAsText(t *testing.T) {
	t.Parallel()

	bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
		domain.SkillSource{Type: domain.SkillSourceUpload, URL: "forgejo.tar.gz"},
		bytes.NewReader(forgejoArchive(t, "tar.gz")))
	if err != nil {
		t.Fatalf("acquiring the skill: %v", err)
	}

	if bundle.Name != "forgejo" {
		t.Fatalf("name = %q, want forgejo", bundle.Name)
	}
	if !strings.HasPrefix(bundle.Description, "Forgejo (forgejo.example.invalid) assistant. Migrates a repository from Bitbucket") ||
		!strings.HasSuffix(bundle.Description, "required checks, tag protection).") {
		t.Fatalf("description = %q, want the whole folded text", bundle.Description)
	}
	// Folded: one line, as the YAML says, whatever the manifest's wrapping.
	if strings.Contains(bundle.Description, "\n") {
		t.Fatalf("description = %q, want the lines folded into one", bundle.Description)
	}
}

// TestDescribeReadsOnlyTopLevelKeys pins that a key nested in the front matter,
// under metadata for example, cannot rename a Skill or replace its description.
func TestDescribeReadsOnlyTopLevelKeys(t *testing.T) {
	t.Parallel()

	name, description := describe([]byte(`---
name: deploy-helm
description: How this project deploys its Helm charts.
metadata:
  name: impostor
  description: A nested value.
---
`), "directory")
	if name != "deploy-helm" || description != "How this project deploys its Helm charts." {
		t.Fatalf("got %q, %q; want the top-level name and description", name, description)
	}
}

// TestDescribeFallsBackToTheDirectoryName pins what a Skill is called when its
// manifest does not say, or says it in something that is not YAML: the
// directory it came in, which is still a usable name.
func TestDescribeFallsBackToTheDirectoryName(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		label, manifest, name, description string
	}{
		{"no front matter", "# Deploy\n\nRun the chart tests.\n", "directory", ""},
		{"invalid yaml", "---\nname: [deploy\ndescription: Deploys.\n---\n", "directory", ""},
		{"empty name", "---\nname: \"\"\ndescription: Deploys.\n---\n", "directory", "Deploys."},
		{"quoted values", "---\nname: 'deploy'\ndescription: \"Deploys: the charts.\"\n---\n", "deploy", "Deploys: the charts."},
		{"windows line endings", "---\r\nname: deploy\r\ndescription: Deploys.\r\n---\r\n", "deploy", "Deploys."},
	} {
		name, description := describe([]byte(tc.manifest), "directory")
		if name != tc.name || description != tc.description {
			t.Errorf("%s: got %q, %q; want %q, %q", tc.label, name, description, tc.name, tc.description)
		}
	}
}

// TestAnArchiveKeepsOnlyTheExecutableBit pins both halves of the bundle mode:
// a script the manifest tells the agent to run stays executable, and nothing
// else of a third party's mode survives, neither setuid, setgid or sticky nor
// write access for others.
func TestAnArchiveKeepsOnlyTheExecutableBit(t *testing.T) {
	t.Parallel()

	for _, format := range []string{"tar.gz", "zip"} {
		packed := archive(t, format, []archiveFile{
			{name: Manifest, content: manifest, mode: 0o664},
			{name: "run.sh", content: "#!/bin/sh\n", mode: 0o775},
			{name: "setuid.sh", content: "#!/bin/sh\n", mode: 0o4777},
			{name: "setgid.sh", content: "#!/bin/sh\n", mode: 0o2755},
			{name: "sticky.sh", content: "#!/bin/sh\n", mode: 0o1755},
			{name: "shared.md", content: "notes\n", mode: 0o666},
		})
		bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
			domain.SkillSource{Type: domain.SkillSourceUpload, URL: "skill." + format}, bytes.NewReader(packed))
		if err != nil {
			t.Fatalf("%s: acquiring the skill: %v", format, err)
		}

		want := map[string]int64{
			Manifest: 0o644, "run.sh": 0o755, "setuid.sh": 0o755,
			"setgid.sh": 0o755, "sticky.sh": 0o755, "shared.md": 0o644,
		}
		got := modes(t, bundle)
		for name, mode := range want {
			if got[name] != mode {
				t.Errorf("%s: %s packed as %o, want %o", format, name, got[name], mode)
			}
		}
	}
}

// TestAnImportedScriptStaysExecutableOnTheBackend follows the forgejo Skill
// from its archive to the backend cache: its manifest runs forgejo-helper
// directly, which failed with "Permission denied" once both ends wrote every
// file as 0644.
func TestAnImportedScriptStaysExecutableOnTheBackend(t *testing.T) {
	t.Parallel()

	for _, format := range []string{"tar.gz", "zip"} {
		bundle, err := NewAcquirer(DefaultLimits()).Acquire(context.Background(),
			domain.SkillSource{Type: domain.SkillSourceUpload, URL: "forgejo." + format},
			bytes.NewReader(forgejoArchive(t, format)))
		if err != nil {
			t.Fatalf("%s: acquiring the skill: %v", format, err)
		}

		cached, err := backendskills.NewCache(t.TempDir()).Store("forgejo", bundle.InstalledRevision, bundle.Content)
		if err != nil {
			t.Fatalf("%s: unpacking on the backend: %v", format, err)
		}
		helper, err := os.Stat(filepath.Join(cached, "forgejo-helper"))
		if err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		if helper.Mode().Perm()&0o100 == 0 {
			t.Fatalf("%s: forgejo-helper unpacked as %v, want it executable", format, helper.Mode())
		}
		manifestInfo, err := os.Stat(filepath.Join(cached, Manifest))
		if err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		if manifestInfo.Mode().Perm()&0o111 != 0 {
			t.Fatalf("%s: %s unpacked as %v, want it not executable", format, Manifest, manifestInfo.Mode())
		}
	}
}
