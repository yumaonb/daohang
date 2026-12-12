package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func newSplitTestServer(t *testing.T) (*server, func()) {
	t.Helper()
	oldWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chdir(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	cleanup := func() { _ = os.Chdir(oldWD) }
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		cleanup()
		t.Fatal(err)
	}
	s := &server{
		store: &store{
			nav: Navigation{Categories: []Category{}},
			cfg: Config{SessionTimeoutDays: defaultSessionDays, SiteTitle: "Private title", PasswordEnabled: false},
		},
		siteOrigins: []string{"https://pages.example.com", "https://nav.example.com"},
		sessions:    &sessionStore{sessions: make(map[string]*sessionRecord)},
		limiter:     &loginLimiter{ips: make(map[string]loginAttempt)},
	}
	return s, cleanup
}

func splitHandler(s *server) http.Handler {
	return s.gzipMiddleware(s.withSecurityHeaders(s.withCORS(http.HandlerFunc(s.route))))
}

func splitHeaderHasToken(header http.Header, name, token string) bool {
	for _, value := range header.Values(name) {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func assertSplitCORS(t *testing.T, header http.Header) {
	t.Helper()
	if header.Get("Access-Control-Allow-Origin") != "https://pages.example.com" ||
		header.Get("Access-Control-Allow-Credentials") != "true" ||
		!splitHeaderHasToken(header, "Access-Control-Expose-Headers", "ETag") ||
		!splitHeaderHasToken(header, "Access-Control-Expose-Headers", "X-Navigation-Version") ||
		!splitHeaderHasToken(header, "Vary", "Origin") {
		t.Fatalf("missing credentialed CORS response headers: %+v", header)
	}
}

func splitRequest(t *testing.T, s *server, method, path, body, origin string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, "https://api.example.com"+path, strings.NewReader(body))
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(w, req)
	return w
}

func TestBackendSplitDataETagAndSavePreconditions(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	s.store.cfgMu.Lock()
	s.store.cfg.PasswordEnabled = true
	s.store.cfgMu.Unlock()

	unauthorized := splitRequest(t, s, http.MethodGet, "/api/data", "", "https://pages.example.com")
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("password-enabled data endpoint status = %d", unauthorized.Code)
	}
	assertSplitCORS(t, unauthorized.Header())
	s.store.cfgMu.Lock()
	s.store.cfg.PasswordEnabled = false
	s.store.cfgMu.Unlock()

	first := splitRequest(t, s, http.MethodGet, "/api/data", "", "https://pages.example.com")
	if first.Code != http.StatusOK || first.Header().Get("ETag") == "" || first.Header().Get("X-Navigation-Version") != first.Header().Get("ETag") || first.Body.String() != "{\"categories\":[]}\n" {
		t.Fatalf("initial data response: status=%d etag=%q version=%q body=%q", first.Code, first.Header().Get("ETag"), first.Header().Get("X-Navigation-Version"), first.Body.String())
	}
	initialTag := first.Header().Get("ETag")
	assertSplitCORS(t, first.Header())
	if want := fmt.Sprintf(`"%x"`, sha256.Sum256(first.Body.Bytes())); initialTag != want {
		t.Fatalf("ETag does not hash the exact GET bytes: got %q want %q", initialTag, want)
	}
	conditional := httptest.NewRequest(http.MethodGet, "https://api.example.com/api/data", nil)
	conditional.Header.Set("Origin", "https://pages.example.com")
	conditional.Header.Set("If-None-Match", "W/"+initialTag)
	conditional.Header.Set("Accept-Encoding", "gzip")
	conditionalResponse := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(conditionalResponse, conditional)
	if conditionalResponse.Code != http.StatusNotModified || conditionalResponse.Body.Len() != 0 || conditionalResponse.Header().Get("ETag") != initialTag || conditionalResponse.Header().Get("X-Navigation-Version") != initialTag {
		t.Fatalf("conditional GET: status=%d etag=%q body=%q", conditionalResponse.Code, conditionalResponse.Header().Get("ETag"), conditionalResponse.Body.String())
	}
	assertSplitCORS(t, conditionalResponse.Header())
	if conditionalResponse.Header().Get("Cache-Control") != "private, no-store" || conditionalResponse.Header().Get("Content-Encoding") != "" {
		t.Fatalf("304 cache/encoding headers: %+v", conditionalResponse.Header())
	}

	navBody := `{"categories":[{"name":"Tools","bookmarks":[{"name":"Example","url":"https://example.com"}]}]}`
	missing := splitRequest(t, s, http.MethodPost, "/api/save", navBody, "https://pages.example.com")
	if missing.Code != http.StatusPreconditionRequired {
		t.Fatalf("missing If-Match status = %d", missing.Code)
	}
	assertSplitCORS(t, missing.Header())

	stale := httptest.NewRequest(http.MethodPost, "https://api.example.com/api/save", strings.NewReader(navBody))
	stale.Header.Set("Origin", "https://pages.example.com")
	stale.Header.Set("Content-Type", "application/json")
	stale.Header.Set("If-Match", `"stale"`)
	staleResponse := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(staleResponse, stale)
	if staleResponse.Code != http.StatusPreconditionFailed {
		t.Fatalf("stale save status = %d", staleResponse.Code)
	}
	assertSplitCORS(t, staleResponse.Header())

	save := httptest.NewRequest(http.MethodPost, "https://api.example.com/api/save", strings.NewReader(navBody))
	save.Header.Set("Origin", "https://pages.example.com")
	save.Header.Set("Content-Type", "application/json")
	save.Header.Set("If-Match", initialTag)
	saveResponse := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(saveResponse, save)
	if saveResponse.Code != http.StatusOK {
		t.Fatalf("matching save status=%d body=%s", saveResponse.Code, saveResponse.Body.String())
	}
	var saved struct {
		OK   bool       `json:"ok"`
		Data Navigation `json:"data"`
	}
	if err := json.Unmarshal(saveResponse.Body.Bytes(), &saved); err != nil || !saved.OK || len(saved.Data.Categories) != 1 {
		t.Fatalf("save response contract: %+v err=%v", saved, err)
	}
	newTag := saveResponse.Header().Get("ETag")
	if newTag == "" || newTag == initialTag || saveResponse.Header().Get("X-Navigation-Version") != newTag {
		t.Fatalf("save did not publish a new ETag: old=%q new=%q", initialTag, newTag)
	}

	conflict := httptest.NewRequest(http.MethodPost, "https://api.example.com/api/save", strings.NewReader(`{"categories":[]}`))
	conflict.Header.Set("Origin", "https://pages.example.com")
	conflict.Header.Set("Content-Type", "application/json")
	conflict.Header.Set("If-Match", initialTag)
	conflictResponse := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(conflictResponse, conflict)
	if conflictResponse.Code != http.StatusPreconditionFailed {
		t.Fatalf("stale save status = %d", conflictResponse.Code)
	}
	assertSplitCORS(t, conflictResponse.Header())
	if s.store.navigationSnapshot().etag != newTag {
		t.Fatal("stale save changed the current navigation snapshot")
	}
}

func TestBackendSplitCORSAndPublicSiteMetadata(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()

	preflight := httptest.NewRequest(http.MethodOptions, "https://api.example.com/api/save", nil)
	preflight.Header.Set("Origin", "https://pages.example.com")
	preflight.Header.Set("Access-Control-Request-Method", "POST")
	preflight.Header.Set("Access-Control-Request-Headers", "content-type, if-match")
	w := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(w, preflight)
	if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != "https://pages.example.com" ||
		w.Header().Get("Access-Control-Allow-Credentials") != "true" || !strings.Contains(w.Header().Get("Access-Control-Allow-Headers"), "if-match") {
		t.Fatalf("preflight response: %d %+v", w.Code, w.Header())
	}
	assertSplitCORS(t, w.Header())

	denied := splitRequest(t, s, http.MethodGet, "/api/site", "", "https://evil.example.com")
	if denied.Code != http.StatusForbidden || denied.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("unlisted origin response: %d %+v", denied.Code, denied.Header())
	}

	metadata := splitRequest(t, s, http.MethodGet, "/api/site", "", "https://pages.example.com")
	if metadata.Code != http.StatusOK || metadata.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("public site response: %d %s", metadata.Code, metadata.Body.String())
	}
	var public map[string]any
	if err := json.Unmarshal(metadata.Body.Bytes(), &public); err != nil {
		t.Fatal(err)
	}
	if len(public) != 2 || public["siteTitle"] != "Private title" || public["passwordEnabled"] != false {
		t.Fatalf("unexpected public metadata: %#v", public)
	}
}

func TestBackendSplitConcurrentSameVersionSaves(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	initial := splitRequest(t, s, http.MethodGet, "/api/data", "", "https://pages.example.com")
	if initial.Code != http.StatusOK || initial.Header().Get("ETag") == "" {
		t.Fatalf("initial GET failed: %d %s", initial.Code, initial.Body.String())
	}
	baseTag := initial.Header().Get("ETag")

	// Hold both real HTTP requests at the handler boundary before releasing them.
	arrived := make(chan struct{}, 2)
	release := make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	handler := splitHandler(s)
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		select {
		case <-release:
			handler.ServeHTTP(w, r)
		case <-r.Context().Done():
		}
	}))
	defer httpServer.Close()
	defer unblock()
	client := httpServer.Client()
	client.Timeout = 10 * time.Second

	type saveResult struct {
		index  int
		status int
		header http.Header
		body   []byte
		err    error
	}
	results := make(chan saveResult, 2)
	bodies := []string{`{"categories":[{"name":"First"}]}`, `{"categories":[{"name":"Second"}]}`}
	for index, body := range bodies {
		go func(index int, body string) {
			result := saveResult{index: index}
			req, err := http.NewRequest(http.MethodPost, httpServer.URL+"/api/save", strings.NewReader(body))
			if err != nil {
				result.err = err
				results <- result
				return
			}
			req.Header.Set("Origin", "https://pages.example.com")
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("If-Match", baseTag)
			response, err := client.Do(req)
			if err != nil {
				result.err = err
				results <- result
				return
			}
			result.status, result.header = response.StatusCode, response.Header
			result.body, result.err = io.ReadAll(response.Body)
			_ = response.Body.Close()
			results <- result
		}(index, body)
	}
	for range bodies {
		select {
		case <-arrived:
		case <-time.After(5 * time.Second):
			t.Fatal("both save requests did not reach the concurrency barrier")
		}
	}
	unblock()

	statuses := make(map[int]int)
	var winner saveResult
	for range bodies {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		assertSplitCORS(t, result.header)
		statuses[result.status]++
		if result.status == http.StatusOK {
			winner = result
		}
	}
	if statuses[http.StatusOK] != 1 || statuses[http.StatusPreconditionFailed] != 1 {
		t.Fatalf("same-version concurrent saves must have one 200 and one 412: %v", statuses)
	}
	var saved struct {
		OK   bool       `json:"ok"`
		Data Navigation `json:"data"`
	}
	if err := json.Unmarshal(winner.body, &saved); err != nil {
		t.Fatal(err)
	}
	if !saved.OK || len(saved.Data.Categories) != 1 || saved.Data.Categories[0].Bookmarks == nil {
		t.Fatalf("winner did not return normalized navigation: %s", winner.body)
	}
	wantNames := []string{"First", "Second"}
	if saved.Data.Categories[0].Name != wantNames[winner.index] {
		t.Fatalf("winner returned another save's data: %s", winner.body)
	}
	final := splitRequest(t, s, http.MethodGet, "/api/data", "", "https://pages.example.com")
	if final.Code != http.StatusOK || final.Header().Get("ETag") == baseTag || final.Header().Get("ETag") != winner.header.Get("ETag") {
		t.Fatalf("winner's version was not retained: status=%d headers=%+v", final.Code, final.Header())
	}
	var current Navigation
	if err := json.Unmarshal(final.Body.Bytes(), &current); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(current, saved.Data) {
		t.Fatalf("GET differs from successful save: got %+v want %+v", current, saved.Data)
	}
	diskBytes, err := os.ReadFile(navigationPath)
	if err != nil {
		t.Fatal(err)
	}
	var disk Navigation
	if err := json.Unmarshal(diskBytes, &disk); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(disk, saved.Data) {
		t.Fatalf("conflicting save overwrote canonical disk data: got %+v want %+v", disk, saved.Data)
	}
	reloaded, err := newStore()
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.navigationSnapshot().etag != winner.header.Get("ETag") {
		t.Fatal("reloading committed navigation changed its ETag")
	}
}

func TestBackendSplitRevokedSessionCannotReceive304(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	s.store.cfgMu.Lock()
	s.store.cfg.PasswordEnabled = true
	s.store.cfgMu.Unlock()
	token, err := s.sessions.create(time.Now(), "192.0.2.10", "backend-split-test")
	if err != nil {
		t.Fatal(err)
	}
	get := func(tag string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "https://api.example.com/api/data", nil)
		req.Header.Set("Origin", "https://pages.example.com")
		req.Header.Set("Accept-Encoding", "gzip")
		if tag != "" {
			req.Header.Set("If-None-Match", tag)
		}
		req.AddCookie(&http.Cookie{Name: cookieName, Value: token})
		w := httptest.NewRecorder()
		splitHandler(s).ServeHTTP(w, req)
		return w
	}
	initial := get("")
	if initial.Code != http.StatusOK || initial.Header().Get("ETag") == "" {
		t.Fatalf("authenticated GET failed: %d %s", initial.Code, initial.Body.String())
	}
	assertSplitCORS(t, initial.Header())
	tag := initial.Header().Get("ETag")
	valid := get(tag)
	if valid.Code != http.StatusNotModified || valid.Body.Len() != 0 {
		t.Fatalf("valid session conditional GET failed: %d %s", valid.Code, valid.Body.String())
	}
	assertSplitCORS(t, valid.Header())
	if err := s.sessions.revoke(token); err != nil {
		t.Fatal(err)
	}
	for _, validator := range []string{tag, "W/" + tag, "*"} {
		unauthorized := get(validator)
		if unauthorized.Code != http.StatusUnauthorized || unauthorized.Header().Get("ETag") != "" {
			t.Fatalf("revoked session bypassed auth with %q: status=%d headers=%+v", validator, unauthorized.Code, unauthorized.Header())
		}
		assertSplitCORS(t, unauthorized.Header())
		if unauthorized.Header().Get("Cache-Control") != "no-store" || !strings.Contains(unauthorized.Body.String(), `"error"`) {
			t.Fatalf("unauthorized response must be a noncacheable error: %+v %s", unauthorized.Header(), unauthorized.Body.String())
		}
	}
}

func TestBackendSplitUnsupportedPreflights(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	for _, tc := range []struct {
		name    string
		method  string
		headers string
	}{
		{name: "unsupported method", method: http.MethodDelete, headers: "content-type"},
		{name: "missing method", headers: "if-none-match"},
		{name: "unsupported header", method: http.MethodPost, headers: "content-type, x-private"},
		{name: "authorization is not allowed", method: http.MethodGet, headers: "authorization"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodOptions, "https://api.example.com/api/save", nil)
			req.Header.Set("Origin", "https://pages.example.com")
			req.Header.Set("Access-Control-Request-Method", tc.method)
			req.Header.Set("Access-Control-Request-Headers", tc.headers)
			req.Header.Set("Accept-Encoding", "gzip")
			w := httptest.NewRecorder()
			splitHandler(s).ServeHTTP(w, req)
			if w.Code != http.StatusForbidden || w.Header().Get("Access-Control-Allow-Methods") != "" || w.Header().Get("Access-Control-Allow-Headers") != "" {
				t.Fatalf("unsupported preflight was permitted: %d %+v", w.Code, w.Header())
			}
			assertSplitCORS(t, w.Header())
			if !splitHeaderHasToken(w.Header(), "Vary", "Access-Control-Request-Method") || !splitHeaderHasToken(w.Header(), "Vary", "Access-Control-Request-Headers") {
				t.Fatalf("preflight error omitted Vary headers: %+v", w.Header())
			}
		})
	}
}

func TestBackendSplitEntityTagParser(t *testing.T) {
	for _, tc := range []struct {
		name    string
		value   string
		current string
		weak    bool
		want    bool
	}{
		{name: "strong exact", value: `"current"`, want: true},
		{name: "strong with OWS", value: " \t\"current\"\t ", want: true},
		{name: "list match", value: `"old", "current", "other"`, want: true},
		{name: "empty list elements", value: `, , "current",,`, want: true},
		{name: "no match", value: `"old"`},
		{name: "case sensitive opaque tag", value: `"CURRENT"`},
		{name: "weak read", value: `W/"current"`, weak: true, want: true},
		{name: "weak write rejected", value: `W/"current"`},
		{name: "strong read", value: `"current"`, weak: true, want: true},
		{name: "mixed weak and strong write", value: `W/"current", "current"`, want: true},
		{name: "lowercase weak prefix rejected", value: `w/"current"`, weak: true},
		{name: "space after weak prefix rejected", value: `W/ "current"`, weak: true},
		{name: "read wildcard", value: "*", weak: true, want: true},
		{name: "write wildcard cannot bypass version", value: "*"},
		{name: "wildcard mixed with tags", value: `*, "current"`, weak: true},
		{name: "wildcard after match", value: `"current", *`, weak: true},
		{name: "missing header"},
		{name: "only empty elements", value: ", ,"},
		{name: "unquoted tag", value: "current"},
		{name: "unclosed tag", value: `"current`},
		{name: "missing list separator", value: `"old" "current"`},
		{name: "trailing junk after match", value: `"current" junk`},
		{name: "malformed later member", value: `"current", broken`},
		{name: "space inside opaque tag", value: `"bad tag", "current"`},
		{name: "tab inside opaque tag", value: "\"bad\ttag\", \"current\""},
		{name: "DEL inside opaque tag", value: "\"bad\x7ftag\", \"current\""},
		{name: "comma inside opaque tag", value: `"old", "a,b"`, current: `"a,b"`, want: true},
		{name: "backslash is opaque not escape", value: `"a\b"`, current: `"a\b"`, want: true},
		{name: "empty opaque tag", value: `""`, current: `""`, want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			current := tc.current
			if current == "" {
				current = `"current"`
			}
			if got := entityTagMatches(tc.value, current, tc.weak); got != tc.want {
				t.Errorf("entityTagMatches(%q, %q, %t) = %t, want %t", tc.value, current, tc.weak, got, tc.want)
			}
		})
	}
}
