package miniapp

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

func TestLiteAppIdentityAndSignedIcon(t *testing.T) {
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := PublicKeyHex
	PublicKeyHex = hex.EncodeToString(pub)
	defer func() { PublicKeyHex = old }()
	m := Manifest{ID: "xiaoe-commerce", Version: "1.0.0", Name: map[string]string{"en": "Xiao E"}, FormatVersion: 1, SDKVersion: "1.0", Icon: "brand.png"}
	dir := t.TempDir()
	dist := filepath.Join(dir, "dist")
	if err = os.Mkdir(dist, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name string, b []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dist, name), b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	var icon bytes.Buffer
	if err = png.Encode(&icon, image.NewRGBA(image.Rect(0, 0, 24, 24))); err != nil {
		t.Fatal(err)
	}
	write("index.html", []byte("<h1>Commerce</h1>"))
	write(m.Icon, icon.Bytes())
	data, e := Pack(dir, m, key)
	if e != nil {
		t.Fatal(e)
	}
	got, files, e := Verify(data)
	if e != nil || got.ID != m.ID || !bytes.Equal(files["dist/brand.png"], icon.Bytes()) {
		t.Fatalf("verify %v", e)
	}
	if _, e = IconPNG(m, map[string][]byte{"dist/brand.png": []byte("not png")}); e == nil {
		t.Error("accepted fake icon")
	}
	for _, bad := range []string{"../evil.png", "/abs.png", "bad.svg", "C:/logo.png"} {
		other := m
		other.Icon = bad
		if ValidateManifest(other) == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	other := m
	other.SDKVersion = "2.0"
	if ValidateManifest(other) == nil {
		t.Error("accepted unsupported SDK")
	}
	write("app.js.map", []byte("private"))
	if _, err = Pack(dir, m, key); err == nil {
		t.Fatal("packed a source map")
	}
}
