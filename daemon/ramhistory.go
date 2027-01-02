package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// RAM history ring: the same retained-format record as extended
// history, kept for the last hour on tmpfs so the Snapshots
// selection can query/aggregate any recent capture windows
// honestly (full rows, not just graph points), whether or not
// extended history is enabled. Capture policy applies exactly
// as live: capture-off records are aggregate-only. Bounded by
// age (65 minutes) and bytes; oldest segments prune first.
const (
	ramHistoryDirDefault = "/var/local/emhttp/plugins/io.lens/ram-history"
	ramHistoryMaxAge     = 65 * time.Minute
	ramHistoryMaxBytes   = 64 << 20
	ramHistorySegmentMax = 4 << 20
)

type RAMHistoryStats struct {
	Path     string `json:"path"`
	Bytes    int64  `json:"bytes"`
	Segments int    `json:"segments"`
	// IndexBytes/IndexedSegments describe sidecar indexes
	// beside sealed RAM segments; Bytes includes them and
	// they count toward the RAM byte bound.
	IndexBytes      int64 `json:"index_bytes"`
	IndexedSegments int   `json:"indexed_segments"`
	// IndexProgress is the header-valid indexing progress
	// readout; see HistoryIndexProgress.
	IndexProgress HistoryIndexProgress `json:"index_progress"`
	Oldest        time.Time            `json:"oldest,omitempty"`
	Newest        time.Time            `json:"newest,omitempty"`
}

type ramHistory struct {
	dir string
	now func() time.Time
	// Sidecar index backfill state: one sealed segment
	// enqueued per flush interval on the shared async
	// builder, same cadence as extended history.
	// indexBuilder is the global single-flight builder
	// shared with extended history; tests inject their own.
	indexState        indexBackfillState
	indexBuilder      *historyIndexBuilder
	lastDiskRoster    []string
	ticksSinceRoster  int
	lastIndexBackfill time.Time
	lastPrune         time.Time
}

func newRAMHistory(dir string) *ramHistory {
	if dir == "" {
		dir = ramHistoryDirDefault
	}
	r := &ramHistory{dir: dir,
		now:          func() time.Time { return time.Now().UTC() },
		indexBuilder: globalIndexBuilder}
	r.indexState.builder = globalIndexBuilder
	return r
}

// builder returns the shared async index builder, aligning
// the backfill state's builder with it.
func (r *ramHistory) builder() *historyIndexBuilder {
	b := r.indexBuilder
	if b == nil {
		b = globalIndexBuilder
	}
	r.indexState.builder = b
	return b
}

func (r *ramHistory) segmentPath(t time.Time) string {
	// Same naming as extended-history segments so one PHP
	// query path serves both sources.
	return filepath.Join(r.dir, fmt.Sprintf("segment-%s.%03d.jsonl",
		t.UTC().Format(segmentTimeLayout), t.Nanosecond()/1e6))
}

func (r *ramHistory) segments() []string {
	entries, err := os.ReadDir(r.dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "segment-") &&
			strings.HasSuffix(e.Name(), ".jsonl") {
			out = append(out, filepath.Join(r.dir, e.Name()))
		}
	}
	sort.Strings(out)
	return out
}

// segmentInfos lists RAM segments with sidecar sizes, in
// segment order (newest last = active tail).
func (r *ramHistory) segmentInfos() []segmentInfo {
	entries, err := os.ReadDir(r.dir)
	if err != nil {
		return nil
	}
	indexSizes := make(map[string]int64)
	backupSizes := make(map[string]int64)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".jsonl"+historyIndexSuffix) {
			if info, err := e.Info(); err == nil &&
				info.Mode().IsRegular() {
				indexSizes[strings.TrimSuffix(e.Name(),
					historyIndexSuffix)] = info.Size()
			}
		}
		if strings.HasSuffix(e.Name(),
			".jsonl"+sparseBackupSuffix) {
			if info, err := e.Info(); err == nil &&
				info.Mode().IsRegular() {
				backupSizes[strings.TrimSuffix(e.Name(),
					sparseBackupSuffix)] = info.Size()
			}
		}
	}
	var segs []segmentInfo
	for _, e := range entries {
		oldest, ok := parseSegmentName(e.Name())
		if !ok || e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		seg := segmentInfo{name: e.Name(), size: info.Size(),
			oldest: oldest, newest: info.ModTime()}
		if idxSize, ok := indexSizes[e.Name()]; ok {
			seg.indexSize = idxSize
			seg.hasIndex = true
		}
		seg.backupSize = backupSizes[e.Name()]
		segs = append(segs, seg)
	}
	sort.Slice(segs, func(i, j int) bool {
		return segs[i].name < segs[j].name
	})
	return segs
}

// tick appends one capture record and prunes by age/bytes.
// Errors are swallowed by the caller: RAM history must never
// take down collection.
func (r *ramHistory) tick(snap Snapshot) (RAMHistoryStats, error) {
	rec := makeRetainedRecord(snap, snap.CaptureFilenames)
	line, err := json.Marshal(rec)
	if err != nil {
		return r.stats(), err
	}
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return r.stats(), err
	}
	segs := r.segments()
	target := ""
	var sealed *segmentInfo
	if len(segs) > 0 {
		if info, err := os.Stat(segs[len(segs)-1]); err == nil &&
			info.Size()+int64(len(line))+1 <= ramHistorySegmentMax {
			target = segs[len(segs)-1]
			// Appending invalidates any sidecar beside the
			// active tail and any queued/running build for
			// it (sealed segments only are indexed).
			removeHistoryIndexWithBuilder(r.dir,
				filepath.Base(target), r.builder())
			r.indexState.deleteDone(filepath.Base(target))
		}
	}
	if target == "" {
		target = r.segmentPath(snap.Time)
		if len(segs) > 0 &&
			filepath.Base(segs[len(segs)-1]) != filepath.Base(target) {
			infos := r.segmentInfos()
			if len(infos) > 0 {
				last := infos[len(infos)-1]
				sealed = &last
			}
		}
	}
	// Sparse-record roster: first record of a new segment,
	// roster change, and periodic refresh carry disk_roster.
	roster := diskRosterOf(snap.Disks)
	r.ticksSinceRoster++
	newSegment := len(segs) == 0 ||
		filepath.Base(segs[len(segs)-1]) != filepath.Base(target)
	if len(roster) > 0 && (newSegment ||
		!sameRoster(roster, r.lastDiskRoster) ||
		r.ticksSinceRoster >= retainedRosterEveryTicks) {
		rec.DiskRoster = roster
		if remarshaled, merr := json.Marshal(rec); merr == nil {
			line = remarshaled
		}
	}
	f, err := os.OpenFile(target,
		os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return r.stats(), err
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		f.Close()
		return r.stats(), err
	}
	if err := f.Close(); err != nil {
		return r.stats(), err
	}
	if len(rec.DiskRoster) > 0 {
		r.lastDiskRoster = rec.DiskRoster
		r.ticksSinceRoster = 0
	}
	if sealed != nil {
		// Rotation sealed the previous segment: enqueue its
		// sidecar build (priority) on the paced async
		// builder, fail-soft (scan fallback). The tick
		// never builds or sleeps for indexing.
		r.builder()
		r.indexState.enqueueBuild(r.dir, *sealed, true)
		r.lastIndexBackfill = r.now()
	} else if now := r.now(); r.lastIndexBackfill.IsZero() ||
		now.Sub(r.lastIndexBackfill) >= retainedFlushInterval {
		// Bounded backfill of pre-existing sealed segments:
		// orphan sweep plus one enqueue per flush interval.
		r.lastIndexBackfill = now
		infos := r.segmentInfos()
		sweepOrphanIndexesWithBuilder(r.dir, infos,
			historyIndexSweepLimit, r.builder())
		r.indexState.backfillOne(r.dir, infos)
	}
	if r.lastPrune.IsZero() ||
		r.now().Sub(r.lastPrune) >= retainedFlushInterval {
		r.lastPrune = r.now()
		r.prune()
	}
	return r.stats(), nil
}

func (r *ramHistory) prune() {
	cutoff := r.now().Add(-ramHistoryMaxAge)
	segs := r.segmentInfos()
	// Byte bound includes sidecar index bytes.
	total := segmentsBytes(segs)
	for i, seg := range segs {
		if len(segs)-i <= 1 {
			break // always keep the active segment
		}
		tooOld := seg.oldest.Before(cutoff)
		if tooOld || total > ramHistoryMaxBytes {
			if removeSegmentPairWithBuilder(r.dir, seg.name,
				r.builder()) == nil {
				total -= seg.size + seg.indexSize + seg.backupSize
				r.indexState.deleteDone(seg.name)
			}
		}
	}
}

func (r *ramHistory) purge() error {
	// Cancel in-flight index builds before deleting
	// anything, so none can recreate a sidecar afterwards.
	r.builder().invalidateAll()
	r.indexState.reset()
	var firstErr error
	// Sidecars (incl. orphans) carry the same filename
	// sensitivity as segments and go with them.
	if err := deleteAllHistoryIndexesWithBuilder(r.dir,
		r.builder()); err != nil {
		firstErr = err
	}
	for _, seg := range r.segments() {
		if err := removeSegmentPairWithBuilder(r.dir,
			filepath.Base(seg), r.builder()); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (r *ramHistory) stats() RAMHistoryStats {
	st := RAMHistoryStats{Path: r.dir}
	infos := r.segmentInfos()
	st.Segments = len(infos)
	st.IndexBytes, st.IndexedSegments, _ = indexStats(infos)
	st.IndexProgress = computeIndexProgress(r.dir, infos,
		&r.indexState, r.builder())
	st.Bytes = segmentsBytes(infos)
	for _, seg := range infos {
		if st.Oldest.IsZero() || seg.oldest.Before(st.Oldest) {
			st.Oldest = seg.oldest.UTC()
		}
		if seg.newest.After(st.Newest) {
			st.Newest = seg.newest.UTC()
		}
	}
	return st
}
