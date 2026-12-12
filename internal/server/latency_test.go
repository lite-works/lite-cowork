package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// Measure POST through the real JSON route and independently confirm that the
// acknowledged ID is committed. A fresh profile without a key never bills a
// model. The asynchronous execution error is deliberately outside the timing.
func TestWarmLocalSubmission(t *testing.T) {
	d := t.TempDir()
	a, err := Open(filepath.Join(d, "data"), func() {})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	host := httptest.NewServer(a.Handler(fstest.MapFS{}))
	defer host.Close()
	var samples []time.Duration
	for n := 0; n < 31; n++ {
		body := strings.NewReader(`{"workspace":"` + project.ID + `","prompt":"test","engine":"claude"}`)
		start := time.Now()
		response, e := host.Client().Post(host.URL+"/api/tasks", "application/json", body)
		if e != nil {
			t.Fatal(e)
		}
		var task Task
		e = json.NewDecoder(response.Body).Decode(&task)
		elapsed := time.Since(start)
		response.Body.Close()
		if e != nil || response.StatusCode != http.StatusOK || task.ID == "" {
			t.Fatal(e, response.Status, task)
		}
		if _, e := a.task(task.ID); e != nil {
			t.Fatal("not persisted", e)
		}
		if n > 0 {
			samples = append(samples, elapsed)
		}
		for {
			a.mu.Lock()
			count := len(a.running)
			a.mu.Unlock()
			if count == 0 {
				break
			}
			if time.Since(start) > 5*time.Second {
				t.Fatal("missing-credential task did not stop")
			}
			time.Sleep(time.Millisecond)
		}
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	t.Logf("30 warm POSTs via loopback with no credential, excluding model. Median %v p95 %v", samples[14], samples[28])
}
