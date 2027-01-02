package main

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Synthetic 8-disk / 6-process snapshot matching the
// before/after measurement corpus: idle = all zero rates,
// busy = every disk/process active plus file/SMB/metadata
// rows.
func sparseSyntheticSnap(now time.Time, busy bool, seq uint64) Snapshot {
	boot := time.Date(2026, 12, 20, 8, 0, 0, 0, time.UTC)
	snap := Snapshot{
		Time: now, WindowSec: 2,
		WindowStart: now.Add(-2 * time.Second), WindowEnd: now,
		BootEpoch: boot, Sequence: seq,
		CorrelationID: correlationIDFor(boot, "a1b2c3d4", seq),
		Noise:         3,
		Events:        map[string]int{"disk1": 0, "cache": 0},
	}
	for _, name := range []string{"parity", "disk1", "disk2",
		"disk3", "disk4", "disk5", "cache", "flash"} {
		d := DiskRate{Device: name}
		if busy {
			d.ReadMBs, d.WriteMBs = 12.5, 3.25
			d.ReadIOPS, d.WriteIOPS, d.UtilPct = 40, 9, 22
		}
		snap.Disks = append(snap.Disks, d)
	}
	for i, comm := range []string{"smbd", "shfs", "dockerd",
		"plex", "rsync", "mover"} {
		p := ProcRate{PID: int32(100 + i), Comm: comm}
		if busy {
			p.ReadMBs, p.WriteMBs = 1.5, 0.5
		}
		snap.Processes = append(snap.Processes, p)
	}
	if busy {
		snap.Reads = []*JoinedRow{{Rel: "media/movie.mkv",
			Share: "media", Disks: []string{"disk1"},
			Sources: []string{"smbd"}, Reads: 7, LastSeen: now}}
		snap.Writes = []*JoinedRow{{Rel: "media/new.mkv",
			Share: "media", Disks: []string{"cache"},
			Sources: []string{"smbd"}, Writes: 3, LastSeen: now}}
		snap.SMBOpen = []SMBOpenFile{{Share: "media",
			Rel: "movie.mkv", Client: "192.0.2.9",
			User: "alex", PID: 100, Access: "R"}}
		snap.Metadata = []MetadataEvent{{Time: now,
			EventTimeFirst: now, Type: "rename",
			Old: "media/a.mkv", New: "media/b.mkv",
			Disk: "disk1", Source: "shfs (share)", Count: 1,
			CaptureCorrelationID: snap.CorrelationID}}
		snap.Events = map[string]int{"disk1": 2}
	}
	return snap
}

func TestSparseRecordSizes(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	// Before (legacy zero-filled, measured 2026-12-28):
	// idle full 1580B, idle aggregate 1764B, busy full
	// 2527B, busy aggregate 2496B, idle point 533B, busy
	// point 846B.
	cases := []struct {
		name string
		rec  retainedRecord
		max  int
	}{
		{"idle full", makeRetainedRecord(
			sparseSyntheticSnap(now, false, 1), true), 450},
		{"idle aggregate", makeRetainedRecord(
			sparseSyntheticSnap(now, false, 1), false), 450},
		{"busy full", makeRetainedRecord(
			sparseSyntheticSnap(now, true, 1), true), 2000},
		{"busy aggregate", makeRetainedRecord(
			sparseSyntheticSnap(now, true, 1), false), 2000},
	}
	for _, tc := range cases {
		line, err := json.Marshal(tc.rec)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s sparse record: %d bytes", tc.name, len(line))
		if len(line) > tc.max {
			t.Errorf("%s = %d bytes, want <= %d: %s",
				tc.name, len(line), tc.max, line)
		}
	}
	for _, busy := range []bool{false, true} {
		point := historyPoint(sparseSyntheticSnap(now, busy, 1))
		line, err := json.Marshal(point)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("history point busy=%v: %d bytes", busy, len(line))
		if !busy {
			if point.Disks != nil || point.IOPS != nil ||
				point.Diag == nil || point.Diag.Noise != 3 {
				t.Errorf("idle point not sparse: %+v diag=%+v",
					point, point.Diag)
			}
			if len(line) > 350 {
				t.Errorf("idle point = %d bytes: %s",
					len(line), line)
			}
		}
	}
}

func TestSparseRecordRoundtripExpansion(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	snap := sparseSyntheticSnap(now, true, 42)
	// Only flash/cache/disk1 active: other disks absent.
	for i := range snap.Disks {
		if snap.Disks[i].Device != "flash" &&
			snap.Disks[i].Device != "cache" &&
			snap.Disks[i].Device != "disk1" {
			snap.Disks[i] = DiskRate{Device: snap.Disks[i].Device}
		}
	}
	rec := makeRetainedRecord(snap, true)
	rec.DiskRoster = diskRosterOf(snap.Disks)
	line, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	text := string(line)
	for _, absent := range []string{`"boot_epoch"`,
		`"sequence"`, `"window_start"`, `"window_end"`,
		`"capture_correlation_id"`, `"event_time_first"`,
		`"disk2"`, `"rel":"media/movie.mkv","share"`} {
		// disk2 appears only in disk_roster.
		if absent == `"disk2"` {
			if strings.Count(text, absent) != 1 {
				t.Errorf("%s count != 1 (roster only): %s",
					absent, text)
			}
			continue
		}
		if strings.Contains(text, absent) {
			t.Errorf("sparse line contains %s: %s", absent, text)
		}
	}
	var back retainedRecord
	if err := json.Unmarshal(line, &back); err != nil {
		t.Fatal(err)
	}
	if back.Sequence != 42 ||
		!back.BootEpoch.Equal(snap.BootEpoch) ||
		!back.WindowStart.Equal(snap.WindowStart) ||
		!back.WindowEnd.Equal(snap.WindowEnd) ||
		len(back.Disks) != 3 ||
		len(back.DiskRoster) != 8 ||
		back.Reads[0].Share != "media" ||
		back.Metadata[0].CaptureCorrelationID !=
			snap.CorrelationID ||
		!back.Metadata[0].EventTimeFirst.Equal(now) {
		t.Fatalf("roundtrip expansion wrong: %+v", back)
	}
}

// Mixed sparse/legacy segment: index counts, suggest
// tokens, and disk-series reconstruction must match the
// legacy zero-filled segment.
func TestSparseMixedSegmentIndexAndSeries(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	legacyRec := func(seq uint64, disk1Rate float64) string {
		snap := sparseSyntheticSnap(
			now.Add(time.Duration(seq)*2*time.Second), false, seq)
		for i := range snap.Disks {
			if snap.Disks[i].Device == "disk1" {
				snap.Disks[i].ReadMBs = disk1Rate
			}
		}
		// Legacy zero-filled line: marshal without sparse
		// compaction by building the record then restoring
		// full arrays, using a shadow marshal via map.
		rec := makeRetainedRecord(snap, true)
		rec.Disks = snap.Disks
		rec.Processes = snap.Processes
		data, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		// Re-add derivable header fields as legacy stored.
		var m map[string]json.RawMessage
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatal(err)
		}
		m["boot_epoch"] = json.RawMessage(
			`"` + snap.BootEpoch.Format(time.RFC3339Nano) + `"`)
		m["sequence"] = json.RawMessage(fmt.Sprint(seq))
		m["window_start"] = json.RawMessage(
			`"` + snap.WindowStart.Format(time.RFC3339Nano) + `"`)
		m["window_end"] = json.RawMessage(
			`"` + snap.WindowEnd.Format(time.RFC3339Nano) + `"`)
		out, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	sparseRec := func(seq uint64, disk1Rate float64,
		roster bool) string {
		snap := sparseSyntheticSnap(
			now.Add(time.Duration(seq)*2*time.Second), false, seq)
		for i := range snap.Disks {
			if snap.Disks[i].Device == "disk1" {
				snap.Disks[i].ReadMBs = disk1Rate
			}
		}
		rec := makeRetainedRecord(snap, true)
		if roster {
			rec.DiskRoster = diskRosterOf(snap.Disks)
		}
		data, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	// disk1 active 1 of 4 ticks at 8 MB/s: bucket average
	// must be 2 MB/s (total-window denominator), not 8.
	var mixed, legacy []string
	for seq := uint64(1); seq <= 40; seq++ {
		rate := 0.0
		if seq%4 == 3 {
			rate = 8
		}
		legacy = append(legacy, legacyRec(seq, rate))
		if seq <= 20 {
			mixed = append(mixed, legacyRec(seq, rate))
		} else {
			mixed = append(mixed,
				sparseRec(seq, rate, seq == 21))
		}
	}
	segment := "segment-20261223T120000.001.jsonl"
	dir := t.TempDir()
	_, mixedPayload := buildIdx(t, dir, segment, mixed)
	mixedCounts := idxTableCounts(t, mixedPayload)
	mixedTokens := idxTokenSet(t, mixedPayload)
	dir2 := t.TempDir()
	_, legacyPayload := buildIdx(t, dir2, segment, legacy)
	legacyCounts := idxTableCounts(t, legacyPayload)
	legacyTokens := idxTokenSet(t, legacyPayload)

	// Disks table: identical counts (roster synthesis).
	if mixedCounts["disks"] != legacyCounts["disks"] ||
		mixedCounts["disks"] != 320 {
		t.Errorf("disks counts mixed=%v legacy=%v",
			mixedCounts, legacyCounts)
	}
	// Processes: sparse drops idle zero rows by design;
	// legacy stored 240, mixed stores 120 (20 legacy records).
	if mixedCounts["processes"] != 120 ||
		legacyCounts["processes"] != 240 {
		t.Errorf("process counts mixed=%v legacy=%v",
			mixedCounts, legacyCounts)
	}
	// Suggest: idle roster disk token present in both;
	// idle process token present from legacy records.
	for _, token := range []string{"disk2", "parity", "smbd"} {
		if !mixedTokens[token] || !legacyTokens[token] {
			t.Errorf("token %q mixed=%v legacy=%v",
				token, mixedTokens[token], legacyTokens[token])
		}
	}
	// Series reconstruction with bucket total-window
	// denominator over the mixed segment.
	records, err := readSegmentRecords(
		filepath.Join(dir, segment))
	if err != nil {
		t.Fatal(err)
	}
	var weighted, totalWindow float64
	for _, rec := range records {
		totalWindow += rec.WindowSec
		for _, d := range rec.Disks {
			if d.Device == "disk1" {
				weighted += d.ReadMBs * rec.WindowSec
			}
		}
	}
	if avg := weighted / totalWindow; avg != 2 {
		t.Errorf("disk1 bucket average = %v, want 2", avg)
	}
}

func idxTableCounts(t *testing.T,
	payload idxPayloadJSON) map[string]int {
	t.Helper()
	counts := make(map[string]int)
	for name, table := range payload.Native {
		counts[name] = len(decodeIdxTable(t, table))
	}
	return counts
}

func idxTokenSet(t *testing.T,
	payload idxPayloadJSON) map[string]bool {
	t.Helper()
	out := make(map[string]bool)
	for _, chunk := range payload.TokensNative {
		for _, token := range chunk.tokenList() {
			out[token] = true
		}
	}
	return out
}

func BenchmarkRetainedRecordIdle(b *testing.B) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	rec := makeRetainedRecord(sparseSyntheticSnap(now, false, 1), true)
	line, _ := json.Marshal(rec)
	b.ResetTimer()
	b.ReportMetric(float64(len(line)), "bytes/record")
	for i := 0; i < b.N; i++ {
		r := makeRetainedRecord(
			sparseSyntheticSnap(now, false, uint64(i+1)), true)
		if _, err := json.Marshal(r); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkRetainedRecordBusy(b *testing.B) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	rec := makeRetainedRecord(sparseSyntheticSnap(now, true, 1), true)
	line, _ := json.Marshal(rec)
	b.ResetTimer()
	b.ReportMetric(float64(len(line)), "bytes/record")
	for i := 0; i < b.N; i++ {
		r := makeRetainedRecord(
			sparseSyntheticSnap(now, true, uint64(i+1)), true)
		if _, err := json.Marshal(r); err != nil {
			b.Fatal(err)
		}
	}
}

// Roster emission: first tick and roster change carry
// disk_roster; steady-state ticks omit it. RAM history
// stamps the first record of a new segment.
func TestSparseRosterEmission(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, _ := testRetained(t, retainedConfig{Enabled: true,
		DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01,
		CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	m.tick(sparseSyntheticSnap(now, false, 1), nil)
	m.tick(sparseSyntheticSnap(now, false, 2), nil)
	changed := sparseSyntheticSnap(now, false, 3)
	changed.Disks = append(changed.Disks,
		DiskRate{Device: "disk6"})
	m.tick(changed, nil)
	if len(m.buffer) != 3 {
		t.Fatalf("buffer = %d records", len(m.buffer))
	}
	if !strings.Contains(string(m.buffer[0]),
		`"disk_roster":["parity","disk1"`) {
		t.Errorf("first record lacks roster: %s", m.buffer[0])
	}
	if strings.Contains(string(m.buffer[1]), "disk_roster") {
		t.Errorf("steady record carries roster: %s", m.buffer[1])
	}
	if !strings.Contains(string(m.buffer[2]), `"disk6"`) ||
		!strings.Contains(string(m.buffer[2]), "disk_roster") {
		t.Errorf("roster change not stamped: %s", m.buffer[2])
	}

	r := newRAMHistory(t.TempDir())
	r.indexBuilder = newFastIndexBuilder(t)
	if _, err := r.tick(sparseSyntheticSnap(now, false, 1)); err != nil {
		t.Fatal(err)
	}
	segs := r.segments()
	if len(segs) != 1 {
		t.Fatalf("ram segments = %v", segs)
	}
	records, err := readSegmentRecords(segs[0])
	if err != nil || len(records) != 1 ||
		len(records[0].DiskRoster) != 8 {
		t.Fatalf("ram first record roster = %+v err=%v",
			records, err)
	}
}
