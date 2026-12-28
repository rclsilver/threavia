package updates

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"
)

// providerPackages names the npm package each provider's CLI is published as.
// A provider absent here, such as a model server, is not compared.
var providerPackages = map[string]string{
	"claude": "@anthropic-ai/claude-code",
	"codex":  "@openai/codex",
}

// ProviderStatus places the CLI a backend drives against its latest version.
type ProviderStatus struct {
	// Name is the provider, such as claude.
	Name    string `json:"name"`
	Version string `json:"version"`
	// Latest is the version published under npm's latest tag; absent until
	// the registry has answered, or when the check is disabled.
	Latest string `json:"latest,omitempty"`
	Status Status `json:"status"`
}

type packageRelease struct {
	version   string
	checkedAt time.Time
	failed    bool
}

// Provider places a provider CLI's version against the latest one published.
// It returns false for a provider that is not a known CLI, or a backend that
// did not report a version.
func (c *Checker) Provider(ctx context.Context, provider, version string) (ProviderStatus, bool) {
	name, known := providerPackages[provider]
	if !known || version == "" {
		return ProviderStatus{}, false
	}
	status := ProviderStatus{Name: provider, Version: version, Status: Unknown}
	if !c.options.Enabled {
		return status, true
	}
	if latest := c.latestPackage(ctx, name); latest != "" {
		status.Latest = latest
		status.Status = compareProviderVersions(version, latest)
	}
	return status, true
}

// latestPackage asks the npm registry for a package's latest version, at most
// once per interval, and a tenth of it after a failure, as for releases.
func (c *Checker) latestPackage(ctx context.Context, name string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	known := c.packages[name]
	retry := c.options.Interval
	if known.failed {
		retry /= 10
	}
	if !known.checkedAt.IsZero() && time.Since(known.checkedAt) < retry {
		return known.version
	}
	latest, err := c.fetchPackage(ctx, name)
	known.checkedAt, known.failed = time.Now(), err != nil
	if err == nil {
		known.version = latest
	}
	c.packages[name] = known
	return known.version
}

func (c *Checker) fetchPackage(ctx context.Context, name string) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.options.RegistryURL+"/"+url.PathEscape(name)+"/latest", nil)
	if err != nil {
		return "", err
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "threavia-core/"+c.core)
	response, err := c.options.Client.Do(request)
	if err != nil {
		return "", fmt.Errorf("cannot reach the npm registry: %w", err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return "", fmt.Errorf("the npm registry answered %s", response.Status)
	}
	var latest struct {
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&latest); err != nil {
		return "", err
	}
	if providerVersion.FindStringSubmatch(latest.Version) == nil {
		return "", fmt.Errorf("the latest %s, %q, has no version number", name, latest.Version)
	}
	return latest.Version, nil
}

var providerVersion = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$`)

// compareProviderVersions places a CLI's version against the latest one. A
// pre-release is older than its release, which is all that matters here: the
// latest tag is a release.
func compareProviderVersions(version, latest string) Status {
	a, b := providerVersion.FindStringSubmatch(version), providerVersion.FindStringSubmatch(latest)
	if a == nil || b == nil {
		return Unknown
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(a[i])
		y, _ := strconv.Atoi(b[i])
		if x != y {
			if x < y {
				return Outdated
			}
			return Newer
		}
	}
	switch {
	case a[4] == b[4]:
		return Current
	case a[4] != "" && b[4] == "":
		return Outdated
	case a[4] == "" && b[4] != "":
		return Newer
	default:
		// Two pre-releases of the same version: npm orders them, not this.
		return Unknown
	}
}
