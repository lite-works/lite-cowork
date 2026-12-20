package server

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"net"
	"strings"
	"sync"
	"time"
)

var broker struct {
	sync.Mutex
	windows  map[string]string
	listener net.Listener
	next     string
	until    time.Time
	grants   map[string]string
	instance string
}

func stopApps() {
	broker.Lock()
	defer broker.Unlock()
	if broker.listener != nil {
		broker.listener.Close()
		broker.listener = nil
	}
	broker.until = time.Time{}
	broker.grants = nil
	broker.windows = nil
}
func armApps(id string) error {
	if id != "" && !strings.HasPrefix(id, "file:") && appHash(id) == "" {
		return errors.New("reinstall this app from its signed package")
	}
	broker.Lock()
	defer broker.Unlock()
	if broker.listener == nil {
		u, e := windows.GetCurrentProcessToken().GetTokenUser()
		if e != nil {
			return e
		}
		l, e := winio.ListenPipe(pipeName(), &winio.PipeConfig{SecurityDescriptor: "D:P(A;;GA;;;" + u.User.Sid.String() + ")"})
		if e != nil {
			return e
		}
		broker.listener = l
		broker.windows = map[string]string{}
		broker.grants = map[string]string{}
		go func() {
			for {
				c, e := l.Accept()
				if e != nil {
					return
				}
				go authorize(c)
			}
		}()
	}
	broker.next = id
	broker.until = time.Now().Add(45 * time.Second)
	return nil
}

// composerAllowed reports whether the companion may run a composer turn for
// the application of its grant. Only the companion that holds the open grant
// of this application is allowed.
func composerAllowed(instance, grant, id, digest string) bool {
	broker.Lock()
	defer broker.Unlock()
	return broker.listener != nil && broker.instance == instance &&
		broker.grants[grant] == id+":"+digest
}

func authorize(c net.Conn) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(5 * time.Second))
	if !validPeer(c) {
		return
	}
	enc := json.NewEncoder(c)
	nonce := rand.Text()
	if enc.Encode(nonce) != nil {
		return
	}
	var r struct {
		Nonce, Op, ID, Digest, Instance, Grant string
		Prompt                                 string
		Attachments                            []appAttachment
	}
	if json.NewDecoder(c).Decode(&r) != nil || r.Nonce != nonce || r.Instance == "" {
		return
	}
	if r.Op == "composer" {
		// Only the companion that holds the open grant of this application may
		// ask the host to run a composer turn for it. The check runs without
		// the lock of the broker, so a generation never blocks the other
		// operations of the companion.
		if !composerAllowed(r.Instance, r.Grant, r.ID, r.Digest) {
			return
		}
		// A generation takes longer than the handshake allowance.
		c.SetDeadline(time.Now().Add(3 * time.Minute))
		answer, err := composerBridgeRun(r.ID, r.Prompt, r.Attachments)
		if err != nil {
			enc.Encode(object{"ok": false, "error": err.Error()})
			return
		}
		enc.Encode(object{"ok": true, "text": answer.Text, "model": answer.Model})
		return
	}
	broker.Lock()
	defer broker.Unlock()
	if broker.listener == nil {
		return
	}
	switch r.Op {
	case "claim":
		if r.Grant == "" || time.Now().After(broker.until) {
			return
		}
		broker.until = time.Time{}
		if broker.instance != r.Instance {
			broker.windows = map[string]string{}
			broker.grants = map[string]string{}
		}
		broker.instance = r.Instance
		scope := broker.next
		if strings.HasPrefix(scope, "file:") {
			scope = "file:"
		}
		broker.windows[r.Grant] = scope
		time.AfterFunc(12*time.Hour, func() { broker.Lock(); delete(broker.windows, r.Grant); broker.Unlock() })
		enc.Encode("ok:" + broker.next)
	case "bind":
		if broker.instance != r.Instance || broker.windows[r.Grant] != "file:" || !appKey.MatchString(r.ID) {
			return
		}
		broker.windows[r.Grant] = r.ID
		enc.Encode("ok")
	case "open":
		scope, ok := broker.windows[r.Grant]
		if !ok || (scope != "" && scope != r.ID) {
			return
		}
		if broker.instance != r.Instance || r.Digest == "" || appHash(r.ID) != r.Digest {
			return
		}
		key := rand.Text()
		broker.grants[key] = r.ID + ":" + r.Digest
		enc.Encode(key)

	case "check", "close":
		if broker.instance != r.Instance || broker.grants[r.Grant] != r.ID+":"+r.Digest {
			return
		}
		if r.Op == "close" {
			delete(broker.grants, r.Grant)
		}
		enc.Encode("ok")
	}
}
