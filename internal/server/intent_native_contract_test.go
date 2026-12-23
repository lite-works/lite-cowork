package server

import (
	"context"
	"strings"
	"testing"

	"lile/internal/liteio"
	"lile/internal/provider"
	"lile/internal/sandbox"
)

func TestTaskEnvelopeKeepsLegacyAndSeparatesAskFromWork(t *testing.T) {
	if err := validateTaskEnvelope(Task{}, nil); err != nil {
		t.Fatalf("legacy request was rejected: %v", err)
	}
	if err := validateTaskEnvelope(Task{Intent: "ask"}, nil); err != nil {
		t.Fatalf("ask request was rejected: %v", err)
	}
	if err := validateTaskEnvelope(Task{Intent: "work"}, nil); err != nil {
		t.Fatalf("work request was rejected: %v", err)
	}
	for _, task := range []Task{
		{Intent: "unknown"},
		{Intent: "ask", Skill: "file-editor"},
		{Intent: "ask", RepeatOf: "applied-task"},
		{Intent: "ask", NativeTools: &NativeSelection{Desktop: "window-1"}},
		{Intent: "ask", WorkspaceWriteback: true},
		{NativeTools: &NativeSelection{Browser: "target-token"}},
	} {
		if err := validateTaskEnvelope(task, nil); err == nil {
			t.Fatalf("invalid task envelope was accepted: %+v", task)
		}
	}
	if err := validateTaskEnvelope(Task{Intent: "ask"}, []sandbox.Attachment{{Name: "input.txt", Bytes: []byte("x")}}); err == nil {
		t.Fatal("ask request accepted an attachment")
	}
}

func TestNativeTargetListingRequiresCachedDiscovery(t *testing.T) {
	_, _, h := testApp(t)
	w := request(t, h, "GET", "/api/native-tools/targets?surface=browser", nil)
	if w.Code < 400 {
		t.Fatalf("native target listing ran before a check established discovery: %d %s", w.Code, w.Body)
	}
}

func TestNativeBrokerRejectsUnboundSelection(t *testing.T) {
	_, err := newNativeBroker(context.Background(), liteio.New(t.TempDir()), liteio.NewNativeManager(t.TempDir()), "task-1", NativeSelection{Desktop: "window-1"}, nil)
	if err == nil || !strings.Contains(err.Error(), "selected desktop target is invalid") {
		t.Fatalf("unbound native target was accepted: %v", err)
	}
}

func TestAskAllowsEmptyWorkspaceButRequiresConfiguredModel(t *testing.T) {
	a, _, _ := testApp(t)
	_, err := a.startWithAttachmentLocal(Task{
		Intent: "ask", Engine: "codex", Prompt: "answer a question",
	}, nil, true)
	if err == nil || !strings.Contains(err.Error(), "configure an AI service") {
		t.Fatalf("ask task did not reject unconfigured model before workspace resolution: %v", err)
	}
}

func TestTaskIDReplayBindsIntentAndAttachmentBytes(t *testing.T) {
	a, _, _ := testApp(t)
	first := []sandbox.Attachment{{Name: "offer.txt", Bytes: []byte("price=10")}}
	task := Task{
		ID: "541fcf1a-3b7b-4fb7-921b-cfd59e7b9a21", Intent: "ask", Workspace: "workspace-1",
		Engine: "codex", Prompt: "compare", AttachmentDigest: attachmentDigest(first), Status: "done",
	}
	if err := a.save(task); err != nil {
		t.Fatal(err)
	}
	second := []sandbox.Attachment{{Name: "offer.txt", Bytes: []byte("price=11")}}
	_, err := a.startWithAttachmentLocal(Task{
		ID: task.ID, Intent: "work", Workspace: task.Workspace, Engine: task.Engine, Prompt: task.Prompt,
	}, second, true)
	if err == nil || !strings.Contains(err.Error(), "task id already used") {
		t.Fatalf("reused task ID with changed intent/attachment was accepted: %v", err)
	}
}

func TestExplicitWorkBlocksWhenTaskRuntimeIsMissing(t *testing.T) {
	t.Setenv("LILE_TASK_RUNTIME", "builtin")
	a, _, _ := testApp(t)
	err := a.work(context.Background(), &Task{Intent: "work", ID: "task-1"}, t.TempDir(), provider.Config{NoAuth: true}, nil)
	if err == nil || !strings.Contains(err.Error(), "work intent is blocked") {
		t.Fatalf("explicit work fell back without an executor: %v", err)
	}
}
