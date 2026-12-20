package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"lile/internal/schedule"
)

// The companion host answers the automation bridge on loopback only. It
// writes the endpoint and the local bearer into its own data directory.
const (
	companionStartupTimeout = 30 * time.Second
	companionPollInterval   = 250 * time.Millisecond
	companionActionTimeout  = 15 * time.Minute
	companionMaxBodyBytes   = 4 << 20
)

// companionEndpoint is the content of the endpoint file of the companion.
type companionEndpoint struct {
	Port      int    `json:"port"`
	Address   string `json:"address"`
	TokenFile string `json:"tokenFile"`
}

// bridgeAnswer is the answer of a finished or failed action of the companion.
type bridgeAnswer struct {
	OK     bool   `json:"ok"`
	AppID  string `json:"appId"`
	Action string `json:"action"`
	Result string `json:"result"`
	Error  string `json:"error"`
	Flow   []struct {
		Label  string `json:"label"`
		Status string `json:"status"`
	} `json:"flow"`
}

// companionDataDirs returns the directories that can hold the companion
// state. The companion writes into its own data directory, which is the
// default under the local app data unless it was started with another one.
func companionDataDirs() []string {
	dirs := []string{}
	for _, name := range []string{"LILE_APPS_DATA_DIR", "LITE_COWORK_APPS_DATA_DIR"} {
		if value := strings.TrimSpace(os.Getenv(name)); value != "" && filepath.IsAbs(value) {
			dirs = append(dirs, value)
		}
	}
	// A companion that was started with its own data directory keeps the
	// endpoint beside the state of that run.
	if value := strings.TrimSpace(os.Getenv("LILE_DATA_DIR")); value != "" && filepath.IsAbs(value) {
		dirs = append(dirs, value)
	}
	root := os.Getenv("LOCALAPPDATA")
	if root != "" && filepath.IsAbs(root) {
		dirs = append(dirs, filepath.Join(root, "lite-cowork-apps", "data"))
	}
	return dirs
}

// readCompanionState reads the endpoint file and the local bearer of a
// companion data directory. The bearer never reaches an error message.
func readCompanionState(dir string) (companionEndpoint, string, error) {
	data, err := os.ReadFile(filepath.Join(dir, "endpoint.json"))
	if err != nil {
		return companionEndpoint{}, "", err
	}
	var endpoint companionEndpoint
	if err = json.Unmarshal(data, &endpoint); err != nil {
		return companionEndpoint{}, "", errors.New("the companion endpoint file is not readable")
	}
	name := strings.TrimSpace(endpoint.TokenFile)
	if name == "" {
		name = "local.token"
	}
	token, err := os.ReadFile(filepath.Join(dir, filepath.Base(name)))
	if err != nil {
		return companionEndpoint{}, "", errors.New("the companion local token is not readable")
	}
	bearer := strings.TrimSpace(string(token))
	if bearer == "" {
		return companionEndpoint{}, "", errors.New("the companion local token is empty")
	}
	if endpoint.Port <= 0 || endpoint.Port > 65535 {
		return companionEndpoint{}, "", errors.New("the companion endpoint has no usable port")
	}
	return endpoint, bearer, nil
}

// companionAddress returns the loopback address of the companion host. A
// forwarded address is refused, because the companion accepts the bearer only
// for a direct loopback request.
func companionAddress(endpoint companionEndpoint) (string, error) {
	host := strings.TrimSpace(endpoint.Address)
	if host == "" {
		host = fmt.Sprintf("127.0.0.1:%d", endpoint.Port)
	}
	if _, _, err := net.SplitHostPort(host); err != nil {
		return "", errors.New("the companion endpoint address is not usable")
	}
	name, _, err := net.SplitHostPort(host)
	if err != nil {
		return "", errors.New("the companion endpoint address is not usable")
	}
	if name != "localhost" && !net.ParseIP(name).IsLoopback() {
		return "", errors.New("the companion endpoint does not point to this machine")
	}
	return host, nil
}

// companionEndpoint waits for the companion to answer. It starts the trusted
// companion launcher when the companion does not run yet.
func (a *App) companionEndpoint(appID string) (companionEndpoint, string, error) {
	deadline := time.Now().Add(companionStartupTimeout)
	started := false
	for {
		for _, dir := range companionDataDirs() {
			endpoint, bearer, err := readCompanionState(dir)
			if err == nil {
				return endpoint, bearer, nil
			}
		}
		if !started {
			started = true
			if err := openApps(appID); err != nil {
				return companionEndpoint{}, "", err
			}
		}
		if time.Now().After(deadline) {
			return companionEndpoint{}, "", errors.New("the Lite Cowork Apps companion did not become ready")
		}
		time.Sleep(companionPollInterval)
	}
}

// runScheduledApp runs an action of an installed LiteApp through the
// automation bridge of the companion host.
//
// The Core host cannot run an app action itself. It reads the endpoint file
// and the local bearer of the companion, starts the companion with the
// trusted launcher when it does not run yet, and calls the bridge with the
// app id, the action and the config of the schedule.
func (a *App) runScheduledApp(sc schedule.Schedule) (schedule.Outcome, error) {
	return a.runScheduledAppContext(context.Background(), sc)
}

func (a *App) runScheduledAppContext(ctx context.Context, sc schedule.Schedule) (schedule.Outcome, error) {
	if !appKey.MatchString(sc.AppID) {
		return schedule.Outcome{}, errors.New("this schedule names an app that is not installed")
	}
	endpoint, bearer, err := a.companionEndpoint(sc.AppID)
	if err != nil {
		return schedule.Outcome{}, err
	}
	host, err := companionAddress(endpoint)
	if err != nil {
		return schedule.Outcome{}, err
	}
	return a.callAutomationBridge(ctx, host, bearer, sc)
}

// callAutomationBridge asks the companion to run one action and maps its
// answer to the outcome of the schedule.
func (a *App) callAutomationBridge(parent context.Context, host, bearer string, sc schedule.Schedule) (schedule.Outcome, error) {
	payload := map[string]any{"action": sc.Action, "config": sc.Config}
	body, err := json.Marshal(payload)
	if err != nil {
		return schedule.Outcome{}, err
	}
	target := "http://" + host + "/api/automation/actions/" + url.PathEscape(sc.AppID)
	ctx, cancel := context.WithTimeout(parent, companionActionTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return schedule.Outcome{}, err
	}
	request.Header.Set("Authorization", "Bearer "+bearer)
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return schedule.Outcome{}, errors.New("the Lite Cowork Apps companion did not answer")
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, companionMaxBodyBytes))
	if err != nil {
		return schedule.Outcome{}, errors.New("the answer of the companion is not readable")
	}
	var answer bridgeAnswer
	decodeErr := json.Unmarshal(data, &answer)
	flow := make([]schedule.FlowStep, 0, len(answer.Flow))
	for _, step := range answer.Flow {
		flow = append(flow, schedule.FlowStep{Label: step.Label, Status: bridgeStepStatus(step.Status)})
	}
	switch response.StatusCode {
	case http.StatusOK:
		if decodeErr != nil {
			return schedule.Outcome{Flow: flow}, errors.New("the answer of the companion is not readable")
		}
		if !answer.OK {
			message := strings.TrimSpace(answer.Error)
			if message == "" {
				message = "the action did not finish"
			}
			return schedule.Outcome{Flow: flow}, errors.New(message)
		}
		return schedule.Outcome{Result: answer.Result, Flow: flow}, nil
	case http.StatusBadRequest:
		return schedule.Outcome{Flow: flow}, errors.New(bridgeReason(answer.Error, "the companion refused the action"))
	case http.StatusForbidden:
		return schedule.Outcome{Flow: flow}, errors.New(bridgeReason(answer.Error, "the companion refused a request that did not come from this machine"))
	case http.StatusConflict:
		return schedule.Outcome{Flow: flow}, errors.New(bridgeReason(answer.Error, "the app already runs an action"))
	default:
		return schedule.Outcome{Flow: flow}, errors.New(bridgeReason(answer.Error, fmt.Sprintf("the companion answered with the status %d", response.StatusCode)))
	}
}

// bridgeReason keeps the reason of the companion when it offers one.
func bridgeReason(reason, fallback string) string {
	if trimmed := strings.TrimSpace(reason); trimmed != "" {
		return trimmed
	}
	return fallback
}

// bridgeStepStatus maps a step of the companion to a visible state.
func bridgeStepStatus(status string) string {
	switch strings.TrimSpace(strings.ToLower(status)) {
	case "done":
		return "done"
	case "error", "failed":
		return "error"
	case "running":
		return "running"
	case "pending":
		return "pending"
	default:
		return "done"
	}
}
