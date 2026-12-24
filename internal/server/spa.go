package server

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
)

const (
	themePlaceholder = "__THEME__"
	themeCookieName  = "wb_theme"
)

type renderedPage struct {
	raw []byte
	gz  []byte
}

type assetMeta struct {
	contentType string
	etagRaw     string
	etagGz      string
	rawSize     int64
	gzSize      int64
	hasGzip     bool
	immutable   bool
}

// SPA 负责静态文件直出（支持构建期预压缩 .gz 与 ETag 304）以及三态预渲染 index.html 回退。
type SPA struct {
	dist    fs.FS
	devMode bool
	ready   bool
	pages   map[string]renderedPage
	assets  map[string]assetMeta
}

// NewSPA 在启动阶段建立只读资源索引并预渲染三态 index.html，请求期零动态压缩与零切片替换。
func NewSPA(dist fs.FS, devMode bool) *SPA {
	s := &SPA{
		dist:    dist,
		devMode: devMode,
		pages:   make(map[string]renderedPage, 3),
		assets:  make(map[string]assetMeta),
	}
	if dist == nil {
		return s
	}
	if rawIndex, err := fs.ReadFile(dist, "index.html"); err == nil && len(rawIndex) > 0 {
		for _, theme := range []string{"auto", "light", "dark"} {
			body := bytes.Replace(rawIndex, []byte(themePlaceholder), []byte(theme), 1)
			s.pages[theme] = renderedPage{
				raw: body,
				gz:  compressBest(body),
			}
		}
		s.ready = true
	}
	s.indexAssets()
	return s
}

func (s *SPA) indexAssets() {
	_ = fs.WalkDir(s.dist, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := path.Clean(p)
		if name == ".gitkeep" || name == "index.html" || strings.HasSuffix(name, ".gz") {
			return nil
		}
		rawBytes, rErr := fs.ReadFile(s.dist, name)
		if rErr != nil {
			return nil
		}
		sum := sha256.Sum256(rawBytes)
		shortHash := hex.EncodeToString(sum[:8])
		meta := assetMeta{
			contentType: detectContentType(name),
			etagRaw:     `"` + shortHash + `"`,
			rawSize:     int64(len(rawBytes)),
			immutable:   strings.HasPrefix(name, "_app/"),
		}
		if gzInfo, gErr := fs.Stat(s.dist, name+".gz"); gErr == nil && !gzInfo.IsDir() {
			meta.hasGzip = true
			meta.gzSize = gzInfo.Size()
			meta.etagGz = `"` + shortHash + `-gz"`
		}
		s.assets[name] = meta
		return nil
	})
}

func compressBest(src []byte) []byte {
	var buf bytes.Buffer
	zw, err := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	if err != nil {
		return nil
	}
	if _, err := zw.Write(src); err != nil {
		return nil
	}
	if err := zw.Close(); err != nil {
		return nil
	}
	return buf.Bytes()
}

func detectContentType(name string) string {
	ext := strings.ToLower(path.Ext(name))
	switch ext {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json":
		return "application/json; charset=utf-8"
	case ".html":
		return "text/html; charset=utf-8"
	case ".ico":
		return "image/x-icon"
	case ".woff2":
		return "font/woff2"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	return "application/octet-stream"
}

// ServeHTTP 处理所有静态文件与前端 History 路由请求。
func (s *SPA) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	if isReservedAPIPath(p) {
		writeJSONError(w, http.StatusNotFound, "not_found", "接口不存在")
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "不支持的请求方法")
		return
	}
	if s.devMode {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("dev mode: run `pnpm --dir web dev` and open http://127.0.0.1:5173\n"))
		return
	}

	cleanName := strings.TrimPrefix(path.Clean(p), "/")
	if strings.HasPrefix(p, "/_app/") {
		s.serveAsset(w, r, cleanName)
		return
	}
	if cleanName != "" && cleanName != "." {
		if _, ok := s.assets[cleanName]; ok {
			s.serveAsset(w, r, cleanName)
			return
		}
	}
	s.serveIndex(w, r)
}

func isReservedAPIPath(p string) bool {
	return p == "/healthz" || p == "/api" || strings.HasPrefix(p, "/api/")
}

func (s *SPA) serveAsset(w http.ResponseWriter, r *http.Request, name string) {
	meta, ok := s.assets[name]
	if !ok || s.dist == nil {
		http.NotFound(w, r)
		return
	}

	h := w.Header()
	if meta.immutable {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "public, max-age=3600")
	}
	if meta.hasGzip {
		h.Set("Vary", "Accept-Encoding")
	}

	useGzip := meta.hasGzip && acceptsGzip(r)
	etag := meta.etagRaw
	targetPath := name
	size := meta.rawSize
	if useGzip {
		etag = meta.etagGz
		targetPath = name + ".gz"
		size = meta.gzSize
	}

	h.Set("ETag", etag)
	h.Set("Content-Type", meta.contentType)
	if etagMatches(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	f, err := s.dist.Open(targetPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer func() { _ = f.Close() }()

	if useGzip {
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.FormatInt(size, 10))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = io.Copy(w, f)
}

func (s *SPA) serveIndex(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-cache")
	h.Set("Vary", "Accept-Encoding, Cookie")
	if !s.ready {
		h.Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("前端尚未构建：请先运行 `pnpm --dir web build` 后再编译。\n"))
		return
	}

	theme := resolveTheme(r)
	page := s.pages[theme]
	h.Set("Content-Type", "text/html; charset=utf-8")

	body := page.raw
	if len(page.gz) > 0 && acceptsGzip(r) {
		h.Set("Content-Encoding", "gzip")
		body = page.gz
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(body)
}

func resolveTheme(r *http.Request) string {
	theme := r.Header.Get("X-Theme")
	if ck, err := r.Cookie(themeCookieName); err == nil && ck.Value != "" {
		theme = ck.Value
	}
	switch theme {
	case "light", "dark":
		return theme
	default:
		return "auto"
	}
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		token := strings.TrimSpace(part)
		if token == "gzip" || (strings.HasPrefix(token, "gzip;") && !strings.Contains(token, "q=0")) {
			return true
		}
	}
	return false
}

func etagMatches(header, target string) bool {
	if header == "" {
		return false
	}
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for _, item := range strings.Split(header, ",") {
		candidate := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(item), "W/"))
		if candidate == target {
			return true
		}
	}
	return false
}
