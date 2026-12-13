package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

type fakeDocumentDialog struct {
	openPath string
	savePath string
	openErr  error
	saveErr  error
	suggest  string
}

func (d *fakeDocumentDialog) open() (string, error) { return d.openPath, d.openErr }
func (d *fakeDocumentDialog) save(name string) (string, error) {
	d.suggest = name
	return d.savePath, d.saveErr
}

func documentRequest(t *testing.T, a *App, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var data []byte
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r.RemoteAddr, r.Host = "127.0.0.1:43210", "127.0.0.1"
	w := httptest.NewRecorder()
	if err := a.documentsHTTP(w, r); err != nil {
		respond(w, nil, err)
	}
	return w
}

func decodeDocumentResponse(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var response map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response: %v: %s", err, w.Body.String())
	}
	return response
}

func TestDocumentOpenGrantAndRecentReopenPersist(t *testing.T) {
	state := filepath.Join(t.TempDir(), "state")
	a, err := Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	selected := filepath.Join(t.TempDir(), "sample.bin")
	want := []byte{0, 1, 2, 255, '\n'}
	if err := os.WriteFile(selected, want, 0600); err != nil {
		t.Fatal(err)
	}
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{openPath: selected}
	opened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/open", nil))
	if opened["name"] != "sample.bin" || opened["mimeType"] == nil {
		t.Fatalf("unexpected open result: %#v", opened)
	}
	content, err := base64.StdEncoding.DecodeString(opened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("binary content = %v, %v", content, err)
	}
	id := opened["documentId"].(string)
	recent := decodeDocumentResponse(t, documentRequest(t, a, http.MethodGet, "/api/documents/recent", nil))
	if len(recent["documents"].([]any)) != 1 {
		t.Fatalf("recent = %#v", recent)
	}
	a.Close()
	a, err = Open(state, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.documentDialog()
	a.documents.dialog = &fakeDocumentDialog{}
	reopened := decodeDocumentResponse(t, documentRequest(t, a, http.MethodPost, "/api/documents/recent/"+id+"/open", nil))
	if reopened["documentId"] == id {
		t.Fatal("reopen should issue a fresh file-scoped grant")
	}
	content, err = base64.StdEncoding.DecodeString(reopened["content"].(string))
	if err != nil || !bytes.Equal(content, want) {
		t.Fatalf("reopened content = %v, %v", content, err)
	}
}

func TestDocumentSaveAsUsesExclusiveCreateAndBasename(t *testing.T) {
	a, _, _ := testApp(t)
	existing := filepath.Join(t.TempDir(), "taken.txt")
	if err := os.WriteFile(existing, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	dialog := &fakeDocumentDialog{savePath: existing}
	a.documentDialog()
	a.documents.dialog = dialog
	encoded := base64.StdEncoding.EncodeToString([]byte("draft"))
	w := documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{"name": `C:\fake\draft.txt`, "content": encoded})
	if w.Code < 400 {
		t.Fatalf("save over existing file = %d %s", w.Code, w.Body.String())
	}
	if dialog.suggest != "draft.txt" {
		t.Fatalf("dialog suggestion = %q", dialog.suggest)
	}
	b, err := os.ReadFile(existing)
	if err != nil || string(b) != "keep" {
		t.Fatalf("existing file = %q, %v", b, err)
	}
	created := filepath.Join(t.TempDir(), "draft.txt")
	dialog.savePath = created
	w = documentRequest(t, a, http.MethodPost, "/api/documents/save-as", map[string]string{"name": "draft.txt", "content": encoded})
	result := decodeDocumentResponse(t, w)
	if result["name"] != "draft.txt" || result["documentId"] == "" {
		t.Fatalf("save result = %#v", result)
	}
	b, err = os.ReadFile(created)
	if err != nil || string(b) != "draft" {
		t.Fatalf("created file = %q, %v", b, err)
	}
}

func TestDocumentRecentsAreBoundedAndCancelDoesNotChangeHistory(t *testing.T) {
	a, _, h := testApp(t)
	root := t.TempDir()
	d := &fakeDocumentDialog{}
	a.documentDialog()
	a.documents.dialog = d
	history := func(n int) []documentRecord {
		t.Helper()
		var result struct{ Documents []documentRecord }
		w := request(t, h, "GET", "/api/documents/recent", nil)
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Documents == nil || len(result.Documents) != n {
			t.Fatalf("expected %d recent files: %s", n, w.Body)
		}
		return result.Documents
	}
	history(0)
	for _, name := range []string{"one", "two", "three", "four", "five", "six", "six"} {
		d.openPath = filepath.Join(root, name+".txt")
		if err := os.WriteFile(d.openPath, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
		if w := request(t, h, "POST", "/api/documents/open", nil); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
	}
	recent := history(5)
	if recent[0].Name != "six.txt" || recent[4].Name != "two.txt" {
		t.Fatal(recent)
	}
	d.openErr, d.saveErr = errDocumentCancelled, errDocumentCancelled
	for _, op := range []string{"open", "save-as"} {
		w := request(t, h, "POST", "/api/documents/"+op, object{"name": "new.txt"})
		if w.Code != 200 || !bytes.Contains(w.Body.Bytes(), []byte(`"cancelled":true`)) {
			t.Fatalf("cancel %s: %s", op, w.Body)
		}
	}
	if history(5)[0].ID != recent[0].ID {
		t.Fatal("cancel changed history")
	}
	if err := os.Remove(d.openPath); err != nil {
		t.Fatal(err)
	}
	w := request(t, h, "POST", "/api/documents/recent/"+recent[0].ID+"/open", nil)
	if w.Code != 400 {
		t.Fatal("missing file should require a new selection")
	}
	history(4)
}
