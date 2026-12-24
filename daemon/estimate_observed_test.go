package main

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// Constant record size every 2s: average bytes/day and the days
// estimate must be stable through the first minutes, not count
// down while a floored 1h denominator catches up.
func TestEstimateStableOverFirstMinutes(t *testing.T) {
	var e estimateState
	t0 := time.Date(2026, 12, 23, 19, 20, 0, 0, time.UTC)
	var early, late Estimate
	for i := 0; i < 180; i++ { // 6 minutes of 2s ticks
		now := t0.Add(time.Duration(i*2) * time.Second)
		e.observe(now, 1000, 2)
		if i == 29 { // 1 minute in
			early = e.estimate(now, 47_000_000, 94_000_000)
		}
		late = e.estimate(now, 47_000_000, 94_000_000)
	}
	wantAvg := 1000.0 / 2 * 86400
	for _, est := range []Estimate{early, late} {
		if math.Abs(est.AvgBytesPerDay-wantAvg) > 1 {
			t.Errorf("avg/day = %v, want %v", est.AvgBytesPerDay, wantAvg)
		}
	}
	// Under 24h observed, estimated days are suppressed
	// entirely rather than extrapolated from a partial day.
	if early.MinDays != 0 || early.MaxDays != 0 ||
		late.MinDays != 0 || late.MaxDays != 0 {
		t.Errorf("days estimate not suppressed under 24h: early %+v late %+v",
			early, late)
	}
	if want := 360.0 / 86400; math.Abs(late.ObservedDays-want) > 1e-12 {
		t.Errorf("observed days = %v, want %v (360s)", late.ObservedDays, want)
	}
	if e.ObservedSec != 360 {
		t.Errorf("observed_sec = %v, want 360", e.ObservedSec)
	}
}

// Legacy estimate files carry only buckets + first/last seen;
// migration derives observed seconds from that span and the
// estimate stays stable as new ticks add real window time.
func TestEstimateLegacyMigrationDerivesObservedSec(t *testing.T) {
	now := time.Date(2026, 12, 23, 19, 20, 0, 0, time.UTC)
	legacy := map[string]any{
		"buckets":    map[string]int64{strconv.FormatInt(now.Unix()/3600, 10): 300_000},
		"first_seen": now.Add(-10 * time.Minute),
		"last_seen":  now,
	}
	b, _ := json.Marshal(legacy)
	path := filepath.Join(t.TempDir(), "estimate.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	st, ok := readEstimateFile(path, now)
	if !ok {
		t.Fatal("legacy estimate rejected")
	}
	if st.ObservedSec != 600 {
		t.Fatalf("migrated observed_sec = %v, want 600", st.ObservedSec)
	}
	before := st.estimate(now, 47_000_000, 94_000_000)
	// Same rate: 300,000 bytes / 600s = 500 B/s; next tick
	// 1000 bytes / 2s must not move the average.
	st.observe(now.Add(2*time.Second), 1000, 2)
	after := st.estimate(now.Add(2*time.Second), 47_000_000, 94_000_000)
	if math.Abs(before.AvgBytesPerDay-after.AvgBytesPerDay) > 1 {
		t.Errorf("avg moved across migration: %v -> %v",
			before.AvgBytesPerDay, after.AvgBytesPerDay)
	}
	if st.ObservedSec != 602 {
		t.Errorf("observed_sec = %v, want 602", st.ObservedSec)
	}
}

// Purge resets observed seconds along with buckets and the file.
func TestEstimatePurgeResetsObservedSec(t *testing.T) {
	now := time.Date(2026, 12, 23, 19, 20, 0, 0, time.UTC)
	flash := filepath.Join(t.TempDir(), "estimate.json")
	m := estimateTestManager(t, false, flash, &now)
	st := m.tick(testSnap(now), nil)
	if st.Estimate.ObservedDays <= 0 || m.estimate.ObservedSec != 2 {
		t.Fatalf("setup estimate wrong: %+v sec=%v",
			st.Estimate, m.estimate.ObservedSec)
	}
	if err := m.purge(nil); err != nil {
		t.Fatal(err)
	}
	if m.estimate.ObservedSec != 0 || len(m.estimate.Buckets) != 0 ||
		len(m.estimate.BucketSeconds) != 0 {
		t.Errorf("purge left estimate state: %+v", m.estimate)
	}
	if est := m.estimate.estimate(now, 1000, 2000); est != (Estimate{}) {
		t.Errorf("purged estimate not empty: %+v", est)
	}
	if _, err := os.Stat(flash); !os.IsNotExist(err) {
		t.Error("purge left flash estimate file")
	}
	// Next tick restarts from its own window only.
	st = m.tick(testSnap(now), nil)
	if m.estimate.ObservedSec != 2 {
		t.Errorf("post-purge observed_sec = %v, want 2",
			m.estimate.ObservedSec)
	}
}

// Estimated days appear only once a full 24 hours of usage has
// been observed; just under the threshold they stay suppressed
// while observed duration and average keep tracking.
func TestEstimateDaysSuppressedUntil24HoursObserved(t *testing.T) {
	var e estimateState
	t0 := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	e.observe(t0, 86398*500, 86398) // 500 B/s, 2s short of a day
	est := e.estimate(t0, 47_000_000, 94_000_000)
	if est.MinDays != 0 || est.MaxDays != 0 {
		t.Fatalf("days shown before 24h observed: %+v", est)
	}
	if est.AvgBytesPerDay <= 0 || est.ObservedDays >= 1 {
		t.Fatalf("tracking wrong before threshold: %+v", est)
	}
	e.observe(t0.Add(2*time.Second), 1000, 2) // exactly 24h
	est = e.estimate(t0.Add(2*time.Second), 47_000_000, 94_000_000)
	wantAvg := 500.0 * 86400
	if math.Abs(est.AvgBytesPerDay-wantAvg) > 1 {
		t.Errorf("avg/day = %v, want %v", est.AvgBytesPerDay, wantAvg)
	}
	if math.Abs(est.MinDays-47_000_000/wantAvg) > 1e-9 ||
		math.Abs(est.MaxDays-94_000_000/wantAvg) > 1e-9 {
		t.Errorf("days wrong at 24h observed: %+v", est)
	}
	if est.ObservedDays != 1 {
		t.Errorf("observed days = %v, want 1", est.ObservedDays)
	}
}
