package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/ignvex/workbench/internal/config"
	"github.com/ignvex/workbench/internal/runtimegc"
	"github.com/ignvex/workbench/internal/systemd"
)

const shutdownBudget = 15 * time.Second

// BuildInfo 记录由 -ldflags 注入的构建元数据。
type BuildInfo struct {
	Version   string
	Commit    string
	BuildTime string
}

// Options 定义启动 HTTP 服务所需的全部依赖。
type Options struct {
	Config  config.Config
	Log     *slog.Logger
	Build   BuildInfo
	WebFS   fs.FS
	DevMode bool
}

// NewHandler 组装完整的 HTTP 路由与中间件链，便于单测直接调用。
func NewHandler(opts Options, tracker *runtimegc.Tracker, started time.Time) http.Handler {
	log := opts.Log
	if log == nil {
		log = slog.Default()
	}
	if started.IsZero() {
		started = time.Now()
	}

	spa := NewSPA(opts.WebFS, opts.DevMode)
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", handleHealth)
	mux.HandleFunc("HEAD /healthz", handleHealth)
	mux.HandleFunc("GET /api/v1/info", handleInfo(opts.Build, started))
	mux.HandleFunc("POST /api/v1/theme/{theme}", handleThemeCookie)
	mux.Handle("/", spa)

	var h http.Handler = mux
	h = withSecurityHeaders(opts.DevMode, h)
	h = withAccessLog(log, opts.Config.AccessLog, h)
	h = withLimitsAndRecovery(opts.Config.MaxConcurrent, tracker, log, h)
	return h
}

// Run 完成内存软墙设置、端口绑定、systemd 就绪通知、后台内存巡检与优雅停机。
func Run(ctx context.Context, opts Options) error {
	log := opts.Log
	if log == nil {
		log = slog.Default()
	}
	cfg := opts.Config

	effectiveMem := runtimegc.ApplyMemoryLimit(cfg.MemLimitMiB, log)
	tracker := runtimegc.NewTracker()
	started := time.Now()

	httpSrv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           NewHandler(opts, tracker, started),
		MaxHeaderBytes:    MaxRequestHeaderBytes,
		ReadHeaderTimeout: cfg.ReadHeaderTimeout.Duration,
		ReadTimeout:       cfg.ReadTimeout.Duration,
		WriteTimeout:      cfg.WriteTimeout.Duration,
		IdleTimeout:       cfg.IdleTimeout.Duration,
	}

	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.Addr, err)
	}

	bgCtx, bgCancel := context.WithCancel(context.Background())
	defer bgCancel()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		systemd.KeepWatchdog(bgCtx, log)
	}()
	go func() {
		defer wg.Done()
		tracker.RunIdleScavenger(bgCtx, cfg.IdleScavengeInterval.Duration, cfg.IdleScavengeMiB, log)
	}()

	srvErr := make(chan error, 1)
	go func() {
		if sErr := httpSrv.Serve(ln); sErr != nil && !errors.Is(sErr, http.ErrServerClosed) {
			srvErr <- sErr
		}
		close(srvErr)
	}()

	_ = systemd.Ready()
	_ = systemd.Status("serving on %s (mem_limit=%dMiB)", cfg.Addr, effectiveMem>>20)
	log.Info("workbench listening",
		"addr", cfg.Addr,
		"version", opts.Build.Version,
		"mem_limit_mib", effectiveMem>>20,
		"dev_mode", opts.DevMode,
	)

	select {
	case sErr := <-srvErr:
		shutdown(httpSrv, bgCancel, &wg, log)
		if sErr != nil {
			return fmt.Errorf("http serve: %w", sErr)
		}
		return nil
	case <-ctx.Done():
	}

	shutdown(httpSrv, bgCancel, &wg, log)
	return nil
}

func shutdown(httpSrv *http.Server, bgCancel context.CancelFunc, wg *sync.WaitGroup, log *slog.Logger) {
	_ = systemd.Stopping()
	log.Info("shutting down")

	bgCancel()
	stopCtx, cancel := context.WithTimeout(context.Background(), shutdownBudget)
	defer cancel()

	if err := httpSrv.Shutdown(stopCtx); err != nil {
		log.Warn("graceful http shutdown failed", "err", err)
		_ = httpSrv.Close()
	}
	wg.Wait()
	log.Info("stopped cleanly")
}

func handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write([]byte(`{"status":"ok"}`))
}

func handleInfo(build BuildInfo, started time.Time) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"name":       "workbench",
			"version":    build.Version,
			"commit":     build.Commit,
			"build_time": build.BuildTime,
			"uptime_sec": int64(time.Since(started).Seconds()),
		})
	}
}

func handleThemeCookie(w http.ResponseWriter, r *http.Request) {
	theme := r.PathValue("theme")
	switch theme {
	case "light", "dark", "auto":
	default:
		writeJSONError(w, http.StatusBadRequest, "invalid_theme", "theme 必须是 light、dark 或 auto")
		return
	}
	// #nosec G124 -- 仅存储三态主题渲染提示(非凭据)，前端切换时需直接读写且需兼容反代后置 HTTP
	http.SetCookie(w, &http.Cookie{
		Name:     themeCookieName,
		Value:    theme,
		Path:     "/",
		MaxAge:   31536000,
		SameSite: http.SameSiteLaxMode,
		Secure:   r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https",
		HttpOnly: false,
	})
	writeJSON(w, http.StatusOK, map[string]string{"theme": theme})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{
		"error":   code,
		"message": message,
	})
}
