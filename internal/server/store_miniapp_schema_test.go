package server

import "testing"

func TestOpenCreatesMiniAppStorageBeforeFirstUIAccess(t *testing.T) {
	app, err := Open(t.TempDir(), func() {})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	var name string
	if err := app.db.QueryRow(`SELECT name FROM sqlite_master WHERE type='table' AND name='miniapp_storage'`).Scan(&name); err != nil {
		t.Fatalf("miniapp storage is missing from fresh database: %v", err)
	}
}
