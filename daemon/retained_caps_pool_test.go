package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRetainedProcessSMBFullListsAndTruncation(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	snap := Snapshot{Time: now, WindowSec: 2}
	for i := 0; i < retainedListCap+7; i++ {
		snap.allProcesses = append(snap.allProcesses,
			ProcRate{PID: int32(i + 1), Comm: fmt.Sprintf("proc%d", i%10),
				ReadMBs: 1})
		snap.allSMBOpen = append(snap.allSMBOpen,
			SMBOpenFile{Share: "media", Rel: fmt.Sprintf("f%d.mkv", i),
				Client: "192.0.2.9", User: "alex", Access: "R"})
	}
	snap.Processes = snap.allProcesses[:liveListCap]
	snap.SMBOpen = snap.allSMBOpen[:liveListCap]
	// Simulate buildSnapshot's retained-cap accounting.
	var pt, st int
	snap.allProcesses, pt = capRetainedList(snap.allProcesses)
	snap.allSMBOpen, st = capRetainedList(snap.allSMBOpen)
	snap.processesTruncated, snap.smbTruncated = pt, st

	rec := makeRetainedRecord(snap, true)
	if len(rec.Processes) != retainedListCap ||
		len(rec.SMBOpen) != retainedListCap {
		t.Fatalf("retained lists = %d/%d, want %d each",
			len(rec.Processes), len(rec.SMBOpen), retainedListCap)
	}
	if rec.ProcessesTruncated != 7 || rec.SMBTruncated != 7 {
		t.Errorf("truncated = %d/%d, want 7/7",
			rec.ProcessesTruncated, rec.SMBTruncated)
	}
	if len(snap.Processes) != liveListCap || len(snap.SMBOpen) != liveListCap {
		t.Errorf("live lists changed: %d/%d",
			len(snap.Processes), len(snap.SMBOpen))
	}
	// Filenames-off aggregates come from the full retained lists.
	off := makeRetainedRecord(snap, false)
	var procTotal float64
	for _, p := range off.Processes {
		if p.PID == 0 {
			t.Errorf("filenames-off process pid lost: %+v", p)
		}
		procTotal += p.ReadMBs
	}
	if procTotal != retainedListCap {
		t.Errorf("filenames-off process aggregate total = %v, want %d",
			procTotal, retainedListCap)
	}
	if len(off.SMBAgg) != 1 || off.SMBAgg[0].Count != retainedListCap ||
		off.SMBAgg[0].Client != "192.0.2.9" ||
		off.SMBAgg[0].User != "alex" || off.SMBAgg[0].Share != "media" ||
		off.SMBAgg[0].Access != "R" {
		t.Errorf("filenames-off SMB aggregate wrong: %+v", off.SMBAgg)
	}
	if off.ProcessesTruncated != 7 || off.SMBTruncated != 7 {
		t.Errorf("filenames-off truncated = %d/%d",
			off.ProcessesTruncated, off.SMBTruncated)
	}
}

func TestRetainedPoolSelection(t *testing.T) {
	statuses := []MountStatus{
		{Path: "/mnt/disk1", Class: "array", Logical: "disk1"},
		{Path: "/mnt/fast", Class: "pool", Logical: "fast"},
		{Path: "/mnt/cache", Class: "pool", Logical: "cache"},
		{Path: "/mnt/nvme-pool", Class: "pool"}, // logical from path base
	}
	if st, ok := discoverPool(statuses, "auto"); !ok || st.Logical != "cache" {
		t.Errorf("auto = %+v ok=%v, want cache", st, ok)
	}
	if st, ok := discoverPool(statuses, "fast"); !ok || st.Path != "/mnt/fast" {
		t.Errorf("fast = %+v ok=%v", st, ok)
	}
	if st, ok := discoverPool(statuses, "nvme-pool"); !ok ||
		st.Path != "/mnt/nvme-pool" {
		t.Errorf("path-base match = %+v ok=%v", st, ok)
	}
	// Selected pool missing: unavailable, never another pool.
	if st, ok := discoverPool(statuses, "gone"); ok {
		t.Errorf("missing selected pool fell back to %+v", st)
	}
	// Validation.
	for _, bad := range []string{"../etc", "a/b", "a b", "a.b",
		strings.Repeat("a", 65)} {
		cfg := retainedConfig{DepthHours: 24, MinPercent: 0.005,
			MaxPercent: 0.01, PressurePercent: 2, Pool: bad}
		if err := cfg.validate(); err == nil {
			t.Errorf("pool %q should be rejected", bad)
		}
	}
	for _, good := range []string{"", "auto", "cache", "fast_pool-2"} {
		cfg := retainedConfig{DepthHours: 24, MinPercent: 0.005,
			MaxPercent: 0.01, PressurePercent: 2, Pool: good}
		if err := cfg.validate(); err != nil {
			t.Errorf("pool %q rejected: %v", good, err)
		}
	}
}

func TestRetainedPoolStatsListAndMissing(t *testing.T) {
	statuses := []MountStatus{
		{Path: "/mnt/fast", Class: "pool", Logical: "fast"},
		{Path: "/mnt/cache", Class: "pool", Logical: "cache"},
	}
	m := newRetainedManager(retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 2,
		CaptureFilenames: true, Filenames: true, Pool: "fast"})
	m.estimatePath = t.TempDir() + "/estimate.json"
	m.statfs = func(path string) (int64, int64, error) {
		if path == "/mnt/fast" || path == "/mnt/fast/.io-lens/history" {
			return 2_000_000_000_000, 500_000_000_000, nil
		}
		return 1_000_000_000_000, 250_000_000_000, nil
	}
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }
	st := m.tick(testSnap(now), statuses)
	if !st.Available || st.Pool != "fast" || st.SelectedPool != "fast" {
		t.Fatalf("selected stats wrong: %+v", st)
	}
	if len(st.Pools) != 2 || st.Pools[0].Logical != "cache" ||
		st.Pools[1].Logical != "fast" || !st.Pools[1].Selected ||
		st.Pools[1].Total != 2_000_000_000_000 ||
		st.Pools[1].Free != 500_000_000_000 {
		t.Errorf("pools list wrong: %+v", st.Pools)
	}
	// Missing selected pool: unavailable, pools still listed,
	// no silent fallback to cache.
	m2 := newRetainedManager(retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 2,
		CaptureFilenames: true, Filenames: true, Pool: "gone"})
	m2.estimatePath = t.TempDir() + "/estimate.json"
	m2.statfs = m.statfs
	m2.now = func() time.Time { return now }
	st2 := m2.tick(testSnap(now), statuses)
	if st2.Available || st2.Pool != "" || st2.Path != "" ||
		st2.SelectedPool != "gone" || len(st2.Pools) != 2 {
		t.Errorf("missing selected stats wrong: %+v", st2)
	}
	for _, p := range st2.Pools {
		if p.Selected {
			t.Errorf("missing selection marked pool selected: %+v", p)
		}
	}
	if st2.LastError == "" {
		t.Error("missing selected pool should report LastError")
	}
}
