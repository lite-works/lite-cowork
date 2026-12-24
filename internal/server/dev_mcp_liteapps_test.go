package server

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestDevMCPWindowHandleIsOpaqueAndBoundToWindow(t *testing.T) {
	t.Setenv("LOCALAPPDATA", t.TempDir())
	a, _, h := testApp(t)
	packageBytes, publicKey := signedPackage(t, "ordering", []string{"storage"})
	trustPackage(t, publicKey)
	if _, err := a.installPackage(packageBytes); err != nil {
		t.Fatalf("install signed ordering fixture: %v", err)
	}
	project, err := a.add(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = a.EnableDebugMCP(project.ID); err != nil {
		t.Fatal(err)
	}
	var ticket string
	a.OpenManager = func(value string) error { ticket = value; return nil }
	open := managerRequest(t, h, http.MethodPost, "/api/dev-mcp/liteapps/open-manager?workspace="+url.QueryEscape(project.ID), nil, []byte(`{}`))
	if open.Code != http.StatusOK {
		t.Fatalf("open manager: %d %s", open.Code, open.Body)
	}
	claim := managerRequest(t, h, http.MethodPost, "/api/liteapp/claim", map[string]string{"X-LiteApp-Launch": ticket}, nil)
	var launch struct {
		Window      string `json:"window"`
		DevWindowID string `json:"devWindowId"`
	}
	if err = json.Unmarshal(claim.Body.Bytes(), &launch); err != nil || claim.Code != http.StatusOK || launch.Window == "" || launch.DevWindowID == "" || launch.Window == launch.DevWindowID {
		t.Fatalf("claim did not return separate opaque ID: %s (%v)", claim.Body, err)
	}
	list := request(t, h, http.MethodGet, "/api/dev-mcp/liteapps/windows?workspace="+url.QueryEscape(project.ID), nil)
	if list.Code != http.StatusOK || !containsText(list.Body.String(), launch.DevWindowID) || containsText(list.Body.String(), launch.Window) {
		t.Fatalf("window listing leaked internal key or omitted public handle: %s", list.Body)
	}
	managerTicket := ticket
	ticket = ""
	openApp := managerRequest(t, h, http.MethodPost, "/api/dev-mcp/liteapps/window?workspace="+url.QueryEscape(project.ID), nil,
		[]byte(`{"windowId":"`+launch.DevWindowID+`","action":"open_app","appId":"ordering","standalone":true}`))
	if openApp.Code != http.StatusOK {
		t.Fatalf("open_app: %d %s", openApp.Code, openApp.Body)
	}
	var opening struct {
		WindowID   string `json:"windowId"`
		AppID      string `json:"appId"`
		Standalone bool   `json:"standalone"`
		State      string `json:"state"`
	}
	if err = json.Unmarshal(openApp.Body.Bytes(), &opening); err != nil || opening.WindowID != launch.DevWindowID || opening.AppID != "ordering" || !opening.Standalone || opening.State != "launching" {
		t.Fatalf("open_app did not preserve source handle and launch details: %s (%v)", openApp.Body, err)
	}
	if ticket == "" || ticket == managerTicket {
		t.Fatal("open_app did not mint a separate launch ticket")
	}
	cmd := &devMCPWindowCommand{ID: "cmd1", Action: "language_toggle", Result: make(chan devMCPWindowResult, 1)}
	a.devMCPWindowCommands.Store(launch.DevWindowID, cmd)
	base := "/api/dev-mcp/liteapps/window-event?workspace=" + url.QueryEscape(project.ID) + "&windowId=" + url.QueryEscape(launch.DevWindowID)
	wrong := managerRequest(t, h, http.MethodGet, base, map[string]string{"X-LiteApp-Window": "other"}, nil)
	if wrong.Code == http.StatusOK {
		t.Fatal("another window was allowed to poll this command")
	}
	good := managerRequest(t, h, http.MethodGet, base, map[string]string{"X-LiteApp-Window": launch.Window}, nil)
	if good.Code != http.StatusOK || !containsText(good.Body.String(), "cmd1") {
		t.Fatalf("bound window could not poll command: %s", good.Body)
	}
	badAck := managerRequest(t, h, http.MethodPost, "/api/dev-mcp/liteapps/window-result?workspace="+url.QueryEscape(project.ID), map[string]string{"X-LiteApp-Window": "other"}, []byte(`{"windowId":"`+launch.DevWindowID+`","id":"cmd1"}`))
	if badAck.Code == http.StatusOK {
		t.Fatal("another window was allowed to acknowledge this command")
	}
	ack := managerRequest(t, h, http.MethodPost, "/api/dev-mcp/liteapps/window-result?workspace="+url.QueryEscape(project.ID), map[string]string{"X-LiteApp-Window": launch.Window}, []byte(`{"windowId":"`+launch.DevWindowID+`","id":"cmd1","state":{"visible":true}}`))
	if ack.Code != http.StatusOK {
		t.Fatalf("bound window acknowledgement failed: %s", ack.Body)
	}
	select {
	case result := <-cmd.Result:
		if result.State["visible"] != true {
			t.Fatalf("bad result: %+v", result)
		}
	case <-time.After(time.Second):
		t.Fatal("acknowledgement did not reach pending action")
	}
	duplicate := managerRequest(t, h, http.MethodPost, "/api/dev-mcp/liteapps/window-result?workspace="+url.QueryEscape(project.ID), map[string]string{"X-LiteApp-Window": launch.Window}, []byte(`{"windowId":"`+launch.DevWindowID+`","id":"cmd1"}`))
	if duplicate.Code == http.StatusOK {
		t.Fatal("duplicate acknowledgement was accepted")
	}

	expiredPublic, expiredInternal := "expired-public-handle", "expired-internal-window-key"
	a.windows.Store(expiredInternal, "")
	a.devMCPWindows.Store(expiredPublic, devMCPWindow{workspace: project.ID, internal: expiredInternal, expires: time.Now().Add(-time.Second)})
	expiredURL := "/api/dev-mcp/liteapps/window?workspace=" + url.QueryEscape(project.ID)
	expired := managerRequest(t, h, http.MethodPost, expiredURL, nil, []byte(`{"windowId":"`+expiredPublic+`","action":"state"}`))
	if expired.Code == http.StatusOK {
		t.Fatal("expired public window handle was accepted")
	}
}

func containsText(value, part string) bool { return len(part) > 0 && strings.Contains(value, part) }
