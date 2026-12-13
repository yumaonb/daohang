package main

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/argon2"
)

func randomSecret(t *testing.T) string {
	t.Helper()
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func testHash(t *testing.T, password string) *passwordHash {
	t.Helper()
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		t.Fatal(err)
	}
	return &passwordHash{salt: salt, hash: argon2.IDKey([]byte(password), salt, 1, 65536, 4, 32)}
}

func phcFromHash(ph *passwordHash) string {
	return "$argon2id$v=19$m=65536,t=1,p=4$" +
		base64.RawStdEncoding.EncodeToString(ph.salt) + "$" +
		base64.RawStdEncoding.EncodeToString(ph.hash)
}

func solveLoginProof(t *testing.T, challenge loginChallenge) string {
	t.Helper()
	for nonce := 0; nonce < 1<<20; nonce++ {
		proof := challenge.token + ":" + strconv.Itoa(nonce)
		if validLoginProof(challenge, proof) {
			return proof
		}
	}
	t.Fatal("failed to solve test challenge")
	return ""
}

func TestPasswordHashFormatAndVerification(t *testing.T) {
	password := randomSecret(t)
	ph := testHash(t, password)
	encoded := phcFromHash(ph)
	parsed, err := parsePasswordHash(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if !verifyPassword(parsed, password) {
		t.Fatal("correct password rejected")
	}
	if verifyPassword(parsed, password+"x") {
		t.Fatal("incorrect password accepted")
	}
	for name, value := range map[string]string{
		"single quoted": "'" + encoded + "'",
		"double quoted": `"` + encoded + `"`,
		"padded quoted": " \t' " + encoded + " ' \r\n",
	} {
		t.Run(name, func(t *testing.T) {
			parsed, err := parsePasswordHash(value)
			if err != nil {
				t.Fatal(err)
			}
			if !verifyPassword(parsed, password) {
				t.Fatal("correct password rejected")
			}
		})
	}
	if _, err := parsePasswordHash("$argon2id$v=19$m=32,t=1,p=4$YWJjZA==$YWJjZA=="); err == nil {
		t.Fatal("weak parameters accepted")
	}
	for _, value := range []string{"'" + encoded, encoded + "'", `"` + encoded, encoded + `"`} {
		if _, err := parsePasswordHash(value); err == nil {
			t.Fatal("malformed surrounding quote accepted")
		}
	}
}

func TestSessionTimeoutRevocationAndHashedStorage(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}

	base := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	store := &sessionStore{sessions: make(map[string]*sessionRecord)}
	token, err := store.create(base, "192.0.2.10", "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0")
	if err != nil {
		t.Fatal(err)
	}
	if token == "" {
		t.Fatal("empty token")
	}
	store.mu.RLock()
	for key := range store.sessions {
		if key == token {
			t.Fatal("session store contains the raw token")
		}
	}
	store.mu.RUnlock()

	persistedData, err := os.ReadFile(sessionsPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(persistedData, []byte(token)) {
		t.Fatal("sessions.json contains the raw token")
	}
	var persisted []persistedSession
	if err := json.Unmarshal(persistedData, &persisted); err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256([]byte(token))
	if len(persisted) != 1 || persisted[0].TokenHash != hex.EncodeToString(hash[:]) ||
		persisted[0].IP != "192.0.2.10" || persisted[0].SessionID != hex.EncodeToString(hash[:])[:sessionIDLength] {
		t.Fatalf("unexpected persisted session: %+v", persisted)
	}

	if ok, _, err := store.validate(token, defaultSessionDays, base.Add(30*time.Second)); !ok || err != nil {
		t.Fatalf("active session rejected: %t %v", ok, err)
	}
	persistedData, err = os.ReadFile(sessionsPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(persistedData, &persisted); err != nil {
		t.Fatal(err)
	}
	if !persisted[0].LastUsed.Equal(base) {
		t.Fatal("lastUsed was persisted within one minute")
	}

	renewedAt := base.Add(61 * time.Second)
	if ok, _, err := store.validate(token, defaultSessionDays, renewedAt); !ok || err != nil {
		t.Fatalf("session rejected during sliding renewal: %t %v", ok, err)
	}
	persistedData, err = os.ReadFile(sessionsPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(persistedData, &persisted); err != nil {
		t.Fatal(err)
	}
	if !persisted[0].LastUsed.Equal(renewedAt) {
		t.Fatal("lastUsed was not persisted after one minute")
	}

	reloaded, err := newSessionStore()
	if err != nil {
		t.Fatal(err)
	}
	if ok, _, err := reloaded.validate(token, defaultSessionDays, renewedAt.Add(10000*time.Hour)); ok || err != nil {
		t.Fatal("expired session accepted after reload")
	}

	expiryBase := renewedAt.Add(time.Minute)
	token2, err := store.create(expiryBase, "198.51.100.2", "curl/8.0")
	if err != nil {
		t.Fatal(err)
	}
	if ok, _, err := store.validate(token2, 1, expiryBase.Add(25*time.Hour)); ok || err != nil {
		t.Fatal("expired session accepted")
	}

	token3, err := store.create(expiryBase, "203.0.113.3", "Mozilla/5.0 Safari/605.1.15")
	if err != nil {
		t.Fatal(err)
	}
	if ok, _, err := store.validate(token3, 1, expiryBase.Add(10*time.Hour)); !ok || err != nil {
		t.Fatal("active session rejected")
	}
	if err := store.revoke(token3); err != nil {
		t.Fatal(err)
	}
	if ok, _, err := store.validate(token3, defaultSessionDays, expiryBase.Add(11*time.Hour)); ok || err != nil {
		t.Fatal("revoked session accepted")
	}
}

func TestLoadEnvFile(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()

	tmp := t.TempDir()
	if err := os.Chdir(tmp); err != nil {
		t.Fatal(err)
	}
	if err := loadEnvFile(); err != nil {
		t.Fatalf("missing .env should be optional: %v", err)
	}
	t.Setenv("DAOHANG_ENV_TEST_EXISTING", "process")
	const fileKey = "DAOHANG_ENV_TEST_FROM_FILE"
	oldValue, existed := os.LookupEnv(fileKey)
	if err := os.Unsetenv(fileKey); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if existed {
			_ = os.Setenv(fileKey, oldValue)
		} else {
			_ = os.Unsetenv(fileKey)
		}
	})
	if err := os.WriteFile(".env", []byte(
		"DAOHANG_ENV_TEST_EXISTING=file\nDAOHANG_ENV_TEST_FROM_FILE=loaded\n",
	), 0600); err != nil {
		t.Fatal(err)
	}
	if err := loadEnvFile(); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("DAOHANG_ENV_TEST_EXISTING"); got != "process" {
		t.Fatalf(".env overwrote process environment: %q", got)
	}
	if got := os.Getenv(fileKey); got != "loaded" {
		t.Fatalf(".env value was not loaded: %q", got)
	}
}

func TestLoginLimiterAndCleanup(t *testing.T) {
	l := &loginLimiter{ips: make(map[string]loginAttempt)}
	base := time.Now()
	for i := 0; i < ipFailureLimit-1; i++ {
		l.recordFailure("192.0.2.1", base.Add(time.Duration(i)*time.Second))
	}
	if l.blocked("192.0.2.1", base.Add(10*time.Second)) {
		t.Fatal("IP blocked before reaching threshold")
	}
	l.recordSuccess("192.0.2.1")
	if len(l.ips) != 0 {
		t.Fatal("successful login did not clear failures")
	}
	for i := 0; i < ipFailureLimit; i++ {
		l.recordFailure("192.0.2.1", base.Add(time.Duration(i)*time.Second))
	}
	if !l.blocked("192.0.2.1", base.Add(time.Minute)) {
		t.Fatal("IP not blocked after reaching threshold")
	}
	l.mu.Lock()
	l.cleanupLocked(base.Add(loginLockWindow + 2*time.Minute))
	if len(l.ips) != 0 {
		t.Fatal("expired IP entry was not cleaned")
	}
	l.mu.Unlock()

	for _, ip := range []string{"198.51.100.1", "198.51.100.2", "203.0.113.4"} {
		l.recordFailure(ip, base.Add(time.Second))
	}
	if l.blocked("203.0.113.9", base.Add(time.Minute)) {
		t.Fatal("failures from other IPs blocked an unrelated IP")
	}
	if !l.challengeRequired("203.0.113.9", base.Add(time.Minute)) {
		t.Fatal("failures from several IPs did not raise the global challenge threshold")
	}
	if l.blocked("203.0.113.9", base.Add(time.Minute)) {
		t.Fatal("the global challenge threshold must not globally lock logins")
	}
	l.recordSuccess("192.0.2.1")
	if l.challengeRequired("203.0.113.9", base.Add(time.Minute)) {
		t.Fatal("successful login did not clear the global challenge threshold")
	}
}

func TestGlobalFailuresRequireChallengeForFreshIP(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	s := &server{
		store: &store{
			nav: Navigation{Categories: []Category{}},
			cfg: Config{SessionTimeoutDays: defaultSessionDays, SiteTitle: defaultSiteTitle, PasswordEnabled: true},
		},
		password:    &passwordHash{},
		siteOrigins: []string{"https://nav.example.com"},
		sessions:    &sessionStore{sessions: make(map[string]*sessionRecord)},
		limiter:     &loginLimiter{ips: make(map[string]loginAttempt)},
	}
	for _, ip := range []string{"198.51.100.1", "198.51.100.2", "203.0.113.4"} {
		s.limiter.recordFailure(ip, now)
	}

	req := httptest.NewRequest(http.MethodPost, "https://nav.example.com/api/login", strings.NewReader(`{"password":"wrong"}`))
	req.RemoteAddr = "203.0.113.9:4321"
	req.Header.Set("Origin", "https://nav.example.com")
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.route(w, req)
	if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), `"challenge"`) {
		t.Fatalf("fresh IP was not challenged after global failures: %d %s", w.Code, w.Body.String())
	}
}

func TestLoginQueueAndChallengeProof(t *testing.T) {
	s := &server{loginSlots: make(chan struct{}, loginQueueSize)}
	for i := 0; i < loginQueueSize; i++ {
		if !s.acquireLoginSlot() {
			t.Fatalf("slot %d should be available", i)
		}
	}
	if s.acquireLoginSlot() {
		t.Fatal("queue accepted more than one executing and two waiting logins")
	}
	for i := 0; i < loginQueueSize; i++ {
		s.releaseLoginSlot()
	}

	now := time.Now()
	challenge := loginChallenge{
		token:      "test-token",
		ip:         "192.0.2.1",
		difficulty: 8,
		expires:    now.Add(time.Minute),
	}
	proof := solveLoginProof(t, challenge)
	if !validLoginProof(challenge, proof) {
		t.Fatal("valid proof rejected")
	}
	if validLoginProof(challenge, challenge.token+":abc") {
		t.Fatal("non-numeric nonce accepted")
	}
	if validLoginProof(challenge, "wrong:0") {
		t.Fatal("proof for another challenge accepted")
	}

	store := newLoginChallengeStore()
	store.byIP[challenge.ip] = challenge
	if store.verifyAndConsume("198.51.100.2", challenge.token, proof, now) {
		t.Fatal("challenge accepted from another IP")
	}
	if !store.verifyAndConsume(challenge.ip, challenge.token, proof, now) {
		t.Fatal("valid challenge rejected")
	}
	if store.verifyAndConsume(challenge.ip, challenge.token, proof, now) {
		t.Fatal("challenge accepted more than once")
	}

	expired := challenge
	expired.token = "expired-token"
	expired.expires = now.Add(-time.Second)
	store.byIP[expired.ip] = expired
	expiredProof := solveLoginProof(t, expired)
	if store.verifyAndConsume(expired.ip, expired.token, expiredProof, now) {
		t.Fatal("expired challenge accepted")
	}
}

func TestLoginChallengeIssueLimits(t *testing.T) {
	now := time.Now()
	store := newLoginChallengeStore()
	first, err := store.issue("192.0.2.1", now)
	if err != nil || first.Token == "" {
		t.Fatalf("issue failed: %+v %v", first, err)
	}
	second, err := store.issue("192.0.2.1", now.Add(time.Second))
	if err != nil || second.Token != first.Token {
		t.Fatal("challenge for an IP was replaced before expiry")
	}
	for i := 0; i < maxChallenges-1; i++ {
		ip := "198.51." + strconv.Itoa(i/256) + "." + strconv.Itoa(i%256)
		store.byIP[ip] = loginChallenge{token: ip, expires: now.Add(time.Minute)}
	}
	full, err := store.issue("203.0.113.9", now)
	if err != nil || full.Token == "" {
		t.Fatalf("full challenge store did not issue after eviction: %+v %v", full, err)
	}
	if len(store.byIP) != maxChallenges {
		t.Fatalf("challenge store exceeded its bound: %d", len(store.byIP))
	}
	if _, err := store.issue("203.0.113.9", now.Add(2*time.Minute)); err != nil {
		t.Fatalf("expired challenges were not cleaned: %v", err)
	}
}

func TestValidationOriginAndProxyIP(t *testing.T) {
	valid := Navigation{Categories: []Category{{Name: "工具", Bookmarks: []Bookmark{{Name: "Example", URL: "https://example.com", Icon: "home_1"}}}}}
	if err := validateNavigation(valid); err != nil {
		t.Fatalf("valid navigation rejected: %v", err)
	}
	for _, bad := range []Navigation{
		{Categories: []Category{{Name: "", Bookmarks: []Bookmark{}}}},
		{Categories: []Category{{Name: "x", Bookmarks: []Bookmark{{Name: "x", URL: "javascript:alert(1)"}}}}},
		{Categories: []Category{{Name: "x", Bookmarks: []Bookmark{{Name: "x", URL: "https://example.com", Icon: "bad icon"}}}}},
		{Categories: []Category{{Name: "x", Bookmarks: []Bookmark{{Name: "x", URL: "https://example.com", Description: strings.Repeat("a", maxDescriptionRunes+1)}}}}},
	} {
		if err := validateNavigation(bad); err == nil {
			t.Fatal("invalid navigation accepted")
		}
	}
	if err := validateConfig(Config{SessionTimeoutDays: 3651, SiteTitle: "x"}); err == nil {
		t.Fatal("invalid config accepted")
	}
	if err := validateConfig(Config{SessionTimeoutDays: 0, SiteTitle: "x"}); err == nil {
		t.Fatal("zero session timeout accepted")
	}
	if err := validateConfig(Config{SessionTimeoutDays: 30, SiteTitle: "x"}); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	origin, err := normalizeSiteOrigin("https://nav.example.com/")
	if err != nil || origin != "https://nav.example.com" {
		t.Fatalf("origin normalization failed: %q %v", origin, err)
	}
	if originMatches("", origin) || !originMatches("https://NAV.example.com", origin) || originMatches("http://nav.example.com", origin) {
		t.Fatal("origin comparison incorrect")
	}
	origins, err := normalizeSiteOrigins("https://nav.example.com/, https://backup.example.com,https://NAV.example.com")
	if err != nil {
		t.Fatalf("origin list normalization failed: %v", err)
	}
	if len(origins) != 2 || origins[0] != "https://nav.example.com" || origins[1] != "https://backup.example.com" {
		t.Fatalf("origin list normalization returned %v", origins)
	}
	if originMatchesAny("https://evil.example.com", origins) {
		t.Fatal("unlisted origin accepted")
	}
	if !originMatchesAny("https://BACKUP.example.com", origins) {
		t.Fatal("listed alternate origin rejected")
	}
	if _, err := normalizeSiteOrigins("https://nav.example.com,"); err == nil {
		t.Fatal("empty origin entry accepted")
	}
	t.Setenv("SITE_ORIGINS", "")
	t.Setenv("SITE_ORIGIN", "https://legacy.example.com/")
	configured, err := configuredSiteOrigins()
	if err != nil || len(configured) != 1 || configured[0] != "https://legacy.example.com" {
		t.Fatalf("legacy origin fallback failed: %v %v", configured, err)
	}
	t.Setenv("SITE_ORIGINS", "https://nav.example.com,https://backup.example.com")
	configured, err = configuredSiteOrigins()
	if err != nil || len(configured) != 2 || configured[0] != "https://nav.example.com" {
		t.Fatalf("origin list configuration failed: %v %v", configured, err)
	}

	trustedNets, err := parseTrustedProxyCIDRs("10.0.0.0/8")
	if err != nil {
		t.Fatal(err)
	}
	s := &server{trustProxy: true, trustedProxyNets: trustedNets}
	req := httptest.NewRequest(http.MethodGet, "https://nav.example.com/", nil)
	req.RemoteAddr = "192.0.2.10:1234"
	req.Header.Set("X-Real-IP", "203.0.113.1")
	req.Header.Set("X-Forwarded-For", "203.0.113.2, 203.0.113.3")
	if got := s.clientIP(req); got != "192.0.2.10" {
		t.Fatalf("untrusted proxy header used: %s", got)
	}
	req.RemoteAddr = "10.0.0.1:1234"
	if got := s.clientIP(req); got != "203.0.113.1" {
		t.Fatalf("X-Real-IP not preferred: %s", got)
	}
	req.Header.Del("X-Real-IP")
	req.Header.Set("X-Forwarded-For", "198.51.100.8, 203.0.113.2, 10.0.0.2")
	if got := s.clientIP(req); got != "203.0.113.2" {
		t.Fatalf("X-Forwarded-For chain not resolved from the right: %s", got)
	}
}

func TestCookieAttributesAndMaxAge(t *testing.T) {
	s := &server{}
	for _, tc := range []struct {
		days int
		want int
	}{{0, defaultSessionDays * 86400}, {1, 86400}, {7, 7 * 86400}, {400, 400 * 86400}, {500, defaultSessionDays * 86400}} {
		w := httptest.NewRecorder()
		s.setSessionCookie(w, "opaque-token", Config{SessionTimeoutDays: tc.days}, true)
		cookies := w.Result().Cookies()
		if len(cookies) != 1 {
			t.Fatalf("expected one cookie, got %d", len(cookies))
		}
		c := cookies[0]
		if c.MaxAge != tc.want || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" {
			t.Fatalf("cookie attributes incorrect for %d days: %+v", tc.days, c)
		}
	}

	w := httptest.NewRecorder()
	s.setSessionCookie(w, "opaque-token", Config{SessionTimeoutDays: defaultSessionDays}, false)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Secure || !cookies[0].HttpOnly {
		t.Fatal("insecure HTTP cookie attributes incorrect")
	}
}

func TestRequestUsesHTTPSFromOriginAndTrustedProxy(t *testing.T) {
	s := &server{siteOrigins: []string{"https://nav.example.com", "http://192.168.1.6:8080"}}
	req := httptest.NewRequest(http.MethodGet, "http://192.168.1.6:8080/login", nil)
	if s.requestUsesHTTPS(req) {
		t.Fatal("plain HTTP request treated as HTTPS")
	}
	req.Header.Set("Origin", "https://nav.example.com")
	if !s.requestUsesHTTPS(req) {
		t.Fatal("HTTPS Origin not detected")
	}
	req.Header.Set("Origin", "http://192.168.1.6:8080")
	if s.requestUsesHTTPS(req) {
		t.Fatal("HTTP Origin treated as HTTPS")
	}

	req = httptest.NewRequest(http.MethodGet, "https://nav.example.com/", nil)
	req.Header.Set("Origin", "http://attacker.example")
	if !s.requestUsesHTTPS(req) {
		t.Fatal("untrusted Origin downgraded an HTTPS request")
	}

	req = httptest.NewRequest(http.MethodGet, "http://daohang:8080/", nil)
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("X-Forwarded-Proto", "https")
	trustedNets, err := parseTrustedProxyCIDRs("127.0.0.0/8")
	if err != nil {
		t.Fatal(err)
	}
	s = &server{
		trustProxy:       true,
		trustedProxyNets: trustedNets,
	}
	if !s.requestUsesHTTPS(req) {
		t.Fatal("trusted proxy HTTPS scheme not detected")
	}
	req.RemoteAddr = "192.0.2.2:1234"
	if s.requestUsesHTTPS(req) {
		t.Fatal("untrusted proxy HTTPS scheme accepted")
	}
}

func TestGzipMiddlewareAndSecurityHeaders(t *testing.T) {
	s := &server{}
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "999")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "gzip response body")
	})
	handler := s.gzipMiddleware(s.withSecurityHeaders(next))

	req := httptest.NewRequest(http.MethodGet, "https://nav.example.com/", nil)
	req.Header.Set("Accept-Encoding", "br, gzip")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("gzip status = %d", w.Code)
	}
	if w.Header().Get("Content-Encoding") != "gzip" || !strings.Contains(w.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatal("missing gzip response headers")
	}
	if w.Header().Get("Content-Length") != "" {
		t.Fatal("compressed response retained Content-Length")
	}
	if w.Header().Get("Strict-Transport-Security") == "" || w.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("gzip middleware removed security headers")
	}
	reader, err := gzip.NewReader(w.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != "gzip response body" {
		t.Fatalf("unexpected compressed body: %q", body)
	}

	req = httptest.NewRequest(http.MethodGet, "https://nav.example.com/", nil)
	plain := httptest.NewRecorder()
	handler.ServeHTTP(plain, req)
	if plain.Header().Get("Content-Encoding") != "" || !strings.Contains(plain.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatal("plain response has incorrect negotiation headers")
	}

	for _, tc := range []struct {
		header string
		want   bool
	}{
		{"gzip", true},
		{"br, gzip;q=0.5", true},
		{"gzip;q=0", false},
		{"*;q=1", true},
		{"*;q=0", false},
		{"br", false},
		{"gzip;q=2", false},
	} {
		if got := acceptsGzip(tc.header); got != tc.want {
			t.Fatalf("acceptsGzip(%q) = %t, want %t", tc.header, got, tc.want)
		}
	}
}

func TestLoginLogStorePersistsWithHardLimitAndMinimalData(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	logs, err := newLoginLogStore(2)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		if err := logs.append(loginLogEntry{Time: time.Date(2026, 1, i, 0, 0, 0, 0, time.UTC).Format(time.RFC3339), IP: "192.0.2.123", UserAgent: "browser\n" + strings.Repeat("a", 300), Success: i == 3, Reason: "invalid_credentials"}); err != nil {
			t.Fatal(err)
		}
	}
	got := logs.list()
	if len(got) != 2 || got[0].Success != true || got[1].Success != false {
		t.Fatalf("wrong newest-first cap: %+v", got)
	}
	if got[0].IP != "192.0.2.0/24" || len(got[0].UserAgent) > 256 {
		t.Fatalf("login data not minimized: %+v", got[0])
	}
	data, err := os.ReadFile(loginLogsPath)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("password")) || bytes.Contains(data, []byte("token")) {
		t.Fatalf("sensitive credential material found in log: %s", data)
	}
	reloaded, err := newLoginLogStore(1)
	if err != nil {
		t.Fatal(err)
	}
	if len(reloaded.list()) != 1 || !reloaded.list()[0].Success {
		t.Fatalf("reload did not enforce fixed cap: %+v", reloaded.list())
	}
}

func TestNoisyLoginLogEventsAreDeduplicated(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	logs, err := newLoginLogStore(20)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		if err := logs.append(loginLogEntry{IP: "192.0.2.123", Reason: "rate_limited"}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		if err := logs.append(loginLogEntry{IP: "192.0.2.123", Reason: "invalid_credentials"}); err != nil {
			t.Fatal(err)
		}
	}
	if got := logs.list(); len(got) != 3 {
		t.Fatalf("expected one noisy event plus both credential attempts, got %+v", got)
	}
}

func TestLoginLogRouteRequiresSessionAndReturnsContract(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}
	logs, err := newLoginLogStore(defaultLoginLogLimit)
	if err != nil {
		t.Fatal(err)
	}
	if err := logs.append(loginLogEntry{Time: "2026-12-13T00:00:00Z", IP: "198.51.100.42", UserAgent: "browser", Success: false, Reason: "invalid_credentials"}); err != nil {
		t.Fatal(err)
	}
	s := &server{store: &store{cfg: Config{SessionTimeoutDays: defaultSessionDays, SiteTitle: "test", PasswordEnabled: true, LoginLogLimit: defaultLoginLogLimit}, loginLogs: logs}, sessions: &sessionStore{sessions: make(map[string]*sessionRecord)}}
	pageUnauthorized := httptest.NewRecorder()
	s.route(pageUnauthorized, httptest.NewRequest(http.MethodGet, "/settings/login-logs", nil))
	if pageUnauthorized.Code != http.StatusFound {
		t.Fatalf("login-log page should require session: status=%d", pageUnauthorized.Code)
	}
	unauthorized := httptest.NewRecorder()
	s.route(unauthorized, httptest.NewRequest(http.MethodGet, "/api/login-logs", nil))
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d", unauthorized.Code)
	}
	token, err := s.sessions.create(time.Now(), "192.0.2.10", "browser")
	if err != nil {
		t.Fatal(err)
	}
	pageReq := httptest.NewRequest(http.MethodGet, "/settings/login-logs", nil)
	pageReq.AddCookie(&http.Cookie{Name: cookieName, Value: token})
	pageResponse := httptest.NewRecorder()
	s.route(pageResponse, pageReq)
	if pageResponse.Code != http.StatusOK || pageResponse.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("login-log page status=%d headers=%v", pageResponse.Code, pageResponse.Header())
	}
	req := httptest.NewRequest(http.MethodGet, "/api/login-logs", nil)
	req.AddCookie(&http.Cookie{Name: cookieName, Value: token})
	response := httptest.NewRecorder()
	s.route(response, req)
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("authenticated response status=%d headers=%v", response.Code, response.Header())
	}
	var payload struct {
		Logs []loginLogEntry `json:"logs"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Logs) != 1 || payload.Logs[0].Reason != "invalid_credentials" {
		t.Fatalf("wrong response contract: %s", response.Body.String())
	}
}

func TestLoginLimiterHasHardCapacity(t *testing.T) {
	l := &loginLimiter{ips: make(map[string]loginAttempt)}
	now := time.Now()
	for i := 0; i < maxLoginLimiterIPs+100; i++ {
		l.recordFailure(strconv.Itoa(i), now)
	}
	if len(l.ips) > maxLoginLimiterIPs || len(l.expiry.items) > maxLoginLimiterIPs {
		t.Fatalf("limiter exceeded cap: ips=%d expiry=%d", len(l.ips), len(l.expiry.items))
	}
}

func TestStaticAssetsHaveEncodedValidatorsAndPagesAreNoStore(t *testing.T) {
	if err := preloadStaticAssets(); err != nil {
		t.Fatal(err)
	}
	s := &server{store: &store{cfg: Config{SiteTitle: "test", LoginLogLimit: defaultLoginLogLimit}}}
	plainReq := httptest.NewRequest(http.MethodGet, "/assets/edit.js", nil)
	plain := httptest.NewRecorder()
	s.route(plain, plainReq)
	if plain.Code != http.StatusOK || plain.Header().Get("ETag") == "" || plain.Header().Get("Cache-Control") != staticAssetCache {
		t.Fatalf("plain asset headers: %d %v", plain.Code, plain.Header())
	}
	versionedReq := httptest.NewRequest(http.MethodGet, "/assets/edit.js?v=release-1", nil)
	versioned := httptest.NewRecorder()
	s.route(versioned, versionedReq)
	if versioned.Code != http.StatusOK || versioned.Header().Get("Cache-Control") != versionedAssetCache {
		t.Fatalf("versioned asset cache policy: %d %v", versioned.Code, versioned.Header())
	}
	conditional := httptest.NewRequest(http.MethodGet, "/assets/edit.js", nil)
	conditional.Header.Set("If-None-Match", plain.Header().Get("ETag"))
	notModified := httptest.NewRecorder()
	s.route(notModified, conditional)
	if notModified.Code != http.StatusNotModified || notModified.Body.Len() != 0 {
		t.Fatalf("conditional identity response: %d bytes=%d", notModified.Code, notModified.Body.Len())
	}
	compressedReq := httptest.NewRequest(http.MethodGet, "/assets/edit.js", nil)
	compressedReq.Header.Set("Accept-Encoding", "gzip")
	compressed := httptest.NewRecorder()
	s.gzipMiddleware(http.HandlerFunc(s.route)).ServeHTTP(compressed, compressedReq)
	if compressed.Code != http.StatusOK || compressed.Header().Get("Content-Encoding") != "gzip" || compressed.Header().Get("ETag") == plain.Header().Get("ETag") || !strings.Contains(compressed.Header().Get("Vary"), "Accept-Encoding") {
		t.Fatalf("gzip asset headers: %d %v", compressed.Code, compressed.Header())
	}
	gzipConditional := httptest.NewRequest(http.MethodGet, "/assets/edit.js", nil)
	gzipConditional.Header.Set("Accept-Encoding", "gzip")
	gzipConditional.Header.Set("If-None-Match", compressed.Header().Get("ETag"))
	gzip304 := httptest.NewRecorder()
	s.gzipMiddleware(http.HandlerFunc(s.route)).ServeHTTP(gzip304, gzipConditional)
	if gzip304.Code != http.StatusNotModified || gzip304.Body.Len() != 0 {
		t.Fatalf("conditional gzip response: %d bytes=%d", gzip304.Code, gzip304.Body.Len())
	}
	page := httptest.NewRecorder()
	s.serveHTML(page, "web/login.html")
	if page.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("HTML page cache policy=%q", page.Header().Get("Cache-Control"))
	}
}

func TestStaticAssetCacheAndSessionPruning(t *testing.T) {
	s := &server{}
	assets := []struct {
		path        string
		contentType string
	}{
		{"/assets/app.css", "text/css; charset=utf-8"},
		{"/assets/toast.css", "text/css; charset=utf-8"},
		{"/assets/toast.js", "text/javascript; charset=utf-8"},
	}
	for _, asset := range assets {
		req := httptest.NewRequest(http.MethodGet, "https://nav.example.com"+asset.path, nil)
		w := httptest.NewRecorder()
		s.route(w, req)
		if w.Code != http.StatusOK ||
			w.Header().Get("Cache-Control") != staticAssetCache ||
			w.Header().Get("Content-Type") != asset.contentType {
			t.Fatalf(
				"static asset %s: type=%q cache=%q status=%d",
				asset.path,
				w.Header().Get("Content-Type"),
				w.Header().Get("Cache-Control"),
				w.Code,
			)
		}
	}

	now := time.Now()
	sessions := make(map[string]*sessionRecord)
	for i := 0; i < maxSessions+2; i++ {
		key := strconv.Itoa(i)
		sessions[key] = &sessionRecord{lastUsed: now.Add(time.Duration(i) * time.Second)}
	}
	pruneSessionLimit(sessions)
	if len(sessions) != maxSessions {
		t.Fatalf("session limit not applied: %d", len(sessions))
	}
	if _, ok := sessions["0"]; ok {
		t.Fatal("oldest sessions were not pruned")
	}
	if _, ok := sessions[strconv.Itoa(maxSessions+1)]; !ok {
		t.Fatal("newest session was pruned")
	}
}

func TestAPIProtectionLoginAndAtomicSaves(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	if err := os.Chdir(tmp); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}

	password := randomSecret(t)
	ph := testHash(t, password)
	origin := "https://nav.example.com"
	s := &server{
		store: &store{
			nav: Navigation{Categories: []Category{}},
			cfg: Config{SessionTimeoutDays: 7, SiteTitle: defaultSiteTitle, PasswordEnabled: true},
		},
		password:    ph,
		siteOrigins: []string{origin, "https://backup.example.com"},
		sessions:    &sessionStore{sessions: make(map[string]*sessionRecord)},
		limiter:     &loginLimiter{ips: make(map[string]loginAttempt)},
	}
	handler := s.gzipMiddleware(s.withSecurityHeaders(http.HandlerFunc(s.route)))

	login := func(originValue, contentType, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, origin+"/api/login", strings.NewReader(body))
		req.RemoteAddr = "192.0.2.55:4321"
		if originValue != "" {
			req.Header.Set("Origin", originValue)
		}
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}

	if got := login("", "application/json", `{"password":"x"}`); got.Code != http.StatusForbidden {
		t.Fatalf("missing Origin status = %d", got.Code)
	}
	if got := login(origin, "", `{"password":"x"}`); got.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("missing Content-Type status = %d", got.Code)
	}
	bad := login(origin, "application/json", `{"password":"wrong"}`)
	if bad.Code != http.StatusUnauthorized || strings.TrimSpace(bad.Body.String()) != `{"error":"登录失败"}` {
		t.Fatalf("non-uniform login failure: %d %s", bad.Code, bad.Body.String())
	}

	good := login(origin, "application/json", `{"password":"`+password+`"}`)
	if good.Code != http.StatusOK {
		t.Fatalf("login status = %d: %s", good.Code, good.Body.String())
	}
	cookies := good.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly {
		t.Fatal("login cookie missing security attributes")
	}
	sessionCookie := cookies[0]

	writeReq := httptest.NewRequest(http.MethodPost, "https://backup.example.com/api/save", nil)
	writeReq.Header.Set("Origin", "https://backup.example.com")
	writeResp := httptest.NewRecorder()
	if !s.requireWrite(writeResp, writeReq, false) {
		t.Fatalf("alternate origin write rejected: %d %s", writeResp.Code, writeResp.Body.String())
	}
	writeReq = httptest.NewRequest(http.MethodPost, "https://evil.example.com/api/save", nil)
	writeReq.Header.Set("Origin", "https://evil.example.com")
	writeResp = httptest.NewRecorder()
	if s.requireWrite(writeResp, writeReq, false) {
		t.Fatal("unlisted origin write accepted")
	}

	req := httptest.NewRequest(http.MethodGet, origin+"/api/data", nil)
	req.AddCookie(sessionCookie)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("authenticated data status = %d", w.Code)
	}
	if w.Header().Get("Strict-Transport-Security") == "" || w.Header().Get("Content-Security-Policy") == "" {
		t.Fatal("security headers missing")
	}

	req = httptest.NewRequest(http.MethodGet, origin+"/api/sessions", nil)
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("session list status = %d: %s", w.Code, w.Body.String())
	}
	var listed []sessionInfo
	if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed) != 1 || !listed[0].IsCurrent || listed[0].IP != "192.0.2.55" ||
		listed[0].SessionID == "" || listed[0].LastUsed == "" {
		t.Fatalf("unexpected session list: %+v", listed)
	}
	if strings.Contains(w.Body.String(), "token_hash") || strings.Contains(w.Body.String(), sessionCookie.Value) {
		t.Fatal("session list leaked token material")
	}

	secondaryToken, err := s.sessions.create(time.Now().Add(time.Second), "203.0.113.8", "Mozilla/5.0 Firefox/120.0")
	if err != nil {
		t.Fatal(err)
	}
	secondaryHash := sha256.Sum256([]byte(secondaryToken))
	secondaryID := hex.EncodeToString(secondaryHash[:])[:sessionIDLength]

	req = httptest.NewRequest(http.MethodPost, origin+"/api/sessions/revoke", strings.NewReader(`{"session_id":"`+secondaryID+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("session revoke without Origin status = %d", w.Code)
	}

	req = httptest.NewRequest(http.MethodPost, origin+"/api/sessions/revoke", strings.NewReader(`{"session_id":"`+secondaryID+`"}`))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("session revoke status = %d: %s", w.Code, w.Body.String())
	}
	if ok, _, err := s.sessions.validate(secondaryToken, 0, time.Now().Add(2*time.Second)); ok || err != nil {
		t.Fatal("revoked secondary session still valid")
	}

	configBody := `{"session_timeout_days":30,"login_log_limit":4}`
	req = httptest.NewRequest(http.MethodPost, origin+"/api/config", strings.NewReader(configBody))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK || s.store.config().SessionTimeoutDays != 30 || s.store.config().LoginLogLimit != 4 {
		t.Fatalf("config save failed: %d %s", w.Code, w.Body.String())
	}
	badLimit := httptest.NewRequest(http.MethodPost, origin+"/api/config", strings.NewReader(`{"login_log_limit":0}`))
	badLimit.Header.Set("Origin", origin)
	badLimit.Header.Set("Content-Type", "application/json")
	badLimit.AddCookie(sessionCookie)
	badLimitResponse := httptest.NewRecorder()
	handler.ServeHTTP(badLimitResponse, badLimit)
	if badLimitResponse.Code != http.StatusBadRequest || s.store.config().LoginLogLimit != 4 {
		t.Fatalf("zero login log limit was accepted: %d %s", badLimitResponse.Code, badLimitResponse.Body.String())
	}

	baseline := httptest.NewRequest(http.MethodGet, origin+"/api/data", nil)
	baseline.AddCookie(sessionCookie)
	baselineResponse := httptest.NewRecorder()
	handler.ServeHTTP(baselineResponse, baseline)
	if baselineResponse.Code != http.StatusOK || baselineResponse.Header().Get("ETag") == "" {
		t.Fatalf("navigation baseline failed: %d %s", baselineResponse.Code, baselineResponse.Body.String())
	}

	navBody := `{"categories":[{"name":"工具","bookmarks":[{"name":"Example","url":"https://example.com","description":"示例站点介绍","icon":"home"}]}]}`
	req = httptest.NewRequest(http.MethodPost, origin+"/api/save", strings.NewReader(navBody))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("If-Match", baselineResponse.Header().Get("ETag"))
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("navigation save failed: %d %s", w.Code, w.Body.String())
	}
	for _, name := range []string{navigationPath, navigationJSPath, configPath, sessionsPath} {
		if _, err := os.Stat(name); err != nil {
			t.Fatalf("expected %s: %v", name, err)
		}
	}
	js, err := os.ReadFile(navigationJSPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.HasPrefix(js, []byte("window.NAV_DATA = ")) || !bytes.HasSuffix(js, []byte(";\n")) {
		t.Fatalf("unexpected navigation.js: %s", js)
	}

	req = httptest.NewRequest(http.MethodPost, origin+"/api/logout", nil)
	req.Header.Set("Origin", origin)
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("logout status = %d", w.Code)
	}
	req = httptest.NewRequest(http.MethodGet, origin+"/api/data", nil)
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked session accepted: %d", w.Code)
	}

	var decoded Navigation
	navFile, err := os.ReadFile(navigationPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(navFile, &decoded); err != nil || len(decoded.Categories) != 1 ||
		len(decoded.Categories[0].Bookmarks) != 1 ||
		decoded.Categories[0].Bookmarks[0].Description != "示例站点介绍" {
		t.Fatalf("navigation JSON invalid: %v", err)
	}

	goodAgain := login(origin, "application/json", `{"password":"`+password+`"}`)
	if goodAgain.Code != http.StatusOK {
		t.Fatalf("second login status = %d", goodAgain.Code)
	}
	cookies = goodAgain.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatal("second login cookie missing")
	}
	sessionCookie = cookies[0]
	req = httptest.NewRequest(http.MethodGet, origin+"/api/sessions", nil)
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	var currentList []sessionInfo
	if err := json.Unmarshal(w.Body.Bytes(), &currentList); err != nil || len(currentList) != 1 || !currentList[0].IsCurrent {
		t.Fatalf("current session lookup failed: %v %+v", err, currentList)
	}

	req = httptest.NewRequest(http.MethodPost, origin+"/api/sessions/revoke", strings.NewReader(`{"session_id":"`+currentList[0].SessionID+`"}`))
	req.Header.Set("Origin", origin)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("revoke current session status = %d: %s", w.Code, w.Body.String())
	}
	cookies = w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].MaxAge >= 0 {
		t.Fatal("current session revocation did not clear cookie")
	}
	req = httptest.NewRequest(http.MethodGet, origin+"/api/data", nil)
	req.AddCookie(sessionCookie)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked current session accepted: %d", w.Code)
	}
}

func TestLoginRequiresChallengeAfterThirdFailure(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}

	password := randomSecret(t)
	s := &server{
		store: &store{
			nav: Navigation{Categories: []Category{}},
			cfg: Config{SessionTimeoutDays: defaultSessionDays, SiteTitle: defaultSiteTitle, PasswordEnabled: true},
		},
		password:    testHash(t, password),
		siteOrigins: []string{"https://nav.example.com"},
		sessions:    &sessionStore{sessions: make(map[string]*sessionRecord)},
		limiter:     &loginLimiter{ips: make(map[string]loginAttempt)},
	}
	handler := http.HandlerFunc(s.route)
	login := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "https://nav.example.com/api/login", strings.NewReader(body))
		req.RemoteAddr = "192.0.2.55:4321"
		req.Header.Set("Origin", "https://nav.example.com")
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}

	for attempt := 1; attempt <= 2; attempt++ {
		w := login(`{"password":"wrong"}`)
		if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), `"challenge"`) {
			t.Fatalf("attempt %d should fail without a challenge: %d %s", attempt, w.Code, w.Body.String())
		}
	}
	w := login(`{"password":"wrong"}`)
	if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), `"challenge"`) {
		t.Fatalf("third failure did not issue a challenge: %d %s", w.Code, w.Body.String())
	}

	var payload struct {
		Challenge loginChallengeResponse `json:"challenge"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	challenge := loginChallenge{
		token:      payload.Challenge.Token,
		ip:         "192.0.2.55",
		difficulty: 8,
		expires:    time.Now().Add(time.Minute),
	}
	store := s.challengeStore()
	store.mu.Lock()
	store.byIP[challenge.ip] = challenge
	store.mu.Unlock()
	proof := solveLoginProof(t, challenge)

	good := login(`{"password":"` + password + `","challenge":"` + challenge.token + `","proof":"` + proof + `"}`)
	if good.Code != http.StatusOK || len(good.Result().Cookies()) != 1 {
		t.Fatalf("challenge login failed: %d %s", good.Code, good.Body.String())
	}
}

func TestInsecureHTTPLoginSkipsChallengeAndAllowsCookie(t *testing.T) {
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(oldWD) }()
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		t.Fatal(err)
	}

	password := randomSecret(t)
	const origin = "http://192.168.1.6:8080"
	s := &server{
		store: &store{
			nav: Navigation{Categories: []Category{}},
			cfg: Config{SessionTimeoutDays: defaultSessionDays, SiteTitle: defaultSiteTitle, PasswordEnabled: true},
		},
		password:    testHash(t, password),
		siteOrigins: []string{origin},
		sessions:    &sessionStore{sessions: make(map[string]*sessionRecord)},
		limiter:     &loginLimiter{ips: make(map[string]loginAttempt)},
	}
	handler := http.HandlerFunc(s.route)
	login := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, origin+"/api/login", strings.NewReader(body))
		req.RemoteAddr = "192.0.2.2:4321"
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}

	for attempt := 1; attempt <= 3; attempt++ {
		w := login(`{"password":"wrong"}`)
		if w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), `"challenge"`) {
			t.Fatalf("attempt %d should fail without an insecure HTTP challenge: %d %s", attempt, w.Code, w.Body.String())
		}
	}

	good := login(`{"password":"` + password + `"}`)
	if good.Code != http.StatusOK {
		t.Fatalf("insecure HTTP login status = %d: %s", good.Code, good.Body.String())
	}
	cookies := good.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Secure || !cookies[0].HttpOnly {
		t.Fatalf("insecure HTTP login cookie attributes incorrect: %+v", cookies)
	}
}
