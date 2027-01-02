package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestStatusSocketServer_WorkflowAndProgress(t *testing.T) {
	var lastSetArgs map[string]any

	stalwart := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/jmap" {
			writeStatusJSON(w, http.StatusOK, map[string]any{
				"apiUrl":          "http://" + r.Host + "/jmap/api",
				"primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "acc1"},
			})
			return
		}
		if r.URL.Path == "/jmap/api" {
			var req struct {
				MethodCalls [][]any `json:"methodCalls"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var responses [][]any
			for _, call := range req.MethodCalls {
				method, _ := call[0].(string)
				args, _ := call[1].(map[string]any)
				tag, _ := call[2].(string)
				switch method {
				case "Mailbox/get":
					responses = append(responses, []any{"Mailbox/get", map[string]any{
						"list": []map[string]any{{"id": "mb-drafts", "role": "drafts"}},
					}, tag})
				case "Email/query":
					responses = append(responses, []any{"Email/query", map[string]any{
						"ids": []string{"e-msg"},
					}, tag})
				case "Email/get":
					if tag == "e" {
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{
								"id":         "e-msg",
								"threadId":   "t-1",
								"subject":    "Audit script",
								"messageId":  []string{"msg-1@example.com"},
								"references": []string{"msg-0@example.com"},
							}},
						}, tag})
					} else {
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{
								{"id": "e-msg", "keywords": map[string]bool{"$seen": true}},
								{"id": "e-old-prog", "keywords": map[string]bool{"$draft": true, "qz-progress": true}},
								{"id": "e-user-draft", "keywords": map[string]bool{"$draft": true}},
							},
						}, tag})
					}
				case "Thread/get":
					responses = append(responses, []any{"Thread/get", map[string]any{
						"list": []map[string]any{{"id": "t-1", "emailIds": []string{"e-msg", "e-old-prog", "e-user-draft"}}},
					}, tag})
				case "Email/set":
					lastSetArgs = args
					responses = append(responses, []any{"Email/set", map[string]any{"updated": map[string]any{}}, tag})
				}
			}
			writeStatusJSON(w, http.StatusOK, map[string]any{"methodResponses": responses})
			return
		}
		http.NotFound(w, r)
	}))
	defer stalwart.Close()

	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: stalwart.URL,
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	handler := srv.Handler()

	// 1. Reject disallowed keyword
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/status",
		bytes.NewBufferString(`{"rfc_message_id":"<msg-1@example.com>","status":"$flagged"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for disallowed keyword, got %d", rec.Code)
	}

	// 2. Set qz-running
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/status",
		bytes.NewBufferString(`{"rfc_message_id":"<msg-1@example.com>","status":"qz-running"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for qz-running, got %d: %s", rec.Code, rec.Body.String())
	}
	upd, _ := lastSetArgs["update"].(map[string]any)
	msgUpd, _ := upd["e-msg"].(map[string]any)
	if msgUpd["keywords/qz-running"] != true || msgUpd["keywords/qz-done"] != nil {
		t.Fatalf("unexpected keyword update: %#v", msgUpd)
	}

	// 3. Upsert progress draft — must destroy ONLY e-old-prog (not e-user-draft) and create new draft
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/progress",
		bytes.NewBufferString(`{
			"rfc_message_id": "<msg-1@example.com>",
			"agent_name": "Agy",
			"status_line": "Waiting for approval",
			"status": "qz-needs-approval",
			"steps": [{"state":"done","text":"Built binary"},{"state":"active","text":"Installing"}],
			"approval": {"url":"https://sudo.example.com/r/123","binary":"/usr/bin/install","reason":"Install"}
		}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for progress upsert, got %d: %s", rec.Code, rec.Body.String())
	}
	destroyList, _ := lastSetArgs["destroy"].([]any)
	if len(destroyList) != 1 || destroyList[0] != "e-old-prog" {
		t.Fatalf("expected destroy=[e-old-prog], got %#v", destroyList)
	}
	created, _ := lastSetArgs["create"].(map[string]any)
	prog, _ := created["progress"].(map[string]any)
	bv, _ := prog["bodyValues"].(map[string]any)
	bodyVal, _ := bv["body"].(map[string]any)
	bodyStr, _ := bodyVal["value"].(string)
	if !strings.Contains(bodyStr, "Approval: https://sudo.example.com/r/123") || !strings.Contains(bodyStr, "- [x] Built binary") {
		t.Fatalf("unexpected progress draft body:\n%s", bodyStr)
	}

	// 4. Delete progress draft — destroys ONLY e-old-prog
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/progress",
		bytes.NewBufferString(`{"rfc_message_id":"<msg-1@example.com>"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for progress delete, got %d", rec.Code)
	}
	destroyList, _ = lastSetArgs["destroy"].([]any)
	if len(destroyList) != 1 || destroyList[0] != "e-old-prog" {
		t.Fatalf("expected destroy=[e-old-prog] on delete, got %#v", destroyList)
	}
}

func TestStatusSocketServer_PublicRedirectAndRecentFallback(t *testing.T) {
	stalwart := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Header.Get("Authorization"), "Basic ") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/.well-known/jmap" {
			http.Redirect(w, r, "https://public.mail.example/jmap/session", http.StatusFound)
			return
		}
		if r.URL.Path == "/jmap/session" {
			writeStatusJSON(w, http.StatusOK, map[string]any{
				"apiUrl":          "https://public.mail.example/jmap/api",
				"primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "acc1"},
			})
			return
		}
		if r.URL.Path == "/jmap/api" {
			var req struct {
				MethodCalls [][]any `json:"methodCalls"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var responses [][]any
			for _, call := range req.MethodCalls {
				method, _ := call[0].(string)
				args, _ := call[1].(map[string]any)
				tag, _ := call[2].(string)
				switch method {
				case "Mailbox/get":
					responses = append(responses, []any{"Mailbox/get", map[string]any{
						"list": []map[string]any{{"id": "mb-drafts", "role": "drafts"}},
					}, tag})
				case "Email/query":
					// Simulate Stalwart returning empty on header filter, succeeding on recent scan
					if _, hasFilter := args["filter"]; hasFilter {
						responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{}}, tag})
					} else {
						responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{"e-sent"}}, tag})
					}
				case "Email/get":
					switch tag {
					case "re":
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{"id": "e-sent", "messageId": []string{"sent-42@example.com"}}},
						}, tag})
					case "e":
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{
								"id":        "e-sent",
								"threadId":  "t-42",
								"subject":   "Hello",
								"messageId": []string{"sent-42@example.com"},
							}},
						}, tag})
					default:
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{"id": "e-sent", "keywords": map[string]bool{"$seen": true}}},
						}, tag})
					}
				case "Thread/get":
					responses = append(responses, []any{"Thread/get", map[string]any{
						"list": []map[string]any{{"id": "t-42", "emailIds": []string{"e-sent"}}},
					}, tag})
				case "Email/set":
					responses = append(responses, []any{"Email/set", map[string]any{"updated": map[string]any{"e-sent": nil}}, tag})
				}
			}
			writeStatusJSON(w, http.StatusOK, map[string]any{"methodResponses": responses})
			return
		}
		http.NotFound(w, r)
	}))
	defer stalwart.Close()

	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: stalwart.URL,
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/status",
		bytes.NewBufferString(`{"rfc_message_id":"<sent-42@example.com>","status":"qz-running"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 with public redirect + recent fallback, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestRemoteHTTPHandler_BearerAuth(t *testing.T) {
	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: "http://127.0.0.1:9",
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	handler := srv.RemoteHTTPHandler("/mail/api/agent", "super-secret-token")

	// Missing Authorization header -> 401
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/mail/api/agent/health", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for missing token, got %d", rec.Code)
	}

	// Wrong scheme -> 401
	reqBasic := httptest.NewRequest(http.MethodGet, "/mail/api/agent/health", nil)
	reqBasic.Header.Set("Authorization", "Basic c3VwZXItc2VjcmV0LXRva2Vu")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, reqBasic)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for non-Bearer auth, got %d", rec.Code)
	}

	// Wrong Bearer token -> 401
	reqWrong := httptest.NewRequest(http.MethodGet, "/mail/api/agent/health", nil)
	reqWrong.Header.Set("Authorization", "Bearer wrong-token")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, reqWrong)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong token, got %d", rec.Code)
	}

	// Empty configured token -> 401 even with Bearer header
	emptyHandler := srv.RemoteHTTPHandler("/mail/api/agent", "")
	reqEmpty := httptest.NewRequest(http.MethodGet, "/mail/api/agent/health", nil)
	reqEmpty.Header.Set("Authorization", "Bearer ")
	rec = httptest.NewRecorder()
	emptyHandler.ServeHTTP(rec, reqEmpty)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 when configured token is empty, got %d", rec.Code)
	}

	// Valid Bearer token -> 200
	reqOK := httptest.NewRequest(http.MethodGet, "/mail/api/agent/health", nil)
	reqOK.Header.Set("Authorization", "Bearer super-secret-token")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, reqOK)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"ok":true`) {
		t.Fatalf("expected 200 ok:true for valid token, got %d %q", rec.Code, rec.Body.String())
	}
}

func TestStartStatusSocketWithServer_PeerUIDLinux(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("SO_PEERCRED peer UID check is Linux-specific")
	}

	dialUnixHealth := func(sockPath string) (*http.Response, error) {
		client := &http.Client{
			Timeout: 2 * time.Second,
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
				},
			},
		}
		return client.Get("http://unix/v1/health")
	}

	waitForSocket := func(t *testing.T, sockPath string) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(sockPath); err == nil {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		t.Fatalf("socket %s did not appear in time", sockPath)
	}

	// 1. Current UID allowed -> 200
	sockOK := filepath.Join(t.TempDir(), "status-ok.sock")
	ctxOK, cancelOK := context.WithCancel(context.Background())
	errChOK := make(chan error, 1)
	cfgOK := ServerConfig{
		StatusSocketPath:       sockOK,
		StatusSocketAllowedUID: os.Getuid(),
		StalwartInternalURL:    "http://127.0.0.1:9",
		JmapUsername:           "user@example.com",
		JmapPassword:           "secret",
	}
	go func() {
		errChOK <- StartStatusSocketWithServer(ctxOK, cfgOK, NewStatusSocketServer(cfgOK))
	}()
	waitForSocket(t, sockOK)

	resp, err := dialUnixHealth(sockOK)
	if err != nil {
		cancelOK()
		t.Fatalf("expected current UID to be allowed, got err: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		cancelOK()
		t.Fatalf("expected 200 from status socket, got %d", resp.StatusCode)
	}
	cancelOK()
	if err := <-errChOK; err != nil {
		t.Fatalf("StartStatusSocketWithServer shutdown error: %v", err)
	}

	// 2. Mismatched UID rejected (skip only if running as root since UID 0 is always permitted)
	if os.Getuid() == 0 {
		t.Skip("running as root (UID 0 is always allowed by checkPeerUID)")
	}
	sockDeny := filepath.Join(t.TempDir(), "status-deny.sock")
	ctxDeny, cancelDeny := context.WithCancel(context.Background())
	errChDeny := make(chan error, 1)
	cfgDeny := ServerConfig{
		StatusSocketPath:       sockDeny,
		StatusSocketAllowedUID: os.Getuid() + 1,
		StalwartInternalURL:    "http://127.0.0.1:9",
		JmapUsername:           "user@example.com",
		JmapPassword:           "secret",
	}
	go func() {
		errChDeny <- StartStatusSocketWithServer(ctxDeny, cfgDeny, NewStatusSocketServer(cfgDeny))
	}()
	waitForSocket(t, sockDeny)

	respDeny, errDeny := dialUnixHealth(sockDeny)
	if errDeny == nil {
		_ = respDeny.Body.Close()
		cancelDeny()
		t.Fatalf("expected mismatched UID connection to be rejected, got HTTP %d", respDeny.StatusCode)
	}
	cancelDeny()
	if err := <-errChDeny; err != nil {
		t.Fatalf("StartStatusSocketWithServer deny shutdown error: %v", err)
	}
}

func TestCheckPeerUIDUnsupported_FailClosed(t *testing.T) {
	if err := checkPeerUIDUnsupported("darwin", 501); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("expected fail-closed error when allowedUID >= 0 on unsupported OS, got %v", err)
	}
	if err := checkPeerUIDUnsupported("darwin", 0); err == nil {
		t.Fatal("expected fail-closed error when allowedUID == 0 on unsupported OS")
	}
	if err := checkPeerUIDUnsupported("darwin", -1); err != nil {
		t.Fatalf("expected nil when allowedUID < 0 (protected by 0600 socket mode), got %v", err)
	}
}

func TestCheckEmailSetErrors(t *testing.T) {
	makeResp := func(method, body, tag string) []json.RawMessage {
		return []json.RawMessage{
			json.RawMessage(`"` + method + `"`),
			json.RawMessage(body),
			json.RawMessage(`"` + tag + `"`),
		}
	}

	// Clean response -> nil
	if err := checkEmailSetErrors([][]json.RawMessage{
		makeResp("Email/set", `{"updated":{"e1":null}}`, "s"),
	}); err != nil {
		t.Fatalf("expected nil for clean Email/set, got %v", err)
	}

	// notCreated -> error
	if err := checkEmailSetErrors([][]json.RawMessage{
		makeResp("Email/set", `{"notCreated":{"p1":{"type":"invalidProperties"}}}`, "p"),
	}); err == nil || !strings.Contains(err.Error(), "notCreated") {
		t.Fatalf("expected notCreated error, got %v", err)
	}

	// notUpdated -> error
	if err := checkEmailSetErrors([][]json.RawMessage{
		makeResp("Email/set", `{"notUpdated":{"e1":{"type":"forbidden"}}}`, "s"),
	}); err == nil || !strings.Contains(err.Error(), "notUpdated") {
		t.Fatalf("expected notUpdated error, got %v", err)
	}

	// notDestroyed with only notFound -> ignored (nil)
	if err := checkEmailSetErrors([][]json.RawMessage{
		makeResp("Email/set", `{"notDestroyed":{"e1":{"type":"notFound"}}}`, "d"),
	}); err != nil {
		t.Fatalf("expected notFound in notDestroyed to be ignored, got %v", err)
	}

	// notDestroyed with mixed notFound + real error -> error containing only real error
	err := checkEmailSetErrors([][]json.RawMessage{
		makeResp("Email/set", `{"notDestroyed":{"e1":{"type":"notFound"},"e2":{"type":"forbidden"}}}`, "d"),
	})
	if err == nil || !strings.Contains(err.Error(), "notDestroyed") || !strings.Contains(err.Error(), "e2") || strings.Contains(err.Error(), "e1") {
		t.Fatalf("expected notDestroyed error for e2 only, got %v", err)
	}

	// jmapRawStringIs handles whitespace and JSON escapes
	if !jmapRawStringIs(json.RawMessage(` "Email/set" `), "Email/set") {
		t.Fatal("expected whitespace-padded raw string match")
	}
	if !jmapRawStringIs(json.RawMessage(`"Email\/set"`), "Email/set") {
		t.Fatal("expected escaped raw string match")
	}
}

func TestStatusSocketServer_HTTPTransportTuning(t *testing.T) {
	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: "http://127.0.0.1:9",
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	tr, ok := srv.httpClient.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("expected *http.Transport, got %T", srv.httpClient.Transport)
	}
	if tr.MaxIdleConns != 32 {
		t.Fatalf("MaxIdleConns = %d, want 32", tr.MaxIdleConns)
	}
	if tr.MaxIdleConnsPerHost != 16 {
		t.Fatalf("MaxIdleConnsPerHost = %d, want 16", tr.MaxIdleConnsPerHost)
	}
	if tr.IdleConnTimeout != 90*time.Second {
		t.Fatalf("IdleConnTimeout = %v, want 90s", tr.IdleConnTimeout)
	}
}

func TestStatusSocketServer_ConcurrentDistinctThreads(t *testing.T) {
	inA := make(chan struct{})
	releaseA := make(chan struct{})
	var inAOnce sync.Once
	var activeSameC, maxActiveSameC atomic.Int32

	stalwart := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/jmap" {
			writeStatusJSON(w, http.StatusOK, map[string]any{
				"apiUrl":          "http://" + r.Host + "/jmap/api",
				"primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "acc1"},
			})
			return
		}
		if r.URL.Path == "/jmap/api" {
			var req struct {
				MethodCalls [][]any `json:"methodCalls"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var responses [][]any
			lastThreadID := "t-C"
			for _, call := range req.MethodCalls {
				method, _ := call[0].(string)
				args, _ := call[1].(map[string]any)
				tag, _ := call[2].(string)
				switch method {
				case "Mailbox/get":
					responses = append(responses, []any{"Mailbox/get", map[string]any{
						"list": []map[string]any{{"id": "mb-drafts", "role": "drafts"}},
					}, tag})
				case "Email/query":
					if f, ok := args["filter"].(map[string]any); ok {
						if h, ok := f["header"].([]any); ok && len(h) == 2 {
							val, _ := h[1].(string)
							switch {
							case strings.Contains(val, "msg-A@example.com"):
								responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{"e-A"}}, tag})
							case strings.Contains(val, "msg-B@example.com"):
								responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{"e-B"}}, tag})
							default:
								responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{"e-C"}}, tag})
							}
							continue
						}
					}
					responses = append(responses, []any{"Email/query", map[string]any{"ids": []string{}}, tag})
				case "Email/get":
					if tag == "e" {
						ids, _ := args["ids"].([]any)
						id, _ := ids[0].(string)
						tid := "t-" + strings.TrimPrefix(id, "e-")
						lastThreadID = tid
						mid := "msg-" + strings.TrimPrefix(id, "e-") + "@example.com"
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{
								"id":        id,
								"threadId":  tid,
								"subject":   "Subject " + id,
								"messageId": []string{mid},
							}},
						}, tag})
					} else {
						eid := "e-" + strings.TrimPrefix(lastThreadID, "t-")
						responses = append(responses, []any{"Email/get", map[string]any{
							"list": []map[string]any{{"id": eid, "keywords": map[string]bool{"$seen": true}}},
						}, tag})
					}
				case "Thread/get":
					ids, _ := args["ids"].([]any)
					tid := lastThreadID
					if len(ids) > 0 {
						tid, _ = ids[0].(string)
						lastThreadID = tid
					}
					eid := "e-" + strings.TrimPrefix(tid, "t-")
					responses = append(responses, []any{"Thread/get", map[string]any{
						"list": []map[string]any{{"id": tid, "emailIds": []string{eid}}},
					}, tag})
				case "Email/set":
					if upd, ok := args["update"].(map[string]any); ok {
						if _, isA := upd["e-A"]; isA {
							inAOnce.Do(func() { close(inA) })
							<-releaseA
						}
						if _, isC := upd["e-C"]; isC {
							cur := activeSameC.Add(1)
							for {
								prev := maxActiveSameC.Load()
								if cur <= prev || maxActiveSameC.CompareAndSwap(prev, cur) {
									break
								}
							}
							time.Sleep(30 * time.Millisecond)
							activeSameC.Add(-1)
						}
					}
					responses = append(responses, []any{"Email/set", map[string]any{"updated": map[string]any{}}, tag})
				}
			}
			writeStatusJSON(w, http.StatusOK, map[string]any{"methodResponses": responses})
			return
		}
		http.NotFound(w, r)
	}))
	defer stalwart.Close()

	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: stalwart.URL,
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})

	// 1. Thread A blocks inside Email/set; thread B MUST complete while A is blocked.
	doneA := make(chan error, 1)
	go func() {
		doneA <- srv.upsertProgressDraft(context.Background(), ProgressDraftRequest{
			RFCMessageID: "<msg-A@example.com>",
			AgentName:    "Agy",
			StatusLine:   "Working",
			Status:       "qz-running",
		})
	}()

	select {
	case <-inA:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for thread A to enter Email/set")
	}

	doneB := make(chan error, 1)
	go func() {
		doneB <- srv.setThreadStatus(context.Background(), "<msg-B@example.com>", "qz-running")
	}()

	select {
	case err := <-doneB:
		if err != nil {
			close(releaseA)
			t.Fatalf("thread B failed while thread A was blocked: %v", err)
		}
	case <-time.After(2 * time.Second):
		close(releaseA)
		t.Fatal("thread B serialized behind blocked thread A")
	}

	close(releaseA)
	if err := <-doneA; err != nil {
		t.Fatalf("thread A failed: %v", err)
	}

	// 2. Same RFC Message-ID (with/without brackets & case) MUST serialize.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		if err := srv.setThreadStatus(context.Background(), "<msg-C@example.com>", "qz-running"); err != nil {
			t.Errorf("C1 failed: %v", err)
		}
	}()
	go func() {
		defer wg.Done()
		if err := srv.setThreadStatus(context.Background(), "MSG-C@EXAMPLE.COM", "qz-done"); err != nil {
			t.Errorf("C2 failed: %v", err)
		}
	}()
	wg.Wait()
	if got := maxActiveSameC.Load(); got != 1 {
		t.Fatalf("expected concurrent updates on same rfc_message_id to serialize (max=1), got %d", got)
	}

	// 3. All idle ref-counted lock entries MUST be evicted.
	srv.msgMuLock.Lock()
	remaining := len(srv.msgMus)
	srv.msgMuLock.Unlock()
	if remaining != 0 {
		t.Fatalf("expected 0 idle per-message locks retained, got %d", remaining)
	}
}

func TestStatusSocketServer_DiscoverSessionSingleFlight(t *testing.T) {
	var discoveryCalls, mailboxCalls atomic.Int32
	gate := make(chan struct{})

	stalwart := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/jmap":
			discoveryCalls.Add(1)
			<-gate
			writeStatusJSON(w, http.StatusOK, map[string]any{
				"apiUrl":          "http://" + r.Host + "/jmap/api",
				"primaryAccounts": map[string]string{"urn:ietf:params:jmap:mail": "acc1"},
			})
		case "/jmap/api":
			mailboxCalls.Add(1)
			writeStatusJSON(w, http.StatusOK, map[string]any{
				"methodResponses": [][]any{
					{"Mailbox/get", map[string]any{
						"list": []map[string]any{{"id": "mb-drafts", "role": "drafts"}},
					}, "mb"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer stalwart.Close()

	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: stalwart.URL,
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})

	const n = 16
	sessions := make([]*statusJmapSession, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	wg.Add(n)
	for i := range n {
		go func(idx int) {
			defer wg.Done()
			sessions[idx], errs[idx] = srv.discoverSession(context.Background())
		}(i)
	}

	// Wait until the single upstream discovery call is in flight, then let all waiters finish.
	deadline := time.Now().Add(2 * time.Second)
	for discoveryCalls.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	// Give sibling goroutines a brief moment to join the in-flight discovery.
	time.Sleep(20 * time.Millisecond)
	close(gate)
	wg.Wait()

	for i := range n {
		if errs[i] != nil {
			t.Fatalf("caller %d error: %v", i, errs[i])
		}
		if sessions[i] == nil || sessions[i].DraftsID != "mb-drafts" {
			t.Fatalf("caller %d got unexpected session: %+v", i, sessions[i])
		}
	}
	if got := discoveryCalls.Load(); got != 1 {
		t.Fatalf("expected 1 single-flight /.well-known/jmap call, got %d", got)
	}
	if got := mailboxCalls.Load(); got != 1 {
		t.Fatalf("expected 1 single-flight Mailbox/get call, got %d", got)
	}
}

func TestStatusSocketServer_ThreadCacheLRU(t *testing.T) {
	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: "http://127.0.0.1:9",
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	now := time.Now()
	for i := range maxThreadCacheEntries {
		key := "msg-" + string(rune('a'+i%26)) + "-" + string(rune('0'+i/26))
		srv.putCachedThread(key, cachedThreadMeta{
			ThreadID: "t-" + key,
			CachedAt: now,
		})
	}
	key0 := "msg-a-0" // oldest inserted
	key1 := "msg-b-0" // second oldest inserted

	// Touch key0 so key1 becomes the least-recently-used entry.
	if _, ok := srv.getCachedThread(key0); !ok {
		t.Fatalf("expected %s in cache", key0)
	}

	// Insert one more entry; only key1 should be evicted (not the entire cache).
	srv.putCachedThread("msg-new", cachedThreadMeta{ThreadID: "t-new", CachedAt: now})

	srv.mu.Lock()
	cacheLen := len(srv.threadCache)
	listLen := srv.threadLRU.Len()
	srv.mu.Unlock()
	if cacheLen != maxThreadCacheEntries || listLen != maxThreadCacheEntries {
		t.Fatalf("expected cache size %d after LRU eviction, got map=%d list=%d", maxThreadCacheEntries, cacheLen, listLen)
	}
	if _, ok := srv.getCachedThread(key1); ok {
		t.Fatalf("expected LRU entry %s to be evicted", key1)
	}
	if _, ok := srv.getCachedThread(key0); !ok {
		t.Fatalf("expected recently touched entry %s to remain cached", key0)
	}
	if _, ok := srv.getCachedThread("msg-new"); !ok {
		t.Fatal("expected newly inserted entry to remain cached")
	}
}

type staticRoundTripper struct {
	body []byte
}

func (rt staticRoundTripper) RoundTrip(_ *http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(bytes.NewReader(rt.body)),
	}, nil
}

var benchJmapPayload = []byte(`{
	"methodResponses": [
		["Email/get", {
			"accountId": "acc1",
			"list": [{
				"id": "e-1",
				"threadId": "t-1",
				"subject": "Re: Deploy status socket optimizations across fleet",
				"messageId": ["msg-1@example.com"],
				"references": ["msg-0@example.com", "msg-a@example.com", "msg-b@example.com"]
			}]
		}, "e"],
		["Thread/get", {
			"accountId": "acc1",
			"list": [{"id": "t-1", "emailIds": ["e-1","e-2","e-3","e-4","e-5","e-6","e-7","e-8","e-9","e-10"]}]
		}, "t"],
		["Email/get", {
			"accountId": "acc1",
			"list": [
				{"id": "e-1", "keywords": {"$seen": true, "qz-running": true}},
				{"id": "e-2", "keywords": {"$seen": true}},
				{"id": "e-3", "keywords": {"$seen": true}},
				{"id": "e-4", "keywords": {"$seen": true}},
				{"id": "e-5", "keywords": {"$seen": true}},
				{"id": "e-6", "keywords": {"$seen": true}},
				{"id": "e-7", "keywords": {"$seen": true}},
				{"id": "e-8", "keywords": {"$seen": true}},
				{"id": "e-9", "keywords": {"$seen": true}},
				{"id": "e-10", "keywords": {"$draft": true, "$seen": true, "qz-progress": true}}
			]
		}, "m"]
	]
}`)

func BenchmarkJmapCallDecode(b *testing.B) {
	srv := NewStatusSocketServer(ServerConfig{
		StalwartInternalURL: "http://jmap.local",
		JmapUsername:        "user@example.com",
		JmapPassword:        "secret",
	})
	srv.httpClient = &http.Client{Transport: staticRoundTripper{body: benchJmapPayload}}
	ctx := context.Background()
	calls := [][]any{{"Email/get", map[string]any{"accountId": "acc1"}, "e"}}

	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		resps, err := srv.jmapCall(ctx, "http://jmap.local/jmap/api", calls)
		if err != nil {
			b.Fatal(err)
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
				if err := json.Unmarshal(r[1], &e); err != nil {
					b.Fatal(err)
				}
			} else if jmapRawStringIs(r[2], "m") {
				var m struct {
					List []struct {
						ID       string          `json:"id"`
						Keywords map[string]bool `json:"keywords"`
					} `json:"list"`
				}
				if err := json.Unmarshal(r[1], &m); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
}

func BenchmarkJmapCallDecode_LegacyAny(b *testing.B) {
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		var out struct {
			MethodResponses [][]any `json:"methodResponses"`
		}
		if err := json.NewDecoder(bytes.NewReader(benchJmapPayload)).Decode(&out); err != nil {
			b.Fatal(err)
		}
		for _, r := range out.MethodResponses {
			if len(r) < 3 {
				continue
			}
			tag, _ := r[2].(string)
			raw, _ := json.Marshal(r[1])
			switch tag {
			case "e":
				var e struct {
					List []struct {
						ID         string   `json:"id"`
						ThreadID   string   `json:"threadId"`
						Subject    string   `json:"subject"`
						MessageID  []string `json:"messageId"`
						References []string `json:"references"`
					} `json:"list"`
				}
				if err := json.Unmarshal(raw, &e); err != nil {
					b.Fatal(err)
				}
			case "m":
				var m struct {
					List []struct {
						ID       string          `json:"id"`
						Keywords map[string]bool `json:"keywords"`
					} `json:"list"`
				}
				if err := json.Unmarshal(raw, &m); err != nil {
					b.Fatal(err)
				}
			}
		}
	}
}
