package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func estimateTestManager(t *testing.T, enabled bool, flashPath string, now *time.Time) *retainedManager {
	t.Helper()
	m := newRetainedManager(retainedConfig{Enabled: enabled, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true})
	m.estimatePath = flashPath
	m.now = func() time.Time { return *now }
	return m
}

func TestEstimatePersistsAcrossRestartWhileDisabled(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	flash := filepath.Join(t.TempDir(), "estimate.json")
	m := estimateTestManager(t, false, flash, &now)
	st := m.tick(testSnap(now), nil) // no pool statuses at all
	if st.Estimate.AvgBytesPerDay <= 0 {
		t.Fatalf("disabled estimate not tracked: %+v", st.Estimate)
	}
	b, err := os.ReadFile(flash)
	if err != nil {
		t.Fatalf("flash estimate not written while disabled: %v", err)
	}
	if strings.Contains(string(b), "secret-title") {
		t.Errorf("estimate leaks filenames: %s", b)
	}
	// Restart: a fresh manager loads it before observing.
	now = now.Add(2 * time.Hour)
	m2 := estimateTestManager(t, false, flash, &now)
	m2.loadEstimateOnce(nil)
	if estimateTotal(m2.estimate) == 0 {
		t.Fatal("estimate not loaded at startup")
	}
	before := estimateTotal(m2.estimate)
	st = m2.tick(testSnap(now), nil)
	if estimateTotal(m2.estimate) <= before {
		t.Error("loaded estimate did not keep observing")
	}
	// Observed time is summed tick windows (2s + 2s), not the
	// 2h wall-clock gap across the restart.
	if st.Estimate.ObservedDays < 3.9/86400 ||
		st.Estimate.ObservedDays > 4.1/86400 {
		t.Errorf("observed window time wrong across restart: %+v",
			st.Estimate)
	}
}

func TestEstimateSaveCadenceHourlyAndShutdown(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	flash := filepath.Join(t.TempDir(), "estimate.json")
	m := estimateTestManager(t, false, flash, &now)
	m.tick(testSnap(now), nil) // first save immediate
	first, err := os.ReadFile(flash)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(30 * time.Minute)
	m.tick(testSnap(now), nil) // dirty, but inside the hour
	second, _ := os.ReadFile(flash)
	if string(first) != string(second) {
		t.Error("estimate rewritten inside hourly cadence")
	}
	now = now.Add(31 * time.Minute)
	m.tick(testSnap(now), nil) // hourly save due
	third, _ := os.ReadFile(flash)
	if string(second) == string(third) {
		t.Error("hourly estimate save did not happen")
	}
	// Clean shutdown saves even inside the cadence.
	now = now.Add(5 * time.Minute)
	m.tick(testSnap(now), nil)
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	fourth, _ := os.ReadFile(flash)
	if string(third) == string(fourth) {
		t.Error("shutdown did not persist estimate")
	}
}

func TestEstimatePurgeDeletesFlashAndPool(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m, dir := testRetained(t, retainedConfig{Enabled: false, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	m.now = func() time.Time { return now }
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacy := filepath.Join(dir, retainedEstimateFn)
	if err := os.WriteFile(legacy, []byte(`{"buckets":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	m.tick(testSnap(now), nil)
	if _, err := os.Stat(m.estimateFile()); err != nil {
		t.Fatalf("setup flash estimate missing: %v", err)
	}
	if err := m.purge(nil); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{m.estimateFile(), legacy} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("purge left %s (err=%v)", path, err)
		}
	}
	if estimateTotal(m.estimate) != 0 {
		t.Error("purge did not reset in-memory estimate")
	}
	// No pool at all: flash still purged.
	m.tick(testSnap(now), nil)
	m.rootOverride = ""
	if err := m.purge(nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m.estimateFile()); !os.IsNotExist(err) {
		t.Error("no-pool purge left flash estimate")
	}
}

func TestEstimateCorruptFileFailsSoft(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	for _, content := range []string{
		"not json",
		`{"buckets":{"1":999},"first_seen":"2026-12-23T12:00:00Z","last_seen":"2026-12-23T12:00:00Z"}`,
		`{"buckets":{"` + "999999999" + `":-5},"first_seen":"2026-12-23T12:00:00Z","last_seen":"2026-12-23T12:00:00Z"}`,
		`{"buckets":{},"first_seen":"2026-12-23T12:00:00Z","last_seen":"2026-12-23T12:00:00Z","evil":1}`,
		strings.Repeat("x", estimateMaxBytes+1),
	} {
		flash := filepath.Join(t.TempDir(), "estimate.json")
		if err := os.WriteFile(flash, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		m := estimateTestManager(t, false, flash, &now)
		st := m.tick(testSnap(now), nil) // must not fail or adopt junk
		if st.Estimate.AvgBytesPerDay <= 0 {
			t.Errorf("corrupt estimate broke tracking: %q", content[:20])
		}
		var saved estimateState
		b, err := os.ReadFile(flash)
		if err != nil || json.Unmarshal(b, &saved) != nil {
			t.Errorf("corrupt estimate not replaced with valid file: %v", err)
		}
	}
}

func TestEstimateMergePoolWithoutDoubleCounting(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	hour := now.Unix() / 3600
	flashState := estimateState{Buckets: map[int64]int64{hour: 1000},
		FirstSeen: now.Add(-time.Hour), LastSeen: now}
	poolState := estimateState{Buckets: map[int64]int64{hour: 1000},
		FirstSeen: now.Add(-time.Hour), LastSeen: now}
	// Identical copies (same observations in both places) must
	// merge to 1000, never sum to 2000.
	if got := estimateTotal(mergeEstimate(flashState, poolState)); got != 1000 {
		t.Errorf("merge double-counted: %d", got)
	}
	// Newer pool copy wins.
	poolState.LastSeen = now.Add(time.Hour)
	poolState.Buckets[hour+1] = 500
	if got := estimateTotal(mergeEstimate(flashState, poolState)); got != 1500 {
		t.Errorf("newer pool estimate not chosen: %d", got)
	}
	// Newer flash copy wins over older pool copy.
	flashState.LastSeen = now.Add(2 * time.Hour)
	flashState.Buckets[hour+2] = 250
	if got := estimateTotal(mergeEstimate(flashState, poolState)); got != 1250 {
		t.Errorf("newer flash estimate not chosen: %d", got)
	}
	// End to end: legacy pool file merges into a fresh manager
	// and is then persisted to flash on shutdown.
	m, dir := testRetained(t, retainedConfig{Enabled: false, DepthHours: 24,
		MinPercent: 0.005, MaxPercent: 0.01, CaptureFilenames: true, Filenames: true},
		1_000_000_000, 500_000_000)
	m.now = func() time.Time { return now }
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	legacy, _ := json.Marshal(poolState)
	if err := os.WriteFile(filepath.Join(dir, retainedEstimateFn),
		legacy, 0o600); err != nil {
		t.Fatal(err)
	}
	m.loadEstimateOnce(nil)
	if estimateTotal(m.estimate) != 1500 {
		t.Fatalf("pool estimate not merged: %d", estimateTotal(m.estimate))
	}
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(m.estimateFile()); err != nil {
		t.Errorf("merged estimate not persisted to flash: %v", err)
	}
}
