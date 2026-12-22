package server

import (
	"encoding/json"
	"errors"
	"lile/internal/liteio"
	"net/http"
)

func (a *App) nativeToolsHTTP(w http.ResponseWriter, r *http.Request) error {
	m := liteio.NewNativeManager(a.dir)
	if r.Method == http.MethodGet && r.URL.Path == "/api/native-tools" {
		a.nativeStatusMu.Lock()
		s := a.nativeStatus
		a.nativeStatusMu.Unlock()
		respond(w, s, nil)
		return nil
	}
	if r.Method != http.MethodPost || r.URL.Path != "/api/native-tools" {
		http.NotFound(w, r)
		return nil
	}
	var req struct {
		Action  string `json:"action"`
		Windows bool   `json:"windows"`
		Chrome  bool   `json:"chrome"`
	}
	if e := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10)).Decode(&req); e != nil {
		return errors.New("the request is malformed")
	}
	if req.Action == "check" {
		s := m.Check(r.Context())
		a.nativeStatusMu.Lock()
		a.nativeStatus = s
		a.nativeStatusMu.Unlock()
		respond(w, s, nil)
		return nil
	}
	v, e := m.List(r.Context(), req.Windows, req.Chrome)
	if e != nil {
		return e
	}
	respond(w, v, nil)
	return nil
}
