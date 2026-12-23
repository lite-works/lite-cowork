package server

import (
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"lile/skills"
)

const (
	githubMaxFiles       = 10
	githubMaxFileBytes   = 1 << 20
	githubMaxTotalBytes  = 4 << 20
	githubMaxResponse    = 6 << 20
	githubMaxAPIRequests = 13
)

var githubComponent = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,100}$`)
var gitCommitSHA = regexp.MustCompile(`^[0-9a-fA-F]{40}$`)
var windowsDeviceName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$`)

func validGitHubSkillRelativePath(relative string) bool {
	if !fs.ValidPath(relative) || !filepath.IsLocal(filepath.FromSlash(relative)) || strings.ContainsAny(relative, `:\`) {
		return false
	}
	for _, component := range strings.Split(relative, "/") {
		if component == "" || strings.HasSuffix(component, ".") || strings.HasSuffix(component, " ") || windowsDeviceName.MatchString(component) {
			return false
		}
		for _, r := range component {
			if unicode.IsControl(r) || strings.ContainsRune(`<>:"|?*`, r) {
				return false
			}
		}
	}
	return true
}

type githubSkillSource struct {
	Owner, Repo, Ref, Directory string
	RepoURL                     string
}

type githubSkillSnapshot struct {
	Directory, Repository, SkillPath, Commit string
	Preview                                  skills.ImportPreview
}

func parseGitHubSkillURL(raw string) (githubSkillSource, error) {
	var source githubSkillSource
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || strings.ToLower(u.Hostname()) != "github.com" || u.Port() != "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return source, errors.New("Use a public GitHub repository, tree folder, or SKILL.md link.")
	}
	escaped := strings.TrimPrefix(u.EscapedPath(), "/")
	if strings.Contains(strings.ToLower(escaped), "%2f") || strings.Contains(strings.ToLower(escaped), "%5c") {
		return source, errors.New("The GitHub link contains an encoded path separator.")
	}
	parts := strings.Split(strings.TrimSuffix(escaped, "/"), "/")
	decoded := make([]string, 0, len(parts))
	for _, item := range parts {
		item, err = url.PathUnescape(item)
		if err != nil || item == "" || item == "." || item == ".." || strings.ContainsAny(item, `/\\`) {
			return source, errors.New("The GitHub link contains an invalid path.")
		}
		decoded = append(decoded, item)
	}
	if len(decoded) < 2 || !githubComponent.MatchString(decoded[0]) || !githubComponent.MatchString(decoded[1]) ||
		decoded[0] == "." || decoded[1] == "." || decoded[0] == ".." || decoded[1] == ".." {
		return source, errors.New("Use a public GitHub repository, tree folder, or SKILL.md link.")
	}
	source = githubSkillSource{Owner: decoded[0], Repo: strings.TrimSuffix(decoded[1], ".git"), RepoURL: "https://github.com/" + decoded[0] + "/" + strings.TrimSuffix(decoded[1], ".git")}
	if !githubComponent.MatchString(source.Repo) || source.Repo == "." || source.Repo == ".." {
		return githubSkillSource{}, errors.New("The GitHub repository name is invalid.")
	}
	if len(decoded) == 2 {
		return source, nil
	}
	if len(decoded) < 4 || (decoded[2] != "tree" && decoded[2] != "blob") {
		return githubSkillSource{}, errors.New("Use a repository root, /tree/<branch>/<folder>, or /blob/<branch>/<folder>/SKILL.md link.")
	}
	source.Ref = decoded[3]
	if !githubComponent.MatchString(source.Ref) {
		return githubSkillSource{}, errors.New("Use a branch name without slashes or a full commit SHA in the GitHub link.")
	}
	if decoded[2] == "tree" {
		if len(decoded) > 4 {
			source.Directory = strings.Join(decoded[4:], "/")
		}
		return source, nil
	}
	if len(decoded) < 5 || decoded[len(decoded)-1] != "SKILL.md" {
		return githubSkillSource{}, errors.New("A file link must point to SKILL.md.")
	}
	source.Directory = strings.Join(decoded[4:len(decoded)-1], "/")
	return source, nil
}

type githubAPIClient struct {
	client   *http.Client
	requests int
}

func newGitHubAPIClient() *githubAPIClient {
	return &githubAPIClient{client: &http.Client{
		Timeout:       10 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (c *githubAPIClient) get(ctx context.Context, endpoint string, out any) error {
	if c.requests >= githubMaxAPIRequests {
		return errors.New("This Skill folder needs too many GitHub requests. Choose a smaller Skill folder or use a local folder.")
	}
	c.requests++
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com"+endpoint, nil)
	if err != nil {
		return errors.New("Could not prepare the GitHub request.")
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", "Lite-Cowork-Skill-Installer")
	resp, err := c.client.Do(req)
	if err != nil {
		return errors.New("Could not reach GitHub. Check the connection and try again.")
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return errors.New("GitHub redirected this request. The link was not followed.")
	}
	if resp.StatusCode == http.StatusForbidden && resp.Header.Get("X-RateLimit-Remaining") == "0" || resp.StatusCode == http.StatusTooManyRequests {
		return errors.New("GitHub's public API rate limit was reached. Try again later or choose a local folder.")
	}
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusForbidden {
		return errors.New("This public GitHub repository or path could not be read. Private repositories are not supported.")
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GitHub returned HTTP %d. Try again later or choose a local folder.", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, githubMaxResponse+1))
	if err != nil || len(data) > githubMaxResponse {
		return errors.New("GitHub returned a response that is too large or incomplete.")
	}
	if err := json.Unmarshal(data, out); err != nil {
		return errors.New("GitHub returned an unsupported response.")
	}
	return nil
}

func fetchGitHubSkill(ctx context.Context, rawURL, stageRoot string) (githubSkillSnapshot, error) {
	return fetchGitHubSkillWithClient(ctx, rawURL, stageRoot, newGitHubAPIClient())
}

func fetchGitHubSkillWithClient(ctx context.Context, rawURL, stageRoot string, api *githubAPIClient) (githubSkillSnapshot, error) {
	var snapshot githubSkillSnapshot
	source, err := parseGitHubSkillURL(rawURL)
	if err != nil {
		return snapshot, err
	}
	if api == nil || api.client == nil {
		return snapshot, errors.New("GitHub client is unavailable.")
	}
	if source.Ref == "" {
		var repo struct {
			DefaultBranch string `json:"default_branch"`
		}
		if err := api.get(ctx, "/repos/"+source.Owner+"/"+source.Repo, &repo); err != nil {
			return snapshot, err
		}
		if !githubComponent.MatchString(repo.DefaultBranch) {
			return snapshot, errors.New("This repository's default branch name is not supported here. Use a branch or commit link.")
		}
		source.Ref = repo.DefaultBranch
	}
	commit := source.Ref
	if !gitCommitSHA.MatchString(commit) {
		var resolved struct {
			SHA string `json:"sha"`
		}
		if err := api.get(ctx, "/repos/"+source.Owner+"/"+source.Repo+"/commits/"+url.PathEscape(source.Ref), &resolved); err != nil {
			return snapshot, err
		}
		if !gitCommitSHA.MatchString(resolved.SHA) {
			return snapshot, errors.New("GitHub did not resolve the selected branch to a fixed commit.")
		}
		commit = strings.ToLower(resolved.SHA)
	} else {
		commit = strings.ToLower(commit)
	}
	var tree struct {
		Truncated bool `json:"truncated"`
		Entries   []struct {
			Path string `json:"path"`
			Mode string `json:"mode"`
			Type string `json:"type"`
			SHA  string `json:"sha"`
			Size int64  `json:"size"`
		} `json:"tree"`
	}
	if err := api.get(ctx, "/repos/"+source.Owner+"/"+source.Repo+"/git/trees/"+commit+"?recursive=1", &tree); err != nil {
		return snapshot, err
	}
	if tree.Truncated {
		return snapshot, errors.New("This repository is too large to inspect safely. Choose a smaller Skill folder or use a local folder.")
	}
	if source.Directory == "" {
		matches := 0
		for _, entry := range tree.Entries {
			if entry.Path == "SKILL.md" && entry.Type == "blob" {
				matches++
			}
		}
		if matches != 1 {
			return snapshot, errors.New("The repository root must contain one SKILL.md. Use a tree link to a specific Skill folder.")
		}
	} else if path.Clean(source.Directory) != source.Directory || strings.HasPrefix(source.Directory, "../") {
		return snapshot, errors.New("The selected Skill folder path is invalid.")
	}
	prefix := source.Directory
	if prefix != "" {
		prefix += "/"
	}
	selected := make([]struct {
		Path string `json:"path"`
		Mode string `json:"mode"`
		Type string `json:"type"`
		SHA  string `json:"sha"`
		Size int64  `json:"size"`
	}, 0, githubMaxFiles)
	seenPaths := make(map[string]struct{})
	selectedPaths := make([]string, 0, githubMaxFiles)
	var total int64
	for _, entry := range tree.Entries {
		if !strings.HasPrefix(entry.Path, prefix) || entry.Path == strings.TrimSuffix(prefix, "/") || entry.Type == "tree" {
			continue
		}
		relative := strings.TrimPrefix(entry.Path, prefix)
		if relative == "" || path.IsAbs(relative) || path.Clean(relative) != relative || !validGitHubSkillRelativePath(relative) {
			return snapshot, errors.New("This Skill contains an unsafe file path.")
		}
		caseKey := strings.ToLower(relative)
		if _, exists := seenPaths[caseKey]; exists {
			return snapshot, errors.New("This Skill contains file names that collide on Windows.")
		}
		for _, previous := range selectedPaths {
			if strings.EqualFold(relative, previous) || strings.HasPrefix(strings.ToLower(relative), strings.ToLower(previous)+"/") || strings.HasPrefix(strings.ToLower(previous), strings.ToLower(relative)+"/") {
				return snapshot, errors.New("This Skill contains file names that collide on Windows.")
			}
			left, right := strings.Split(relative, "/"), strings.Split(previous, "/")
			limit := len(left)
			if len(right) < limit {
				limit = len(right)
			}
			for i := 0; i < limit; i++ {
				if strings.EqualFold(left[i], right[i]) && left[i] != right[i] {
					return snapshot, errors.New("This Skill contains file names that collide on Windows.")
				}
			}
		}
		seenPaths[caseKey] = struct{}{}
		selectedPaths = append(selectedPaths, relative)
		if entry.Type != "blob" || entry.Mode == "120000" || entry.Mode == "160000" || entry.Mode != "100644" && entry.Mode != "100755" {
			return snapshot, errors.New("This Skill contains a link, submodule, or unsupported file type. Choose a simpler folder.")
		}
		if entry.Size < 0 || entry.Size > githubMaxFileBytes {
			return snapshot, errors.New("A Skill file is too large to inspect safely.")
		}
		selected = append(selected, entry)
		total += entry.Size
		if len(selected) > githubMaxFiles || total > githubMaxTotalBytes {
			return snapshot, errors.New("This Skill folder is too large to inspect safely. Choose a smaller folder or use a local folder.")
		}
	}
	if len(selected) == 0 || len(selected) > githubMaxFiles {
		return snapshot, errors.New("The selected folder does not contain a supported Skill.")
	}
	skillDir := path.Base(source.Directory)
	if source.Directory == "" {
		skillDir = source.Repo
	}
	if !githubComponent.MatchString(skillDir) {
		return snapshot, errors.New("The selected GitHub folder name is invalid.")
	}
	stageBase, err := os.MkdirTemp(stageRoot, ".skill-link-")
	if err != nil {
		return snapshot, errors.New("Could not prepare a temporary Skill review folder.")
	}
	failed := true
	defer func() {
		if failed {
			_ = os.RemoveAll(stageBase)
		}
	}()
	if err = os.Chmod(stageBase, 0700); err != nil {
		return snapshot, errors.New("Could not protect the temporary Skill review folder.")
	}
	directory := stageBase + string(filepath.Separator) + skillDir
	if err = os.Mkdir(directory, 0700); err != nil {
		return snapshot, errors.New("Could not prepare the temporary Skill files.")
	}
	for _, entry := range selected {
		var blob struct {
			SHA      string `json:"sha"`
			Size     int64  `json:"size"`
			Encoding string `json:"encoding"`
			Content  string `json:"content"`
		}
		if !gitCommitSHA.MatchString(entry.SHA) {
			return snapshot, errors.New("GitHub returned an invalid file identifier.")
		}
		if err := api.get(ctx, "/repos/"+source.Owner+"/"+source.Repo+"/git/blobs/"+entry.SHA, &blob); err != nil {
			return snapshot, err
		}
		if blob.Encoding != "base64" || blob.Size != entry.Size || blob.SHA != entry.SHA {
			return snapshot, errors.New("A GitHub file did not match the pinned tree metadata.")
		}
		contents, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(blob.Content, "\n", ""))
		if err != nil || int64(len(contents)) != entry.Size || len(contents) > githubMaxFileBytes {
			return snapshot, errors.New("A GitHub file was incomplete or exceeded the size limit.")
		}
		gitHash := sha1.Sum(append([]byte(fmt.Sprintf("blob %d\x00", len(contents))), contents...))
		if hex.EncodeToString(gitHash[:]) != entry.SHA {
			return snapshot, errors.New("A downloaded GitHub file did not match its pinned content hash.")
		}
		destination := filepath.Join(directory, filepath.FromSlash(strings.TrimPrefix(entry.Path, prefix)))
		if err := os.MkdirAll(filepath.Dir(destination), 0700); err != nil {
			return snapshot, errors.New("Could not prepare a Skill resource directory.")
		}
		if err := os.WriteFile(destination, contents, 0600); err != nil {
			return snapshot, errors.New("Could not stage a GitHub Skill file.")
		}
	}
	preview, err := skills.InspectImport(directory)
	if err != nil {
		return snapshot, err
	}
	failed = false
	return githubSkillSnapshot{Directory: directory, Repository: source.Owner + "/" + source.Repo,
		SkillPath: source.Directory, Commit: commit, Preview: preview}, nil
}
