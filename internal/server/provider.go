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
	"regexp"
	"strings"
	"time"

	"lile/internal/provider"
)

const providerMaxResponse = 64 << 10

// legacyEncryptedKey matches the encrypted key files of the previous
// administrator workflow. They are not API keys and are never accepted.
var legacyEncryptedKey = regexp.MustCompile(`\Ask-bar-v1-[0-9a-f]{64}\z`)

// settingsRequest is the flat body of POST /api/settings. The key is
// optional: an omitted or blank key keeps the stored key when the
// destination is unchanged.
type settingsRequest struct {
	Provider string `json:"provider"`
	BaseURL  string `json:"baseUrl"`
	Protocol string `json:"protocol"`
	Model    string `json:"model"`
	Auth     string `json:"auth"`
	Remember bool   `json:"remember"`
	NoAuth   bool   `json:"noAuth"`
	Key      string `json:"key"`
}

// saveSettings stores the flat configuration. An omitted or blank key keeps the
// stored key when the destination is unchanged. A new destination needs its
// own key.
func (a *App) saveSettings(req settingsRequest) error {
	config := provider.Config{
		Provider: strings.TrimSpace(req.Provider),
		BaseURL:  strings.TrimSpace(req.BaseURL),
		Protocol: strings.TrimSpace(req.Protocol),
		Model:    strings.TrimSpace(req.Model),
		Auth:     strings.TrimSpace(req.Auth),
		Remember: req.Remember,
		NoAuth:   req.NoAuth,
	}
	normalized, err := provider.Normalize(config)
	if err != nil {
		return err
	}
	key := strings.TrimSpace(req.Key)
	if legacyEncryptedKey.MatchString(key) {
		return errors.New("this is an encrypted key file, not an API key: enter the key of your AI service")
	}
	if key == "" && !normalized.NoAuth {
		previous, _ := a.provider.Snapshot()
		if previous.Destination() != normalized.Destination() {
			return errors.New("enter the API key for this AI service")
		}
	}
	normalized.Key = key
	if a.devLoopbackAITest && !validLoopbackAITestConfig(normalized) {
		return errors.New("isolated AI test settings must use credential-free OpenAI Chat on 127.0.0.1")
	}
	return a.provider.Save(normalized)
}

// validLoopbackAITestConfig is checked both when settings are saved and again
// when each task is admitted. The disposable test profile can reach only a
// plain HTTP OpenAI-compatible Chat endpoint on IPv4 loopback, with no key.
func validLoopbackAITestConfig(cfg provider.Config) bool {
	if cfg.Provider != provider.ProviderOpenAI || cfg.Protocol != provider.ProtocolChat || !cfg.NoAuth || cfg.Key != "" {
		return false
	}
	u, err := url.Parse(cfg.BaseURL)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "/v1" || u.RawPath != "" {
		return false
	}
	return true
}

// MatchesWorkspaceCredential reports whether the candidate is the credential
// this workspace has saved on disk right now. It is the read-only check the
// local browser session uses to sign in with the saved AI service key. The
// credential is never returned, logged or sent to a client.
func (a *App) MatchesWorkspaceCredential(candidate string) bool {
	return a.provider.MatchesSavedCredential(candidate)
}

// providerProtocol reports the wire protocol of a request. The standard native
// OpenRouter destination picks the protocol from the engine, every other
// destination always uses its configured protocol.
func providerProtocol(config provider.Config, engine string) string {
	if strings.ToLower(strings.TrimSpace(config.Provider)) == provider.ProviderOpenRouter {
		switch strings.ToLower(strings.TrimSpace(engine)) {
		case provider.EngineCodex:
			return provider.ProtocolChat
		case provider.EngineClaude:
			return provider.ProtocolMessages
		default:
			return provider.ProtocolChat
		}
	}
	if config.Protocol == "" {
		return provider.ProtocolChat
	}
	return config.Protocol
}

// providerModel returns the model to request.
func providerModel(config provider.Config) string {
	if strings.TrimSpace(config.Model) != "" {
		return config.Model
	}
	return Model
}

// Local Ollama Qwen 3.5 can spend the entire response budget on
// reasoning, leaving the editor with an empty draft or tool call.
func marshalChatPayload(cfg provider.Config, body object) ([]byte, error) {
	model, _, _ := strings.Cut(strings.ToLower(providerModel(cfg)), ":")
	if model == "qwen3.5" {
		if u, err := url.Parse(cfg.BaseURL); err == nil && u.Port() == "11434" &&
			(strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback()) {
			body["reasoning_effort"] = "none"
		}
	}
	return json.Marshal(body)
}

// providerPayload builds a request body for the given protocol.
func providerPayload(config provider.Config, protocol, system, user string, maxTokens int) ([]byte, error) {
	model := providerModel(config)
	switch protocol {
	case provider.ProtocolResponses:
		return json.Marshal(object{
			"model": model,
			"input": []object{
				{"role": "system", "content": []object{{"type": "input_text", "text": system}}},
				{"role": "user", "content": []object{{"type": "input_text", "text": user}}},
			},
			"max_output_tokens": maxTokens,
		})
	case provider.ProtocolMessages:
		return json.Marshal(object{
			"model":      model,
			"max_tokens": maxTokens,
			"system":     system,
			"messages":   []object{{"role": "user", "content": user}},
		})
	default:
		return marshalChatPayload(config, object{
			"model":       model,
			"messages":    []object{{"role": "system", "content": system}, {"role": "user", "content": user}},
			"max_tokens":  maxTokens,
			"tool_choice": "none",
		})
	}
}

// providerReply extracts the assistant text from a provider response. The
// strict mode rejects unfinished answers and tool calls.
func providerReply(protocol string, body []byte, strict bool) (string, error) {
	switch protocol {
	case provider.ProtocolResponses:
		var result struct {
			Status string `json:"status"`
			Output []struct {
				Type    string `json:"type"`
				Content []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"output"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			return "", errors.New("invalid response")
		}
		if strict && result.Status != "" && result.Status != "completed" {
			return "", errors.New("unsupported response")
		}
		for _, item := range result.Output {
			if item.Type == "function_call" || item.Type == "tool_call" {
				return "", errors.New("unsupported response")
			}
			for _, part := range item.Content {
				if part.Type == "output_text" && strings.TrimSpace(part.Text) != "" {
					return part.Text, nil
				}
			}
		}
		return "", errors.New("invalid response")
	case provider.ProtocolMessages:
		var result struct {
			StopReason string `json:"stop_reason"`
			Content    []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			return "", errors.New("invalid response")
		}
		if strict && result.StopReason != "" && result.StopReason != "end_turn" && result.StopReason != "stop_sequence" {
			return "", errors.New("unsupported response")
		}
		for _, part := range result.Content {
			if part.Type == "tool_use" {
				return "", errors.New("unsupported response")
			}
			if part.Type == "text" && strings.TrimSpace(part.Text) != "" {
				return part.Text, nil
			}
		}
		return "", errors.New("invalid response")
	default:
		var result struct {
			Choices []struct {
				FinishReason string `json:"finish_reason"`
				Message      struct {
					Content   string          `json:"content"`
					ToolCalls json.RawMessage `json:"tool_calls"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.Unmarshal(body, &result); err != nil || len(result.Choices) == 0 {
			return "", errors.New("invalid response")
		}
		choice := result.Choices[0]
		if strict {
			if choice.FinishReason != "" && choice.FinishReason != "stop" {
				return "", errors.New("unsupported response")
			}
			if len(choice.Message.ToolCalls) > 0 && string(choice.Message.ToolCalls) != "null" && string(choice.Message.ToolCalls) != "[]" {
				return "", errors.New("unsupported response")
			}
		}
		return choice.Message.Content, nil
	}
}

// checkHTTPClient is replaceable by package tests; production uses a bounded
// client which refuses redirects so credentials cannot be forwarded.
var checkHTTPClient = &http.Client{
	Timeout:       60 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

const openRouterKeyEndpoint = "https://openrouter.ai/api/v1/key"

type providerCheckError struct {
	statusCode     int
	code           string
	message        string
	upstreamStatus int
}

func (e *providerCheckError) Error() string { return e.message }

func checkFailure(statusCode int, code, message string, upstreamStatus int) error {
	return &providerCheckError{statusCode: statusCode, code: code, message: message, upstreamStatus: upstreamStatus}
}

func checkTransportFailure(err error, modelCheck bool) error {
	var networkErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &networkErr) && networkErr.Timeout()) {
		message := "OpenRouter key check timed out"
		if modelCheck {
			message = "AI service connection failed"
		}
		return checkFailure(http.StatusGatewayTimeout, "timeout", message, 0)
	}
	message := "OpenRouter key check could not reach the service"
	if modelCheck {
		message = "AI service connection failed"
	}
	return checkFailure(http.StatusBadGateway, "network", message, 0)
}

func checkUpstreamStatus(status int, modelCheck bool) error {
	message := fmt.Sprintf("OpenRouter key check failed (HTTP %d)", status)
	if modelCheck {
		message = fmt.Sprintf("AI service check failed (HTTP %d)", status)
	}
	localStatus := http.StatusBadGateway
	code := "provider"
	switch status {
	case http.StatusUnauthorized:
		localStatus, code = http.StatusUnauthorized, "unauthorized"
	case http.StatusForbidden:
		localStatus, code = http.StatusForbidden, "forbidden"
	case http.StatusPaymentRequired:
		localStatus, code = http.StatusPaymentRequired, "credits"
	case http.StatusTooManyRequests:
		localStatus, code = http.StatusTooManyRequests, "rate_limit"
	case http.StatusBadRequest, http.StatusUnprocessableEntity, http.StatusNotFound:
		if modelCheck {
			localStatus, code = http.StatusBadRequest, "model"
		}
	}
	return checkFailure(localStatus, code, message, status)
}

func invalidCheckResponse(modelCheck bool) error {
	message := "OpenRouter key check failed (invalid response)"
	if modelCheck {
		message = "AI service check failed (invalid response)"
	}
	return checkFailure(http.StatusBadGateway, "invalid_response", message, 0)
}

func respondCheckFailure(w http.ResponseWriter, err error) {
	var failure *providerCheckError
	if !errors.As(err, &failure) {
		failure = &providerCheckError{statusCode: http.StatusBadGateway, code: "provider", message: "AI service check failed"}
	}
	body := object{"error": failure.message, "code": failure.code}
	if failure.upstreamStatus != 0 {
		body["upstreamStatus"] = failure.upstreamStatus
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(failure.statusCode)
	_ = json.NewEncoder(w).Encode(body)
}

// checkProvider tests the saved settings against the AI service. The upstream
// answer is never echoed back to the caller.
func checkProvider(config provider.Config) error {
	endpoint := config.Endpoint("")
	if endpoint == "" {
		return checkFailure(http.StatusBadRequest, "provider", "AI service is not configured", 0)
	}
	protocol := providerProtocol(config, "")
	payload, err := providerPayload(config, protocol, "You are a connectivity probe.", "Reply with the single word: ok.", 256)
	if err != nil {
		return checkFailure(http.StatusBadRequest, "model", "AI service check could not be prepared", 0)
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return checkFailure(http.StatusBadRequest, "provider", "AI service check could not be prepared", 0)
	}
	req.Header.Set("Accept", "application/json")
	config.Authorize(req)
	resp, err := checkHTTPClient.Do(req)
	if err != nil {
		return checkTransportFailure(err, true)
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, providerMaxResponse))
	if resp.StatusCode != http.StatusOK {
		return checkUpstreamStatus(resp.StatusCode, true)
	}
	if readErr != nil {
		return checkTransportFailure(readErr, true)
	}
	if text, err := providerReply(protocol, body, false); err != nil || strings.TrimSpace(text) == "" {
		return invalidCheckResponse(true)
	}
	return nil
}

func checkOpenRouterKey(config provider.Config) error {
	config, err := provider.Normalize(config)
	if err != nil || config.Provider != provider.ProviderOpenRouter || config.BaseURL != strings.TrimSuffix(openRouterKeyEndpoint, "/key") {
		return checkFailure(http.StatusBadRequest, "unsupported", "Key verification is only available for native OpenRouter", 0)
	}
	if strings.TrimSpace(config.Key) == "" {
		return checkFailure(http.StatusBadRequest, "missing_key", "OpenRouter API key is not configured", 0)
	}
	req, err := http.NewRequest(http.MethodGet, openRouterKeyEndpoint, nil)
	if err != nil {
		return checkFailure(http.StatusBadGateway, "provider", "OpenRouter key check could not be prepared", 0)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+config.Key)
	resp, err := checkHTTPClient.Do(req)
	if err != nil {
		return checkTransportFailure(err, false)
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, providerMaxResponse))
	if resp.StatusCode != http.StatusOK {
		return checkUpstreamStatus(resp.StatusCode, false)
	}
	if readErr != nil {
		return checkTransportFailure(readErr, false)
	}
	var payload struct {
		Data map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(body, &payload); err != nil || payload.Data == nil {
		return invalidCheckResponse(false)
	}
	return nil
}
