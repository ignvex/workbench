// Package systemd 实现无外部依赖的 sd_notify(3) 子集（READY / STATUS / WATCHDOG / STOPPING）。
//
// 非 systemd 环境（无 $NOTIFY_SOCKET）下所有函数均为安全的空操作，
// 同一份静态二进制既能在开发机直接运行，也能受 systemd Type=notify 托管。
package systemd

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

func notifySocket() (string, bool) {
	addr := os.Getenv("NOTIFY_SOCKET")
	if addr == "" {
		return "", false
	}
	if addr[0] == '@' {
		return "\x00" + addr[1:], true
	}
	return addr, true
}

// Notify 向 systemd 发送一行 KEY=VALUE 状态报文。
func Notify(state string) error {
	addr, ok := notifySocket()
	if !ok {
		return nil
	}
	conn, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: addr, Net: "unixgram"})
	if err != nil {
		return fmt.Errorf("dial notify socket: %w", err)
	}
	defer func() { _ = conn.Close() }()

	if _, err := conn.Write([]byte(state)); err != nil {
		return fmt.Errorf("write notify socket: %w", err)
	}
	return nil
}

// Ready 通知 systemd 监听端口已就绪，可接收外部流量。
func Ready() error { return Notify("READY=1") }

// Stopping 通知 systemd 进程进入优雅关闭流程。
func Stopping() error { return Notify("STOPPING=1") }

// Status 更新 systemctl status 中的单行运行状态描述。
func Status(format string, args ...any) error {
	msg := fmt.Sprintf(format, args...)
	msg = strings.NewReplacer("\r", " ", "\n", " ").Replace(msg)
	return Notify("STATUS=" + msg)
}

// WatchdogInterval 解析 $WATCHDOG_USEC；未启用时返回 0。
func WatchdogInterval() time.Duration {
	raw := os.Getenv("WATCHDOG_USEC")
	if raw == "" {
		return 0
	}
	usec, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || usec <= 0 {
		return 0
	}
	return time.Duration(usec) * time.Microsecond
}

// KeepWatchdog 按 WatchdogSec 的一半周期发送心跳，直到 ctx 取消。
func KeepWatchdog(ctx context.Context, log *slog.Logger) {
	interval := WatchdogInterval()
	if interval <= 0 {
		return
	}
	if log == nil {
		log = slog.Default()
	}
	tick := time.NewTicker(interval / 2)
	defer tick.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if err := Notify("WATCHDOG=1"); err != nil {
				log.Warn("sd_notify watchdog failed", "err", err)
			}
		}
	}
}
