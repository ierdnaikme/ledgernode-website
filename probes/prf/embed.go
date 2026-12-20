// Package prf embeds the WebAuthn PRF probe page. It carries no ledger or backup code.
package prf

import (
	"embed"
	"io/fs"
)

//go:embed index.html probe.js probe.css favicon.svg
var pageFiles embed.FS

// Files returns the probe page files only.
func Files() fs.FS {
	return pageFiles
}
