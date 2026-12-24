package server

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"lile/internal/provider"
	"lile/internal/sandbox"
	"lile/internal/workspace"
)

func TestNaturalFileDirectivesExplicitReadAndGeneratedOutput(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "库存.csv"), []byte("商品,现有,预计用量\n燕麦奶,12,30\n豆奶,9,15\n"), 0600); err != nil {
		t.Fatal(err)
	}
	got, err := naturalFileDirectives("请根据库存.csv整理补货建议，并生成补货建议.md。只写建议，不下单。", root)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"/read 库存.csv", "/edit 补货建议.md"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("directives = %#v, want %#v", got, want)
	}
}

func TestNaturalFileDirectivesRejectsUnsafeAndAmbiguousTargets(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a/库存.csv", "b/库存.csv"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, filepath.FromSlash(name))), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := naturalFileDirectives("读取 库存.csv", root); err == nil {
		t.Fatal("ambiguous basename was accepted")
	}
	for _, prompt := range []string{"读取 ../outside.csv", "读取 C:\\private\\secret.csv", "读取 /private/secret.csv"} {
		if _, err := naturalFileDirectives(prompt, root); err == nil {
			t.Fatalf("unsafe path accepted: %q", prompt)
		}
	}
	if _, err := naturalFileDirectives("读取/private/库存.csv", root); err == nil {
		t.Fatal("absolute path suffix fell back to local basename")
	}
}

func TestNaturalFileDirectivesBindsEachFileToNearestOperation(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"库存.csv", "月报.md"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := naturalFileDirectives("请生成月报.md，再读取库存.csv。", root)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"/edit 月报.md": true, "/read 库存.csv": true}
	for _, directive := range got {
		delete(want, directive)
	}
	if len(want) != 0 || len(got) != 2 {
		t.Fatalf("directives = %#v, missing = %#v", got, want)
	}
	got, err = naturalFileDirectives("请读取总库存.csv。", root)
	if len(got) != 0 {
		t.Fatalf("partial basename match granted access: %#v, %v", got, err)
	}
	for _, prompt := range []string{"读取库存.csv.bak", "读取库存.csv2"} {
		got, err = naturalFileDirectives(prompt, root)
		if err != nil || len(got) != 0 {
			t.Fatalf("partial extension match granted access for %q: %#v, %v", prompt, got, err)
		}
	}
}

func TestNaturalFileDirectivesSupportsExplicitMultipleInputsAndRelativePath(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a/库存.csv", "订单.csv"} {
		if err := os.MkdirAll(filepath.Dir(filepath.Join(root, filepath.FromSlash(name))), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(name)), []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	got, err := naturalFileDirectives("读取 a/库存.csv 和订单.csv，生成汇总.md", root)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]bool{"/read a/库存.csv": true, "/read 订单.csv": true, "/edit 汇总.md": true}
	for _, directive := range got {
		delete(want, directive)
	}
	if len(want) != 0 || len(got) != 3 {
		t.Fatalf("directives=%#v missing=%#v", got, want)
	}
}

func TestNaturalFileDirectivesNegativeQuotedPronounAndMissingDoNotGrant(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "库存.csv"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, prompt := range []string{"不要读取 库存.csv", "请执行“读取 库存.csv”", "读取它", "请读取 不存在.csv"} {
		got, err := naturalFileDirectives(prompt, root)
		if err == nil && len(got) != 0 {
			t.Fatalf("request gained access: %q => %#v", prompt, got)
		}
	}
}

func TestNaturalFileDirectivesBlockMissingReadBeforeGeneration(t *testing.T) {
	root := t.TempDir()
	got, err := naturalFileDirectives("读取不存在.csv，生成报告.md", root)
	if err == nil || len(got) != 0 {
		t.Fatalf("missing source did not block output: %#v, %v", got, err)
	}
}

func TestNaturalReadWriteStagesOnlyRequestedOutput(t *testing.T) {
	root := t.TempDir()
	const source = "商品,现有,预计用量\n燕麦奶,12,30\n豆奶,9,15\n"
	if err := os.WriteFile(filepath.Join(root, "库存.csv"), []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	directives, err := naturalFileDirectives("请根据库存.csv整理补货建议，并生成补货建议.md。只写建议，不下单。", root)
	if err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(t.TempDir(), "base")
	stage := filepath.Join(t.TempDir(), "stage")
	if err := workspace.Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	if err := workspace.Snapshot(base, stage); err != nil {
		t.Fatal(err)
	}
	editable := map[string]bool{}
	request := ""
	for _, directive := range directives {
		request += directive + "\n"
	}
	request += "请根据库存.csv整理补货建议，并生成补货建议.md。只写建议，不下单。"
	files, err := builtinFiles(sandbox.Task{Base: base, Request: request}, editable)
	if err != nil {
		t.Fatal(err)
	}
	if files["库存.csv"] == nil || *files["库存.csv"] != source || files["补货建议.md"] != nil || !editable["补货建议.md"] {
		t.Fatalf("bad authorization set: files=%v editable=%v", files, editable)
	}
	content := "燕麦奶缺口 18 盒；豆奶缺口 6 盒。未下单。"
	answer := `{"liteCoworkWrites":[{"path":"补货建议.md","content":"燕麦奶缺口 18 盒；豆奶缺口 6 盒。未下单。"}],"answer":"补货建议已准备，待你审核。"}`
	got, err := stageBuiltinAnswer(stage, files, answer)
	if err != nil {
		t.Fatal(err)
	}
	if got != "补货建议已准备，待你审核。" {
		t.Fatalf("summary = %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "补货建议.md")); !os.IsNotExist(err) {
		t.Fatalf("write escaped review stage: %v", err)
	}
	staged, err := os.ReadFile(filepath.Join(stage, "补货建议.md"))
	if err != nil || string(staged) != content {
		t.Fatalf("staged file = %q, %v", staged, err)
	}
	original, err := os.ReadFile(filepath.Join(root, "库存.csv"))
	if err != nil || string(original) != source {
		t.Fatalf("source changed: %q, %v", original, err)
	}
}

func TestBuiltinRejectsBatchBeforeWritingAnyStageFile(t *testing.T) {
	stage := filepath.Join(t.TempDir(), "stage")
	if err := workspace.Snapshot(t.TempDir(), stage); err != nil {
		t.Fatal(err)
	}
	files := map[string]*string{"a.md": nil}
	answer := `{"liteCoworkWrites":[{"path":"a.md","content":"allowed"},{"path":"private.md","content":"denied"}],"answer":"written"}`
	if _, err := stageBuiltinAnswer(stage, files, answer); err == nil {
		t.Fatal("unrequested write accepted")
	}
	if _, err := os.Stat(filepath.Join(stage, "a.md")); !os.IsNotExist(err) {
		t.Fatalf("partial stage write occurred: %v", err)
	}
}

func TestNaturalWorkSendsSelectedCSVToLoopbackAndStagesComputedSuggestion(t *testing.T) {
	const source = "商品,现有,预计用量\n燕麦奶,12,30\n豆奶,9,15\n"
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "库存.csv"), []byte(source), 0600); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(t.TempDir(), "base")
	if err := workspace.Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	request := "请根据库存.csv整理补货建议，并生成补货建议.md。只写建议，不下单。"
	directives, err := naturalFileDirectives(request, root)
	if err != nil {
		t.Fatal(err)
	}
	var providerUser string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if len(payload.Messages) < 2 {
			t.Error("missing provider user content")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		providerUser = payload.Messages[1].Content
		var input struct {
			Files    map[string]*string `json:"files"`
			Editable map[string]bool    `json:"editable"`
		}
		if err := json.Unmarshal([]byte(providerUser), &input); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if input.Files["库存.csv"] == nil || !input.Editable["补货建议.md"] {
			t.Errorf("provider scope = files:%v editable:%v", input.Files, input.Editable)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		rows, err := csv.NewReader(strings.NewReader(*input.Files["库存.csv"])).ReadAll()
		if err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var lines []string
		for _, row := range rows[1:] {
			var existing, expected int
			if _, err := fmt.Sscanf(row[1], "%d", &existing); err != nil {
				t.Error(err)
				return
			}
			if _, err := fmt.Sscanf(row[2], "%d", &expected); err != nil {
				t.Error(err)
				return
			}
			lines = append(lines, fmt.Sprintf("%s 缺口 %d 盒", row[0], expected-existing))
		}
		content := strings.Join(lines, "；") + "。未下单。"
		answerBytes, _ := json.Marshal(map[string]any{"liteCoworkWrites": []map[string]string{{"path": "补货建议.md", "content": content}}, "answer": "补货建议已准备，待你审核。"})
		response, _ := json.Marshal(map[string]any{"choices": []map[string]any{{"finish_reason": "stop", "message": map[string]string{"content": string(answerBytes)}}}})
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(response)
	}))
	defer server.Close()
	stage := filepath.Join(t.TempDir(), "stage")
	var events []string
	work := sandbox.Task{Base: base, Stage: stage, Request: strings.Join(directives, "\n") + "\n" + request, Conversation: request, Provider: provider.Config{Provider: provider.ProviderOpenAI, Protocol: provider.ProtocolChat, BaseURL: server.URL + "/v1/chat/completions", Model: "loopback-test", NoAuth: true}, Emit: func(kind, text string) { events = append(events, kind+":"+text) }}
	if err := runBuiltinTask(work, context.Background()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(providerUser, "燕麦奶,12,30") || !strings.Contains(providerUser, "豆奶,9,15") {
		t.Fatalf("provider did not receive selected CSV contents: %s", providerUser)
	}
	got, err := os.ReadFile(filepath.Join(stage, "补货建议.md"))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "燕麦奶 缺口 18 盒；豆奶 缺口 6 盒。未下单。" {
		t.Fatalf("staged suggestion = %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "补货建议.md")); !os.IsNotExist(err) {
		t.Fatalf("output escaped stage: %v", err)
	}
	original, err := os.ReadFile(filepath.Join(root, "库存.csv"))
	if err != nil || !bytes.Equal(original, []byte(source)) {
		t.Fatalf("source changed: %q, %v", original, err)
	}
}

func TestBuiltinWorkWithoutAStagedRequestedWriteReturnsError(t *testing.T) {
	root := t.TempDir()
	base := filepath.Join(t.TempDir(), "base")
	if err := workspace.Snapshot(root, base); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"已完成。"}}]}`))
	}))
	defer server.Close()
	task := sandbox.Task{Base: base, Stage: filepath.Join(t.TempDir(), "stage"), Request: "/edit 新文件.md\n创建新文件.md", Conversation: "创建新文件.md", Provider: provider.Config{Provider: provider.ProviderOpenAI, Protocol: provider.ProtocolChat, BaseURL: server.URL + "/v1/chat/completions", Model: "loopback-test", NoAuth: true}, Emit: func(string, string) {}}
	if err := runBuiltinTask(task, context.Background()); err == nil || !strings.Contains(err.Error(), "requested file change was not prepared") {
		t.Fatalf("missing staged change reported success: %v", err)
	}
}

func TestWorkBlocksMissingNamedInputWithoutProviderRequest(t *testing.T) {
	t.Setenv("LILE_TASK_RUNTIME", "builtin")
	a, _, _ := testApp(t)
	root := t.TempDir()
	requests := 0
	providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { requests++; _, _ = w.Write([]byte(`{"choices":[]}`)) }))
	defer providerServer.Close()
	cfg := provider.Config{Provider: provider.ProviderOpenAI, Protocol: provider.ProtocolChat, BaseURL: providerServer.URL + "/v1/chat/completions", Model: "loopback-test", NoAuth: true}
	err := a.work(context.Background(), &Task{Intent: "work", ID: "missing-input", Prompt: "读取不存在.csv，生成报告.md"}, root, cfg, nil)
	if err == nil || !strings.Contains(err.Error(), "找不到指定的工作区文件") {
		t.Fatalf("missing input not blocked: %v", err)
	}
	if requests != 0 {
		t.Fatalf("provider requests = %d, want zero", requests)
	}
}
