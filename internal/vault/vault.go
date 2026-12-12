// Package vault decrypts administrator-prepared key material on import and
// reads the current-user DPAPI credential cache. It never encrypts credentials.
package vault

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/crypto/argon2"
)

var apiKeyPattern = regexp.MustCompile(`\Ask-or-v1-[0-9a-f]{64}\z`)
var encryptedKeyPattern = regexp.MustCompile(`\Ask-bar-v1-([0-9a-f]{64})\z`)

const (
	defaultPassword = "qwer1234"
	formatVersion   = "sk-bar-v1"
	argonTime       = 3
	argonMemoryKiB  = 64 * 1024
	argonLanes      = 4
)

type recoveryData struct {
	Version string `json:"version"`
	Salt    string `json:"salt"`
	Nonce   string `json:"nonce"`
	Tag     string `json:"tag"`
}

// Import decrypts administrator-generated material and atomically caches the
// recovered key as a current-user DPAPI blob. key is the sk-bar-v1 ciphertext;
// recovery is the separate JSON object printed by admin/encrypt.py. An empty
// password selects the documented public default. A failed password is never
// retried with that default.
func Import(dir, key, password string, recovery json.RawMessage) error {
	match := encryptedKeyPattern.FindStringSubmatch(key)
	if match == nil {
		return errors.New("malformed encrypted key")
	}
	var recoveryFields recoveryData
	decoder := json.NewDecoder(strings.NewReader(string(recovery)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&recoveryFields); err != nil {
		return errors.New("malformed recovery data")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return errors.New("malformed recovery data")
	}
	if recoveryFields.Version != formatVersion {
		return errors.New("unsupported recovery data version")
	}
	salt, err := decodeLowerHex(recoveryFields.Salt, 16)
	if err != nil {
		return errors.New("malformed recovery salt")
	}
	nonce, err := decodeLowerHex(recoveryFields.Nonce, 12)
	if err != nil {
		return errors.New("malformed recovery nonce")
	}
	tag, err := decodeLowerHex(recoveryFields.Tag, 16)
	if err != nil {
		return errors.New("malformed recovery tag")
	}
	ciphertext, err := hex.DecodeString(match[1])
	if err != nil || len(ciphertext) != 32 {
		return errors.New("malformed encrypted key")
	}
	if password == "" {
		password = defaultPassword
	}
	derived := argon2.IDKey([]byte(password), salt, argonTime, argonMemoryKiB, argonLanes, 32)
	block, err := aes.NewCipher(derived)
	if err != nil {
		return errors.New("could not initialize decryption")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return errors.New("could not initialize decryption")
	}
	sealed := make([]byte, 0, len(ciphertext)+len(tag))
	sealed = append(sealed, ciphertext...)
	sealed = append(sealed, tag...)
	plain, err := gcm.Open(nil, nonce, sealed, []byte(formatVersion))
	if err != nil {
		return errors.New("decryption failed: password, ciphertext, or recovery data is incorrect")
	}
	recovered := []byte("sk-or-v1-" + hex.EncodeToString(plain))
	if !apiKeyPattern.Match(recovered) {
		return errors.New("decryption failed: password, ciphertext, or recovery data is incorrect")
	}
	protected, err := dpapiProtect(recovered)
	if err != nil {
		return fmt.Errorf("protect credential for current Windows user: %w", err)
	}
	return atomicCache(filepath.Join(dir, "openrouter.dpapi"), protected)
}

// Load reads and unprotects <dir>/openrouter.dpapi for the current Windows
// user. It has no plaintext or environment-variable fallback.
func Load(dir string) (string, error) {
	path := filepath.Join(dir, "openrouter.dpapi")
	protected, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read DPAPI credential cache: %w", err)
	}
	if len(protected) == 0 || len(protected) > 1<<20 {
		return "", errors.New("invalid DPAPI credential cache size")
	}
	plain, err := dpapiUnprotect(protected)
	if err != nil {
		return "", fmt.Errorf("unprotect DPAPI credential cache: %w", err)
	}
	if !apiKeyPattern.Match(plain) {
		return "", errors.New("DPAPI credential cache contains a malformed key")
	}
	return string(plain), nil
}

func decodeLowerHex(value string, byteCount int) ([]byte, error) {
	if len(value) != byteCount*2 || strings.ToLower(value) != value {
		return nil, errors.New("invalid hexadecimal")
	}
	decoded, err := hex.DecodeString(value)
	if err != nil || len(decoded) != byteCount {
		return nil, errors.New("invalid hexadecimal")
	}
	return decoded, nil
}

func atomicCache(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return fmt.Errorf("create credential directory: %w", err)
	}
	temp, err := os.CreateTemp(dir, ".openrouter-*.tmp")
	if err != nil {
		return fmt.Errorf("create temporary credential cache: %w", err)
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	if _, err = temp.Write(data); err == nil {
		err = temp.Sync()
	}
	closeErr := temp.Close()
	if err != nil {
		return fmt.Errorf("write temporary credential cache: %w", err)
	}
	if closeErr != nil {
		return fmt.Errorf("close temporary credential cache: %w", closeErr)
	}
	if err = os.Rename(tempPath, path); err != nil {
		return fmt.Errorf("replace credential cache: %w", err)
	}
	return nil
}
