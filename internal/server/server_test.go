package server

import (
	"bytes"
	"compress/gzip"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/ignvex/workbench/internal/config"
	"github.com/ignvex/workbench/internal/runtimegc"
)

func makeMockFS(t *testing.T) fstest.MapFS {
	t.Helper()
	jsBody := []byte(`console.log("workbench loaded");`)
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	if _, err := zw.Write(jsBody); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	return fstest.MapFS{
		"index.html": {
			Data: []byte(`<!doctype html><html data-theme="__THEME__"><head></head><body>ok</body></html>`),
		},
		"_app/index-abc123.js": {
			Data: jsBody,
		},
		"_app/index-abc123.js.gz": {
			Data: gzBuf.Bytes(),
		},
		"favicon.svg": {
			Data: []byte(`<svg></svg>`),
		},
	}
}

func newTestHandler(t *testing.T) http.Handler {
	t.Helper()
	cfg := config.Default()
	cfg.AccessLog = false
	silent := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewHandler(Options{
		Config: cfg,
		Log:    silent,
		Build:  BuildInfo{Version: "1.0.0-test", Commit: "deadbeef", BuildTime: "2026-12-24T00:00:00Z"},
		WebFS:  makeMockFS(t),
	}, runtimegc.NewTracker(), time.Now())
}

func TestHealthAndInfoEndpoints(t *testing.T) {
	h := newTestHandler(t)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"status":"ok"`) {
		t.Fatalf("GET /healthz = %d %s", rec.Code, rec.Body.String())
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "img-src 'self' data: blob:") {
		t.Fatalf("CSP missing blob: support in img-src: %s", csp)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/info", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"1.0.0-test"`) {
		t.Fatalf("GET /api/v1/info = %d %s", rec.Code, rec.Body.String())
	}
}

func TestAPIUnknownReturnsJSON404NotSPA(t *testing.T) {
	h := newTestHandler(t)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/does-not-exist", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
}

func TestSPAThemeInjectionAndGzip(t *testing.T) {
	h := newTestHandler(t)

	req := httptest.NewRequest(http.MethodGet, "/tools/json", nil)
	req.AddCookie(&http.Cookie{Name: "wb_theme", Value: "dark"})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `data-theme="dark"`) {
		t.Fatalf("expected dark theme injected, got: %s", rec.Body.String())
	}

	// 验证预压缩 .gz 直出与 ETag 304 零拷贝缓存协商。
	assetReq := httptest.NewRequest(http.MethodGet, "/_app/index-abc123.js", nil)
	assetReq.Header.Set("Accept-Encoding", "br, gzip")
	assetRec := httptest.NewRecorder()
	h.ServeHTTP(assetRec, assetReq)

	if assetRec.Code != http.StatusOK {
		t.Fatalf("asset status = %d", assetRec.Code)
	}
	if assetRec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected gzip Content-Encoding, got %q", assetRec.Header().Get("Content-Encoding"))
	}
	if !strings.Contains(assetRec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("expected immutable Cache-Control, got %q", assetRec.Header().Get("Cache-Control"))
	}
	etag := assetRec.Header().Get("ETag")
	if etag == "" {
		t.Fatal("missing ETag header")
	}

	zr, err := gzip.NewReader(bytes.NewReader(assetRec.Body.Bytes()))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	decoded, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	if string(decoded) != `console.log("workbench loaded");` {
		t.Fatalf("decoded = %q", string(decoded))
	}

	// 带 If-None-Match 再次请求应直接命中 304。
	condReq := httptest.NewRequest(http.MethodGet, "/_app/index-abc123.js", nil)
	condReq.Header.Set("Accept-Encoding", "gzip")
	condReq.Header.Set("If-None-Match", etag)
	condRec := httptest.NewRecorder()
	h.ServeHTTP(condRec, condReq)
	if condRec.Code != http.StatusNotModified || condRec.Body.Len() != 0 {
		t.Fatalf("expected 304 empty body, got %d len=%d", condRec.Code, condRec.Body.Len())
	}
}

func TestThemeCookieEndpoint(t *testing.T) {
	h := newTestHandler(t)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/theme/invalid", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid theme status = %d, want 400", rec.Code)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/theme/light", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("valid theme status = %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Header().Get("Set-Cookie"), "wb_theme=light") {
		t.Fatalf("expected wb_theme=light cookie, got %q", rec.Header().Get("Set-Cookie"))
	}
}
