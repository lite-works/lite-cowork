package automation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// Source is one collectable source of an app automation descriptor.
type Source struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Region  string `json:"region"`
	URL     string `json:"url"`
	Kind    string `json:"kind"`
	Path    string `json:"pathPattern,omitempty"`
	Exclude string `json:"pathExclude,omitempty"`
	Query   string `json:"pathQuery,omitempty"`
}

// Action is one automatable action of an app.
type Action struct {
	ID         string         `json:"id"`
	Title      string         `json:"title,omitempty"`
	Prompt     string         `json:"prompt"`
	StorageKey string         `json:"storageKey"`
	Config     map[string]any `json:"config,omitempty"`
}

// Descriptor is the automation contract that a signed app package carries.
// The host trusts it only after the package signature was verified.
type Descriptor struct {
	AppID            string              `json:"appId"`
	AllowedHosts     []string            `json:"allowedHosts"`
	PublisherAliases map[string][]string `json:"publisherAliases,omitempty"`
	Regions          map[string]string   `json:"regions,omitempty"`
	SkippedPaths     []string            `json:"skippedPaths,omitempty"`
	Sources          []Source            `json:"sources"`
	Actions          []Action            `json:"actions"`
}

// FlowStep is one visible step of an action run.
type FlowStep struct {
	Label  string `json:"label"`
	Status string `json:"status"`
}

// Outcome is the visible result of one action run.
type Outcome struct {
	Result string     `json:"result"`
	Flow   []FlowStep `json:"flow"`
}

// Fetcher reads a remote page through the host allow list.
type Fetcher interface {
	Fetch(ctx context.Context, url string) (string, error)
}

// Generator writes a draft with the configured provider.
type Generator interface {
	Generate(ctx context.Context, prompt string) (string, error)
}

// Storage is the scoped storage of one app.
type Storage interface {
	// CreateDraft atomically inserts a new record and indexes it. Existing edits win.
	CreateDraft(appID, base, id string, record json.RawMessage) (bool, error)
	Get(appID, key string) (json.RawMessage, bool, error)
	Set(appID, key string, value json.RawMessage) error
}

// ErrUnsupported marks an action the descriptor does not declare.
var ErrUnsupported = errors.New("the app does not offer this action")

// Action returns the declared action of the descriptor.
func (d *Descriptor) Action(id string) (Action, bool) {
	for _, action := range d.Actions {
		if action.ID == id {
			return action, true
		}
	}
	return Action{}, false
}

// Region resolves a requested region to a source region code. An empty
// request selects every region.
func (d *Descriptor) Region(requested string) string {
	value := strings.ToLower(strings.TrimSpace(requested))
	if value == "" {
		return ""
	}
	for _, source := range d.Sources {
		if strings.EqualFold(source.Region, value) {
			return strings.ToLower(source.Region)
		}
	}
	for name, code := range d.Regions {
		if strings.EqualFold(name, value) {
			return strings.ToLower(code)
		}
	}
	return ""
}

// Limits clamps the requested story count to a safe range.
func Limits(count int) int {
	if count < 1 {
		return 1
	}
	if count > 10 {
		return 10
	}
	return count
}

// Language normalises the requested output language.
func Language(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "en", "en-ca", "english":
		return "en"
	default:
		return "zh-CN"
	}
}

// fill replaces the placeholders of a prompt template.
func fill(template string, values map[string]string) string {
	out := template
	for name, value := range values {
		out = strings.ReplaceAll(out, "{{"+name+"}}", value)
	}
	return out
}

// fail returns an action error with a readable reason.
func fail(format string, args ...any) error {
	return fmt.Errorf(format, args...)
}
