package packcli

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"lile/internal/miniapp"
)

func Main() {
	if err := Run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func Run(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("lile-pack", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	keyPath := fs.String("key", "", "path to Ed25519 private key")
	root := fs.String("root", "", "mini app payload directory")
	manifestPath := fs.String("manifest", "", "manifest JSON path")
	outPath := fs.String("out", "", "output package path")
	public := fs.Bool("public", false, "print the key's public half, creating a key if missing")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 0 {
		return errors.New("unexpected positional arguments")
	}
	if *keyPath == "" {
		return errors.New("-key is required")
	}
	key, err := loadOrCreateKey(*keyPath, *public)
	if err != nil {
		return err
	}
	if *public {
		if *root != "" || *manifestPath != "" || *outPath != "" {
			return errors.New("-public cannot be combined with -root, -manifest, or -out")
		}
		_, err := fmt.Fprintln(stdout, hex.EncodeToString(key.Public().(ed25519.PublicKey)))
		return err
	}
	if *root == "" || *manifestPath == "" || *outPath == "" {
		return errors.New("package mode requires -root, -manifest, and -out")
	}
	if samePath(*keyPath, *outPath) {
		return errors.New("package output must not overwrite the private key")
	}
	manifestData, err := os.ReadFile(*manifestPath)
	if err != nil {
		return fmt.Errorf("read manifest: %w", err)
	}
	var manifest miniapp.Manifest
	dec := json.NewDecoder(bytes.NewReader(manifestData))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&manifest); err != nil {
		return fmt.Errorf("decode manifest: %w", err)
	}
	if err := ensureEOF(dec); err != nil {
		return err
	}
	data, err := miniapp.Pack(*root, manifest, key)
	if err != nil {
		return err
	}
	if manifest.Icon != "" {
		b, e := os.ReadFile(filepath.Join(*root, "dist", manifest.Icon))
		if e != nil {
			return e
		}
		if _, e = miniapp.IconPNG(manifest, map[string][]byte{"dist/" + manifest.Icon: b}); e != nil {
			return e
		}
	}
	if err := os.MkdirAll(filepath.Dir(*outPath), 0o755); err != nil {
		return fmt.Errorf("create output directory: %w", err)
	}
	f, err := os.OpenFile(*outPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return fmt.Errorf("create package: %w", err)
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return fmt.Errorf("write package: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close package: %w", err)
	}
	return nil
}

func ensureEOF(dec *json.Decoder) error {
	var extra any
	if err := dec.Decode(&extra); err != io.EOF {
		return errors.New("manifest contains trailing JSON data")
	}
	return nil
}

func loadOrCreateKey(path string, create bool) (ed25519.PrivateKey, error) {
	info, statErr := os.Lstat(path)
	if statErr == nil && (!info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0) {
		return nil, errors.New("private key path must be a regular file, not a link")
	}
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return nil, fmt.Errorf("inspect private key: %w", statErr)
	}
	data, err := os.ReadFile(path)
	if err == nil {
		if len(data) != ed25519.PrivateKeySize {
			return nil, errors.New("private key file must contain exactly 64 raw bytes")
		}
		return ed25519.PrivateKey(append([]byte(nil), data...)), nil
	}
	if !errors.Is(err, os.ErrNotExist) || !create {
		return nil, fmt.Errorf("read private key: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("create key directory: %w", err)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate private key: %w", err)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("create private key: %w", err)
	}
	if _, err := f.Write(key); err != nil {
		_ = f.Close()
		_ = os.Remove(path)
		return nil, fmt.Errorf("write private key: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("close private key: %w", err)
	}
	return key, nil
}

func samePath(a, b string) bool {
	aAbs, errA := filepath.Abs(a)
	bAbs, errB := filepath.Abs(b)
	if errA == nil && errB == nil && strings.EqualFold(filepath.Clean(aAbs), filepath.Clean(bAbs)) {
		return true
	}
	aInfo, errA := os.Stat(a)
	bInfo, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(aInfo, bInfo)
}
