package systemd

import (
	"net"
	"path/filepath"
	"testing"
	"time"
)

func TestNotifyNoopWithoutEnv(t *testing.T) {
	t.Setenv("NOTIFY_SOCKET", "")
	if err := Ready(); err != nil {
		t.Fatalf("Ready() without NOTIFY_SOCKET should be nil, got %v", err)
	}
}

func TestNotifyUnixDatagram(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "notify.sock")
	conn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: sock, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()

	t.Setenv("NOTIFY_SOCKET", sock)
	if err := Ready(); err != nil {
		t.Fatalf("Ready() failed: %v", err)
	}

	buf := make([]byte, 64)
	_ = conn.SetReadDeadline(time.Now().Add(time.Second))
	n, err := conn.Read(buf)
	if err != nil {
		t.Fatalf("read datagram: %v", err)
	}
	if string(buf[:n]) != "READY=1" {
		t.Fatalf("got %q, want READY=1", string(buf[:n]))
	}
}

func TestWatchdogInterval(t *testing.T) {
	t.Setenv("WATCHDOG_USEC", "60000000")
	if got := WatchdogInterval(); got != 60*time.Second {
		t.Fatalf("WatchdogInterval() = %v, want 60s", got)
	}
}
