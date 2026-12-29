package server

import (
	"embed"
	"io/fs"
)

//go:embed all:clientdist
var embeddedClientFS embed.FS

func getEmbeddedClientFS() (fs.FS, bool) {
	sub, err := fs.Sub(embeddedClientFS, "clientdist")
	if err != nil {
		return nil, false
	}
	f, err := sub.Open("index.html")
	if err != nil {
		return nil, false
	}
	_ = f.Close()
	return sub, true
}
