package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// newFastIndexBuilder is a builder with pacing/load/start
// gates effectively off, so async builds complete at sync
// speed in tests. Production constants stay untouched.
func newFastIndexBuilder(t *testing.T) *historyIndexBuilder {
	t.Helper()
	b := newHistoryIndexBuilder()
	b.workSlice = time.Hour
	b.minStartInterval = 0
	b.startupDelay = 0
	b.loadDeferred = nil
	t.Cleanup(b.shutdown)
	return b
}

func waitBuilderIdle(t *testing.T, b *historyIndexBuilder) {
	t.Helper()
	if !b.waitIdle(10 * time.Second) {
		t.Fatal("index builder did not go idle")
	}
}

// Global single-flight + dedupe + priority: one builder
// serving both store dirs never runs two builds at once,
// duplicate enqueues dedupe, rotation priority jumps queued
// backfill.
func TestIndexBuilderSingleFlightDedupePriority(t *testing.T) {
	b := newFastIndexBuilder(t)
	var running, maxRunning atomic.Int32
	release := make(chan struct{})
	started := make(chan string, 8)
	var mu sync.Mutex
	var order []string
	b.buildFn = func(_ *historyIndexBuilder,
		req *indexBuildRequest) (historyIndexResult, error) {
		cur := running.Add(1)
		for {
			old := maxRunning.Load()
			if cur <= old ||
				maxRunning.CompareAndSwap(old, cur) {
				break
			}
		}
		mu.Lock()
		order = append(order, req.dir+"/"+req.segment)
		mu.Unlock()
		started <- req.segment
		<-release
		running.Add(-1)
		return historyIndexResult{Built: true, Records: 1}, nil
	}
	seg := func(n string) string {
		return "segment-20261223T1" + n + "0000.001.jsonl"
	}
	if queued, _ := b.enqueue("/ext", seg("0"), false, nil); !queued {
		t.Fatal("first enqueue not queued")
	}
	<-started // first build running and blocked
	if queued, _ := b.enqueue("/ext", seg("0"), false, nil); queued {
		t.Fatal("running segment enqueued twice")
	}
	if queued, _ := b.enqueue("/ram", seg("1"), false, nil); !queued {
		t.Fatal("ram backfill not queued")
	}
	if queued, _ := b.enqueue("/ram", seg("1"), false, nil); queued {
		t.Fatal("queued segment enqueued twice")
	}
	if queued, _ := b.enqueue("/ext", seg("2"), true, nil); !queued {
		t.Fatal("rotation enqueue not queued")
	}
	queued, building, deferred, busy := b.builderDirStats("/ram")
	if queued != 1 || building || deferred || !busy {
		t.Fatalf("ram stats queued=%d building=%v deferred=%v busy=%v",
			queued, building, deferred, busy)
	}
	close(release)
	waitBuilderIdle(t, b)
	if maxRunning.Load() != 1 {
		t.Fatalf("max concurrent builds = %d, want 1",
			maxRunning.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"/ext/" + seg("0"), "/ext/" + seg("2"),
		"/ram/" + seg("1")}
	if strings.Join(order, ",") != strings.Join(want, ",") {
		t.Fatalf("build order = %v, want %v (priority jumps queue)",
			order, want)
	}
	// Both stores default to the one global builder.
	m := newRetainedManager(retainedConfig{})
	r := newRAMHistory(t.TempDir())
	if m.builder() != globalIndexBuilder ||
		r.builder() != globalIndexBuilder {
		t.Fatal("stores do not share the global builder")
	}
}

// Pacing duty cycle with a fake clock: work slices sleep
// ratio x elapsed work, long phases sleep proportionally
// (capped), and cancellation interrupts pacing.
func TestIndexPacerDutyCycleFakeClock(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	var sleeps []time.Duration
	b := newHistoryIndexBuilder()
	b.now = func() time.Time { return now }
	b.sleep = func(d time.Duration) {
		sleeps = append(sleeps, d)
		now = now.Add(d)
	}
	b.loadDeferred = nil
	req := &indexBuildRequest{dir: "/x", segment: "s"}
	p := newPacedIndexPacer(b, req)
	// One work slice -> ratio x sleep (~1% duty).
	now = now.Add(indexBuildWorkSlice)
	if err := p.checkpoint(); err != nil {
		t.Fatal(err)
	}
	if len(sleeps) != 1 || sleeps[0] != indexBuildWorkSlice*indexBuildSleepRatio {
		t.Fatalf("sleeps = %v, want [slice*ratio]", sleeps)
	}
	// Under-slice work does not sleep; it accumulates.
	now = now.Add(indexBuildWorkSlice / 2)
	if err := p.checkpoint(); err != nil {
		t.Fatal(err)
	}
	if len(sleeps) != 1 {
		t.Fatalf("under-slice checkpoint slept: %v", sleeps)
	}
	now = now.Add(indexBuildWorkSlice / 2)
	if err := p.checkpoint(); err != nil {
		t.Fatal(err)
	}
	if len(sleeps) != 2 || sleeps[1] != indexBuildWorkSlice*indexBuildSleepRatio {
		t.Fatalf("sleeps = %v, want second slice*ratio", sleeps)
	}
	// A 10ms uninterruptible phase sleeps 10ms*ratio.
	now = now.Add(10 * time.Millisecond)
	if err := p.checkpoint(); err != nil {
		t.Fatal(err)
	}
	if sleeps[2] != 10*time.Millisecond*indexBuildSleepRatio {
		t.Fatalf("long-phase sleep = %v", sleeps[2])
	}
	// A 1s phase is capped at maxPaceSleep.
	now = now.Add(time.Second)
	if err := p.checkpoint(); err != nil {
		t.Fatal(err)
	}
	if sleeps[3] != indexBuildMaxPaceSleep {
		t.Fatalf("capped sleep = %v, want %v",
			sleeps[3], indexBuildMaxPaceSleep)
	}
	duty := float64(indexBuildWorkSlice) /
		float64(indexBuildWorkSlice+
			indexBuildWorkSlice*indexBuildSleepRatio)
	if duty < 0.008 || duty > 0.013 {
		t.Fatalf("duty cycle = %.3f, want ~1%%", duty)
	}
	// Cancellation is reported at the next checkpoint.
	b.invalidate("/x", "s")
	now = now.Add(time.Second)
	if err := p.checkpoint(); !errors.Is(err,
		errHistoryIndexBuildCancelled) {
		t.Fatalf("cancelled checkpoint err = %v", err)
	}
}

// Load/pressure gate: parsing, thresholds, fail-open, and
// deferral of a queued build until the gate clears.
func TestIndexBuilderLoadGateDefers(t *testing.T) {
	if some, full, ok := parsePressureCPU([]byte(
		"some avg10=12.50 avg60=1.00 avg300=0.10 total=123\n" +
			"full avg10=0.25 avg60=0.00 avg300=0.00 total=45\n")); !ok ||
		some != 12.5 || full != 0.25 {
		t.Fatalf("pressure parse = %v %v %v", some, full, ok)
	}
	if _, _, ok := parsePressureCPU([]byte("garbage\n")); ok {
		t.Fatal("garbage pressure parsed")
	}
	if load, ok := parseLoadavg1([]byte(
		"3.25 2.00 1.00 4/500 12345\n")); !ok || load != 3.25 {
		t.Fatalf("loadavg parse = %v %v", load, ok)
	}

	dir := t.TempDir()
	pressure := filepath.Join(dir, "pressure")
	loadavg := filepath.Join(dir, "loadavg")
	b := newHistoryIndexBuilder()
	b.pressurePath, b.loadavgPath = pressure, loadavg
	b.numCPU = 4
	// Missing files fail open.
	if b.systemLoadDeferred() {
		t.Fatal("missing /proc files deferred (want fail-open)")
	}
	_ = os.WriteFile(pressure, []byte(
		"some avg10=50.00 avg60=0 avg300=0 total=1\n"+
			"full avg10=0.00 avg60=0 avg300=0 total=0\n"), 0o600)
	_ = os.WriteFile(loadavg, []byte("0.10 0 0 1/1 1\n"), 0o600)
	if !b.systemLoadDeferred() {
		t.Fatal("high PSI some did not defer")
	}
	_ = os.WriteFile(pressure, []byte(
		"some avg10=1.00 avg60=0 avg300=0 total=1\n"+
			"full avg10=0.00 avg60=0 avg300=0 total=0\n"), 0o600)
	_ = os.WriteFile(loadavg, []byte("9.00 0 0 1/1 1\n"), 0o600)
	if !b.systemLoadDeferred() {
		t.Fatal("load 9 on 4 CPUs did not defer")
	}
	_ = os.WriteFile(loadavg, []byte("1.00 0 0 1/1 1\n"), 0o600)
	if b.systemLoadDeferred() {
		t.Fatal("quiet system deferred")
	}

	// A queued build waits out the gate, reporting deferred.
	gated := newFastIndexBuilder(t)
	var deferChecks atomic.Int32
	gated.loadDeferred = func() bool {
		return deferChecks.Add(1) <= 3
	}
	gated.loadDeferInterval = time.Millisecond
	var built atomic.Bool
	gated.buildFn = func(_ *historyIndexBuilder,
		req *indexBuildRequest) (historyIndexResult, error) {
		built.Store(true)
		return historyIndexResult{Built: true}, nil
	}
	_, done := gated.enqueue(dir,
		"segment-20261223T120000.001.jsonl", false, nil)
	<-done
	if !built.Load() || deferChecks.Load() < 4 {
		t.Fatalf("built=%v checks=%d, want deferred then built",
			built.Load(), deferChecks.Load())
	}
}

// Cancellation/generation: purge/aggregate-style
// invalidation during a build prevents the rename, so no
// filename-bearing sidecar is recreated after deletion; a
// segment changed mid-build is likewise never published.
func TestIndexBuilderCancellationPreventsRename(t *testing.T) {
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	setup := func(t *testing.T) (string, string,
		*historyIndexBuilder, chan struct{}) {
		dir := t.TempDir()
		name := "segment-20261223T110000.001.jsonl"
		lines := make([]string, 200)
		for i := range lines {
			lines[i] = rec
		}
		writeIdxSegment(t, dir, name, lines)
		b := newFastIndexBuilder(t)
		// Block inside the build via the pacer sleep: first
		// checkpoint after a forced work slice parks until
		// the test invalidates.
		release := make(chan struct{})
		var sleeps atomic.Int32
		b.workSlice = time.Nanosecond
		b.sleepRatio = 1
		// Park mid-build (after the segment is read and
		// record projection is under way), before rename.
		b.sleep = func(time.Duration) {
			if sleeps.Add(1) == 50 {
				<-release
			}
		}
		return dir, name, b, release
	}

	t.Run("purge-style-invalidate-all", func(t *testing.T) {
		dir, name, b, release := setup(t)
		var state indexBackfillState
		state.builder = b
		seg := segmentInfo{name: name}
		if info, err := os.Stat(filepath.Join(dir, name)); err == nil {
			seg.size, seg.newest = info.Size(), info.ModTime()
		}
		state.enqueueBuild(dir, seg, false)
		// Wait until the build is parked in pacing sleep.
		deadline := time.Now().Add(5 * time.Second)
		for !b.isQueuedOrRunning(dir, name) {
			if time.Now().After(deadline) {
				t.Fatal("build never started")
			}
			time.Sleep(time.Millisecond)
		}
		time.Sleep(50 * time.Millisecond)
		// Purge: invalidate everything, delete pair.
		b.invalidateAll()
		state.reset()
		if err := removeSegmentPairWithBuilder(dir, name,
			b); err != nil {
			t.Fatal(err)
		}
		close(release)
		waitBuilderIdle(t, b)
		if idxExists(dir, name) {
			t.Fatal("sidecar recreated after purge")
		}
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatal("segment recreated after purge")
		}
		if _, ok := state.entry(name); ok {
			t.Fatal("cancelled build cached as done")
		}
	})

	t.Run("aggregate-style-delete-all", func(t *testing.T) {
		dir, name, b, release := setup(t)
		_, done := b.enqueue(dir, name, false, nil)
		time.Sleep(50 * time.Millisecond)
		if err := deleteAllHistoryIndexesWithBuilder(dir,
			b); err != nil {
			t.Fatal(err)
		}
		close(release)
		<-done
		waitBuilderIdle(t, b)
		if idxExists(dir, name) {
			t.Fatal("sidecar recreated after aggregate delete-all")
		}
		// Segment itself is untouched by delete-all.
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatal("segment lost")
		}
	})

	t.Run("segment-changed-mid-build", func(t *testing.T) {
		dir, name, b, release := setup(t)
		_, done := b.enqueue(dir, name, false, nil)
		time.Sleep(50 * time.Millisecond)
		// Append (active again) without invalidation: the
		// rename gate's size/mtime check must refuse.
		f, err := os.OpenFile(filepath.Join(dir, name),
			os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(rec + "\n"); err != nil {
			t.Fatal(err)
		}
		f.Close()
		close(release)
		<-done
		waitBuilderIdle(t, b)
		if idxExists(dir, name) {
			t.Fatal("stale sidecar published for changed segment")
		}
	})

	t.Run("orphan-sweep-skips-live-tmp", func(t *testing.T) {
		dir, name, b, release := setup(t)
		active := "segment-20261223T120000.001.jsonl"
		writeIdxSegment(t, dir, active, []string{rec})
		_, done := b.enqueue(dir, name, false, nil)
		time.Sleep(50 * time.Millisecond)
		// Simulate the build's tmp appearing, then sweep:
		// the live tmp must survive.
		tmp := filepath.Join(dir, name+historyIndexTmpSuf)
		if err := os.WriteFile(tmp, []byte("tmp"), 0o600); err != nil {
			t.Fatal(err)
		}
		m := newRetainedManager(retainedConfig{})
		segs, err := m.scanSegments(dir)
		if err != nil {
			t.Fatal(err)
		}
		sweepOrphanIndexesWithBuilder(dir, segs, 16, b)
		if _, err := os.Stat(tmp); err != nil {
			t.Fatal("sweep deleted live build tmp")
		}
		close(release)
		<-done
		waitBuilderIdle(t, b)
	})
}

// Rotation and backfill enqueue instead of building in the
// tick: with a blocked builder the tick/flush returns and
// no sidecar exists yet; progress reports queued/building.
func TestIndexRotationBackfillEnqueueNotSynchronous(t *testing.T) {
	b := newFastIndexBuilder(t)
	release := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	b.buildFn = func(_ *historyIndexBuilder,
		req *indexBuildRequest) (historyIndexResult, error) {
		<-release
		return historyIndexResult{Built: true}, nil
	}
	m, dir, cur, _ := flushTestManager(t)
	m.indexBuilder = b
	now := *cur
	line := []byte(idxRecord(
		`"reads":[{"rel":"media/a.mkv","share":"media","disks":["disk1"],"sources":["smbd"],"reads":1}],`))
	m.segmentMax = int64(len(line)+1) * 2
	for i := 0; i < 3; i++ {
		m.enqueue(line, now)
	}
	start := time.Now()
	if err := m.flush(nil, now, false); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("flush blocked on index build")
	}
	segs, err := m.scanSegments(dir)
	if err != nil || len(segs) != 2 {
		t.Fatalf("segments = %v err=%v", segs, err)
	}
	if idxExists(dir, segs[0].name) {
		t.Fatal("rotation built synchronously in flush")
	}
	// Wait for the builder goroutine to pick the job up.
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, building, _, _ := b.builderDirStats(dir); building {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("builder never started rotation build")
		}
		time.Sleep(time.Millisecond)
	}
	st, sdir, hasPool := m.context(nil)
	m.finishStats(&st, sdir, hasPool, now)
	p := st.IndexProgress
	if p.SealedSegments != 1 || p.IndexedSegments != 0 ||
		p.RemainingSegments != 1 || !p.Building ||
		p.Percent != 0 || p.ETASeconds != nil {
		t.Fatalf("progress while building = %+v", p)
	}
	releaseOnce.Do(func() { close(release) })
	waitBuilderIdle(t, b)
}

// Progress stats: sealed/indexed/remaining/refused counts,
// percent, records, bytes, queued, and measured-only ETA.
func TestIndexProgressStatsAndETA(t *testing.T) {
	b := newFastIndexBuilder(t)
	dir := t.TempDir()
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	indexed := "segment-20261223T090000.001.jsonl"
	refused := "segment-20261223T100000.001.jsonl"
	remaining := "segment-20261223T110000.001.jsonl"
	active := "segment-20261223T120000.001.jsonl"
	writeIdxSegment(t, dir, indexed, []string{rec, rec, rec})
	writeIdxSegment(t, dir, refused, []string{`{"v":1,"time":`})
	writeIdxSegment(t, dir, remaining, []string{rec})
	writeIdxSegment(t, dir, active, []string{rec})
	if _, err := buildHistoryIndex(dir, indexed); err != nil {
		t.Fatal(err)
	}
	var state indexBackfillState
	state.builder = b
	m := newRetainedManager(retainedConfig{})
	segs, err := m.scanSegments(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Backfill enqueues refused first (newest remaining is
	// `remaining`, then refused); run both to completion.
	for state.backfillOne(dir, segs) {
		waitBuilderIdle(t, b)
		segs, _ = m.scanSegments(dir)
	}
	// Both remaining and refused attempted; remaining built,
	// refused cached. Re-scan and compute progress.
	segs, _ = m.scanSegments(dir)
	p := computeIndexProgress(dir, segs, &state, b)
	if p.SealedSegments != 3 || p.IndexedSegments != 2 ||
		p.RefusedSegments != 1 || p.RemainingSegments != 0 {
		t.Fatalf("progress counts = %+v", p)
	}
	if p.Percent < 66 || p.Percent > 67 ||
		p.ProcessedPercent != 100 {
		t.Fatalf("percents = %v/%v", p.Percent,
			p.ProcessedPercent)
	}
	if p.IndexedRecords != 4 { // 3 + 1
		t.Fatalf("indexed records = %d, want 4",
			p.IndexedRecords)
	}
	if p.RemainingRecords != nil {
		t.Fatal("remaining records fabricated")
	}
	if p.ETASeconds == nil || *p.ETASeconds != 0 {
		t.Fatalf("eta when complete = %v, want 0", p.ETASeconds)
	}
	if p.SealedSegmentBytes != p.IndexedSegmentBytes+
		p.RemainingSegmentBytes+segmentSize(t, dir, refused) {
		t.Fatalf("byte coverage inconsistent: %+v", p)
	}
	// JSON shape: exact field names for the UI.
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{
		`"sealed_segments"`, `"indexed_segments"`,
		`"remaining_segments"`, `"refused_segments"`,
		`"queued_segments"`, `"building"`, `"deferred"`,
		`"builder_busy"`, `"percent"`, `"processed_percent"`,
		`"sealed_segment_bytes"`, `"indexed_segment_bytes"`,
		`"remaining_segment_bytes"`, `"index_bytes"`,
		`"indexed_records"`, `"remaining_records":null`,
		`"eta_seconds"`, `"avg_build_seconds"`,
	} {
		if !strings.Contains(string(raw), field) {
			t.Fatalf("progress JSON missing %s: %s", field, raw)
		}
	}

	// ETA only from measured builds: fresh builder, work
	// remaining, no measurements -> null ETA.
	fresh := newFastIndexBuilder(t)
	remaining2 := "segment-20261223T113000.001.jsonl"
	writeIdxSegment(t, dir, remaining2, []string{rec})
	segs, _ = m.scanSegments(dir)
	p = computeIndexProgress(dir, segs, &state, fresh)
	if p.RemainingSegments != 1 || p.ETASeconds != nil ||
		p.AvgBuildSeconds != nil {
		t.Fatalf("unmeasured ETA fabricated: %+v", p)
	}
	// Two measured attempts -> ETA = avg * remaining.
	now := time.Now()
	fresh.mu.Lock()
	fresh.measurements = []indexBuildMeasurement{
		{duration: 10 * time.Second, finishedAt: now},
		{duration: 20 * time.Second, finishedAt: now},
	}
	fresh.mu.Unlock()
	p = computeIndexProgress(dir, segs, &state, fresh)
	if p.AvgBuildSeconds == nil || *p.AvgBuildSeconds != 15 ||
		p.ETASeconds == nil || *p.ETASeconds != 15 {
		t.Fatalf("measured ETA wrong: %+v", p)
	}
	// Stale measurements -> ETA omitted again.
	fresh.mu.Lock()
	for i := range fresh.measurements {
		fresh.measurements[i].finishedAt =
			now.Add(-indexBuildETAStaleAfter - time.Minute)
	}
	fresh.mu.Unlock()
	p = computeIndexProgress(dir, segs, &state, fresh)
	if p.ETASeconds != nil {
		t.Fatalf("stale ETA not omitted: %+v", p)
	}
	// Combined readout sums stores and ETAs total remaining.
	combined := combineIndexProgress(&p, &p, fresh)
	if combined.SealedSegments != 2*p.SealedSegments ||
		combined.RemainingSegments != 2 {
		t.Fatalf("combined = %+v", combined)
	}
}

func segmentSize(t *testing.T, dir, name string) int64 {
	t.Helper()
	info, err := os.Stat(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	return info.Size()
}
