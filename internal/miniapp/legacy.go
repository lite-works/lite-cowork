package miniapp

import (
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// These are the detached signatures shipped with the two 0.3.0 Ordering
// packages. They are signatures, not publisher keys; verification always
// uses the host's configured trusted public key.
var legacyOrderingSignatures = []string{
	"4e1802260eeae979a508fc7955fbe939695e020d035cc7c4edf23ef89be5d6673d7b93482a2bbcc607d2525b89e7f7730c65242014827ec2c93850e053df7f05",
	"43eb69f083865bfab3caae2c889d6cbd41929a3444823a4bb7b9fc13ccdd5c439209551a33a0d97fbb6c92022f5473f781423b52c7a5b93bf5b1324a99afda0b",
}

// VerifyLegacyOrdering verifies an installed Ordering 0.3.0 directory against
// the original signed package contents. The installed directory does not
// retain its package signature, so only the two known original signatures are
// accepted here.
func VerifyLegacyOrdering(root string) error {
	pub, err := hex.DecodeString(strings.TrimSpace(PublicKeyHex))
	if err != nil || len(pub) != ed25519.PublicKeySize {
		return errors.New("trusted mini app public key is not configured")
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	rootInfo, err := os.Lstat(rootAbs)
	if err != nil {
		return err
	}
	if !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return errors.New("legacy Ordering root must be a real directory")
	}
	manifestPath := filepath.Join(rootAbs, manifestName)
	manifestInfo, err := os.Lstat(manifestPath)
	if err != nil {
		return fmt.Errorf("read legacy Ordering manifest: %w", err)
	}
	if manifestInfo.Mode()&os.ModeSymlink != 0 || !manifestInfo.Mode().IsRegular() {
		return errors.New("legacy Ordering manifest must be a regular file")
	}
	if manifestInfo.Size() < 0 || manifestInfo.Size() > MaxExpandedSize {
		return fmt.Errorf("package exceeds expanded size limit of %d bytes", MaxExpandedSize)
	}
	manifestBytes, err := os.ReadFile(manifestPath)
	if err != nil {
		return fmt.Errorf("read legacy Ordering manifest: %w", err)
	}
	var manifest Manifest
	if err := decodeManifest(manifestBytes, &manifest); err != nil {
		return err
	}
	if manifest.ID != "ordering" || manifest.Version != "0.3.0" {
		return errors.New("legacy package must be Ordering version 0.3.0")
	}
	if err := validateManifest(manifest); err != nil {
		return err
	}
	entries, err := packageEntries(rootAbs, manifest, true)
	if err != nil {
		return err
	}
	digest := packageDigest(entries)
	for _, sigHex := range legacyOrderingSignatures {
		sig, _ := hex.DecodeString(sigHex)
		if ed25519.Verify(ed25519.PublicKey(pub), digest[:], sig) {
			return nil
		}
	}
	return errors.New("legacy Ordering package signature verification failed")
}
