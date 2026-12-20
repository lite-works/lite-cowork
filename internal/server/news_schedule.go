package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"lile/internal/automation"
	"lile/internal/miniapp"
	"lile/internal/schedule"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const automationDescriptorFile = "dist/automation.json"

func (a *App) runInstalledNews(parent context.Context, sc schedule.Schedule) (schedule.Outcome, error) {
	var out schedule.Outcome
	desc, manifest, err := a.automationDescriptor("news")
	if err != nil {
		return out, err
	}
	action, ok := desc.Action(sc.Action)
	if !ok || sc.Action != "daily-news" || action.StorageKey != "newsroom:v2" {
		return out, errors.New("Install News Editor with daily news support")
	}
	if err := checkAutomationPermissions(manifest, action); err != nil {
		return out, err
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Minute)
	defer cancel()
	result, err := automation.Run(ctx, desc, action, automation.Deps{
		Fetcher: hostFetcher{desc.AllowedHosts}, Generator: hostGenerator{a}, Storage: hostStorage{a.db},
	}, automation.ParseConfig(action, sc.Config))
	out.Result = result.Result
	for _, step := range result.Flow {
		out.Flow = append(out.Flow, schedule.FlowStep{Label: step.Label, Status: step.Status})
	}
	return out, err
}
func (a *App) automationDescriptor(appID string) (*automation.Descriptor, miniapp.Manifest, error) {
	var manifest miniapp.Manifest
	a.miniappsMu.Lock()
	manifest, err := readInstalledManifest(a.miniappRoot(appID))
	a.miniappsMu.Unlock()
	if err != nil || manifest.ID != appID {
		return nil, manifest, errors.New("the app is not installed")
	}
	path := filepath.Join(a.miniappRoot(appID), "package.liteapp")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil, manifest, errors.New("reinstall the signed package")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, manifest, err
	}
	verified, files, err := miniapp.Verify(data)
	if err != nil || verified.ID != appID {
		return nil, manifest, errors.New("invalid signed package")
	}
	manifest = verified
	raw, ok := files[automationDescriptorFile]
	if !ok || len(raw) == 0 {
		return nil, manifest, errors.New("the app does not offer scheduled actions")
	}
	var descriptor automation.Descriptor
	if err = json.Unmarshal(raw, &descriptor); err != nil {
		return nil, manifest, errors.New("the app automation contract is invalid")
	}
	if descriptor.AppID != appID {
		return nil, manifest, errors.New("the app automation contract does not match the app")
	}
	for _, host := range descriptor.AllowedHosts {
		if !containsHost(manifest.AllowedHosts, host) {
			return nil, manifest, errors.New("the app automation contract requests an unapproved host")
		}
	}
	for _, action := range descriptor.Actions {
		if !validAutomationStorageKey(action.StorageKey) {
			return nil, manifest, errors.New("the app automation contract requests an invalid storage key")
		}
	}
	return &descriptor, manifest, nil
}

// checkAutomationPermissions keeps an action inside the permissions the user
// granted to the app.
func checkAutomationPermissions(manifest miniapp.Manifest, action automation.Action) error {
	needed := []string{"request", "ai", "storage"}
	for _, permission := range needed {
		found := false
		for _, granted := range manifest.Permissions {
			if granted == permission {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("the app does not hold the %q permission", permission)
		}
	}
	return nil
}

func containsHost(hosts []string, host string) bool {
	for _, item := range hosts {
		if strings.EqualFold(item, host) {
			return true
		}
	}
	return false
}

// hostFetcher reads a page through the allow list of the app.
type hostFetcher struct {
	hosts []string
}

func (f hostFetcher) Fetch(ctx context.Context, url string) (string, error) {
	return miniappRequest(ctx, url, f.hosts)
}

// hostGenerator writes a draft with the provider key of this host.
type hostGenerator struct {
	app *App
}

func (g hostGenerator) Generate(ctx context.Context, prompt string) (string, error) {
	return g.app.miniappGenerate(ctx, prompt, "ai.generate")
}

// hostStorage is the scoped storage of an app. A write merges the new value
// into the stored one, so a scheduled run and the app itself never drop the
// entries of each other.
type hostStorage struct {
	db *sql.DB
}

func (s hostStorage) Get(appID, key string) (json.RawMessage, bool, error) {
	if !validAutomationStorageKey(key) {
		return nil, false, errors.New("the storage key is not valid")
	}
	return storedValue(s.db, appID, key)
}

func (s hostStorage) Set(appID, key string, value json.RawMessage) error {
	if !validAutomationStorageKey(key) {
		return errors.New("the storage key is not valid")
	}
	if len(value) == 0 || len(value) > maxCapabilityBody || !json.Valid(value) {
		return errors.New("the stored value is not valid")
	}
	_, err := mergeStoredValue(s.db, appID, key, value)
	return err
}
