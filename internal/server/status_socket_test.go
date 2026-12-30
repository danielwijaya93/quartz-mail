package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
