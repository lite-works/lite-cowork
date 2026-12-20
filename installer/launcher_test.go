//go:build windows

package main

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLocalInstallCheck(t *testing.T) {
	for _, port := range []string{"-1", "0", "65536", "abc", "17841/api"} {
		if code := loopback(port); code != invalidPort {
			t.Fatalf("port %q code %d", port, code)
		}
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	_, port, _ := net.SplitHostPort(l.Addr().String())
	if code := loopback(port); code != occupiedPort && code != bindFailed {
		t.Fatalf("occupied port code %d", code)
	}
	l.Close()
	if code := loopback(port); code != 0 {
		t.Fatalf("free port code %d", code)
	}
	if code := loopback(port); code != 0 {
		t.Fatalf("port remained bound: %d", code)
	}
}

func TestAnonymousServiceCheck(t *testing.T) {
	dir := t.TempDir()
	if msg := serviceCheck(dir); !strings.Contains(msg, "No AI service") {
		t.Fatal(msg)
	}
	var requests atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != "HEAD" || r.RequestURI != "/" || r.ContentLength != 0 {
			t.Errorf("unexpected request %s %s", r.Method, r.RequestURI)
		}
		for _, field := range []string{"Authorization", "X-API-Key", "Proxy-Authorization", "Cookie"} {
			if r.Header.Get(field) != "" {
				t.Errorf("sent %s", field)
			}
		}
		http.Redirect(w, r, "/do-not-follow", http.StatusFound)
	}))
	defer s.Close()
	save := func(base string) {
		data := fmt.Sprintf(`{"key":"private-test-secret","config":{"provider":"openai","baseUrl":%q,"model":"demo","protocol":"chat"}}`, base)
		if err := os.WriteFile(filepath.Join(dir, "provider.json"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	save(s.URL + "/private-path/v1")
	msg := serviceCheck(dir)
	if !strings.Contains(msg, "302") || strings.Contains(msg, "private") || requests.Load() != 1 {
		t.Fatalf("unexpected diagnostic %q count %d", msg, requests.Load())
	}
	save(strings.Replace(s.URL, "http://", "http://user:private@", 1))
	if msg = serviceCheck(dir); strings.Contains(msg, "private") || requests.Load() != 1 {
		t.Fatalf("invalid destination reached: %q", msg)
	}
	s.Close()
	save(s.URL)
	if msg = serviceCheck(dir); !strings.Contains(msg, "Could not connect") {
		t.Fatal(msg)
	}
}
