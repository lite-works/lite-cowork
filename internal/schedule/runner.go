package schedule

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
)

// Outcome is the visible result of one scheduled run.
type Outcome struct {
	Result string
	Flow   []FlowStep
	TaskID string
}

// Dispatcher performs the work of one schedule. The host supplies it, because
// running a prompt needs the task engine and running an app action needs the
// app bridge.
type Dispatcher func(ctx context.Context, sc Schedule) (Outcome, error)

// ErrRunning marks a schedule that already has a run in flight.
var ErrRunning = errors.New("this schedule is already running")

// Runner fires schedules while the host is open. It also catches up one
// missed run of every schedule when the host starts again.
type Runner struct {
	store    *Store
	dispatch Dispatcher
	now      func() time.Time
	interval time.Duration
	mu       sync.Mutex
	running  map[string]bool
	ctx      context.Context
	cancel   context.CancelFunc
	stopped  bool
	wg       sync.WaitGroup
}

// NewRunner builds a runner over a store and a dispatcher.
func NewRunner(store *Store, dispatch Dispatcher) *Runner {
	return &Runner{ctx: context.Background(), store: store, dispatch: dispatch, now: time.Now, interval: 20 * time.Second, running: map[string]bool{}}
}

// SetClock replaces the clock, for tests.
func (r *Runner) SetClock(now func() time.Time) { r.now = now }

// SetInterval replaces the check interval, for tests.
func (r *Runner) SetInterval(d time.Duration) {
	if d > 0 {
		r.interval = d
	}
}

// Start catches up missed runs and then keeps the timer until the context ends.
func (r *Runner) Start(ctx context.Context) error {
	if r.store == nil {
		return errors.New("the schedule store is unavailable")
	}
	r.mu.Lock()
	if r.cancel != nil || r.stopped {
		r.mu.Unlock()
		return errors.New("scheduler already started or stopped")
	}
	if err := r.store.InterruptRunningRuns(); err != nil {
		r.mu.Unlock()
		return err
	}
	child, cancel := context.WithCancel(ctx)
	r.ctx = child
	r.wg.Add(1)
	r.cancel = cancel
	r.mu.Unlock()
	r.tick()
	go func() {
		defer r.wg.Done()
		ticker := time.NewTicker(r.interval)
		defer ticker.Stop()
		for {
			select {
			case <-child.Done():
				return
			case <-ticker.C:
				r.tick()
			}
		}
	}()
	return nil
}

// Stop ends the timer and waits for the running work.
func (r *Runner) Stop() {
	r.mu.Lock()
	cancel := r.cancel
	r.stopped = true
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.wg.Wait()
}

// tick starts every schedule that is due.
func (r *Runner) tick() {
	due, err := r.store.Due(r.now())
	if err != nil {
		return
	}
	for _, sc := range due {
		_, _ = r.launch(sc.ID, false)
	}
}

// Claim and persist the next run before dispatching work. Stop and launch
// share the same lock so no worker can join after shutdown begins.
func (r *Runner) launch(id string, manual bool) (Run, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped || r.ctx.Err() != nil {
		return Run{}, context.Canceled
	}
	if r.running[id] {
		return Run{}, ErrRunning
	}
	run := Run{ID: uuid.NewString(), ScheduleID: id, Started: r.now(), Status: RunRunning}
	sc, err := r.store.claim(run, manual)
	if err != nil {
		return Run{}, err
	}
	r.running[id] = true
	ctx := r.ctx
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		defer r.finish(id)
		r.execute(ctx, sc, run)
	}()
	return run, nil
}

func (r *Runner) finish(id string) {
	r.mu.Lock()
	delete(r.running, id)
	r.mu.Unlock()
}

// execute performs the work of one run and records it in the run history.
func (r *Runner) execute(ctx context.Context, sc Schedule, run Run) {
	outcome, err := r.dispatch(ctx, sc)
	finished := r.now()
	run.Finished = &finished
	run.TaskID = outcome.TaskID
	run.Result = outcome.Result
	if ctx.Err() != nil && err != nil {
		run.Status = RunInterrupted
		run.Error = "the host closed before this run finished"
	} else if err != nil {
		run.Status = RunError
		run.Error = err.Error()
	} else {
		run.Status = RunDone
	}
	_ = r.store.complete(run, outcome.Flow)
}

// Trigger starts a manual run and advances the next automatic run.
func (r *Runner) Trigger(id string) (Run, error) { return r.launch(id, true) }

// Running reports whether a schedule has a run in flight.
func (r *Runner) Running(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.running[id]
}
