package server

import (
	"errors"
	"path"
	"regexp"
	"strings"

	"lile/internal/workspace"
)

var newWorkspaceFile = regexp.MustCompile(`(?i)(?:创建|生成|写入|修改|编辑|更新|另存为|保存|create|write|edit|update|save)\s*([\pL\pN_.-]+\.(?:txt|md|tsv|csv|json))([^A-Za-z0-9_.-]|$)`)
var requestedReadFile = regexp.MustCompile(`(?i)(?:读取|查看|分析|根据|read|open|inspect)\s*([\pL\pN_.-]+\.(?:txt|md|tsv|csv|json))([^A-Za-z0-9_.-]|$)`)

// naturalFileDirectives recognizes only filenames explicitly named in the
// current request. It never resolves pronouns from conversation history.
func naturalFileDirectives(request, root string) ([]string, error) {
	if strings.ContainsAny(request, "\"'“”‘’「」『』") || negatesFileOperation(request) {
		return nil, nil
	}
	lower := strings.ToLower(request)
	files, err := workspace.List(root)
	if err != nil {
		return nil, err
	}
	if hasFileVerb(lower, "读取", "查看", "分析", "read", "open", "inspect", "创建", "生成", "写入", "修改", "编辑", "更新", "另存为", "保存", "create", "write", "edit", "update", "save") && (strings.Contains(request, "../") || strings.Contains(request, `..\`) || regexp.MustCompile(`(?i)(?:^|\s|读取|查看|分析|根据|read|open|inspect|创建|生成|写入|修改|编辑|更新|另存为|保存)/|[a-z]:\\`).MatchString(request)) {
		return nil, errors.New("文件路径必须位于当前工作区内，请使用工作区中的相对文件名。")
	}
	var names []string
	add := func(name string) {
		for _, old := range names {
			if strings.EqualFold(old, name) {
				return
			}
		}
		names = append(names, name)
	}
	for _, existing := range files {
		base := path.Base(existing)
		if mentioned, _ := fileMention(request, existing); mentioned {
			add(existing)
			continue
		}
		if mentioned, _ := fileMention(request, base); mentioned {
			add(base)
		}
	}
	for _, match := range newWorkspaceFile.FindAllStringSubmatch(request, -1) {
		add(match[1])
	}
	for _, match := range requestedReadFile.FindAllStringSubmatch(request, -1) {
		add(match[1])
	}
	if len(names) == 0 {
		return nil, nil
	}
	if len(names) > 8 {
		return nil, errors.New("一次最多选择八个文本文件。")
	}
	var directives []string
	for _, requested := range names {
		mentioned, pos := fileMention(request, requested)
		if !mentioned {
			continue
		}
		prefix := lower[:pos]
		readVerbs := []string{"读取", "查看", "分析", "根据", "read", "open", "inspect"}
		writeVerbs := []string{"创建", "生成", "写入", "修改", "编辑", "更新", "另存为", "保存", "create", "write", "edit", "update", "save"}
		readAt := lastVerb(prefix, readVerbs...)
		writeAt := lastVerb(prefix, writeVerbs...)
		read, write := readAt >= 0 && readAt > writeAt, writeAt >= 0 && writeAt > readAt
		if !read && !write {
			continue
		}
		matches := []string{}
		for _, existing := range files {
			if strings.EqualFold(existing, requested) || strings.EqualFold(path.Base(existing), requested) {
				matches = append(matches, existing)
			}
		}
		if len(matches) > 1 {
			return nil, errors.New("工作区中有多个同名文件，请提供完整的相对路径。")
		}
		name := requested
		if len(matches) == 1 {
			name = matches[0]
		}
		if !workspace.Allowed(name) {
			return nil, errors.New("文件名无效或超出工作区范围。")
		}
		if write {
			directives = append(directives, "/edit "+name)
		} else if len(matches) == 1 {
			directives = append(directives, "/read "+name)
		} else {
			return nil, errors.New("找不到指定的工作区文件，请检查文件名后重试。")
		}
	}
	return directives, nil
}

func hasFileVerb(s string, verbs ...string) bool {
	for _, v := range verbs {
		if strings.Contains(s, v) {
			return true
		}
	}
	return false
}

func lastVerb(s string, verbs ...string) int {
	last := -1
	for _, verb := range verbs {
		if at := strings.LastIndex(s, verb); at > last {
			last = at
		}
	}
	return last
}

// A basename must follow an explicit operation cue (possibly with spaces).
// This prevents substring grants such as 总库存.csv and path suffix fallback.
func fileMention(request, name string) (bool, int) {
	lower, target := strings.ToLower(request), strings.ToLower(name)
	for from := 0; from < len(lower); {
		rel := strings.Index(lower[from:], target)
		if rel < 0 {
			return false, -1
		}
		at := from + rel
		end := at + len(target)
		if end < len(lower) && (lower[end] == '.' || lower[end] == '_' || lower[end] == '-' || (lower[end] >= '0' && lower[end] <= '9') || (lower[end] >= 'a' && lower[end] <= 'z')) {
			from = end
			continue
		}
		prefix := strings.TrimRight(lower[:at], " \t")
		cued := strings.HasSuffix(prefix, "读取") || strings.HasSuffix(prefix, "查看") || strings.HasSuffix(prefix, "分析") || strings.HasSuffix(prefix, "根据") || strings.HasSuffix(prefix, "read") || strings.HasSuffix(prefix, "open") || strings.HasSuffix(prefix, "inspect") || strings.HasSuffix(prefix, "创建") || strings.HasSuffix(prefix, "生成") || strings.HasSuffix(prefix, "写入") || strings.HasSuffix(prefix, "修改") || strings.HasSuffix(prefix, "编辑") || strings.HasSuffix(prefix, "更新") || strings.HasSuffix(prefix, "另存为") || strings.HasSuffix(prefix, "保存") || strings.HasSuffix(prefix, "create") || strings.HasSuffix(prefix, "write") || strings.HasSuffix(prefix, "edit") || strings.HasSuffix(prefix, "update") || strings.HasSuffix(prefix, "save")
		if !cued && (strings.HasSuffix(prefix, "和") || strings.HasSuffix(prefix, "以及") || strings.HasSuffix(prefix, "及") || strings.HasSuffix(prefix, "and")) && lastVerb(prefix, "读取", "查看", "分析", "根据", "read", "open", "inspect", "创建", "生成", "写入", "修改", "编辑", "更新", "另存为", "保存", "create", "write", "edit", "update", "save") >= 0 {
			cued = true
		}
		if cued {
			if at == 0 || strings.Contains(name, "/") || (lower[at-1] != '/' && lower[at-1] != '\\') {
				return true, at
			}
		}
		from = at + len(target)
	}
	return false, -1
}

func negatesFileOperation(s string) bool {
	s = strings.ToLower(s)
	for _, marker := range []string{"不要", "无需", "不需要", "勿", "don't", "do not", "without"} {
		if strings.Contains(s, marker) {
			return true
		}
	}
	for _, pattern := range []string{"别读取", "别查看", "别修改", "别编辑", "别写入", "别生成", "别创建", "不要读取", "不要查看", "不要修改", "不要编辑", "不要写入", "不要生成", "不要创建", "无需读取", "无需修改", "无需编辑", "不需要读取", "不需要修改"} {
		if strings.Contains(s, pattern) {
			return true
		}
	}
	return false
}
