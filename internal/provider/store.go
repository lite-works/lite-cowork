package provider

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

const (
	settingsFileName = "provider.json"
	legacyFileName   = "openrouter.dpapi"
)

// Store holds the active destination and its credential for the session and,
// only when the user asks for it, the credential on disk. The destination
// itself is always kept on disk, so a restart preserves the model and the
// endpoint.
type Store struct {
	mu       sync.Mutex
	settings string
	legacy   string
	loaded   bool
	loadErr  error
	config   Config
	key      string
}

type savedSettings struct {
	Config Config `json:"config"`
	Key    string `json:"key,omitempty"`
}

// writeSettings persists the settings file. The variable is replaceable in
// tests, so a failed write can be verified without touching the disk.
var writeSettings = writeFileAtomic

// NewStore returns a store that keeps its settings in dir. An empty dir uses
// the application data directory of the current user.
func NewStore(dir string) *Store {
	dir = strings.TrimSpace(dir)
	if dir == "" {
		dir = defaultDataDir()
	}
	return &Store{
		settings: filepath.Join(dir, settingsFileName),
		legacy:   filepath.Join(dir, legacyFileName),
	}
}

// Save stores the destination and its credential. A missing or blank key keeps
// the key of the same destination and is never carried over to another
// destination. The destination is always written to disk, the credential only
// when it must be remembered. A failed write leaves the stored state
// untouched.
func (s *Store) Save(c Config) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.loadLocked(); err != nil {
		return err
	}
	config, err := Normalize(c)
	if err != nil {
		return err
	}
	key := config.Key
	if config.NoAuth {
		// A destination without a credential never keeps one.
		key = ""
	}
	if key == "" && !config.NoAuth && s.sameDestination(config) {
		key = s.key
	}
	config.Key = ""
	if err := s.writeLocked(config, key); err != nil {
		return err
	}
	s.config = config
	s.key = key
	return nil
}

// Snapshot returns the sanitized configuration. It reports the configuration
// even when no credential is stored, but returns an error while the service is
// not ready to use. The credential is never part of the result.
func (s *Store) Snapshot() (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.loadLocked(); err != nil {
		return Config{}, err
	}
	config := s.config
	config.Key = ""
	if !s.readyLocked() {
		return config, errors.New("the AI service is not configured")
	}
	return config, nil
}

// Active returns the configuration with the stored credential for in-process
// use. The credential must never be serialized, logged or sent to a client.
func (s *Store) Active() (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.loadLocked(); err != nil {
		return Config{}, err
	}
	if !s.readyLocked() {
		return Config{}, errors.New("the AI service is not configured")
	}
	config := s.config
	config.Key = s.key
	return config, nil
}

// Clear removes the stored credential, the remembered settings and the legacy
// credential cache of the previous administrator workflow.
func (s *Store) Clear() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loaded = true
	s.loadErr = nil
	s.config = Config{}
	s.key = ""
	if err := os.Remove(s.settings); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove the saved settings: %w", err)
	}
	if err := os.Remove(s.legacy); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove the legacy credential cache: %w", err)
	}
	return nil
}

// Legacy reports whether the credential cache of the previous administrator
// workflow is still present. The cache is inert and is never read as the
// active credential.
func (s *Store) Legacy() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	info, err := os.Stat(s.legacy)
	return err == nil && !info.IsDir()
}

// Authorize prepares an outgoing request with the stored credential.
func (s *Store) Authorize(r *http.Request) error {
	config, err := s.Active()
	if err != nil {
		return err
	}
	config.Authorize(r)
	return nil
}

func (s *Store) sameDestination(config Config) bool {
	if s.config.Provider == "" {
		return false
	}
	return s.config.Destination() == config.Destination()
}

func (s *Store) readyLocked() bool {
	if s.config.Provider == "" {
		return false
	}
	if s.config.NoAuth {
		return true
	}
	return s.key != ""
}

// writeLocked writes the destination to disk. The credential is only written
// when it must be remembered.
func (s *Store) writeLocked(config Config, key string) error {
	saved := savedSettings{Config: config}
	if config.Remember && key != "" {
		saved.Key = key
	}
	data, err := json.MarshalIndent(saved, "", "  ")
	if err != nil {
		return errors.New("could not encode the saved settings")
	}
	return writeSettings(s.settings, data)
}

func (s *Store) loadLocked() error {
	if s.loaded {
		return s.loadErr
	}
	s.loaded = true
	data, err := os.ReadFile(s.settings)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			// A brand-new installation has a useful destination to display before
			// its owner enters a credential. Snapshot still reports it as not ready.
			s.config, s.loadErr = normalizeDefaultSettings()
			if s.loadErr != nil {
				return s.loadErr
			}
			return nil
		}
		s.loadErr = fmt.Errorf("read the saved settings: %w", err)
		return s.loadErr
	}
	var saved savedSettings
	if err := json.Unmarshal(data, &saved); err != nil {
		s.loadErr = errors.New("the saved settings are damaged")
		return s.loadErr
	}
	config, err := Normalize(saved.Config)
	if strings.TrimSpace(saved.Config.Provider) == "" {
		// Existing saved settings that omitted the provider were created before
		// Badlands became the new-install default. Keep them on the old route.
		legacy := saved.Config
		legacy.Provider = ProviderOpenRouter
		config, err = Normalize(legacy)
	}
	if err != nil {
		s.loadErr = errors.New("the saved settings are damaged")
		return s.loadErr
	}
	config.Remember = saved.Config.Remember
	s.config = config
	s.key = strings.TrimSpace(saved.Key)
	if IsLegacyEncryptedKey(s.key) || (isBadlandsKey(s.key) && config.Provider != ProviderBadlandsLabs) {
		// Keep the destination, but never treat an encrypted file from the old
		// administrator workflow as a usable API credential.
		s.key = ""
	}
	if config.NoAuth {
		// A destination without a credential never keeps one.
		s.key = ""
	}
	return nil
}

func normalizeDefaultSettings() (Config, error) {
	config, err := Normalize(Config{})
	if err != nil {
		return Config{}, errors.New("the default AI service settings are invalid")
	}
	return config, nil
}

func defaultDataDir() string {
	if root := strings.TrimSpace(os.Getenv("LILE_DATA_DIR")); root != "" {
		if absolute, err := filepath.Abs(root); err == nil {
			return absolute
		}
		return root
	}
	if cache, err := os.UserCacheDir(); err == nil {
		return filepath.Join(cache, "lile", "data")
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, ".lile", "data")
	}
	return filepath.Join(".", ".lile", "data")
}
