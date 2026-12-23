package updatecheck

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func release(tag string, prerelease, draft bool, assets ...string) githubRelease {
	result := githubRelease{TagName: tag, Prerelease: prerelease, Draft: draft}
	for _, name := range assets {
		result.Assets = append(result.Assets, Asset{Name: name})
	}
	return result
}

func testClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client := NewClient()
	client.endpoint = server.URL + "/releases"
	return client
}

func writeReleases(t *testing.T, w http.ResponseWriter, releases []githubRelease) {
	t.Helper()
	w.Header().Set("Content-Type", "application/json")
	if err := json.NewEncoder(w).Encode(releases); err != nil {
		t.Fatal(err)
	}
}

func TestStableSelectsHighestStableAndNeverSaysInstallable(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Query().Get("per_page") != "100" || r.URL.Query().Get("page") != "1" {
			t.Fatalf("unexpected request: %s %s", r.Method, r.URL.String())
		}
		if r.Header.Get("Accept") != "application/vnd.github+json" {
			t.Fatalf("missing GitHub API accept header")
		}
		writeReleases(t, w, []githubRelease{
			release("v0.4.2", false, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.9.0-staging.8", true, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.9.0", false, true, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.1", false, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
		})
	})

	got, err := client.Check(context.Background(), Stable, "0.4.1")
	if err != nil {
		t.Fatal(err)
	}
	if !got.CurrentKnown || !got.UpdateAvailable || got.Installable {
		t.Fatalf("unexpected result: %+v", got)
	}
	if got.Latest == nil || got.Latest.Tag != "v0.4.2" || !got.Latest.AssetsAvailable {
		t.Fatalf("did not select the stable release: %+v", got.Latest)
	}
	if got.Latest.InstallerURL != "https://github.com/lite-works/lite-cowork/releases/download/v0.4.2/Lite-Cowork-Setup.exe" {
		t.Fatalf("unexpected installer URL: %s", got.Latest.InstallerURL)
	}
	if !strings.Contains(got.Reason, "signature verification") {
		t.Fatalf("install gate is not explicit: %q", got.Reason)
	}
}

func TestStagingRequiresExplicitChannelAndStagingTag(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		writeReleases(t, w, []githubRelease{
			release("v0.4.8", false, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.9-preview.1", true, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.9-staging.1", true, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.9-staging.3", true, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.9-staging.99", true, true, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
		})
	})

	stable, err := client.Check(context.Background(), Stable, "0.4.2")
	if err != nil {
		t.Fatal(err)
	}
	if stable.Latest == nil || stable.Latest.Tag != "v0.4.8" {
		t.Fatalf("stable channel crossed into prerelease: %+v", stable.Latest)
	}
	staging, err := client.Check(context.Background(), Staging, "0.4.9-staging.1")
	if err != nil {
		t.Fatal(err)
	}
	if staging.Latest == nil || staging.Latest.Tag != "v0.4.9-staging.3" || staging.Latest.Channel != Staging {
		t.Fatalf("staging channel did not select highest valid staging tag: %+v", staging.Latest)
	}
	if !staging.UpdateAvailable || staging.Installable {
		t.Fatalf("unexpected staging result: %+v", staging)
	}
}

func TestUnknownCurrentAndDowngradeRemainReadableButNotInstallable(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		writeReleases(t, w, []githubRelease{release("v0.4.2", false, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256")})
	})

	unknown, err := client.Check(context.Background(), Stable, "0.4.2-preview.1")
	if err != nil {
		t.Fatal(err)
	}
	if unknown.CurrentKnown || unknown.UpdateAvailable || unknown.Installable || unknown.Latest == nil {
		t.Fatalf("unknown installed version should be status-only: %+v", unknown)
	}

	old, err := client.Check(context.Background(), Stable, "0.4.3")
	if err != nil {
		t.Fatal(err)
	}
	if !old.CurrentKnown || old.UpdateAvailable || old.Installable || old.Latest == nil {
		t.Fatalf("older release must not be offered as an update: %+v", old)
	}
}

func TestHighestVersionWithoutRequiredAssetsIsNotInstallable(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		writeReleases(t, w, []githubRelease{
			release("v0.4.2", false, false, "Lite-Cowork-Setup.exe", "Lite-Cowork-Setup.exe.sha256"),
			release("v0.4.3", false, false, "README.txt"),
		})
	})

	got, err := client.Check(context.Background(), Stable, "0.4.1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Latest == nil || got.Latest.Tag != "v0.4.3" || got.Latest.AssetsAvailable || got.Installable || !got.UpdateAvailable {
		t.Fatalf("must report newest metadata without falling back to older package: %+v", got)
	}
}

func TestPaginationAndHighestSemanticVersion(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		page, err := strconv.Atoi(r.URL.Query().Get("page"))
		if err != nil {
			t.Fatal(err)
		}
		if page == 1 {
			items := make([]githubRelease, perPage)
			for i := range items {
				items[i] = release(fmt.Sprintf("v0.0.%d", i+1), false, false)
			}
			writeReleases(t, w, items)
			return
		}
		if page == 2 {
			writeReleases(t, w, []githubRelease{release("v1.0.0", false, false)})
			return
		}
		t.Fatalf("unexpected third page: %s", r.URL.String())
	})

	got, err := client.Check(context.Background(), Stable, "0.9.0")
	if err != nil {
		t.Fatal(err)
	}
	if got.Latest == nil || got.Latest.Tag != "v1.0.0" || !got.UpdateAvailable || got.Latest.AssetsAvailable {
		t.Fatalf("pagination did not select highest release safely: %+v", got)
	}
}

func TestRateLimitResponseIsAnErrorAndRedirectIsNotFollowed(t *testing.T) {
	limited := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	})
	if _, err := limited.Check(context.Background(), Stable, "0.4.1"); err == nil {
		t.Fatal("rate limit response was silently accepted")
	}

	redirected := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://example.invalid/releases", http.StatusFound)
	})
	if _, err := redirected.Check(context.Background(), Stable, "0.4.1"); err == nil {
		t.Fatal("redirect to arbitrary host was followed")
	}
}

func TestRejectsInvalidChannelAndMalformedTags(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		writeReleases(t, w, []githubRelease{
			release("v01.2.3", false, false),
			release("v1.2.3-staging.0", true, false),
			release("v1.2.3-preview.1", true, false),
		})
	})
	if _, err := client.Check(context.Background(), Channel("preview"), "0.1.0"); err == nil {
		t.Fatal("unknown channel was accepted")
	}
	got, err := client.Check(context.Background(), Staging, "0.1.0-staging.1")
	if err != nil {
		t.Fatal(err)
	}
	if got.Latest != nil || got.UpdateAvailable || got.Installable {
		t.Fatalf("unsupported tags should not be installable: %+v", got)
	}
}

func TestRejectsOversizedResponse(t *testing.T) {
	client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("[\"" + strings.Repeat("x", maxResponseBytes) + "\"]"))
	})
	if _, err := client.Check(context.Background(), Stable, "0.4.1"); err == nil || !strings.Contains(err.Error(), "size limit") {
		t.Fatalf("oversized response was not rejected: %v", err)
	}
}

func TestRequestTimeoutAndPaginationLimitAreErrors(t *testing.T) {
	t.Run("timeout", func(t *testing.T) {
		client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
			timer := time.NewTimer(100 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-timer.C:
				writeReleases(t, w, nil)
			case <-r.Context().Done():
			}
		})
		client.http.Timeout = 20 * time.Millisecond
		if _, err := client.Check(context.Background(), Stable, "0.4.1"); err == nil {
			t.Fatal("request exceeding the configured timeout was accepted")
		}
	})

	t.Run("page limit", func(t *testing.T) {
		client := testClient(t, func(w http.ResponseWriter, r *http.Request) {
			items := make([]githubRelease, perPage)
			for i := range items {
				items[i] = release(fmt.Sprintf("v0.0.%d", i+1), false, false)
			}
			writeReleases(t, w, items)
		})
		if _, err := client.Check(context.Background(), Stable, "0.4.1"); err == nil || !strings.Contains(err.Error(), "pagination limit") {
			t.Fatalf("exhausted page limit was not rejected: %v", err)
		}
	})
}
