package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// themeBootScriptHash is the base64 SHA-256 hash of the inline color-scheme
// boot <script> in index.html. TestDefaultCSPPinsIndexThemeScript keeps it in sync.
const themeBootScriptHash = "sha256-+fAEB56GLu6JxngQFQtQ+x5Twvavuu9SvHZ2L+ykP7Q="

// iframeHeightReporterScriptHash is the base64 SHA-256 hash of the sandboxed
// srcdoc iframe HEIGHT_REPORTER_SCRIPT in src/client/utils/sanitize.ts.
// Chromium/browsers intersect parent CSP with srcdoc iframe meta CSP, so this
// hash must also appear in defaultCSP's script-src (without re-enabling
// 'unsafe-inline'). TestDefaultCSPPinsIndexThemeScript keeps it in sync.
const iframeHeightReporterScriptHash = "sha256-VvDVP9QE+eygXF57ZoLIDxAvwed2CQir5QQ8+q3YJQc="

const defaultCSP = "default-src 'self'; script-src 'self' '" + themeBootScriptHash + "' '" + iframeHeightReporterScriptHash + "'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
	"object-src 'none'; base-uri 'self'; frame-src 'self'; frame-ancestors 'none'; form-action 'self'"

type Server struct {
	cfg       ServerConfig
	handler   http.Handler
	proxy     *jmapProxy
	webPush   *WebPushManager
	statusSrv *StatusSocketServer
}

// WebPush returns the server's WebPushManager (nil if initialization failed).
func (s *Server) WebPush() *WebPushManager {
	return s.webPush
}

// StatusServer returns the shared StatusSocketServer instance.
func (s *Server) StatusServer() *StatusSocketServer {
	return s.statusSrv
}

func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.URL.Path, "/jmap/download/") {
			h := w.Header()
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("X-Frame-Options", "DENY")
			h.Set("Referrer-Policy", "no-referrer")
			h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
			h.Set("Content-Security-Policy", defaultCSP)
		}
		next.ServeHTTP(w, r)
	})
}

func New(cfg ServerConfig) *Server {
	return NewWithAssets(cfg, nil)
}

// NewWithAssets constructs a Server using the supplied embedded FS if non-nil;
// otherwise it checks the package-embedded clientdist and falls back to cfg.ClientDistDir.
func NewWithAssets(cfg ServerConfig, embedded fs.FS) *Server {
	if embedded == nil {
		if sub, ok := getEmbeddedClientFS(); ok {
			embedded = sub
		}
	}

	proxy := newJmapProxy(cfg)
	statePath := ""
	if dir := strings.TrimSpace(cfg.StateDir); dir != "" {
		statePath = filepath.Join(dir, "webpush.json")
	}
	webPush, wpErr := NewWebPushManager(cfg.JmapUsername, statePath)
	if wpErr != nil {
		log.Printf("ERROR: webpush disabled — failed to initialize %s: %v", statePath, wpErr)
	}
	statusSrv := NewStatusSocketServerWithPush(cfg, webPush)
	basePath := cfg.BasePath

	apiMux := http.NewServeMux()
	apiMux.HandleFunc("GET "+basePath+"/api/bootstrap", proxy.handleBootstrap)
	apiMux.HandleFunc("POST "+basePath+"/api/jmap/api", proxy.handleJmapAPI)
	apiMux.HandleFunc("POST "+basePath+"/api/jmap/upload/{accountId}", proxy.handleJmapUpload)
	apiMux.HandleFunc("GET "+basePath+"/api/jmap/download/{accountId}/{blobId}/{name}", proxy.handleJmapDownload)
	apiMux.HandleFunc("GET "+basePath+"/api/jmap/events", proxy.handleJmapEvents)
	if webPush != nil {
		apiMux.HandleFunc("GET "+basePath+"/api/push/vapid-key", webPush.HandleVAPIDKey)
		apiMux.HandleFunc("POST "+basePath+"/api/push/subscribe", webPush.HandleSubscribe)
		apiMux.HandleFunc("POST "+basePath+"/api/push/unsubscribe", webPush.HandleUnsubscribe)
		apiMux.HandleFunc("POST "+basePath+"/api/push/test", webPush.HandleTestPush)
	}

	apiChain := TailnetIdentityMiddleware(&cfg, CSRFMiddleware("/api/jmap/api", apiMux))

	rootMux := http.NewServeMux()
	if basePath != "" {
		rootMux.HandleFunc(basePath, func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				http.NotFound(w, r)
				return
			}
			http.Redirect(w, r, basePath+"/", http.StatusMovedPermanently)
		})
	}

	rootMux.HandleFunc(basePath+"/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
		}
	})

	rootMux.HandleFunc(basePath+"/manifest.webmanifest", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		scope := basePath + "/"
		manifest := map[string]any{
			"name":             "Quartz Mail",
			"short_name":       "Quartz Mail",
			"description":      "Fast, agent-native JMAP webmail",
			"start_url":        scope,
			"scope":            scope,
			"display":          "standalone",
			"background_color": "#0f172a",
			"theme_color":      "#2563eb",
			"icons": []map[string]string{
				{
					"src":     scope + "icons/icon-192.png",
					"sizes":   "192x192",
					"type":    "image/png",
					"purpose": "any maskable",
				},
				{
					"src":     scope + "icons/icon-512.png",
					"sizes":   "512x512",
					"type":    "image/png",
					"purpose": "any maskable",
				},
			},
		}
		w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_ = json.NewEncoder(w).Encode(manifest)
		}
	})

	if cfg.StatusToken != "" {
		agentPrefix := basePath + "/api/agent"
		rootMux.Handle(agentPrefix+"/", statusSrv.RemoteHTTPHandler(agentPrefix, cfg.StatusToken))
	}

	rootMux.Handle(basePath+"/api/", apiChain)

	staticHandler := newStaticHandler(basePath, cfg.ClientDistDir, embedded)
	if basePath != "" {
		rootMux.Handle(basePath+"/", staticHandler)
	} else {
		rootMux.Handle("/", staticHandler)
	}

	return &Server{
		cfg:       cfg,
		handler:   securityHeadersMiddleware(rootMux),
		proxy:     proxy,
		webPush:   webPush,
		statusSrv: statusSrv,
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
}

// injectBasePath injects a <base href="..."> tag and <meta name="qm-base-path">
// into index.html so prebuilt binaries work under any runtime --base-path
// without requiring 'unsafe-inline' in script-src.
func injectBasePath(rawHTML []byte, basePath string) []byte {
	baseHref := basePath + "/"
	snippet := fmt.Sprintf(`<base href="%s" /><meta name="qm-base-path" content="%s" />`, html.EscapeString(baseHref), html.EscapeString(basePath))

	s := string(rawHTML)
	if idx := strings.Index(strings.ToLower(s), "<head>"); idx >= 0 {
		insertAt := idx + len("<head>")
		return []byte(s[:insertAt] + snippet + s[insertAt:])
	}
	return []byte(snippet + s)
}

type precomputedAsset struct {
	name          string
	data          []byte
	contentType   string
	contentLength string
	cacheCtrl     string
	etag          string
	modTime       time.Time
}

func newPrecomputedAsset(name string, data []byte, cacheCtrl string, modTime time.Time) *precomputedAsset {
	ext := strings.ToLower(filepath.Ext(name))
	ct := MIMEByExt[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	sum := sha256.Sum256(data)
	return &precomputedAsset{
		name:          name,
		data:          data,
		contentType:   ct,
		contentLength: strconv.Itoa(len(data)),
		cacheCtrl:     cacheCtrl,
		etag:          fmt.Sprintf(`"%x"`, sum[:8]),
		modTime:       modTime,
	}
}

// etagMatches implements RFC 9110 weak comparison for If-None-Match without allocating.
func etagMatches(header, target string) bool {
	s := header
	for {
		var token string
		if idx := strings.IndexByte(s, ','); idx >= 0 {
			token = s[:idx]
			s = s[idx+1:]
		} else {
			token = s
			s = ""
		}
		token = strings.TrimSpace(token)
		if token == "*" {
			return true
		}
		token = strings.TrimPrefix(token, "W/")
		if token == target {
			return true
		}
		if s == "" {
			break
		}
	}
	return false
}

func (a *precomputedAsset) serve(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", a.cacheCtrl)
	h.Set("ETag", a.etag)

	inm := r.Header.Get("If-None-Match")
	if inm != "" && etagMatches(inm, a.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	if r.Header.Get("Range") == "" && (inm != "" || r.Header.Get("If-Modified-Since") == "") {
		h.Set("Content-Type", a.contentType)
		h.Set("Content-Length", a.contentLength)
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(a.data)
		}
		return
	}

	h.Set("Content-Type", a.contentType)
	http.ServeContent(w, r, a.name, a.modTime, bytes.NewReader(a.data))
}

func precomputeEmbeddedAssets(embedded fs.FS, basePath string) map[string]*precomputedAsset {
	if embedded == nil {
		return nil
	}
	assets := make(map[string]*precomputedAsset)
	_ = fs.WalkDir(embedded, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		f, openErr := embedded.Open(path)
		if openErr != nil {
			return nil
		}
		defer f.Close()

		info, statErr := f.Stat()
		if statErr != nil || info.IsDir() {
			return nil
		}
		data, readErr := io.ReadAll(f)
		if readErr != nil {
			return nil
		}

		cacheCtrl := "no-cache"
		if strings.HasPrefix(path, "assets/") {
			cacheCtrl = "public, max-age=31536000, immutable"
		}
		if path == "index.html" {
			data = injectBasePath(data, basePath)
		}
		assets[path] = newPrecomputedAsset(path, data, cacheCtrl, info.ModTime())
		return nil
	})
	return assets
}

func serveStaticBytes(w http.ResponseWriter, r *http.Request, name string, modTime time.Time, data []byte, cacheCtrl string) {
	ext := strings.ToLower(filepath.Ext(name))
	ct := MIMEByExt[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	sum := sha256.Sum256(data)
	etag := fmt.Sprintf(`"%x"`, sum[:8])

	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", cacheCtrl)
	w.Header().Set("ETag", etag)
	http.ServeContent(w, r, name, modTime, bytes.NewReader(data))
}

func newStaticHandler(basePath, clientDistDir string, embedded fs.FS) http.Handler {
	cleanRoot := filepath.Clean(clientDistDir)
	indexPath := filepath.Join(cleanRoot, "index.html")
	embeddedAssets := precomputeEmbeddedAssets(embedded, basePath)
	indexAsset := embeddedAssets["index.html"]

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		reqPath := r.URL.Path
		relPath := reqPath
		if basePath != "" && strings.HasPrefix(reqPath, basePath) {
			relPath = reqPath[len(basePath):]
		}
		cleanRel := strings.TrimLeft(relPath, "/")

		if len(embeddedAssets) > 0 {
			if cleanRel != "" && !strings.Contains(cleanRel, "..") {
				if asset, ok := embeddedAssets[cleanRel]; ok {
					asset.serve(w, r)
					return
				}
			}
			if indexAsset != nil {
				indexAsset.serve(w, r)
				return
			}
		}

		if cleanRel != "" {
			candidate := filepath.Clean(filepath.Join(cleanRoot, filepath.FromSlash(cleanRel)))
			withinRoot := candidate == cleanRoot || strings.HasPrefix(candidate, cleanRoot+string(filepath.Separator))
			if withinRoot {
				if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() {
					data, readErr := os.ReadFile(candidate)
					if readErr == nil {
						cacheCtrl := "no-cache"
						if strings.HasPrefix(cleanRel, "assets/") {
							cacheCtrl = "public, max-age=31536000, immutable"
						}
						if cleanRel == "index.html" {
							data = injectBasePath(data, basePath)
						}
						serveStaticBytes(w, r, cleanRel, info.ModTime(), data, cacheCtrl)
						return
					}
				}
			}
		}

		if info, statErr := os.Stat(indexPath); statErr == nil && info.Mode().IsRegular() {
			if rawHTML, err := os.ReadFile(indexPath); err == nil {
				serveStaticBytes(w, r, "index.html", info.ModTime(), injectBasePath(rawHTML, basePath), "no-cache")
				return
			}
		}

		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, "Quartz Mail frontend not built yet. Run `npm run build` or `npm run dev`.")
		}
	})
}
