package pairing

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

// Windows can reset the socket if the server answers before a second
// client write delivers the POST body. Exercise the actual wire protocol.
func TestBootstrapSplitBodyArrival(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	m, err := New(t.TempDir(), listener.Addr().(*net.TCPAddr).Port)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: m.Wrap(http.NotFoundHandler())}
	defer server.Close()
	go func() { _ = server.Serve(listener) }()
	address := listener.Addr().String()
	conn, err := net.DialTimeout("tcp4", address, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := fmt.Fprintf(conn, "POST /api/bootstrap HTTP/1.1\r\nHost: %s\r\nAuthorization: Bearer %s\r\nContent-Length: 2\r\nConnection: close\r\n\r\n", address, m.Token()); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if _, err := io.WriteString(conn, "{}"); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var body struct{ Token string }
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || !m.consumeBootstrap(body.Token) {
		t.Fatalf("expected usable bootstrap token, status %d", response.StatusCode)
	}
}

// Wait for the handler to finish before checking token issuance. A client
// disconnect by itself says nothing about what the server committed.
func TestBootstrapBodyHandling(t *testing.T) {
	for _, tc := range []struct {
		name   string
		body   io.Reader
		status int
	}{
		{"empty", nil, http.StatusOK},
		{"at limit", strings.NewReader(strings.Repeat(" ", maxJSONBody)), http.StatusOK},
		{"oversized", strings.NewReader(strings.Repeat(" ", maxJSONBody+1)), http.StatusRequestEntityTooLarge},
		{"truncated", io.MultiReader(strings.NewReader("{"), iotest.ErrReader(io.ErrUnexpectedEOF)), http.StatusBadRequest},
		{"unauthorized", iotest.ErrReader(io.ErrUnexpectedEOF), http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, _ := newTestManager(t)
			req := httptest.NewRequest(http.MethodPost, "http://localhost:8080/api/bootstrap", tc.body)
			req.RemoteAddr = "127.0.0.1:41000"
			if tc.status != http.StatusUnauthorized {
				req.Header.Set("Authorization", "Bearer "+m.Token())
			}
			w := httptest.NewRecorder()
			m.Wrap(nil).ServeHTTP(w, req)
			if w.Code != tc.status {
				t.Fatalf("got status %d, want %d", w.Code, tc.status)
			}
			want := 0
			if tc.status == http.StatusOK {
				want = 1
			}
			if got := len(m.bootstraps); got != want {
				t.Fatalf("minted %d tokens, want %d", got, want)
			}
		})
	}
}
