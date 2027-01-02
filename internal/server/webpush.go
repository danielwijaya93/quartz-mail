package server

import (
	"bytes"
	"context"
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
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// PushSubscription matches the browser PushSubscription.toJSON() payload.
type PushSubscription struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		P256dh string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

// WebPushPayload is the JSON body delivered to public/sw.js push event listener.
type WebPushPayload struct {
	Title              string `json:"title"`
	Body               string `json:"body"`
	URL                string `json:"url,omitempty"`
	Tag                string `json:"tag,omitempty"`
	RequireInteraction bool   `json:"requireInteraction,omitempty"`
}

type webPushDiskState struct {
	VAPIDPrivateD string             `json:"vapid_private_d"` // base64url raw 32-byte scalar
	VAPIDPublic   string             `json:"vapid_public"`    // base64url 65-byte uncompressed point
	Subscriptions []PushSubscription `json:"subscriptions"`
}

const (
	maxConcurrentPushDeliveries = 8
	perSubscriberPushTimeout    = 10 * time.Second
)

// WebPushManager manages VAPID keys, browser subscriptions, and RFC 8291
// aes128gcm encrypted Web Push delivery using pure Go 1.24 stdlib.
type WebPushManager struct {
	statePath             string
	subject               string
	httpClient            *http.Client
	allowPrivateEndpoints bool

	saveMu        sync.Mutex
	mu            sync.Mutex
	privKey       *ecdsa.PrivateKey
	pubKeyB64     string
	subscriptions map[string]PushSubscription
}

var (
	cgnatPrefix    = netip.MustParsePrefix("100.64.0.0/10")
	thisHostPrefix = netip.MustParsePrefix("0.0.0.0/8")
)

func isBlockedPushIP(addr netip.Addr) bool {
	if !addr.IsValid() || addr.Zone() != "" {
		return true
	}
	addr = addr.Unmap()
	if addr.IsLoopback() ||
		addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() ||
		addr.IsUnspecified() {
		return true
	}
	return cgnatPrefix.Contains(addr) || thisHostPrefix.Contains(addr)
}

func validatePushEndpoint(raw string, allowPrivate bool) error {
	if !strings.HasPrefix(raw, "https://") {
		return fmt.Errorf("push endpoint must use https://")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return fmt.Errorf("invalid push endpoint URL")
	}
	if allowPrivate {
		return nil
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return fmt.Errorf("disallowed push endpoint host")
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if isBlockedPushIP(addr) {
			return fmt.Errorf("disallowed push endpoint IP address")
		}
	}
	return nil
}

func newPushHTTPClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("push endpoint host resolved to no addresses")
		}
		allowed := make([]netip.Addr, 0, len(addrs))
		for _, addr := range addrs {
			if isBlockedPushIP(addr) {
				return nil, fmt.Errorf("push endpoint resolved to disallowed IP address")
			}
			allowed = append(allowed, addr)
		}
		var lastErr error
		for _, addr := range allowed {
			conn, derr := dialer.DialContext(ctx, network, net.JoinHostPort(addr.String(), port))
			if derr == nil {
				return conn, nil
			}
			lastErr = derr
		}
		return nil, lastErr
	}
	return &http.Client{
		Timeout:   10 * time.Second,
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func resolveWebPushStatePath() string {
	if dir := strings.TrimSpace(os.Getenv("QUARTZ_MAIL_STATE_DIR")); dir != "" {
		return filepath.Join(dir, "webpush.json")
	}
	candidates := []string{"/var/lib/quartz-mail"}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, ".local", "share", "quartz-mail"))
	}
	candidates = append(candidates, "/tmp/quartz-mail")
	for _, dir := range candidates {
		if err := os.MkdirAll(dir, 0o700); err == nil {
			probe := filepath.Join(dir, ".write-probe")
			if f, err := os.OpenFile(probe, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600); err == nil {
				_ = f.Close()
				_ = os.Remove(probe)
				return filepath.Join(dir, "webpush.json")
			}
		}
	}
	return filepath.Join(os.TempDir(), "quartz-mail-webpush.json")
}

// NewWebPushManager loads or generates VAPID keys and existing subscriptions.
func NewWebPushManager(accountEmail, statePath string) (*WebPushManager, error) {
	if strings.TrimSpace(statePath) == "" {
		statePath = resolveWebPushStatePath()
	}
	subj := "mailto:admin@localhost"
	if e := strings.TrimSpace(accountEmail); e != "" {
		subj = "mailto:" + e
	}
	m := &WebPushManager{
		statePath:     statePath,
		subject:       subj,
		httpClient:    newPushHTTPClient(),
		subscriptions: make(map[string]PushSubscription),
	}
	if err := m.loadOrInit(); err != nil {
		return nil, err
	}
	return m, nil
}

func (m *WebPushManager) loadOrInit() error {
	raw, err := os.ReadFile(m.statePath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("read webpush state %s: %w", m.statePath, err)
		}
	} else {
		var disk webPushDiskState
		if err := json.Unmarshal(raw, &disk); err != nil {
			return fmt.Errorf("parse webpush state %s: %w", m.statePath, err)
		}
		if disk.VAPIDPrivateD == "" || disk.VAPIDPublic == "" {
			return fmt.Errorf("invalid webpush state %s: missing VAPID keys", m.statePath)
		}
		priv, perr := parseVAPIDPrivateKey(disk.VAPIDPrivateD)
		if perr != nil {
			return fmt.Errorf("parse VAPID private key in %s: %w", m.statePath, perr)
		}
		m.privKey = priv
		m.pubKeyB64 = disk.VAPIDPublic
		for _, sub := range disk.Subscriptions {
			if sub.Endpoint != "" && sub.Keys.P256dh != "" && sub.Keys.Auth != "" {
				m.subscriptions[sub.Endpoint] = sub
			}
		}
		return nil
	}
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fmt.Errorf("generate vapid key: %w", err)
	}
	ecdhKey, err := priv.ECDH()
	if err != nil {
		return fmt.Errorf("vapid ecdh key: %w", err)
	}
	m.privKey = priv
	m.pubKeyB64 = base64.RawURLEncoding.EncodeToString(ecdhKey.PublicKey().Bytes())
	return m.save()
}

func parseVAPIDPrivateKey(dB64 string) (*ecdsa.PrivateKey, error) {
	dBytes, err := base64.RawURLEncoding.DecodeString(dB64)
	if err != nil {
		return nil, err
	}
	ecdhPriv, err := ecdh.P256().NewPrivateKey(dBytes)
	if err != nil {
		return nil, err
	}
	pubBytes := ecdhPriv.PublicKey().Bytes()
	if len(pubBytes) != 65 || pubBytes[0] != 0x04 {
		return nil, fmt.Errorf("invalid P-256 public key")
	}
	return &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(pubBytes[1:33]),
			Y:     new(big.Int).SetBytes(pubBytes[33:65]),
		},
		D: new(big.Int).SetBytes(dBytes),
	}, nil
}

func (m *WebPushManager) snapshotDiskStateLocked() (webPushDiskState, error) {
	ecdhKey, err := m.privKey.ECDH()
	if err != nil {
		return webPushDiskState{}, err
	}
	subs := make([]PushSubscription, 0, len(m.subscriptions))
	for _, s := range m.subscriptions {
		subs = append(subs, s)
	}
	return webPushDiskState{
		VAPIDPrivateD: base64.RawURLEncoding.EncodeToString(ecdhKey.Bytes()),
		VAPIDPublic:   m.pubKeyB64,
		Subscriptions: subs,
	}, nil
}

func (m *WebPushManager) writeDiskState(disk webPushDiskState) error {
	data, err := json.MarshalIndent(disk, "", "  ")
	if err != nil {
		return err
	}
	_ = os.MkdirAll(filepath.Dir(m.statePath), 0o700)
	tmp := m.statePath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.statePath)
}

// save snapshots state under m.mu and writes it to disk serialized by saveMu
// so file I/O never blocks m.mu readers and concurrent saves stay ordered.
func (m *WebPushManager) save() error {
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.Lock()
	disk, err := m.snapshotDiskStateLocked()
	m.mu.Unlock()
	if err != nil {
		return err
	}
	return m.writeDiskState(disk)
}

func (m *WebPushManager) pruneSubscription(endpoint string) {
	m.saveMu.Lock()
	defer m.saveMu.Unlock()
	m.mu.Lock()
	_, ok := m.subscriptions[endpoint]
	if !ok {
		m.mu.Unlock()
		return
	}
	disk, err := m.snapshotDiskStateLocked()
	m.mu.Unlock()
	if err == nil {
		filtered := disk.Subscriptions[:0]
		for _, s := range disk.Subscriptions {
			if s.Endpoint != endpoint {
				filtered = append(filtered, s)
			}
		}
		disk.Subscriptions = filtered
		if saveErr := m.writeDiskState(disk); saveErr != nil {
			log.Printf("webpush: save after prune failed: %v", saveErr)
		}
	} else {
		log.Printf("webpush: snapshot after prune failed: %v", err)
	}
	m.mu.Lock()
	delete(m.subscriptions, endpoint)
	m.mu.Unlock()
}

// PublicKey returns the base64url-encoded uncompressed VAPID P-256 public key.
func (m *WebPushManager) PublicKey() string {
	if m == nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.pubKeyB64
}

func (m *WebPushManager) HandleVAPIDKey(w http.ResponseWriter, _ *http.Request) {
	writeStatusJSON(w, http.StatusOK, map[string]string{"publicKey": m.PublicKey()})
}

func (m *WebPushManager) HandleSubscribe(w http.ResponseWriter, r *http.Request) {
	var sub PushSubscription
	if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&sub); err != nil {
		writeStatusJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	if err := validatePushEndpoint(sub.Endpoint, m.allowPrivateEndpoints); err != nil || sub.Keys.P256dh == "" || sub.Keys.Auth == "" {
		writeStatusJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid push subscription"})
		return
	}
	m.mu.Lock()
	m.subscriptions[sub.Endpoint] = sub
	m.mu.Unlock()
	if err := m.save(); err != nil {
		log.Printf("webpush: save subscription failed: %v", err)
	}
	writeStatusJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (m *WebPushManager) HandleUnsubscribe(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Endpoint string `json:"endpoint"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body); err != nil {
		writeStatusJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid json"})
		return
	}
	m.mu.Lock()
	delete(m.subscriptions, body.Endpoint)
	m.mu.Unlock()
	if err := m.save(); err != nil {
		log.Printf("webpush: save unsubscribe failed: %v", err)
	}
	writeStatusJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type pushDeliveryResult struct {
	sent    int
	lastErr string
}

func (m *WebPushManager) deliverAll(parentCtx context.Context, subs []PushSubscription, rawPayload []byte, logErrors bool) pushDeliveryResult {
	if len(subs) == 0 {
		return pushDeliveryResult{}
	}
	workers := len(subs)
	if workers > maxConcurrentPushDeliveries {
		workers = maxConcurrentPushDeliveries
	}
	jobs := make(chan PushSubscription, len(subs))
	for _, sub := range subs {
		jobs <- sub
	}
	close(jobs)

	var (
		mu  sync.Mutex
		res pushDeliveryResult
		wg  sync.WaitGroup
	)
	wg.Add(workers)
	for range workers {
		go func() {
			defer wg.Done()
			for sub := range jobs {
				ctx, cancel := context.WithTimeout(parentCtx, perSubscriberPushTimeout)
				status, err := m.sendOne(ctx, sub, rawPayload)
				cancel()
				if err != nil {
					if logErrors {
						log.Printf("webpush: send failed (%d): %v", status, err)
					}
					mu.Lock()
					res.lastErr = err.Error()
					mu.Unlock()
					if status == http.StatusNotFound || status == http.StatusGone {
						m.pruneSubscription(sub.Endpoint)
					}
					continue
				}
				mu.Lock()
				res.sent++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return res
}

func (m *WebPushManager) HandleTestPush(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	subs := make([]PushSubscription, 0, len(m.subscriptions))
	for _, s := range m.subscriptions {
		subs = append(subs, s)
	}
	m.mu.Unlock()
	if len(subs) == 0 {
		writeStatusJSON(w, http.StatusNotFound, map[string]any{"ok": false, "error": "no push subscriptions registered"})
		return
	}
	rawPayload, _ := json.Marshal(WebPushPayload{
		Title: "Quartz Mail",
		Body:  "Push notifications are active on this device.",
		Tag:   "quartz-mail-test",
	})
	res := m.deliverAll(r.Context(), subs, rawPayload, false)
	if res.sent == 0 {
		writeStatusJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": res.lastErr})
		return
	}
	writeStatusJSON(w, http.StatusOK, map[string]any{"ok": true, "sent": res.sent})
}

// BroadcastAsync sends payload to all registered browser push subscriptions in the background.
func (m *WebPushManager) BroadcastAsync(payload WebPushPayload) {
	if m == nil {
		return
	}
	m.mu.Lock()
	if len(m.subscriptions) == 0 {
		m.mu.Unlock()
		return
	}
	subs := make([]PushSubscription, 0, len(m.subscriptions))
	for _, s := range m.subscriptions {
		subs = append(subs, s)
	}
	m.mu.Unlock()

	rawPayload, err := json.Marshal(payload)
	if err != nil {
		return
	}

	go func() {
		res := m.deliverAll(context.Background(), subs, rawPayload, true)
		if res.sent > 0 {
			log.Printf("webpush: delivered %q to %d/%d subscriber(s)", payload.Title, res.sent, len(subs))
		}
	}()
}

func (m *WebPushManager) sendOne(ctx context.Context, sub PushSubscription, plaintext []byte) (int, error) {
	if err := validatePushEndpoint(sub.Endpoint, m.allowPrivateEndpoints); err != nil {
		return 0, err
	}
	body, err := encryptWebPushAES128GCM(sub.Keys.P256dh, sub.Keys.Auth, plaintext)
	if err != nil {
		return 0, err
	}
	authHeader, err := m.buildVAPIDAuthHeader(sub.Endpoint)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", authHeader)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", "300")
	req.Header.Set("Urgency", "high")

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 200))
		return resp.StatusCode, fmt.Errorf("push endpoint HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	return resp.StatusCode, nil
}

func (m *WebPushManager) buildVAPIDAuthHeader(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid push endpoint")
	}
	aud := u.Scheme + "://" + u.Host
	headerJSON := `{"typ":"JWT","alg":"ES256"}`
	claimsJSON, _ := json.Marshal(map[string]any{
		"aud": aud,
		"exp": time.Now().Add(12 * time.Hour).Unix(),
		"sub": m.subject,
	})
	signingInput := base64.RawURLEncoding.EncodeToString([]byte(headerJSON)) + "." +
		base64.RawURLEncoding.EncodeToString(claimsJSON)

	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, m.privKey, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	jwt := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
	return fmt.Sprintf("vapid t=%s, k=%s", jwt, m.pubKeyB64), nil
}

func decodeBase64Flexible(s string) ([]byte, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(s), "=")
	if b, err := base64.RawURLEncoding.DecodeString(trimmed); err == nil {
		return b, nil
	}
	return base64.RawStdEncoding.DecodeString(trimmed)
}

// encryptWebPushAES128GCM encrypts plaintext according to RFC 8291 (aes128gcm).
func encryptWebPushAES128GCM(uaPublicB64, authSecretB64 string, plaintext []byte) ([]byte, error) {
	uaPubBytes, err := decodeBase64Flexible(uaPublicB64)
	if err != nil {
		return nil, fmt.Errorf("decode p256dh: %w", err)
	}
	authSecret, err := decodeBase64Flexible(authSecretB64)
	if err != nil {
		return nil, fmt.Errorf("decode auth: %w", err)
	}
	uaPub, err := ecdh.P256().NewPublicKey(uaPubBytes)
	if err != nil {
		return nil, fmt.Errorf("parse p256dh: %w", err)
	}
	asPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	asPubBytes := asPriv.PublicKey().Bytes()

	sharedSecret, err := asPriv.ECDH(uaPub)
	if err != nil {
		return nil, err
	}

	// RFC 8291 §3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\x00" || ua_public || as_public, L=32)
	keyInfo := make([]byte, 0, len("WebPush: info\x00")+len(uaPubBytes)+len(asPubBytes))
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, uaPubBytes...)
	keyInfo = append(keyInfo, asPubBytes...)
	ikm, err := hkdf.Key(sha256.New, sharedSecret, authSecret, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}

	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}

	// RFC 8188 §2.2-2.3: CEK (16 bytes) and Nonce (12 bytes)
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}

	// RFC 8188 single final record: plaintext || 0x02
	record := make([]byte, len(plaintext)+1)
	copy(record, plaintext)
	record[len(plaintext)] = 0x02
	ciphertext := gcm.Seal(nil, nonce, record, nil)

	// Header: salt (16) || rs (4, uint32 BE) || idlen (1) || keyid (65)
	rs := uint32(4096)
	out := make([]byte, 0, 16+4+1+len(asPubBytes)+len(ciphertext))
	out = append(out, salt...)
	rsBuf := make([]byte, 4)
	binary.BigEndian.PutUint32(rsBuf, rs)
	out = append(out, rsBuf...)
	out = append(out, byte(len(asPubBytes)))
	out = append(out, asPubBytes...)
	out = append(out, ciphertext...)
	return out, nil
}
