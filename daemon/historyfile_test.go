package main

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

const victimText = "keep me\n"

func plantVictim(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(p, []byte(victimText), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func assertVictim(t *testing.T, p string) {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil || string(b) != victimText {
		t.Fatalf("victim changed: %q, %v", b, err)
	}
}

// A planted segment that sorts last becomes the append target.
func TestFlushRefusesPlantedSegment(t *testing.T) {
	plants := map[string]func(victim, path string) error{
		"symlink":  os.Symlink,
		"hardlink": os.Link,
		"fifo":     func(_, path string) error { return syscall.Mkfifo(path, 0o600) },
	}
	for name, plant := range plants {
		t.Run(name, func(t *testing.T) {
			m, dir := testRetained(t, retainedConfig{Enabled: true}, 1<<40, 1<<39)
			m.segmentMax = 1 << 20
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			victim := plantVictim(t)
			seg := segmentName(m.now().Add(time.Hour), 1)
			if err := plant(victim, filepath.Join(dir, seg)); err != nil {
				t.Fatal(err)
			}
			m.buffer = [][]byte{[]byte("{}\n")}
			m.bufferedBytes = 3
			if err := m.flush(nil, m.now(), true); err == nil {
				t.Fatal("flush wrote to a planted segment")
			}
			assertVictim(t, victim)
		})
	}
}

func TestHistoryDirRefusesLinks(t *testing.T) {
	for _, level := range []string{"history", ".io-lens"} {
		t.Run(level, func(t *testing.T) {
			m, dir := testRetained(t, retainedConfig{Enabled: true}, 1<<40, 1<<39)
			outside := t.TempDir()
			link := dir
			if level == ".io-lens" {
				link = filepath.Dir(dir)
			} else if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, link); err != nil {
				t.Fatal(err)
			}
			temp := filepath.Join(outside, "other"+aggregateTempSuffix)
			if err := os.WriteFile(temp, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			m.buffer = [][]byte{[]byte("{}\n")}
			m.bufferedBytes = 3
			if err := m.flush(nil, m.now(), true); err == nil {
				t.Fatal("flush followed a linked directory")
			}
			if err := m.purgeExtended(nil); level == "history" && err == nil {
				t.Fatal("purge followed a linked directory")
			}
			if entries, _ := os.ReadDir(outside); level == "history" && len(entries) != 1 {
				t.Fatalf("linked directory was changed: %v", entries)
			}
		})
	}
}

// O_TRUNC must not empty a linked file before the checks run.
func TestOpenHistoryFileTruncatesOnlyPlainFiles(t *testing.T) {
	dir := t.TempDir()
	flag := os.O_CREATE | os.O_TRUNC | os.O_WRONLY
	for name, plant := range map[string]func(string, string) error{
		"symlink": os.Symlink, "hardlink": os.Link} {
		victim := plantVictim(t)
		p := filepath.Join(dir, name)
		if err := plant(victim, p); err != nil {
			t.Fatal(err)
		}
		if f, err := openHistoryFile(p, flag, 0o600); err == nil {
			f.Close()
			t.Fatalf("%s was opened", name)
		}
		assertVictim(t, victim)
	}
	plain := plantVictim(t)
	f, err := openHistoryFile(plain, flag, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if info, _ := os.Stat(plain); info.Size() != 0 {
		t.Fatal("plain file was not truncated")
	}
}
