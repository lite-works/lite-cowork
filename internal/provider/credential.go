package provider

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"strings"
)

const (
	// CredentialPrefix is the shape every supported AI service key has.
	CredentialPrefix = "sk-"
	// minCredentialLength and maxCredentialLength bound a credential that
	// may be used to sign in, so a short guess is never compared.
	minCredentialLength = 20
	maxCredentialLength = 512
)

// MatchesSavedCredential reports whether candidate is the credential this
// workspace has saved on disk right now. The saved settings are read from
// disk on every call, so a rotated, forgotten or cleared credential stops
// matching at once. The credential itself never leaves this function: no
// value is returned, logged or written, and a value of the environment is
// never consulted.
func (s *Store) MatchesSavedCredential(candidate string) bool {
	candidate = strings.TrimSpace(candidate)
	if !plausibleCredential(candidate) {
		return false
	}
	saved, err := s.savedCredential()
	if err != nil || saved == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(credentialDigest(candidate)), []byte(credentialDigest(saved))) == 1
}

// savedCredential returns the credential that the settings file of this
// workspace keeps. It is empty when the settings are missing, damaged,
// without a credential or when the credential was not remembered.
func (s *Store) savedCredential() (string, error) {
	data, err := os.ReadFile(s.settings)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	var saved savedSettings
	if err := json.Unmarshal(data, &saved); err != nil {
		return "", errors.New("the saved settings are damaged")
	}
	config, err := Normalize(saved.Config)
	if err != nil {
		return "", errors.New("the saved settings are damaged")
	}
	if config.NoAuth || !config.Remember {
		return "", nil
	}
	key := strings.TrimSpace(saved.Key)
	if !plausibleCredential(key) {
		return "", nil
	}
	return key, nil
}

// plausibleCredential reports whether a value has the shape of an AI service
// key. A masked value, a short guess and a value with whitespace or control
// characters is never accepted.
func plausibleCredential(key string) bool {
	if len(key) < minCredentialLength || len(key) > maxCredentialLength {
		return false
	}
	if !strings.HasPrefix(key, CredentialPrefix) {
		return false
	}
	if strings.ContainsRune(key, '*') || strings.ContainsRune(key, '\u2022') || strings.ContainsRune(key, '\u2026') {
		return false
	}
	for _, r := range key {
		if r <= ' ' || r == 0x7f {
			return false
		}
	}
	return true
}

// credentialDigest returns the fixed size digest of a credential. The
// comparison of two digests does not depend on the length of the values.
func credentialDigest(key string) string {
	sum := sha256.Sum256([]byte(key))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}
