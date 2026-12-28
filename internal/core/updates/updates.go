// Package updates tells which parts of an installation lag behind: Core
// behind the latest release, a backend behind the Core it talks to, and the
// CLI a backend drives behind the latest one published on npm.
//
// Core is compared with the latest GitHub release of its repository. A
// backend is compared with Core, because that is what breaks in practice: a
// feature Core and the clients offer that an older backend does not announce.
// A release build reports its version, X.Y.Z; a build from a commit, such as
// the Nix one, reports its short revision, which GitHub's compare API places
// before, at or after Core's release tag.
//
// Nothing is asked of GitHub until a client asks, and each answer is kept:
// the latest release for an interval, the place of a revision for good.
package updates

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Status says where a component stands against its reference.
type Status string

const (
	// Current is the reference version, or a build of the same commit.
	Current Status = "CURRENT"
	// Outdated is older than its reference: it should be updated.
	Outdated Status = "OUTDATED"
	// Newer is ahead of its reference, such as a build from master.
	Newer Status = "NEWER"
	// Unknown cannot be placed: a development build, a revision GitHub does
	// not know, or GitHub out of reach.
	Unknown Status = "UNKNOWN"
)

// Release is the latest published release.
type Release struct {
	Version     string    `json:"version"`
	URL         string    `json:"url,omitempty"`
	PublishedAt time.Time `json:"publishedAt,omitzero"`
}

// Options configure a Checker.
type Options struct {
	Enabled bool
	// Repository is owner/name on GitHub.
	Repository string
	APIURL     string
	// RegistryURL is the npm registry, asked for the latest version of the
	// CLIs backends drive.
	RegistryURL string
	Interval    time.Duration
	Client      *http.Client
}

// Checker answers the questions of this package, caching GitHub's answers.
type Checker struct {
	options Options
	core    string

	mu        sync.Mutex
	latest    *Release
	checkedAt time.Time
	lastError string
	// placed holds the status of a revision against a tag, keyed by both:
	// where a commit sits relative to a tag never changes.
	placed map[string]Status
	// packages holds the latest version of each provider CLI's npm package.
	packages map[string]packageRelease
}

// New returns a Checker for a Core of the given version.
func New(coreVersion string, options Options) *Checker {
	if options.Client == nil {
		options.Client = &http.Client{Timeout: 10 * time.Second}
	}
	if options.Interval <= 0 {
		options.Interval = 6 * time.Hour
	}
	options.APIURL = strings.TrimRight(options.APIURL, "/")
	if options.RegistryURL == "" {
		options.RegistryURL = "https://registry.npmjs.org"
	}
	options.RegistryURL = strings.TrimRight(options.RegistryURL, "/")
	return &Checker{options: options, core: coreVersion, placed: map[string]Status{}, packages: map[string]packageRelease{}}
}

// CoreStatus is Core's place against the latest release.
type CoreStatus struct {
	Version string   `json:"version"`
	Latest  *Release `json:"latest,omitempty"`
	Status  Status   `json:"status"`
	// CheckedAt is when GitHub last answered; absent until it has.
	CheckedAt time.Time `json:"checkedAt,omitzero"`
	Error     string    `json:"error,omitempty"`
}

// Enabled reports whether GitHub may be asked at all.
func (c *Checker) Enabled() bool { return c.options.Enabled && c.options.Repository != "" }

// Core places Core against the latest release, asking GitHub when the last
// answer is older than the interval. A failed request is not repeated for a
// tenth of the interval, so a client asking often cannot hammer GitHub.
func (c *Checker) Core(ctx context.Context) CoreStatus {
	status := CoreStatus{Version: c.core, Status: Unknown}
	if !c.Enabled() {
		return status
	}
	latest, checkedAt, problem := c.latestRelease(ctx)
	status.Latest, status.CheckedAt, status.Error = latest, checkedAt, problem
	if latest != nil {
		status.Status = compareVersions(c.core, latest.Version)
	}
	return status
}

func (c *Checker) latestRelease(ctx context.Context) (*Release, time.Time, string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	retry := c.options.Interval
	if c.lastError != "" {
		retry /= 10
	}
	if c.checkedAt.IsZero() || time.Since(c.checkedAt) >= retry {
		var release struct {
			TagName     string    `json:"tag_name"`
			HTMLURL     string    `json:"html_url"`
			PublishedAt time.Time `json:"published_at"`
		}
		if err := c.get(ctx, "/repos/"+c.options.Repository+"/releases/latest", &release); err != nil {
			c.lastError = err.Error()
		} else if version, ok := releaseVersion(release.TagName); !ok {
			c.lastError = fmt.Sprintf("the latest release %q has no version number", release.TagName)
		} else {
			c.latest = &Release{Version: version, URL: release.HTMLURL, PublishedAt: release.PublishedAt}
			c.lastError = ""
		}
		c.checkedAt = time.Now()
	}
	return c.latest, c.checkedAt, c.lastError
}

// Backend places a backend's version against Core's. When Core is not a
// release build itself, the latest release stands in for it.
func (c *Checker) Backend(ctx context.Context, version string) (Status, string) {
	reference := c.core
	if _, ok := releaseVersion(reference); !ok {
		if latest := c.Core(ctx).Latest; latest != nil {
			reference = latest.Version
		} else {
			return Unknown, ""
		}
	}
	if _, ok := releaseVersion(version); ok {
		return compareVersions(version, reference), reference
	}
	if !revision.MatchString(version) || !c.Enabled() {
		return Unknown, reference
	}
	return c.placeRevision(ctx, version, "v"+reference), reference
}

func (c *Checker) placeRevision(ctx context.Context, sha, tag string) Status {
	key := sha + "..." + tag
	c.mu.Lock()
	if status, ok := c.placed[key]; ok {
		c.mu.Unlock()
		return status
	}
	c.mu.Unlock()

	var comparison struct {
		Status string `json:"status"`
	}
	err := c.get(ctx, "/repos/"+c.options.Repository+"/compare/"+url.PathEscape(sha)+"..."+url.PathEscape(tag), &comparison)
	if err != nil && !errors.Is(err, errNotFound) {
		// Not kept: GitHub may answer next time.
		return Unknown
	}
	// A revision GitHub does not know is kept as unknown, so a local build
	// is not asked about again with every request.
	// GitHub reads it from the tag's side: "ahead" means the tag has commits
	// the revision lacks.
	status := Unknown
	switch comparison.Status {
	case "identical":
		status = Current
	case "ahead":
		status = Outdated
	case "behind":
		status = Newer
	case "diverged":
		// A branch that left before the release and never met it again
		// lacks some of it, which is what matters here.
		status = Outdated
	}
	c.mu.Lock()
	c.placed[key] = status
	c.mu.Unlock()
	return status
}

var errNotFound = errors.New("not found on GitHub")

func (c *Checker) get(ctx context.Context, path string, out any) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.options.APIURL+path, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Accept", "application/vnd.github+json")
	request.Header.Set("User-Agent", "threavia-core/"+c.core)
	response, err := c.options.Client.Do(request)
	if err != nil {
		return fmt.Errorf("cannot reach GitHub: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	switch {
	case response.StatusCode == http.StatusNotFound:
		return errNotFound
	case response.StatusCode != http.StatusOK:
		return fmt.Errorf("GitHub answered %s", response.Status)
	}
	return json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(out)
}

var (
	semver   = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)$`)
	revision = regexp.MustCompile(`^[0-9a-f]{7,40}$`)
)

// releaseVersion returns X.Y.Z for a release version or tag, without its v.
func releaseVersion(version string) (string, bool) {
	if !semver.MatchString(version) {
		return "", false
	}
	return strings.TrimPrefix(version, "v"), true
}

// compareVersions places version against reference; both are X.Y.Z.
func compareVersions(version, reference string) Status {
	a, b := semver.FindStringSubmatch(version), semver.FindStringSubmatch(reference)
	if a == nil || b == nil {
		return Unknown
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(a[i])
		y, _ := strconv.Atoi(b[i])
		if x < y {
			return Outdated
		}
		if x > y {
			return Newer
		}
	}
	return Current
}
