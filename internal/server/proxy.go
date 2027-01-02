package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	MaxRedirects         = 5
	MaxAPIRequestBytes   = 10 * 1024 * 1024
	DefaultMaxUploadSize = 50 * 1024 * 1024
	SessionCacheTTL      = 5 * time.Minute
	maxIdleConns         = 64
	maxIdleConnsPerHost  = 32
	idleConnTimeout      = 90 * time.Second
	maxDrainBytes        = 4096
)

var (
	safeIDRe          = regexp.MustCompile(`^[A-Za-z0-9._:@-]+$`)
	rfc6570QueryRe    = regexp.MustCompile(`\{\?([^}]+)\}`)
	rfc6570SimpleRe   = regexp.MustCompile(`\{([^}]+)\}`)
	errUploadTooLarge = errors.New("upload exceeds max size")
)

type JmapSession struct {
	Capabilities    map[string]any    `json:"capabilities"`
	Accounts        map[string]any    `json:"accounts"`
	PrimaryAccounts map[string]string `json:"primaryAccounts"`
	Username        string            `json:"username"`
	APIURL          string            `json:"apiUrl"`
	DownloadURL     string            `json:"downloadUrl"`
	UploadURL       string            `json:"uploadUrl"`
	EventSourceURL  string            `json:"eventSourceUrl"`
	State           string            `json:"state"`
}

type BootstrapResponse struct {
	Config  ClientConfig `json:"config"`
	Session JmapSession  `json:"session"`
}

type upstreamSessionCache struct {
	raw            JmapSession
	fetchedAt      time.Time
	apiURLInternal string
}

type sessionCall struct {
	done    chan struct{}
	session *upstreamSessionCache
	err     error
}

type jmapProxy struct {
	cfg        ServerConfig
	authHeader string
	client     *http.Client
	sseClient  *http.Client

	mu             sync.Mutex
	cache          *upstreamSessionCache
	inFlight       *sessionCall
	onCoalesceWait func()
}

func newJmapProxy(cfg ServerConfig) *jmapProxy {
	noRedirect := func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	}
	apiTransport := http.DefaultTransport.(*http.Transport).Clone()
	apiTransport.MaxIdleConns = maxIdleConns
	apiTransport.MaxIdleConnsPerHost = maxIdleConnsPerHost
	apiTransport.IdleConnTimeout = idleConnTimeout
	apiTransport.ResponseHeaderTimeout = 30 * time.Second

	sseTransport := http.DefaultTransport.(*http.Transport).Clone()
	sseTransport.MaxIdleConns = maxIdleConns
	sseTransport.MaxIdleConnsPerHost = maxIdleConnsPerHost
	sseTransport.IdleConnTimeout = idleConnTimeout
	sseTransport.ResponseHeaderTimeout = 0

	return &jmapProxy{
		cfg:        cfg,
		authHeader: buildBasicAuthHeader(cfg.JmapUsername, cfg.JmapPassword),
		client: &http.Client{
			Transport:     apiTransport,
			CheckRedirect: noRedirect,
		},
		sseClient: &http.Client{
			Transport:     sseTransport,
			Timeout:       0,
			CheckRedirect: noRedirect,
		},
	}
}

func encodeURIComponent(s string) string {
	// url.QueryEscape encodes spaces as '+' and leaves some RFC 3986 chars alone;
	// replace '+' with '%20' to match JS encodeURIComponent for path/query segments.
	return strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
}

func IsValidPathToken(token string) bool {
	if token == "" || len(token) > 256 {
		return false
	}
	if token == "." || token == ".." || strings.Contains(token, "..") {
		return false
	}
	return safeIDRe.MatchString(token)
}

func RewriteUpstreamToInternal(urlStr, internalBase string) string {
	internal, err := url.Parse(internalBase)
	if err != nil {
		if strings.HasPrefix(urlStr, "/") {
			return internalBase + urlStr
		}
		return internalBase + "/" + urlStr
	}
	ref, err := url.Parse(urlStr)
	if err != nil {
		if strings.HasPrefix(urlStr, "/") {
			return internalBase + urlStr
		}
		return internalBase + "/" + urlStr
	}
	resolved := internal.ResolveReference(ref)
	resolved.Scheme = internal.Scheme
	resolved.Host = internal.Host
	return resolved.String()
}

func ExpandURLTemplate(tmpl string, params map[string]string) string {
	out := rfc6570QueryRe.ReplaceAllStringFunc(tmpl, func(match string) string {
		inner := match[2 : len(match)-1]
		var parts []string
		for _, name := range strings.Split(inner, ",") {
			key := strings.TrimSpace(name)
			if val, ok := params[key]; ok && val != "" {
				parts = append(parts, encodeURIComponent(key)+"="+encodeURIComponent(val))
			}
		}
		if len(parts) == 0 {
			return ""
		}
		return "?" + strings.Join(parts, "&")
	})

	out = rfc6570SimpleRe.ReplaceAllStringFunc(out, func(match string) string {
		key := strings.TrimSpace(match[1 : len(match)-1])
		if val, ok := params[key]; ok {
			return encodeURIComponent(val)
		}
		return ""
	})
	return out
}

func RewriteSessionForClient(session JmapSession, basePath string) JmapSession {
	prefix := basePath + "/api/jmap"
	session.APIURL = prefix + "/api"
	session.UploadURL = prefix + "/upload/{accountId}"
	session.DownloadURL = prefix + "/download/{accountId}/{blobId}/{name}?type={type}"
	session.EventSourceURL = prefix + "/events{?types,closeafter,ping}"
	return session
}

func sanitizeFilename(filename string) string {
	replacer := strings.NewReplacer(
		`"`, "_",
		`\`, "_",
		"\r", "_",
		"\n", "_",
	)
	safe := replacer.Replace(filename)
	if utf8.RuneCountInString(safe) > 200 {
		runes := []rune(safe)
		safe = string(runes[:200])
	}
	if safe == "" {
		return "attachment"
	}
	return safe
}

func GetSafeContentDisposition(mimeType, filename string, forceDownload bool) string {
	normalized := NormalizeMIMEType(mimeType)
	safeName := sanitizeFilename(filename)
	encoded := encodeURIComponent(safeName)
	mode := "attachment"
	if !forceDownload {
		if _, ok := InlineMIMEAllowlist[normalized]; ok {
			mode = "inline"
		}
	}
	return fmt.Sprintf(`%s; filename="%s"; filename*=UTF-8''%s`, mode, safeName, encoded)
}

func drainBody(r io.Reader) {
	if r != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(r, maxDrainBytes))
	}
}

type limitedUploadReader struct {
	rc       io.ReadCloser
	maxBytes int64
	read     int64
	exceeded bool
	mu       sync.Mutex
}

func (l *limitedUploadReader) Read(p []byte) (int, error) {
	n, err := l.rc.Read(p)
	if n > 0 {
		l.mu.Lock()
		l.read += int64(n)
		over := l.read > l.maxBytes
		if over {
			l.exceeded = true
		}
		l.mu.Unlock()
		if over {
			_ = l.rc.Close()
			return 0, fmt.Errorf("%w (%d bytes)", errUploadTooLarge, l.maxBytes)
		}
	}
	return n, err
}

func (l *limitedUploadReader) Close() error {
	return l.rc.Close()
}

func (l *limitedUploadReader) wasExceeded() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.exceeded
}

func (p *jmapProxy) invalidateSessionOnError(status int) {
	if status == http.StatusUnauthorized || status >= 500 {
		p.mu.Lock()
		p.cache = nil
		p.mu.Unlock()
	}
}

// fetchWithManualRedirects executes an HTTP request following up to MaxRedirects
// redirects while rewriting every Location target onto internalBase.
func fetchWithManualRedirects(
	ctx context.Context,
	client *http.Client,
	method string,
	urlStr string,
	internalBase string,
	headers http.Header,
) (*http.Response, error) {
	currentURL := RewriteUpstreamToInternal(urlStr, internalBase)
	for i := 0; i <= MaxRedirects; i++ {
		req, err := http.NewRequestWithContext(ctx, method, currentURL, nil)
		if err != nil {
			return nil, err
		}
		if headers != nil {
			req.Header = headers.Clone()
		}
		res, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		if res.StatusCode >= 300 && res.StatusCode < 400 {
			loc := res.Header.Get("Location")
			if loc == "" {
				return res, nil
			}
			drainBody(res.Body)
			_ = res.Body.Close()

			base, parseErr := url.Parse(currentURL)
			if parseErr != nil {
				return nil, parseErr
			}
			ref, refErr := url.Parse(loc)
			if refErr != nil {
				return nil, refErr
			}
			currentURL = RewriteUpstreamToInternal(base.ResolveReference(ref).String(), internalBase)
			continue
		}
		return res, nil
	}
	return nil, errors.New("Too many redirects from upstream JMAP server")
}

func (p *jmapProxy) getUpstreamSession(ctx context.Context, forceRefresh bool) (*upstreamSessionCache, error) {
	p.mu.Lock()
	if !forceRefresh && p.cache != nil && time.Since(p.cache.fetchedAt) < SessionCacheTTL {
		c := p.cache
		p.mu.Unlock()
		return c, nil
	}
	if !forceRefresh && p.inFlight != nil {
		call := p.inFlight
		hook := p.onCoalesceWait
		p.mu.Unlock()
		if hook != nil {
			hook()
		}
		select {
		case <-call.done:
			return call.session, call.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	call := &sessionCall{done: make(chan struct{})}
	p.inFlight = call
	p.mu.Unlock()

	go func() {
		discCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		headers := http.Header{
			"Authorization": {p.authHeader},
			"Accept":        {"application/json"},
		}
		res, err := fetchWithManualRedirects(discCtx, p.client, http.MethodGet, p.cfg.StalwartInternalURL+"/.well-known/jmap", p.cfg.StalwartInternalURL, headers)
		if err == nil {
			defer func() {
				drainBody(res.Body)
				_ = res.Body.Close()
			}()
			if res.StatusCode < 200 || res.StatusCode >= 300 {
				p.invalidateSessionOnError(res.StatusCode)
				snippet, _ := io.ReadAll(io.LimitReader(res.Body, 200))
				err = fmt.Errorf("JMAP session discovery failed (%d): %s", res.StatusCode, string(snippet))
			} else {
				var session JmapSession
				if decErr := json.NewDecoder(res.Body).Decode(&session); decErr != nil {
					err = fmt.Errorf("invalid JMAP session JSON: %w", decErr)
				} else {
					call.session = &upstreamSessionCache{
						raw:            session,
						fetchedAt:      time.Now(),
						apiURLInternal: RewriteUpstreamToInternal(session.APIURL, p.cfg.StalwartInternalURL),
					}
				}
			}
		}
		call.err = err

		p.mu.Lock()
		if err == nil && call.session != nil {
			p.cache = call.session
		}
		if p.inFlight == call {
			p.inFlight = nil
		}
		close(call.done)
		p.mu.Unlock()
	}()

	select {
	case <-call.done:
		return call.session, call.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func maxSizeUploadFromSession(session JmapSession) int64 {
	if session.Capabilities != nil {
		if core, ok := session.Capabilities["urn:ietf:params:jmap:core"].(map[string]any); ok {
			if maxVal, ok := core["maxSizeUpload"].(float64); ok && maxVal > 0 {
				return int64(maxVal)
			}
		}
	}
	return DefaultMaxUploadSize
}

func (p *jmapProxy) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	session, err := p.getUpstreamSession(r.Context(), false)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	payload := BootstrapResponse{
		Config: ClientConfig{
			AccountEmail:  p.cfg.JmapUsername,
			DefaultDomain: p.cfg.DefaultDomain,
			BasePath:      p.cfg.BasePath,
			Aliases:       p.cfg.Aliases,
		},
		Session: RewriteSessionForClient(session.raw, p.cfg.BasePath),
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(payload)
}

func (p *jmapProxy) handleJmapAPI(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > MaxAPIRequestBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds max size (%d bytes)", MaxAPIRequestBytes))
		return
	}

	session, err := p.getUpstreamSession(r.Context(), false)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	var body io.Reader = http.NoBody
	if r.Body != nil && r.ContentLength != 0 {
		body = http.MaxBytesReader(w, r.Body, MaxAPIRequestBytes)
	}

	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, session.apiURLInternal, body)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	req.ContentLength = r.ContentLength
	req.Header.Set("Authorization", p.authHeader)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	res, err := p.client.Do(req)
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("request body exceeds max size (%d bytes)", maxBytesErr.Limit))
			return
		}
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer res.Body.Close()

	p.invalidateSessionOnError(res.StatusCode)
	ct := res.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/json"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, res.Body)
}

func (p *jmapProxy) handleJmapUpload(w http.ResponseWriter, r *http.Request) {
	accountID := r.PathValue("accountId")
	if !IsValidPathToken(accountID) {
		writeJSONError(w, http.StatusBadRequest, "Invalid accountId")
		return
	}

	session, err := p.getUpstreamSession(r.Context(), false)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	maxSizeUpload := maxSizeUploadFromSession(session.raw)
	if r.ContentLength > maxSizeUpload {
		writeJSONError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("Attachment exceeds max upload size (%d bytes)", maxSizeUpload))
		return
	}

	expanded := ExpandURLTemplate(session.raw.UploadURL, map[string]string{
		"accountId": accountID,
	})
	upstreamURL := RewriteUpstreamToInternal(expanded, p.cfg.StalwartInternalURL)

	var bodyReader io.Reader
	var limited *limitedUploadReader
	if r.Body != nil {
		limited = &limitedUploadReader{
			rc:       r.Body,
			maxBytes: maxSizeUpload,
		}
		bodyReader = limited
	}

	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, upstreamURL, bodyReader)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	req.Header.Set("Authorization", p.authHeader)
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}
	req.Header.Set("Content-Type", ct)
	if r.ContentLength > 0 {
		req.ContentLength = r.ContentLength
		req.Header.Set("Content-Length", strconv.FormatInt(r.ContentLength, 10))
	}

	res, err := p.client.Do(req)
	if err != nil {
		if (limited != nil && limited.wasExceeded()) || errors.Is(err, errUploadTooLarge) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("Upload exceeds max size (%d bytes)", maxSizeUpload))
			return
		}
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer res.Body.Close()

	p.invalidateSessionOnError(res.StatusCode)
	respCT := res.Header.Get("Content-Type")
	if respCT == "" {
		respCT = "application/json"
	}
	w.Header().Set("Content-Type", respCT)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, res.Body)
}

func (p *jmapProxy) handleJmapDownload(w http.ResponseWriter, r *http.Request) {
	accountID := r.PathValue("accountId")
	blobID := r.PathValue("blobId")
	name := r.PathValue("name")
	if !IsValidPathToken(accountID) || !IsValidPathToken(blobID) {
		writeJSONError(w, http.StatusBadRequest, "Invalid download parameters")
		return
	}

	session, err := p.getUpstreamSession(r.Context(), false)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	q := r.URL.Query()
	requestedType := q.Get("type")
	if requestedType == "" {
		requestedType = "application/octet-stream"
	}
	forceDownload := q.Get("download") == "1"

	expanded := ExpandURLTemplate(session.raw.DownloadURL, map[string]string{
		"accountId": accountID,
		"blobId":    blobID,
		"name":      name,
		"type":      requestedType,
	})
	headers := http.Header{
		"Authorization": {p.authHeader},
	}
	res, err := fetchWithManualRedirects(r.Context(), p.client, http.MethodGet, expanded, p.cfg.StalwartInternalURL, headers)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer res.Body.Close()

	if res.StatusCode < 200 || res.StatusCode >= 300 {
		drainBody(res.Body)
		p.invalidateSessionOnError(res.StatusCode)
		writeJSONError(w, res.StatusCode, fmt.Sprintf("Download failed (%d)", res.StatusCode))
		return
	}

	contentType := res.Header.Get("Content-Type")
	if contentType == "" {
		contentType = requestedType
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", GetSafeContentDisposition(contentType, name, forceDownload))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	w.Header().Set("Cache-Control", "private, max-age=300")
	if cl := res.Header.Get("Content-Length"); cl != "" {
		w.Header().Set("Content-Length", cl)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, res.Body)
}

func (p *jmapProxy) handleJmapEvents(w http.ResponseWriter, r *http.Request) {
	session, err := p.getUpstreamSession(r.Context(), false)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	q := r.URL.Query()
	types := q.Get("types")
	if types == "" {
		types = "Email,Mailbox,Thread"
	}
	closeafter := q.Get("closeafter")
	if closeafter == "" {
		closeafter = "no"
	}
	ping := q.Get("ping")
	if ping == "" {
		ping = "30"
	}

	expanded := ExpandURLTemplate(session.raw.EventSourceURL, map[string]string{
		"types":      types,
		"closeafter": closeafter,
		"ping":       ping,
	})
	upstreamURL := RewriteUpstreamToInternal(expanded, p.cfg.StalwartInternalURL)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, upstreamURL, nil)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	req.Header.Set("Authorization", p.authHeader)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")

	res, err := p.sseClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			w.WriteHeader(499)
			return
		}
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer res.Body.Close()

	if res.StatusCode < 200 || res.StatusCode >= 300 {
		drainBody(res.Body)
		p.invalidateSessionOnError(res.StatusCode)
		writeJSONError(w, http.StatusBadGateway, fmt.Sprintf("SSE upstream error (%d)", res.StatusCode))
		return
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSONError(w, http.StatusInternalServerError, "Streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	// Flush an immediate SSE comment so EventSource.onopen fires right away instead of waiting for ping=30.
	_, _ = io.WriteString(w, ": connected\n\n")
	flusher.Flush()

	buf := make([]byte, 4*1024)
	for {
		n, readErr := res.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				cancel()
				return
			}
			flusher.Flush()
		}
		if readErr != nil {
			return
		}
	}
}
