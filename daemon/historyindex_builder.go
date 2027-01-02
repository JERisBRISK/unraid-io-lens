package main

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Asynchronous, paced history-index builder.
//
// Live evidence (2026-12-28): with extended backfill running,
// each store synchronously built one sealed segment per 15s
// flush interval inside the serve tick (~0.9s CPU per 4MiB
// segment each), so the daemon averaged ~10% CPU and the fan
// was audible while PHP was also sorting. Indexing is a
// disposable cache, so it now runs as background work:
//
//   - One global builder goroutine serves both stores
//     (extended + RAM): at most one build runs at a time,
//     ever. Rotation and backfill only enqueue.
//   - Cooperative pacing inside the build: after each work
//     slice the builder sleeps sleepRatio times the elapsed
//     work, targeting ~3% of one core
//     (5ms work / 160ms sleep). A single long phase (marshal,
//     sort) sleeps proportionally to its elapsed time,
//     capped per pause, so bursts do not raise the average.
//   - A minimum interval between build starts bounds the
//     average for tiny segments that pace to almost nothing.
//   - A Linux load/pressure gate defers starting (and pauses
//     mid-build) while the system is busy, so PHP query CPU
//     does not compete with indexing. Unreadable /proc files
//     fail open: pacing alone still bounds the average.
//   - Cancellation generations plus a rename gate keep
//     purge/aggregate/prune/append/orphan-sweep from racing
//     a build into recreating a sidecar after deletion, or
//     indexing a segment that changed under it. See
//     invalidate* and renameGate below.
//
// The serve tick never sleeps for indexing: it enqueues and
// reads progress stats from disk + builder state.

const (
	// indexBuildWorkSlice is the cooperative work quantum:
	// checkpoints sleep once this much work has elapsed.
	indexBuildWorkSlice = 2 * time.Millisecond
	// indexBuildSleepRatio is slept time per unit of work:
	// duty cycle = 1/(1+ratio) ~= 3% of one core.
	indexBuildSleepRatio = 96
	// indexBuildMaxPaceSleep caps one pacing pause (after a
	// long uninterruptible phase) so cancellation and the
	// load gate stay responsive.
	indexBuildMaxPaceSleep = 2 * time.Second
	// indexBuildMinStartInterval bounds build starts: at
	// most one build starts per interval across both stores.
	indexBuildMinStartInterval = 20 * time.Second
	// indexBuildLoadDeferInterval is the recheck cadence
	// while the load/pressure gate defers a build.
	indexBuildLoadDeferInterval = 5 * time.Second
	// indexBuildLoadCheckInterval is how often a running
	// build rechecks the load/pressure gate.
	indexBuildLoadCheckInterval = 2 * time.Second
	// Load gate thresholds. PSI "some" avg10 is the percent
	// of time at least one task stalled on CPU; "full" is
	// all non-idle tasks stalled. Load average defers at
	// max(2, 75% of CPUs) runnable tasks over 1 minute.
	indexBuildPressureSomeAvg10 = 10.0
	indexBuildPressureFullAvg10 = 2.0
	indexBuildLoadPerCPU        = 0.5
	// indexBuildStartupDelay keeps indexing from competing
	// with daemon startup/install and the first page load:
	// no build starts until this long after builder creation
	// (process start for the global builder).
	indexBuildStartupDelay = 90 * time.Second
	// ETA measurements: average the last few completed
	// attempts; older than this, the rate is stale and ETA
	// is omitted rather than fabricated.
	indexBuildETAMaxMeasurements = 8
	indexBuildETAMinMeasurements = 2
	indexBuildETAStaleAfter      = 10 * time.Minute
)

var (
	// errHistoryIndexBuildCancelled: the build was
	// invalidated (purge/aggregate/prune/append/sweep or
	// shutdown) before it could publish a sidecar. Not a
	// refusal: the segment is not cached as done.
	errHistoryIndexBuildCancelled = errors.New(
		"history index build cancelled")
	// errHistoryIndexSegmentChanged: the segment (or tmp
	// sidecar) changed size/mtime during the build, so the
	// rename gate refused to publish. Not cached as done.
	errHistoryIndexSegmentChanged = errors.New(
		"history segment changed during index build")
)

// indexPacer is the cooperative pacing hook threaded through
// buildHistoryIndex phases. checkpoint is called frequently
// (per record, per table/token chunk, per gzip slice); it
// sleeps only when a work slice has elapsed, pauses while
// the load gate defers, and reports cancellation.
type indexPacer interface {
	checkpoint() error
}

func paceCheckpoint(p indexPacer) error {
	if p == nil {
		return nil
	}
	return p.checkpoint()
}

type pacedIndexPacer struct {
	workSlice    time.Duration
	sleepRatio   int
	maxSleep     time.Duration
	deferEvery   time.Duration
	loadCheckGap time.Duration
	now          func() time.Time
	sleep        func(time.Duration)
	cancelled    func() bool
	loadDeferred func() bool
	setDeferred  func(bool)

	lastWork      time.Time
	lastLoadCheck time.Time
	slept         time.Duration // pacing sleep total (tests)
	deferSlept    time.Duration // load-gate sleep total
}

func newPacedIndexPacer(b *historyIndexBuilder,
	req *indexBuildRequest) *pacedIndexPacer {
	return newPacedPacer(b, func() bool {
		return !b.isCurrent(req)
	})
}

// newPacedPacer is the shared pacing/load-gate checkpoint
// for index builds and sparse migration rewrites.
func newPacedPacer(b *historyIndexBuilder,
	cancelled func() bool) *pacedIndexPacer {
	now := b.now()
	return &pacedIndexPacer{
		workSlice:    b.workSlice,
		sleepRatio:   b.sleepRatio,
		maxSleep:     b.maxPaceSleep,
		deferEvery:   b.loadDeferInterval,
		loadCheckGap: b.loadCheckInterval,
		now:          b.now,
		sleep:        b.sleep,
		cancelled:    cancelled,
		loadDeferred: b.loadDeferred,
		setDeferred:  b.setDeferred,
		lastWork:     now,
		// The builder checked the gate just before starting;
		// first mid-build recheck is one gap later.
		lastLoadCheck: now,
	}
}

func (p *pacedIndexPacer) checkpoint() error {
	if p.cancelled != nil && p.cancelled() {
		return errHistoryIndexBuildCancelled
	}
	now := p.now()
	if p.loadDeferred != nil && p.loadCheckGap > 0 &&
		now.Sub(p.lastLoadCheck) >= p.loadCheckGap {
		p.lastLoadCheck = now
		for p.loadDeferred() {
			if p.setDeferred != nil {
				p.setDeferred(true)
			}
			p.deferSlept += p.deferEvery
			p.sleep(p.deferEvery)
			if p.cancelled != nil && p.cancelled() {
				return errHistoryIndexBuildCancelled
			}
			p.lastLoadCheck = p.now()
		}
		if p.setDeferred != nil {
			p.setDeferred(false)
		}
		p.lastWork = p.now()
		return nil
	}
	elapsed := now.Sub(p.lastWork)
	if elapsed < p.workSlice {
		return nil
	}
	sleepFor := elapsed * time.Duration(p.sleepRatio)
	if p.maxSleep > 0 && sleepFor > p.maxSleep {
		sleepFor = p.maxSleep
	}
	if sleepFor > 0 {
		p.slept += sleepFor
		p.sleep(sleepFor)
	}
	if p.cancelled != nil && p.cancelled() {
		return errHistoryIndexBuildCancelled
	}
	p.lastWork = p.now()
	return nil
}

// indexBuildRequest is one queued sidecar build. The
// generation snapshot is taken at enqueue; any invalidation
// of the segment, its directory, or all builds makes the
// request stale and its rename gate refuses to publish.
type indexBuildRequest struct {
	dir      string // cleaned directory
	segment  string
	priority bool // rotation builds jump queued backfill
	onDone   func(historyIndexResult, error)
	done     chan struct{}

	globalGen uint64
	dirGen    uint64
	segGen    uint64
}

func (r *indexBuildRequest) key() string {
	return r.dir + "\x00" + r.segment
}

type indexBuildMeasurement struct {
	duration   time.Duration // wall, incl. pacing/deferral
	finishedAt time.Time
}

// historyIndexBuilder is the single-flight queue. The
// production instance is globalIndexBuilder, shared by the
// retained manager and RAM history; tests inject their own.
type historyIndexBuilder struct {
	mu       sync.Mutex
	wake     chan struct{}
	stop     chan struct{}
	exited   chan struct{}
	started  bool
	stopped  bool
	queue    []*indexBuildRequest
	running  *indexBuildRequest
	deferred bool // running request waits on the load gate

	globalGen uint64
	dirGen    map[string]uint64
	segGen    map[string]uint64
	// migrationGen cancels sparse-migration rewrites on
	// purge/aggregate (invalidateAll).
	migrationGen uint64

	lastStart    time.Time
	createdAt    time.Time
	startupDelay time.Duration
	measurements []indexBuildMeasurement

	// Configuration; tests override before first enqueue.
	workSlice         time.Duration
	sleepRatio        int
	maxPaceSleep      time.Duration
	minStartInterval  time.Duration
	loadDeferInterval time.Duration
	loadCheckInterval time.Duration
	now               func() time.Time
	sleep             func(time.Duration)
	loadDeferred      func() bool
	buildFn           func(*historyIndexBuilder,
		*indexBuildRequest) (historyIndexResult, error)
	pressurePath string
	loadavgPath  string
	numCPU       int
}

func newHistoryIndexBuilder() *historyIndexBuilder {
	b := &historyIndexBuilder{
		wake:              make(chan struct{}, 1),
		stop:              make(chan struct{}),
		exited:            make(chan struct{}),
		dirGen:            make(map[string]uint64),
		segGen:            make(map[string]uint64),
		workSlice:         indexBuildWorkSlice,
		sleepRatio:        indexBuildSleepRatio,
		maxPaceSleep:      indexBuildMaxPaceSleep,
		minStartInterval:  indexBuildMinStartInterval,
		loadDeferInterval: indexBuildLoadDeferInterval,
		loadCheckInterval: indexBuildLoadCheckInterval,
		now:               time.Now,
		sleep:             time.Sleep,
		pressurePath:      "/proc/pressure/cpu",
		loadavgPath:       "/proc/loadavg",
		numCPU:            runtime.NumCPU(),
		createdAt:         time.Now(),
		startupDelay:      indexBuildStartupDelay,
	}
	b.loadDeferred = b.systemLoadDeferred
	b.buildFn = (*historyIndexBuilder).buildPaced
	return b
}

// globalIndexBuilder is shared by extended and RAM history
// so the two stores can never build at the same time.
var globalIndexBuilder = newHistoryIndexBuilder()

func cleanIndexDir(dir string) string {
	if dir == "" {
		return ""
	}
	return filepath.Clean(dir)
}

// enqueue queues one segment build, deduplicated by
// (dir, segment): a second enqueue for a queued/running
// segment updates its priority/callback and reports
// queued=false with the existing done channel. The done
// channel closes when the attempt finishes, is dropped by
// invalidation, or the builder stops; onDone fires only for
// a still-current built/skipped/refused outcome.
func (b *historyIndexBuilder) enqueue(dir, segment string,
	priority bool,
	onDone func(historyIndexResult, error)) (bool, <-chan struct{}) {
	dir = cleanIndexDir(dir)
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped {
		done := make(chan struct{})
		close(done)
		return false, done
	}
	key := dir + "\x00" + segment
	for _, req := range b.queue {
		if req.key() == key {
			if onDone != nil {
				req.onDone = onDone
			}
			if priority && !req.priority {
				req.priority = true
				b.requeuePriorityLocked(req)
			}
			return false, req.done
		}
	}
	if b.running != nil && b.running.key() == key {
		if onDone != nil {
			b.running.onDone = onDone
		}
		return false, b.running.done
	}
	req := &indexBuildRequest{
		dir: dir, segment: segment, priority: priority,
		onDone: onDone, done: make(chan struct{}),
		globalGen: b.globalGen,
		dirGen:    b.dirGen[dir],
		segGen:    b.segGen[key],
	}
	if priority {
		at := len(b.queue)
		for i, queued := range b.queue {
			if !queued.priority {
				at = i
				break
			}
		}
		b.queue = append(b.queue, nil)
		copy(b.queue[at+1:], b.queue[at:])
		b.queue[at] = req
	} else {
		b.queue = append(b.queue, req)
	}
	if !b.started {
		b.started = true
		go b.run()
	}
	select {
	case b.wake <- struct{}{}:
	default:
	}
	return true, req.done
}

func (b *historyIndexBuilder) requeuePriorityLocked(
	req *indexBuildRequest) {
	for i, queued := range b.queue {
		if queued == req {
			b.queue = append(b.queue[:i], b.queue[i+1:]...)
			break
		}
	}
	at := len(b.queue)
	for i, queued := range b.queue {
		if !queued.priority {
			at = i
			break
		}
	}
	b.queue = append(b.queue, nil)
	copy(b.queue[at+1:], b.queue[at:])
	b.queue[at] = req
}

// isQueuedOrRunning reports whether a build for the segment
// is already queued or running (backfill then moves on to
// the next-oldest candidate instead of duplicating).
func (b *historyIndexBuilder) isQueuedOrRunning(dir,
	segment string) bool {
	if b == nil {
		return false
	}
	key := cleanIndexDir(dir) + "\x00" + segment
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.running != nil && b.running.key() == key {
		return true
	}
	for _, req := range b.queue {
		if req.key() == key {
			return true
		}
	}
	return false
}

func (b *historyIndexBuilder) currentLocked(
	req *indexBuildRequest) bool {
	return !b.stopped &&
		req.globalGen == b.globalGen &&
		req.dirGen == b.dirGen[req.dir] &&
		req.segGen == b.segGen[req.key()]
}

func (b *historyIndexBuilder) isCurrent(
	req *indexBuildRequest) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.currentLocked(req)
}

// dropQueuedLocked removes queued requests matching match,
// closing their done channels without firing onDone: a
// dropped build is neither built nor refused, so nothing is
// cached and backfill may re-enqueue later.
func (b *historyIndexBuilder) dropQueuedLocked(
	match func(*indexBuildRequest) bool) {
	kept := b.queue[:0]
	for _, req := range b.queue {
		if match(req) {
			close(req.done)
		} else {
			kept = append(kept, req)
		}
	}
	for i := len(kept); i < len(b.queue); i++ {
		b.queue[i] = nil
	}
	b.queue = kept
}

// invalidate cancels queued/running builds for one segment
// (append-to-active, prune/pair-delete, orphan sweep). A
// running build notices at its next pacing checkpoint and
// its rename gate refuses regardless.
func (b *historyIndexBuilder) invalidate(dir, segment string) {
	if b == nil {
		return
	}
	dir = cleanIndexDir(dir)
	key := dir + "\x00" + segment
	b.mu.Lock()
	defer b.mu.Unlock()
	b.segGen[key]++
	b.dropQueuedLocked(func(req *indexBuildRequest) bool {
		return req.key() == key
	})
}

// invalidateDir cancels every build for one store directory
// (delete-all-sidecars before aggregate renames / purge).
func (b *historyIndexBuilder) invalidateDir(dir string) {
	if b == nil {
		return
	}
	dir = cleanIndexDir(dir)
	b.mu.Lock()
	defer b.mu.Unlock()
	b.dirGen[dir]++
	b.dropQueuedLocked(func(req *indexBuildRequest) bool {
		return req.dir == dir
	})
}

// invalidateAll cancels every queued/running build. Purge
// and aggregate use it: even if a store directory is
// currently unreachable, no in-flight build may publish a
// filename-bearing sidecar after the privacy operation.
// Cancelled backfill simply re-enqueues on a later pass.
func (b *historyIndexBuilder) invalidateAll() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.globalGen++
	b.migrationGen++
	b.dropQueuedLocked(func(*indexBuildRequest) bool {
		return true
	})
}

// beginMigration snapshots the migration generation. A
// purge/aggregate (invalidateAll) bumps it, cancelling any
// in-flight sparse migration before its replace gate.
func (b *historyIndexBuilder) beginMigration() uint64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.migrationGen
}

func (b *historyIndexBuilder) migrationCurrent(gen uint64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return !b.stopped && gen == b.migrationGen
}

// migrationGate runs fn (the atomic replace sequence) under
// the builder mutex, atomic against invalidateAll: either
// the replace completes before a purge/aggregate, or the
// generation bump lands first and the gate refuses.
func (b *historyIndexBuilder) migrationGate(gen uint64,
	fn func() error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopped || gen != b.migrationGen {
		return errHistoryIndexBuildCancelled
	}
	return fn()
}

func (b *historyIndexBuilder) setDeferred(deferred bool) {
	b.mu.Lock()
	b.deferred = deferred
	b.mu.Unlock()
}

// shutdown stops the builder goroutine (tests; the daemon
// builder lives for the process). Queued requests drop and
// a running build cancels at its next checkpoint/gate.
func (b *historyIndexBuilder) shutdown() {
	b.mu.Lock()
	if b.stopped {
		b.mu.Unlock()
		return
	}
	b.stopped = true
	b.dropQueuedLocked(func(*indexBuildRequest) bool {
		return true
	})
	started := b.started
	close(b.stop)
	b.mu.Unlock()
	if started {
		<-b.exited
	}
}

// waitIdle blocks until no build is queued or running or
// the timeout passes. Test/diagnostic helper only; the
// serve tick never waits.
func (b *historyIndexBuilder) waitIdle(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for {
		b.mu.Lock()
		idle := b.running == nil && len(b.queue) == 0
		b.mu.Unlock()
		if idle {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Millisecond)
	}
}

func (b *historyIndexBuilder) run() {
	defer close(b.exited)
	for {
		b.mu.Lock()
		if b.stopped {
			b.mu.Unlock()
			return
		}
		if len(b.queue) == 0 {
			b.mu.Unlock()
			select {
			case <-b.wake:
			case <-b.stop:
			}
			continue
		}
		req := b.queue[0]
		b.queue[0] = nil
		b.queue = b.queue[1:]
		b.running = req
		b.deferred = false
		b.mu.Unlock()

		result, err, duration, attempted := b.execute(req)

		b.mu.Lock()
		b.running = nil
		b.deferred = false
		current := b.currentLocked(req)
		if attempted && (err == nil ||
			errors.Is(err, errHistoryIndexRefused)) {
			b.measurements = append(b.measurements,
				indexBuildMeasurement{
					duration:   duration,
					finishedAt: b.now(),
				})
			if len(b.measurements) >
				indexBuildETAMaxMeasurements {
				b.measurements = b.measurements[len(
					b.measurements)-
					indexBuildETAMaxMeasurements:]
			}
		}
		b.mu.Unlock()

		// Cache only still-current built/skipped/refused
		// outcomes. Cancelled/stale/I/O outcomes stay
		// uncached so backfill retries at its normal
		// cadence instead of hot-looping or never retrying.
		if current && req.onDone != nil &&
			(err == nil ||
				errors.Is(err, errHistoryIndexRefused)) {
			req.onDone(result, err)
		}
		close(req.done)
	}
}

// execute applies the start-interval and load gates, then
// runs one build. Gate waits happen on the builder
// goroutine, never the serve tick, and recheck cancellation
// so a purge is not stuck behind a deferral.
func (b *historyIndexBuilder) execute(req *indexBuildRequest) (
	historyIndexResult, error, time.Duration, bool) {
	var result historyIndexResult
	for b.startupDelay > 0 && !b.createdAt.IsZero() {
		wait := b.startupDelay - b.now().Sub(b.createdAt)
		if wait <= 0 {
			break
		}
		if !b.isCurrent(req) {
			return result, errHistoryIndexBuildCancelled,
				0, false
		}
		b.setDeferred(true)
		if wait > 500*time.Millisecond {
			wait = 500 * time.Millisecond
		}
		b.sleep(wait)
	}
	b.setDeferred(false)
	for b.minStartInterval > 0 {
		b.mu.Lock()
		last := b.lastStart
		b.mu.Unlock()
		if last.IsZero() {
			break
		}
		wait := b.minStartInterval - b.now().Sub(last)
		if wait <= 0 {
			break
		}
		if !b.isCurrent(req) {
			return result, errHistoryIndexBuildCancelled,
				0, false
		}
		if wait > 500*time.Millisecond {
			wait = 500 * time.Millisecond
		}
		b.sleep(wait)
	}
	for b.loadDeferred != nil && b.loadDeferred() {
		b.setDeferred(true)
		if !b.isCurrent(req) {
			b.setDeferred(false)
			return result, errHistoryIndexBuildCancelled,
				0, false
		}
		b.sleep(b.loadDeferInterval)
	}
	b.setDeferred(false)
	if !b.isCurrent(req) {
		return result, errHistoryIndexBuildCancelled, 0, false
	}
	b.mu.Lock()
	b.lastStart = b.now()
	b.mu.Unlock()
	start := b.now()
	result, err := b.buildFn(b, req)
	return result, err, b.now().Sub(start), true
}

// buildPaced is the production build: the synchronous core
// with pacing, cancellation, and the rename gate injected.
func (b *historyIndexBuilder) buildPaced(
	req *indexBuildRequest) (historyIndexResult, error) {
	return buildHistoryIndexWithOptions(req.dir, req.segment,
		historyIndexBuildOptions{
			pacer: newPacedIndexPacer(b, req),
			valid: func() bool { return b.isCurrent(req) },
			renameGate: func(segSize int64,
				segMtime time.Time, tmpPath string,
				tmpSize int64,
				rename func() error) error {
				return b.renameGate(req, segSize, segMtime,
					tmpPath, tmpSize, rename)
			},
		})
}

// renameGate is the final publish gate, held under the
// builder mutex so it is atomic against invalidation:
// either the rename completes before a purge/aggregate/
// prune/append invalidation (which then deletes the
// sidecar), or the invalidation lands first and the gate
// refuses. It also revalidates segment size+mtime against
// the build's starting stat and the tmp size, so a segment
// appended or rewritten mid-build is never indexed stale.
func (b *historyIndexBuilder) renameGate(req *indexBuildRequest,
	segSize int64, segMtime time.Time, tmpPath string,
	tmpSize int64, rename func() error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if !b.currentLocked(req) {
		return errHistoryIndexBuildCancelled
	}
	info, err := os.Lstat(filepath.Join(req.dir, req.segment))
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != segSize ||
		!info.ModTime().Equal(segMtime) {
		return errHistoryIndexSegmentChanged
	}
	tmpInfo, err := os.Lstat(tmpPath)
	if err != nil {
		return err
	}
	if !tmpInfo.Mode().IsRegular() ||
		tmpInfo.Size() != tmpSize {
		return errHistoryIndexSegmentChanged
	}
	return rename()
}

// --- Load/pressure gate -------------------------------------------

// parsePressureCPU parses /proc/pressure/cpu into some/full
// avg10 percentages.
func parsePressureCPU(data []byte) (some, full float64,
	ok bool) {
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 ||
			(fields[0] != "some" && fields[0] != "full") {
			continue
		}
		for _, field := range fields[1:] {
			if strings.HasPrefix(field, "avg10=") {
				v, err := strconv.ParseFloat(
					strings.TrimPrefix(field, "avg10="), 64)
				if err != nil {
					return 0, 0, false
				}
				if fields[0] == "some" {
					some = v
				} else {
					full = v
				}
				ok = true
			}
		}
	}
	return some, full, ok
}

// parseLoadavg1 parses the 1-minute load average.
func parseLoadavg1(data []byte) (float64, bool) {
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0, false
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	return v, err == nil
}

// systemLoadDeferred fails open: any unreadable or
// unparseable /proc file simply does not defer, leaving
// pacing as the bound.
func (b *historyIndexBuilder) systemLoadDeferred() bool {
	if data, err := os.ReadFile(b.pressurePath); err == nil {
		if some, full, ok := parsePressureCPU(data); ok &&
			(some > indexBuildPressureSomeAvg10 ||
				full > indexBuildPressureFullAvg10) {
			return true
		}
	}
	if data, err := os.ReadFile(b.loadavgPath); err == nil {
		if load1, ok := parseLoadavg1(data); ok {
			threshold := indexBuildLoadPerCPU *
				float64(b.numCPU)
			if threshold < 2 {
				threshold = 2
			}
			if load1 > threshold {
				return true
			}
		}
	}
	return false
}

// avgBuildSeconds is the measured mean wall duration of
// recent completed attempts, or nil when there are too few
// or they are stale. ETA is never fabricated from constants.
func (b *historyIndexBuilder) avgBuildSeconds() *float64 {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.measurements) < indexBuildETAMinMeasurements {
		return nil
	}
	last := b.measurements[len(b.measurements)-1]
	if b.now().Sub(last.finishedAt) > indexBuildETAStaleAfter {
		return nil
	}
	var total time.Duration
	for _, m := range b.measurements {
		total += m.duration
	}
	avg := total.Seconds() / float64(len(b.measurements))
	return &avg
}

// builderDirStats is the per-store queue/building snapshot.
func (b *historyIndexBuilder) builderDirStats(dir string) (
	queued int, building, deferred, busy bool) {
	if b == nil {
		return 0, false, false, false
	}
	dir = cleanIndexDir(dir)
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, req := range b.queue {
		if req.dir == dir {
			queued++
		}
	}
	busy = b.running != nil
	if b.running != nil && b.running.dir == dir {
		building = true
		deferred = b.deferred
	}
	return queued, building, deferred, busy
}

// --- Progress stats -----------------------------------------------

// HistoryIndexProgress is the indexing progress readout for
// one store (nested as index_progress in retained and
// ram_history stats) and, combined, at snapshot top level
// (indexing). Semantics:
//
//   - SealedSegments excludes the active tail segment,
//     which is never indexed. IndexedSegments counts sealed
//     segments with a header-valid sidecar on disk;
//     RemainingSegments counts sealed segments still needing
//     a build (missing or stale/invalid sidecar);
//     RefusedSegments counts sealed segments known refused
//     or skipped (>50%/empty), which will not be retried
//     until they change. Sealed = Indexed+Remaining+Refused.
//   - Percent = 100*Indexed/Sealed (100 when Sealed=0 and
//     the store is available; 0 in a zero/unavailable
//     readout). ProcessedPercent also counts refused as
//     processed, so it reaches 100 when backfill is done.
//   - QueuedSegments is this store's queued builds
//     (excluding the running one); Building/Deferred say
//     this store's build is running / load-gate deferred;
//     BuilderBusy says any store's build is running (the
//     builder is global and single-flight).
//   - IndexedRecords sums sidecar header record counts for
//     indexed segments (known exactly). RemainingRecords is
//     always null: record counts of unindexed segments are
//     not known without scanning them.
//   - ETASeconds is null until at least two recent builds
//     have been measured; then it is measured average
//     attempt wall time times this readout's remaining
//     segments (0 when none remain in a non-empty store).
//     AvgBuildSeconds exposes that measured average, or
//     null on the same conditions.
type HistoryIndexProgress struct {
	SealedSegments    int  `json:"sealed_segments"`
	IndexedSegments   int  `json:"indexed_segments"`
	RemainingSegments int  `json:"remaining_segments"`
	RefusedSegments   int  `json:"refused_segments"`
	QueuedSegments    int  `json:"queued_segments"`
	Building          bool `json:"building"`
	Deferred          bool `json:"deferred"`
	BuilderBusy       bool `json:"builder_busy"`
	// Percent/ProcessedPercent are 0..100.
	Percent          float64 `json:"percent"`
	ProcessedPercent float64 `json:"processed_percent"`
	// Segment-byte coverage (sidecar bytes in IndexBytes).
	SealedSegmentBytes    int64    `json:"sealed_segment_bytes"`
	IndexedSegmentBytes   int64    `json:"indexed_segment_bytes"`
	RemainingSegmentBytes int64    `json:"remaining_segment_bytes"`
	IndexBytes            int64    `json:"index_bytes"`
	IndexedRecords        int64    `json:"indexed_records"`
	RemainingRecords      *int64   `json:"remaining_records"`
	ETASeconds            *float64 `json:"eta_seconds"`
	AvgBuildSeconds       *float64 `json:"avg_build_seconds"`
}

// computeIndexProgress derives progress from the segment
// scan (files on disk), the outcome cache, header checks
// for uncached sidecars (cached as they are verified, so
// steady-state ticks stay cheap), and builder queue state.
func computeIndexProgress(dir string, segs []segmentInfo,
	state *indexBackfillState,
	builder *historyIndexBuilder) HistoryIndexProgress {
	var p HistoryIndexProgress
	var sealed []segmentInfo
	if len(segs) > 1 {
		sealed = segs[:len(segs)-1]
	}
	p.SealedSegments = len(sealed)
	for _, seg := range sealed {
		p.SealedSegmentBytes += seg.size
		p.IndexBytes += seg.indexSize
		entry, hasEntry := state.entry(seg.name)
		entryForSeg := hasEntry &&
			entry.segSize == seg.size &&
			entry.segMtime == seg.newest.Unix()
		if seg.hasIndex {
			if entryForSeg && entry.idxSize == seg.indexSize &&
				(entry.outcome == indexOutcomeValid ||
					entry.outcome == indexOutcomeBuilt) {
				p.IndexedSegments++
				p.IndexedSegmentBytes += seg.size
				if entry.records > 0 {
					p.IndexedRecords += entry.records
				}
				continue
			}
			if records, ok := historyIndexHeaderInfo(dir,
				seg.name, seg.size,
				seg.newest.Unix()); ok {
				p.IndexedSegments++
				p.IndexedSegmentBytes += seg.size
				p.IndexedRecords += int64(records)
				state.markDoneOutcome(dir, seg,
					int64(records), indexOutcomeValid)
				continue
			}
			p.RemainingSegments++
			p.RemainingSegmentBytes += seg.size
			continue
		}
		if entryForSeg && entry.idxSize == -1 &&
			(entry.outcome == indexOutcomeRefused ||
				entry.outcome == indexOutcomeSkipped) {
			p.RefusedSegments++
			continue
		}
		p.RemainingSegments++
		p.RemainingSegmentBytes += seg.size
	}
	if p.SealedSegments == 0 {
		p.Percent = 100
		p.ProcessedPercent = 100
	} else {
		p.Percent = 100 * float64(p.IndexedSegments) /
			float64(p.SealedSegments)
		p.ProcessedPercent = 100 * float64(
			p.IndexedSegments+p.RefusedSegments) /
			float64(p.SealedSegments)
	}
	p.QueuedSegments, p.Building, p.Deferred, p.BuilderBusy =
		builder.builderDirStats(dir)
	p.AvgBuildSeconds = builder.avgBuildSeconds()
	p.ETASeconds = indexETA(p.RemainingSegments,
		p.SealedSegments, p.AvgBuildSeconds)
	return p
}

func indexETA(remaining, sealed int, avg *float64) *float64 {
	if remaining == 0 {
		if sealed == 0 {
			return nil
		}
		zero := 0.0
		return &zero
	}
	if avg == nil {
		return nil
	}
	eta := *avg * float64(remaining)
	return &eta
}

// combineIndexProgress sums per-store progress into the
// snapshot-level indexing readout. ETA uses total remaining
// at the measured rate; per-store ETAs are each store's
// share, so the combined value is not their sum when both
// stores have work queued behind the single builder.
func combineIndexProgress(a, b *HistoryIndexProgress,
	builder *historyIndexBuilder) *HistoryIndexProgress {
	if a == nil && b == nil {
		return nil
	}
	var out HistoryIndexProgress
	for _, p := range []*HistoryIndexProgress{a, b} {
		if p == nil {
			continue
		}
		out.SealedSegments += p.SealedSegments
		out.IndexedSegments += p.IndexedSegments
		out.RemainingSegments += p.RemainingSegments
		out.RefusedSegments += p.RefusedSegments
		out.QueuedSegments += p.QueuedSegments
		out.Building = out.Building || p.Building
		out.Deferred = out.Deferred || p.Deferred
		out.BuilderBusy = out.BuilderBusy || p.BuilderBusy
		out.SealedSegmentBytes += p.SealedSegmentBytes
		out.IndexedSegmentBytes += p.IndexedSegmentBytes
		out.RemainingSegmentBytes += p.RemainingSegmentBytes
		out.IndexBytes += p.IndexBytes
		out.IndexedRecords += p.IndexedRecords
	}
	if out.SealedSegments == 0 {
		out.Percent = 100
		out.ProcessedPercent = 100
	} else {
		out.Percent = 100 * float64(out.IndexedSegments) /
			float64(out.SealedSegments)
		out.ProcessedPercent = 100 * float64(
			out.IndexedSegments+out.RefusedSegments) /
			float64(out.SealedSegments)
	}
	out.AvgBuildSeconds = builder.avgBuildSeconds()
	if out.AvgBuildSeconds == nil && a != nil {
		out.AvgBuildSeconds = a.AvgBuildSeconds
	}
	if out.AvgBuildSeconds == nil && b != nil {
		out.AvgBuildSeconds = b.AvgBuildSeconds
	}
	out.ETASeconds = indexETA(out.RemainingSegments,
		out.SealedSegments, out.AvgBuildSeconds)
	return &out
}
