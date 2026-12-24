package provider

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestNormalizeStandardOpenRouter(t *testing.T) {
	config, err := Normalize(Config{Provider: ProviderOpenRouter})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if config.Provider != ProviderOpenRouter {
		t.Fatalf("unexpected provider %q", config.Provider)
	}
	if config.BaseURL != "https://openrouter.ai/api/v1" {
		t.Fatalf("unexpected base %q", config.BaseURL)
	}
	if config.Protocol != "" {
		t.Fatalf("the openrouter protocol must stay empty, got %q", config.Protocol)
	}
	if config.Model != DefaultOpenRouterModel {
		t.Fatalf("unexpected model %q", config.Model)
	}
	if config.Auth != AuthBearer {
		t.Fatalf("unexpected auth %q", config.Auth)
	}
}

func TestNormalizeNewDefaultUsesBadlandsNativeEndpoints(t *testing.T) {
	config, err := Normalize(Config{})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if config.Provider != ProviderBadlandsLabs || config.BaseURL != canonicalBadlandsBase || config.Model != DefaultBadlandsModel {
		t.Fatalf("unexpected default destination: provider %q, base %q, model %q", config.Provider, config.BaseURL, config.Model)
	}
	if config.Protocol != "" || config.Auth != AuthBearer {
		t.Fatalf("unexpected default protocol or auth: %q, %q", config.Protocol, config.Auth)
	}
	if !config.Supports(EngineCodex) || !config.Supports(EngineClaude) {
		t.Fatal("the native Badlands destination must serve both engines")
	}
	if config.Endpoint(EngineCodex) != canonicalBadlandsBase+"/chat/completions" || config.Endpoint(EngineClaude) != canonicalBadlandsBase+"/messages" {
		t.Fatalf("unexpected native endpoints: Codex %q, Claude %q", config.Endpoint(EngineCodex), config.Endpoint(EngineClaude))
	}
}

func TestBadlandsAddressIsFixedAndRejectsLookalikeHosts(t *testing.T) {
	for _, base := range []string{
		"https://api.badlandslabs.com.attacker.example/v1",
		"https://api.badlandslabs.com.evil/v1",
		"https://badlandslabs.com/v1",
		"https://api.badlandslabs.com/v1/chat/completions",
	} {
		if _, err := Normalize(Config{Provider: ProviderBadlandsLabs, BaseURL: base}); err == nil {
			t.Fatalf("accepted noncanonical Badlands address %q", base)
		}
	}
}

func TestBadlandsKeysRemainOpaqueBearerCredentials(t *testing.T) {
	keys := []string{
		"sk-bld-v1." + strings.Repeat("a", 64),
		"sk-bld-v1-" + strings.Repeat("b", 64),
		"sk-bld-v1-r-" + strings.Repeat("A", 43),
		"sk-bld-v2-" + strings.Repeat("c", 64),
	}
	for _, key := range keys {
		config, err := Normalize(Config{Provider: ProviderBadlandsLabs, Key: key})
		if err != nil {
			t.Fatalf("normalize Badlands credential: %v", err)
		}
		request, err := http.NewRequest(http.MethodPost, config.Endpoint(EngineCodex), nil)
		if err != nil {
			t.Fatalf("build request: %v", err)
		}
		config.Authorize(request)
		if got := request.Header.Get("Authorization"); got != "Bearer "+key {
			t.Fatal("the Badlands credential was not preserved as a bearer value")
		}
		if request.Header.Get("X-Api-Key") != "" {
			t.Fatal("the Badlands credential was duplicated under another auth scheme")
		}
	}
}

func TestBadlandsCredentialsCannotUseAnotherProviderOrAuthStyle(t *testing.T) {
	key := "sk-bld-v1-r-" + strings.Repeat("A", 43)
	for _, config := range []Config{
		{Provider: ProviderOpenRouter, Key: key},
		{Provider: ProviderOpenAI, Model: "fixture", Key: key},
		{Provider: ProviderAnthropic, Model: "fixture", Key: key},
		{Provider: ProviderBadlandsLabs, Auth: AuthXAPIKey, Key: key},
	} {
		if _, err := Normalize(config); err == nil || strings.Contains(err.Error(), key) {
			t.Fatal("a mismatched credential was accepted or exposed")
		}
	}
}

func TestStoreDoesNotSendBadlandsKeyFromLegacyProvider(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{"config":{"baseUrl":"https://openrouter.ai/api/v1","model":"@preset/auto","auth":"bearer","remember":true},"key":"sk-bld-v1-r-` + strings.Repeat("A", 43) + `"}`)
	if err := os.WriteFile(filepath.Join(dir, settingsFileName), data, 0o600); err != nil {
		t.Fatalf("write legacy settings: %v", err)
	}
	store := NewStore(dir)
	config, err := store.Snapshot()
	if err == nil || config.Provider != ProviderOpenRouter {
		t.Fatal("legacy settings were moved or the mismatched key became ready")
	}
	if _, err := store.Active(); err == nil {
		t.Fatal("a Badlands key became active on the legacy provider")
	}
}

func TestNormalizeOpenRouterUsesTheFixedPublicAddress(t *testing.T) {
	for _, base := range []string{"", "https://openrouter.ai/api", "https://openrouter.ai/api/v1"} {
		config, err := Normalize(Config{Provider: ProviderOpenRouter, BaseURL: base})
		if err != nil {
			t.Fatalf("normalize %q: %v", base, err)
		}
		if config.BaseURL != "https://openrouter.ai/api/v1" {
			t.Fatalf("unexpected base %q for %q", config.BaseURL, base)
		}
		if config.Model != DefaultOpenRouterModel {
			t.Fatalf("unexpected model %q", config.Model)
		}
	}
	if _, err := Normalize(Config{Provider: ProviderOpenRouter, BaseURL: "https://gateway.example.com"}); err == nil {
		t.Fatal("the openrouter address is fixed")
	}
}

func TestNormalizeStandardProviders(t *testing.T) {
	openai, err := Normalize(Config{Provider: ProviderOpenAI, Model: "gpt-4o"})
	if err != nil {
		t.Fatalf("normalize openai: %v", err)
	}
	if openai.BaseURL != "https://api.openai.com/v1" {
		t.Fatalf("unexpected base %q", openai.BaseURL)
	}
	if openai.Protocol != ProtocolResponses {
		t.Fatalf("the openai protocol must default to responses, got %q", openai.Protocol)
	}
	if openai.Auth != AuthBearer {
		t.Fatalf("unexpected auth %q", openai.Auth)
	}
	anthropic, err := Normalize(Config{Provider: ProviderAnthropic, Model: "claude-sonnet-4"})
	if err != nil {
		t.Fatalf("normalize anthropic: %v", err)
	}
	if anthropic.BaseURL != "https://api.anthropic.com/v1" {
		t.Fatalf("unexpected base %q", anthropic.BaseURL)
	}
	if anthropic.Protocol != ProtocolMessages {
		t.Fatalf("unexpected protocol %q", anthropic.Protocol)
	}
	if anthropic.Auth != AuthXAPIKey {
		t.Fatalf("unexpected auth %q", anthropic.Auth)
	}
	selected, err := Normalize(Config{Provider: ProviderAnthropic, Model: "claude-sonnet-4", Auth: AuthBearer})
	if err != nil {
		t.Fatalf("normalize anthropic with bearer: %v", err)
	}
	if selected.Auth != AuthBearer {
		t.Fatalf("bearer must stay selectable for anthropic, got %q", selected.Auth)
	}
}

func TestNormalizeRejectsIncompatibleProtocols(t *testing.T) {
	cases := []Config{
		{Provider: ProviderOpenRouter, Protocol: ProtocolChat},
		{Provider: ProviderOpenRouter, Protocol: ProtocolResponses},
		{Provider: ProviderOpenRouter, Protocol: ProtocolMessages},
		{Provider: ProviderOpenAI, Model: "m", Protocol: ProtocolMessages},
		{Provider: ProviderAnthropic, Model: "m", Protocol: ProtocolResponses},
		{Provider: ProviderAnthropic, Model: "m", Protocol: ProtocolChat},
	}
	for _, config := range cases {
		if _, err := Normalize(config); err == nil {
			t.Fatalf("expected an error for %+v", config)
		}
	}
}

func TestNormalizeRequiresAModelForACustomDestination(t *testing.T) {
	if _, err := Normalize(Config{Provider: ProviderOpenAI}); err == nil {
		t.Fatal("a custom destination must require a model")
	}
	if _, err := Normalize(Config{Provider: ProviderAnthropic}); err == nil {
		t.Fatal("a custom destination must require a model")
	}
	if _, err := Normalize(Config{Provider: ProviderOpenAI, BaseURL: "https://gateway.example.com"}); err == nil {
		t.Fatal("a custom address must require a model")
	}
}

func TestNormalizeRejectsUnknownValues(t *testing.T) {
	cases := []Config{
		{Provider: "unknown", Model: "m"},
		{Provider: ProviderOpenAI, Model: "m", Protocol: "grpc"},
		{Provider: ProviderOpenAI, Model: "m", Auth: "basic"},
	}
	for _, config := range cases {
		if _, err := Normalize(config); err == nil {
			t.Fatalf("expected an error for %+v", config)
		}
	}
}

func TestNormalizeBaseURL(t *testing.T) {
	cases := []struct {
		name    string
		base    string
		want    string
		wantErr bool
	}{
		{name: "path prefix", base: "https://gateway.example.com/proxy", want: "https://gateway.example.com/proxy/v1"},
		{name: "version present", base: "https://gateway.example.com/v1", want: "https://gateway.example.com/v1"},
		{name: "full endpoint", base: "https://gateway.example.com/v1/responses", want: "https://gateway.example.com/v1/responses"},
		{name: "full chat endpoint", base: "https://gateway.example.com/v1/chat/completions", want: "https://gateway.example.com/v1/chat/completions"},
		{name: "loopback http", base: "http://127.0.0.1:8080", want: "http://127.0.0.1:8080/v1"},
		{name: "localhost http", base: "http://localhost:8080", want: "http://localhost:8080/v1"},
		{name: "without a scheme", base: "gateway.example.com", want: "https://gateway.example.com/v1"},
		{name: "plain http", base: "http://gateway.example.com", wantErr: true},
		{name: "user name", base: "https://user:secret@gateway.example.com", wantErr: true},
		{name: "query", base: "https://gateway.example.com/v1?token=1", wantErr: true},
		{name: "fragment", base: "https://gateway.example.com/v1#part", wantErr: true},
		{name: "other scheme", base: "ftp://gateway.example.com", wantErr: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			config, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: testCase.base})
			if testCase.wantErr {
				if err == nil {
					t.Fatalf("expected an error for %q", testCase.base)
				}
				return
			}
			if err != nil {
				t.Fatalf("normalize %q: %v", testCase.base, err)
			}
			if config.BaseURL != testCase.want {
				t.Fatalf("unexpected base %q, want %q", config.BaseURL, testCase.want)
			}
		})
	}
}

func TestNormalizeKeepsAnyCredentialFormat(t *testing.T) {
	for _, key := range []string{"sk-or-v1-abc", "sk-ant-123", "plain-token", "a b c"} {
		config, err := Normalize(Config{Provider: ProviderOpenRouter, Key: key})
		if err != nil {
			t.Fatalf("normalize %q: %v", key, err)
		}
		if config.Key != key {
			t.Fatalf("the credential was changed to %q", config.Key)
		}
	}
}

func TestNormalizeNoAuthOnlyForALocalAddress(t *testing.T) {
	if _, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", NoAuth: true}); err == nil {
		t.Fatal("no-auth must be refused for a remote address")
	}
	config, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: "http://127.0.0.1:1234/v1", NoAuth: true})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if !config.NoAuth {
		t.Fatal("no-auth must be kept")
	}
	if _, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", NoAuth: true, Key: "secret"}); err == nil {
		t.Fatal("no-auth must not be combined with a credential")
	}
}

func TestErrorsNeverEchoTheCredential(t *testing.T) {
	_, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", Key: "secret-value\x00"})
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "secret-value") {
		t.Fatalf("the credential was reported: %v", err)
	}
}

func TestEndpoint(t *testing.T) {
	openrouter, err := Normalize(Config{Provider: ProviderOpenRouter})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	cases := map[string]string{
		EngineCodex:  "https://openrouter.ai/api/v1/chat/completions",
		EngineClaude: "https://openrouter.ai/api/v1/messages",
		"":           "https://openrouter.ai/api/v1/chat/completions",
	}
	for engine, want := range cases {
		if got := openrouter.Endpoint(engine); got != want {
			t.Fatalf("unexpected endpoint %q for %q, want %q", got, engine, want)
		}
	}
	openai, err := Normalize(Config{Provider: ProviderOpenAI, Model: "gpt-4o"})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if got := openai.Endpoint(EngineCodex); got != "https://api.openai.com/v1/responses" {
		t.Fatalf("unexpected endpoint %q", got)
	}
	chat, err := Normalize(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Protocol: ProtocolChat})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if got := chat.Endpoint(EngineCodex); got != "https://api.openai.com/v1/chat/completions" {
		t.Fatalf("a custom destination must always use the configured protocol, got %q", got)
	}
	anthropic, err := Normalize(Config{Provider: ProviderAnthropic, Model: "claude-sonnet-4"})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if got := anthropic.Endpoint(EngineClaude); got != "https://api.anthropic.com/v1/messages" {
		t.Fatalf("unexpected endpoint %q", got)
	}
	full, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: "https://gateway.example.com/v1/responses"})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if got := full.Endpoint(EngineCodex); got != "https://gateway.example.com/v1/responses" {
		t.Fatalf("a full endpoint must not be doubled, got %q", got)
	}
}

func TestSupports(t *testing.T) {
	openrouter, _ := Normalize(Config{Provider: ProviderOpenRouter})
	if !openrouter.Supports(EngineCodex) || !openrouter.Supports(EngineClaude) {
		t.Fatal("the openrouter destination must serve both engines")
	}
	for _, protocol := range []string{ProtocolResponses, ProtocolChat} {
		openai, err := Normalize(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Protocol: protocol})
		if err != nil {
			t.Fatalf("normalize: %v", err)
		}
		if !openai.Supports(EngineCodex) {
			t.Fatalf("the openai %s protocol must serve codex", protocol)
		}
		if openai.Supports(EngineClaude) {
			t.Fatalf("the openai %s protocol must not serve claude", protocol)
		}
	}
	anthropic, _ := Normalize(Config{Provider: ProviderAnthropic, Model: "claude-sonnet-4"})
	if !anthropic.Supports(EngineClaude) {
		t.Fatal("the anthropic service must serve claude")
	}
	if anthropic.Supports(EngineCodex) {
		t.Fatal("the anthropic service must not serve codex")
	}
}

func TestFullAddressNamesTheProtocol(t *testing.T) {
	config, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: "https://gateway.example.com/v1/responses"})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if config.Protocol != ProtocolResponses {
		t.Fatalf("unexpected protocol %q", config.Protocol)
	}
	if got := config.Endpoint(EngineCodex); got != "https://gateway.example.com/v1/responses" {
		t.Fatalf("unexpected endpoint %q", got)
	}
	if _, err := Normalize(Config{Provider: ProviderOpenAI, Model: "m", Protocol: ProtocolChat, BaseURL: "https://gateway.example.com/v1/responses"}); err == nil {
		t.Fatal("a contradicting protocol must be refused")
	}
}

func TestAuthorize(t *testing.T) {
	request, err := http.NewRequest(http.MethodPost, "https://api.openai.com/v1/responses", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	Config{Provider: ProviderOpenAI, Model: "m", Auth: AuthBearer, Key: "bearer-key"}.Authorize(request)
	if got := request.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("unexpected content type %q", got)
	}
	if got := request.Header.Get("Authorization"); got != "Bearer bearer-key" {
		t.Fatalf("unexpected authorization %q", got)
	}
	if request.Header.Get("X-Api-Key") != "" {
		t.Fatal("the bearer style must not send an api key header")
	}
	if request.Header.Get(TitleHeader) != "" {
		t.Fatal("the title header belongs to the openrouter destination only")
	}

	anthropic, err := http.NewRequest(http.MethodPost, "https://api.anthropic.com/v1/messages", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	Config{Provider: ProviderAnthropic, Model: "m", Auth: AuthXAPIKey, Key: "anthropic-key"}.Authorize(anthropic)
	if got := anthropic.Header.Get("X-Api-Key"); got != "anthropic-key" {
		t.Fatalf("unexpected api key %q", got)
	}
	if got := anthropic.Header.Get("anthropic-version"); got != AnthropicVersion {
		t.Fatalf("unexpected version header %q", got)
	}
	if anthropic.Header.Get("Authorization") != "" {
		t.Fatal("the api key style must not send an authorization header")
	}

	router, err := http.NewRequest(http.MethodPost, "https://openrouter.ai/api/v1/responses", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	Config{Provider: ProviderOpenRouter, Model: DefaultOpenRouterModel, Key: "router-key"}.Authorize(router)
	if got := router.Header.Get(TitleHeader); got != TitleValue {
		t.Fatalf("unexpected title header %q", got)
	}
	if got := router.Header.Get("Authorization"); got != "Bearer router-key" {
		t.Fatalf("unexpected authorization %q", got)
	}
}

func TestAuthorizeWithoutACredentialKeepsTheVersionHeader(t *testing.T) {
	request, err := http.NewRequest(http.MethodPost, "http://127.0.0.1:1234/v1/messages", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	Config{Provider: ProviderAnthropic, Model: "m", BaseURL: "http://127.0.0.1:1234/v1", NoAuth: true}.Authorize(request)
	if request.Header.Get("Authorization") != "" || request.Header.Get("X-Api-Key") != "" {
		t.Fatal("no-auth must not send a credential")
	}
	if got := request.Header.Get("anthropic-version"); got != AnthropicVersion {
		t.Fatalf("no-auth must still send the version header, got %q", got)
	}
	if got := request.Header.Get("Content-Type"); got != "application/json" {
		t.Fatal("no-auth must still set the content type")
	}
}

func TestConfigJSONShape(t *testing.T) {
	data, err := json.Marshal(Config{
		Provider: ProviderOpenAI,
		BaseURL:  "https://api.openai.com/v1",
		Protocol: ProtocolResponses,
		Model:    "gpt-4o",
		Auth:     AuthBearer,
		Remember: true,
		Key:      "secret-value",
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	text := string(data)
	for _, field := range []string{"provider", "baseUrl", "protocol", "model", "auth", "remember", "noAuth"} {
		if !strings.Contains(text, `"`+field+`"`) {
			t.Fatalf("the field %q is missing from %s", field, text)
		}
	}
	if strings.Contains(text, "secret-value") {
		t.Fatalf("the credential was serialized: %s", text)
	}
	if strings.Contains(text, `"Key"`) {
		t.Fatalf("the credential field was serialized: %s", text)
	}
}

func TestStoreSaveAndSnapshot(t *testing.T) {
	store := NewStore(t.TempDir())
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "session-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	config, err := store.Snapshot()
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	if config.Key != "" {
		t.Fatal("the snapshot must be sanitized")
	}
	if config.Provider != ProviderOpenRouter || config.Model != DefaultOpenRouterModel {
		t.Fatalf("unexpected snapshot %+v", config)
	}
	active, err := store.Active()
	if err != nil {
		t.Fatalf("active: %v", err)
	}
	if active.Key != "session-key" {
		t.Fatalf("unexpected credential %q", active.Key)
	}
}

func TestStoreBlankKeyKeepsTheKeyOfTheSameDestination(t *testing.T) {
	store := NewStore(t.TempDir())
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "first-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := store.Save(Config{Provider: ProviderOpenRouter}); err != nil {
		t.Fatalf("save without a key: %v", err)
	}
	active, err := store.Active()
	if err != nil {
		t.Fatalf("active: %v", err)
	}
	if active.Key != "first-key" {
		t.Fatalf("a blank key must keep the key of the same destination, got %q", active.Key)
	}
}

func TestStoreDoesNotTransferTheKeyToAnotherDestination(t *testing.T) {
	store := NewStore(t.TempDir())
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "first-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "gpt-4o"}); err != nil {
		t.Fatalf("save another destination: %v", err)
	}
	if _, err := store.Active(); err == nil {
		t.Fatal("a new destination must not inherit the credential")
	}
	config, err := store.Snapshot()
	if err == nil {
		t.Fatal("the service must not be ready without a credential")
	}
	if config.Provider != ProviderOpenAI {
		t.Fatalf("unexpected destination %q", config.Provider)
	}
	if config.Key != "" {
		t.Fatal("the snapshot must be sanitized")
	}
}

func TestStoreNewBadlandsDefaultDoesNotAdoptAnOpenRouterKey(t *testing.T) {
	store := NewStore(t.TempDir())
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "fixture-openrouter-key"}); err != nil {
		t.Fatalf("save old destination: %v", err)
	}
	if err := store.Save(Config{}); err != nil {
		t.Fatalf("save new default: %v", err)
	}
	config, err := store.Snapshot()
	if err == nil {
		t.Fatal("the Badlands destination must not inherit the OpenRouter credential")
	}
	if config.Provider != ProviderBadlandsLabs || config.BaseURL != canonicalBadlandsBase {
		t.Fatalf("unexpected new default: provider %q, base %q", config.Provider, config.BaseURL)
	}
	if config.Key != "" {
		t.Fatal("the snapshot exposed a credential")
	}
}

func TestNewStoreShowsBadlandsBeforeTheOwnerEntersAKey(t *testing.T) {
	store := NewStore(t.TempDir())
	config, err := store.Snapshot()
	if err == nil {
		t.Fatal("a new store without a key must not be ready")
	}
	if config.Provider != ProviderBadlandsLabs || config.BaseURL != canonicalBadlandsBase || config.Model != DefaultBadlandsModel {
		t.Fatalf("unexpected new-store defaults: provider %q, base %q, model %q", config.Provider, config.BaseURL, config.Model)
	}
	if config.Key != "" {
		t.Fatal("the new-store snapshot contains a credential")
	}
}

func TestStoreLoadsSettingsWithoutProviderOnTheLegacyOpenRouterRoute(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{"config":{"baseUrl":"https://openrouter.ai/api/v1","model":"@preset/auto","auth":"bearer","remember":true},"key":"fixture-legacy-key"}`)
	if err := os.WriteFile(filepath.Join(dir, settingsFileName), data, 0o600); err != nil {
		t.Fatalf("write legacy settings: %v", err)
	}
	store := NewStore(dir)
	config, err := store.Snapshot()
	if err != nil {
		t.Fatalf("load legacy settings: %v", err)
	}
	if config.Provider != ProviderOpenRouter || config.BaseURL != canonicalOpenRouterBase {
		t.Fatalf("legacy settings moved to %q at %q", config.Provider, config.BaseURL)
	}
	active, err := store.Active()
	if err != nil || active.Key != "fixture-legacy-key" {
		t.Fatal("legacy credential did not remain attached to its original destination")
	}
}

func TestStoreDoesNotUseLegacyEncryptedKeyMaterial(t *testing.T) {
	dir := t.TempDir()
	data := []byte(`{"config":{"provider":"openrouter","baseUrl":"https://openrouter.ai/api/v1","model":"@preset/auto","auth":"bearer","remember":true},"key":"sk-bar-v1-` + strings.Repeat("d", 64) + `"}`)
	if err := os.WriteFile(filepath.Join(dir, settingsFileName), data, 0o600); err != nil {
		t.Fatalf("write legacy settings: %v", err)
	}
	store := NewStore(dir)
	config, err := store.Snapshot()
	if err == nil || config.Provider != ProviderOpenRouter || config.Key != "" {
		t.Fatal("encrypted legacy key material became an active API credential")
	}
	if _, err := store.Active(); err == nil {
		t.Fatal("the service became ready with encrypted legacy key material")
	}
}

func TestStoreKeepsNativeBadlandsKeyUnchangedAcrossReload(t *testing.T) {
	dir := t.TempDir()
	key := "sk-bld-v2-" + strings.Repeat("e", 64)
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderBadlandsLabs, Key: key, Remember: true}); err != nil {
		t.Fatalf("save native key: %v", err)
	}
	reloaded := NewStore(dir)
	active, err := reloaded.Active()
	if err != nil || active.Provider != ProviderBadlandsLabs || active.Key != key {
		t.Fatal("the native Badlands key changed while loading saved settings")
	}
}

func TestStoreAlwaysPersistsTheDestination(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Key: "session-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	path := filepath.Join(dir, settingsFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("the destination must be written: %v", err)
	}
	if !strings.Contains(string(data), "gpt-4o") {
		t.Fatalf("the model must be written: %s", data)
	}
	if strings.Contains(string(data), "session-key") {
		t.Fatalf("the credential must not be written without remember: %s", data)
	}
	restored := NewStore(dir)
	config, err := restored.Snapshot()
	if err == nil {
		t.Fatal("the restored service must not be ready without a credential")
	}
	if config.Provider != ProviderOpenAI || config.Model != "gpt-4o" {
		t.Fatalf("the destination must survive a restart: %+v", config)
	}
}

func TestStoreRemembersTheCredentialOnlyOnRequest(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "remembered-key", Remember: true}); err != nil {
		t.Fatalf("save: %v", err)
	}
	path := filepath.Join(dir, settingsFileName)
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read the saved settings: %v", err)
	}
	if !strings.Contains(string(data), "remembered-key") {
		t.Fatal("the remembered credential must be on disk")
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("unexpected permissions %v", info.Mode().Perm())
		}
	}
	restored := NewStore(dir)
	active, err := restored.Active()
	if err != nil {
		t.Fatalf("the remembered settings must be restored: %v", err)
	}
	if active.Key != "remembered-key" {
		t.Fatalf("unexpected credential %q", active.Key)
	}
}

func TestStoreOptOutRemovesOnlyTheSecret(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Key: "remembered-key", Remember: true}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Remember: false}); err != nil {
		t.Fatalf("save without remember: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(dir, settingsFileName))
	if err != nil {
		t.Fatalf("the destination must stay on disk: %v", err)
	}
	if strings.Contains(string(data), "remembered-key") {
		t.Fatalf("the secret must be removed: %s", data)
	}
	if !strings.Contains(string(data), "gpt-4o") {
		t.Fatalf("the destination must survive the opt-out: %s", data)
	}
	restored := NewStore(dir)
	config, err := restored.Snapshot()
	if err == nil {
		t.Fatal("the restored service must not be ready without a credential")
	}
	if config.Model != "gpt-4o" {
		t.Fatalf("the destination must survive the opt-out: %+v", config)
	}
}

func TestStoreNeverKeepsASecretForNoAuth(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: "http://127.0.0.1:9/v1", Key: "secret-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "m", BaseURL: "http://127.0.0.1:9/v1", NoAuth: true, Remember: true}); err != nil {
		t.Fatalf("save without auth: %v", err)
	}
	active, err := store.Active()
	if err != nil {
		t.Fatalf("a no-auth destination must be ready: %v", err)
	}
	if active.Key != "" {
		t.Fatal("no-auth must not keep a secret")
	}
	data, err := os.ReadFile(filepath.Join(dir, settingsFileName))
	if err != nil {
		t.Fatalf("read the saved settings: %v", err)
	}
	if strings.Contains(string(data), "secret-key") {
		t.Fatalf("no-auth must not keep a secret on disk: %s", data)
	}
}

func TestFailedWriteKeepsTheStoredState(t *testing.T) {
	store := NewStore(t.TempDir())
	if err := store.Save(Config{Provider: ProviderOpenAI, Model: "gpt-4o", Key: "kept-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	original := writeSettings
	writeSettings = func(path string, data []byte) error { return errors.New("the disk is full") }
	defer func() { writeSettings = original }()
	if err := store.Save(Config{Provider: ProviderAnthropic, Model: "claude", Key: "new-key"}); err == nil {
		t.Fatal("expected the write to fail")
	}
	active, err := store.Active()
	if err != nil {
		t.Fatalf("active: %v", err)
	}
	if active.Provider != ProviderOpenAI || active.Model != "gpt-4o" || active.Key != "kept-key" {
		t.Fatalf("a failed write must not change the stored state: %+v", active)
	}
}

func TestStoreClearRemovesEverything(t *testing.T) {
	dir := t.TempDir()
	legacy := filepath.Join(dir, legacyFileName)
	if err := os.WriteFile(legacy, []byte("blob"), 0o600); err != nil {
		t.Fatalf("write the legacy cache: %v", err)
	}
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "key", Remember: true}); err != nil {
		t.Fatalf("save: %v", err)
	}
	if !store.Legacy() {
		t.Fatal("the legacy cache must be detected")
	}
	if err := store.Clear(); err != nil {
		t.Fatalf("clear: %v", err)
	}
	if store.Legacy() {
		t.Fatal("the legacy cache must be removed")
	}
	if _, err := os.Stat(legacy); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the legacy cache must be gone")
	}
	if _, err := os.Stat(filepath.Join(dir, settingsFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the saved settings must be gone")
	}
	if _, err := store.Active(); err == nil {
		t.Fatal("the store must be empty after a clear")
	}
}

func TestLegacyCacheIsInert(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, legacyFileName), []byte("not-a-credential"), 0o600); err != nil {
		t.Fatalf("write the legacy cache: %v", err)
	}
	store := NewStore(dir)
	if _, err := store.Active(); err == nil {
		t.Fatal("the legacy cache must not act as the credential")
	}
	if !store.Legacy() {
		t.Fatal("the legacy cache must be reported")
	}
}

func TestStoreConcurrentUse(t *testing.T) {
	store := NewStore(t.TempDir())
	var group sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for round := 0; round < 20; round++ {
				_ = store.Save(Config{Provider: ProviderOpenRouter, Key: "concurrent-key"})
				_, _ = store.Snapshot()
				_, _ = store.Active()
				_ = store.Legacy()
			}
		}()
	}
	group.Wait()
}

// settingsRequest mirrors the flat body of POST /api/settings, so a change of
// the shared field names is caught here.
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

func TestSettingsRequestContract(t *testing.T) {
	body := []byte(`{"provider":"openai","baseUrl":"https://api.openai.com","protocol":"responses","model":"gpt-4o","auth":"bearer","remember":true,"noAuth":false,"key":"plain-key"}`)
	var request settingsRequest
	if err := json.Unmarshal(body, &request); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if request.Provider != ProviderOpenAI || request.BaseURL != "https://api.openai.com" || request.Protocol != ProtocolResponses {
		t.Fatalf("unexpected request %+v", request)
	}
	if request.Model != "gpt-4o" || request.Auth != AuthBearer || !request.Remember || request.NoAuth {
		t.Fatalf("unexpected request %+v", request)
	}
	if request.Key != "plain-key" {
		t.Fatalf("unexpected key %q", request.Key)
	}
	withoutKey := []byte(`{"provider":"openai","model":"gpt-4o"}`)
	var optional settingsRequest
	if err := json.Unmarshal(withoutKey, &optional); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if optional.Key != "" {
		t.Fatalf("the key must be optional, got %q", optional.Key)
	}
	config, err := Normalize(Config{
		Provider: optional.Provider,
		Model:    optional.Model,
		Protocol: optional.Protocol,
		Auth:     optional.Auth,
		Remember: optional.Remember,
		NoAuth:   optional.NoAuth,
		Key:      optional.Key,
	})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if config.Key != "" {
		t.Fatal("an omitted key must stay empty")
	}
}

func TestStateContract(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if err := store.Save(Config{Provider: ProviderOpenRouter, Key: "state-key"}); err != nil {
		t.Fatalf("save: %v", err)
	}
	config, err := store.Snapshot()
	if err != nil {
		t.Fatalf("snapshot: %v", err)
	}
	// The readiness of the service is decided with the internal credential,
	// the published configuration stays sanitized.
	active, err := store.Active()
	if err != nil {
		t.Fatalf("active: %v", err)
	}
	ready := active.NoAuth || strings.TrimSpace(active.Key) != ""
	if !ready {
		t.Fatal("the service must be ready")
	}
	state := map[string]any{
		"settings":  map[string]any{"config": config},
		"ready":     ready,
		"legacyKey": store.Legacy(),
	}
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	text := string(data)
	for _, field := range []string{`"settings"`, `"config"`, `"ready"`, `"legacyKey"`, `"baseUrl"`, `"provider"`} {
		if !strings.Contains(text, field) {
			t.Fatalf("the field %s is missing from %s", field, text)
		}
	}
	if strings.Contains(text, "state-key") {
		t.Fatalf("the credential was published: %s", text)
	}
}
