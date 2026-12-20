package runtime

import _ "embed"

//go:embed Dockerfile
var Dockerfile string

//go:embed relay.cjs
var Relay []byte

//go:embed mcp-shim.cjs
var Shim []byte

// MCPConfig registers the narrow shim as the only MCP server of a task. The
// server lives inside the isolated task and reaches the host over the local
// relay.
var MCPConfig = []byte(`{"mcpServers":{"lite-io":{"type":"stdio","command":"node","args":["/tmp/lite-mcp.cjs"]}}}`)
