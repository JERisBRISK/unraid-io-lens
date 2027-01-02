package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRAMHistoryTickPrunePurge(t *testing.T) {
	dir := t.TempDir()
	r := newRAMHistory(dir)
	r.indexBuilder = newFastIndexBuilder(t)
	now := time.Date(2026, 12, 24, 20, 0, 0, 0, time.UTC)
	r.now = func() time.Time { return now }
	snap := Snapshot{Time: now, WindowSec: 2,
		CaptureFilenames: true, captureSet: true,
		CorrelationID: "20261224T200000.000000000Z-a1b2c3d4-000000000001"}
	stats, err := r.tick(snap)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Segments != 1 || stats.Bytes == 0 {
		t.Fatalf("stats = %+v", stats)
	}
	data, err := os.ReadFile(
		filepath.Join(dir, filepath.Base(r.segments()[0])))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), snap.CorrelationID) {
		t.Fatalf("record missing correlation: %s", data)
	}
	// Two hours later a new tick prunes the old segment.
	now = now.Add(2 * time.Hour)
	snap.Time = now
	snap.CorrelationID = "20261224T200000.000000000Z-a1b2c3d4-000000000002"
	if _, err := r.tick(snap); err != nil {
		t.Fatal(err)
	}
	if got := len(r.segments()); got != 1 {
		t.Fatalf("segments after prune = %d, want 1", got)
	}
	if err := r.purge(); err != nil {
		t.Fatal(err)
	}
	if got := len(r.segments()); got != 0 {
		t.Fatalf("segments after purge = %d, want 0", got)
	}
}
