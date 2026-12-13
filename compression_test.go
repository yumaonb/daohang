package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBackendSplitNavigationGzipSnapshot(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	bookmarks := make([]Bookmark, 80)
	for i := range bookmarks {
		bookmarks[i] = Bookmark{Name: "Navigation item", URL: "https://example.com/path", Description: "A repeated description makes the navigation JSON highly compressible across Cloudflare Tunnel."}
	}
	snapshot := s.store.publishNavigation(Navigation{Categories: []Category{{Name: "Tools", Bookmarks: bookmarks}}})
	if len(snapshot.gzipBody) == 0 || len(snapshot.gzipBody) >= len(snapshot.body) {
		t.Fatalf("expected a smaller precompressed snapshot: plain=%d gzip=%d", len(snapshot.body), len(snapshot.gzipBody))
	}
	if !bytes.Equal(s.store.navGzip, snapshot.gzipBody) {
		t.Fatal("publishNavigation did not update the stored gzip snapshot")
	}

	get := func(encoding, tag string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "https://api.example.com/api/data", nil)
		req.Header.Set("Origin", "https://pages.example.com")
		if encoding != "" {
			req.Header.Set("Accept-Encoding", encoding)
		}
		if tag != "" {
			req.Header.Set("If-None-Match", tag)
		}
		w := httptest.NewRecorder()
		splitHandler(s).ServeHTTP(w, req)
		return w
	}

	compressed := get("br, gzip;q=0.8", "")
	if compressed.Code != http.StatusOK || compressed.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("gzip response headers: status=%d headers=%v", compressed.Code, compressed.Header())
	}
	if !splitHeaderHasToken(compressed.Header(), "Vary", "Accept-Encoding") || !strings.HasPrefix(compressed.Header().Get("ETag"), "W/") {
		t.Fatalf("gzip response lacks variant headers: %v", compressed.Header())
	}
	version := compressed.Header().Get("X-Navigation-Version")
	if version != snapshot.etag || compressed.Header().Get("ETag") != "W/"+version {
		t.Fatalf("gzip validators: ETag=%q navigation version=%q want=%q", compressed.Header().Get("ETag"), version, snapshot.etag)
	}
	reader, err := gzip.NewReader(bytes.NewReader(compressed.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decoded, snapshot.body) {
		t.Fatal("decompressed response does not equal canonical JSON snapshot")
	}

	unchanged := get("gzip", "W/"+version)
	if unchanged.Code != http.StatusNotModified || unchanged.Body.Len() != 0 || unchanged.Header().Get("Content-Encoding") != "" {
		t.Fatalf("conditional gzip response: status=%d headers=%v body=%d", unchanged.Code, unchanged.Header(), unchanged.Body.Len())
	}
	if unchanged.Header().Get("ETag") != "W/"+version || unchanged.Header().Get("X-Navigation-Version") != version {
		t.Fatalf("304 validators: ETag=%q navigation version=%q want weak/strong version %q", unchanged.Header().Get("ETag"), unchanged.Header().Get("X-Navigation-Version"), version)
	}

	for _, encoding := range []string{"identity", "gzip;q=0", "br, gzip;q=0, *;q=1"} {
		plain := get(encoding, "")
		if plain.Code != http.StatusOK || plain.Header().Get("Content-Encoding") != "" || plain.Header().Get("ETag") != version || plain.Header().Get("X-Navigation-Version") != version || !bytes.Equal(plain.Body.Bytes(), snapshot.body) {
			t.Errorf("identity response for %q: status=%d headers=%v body=%d", encoding, plain.Code, plain.Header(), plain.Body.Len())
		}
	}

	updated := Navigation{Categories: []Category{{Name: "Updated", Bookmarks: bookmarks[:1]}}}
	body, err := json.Marshal(updated)
	if err != nil {
		t.Fatal(err)
	}
	save := httptest.NewRequest(http.MethodPost, "https://api.example.com/api/save", bytes.NewReader(body))
	save.Header.Set("Origin", "https://pages.example.com")
	save.Header.Set("Content-Type", "application/json")
	save.Header.Set("If-Match", version)
	save.Header.Set("Accept-Encoding", "gzip")
	saved := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(saved, save)
	if saved.Code != http.StatusOK || saved.Header().Get("X-Navigation-Version") == version {
		t.Fatalf("save with canonical navigation version failed: status=%d headers=%v body=%s", saved.Code, saved.Header(), saved.Body.String())
	}
	published := s.store.navigationSnapshot()
	if len(published.gzipBody) == 0 || !bytes.Equal(published.body, append(body, byte(10))) {
		t.Fatal("save did not atomically publish matching identity and gzip snapshots")
	}
	if !bytes.Equal(s.store.navGzip, published.gzipBody) {
		t.Fatal("successful save did not publish its precompressed snapshot")
	}

	staleSave := httptest.NewRequest(http.MethodPost, "https://api.example.com/api/save", bytes.NewReader(body))
	staleSave.Header.Set("Origin", "https://pages.example.com")
	staleSave.Header.Set("Content-Type", "application/json")
	staleSave.Header.Set("If-Match", version)
	staleResponse := httptest.NewRecorder()
	splitHandler(s).ServeHTTP(staleResponse, staleSave)
	if staleResponse.Code != http.StatusPreconditionFailed {
		t.Fatalf("stale gzip response version should conflict: status=%d body=%s", staleResponse.Code, staleResponse.Body.String())
	}

	s.store.cfgMu.Lock()
	s.store.cfg.PasswordEnabled = true
	s.store.cfgMu.Unlock()
	unauthorized := get("gzip", "")
	if unauthorized.Code != http.StatusUnauthorized || unauthorized.Header().Get("Content-Encoding") != "" || strings.Contains(unauthorized.Body.String(), "Navigation item") {
		t.Fatalf("unauthorized request exposed compressed navigation: status=%d headers=%v", unauthorized.Code, unauthorized.Header())
	}
}

func TestBackendSplitIdentityNegotiationAndUncompressibleNavigation(t *testing.T) {
	s, cleanup := newSplitTestServer(t)
	defer cleanup()
	nav := Navigation{Categories: []Category{{Name: "Tools", Bookmarks: []Bookmark{{Name: "Example", URL: "https://example.com/"}}}}}
	snapshot := s.store.publishNavigation(nav)
	if len(snapshot.gzipBody) != 0 {
		t.Fatalf("small snapshot should not retain a larger gzip body: plain=%d gzip=%d", len(snapshot.body), len(snapshot.gzipBody))
	}
	for _, encoding := range []string{"gzip", "identity", "gzip;q=0", "br, gzip;q=0, *;q=1"} {
		req := httptest.NewRequest(http.MethodGet, "https://api.example.com/api/data", nil)
		req.Header.Set("Accept-Encoding", encoding)
		w := httptest.NewRecorder()
		splitHandler(s).ServeHTTP(w, req)
		if w.Code != http.StatusOK || w.Header().Get("Content-Encoding") != "" || w.Header().Get("ETag") != snapshot.etag || w.Header().Get("X-Navigation-Version") != snapshot.etag {
			t.Errorf("Accept-Encoding %q should receive canonical identity response: status=%d headers=%v", encoding, w.Code, w.Header())
		}
		if !bytes.Equal(w.Body.Bytes(), snapshot.body) {
			t.Errorf("Accept-Encoding %q received unexpected body", encoding)
		}
	}
}
