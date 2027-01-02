package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testRetained(t *testing.T, cfg retainedConfig, total, free int64) (*retainedManager, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), ".io-lens", "history")
	m := newRetainedManager(cfg)
	m.indexBuilder = newFastIndexBuilder(t)
	m.rootOverride = dir
	m.estimatePath = filepath.Join(filepath.Dir(filepath.Dir(dir)),
		"flash", "estimate.json")
	m.minCapFloor = 1000
	m.segmentMax = 600
	m.statfs = func(string) (int64, int64, error) { return total, free, nil }
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return now }
	return m, dir
}

func testSnap(now time.Time) Snapshot {
	return Snapshot{
		Time: now, WindowSec: 2,
		Disks: []DiskRate{{Device: "cache", WriteMBs: 5}},
		Reads: []*JoinedRow{{Rel: "media/secret-title.mkv", Share: "media",
			Disks: []string{"disk1"}, Sources: []string{"SMB 192.0.2.9 (alex)"},
			Reads: 10, LastSeen: now}},
		Writes: []*JoinedRow{{Rel: "media/new.mkv", Share: "media",
			Disks: []string{"cache"}, Sources: []string{"smbd"}, Writes: 4, LastSeen: now}},
		Processes: []ProcRate{{PID: 42, Comm: "smbd", ReadMBs: 3}},
		SMBOpen: []SMBOpenFile{{Share: "media", Rel: "secret-title.mkv",
			Client: "192.0.2.9", User: "alex", PID: 42, Access: "R"}},
		Metadata: []MetadataEvent{{Time: now, Type: "rename",
			Old: "media/a.mkv", New: "media/b.mkv", Disk: "disk1",
			Source: "shfs (share)", Count: 2}},
		Mover: &MoverState{Active: true, RateMBs: 40,
			Files: []MoverFile{{Rel: "media/new.mkv", Share: "media", From: "cache", To: "disk1"}}},
	}
}

func TestRetainedConfigValidate(t *testing.T) {
	good := retainedConfig{DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 2}
	if err := good.validate(); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []retainedConfig{
		{DepthHours: 5},
		{DepthHours: 24, MinPercent: 0.02, MaxPercent: 0.01},
		{DepthHours: 24, MinPercent: -1},
		{DepthHours: 24, MaxPercent: 0.25},
		{DepthHours: 24, PressurePercent: 3},
		{DepthHours: 24, PressurePercent: -1},
	} {
		if err := bad.validate(); err == nil {
			t.Errorf("expected error for %+v", bad)
		}
	}
}

func TestRetainedCapsClamp(t *testing.T) {
	// Per-day caps: total = percent/day * depth days.
	for _, tc := range []struct {
		depthHours       int
		wantMin, wantMax int64
	}{
		{1, 2_083_333, retainedMinCap}, // floor dominates max
		{24, 50_000_000, 100_000_000},
		{72, 150_000_000, 300_000_000},
		{168, 350_000_000, 700_000_000},
	} {
		m := newRetainedManager(retainedConfig{DepthHours: tc.depthHours,
			MinPercent: 0.005, MaxPercent: 0.01})
		minCap, maxCap := m.caps(1_000_000_000_000)
		if minCap != tc.wantMin || maxCap != tc.wantMax {
			t.Errorf("depth %dh caps = %d/%d, want %d/%d",
				tc.depthHours, minCap, maxCap, tc.wantMin, tc.wantMax)
		}
		minDay, maxDay := m.perDayBytes(1_000_000_000_000)
		if minDay != 50_000_000 || maxDay != 100_000_000 {
			t.Errorf("per-day bytes = %d/%d", minDay, maxDay)
		}
	}
	// Tiny pool: max total floored at 50 MiB.
	m := newRetainedManager(retainedConfig{DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01})
	_, maxCap := m.caps(10_000_000_000)
	if maxCap != retainedMinCap {
		t.Errorf("tiny pool max = %d, want floor %d", maxCap, retainedMinCap)
	}
	// No byte ceiling: 0.1%/day for 7 days on 1 TB = 7 GB.
	m2 := newRetainedManager(retainedConfig{DepthHours: 168,
		MinPercent: 0.1, MaxPercent: 0.1})
	minCap, maxCap := m2.caps(1_000_000_000_000)
	if minCap != 7_000_000_000 || maxCap != 7_000_000_000 {
		t.Errorf("no-ceiling caps = %d/%d", minCap, maxCap)
	}
	for _, tc := range []struct {
		pct  float64
		want int64
	}{
		{0, 0}, {0.5, 5_000_000_000}, {2, 20_000_000_000},
		{10, 100_000_000_000},
	} {
		rm := newRetainedManager(retainedConfig{PressurePercent: tc.pct})
		if got := rm.reserve(1_000_000_000_000); got != tc.want {
			t.Errorf("pressure %v%% reserve = %d, want %d", tc.pct, got, tc.want)
		}
	}
	// No GiB floor: 2% of 100 GB is 2 GB, not 10 GiB.
	rm := newRetainedManager(retainedConfig{PressurePercent: 2})
	if got := rm.reserve(100_000_000_000); got != 2_000_000_000 {
		t.Errorf("small-pool reserve = %d, want 2GB (no floor)", got)
	}
}

func TestDiscoverPool(t *testing.T) {
	st, ok := discoverPool([]MountStatus{
		{Path: "/mnt/disk1", Class: "array", Logical: "disk1"},
		{Path: "/mnt/fast", Class: "pool", Logical: "fast"},
		{Path: "/mnt/cache", Class: "pool", Logical: "cache"},
		{Path: "/mnt/user", Class: "share", Logical: "user"},
	}, "auto")
	if !ok || st.Logical != "cache" {
		t.Errorf("pool = %+v ok=%v", st, ok)
	}
	if _, ok := discoverPool([]MountStatus{{Path: "/mnt/disk1", Class: "array"}}, "auto"); ok {
		t.Error("array-only must have no pool")
	}
}

func TestRetainedDisabledWritesNothingButEstimates(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: false, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	st := m.tick(testSnap(now), nil)
	if st.Enabled || !st.Available || st.Bytes != 0 || st.Segments != 0 {
		t.Errorf("disabled stats wrong: %+v", st)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("disabled must not create pool dir, stat err=%v", err)
	}
	if _, err := os.Stat(m.estimateFile()); err != nil {
		t.Errorf("disabled must persist flash estimate: %v", err)
	}
	if st.Estimate.AvgBytesPerDay <= 0 {
		t.Errorf("estimate must track while disabled: %+v", st.Estimate)
	}
}

func TestRetainedAppendAndStats(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	st := m.tick(testSnap(now), nil)
	if st.LastError != "" || st.Segments != 0 || st.BufferedBytes <= 0 ||
		st.Bytes != st.BufferedBytes {
		t.Fatalf("buffered stats wrong: %+v", st)
	}
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	if st.PoolTotal != 1_000_000_000 || st.MaxCapBytes != 100000 {
		t.Errorf("pool/cap wrong: %+v", st)
	}
	segs, _ := m.scanSegments(dir)
	b, err := os.ReadFile(filepath.Join(dir, segs[0].name))
	if err != nil || !strings.Contains(string(b), "secret-title.mkv") {
		t.Errorf("segment content wrong: %v %s", err, b)
	}
	var rec retainedRecord
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(b))), &rec); err != nil {
		t.Fatalf("segment not JSONL record: %v", err)
	}
	if _, err := os.Stat(m.estimateFile()); err != nil {
		t.Errorf("flash estimate not persisted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, retainedEstimateFn)); !os.IsNotExist(err) {
		t.Errorf("pool estimate should no longer be written, err=%v", err)
	}
}

func TestRetainedFilenamesOffStrips(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	rec := makeRetainedRecord(testSnap(now), false)
	b, _ := json.Marshal(rec)
	s := string(b)
	for _, leak := range []string{"secret-title", "media/", "a.mkv", "b.mkv", "new.mkv"} {
		if strings.Contains(s, leak) {
			t.Errorf("filenames-off record leaks %q: %s", leak, s)
		}
	}
	if len(rec.FileAgg) != 2 || len(rec.SMBAgg) != 1 ||
		rec.SMBAgg[0].Client != "192.0.2.9" ||
		rec.SMBAgg[0].User != "alex" || rec.SMBAgg[0].Share != "media" ||
		rec.SMBAgg[0].PID != 42 || rec.SMBAgg[0].Access != "R" ||
		rec.SMBAgg[0].Count != 1 || len(rec.MetaAgg) != 1 {
		t.Errorf("aggregates wrong: %+v", rec)
	}
	if len(rec.Processes) != 1 || rec.Processes[0].PID != 42 {
		t.Errorf("process aggregate wrong: %+v", rec.Processes)
	}
	if rec.Mover == nil || len(rec.Mover.Files) != 1 ||
		rec.Mover.Files[0].Rel != "" ||
		rec.Mover.Files[0].Share != "media" || rec.Mover.RateMBs != 40 {
		t.Errorf("mover aggregate wrong: %+v", rec.Mover)
	}
}

func TestRetainedPressureYieldsToFloorAndPauses(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	// total 1e9, 24h: max total cap 100000.
	// Use percents giving min=1200, max=100000 via overrides below.
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.00005, MaxPercent: 0.01, PressurePercent: 2, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	// Write several segments under no pressure.
	for i := 0; i < 8; i++ {
		m.now = func() time.Time { return now.Add(time.Duration(i) * time.Minute) }
		st := m.tick(testSnap(now), nil)
		if st.LastError != "" {
			t.Fatal(st.LastError)
		}
	}
	segs, _ := m.scanSegments(dir)
	before := segmentsBytes(segs)
	if before <= 900 {
		t.Fatalf("setup: only %d bytes, need > floor", before)
	}
	// Pressure: free below Pressure Point reserve (2% of 1e9
	// = 20,000,000; free 1000 is well below it).
	m.statfs = func(string) (int64, int64, error) { return 1_000_000_000, 1000, nil }
	m.now = func() time.Time { return now.Add(time.Hour) }
	m.tick(testSnap(now), nil) // joins batch; age triggers next tick
	m.now = func() time.Time { return now.Add(time.Hour + 16*time.Second) }
	st := m.tick(testSnap(now), nil)
	if !st.Pressure {
		t.Fatalf("expected pressure: %+v", st)
	}
	if st.Bytes-st.BufferedBytes > 900+600 { // floor + one active segment
		t.Errorf("did not yield to floor: disk bytes=%d", st.Bytes-st.BufferedBytes)
	}
	if !st.Paused {
		t.Errorf("expected paused at floor: %+v", st)
	}
	// Still pressure and at/above floor: paused, no growth.
	diskBefore := st.Bytes - st.BufferedBytes
	m.now = func() time.Time { return now.Add(time.Hour + 32*time.Second) }
	st = m.tick(testSnap(now), nil)
	if !st.Paused {
		t.Errorf("expected paused above floor: %+v", st)
	}
	if st.Bytes-st.BufferedBytes != diskBefore {
		t.Errorf("paused tick grew disk history: %d -> %d",
			diskBefore, st.Bytes-st.BufferedBytes)
	}
}

func TestRetainedDepthAndCapPrune(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := segmentName(now.Add(-48*time.Hour), 1)
	if err := os.WriteFile(filepath.Join(dir, old), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	past := now.Add(-48 * time.Hour)
	os.Chtimes(filepath.Join(dir, old), past, past)
	st := m.tick(testSnap(now), nil)
	if st.LastError != "" {
		t.Fatal(st.LastError)
	}
	if err := m.close(nil); err != nil { // flush runs depth prune
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, old)); !os.IsNotExist(err) {
		t.Error("depth-expired segment not pruned")
	}
}

func TestRetainedPurgeClearsSegmentsAndEstimate(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	m.tick(testSnap(now), nil)
	if err := m.purge(nil); err != nil {
		t.Fatal(err)
	}
	segs, _ := m.scanSegments(dir)
	if len(segs) != 0 {
		t.Errorf("segments remain after purge: %v", segs)
	}
	if _, err := os.Stat(filepath.Join(dir, retainedEstimateFn)); !os.IsNotExist(err) {
		t.Error("estimate file remains after purge")
	}
	st := m.tick(testSnap(now), nil)
	// Estimate restarts from this tick only.
	if st.Estimate.ObservedDays > 1 {
		t.Errorf("estimate not reset: %+v", st.Estimate)
	}
}

func TestEstimateRollingWeek(t *testing.T) {
	var e estimateState
	t0 := time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)
	for d := 0; d < 7; d++ {
		e.observe(t0.Add(time.Duration(d)*24*time.Hour), 1000, 86400)
	}
	est := e.estimate(t0.Add(7*24*time.Hour), 7000, 14000)
	if est.AvgBytesPerDay < 900 || est.AvgBytesPerDay > 1100 {
		t.Errorf("avg/day = %v", est.AvgBytesPerDay)
	}
	if est.MaxDays < 12 || est.MaxDays > 16 {
		t.Errorf("max days = %v", est.MaxDays)
	}
	// Older than a week falls out.
	e.observe(t0.Add(14*24*time.Hour), 500, 86400)
	if len(e.Buckets) != 1 {
		t.Errorf("stale buckets remain: %v", e.Buckets)
	}
}

func TestOwnRetainedEventsExcluded(t *testing.T) {
	agg := newAggregator()
	now := time.Now()
	agg.add(FileEvent{Mount: "/mnt/cache", Path: "/mnt/cache/.io-lens/history/segment-x.jsonl",
		PID: 99, Mask: fanModify, Time: now})
	agg.add(FileEvent{Mount: "/mnt/cache", Path: "/mnt/cache/media/a.mkv",
		PID: 99, Mask: fanModify, Time: now})
	if len(agg.files) != 1 || agg.eventsByMount["/mnt/cache"] != 1 {
		t.Errorf("own event not excluded: files=%d events=%v", len(agg.files), agg.eventsByMount)
	}
	meta := newMetadataStore()
	meta.add(MetadataEvent{Time: now, Type: "create",
		Path: ".io-lens/history/segment-x.jsonl", Disk: "cache", Count: 1})
	meta.add(MetadataEvent{Time: now, Type: "create",
		Path: "media/a.mkv", Disk: "cache", Count: 1})
	if len(meta.events) != 1 || meta.windowCounts["create"] != 1 {
		t.Errorf("own metadata not excluded: %+v", meta.events)
	}
}

func TestRetainedRecordCarriesEveryRowBeyondTopN(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	agg := newAggregator()
	// 50 read files + 40 write files, all beyond a topN of 10.
	for i := 0; i < 50; i++ {
		agg.add(FileEvent{Mount: "/mnt/disk1", Class: "array", Logical: "disk1",
			Path: "/mnt/disk1/media/read-" + itoa(i) + ".mkv",
			PID:  424242, Mask: fanAccess, Time: now})
	}
	for i := 0; i < 40; i++ {
		agg.add(FileEvent{Mount: "/mnt/cache", Class: "pool", Logical: "cache",
			Path: "/mnt/cache/media/write-" + itoa(i) + ".mkv",
			PID:  424242, Mask: fanModify, Time: now})
	}
	snap := buildSnapshot(agg, newMetadataStore(), nil, nil, 2, 10, 0, nil)
	if len(snap.Reads) != 10 || len(snap.Writes) != 10 {
		t.Fatalf("live snapshot should stay topN: %d/%d",
			len(snap.Reads), len(snap.Writes))
	}
	rec := makeRetainedRecord(snap, true)
	if len(rec.Reads) != 50 || len(rec.Writes) != 40 {
		t.Fatalf("retained rows = %d reads / %d writes, want 50/40",
			len(rec.Reads), len(rec.Writes))
	}
	if rec.ReadsTruncated != 0 || rec.WritesTruncated != 0 {
		t.Errorf("unexpected truncation: %+v", rec)
	}
	// Filenames-off aggregates must also cover every row.
	aggRec := makeRetainedRecord(snap, false)
	files := map[string]int{}
	for _, a := range aggRec.FileAgg {
		files[a.Dir] += a.Files
	}
	if files["read"] != 50 || files["write"] != 40 {
		t.Errorf("filenames-off aggregate files = %v, want 50/40", files)
	}
	// Estimate observes the full record, not the topN slice:
	// disabled tick still tracks would-be bytes for all rows.
	m, _ := testRetained(t, retainedConfig{Enabled: false, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	st := m.tick(snap, nil)
	full, _ := json.Marshal(rec)
	if st.Estimate.AvgBytesPerDay <= 0 {
		t.Fatal("estimate not tracked")
	}
	var observed int64
	for _, n := range m.estimate.Buckets {
		observed += n
	}
	if observed != int64(len(full)+1) {
		t.Errorf("estimate observed %d bytes, want full record %d",
			observed, len(full)+1)
	}
}

func TestCapRetainedRowsTruncation(t *testing.T) {
	rows := make([]*JoinedRow, retainedRowCap+7)
	for i := range rows {
		rows[i] = &JoinedRow{Rel: "media/x.mkv", Reads: 1}
	}
	kept, truncated := capRetainedRows(rows)
	if len(kept) != retainedRowCap || truncated != 7 {
		t.Errorf("kept=%d truncated=%d", len(kept), truncated)
	}
	if retainedRowCap != aggregatorCap {
		t.Errorf("retainedRowCap %d != aggregatorCap %d",
			retainedRowCap, aggregatorCap)
	}
}

func TestRetainedPressurePointZeroDisablesYielding(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	// Pool nearly full, but Pressure Point 0: no pressure,
	// no yielding; only the ordinary max cap applies.
	m, _ := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 0,
		CaptureFilenames: true, Filenames: true}, 1_000_000_000, 1000)
	st := m.tick(testSnap(now), nil)
	if st.Pressure || st.Reserve != 0 || st.PressurePercent != 0 {
		t.Errorf("pressure point 0 must disable pressure: %+v", st)
	}
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	// Same pool at default 2%: pressure, reserve exposed.
	m2, _ := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 2,
		CaptureFilenames: true, Filenames: true}, 1_000_000_000, 1000)
	st2 := m2.tick(testSnap(now), nil)
	if !st2.Pressure || st2.Reserve != 20_000_000 || st2.PressurePercent != 2 {
		t.Errorf("pressure point 2%% stats wrong: %+v", st2)
	}
	// Exactly at reserve is not pressure (free space is not
	// less than the Pressure Point).
	m3, _ := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, PressurePercent: 2,
		CaptureFilenames: true, Filenames: true}, 1_000_000_000, 20_000_000)
	if st3 := m3.tick(testSnap(now), nil); st3.Pressure {
		t.Errorf("free == reserve must not be pressure: %+v", st3)
	}
}

func TestPurgeExtendedOnlySegmentsAndBuffer(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true}, 1_000_000_000, 500_000_000)
	m.tick(testSnap(now), nil)
	if err := m.close(nil); err != nil { // flush one segment
		t.Fatal(err)
	}
	m.tick(testSnap(now), nil) // buffered record + estimate observation
	if len(m.buffer) != 1 {
		t.Fatalf("setup buffer=%d", len(m.buffer))
	}
	legacyEstimate := filepath.Join(dir, retainedEstimateFn)
	if err := os.WriteFile(legacyEstimate, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	estimateBefore := estimateTotal(m.estimate)
	if estimateBefore == 0 {
		t.Fatal("setup estimate empty")
	}
	if err := m.purgeExtended(nil); err != nil {
		t.Fatal(err)
	}
	segs, _ := m.scanSegments(dir)
	if len(segs) != 0 || len(m.buffer) != 0 || m.bufferedBytes != 0 {
		t.Errorf("extended purge left segments=%v buffer=%d bytes=%d",
			segs, len(m.buffer), m.bufferedBytes)
	}
	if _, err := os.Stat(m.estimateFile()); err != nil {
		t.Errorf("extended purge deleted flash estimate: %v", err)
	}
	if _, err := os.Stat(legacyEstimate); err != nil {
		t.Errorf("extended purge deleted legacy pool estimate: %v", err)
	}
	if got := estimateTotal(m.estimate); got != estimateBefore {
		t.Errorf("extended purge changed estimate total %d -> %d",
			estimateBefore, got)
	}
}

func TestRetainedStoredDetailActualRecords(t *testing.T) {
	cfg := retainedConfig{Enabled: true, DepthHours: 168,
		MinPercent: 0.01, MaxPercent: 0.1, PressurePercent: 0.5,
		CaptureFilenames: true, Filenames: false}
	m, dir := testRetained(t, cfg, 1_000_000_000_000, 900_000_000_000)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	seg := filepath.Join(dir, "segment-20261224T110000.000.jsonl")
	lines := []string{
		`{"v":1,"aggregate_only":true,"time":"2026-12-24T11:00:00Z","window_sec":2,"meta_agg":[{"disk":"disk1","type":"rename","source":"shfs (share)","count":1}]}`,
		`{"v":1,"time":"2026-12-24T12:00:20Z","window_sec":2,"metadata":[{"time":"2026-12-24T12:00:19Z","type":"rename","old":"media/a.mkv","new":"media/b.mkv","disk":"disk1","source":"shfs (share)","count":1}]}`,
		`{"v":1,"time":"2026-12-24T12:00:22Z","window_sec":2,"disks":[{"device":"disk1","read_mbs":1}]}`,
	}
	if err := os.WriteFile(seg, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Policy says aggregate, but actual stored records are
	// mixed: one aggregate, one full metadata record, and one
	// quiet record with no filename detail.
	st := m.tick(Snapshot{Time: time.Date(2026, 12, 24, 12, 0, 24, 0, time.UTC),
		WindowSec: 2}, nil)
	if st.StoredDetail != "mixed" || st.StoredFullRecords != 1 ||
		st.StoredAggregateRecords != 3 || !st.StoredDetailScanComplete {
		t.Fatalf("stored detail = %+v, want mixed full=1 aggregate=3", st)
	}
	// Buffered full-detail record counts before flush.
	m.enqueue([]byte(`{"v":1,"time":"2026-12-24T12:00:26Z","window_sec":2,"reads":[{"rel":"media/c.mkv","share":"media","disks":["disk1"],"reads":1}]}`),
		time.Date(2026, 12, 24, 12, 0, 26, 0, time.UTC))
	st, _, _ = m.context(nil)
	m.finishStats(&st, dir, true, time.Date(2026, 12, 24, 12, 0, 26, 0, time.UTC))
	if st.StoredDetail != "mixed" || st.StoredFullRecords != 2 {
		t.Fatalf("buffered stored detail = %+v, want mixed full=2", st)
	}
	// Aggregate rewrite preserves mtimes; cache invalidation
	// must still make the next stats pass see aggregates only.
	if err := m.aggregateExisting(nil); err != nil {
		t.Fatal(err)
	}
	st, _, _ = m.context(nil)
	m.finishStats(&st, dir, true, time.Date(2026, 12, 24, 12, 0, 28, 0, time.UTC))
	if st.StoredDetail != "aggregate" || st.StoredFullRecords != 0 ||
		st.StoredAggregateRecords != 5 {
		t.Fatalf("post-aggregate stored detail = %+v, want aggregate full=0 aggregate=5", st)
	}
}

func TestRetainedStoredDetailAppendAndPartialTail(t *testing.T) {
	m, dir := testRetained(t, retainedConfig{Enabled: true,
		DepthHours: 24, MinPercent: 0.01, MaxPercent: 0.1,
		PressurePercent: 0.5, CaptureFilenames: true,
		Filenames: true}, 1_000_000_000_000, 900_000_000_000)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	seg := filepath.Join(dir, "segment-20261224T120000.000.jsonl")
	full := `{"v":1,"time":"2026-12-24T12:00:20Z","window_sec":2,"metadata":[{"time":"2026-12-24T12:00:19Z","type":"rename","old":"media/a.mkv","new":"media/b.mkv","disk":"disk1","source":"shfs (share)","count":1}]}` + "\n"
	if err := os.WriteFile(seg, []byte(full), 0o600); err != nil {
		t.Fatal(err)
	}
	st := m.tick(Snapshot{Time: time.Date(2026, 12, 24, 12, 0, 22, 0, time.UTC),
		WindowSec: 2}, nil)
	if st.StoredDetail != "mixed" || st.StoredFullRecords != 1 ||
		st.StoredAggregateRecords != 1 {
		t.Fatalf("initial stored detail = %+v, want mixed full=1 aggregate=1 (quiet tick record)", st)
	}
	f, err := os.OpenFile(seg, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(`{"v":1,"aggregate_only":true,"time":"2026-12-24T12:00:24Z","window_sec":2}` + "\n" +
		`{"v":1,"time":"2026-12-24T12:00:26Z","reads":[{"rel":"media/partial`); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	st, _, _ = m.context(nil)
	m.finishStats(&st, dir, true, time.Date(2026, 12, 24, 12, 0, 28, 0, time.UTC))
	if st.StoredDetail != "mixed" || st.StoredFullRecords != 1 ||
		st.StoredAggregateRecords != 2 {
		t.Fatalf("appended stored detail = %+v, want mixed full=1 aggregate=2 (partial tail ignored)", st)
	}
}
