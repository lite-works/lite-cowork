package server

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

var errStorageConflict = errors.New("storage value changed after it was read")

func storageDigest(raw string, exists bool) string {
	if !exists {
		return "missing"
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(raw)))
}

func (s *liteSession) rememberStorageRead(key, digest string) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	if s.storageReads == nil {
		s.storageReads = make(map[string]string)
	}
	s.storageReads[key] = digest
}

func (s *liteSession) expectedStorageRead(key string) (string, bool) {
	s.storageMu.Lock()
	defer s.storageMu.Unlock()
	digest, ok := s.storageReads[key]
	return digest, ok
}

// setStoredValueCAS atomically checks a session's last read before replacing
// the shared value. Sessions that have never read a key keep legacy write behavior.
func (s *liteSession) setStoredValueCAS(db *sql.DB, key, value string) error {
	expected, checked := s.expectedStorageRead(key)
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`CREATE TABLE IF NOT EXISTS miniapp_storage(app_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(app_id,key))`); err != nil {
		return err
	}
	var current string
	err = tx.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", s.id, key).Scan(&current)
	exists := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if checked && storageDigest(current, exists) != expected {
		return errStorageConflict
	}
	if _, err = tx.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value", s.id, key, value); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.rememberStorageRead(key, storageDigest(value, true))
	return nil
}

// Versioned operations carry the caller's observed version explicitly. Reading
// another key or refreshing the same key cannot advance a pending write.
func readVersionedStoredValue(db *sql.DB, appID, key string) (any, string, error) {
	var raw string
	err := db.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, "missing", nil
	}
	if err != nil {
		return nil, "", err
	}
	if !json.Valid([]byte(raw)) {
		return nil, "", errors.New("invalid stored JSON")
	}
	return json.RawMessage(raw), storageDigest(raw, true), nil
}

func validStorageVersion(version string) bool {
	if version == "missing" {
		return true
	}
	if len(version) != 64 {
		return false
	}
	decoded, err := hex.DecodeString(version)
	return err == nil && len(decoded) == sha256.Size && fmt.Sprintf("%x", decoded) == version
}

func setVersionedStoredValue(db *sql.DB, appID, key, value, expected string) (string, error) {
	if !validStorageVersion(expected) {
		return "", errors.New("invalid storage version")
	}
	tx, err := db.Begin()
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	// Take the SQLite write lock before reading, including when the key is absent.
	if _, err = tx.Exec("UPDATE miniapp_storage SET value=value WHERE app_id=? AND key=?", appID, key); err != nil {
		return "", err
	}
	var current string
	err = tx.QueryRow("SELECT value FROM miniapp_storage WHERE app_id=? AND key=?", appID, key).Scan(&current)
	exists := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if storageDigest(current, exists) != expected {
		return "", errStorageConflict
	}
	if _, err = tx.Exec("INSERT INTO miniapp_storage(app_id,key,value) VALUES(?,?,?) ON CONFLICT(app_id,key) DO UPDATE SET value=excluded.value", appID, key, value); err != nil {
		return "", err
	}
	if err = tx.Commit(); err != nil {
		return "", err
	}
	return storageDigest(value, true), nil
}
