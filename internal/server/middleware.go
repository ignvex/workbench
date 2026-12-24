// Package server 实现零第三方依赖的 HTTP 服务、安全头与预压缩嵌入式 SPA 分发。
package server

import (
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/ignvex/workbench/internal/runtimegc"
)

const (
	// MaxRequestBodyBytes 限制所有入站请求体不超过 4 KB，杜绝大 Body 撑爆内存。
	MaxRequestBodyBytes = 4 << 10
	// MaxRequestHeaderBytes 将标准库默认的 1 MB 请求头上限收紧到 8 KB。
	MaxRequestHeaderBytes = 8 << 10
)

var prodCSP = strings.Join([]string{
	"default-src 'none'",
	"script-src 'self'",
	"style-src 'self'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"media-src 'self' blob:",
	"connect-src 'self'",
	"worker-src 'self'",
	"frame-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
}, "; ")

var devCSP = strings.Join([]string{
	"default-src 'none'",
	"script-src 'self' 'unsafe-inline'",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self' data:",
	"media-src 'self' blob:",
	"connect-src 'self' ws: wss:",
	"worker-src 'self'",
	"frame-src 'none'",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'self'",
	"frame-ancestors 'none'",
}, "; ")

type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	n, err := r.ResponseWriter.Write(b)
	r.bytes += n
	return n, err
}

func withSecurityHeaders(devMode bool, next http.Handler) http.Handler {
	csp := prodCSP
	if devMode {
		csp = devCSP
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		h.Set("Permissions-Policy", "geolocation=(), microphone=(), camera=(self)")
		next.ServeHTTP(w, r)
	})
}

func withLimitsAndRecovery(
	maxConcurrent int,
	tracker *runtimegc.Tracker,
	log *slog.Logger,
	next http.Handler,
) http.Handler {
	var sem chan struct{}
	if maxConcurrent > 0 {
		sem = make(chan struct{}, maxConcurrent)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sem != nil {
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			default:
				w.Header().Set("Retry-After", "1")
				writeJSONError(w, http.StatusServiceUnavailable, "overloaded", "请求过于密集，请稍后重试")
				return
			}
		}

		if tracker != nil {
			tracker.Touch()
		}
		r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodyBytes)

		defer func() {
			if rec := recover(); rec != nil {
				log.Error("http panic recovered", "panic", rec, "path", r.URL.Path)
				writeJSONError(w, http.StatusInternalServerError, "internal", "服务器内部错误")
			}
		}()

		next.ServeHTTP(w, r)
	})
}

func withAccessLog(log *slog.Logger, enabled bool, next http.Handler) http.Handler {
	if !enabled {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if p == "/healthz" || strings.HasPrefix(p, "/_app/") {
			next.ServeHTTP(w, r)
			return
		}
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		start := time.Now()
		next.ServeHTTP(rec, r)
		log.Info("http",
			"method", r.Method,
			"path", p,
			"status", rec.status,
			"bytes", rec.bytes,
			"took_ms", time.Since(start).Milliseconds(),
		)
	})
}
