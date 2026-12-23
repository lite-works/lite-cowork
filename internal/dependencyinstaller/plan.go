package dependencyinstaller

import "lile/internal/liteio"

const Version = "1.0.0"
const nodeRequiredMessage = "Chrome DevTools MCP 需要 Node.js，请一并勾选或先安装兼容版本。"

type Item struct {
	liteio.Component
	Selected bool   `json:"selected"`
	Action   string `json:"action"`
	Manual   bool   `json:"manual"`
}
type Plan struct {
	Items       []Item   `json:"items"`
	InstallIDs  []string `json:"installIds"`
	NoOp        bool     `json:"noOp"`
	NeedsReview bool     `json:"needsReview"`
	Blocked     bool     `json:"blocked"`
	Message     string   `json:"message,omitempty"`
}

// BuildPlan transforms read-only status into defaults or an explicit user selection.
func BuildPlan(components []liteio.Component, selected []string) Plan {
	selection := map[string]bool{}
	for _, id := range selected {
		selection[id] = true
	}
	allowed := map[string]bool{"windows-mcp": true, "chrome-mcp": true, "node": true, "webview2": true}
	items := make([]Item, 0, len(components))
	for _, c := range components {
		i := Item{Component: c, Action: "none"}
		switch c.ID {
		case "windows-mcp", "chrome-mcp", "node", "webview2":
			i.Action = "install"
		case "chrome", "docker":
			i.Action = "official-link"
		case "wsl2", "virtualization":
			i.Action = "prerequisite"
		}
		switch c.Status {
		case "ready":
		case "missing", "incompatible":
			i.Selected = selected == nil && allowed[c.ID]
		case "unknown", "":
			i.Manual = true
		default:
			i.Manual = true
		}
		if selected != nil {
			i.Selected = selection[c.ID] && allowed[c.ID] && c.Status != "ready" && c.Status != "unknown" && c.Status != ""
		}
		items = append(items, i)
	}
	plan := Plan{Items: items, NoOp: true}
	var node *Item
	var mcp *Item
	for i := range plan.Items {
		if plan.Items[i].ID == "node" {
			node = &plan.Items[i]
		}
		if plan.Items[i].ID == "chrome-mcp" {
			mcp = &plan.Items[i]
		}
		if plan.Items[i].Manual {
			plan.NeedsReview = true
		}
		if plan.Items[i].Selected {
			plan.InstallIDs = append(plan.InstallIDs, plan.Items[i].ID)
			plan.NoOp = false
		}
	}
	if mcp != nil && mcp.Selected && (node == nil || (node.Status != "ready" && !node.Selected)) {
		plan.Blocked = true
		plan.Message = nodeRequiredMessage
	}
	return plan
}
