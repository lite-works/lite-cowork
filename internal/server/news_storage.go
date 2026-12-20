package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// The scoped storage of an app is shared by the app itself and by the
// scheduled run of the host. A plain write replaces the whole value, so the
// in-memory state of the app would silently drop the drafts of a scheduled
// run. The merge below keeps every entry of both values.

// mergeStoredValue merges a new JSON value into the stored one of an app key
// and writes the result in one transaction, so a concurrent write of the app
// or of a scheduled run cannot be lost.
func mergeStoredValue(db *sql.DB, appID, key string, next json.RawMessage) (json.RawMessage, error) {
	if db == nil {
		return nil, errors.New("the storage of the host is unavailable")
	}
	if !validStorageKey(key) {
		return nil, errors.New("the storage key is not valid")
	}
	if len(next) == 0 || len(next) > maxCapabilityBody || !json.Valid(next) {
		return nil, errors.New("the stored value is not valid")
	}
	tx, err := db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		return nil, err
	}
	if key == "newsroom:v2:draft-index" {
		var ids []string
		if err = json.Unmarshal(next, &ids); err != nil || ids == nil {
			return nil, errors.New("invalid draft index")
		}
		if err = mergeDraftIndex(tx, appID, key, ids); err != nil {
			return nil, err
		}
		return next, tx.Commit()
	}
	var raw string
	var stored any
	err = tx.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, key).Scan(&raw)
	if err == nil {
		if json.Unmarshal([]byte(raw), &stored) != nil {
			stored = nil
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var incoming any
	if err = json.Unmarshal(next, &incoming); err != nil {
		return nil, err
	}
	merged, err := json.Marshal(mergeStoredValues(stored, incoming))
	if err != nil {
		return nil, err
	}
	if len(merged) > maxCapabilityBody {
		return nil, fmt.Errorf("the stored value would grow beyond %d bytes", maxCapabilityBody)
	}
	if _, err = tx.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value", appID, key, string(merged)); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return merged, nil
}

// mergeStoredValues merges two decoded JSON values. Objects keep the keys of
// both sides, arrays keep the entries of both sides and merge the entries
// that share an identity, and every other value is taken from the new side.
func mergeStoredValues(stored, next any) any {
	switch value := next.(type) {
	case map[string]any:
		previous, ok := stored.(map[string]any)
		if !ok {
			return value
		}
		result := map[string]any{}
		for name, item := range previous {
			result[name] = item
		}
		for name, item := range value {
			if existing, found := result[name]; found {
				result[name] = mergeStoredValues(existing, item)
			} else {
				result[name] = item
			}
		}
		return result
	case []any:
		previous, ok := stored.([]any)
		if !ok {
			return value
		}
		result := []any{}
		positions := map[string]int{}
		for _, item := range previous {
			identity := identityOfValue(item)
			positions[identity] = len(result)
			result = append(result, item)
		}
		for _, item := range value {
			identity := identityOfValue(item)
			at, found := positions[identity]
			if !found {
				positions[identity] = len(result)
				result = append(result, item)
				continue
			}
			base, override := olderEntry(result[at], item)
			result[at] = mergeStoredValues(base, override)
		}
		return result
	default:
		return value
	}
}

// identityOfValue names the entry of an array, so both sides of a merge find
// the same entry again.
func identityOfValue(value any) string {
	if object, ok := value.(map[string]any); ok {
		if id, ok := object["id"].(string); ok && id != "" {
			return "id:" + id
		}
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return fmt.Sprintf("%v", value)
	}
	return "json:" + string(encoded)
}

// olderEntry puts the older of two entries first, so the newer one wins the
// fields both of them carry.
func olderEntry(first, second any) (any, any) {
	firstAt, firstOK := entryTime(first)
	secondAt, secondOK := entryTime(second)
	if firstOK && secondOK && firstAt != secondAt {
		if firstAt < secondAt {
			return first, second
		}
		return second, first
	}
	return first, second
}

// entryTime reads the moment of an entry, so a fresher entry wins the fields
// both of them carry.
func entryTime(value any) (string, bool) {
	object, ok := value.(map[string]any)
	if !ok {
		return "", false
	}
	for _, name := range []string{"capturedAt", "updatedAt", "publishedAt", "at"} {
		if moment, ok := object[name].(string); ok && moment != "" {
			return moment, true
		}
	}
	return "", false
}

// storedValue reads the stored JSON value of an app key.
func storedValue(db *sql.DB, appID, key string) (json.RawMessage, bool, error) {
	if !validStorageKey(key) {
		return nil, false, errors.New("the storage key is not valid")
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		return nil, false, err
	}
	var raw string
	err := db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return json.RawMessage(raw), true, nil
}

// validAutomationStorageKey accepts the keys of the scoped storage of an app.
func validAutomationStorageKey(key string) bool {
	return validStorageKey(key) && !strings.ContainsAny(key, "\x00")
}
func (s hostStorage) CreateDraft(appID, base, id string, record json.RawMessage) (bool, error) {
	key := base + ":draft:" + id
	if appID != "news" || base != "newsroom:v2" || id == "" || !validAutomationStorageKey(key) || !json.Valid(record) || len(record) > maxCapabilityBody {
		return false, errors.New("invalid scheduled draft")
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	// The first write reserves the SQLite writer before reading the index.
	result, err := tx.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO NOTHING", appID, key, string(record))
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if err = mergeDraftIndex(tx, appID, base+":draft-index", []string{id}); err != nil {
		return false, err
	}
	return n == 1, tx.Commit()
}

func mergeDraftIndex(tx *sql.Tx, appID, key string, ids []string) error {
	if _, err := tx.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,'[]') ON CONFLICT(app_id,key) DO NOTHING", appID, key); err != nil {
		return err
	}
	var raw string
	if err := tx.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, key).Scan(&raw); err != nil {
		return err
	}
	var previous []string
	if err := json.Unmarshal([]byte(raw), &previous); err != nil || previous == nil {
		return errors.New("invalid stored draft index")
	}
	seen := map[string]bool{}
	merged := []string{}
	for _, id := range append(ids, previous...) {
		if !seen[id] {
			seen[id] = true
			merged = append(merged, id)
		}
	}
	data, err := json.Marshal(merged)
	if err != nil || len(data) > maxCapabilityBody {
		return errors.New("invalid merged draft index")
	}
	_, err = tx.Exec("UPDATE miniapp_storage SET value=? WHERE app_id=? AND key=?", string(data), appID, key)
	return err
}
