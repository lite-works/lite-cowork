package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"lile/internal/provider"
	"lile/internal/schedule"
)

// schedulesHTTP serves the scheduled task API of the local host.
//
// GET    /api/schedules             list the stored schedules
// POST   /api/schedules             create a schedule
// GET    /api/schedules/{id}/runs   list runs, newest first
// POST   /api/schedules/{id}/run    start one run now
// POST   /api/schedules/{id}/toggle pause or resume a schedule
// DELETE /api/schedules/{id}        remove a schedule and its run history
func (a *App) schedulesHTTP(w http.ResponseWriter, r *http.Request) error {
	if a.schedules == nil {
		return errors.New("the scheduler is unavailable")
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/schedules"), "/")
	id, action, _ := strings.Cut(rest, "/")
	switch {
	case r.URL.Path == "/api/schedules" || rest == "":
		switch r.Method {
		case http.MethodGet:
			list, err := a.schedules.List()
			if err != nil {
				return err
			}
			respond(w, object{"schedules": list}, nil)
		case http.MethodPost:
			return a.createSchedule(w, r)
		default:
			http.NotFound(w, r)
		}
	case id != "" && action == "":
		switch r.Method {
		case http.MethodDelete:
			sc, err := a.schedules.Get(id)
			if err != nil {
				if errors.Is(err, schedule.ErrNotFound) {
					http.Error(w, "schedule not found", http.StatusNotFound)
					return nil
				}
				return err
			}
			if err = a.schedules.Delete(sc.ID); err != nil {
				return err
			}
			respond(w, object{"ok": true, "id": sc.ID}, nil)
		default:
			http.NotFound(w, r)
		}
	case id != "" && action == "runs" && r.Method == http.MethodGet:
		if _, err := a.schedules.Get(id); err != nil {
			if errors.Is(err, schedule.ErrNotFound) {
				http.NotFound(w, r)
				return nil
			}
			return err
		}
		runs, err := a.schedules.Runs(id)
		if err != nil {
			return err
		}
		respond(w, object{"runs": runs}, nil)
	case id != "" && action == "run":
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return nil
		}
		return a.runSchedule(w, r, id)
	case id != "" && action == "toggle":
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return nil
		}
		return a.toggleSchedule(w, r, id)
	default:
		http.NotFound(w, r)
	}
	return nil
}

// scheduleRequest is the definition a client sends to create a schedule.
type scheduleRequest struct {
	Name          string            `json:"name"`
	Kind          string            `json:"kind"`
	Prompt        string            `json:"prompt"`
	Workspace     string            `json:"workspace"`
	RecipeID      string            `json:"recipeId"`
	RecipeVersion int               `json:"recipeVersion"`
	Params        map[string]string `json:"params"`
	AppID         string            `json:"appId"`
	Action        string            `json:"action"`
	Config        map[string]any    `json:"config"`
	Cadence       string            `json:"cadence"`
	Time          string            `json:"time"`
	Weekday       *int              `json:"weekday"`
	Enabled       *bool             `json:"enabled"`
}

func rejectScheduleSecrets(req scheduleRequest) error {
	if err := rejectSensitiveRecipeText(req.Prompt); err != nil {
		return err
	}
	for _, value := range req.Params {
		if err := rejectSensitiveRecipeText(value); err != nil {
			return err
		}
	}
	return nil
}

func (a *App) createSchedule(w http.ResponseWriter, r *http.Request) error {
	var req scheduleRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		return err
	}
	if err := rejectScheduleSecrets(req); err != nil {
		return err
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	weekday := int(time.Now().Local().Weekday())
	if req.Weekday != nil {
		weekday = *req.Weekday
	}
	definition := schedule.New{
		Name: req.Name, Kind: req.Kind, Prompt: req.Prompt,
		Workspace: req.Workspace, RecipeID: req.RecipeID, RecipeVersion: req.RecipeVersion, Params: req.Params,
		AppID: req.AppID, Action: req.Action, Config: req.Config,
		Cadence: req.Cadence, Time: req.Time, Weekday: weekday, Enabled: enabled,
	}
	definition, err := definition.Validate()
	if err != nil {
		return err
	}
	if definition.Kind == schedule.KindPrompt {
		projects, projectErr := a.projects()
		if projectErr != nil {
			return projectErr
		}
		if definition.RecipeID != "" {
			recipe, recipeErr := a.recipeVersion(definition.RecipeID, definition.RecipeVersion)
			if recipeErr != nil {
				return errors.New("recipe version not found")
			}
			if !recipe.Enabled || !a.recipeEnabled(recipe.ID) {
				return errors.New("recipe is disabled")
			}
			if recipe.Workspace != definition.Workspace {
				return errors.New("recipe workspace does not match the scheduled workspace")
			}
			if err = workspaceExists(projects, definition.Workspace); err != nil {
				return err
			}
			expanded, expandErr := renderRecipePrompt(recipe.Prompt, definition.Params)
			if expandErr != nil {
				return expandErr
			}
			if strings.TrimSpace(req.Prompt) != expanded {
				return errors.New("schedule prompt does not match the reviewed recipe and parameters")
			}
			if err = skillAvailable(filepath.Join(a.dir, "skills"), recipe.Skill, recipe.SkillVersion); err != nil {
				return err
			}
			definition.Prompt = expanded
		} else {
			if definition.Workspace == "" {
				return errors.New("select a workspace for this scheduled prompt")
			}
			if err = workspaceExists(projects, definition.Workspace); err != nil {
				return err
			}
			if len(definition.Params) != 0 {
				return errors.New("parameters require a reviewed recipe")
			}
		}
	}
	definition.TimeZone = schedule.LocalTimeZoneID()
	sc := schedule.Schedule{
		Name: definition.Name, Kind: definition.Kind, Prompt: definition.Prompt,
		Workspace: definition.Workspace, RecipeID: definition.RecipeID, RecipeVersion: definition.RecipeVersion, Params: definition.Params,
		AppID: definition.AppID, Action: definition.Action, Config: definition.Config,
		TimeZone: definition.TimeZone, Cadence: definition.Cadence, Time: definition.Time, Weekday: definition.Weekday, Enabled: definition.Enabled, Created: time.Now(),
	}
	if definition.Enabled {
		next := schedule.FirstRun(definition, time.Now())
		sc.NextRun = &next
	}
	created, err := a.schedules.Create(sc)
	if err != nil {
		return err
	}
	respond(w, created, nil)
	return nil
}

func (a *App) toggleSchedule(w http.ResponseWriter, r *http.Request, id string) error {
	sc, err := a.schedules.Toggle(id, time.Now())
	if err != nil {
		if errors.Is(err, schedule.ErrNotFound) {
			http.Error(w, "schedule not found", http.StatusNotFound)
			return nil
		}
		return err
	}
	respond(w, sc, nil)
	return nil
}

func (a *App) runSchedule(w http.ResponseWriter, r *http.Request, id string) error {
	if _, err := a.schedules.Get(id); err != nil {
		if errors.Is(err, schedule.ErrNotFound) {
			http.Error(w, "schedule not found", http.StatusNotFound)
			return nil
		}
		return err
	}
	run, err := a.scheduleRunner.Trigger(id)
	if err != nil {
		if errors.Is(err, schedule.ErrRunning) {
			return errors.New("this schedule is already running")
		}
		return err
	}
	respond(w, object{"ok": true, "run": run}, nil)
	return nil
}

// dispatchSchedule performs the work of one scheduled run.
//
// A prompt schedule becomes a host task in the default workspace. An app
// schedule runs through the automation bridge of the companion suite, which the
// local host calls with the app id, the action and the config of the schedule.
func (a *App) dispatchSchedule(ctx context.Context, sc schedule.Schedule) (schedule.Outcome, error) {
	if sc.TimeZone != "" && sc.TimeZone != schedule.LocalTimeZoneID() {
		sc.Enabled, sc.NextRun = false, nil
		sc.LastError = "local timezone changed; review and enable this schedule again"
		if err := a.schedules.Update(sc); err != nil {
			return schedule.Outcome{}, err
		}
		return schedule.Outcome{}, errors.New(sc.LastError)
	}
	switch sc.Kind {
	case schedule.KindPrompt:
		return a.runScheduledPrompt(ctx, sc)
	case schedule.KindApp:
		if _, err := os.Lstat(filepath.Join(a.miniappRoot("news"), "package.liteapp")); sc.AppID == "news" && !os.IsNotExist(err) {
			return a.runInstalledNews(ctx, sc)
		}
		return a.runScheduledAppContext(ctx, sc)
	}
	return schedule.Outcome{}, errors.New("this schedule has no runnable kind")
}

// runScheduledPrompt starts a task for the prompt of the schedule and reports
// the outcome of that task.
func (a *App) runScheduledPrompt(ctx context.Context, sc schedule.Schedule) (schedule.Outcome, error) {
	projects, err := a.projects()
	if err != nil {
		return schedule.Outcome{}, err
	}
	if len(projects) == 0 {
		return schedule.Outcome{}, errors.New("add a workspace before a scheduled prompt can run")
	}
	workspaceID, prompt, skillName := sc.Workspace, sc.Prompt, ""
	if sc.RecipeID != "" {
		recipe, recipeErr := a.recipeVersion(sc.RecipeID, sc.RecipeVersion)
		if recipeErr != nil {
			return schedule.Outcome{}, errors.New("scheduled recipe version is missing")
		}
		if !recipe.Enabled || !a.recipeEnabled(recipe.ID) {
			return schedule.Outcome{}, errors.New("scheduled recipe is disabled")
		}
		if recipe.Workspace != sc.Workspace {
			return schedule.Outcome{}, errors.New("scheduled recipe workspace changed")
		}
		prompt, err = renderRecipePrompt(recipe.Prompt, sc.Params)
		if err != nil {
			return schedule.Outcome{}, err
		}
		if prompt != sc.Prompt {
			return schedule.Outcome{}, errors.New("scheduled prompt no longer matches its reviewed recipe")
		}
		if err = skillAvailable(filepath.Join(a.dir, "skills"), recipe.Skill, recipe.SkillVersion); err != nil {
			return schedule.Outcome{}, err
		}
		skillName = recipe.Skill
	}
	if workspaceID == "" {
		return schedule.Outcome{}, errors.New("select a workspace for this scheduled prompt")
	}
	if err = workspaceExists(projects, workspaceID); err != nil {
		return schedule.Outcome{}, err
	}
	cfg, _ := a.provider.Active()
	engine := ""
	switch {
	case cfg.Supports(provider.EngineClaude):
		engine = provider.EngineClaude
	case cfg.Supports(provider.EngineCodex):
		engine = provider.EngineCodex
	default:
		return schedule.Outcome{}, errors.New("Configure the AI service in Settings on this PC.")
	}
	task, err := a.startWithAttachment(Task{Workspace: workspaceID, Engine: engine, Intent: "work", Prompt: prompt, Skill: skillName}, nil)
	if err != nil {
		return schedule.Outcome{}, err
	}
	deadline := time.Now().Add(20 * time.Minute)
	for {
		current, e := a.task(task.ID)
		if e != nil {
			return schedule.Outcome{TaskID: task.ID, Flow: []schedule.FlowStep{{Label: "Task submitted", Status: "done"}}}, e
		}
		if terminal(current.Status) {
			flow := []schedule.FlowStep{{Label: "Task submitted", Status: "done"}}
			if current.Status == "error" || current.Status == "cancelled" {
				flow = append(flow, schedule.FlowStep{Label: "Task failed", Status: "error"})
				message := current.Error
				if message == "" {
					message = "the task did not finish"
				}
				return schedule.Outcome{TaskID: task.ID, Flow: flow}, errors.New(message)
			}
			flow = append(flow, schedule.FlowStep{Label: "Task finished", Status: "done"})
			return schedule.Outcome{TaskID: task.ID, Flow: flow, Result: a.taskSummary(task.ID)}, nil
		}
		if time.Now().After(deadline) {
			return schedule.Outcome{TaskID: task.ID, Flow: []schedule.FlowStep{{Label: "Task submitted", Status: "done"}}}, errors.New("the scheduled task did not finish in time")
		}
		select {
		case <-ctx.Done():
			_, _ = a.action(task.ID, "cancel")
			return schedule.Outcome{TaskID: task.ID}, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// taskSummary returns the last output of a task, for the schedule card.
func (a *App) taskSummary(id string) string {
	rows, err := a.events(id, 0)
	if err != nil {
		return ""
	}
	text := ""
	for _, e := range rows {
		if e.Type == "text" && e.Text != "" {
			text = e.Text
		}
	}
	if len(text) > 2000 {
		text = text[len(text)-2000:]
	}
	return text
}

// stopSchedules ends the timer of the local scheduler.
func (a *App) stopSchedules() {
	if a.scheduleRunner != nil {
		a.scheduleRunner.Stop()
	}
}

// startSchedules starts the timer of the local scheduler and catches up the
// runs that were missed while the host was closed.
func (a *App) startSchedules(ctx context.Context) error {
	if a.scheduleRunner == nil {
		return nil
	}
	return a.scheduleRunner.Start(ctx)
}
