// Package config 负责加载、环境变量覆盖与聚合校验运行配置。
//
// 无状态服务不需要强制配置文件存在：未显式指定且默认路径不存在时，
// 直接以安全默认值启动（监听 127.0.0.1:8080、64MiB 软内存墙），开箱即用。
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ErrNotFound 在显式指定的配置文件不存在时返回。
var ErrNotFound = errors.New("config file not found")

// DefaultInstallConfig 是 /root 一键安装脚本默认的配置文件位置。
const DefaultInstallConfig = "/root/workbench/config.json"

// Duration 封装 time.Duration，支持 JSON 字符串（如 "5s"、"2m"）反序列化。
type Duration struct {
	time.Duration
}

// UnmarshalJSON 解析形如 "30s" 的时长字符串。
func (d *Duration) UnmarshalJSON(b []byte) error {
	var raw string
	if err := json.Unmarshal(b, &raw); err != nil {
		return fmt.Errorf("duration must be a string (e.g. \"5s\"): %w", err)
	}
	parsed, err := time.ParseDuration(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid duration %q: %w", raw, err)
	}
	d.Duration = parsed
	return nil
}

// MarshalJSON 将 Duration 序列化回字符串。
func (d Duration) MarshalJSON() ([]byte, error) {
	return json.Marshal(d.Duration.String())
}

// Config 定义 Workbench 运行时全部可调参数。
type Config struct {
	Addr                 string   `json:"addr"`
	AllowRemoteListen    bool     `json:"allow_remote_listen"`
	MemLimitMiB          int64    `json:"mem_limit_mib"`
	IdleScavengeMiB      int64    `json:"idle_scavenge_mib"`
	IdleScavengeInterval Duration `json:"idle_scavenge_interval"`
	MaxConcurrent        int      `json:"max_concurrent"`
	ReadHeaderTimeout    Duration `json:"read_header_timeout"`
	ReadTimeout          Duration `json:"read_timeout"`
	WriteTimeout         Duration `json:"write_timeout"`
	IdleTimeout          Duration `json:"idle_timeout"`
	LogLevel             string   `json:"log_level"`
	LogFormat            string   `json:"log_format"`
	AccessLog            bool     `json:"access_log"`
}

// Default 返回针对 1C2G / 20G 服务器调优后的安全默认配置。
func Default() Config {
	return Config{
		Addr:                 "127.0.0.1:8080",
		AllowRemoteListen:    false,
		MemLimitMiB:          64,
		IdleScavengeMiB:      8,
		IdleScavengeInterval: Duration{2 * time.Minute},
		MaxConcurrent:        128,
		ReadHeaderTimeout:    Duration{5 * time.Second},
		ReadTimeout:          Duration{10 * time.Second},
		WriteTimeout:         Duration{15 * time.Second},
		IdleTimeout:          Duration{60 * time.Second},
		LogLevel:             "info",
		LogFormat:            "json",
		AccessLog:            true,
	}
}

// Load 按优先级加载配置：explicit > $WORKBENCH_CONFIG > ./config.json > /root/workbench/config.json。
//
// 显式传入的路径不存在时立即报错，绝不静默回退；未显式传入且候选文件均不存在时返回默认配置。
func Load(explicit string) (Config, string, error) {
	cfg := Default()

	target := strings.TrimSpace(explicit)
	if target == "" {
		target = strings.TrimSpace(os.Getenv("WORKBENCH_CONFIG"))
	}

	var loadedPath string
	if target != "" {
		if err := decodeFile(target, &cfg); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return Config{}, "", fmt.Errorf("%w: %s", ErrNotFound, target)
			}
			return Config{}, "", err
		}
		loadedPath = target
	} else {
		for _, candidate := range []string{"config.json", DefaultInstallConfig} {
			err := decodeFile(candidate, &cfg)
			if err == nil {
				loadedPath = candidate
				break
			}
			// 非 root 用户本地裸跑时无权穿越 0700 的 /root，隐式探测默认安装路径遇到 EACCES 应视同未安装并回退内置默认配置。
			if errors.Is(err, os.ErrNotExist) || (candidate == DefaultInstallConfig && errors.Is(err, os.ErrPermission)) {
				continue
			}
			return Config{}, "", err
		}
	}

	if err := applyEnvOverrides(&cfg); err != nil {
		return Config{}, "", err
	}
	if err := cfg.Validate(); err != nil {
		return Config{}, "", err
	}
	return cfg, loadedPath, nil
}

func decodeFile(path string, cfg *Config) error {
	cleanPath := filepath.Clean(path)
	// #nosec G304,G703 -- 路径仅来自管理员 CLI 参数、环境变量或固定安装路径
	raw, err := os.ReadFile(cleanPath)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(cfg); err != nil {
		return fmt.Errorf("parse config %s: %w", path, err)
	}
	return nil
}

func applyEnvOverrides(cfg *Config) error {
	if v := strings.TrimSpace(os.Getenv("WB_ADDR")); v != "" {
		cfg.Addr = v
	}
	if v := strings.TrimSpace(os.Getenv("WB_ALLOW_REMOTE")); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			return fmt.Errorf("invalid WB_ALLOW_REMOTE %q: %w", v, err)
		}
		cfg.AllowRemoteListen = b
	}
	if v := strings.TrimSpace(os.Getenv("WB_MEM_LIMIT_MIB")); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return fmt.Errorf("invalid WB_MEM_LIMIT_MIB %q: %w", v, err)
		}
		cfg.MemLimitMiB = n
	}
	return nil
}

// Validate 聚合校验所有字段边界，一次性返回全部违规项。
func (c Config) Validate() error {
	var errs []string
	if err := validateAddr(c.Addr, c.AllowRemoteListen); err != nil {
		errs = append(errs, err.Error())
	}
	if c.MemLimitMiB < 16 || c.MemLimitMiB > 2048 {
		errs = append(errs, "mem_limit_mib must be between 16 and 2048")
	}
	if c.IdleScavengeMiB < 0 || c.IdleScavengeMiB > 512 {
		errs = append(errs, "idle_scavenge_mib must be between 0 and 512")
	}
	if c.IdleScavengeMiB > 0 && c.IdleScavengeInterval.Duration < 10*time.Second {
		errs = append(errs, "idle_scavenge_interval must be >= 10s when idle_scavenge_mib > 0")
	}
	if c.MaxConcurrent < 4 || c.MaxConcurrent > 4096 {
		errs = append(errs, "max_concurrent must be between 4 and 4096")
	}
	errs = appendTimeoutErrors(errs, c)
	errs = appendLogErrors(errs, c)

	if len(errs) > 0 {
		return fmt.Errorf("invalid config: %s", strings.Join(errs, "; "))
	}
	return nil
}

func validateAddr(addr string, allowRemote bool) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("addr %q invalid: %w", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("addr %q has invalid port", addr)
	}
	if allowRemote {
		return nil
	}
	if host == "localhost" {
		return nil
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("addr %q listens on non-loopback interface; set allow_remote_listen=true if intended", addr)
	}
	return nil
}

func appendTimeoutErrors(errs []string, c Config) []string {
	if c.ReadHeaderTimeout.Duration < time.Second || c.ReadHeaderTimeout.Duration > 2*time.Minute {
		errs = append(errs, "read_header_timeout must be between 1s and 2m")
	}
	if c.ReadTimeout.Duration < time.Second || c.ReadTimeout.Duration > 5*time.Minute {
		errs = append(errs, "read_timeout must be between 1s and 5m")
	}
	if c.WriteTimeout.Duration < time.Second || c.WriteTimeout.Duration > 5*time.Minute {
		errs = append(errs, "write_timeout must be between 1s and 5m")
	}
	if c.IdleTimeout.Duration < 5*time.Second || c.IdleTimeout.Duration > 30*time.Minute {
		errs = append(errs, "idle_timeout must be between 5s and 30m")
	}
	return errs
}

func appendLogErrors(errs []string, c Config) []string {
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		errs = append(errs, "log_level must be debug, info, warn, or error")
	}
	switch c.LogFormat {
	case "json", "text":
	default:
		errs = append(errs, "log_format must be json or text")
	}
	return errs
}
