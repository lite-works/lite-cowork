package runtime

import _ "embed"

//go:embed Dockerfile
var Dockerfile string

//go:embed relay.cjs
var Relay []byte
