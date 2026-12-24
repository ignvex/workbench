// Package runtimegc 管理 1C2G 环境下的 Go 软内存上限与空闲期物理页回收。
//
// 设计原则：
//  1. 常态保持 GOGC=100 避免 1 vCPU 空转扫描，靠 GOMEMLIMIT 软墙在堆逼近上限时自动加密 GC；
//  2. 突发请求退潮并静置满一个周期后，仅在「未归还给 OS 的空闲堆页」超过阈值时调用一次
//     debug.FreeOSMemory()，把物理页还给宿主机内核，平稳低水位期零触发。
package runtimegc

import (
	"context"
	"log/slog"
	"os"
	"runtime"
	"runtime/debug"
	"sync/atomic"
	"time"
)

// Stats 汇总当前 Go 进程的堆与运行时内存快照，供诊断与测试断言。
type Stats struct {
	HeapAllocBytes    uint64 `json:"heap_alloc_bytes"`
	HeapInuseBytes    uint64 `json:"heap_inuse_bytes"`
	HeapIdleBytes     uint64 `json:"heap_idle_bytes"`
	HeapReleasedBytes uint64 `json:"heap_released_bytes"`
	UnreleasedBytes   int64  `json:"unreleased_idle_bytes"`
	SysBytes          uint64 `json:"sys_bytes"`
	MemLimitBytes     int64  `json:"mem_limit_bytes"`
	NumGC             uint32 `json:"num_gc"`
}

// Snapshot 读取当前内存统计信息。
func Snapshot() Stats {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	unreleased := int64(ms.HeapIdle) - int64(ms.HeapReleased) // #nosec G115 -- 堆大小远低于 int64 上限
	if unreleased < 0 {
		unreleased = 0
	}
	return Stats{
		HeapAllocBytes:    ms.HeapAlloc,
		HeapInuseBytes:    ms.HeapInuse,
		HeapIdleBytes:     ms.HeapIdle,
		HeapReleasedBytes: ms.HeapReleased,
		UnreleasedBytes:   unreleased,
		SysBytes:          ms.Sys,
		MemLimitBytes:     debug.SetMemoryLimit(-1),
		NumGC:             ms.NumGC,
	}
}

// ApplyMemoryLimit 设置 Go 运行时软内存上限。
//
// 若外部（如 systemd 的 Environment=GOMEMLIMIT=64MiB）已显式注入 GOMEMLIMIT，
// 则尊重环境变量不再覆盖；否则应用配置文件中的 limitMiB。
func ApplyMemoryLimit(limitMiB int64, log *slog.Logger) int64 {
	if log == nil {
		log = slog.Default()
	}
	if env := os.Getenv("GOMEMLIMIT"); env != "" {
		effective := debug.SetMemoryLimit(-1)
		log.Info("memory limit active", "source", "GOMEMLIMIT", "raw", env, "effective_bytes", effective)
		return effective
	}
	if limitMiB <= 0 {
		return debug.SetMemoryLimit(-1)
	}
	target := limitMiB << 20
	debug.SetMemoryLimit(target)
	log.Info("memory limit configured", "source", "config", "limit_mib", limitMiB, "effective_bytes", target)
	return target
}

// Tracker 无锁记录最近一次活跃请求的时间戳，用于判断实例是否进入空闲期。
type Tracker struct {
	lastActiveNano atomic.Int64
	scavengeCount  atomic.Uint64
}

// NewTracker 创建活跃度跟踪器，初始时刻设为当前时间。
func NewTracker() *Tracker {
	t := &Tracker{}
	t.lastActiveNano.Store(time.Now().UnixNano())
	return t
}

// Touch 记录一次请求活动。
//
// 为避免高频请求下多核原子写争用缓存行，距离上次写入不足 1 秒时跳过更新。
func (t *Tracker) Touch() {
	now := time.Now().UnixNano()
	prev := t.lastActiveNano.Load()
	if now-prev < int64(time.Second) {
		return
	}
	t.lastActiveNano.CompareAndSwap(prev, now)
}

// IdleFor 返回距离最近一次请求已静置的时长。
func (t *Tracker) IdleFor(now time.Time) time.Duration {
	last := t.lastActiveNano.Load()
	if last <= 0 {
		return 0
	}
	d := now.Sub(time.Unix(0, last))
	if d < 0 {
		return 0
	}
	return d
}

// ScavengeCount 返回自启动以来主动触发 FreeOSMemory 的累计次数。
func (t *Tracker) ScavengeCount() uint64 {
	return t.scavengeCount.Load()
}

// CheckAndScavenge 执行单次空闲内存评估；满足空闲时长与未归还阈值时释放物理页。
func (t *Tracker) CheckAndScavenge(now time.Time, minIdle time.Duration, thresholdBytes int64, log *slog.Logger) bool {
	if thresholdBytes <= 0 || t.IdleFor(now) < minIdle {
		return false
	}
	before := Snapshot()
	if before.UnreleasedBytes < thresholdBytes {
		return false
	}

	debug.FreeOSMemory()
	t.scavengeCount.Add(1)

	if log != nil {
		after := Snapshot()
		log.Info("idle memory scavenged",
			"before_unreleased_kib", before.UnreleasedBytes>>10,
			"after_unreleased_kib", after.UnreleasedBytes>>10,
			"heap_inuse_kib", after.HeapInuseBytes>>10,
		)
	}
	return true
}

// RunIdleScavenger 启动绑定在 ctx 上的后台低频内存巡检协程；ctx 取消后立即退出。
func (t *Tracker) RunIdleScavenger(
	ctx context.Context,
	interval time.Duration,
	thresholdMiB int64,
	log *slog.Logger,
) {
	if thresholdMiB <= 0 || interval <= 0 {
		return
	}
	thresholdBytes := thresholdMiB << 20
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			t.CheckAndScavenge(now, interval, thresholdBytes, log)
		}
	}
}
