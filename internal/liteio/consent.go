package liteio

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// A private directory belongs to one host process and never enters the container.
// Reply only to the nonce and exact action the user just approved.
func (b *Broker) authorize(client *mcpClient, action map[string]any) (map[string]any, error) {
	type result struct {
		data map[string]any
		err  error
	}
	replies := make(chan result, 1)
	go func() {
		data, err := client.call(b.ctx, "host_authorize", action)
		replies <- result{data, err}
	}()
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(45 * time.Second)
	defer timeout.Stop()
	var answered bool
	for {
		select {
		case <-b.ctx.Done():
			return nil, context.Canceled
		case <-timeout.C:
			b.cancel()
			return nil, errors.New("Lite IO consent timed out")
		case r := <-replies:
			if r.err == nil && !answered {
				b.cancel()
				return nil, errors.New("Lite IO consent handshake missing")
			}
			return r.data, r.err
		case <-ticker.C:
			if answered {
				continue
			}
			entries, err := os.ReadDir(b.consent)
			if err != nil {
				b.cancel()
				return nil, err
			}
			for _, e := range entries {
				if !strings.HasPrefix(e.Name(), "request-") || !strings.HasSuffix(e.Name(), ".json") {
					continue
				}
				nonce := strings.TrimSuffix(strings.TrimPrefix(e.Name(), "request-"), ".json")
				data, err := os.ReadFile(filepath.Join(b.consent, e.Name()))
				var req map[string]any
				if err != nil || json.Unmarshal(data, &req) != nil || req["request_id"] != nonce ||
					req["surface"] != action["surface"] || req["action"] != action["action"] ||
					req["target"] != action["target"] || req["value"] != action["value"] || !b.allowed(action["surface"].(string)) {
					b.cancel()
					return nil, errors.New("Lite IO permission request changed")
				}
				reply := filepath.Join(b.consent, "response-"+nonce+".json")
				if err := writeJSON(reply, map[string]string{"request_id": nonce, "decision": "allow"}); err != nil {
					b.cancel()
					return nil, err
				}
				answered = true
				break
			}
		}
	}
}
