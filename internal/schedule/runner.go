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
type Dispatcher func(sc Schedule) (Outcome, error)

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
	cancel   context.CancelFunc
	wg       sync.WaitGroup
}

// NewRunner builds a runner over a store and a dispatcher.
func NewRunner(store *Store, dispatch Dispatcher) *Runner {
	return &Runner{store: store, dispatch: dispatch, now: time.Now, interval: 20 * time.Second, running: map[string]bool{}}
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
	if err := r.store.InterruptRunningRuns(); err != nil {
		return err
	}
	child, cancel := context.WithCancel(ctx)
	r.mu.Lock()
	r.cancel = cancel
	r.mu.Unlock()
	r.catchUp()
	r.wg.Add(1)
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
	r.cancel = nil
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	r.wg.Wait()
}

// catchUp runs every schedule that missed its run while the host was closed.
// The next run moves forward before the work starts, so one missed run never
// becomes a duplicate.
func (r *Runner) catchUp() {
	due, err := r.store.Due(r.now())
	if err != nil {
		return
	}
	for _, sc := range due {
		r.launch(sc)
	}
}

// tick starts every schedule that is due.
func (r *Runner) tick() {
	due, err := r.store.Due(r.now())
	if err != nil {
		return
	}
	for _, sc := range due {
		r.launch(sc)
	}
}

// launch moves the next run forward and starts the work of one schedule.
func (r *Runner) launch(sc Schedule) bool {
	r.mu.Lock()
	if r.running[sc.ID] {
		r.mu.Unlock()
		return false
	}
	r.running[sc.ID] = true
	r.mu.Unlock()
	if err := r.advance(sc); err != nil {
		r.finish(sc.ID)
		return false
	}
	r.wg.Add(1)
	go func(sc Schedule) {
		defer r.wg.Done()
		defer r.finish(sc.ID)
		r.execute(sc, Run{ID: uuid.NewString(), ScheduleID: sc.ID, Started: r.now(), Status: RunRunning})
	}(sc)
	return true
}

// advance moves the next run past the current moment and stores it.
func (r *Runner) advance(sc Schedule) error {
	next := NextAfter(sc, r.now())
	if next.IsZero() {
		sc.NextRun = nil
	} else {
		sc.NextRun = &next
	}
	return r.store.Update(sc)
}

func (r *Runner) finish(id string) {
	r.mu.Lock()
	delete(r.running, id)
	r.mu.Unlock()
}

// execute performs the work of one run and records it in the run history.
func (r *Runner) execute(sc Schedule, run Run) {
	run.Started = r.now()
	run.Status = RunRunning
	if err := r.store.SaveRun(run); err != nil {
		return
	}
	outcome, err := r.dispatch(sc)
	finished := r.now()
	run.Finished = &finished
	run.TaskID = outcome.TaskID
	run.Result = outcome.Result
	if err != nil {
		run.Status = RunError
		run.Error = err.Error()
	} else {
		run.Status = RunDone
	}
	_ = r.store.FinishRun(run)
	stored, e := r.store.Get(sc.ID)
	if e != nil {
		return
	}
	stored.LastRun = &run.Started
	stored.LastError = run.Error
	stored.Result = outcome.Result
	if len(outcome.Flow) > 0 {
		stored.Flow = outcome.Flow
	}
	_ = r.store.Update(stored)
}

// Trigger starts one run of a schedule on request and returns its record.
// The schedule never runs twice at the same time and the next automatic run
// moves forward, so a manual run cannot be repeated by the timer.
func (r *Runner) Trigger(id string) (Run, error) {
	sc, err := r.store.Get(id)
	if err != nil {
		return Run{}, err
	}
	r.mu.Lock()
	if r.running[id] {
		r.mu.Unlock()
		return Run{}, ErrRunning
	}
	r.running[id] = true
	r.mu.Unlock()
	if err = r.advance(sc); err != nil {
		r.finish(id)
		return Run{}, err
	}
	run := Run{ID: uuid.NewString(), ScheduleID: sc.ID, Started: r.now(), Status: RunRunning}
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		defer r.finish(id)
		r.execute(sc, run)
	}()
	return run, nil
}

// Running reports whether a schedule has a run in flight.
func (r *Runner) Running(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.running[id]
}
