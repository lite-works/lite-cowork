package schedule

import (
	"errors"
	"strconv"
	"strings"
	"time"
)

// Task kinds understood by the local scheduler.
const (
	KindPrompt = "prompt"
	KindApp    = "app"
)

// Cadences understood by the local scheduler.
const (
	CadenceOnce   = "once"
	CadenceDaily  = "daily"
	CadenceWeekly = "weekly"
)

// Run states recorded in the run history.
const (
	RunRunning     = "running"
	RunDone        = "done"
	RunError       = "error"
	RunInterrupted = "interrupted"
)

// FlowStep is one visible step of a scheduled run.
type FlowStep struct {
	Label  string `json:"label"`
	Status string `json:"status"`
}

// Schedule is one persistent local task definition.
type Schedule struct {
	ID            string            `json:"id"`
	Name          string            `json:"name"`
	Kind          string            `json:"kind"`
	Prompt        string            `json:"prompt,omitempty"`
	Workspace     string            `json:"workspace,omitempty"`
	RecipeID      string            `json:"recipeId,omitempty"`
	RecipeVersion int               `json:"recipeVersion,omitempty"`
	Params        map[string]string `json:"params,omitempty"`
	TimeZone      string            `json:"timeZone,omitempty"`
	AppID         string            `json:"appId,omitempty"`
	Action        string            `json:"action,omitempty"`
	Config        map[string]any    `json:"config,omitempty"`
	Cadence       string            `json:"cadence"`
	Time          string            `json:"time"`
	Weekday       int               `json:"weekday,omitempty"`
	Enabled       bool              `json:"enabled"`
	Created       time.Time         `json:"created"`
	NextRun       *time.Time        `json:"nextRun,omitempty"`
	LastRun       *time.Time        `json:"lastRun,omitempty"`
	LastError     string            `json:"lastError,omitempty"`
	Flow          []FlowStep        `json:"flow,omitempty"`
	Result        string            `json:"result,omitempty"`
}

// Run is one recorded execution of a schedule.
type Run struct {
	ID         string     `json:"id"`
	ScheduleID string     `json:"scheduleId"`
	TaskID     string     `json:"taskId,omitempty"`
	Started    time.Time  `json:"started"`
	Finished   *time.Time `json:"finished,omitempty"`
	Status     string     `json:"status"`
	Error      string     `json:"error,omitempty"`
	Result     string     `json:"result,omitempty"`
}

// New is the validated definition of a schedule that a caller asks to create.
type New struct {
	Name          string
	Kind          string
	Prompt        string
	Workspace     string
	RecipeID      string
	RecipeVersion int
	Params        map[string]string
	TimeZone      string
	AppID         string
	Action        string
	Config        map[string]any
	Cadence       string
	Time          string
	Weekday       int
	Enabled       bool
}

// ErrInvalid marks a definition that the scheduler cannot store.
var ErrInvalid = errors.New("invalid schedule")

// Validate checks a definition and returns it with the normalised values.
func (n New) Validate() (New, error) {
	n.Name = strings.TrimSpace(n.Name)
	n.Prompt = strings.TrimSpace(n.Prompt)
	n.AppID = strings.TrimSpace(n.AppID)
	n.Action = strings.TrimSpace(n.Action)
	n.Cadence = strings.TrimSpace(n.Cadence)
	n.Time = strings.TrimSpace(n.Time)
	if n.Name == "" {
		return n, errors.New("a schedule needs a name")
	}
	if n.Kind != KindPrompt && n.Kind != KindApp {
		return n, errors.New("a schedule runs either a prompt or an app action")
	}
	if n.Kind == KindPrompt && n.Prompt == "" && n.RecipeID == "" {
		return n, errors.New("a prompt schedule needs a prompt")
	}
	if n.RecipeID != "" && (n.Kind != KindPrompt || n.Workspace == "" || n.RecipeVersion < 1) {
		return n, errors.New("a recipe schedule needs a prompt kind, workspace and recipe version")
	}
	if n.Kind == KindApp && n.AppID == "" {
		return n, errors.New("an app schedule needs an app")
	}
	switch n.Cadence {
	case CadenceOnce, CadenceDaily, CadenceWeekly:
	case "":
		n.Cadence = CadenceDaily
	default:
		return n, errors.New("a schedule runs once, daily or weekly")
	}
	if _, _, ok := ParseTimeOfDay(n.Time); !ok {
		return n, errors.New("a schedule needs a time of day as HH:MM")
	}
	if n.Cadence == CadenceWeekly && (n.Weekday < 0 || n.Weekday > 6) {
		return n, errors.New("a weekly schedule needs a weekday from 0 to 6")
	}
	if len(n.Config) == 0 {
		n.Config = nil
	}
	return n, nil
}

// ParseTimeOfDay reads a 24 hour time of day such as 08:30.
func ParseTimeOfDay(value string) (hour, minute int, ok bool) {
	parts := strings.Split(value, ":")
	if len(parts) != 2 {
		return 0, 0, false
	}
	for _, part := range parts {
		if len(part) != 2 {
			return 0, 0, false
		}
	}
	hour, minute = 0, 0
	var err error
	if hour, err = strconv.Atoi(parts[0]); err != nil {
		return 0, 0, false
	}
	if minute, err = strconv.Atoi(parts[1]); err != nil {
		return 0, 0, false
	}
	if hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		return 0, 0, false
	}
	return hour, minute, true
}

// NextAfter returns the next scheduled instant after the given moment in the
// local time zone. A one time schedule has no further run and returns zero.
func NextAfter(s Schedule, from time.Time) time.Time {
	hour, minute, ok := ParseTimeOfDay(s.Time)
	if !ok {
		return time.Time{}
	}
	local := from.Local()
	year, month, day := local.Date()
	switch s.Cadence {
	case CadenceOnce:
		return time.Time{}
	case CadenceWeekly:
		days := (s.Weekday - int(local.Weekday()) + 7) % 7
		candidate := time.Date(year, month, day+days, hour, minute, 0, 0, local.Location())
		if !candidate.After(local) {
			candidate = candidate.AddDate(0, 0, 7)
		}
		return candidate
	default:
		candidate := time.Date(year, month, day, hour, minute, 0, 0, local.Location())
		if !candidate.After(local) {
			candidate = candidate.AddDate(0, 0, 1)
		}
		return candidate
	}
}

// FirstRun returns the first scheduled instant of a new definition.
func FirstRun(n New, from time.Time) time.Time {
	hour, minute, ok := ParseTimeOfDay(n.Time)
	if !ok {
		return time.Time{}
	}
	local := from.Local()
	year, month, day := local.Date()
	candidate := time.Date(year, month, day, hour, minute, 0, 0, local.Location())
	if !candidate.After(local) {
		candidate = candidate.AddDate(0, 0, 1)
	}
	if n.Cadence == CadenceWeekly {
		days := (n.Weekday - int(candidate.Weekday()) + 7) % 7
		candidate = candidate.AddDate(0, 0, days)
	}
	return candidate
}
