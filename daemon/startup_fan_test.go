package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFanSegment(t *testing.T, dir, name, line string, n int) segmentInfo {
	t.Helper()
	var b strings.Builder
	for i := 0; i < n; i++ {
		b.WriteString(line)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(path)
	oldest, _ := parseSegmentName(name)
	return segmentInfo{name: name, size: info.Size(),
		oldest: oldest, newest: info.ModTime()}
}

func TestStoredDetailBudgetedAndCached(t *testing.T) {
	dir := t.TempDir()
	line := "{\"v\":1,\"time\":\"2026-12-28T00:00:00Z\",\"reads\":[{\"rel\":\"media/a.mkv\"}]}\n"
	seg := writeFanSegment(t, dir, "segment-20261228T000000.000.jsonl", line, 1000)
	m := newRetainedManager(retainedConfig{})
	m.rootOverride = dir
	m.detailCachePath = filepath.Join(dir, "detail-cache.json")
	m.detailScanBudget = 4096
	full, _, complete := m.storedDetail(dir, []segmentInfo{seg}, true)
	if complete || full == 0 || full >= 1000 {
		t.Fatalf("first pass full=%d complete=%v, want partial", full, complete)
	}
	for i := 0; i < 100 && !complete; i++ {
		full, _, complete = m.storedDetail(dir, []segmentInfo{seg}, true)
	}
	if !complete || full != 1000 {
		t.Fatalf("paced scan full=%d complete=%v", full, complete)
	}
	// Fresh manager (daemon restart/install) hits tmpfs cache:
	// complete immediately with a tiny budget.
	m2 := newRetainedManager(retainedConfig{})
	m2.rootOverride = dir
	m2.detailCachePath = m.detailCachePath
	m2.detailScanBudget = 1
	m2.lastDetailCacheSave = time.Now()
	// Force save from first manager.
	m.lastDetailCacheSave = time.Time{}
	m.saveStoredDetailCache(dir, time.Now())
	full, _, complete = m2.storedDetail(dir, []segmentInfo{seg}, true)
	if !complete || full != 1000 {
		t.Fatalf("cache restart full=%d complete=%v", full, complete)
	}
}

func TestMinuteSummaryWarmDelayedOneSegment(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "summaries")
	line := "{\"v\":1,\"time\":\"2026-12-28T00:00:30Z\",\"window_sec\":2,\"disks\":[{\"device\":\"disk1\",\"read_mbs\":8}]}\n"
	seg1 := writeFanSegment(t, dir, "segment-20261228T000000.000.jsonl", line, 30)
	seg2 := writeFanSegment(t, dir, "segment-20261228T010000.000.jsonl", line, 1)
	m := newRetainedManager(retainedConfig{})
	m.rootOverride = dir
	m.minuteSummaryDirOverride = out
	now := time.Now()
	m.createdAt = now
	if m.warmMinuteSummary(dir, []segmentInfo{seg1, seg2}, now) {
		t.Fatal("summary built during startup delay")
	}
	if !m.warmMinuteSummary(dir, []segmentInfo{seg1, seg2},
		now.Add(minuteSummaryStartupDelay+time.Second)) {
		t.Fatal("summary not built after delay")
	}
	data, err := os.ReadFile(filepath.Join(out, seg1.name+".json"))
	if err != nil || !strings.Contains(string(data), `"disk1":[480,0,60,8,0,30]`) {
		t.Fatalf("summary = %s err=%v", data, err)
	}
	if m.warmMinuteSummary(dir, []segmentInfo{seg1, seg2},
		now.Add(time.Hour)) {
		t.Fatal("valid summary rebuilt")
	}
}

func BenchmarkStoredDetailStartupBudget(b *testing.B) {
	dir := b.TempDir()
	line := "{\"v\":1,\"time\":\"2026-12-28T00:00:00Z\",\"reads\":[{\"rel\":\"media/a.mkv\"}],\"processes\":[{\"comm\":\"smbd\"}]}\n"
	var segs []segmentInfo
	for i := 0; i < 116; i++ {
		name := fmt.Sprintf("segment-202612%02dT%02d0000.000.jsonl", 20+i/24, i%24)
		var sb strings.Builder
		for j := 0; j < 1600; j++ {
			sb.WriteString(line)
		}
		path := filepath.Join(dir, name)
		_ = os.WriteFile(path, []byte(sb.String()), 0o600)
		info, _ := os.Stat(path)
		oldest, _ := parseSegmentName(name)
		segs = append(segs, segmentInfo{name: name, size: info.Size(), oldest: oldest, newest: info.ModTime()})
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m := newRetainedManager(retainedConfig{})
		m.rootOverride = dir
		m.storedDetail(dir, segs, true) // one budgeted pass only
	}
}
