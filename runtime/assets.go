package runtime

import _ "embed"

//go:embed Dockerfile
var Dockerfile string

//go:embed relay.cjs
var Relay []byte

//go:embed mcp-shim.cjs
var Shim []byte

// MCPConfig registers the task-scoped native bridge as the only MCP server. The
// server lives inside the isolated task and reaches the host over the local
// relay.
var MCPConfig = []byte(`{"mcpServers":{"native-tools":{"type":"stdio","command":"node","args":["/tmp/native-mcp.cjs"]}}}`)
