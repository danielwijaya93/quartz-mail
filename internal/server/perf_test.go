package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"
)

type discardResponseWriter struct {
	header http.Header
	code   int
}

func (d *discardResponseWriter) Header() http.Header {
	return d.header
}

func (d *discardResponseWriter) WriteHeader(statusCode int) {
	d.code = statusCode
}

func (d *discardResponseWriter) Write(p []byte) (int, error) {
	return len(p), nil
}

func (d *discardResponseWriter) reset() {
	clear(d.header)
	d.code = http.StatusOK
}

func benchmarkAssetFS() fstest.MapFS {
	jsPayload := bytes.Repeat([]byte("export const x = 'quartz-mail-benchmark-bundle-segment';\n"), 6000) // ~342 KiB
	htmlPayload := []byte(`<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Quartz Mail</title></head><body><div id="root"></div><script type="module" src="./assets/index-abc12345.js"></script></body></html>`)
	return fstest.MapFS{
		"index.html":             {Data: htmlPayload},
		"assets/index-abc123.js": {Data: jsPayload},
	}
}

func BenchmarkServeEmbeddedJS(b *testing.B) {
	srv := NewWithAssets(ServerConfig{
		BasePath:      "/mail",
		ClientDistDir: "/nonexistent",
		StateDir:      b.TempDir(),
	}, benchmarkAssetFS())
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil)
	rw := &discardResponseWriter{header: make(http.Header, 12)}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rw.reset()
		srv.ServeHTTP(rw, req)
		if rw.code != http.StatusOK {
			b.Fatalf("expected 200, got %d", rw.code)
		}
	}
}

func BenchmarkServeEmbeddedJSNotModified(b *testing.B) {
	srv := NewWithAssets(ServerConfig{
		BasePath:      "/mail",
		ClientDistDir: "/nonexistent",
		StateDir:      b.TempDir(),
	}, benchmarkAssetFS())
	initRec := httptest.NewRecorder()
	srv.ServeHTTP(initRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil))
	etag := initRec.Header().Get("ETag")
	if etag == "" {
		b.Fatal("expected ETag header")
	}

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil)
	req.Header.Set("If-None-Match", etag)
	rw := &discardResponseWriter{header: make(http.Header, 12)}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rw.reset()
		srv.ServeHTTP(rw, req)
		if rw.code != http.StatusNotModified {
			b.Fatalf("expected 304, got %d", rw.code)
		}
	}
}

func BenchmarkServeEmbeddedIndexHTML(b *testing.B) {
	srv := NewWithAssets(ServerConfig{
		BasePath:      "/mail",
		ClientDistDir: "/nonexistent",
		StateDir:      b.TempDir(),
	}, benchmarkAssetFS())
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/", nil)
	rw := &discardResponseWriter{header: make(http.Header, 12)}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rw.reset()
		srv.ServeHTTP(rw, req)
		if rw.code != http.StatusOK {
			b.Fatalf("expected 200, got %d", rw.code)
		}
	}
}

func BenchmarkServeEmbeddedIndexHTMLNotModified(b *testing.B) {
	srv := NewWithAssets(ServerConfig{
		BasePath:      "/mail",
		ClientDistDir: "/nonexistent",
		StateDir:      b.TempDir(),
	}, benchmarkAssetFS())
	initRec := httptest.NewRecorder()
	srv.ServeHTTP(initRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/", nil))
	etag := initRec.Header().Get("ETag")
	if etag == "" {
		b.Fatal("expected ETag header")
	}

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/", nil)
	req.Header.Set("If-None-Match", etag)
	rw := &discardResponseWriter{header: make(http.Header, 12)}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rw.reset()
		srv.ServeHTTP(rw, req)
		if rw.code != http.StatusNotModified {
			b.Fatalf("expected 304, got %d", rw.code)
		}
	}
}

func TestJmapAPIStreamingAndMaxBytes(t *testing.T) {
	firstChunkSeen := make(chan struct{})
	var streamingActive atomic.Bool
	var gotContentLength atomic.Int64
	var upstreamHits atomic.Int32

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
				"state":           "s1",
			})
		case "/jmap/api":
			upstreamHits.Add(1)
			gotContentLength.Store(r.ContentLength)
			if streamingActive.Load() {
				buf := make([]byte, 16)
				if _, err := r.Body.Read(buf); err == nil {
					close(firstChunkSeen)
				}
			}
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"methodResponses":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	srv := New(testConfig(t, func(c *ServerConfig) {
		c.AllowedTailnetUsers = nil
		c.StalwartInternalURL = upstream.URL
	}))

	// 1. Declared Content-Length is forwarded directly.
	payload := `{"using":[],"methodCalls":[]}`
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.ContentLength = int64(len(payload))
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if got := gotContentLength.Load(); got != int64(len(payload)) {
		t.Fatalf("expected upstream Content-Length=%d, got %d", len(payload), got)
	}

	// 2. Empty body (Content-Length: 0) succeeds cleanly.
	emptyReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", http.NoBody)
	emptyReq.Header.Set("Content-Type", "application/json")
	emptyReq.ContentLength = 0
	emptyRec := httptest.NewRecorder()
	srv.ServeHTTP(emptyRec, emptyReq)
	if emptyRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for empty body, got %d: %s", emptyRec.Code, emptyRec.Body.String())
	}

	// 3. Body is streamed (upstream receives first chunk before writer closes).
	streamingActive.Store(true)
	pr, pw := io.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		streamReq := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", pr)
		streamReq.Header.Set("Content-Type", "application/json")
		streamReq.ContentLength = -1
		streamRec := httptest.NewRecorder()
		srv.ServeHTTP(streamRec, streamReq)
		if streamRec.Code != http.StatusOK {
			t.Errorf("expected 200 for streamed body, got %d: %s", streamRec.Code, streamRec.Body.String())
		}
	}()
	// Write more than net/http's 4 KiB bufio write buffer so the transport flushes mid-stream.
	if _, err := pw.Write(append([]byte(`{"pad":"`), bytes.Repeat([]byte("a"), 8192)...)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstChunkSeen:
	case <-time.After(2 * time.Second):
		_ = pw.Close()
		t.Fatal("upstream did not receive streamed chunk before request body closed")
	}
	if _, err := pw.Write([]byte(`"}`)); err != nil {
		t.Fatal(err)
	}
	_ = pw.Close()
	<-done
	streamingActive.Store(false)

	// 4. Declared Content-Length > MaxAPIRequestBytes fails fast with 413 without hitting upstream.
	hitsBefore := upstreamHits.Load()
	bigDecl := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", strings.NewReader("{}"))
	bigDecl.Header.Set("Content-Type", "application/json")
	bigDecl.ContentLength = MaxAPIRequestBytes + 1
	bigDeclRec := httptest.NewRecorder()
	srv.ServeHTTP(bigDeclRec, bigDecl)
	if bigDeclRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized Content-Length, got %d", bigDeclRec.Code)
	}
	if upstreamHits.Load() != hitsBefore {
		t.Fatal("declared oversized request must not reach upstream")
	}

	// 5. Streamed body exceeding MaxAPIRequestBytes returns 413 via MaxBytesError.
	oversized := bytes.NewReader(bytes.Repeat([]byte("x"), MaxAPIRequestBytes+1))
	bigStream := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", oversized)
	bigStream.Header.Set("Content-Type", "application/json")
	bigStream.ContentLength = -1
	bigStreamRec := httptest.NewRecorder()
	srv.ServeHTTP(bigStreamRec, bigStream)
	if bigStreamRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized streamed body, got %d: %s", bigStreamRec.Code, bigStreamRec.Body.String())
	}
}

func TestJmapAPI16WayConcurrentBurstReusesConnections(t *testing.T) {
	var newConns atomic.Int32
	var mu sync.Mutex
	gate := make(chan struct{})
	var arrived int

	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
			mu.Lock()
			ch := gate
			arrived++
			if arrived == 16 {
				close(ch)
			}
			mu.Unlock()
			select {
			case <-ch:
			case <-time.After(3 * time.Second):
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"methodResponses":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	upstream.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			newConns.Add(1)
		}
	}
	upstream.Start()
	defer upstream.Close()

	srv := New(testConfig(t, func(c *ServerConfig) {
		c.AllowedTailnetUsers = nil
		c.StalwartInternalURL = upstream.URL
	}))

	apiTransport := srv.proxy.client.Transport.(*http.Transport)
	if apiTransport.MaxIdleConns != 64 || apiTransport.MaxIdleConnsPerHost != 32 || apiTransport.IdleConnTimeout != 90*time.Second {
		t.Fatalf("unexpected api transport pool config: maxIdle=%d perHost=%d idleTimeout=%v",
			apiTransport.MaxIdleConns, apiTransport.MaxIdleConnsPerHost, apiTransport.IdleConnTimeout)
	}
	sseTransport := srv.proxy.sseClient.Transport.(*http.Transport)
	if sseTransport.MaxIdleConns != 64 || sseTransport.MaxIdleConnsPerHost != 32 || sseTransport.IdleConnTimeout != 90*time.Second {
		t.Fatalf("unexpected sse transport pool config: maxIdle=%d perHost=%d idleTimeout=%v",
			sseTransport.MaxIdleConns, sseTransport.MaxIdleConnsPerHost, sseTransport.IdleConnTimeout)
	}

	// Warm session cache on a single connection first.
	warmReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/bootstrap", nil)
	warmRec := httptest.NewRecorder()
	srv.ServeHTTP(warmRec, warmReq)
	if warmRec.Code != http.StatusOK {
		t.Fatalf("bootstrap failed: %d", warmRec.Code)
	}

	// Burst 1: 16 simultaneous in-flight JMAP calls open 16 upstream connections (kept idle afterward).
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", strings.NewReader(`{}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("burst 1 expected 200, got %d", rec.Code)
			}
		}()
	}
	wg.Wait()
	afterBurst1 := newConns.Load()
	if afterBurst1 < 16 {
		t.Fatalf("expected burst 1 to hold 16 concurrent upstream connections, got %d", afterBurst1)
	}

	// Burst 2: all 16 idle connections must be reused with zero new TCP connections.
	mu.Lock()
	gate = make(chan struct{})
	arrived = 0
	mu.Unlock()
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/mail/api/jmap/api", strings.NewReader(`{}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Errorf("burst 2 expected 200, got %d", rec.Code)
			}
		}()
	}
	wg.Wait()
	afterBurst2 := newConns.Load()

	if afterBurst2 != afterBurst1 {
		t.Fatalf("expected 16-way burst 2 to reuse keep-alive connections (conns before=%d after=%d)", afterBurst1, afterBurst2)
	}
}

func TestNon2xxResponsesDrainForKeepAlive(t *testing.T) {
	var newConns atomic.Int32
	var discCount atomic.Int32
	errBody := strings.Repeat("e", 512)

	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/jmap":
			if discCount.Add(1) == 1 {
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = io.WriteString(w, errBody)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"capabilities":    map[string]any{},
				"accounts":        map[string]any{},
				"primaryAccounts": map[string]string{},
				"username":        "user@example.com",
				"apiUrl":          "http://127.0.0.1:8080/jmap/api",
				"downloadUrl":     "http://127.0.0.1:8080/jmap/download/{accountId}/{blobId}/{name}?type={type}",
				"eventSourceUrl":  "http://127.0.0.1:8080/jmap/events{?types,closeafter,ping}",
				"state":           "s1",
			})
		case "/jmap/download/acc1/missing/file.txt":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, errBody)
		case "/jmap/events":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, errBody)
		default:
			http.NotFound(w, r)
		}
	}))
	upstream.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			newConns.Add(1)
		}
	}
	upstream.Start()
	defer upstream.Close()

	srv := New(testConfig(t, func(c *ServerConfig) {
		c.AllowedTailnetUsers = nil
		c.StalwartInternalURL = upstream.URL
	}))

	// 1. Session discovery 503 drains body so next discovery reuses the same connection.
	rec1 := httptest.NewRecorder()
	srv.ServeHTTP(rec1, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/bootstrap", nil))
	if rec1.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from discovery 503, got %d", rec1.Code)
	}
	connsAfterDiscErr := newConns.Load()

	rec2 := httptest.NewRecorder()
	srv.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/bootstrap", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("expected 200 on second bootstrap, got %d", rec2.Code)
	}
	if got := newConns.Load(); got != connsAfterDiscErr {
		t.Fatalf("expected session discovery keep-alive reuse after 503 (before=%d after=%d)", connsAfterDiscErr, got)
	}

	// 2. Download 404 drains body so subsequent download reuses the same connection.
	dlRec1 := httptest.NewRecorder()
	srv.ServeHTTP(dlRec1, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/download/acc1/missing/file.txt", nil))
	if dlRec1.Code != http.StatusNotFound {
		t.Fatalf("expected 404 from download, got %d", dlRec1.Code)
	}
	dlRec2 := httptest.NewRecorder()
	srv.ServeHTTP(dlRec2, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/download/acc1/missing/file.txt", nil))
	if dlRec2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 from second download, got %d", dlRec2.Code)
	}
	if got := newConns.Load(); got != connsAfterDiscErr {
		t.Fatalf("expected download keep-alive reuse after 404 (before=%d after=%d)", connsAfterDiscErr, got)
	}

	// 3. Events 502 drains body so subsequent SSE attempt reuses its connection.
	evRec1 := httptest.NewRecorder()
	srv.ServeHTTP(evRec1, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/events", nil))
	if evRec1.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from events, got %d", evRec1.Code)
	}
	connsAfterEv1 := newConns.Load()
	evRec2 := httptest.NewRecorder()
	srv.ServeHTTP(evRec2, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/api/jmap/events", nil))
	if evRec2.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from second events, got %d", evRec2.Code)
	}
	if got := newConns.Load(); got != connsAfterEv1 {
		t.Fatalf("expected events keep-alive reuse after 502 (before=%d after=%d)", connsAfterEv1, got)
	}
}

func TestPrecomputedAssetsAndIfNoneMatch(t *testing.T) {
	srv := NewWithAssets(testConfig(t), benchmarkAssetFS())

	// Fetch JS asset to capture ETag and verify Content-Type/Content-Length.
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	etag := rec.Header().Get("ETag")
	if etag == "" || rec.Header().Get("Content-Length") == "" || !strings.Contains(rec.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("unexpected headers: %v", rec.Header())
	}

	// Strong, weak, wildcard, and list If-None-Match all return 304 with empty body.
	for _, inm := range []string{etag, "W/" + etag, "*", `"other", W/` + etag + `, "end"`} {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil)
		req.Header.Set("If-None-Match", inm)
		r := httptest.NewRecorder()
		srv.ServeHTTP(r, req)
		if r.Code != http.StatusNotModified || r.Body.Len() != 0 {
			t.Fatalf("If-None-Match=%q expected 304 empty, got %d len=%d", inm, r.Code, r.Body.Len())
		}
		if r.Header().Get("ETag") != etag {
			t.Fatalf("If-None-Match=%q missing ETag on 304", inm)
		}
	}

	// Non-matching ETag returns 200.
	missReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil)
	missReq.Header.Set("If-None-Match", `"deadbeef00000000"`)
	missRec := httptest.NewRecorder()
	srv.ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for non-matching ETag, got %d", missRec.Code)
	}

	// Range request falls back to ServeContent cleanly.
	rangeReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/assets/index-abc123.js", nil)
	rangeReq.Header.Set("Range", "bytes=0-9")
	rangeRec := httptest.NewRecorder()
	srv.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Body.String() != "export con" {
		t.Fatalf("expected 206 'export con', got %d %q", rangeRec.Code, rangeRec.Body.String())
	}

	// Index HTML has base path injected once at startup.
	idxRec := httptest.NewRecorder()
	srv.ServeHTTP(idxRec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1/mail/", nil))
	if idxRec.Code != http.StatusOK || !strings.Contains(idxRec.Body.String(), `<base href="/mail/" />`) {
		t.Fatalf("expected injected base href in index.html, got %d %s", idxRec.Code, idxRec.Body.String())
	}

	// Zero allocations in etagMatches.
	listHeader := `"other", W/` + etag + `, "end"`
	allocs := testing.AllocsPerRun(1000, func() {
		if !etagMatches(listHeader, etag) {
			t.Fatal("expected match")
		}
	})
	if allocs != 0 {
		t.Fatalf("expected 0 allocs in etagMatches, got %v", allocs)
	}
}
