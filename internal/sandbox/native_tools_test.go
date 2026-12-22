package sandbox

import (
	"sync"
	"testing"
	"time"

	"lile/internal/gateway"
)

type fakeNativeBroker struct {
	mu       sync.Mutex
	paths    []string
	response int
	body     []byte
}

func (f *fakeNativeBroker) Handle(path string, _ []byte) (int, []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paths = append(f.paths, path)
	return f.response, f.body
}

func TestNativeToolsFrameRoutesOnlyBoundPaths(t *testing.T) {
	broker := &fakeNativeBroker{response: 200, body: []byte(`{"tools":[]}`)}
	task := Task{NativeTools: broker}
	var mu sync.Mutex
	answers := []gateway.Response{}
	send := func(r gateway.Response) error { mu.Lock(); defer mu.Unlock(); answers = append(answers, r); return nil }
	frame := struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{ID: 7, Path: "/native-tools/list"}}
	if !task.nativeToolsFrame(frame, send) {
		t.Fatal("native list was not routed")
	}
	deadline := time.After(time.Second)
	for {
		mu.Lock()
		ready := len(answers) == 1
		mu.Unlock()
		if ready {
			break
		}
		select {
		case <-deadline:
			t.Fatal("native response did not arrive")
		case <-time.After(time.Millisecond):
		}
	}
	mu.Lock()
	answer := answers[0]
	mu.Unlock()
	if answer.ID != 7 || answer.Code != 200 || string(answer.Chunk) != `{"tools":[]}` {
		t.Fatalf("answer = %+v", answer)
	}
	if task.nativeToolsFrame(struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{ID: 8, Path: "/v1/messages"}}, send) {
		t.Fatal("model traffic was routed to native tools")
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.paths) != 1 || broker.paths[0] != "/native-tools/list" {
		t.Fatalf("paths = %v", broker.paths)
	}
}

func TestNativeToolsFrameFailsClosedWithoutBroker(t *testing.T) {
	task := Task{}
	frame := struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{Path: "/native-tools/call"}}
	if task.nativeToolsFrame(frame, func(gateway.Response) error { return nil }) {
		t.Fatal("native call routed without broker")
	}
}
