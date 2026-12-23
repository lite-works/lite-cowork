package dependencyinstaller

import (
	"reflect"
	"testing"

	"lile/internal/liteio"
)

func TestMixedStatusDefaultsAndSelectionBoundary(t *testing.T) {
	got := BuildPlan([]liteio.Component{
		{ID: "windows-mcp", Status: "missing"}, {ID: "node", Status: "ready"},
		{ID: "chrome-mcp", Status: "incompatible"}, {ID: "webview2", Status: "missing"},
		{ID: "chrome", Status: "ready"}, {ID: "docker", Status: "missing", Required: false},
		{ID: "wsl2", Status: "unknown"}, {ID: "virtualization", Status: "ready"},
	}, nil)
	if want := []string{"windows-mcp", "chrome-mcp", "webview2"}; !reflect.DeepEqual(got.InstallIDs, want) {
		t.Fatalf("selected payloads = %v, want %v", got.InstallIDs, want)
	}
	if !got.NeedsReview || got.NoOp || got.Blocked {
		t.Fatalf("plan flags = %+v", got)
	}
	for _, item := range got.Items {
		if item.ID == "docker" && (item.Selected || item.Action != "official-link") {
			t.Fatalf("Docker became installable: %+v", item)
		}
		if item.ID == "wsl2" && (item.Selected || !item.Manual || item.Action != "prerequisite") {
			t.Fatalf("unknown prerequisite was selected: %+v", item)
		}
		if item.ID == "webview2" && item.Action != "install" {
			t.Fatalf("WebView2 is not routed to bundled installer: %+v", item)
		}
	}
}

func TestZeroSelectionDoesNothingAndUnknownNeverInstalls(t *testing.T) {
	got := BuildPlan([]liteio.Component{{ID: "windows-mcp", Status: "missing"}, {ID: "chrome-mcp", Status: "unknown"}, {ID: "node", Status: "unknown"}, {ID: "webview2", Status: "incompatible"}}, []string{})
	if !got.NoOp || len(got.InstallIDs) != 0 {
		t.Fatalf("zero selection was not a no-op: %+v", got)
	}
	for _, item := range got.Items {
		if item.Status == "unknown" && (item.Selected || !item.Manual) {
			t.Fatalf("unknown item not held for manual review: %+v", item)
		}
	}
}

func TestReadyComponentsDefaultOffAndCannotBeReinstalledBySelection(t *testing.T) {
	got := BuildPlan([]liteio.Component{{ID: "windows-mcp", Status: "ready"}}, []string{"windows-mcp"})
	if !got.NoOp || len(got.InstallIDs) != 0 || got.Items[0].Selected {
		t.Fatalf("ready component selected: %+v", got)
	}
}

func TestDeselectingNodeBlocksChromeMCPWithoutImplicitInstall(t *testing.T) {
	components := []liteio.Component{{ID: "chrome-mcp", Status: "missing"}, {ID: "node", Status: "missing"}}
	got := BuildPlan(components, []string{"chrome-mcp"})
	if !got.Blocked || got.Message != nodeRequiredMessage {
		t.Fatalf("missing dependency did not block with prompt: %+v", got)
	}
	if !reflect.DeepEqual(got.InstallIDs, []string{"chrome-mcp"}) {
		t.Fatalf("Node was silently added: %v", got.InstallIDs)
	}
	ready := BuildPlan(components, []string{"chrome-mcp", "node"})
	if ready.Blocked || !reflect.DeepEqual(ready.InstallIDs, []string{"chrome-mcp", "node"}) {
		t.Fatalf("explicit dependency selection rejected: %+v", ready)
	}
}
