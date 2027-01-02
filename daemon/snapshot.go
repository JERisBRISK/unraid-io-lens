package main

import (
	"encoding/json"
	"fmt"
	"hash/maphash"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Snapshot is the JSON state the plugin pages consume. Written
// atomically to a RAM filesystem path by serve mode; the web UI polls
// it. Numbers carry their provenance: disk rates and process byte
// rates are measured, file rows are attributed by fanotify/smbstatus
// join, event counts are coalesced activity ranking, not operations.
type Snapshot struct {
	// Time is the capture-window end, UTC RFC3339Nano.
	// WindowStart/WindowEnd bound the coalesced window;
	// BootEpoch+Sequence form the sortable CorrelationID
	// shared by this snapshot, its RAM history point, and
	// the extended-history record for the same tick.
	Time          time.Time `json:"time"`
	WindowSec     float64   `json:"window_sec"`
	WindowStart   time.Time `json:"window_start"`
	WindowEnd     time.Time `json:"window_end"`
	BootEpoch     time.Time `json:"boot_epoch"`
	Sequence      uint64    `json:"sequence"`
	CorrelationID string    `json:"correlation_id"`
	// Filename policy in force for this snapshot. Both are
	// always present (false is meaningful): capture governs
	// live detail, retained governs extended history. The
	// invalid capture-off/retain-on combination is normalized
	// to retain off before a snapshot is built.
	CaptureFilenames  bool          `json:"capture_filenames"`
	RetainedFilenames bool          `json:"retained_filenames"`
	Disks             []DiskRate    `json:"disks"`                 // disks.ini-named only (tile/strip)
	OtherDisks        []DiskRate    `json:"other_disks,omitempty"` // diagnostics only
	Processes         []ProcRate    `json:"processes"`
	Reads             []*JoinedRow  `json:"reads"`
	Writes            []*JoinedRow  `json:"writes"`
	SMBOpen           []SMBOpenFile `json:"smb_open,omitempty"`
	// Metadata is the retained recent rename/create/delete list
	// (newest first, capped); counts are this window's totals.
	Metadata       []MetadataEvent `json:"metadata,omitempty"`
	MetadataCounts map[string]int  `json:"metadata_counts,omitempty"`
	// MetadataDropped is new metadata events refused at the
	// retained delta-queue cap this tick (diagnostics).
	MetadataDropped int      `json:"metadata_dropped,omitempty"`
	MetadataMounts  []string `json:"metadata_mounts,omitempty"`
	// Mover is present only while Unraid Mover runs: files named
	// from shfs open fds, or a gap rate when unnamed (mover.go).
	Mover *MoverState `json:"mover,omitempty"`
	// ArrayOperation is Unraid's parity check/sync, data
	// rebuild/clear, or read check while one is running or
	// paused (arrayop.go). It attributes raw-sector array load
	// that fanotify cannot name as files.
	ArrayOperation     *ArrayOperation `json:"array_operation,omitempty"`
	Mounts             []MountStatus   `json:"mounts,omitempty"`
	SampledDropped     int             `json:"sampled_dropped,omitempty"`
	Overflow           []OverflowAgg   `json:"overflow,omitempty"`
	ProcessesTruncated int             `json:"processes_truncated,omitempty"`
	SMBTruncated       int             `json:"smb_truncated,omitempty"`
	Noise              int             `json:"system_noise"`
	Overflows          int             `json:"overflows"`
	DroppedPID0        int             `json:"dropped_pid0"`
	Events             map[string]int  `json:"events_by_mount"`
	History            []HistoryPoint  `json:"history,omitempty"`
	// Data is the accumulated-data readout for Settings
	// (2026.12.22u): sizes/counts of what the daemon retains.
	Data *DataStats `json:"data,omitempty"`
	// Retained is the opt-in cache-pool history readout
	// (feature/extended-history); present even when disabled so
	// the UI can show pool availability and the size estimate.
	Retained *RetainedStats `json:"retained,omitempty"`
	// RAMHistory is the tmpfs last-hour record ring behind
	// the Snapshots selection (ramhistory.go).
	RAMHistory *RAMHistoryStats `json:"ram_history,omitempty"`
	// Indexing is the combined RAM+extended sidecar-index
	// progress readout (sealed/indexed/remaining/refused/
	// queued/building/percent/records/ETA); per-store
	// detail rides in retained.index_progress and
	// ram_history.index_progress. See HistoryIndexProgress.
	Indexing *HistoryIndexProgress `json:"indexing,omitempty"`
	// Full ranked joined rows for retained history (not in state
	// JSON): Reads/Writes above are the live topN slice, retained
	// records carry every attributed row. Bounded by the
	// aggregator cap via retainedRowCap; truncation counts ride
	// in the retained record.
	allReads        []*JoinedRow
	allWrites       []*JoinedRow
	readsTruncated  int
	writesTruncated int
	// Full process/SMB lists for retained history (not in state
	// JSON): Processes/SMBOpen above remain live-capped at 200,
	// retained records carry up to retainedListCap each with
	// explicit truncation counts in the record.
	allProcesses       []ProcRate
	allSMBOpen         []SMBOpenFile
	processesTruncated int
	smbTruncated       int
	// Capture-off retained file aggregate computed from hashed
	// joined identities (not in state JSON), so retained
	// records need no redacted pseudo-path rows.
	fileAgg []retainedFileAgg
	// Next process baseline for the following window.
	nextBaseline *procBaseline
	captureSet   bool
	// Retained-only metadata deltas since previous serve tick.
	retainedMetadata  []MetadataEvent
	metadataDrained   bool
	metadataTruncated int
	metadataSeqFrom   uint64
	metadataSeqTo     uint64
}

// MountStatus is Diagnostics' watched/failed/degraded roster.
type MountStatus struct {
	Path     string `json:"path"`
	Device   string `json:"device,omitempty"`
	FSType   string `json:"fstype,omitempty"`
	Class    string `json:"class,omitempty"`
	Logical  string `json:"logical,omitempty"`
	Watch    string `json:"watch"`              // filesystem|mount|failed|skipped
	Metadata string `json:"metadata,omitempty"` // filesystem|mount|failed|n/a
	Degraded string `json:"degraded,omitempty"`
}

// DataStats describes accumulated daemon data. All of it lives in
// daemon RAM plus the RAM state.json rewritten each interval;
// retained history (opt-in) is reported separately in Retained. It
// clears on reboot, daemon restart, or Settings purge (SIGUSR1).
// StateBytes is the previous snapshot's marshaled size (the
// current one cannot know its own length before marshaling), so
// it lags one interval and is approximate. HistoryBytes is the
// marshaled history ring length, likewise approximate.
type DataStats struct {
	StateBytes     int       `json:"state_bytes,omitempty"`
	HistoryPoints  int       `json:"history_points"`
	HistorySpanSec float64   `json:"history_span_sec"`
	HistoryOldest  time.Time `json:"history_oldest,omitempty"`
	HistoryNewest  time.Time `json:"history_newest,omitempty"`
	HistoryBytes   int       `json:"history_bytes"`
	MetadataCount  int       `json:"metadata_count"`
	FidCacheCount  int       `json:"fid_cache_count"`
}

// computeDataStats builds the readout. Marshaling the history
// ring once per interval is the same work writeSnapshotAtomic
// already does for the full snapshot; the ring is bounded
// (1800 points), so this stays cheap relative to the interval.
func computeDataStats(history []HistoryPoint, meta *metadataStore,
	fidCacheCount, prevStateBytes int) *DataStats {
	ds := &DataStats{
		StateBytes:    prevStateBytes,
		HistoryPoints: len(history),
		FidCacheCount: fidCacheCount,
	}
	if meta != nil {
		ds.MetadataCount = len(meta.events)
	}
	if len(history) > 0 {
		ds.HistoryOldest = utcTime(history[0].Time)
		ds.HistoryNewest = utcTime(history[len(history)-1].Time)
		ds.HistorySpanSec = ds.HistoryNewest.Sub(ds.HistoryOldest).Seconds()
		if ds.HistorySpanSec < 0 {
			ds.HistorySpanSec = 0
		}
		if b, err := json.Marshal(history); err == nil {
			ds.HistoryBytes = len(b)
		}
	}
	return ds
}

// purgeAccumulated clears everything the daemon accumulates
// across windows: the history ring, retained metadata events,
// and every watcher's fid->path cache. Current-window aggregator
// state is untouched, so collection continues seamlessly.
// Called only from the main loop (SIGUSR1 channel); fid caches
// are additionally mutex-guarded because watcher goroutines
// read/write them while resolving parents.
func purgeAccumulated(history *[]HistoryPoint, meta *metadataStore,
	metaWatchers []*metaWatcher) {
	*history = nil
	if meta != nil {
		meta.purge()
	}
	for _, w := range metaWatchers {
		w.purgeCache()
	}
}

// HistoryPoint is one interval of per-disk rates for sparklines and
// the expanded disk graph. IOPS is additive (2026.12.22r): older UIs
// ignore it, newer UIs tolerate its absence from an older daemon.
type HistoryPoint struct {
	Time          time.Time             `json:"time"`
	WindowStart   time.Time             `json:"window_start,omitempty"`
	WindowEnd     time.Time             `json:"window_end,omitempty"`
	WindowSec     float64               `json:"window_sec,omitempty"`
	BootEpoch     time.Time             `json:"boot_epoch,omitempty"`
	Sequence      uint64                `json:"sequence,omitempty"`
	CorrelationID string                `json:"correlation_id,omitempty"`
	Disks         map[string][2]float64 `json:"disks,omitempty"` // active only: name -> [read MB/s, write MB/s]; absent roster disk = [0,0]
	IOPS          map[string][2]float64 `json:"iops,omitempty"`  // name -> [read IOPS, write IOPS]
	// Files is the bounded top-files-per-disk at this point (top 2
	// reads + top 2 writes per disk with attributed rows, plus any
	// named Mover copy) for the graph hover legend (2026.12.22t).
	// Only disks with rows appear. At 1800 points a typical active
	// point (2 disks x 4 files) adds ~0.8 KB, ~1.4 MB worst-typical
	// over the full ring; paths capped at 200 runes in history only.
	Files map[string][]HistoryFile `json:"files,omitempty"`
	// Diag is this window's diagnostics counters for the
	// Diagnostics sparklines (last 60m). Additive: older UIs
	// ignore it, newer UIs tolerate its absence (older daemon
	// or pre-upgrade points) as zeroes.
	Diag *HistoryDiag `json:"diag,omitempty"`
}

// HistoryDiag carries per-window diagnostics counts. Events is
// events_by_mount (bounded to historyDiagMaxMounts keys, largest
// first; the tail folds into "other"), Metadata is
// metadata_counts by type (bounded likewise). Counts are
// coalesced fanotify events per window, not operations.
type HistoryDiag struct {
	Overflows int            `json:"overflows,omitempty"`
	Dropped   int            `json:"dropped_pid0,omitempty"`
	Noise     int            `json:"system_noise,omitempty"`
	Events    map[string]int `json:"events,omitempty"`
	Metadata  map[string]int `json:"metadata,omitempty"`
}

const (
	historyDiagMaxMounts = 32
	historyDiagMaxTypes  = 16
)

// boundedCounts copies a count map, keeping the largest maxKeys
// entries and folding the rest into "other" so a pathological
// mount/type count cannot bloat every history point.
func boundedCounts(in map[string]int, maxKeys int) map[string]int {
	// Zero counters are absent (missing = 0).
	filtered := make(map[string]int, len(in))
	for k, v := range in {
		if v != 0 {
			filtered[k] = v
		}
	}
	in = filtered
	if len(in) == 0 {
		return nil
	}
	if len(in) <= maxKeys {
		out := make(map[string]int, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}
	keys := make([]string, 0, len(in))
	for k := range in {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if in[keys[i]] != in[keys[j]] {
			return in[keys[i]] > in[keys[j]]
		}
		return keys[i] < keys[j]
	})
	out := make(map[string]int, maxKeys)
	other := 0
	for i, k := range keys {
		if i < maxKeys-1 {
			out[k] = in[k]
		} else {
			other += in[k]
		}
	}
	if other > 0 {
		out["other"] += other
	}
	return out
}

// HistoryFile is one attributed file at a history point.
type HistoryFile struct {
	Rel     string  `json:"rel"`
	Source  string  `json:"source,omitempty"`
	Dir     string  `json:"dir"` // "read" | "write"
	Evs     float64 `json:"evs,omitempty"`
	RateMBs float64 `json:"rate_mbs,omitempty"` // Mover process-level only
	Share   string  `json:"share,omitempty"`
	// Aggregate marks a filename-redacted history label: Rel
	// is "[REDACTED]", Share/Source identity survives, Files
	// is the group's distinct-file count when known.
	Aggregate bool `json:"aggregate,omitempty"`
	Files     int  `json:"files,omitempty"`
}

func buildSnapshot(agg *aggregator, meta *metadataStore, prevStats map[string]DiskStat,
	prevProc map[int32]ProcIO, elapsed float64, topN, overflows int,
	deviceName map[string]string) Snapshot {
	baseline := newProcBaseline(aggregatorSeed(agg))
	baseline.byPID = prevProc
	return buildSnapshotWithBaseline(agg, meta, prevStats, baseline,
		elapsed, topN, overflows, deviceName, nil)
}

func aggregatorSeed(agg *aggregator) (seed maphash.Seed) {
	if agg != nil {
		return agg.seed
	}
	return seed
}

// buildSnapshotWithBaseline is buildSnapshot with an explicit
// process baseline and scanner (scanner is a test hook; nil
// uses /proc). Capture-off snapshots carry filename-redacted
// aggregate rows in the same table shapes: JoinedRows grouped
// by disk+direction+share+source, metadata by
// disk/type/source/pid, SMB by client/user/share/pid/access,
// processes per pid, Mover by share/from/to, overflow by
// disk/process/pid with Dir "[REDACTED]". No actual file path,
// filename, or directory is stored in the snapshot or its
// retained-history internals.
func buildSnapshotWithBaseline(agg *aggregator, meta *metadataStore,
	prevStats map[string]DiskStat, baseline *procBaseline,
	elapsed float64, topN, overflows int,
	deviceName map[string]string, scanner procScanner) Snapshot {

	capture := agg == nil || agg.captureFilenames
	identity := nextCaptureIdentity()
	now := time.Now().UTC()
	windowStart, windowEnd := windowBounds(now, elapsed)
	snap := Snapshot{
		Time: now, WindowSec: elapsed, Overflows: overflows,
		WindowStart: windowStart, WindowEnd: windowEnd,
		BootEpoch: identity.BootEpoch, Sequence: identity.Sequence,
		CorrelationID:    identity.CorrelationID,
		CaptureFilenames: capture, captureSet: true,
		DroppedPID0: agg.droppedPID0, Events: agg.eventsByMount,
		SampledDropped: agg.droppedSampled,
		Overflow:       agg.overflowSnapshot(),
	}
	if meta != nil {
		// Drain first: drained deltas and the live events they
		// came from are stamped with this window's correlation
		// ID, and the live copies below must carry it.
		snap.retainedMetadata, snap.metadataTruncated,
			snap.metadataSeqFrom, snap.metadataSeqTo =
			meta.drainPending(snap.CorrelationID)
		snap.Metadata = meta.snapshotEvents()
		snap.metadataDrained = true
		snap.MetadataDropped = snap.metadataTruncated
		if len(meta.windowCounts) > 0 {
			snap.MetadataCounts = meta.windowCounts
		}
		snap.MetadataMounts = append([]string(nil), meta.mounts...)
		sort.Slice(snap.MetadataMounts, func(i, j int) bool {
			return naturalLess(snap.MetadataMounts[i], snap.MetadataMounts[j])
		})
		snap.Overflows += meta.overflows
	}
	if cur, err := parseDiskstats("/proc/diskstats"); err == nil {
		snap.Disks, snap.OtherDisks = splitNamedRates(
			diskRates(prevStats, cur, elapsed), deviceName)
	}
	if capture {
		var prevProc map[int32]ProcIO
		if baseline != nil {
			prevProc = baseline.byPID
		}
		for pid := range agg.pids {
			cur, err := readProcIO(pid)
			if err != nil {
				continue
			}
			if prev, ok := prevProc[pid]; ok {
				snap.Processes = append(snap.Processes, procRate(prev, cur, elapsed))
			}
		}
	} else if scanner != nil {
		current := scanner(agg.processComms)
		snap.Processes = aggregateProcRates(baseline, current, elapsed)
		next := newProcBaseline(baselineSeed(baseline, agg))
		for _, obs := range current {
			io := obs.io
			io.PID = obs.pid
			io.Comm = obs.comm
			next.byPID[obs.pid] = io
		}
		snap.nextBaseline = next
	} else {
		var prevProc map[int32]ProcIO
		if baseline != nil {
			prevProc = baseline.byPID
		}
		for pid := range agg.pids {
			cur, err := readProcIO(pid)
			if err != nil {
				continue
			}
			if prev, ok := prevProc[pid]; ok {
				rate := procRate(prev, cur, elapsed)
				rate.Aggregate = true
				rate.Count = 1
				snap.Processes = append(snap.Processes, rate)
			}
		}
	}
	sortProcRates(snap.Processes)
	snap.allProcesses, snap.processesTruncated =
		capRetainedList(snap.Processes)
	if len(snap.Processes) > liveListCap {
		snap.ProcessesTruncated = len(snap.Processes) - liveListCap
		snap.Processes = snap.Processes[:liveListCap]
	}
	var rankedReads, rankedWrites []*JoinedRow
	if capture {
		rows, noise := joinFiles(agg, cachedSourceLabel)
		snap.Noise = noise
		if st, ok := smbCached.get(); ok {
			snap.SMBOpen = st.Open
			snap.allSMBOpen, snap.smbTruncated =
				capRetainedList(snap.SMBOpen)
			if len(snap.SMBOpen) > liveListCap {
				snap.SMBTruncated = len(snap.SMBOpen) - liveListCap
				snap.SMBOpen = snap.SMBOpen[:liveListCap]
			}
			enrichWithSMB(rows, st)
		}
		rankedReads = rankedRows(rows, func(r *JoinedRow) int { return r.Reads })
		rankedWrites = rankedRows(rows, func(r *JoinedRow) int { return r.Writes })
	} else {
		snap.Noise = agg.noise
		var smbStatus SMBStatus
		if open, st, ok := smbCached.getAggregate(); ok {
			smbStatus = st
			snap.SMBOpen = open
			snap.allSMBOpen, snap.smbTruncated =
				capRetainedList(snap.SMBOpen)
			if len(snap.SMBOpen) > liveListCap {
				snap.SMBTruncated = len(snap.SMBOpen) - liveListCap
				snap.SMBOpen = snap.SMBOpen[:liveListCap]
			}
		}
		rankedReads, rankedWrites = agg.aggregateRowsWithSMB(smbStatus)
		snap.fileAgg = agg.aggregateFileAggWithSMB(smbStatus)
	}
	if mover := detectMoverCapture(capture); mover != nil {
		applyMoverRate(mover, shfsBlockWrite(snap.allProcesses))
		snap.Mover = mover
	}
	snap.ArrayOperation = readArrayOperation()
	snap.allReads, snap.readsTruncated = capRetainedRows(rankedReads)
	snap.allWrites, snap.writesTruncated = capRetainedRows(rankedWrites)
	if len(rankedReads) > topN {
		snap.Reads = rankedReads[:topN]
	} else {
		snap.Reads = rankedReads
	}
	if len(rankedWrites) > topN {
		snap.Writes = rankedWrites[:topN]
	} else {
		snap.Writes = rankedWrites
	}
	for _, rows := range [][]*JoinedRow{snap.allReads, snap.allWrites} {
		for _, r := range rows {
			if r != nil {
				r.LastSeen = utcTime(r.LastSeen)
			}
		}
	}
	return snap
}

func baselineSeed(baseline *procBaseline, agg *aggregator) maphash.Seed {
	if baseline != nil {
		return baseline.seed
	}
	return aggregatorSeed(agg)
}

// validateStatePath confines serve-mode state writes to RAM
// locations owned by this plugin (or /tmp for manual test runs).
// The daemon runs as root; a stray -state argument must never be
// able to overwrite a file on the array, flash, or elsewhere.
func validateStatePath(path string) error {
	clean := filepath.Clean(path)
	for _, prefix := range []string{
		"/var/local/emhttp/plugins/io.lens/",
		"/tmp/",
	} {
		if strings.HasPrefix(clean, prefix) && clean != strings.TrimSuffix(prefix, "/") {
			return nil
		}
	}
	return fmt.Errorf("state path %q refused: must be under "+
		"/var/local/emhttp/plugins/io.lens/ or /tmp/ (RAM only)", path)
}

// writeSnapshotAtomic writes JSON via temp file + rename so readers
// never see a partial state. Returns the marshaled size so the
// next snapshot's data readout can report state.json bytes.
func writeSnapshotAtomic(path string, snap Snapshot) (int, error) {
	data, err := json.Marshal(snap)
	if err != nil {
		return 0, err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return 0, err
	}
	tmp, err := os.CreateTemp(dir, ".state-*.json")
	if err != nil {
		return 0, err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return 0, err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return 0, err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return 0, err
	}
	return len(data), nil
}

func historyPoint(snap Snapshot) HistoryPoint {
	hp := HistoryPoint{Time: utcTime(snap.Time),
		WindowStart:   utcTime(snap.WindowStart),
		WindowEnd:     utcTime(snap.WindowEnd),
		WindowSec:     snap.WindowSec,
		BootEpoch:     utcTime(snap.BootEpoch),
		Sequence:      snap.Sequence,
		CorrelationID: snap.CorrelationID,
		Disks:         make(map[string][2]float64),
		IOPS:          make(map[string][2]float64)}
	// Sparse series: only active disks appear. Absent
	// roster disk = [0,0] that tick; the roster is the live
	// snapshot disk list (graph legend) unioned with devices
	// seen in the displayed range. Bucket averages divide by
	// total record window in the bucket, not rows present.
	for _, d := range snap.Disks {
		if d.ReadMBs != 0 || d.WriteMBs != 0 {
			hp.Disks[d.Device] = [2]float64{d.ReadMBs, d.WriteMBs}
		}
		if d.ReadIOPS != 0 || d.WriteIOPS != 0 {
			hp.IOPS[d.Device] = [2]float64{d.ReadIOPS, d.WriteIOPS}
		}
	}
	if len(hp.Disks) == 0 {
		hp.Disks = nil
	}
	if len(hp.IOPS) == 0 {
		hp.IOPS = nil
	}
	hp.Files = historyFiles(snap)
	diag := &HistoryDiag{
		Overflows: snap.Overflows,
		Dropped:   snap.DroppedPID0,
		Noise:     snap.Noise,
		Events:    boundedCounts(snap.Events, historyDiagMaxMounts),
		Metadata:  boundedCounts(snap.MetadataCounts, historyDiagMaxTypes),
	}
	if diag.Overflows != 0 || diag.Dropped != 0 ||
		diag.Noise != 0 || len(diag.Events) > 0 ||
		len(diag.Metadata) > 0 {
		hp.Diag = diag
	}
	return hp
}

func capRel(rel string) string {
	r := []rune(rel)
	if len(r) > 200 {
		return string(r[:199]) + "…"
	}
	return rel
}

// historyFiles picks top 2 read + top 2 write rows per disk (rows
// arrive ranked) plus named Mover copies on their from/to disks.
func historyFiles(snap Snapshot) map[string][]HistoryFile {
	win := snap.WindowSec
	if win <= 0 {
		win = 2
	}
	out := make(map[string][]HistoryFile)
	counts := make(map[string]int) // disk|dir -> kept
	add := func(rows []*JoinedRow, dir string) {
		for _, r := range rows {
			events := r.Reads
			if dir == "write" {
				events = r.Writes
			}
			for _, disk := range r.Disks {
				key := disk + "|" + dir
				if counts[key] >= 2 {
					continue
				}
				counts[key]++
				hf := HistoryFile{
					Rel: capRel(r.Rel), Dir: dir, Share: r.Share,
					Source: strings.Join(r.Sources, ", "),
					Evs:    float64(events) / win,
				}
				if r.Aggregate {
					hf.Rel = "[REDACTED]"
					hf.Aggregate = true
					hf.Files = r.Files
				}
				out[disk] = append(out[disk], hf)
			}
		}
	}
	add(snap.Reads, "read")
	add(snap.Writes, "write")
	if snap.Mover != nil {
		// A Mover write to a data disk also writes parity
		// (read-modify-write), so name the copy on parity too
		// (2026.12.22u): otherwise parity's graph legend is
		// empty during exactly the activity Mover causes.
		// Only parity disks present in this snapshot get the
		// entry. Note the tail after a copy finishes (writeback
		// / parity flush) still has no current file; the UI
		// legend explains that unattributed tail instead.
		var parity []string
		for _, d := range snap.Disks {
			if d.Device == "parity" || d.Device == "parity2" {
				parity = append(parity, d.Device)
			}
		}
		for _, f := range snap.Mover.Files {
			hf := HistoryFile{Rel: capRel(f.Rel), Share: f.Share,
				Source: "Mover (shfs copy)", RateMBs: f.RateMBs,
				Aggregate: f.Aggregate, Files: f.Count}
			if f.Aggregate {
				hf.Rel = "[REDACTED]"
			}
			if f.From != "" {
				r := hf
				r.Dir = "read"
				out[f.From] = append(out[f.From], r)
			}
			w := hf
			w.Dir = "write"
			out[f.To] = append(out[f.To], w)
			for _, pd := range parity {
				if pd == f.To {
					continue
				}
				pw := hf
				pw.Dir = "write"
				pw.Source = "Mover parity"
				out[pd] = append(out[pd], pw)
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// shfsBlockWrite is the measured shfs block-write rate (process
// level; can include non-Mover writes, labelled as such in the UI).
func shfsBlockWrite(procs []ProcRate) float64 {
	var rate float64
	for _, p := range procs {
		if p.Comm == "shfs" && p.BlockWriteMBs > rate {
			rate = p.BlockWriteMBs
		}
	}
	return rate
}

// historyPolicy: target 60 minutes at any interval. At 1s, append
// every 2nd tick (1800 points); at 10s, 360 points. Byte bound trims
// oldest points on many-disk systems where each point is wide.
func historyEvery(interval int) int {
	if interval < 2 {
		return 2
	}
	return 1
}
func historyCapPoints(interval int) int {
	step := interval * historyEvery(interval)
	n := 3600 / step
	if n > 1800 {
		n = 1800
	}
	if n < 60 {
		n = 60
	}
	return n
}

const historyMaxBytes = 4 << 20

func trimHistory(h []HistoryPoint, interval int) []HistoryPoint {
	if cap := historyCapPoints(interval); len(h) > cap {
		h = h[len(h)-cap:]
	}
	for len(h) > 60 {
		// Estimate: fixed + per-disk rates/iops + files. Avoid
		// marshaling the whole ring just to measure it.
		est := 0
		for _, p := range h {
			est += 120 + len(p.Disks)*90
			if p.Diag != nil {
				est += 60 + (len(p.Diag.Events)+len(p.Diag.Metadata))*40
			}
			for _, fs := range p.Files {
				est += len(fs) * 220
			}
		}
		if est <= historyMaxBytes {
			break
		}
		h = h[len(h)/10+1:]
	}
	return h
}
