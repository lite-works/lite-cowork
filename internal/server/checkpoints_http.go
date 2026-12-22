package server

import (
	"errors"
	"net/http"
	"strings"
)

func (a *App) checkpointsHTTP(w http.ResponseWriter, r *http.Request) error {
	store := NewCheckpointStore(a.dir)
	if r.Method == http.MethodGet && r.URL.Path == "/api/checkpoints" {
		workspaceID := r.URL.Query().Get("workspace")
		if _, err := a.root(workspaceID); err != nil {
			return err
		}
		a.files.Lock()
		defer a.files.Unlock()
		items, err := store.List(workspaceID)
		respond(w, items, err)
		return nil
	}
	if r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/checkpoints/") && strings.HasSuffix(r.URL.Path, "/restore") {
		id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/checkpoints/"), "/restore")
		workspaceID := r.URL.Query().Get("workspace")
		root, err := a.root(workspaceID)
		if err != nil {
			return err
		}
		a.files.Lock()
		defer a.files.Unlock()
		items, err := store.List(workspaceID)
		if err != nil {
			return err
		}
		var paths []string
		for _, item := range items {
			if item.ID == id {
				paths = item.Paths
				break
			}
		}
		if paths == nil {
			return errors.New("checkpoint not found")
		}
		restored, err := store.Restore(workspaceID, id, root)
		if err != nil {
			return err
		}
		c, err := store.Capture(workspaceID, root, restored.Task, restored.Prompt, "after", paths)
		if err != nil {
			return err
		}
		respond(w, c, nil)
		return nil
	}
	return errors.New("unknown checkpoint operation")
}
