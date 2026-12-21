package server

import (
	"net"
	"testing"
)

// stubListener is a listener that never accepts a connection. It only marks
// the broker as listening.
type stubListener struct{}

func (stubListener) Accept() (net.Conn, error) { return nil, net.ErrClosed }
func (stubListener) Close() error              { return nil }
func (stubListener) Addr() net.Addr            { return &net.TCPAddr{} }

func TestComposerAllowedNeedsTheOpenGrant(t *testing.T) {
	broker.Lock()
	previousListener := broker.listener
	previousInstance := broker.instance
	previousGrants := broker.grants
	broker.listener = stubListener{}
	broker.instance = "instance-1"
	broker.grants = map[string]string{"grant-1": "news:digest-1"}
	broker.Unlock()
	t.Cleanup(func() {
		broker.Lock()
		broker.listener = previousListener
		broker.instance = previousInstance
		broker.grants = previousGrants
		broker.Unlock()
	})

	if !composerAllowed("instance-1", "grant-1", "news", "digest-1") {
		t.Fatal("the holder of the open grant was refused")
	}
	if composerAllowed("instance-2", "grant-1", "news", "digest-1") {
		t.Fatal("another instance was allowed")
	}
	if composerAllowed("instance-1", "grant-1", "ordering", "digest-1") {
		t.Fatal("another application was allowed")
	}
	if composerAllowed("instance-1", "grant-1", "news", "other-digest") {
		t.Fatal("another package digest was allowed")
	}
	if composerAllowed("instance-1", "grant-2", "news", "digest-1") {
		t.Fatal("an unknown grant was allowed")
	}
	broker.Lock()
	broker.listener = nil
	broker.Unlock()
	if composerAllowed("instance-1", "grant-1", "news", "digest-1") {
		t.Fatal("a stopped host answered")
	}
}
