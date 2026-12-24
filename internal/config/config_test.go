package config

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDefaultValid(t *testing.T) {
	cfg := Default()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("Default() should be valid, got %v", err)
	}
}

func TestLoadImplicitFallbackSkipsUnreadableRootDir(t *testing.T) {
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	emptyDir := t.TempDir()
	if err := os.Chdir(emptyDir); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.Chdir(origWD) }()

	t.Setenv("WORKBENCH_CONFIG", "")
	cfg, loaded, err := Load("")
	if err != nil {
		t.Fatalf("Load(\"\") in empty dir as non-root failed: %v", err)
	}
	if loaded == "" && cfg.Addr != "127.0.0.1:8080" {
		t.Fatalf("unexpected default addr: %s", cfg.Addr)
	}
}

func TestLoadExplicitNotFound(t *testing.T) {
	_, _, err := Load(filepath.Join(t.TempDir(), "missing.json"))
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
}

func TestLoadFileAndValidateRemoteGuard(t *testing.T) {
	dir := t.TempDir()
	badPath := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(badPath, []byte(`{"addr":"0.0.0.0:8080"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Load(badPath); err == nil || !strings.Contains(err.Error(), "allow_remote_listen") {
		t.Fatalf("expected non-loopback rejection, got %v", err)
	}

	okPath := filepath.Join(dir, "ok.json")
	content := `{
		"addr": "0.0.0.0:9090",
		"allow_remote_listen": true,
		"mem_limit_mib": 48,
		"idle_scavenge_mib": 6,
		"idle_scavenge_interval": "90s",
		"max_concurrent": 64
	}`
	if err := os.WriteFile(okPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, path, err := Load(okPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if path != okPath {
		t.Fatalf("path = %q, want %q", path, okPath)
	}
	if cfg.Addr != "0.0.0.0:9090" || cfg.MemLimitMiB != 48 || cfg.IdleScavengeInterval.Duration != 90*time.Second {
		t.Fatalf("unexpected parsed config: %+v", cfg)
	}
}

func TestUnknownFieldRejected(t *testing.T) {
	p := filepath.Join(t.TempDir(), "unknown.json")
	if err := os.WriteFile(p, []byte(`{"typo_field": 1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Load(p); err == nil {
		t.Fatal("expected error for unknown JSON field")
	}
}
