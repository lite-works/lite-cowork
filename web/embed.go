// Package web embeds the production desktop UI.
package web

import "embed"

//go:embed all:dist
var FS embed.FS
