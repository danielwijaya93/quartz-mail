package server

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"
)

func testConfig(t *testing.T, overrides ...func(*ServerConfig)) ServerConfig {
	t.Helper()
	stateDir := t.TempDir()
	t.Setenv("QUARTZ_MAIL_STATE_DIR", stateDir)
	cfg := ServerConfig{
		Port:                8505,
		Host:                "127.0.0.1",
		BasePath:            "/mail",
		StalwartInternalURL: "http://127.0.0.1:9",
		JmapUsername:        "user@example.com",
		JmapPassword:        "test-password",
		AllowedTailnetUsers: []string{"owner@example.com"},
		TailnetUserHeader:   TailnetUserHeader,
		DefaultDomain:       "example.com",
		Aliases:             []ContactAlias{},
		ClientDistDir:       "/nonexistent-client-dist",
		StateDir:            stateDir,
	}
	for _, fn := range overrides {
		fn(&cfg)
	}
	return cfg
}

func TestParseAliases(t *testing.T) {
	defaults := ParseAliases("", "user@example.internal", "example.internal")
	if len(defaults) != 2 || defaults[0].Shorthand != "quartz" || defaults[1].Shorthand != "me" {
		t.Fatalf("unexpected default aliases: %+v", defaults)
	}
	if defaults[0].Email != "quartz@example.internal" || defaults[1].Email != "user@example.internal" {
		t.Fatalf("unexpected default emails: %+v", defaults)
	}

	csv := ParseAliases("quartz:quartz@example.internal,agy:agy@example.internal,macmini:mm@example.internal,me:user@example.internal", "user@example.internal", "example.internal")
	if len(csv) != 4 {
		t.Fatalf("expected 4 aliases, got %d", len(csv))
	}
	if csv[0].Label != "Quartz" || csv[0].Color != "#6366f1" {
		t.Fatalf("unexpected quartz style: %+v", csv[0])
	}
	if csv[1].Label != "Agy" || csv[1].Color != "#f59e0b" {
		t.Fatalf("unexpected agy style: %+v", csv[1])
	}
	if csv[2].Label != "Mac Mini" || csv[2].Color != "#0ea5e9" {
		t.Fatalf("unexpected macmini style: %+v", csv[2])
	}
	if csv[3].Label != "me" || csv[3].Color != "#10b981" {
		t.Fatalf("unexpected me style: %+v", csv[3])
	}

	jsonAliases := ParseAliases(`[{"shorthand":"Ops","email":"OPS@EXAMPLE.COM","label":"Operations","color":"#ff0000"}]`, "user@example.com", "example.com")
	if len(jsonAliases) != 1 || jsonAliases[0].Shorthand != "ops" || jsonAliases[0].Email != "ops@example.com" || jsonAliases[0].Label != "Operations" {
		t.Fatalf("unexpected JSON aliases: %+v", jsonAliases)
	}
}

func TestNormalizeBasePath(t *testing.T) {
	cases := map[string]string{
		"":         "",
		"/":        "",
		"  /  ":    "",
		"mail":     "/mail",
		"/mail/":   "/mail",
		"//a/b///": "/a/b",
	}
	for in, want := range cases {
		if got := NormalizeBasePath(in); got != want {
			t.Errorf("NormalizeBasePath(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseAllowedTailnetUsers(t *testing.T) {
	if got := ParseAllowedTailnetUsers(""); len(got) != 0 {
		t.Fatalf("expected empty, got %v", got)
	}
	if got := ParseAllowedTailnetUsers("   "); len(got) != 0 {
		t.Fatalf("expected empty, got %v", got)
	}
	got := ParseAllowedTailnetUsers("Owner@Example.COM, other@example.com,,owner@example.com")
	if len(got) != 2 || got[0] != "owner@example.com" || got[1] != "other@example.com" {
		t.Fatalf("unexpected allowed users: %v", got)
	}
}

func TestLoadConfigPasswordFilePermissions(t *testing.T) {
	dir := t.TempDir()
	pwFile := filepath.Join(dir, "jmap.password")
	if err := os.WriteFile(pwFile, []byte("test-password\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("QUARTZ_MAIL_PASSWORD", "")
	t.Setenv("QUARTZ_MAIL_PASSWORD_FILE", pwFile)
	t.Setenv("QUARTZ_MAIL_USERNAME", "user@example.com")
	t.Setenv("QUARTZ_MAIL_ALLOWED_TAILNET_USERS", "")

	_, _, err := LoadConfig(nil)
	if err == nil || !strings.Contains(err.Error(), "loose permissions") {
		t.Fatalf("expected loose permissions error, got %v", err)
	}

	if err := os.Chmod(pwFile, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, exitOK, err := LoadConfig([]string{"--base-path=/", "--jmap-url=http://127.0.0.1:9090"})
	if err != nil || exitOK {
		t.Fatalf("unexpected error=%v exitOK=%v", err, exitOK)
	}
	if cfg.JmapPassword != "test-password" || cfg.BasePath != "" || cfg.StalwartInternalURL != "http://127.0.0.1:9090" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}

	_, exitOK, err = LoadConfig([]string{"--version"})
	if err != nil || !exitOK {
		t.Fatalf("expected --version exitOK=true, got err=%v exitOK=%v", err, exitOK)
	}
	_, exitOK, err = LoadConfig([]string{"--help"})
	if err != nil || !exitOK {
		t.Fatalf("expected --help exitOK=true, got err=%v exitOK=%v", err, exitOK)
	}
}

func TestLoadConfigStatusTokenFilePermissions(t *testing.T) {
	dir := t.TempDir()
	pwFile := filepath.Join(dir, "jmap.password")
	if err := os.WriteFile(pwFile, []byte("test-password\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tokFile := filepath.Join(dir, "status.token")
	if err := os.WriteFile(tokFile, []byte("agent-secret-token\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("QUARTZ_MAIL_PASSWORD", "")
	t.Setenv("QUARTZ_MAIL_PASSWORD_FILE", pwFile)
	t.Setenv("QUARTZ_MAIL_USERNAME", "user@example.com")
	t.Setenv("QUARTZ_MAIL_STATUS_TOKEN_FILE", "")

	_, _, err := LoadConfig([]string{"--status-token-file=" + tokFile})
	if err == nil || !strings.Contains(err.Error(), "loose permissions") {
		t.Fatalf("expected loose permissions error for --status-token-file, got %v", err)
	}

	if err := os.Chmod(tokFile, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, exitOK, err := LoadConfig([]string{"--status-token-file=" + tokFile})
	if err != nil || exitOK {
		t.Fatalf("unexpected error=%v exitOK=%v", err, exitOK)
	}
	if cfg.StatusToken != "agent-secret-token" {
		t.Fatalf("expected StatusToken %q, got %q", "agent-secret-token", cfg.StatusToken)
	}
}

func TestTailnetIdentityAndSecurityHeaders(t *testing.T) {
	srv := New(testConfig(t))

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8505/mail/api/bootstrap", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 without Tailscale header, got %d", rec.Code)
	}

	req2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8505/mail/api/bootstrap", nil)
	req2.Header.Set("Tailscale-User-Login", "intruder@example.com")
	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for wrong user, got %d", rec2.Code)
	}

	healthReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8505/mail/healthz", nil)
	healthRec := httptest.NewRecorder()
	srv.ServeHTTP(healthRec, healthReq)
	if healthRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for healthz, got %d", healthRec.Code)
	}
	if !strings.Contains(healthRec.Body.String(), `"ok":true`) {
		t.Fatalf("unexpected healthz body: %s", healthRec.Body.String())
	}
	if healthRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("missing nosniff header")
	}
	if healthRec.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatal("missing X-Frame-Options header")
	}
	if !strings.Contains(healthRec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatal("missing CSP frame-ancestors 'none'")
	}

	redirReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8505/mail", nil)
	redirRec := httptest.NewRecorder()
	srv.ServeHTTP(redirRec, redirReq)
	if redirRec.Code != http.StatusMovedPermanently || redirRec.Header().Get("Location") != "/mail/" {
		t.Fatalf("expected 301 -> /mail/, got %d loc=%q", redirRec.Code, redirRec.Header().Get("Location"))
	}
}

func TestCSRFMiddleware(t *testing.T) {
	srv := New(testConfig(t, func(c *ServerConfig) { c.AllowedTailnetUsers = nil }))

	evil := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", strings.NewReader("{}"))
	evil.Host = "laptop.tail999.ts.net"
	evil.Header.Set("Origin", "https://evil.example")
	evil.Header.Set("Sec-Fetch-Site", "cross-site")
	evil.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, evil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-origin POST, got %d", rec.Code)
	}

	badCT := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", strings.NewReader("plain"))
	badCT.Host = "laptop.tail999.ts.net"
	badCT.Header.Set("Origin", "https://laptop.tail999.ts.net")
	badCT.Header.Set("Sec-Fetch-Site", "same-origin")
	badCT.Header.Set("Content-Type", "text/plain")
	recCT := httptest.NewRecorder()
	srv.ServeHTTP(recCT, badCT)
	if recCT.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for non-JSON Content-Type, got %d", recCT.Code)
	}
}

func TestPathTokensAndURLHelpers(t *testing.T) {
	if !IsValidPathToken("u1234-abc_99") || !IsValidPathToken("G1a2b3c4d5:0") {
		t.Fatal("expected valid tokens to pass")
	}
	for _, bad := range []string{"..", "a/../b", "abc/def", "abc?foo=1", "", strings.Repeat("a", 257)} {
		if IsValidPathToken(bad) {
			t.Fatalf("expected invalid token %q to fail", bad)
		}
	}

	base := "http://127.0.0.1:8080"
	if got := RewriteUpstreamToInternal("https://laptop.tail999.ts.net/jmap/api", base); got != base+"/jmap/api" {
		t.Fatalf("got %q", got)
	}
	if got := RewriteUpstreamToInternal("/jmap/../session", base); got != base+"/session" {
		t.Fatalf("got %q", got)
	}
	if got := RewriteUpstreamToInternal("//evil.example/jmap/api", base); got != base+"/jmap/api" {
		t.Fatalf("got %q", got)
	}
	if got := RewriteUpstreamToInternal("/jmap/my file", base); got != base+"/jmap/my%20file" {
		t.Fatalf("got %q", got)
	}
	if got := RewriteUpstreamToInternal("/jmap/session", "http://127.0.0.1:8080/prefix"); got != base+"/jmap/session" {
		t.Fatalf("got %q", got)
	}

	gotEvents := ExpandURLTemplate("http://127.0.0.1:8080/jmap/events{?types,closeafter,ping}", map[string]string{
		"types":      "Email,Mailbox",
		"closeafter": "no",
		"ping":       "30",
	})
	if gotEvents != "http://127.0.0.1:8080/jmap/events?types=Email%2CMailbox&closeafter=no&ping=30" {
		t.Fatalf("unexpected expanded events URL: %q", gotEvents)
	}

	gotDL := ExpandURLTemplate("http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}?type={type}", map[string]string{
		"accountId": "acc1",
		"blobId":    "b123",
		"name":      "report 1.pdf",
		"type":      "application/pdf",
	})
	if gotDL != "http://127.0.0.1:8080/jmap/download/acc1/b123/report%201.pdf?type=application%2Fpdf" {
		t.Fatalf("unexpected expanded download URL: %q", gotDL)
	}
}

func TestContentDisposition(t *testing.T) {
	if !strings.HasPrefix(GetSafeContentDisposition("image/png", "pic.png", false), "inline;") {
		t.Fatal("expected image/png inline")
	}
	if !strings.HasPrefix(GetSafeContentDisposition("application/pdf", "doc.pdf", false), "inline;") {
		t.Fatal("expected application/pdf inline")
	}
	if !strings.HasPrefix(GetSafeContentDisposition("text/html", "evil.html", false), "attachment;") {
		t.Fatal("expected text/html attachment")
	}
	if !strings.HasPrefix(GetSafeContentDisposition("image/svg+xml", "evil.svg", false), "attachment;") {
		t.Fatal("expected image/svg+xml attachment")
	}
	if !strings.HasPrefix(GetSafeContentDisposition("image/png", "pic.png", true), "attachment;") {
		t.Fatal("expected forceDownload=true attachment")
	}
	sanitized := GetSafeContentDisposition("text/plain", "a\"b\r\nc\\d.txt", false)
	if strings.ContainsAny(sanitized, "\r\n") {
		t.Fatalf("CRLF leaked in Content-Disposition: %q", sanitized)
	}
}

func TestStaticServingEmbeddedAndDisk(t *testing.T) {
	// 1. Embedded fstest.MapFS serving + path-traversal rejection
	memFS := fstest.MapFS{
		"index.html":        {Data: []byte("<html><head></head><body>embedded</body></html>")},
		"assets/app-123.js": {Data: []byte("console.log('ok')")},
	}
	srv := NewWithAssets(testConfig(t), memFS)

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/app-123.js", nil)
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("unexpected embedded asset response: code=%d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}

	spaReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/inbox/123", nil)
	spaRec := httptest.NewRecorder()
	srv.ServeHTTP(spaRec, spaReq)
	if spaRec.Code != 200 || spaRec.Header().Get("Cache-Control") != "no-cache" || !strings.Contains(spaRec.Body.String(), "embedded") {
		t.Fatalf("unexpected embedded SPA fallback: code=%d cc=%q body=%q", spaRec.Code, spaRec.Header().Get("Cache-Control"), spaRec.Body.String())
	}

	// Direct static handler check with uncleaned traversal path on embedded FS
	embStatic := newStaticHandler("/mail", "/nonexistent", memFS)
	travEmbReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/../../etc/passwd", nil)
	travEmbRec := httptest.NewRecorder()
	embStatic.ServeHTTP(travEmbRec, travEmbReq)
	if travEmbRec.Code != 200 || !strings.Contains(travEmbRec.Body.String(), "embedded") {
		t.Fatalf("expected embedded traversal to fall back safely to index.html, got code=%d body=%q", travEmbRec.Code, travEmbRec.Body.String())
	}

	// 2. Disk cfg.ClientDistDir serving + ../ path-traversal rejection
	parentDir := t.TempDir()
	secretFile := filepath.Join(parentDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("TOP_SECRET_OUTSIDE_DIST"), 0o600); err != nil {
		t.Fatal(err)
	}
	diskDir := filepath.Join(parentDir, "dist")
	if err := os.MkdirAll(filepath.Join(diskDir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(diskDir, "index.html"), []byte("<html><head></head><body>from-disk</body></html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(diskDir, "assets", "disk-456.js"), []byte("console.log('disk-ok')"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Pass empty MapFS so NewWithAssets does not auto-load package-embedded clientdist
	diskSrv := NewWithAssets(testConfig(t, func(c *ServerConfig) {
		c.ClientDistDir = diskDir
	}), fstest.MapFS{})

	diskAssetReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/disk-456.js", nil)
	diskAssetRec := httptest.NewRecorder()
	diskSrv.ServeHTTP(diskAssetRec, diskAssetReq)
	if diskAssetRec.Code != 200 || !strings.Contains(diskAssetRec.Header().Get("Cache-Control"), "immutable") || !strings.Contains(diskAssetRec.Body.String(), "disk-ok") {
		t.Fatalf("unexpected disk asset response: code=%d cc=%q body=%q", diskAssetRec.Code, diskAssetRec.Header().Get("Cache-Control"), diskAssetRec.Body.String())
	}

	diskSPAReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/inbox/456", nil)
	diskSPARec := httptest.NewRecorder()
	diskSrv.ServeHTTP(diskSPARec, diskSPAReq)
	if diskSPARec.Code != 200 || diskSPARec.Header().Get("Cache-Control") != "no-cache" || !strings.Contains(diskSPARec.Body.String(), "from-disk") {
		t.Fatalf("unexpected disk SPA fallback: code=%d cc=%q body=%q", diskSPARec.Code, diskSPARec.Header().Get("Cache-Control"), diskSPARec.Body.String())
	}

	// Path traversal attempt via ServeHTTP AND directly via newStaticHandler must never leak secret.txt
	diskStatic := newStaticHandler("/mail", diskDir, nil)
	for _, rawPath := range []string{"/mail/../secret.txt", "/mail/assets/../../secret.txt"} {
		tReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1"+rawPath, nil)
		tRec := httptest.NewRecorder()
		diskStatic.ServeHTTP(tRec, tReq)
		if strings.Contains(tRec.Body.String(), "TOP_SECRET_OUTSIDE_DIST") {
			t.Fatalf("path traversal leaked outside file for %q!", rawPath)
		}
		if tRec.Code != 200 || !strings.Contains(tRec.Body.String(), "from-disk") {
			t.Fatalf("expected safe SPA fallback for %q, got code=%d body=%q", rawPath, tRec.Code, tRec.Body.String())
		}
	}
}

func TestProxyHTTPValidationAndAPISizeLimit(t *testing.T) {
	srv := New(testConfig(t, func(c *ServerConfig) {
		c.AllowedTailnetUsers = nil
	}))

	// 1. Invalid accountId on upload -> 400
	badUp := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/upload/bad%20id!", strings.NewReader("hi"))
	badUpRec := httptest.NewRecorder()
	srv.ServeHTTP(badUpRec, badUp)
	if badUpRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid upload accountId, got %d: %s", badUpRec.Code, badUpRec.Body.String())
	}

	// 2. Invalid accountId on download -> 400
	badDLAcc := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/download/bad$acc/blob1/file.txt", nil)
	badDLAccRec := httptest.NewRecorder()
	srv.ServeHTTP(badDLAccRec, badDLAcc)
	if badDLAccRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid download accountId, got %d: %s", badDLAccRec.Code, badDLAccRec.Body.String())
	}

	// 3. Invalid blobId on download -> 400
	badDLBlob := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/download/acc1/a..b/file.txt", nil)
	badDLBlobRec := httptest.NewRecorder()
	srv.ServeHTTP(badDLBlobRec, badDLBlob)
	if badDLBlobRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid download blobId, got %d: %s", badDLBlobRec.Code, badDLBlobRec.Body.String())
	}

	// 4. MaxAPIRequestBytes (413) on /api/jmap/api via Content-Length
	bigAPI := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", strings.NewReader("{}"))
	bigAPI.Header.Set("Content-Type", "application/json")
	bigAPI.ContentLength = MaxAPIRequestBytes + 1
	bigAPIRec := httptest.NewRecorder()
	srv.ServeHTTP(bigAPIRec, bigAPI)
	if bigAPIRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized Content-Length on /api/jmap/api, got %d: %s", bigAPIRec.Code, bigAPIRec.Body.String())
	}

	// 5. MaxAPIRequestBytes (413) on /api/jmap/api via streamed body (unknown Content-Length)
	streamUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/jmap":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capabilities":    map[string]any{},
				"accounts":        map[string]any{},
				"primaryAccounts": map[string]string{},
				"username":        "user@example.com",
				"apiUrl":          "http://127.0.0.1:8080/jmap/api",
				"state":           "s1",
			})
		case "/jmap/api":
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"methodResponses":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer streamUpstream.Close()

	streamSrv := New(testConfig(t, func(c *ServerConfig) {
		c.AllowedTailnetUsers = nil
		c.StalwartInternalURL = streamUpstream.URL
	}))
	oversized := bytes.NewReader(bytes.Repeat([]byte("a"), MaxAPIRequestBytes+1))
	bigStreamAPI := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", oversized)
	bigStreamAPI.Header.Set("Content-Type", "application/json")
	bigStreamAPI.ContentLength = -1
	bigStreamAPIRec := httptest.NewRecorder()
	streamSrv.ServeHTTP(bigStreamAPIRec, bigStreamAPI)
	if bigStreamAPIRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized streamed body on /api/jmap/api, got %d: %s", bigStreamAPIRec.Code, bigStreamAPIRec.Body.String())
	}
}

func TestProxyBootstrapCachingUploadDownloadSSE(t *testing.T) {
	var discoveryCount atomic.Int32
	var forceAPIStatus atomic.Int32
	forceAPIStatus.Store(200)
	sseCanceled := make(chan struct{}, 1)

	expectedAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("user@example.com:test-password"))

	var upstreamURL string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != expectedAuth {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/.well-known/jmap":
			discoveryCount.Add(1)
			http.Redirect(w, r, "https://public.example/jmap/session", http.StatusFound)
		case "/jmap/session":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capabilities": map[string]any{
					"urn:ietf:params:jmap:core": map[string]any{
						"maxSizeUpload": float64(16),
					},
				},
				"accounts":        map[string]any{},
				"primaryAccounts": map[string]string{},
				"username":        "user@example.com",
				"apiUrl":          "https://public.example/jmap/api",
				"downloadUrl":     "https://public.example/jmap/download/{accountId}/{blobId}/{name}?type={type}",
				"uploadUrl":       "https://public.example/jmap/upload/{accountId}",
				"eventSourceUrl":  "https://public.example/jmap/events{?types,closeafter,ping}",
				"state":           "s1",
			})
		case "/jmap/api":
			st := int(forceAPIStatus.Load())
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(st)
			_, _ = io.WriteString(w, `{"methodResponses":[]}`)
		case "/jmap/upload/acc1":
			data, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"size": len(data)})
		case "/jmap/download/acc1/b1/evil.html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, "<script>alert(1)</script>")
		case "/jmap/events":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			_, _ = io.WriteString(w, "event: state\ndata: {\"changed\":true}\n\n")
			flusher.Flush()
			<-r.Context().Done()
			select {
			case sseCanceled <- struct{}{}:
			default:
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	upstreamURL = upstream.URL

	srv := New(testConfig(t, func(c *ServerConfig) {
		c.StalwartInternalURL = upstreamURL
	}))
	ts := httptest.NewServer(srv)
	defer ts.Close()

	// 1. Bootstrap & session rewrite + redirect following
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/mail/api/bootstrap", nil)
	req.Header.Set("Tailscale-User-Login", "OWNER@EXAMPLE.COM")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var boot BootstrapResponse
	if err := json.NewDecoder(res.Body).Decode(&boot); err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != 200 || boot.Session.APIURL != "/mail/api/jmap/api" {
		t.Fatalf("unexpected bootstrap response: code=%d apiUrl=%q", res.StatusCode, boot.Session.APIURL)
	}

	// Second bootstrap should hit session cache
	req2, _ := http.NewRequest(http.MethodGet, ts.URL+"/mail/api/bootstrap", nil)
	req2.Header.Set("Tailscale-User-Login", "owner@example.com")
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = res2.Body.Close()
	if discoveryCount.Load() != 1 {
		t.Fatalf("expected cached session (1 discovery), got %d", discoveryCount.Load())
	}

	// 2. JMAP API proxy + cache invalidation on 500
	apiReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/mail/api/jmap/api", strings.NewReader(`{"using":[],"methodCalls":[]}`))
	apiReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	apiReq.Header.Set("Content-Type", "application/json")
	apiRes, err := http.DefaultClient.Do(apiReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = apiRes.Body.Close()
	if apiRes.StatusCode != 200 || apiRes.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected API response: code=%d cc=%q", apiRes.StatusCode, apiRes.Header.Get("Cache-Control"))
	}

	forceAPIStatus.Store(500)
	apiReq500, _ := http.NewRequest(http.MethodPost, ts.URL+"/mail/api/jmap/api", strings.NewReader(`{}`))
	apiReq500.Header.Set("Tailscale-User-Login", "owner@example.com")
	apiReq500.Header.Set("Content-Type", "application/json")
	apiRes500, _ := http.DefaultClient.Do(apiReq500)
	_ = apiRes500.Body.Close()
	forceAPIStatus.Store(200)

	req3, _ := http.NewRequest(http.MethodGet, ts.URL+"/mail/api/bootstrap", nil)
	req3.Header.Set("Tailscale-User-Login", "owner@example.com")
	res3, _ := http.DefaultClient.Do(req3)
	_ = res3.Body.Close()
	if discoveryCount.Load() != 2 {
		t.Fatalf("expected cache invalidation after 500 (2 discoveries), got %d", discoveryCount.Load())
	}

	// 3. Upload cap (Content-Length and chunked)
	okUp, _ := http.NewRequest(http.MethodPost, ts.URL+"/mail/api/jmap/upload/acc1", bytes.NewReader([]byte("hello")))
	okUp.Header.Set("Tailscale-User-Login", "owner@example.com")
	okUpRes, err := http.DefaultClient.Do(okUp)
	if err != nil {
		t.Fatal(err)
	}
	_ = okUpRes.Body.Close()
	if okUpRes.StatusCode != 200 {
		t.Fatalf("expected 200 upload, got %d", okUpRes.StatusCode)
	}

	bigUp, _ := http.NewRequest(http.MethodPost, ts.URL+"/mail/api/jmap/upload/acc1", bytes.NewReader(bytes.Repeat([]byte("x"), 32)))
	bigUp.Header.Set("Tailscale-User-Login", "owner@example.com")
	bigUpRes, err := http.DefaultClient.Do(bigUp)
	if err != nil {
		t.Fatal(err)
	}
	_ = bigUpRes.Body.Close()
	if bigUpRes.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized upload, got %d", bigUpRes.StatusCode)
	}

	// Chunked upload (ContentLength == -1)
	pr, pw := io.Pipe()
	go func() {
		_, _ = pw.Write(bytes.Repeat([]byte("z"), 32))
		_ = pw.Close()
	}()
	chunkUp, _ := http.NewRequest(http.MethodPost, ts.URL+"/mail/api/jmap/upload/acc1", pr)
	chunkUp.ContentLength = -1
	chunkUp.Header.Set("Tailscale-User-Login", "owner@example.com")
	chunkUpRes, err := http.DefaultClient.Do(chunkUp)
	if err != nil {
		t.Fatal(err)
	}
	_ = chunkUpRes.Body.Close()
	if chunkUpRes.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized chunked upload, got %d", chunkUpRes.StatusCode)
	}

	// 4. Download security headers (sandbox CSP, nosniff, attachment)
	dlReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/mail/api/jmap/download/acc1/b1/evil.html?type=text/html", nil)
	dlReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	dlRes, err := http.DefaultClient.Do(dlReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = dlRes.Body.Close()
	if dlRes.StatusCode != 200 {
		t.Fatalf("expected 200 download, got %d", dlRes.StatusCode)
	}
	if dlRes.Header.Get("Content-Security-Policy") != "sandbox; default-src 'none'" {
		t.Fatalf("unexpected download CSP: %q", dlRes.Header.Get("Content-Security-Policy"))
	}
	if dlRes.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff on download")
	}
	if !strings.HasPrefix(dlRes.Header.Get("Content-Disposition"), "attachment;") {
		t.Fatalf("expected attachment disposition, got %q", dlRes.Header.Get("Content-Disposition"))
	}

	// 5. SSE streaming & immediate ': connected' flush + clean cancel
	sseCtx, sseCancel := context.WithCancel(context.Background())
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ts.URL+"/mail/api/jmap/events", nil)
	sseReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	sseRes, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer sseRes.Body.Close()
	if sseRes.Header.Get("X-Accel-Buffering") != "no" {
		t.Fatalf("missing X-Accel-Buffering: no")
	}
	reader := bufio.NewReader(sseRes.Body)
	firstLine, err := reader.ReadString('\n')
	if err != nil || firstLine != ": connected\n" {
		t.Fatalf("expected ': connected\\n', got %q err=%v", firstLine, err)
	}
	sseCancel()
	select {
	case <-sseCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected upstream SSE request to be canceled when client disconnected")
	}
}

func TestRootBasePath(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/jmap":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capabilities":    map[string]any{},
				"accounts":        map[string]any{},
				"primaryAccounts": map[string]string{},
				"username":        "user@example.com",
				"apiUrl":          "http://127.0.0.1:8080/jmap/api",
				"downloadUrl":     "http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}?type={type}",
				"uploadUrl":       "http://127.0.0.1:8080/jmap/upload/{accountId}",
				"eventSourceUrl":  "http://127.0.0.1:8080/jmap/events{?types,closeafter,ping}",
				"state":           "s1",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	memFS := fstest.MapFS{
		"index.html":        {Data: []byte("<!doctype html><html><head><title>QM</title></head><body>ok</body></html>")},
		"assets/app-123.js": {Data: []byte("console.log('root-ok')")},
	}
	srv := NewWithAssets(testConfig(t, func(c *ServerConfig) {
		c.BasePath = ""
		c.StalwartInternalURL = upstream.URL
	}), memFS)

	// GET /
	rootReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/", nil)
	rootRec := httptest.NewRecorder()
	srv.ServeHTTP(rootRec, rootReq)
	if rootRec.Code != http.StatusOK {
		t.Fatalf("GET / expected 200, got %d", rootRec.Code)
	}
	body := rootRec.Body.String()
	if !strings.Contains(body, `<meta name="qm-base-path" content="" />`) || !strings.Contains(body, `<base href="/" />`) {
		t.Fatalf("expected injected root base path meta in index.html, got: %s", body)
	}
	if strings.Contains(body, "<script>window.__QM_BASE_PATH__") {
		t.Fatalf("did not expect inline base-path script in index.html, got: %s", body)
	}

	// GET /healthz and HEAD /healthz
	hzGet := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/healthz", nil)
	hzGetRec := httptest.NewRecorder()
	srv.ServeHTTP(hzGetRec, hzGet)
	if hzGetRec.Code != http.StatusOK || !strings.Contains(hzGetRec.Body.String(), `"ok":true`) {
		t.Fatalf("GET /healthz unexpected: %d %q", hzGetRec.Code, hzGetRec.Body.String())
	}

	hzHead := httptest.NewRequest(http.MethodHead, "http://127.0.0.1/healthz", nil)
	hzHeadRec := httptest.NewRecorder()
	srv.ServeHTTP(hzHeadRec, hzHead)
	if hzHeadRec.Code != http.StatusOK || hzHeadRec.Body.Len() != 0 {
		t.Fatalf("HEAD /healthz unexpected: %d len=%d", hzHeadRec.Code, hzHeadRec.Body.Len())
	}

	// GET /api/bootstrap
	bootReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/api/bootstrap", nil)
	bootReq.Header.Set("Tailscale-User-Login", "owner@example.com")
	bootRec := httptest.NewRecorder()
	srv.ServeHTTP(bootRec, bootReq)
	if bootRec.Code != http.StatusOK {
		t.Fatalf("GET /api/bootstrap expected 200, got %d: %s", bootRec.Code, bootRec.Body.String())
	}
	var boot BootstrapResponse
	if err := json.NewDecoder(bootRec.Body).Decode(&boot); err != nil {
		t.Fatal(err)
	}
	if boot.Session.APIURL != "/api/jmap/api" || boot.Config.BasePath != "" {
		t.Fatalf("unexpected root bootstrap: apiUrl=%q basePath=%q", boot.Session.APIURL, boot.Config.BasePath)
	}

	// GET /assets/app-123.js with ETag + 304 + HEAD
	assetReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/assets/app-123.js", nil)
	assetRec := httptest.NewRecorder()
	srv.ServeHTTP(assetRec, assetReq)
	etag := assetRec.Header().Get("ETag")
	if assetRec.Code != http.StatusOK || etag == "" || !strings.Contains(assetRec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("unexpected asset response: code=%d etag=%q cc=%q", assetRec.Code, etag, assetRec.Header().Get("Cache-Control"))
	}

	notModReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/assets/app-123.js", nil)
	notModReq.Header.Set("If-None-Match", etag)
	notModRec := httptest.NewRecorder()
	srv.ServeHTTP(notModRec, notModReq)
	if notModRec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified, got %d", notModRec.Code)
	}

	headAssetReq := httptest.NewRequest(http.MethodHead, "http://127.0.0.1/assets/app-123.js", nil)
	headAssetRec := httptest.NewRecorder()
	srv.ServeHTTP(headAssetRec, headAssetReq)
	if headAssetRec.Code != http.StatusOK || headAssetRec.Body.Len() != 0 {
		t.Fatalf("HEAD asset unexpected: code=%d len=%d", headAssetRec.Code, headAssetRec.Body.Len())
	}
}

func TestLoadConfigValidationAndAliases(t *testing.T) {
	dir := t.TempDir()
	pwFile := filepath.Join(dir, "jmap.password")
	if err := os.WriteFile(pwFile, []byte("test-password\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("QUARTZ_MAIL_PASSWORD", "")
	t.Setenv("QUARTZ_MAIL_PASSWORD_FILE", pwFile)
	t.Setenv("QUARTZ_MAIL_USERNAME", "user@example.com")
	t.Setenv("PORT", "")

	if _, _, err := LoadConfig([]string{"--unknown-flag=1"}); err == nil {
		t.Fatal("expected error for unknown flag")
	}
	if _, _, err := LoadConfig([]string{"--port"}); err == nil {
		t.Fatal("expected error for flag missing value")
	}
	for _, badPort := range []string{"0", "-1", "65536", "notanumber"} {
		if _, _, err := LoadConfig([]string{"--port=" + badPort}); err == nil {
			t.Fatalf("expected error for invalid port %q", badPort)
		}
	}

	t.Setenv("QUARTZ_MAIL_USERNAME", "")
	if _, _, err := LoadConfig(nil); err == nil {
		t.Fatal("expected error when username is unset")
	}

	// CSV aliases with empty email after colon should be skipped
	csv := ParseAliases("empty:,good:good@example.com", "user@example.com", "example.com")
	if len(csv) != 1 || csv[0].Shorthand != "good" || csv[0].Email != "good@example.com" {
		t.Fatalf("expected empty-email alias to be skipped, got %+v", csv)
	}
}

func TestCSRFMultiValueForwardedHost(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
	req.Host = "127.0.0.1:8505"
	req.Header.Set("X-Forwarded-Host", "laptop.tail999.ts.net, proxy.internal")
	req.Header.Set("Origin", "https://laptop.tail999.ts.net")
	if !IsSameOriginRequest(req) {
		t.Fatal("expected multi-value X-Forwarded-Host first entry to match Origin")
	}

	reqBad := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
	reqBad.Host = "127.0.0.1:8505"
	reqBad.Header.Set("X-Forwarded-Host", "laptop.tail999.ts.net, proxy.internal")
	reqBad.Header.Set("Origin", "https://proxy.internal")
	if IsSameOriginRequest(reqBad) {
		t.Fatal("expected Origin matching second X-Forwarded-Host entry to be rejected")
	}

	// Sec-Fetch-Site: none is rejected on mutating requests
	reqSFSNone := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
	reqSFSNone.Header.Set("Sec-Fetch-Site", "none")
	if IsSameOriginRequest(reqSFSNone) {
		t.Fatal("expected Sec-Fetch-Site: none to be rejected on mutating request")
	}

	// Browser no-cors / navigate without Origin or Sec-Fetch-Site is rejected
	for _, mode := range []string{"no-cors", "navigate"} {
		reqMode := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
		reqMode.Header.Set("Sec-Fetch-Mode", mode)
		if IsSameOriginRequest(reqMode) {
			t.Fatalf("expected Sec-Fetch-Mode: %s without Origin/SFS to be rejected", mode)
		}
	}

	// Origin scheme downgrade relative to X-Forwarded-Proto is rejected
	reqProto := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
	reqProto.Host = "127.0.0.1:8505"
	reqProto.Header.Set("X-Forwarded-Host", "laptop.tail999.ts.net")
	reqProto.Header.Set("X-Forwarded-Proto", "https")
	reqProto.Header.Set("Origin", "http://laptop.tail999.ts.net")
	if IsSameOriginRequest(reqProto) {
		t.Fatal("expected http Origin with X-Forwarded-Proto: https to be rejected")
	}

	// Malformed X-Forwarded-Host is rejected
	reqBadXFH := httptest.NewRequest(http.MethodPost, "https://laptop.tail999.ts.net/mail/api/jmap/api", nil)
	reqBadXFH.Header.Set("X-Forwarded-Host", "evil.example/path")
	reqBadXFH.Header.Set("Origin", "https://evil.example/path")
	if IsSameOriginRequest(reqBadXFH) {
		t.Fatal("expected malformed X-Forwarded-Host to be rejected")
	}
}

func TestDefaultCSPPinsIndexThemeScript(t *testing.T) {
	var scriptSrc string
	for _, part := range strings.Split(defaultCSP, ";") {
		p := strings.TrimSpace(part)
		if strings.HasPrefix(p, "script-src ") {
			scriptSrc = p
			break
		}
	}
	if scriptSrc == "" {
		t.Fatalf("missing script-src directive in defaultCSP: %q", defaultCSP)
	}
	if strings.Contains(scriptSrc, "'unsafe-inline'") {
		t.Fatalf("script-src must not contain 'unsafe-inline': %q", scriptSrc)
	}

	rawHTML, err := os.ReadFile(filepath.Join("..", "..", "index.html"))
	if err != nil {
		t.Fatalf("read index.html: %v", err)
	}
	re := regexp.MustCompile(`(?s)<script>(.*?)</script>`)
	matches := re.FindAllSubmatch(rawHTML, -1)
	if len(matches) != 1 {
		t.Fatalf("expected exactly 1 inline <script> in index.html, found %d", len(matches))
	}
	sum := sha256.Sum256(matches[0][1])
	wantHash := "sha256-" + base64.StdEncoding.EncodeToString(sum[:])
	if themeBootScriptHash != wantHash {
		t.Fatalf("themeBootScriptHash mismatch:\ngot:  %s\nwant: %s", themeBootScriptHash, wantHash)
	}
	if !strings.Contains(scriptSrc, "'"+wantHash+"'") {
		t.Fatalf("script-src %q missing pinned hash %q", scriptSrc, wantHash)
	}

	// Verify the sandboxed srcdoc iframe height reporter hash is also pinned in
	// parent defaultCSP (browsers intersect parent CSP with srcdoc meta CSP).
	sanitizeRaw, err := os.ReadFile(filepath.Join("..", "..", "src", "client", "utils", "sanitize.ts"))
	if err != nil {
		t.Fatalf("read sanitize.ts: %v", err)
	}
	reporterRe := regexp.MustCompile(`export const HEIGHT_REPORTER_SCRIPT_SHA256 = '([^']+)'`)
	reporterMatch := reporterRe.FindSubmatch(sanitizeRaw)
	if reporterMatch == nil {
		t.Fatal("HEIGHT_REPORTER_SCRIPT_SHA256 not found in src/client/utils/sanitize.ts")
	}
	wantReporterHash := "sha256-" + string(reporterMatch[1])
	if iframeHeightReporterScriptHash != wantReporterHash {
		t.Fatalf("iframeHeightReporterScriptHash mismatch:\ngot:  %s\nwant: %s", iframeHeightReporterScriptHash, wantReporterHash)
	}
	if !strings.Contains(scriptSrc, "'"+wantReporterHash+"'") {
		t.Fatalf("script-src %q missing iframe height reporter hash %q", scriptSrc, wantReporterHash)
	}

	injected := string(injectBasePath(rawHTML, "/mail"))
	if !strings.Contains(injected, `<meta name="qm-base-path" content="/mail" />`) {
		t.Fatalf("expected injected qm-base-path meta tag, got: %s", injected)
	}
	if len(re.FindAllString(injected, -1)) != 1 {
		t.Fatalf("injectBasePath must not add inline <script> tags")
	}
}

func TestSessionDiscoveryDecoupledFromFirstCallerCancel(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"capabilities":    map[string]any{},
			"accounts":        map[string]any{},
			"primaryAccounts": map[string]string{},
			"username":        "user@example.com",
			"apiUrl":          "http://127.0.0.1:8080/jmap/api",
			"state":           "s1",
		})
	}))
	defer upstream.Close()

	p := newJmapProxy(testConfig(t, func(c *ServerConfig) {
		c.StalwartInternalURL = upstream.URL
	}))
	coalesced := make(chan struct{})
	p.onCoalesceWait = func() {
		close(coalesced)
	}

	ctx1, cancel1 := context.WithCancel(context.Background())
	errCh1 := make(chan error, 1)
	go func() {
		_, err := p.getUpstreamSession(ctx1, false)
		errCh1 <- err
	}()

	<-started

	type res2 struct {
		sess *upstreamSessionCache
		err  error
	}
	resCh2 := make(chan res2, 1)
	go func() {
		s, err := p.getUpstreamSession(context.Background(), false)
		resCh2 <- res2{s, err}
	}()

	// Deterministically wait until caller 2 has coalesced onto inFlight, then cancel caller 1
	<-coalesced
	cancel1()
	if err := <-errCh1; err == nil {
		t.Fatal("expected caller 1 to fail with context.Canceled")
	}

	close(release)
	r2 := <-resCh2
	if r2.err != nil || r2.sess == nil || r2.sess.raw.State != "s1" {
		t.Fatalf("expected caller 2 to succeed despite caller 1 cancel, got sess=%+v err=%v", r2.sess, r2.err)
	}
}
