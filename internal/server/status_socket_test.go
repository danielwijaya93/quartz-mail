package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
	// Clean response -> nil
	if err := checkEmailSetErrors([][]any{
		{"Email/set", map[string]any{"updated": map[string]any{"e1": nil}}, "s"},
	}); err != nil {
		t.Fatalf("expected nil for clean Email/set, got %v", err)
	}

	// notCreated -> error
	if err := checkEmailSetErrors([][]any{
		{"Email/set", map[string]any{
			"notCreated": map[string]any{"p1": map[string]any{"type": "invalidProperties"}},
		}, "p"},
	}); err == nil || !strings.Contains(err.Error(), "notCreated") {
		t.Fatalf("expected notCreated error, got %v", err)
	}

	// notUpdated -> error
	if err := checkEmailSetErrors([][]any{
		{"Email/set", map[string]any{
			"notUpdated": map[string]any{"e1": map[string]any{"type": "forbidden"}},
		}, "s"},
	}); err == nil || !strings.Contains(err.Error(), "notUpdated") {
		t.Fatalf("expected notUpdated error, got %v", err)
	}

	// notDestroyed with only notFound -> ignored (nil)
	if err := checkEmailSetErrors([][]any{
		{"Email/set", map[string]any{
			"notDestroyed": map[string]any{"e1": map[string]any{"type": "notFound"}},
		}, "d"},
	}); err != nil {
		t.Fatalf("expected notFound in notDestroyed to be ignored, got %v", err)
	}

	// notDestroyed with mixed notFound + real error -> error containing only real error
	err := checkEmailSetErrors([][]any{
		{"Email/set", map[string]any{
			"notDestroyed": map[string]any{
				"e1": map[string]any{"type": "notFound"},
				"e2": map[string]any{"type": "forbidden"},
			},
		}, "d"},
	})
	if err == nil || !strings.Contains(err.Error(), "notDestroyed") || !strings.Contains(err.Error(), "e2") || strings.Contains(err.Error(), "e1") {
		t.Fatalf("expected notDestroyed error for e2 only, got %v", err)
	}
}
