package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

func buildBasicAuthHeader(username, password string) string {
	encoded := base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
	return "Basic " + encoded
}

func GetTailnetUserLogin(r *http.Request, cfg *ServerConfig) string {
	headerName := cfg.TailnetUserHeader
	if headerName == "" {
		headerName = TailnetUserHeader
	}
	return strings.ToLower(strings.TrimSpace(r.Header.Get(headerName)))
}

func IsAllowedTailnetUser(r *http.Request, cfg *ServerConfig) bool {
	if len(cfg.AllowedTailnetUsers) == 0 {
		return true
	}
	login := GetTailnetUserLogin(r, cfg)
	if login == "" {
		return false
	}
	for _, allowed := range cfg.AllowedTailnetUsers {
		if login == allowed {
			return true
		}
	}
	return false
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func TailnetIdentityMiddleware(cfg *ServerConfig, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !IsAllowedTailnetUser(r, cfg) {
			writeJSONError(
				w,
				http.StatusForbidden,
				"Forbidden: missing or unauthorized Tailscale identity. Set --allowed-tailnet-users / QUARTZ_MAIL_ALLOWED_TAILNET_USERS to your tailnet login, and reach this service through Tailscale Serve.",
			)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func IsSameOriginRequest(r *http.Request) bool {
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	if sfs != "" && sfs != "same-origin" {
		return false
	}
	origin := strings.TrimSpace(r.Header.Get("Origin"))
	if sfs == "" && origin == "" {
		// Non-browser CLI clients omit Sec-Fetch-* and Origin; block browser
		// form/no-cors requests whose Origin/Sec-Fetch-Site headers are absent.
		sfm := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Mode")))
		if sfm == "no-cors" || sfm == "navigate" {
			return false
		}
		return true
	}
	if origin != "" {
		// Behind Tailscale Serve / Caddy reverse proxies on loopback, the public
		// host arrives in X-Forwarded-Host (first entry when multi-valued).
		host := r.Header.Get("X-Forwarded-Host")
		if host != "" {
			if idx := strings.IndexByte(host, ','); idx >= 0 {
				host = host[:idx]
			}
			host = strings.TrimSpace(host)
			if strings.ContainsAny(host, "/\\@ \t\r\n") {
				return false
			}
		}
		if host == "" {
			host = strings.TrimSpace(r.Host)
		}
		if host == "" {
			return false
		}
		originURL, err := url.Parse(origin)
		if err != nil || originURL.Host == "" {
			return false
		}
		scheme := strings.ToLower(originURL.Scheme)
		if scheme != "http" && scheme != "https" {
			return false
		}
		if xfp := r.Header.Get("X-Forwarded-Proto"); xfp != "" {
			if idx := strings.IndexByte(xfp, ','); idx >= 0 {
				xfp = xfp[:idx]
			}
			xfp = strings.ToLower(strings.TrimSpace(xfp))
			if xfp != "" && scheme != xfp {
				return false
			}
		}
		if !strings.EqualFold(originURL.Host, host) {
			return false
		}
	}
	return true
}

func CSRFMiddleware(requireJSONPathSuffix string, next http.Handler) http.Handler {
	if requireJSONPathSuffix == "" {
		requireJSONPathSuffix = "/api/jmap/api"
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method := strings.ToUpper(r.Method)
		if method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions {
			if !IsSameOriginRequest(r) {
				writeJSONError(w, http.StatusForbidden, "Cross-origin mutating request blocked")
				return
			}
			if strings.HasSuffix(r.URL.Path, requireJSONPathSuffix) {
				ct := strings.ToLower(r.Header.Get("Content-Type"))
				if !strings.HasPrefix(ct, "application/json") {
					writeJSONError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
