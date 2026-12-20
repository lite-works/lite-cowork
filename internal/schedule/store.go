package schedule

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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
	db, err := sql.Open("sqlite", path)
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
	var info string
	err := s.db.QueryRow("SELECT info FROM schedules WHERE id=?", id).Scan(&info)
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
	rows, err := s.db.Query("SELECT info FROM schedules WHERE enabled=1 AND next_run IS NOT NULL AND next_run<=? ORDER BY next_run ASC", now.UTC().Format(time.RFC3339Nano))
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
func (s *Store) Update(sc Schedule) error {
	info, err := json.Marshal(sc)
	if err != nil {
		return err
	}
	_, err = s.db.Exec("UPDATE schedules SET info=?, next_run=?, last_run=?, enabled=? WHERE id=?",
		string(info), encodeTime(sc.NextRun), encodeTime(sc.LastRun), boolToInt(sc.Enabled), sc.ID)
	return err
}

// Delete removes a schedule and the run history that belongs to it.
func (s *Store) Delete(id string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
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
	rows, err := s.db.Query("SELECT id,schedule,started,finished,status,error,result,task FROM runs WHERE schedule=? ORDER BY started DESC", id)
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
	return list, rows.Err()
}

// InterruptRunningRuns marks the runs that a closed host left behind.
func (s *Store) InterruptRunningRuns() error {
	finished := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.Exec("UPDATE runs SET status=?, error=?, finished=? WHERE status=?", RunInterrupted, "the host closed before this run finished", finished, RunRunning)
	return err
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

// ErrNotFound marks a schedule that the store does not hold.
var ErrNotFound = errors.New("schedule not found")
