package server

import (
	"bytes"
	"container/list"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

var allowedWorkflowKeywords = []string{
	"qz-running",
	"qz-needs-approval",
	"qz-done",
	"qz-error",
}

func isValidWorkflowKeyword(kw string) bool {
	for _, k := range allowedWorkflowKeywords {
		if kw == k {
			return true
		}
	}
	return false
}

// StatusUpdateRequest is accepted by POST /v1/status on the scoped Unix socket.
type StatusUpdateRequest struct {
	RFCMessageID string `json:"rfc_message_id"`
	Status       string `json:"status"`
}

// ProgressStepPayload is a single step in a live progress draft.
type ProgressStepPayload struct {
	State string `json:"state"` // done | active | pending | error
	Text  string `json:"text"`
}

// ProgressApprovalPayload represents a pending quartz sudo biometric approval.
type ProgressApprovalPayload struct {
	URL       string `json:"url"`
	Binary    string `json:"binary,omitempty"`
	Reason    string `json:"reason,omitempty"`
	ExpiresAt string `json:"expires_at,omitempty"`
}

// ProgressDraftRequest is accepted by POST /v1/progress and DELETE /v1/progress.
type ProgressDraftRequest struct {
	RFCMessageID string                   `json:"rfc_message_id"`
	AgentName    string                   `json:"agent_name,omitempty"`
	AgentEmail   string                   `json:"agent_email,omitempty"`
	StatusLine   string                   `json:"status_line,omitempty"`
	Status       string                   `json:"status,omitempty"`
	Steps        []ProgressStepPayload    `json:"steps,omitempty"`
	Approval     *ProgressApprovalPayload `json:"approval,omitempty"`
}

type statusJmapSession struct {
	APIURL    string
	AccountID string
	DraftsID  string
	FetchedAt time.Time
}

type cachedThreadMeta struct {
	TargetEmailID string
	ThreadID      string
	Subject       string
	RFCMessageID  string
	References    []string
	CachedAt      time.Time
}

const maxThreadCacheEntries = 256

type threadCacheEntry struct {
	key  string
	meta cachedThreadMeta
}

type keyedMutexEntry struct {
	mu   sync.Mutex
	refs int
}

type sessionFlight struct {
	done chan struct{}
	sess *statusJmapSession
	err  error
}

// StatusSocketServer exposes a strictly-scoped local Unix socket allowing trusted
// local agents (e.g. quartz-go) to set qz-* keywords and manage $draft+qz-progress
// drafts on matching threads without ever granting access to mailbox credentials
// or reading/sending/deleting real emails.
type StatusSocketServer struct {
	cfg        ServerConfig
	httpClient *http.Client
	authHeader string
	webPush    *WebPushManager

	msgMuLock sync.Mutex
	msgMus    map[string]*keyedMutexEntry

	mu            sync.Mutex
	session       *statusJmapSession
	sessionFlight *sessionFlight
	threadCache   map[string]*list.Element
	threadLRU     *list.List
}

func NewStatusSocketServer(cfg ServerConfig) *StatusSocketServer {
	return NewStatusSocketServerWithPush(cfg, nil)
}

func NewStatusSocketServerWithPush(cfg ServerConfig, webPush *WebPushManager) *StatusSocketServer {
	token := base64.StdEncoding.EncodeToString([]byte(cfg.JmapUsername + ":" + cfg.JmapPassword))
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 32
	transport.MaxIdleConnsPerHost = 16
	transport.IdleConnTimeout = 90 * time.Second
	return &StatusSocketServer{
		cfg: cfg,
		httpClient: &http.Client{
			Timeout:   15 * time.Second,
			Transport: transport,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		authHeader:  "Basic " + token,
		webPush:     webPush,
		msgMus:      make(map[string]*keyedMutexEntry),
		threadCache: make(map[string]*list.Element),
		threadLRU:   list.New(),
	}
}

func (s *StatusSocketServer) lockMessage(rfcMsgID string) func() {
	key := strings.ToLower(stripAngleBrackets(rfcMsgID))
	s.msgMuLock.Lock()
	entry, ok := s.msgMus[key]
	if !ok {
		entry = &keyedMutexEntry{}
		s.msgMus[key] = entry
	}
	entry.refs++
	s.msgMuLock.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		s.msgMuLock.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(s.msgMus, key)
		}
		s.msgMuLock.Unlock()
	}
}

func (s *StatusSocketServer) getCachedThread(cleanID string) (cachedThreadMeta, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	elem, ok := s.threadCache[cleanID]
	if !ok {
		return cachedThreadMeta{}, false
	}
	entry := elem.Value.(*threadCacheEntry)
	if time.Since(entry.meta.CachedAt) >= 10*time.Minute {
		s.threadLRU.Remove(elem)
		delete(s.threadCache, cleanID)
		return cachedThreadMeta{}, false
	}
	s.threadLRU.MoveToFront(elem)
	return entry.meta, true
}

func (s *StatusSocketServer) putCachedThread(cleanID string, meta cachedThreadMeta) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if elem, ok := s.threadCache[cleanID]; ok {
		entry := elem.Value.(*threadCacheEntry)
		entry.meta = meta
		s.threadLRU.MoveToFront(elem)
		return
	}
	for s.threadLRU.Len() >= maxThreadCacheEntries {
		oldest := s.threadLRU.Back()
		if oldest == nil {
			break
		}
		s.threadLRU.Remove(oldest)
		delete(s.threadCache, oldest.Value.(*threadCacheEntry).key)
	}
	elem := s.threadLRU.PushFront(&threadCacheEntry{
		key:  cleanID,
		meta: meta,
	})
	s.threadCache[cleanID] = elem
}

func writeStatusJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *StatusSocketServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/health", func(w http.ResponseWriter, _ *http.Request) {
		writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("POST /v1/status", s.handleSetStatus)
	mux.HandleFunc("POST /v1/progress", s.handleUpsertProgress)
	mux.HandleFunc("DELETE /v1/progress", s.handleDeleteProgress)
	return mux
}

// RemoteHTTPHandler returns an http.Handler mounted under prefix (e.g. "/mail/api/agent")
// protected by constant-time Bearer token authentication for remote trusted agents.
func (s *StatusSocketServer) RemoteHTTPHandler(prefix, token string) http.Handler {
	cleanPrefix := strings.TrimRight(prefix, "/")
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+cleanPrefix+"/health", func(w http.ResponseWriter, _ *http.Request) {
		writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true})
	})
	mux.HandleFunc("POST "+cleanPrefix+"/status", s.handleSetStatus)
	mux.HandleFunc("POST "+cleanPrefix+"/progress", s.handleUpsertProgress)
	mux.HandleFunc("DELETE "+cleanPrefix+"/progress", s.handleDeleteProgress)

	expected := []byte(strings.TrimSpace(token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		const bearer = "Bearer "
		if len(expected) == 0 || !strings.HasPrefix(auth, bearer) {
			writeStatusJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		provided := []byte(strings.TrimSpace(auth[len(bearer):]))
		if subtle.ConstantTimeCompare(provided, expected) != 1 {
			writeStatusJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

type peerCheckedListener struct {
	net.Listener
	allowedUID int
}

func (l *peerCheckedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if err := checkPeerUID(conn, l.allowedUID); err != nil {
			_ = conn.Close()
			continue
		}
		return conn, nil
	}
}

func checkPeerUIDUnsupported(goos string, allowedUID int) error {
	if allowedUID >= 0 {
		return fmt.Errorf("status socket peer UID verification is not supported on %s", goos)
	}
	return nil
}

// StartStatusSocket binds the Unix domain socket and serves until ctx is canceled.
func StartStatusSocket(ctx context.Context, cfg ServerConfig, webPush *WebPushManager) error {
	return StartStatusSocketWithServer(ctx, cfg, NewStatusSocketServerWithPush(cfg, webPush))
}

// StartStatusSocketWithServer binds the Unix domain socket using an existing StatusSocketServer.
func StartStatusSocketWithServer(ctx context.Context, cfg ServerConfig, statusSrv *StatusSocketServer) error {
	sockPath := strings.TrimSpace(cfg.StatusSocketPath)
	if sockPath == "" {
		return nil
	}
	if !statusSocketHasPeerAuth && cfg.StatusSocketAllowedUID >= 0 {
		return checkPeerUIDUnsupported(runtime.GOOS, cfg.StatusSocketAllowedUID)
	}
	if statusSrv == nil {
		statusSrv = NewStatusSocketServer(cfg)
	}
	dirMode := os.FileMode(0o700)
	sockMode := os.FileMode(0o600)
	if statusSocketHasPeerAuth && cfg.StatusSocketAllowedUID >= 0 {
		// Allow local non-root peers to connect; SO_PEERCRED enforces the exact UID.
		dirMode = 0o755
		sockMode = 0o666
	}
	if err := os.MkdirAll(filepath.Dir(sockPath), dirMode); err != nil {
		return fmt.Errorf("create status socket dir: %w", err)
	}
	_ = os.Remove(sockPath)

	rawLn, err := net.Listen("unix", sockPath)
	if err != nil {
		return fmt.Errorf("listen status socket %s: %w", sockPath, err)
	}
	if err := os.Chmod(sockPath, sockMode); err != nil {
		_ = rawLn.Close()
		return fmt.Errorf("chmod status socket: %w", err)
	}

	ln := &peerCheckedListener{
		Listener:   rawLn,
		allowedUID: cfg.StatusSocketAllowedUID,
	}
	srv := &http.Server{
		Handler:           statusSrv.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
		WriteTimeout:      20 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		_ = os.Remove(sockPath)
	}()

	err = srv.Serve(ln)
	if err != nil && err != http.ErrServerClosed {
		return err
	}
	return nil
}

func (s *StatusSocketServer) handleSetStatus(w http.ResponseWriter, r *http.Request) {
	var req StatusUpdateRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	msgID := strings.TrimSpace(req.RFCMessageID)
	status := strings.TrimSpace(req.Status)
	if msgID == "" {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "rfc_message_id is required"})
		return
	}
	if status != "" && !isValidWorkflowKeyword(status) {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "unsupported workflow status"})
		return
	}

	if err := s.setThreadStatus(r.Context(), msgID, status); err != nil {
		log.Printf("status-socket: POST /v1/status msg=%s status=%q failed: %v", msgID, status, err)
		code := http.StatusBadGateway
		if strings.Contains(err.Error(), "not found") {
			code = http.StatusNotFound
		}
		writeStatusJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *StatusSocketServer) handleUpsertProgress(w http.ResponseWriter, r *http.Request) {
	var req ProgressDraftRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 256*1024)).Decode(&req); err != nil {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	req.RFCMessageID = strings.TrimSpace(req.RFCMessageID)
	req.Status = strings.TrimSpace(req.Status)
	if req.RFCMessageID == "" {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "rfc_message_id is required"})
		return
	}
	if req.Status != "" && !isValidWorkflowKeyword(req.Status) {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "unsupported workflow status"})
		return
	}

	if err := s.upsertProgressDraft(r.Context(), req); err != nil {
		log.Printf("status-socket: POST /v1/progress msg=%s status=%q failed: %v", req.RFCMessageID, req.Status, err)
		code := http.StatusBadGateway
		if strings.Contains(err.Error(), "not found") {
			code = http.StatusNotFound
		}
		writeStatusJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *StatusSocketServer) handleDeleteProgress(w http.ResponseWriter, r *http.Request) {
	var req ProgressDraftRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
		return
	}
	msgID := strings.TrimSpace(req.RFCMessageID)
	if msgID == "" {
		writeStatusJSON(w, http.StatusBadRequest, map[string]any{"error": "rfc_message_id is required"})
		return
	}

	if err := s.deleteProgressDrafts(r.Context(), msgID); err != nil {
		log.Printf("status-socket: DELETE /v1/progress msg=%s failed: %v", msgID, err)
		code := http.StatusBadGateway
		if strings.Contains(err.Error(), "not found") {
			code = http.StatusNotFound
		}
		writeStatusJSON(w, code, map[string]any{"error": err.Error()})
		return
	}
	writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *StatusSocketServer) getWithInternalRedirects(ctx context.Context, rawURL string) (*http.Response, error) {
	currentURL := RewriteUpstreamToInternal(rawURL, s.cfg.StalwartInternalURL)
	for i := 0; i <= MaxRedirects; i++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, currentURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", s.authHeader)
		req.Header.Set("Accept", "application/json")
		resp, err := s.httpClient.Do(req)
		if err != nil {
			return nil, err
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc := resp.Header.Get("Location")
			if loc == "" {
				return resp, nil
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			base, err := url.Parse(currentURL)
			if err != nil {
				return nil, err
			}
			ref, err := url.Parse(loc)
			if err != nil {
				return nil, err
			}
			currentURL = RewriteUpstreamToInternal(base.ResolveReference(ref).String(), s.cfg.StalwartInternalURL)
			continue
		}
		return resp, nil
	}
	return nil, fmt.Errorf("too many redirects discovering jmap session")
}

func jmapRawStringIs(raw json.RawMessage, target string) bool {
	raw = bytes.TrimSpace(raw)
	if len(raw) == len(target)+2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		return string(raw[1:len(raw)-1]) == target
	}
	var s string
	return json.Unmarshal(raw, &s) == nil && s == target
}

func (s *StatusSocketServer) discoverSession(ctx context.Context) (*statusJmapSession, error) {
	s.mu.Lock()
	if s.session != nil && time.Since(s.session.FetchedAt) < 5*time.Minute {
		sess := s.session
		s.mu.Unlock()
		return sess, nil
	}
	if flight := s.sessionFlight; flight != nil {
		s.mu.Unlock()
		select {
		case <-flight.done:
			return flight.sess, flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	flight := &sessionFlight{done: make(chan struct{})}
	s.sessionFlight = flight
	s.mu.Unlock()

	timeout := s.httpClient.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	go func() {
		var (
			sess *statusJmapSession
			err  error
		)
		defer func() {
			flight.sess = sess
			flight.err = err
			s.mu.Lock()
			if err == nil && sess != nil {
				s.session = sess
			}
			if s.sessionFlight == flight {
				s.sessionFlight = nil
			}
			s.mu.Unlock()
			close(flight.done)
		}()
		flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
		defer cancel()
		sess, err = s.fetchSession(flightCtx)
	}()

	select {
	case <-flight.done:
		return flight.sess, flight.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (s *StatusSocketServer) fetchSession(ctx context.Context) (*statusJmapSession, error) {
	resp, err := s.getWithInternalRedirects(ctx, s.cfg.StalwartInternalURL+"/.well-known/jmap")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("jmap session discovery HTTP %d", resp.StatusCode)
	}
	var payload struct {
		APIURL          string            `json:"apiUrl"`
		PrimaryAccounts map[string]string `json:"primaryAccounts"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return nil, err
	}
	accountID := payload.PrimaryAccounts["urn:ietf:params:jmap:mail"]
	if accountID == "" || payload.APIURL == "" {
		return nil, fmt.Errorf("jmap session missing mail accountId or apiUrl")
	}
	apiURLInternal := RewriteUpstreamToInternal(payload.APIURL, s.cfg.StalwartInternalURL)
	// Resolve Drafts mailbox ID
	mbResp, err := s.jmapCall(ctx, apiURLInternal, [][]any{
		{"Mailbox/get", map[string]any{"accountId": accountID, "properties": []string{"id", "role"}}, "mb"},
	})
	if err != nil {
		return nil, err
	}
	var draftsID string
	for _, r := range mbResp {
		if len(r) >= 2 {
			var list struct {
				List []struct {
					ID   string `json:"id"`
					Role string `json:"role"`
				} `json:"list"`
			}
			if json.Unmarshal(r[1], &list) == nil {
				for _, mb := range list.List {
					if mb.Role == "drafts" {
						draftsID = mb.ID
						break
					}
				}
			}
		}
	}
	return &statusJmapSession{
		APIURL:    apiURLInternal,
		AccountID: accountID,
		DraftsID:  draftsID,
		FetchedAt: time.Now(),
	}, nil
}

func (s *StatusSocketServer) jmapCall(ctx context.Context, apiURL string, calls [][]any) ([][]json.RawMessage, error) {
	bodyBytes, err := json.Marshal(map[string]any{
		"using":       []string{"urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"},
		"methodCalls": calls,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, apiURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", s.authHeader)
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("jmap call HTTP %d", resp.StatusCode)
	}
	var out struct {
		MethodResponses [][]json.RawMessage `json:"methodResponses"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, err
	}
	for _, r := range out.MethodResponses {
		if len(r) >= 2 && jmapRawStringIs(r[0], "error") {
			return nil, fmt.Errorf("jmap method error: %s", string(r[1]))
		}
	}
	return out.MethodResponses, nil
}

func checkEmailSetErrors(resps [][]json.RawMessage) error {
	for _, r := range resps {
		if len(r) < 2 || !jmapRawStringIs(r[0], "Email/set") {
			continue
		}
		var res struct {
			NotCreated   map[string]json.RawMessage `json:"notCreated"`
			NotUpdated   map[string]json.RawMessage `json:"notUpdated"`
			NotDestroyed map[string]json.RawMessage `json:"notDestroyed"`
		}
		if json.Unmarshal(r[1], &res) == nil {
			if len(res.NotCreated) > 0 {
				b, _ := json.Marshal(res.NotCreated)
				return fmt.Errorf("jmap Email/set notCreated: %s", string(b))
			}
			if len(res.NotUpdated) > 0 {
				b, _ := json.Marshal(res.NotUpdated)
				return fmt.Errorf("jmap Email/set notUpdated: %s", string(b))
			}
			if len(res.NotDestroyed) > 0 {
				realErrs := make(map[string]json.RawMessage)
				for id, rawErr := range res.NotDestroyed {
					var errObj struct {
						Type string `json:"type"`
					}
					if json.Unmarshal(rawErr, &errObj) == nil && errObj.Type == "notFound" {
						continue
					}
					realErrs[id] = rawErr
				}
				if len(realErrs) > 0 {
					b, _ := json.Marshal(realErrs)
					return fmt.Errorf("jmap Email/set notDestroyed: %s", string(b))
				}
			}
		}
	}
	return nil
}

type threadLookup struct {
	TargetEmailID    string
	ThreadID         string
	Subject          string
	RFCMessageID     string
	References       []string
	AllEmailIDs      []string
	ProgressDraftIDs []string
}

func stripAngleBrackets(id string) string {
	return strings.Trim(strings.TrimSpace(id), "<>")
}

func (s *StatusSocketServer) lookupThreadByMessageID(ctx context.Context, sess *statusJmapSession, rfcMsgID string) (*threadLookup, error) {
	cleanID := stripAngleBrackets(rfcMsgID)

	// Fast path: reuse cached thread metadata (avoids Email/query on every progress step)
	// while still fetching fresh thread member IDs + progress drafts in 1 JMAP call.
	cached, hasCached := s.getCachedThread(cleanID)
	if hasCached && cached.ThreadID != "" {
		resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
			{
				"Thread/get",
				map[string]any{
					"accountId": sess.AccountID,
					"ids":       []string{cached.ThreadID},
				},
				"t",
			},
			{
				"Email/get",
				map[string]any{
					"accountId":  sess.AccountID,
					"#ids":       map[string]any{"resultOf": "t", "name": "Thread/get", "path": "/list/*/emailIds"},
					"properties": []string{"id", "keywords"},
				},
				"m",
			},
		})
		if err == nil {
			out := &threadLookup{
				TargetEmailID: cached.TargetEmailID,
				ThreadID:      cached.ThreadID,
				Subject:       cached.Subject,
				RFCMessageID:  cached.RFCMessageID,
				References:    cached.References,
			}
			for _, r := range resps {
				if len(r) < 3 {
					continue
				}
				if jmapRawStringIs(r[2], "m") {
					var m struct {
						List []struct {
							ID       string          `json:"id"`
							Keywords map[string]bool `json:"keywords"`
						} `json:"list"`
					}
					if json.Unmarshal(r[1], &m) == nil {
						for _, item := range m.List {
							out.AllEmailIDs = append(out.AllEmailIDs, item.ID)
							if item.Keywords["$draft"] && item.Keywords["qz-progress"] {
								out.ProgressDraftIDs = append(out.ProgressDraftIDs, item.ID)
							}
						}
					}
				}
			}
			if len(out.AllEmailIDs) > 0 {
				return out, nil
			}
		}
	}

	candidates := []string{"<" + cleanID + ">", cleanID}
	var foundID string
	for _, cand := range candidates {
		resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
			{
				"Email/query",
				map[string]any{
					"accountId": sess.AccountID,
					"filter":    map[string]any{"header": []string{"Message-ID", cand}},
					"limit":     1,
				},
				"q",
			},
		})
		if err != nil {
			return nil, err
		}
		if len(resps) > 0 && len(resps[0]) >= 2 {
			var q struct {
				IDs []string `json:"ids"`
			}
			if json.Unmarshal(resps[0][1], &q) == nil && len(q.IDs) > 0 {
				foundID = q.IDs[0]
				break
			}
		}
	}
	if foundID == "" {
		// Fallback: scan recent messages and match RFC Message-ID directly (immune to
		// JMAP server header-index quirks across Sent/Inbox mailboxes).
		recentResps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
			{
				"Email/query",
				map[string]any{
					"accountId": sess.AccountID,
					"sort":      []map[string]any{{"property": "receivedAt", "isAscending": false}},
					"limit":     40,
				},
				"rq",
			},
			{
				"Email/get",
				map[string]any{
					"accountId":  sess.AccountID,
					"#ids":       map[string]any{"resultOf": "rq", "name": "Email/query", "path": "/ids"},
					"properties": []string{"id", "messageId"},
				},
				"re",
			},
		})
		if err == nil {
			for _, r := range recentResps {
				if len(r) < 3 || !jmapRawStringIs(r[2], "re") {
					continue
				}
				var list struct {
					List []struct {
						ID        string   `json:"id"`
						MessageID []string `json:"messageId"`
					} `json:"list"`
				}
				if json.Unmarshal(r[1], &list) == nil {
					for _, item := range list.List {
						for _, mid := range item.MessageID {
							if strings.EqualFold(stripAngleBrackets(mid), cleanID) {
								foundID = item.ID
								break
							}
						}
						if foundID != "" {
							break
						}
					}
				}
			}
		}
	}
	if foundID == "" {
		return nil, fmt.Errorf("message %s not found", rfcMsgID)
	}

	resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
		{
			"Email/get",
			map[string]any{
				"accountId":  sess.AccountID,
				"ids":        []string{foundID},
				"properties": []string{"id", "threadId", "subject", "messageId", "references"},
			},
			"e",
		},
		{
			"Thread/get",
			map[string]any{
				"accountId": sess.AccountID,
				"#ids":      map[string]any{"resultOf": "e", "name": "Email/get", "path": "/list/*/threadId"},
			},
			"t",
		},
		{
			"Email/get",
			map[string]any{
				"accountId":  sess.AccountID,
				"#ids":       map[string]any{"resultOf": "t", "name": "Thread/get", "path": "/list/*/emailIds"},
				"properties": []string{"id", "keywords"},
			},
			"m",
		},
	})
	if err != nil {
		return nil, err
	}

	out := &threadLookup{
		TargetEmailID: foundID,
		RFCMessageID:  cleanID,
	}
	for _, r := range resps {
		if len(r) < 3 {
			continue
		}
		if jmapRawStringIs(r[2], "e") {
			var e struct {
				List []struct {
					ID         string   `json:"id"`
					ThreadID   string   `json:"threadId"`
					Subject    string   `json:"subject"`
					MessageID  []string `json:"messageId"`
					References []string `json:"references"`
				} `json:"list"`
			}
			if json.Unmarshal(r[1], &e) == nil && len(e.List) > 0 {
				out.ThreadID = e.List[0].ThreadID
				out.Subject = e.List[0].Subject
				if len(e.List[0].MessageID) > 0 {
					out.RFCMessageID = stripAngleBrackets(e.List[0].MessageID[0])
				}
				out.References = e.List[0].References
			}
		} else if jmapRawStringIs(r[2], "m") {
			var m struct {
				List []struct {
					ID       string          `json:"id"`
					Keywords map[string]bool `json:"keywords"`
				} `json:"list"`
			}
			if json.Unmarshal(r[1], &m) == nil {
				for _, item := range m.List {
					out.AllEmailIDs = append(out.AllEmailIDs, item.ID)
					if item.Keywords["$draft"] && item.Keywords["qz-progress"] {
						out.ProgressDraftIDs = append(out.ProgressDraftIDs, item.ID)
					}
				}
			}
		}
	}
	if len(out.AllEmailIDs) == 0 {
		out.AllEmailIDs = []string{foundID}
	}
	if out.ThreadID != "" {
		s.putCachedThread(cleanID, cachedThreadMeta{
			TargetEmailID: out.TargetEmailID,
			ThreadID:      out.ThreadID,
			Subject:       out.Subject,
			RFCMessageID:  out.RFCMessageID,
			References:    out.References,
			CachedAt:      time.Now(),
		})
	}
	return out, nil
}

func (s *StatusSocketServer) setThreadStatus(ctx context.Context, rfcMsgID, status string) error {
	sess, err := s.discoverSession(ctx)
	if err != nil {
		return err
	}
	unlock := s.lockMessage(rfcMsgID)
	defer unlock()
	lookup, err := s.lookupThreadByMessageID(ctx, sess, rfcMsgID)
	if err != nil {
		return err
	}

	updates := make(map[string]map[string]any, len(lookup.AllEmailIDs))
	for _, eid := range lookup.AllEmailIDs {
		u := make(map[string]any, len(allowedWorkflowKeywords))
		for _, kw := range allowedWorkflowKeywords {
			if status == kw && eid == lookup.TargetEmailID {
				u["keywords/"+kw] = true
			} else {
				u["keywords/"+kw] = nil
			}
		}
		updates[eid] = u
	}

	resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
		{
			"Email/set",
			map[string]any{
				"accountId": sess.AccountID,
				"update":    updates,
			},
			"s",
		},
	})
	if err != nil {
		return err
	}
	if err := checkEmailSetErrors(resps); err != nil {
		return err
	}
	if s.webPush != nil && (status == "qz-done" || status == "qz-error") {
		title := "Agent finished"
		if status == "qz-error" {
			title = "Agent encountered an error"
		}
		subj := lookup.Subject
		if subj == "" {
			subj = "Conversation updated"
		}
		threadURL := s.cfg.BasePath + "/"
		if lookup.ThreadID != "" {
			threadURL = s.cfg.BasePath + "/#inbox/t/" + lookup.ThreadID
		}
		s.webPush.BroadcastAsync(WebPushPayload{
			Title: title,
			Body:  subj,
			URL:   threadURL,
			Tag:   "qz-status-" + lookup.ThreadID,
		})
	}
	return nil
}

func formatProgressDraftBody(req ProgressDraftRequest) string {
	var b strings.Builder
	if req.AgentName != "" {
		fmt.Fprintf(&b, "Agent: %s\n", req.AgentName)
	}
	if req.StatusLine != "" {
		fmt.Fprintf(&b, "Status: %s\n", req.StatusLine)
	}
	if len(req.Steps) > 0 {
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		for _, st := range req.Steps {
			marker := " "
			switch st.State {
			case "done":
				marker = "x"
			case "active":
				marker = ">"
			case "error":
				marker = "!"
			}
			fmt.Fprintf(&b, "- [%s] %s\n", marker, st.Text)
		}
	}
	if req.Approval != nil && strings.TrimSpace(req.Approval.URL) != "" {
		if b.Len() > 0 {
			b.WriteByte('\n')
		}
		fmt.Fprintf(&b, "Approval: %s\n", strings.TrimSpace(req.Approval.URL))
		if req.Approval.Binary != "" {
			fmt.Fprintf(&b, "Binary: %s\n", req.Approval.Binary)
		}
		if req.Approval.Reason != "" {
			fmt.Fprintf(&b, "Reason: %s\n", req.Approval.Reason)
		}
		if req.Approval.ExpiresAt != "" {
			fmt.Fprintf(&b, "Expires: %s\n", req.Approval.ExpiresAt)
		}
	}
	return strings.TrimSpace(b.String()) + "\n"
}

func (s *StatusSocketServer) upsertProgressDraft(ctx context.Context, req ProgressDraftRequest) error {
	sess, err := s.discoverSession(ctx)
	if err != nil {
		return err
	}
	if sess.DraftsID == "" {
		return fmt.Errorf("drafts mailbox not found")
	}
	unlock := s.lockMessage(req.RFCMessageID)
	defer unlock()
	lookup, err := s.lookupThreadByMessageID(ctx, sess, req.RFCMessageID)
	if err != nil {
		return err
	}

	refs := make([]string, 0, len(lookup.References)+1)
	for _, r := range lookup.References {
		c := stripAngleBrackets(r)
		if c != "" {
			refs = append(refs, c)
		}
	}
	if lookup.RFCMessageID != "" {
		refs = append(refs, lookup.RFCMessageID)
	}
	if len(refs) > 20 {
		refs = refs[len(refs)-20:]
	}

	keywords := map[string]bool{
		"$draft":      true,
		"$seen":       true,
		"qz-progress": true,
	}
	if req.Status != "" {
		keywords[req.Status] = true
	}

	fromAddr := req.AgentEmail
	if fromAddr == "" {
		fromAddr = s.cfg.JmapUsername
	}
	subj := lookup.Subject
	if subj == "" {
		subj = "Agent progress"
	} else if !strings.HasPrefix(strings.ToLower(subj), "re:") {
		subj = "Re: " + subj
	}

	bodyText := formatProgressDraftBody(req)
	emailCreate := map[string]any{
		"mailboxIds": map[string]bool{sess.DraftsID: true},
		"keywords":   keywords,
		"from":       []map[string]any{{"name": req.AgentName, "email": fromAddr}},
		"to":         []map[string]any{{"email": s.cfg.JmapUsername}},
		"subject":    subj,
		"inReplyTo":  []string{lookup.RFCMessageID},
		"references": refs,
		"bodyValues": map[string]any{
			"body": map[string]any{"value": bodyText},
		},
		"textBody": []map[string]any{
			{"partId": "body", "type": "text/plain"},
		},
	}

	setArgs := map[string]any{
		"accountId": sess.AccountID,
		"create": map[string]any{
			"progress": emailCreate,
		},
	}
	if len(lookup.ProgressDraftIDs) > 0 {
		setArgs["destroy"] = lookup.ProgressDraftIDs
	}

	// If a workflow status was also provided, enforce mutual exclusivity across existing messages
	if req.Status != "" {
		updates := make(map[string]map[string]any)
		destroySet := make(map[string]bool, len(lookup.ProgressDraftIDs))
		for _, id := range lookup.ProgressDraftIDs {
			destroySet[id] = true
		}
		for _, eid := range lookup.AllEmailIDs {
			if destroySet[eid] {
				continue
			}
			u := make(map[string]any, len(allowedWorkflowKeywords))
			for _, kw := range allowedWorkflowKeywords {
				if req.Status == kw && eid == lookup.TargetEmailID {
					u["keywords/"+kw] = true
				} else {
					u["keywords/"+kw] = nil
				}
			}
			updates[eid] = u
		}
		if len(updates) > 0 {
			setArgs["update"] = updates
		}
	}

	resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
		{"Email/set", setArgs, "p"},
	})
	if err != nil {
		return err
	}
	if err := checkEmailSetErrors(resps); err != nil {
		return err
	}
	if s.webPush != nil && req.Status == "qz-needs-approval" && req.Approval != nil && strings.TrimSpace(req.Approval.URL) != "" {
		body := strings.TrimSpace(req.Approval.Reason)
		if req.Approval.Binary != "" {
			if body != "" {
				body = req.Approval.Binary + " — " + body
			} else {
				body = req.Approval.Binary
			}
		}
		if body == "" {
			body = "Tap to approve or deny with biometric passkey"
		}
		s.webPush.BroadcastAsync(WebPushPayload{
			Title:              "Biometric approval needed",
			Body:               body,
			URL:                strings.TrimSpace(req.Approval.URL),
			Tag:                "qz-sudo-" + lookup.ThreadID,
			RequireInteraction: true,
		})
	}
	return nil
}

func (s *StatusSocketServer) deleteProgressDrafts(ctx context.Context, rfcMsgID string) error {
	sess, err := s.discoverSession(ctx)
	if err != nil {
		return err
	}
	unlock := s.lockMessage(rfcMsgID)
	defer unlock()
	lookup, err := s.lookupThreadByMessageID(ctx, sess, rfcMsgID)
	if err != nil {
		return err
	}
	if len(lookup.ProgressDraftIDs) == 0 {
		return nil
	}
	resps, err := s.jmapCall(ctx, sess.APIURL, [][]any{
		{
			"Email/set",
			map[string]any{
				"accountId": sess.AccountID,
				"destroy":   lookup.ProgressDraftIDs,
			},
			"d",
		},
	})
	if err != nil {
		return err
	}
	return checkEmailSetErrors(resps)
}
