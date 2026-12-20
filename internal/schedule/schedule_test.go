package schedule

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestParseTimeOfDay(t *testing.T) {
	if _, _, ok := ParseTimeOfDay("08:30"); !ok {
		t.Fatal("08:30 should be valid")
	}
	if _, _, ok := ParseTimeOfDay("24:00"); ok {
		t.Fatal("24:00 should be rejected")
	}
	if _, _, ok := ParseTimeOfDay("8"); ok {
		t.Fatal("8 should be rejected")
	}
}

func TestNextAfterDailyAndWeekly(t *testing.T) {
	from := time.Date(2026, 3, 2, 9, 0, 0, 0, time.Local) // a Monday
	daily := Schedule{Cadence: CadenceDaily, Time: "08:00"}
	next := NextAfter(daily, from)
	if next.Day() != 3 || next.Hour() != 8 {
		t.Fatalf("daily next run = %v", next)
	}
	weekly := Schedule{Cadence: CadenceWeekly, Time: "08:00", Weekday: int(from.Weekday())}
	next = NextAfter(weekly, from)
	if next.Day() != 9 {
		t.Fatalf("weekly next run = %v", next)
	}
	once := Schedule{Cadence: CadenceOnce, Time: "08:00"}
	if !NextAfter(once, from).IsZero() {
		t.Fatal("a one time schedule has no further run")
	}
}

func TestValidateRejectsIncompleteDefinitions(t *testing.T) {
	if _, err := (New{Kind: KindPrompt, Cadence: CadenceDaily, Time: "08:00"}).Validate(); err == nil {
		t.Fatal("a prompt schedule without a prompt should be rejected")
	}
	if _, err := (New{Name: "x", Kind: KindApp, Cadence: CadenceDaily, Time: "08:00"}).Validate(); err == nil {
		t.Fatal("an app schedule without an app should be rejected")
	}
	if _, err := (New{Name: "x", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "8:00"}).Validate(); err == nil {
		t.Fatal("an invalid time should be rejected")
	}
	definition, err := (New{Name: " x ", Kind: KindPrompt, Prompt: " p ", Cadence: "", Time: "08:00", Enabled: true}).Validate()
	if err != nil || definition.Name != "x" || definition.Prompt != "p" || definition.Cadence != CadenceDaily {
		t.Fatalf("validate = %+v, err %v", definition, err)
	}
}

func testStore(t *testing.T) *Store {
	t.Helper()
	store, err := OpenStore(filepath.Join(t.TempDir(), "schedules.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	return store
}

func TestStoreKeepsSchedulesAndRuns(t *testing.T) {
	store := testStore(t)
	next := time.Now().Add(time.Hour)
	created, err := store.Create(Schedule{Name: "daily news", Kind: KindApp, AppID: "news", Action: "daily-news", Cadence: CadenceDaily, Time: "08:00", Enabled: true, NextRun: &next})
	if err != nil {
		t.Fatal(err)
	}
	list, err := store.List()
	if err != nil || len(list) != 1 || list[0].Name != "daily news" {
		t.Fatalf("list = %+v, err %v", list, err)
	}
	got, err := store.Get(created.ID)
	if err != nil || got.NextRun == nil || !got.NextRun.Equal(next) {
		t.Fatalf("get = %+v, err %v", got, err)
	}
	if _, err = store.Get("missing"); err != ErrNotFound {
		t.Fatalf("missing schedule error = %v", err)
	}
	run := Run{ID: "run-1", ScheduleID: created.ID, Started: time.Now(), Status: RunRunning}
	if err = store.SaveRun(run); err != nil {
		t.Fatal(err)
	}
	finished := time.Now()
	run.Finished = &finished
	run.Status = RunDone
	run.Result = "5 stories"
	if err = store.FinishRun(run); err != nil {
		t.Fatal(err)
	}
	runs, err := store.Runs(created.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != RunDone || runs[0].Result != "5 stories" {
		t.Fatalf("runs = %+v, err %v", runs, err)
	}
	if err = store.Delete(created.ID); err != nil {
		t.Fatal(err)
	}
	list, err = store.List()
	if err != nil || len(list) != 0 {
		t.Fatalf("list after delete = %+v, err %v", list, err)
	}
	runs, err = store.Runs(created.ID)
	if err != nil || len(runs) != 0 {
		t.Fatalf("runs after delete = %+v, err %v", runs, err)
	}
}

func TestStoreReadsUnfinishedRun(t *testing.T) {
	store := testStore(t)
	sc, err := store.Create(Schedule{Name: "x", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "08:00", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if err = store.SaveRun(Run{ID: "run-1", ScheduleID: sc.ID, Started: time.Now(), Status: RunRunning}); err != nil {
		t.Fatal(err)
	}
	runs, err := store.Runs(sc.ID)
	if err != nil || len(runs) != 1 {
		t.Fatalf("runs = %+v, err %v", runs, err)
	}
	if runs[0].Status != RunRunning || runs[0].Finished != nil {
		t.Fatalf("unfinished run = %+v, want status %s and no finish time", runs[0], RunRunning)
	}
}

func TestStoreMarksInterruptedRuns(t *testing.T) {
	store := testStore(t)
	sc, err := store.Create(Schedule{Name: "x", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "08:00", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if err = store.SaveRun(Run{ID: "run-1", ScheduleID: sc.ID, Started: time.Now(), Status: RunRunning}); err != nil {
		t.Fatal(err)
	}
	if err = store.InterruptRunningRuns(); err != nil {
		t.Fatal(err)
	}
	runs, err := store.Runs(sc.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != RunInterrupted {
		t.Fatalf("runs = %+v, err %v", runs, err)
	}
}

func TestRunnerCatchesUpMissedRunOnce(t *testing.T) {
	store := testStore(t)
	past := time.Now().Add(-time.Hour)
	sc, err := store.Create(Schedule{Name: "missed", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "08:00", Enabled: true, NextRun: &past})
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	calls := 0
	release := make(chan struct{})
	runner := NewRunner(store, func(context.Context, Schedule) (Outcome, error) {
		mu.Lock()
		calls++
		mu.Unlock()
		<-release
		return Outcome{Result: "done"}, nil
	})
	runner.SetInterval(time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err = runner.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer runner.Stop()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		count := calls
		mu.Unlock()
		if count > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the missed run did not start")
		}
		time.Sleep(20 * time.Millisecond)
	}
	// A second check must not start the same run again.
	runner.tick()
	time.Sleep(200 * time.Millisecond)
	mu.Lock()
	count := calls
	mu.Unlock()
	if count != 1 {
		t.Fatalf("dispatch calls = %d, want 1", count)
	}
	close(release)
	var stored Schedule
	deadline = time.Now().Add(5 * time.Second)
	for {
		stored, err = store.Get(sc.ID)
		if err != nil {
			t.Fatal(err)
		}
		if stored.LastRun != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the run did not finish")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if stored.NextRun == nil || !stored.NextRun.After(time.Now()) {
		t.Fatalf("next run = %v", stored.NextRun)
	}
	if stored.Result != "done" || stored.LastRun == nil {
		t.Fatalf("stored schedule = %+v", stored)
	}
}

func TestRunnerRefusesOverlappingRuns(t *testing.T) {
	store := testStore(t)
	now := time.Now()
	sc, err := store.Create(Schedule{Name: "busy", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "08:00", Enabled: true, NextRun: &now})
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	runner := NewRunner(store, func(context.Context, Schedule) (Outcome, error) {
		<-release
		return Outcome{}, nil
	})
	runner.SetInterval(time.Hour)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err = runner.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer runner.Stop()
	deadline := time.Now().Add(5 * time.Second)
	for !runner.Running(sc.ID) {
		if time.Now().After(deadline) {
			t.Fatal("the run did not start")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err = runner.Trigger(sc.ID); err != ErrRunning {
		t.Fatalf("trigger during a run = %v", err)
	}
	close(release)
}

func TestRunnerTriggerRecordsRunHistory(t *testing.T) {
	store := testStore(t)
	sc, err := store.Create(Schedule{Name: "manual", Kind: KindPrompt, Prompt: "p", Cadence: CadenceDaily, Time: "08:00", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	runner := NewRunner(store, func(context.Context, Schedule) (Outcome, error) { return Outcome{Result: "ok"}, nil })
	if _, err = runner.Trigger(sc.ID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		runs, e := store.Runs(sc.ID)
		if e != nil {
			t.Fatal(e)
		}
		if len(runs) == 1 && runs[0].Status == RunDone {
			if runs[0].Finished == nil {
				t.Fatalf("finished run has no finish time: %+v", runs[0])
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("run history = %+v", runs)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestMain(m *testing.M) {
	os.Exit(m.Run())
}

func TestSchedulerConcurrentOwnersAndShutdown(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shared.sqlite")
	first, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	now := time.Now().Truncate(time.Second)
	sc, err := first.Create(Schedule{Enabled: true, Time: "08:00", Cadence: CadenceDaily, NextRun: &now})
	if err != nil {
		t.Fatal(err)
	}
	for _, delta := range []time.Duration{-1, 0, 1, 500 * time.Millisecond} {
		due, err := second.Due(now.Add(delta))
		if err != nil || (len(due) == 1) != (delta >= 0) {
			t.Fatalf("delta %s due=%v err=%v", delta, due, err)
		}
	}
	started := make(chan struct{}, 2)
	dispatch := func(ctx context.Context, _ Schedule) (Outcome, error) {
		started <- struct{}{}
		<-ctx.Done()
		return Outcome{}, ctx.Err()
	}
	r1, r2 := NewRunner(first, dispatch), NewRunner(second, dispatch)
	for _, r := range []*Runner{r1, r2} {
		if err = r.Start(context.Background()); err != nil {
			t.Fatal(err)
		}
		defer r.Stop()
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("no run")
	}
	if _, err = r2.Trigger(sc.ID); err != ErrRunning {
		t.Fatalf("second owner claimed active task: %v", err)
	}
	runs, err := second.Runs(sc.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != RunRunning {
		t.Fatalf("startup damaged run: %v %v", runs, err)
	}
	r1.Stop()
	r2.tick()
	runs, err = second.Runs(sc.ID)
	if err != nil || len(runs) != 1 || runs[0].Status != RunInterrupted {
		t.Fatalf("shutdown failed: %v %v", runs, err)
	}
	if _, err = r1.Trigger(sc.ID); err != context.Canceled {
		t.Fatalf("trigger after stop: %v", err)
	}
}
