package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/ignvex/workbench/internal/config"
	"github.com/ignvex/workbench/internal/server"
)

var (
	version   = "dev"
	commit    = "none"
	buildTime = "unknown"
)

const usage = `Workbench — 纯本地计算的前端开发工具台（单二进制自托管）

用法:
  workbench [serve] [-config <path>] [-dev]   启动 HTTP 服务（默认子命令）
  workbench check-config [-config <path>]     校验配置文件后退出
  workbench version                           打印版本与构建信息

配置查找顺序:
  -config > $WORKBENCH_CONFIG > ./config.json > /root/workbench/config.json
  未显式指定且候选文件均不存在时，使用内置 1C2G 安全默认配置启动。
`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Print(usage)
		return nil
	}

	cmd := "serve"
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		cmd = args[0]
		args = args[1:]
	}

	switch cmd {
	case "version":
		fmt.Printf("workbench %s (commit %s, built %s)\n", version, commit, buildTime)
		return nil
	case "help":
		fmt.Print(usage)
		return nil
	case "serve", "check-config":
		return runWithConfig(cmd, args)
	default:
		fmt.Fprint(os.Stderr, usage)
		return fmt.Errorf("unknown command %q", cmd)
	}
}

func runWithConfig(cmd string, args []string) error {
	fs := flag.NewFlagSet(cmd, flag.ContinueOnError)
	configPath := fs.String("config", "", "config.json 的路径")
	devMode := fs.Bool("dev", false, "开发模式：前端由 Vite 提供")
	if err := fs.Parse(args); err != nil {
		return err
	}

	cfg, loadedPath, err := config.Load(*configPath)
	if err != nil {
		if errors.Is(err, config.ErrNotFound) {
			return fmt.Errorf("找不到指定的配置文件：%w（参考 config.example.json）", err)
		}
		return err
	}

	if cmd == "check-config" {
		src := loadedPath
		if src == "" {
			src = "(builtin defaults)"
		}
		fmt.Printf("config OK: %s (addr=%s, mem_limit_mib=%d)\n", src, cfg.Addr, cfg.MemLimitMiB)
		return nil
	}

	logger := newLogger(cfg.LogLevel, cfg.LogFormat)
	if loadedPath != "" {
		logger.Info("config loaded", "path", loadedPath)
	} else {
		logger.Info("using builtin default config", "addr", cfg.Addr)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	return server.Run(ctx, server.Options{
		Config:  cfg,
		Log:     logger,
		Build:   server.BuildInfo{Version: version, Commit: commit, BuildTime: buildTime},
		WebFS:   webAssets(),
		DevMode: *devMode,
	})
}

func newLogger(level, format string) *slog.Logger {
	var lv slog.Level
	switch level {
	case "debug":
		lv = slog.LevelDebug
	case "warn":
		lv = slog.LevelWarn
	case "error":
		lv = slog.LevelError
	default:
		lv = slog.LevelInfo
	}
	opts := &slog.HandlerOptions{Level: lv}
	if format == "text" {
		return slog.New(slog.NewTextHandler(os.Stdout, opts))
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, opts))
}
