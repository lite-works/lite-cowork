package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

func TestShutdownHostWithIdleNewConnection(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	accepted := make(chan struct{}, 1)
	active := make(chan struct{})
	release := make(chan struct{})
	host := &http.Server{
		ConnState: func(_ net.Conn, state http.ConnState) {
			if state == http.StateNew {
				accepted <- struct{}{}
			}
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			close(active)
			select {
			case <-release:
				_, _ = io.WriteString(w, "drained")
			case <-r.Context().Done():
			}
		}),
	}
	defer host.Close()
	go func() { _ = host.Serve(listener) }()
	address := listener.Addr().String()
	idle, err := net.DialTimeout("tcp4", address, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer idle.Close()
	select {
	case <-accepted:
	case <-time.After(2 * time.Second):
		t.Fatal("preconnected socket was not accepted")
	}

	answered := make(chan string, 1)
	go func() {
		client := http.Client{Timeout: 10 * time.Second}
		response, err := client.Get("http://" + address + "/slow")
		if err != nil {
			answered <- err.Error()
			return
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		answered <- string(body)
	}()
	select {
	case <-active:
	case <-time.After(2 * time.Second):
		t.Fatal("request did not start")
	}
	host.RegisterOnShutdown(func() { close(release) })
	ctx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
	defer cancel()
	if err := host.Shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	if got := <-answered; got != "drained" {
		t.Fatalf("active request returned %q, want drained", got)
	}
	_ = idle.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := idle.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("expected idle connection to close, got %v", err)
	}
}
