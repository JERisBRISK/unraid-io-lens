package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func flushTestManager(t *testing.T) (*retainedManager, string, *time.Time, *int) {
	t.Helper()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	m.segmentMax = 1 << 20
	cur := now
	m.now = func() time.Time { return cur }
	syncs := 0
	m.syncFile = func(*os.File) error { syncs++; return nil }
	return m, dir, &cur, &syncs
}

func TestRetainedBatchNoWriteBeforeThresholdThenTimeFlush(t *testing.T) {
	m, dir, cur, syncs := flushTestManager(t)
	now := *cur
	st := m.tick(testSnap(now), nil)
	if st.BufferedRecords != 1 || st.Segments != 0 {
		t.Fatalf("first tick should buffer only: %+v", st)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("dir created before flush, err=%v", err)
	}
	*cur = now.Add(14 * time.Second)
	st = m.tick(testSnap(now), nil)
	if st.Segments != 0 || st.BufferedRecords != 2 {
		t.Fatalf("14s tick flushed early: %+v", st)
	}
	*cur = now.Add(15 * time.Second)
	st = m.tick(testSnap(now), nil)
	if st.Segments != 1 || st.BufferedRecords != 0 || st.LastFlush != *cur {
		t.Fatalf("15s tick did not flush batch: %+v", st)
	}
	if *syncs != 1 || st.LastSync != *cur {
		t.Errorf("first flush should fsync once: syncs=%d %+v", *syncs, st)
	}
	segs, _ := m.scanSegments(dir)
	b, _ := os.ReadFile(filepath.Join(dir, segs[0].name))
	if strings.Count(string(b), "\n") != 3 {
		t.Errorf("segment lines = %q", b)
	}
}

func TestRetainedBatchSizeFlush(t *testing.T) {
	m, _, cur, _ := flushTestManager(t)
	m.flushBytes = 1500 // two ~983-byte records cross it
	now := *cur
	st := m.tick(testSnap(now), nil)
	if st.Segments != 0 {
		t.Fatalf("flushed below size threshold: %+v", st)
	}
	*cur = now.Add(2 * time.Second)
	st = m.tick(testSnap(now), nil)
	if st.Segments != 1 || st.BufferedRecords != 0 {
		t.Fatalf("size threshold did not flush: %+v", st)
	}
}

func TestRetainedSyncCadenceAndStopFlush(t *testing.T) {
	m, _, cur, syncs := flushTestManager(t)
	now := *cur
	m.tick(testSnap(now), nil)
	*cur = now.Add(15 * time.Second)
	m.tick(testSnap(now), nil) // flush + first fsync
	if *syncs != 1 {
		t.Fatalf("syncs=%d want 1", *syncs)
	}
	*cur = now.Add(30 * time.Second)
	m.tick(testSnap(now), nil)
	*cur = now.Add(45 * time.Second)
	st := m.tick(testSnap(now), nil) // flush, fsync not yet due
	if st.BufferedRecords != 0 || *syncs != 1 {
		t.Fatalf("flush at 45s should not fsync: syncs=%d %+v", *syncs, st)
	}
	*cur = now.Add(60 * time.Second)
	m.tick(testSnap(now), nil) // buffered
	*cur = now.Add(75 * time.Second)
	m.tick(testSnap(now), nil) // flush, fsync due (>=60s since last)
	if *syncs != 2 {
		t.Fatalf("syncs=%d want 2", *syncs)
	}
	// Clean stop flushes + fsyncs immediately.
	*cur = now.Add(77 * time.Second)
	m.tick(testSnap(now), nil)
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	if len(m.buffer) != 0 || *syncs != 3 || m.lastFlush != *cur || m.lastSync != *cur {
		t.Errorf("stop flush wrong: buffer=%d syncs=%d flush=%v sync=%v",
			len(m.buffer), *syncs, m.lastFlush, m.lastSync)
	}
}

func TestRetainedRotationSyncs(t *testing.T) {
	m, dir, cur, syncs := flushTestManager(t)
	m.segmentMax = 600 // each ~983-byte record gets its own segment
	now := *cur
	m.tick(testSnap(now), nil)
	*cur = now.Add(15 * time.Second)
	st := m.tick(testSnap(now), nil) // batch of 2 rotates mid-flush
	if st.Segments != 2 {
		t.Fatalf("segments=%d want 2 (%+v)", st.Segments, st)
	}
	// Leaving segment 1 fsyncs; final segment fsyncs (first sync due).
	if *syncs < 2 {
		t.Errorf("rotation syncs=%d want >=2", *syncs)
	}
	segs, _ := m.scanSegments(dir)
	for _, s := range segs {
		b, _ := os.ReadFile(filepath.Join(dir, s.name))
		if strings.Count(string(b), "\n") != 1 {
			t.Errorf("segment %s lines wrong: %q", s.name, b)
		}
	}
}

func TestPurgeExtendedClearsBufferAndSyncsDir(t *testing.T) {
	m, dir, cur, syncs := flushTestManager(t)
	now := *cur
	m.tick(testSnap(now), nil)
	*cur = now.Add(15 * time.Second)
	m.tick(testSnap(now), nil) // flushed segment exists
	m.tick(testSnap(now), nil) // buffered record
	if len(m.buffer) != 1 {
		t.Fatalf("setup buffer=%d", len(m.buffer))
	}
	before := *syncs
	if err := m.purgeExtended(nil); err != nil {
		t.Fatal(err)
	}
	if len(m.buffer) != 0 || m.bufferedBytes != 0 {
		t.Error("purge did not clear RAM batch")
	}
	if *syncs != before+1 {
		t.Errorf("purge dir fsync missing: %d -> %d", before, *syncs)
	}
	segs, _ := m.scanSegments(dir)
	if len(segs) != 0 {
		t.Errorf("segments remain: %v", segs)
	}
	// Nothing buffered flushes later.
	*cur = now.Add(time.Hour)
	st := m.tick(testSnap(now), nil)
	if st.Segments != 0 {
		t.Errorf("purged batch flushed later: %+v", st)
	}
}

func TestRetainedWriteErrorBufferBounded(t *testing.T) {
	m, dir, cur, _ := flushTestManager(t)
	// Make history dir creation fail: parent is a regular file.
	parent := filepath.Dir(dir)
	if err := os.MkdirAll(filepath.Dir(parent), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(parent, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	m.bufferCap = 2500 // ~2 records
	now := *cur
	var st RetainedStats
	for i := 0; i < 10; i++ {
		*cur = now.Add(time.Duration(i*16) * time.Second)
		st = m.tick(testSnap(now), nil)
		if m.bufferedBytes > m.bufferCap {
			t.Fatalf("buffer unbounded: %d > %d", m.bufferedBytes, m.bufferCap)
		}
	}
	if st.LastError == "" {
		t.Error("write error not surfaced")
	}
	if st.DroppedRecords == 0 || st.DroppedBytes == 0 {
		t.Errorf("drops not counted: %+v", st)
	}
	if st.Estimate.AvgBytesPerDay <= 0 {
		t.Error("estimate must keep observing per tick despite errors")
	}
}

func TestRetainedPoolDisappearanceBuffersBounded(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m := newRetainedManager(retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true})
	m.bufferCap = 2500
	m.estimatePath = filepath.Join(t.TempDir(), "estimate.json")
	cur := now
	m.now = func() time.Time { return cur }
	var st RetainedStats
	for i := 0; i < 10; i++ {
		cur = now.Add(time.Duration(i*2) * time.Second)
		st = m.tick(testSnap(now), nil) // no pool statuses
	}
	if st.Available || st.LastError == "" {
		t.Errorf("pool loss not surfaced: %+v", st)
	}
	if m.bufferedBytes > m.bufferCap || st.DroppedRecords == 0 {
		t.Errorf("pool-loss buffer unbounded/uncounted: %d %+v",
			m.bufferedBytes, st)
	}
	if st.Bytes != st.BufferedBytes {
		t.Errorf("bytes should be buffered-only without pool: %+v", st)
	}
}
