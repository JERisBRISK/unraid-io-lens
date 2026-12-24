package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeSegment(t *testing.T, dir, name string, lines []string, mtime time.Time) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !mtime.IsZero() {
		if err := os.Chtimes(path, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	return path
}

func TestAggregateExistingMixedSegmentsAndBuffer(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	full, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	agg, _ := json.Marshal(makeRetainedRecord(testSnap(now.Add(time.Minute)), false))
	mtime := now.Add(-time.Hour)
	path := writeSegment(t, dir, "segment-20261223T110000.001.jsonl",
		[]string{string(full), string(agg)}, mtime)
	// RAM batch holds a third full record.
	m.enqueue(full, now)
	if err := m.aggregateExisting(nil); err != nil {
		t.Fatal(err)
	}
	if m.cfg.Filenames {
		t.Error("manager must flip to filenames-off after success")
	}
	if m.lastAggregate.IsZero() || m.aggregateError != "" {
		t.Errorf("aggregate stats wrong: %v %q", m.lastAggregate, m.aggregateError)
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, leak := range []string{"secret-title",
		"media/", "a.mkv", "b.mkv", "new.mkv"} {
		if strings.Contains(string(b), leak) {
			t.Errorf("aggregated segment leaks %q: %s", leak, b)
		}
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 2 {
		t.Fatalf("want 2 records, got %d", len(lines))
	}
	for _, line := range lines {
		var rec retainedRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatal(err)
		}
		if !rec.AggregateOnly || len(rec.Reads) != 0 ||
			len(rec.SMBOpen) != 0 || len(rec.Metadata) != 0 {
			t.Errorf("record not aggregate-only: %+v", rec)
		}
		if len(rec.FileAgg) != 2 || len(rec.SMBAgg) != 1 ||
			rec.SMBAgg[0].Client != "192.0.2.9" ||
			rec.SMBAgg[0].User != "alex" ||
			rec.SMBAgg[0].Share != "media" ||
			rec.SMBAgg[0].PID != 42 ||
			rec.SMBAgg[0].Access != "R" || rec.SMBAgg[0].Count != 1 ||
			len(rec.MetaAgg) != 1 || rec.MetaAgg[0].Count != 2 ||
			rec.MetaAgg[0].Source != "shfs (share)" {
			t.Errorf("aggregates not preserved: %+v", rec)
		}
		if len(rec.Processes) != 1 || rec.Processes[0].PID != 42 ||
			rec.Processes[0].ReadMBs != 3 {
			t.Errorf("process aggregate wrong: %+v", rec.Processes)
		}
		if rec.Mover == nil || rec.Mover.RateMBs != 40 ||
			len(rec.Mover.Files) != 1 ||
			rec.Mover.Files[0].Rel != "" ||
			rec.Mover.Files[0].Share != "media" ||
			rec.Mover.Files[0].From != "cache" ||
			rec.Mover.Files[0].To != "disk1" {
			t.Errorf("mover aggregate wrong: %+v", rec.Mover)
		}
	}
	if info, _ := os.Stat(path); !info.ModTime().Equal(mtime) {
		t.Errorf("segment mtime not preserved: %v want %v",
			info.ModTime(), mtime)
	}
	if len(m.buffer) != 1 ||
		strings.Contains(string(m.buffer[0]), "secret-title") {
		t.Errorf("RAM batch not aggregated: %q", m.buffer)
	}
	// Idempotent: a second run changes no counts.
	before := string(b)
	if err := m.aggregateExisting(nil); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(path)
	if string(after) != before {
		t.Errorf("aggregate not idempotent:\n%s\n%s", before, after)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("temp files left behind: %v", entries)
	}
}

func TestAggregateExistingFailureLeavesOriginals(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	full, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	good := writeSegment(t, dir, "segment-20261223T110000.001.jsonl",
		[]string{string(full)}, time.Time{})
	bad := writeSegment(t, dir, "segment-20261223T113000.001.jsonl",
		[]string{`{"v":1,"time":"2026-12-23T11:30:00Z","reads":[`},
		time.Time{})
	goodBefore, _ := os.ReadFile(good)
	badBefore, _ := os.ReadFile(bad)
	if err := m.aggregateExisting(nil); err == nil {
		t.Fatal("malformed segment must fail the switch")
	}
	if !m.cfg.Filenames {
		t.Error("failed switch must not flip filenames off")
	}
	if m.aggregateError == "" {
		t.Error("aggregate error must be recorded for stats/UI")
	}
	if b, _ := os.ReadFile(good); string(b) != string(goodBefore) {
		t.Error("good segment rewritten despite later failure")
	}
	if b, _ := os.ReadFile(bad); string(b) != string(badBefore) {
		t.Error("bad segment modified")
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), aggregateTempSuffix) {
			t.Errorf("temp left behind: %s", e.Name())
		}
	}
}

func TestAggregateExistingDropsIncompleteTail(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	full, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "segment-20261223T110000.001.jsonl")
	// Complete record, then a crash-truncated filename record
	// with no trailing newline.
	content := string(full) + "\n" +
		`{"v":1,"time":"2026-12-23T11:01:00Z","reads":[{"rel":"media/secret`
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := m.aggregateExisting(nil); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(path)
	if strings.Contains(string(b), "secret") {
		t.Errorf("incomplete tail retained: %s", b)
	}
	if n := len(strings.Split(strings.TrimSpace(string(b)), "\n")); n != 1 {
		t.Errorf("want 1 record after tail drop, got %d", n)
	}
}

func TestAggregateOnStartupOnlyWhenFilenamesOff(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	full, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	// Filenames on: startup leaves history alone.
	m, dir := testRetained(t, retainedConfig{Enabled: true, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	path := writeSegment(t, dir, "segment-20261223T110000.001.jsonl",
		[]string{string(full)}, time.Time{})
	m.aggregateOnStartup(nil)
	if b, _ := os.ReadFile(path); !strings.Contains(string(b), "secret-title") {
		t.Error("startup aggregated despite filenames on")
	}
	// Filenames off: startup finishes the switch.
	m.cfg.Filenames = false
	m.aggregateOnStartup(nil)
	if b, _ := os.ReadFile(path); strings.Contains(string(b), "secret-title") {
		t.Errorf("startup did not aggregate: %s", b)
	}
	if m.aggregateError != "" || m.lastAggregate.IsZero() {
		t.Errorf("startup aggregate stats wrong: %q %v",
			m.aggregateError, m.lastAggregate)
	}
}
