// Package web embeds the browser application served by lnweb.
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var distFiles embed.FS

// Dist returns the built browser assets, rooted at the dist directory.
func Dist() fs.FS {
	assets, err := fs.Sub(distFiles, "dist")
	if err != nil {
		// The embedded directory is a compile-time constant, so this cannot fail.
		panic(err)
	}

	return assets
}
