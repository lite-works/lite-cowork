package sandbox

import (
	"sync"
	"testing"
	"time"

	"lile/internal/gateway"
)

// fakeBroker records the requests of a task.
type fakeBroker struct {
	mu       sync.Mutex
	paths    []string
	bodies   [][]byte
	response int
	body     []byte
}

func (f *fakeBroker) Handle(path string, body []byte) (int, []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paths = append(f.paths, path)
	f.bodies = append(f.bodies, body)
	return f.response, f.body
}

// TestLiteIOFrameReachesTheBroker checks that a request of the task reaches
// the local capability and that its answer comes back on the same channel.
func TestLiteIOFrameReachesTheBroker(t *testing.T) {
	broker := &fakeBroker{response: 200, body: []byte(`{"text":"ok"}`)}
	task := Task{LiteIO: broker}
	var mu sync.Mutex
	answers := []gateway.Response{}
	send := func(r gateway.Response) error {
		mu.Lock()
		defer mu.Unlock()
		answers = append(answers, r)
		return nil
	}
	frame := struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{ID: 7, Path: "/lite-io/observe", Data: []byte(`{"surface":"desktop"}`)}}
	if !task.liteIOFrame(frame, send) {
		t.Fatal("the frame was not routed")
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(answers) == 1
	})
	mu.Lock()
	answer := answers[0]
	mu.Unlock()
	if answer.ID != 7 || answer.Code != 200 || string(answer.Chunk) != `{"text":"ok"}` {
		t.Fatalf("answer = %+v", answer)
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.paths) != 1 || broker.paths[0] != "/lite-io/observe" {
		t.Fatalf("paths = %v", broker.paths)
	}
	if string(broker.bodies[0]) != `{"surface":"desktop"}` {
		t.Fatalf("bodies = %s", broker.bodies[0])
	}
}

// TestLiteIOFrameStaysOutOfTheGateway checks that a model request is never
// routed to the local capability.
func TestLiteIOFrameStaysOutOfTheGateway(t *testing.T) {
	broker := &fakeBroker{response: 200}
	task := Task{LiteIO: broker}
	send := func(gateway.Response) error { return nil }
	frame := struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{ID: 1, Path: "/v1/messages"}}
	if task.liteIOFrame(frame, send) {
		t.Fatal("a model request was routed to the local capability")
	}
	broker.mu.Lock()
	defer broker.mu.Unlock()
	if len(broker.paths) != 0 {
		t.Fatalf("paths = %v", broker.paths)
	}
}

// TestLiteIOFrameNeedsTheBroker checks that a task without the capability
// never reaches it.
func TestLiteIOFrameNeedsTheBroker(t *testing.T) {
	task := Task{}
	send := func(gateway.Response) error { return nil }
	frame := struct {
		gateway.Request
		Out, Err string
	}{Request: gateway.Request{ID: 1, Path: "/lite-io/act"}}
	if task.liteIOFrame(frame, send) {
		t.Fatal("the request was routed without a broker")
	}
}

// waitFor waits for a condition of the test.
func waitFor(t *testing.T, ready func() bool) {
	t.Helper()
	for i := 0; i < 200; i++ {
		if ready() {
			return
		}
		sleep()
	}
	t.Fatal("the answer did not arrive")
}

func sleep() {
	time.Sleep(5 * time.Millisecond)
}
