// Package updatecheck reads the public GitHub Releases catalog. It does not
// download, verify, or install a package; installation needs a separate
// signature-verification step.
package updatecheck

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
	"time"
)

type Channel string

const (
	Stable  Channel = "stable"
	Staging Channel = "staging"

	releasesEndpoint = "https://api.github.com/repos/lite-works/lite-cowork/releases"
	perPage          = 100
	maxPages         = 10
	maxResponseBytes = 2 << 20
)

var (
	stableTag  = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	stagingTag = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-staging\.([1-9][0-9]*)$`)
)

type Asset struct {
	Name string `json:"name"`
}

type githubRelease struct {
	TagName    string  `json:"tag_name"`
	Draft      bool    `json:"draft"`
	Prerelease bool    `json:"prerelease"`
	Assets     []Asset `json:"assets"`
}

// Release is a release whose tag and channel have been validated. URLs are
// built from the fixed repository and the validated tag, never copied from
// an API-provided URL.
type Release struct {
	Channel           Channel `json:"channel"`
	Tag               string  `json:"tag"`
	Version           string  `json:"version"`
	InstallerName     string  `json:"installerName"`
	ChecksumName      string  `json:"checksumName"`
	InstallerURL      string  `json:"installerUrl,omitempty"`
	ChecksumURL       string  `json:"checksumUrl,omitempty"`
	AssetsAvailable   bool    `json:"assetsAvailable"`
	SignatureVerified bool    `json:"signatureVerified"`
}

// Result keeps the catalogue status readable while ensuring this source
// selector never says that a package is ready to install.
type Result struct {
	Channel         Channel  `json:"channel"`
	CurrentVersion  string   `json:"currentVersion"`
	CurrentKnown    bool     `json:"currentKnown"`
	Latest          *Release `json:"latest,omitempty"`
	UpdateAvailable bool     `json:"updateAvailable"`
	Installable     bool     `json:"installable"`
	Reason          string   `json:"reason"`
}

type version struct{ major, minor, patch, staging int }

func parseTag(channel Channel, tag string) (version, string, bool) {
	if channel == Stable {
		m := stableTag.FindStringSubmatch(tag)
		if m == nil {
			return version{}, "", false
		}
		v, ok := parseNumbers(m[1:])
		return v, fmt.Sprintf("%s.%s.%s", m[1], m[2], m[3]), ok
	}
	if channel == Staging {
		m := stagingTag.FindStringSubmatch(tag)
		if m == nil {
			return version{}, "", false
		}
		v, ok := parseNumbers(m[1:4])
		if !ok {
			return version{}, "", false
		}
		staging, err := strconv.Atoi(m[4])
		if err != nil || staging < 1 {
			return version{}, "", false
		}
		v.staging = staging
		return v, fmt.Sprintf("%s.%s.%s-staging.%s", m[1], m[2], m[3], m[4]), true
	}
	return version{}, "", false
}

func parseNumbers(parts []string) (version, bool) {
	if len(parts) != 3 {
		return version{}, false
	}
	n := [3]int{}
	for i, part := range parts {
		value, err := strconv.Atoi(part)
		if err != nil || value < 0 {
			return version{}, false
		}
		n[i] = value
	}
	return version{major: n[0], minor: n[1], patch: n[2]}, true
}

func parseCurrent(channel Channel, text string) (version, bool) {
	if channel == Stable {
		v, _, ok := parseTag(Stable, "v"+strings.TrimPrefix(text, "v"))
		return v, ok
	}
	if channel == Staging {
		v, _, ok := parseTag(Staging, "v"+strings.TrimPrefix(text, "v"))
		return v, ok
	}
	return version{}, false
}

func compare(a, b version) int {
	left := [...]int{a.major, a.minor, a.patch, a.staging}
	right := [...]int{b.major, b.minor, b.patch, b.staging}
	for i := range left {
		if left[i] < right[i] {
			return -1
		}
		if left[i] > right[i] {
			return 1
		}
	}
	return 0
}

type Client struct {
	http     *http.Client
	endpoint string
}

func NewClient() *Client {
	return &Client{
		http: &http.Client{
			Timeout: 3 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		endpoint: releasesEndpoint,
	}
}

func (c *Client) Check(ctx context.Context, channel Channel, current string) (Result, error) {
	if channel != Stable && channel != Staging {
		return Result{}, errors.New("unknown update channel")
	}
	result := Result{Channel: channel, CurrentVersion: strings.TrimSpace(current)}
	currentVersion, currentOK := parseCurrent(channel, result.CurrentVersion)
	result.CurrentKnown = currentOK

	releases, err := c.releases(ctx)
	if err != nil {
		return result, err
	}
	var best *Release
	var bestVersion version
	for _, item := range releases {
		if item.Draft || (channel == Stable && item.Prerelease) || (channel == Staging && !item.Prerelease) {
			continue
		}
		parsed, normalized, ok := parseTag(channel, item.TagName)
		if !ok {
			continue
		}
		if best != nil && compare(parsed, bestVersion) <= 0 {
			continue
		}
		candidate := &Release{Channel: channel, Tag: item.TagName, Version: normalized, InstallerName: "Lite-Cowork-Setup.exe", ChecksumName: "Lite-Cowork-Setup.exe.sha256"}
		for _, asset := range item.Assets {
			if asset.Name == candidate.InstallerName {
				candidate.InstallerURL = releaseAssetURL(candidate.Tag, asset.Name)
			}
			if asset.Name == candidate.ChecksumName {
				candidate.ChecksumURL = releaseAssetURL(candidate.Tag, asset.Name)
			}
		}
		candidate.AssetsAvailable = candidate.InstallerURL != "" && candidate.ChecksumURL != ""
		best, bestVersion = candidate, parsed
	}
	result.Latest = best
	if best == nil {
		result.Reason = "no release matches the selected channel and tag format"
		return result, nil
	}
	if !currentOK {
		result.Reason = "installed version is unknown for the selected channel"
		return result, nil
	}
	result.UpdateAvailable = compare(bestVersion, currentVersion) > 0
	if !result.UpdateAvailable {
		result.Reason = "no newer release in the selected channel"
		return result, nil
	}
	if !best.AssetsAvailable {
		result.Reason = "newer release metadata is readable but required installer assets are missing"
		return result, nil
	}
	result.Reason = "newer release found; package signature verification is required before installation"
	return result, nil
}

func releaseAssetURL(tag, name string) string {
	return "https://github.com/lite-works/lite-cowork/releases/download/" + url.PathEscape(tag) + "/" + url.PathEscape(name)
}

func (c *Client) releases(ctx context.Context) ([]githubRelease, error) {
	if c == nil || c.http == nil || c.endpoint == "" {
		return nil, errors.New("release client is not configured")
	}
	all := make([]githubRelease, 0)
	for page := 1; page <= maxPages; page++ {
		u, err := url.Parse(c.endpoint)
		if err != nil {
			return nil, errors.New("invalid fixed releases endpoint")
		}
		query := u.Query()
		query.Set("per_page", strconv.Itoa(perPage))
		query.Set("page", strconv.Itoa(page))
		u.RawQuery = query.Encode()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
		req.Header.Set("User-Agent", "Lite-Cowork-Update-Check")
		response, err := c.http.Do(req)
		if err != nil {
			return nil, err
		}
		body, readErr := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes+1))
		closeErr := response.Body.Close()
		if readErr != nil {
			return nil, readErr
		}
		if closeErr != nil {
			return nil, closeErr
		}
		if len(body) > maxResponseBytes {
			return nil, errors.New("GitHub releases response exceeds size limit")
		}
		if response.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("GitHub releases returned HTTP %d", response.StatusCode)
		}
		var pageItems []githubRelease
		if err := json.Unmarshal(body, &pageItems); err != nil {
			return nil, fmt.Errorf("invalid GitHub releases response: %w", err)
		}
		all = append(all, pageItems...)
		if len(pageItems) < perPage {
			return all, nil
		}
	}
	return nil, errors.New("GitHub releases pagination limit exceeded")
}
