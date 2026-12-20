package schedule

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/google/uuid"
	_ "modernc.org/sqlite"
)

// Store keeps the schedule definitions and the run history of this computer.
// Both live in one local database file beside the other host state.
type Store struct {
	db *sql.DB
}

// OpenStore opens or creates the local schedule database.
func OpenStore(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path+"?_txlock=immediate&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS schedules(
   id TEXT PRIMARY KEY,
   info TEXT NOT NULL,
   next_run TEXT,
   last_run TEXT,
   enabled INTEGER NOT NULL DEFAULT 1,
   created TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS runs(
   id TEXT PRIMARY KEY,
   schedule TEXT NOT NULL,
   started TEXT NOT NULL,
   finished TEXT,
   status TEXT NOT NULL,
   error TEXT,
   result TEXT,
   task TEXT
 );
 CREATE TABLE IF NOT EXISTS run_owners(run TEXT PRIMARY KEY,pid INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS by_schedule ON runs(schedule,started);`); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

// Close releases the database handle.
func (s *Store) Close() error { return s.db.Close() }

func encodeTime(t *time.Time) any {
	if t == nil {
		return nil
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func decodeTime(value string) *time.Time {
	if value == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	t = t.Local()
	return &t
}

// List returns every stored schedule, oldest first.
func (s *Store) List() ([]Schedule, error) {
	rows, err := s.db.Query("SELECT info FROM schedules ORDER BY created ASC, rowid ASC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Schedule{}
	for rows.Next() {
		var info string
		if err = rows.Scan(&info); err != nil {
			return nil, err
		}
		var sc Schedule
		if err = json.Unmarshal([]byte(info), &sc); err != nil {
			return nil, err
		}
		list = append(list, sc)
	}
	return list, rows.Err()
}

// Get returns one stored schedule.
func (s *Store) Get(id string) (Schedule, error) {
	return loadSchedule(s.db, id)
}
func loadSchedule(db interface{ QueryRow(string, ...any) *sql.Row }, id string) (Schedule, error) {
	var info string
	err := db.QueryRow("SELECT info FROM schedules WHERE id=?", id).Scan(&info)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return Schedule{}, ErrNotFound
		}
		return Schedule{}, err
	}
	var sc Schedule
	if err = json.Unmarshal([]byte(info), &sc); err != nil {
		return Schedule{}, err
	}
	return sc, nil
}

// Due returns the enabled schedules whose next run is at or before the moment.
func (s *Store) Due(now time.Time) ([]Schedule, error) {
	// RFC3339Nano omits trailing zeroes, so text ordering is unsafe
	// within a second. Compare parsed instants, including legacy rows.
	all, err := s.List()
	if err != nil {
		return nil, err
	}
	due := []Schedule{}
	for _, sc := range all {
		if sc.Enabled && sc.NextRun != nil && !sc.NextRun.After(now) {
			due = append(due, sc)
		}
	}
	sort.SliceStable(due, func(i, j int) bool { return due[i].NextRun.Before(*due[j].NextRun) })
	return due, nil
}

// Create stores a new schedule definition and returns it.
func (s *Store) Create(sc Schedule) (Schedule, error) {
	if sc.ID == "" {
		sc.ID = uuid.NewString()
	}
	if sc.Created.IsZero() {
		sc.Created = time.Now()
	}
	info, err := json.Marshal(sc)
	if err != nil {
		return sc, err
	}
	_, err = s.db.Exec("INSERT INTO schedules(id,info,next_run,last_run,enabled,created) VALUES(?,?,?,?,?,?)",
		sc.ID, string(info), encodeTime(sc.NextRun), encodeTime(sc.LastRun), boolToInt(sc.Enabled), sc.Created.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return sc, err
	}
	return sc, nil
}

// Update replaces a stored schedule definition.
func (s *Store) Update(sc Schedule) error { return storeSchedule(s.db, sc) }
func storeSchedule(db interface {
	Exec(string, ...any) (sql.Result, error)
}, sc Schedule) error {
	info, err := json.Marshal(sc)
	if err != nil {
		return err
	}
	_, err = db.Exec("UPDATE schedules SET info=?, next_run=?, last_run=?, enabled=? WHERE id=?",
		string(info), encodeTime(sc.NextRun), encodeTime(sc.LastRun), boolToInt(sc.Enabled), sc.ID)
	return err
}

// Toggle serializes edits with claims and completions so a stale UI
// snapshot cannot erase a result or restore an old next run.
func (s *Store) Toggle(id string, now time.Time) (Schedule, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Schedule{}, err
	}
	defer tx.Rollback()
	sc, err := loadSchedule(tx, id)
	if err != nil {
		return sc, err
	}
	sc.Enabled = !sc.Enabled
	sc.NextRun = nil
	if sc.Enabled {
		next := FirstRun(New{Cadence: sc.Cadence, Time: sc.Time, Weekday: sc.Weekday}, now)
		sc.NextRun = &next
	}
	if err = storeSchedule(tx, sc); err != nil {
		return sc, err
	}
	return sc, tx.Commit()
}

// Delete removes a schedule and the run history that belongs to it.
func (s *Store) Delete(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec("DELETE FROM run_owners WHERE run IN (SELECT id FROM runs WHERE schedule=?)", id); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM runs WHERE schedule=?", id); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM schedules WHERE id=?", id); err != nil {
		return err
	}
	return tx.Commit()
}

// SaveRun records the start of a run.
func (s *Store) SaveRun(r Run) error {
	if r.ID == "" {
		r.ID = uuid.NewString()
	}
	_, err := s.db.Exec("INSERT INTO runs(id,schedule,started,finished,status,error,result,task) VALUES(?,?,?,?,?,?,?,?)",
		r.ID, r.ScheduleID, r.Started.UTC().Format(time.RFC3339Nano), encodeTime(r.Finished), r.Status, r.Error, r.Result, r.TaskID)
	return err
}

// FinishRun records the end of a run.
func (s *Store) FinishRun(r Run) error {
	_, err := s.db.Exec("UPDATE runs SET finished=?, status=?, error=?, result=?, task=? WHERE id=?",
		encodeTime(r.Finished), r.Status, r.Error, r.Result, r.TaskID, r.ID)
	return err
}

// Runs returns the run history of one schedule, newest first.
func (s *Store) Runs(id string) ([]Run, error) {
	rows, err := s.db.Query("SELECT id,schedule,started,finished,status,error,result,task FROM runs WHERE schedule=? ORDER BY rowid DESC", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Run{}
	for rows.Next() {
		var r Run
		var started string
		var finished sql.NullString
		if err = rows.Scan(&r.ID, &r.ScheduleID, &started, &finished, &r.Status, &r.Error, &r.Result, &r.TaskID); err != nil {
			return nil, err
		}
		r.Started, _ = time.Parse(time.RFC3339Nano, started)
		if finished.Valid {
			r.Finished = decodeTime(finished.String)
		}
		list = append(list, r)
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Started.After(list[j].Started) })
	return list, rows.Err()
}

// InterruptRunningRuns marks the runs that a closed host left behind.
func (s *Store) InterruptRunningRuns() error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.Query("SELECT runs.id,coalesce(pid,0) FROM runs LEFT JOIN run_owners ON runs.id=run_owners.run WHERE status=?", RunRunning)
	if err != nil {
		return err
	}
	defer rows.Close()
	var stale []string
	for rows.Next() {
		var id string
		var pid int
		if err = rows.Scan(&id, &pid); err != nil {
			return err
		}
		if pid == 0 || !ProcessAlive(pid) {
			stale = append(stale, id)
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	now := time.Now()
	for _, id := range stale {
		if _, err = tx.Exec("UPDATE runs SET status=?,error=?,finished=? WHERE id=?", RunInterrupted, "the host closed before this run finished", encodeTime(&now), id); err != nil {
			return err
		}
		if _, err = tx.Exec("DELETE FROM run_owners WHERE run=?", id); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// Transactions begin IMMEDIATE. Read the current definition only after
// acquiring the writer lock, even if two hosts saw the same due row.
func (s *Store) claim(run Run, manual bool) (Schedule, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Schedule{}, err
	}
	defer tx.Rollback()
	sc, err := loadSchedule(tx, run.ScheduleID)
	if err != nil {
		return sc, err
	}
	if !manual && (!sc.Enabled || sc.NextRun == nil || sc.NextRun.After(run.Started)) {
		return sc, ErrRunning
	}
	var busy bool
	if err = tx.QueryRow("SELECT EXISTS(SELECT 1 FROM runs WHERE schedule=? AND status=?)", sc.ID, RunRunning).Scan(&busy); err != nil {
		return sc, err
	}
	if busy {
		return sc, ErrRunning
	}
	next := NextAfter(sc, run.Started)
	sc.NextRun = nil
	if sc.Enabled && !next.IsZero() {
		sc.NextRun = &next
	}
	if err = storeSchedule(tx, sc); err != nil {
		return sc, err
	}
	if _, err = tx.Exec("INSERT INTO runs(id,schedule,started,status,error,result,task) VALUES(?,?,?,?,'','','')", run.ID, sc.ID, encodeTime(&run.Started), RunRunning); err != nil {
		return sc, err
	}
	if _, err = tx.Exec("INSERT INTO run_owners(run,pid) VALUES(?,?)", run.ID, os.Getpid()); err != nil {
		return sc, err
	}
	return sc, tx.Commit()
}

func (s *Store) complete(run Run, flow []FlowStep) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	sc, err := loadSchedule(tx, run.ScheduleID)
	if err != nil {
		return err
	}
	sc.LastRun = &run.Started
	sc.LastError = run.Error
	sc.Result = run.Result
	sc.Flow = flow
	if err = storeSchedule(tx, sc); err != nil {
		return err
	}
	if _, err = tx.Exec("UPDATE runs SET finished=?,status=?,error=?,result=?,task=? WHERE id=?", encodeTime(run.Finished), run.Status, run.Error, run.Result, run.TaskID, run.ID); err != nil {
		return err
	}
	if _, err = tx.Exec("DELETE FROM run_owners WHERE run=?", run.ID); err != nil {
		return err
	}
	return tx.Commit()
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// ErrNotFound marks a schedule that the store does not hold.
var ErrNotFound = errors.New("schedule not found")
