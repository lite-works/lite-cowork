package server

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestParseGitHubSkillURL(t *testing.T) {
	tests := []struct {
		name, raw, owner, repo, ref, directory string
		wantErr                                bool
	}{
		{"repo root", "https://github.com/team/skill-pack", "team", "skill-pack", "", "", false},
		{"tree folder", "https://github.com/team/skill-pack/tree/v1/skills/demo", "team", "skill-pack", "v1", "skills/demo", false},
		{"blob maps to folder", "https://github.com/team/skill-pack/blob/0123456789012345678901234567890123456789/skills/demo/SKILL.md", "team", "skill-pack", "0123456789012345678901234567890123456789", "skills/demo", false},
		{"non github", "https://example.com/team/skill", "", "", "", "", true},
		{"credentials", "https://u:p@github.com/team/skill", "", "", "", "", true},
		{"redirect or query", "https://github.com/team/skill?token=x", "", "", "", "", true},
		{"encoded separator", "https://github.com/team/skill/tree/main/skills%2Fdemo", "", "", "", "", true},
		{"branch slash", "https://github.com/team/skill/tree/feature%2Fbranch/skills/demo", "", "", "", "", true},
		{"wrong blob file", "https://github.com/team/skill/blob/main/skills/demo/README.md", "", "", "", "", true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := parseGitHubSkillURL(test.raw)
			if (err != nil) != test.wantErr {
				t.Fatalf("parse error = %v, wantErr %v", err, test.wantErr)
			}
			if err == nil && (got.Owner != test.owner || got.Repo != test.repo || got.Ref != test.ref || got.Directory != test.directory) {
				t.Fatalf("parsed %#v", got)
			}
		})
	}
}

func TestGitHubSkillLinkErrorDoesNotExposePrivateURL(t *testing.T) {
	_, err := fetchGitHubSkill(t.Context(), "https://user:secret@example.com/private", t.TempDir())
	if err == nil || strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "user") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidGitHubSkillRelativePathRejectsWindowsAliases(t *testing.T) {
	for _, unsafe := range []string{"../outside", "a/../outside", "/absolute", "C:/outside", "folder\\file", "CON", "aux.txt", "LPT1.log", "name.", "name ", "a:b", "file?name", "nul/child"} {
		if validGitHubSkillRelativePath(unsafe) {
			t.Errorf("accepted unsafe Windows path %q", unsafe)
		}
	}
	for _, safe := range []string{"SKILL.md", "references/guide.md", "scripts/check.py", "资料/说明.md"} {
		if !validGitHubSkillRelativePath(safe) {
			t.Errorf("rejected safe path %q", safe)
		}
	}
}

type githubRoundTripFunc func(*http.Request) (*http.Response, error)

func (f githubRoundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func githubBlobSHA(contents []byte) string {
	data := append([]byte(fmt.Sprintf("blob %d\x00", len(contents))), contents...)
	hash := sha1.Sum(data)
	return hex.EncodeToString(hash[:])
}

func TestFetchGitHubSkillPinsAndStagesOnlySelectedFolder(t *testing.T) {
	commit := "0123456789012345678901234567890123456789"
	skill := []byte("---\nname: harmless-example\ndescription: A harmless reviewed example.\n---\n\nThis is inert text.\n")
	resource := []byte("reference content\n")
	skillSHA, resourceSHA := githubBlobSHA(skill), githubBlobSHA(resource)
	requestPaths := []string{}
	client := &githubAPIClient{client: &http.Client{Transport: githubRoundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Scheme != "https" || request.URL.Host != "api.github.com" || request.Header.Get("Authorization") != "" {
			t.Fatalf("unexpected GitHub request target or credentials: %s", request.URL)
		}
		requestPaths = append(requestPaths, request.URL.Path)
		var payload any
		switch request.URL.Path {
		case "/repos/example/skills/git/trees/" + commit:
			payload = map[string]any{"truncated": false, "tree": []any{
				map[string]any{"path": "other/SKILL.md", "mode": "100644", "type": "blob", "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "size": 10},
				map[string]any{"path": "safe-skill/SKILL.md", "mode": "100644", "type": "blob", "sha": skillSHA, "size": len(skill)},
				map[string]any{"path": "safe-skill/references/info.md", "mode": "100644", "type": "blob", "sha": resourceSHA, "size": len(resource)},
			}}
		case "/repos/example/skills/git/blobs/" + skillSHA:
			payload = map[string]any{"sha": skillSHA, "size": len(skill), "encoding": "base64", "content": base64.StdEncoding.EncodeToString(skill)}
		case "/repos/example/skills/git/blobs/" + resourceSHA:
			payload = map[string]any{"sha": resourceSHA, "size": len(resource), "encoding": "base64", "content": base64.StdEncoding.EncodeToString(resource)}
		default:
			t.Fatalf("unexpected API path %s", request.URL.Path)
		}
		body, _ := json.Marshal(payload)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(string(body))), Request: request}, nil
	})}}
	snapshot, err := fetchGitHubSkillWithClient(context.Background(), "https://github.com/example/skills/tree/"+commit+"/safe-skill", t.TempDir(), client)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.Commit != commit || snapshot.Preview.Name != "safe-skill" || snapshot.Preview.FileCount != 2 || snapshot.Preview.TotalBytes != int64(len(skill)+len(resource)) {
		t.Fatalf("unexpected snapshot: %#v", snapshot)
	}
	if len(requestPaths) != 3 || client.requests != 3 {
		t.Fatalf("request count = %d (%v), want exactly tree and selected blobs", client.requests, requestPaths)
	}
}
