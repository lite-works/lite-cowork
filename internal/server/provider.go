package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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
	return a.provider.Save(normalized)
}

// providerProtocol reports the wire protocol of a request. The standard native
// OpenRouter destination picks the protocol from the engine, every other
// destination always uses its configured protocol.
func providerProtocol(config provider.Config, engine string) string {
	if strings.ToLower(strings.TrimSpace(config.Provider)) == provider.ProviderOpenRouter {
		switch strings.ToLower(strings.TrimSpace(engine)) {
		case provider.EngineCodex:
			return provider.ProtocolResponses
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
		return json.Marshal(object{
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

// checkProvider tests the saved settings against the AI service. The upstream
// answer is never echoed back to the caller.
func checkProvider(config provider.Config) error {
	endpoint := config.Endpoint("")
	if endpoint == "" {
		return errors.New("AI service is not configured")
	}
	protocol := providerProtocol(config, "")
	payload, err := providerPayload(config, protocol, "You are a connectivity probe.", "Reply with the single word: ok.", 32)
	if err != nil {
		return errors.New("AI service check could not be prepared")
	}
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return errors.New("AI service check could not be prepared")
	}
	req.Header.Set("Accept", "application/json")
	config.Authorize(req)
	resp, err := checkHTTPClient.Do(req)
	if err != nil {
		return errors.New("AI service connection failed")
	}
	defer resp.Body.Close()
	body, readErr := io.ReadAll(io.LimitReader(resp.Body, providerMaxResponse))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("AI service check failed (HTTP %d)", resp.StatusCode)
	}
	if readErr != nil {
		return errors.New("AI service check failed (invalid response)")
	}
	if _, err := providerReply(protocol, body, false); err != nil {
		return errors.New("AI service check failed (invalid response)")
	}
	return nil
}
