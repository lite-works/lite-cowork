package sandbox

import (
	"context"
	"encoding/json"
	"sync"

	"lile/internal/gateway"
	"lile/internal/provider"
)

// EmitBilling reports the billing metadata of the calls of a task as its own
// events. The event holds the reported cost and the generation identifier
// only, never a prompt and never a credential.
func EmitBilling(emit func(string, string), records []provider.Billing) {
	if emit == nil {
		return
	}
	for _, record := range records {
		payload, err := json.Marshal(record)
		if err != nil {
			continue
		}
		emit("billing", string(payload))
	}
}

// modelRequests runs the accepted model requests of one task. It keeps the
// concurrency limit of the task and lets the caller drain the accepted
// requests, so a late outcome of a concurrent call is never lost.
type modelRequests struct {
	mu      sync.Mutex
	closing bool
	limit   chan struct{}
	wg      sync.WaitGroup
}

// newModelRequests returns a tracker that runs at most limit requests at the
// same time.
func newModelRequests(limit int) *modelRequests {
	return &modelRequests{limit: make(chan struct{}, limit)}
}

// start runs one accepted request in its own goroutine. It reports false when
// the concurrency limit is reached and the request must be refused.
func (m *modelRequests) start(handle func()) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closing {
		return false
	}
	select {
	case m.limit <- struct{}{}:
	default:
		return false
	}
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer func() { <-m.limit }()
		handle()
	}()
	return true
}

// serve runs one request of the task in its own goroutine. It reports false
// when the concurrency limit is reached and the request must be refused.
func (m *modelRequests) serve(ctx context.Context, p *gateway.Proxy, r gateway.Request, send func(gateway.Response) error) bool {
	return m.start(func() { p.Serve(ctx, r, send) })
}

// drain waits until every accepted request reported its outcome. It is called
// after the task stopped and before the billing snapshot is taken. The tracker
// is closed before it waits, so no request is accepted while the task drains
// and the wait itself never holds the lock.
func (m *modelRequests) drain() {
	m.mu.Lock()
	m.closing = true
	m.mu.Unlock()
	m.wg.Wait()
}

// billingLog collects the billing metadata reported by the model calls of one
// task. The snapshot is taken after the accepted requests are drained, so it
// holds the record of every call that finished.
type billingLog struct {
	mu      sync.Mutex
	records []provider.Billing
}

// add keeps the billing metadata of one model call.
func (b *billingLog) add(record provider.Billing) {
	b.mu.Lock()
	b.records = append(b.records, record)
	b.mu.Unlock()
}

// snapshot returns the billing metadata collected so far in call order.
func (b *billingLog) snapshot() []provider.Billing {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]provider.Billing(nil), b.records...)
}
