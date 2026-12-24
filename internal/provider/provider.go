package provider

import (
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// Provider names accepted by Normalize.
const (
	ProviderOpenRouter   = "openrouter"
	ProviderOpenAI       = "openai"
	ProviderAnthropic    = "anthropic"
	ProviderBadlandsLabs = "badlandslabs"
)

// Protocol names accepted by Normalize.
const (
	ProtocolResponses = "responses"
	ProtocolChat      = "chat"
	ProtocolMessages  = "messages"
)

// Credential header styles accepted by Normalize.
const (
	AuthBearer  = "bearer"
	AuthXAPIKey = "x-api-key"
)

// Engines understood by Supports and Endpoint.
const (
	EngineClaude = "claude"
	EngineCodex  = "codex"
)

// DefaultOpenRouterModel is the fixed preset of the standard native
// OpenRouter destination. It is used whenever the model is blank.
const DefaultOpenRouterModel = "@preset/auto"

// DefaultBadlandsModel is the standard native customer route at Badlands.
const DefaultBadlandsModel = "badlands/auto"

// AnthropicVersion is the version header the messages protocol requires.
const AnthropicVersion = "2023-06-01"

// TitleHeader and TitleValue mark a request with the standard native
// OpenRouter destination.
const (
	TitleHeader = "X-Title"
	TitleValue  = "Lite Cowork"
)

const (
	pathResponses = "/responses"
	pathMessages  = "/messages"
	pathChat      = "/chat/completions"
)

// canonicalOpenRouterBase is the only address the standard native OpenRouter
// destination accepts.
const canonicalOpenRouterBase = "https://openrouter.ai/api/v1"

// canonicalBadlandsBase is the only address the standard native Badlands
// destination accepts.
const canonicalBadlandsBase = "https://api.badlandslabs.com/v1"

var legacyEncryptedKey = regexp.MustCompile(`\Ask-bar-v1-[0-9a-f]{64}\z`)

// IsLegacyEncryptedKey reports whether key is the encrypted credential file
// format from the retired administrator workflow. It is not an API key.
func IsLegacyEncryptedKey(key string) bool {
	return legacyEncryptedKey.MatchString(strings.TrimSpace(key))
}

func isBadlandsKey(key string) bool {
	return strings.HasPrefix(strings.TrimSpace(key), "sk-bld-")
}

// Config describes the AI service destination and how a request to it must be
// authorized. Key is deliberately excluded from JSON so a configuration can be
// handed to a client without leaking the credential.
type Config struct {
	Provider string `json:"provider"`
	BaseURL  string `json:"baseUrl"`
	Protocol string `json:"protocol"`
	Model    string `json:"model"`
	Auth     string `json:"auth"`
	Remember bool   `json:"remember"`
	NoAuth   bool   `json:"noAuth"`
	Key      string `json:"-"`
}

var defaultBaseURL = map[string]string{
	ProviderOpenRouter:   "https://openrouter.ai/api",
	ProviderOpenAI:       "https://api.openai.com",
	ProviderAnthropic:    "https://api.anthropic.com",
	ProviderBadlandsLabs: canonicalBadlandsBase,
}

// providerEngines lists the engines each provider may serve. The OpenRouter
// destination serves both engines, the OpenAI destination serves codex and the
// Anthropic destination serves claude.
var providerEngines = map[string][]string{
	ProviderOpenRouter:   {EngineCodex, EngineClaude},
	ProviderOpenAI:       {EngineCodex},
	ProviderAnthropic:    {EngineClaude},
	ProviderBadlandsLabs: {EngineCodex, EngineClaude},
}

var versionSegmentPattern = regexp.MustCompile(`^v[0-9]+$`)

// Normalize validates a configuration and returns its canonical form. It
// fills in the standard native defaults for the provider, keeps the supplied
// credential trimmed and never reports the credential in an error.
func Normalize(c Config) (Config, error) {
	out := c
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	if provider == "" {
		provider = ProviderBadlandsLabs
	}
	switch provider {
	case ProviderOpenRouter, ProviderOpenAI, ProviderAnthropic, ProviderBadlandsLabs:
	default:
		return Config{}, errors.New("unknown provider")
	}
	out.Provider = provider

	base := strings.TrimSpace(c.BaseURL)
	customBase := base != ""
	if !customBase {
		base = defaultBaseURL[provider]
	}
	normalizedBase, kind, err := normalizeBaseURL(base)
	if err != nil {
		return Config{}, err
	}
	if provider == ProviderOpenRouter {
		// The standard native destination uses its public address only.
		if customBase && normalizedBase != canonicalOpenRouterBase {
			return Config{}, errors.New("the openrouter address is fixed")
		}
		normalizedBase = canonicalOpenRouterBase
		kind = ""
	} else if provider == ProviderBadlandsLabs {
		if customBase && normalizedBase != canonicalBadlandsBase {
			return Config{}, errors.New("the Badlands address is fixed")
		}
		normalizedBase = canonicalBadlandsBase
		kind = ""
	}
	out.BaseURL = normalizedBase

	protocol := strings.ToLower(strings.TrimSpace(c.Protocol))
	switch protocol {
	case "", ProtocolResponses, ProtocolChat, ProtocolMessages:
	default:
		return Config{}, errors.New("unknown protocol")
	}
	protocol, err = resolveProtocol(provider, protocol, kind)
	if err != nil {
		return Config{}, err
	}
	out.Protocol = protocol

	model := strings.TrimSpace(c.Model)
	if model == "" {
		if provider != ProviderOpenRouter && provider != ProviderBadlandsLabs {
			return Config{}, errors.New("a model is required for this destination")
		}
		if provider == ProviderBadlandsLabs {
			model = DefaultBadlandsModel
		} else {
			model = DefaultOpenRouterModel
		}
	}
	if err := validModel(model); err != nil {
		return Config{}, err
	}
	out.Model = model

	auth := strings.ToLower(strings.TrimSpace(c.Auth))
	switch auth {
	case "":
		if provider == ProviderAnthropic {
			auth = AuthXAPIKey
		} else {
			auth = AuthBearer
		}
	case AuthBearer, AuthXAPIKey:
	default:
		return Config{}, errors.New("unknown credential style")
	}
	if provider == ProviderBadlandsLabs && auth != AuthBearer {
		return Config{}, errors.New("Badlands requires bearer authentication")
	}
	out.Auth = auth

	key := strings.TrimSpace(c.Key)
	if isBadlandsKey(key) && provider != ProviderBadlandsLabs {
		return Config{}, errors.New("a Badlands API key requires the Badlands Labs provider")
	}
	if c.NoAuth {
		if key != "" {
			return Config{}, errors.New("a credential cannot be combined with no-auth")
		}
		if !isLoopbackURL(out.BaseURL) {
			return Config{}, errors.New("no-auth is only allowed for a local address")
		}
	}
	if key != "" {
		if err := validKey(key); err != nil {
			return Config{}, err
		}
	}
	out.Key = key
	out.Remember = c.Remember
	out.NoAuth = c.NoAuth
	return out, nil
}

// Destination identifies the endpoint a credential belongs to. A credential is
// never carried over to a different destination.
func (c Config) Destination() string {
	return strings.ToLower(strings.TrimSpace(c.Provider)) + "|" + strings.TrimRight(strings.TrimSpace(c.BaseURL), "/")
}

// Supports reports whether the provider may serve the engine. The standard
// native OpenRouter destination serves both engines, the OpenAI destination
// serves codex and the Anthropic destination serves claude.
func (c Config) Supports(engine string) bool {
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	if provider == "" {
		provider = ProviderBadlandsLabs
	}
	engine = strings.ToLower(strings.TrimSpace(engine))
	for _, allowed := range providerEngines[provider] {
		if allowed == engine {
			return true
		}
	}
	return false
}

// Endpoint returns the absolute URL the engine must call. The standard native
// OpenRouter destination derives the path from the engine, every other
// destination always uses the configured protocol.
func (c Config) Endpoint(engine string) string {
	base := strings.TrimRight(strings.TrimSpace(c.BaseURL), "/")
	if base == "" {
		return ""
	}
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	if provider == "" {
		provider = ProviderBadlandsLabs
	}
	protocol := c.Protocol
	if provider == ProviderOpenRouter || provider == ProviderBadlandsLabs {
		protocol = c.ProtocolFor(engine)
	}
	path := endpointPath(protocol)
	if path == "" {
		return base
	}
	if namesEndpoint(base) {
		// The address already names one endpoint, so it is used as it is.
		return base
	}
	if strings.HasSuffix(base, path) {
		return base
	}
	return base + path
}

// ProtocolFor returns the wire protocol the destination speaks for the given
// engine.
//
// The standard native OpenRouter destination serves the Codex engine with the
// chat protocol, because only its chat completions report the cost and the
// generation identifier of a call, and the Claude engine with the messages
// protocol. Every other destination always speaks the protocol it was
// configured with.
func (c Config) ProtocolFor(engine string) string {
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	if provider == "" {
		provider = ProviderBadlandsLabs
	}
	if provider == ProviderOpenRouter {
		switch strings.ToLower(strings.TrimSpace(engine)) {
		case EngineClaude:
			return ProtocolMessages
		default:
			return ProtocolChat
		}
	}
	if provider == ProviderBadlandsLabs {
		switch strings.ToLower(strings.TrimSpace(engine)) {
		case EngineClaude:
			return ProtocolMessages
		default:
			return ProtocolChat
		}
	}
	return c.Protocol
}

// Authorize prepares an outgoing request. It sets the content type, the
// version header the messages protocol needs and the credential header the
// destination expects. The credential is never written to the request URL, a
// log or an error.
func (c Config) Authorize(r *http.Request) {
	if r == nil {
		return
	}
	if r.Header == nil {
		r.Header = http.Header{}
	}
	r.Header.Set("Content-Type", "application/json")
	provider := strings.ToLower(strings.TrimSpace(c.Provider))
	if provider == ProviderOpenRouter {
		r.Header.Set(TitleHeader, TitleValue)
	}
	if provider == ProviderAnthropic || c.Protocol == ProtocolMessages {
		r.Header.Set("anthropic-version", AnthropicVersion)
	}
	if c.NoAuth {
		return
	}
	key := strings.TrimSpace(c.Key)
	if key == "" {
		return
	}
	if strings.ToLower(strings.TrimSpace(c.Auth)) == AuthXAPIKey {
		r.Header.Set("X-Api-Key", key)
	} else {
		r.Header.Set("Authorization", "Bearer "+key)
	}
}

// resolveProtocol returns the protocol of a destination. A requested protocol
// must fit the provider, an address that names a complete endpoint decides
// the protocol and the OpenRouter destination takes it from the engine.
func resolveProtocol(provider, requested, kind string) (string, error) {
	switch provider {
	case ProviderOpenRouter:
		if requested != "" {
			return "", errors.New("the openrouter protocol is selected by the engine")
		}
		return "", nil
	case ProviderBadlandsLabs:
		if requested != "" {
			return "", errors.New("the Badlands protocol is selected by the engine")
		}
		return "", nil
	case ProviderOpenAI:
		switch requested {
		case "":
			if kind == ProtocolMessages {
				return "", errors.New("the openai service does not use the messages protocol")
			}
			if kind != "" {
				return kind, nil
			}
			return ProtocolResponses, nil
		case ProtocolResponses, ProtocolChat:
			if kind != "" && kind != requested {
				return "", errors.New("the base address already names the " + kind + " endpoint")
			}
			return requested, nil
		default:
			return "", errors.New("the openai service does not use the messages protocol")
		}
	default:
		switch requested {
		case "", ProtocolMessages:
			if kind != "" && kind != ProtocolMessages {
				return "", errors.New("the base address already names the " + kind + " endpoint")
			}
			return ProtocolMessages, nil
		default:
			return "", errors.New("the anthropic service uses the messages protocol")
		}
	}
}

func endpointPath(protocol string) string {
	switch protocol {
	case ProtocolResponses:
		return pathResponses
	case ProtocolMessages:
		return pathMessages
	case ProtocolChat:
		return pathChat
	default:
		return ""
	}
}

// normalizeBaseURL canonicalizes a base address. A path prefix is kept and
// the version segment is added once, unless the address already names a full
// endpoint, in which case it is kept exactly as it is.
func normalizeBaseURL(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", errors.New("a base address is required")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", "", errors.New("invalid base address")
	}
	if parsed.Opaque != "" || parsed.Host == "" {
		return "", "", errors.New("invalid base address")
	}
	if parsed.Scheme != "https" && parsed.Scheme != "http" {
		return "", "", errors.New("the base address must use http or https")
	}
	if parsed.User != nil {
		return "", "", errors.New("the base address must not contain a user name")
	}
	if parsed.RawQuery != "" || parsed.ForceQuery {
		return "", "", errors.New("the base address must not contain a query")
	}
	if parsed.Fragment != "" {
		return "", "", errors.New("the base address must not contain a fragment")
	}
	if parsed.Scheme == "http" && !isLoopbackHost(parsed.Hostname()) {
		return "", "", errors.New("the base address must use https")
	}
	path := strings.TrimRight(parsed.Path, "/")
	kind := endpointKind(path)
	if !hasEndpointSuffix(path) {
		segments := strings.Split(strings.Trim(path, "/"), "/")
		last := ""
		if len(segments) > 0 {
			last = segments[len(segments)-1]
		}
		if last == "" {
			path = "/v1"
		} else if !versionSegmentPattern.MatchString(last) {
			path += "/v1"
		}
	}
	parsed.Path = path
	parsed.RawPath = ""
	return parsed.String(), kind, nil
}

func hasEndpointSuffix(path string) bool {
	return endpointKind(path) != ""
}

// endpointKind reports which endpoint an address already names.
func endpointKind(path string) string {
	trimmed := strings.Trim(path, "/")
	if trimmed == "" {
		return ""
	}
	segments := strings.Split(trimmed, "/")
	last := segments[len(segments)-1]
	switch last {
	case "responses":
		return ProtocolResponses
	case "messages":
		return ProtocolMessages
	}
	if len(segments) >= 2 && segments[len(segments)-2] == "chat" && last == "completions" {
		return ProtocolChat
	}
	return ""
}

// protocolForKind returns the protocol that belongs to an endpoint kind.
func protocolForKind(kind string) string {
	switch kind {
	case ProtocolResponses, ProtocolMessages, ProtocolChat:
		return kind
	default:
		return ""
	}
}

// namesEndpoint reports whether an address already names a complete endpoint.
func namesEndpoint(base string) bool {
	parsed, err := url.Parse(base)
	if err != nil {
		return false
	}
	return hasEndpointSuffix(parsed.Path)
}

func isLoopbackURL(raw string) bool {
	parsed, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return isLoopbackHost(parsed.Hostname())
}

func isLoopbackHost(host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "localhost" {
		return true
	}
	address := net.ParseIP(host)
	return address != nil && address.IsLoopback()
}

func validModel(model string) error {
	if len(model) > 200 {
		return errors.New("the model name is too long")
	}
	for _, r := range model {
		if r < 0x20 || r == 0x7f {
			return errors.New("the model name contains control characters")
		}
	}
	return nil
}

// validKey accepts any credential. Only control characters and an
// unreasonable length are rejected, because a provider may use any format.
func validKey(key string) error {
	if len(key) > 4096 {
		return errors.New("the credential is too long")
	}
	for _, r := range key {
		if r < 0x20 || r == 0x7f {
			return errors.New("the credential contains control characters")
		}
	}
	return nil
}
