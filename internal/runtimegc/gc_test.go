package runtimegc

import (
	"context"
	"io"
	"log/slog"
	"runtime/debug"
	"testing"
	"time"
)

func TestApplyMemoryLimitConfigAndRestore(t *testing.T) {
	prev := debug.SetMemoryLimit(-1)
	defer debug.SetMemoryLimit(prev)

	t.Setenv("GOMEMLIMIT", "")
	silent := slog.New(slog.NewTextHandler(io.Discard, nil))

	got := ApplyMemoryLimit(64, silent)
	if got != 64<<20 {
		t.Fatalf("ApplyMemoryLimit(64) = %d, want %d", got, 64<<20)
	}
}

func TestTrackerIdleAndScavengeLifecycle(t *testing.T) {
	silent := slog.New(slog.NewTextHandler(io.Discard, nil))
	tr := NewTracker()
	tr.Touch()

	// 刚活跃过，未满 minIdle 时绝不触发。
	if tr.CheckAndScavenge(time.Now(), time.Minute, 1, silent) {
		t.Fatal("should not scavenge before minIdle elapsed")
	}

	// 模拟已静置 5 分钟且阈值极低（1 字节）：若当前存在未释放页则应触发，且不崩溃。
	future := time.Now().Add(5 * time.Minute)
	snap := Snapshot()
	if snap.UnreleasedBytes > 0 {
		if !tr.CheckAndScavenge(future, time.Minute, 1, silent) {
			t.Fatal("expected scavenge when idle and unreleased > threshold")
		}
		if tr.ScavengeCount() != 1 {
			t.Fatalf("ScavengeCount = %d, want 1", tr.ScavengeCount())
		}
	}

	// 验证后台协程在 ctx 取消时干净退出，不泄漏 goroutine。
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		tr.RunIdleScavenger(ctx, 20*time.Millisecond, 8, silent)
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("RunIdleScavenger did not exit after context cancellation")
	}
}
