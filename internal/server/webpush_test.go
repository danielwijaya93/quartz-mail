package server

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// decryptWebPushAES128GCM decrypts an RFC 8291 aes128gcm payload using the
// recipient's P-256 private key and 16-byte auth secret.
func decryptWebPushAES128GCM(t *testing.T, uaPriv *ecdh.PrivateKey, authSecret, ciphertextPayload []byte) []byte {
	t.Helper()
	if len(ciphertextPayload) < 21 {
		t.Fatalf("ciphertext payload too short: %d", len(ciphertextPayload))
	}
	salt := ciphertextPayload[0:16]
	rs := binary.BigEndian.Uint32(ciphertextPayload[16:20])
	if rs != 4096 {
		t.Fatalf("unexpected record size %d, want 4096", rs)
	}
	idLen := int(ciphertextPayload[20])
	if idLen != 65 {
		t.Fatalf("unexpected keyid length %d, want 65", idLen)
	}
	if len(ciphertextPayload) < 21+idLen {
		t.Fatalf("ciphertext truncated before keyid end")
	}
	asPubBytes := ciphertextPayload[21 : 21+idLen]
	encRecord := ciphertextPayload[21+idLen:]

	asPub, err := ecdh.P256().NewPublicKey(asPubBytes)
	if err != nil {
		t.Fatalf("parse sender public key: %v", err)
	}
	sharedSecret, err := uaPriv.ECDH(asPub)
	if err != nil {
		t.Fatalf("ecdh: %v", err)
	}

	uaPubBytes := uaPriv.PublicKey().Bytes()
	keyInfo := make([]byte, 0, len("WebPush: info\x00")+len(uaPubBytes)+len(asPubBytes))
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, uaPubBytes...)
	keyInfo = append(keyInfo, asPubBytes...)

	ikm, err := hkdf.Key(sha256.New, sharedSecret, authSecret, string(keyInfo), 32)
	if err != nil {
		t.Fatalf("hkdf ikm: %v", err)
	}
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		t.Fatalf("hkdf cek: %v", err)
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		t.Fatalf("hkdf nonce: %v", err)
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		t.Fatalf("aes cipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	plainRecord, err := gcm.Open(nil, nonce, encRecord, nil)
	if err != nil {
		t.Fatalf("gcm decrypt failed: %v", err)
	}
	// Strip trailing 0x00 padding bytes, then expect RFC 8188 final-record delimiter 0x02.
	trimmed := bytes.TrimRight(plainRecord, "\x00")
	if len(trimmed) == 0 || trimmed[len(trimmed)-1] != 0x02 {
		t.Fatalf("missing RFC 8188 0x02 delimiter in decrypted record: %x", plainRecord)
	}
	return trimmed[:len(trimmed)-1]
}

func makeTestSubscription(t *testing.T, endpoint string) (PushSubscription, *ecdh.PrivateKey, []byte) {
	t.Helper()
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ua key: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := rand.Read(authSecret); err != nil {
		t.Fatalf("generate auth secret: %v", err)
	}
	var sub PushSubscription
	sub.Endpoint = endpoint
	sub.Keys.P256dh = base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	sub.Keys.Auth = base64.RawURLEncoding.EncodeToString(authSecret)
	return sub, uaPriv, authSecret
}

func TestEncryptWebPushAES128GCM_RoundTrip(t *testing.T) {
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	authSecret := make([]byte, 16)
	if _, err := rand.Read(authSecret); err != nil {
		t.Fatal(err)
	}

	plaintext := []byte(`{"title":"Quartz Mail","body":"New message from Alice","url":"/mail/#inbox/t/t1"}`)

	// Raw URL-safe base64 (standard browser PushSubscription format)
	uaPubURL := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	authURL := base64.RawURLEncoding.EncodeToString(authSecret)
	ct, err := encryptWebPushAES128GCM(uaPubURL, authURL, plaintext)
	if err != nil {
		t.Fatalf("encrypt failed: %v", err)
	}
	got := decryptWebPushAES128GCM(t, uaPriv, authSecret, ct)
	if !bytes.Equal(got, plaintext) {
		t.Fatalf("round-trip mismatch:\ngot:  %q\nwant: %q", got, plaintext)
	}

	// Standard padded base64 (exercises decodeBase64Flexible)
	uaPubStd := base64.StdEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	authStd := base64.StdEncoding.EncodeToString(authSecret)
	ct2, err := encryptWebPushAES128GCM(uaPubStd, authStd, plaintext)
	if err != nil {
		t.Fatalf("encrypt with std base64 failed: %v", err)
	}
	got2 := decryptWebPushAES128GCM(t, uaPriv, authSecret, ct2)
	if !bytes.Equal(got2, plaintext) {
		t.Fatalf("std base64 round-trip mismatch: got %q, want %q", got2, plaintext)
	}

	// Invalid key / base64 error paths
	if _, err := encryptWebPushAES128GCM("!!!not-base64!!!", authURL, plaintext); err == nil {
		t.Fatal("expected error for invalid p256dh base64")
	}
	if _, err := encryptWebPushAES128GCM(uaPubURL, "!!!not-base64!!!", plaintext); err == nil {
		t.Fatal("expected error for invalid auth base64")
	}
	if _, err := encryptWebPushAES128GCM(base64.RawURLEncoding.EncodeToString([]byte("short")), authURL, plaintext); err == nil {
		t.Fatal("expected error for invalid P-256 public key bytes")
	}
}

func TestBuildVAPIDAuthHeader_ES256Verification(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("owner@example.com", statePath)
	if err != nil {
		t.Fatalf("NewWebPushManager: %v", err)
	}

	header, err := m.buildVAPIDAuthHeader("https://fcm.googleapis.com/fcm/send/token-123")
	if err != nil {
		t.Fatalf("buildVAPIDAuthHeader: %v", err)
	}
	if !strings.HasPrefix(header, "vapid t=") {
		t.Fatalf("unexpected VAPID header prefix: %q", header)
	}
	parts := strings.Split(strings.TrimPrefix(header, "vapid "), ", ")
	if len(parts) != 2 || !strings.HasPrefix(parts[0], "t=") || !strings.HasPrefix(parts[1], "k=") {
		t.Fatalf("unexpected VAPID header structure: %q", header)
	}
	jwtStr := strings.TrimPrefix(parts[0], "t=")
	pubKeyB64 := strings.TrimPrefix(parts[1], "k=")
	if pubKeyB64 != m.PublicKey() {
		t.Fatalf("header key %q != manager PublicKey %q", pubKeyB64, m.PublicKey())
	}

	jwtParts := strings.Split(jwtStr, ".")
	if len(jwtParts) != 3 {
		t.Fatalf("expected 3 JWT segments, got %d", len(jwtParts))
	}

	// Verify JWT header
	hdrBytes, err := base64.RawURLEncoding.DecodeString(jwtParts[0])
	if err != nil {
		t.Fatalf("decode JWT header: %v", err)
	}
	var hdr map[string]string
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		t.Fatalf("unmarshal JWT header: %v", err)
	}
	if hdr["typ"] != "JWT" || hdr["alg"] != "ES256" {
		t.Fatalf("unexpected JWT header: %+v", hdr)
	}

	// Verify JWT claims
	claimsBytes, err := base64.RawURLEncoding.DecodeString(jwtParts[1])
	if err != nil {
		t.Fatalf("decode JWT claims: %v", err)
	}
	var claims struct {
		Aud string `json:"aud"`
		Exp int64  `json:"exp"`
		Sub string `json:"sub"`
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		t.Fatalf("unmarshal JWT claims: %v", err)
	}
	if claims.Aud != "https://fcm.googleapis.com" {
		t.Fatalf("unexpected aud: %q", claims.Aud)
	}
	if claims.Sub != "mailto:owner@example.com" {
		t.Fatalf("unexpected sub: %q", claims.Sub)
	}
	now := time.Now().Unix()
	if claims.Exp < now+11*3600 || claims.Exp > now+13*3600 {
		t.Fatalf("unexpected exp %d (now=%d)", claims.Exp, now)
	}

	// Verify ES256 signature using the advertised uncompressed P-256 public key
	pubBytes, err := base64.RawURLEncoding.DecodeString(pubKeyB64)
	if err != nil || len(pubBytes) != 65 || pubBytes[0] != 0x04 {
		t.Fatalf("invalid uncompressed P-256 public key: len=%d err=%v", len(pubBytes), err)
	}
	ecdsaPub := &ecdsa.PublicKey{
		Curve: elliptic.P256(),
		X:     new(big.Int).SetBytes(pubBytes[1:33]),
		Y:     new(big.Int).SetBytes(pubBytes[33:65]),
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(jwtParts[2])
	if err != nil || len(sigBytes) != 64 {
		t.Fatalf("invalid ES256 signature bytes: len=%d err=%v", len(sigBytes), err)
	}
	r := new(big.Int).SetBytes(sigBytes[:32])
	s := new(big.Int).SetBytes(sigBytes[32:])
	digest := sha256.Sum256([]byte(jwtParts[0] + "." + jwtParts[1]))
	if !ecdsa.Verify(ecdsaPub, digest[:], r, s) {
		t.Fatal("ECDSA P-256 signature verification failed")
	}

	// Invalid endpoint rejected
	if _, err := m.buildVAPIDAuthHeader("not-a-valid-endpoint"); err == nil {
		t.Fatal("expected error for endpoint missing scheme/host")
	}
}

func TestWebPushManager_KeyGenerationAndDiskReload(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "nested", "webpush.json")
	m1, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatalf("NewWebPushManager m1: %v", err)
	}
	pub1 := m1.PublicKey()
	if pub1 == "" {
		t.Fatal("expected non-empty VAPID public key")
	}

	info, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("stat statePath: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected 0600 permissions on webpush.json, got %03o", perm)
	}

	// Persist a subscription
	sub, _, _ := makeTestSubscription(t, "https://push.example/sub/1")
	body, _ := json.Marshal(sub)
	rec := httptest.NewRecorder()
	m1.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("subscribe failed: %d %s", rec.Code, rec.Body.String())
	}

	// Reload into a fresh manager and verify VAPID keypair + subscriptions survived
	m2, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatalf("NewWebPushManager m2: %v", err)
	}
	if m2.PublicKey() != pub1 {
		t.Fatalf("reloaded public key mismatch: got %q want %q", m2.PublicKey(), pub1)
	}
	if m2.privKey.D.Cmp(m1.privKey.D) != 0 {
		t.Fatal("reloaded private scalar mismatch")
	}
	m2.mu.Lock()
	_, exists := m2.subscriptions[sub.Endpoint]
	m2.mu.Unlock()
	if !exists {
		t.Fatal("expected subscription to be reloaded from disk")
	}
}

func TestWebPushHandlers(t *testing.T) {
	var pushStatus int
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Content-Encoding") != "aes128gcm" {
			t.Errorf("unexpected Content-Encoding: %q", r.Header.Get("Content-Encoding"))
		}
		w.WriteHeader(pushStatus)
	}))
	defer pushSrv.Close()

	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	m.httpClient = pushSrv.Client()
	m.allowPrivateEndpoints = true

	// 1. GET /api/push/vapid-key
	rec := httptest.NewRecorder()
	m.HandleVAPIDKey(rec, httptest.NewRequest(http.MethodGet, "/api/push/vapid-key", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for vapid-key, got %d", rec.Code)
	}
	var keyResp map[string]string
	if err := json.NewDecoder(rec.Body).Decode(&keyResp); err != nil || keyResp["publicKey"] != m.PublicKey() {
		t.Fatalf("unexpected vapid-key response: %v err=%v", keyResp, err)
	}

	// 2. POST /api/push/test with no subscriptions -> 404
	rec = httptest.NewRecorder()
	m.HandleTestPush(rec, httptest.NewRequest(http.MethodPost, "/api/push/test", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when no subscriptions registered, got %d", rec.Code)
	}

	// 3. POST /api/push/subscribe validation errors
	badCases := []string{
		`{not-json`,
		`{"endpoint":"http://insecure.example/sub","keys":{"p256dh":"abc","auth":"def"}}`,
		`{"endpoint":"https://push.example/sub","keys":{"p256dh":"","auth":"def"}}`,
		`{"endpoint":"https://push.example/sub","keys":{"p256dh":"abc","auth":""}}`,
	}
	for _, payload := range badCases {
		rec = httptest.NewRecorder()
		m.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", strings.NewReader(payload)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for subscribe payload %s, got %d", payload, rec.Code)
		}
	}

	// 4. POST /api/push/subscribe valid
	sub, _, _ := makeTestSubscription(t, pushSrv.URL+"/send/1")
	subJSON, _ := json.Marshal(sub)
	rec = httptest.NewRecorder()
	m.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", bytes.NewReader(subJSON)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid subscribe, got %d: %s", rec.Code, rec.Body.String())
	}

	// 5. POST /api/push/test happy path (201 from push service)
	pushStatus = http.StatusCreated
	rec = httptest.NewRecorder()
	m.HandleTestPush(rec, httptest.NewRequest(http.MethodPost, "/api/push/test", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for test push, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. POST /api/push/unsubscribe bad JSON -> 400, valid -> 200 and removes sub
	rec = httptest.NewRecorder()
	m.HandleUnsubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/unsubscribe", strings.NewReader("{bad")))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad unsubscribe JSON, got %d", rec.Code)
	}
	unsubJSON, _ := json.Marshal(map[string]string{"endpoint": sub.Endpoint})
	rec = httptest.NewRecorder()
	m.HandleUnsubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/unsubscribe", bytes.NewReader(unsubJSON)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid unsubscribe, got %d", rec.Code)
	}
	m.mu.Lock()
	remaining := len(m.subscriptions)
	m.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected 0 subscriptions after unsubscribe, got %d", remaining)
	}
}

func TestWebPushBroadcastAsync_DeliveryAndPruning(t *testing.T) {
	var (
		mu             sync.Mutex
		receivedPaths  = make(map[string]int)
		receivedCipher []byte
		receivedAuth   string
		doneWg         sync.WaitGroup
	)
	doneWg.Add(3)

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer doneWg.Done()
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		receivedPaths[r.URL.Path]++
		if r.URL.Path == "/push/ok" {
			receivedCipher = body
			receivedAuth = r.Header.Get("Authorization")
		}
		mu.Unlock()

		switch r.URL.Path {
		case "/push/ok":
			w.WriteHeader(http.StatusCreated)
		case "/push/notfound":
			w.WriteHeader(http.StatusNotFound)
		case "/push/gone":
			w.WriteHeader(http.StatusGone)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer pushSrv.Close()

	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	m.httpClient = pushSrv.Client()
	m.allowPrivateEndpoints = true

	subOK, uaPrivOK, authOK := makeTestSubscription(t, pushSrv.URL+"/push/ok")
	sub404, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/notfound")
	sub410, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/gone")

	m.mu.Lock()
	m.subscriptions[subOK.Endpoint] = subOK
	m.subscriptions[sub404.Endpoint] = sub404
	m.subscriptions[sub410.Endpoint] = sub410
	m.mu.Unlock()
	if err := m.save(); err != nil {
		t.Fatal(err)
	}

	wantPayload := WebPushPayload{
		Title:              "Biometric approval needed",
		Body:               "Approve install",
		URL:                "https://sudo.example/r/42",
		Tag:                "qz-sudo-t1",
		RequireInteraction: true,
	}
	m.BroadcastAsync(wantPayload)

	waitDone := make(chan struct{})
	go func() {
		doneWg.Wait()
		close(waitDone)
	}()
	select {
	case <-waitDone:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for BroadcastAsync deliveries")
	}

	// Wait briefly for the background goroutine to finish pruning 404/410 subscriptions
	deadline := time.Now().Add(2 * time.Second)
	for {
		m.mu.Lock()
		n := len(m.subscriptions)
		_, okStillThere := m.subscriptions[subOK.Endpoint]
		m.mu.Unlock()
		if n == 1 && okStillThere {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected 404 and 410 subscriptions to be pruned (leaving 1), got %d", n)
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Verify the decrypted payload received at /push/ok matches wantPayload
	mu.Lock()
	cipherCopy := append([]byte(nil), receivedCipher...)
	authCopy := receivedAuth
	mu.Unlock()

	if !strings.HasPrefix(authCopy, "vapid t=") {
		t.Fatalf("expected VAPID Authorization header, got %q", authCopy)
	}
	plain := decryptWebPushAES128GCM(t, uaPrivOK, authOK, cipherCopy)
	var gotPayload WebPushPayload
	if err := json.Unmarshal(plain, &gotPayload); err != nil {
		t.Fatalf("unmarshal decrypted payload: %v", err)
	}
	if gotPayload != wantPayload {
		t.Fatalf("decrypted payload mismatch:\ngot:  %+v\nwant: %+v", gotPayload, wantPayload)
	}

	// Confirm pruning was persisted to disk as well
	reloaded, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	reloaded.mu.Lock()
	defer reloaded.mu.Unlock()
	if len(reloaded.subscriptions) != 1 {
		t.Fatalf("expected 1 persisted subscription after pruning, got %d", len(reloaded.subscriptions))
	}
	if _, ok := reloaded.subscriptions[subOK.Endpoint]; !ok {
		t.Fatal("expected /push/ok subscription to remain persisted")
	}
}

func TestWebPushCorruptStateNotOverwritten(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"corrupt json", "{not valid json"},
		{"missing keys", `{"vapid_private_d":"","vapid_public":"","subscriptions":[]}`},
		{"invalid key", `{"vapid_private_d":"!!!","vapid_public":"abc","subscriptions":[]}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			statePath := filepath.Join(t.TempDir(), "webpush.json")
			if err := os.WriteFile(statePath, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			m, err := NewWebPushManager("user@example.com", statePath)
			if err == nil || m != nil {
				t.Fatalf("expected error for %s, got m=%v err=%v", tc.name, m, err)
			}
			after, readErr := os.ReadFile(statePath)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if string(after) != tc.body {
				t.Fatalf("webpush.json was overwritten!\ngot:  %q\nwant: %q", string(after), tc.body)
			}
		})
	}
}

func TestWebPushSubscribeSSRFValidation(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}

	// Verify redirects are disabled on default push HTTP client
	if rerr := m.httpClient.CheckRedirect(nil, nil); rerr != http.ErrUseLastResponse {
		t.Fatalf("expected CheckRedirect to return http.ErrUseLastResponse, got %v", rerr)
	}

	// Verify DialContext rejects loopback/link-local/private addresses even if DNS resolves to them
	tr := m.httpClient.Transport.(*http.Transport)
	for _, addr := range []string{"127.0.0.1:443", "169.254.169.254:443", "10.0.0.1:443", "[::1]:443"} {
		if _, derr := tr.DialContext(t.Context(), "tcp", addr); derr == nil || !strings.Contains(derr.Error(), "disallowed IP") {
			t.Fatalf("expected DialContext to block %q, got %v", addr, derr)
		}
	}

	blockedEndpoints := []string{
		"http://fcm.googleapis.com/fcm/send/1",
		"https://127.0.0.1/push",
		"https://127.0.0.1:8443/push",
		"https://169.254.169.254/latest/meta-data/",
		"https://10.0.0.1/push",
		"https://172.16.0.1/push",
		"https://192.168.1.1/push",
		"https://0.0.0.0/push",
		"https://100.64.0.1/push",
		"https://[::1]/push",
		"https://[::ffff:127.0.0.1]/push",
		"https://localhost/push",
		"https://sub.localhost/push",
		"https://user:pass@fcm.googleapis.com/push",
	}
	for _, ep := range blockedEndpoints {
		sub, _, _ := makeTestSubscription(t, ep)
		body, _ := json.Marshal(sub)
		rec := httptest.NewRecorder()
		m.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", bytes.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for blocked endpoint %q, got %d: %s", ep, rec.Code, rec.Body.String())
		}
	}

	// Public HTTPS endpoint still accepted
	validSub, _, _ := makeTestSubscription(t, "https://fcm.googleapis.com/fcm/send/token-ok")
	body, _ := json.Marshal(validSub)
	rec := httptest.NewRecorder()
	m.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid public endpoint, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestWebPushBroadcastAsync_SlowSubscriberDoesNotStarveFast(t *testing.T) {
	fastDelivered := make(chan struct{})
	releaseSlow := make(chan struct{})
	var fastOnce sync.Once
	var allDone sync.WaitGroup
	allDone.Add(4)

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer allDone.Done()
		switch r.URL.Path {
		case "/push/slow":
			<-releaseSlow
			w.WriteHeader(http.StatusCreated)
		case "/push/fast":
			fastOnce.Do(func() { close(fastDelivered) })
			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer pushSrv.Close()

	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	m.httpClient = pushSrv.Client()
	m.allowPrivateEndpoints = true

	// Register slow subscribers first to verify fan-out runs concurrently.
	for i := range 3 {
		slowSub, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/slow?i="+string(rune('0'+i)))
		m.mu.Lock()
		m.subscriptions[slowSub.Endpoint] = slowSub
		m.mu.Unlock()
	}
	fastSub, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/fast")
	m.mu.Lock()
	m.subscriptions[fastSub.Endpoint] = fastSub
	m.mu.Unlock()

	m.BroadcastAsync(WebPushPayload{Title: "Quartz Mail", Body: "New mail"})

	select {
	case <-fastDelivered:
	case <-time.After(2 * time.Second):
		close(releaseSlow)
		t.Fatal("fast subscriber stalled behind slow subscriber")
	}
	close(releaseSlow)
	doneCh := make(chan struct{})
	go func() {
		allDone.Wait()
		close(doneCh)
	}()
	select {
	case <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for slow subscribers to finish after release")
	}
}

func TestWebPushHandleTestPush_ConcurrentDelivery(t *testing.T) {
	fastDelivered := make(chan struct{})
	releaseSlow := make(chan struct{})
	var fastOnce sync.Once

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/push/slow":
			select {
			case <-releaseSlow:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusCreated)
		case "/push/fast":
			fastOnce.Do(func() { close(fastDelivered) })
			w.WriteHeader(http.StatusCreated)
		default:
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer pushSrv.Close()

	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	m.httpClient = pushSrv.Client()
	m.allowPrivateEndpoints = true

	slowSub, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/slow")
	fastSub, _, _ := makeTestSubscription(t, pushSrv.URL+"/push/fast")
	m.mu.Lock()
	m.subscriptions[slowSub.Endpoint] = slowSub
	m.subscriptions[fastSub.Endpoint] = fastSub
	m.mu.Unlock()

	done := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		m.HandleTestPush(rec, httptest.NewRequest(http.MethodPost, "/api/push/test", nil))
		done <- rec.Code
	}()

	select {
	case <-fastDelivered:
		close(releaseSlow)
	case <-time.After(2 * time.Second):
		close(releaseSlow)
		t.Fatal("HandleTestPush fast subscriber stalled behind slow subscriber")
	}
	if code := <-done; code != http.StatusOK {
		t.Fatalf("expected 200 from HandleTestPush, got %d", code)
	}
}

func TestWebPushSave_ConcurrentOrderingAndReads(t *testing.T) {
	statePath := filepath.Join(t.TempDir(), "webpush.json")
	m, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	m.allowPrivateEndpoints = true

	const n = 20
	var wg sync.WaitGroup
	wg.Add(n + 1)
	for i := range n {
		go func(idx int) {
			defer wg.Done()
			sub, _, _ := makeTestSubscription(t, "https://fcm.googleapis.com/fcm/send/sub-"+string(rune('a'+idx)))
			body, _ := json.Marshal(sub)
			rec := httptest.NewRecorder()
			m.HandleSubscribe(rec, httptest.NewRequest(http.MethodPost, "/api/push/subscribe", bytes.NewReader(body)))
			if rec.Code != http.StatusOK {
				t.Errorf("subscribe %d failed: %d", idx, rec.Code)
			}
		}(i)
	}
	go func() {
		defer wg.Done()
		for range 50 {
			if m.PublicKey() == "" {
				t.Error("expected non-empty public key")
			}
		}
	}()
	wg.Wait()

	reloaded, err := NewWebPushManager("user@example.com", statePath)
	if err != nil {
		t.Fatal(err)
	}
	reloaded.mu.Lock()
	got := len(reloaded.subscriptions)
	reloaded.mu.Unlock()
	if got != n {
		t.Fatalf("expected %d persisted subscriptions after concurrent subscribes, got %d", n, got)
	}
}
