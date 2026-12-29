package server

import "strings"

// InlineMIMEAllowlist contains the only MIME types allowed to render inline in
// attachment responses. HTML and SVG are strictly excluded to prevent XSS.
var InlineMIMEAllowlist = map[string]struct{}{
	"image/png":       {},
	"image/jpeg":      {},
	"image/gif":       {},
	"image/webp":      {},
	"application/pdf": {},
	"text/plain":      {},
}

// MIMEByExt maps common SPA static asset extensions to Content-Type headers.
var MIMEByExt = map[string]string{
	".html":  "text/html; charset=utf-8",
	".js":    "application/javascript; charset=utf-8",
	".css":   "text/css; charset=utf-8",
	".svg":   "image/svg+xml",
	".png":   "image/png",
	".jpg":   "image/jpeg",
	".webp":  "image/webp",
	".ico":   "image/x-icon",
	".json":  "application/json; charset=utf-8",
	".woff2": "font/woff2",
}

// NormalizeMIMEType strips parameters (e.g. "; charset=utf-8") and lowercases.
func NormalizeMIMEType(mime string) string {
	base, _, _ := strings.Cut(mime, ";")
	return strings.ToLower(strings.TrimSpace(base))
}
