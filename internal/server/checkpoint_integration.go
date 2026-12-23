package server

import (
	"errors"
	"fmt"
	"lile/internal/workspace"
)

func captureTaskCheckpoint(a *App, t Task, root, phase string) (Checkpoint, error) {
	paths := make([]string, 0, len(t.Changes))
	for _, change := range t.Changes {
		paths = append(paths, change.Path)
	}
	return NewCheckpointStore(a.dir).Capture(t.Workspace, root, t.ID, t.Prompt, phase, paths)
}

func captureWriteCheckpoint(a *App, workspaceID, root, taskID, prompt, phase, path string) (Checkpoint, error) {
	return NewCheckpointStore(a.dir).Capture(workspaceID, root, taskID, prompt, phase, []string{path})
}

func verifyWorkspaceReadback(expected, root string) error {
	changes, err := workspace.Diff(expected, root)
	if err != nil {
		return err
	}
	if len(changes) != 0 {
		return errors.New("workspace writeback failed readback")
	}
	return nil
}

func applyTaskWrite(a *App, t Task, root string) error {
	store := NewCheckpointStore(a.dir)
	before, err := captureTaskCheckpoint(a, t, root, "before")
	if err != nil {
		return err
	}
	if err = workspace.Apply(root, a.folder(t.ID, "base"), a.folder(t.ID, "stage"), t.Changes); err != nil {
		return err
	}
	if err = verifyWorkspaceReadback(a.folder(t.ID, "stage"), root); err != nil {
		return fmt.Errorf("writeback readback failed: %w", err)
	}
	if _, err = captureTaskCheckpoint(a, t, root, "after"); err != nil {
		if _, restoreErr := store.Restore(t.Workspace, before.ID, root); restoreErr != nil {
			return fmt.Errorf("after checkpoint failed (%v) and rollback failed: %w", err, restoreErr)
		}
		if verifyErr := verifyWorkspaceReadback(a.folder(t.ID, "base"), root); verifyErr != nil {
			return fmt.Errorf("after checkpoint failed (%v), rollback readback failed: %w", err, verifyErr)
		}
		return fmt.Errorf("after checkpoint failed; writeback was rolled back: %w", err)
	}
	return nil
}
