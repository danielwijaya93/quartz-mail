package server

import (
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

const defaultCSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; " +
	"object-src 'none'; base-uri 'self'; frame-src 'self'; frame-ancestors 'none'; form-action 'self'"

type Server struct {
	cfg     ServerConfig
	handler http.Handler
	proxy   *jmapProxy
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
	basePath := cfg.BasePath

	apiMux := http.NewServeMux()
	apiMux.HandleFunc("GET "+basePath+"/api/bootstrap", proxy.handleBootstrap)
	apiMux.HandleFunc("POST "+basePath+"/api/jmap/api", proxy.handleJmapAPI)
	apiMux.HandleFunc("POST "+basePath+"/api/jmap/upload/{accountId}", proxy.handleJmapUpload)
	apiMux.HandleFunc("GET "+basePath+"/api/jmap/download/{accountId}/{blobId}/{name}", proxy.handleJmapDownload)
	apiMux.HandleFunc("GET "+basePath+"/api/jmap/events", proxy.handleJmapEvents)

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
		_ = json.NewEncoder(w).Encode(map[string]bool{"ok": true})
	})

	rootMux.Handle(basePath+"/api/", apiChain)

	staticHandler := newStaticHandler(basePath, cfg.ClientDistDir, embedded)
	if basePath != "" {
		rootMux.Handle(basePath+"/", staticHandler)
	} else {
		rootMux.Handle("/", staticHandler)
	}

	return &Server{
		cfg:     cfg,
		handler: securityHeadersMiddleware(rootMux),
		proxy:   proxy,
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.handler.ServeHTTP(w, r)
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
				if serveEmbeddedFile(w, embedded, cleanRel) {
					return
				}
			}
			if serveEmbeddedFile(w, embedded, "index.html") {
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
						ext := strings.ToLower(filepath.Ext(candidate))
						ct := MIMEByExt[ext]
						if ct == "" {
							ct = "application/octet-stream"
						}
						cacheCtrl := "no-cache"
						if strings.HasPrefix(cleanRel, "assets/") {
							cacheCtrl = "public, max-age=31536000, immutable"
						}
						w.Header().Set("Content-Type", ct)
						w.Header().Set("Cache-Control", cacheCtrl)
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write(data)
						return
					}
				}
			}
		}

		if html, err := os.ReadFile(indexPath); err == nil {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(html)
			return
		}

		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, "Quartz Mail frontend not built yet. Run `npm run build` or `npm run dev`.")
	})
}

func serveEmbeddedFile(w http.ResponseWriter, fsys fs.FS, name string) bool {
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

	ext := strings.ToLower(filepath.Ext(name))
	ct := MIMEByExt[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	cacheCtrl := "no-cache"
	if strings.HasPrefix(name, "assets/") {
		cacheCtrl = "public, max-age=31536000, immutable"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", cacheCtrl)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return true
}
