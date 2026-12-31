package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const defaultCSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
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
	webPush, _ := NewWebPushManager(cfg.JmapUsername, statePath)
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

// injectBasePath injects a <base href="..."> tag and window.__QM_BASE_PATH__
// into index.html so prebuilt binaries work under any runtime --base-path.
func injectBasePath(rawHTML []byte, basePath string) []byte {
	baseHref := basePath + "/"
	encodedBase, _ := json.Marshal(basePath)
	snippet := fmt.Sprintf(`<base href="%s" /><script>window.__QM_BASE_PATH__=%s;</script>`, html.EscapeString(baseHref), string(encodedBase))

	s := string(rawHTML)
	if idx := strings.Index(strings.ToLower(s), "<head>"); idx >= 0 {
		insertAt := idx + len("<head>")
		return []byte(s[:insertAt] + snippet + s[insertAt:])
	}
	return []byte(snippet + s)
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

		if embedded != nil {
			if cleanRel != "" && !strings.Contains(cleanRel, "..") {
				if serveEmbeddedFile(w, r, embedded, cleanRel, basePath) {
					return
				}
			}
			if serveEmbeddedFile(w, r, embedded, "index.html", basePath) {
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

func serveEmbeddedFile(w http.ResponseWriter, r *http.Request, fsys fs.FS, name, basePath string) bool {
	f, err := fsys.Open(name)
	if err != nil {
		return false
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return false
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return false
	}

	cacheCtrl := "no-cache"
	if strings.HasPrefix(name, "assets/") {
		cacheCtrl = "public, max-age=31536000, immutable"
	}
	if name == "index.html" {
		data = injectBasePath(data, basePath)
	}
	serveStaticBytes(w, r, name, info.ModTime(), data, cacheCtrl)
	return true
}
