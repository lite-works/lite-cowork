package sandbox

import (
	"archive/tar"
	"bytes"
	"errors"
	"io"
	"testing"
)

func TestInputArchiveAttachmentIsPrivateAndReadOnly(t *testing.T) {
	base := t.TempDir()
	marker := []byte("private-archive-marker")
	task := Task{Base: base, Attachments: []Attachment{{Name: "attached.txt", Bytes: marker}, {Name: "订货 sheet.csv", Bytes: []byte("total,42")}}}
	var archive bytes.Buffer
	if err := task.writeInputArchive(&archive); err != nil {
		t.Fatal(err)
	}
	reader := tar.NewReader(&archive)
	var directory, file *tar.Header
	second := false
	var content []byte
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		switch header.Name {
		case "opt/lite-attachment/":
			copy := *header
			directory = &copy
		case "opt/lite-attachment/attached.txt":
			copy := *header
			file = &copy
			content, err = io.ReadAll(reader)
			if err != nil {
				t.Fatal(err)
			}
		case "opt/lite-attachment/订货 sheet.csv":
			b, e := io.ReadAll(reader)
			second = e == nil && header.Mode == 0444 && string(b) == "total,42"
		case "work/attached.txt", "work/订货 sheet.csv":
			t.Fatal("attachment leaked into /work")
		}
	}
	if !second {
		t.Fatal("missing read-only second attachment")
	}
	if directory == nil || directory.Typeflag != tar.TypeDir || directory.Mode != 0555 || directory.Uid != 0 || directory.Gid != 0 {
		t.Fatalf("attachment directory metadata = %+v", directory)
	}
	if file == nil || file.Typeflag != tar.TypeReg || file.Mode != 0444 || file.Uid != 0 || file.Gid != 0 || !bytes.Equal(content, marker) {
		t.Fatalf("attachment file metadata/content = %+v, %q", file, content)
	}
	if err := ValidateAttachment("../escape.txt", marker); err == nil {
		t.Fatal("accepted path traversal attachment name")
	}
	if err := ValidateAttachment(`..\escape.txt`, marker); err == nil {
		t.Fatal("accepted backslash attachment name")
	}
}
