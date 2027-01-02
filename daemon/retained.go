package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Retained history (feature/extended-history): opt-in, cache-pool
// only, append-only JSONL segments under a hidden top-level pool
// directory (/mnt/<pool>/.io-lens/history). Hidden + outside every
// share means Unraid Mover never carries it to array disks.
// Disabled is the default: no retained pool writes. The tiny
// aggregate would-be-size estimate still persists on flash (see
// estimatePath) so the UI can show what enabling would cost even
// after a restart, with no filenames or activity detail.

// retainedRowCap bounds retained reads/writes per direction per
// tick. It equals the aggregator cap: joined rows cannot exceed
// distinct aggregated (mount,path,pid) entries, so in practice
// every attributed row is retained and truncation is zero; the
// cap exists so a pathological window still has a hard bound,
// with any excess counted in the record, never silent.
const retainedRowCap = aggregatorCap

func capRetainedRows(rows []*JoinedRow) ([]*JoinedRow, int) {
	if len(rows) > retainedRowCap {
		return rows[:retainedRowCap], len(rows) - retainedRowCap
	}
	return rows, 0
}

// Live snapshot process/SMB lists cap at 200 rows; retained
// records carry the full lists up to this bound each, with any
// excess counted explicitly in the record.
const (
	liveListCap     = 200
	retainedListCap = 5000
)

func capRetainedList[T any](rows []T) ([]T, int) {
	if len(rows) > retainedListCap {
		return rows[:retainedListCap], len(rows) - retainedListCap
	}
	return rows, 0
}

const (
	retainedDirName    = ".io-lens"
	retainedSubdir     = "history"
	retainedEstimateFn = "estimate.json"
	// Canonical estimate location: flash, beside the config. It is
	// the second persistent file; aggregate hourly byte buckets
	// only, never filenames. Legacy pool estimate.json files are
	// read once for migration/merge and then left for purge.
	defaultEstimatePath = "/boot/config/plugins/io.lens/estimate.json"
	estimateMaxBytes    = 64 << 10
	estimateSaveEvery   = time.Hour
	retainedMinCap      = 50 << 20  // 50 MiB floor for the max total cap
	retainedFlushBytes  = 256 << 10 // RAM batch size threshold
	retainedBufferCap   = 4 << 20   // hard RAM batch bound on errors
)

const (
	retainedFlushInterval = 15 * time.Second
	retainedSyncInterval  = 60 * time.Second
)

type retainedConfig struct {
	Enabled    bool
	DepthHours int
	// MinPercent/MaxPercent are percent of pool per day of depth.
	// Total cap = percent/day * depth days; see caps().
	MinPercent float64
	MaxPercent float64
	// PressurePercent is the Pressure Point: percent of pool
	// total free space below which pressure yielding begins.
	// 0 disables pressure yielding (caps still apply).
	PressurePercent float64
	// CaptureFilenames governs live detail; Filenames is
	// retained_filenames for extended history. Zero value is
	// aggregates everywhere. Capture off forces Filenames
	// off in newRetainedManager (defensive normalization).
	CaptureFilenames bool
	Filenames        bool
	// Pool selects the retained-history pool by logical name:
	// "auto" (default) prefers cache, otherwise the named pool
	// must exist; a missing selected pool is unavailable, never
	// a silent fallback to another pool.
	Pool string
}

func validRetainedPool(v string) bool {
	if v == "" || v == "auto" {
		return true
	}
	if len(v) > 64 {
		return false
	}
	for _, r := range v {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' ||
			r >= '0' && r <= '9' || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

func (c retainedConfig) poolSelection() string {
	if c.Pool == "" {
		return "auto"
	}
	return c.Pool
}

func (c retainedConfig) validate() error {
	switch c.DepthHours {
	case 1, 2, 4, 8, 12, 24, 72, 168:
	default:
		return fmt.Errorf("retained depth must be 1,2,4,8,12,24,72 or 168 hours")
	}
	if c.MinPercent < 0 || c.MaxPercent < 0 || c.MinPercent > 0.1 || c.MaxPercent > 0.1 {
		return fmt.Errorf("retained percents per day must be 0..0.1")
	}
	if c.MinPercent > c.MaxPercent {
		return fmt.Errorf("retained min percent must not exceed max percent")
	}
	switch c.PressurePercent {
	case 0, 0.5, 1, 2, 5, 10:
	default:
		return fmt.Errorf("retained pressure percent must be 0,0.5,1,2,5 or 10")
	}
	if !validRetainedPool(c.Pool) {
		return fmt.Errorf("retained pool must be auto or [A-Za-z0-9_-]{1,64}")
	}
	return nil
}

// RetainedStats is the snapshot readout for Settings/UI.
type RetainedStats struct {
	Enabled   bool   `json:"enabled"`
	Available bool   `json:"available"` // selected pool exists
	Pool      string `json:"pool,omitempty"`
	// SelectedPool is the configured selection ("auto" or a
	// logical pool name); Pools lists every pool mount seen.
	SelectedPool string         `json:"selected_pool"`
	Pools        []RetainedPool `json:"pools,omitempty"`
	Path         string         `json:"path,omitempty"`
	Bytes        int64          `json:"bytes"`
	Segments     int            `json:"segments"`
	// IndexBytes/IndexSegments describe history sidecar
	// indexes beside sealed segments. Bytes includes them:
	// index bytes count toward caps/pressure like segments.
	IndexBytes      int64 `json:"index_bytes"`
	IndexedSegments int   `json:"indexed_segments"`
	// IndexProgress is the header-valid indexing progress
	// readout (sealed/indexed/remaining/refused/queued/
	// building/percent/records/ETA); see
	// HistoryIndexProgress. Zero when no pool is available.
	IndexProgress HistoryIndexProgress `json:"index_progress"`
	Oldest        time.Time            `json:"oldest,omitempty"`
	Newest        time.Time            `json:"newest,omitempty"`
	SpanSec       float64              `json:"span_sec"`
	DepthHours    int                  `json:"depth_hours"`
	// CaptureFilenames/Filenames expose the contextual
	// policy; Filenames is retained filenames, also spelled
	// RetainedFilenames for unambiguous UI consumption.
	CaptureFilenames  bool `json:"capture_filenames"`
	Filenames         bool `json:"filenames"`
	RetainedFilenames bool `json:"retained_filenames"`
	// StoredDetail describes the records actually present in
	// segments plus the RAM batch, not the daemon's current
	// filename policy: "none", "aggregate", "mixed", or
	// "full". Counts are records carrying filename detail
	// (full) versus records with no filename detail
	// (aggregate). The Aggregate button keys off these, so
	// older full records stay aggregatable after the policy
	// switches, and new full records are recognised even
	// before a restart applies a config change.
	StoredDetail             string `json:"stored_detail,omitempty"`
	StoredFullRecords        int64  `json:"stored_full_records"`
	StoredAggregateRecords   int64  `json:"stored_aggregate_records"`
	StoredDetailScanComplete bool   `json:"stored_detail_scan_complete"`
	// MinPercent/MaxPercent are percent of pool per day.
	MinPercent       float64 `json:"min_percent"`
	MaxPercent       float64 `json:"max_percent"`
	MinPercentPerDay float64 `json:"min_percent_per_day"`
	MaxPercentPerDay float64 `json:"max_percent_per_day"`
	DepthDays        float64 `json:"depth_days"`
	MinPerDayBytes   int64   `json:"min_per_day_bytes"`
	MaxPerDayBytes   int64   `json:"max_per_day_bytes"`
	MinCapBytes      int64   `json:"min_cap_bytes"` // total for depth
	MaxCapBytes      int64   `json:"max_cap_bytes"` // total for depth
	PoolTotal        int64   `json:"pool_total_bytes,omitempty"`
	PoolFree         int64   `json:"pool_free_bytes,omitempty"`
	PressurePercent  float64 `json:"pressure_percent"`
	Reserve          int64   `json:"reserve_bytes"`
	Pressure         bool    `json:"pressure"`
	Paused           bool    `json:"paused"`
	// Bytes is total retained bytes: on-disk segments plus the
	// RAM batch below. BufferedBytes is the not-yet-flushed part.
	BufferedBytes   int64     `json:"buffered_bytes"`
	BufferedRecords int       `json:"buffered_records"`
	DroppedRecords  int64     `json:"dropped_records,omitempty"`
	DroppedBytes    int64     `json:"dropped_bytes,omitempty"`
	LastFlush       time.Time `json:"last_flush,omitempty"`
	LastSync        time.Time `json:"last_sync,omitempty"`
	LastError       string    `json:"last_error,omitempty"`
	// Aggregate-in-place privacy switch: LastAggregate is set
	// when existing segments + RAM batch were rewritten to
	// aggregates; AggregateError blocks claiming the switch
	// finalized while original filename records remain.
	LastAggregate     time.Time `json:"last_aggregate,omitempty"`
	AggregateError    string    `json:"aggregate_error,omitempty"`
	AggregateAttempts int       `json:"aggregate_attempts,omitempty"`
	Estimate          Estimate  `json:"estimate"`
}

// RetainedPool is one pool mount offered in the picker.
type RetainedPool struct {
	Logical  string `json:"logical"`
	Path     string `json:"path"`
	Total    int64  `json:"total_bytes,omitempty"`
	Free     int64  `json:"free_bytes,omitempty"`
	Selected bool   `json:"selected,omitempty"`
}

// Estimate is the rolling 7-day would-be retained-size heuristic:
// hourly buckets of bytes that would have been written, tracked
// regardless of the toggle. Aggregate only, never filenames.
type Estimate struct {
	ObservedDays   float64 `json:"observed_days"`
	AvgBytesPerDay float64 `json:"avg_bytes_per_day"`
	MinDays        float64 `json:"min_days,omitempty"`
	MaxDays        float64 `json:"max_days,omitempty"`
}

type estimateState struct {
	Buckets map[int64]int64 `json:"buckets"` // unix hour -> bytes
	// BucketSeconds is the actual observed tick-window time
	// behind each hourly byte bucket, so pruning a bucket also
	// prunes its denominator. ObservedSec is their sum, kept
	// explicitly for readability and legacy migration.
	BucketSeconds map[int64]float64 `json:"bucket_seconds,omitempty"`
	ObservedSec   float64           `json:"observed_sec,omitempty"`
	FirstSeen     time.Time         `json:"first_seen,omitempty"`
	LastSeen      time.Time         `json:"last_seen,omitempty"`
}

const estimateWindowSec = 7 * 24 * 3600

// estimateMinObservedSec gates the estimated-days figures: a
// partial day extrapolates badly (overnight idle vs daytime
// transfers), so min/max days stay suppressed until a full
// 24 hours of usage has actually been observed.
const estimateMinObservedSec = 24 * 3600

// observedSeconds returns the actual summed tick-window time
// behind the retained buckets. Legacy files without it derive
// the span from first/last seen.
func (e *estimateState) observedSeconds() float64 {
	if e.ObservedSec > 0 {
		return math.Min(e.ObservedSec, estimateWindowSec)
	}
	var sum float64
	for _, sec := range e.BucketSeconds {
		sum += sec
	}
	if sum > 0 {
		return math.Min(sum, estimateWindowSec)
	}
	if !e.FirstSeen.IsZero() && e.LastSeen.After(e.FirstSeen) {
		return math.Min(e.LastSeen.Sub(e.FirstSeen).Seconds(),
			estimateWindowSec)
	}
	return 0
}

// normalizeEstimateState migrates a legacy estimate (hourly byte
// buckets + first/last seen only) to explicit observed seconds.
// The derived span is spread across the surviving buckets so
// later pruning subtracts a share of the denominator too.
func normalizeEstimateState(st estimateState) estimateState {
	st.FirstSeen = utcTime(st.FirstSeen)
	st.LastSeen = utcTime(st.LastSeen)
	if len(st.BucketSeconds) > 0 {
		var sum float64
		for _, sec := range st.BucketSeconds {
			sum += sec
		}
		st.ObservedSec = math.Min(sum, estimateWindowSec)
		return st
	}
	st.ObservedSec = st.observedSeconds()
	if st.ObservedSec > 0 && len(st.Buckets) > 0 {
		st.BucketSeconds = make(map[int64]float64, len(st.Buckets))
		share := st.ObservedSec / float64(len(st.Buckets))
		for h := range st.Buckets {
			st.BucketSeconds[h] = share
		}
	}
	return st
}

func (e *estimateState) observe(now time.Time, n int, windowSec float64) {
	now = utcTime(now)
	if e.Buckets == nil {
		e.Buckets = make(map[int64]int64)
	}
	if e.BucketSeconds == nil {
		*e = normalizeEstimateState(*e)
		if e.BucketSeconds == nil {
			e.BucketSeconds = make(map[int64]float64)
		}
	}
	if math.IsNaN(windowSec) || math.IsInf(windowSec, 0) || windowSec < 0 {
		windowSec = 0
	}
	windowSec = math.Min(windowSec, estimateWindowSec)
	// Prune expired buckets and their observed seconds first, so
	// a return after downtime does not keep a stale denominator.
	cutoff := now.Add(-7*24*time.Hour).Unix() / 3600
	for h := range e.Buckets {
		if h < cutoff {
			delete(e.Buckets, h)
			e.ObservedSec -= e.BucketSeconds[h]
			delete(e.BucketSeconds, h)
		}
	}
	if e.ObservedSec < 0 {
		e.ObservedSec = 0
	}
	hour := now.Unix() / 3600
	e.Buckets[hour] += int64(n)
	e.BucketSeconds[hour] += windowSec
	e.ObservedSec = math.Min(e.ObservedSec+windowSec,
		estimateWindowSec)
	if e.FirstSeen.IsZero() || now.Before(e.FirstSeen) {
		e.FirstSeen = now
	}
	if now.After(e.LastSeen) {
		e.LastSeen = now
	}
	if e.FirstSeen.Before(now.Add(-7 * 24 * time.Hour)) {
		e.FirstSeen = now.Add(-7 * 24 * time.Hour)
	}
}

func (e *estimateState) estimate(now time.Time, minCap, maxCap int64) Estimate {
	var total int64
	for _, n := range e.Buckets {
		total += n
	}
	observedSec := e.observedSeconds()
	if total == 0 || observedSec <= 0 {
		return Estimate{}
	}
	// Denominator is actual observed tick-window time, never a
	// floored wall-clock span: with a constant record size the
	// average (and days estimate) is stable from the first
	// minutes instead of counting down through the first hour.
	days := observedSec / 86400
	avg := float64(total) / days
	est := Estimate{ObservedDays: days, AvgBytesPerDay: avg}
	if avg > 0 && observedSec >= estimateMinObservedSec {
		est.MinDays = float64(minCap) / avg
		est.MaxDays = float64(maxCap) / avg
	}
	return est
}

// retainedRecord is one JSONL line: one serve tick. Reads/Writes
// carry every attributed joined row (retainedRowCap bound), not
// the live topN. With filenames off, file rows/SMB/metadata
// collapse to identity aggregates with no file paths/names or
// directories; share/source/client/user/pid identity survives.
type retainedRecord struct {
	Version int `json:"v"`
	// AggregateOnly marks filenames-off records so mixed
	// aggregate/full datasets label process/overflow rows too.
	AggregateOnly bool      `json:"aggregate_only,omitempty"`
	Time          time.Time `json:"time"`
	WindowSec     float64   `json:"window_sec"`
	WindowStart   time.Time `json:"window_start,omitempty"`
	WindowEnd     time.Time `json:"window_end,omitempty"`
	BootEpoch     time.Time `json:"boot_epoch,omitempty"`
	Sequence      uint64    `json:"sequence,omitempty"`
	CorrelationID string    `json:"correlation_id,omitempty"`
	// DiskRoster is the ordered named-disk roster, stored
	// only on segment-first/roster-change/periodic records
	// (see retained_compact.go). Sparse disks arrays omit
	// zero-rate roster disks; absent = zero that tick.
	DiskRoster []string        `json:"disk_roster,omitempty"`
	Disks      []DiskRate      `json:"disks,omitempty"`
	Reads      []*JoinedRow    `json:"reads,omitempty"`
	Writes     []*JoinedRow    `json:"writes,omitempty"`
	Processes  []ProcRate      `json:"processes,omitempty"`
	SMBOpen    []SMBOpenFile   `json:"smb_open,omitempty"`
	Metadata   []MetadataEvent `json:"metadata,omitempty"`
	Mover      *MoverState     `json:"mover,omitempty"`
	Noise      int             `json:"system_noise,omitempty"`
	Overflows  int             `json:"overflows,omitempty"`
	// Truncation accounting: rows beyond retainedRowCap per
	// direction, and distinct entries the aggregator refused at
	// its cap (sampled_dropped). Zero in normal operation.
	ReadsTruncated  int `json:"reads_truncated,omitempty"`
	WritesTruncated int `json:"writes_truncated,omitempty"`
	// Process/SMB rows beyond retainedListCap (5000) each.
	ProcessesTruncated int `json:"processes_truncated,omitempty"`
	SMBTruncated       int `json:"smb_truncated,omitempty"`
	// Metadata is per-tick new events only. Seq range covers every
	// accepted occurrence this tick, including coalesced deltas and
	// queue-cap drops counted in MetadataTruncated.
	MetadataTruncated int           `json:"metadata_truncated,omitempty"`
	MetadataSeqFrom   uint64        `json:"metadata_seq_from,omitempty"`
	MetadataSeqTo     uint64        `json:"metadata_seq_to,omitempty"`
	SampledDropped    int           `json:"sampled_dropped,omitempty"`
	Overflow          []OverflowAgg `json:"overflow,omitempty"`
	// Filenames-off aggregates.
	FileAgg []retainedFileAgg `json:"file_agg,omitempty"`
	SMBAgg  retainedSMBAggs   `json:"smb_agg,omitempty"`
	MetaAgg []retainedMetaAgg `json:"meta_agg,omitempty"`
	// fileAggComplete marks a capture-off snapshot whose
	// FileAgg was computed from hashed identities; aggregate
	// conversion must not re-derive it from redacted rows.
	fileAggComplete bool
}

type retainedFileAgg struct {
	Disk   string `json:"disk,omitempty"`
	Dir    string `json:"dir,omitempty"` // read|write
	Share  string `json:"share,omitempty"`
	Source string `json:"source,omitempty"`
	Files  int    `json:"files,omitempty"`
	Events int    `json:"events,omitempty"`
}

// retainedSMBAgg is the filenames-off SMB aggregate: open
// files collapsed by client/user/share/pid/access, count
// preserved, file path omitted entirely (presentation adds
// Rel "[REDACTED]").
type retainedSMBAgg struct {
	Client  string `json:"client,omitempty"`
	User    string `json:"user,omitempty"`
	Share   string `json:"share,omitempty"`
	PID     int    `json:"pid,omitempty"`
	Access  string `json:"access,omitempty"`
	Deleted bool   `json:"deleted,omitempty"`
	Count   int    `json:"count"`
}

// retainedSMBAggs accepts both the current identity-row array
// and the legacy access-count map ({"R":2}) written by older
// aggregate segments. Legacy rows have no identity to recover;
// they surface with access/count only.
type retainedSMBAggs []retainedSMBAgg

func (a *retainedSMBAggs) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		*a = nil
		return nil
	}
	var rows []retainedSMBAgg
	if err := json.Unmarshal(data, &rows); err == nil {
		*a = rows
		return nil
	}
	var counts map[string]int
	if err := json.Unmarshal(data, &counts); err != nil {
		return err
	}
	accesses := make([]string, 0, len(counts))
	for access := range counts {
		accesses = append(accesses, access)
	}
	sort.Strings(accesses)
	*a = nil
	for _, access := range accesses {
		*a = append(*a, retainedSMBAgg{Access: access, Count: counts[access]})
	}
	return nil
}

type retainedMetaAgg struct {
	Disk   string `json:"disk,omitempty"`
	Type   string `json:"type,omitempty"`
	Source string `json:"source,omitempty"`
	PID    int32  `json:"pid,omitempty"`
	Dir    bool   `json:"dir,omitempty"`
	Count  int    `json:"count,omitempty"`
	// Event receipt range + occurrence sequence range for
	// the grouped events; CaptureCorrelationID is the
	// window that drained them. Legacy aggregates lack
	// these and fall back to the record capture window.
	EventTimeFirst       time.Time `json:"event_time_first,omitempty"`
	EventTimeLast        time.Time `json:"event_time_last,omitempty"`
	EventSequence        uint64    `json:"event_sequence,omitempty"`
	EventSequenceLast    uint64    `json:"event_sequence_last,omitempty"`
	CaptureCorrelationID string    `json:"capture_correlation_id,omitempty"`
}

// normalizeRetainedRecordTimes migrates legacy records
// (local-offset timestamps) to UTC on rewrite, and stamps
// window bounds for records that predate them.
func normalizeRetainedRecordTimes(rec *retainedRecord) {
	rec.Time = utcTime(rec.Time)
	if rec.WindowEnd.IsZero() {
		rec.WindowStart, rec.WindowEnd = windowBounds(rec.Time, rec.WindowSec)
	} else {
		rec.WindowStart = utcTime(rec.WindowStart)
		rec.WindowEnd = utcTime(rec.WindowEnd)
	}
	rec.BootEpoch = utcTime(rec.BootEpoch)
	for _, rows := range [][]*JoinedRow{rec.Reads, rec.Writes} {
		for _, r := range rows {
			if r != nil {
				r.LastSeen = utcTime(r.LastSeen)
			}
		}
	}
	for i := range rec.Metadata {
		rec.Metadata[i].Time = utcTime(rec.Metadata[i].Time)
		rec.Metadata[i].EventTimeFirst =
			utcTime(rec.Metadata[i].EventTimeFirst)
		if rec.Metadata[i].CaptureCorrelationID == "" {
			rec.Metadata[i].CaptureCorrelationID = rec.CorrelationID
		}
	}
	for i := range rec.MetaAgg {
		rec.MetaAgg[i].EventTimeFirst =
			utcTime(rec.MetaAgg[i].EventTimeFirst)
		rec.MetaAgg[i].EventTimeLast =
			utcTime(rec.MetaAgg[i].EventTimeLast)
		if rec.MetaAgg[i].CaptureCorrelationID == "" {
			rec.MetaAgg[i].CaptureCorrelationID = rec.CorrelationID
		}
	}
}

func makeRetainedRecord(snap Snapshot, filenames bool) retainedRecord {
	// Capture-off snapshots are aggregate-only even if a
	// caller passes filenames=true: the invalid policy state
	// must never materialize redacted pseudo-path rows (or
	// any filename detail) in retained records/exports.
	if snap.captureSet && !snap.CaptureFilenames {
		filenames = false
	}
	// Every attributed joined row for the window, not the live
	// snapshot's topN slice. Fall back to the snapshot lists when
	// full rows are absent (tests, older construction paths).
	reads, writes := snap.allReads, snap.allWrites
	if reads == nil {
		reads = snap.Reads
	}
	if writes == nil {
		writes = snap.Writes
	}
	processes := snap.allProcesses
	if processes == nil {
		processes = snap.Processes
	}
	var procTrunc int
	processes, procTrunc = capRetainedList(processes)
	smbOpen := snap.allSMBOpen
	if smbOpen == nil {
		smbOpen = snap.SMBOpen
	}
	var smbTrunc int
	smbOpen, smbTrunc = capRetainedList(smbOpen)
	windowStart, windowEnd := snap.WindowStart, snap.WindowEnd
	if windowEnd.IsZero() {
		windowStart, windowEnd = windowBounds(snap.Time, snap.WindowSec)
	}
	rec := retainedRecord{Version: 1, Time: utcTime(snap.Time),
		WindowSec:   snap.WindowSec,
		WindowStart: utcTime(windowStart), WindowEnd: utcTime(windowEnd),
		BootEpoch: utcTime(snap.BootEpoch), Sequence: snap.Sequence,
		CorrelationID: snap.CorrelationID, Disks: snap.Disks,
		Noise: snap.Noise, Overflows: snap.Overflows,
		ReadsTruncated:     snap.readsTruncated,
		WritesTruncated:    snap.writesTruncated,
		ProcessesTruncated: snap.processesTruncated + procTrunc,
		SMBTruncated:       snap.smbTruncated + smbTrunc,
		MetadataTruncated:  snap.metadataTruncated,
		MetadataSeqFrom:    snap.metadataSeqFrom,
		MetadataSeqTo:      snap.metadataSeqTo,
		SampledDropped:     snap.SampledDropped,
		Overflow:           snap.Overflow}
	metadata := snap.retainedMetadata
	if !snap.metadataDrained {
		// Manually constructed snapshots (tests/older paths) have
		// no drained delta queue; fall back to their metadata list.
		metadata = snap.Metadata
	}
	rec.Reads, rec.Writes = reads, writes
	rec.Processes = processes
	rec.SMBOpen = smbOpen
	rec.Metadata = metadata
	rec.Mover = snap.Mover
	if snap.fileAgg != nil {
		rec.FileAgg = append([]retainedFileAgg(nil), snap.fileAgg...)
		rec.fileAggComplete = true
	}
	normalizeRetainedRecordTimes(&rec)
	if filenames {
		return compactSparseRetainedRecord(rec)
	}
	return aggregateRetainedRecord(rec)
}

// aggregateRetainedRecord rewrites one retained record to
// the filenames-off form, merging any aggregates already
// present. It is idempotent, so mixed aggregate/full segments
// and a retried privacy switch converge instead of
// double-counting. Timestamps, disks, counters, share/source
// identity, process pid/comm rates, metadata source/pid
// counts, SMB client/user/share/pid/access counts, Mover
// share/from/to groups, and overflow process/pid counts
// survive; file paths, filenames, and directories do not.
func aggregateRetainedRecord(rec retainedRecord) retainedRecord {
	normalizeRetainedRecordTimes(&rec)
	agg := make(map[string]*retainedFileAgg)
	addAgg := func(disk, dir, share, source string, files, events int) {
		key := disk + "\x00" + dir + "\x00" + share + "\x00" + source
		a := agg[key]
		if a == nil {
			a = &retainedFileAgg{Disk: disk, Dir: dir,
				Share: share, Source: source}
			agg[key] = a
		}
		a.Files += files
		a.Events += events
	}
	for _, a := range rec.FileAgg {
		addAgg(a.Disk, a.Dir, a.Share, a.Source, a.Files, a.Events)
	}
	addRows := func(rows []*JoinedRow, dir string) {
		for _, r := range rows {
			if r == nil {
				continue
			}
			events := r.Reads
			if dir == "write" {
				events = r.Writes
			}
			files := 1
			if r.Aggregate && r.Files > 0 {
				files = r.Files
			}
			share := r.Share
			if share == "[REDACTED]" {
				share = ""
			}
			source := strings.Join(r.Sources, ", ")
			disks := r.Disks
			if len(disks) == 0 {
				disks = []string{""}
			}
			for _, d := range disks {
				addAgg(d, dir, share, source, files, events)
			}
		}
	}
	if !rec.fileAggComplete {
		addRows(rec.Reads, "read")
		addRows(rec.Writes, "write")
	}
	rec.FileAgg = rec.FileAgg[:0]
	for _, a := range agg {
		rec.FileAgg = append(rec.FileAgg, *a)
	}
	sort.Slice(rec.FileAgg, func(i, j int) bool {
		if rec.FileAgg[i].Disk != rec.FileAgg[j].Disk {
			return naturalLess(rec.FileAgg[i].Disk, rec.FileAgg[j].Disk)
		}
		if rec.FileAgg[i].Dir != rec.FileAgg[j].Dir {
			return rec.FileAgg[i].Dir < rec.FileAgg[j].Dir
		}
		if rec.FileAgg[i].Share != rec.FileAgg[j].Share {
			return naturalLess(rec.FileAgg[i].Share, rec.FileAgg[j].Share)
		}
		return rec.FileAgg[i].Source < rec.FileAgg[j].Source
	})
	// Processes: per pid/comm identity survives. Older
	// aggregate rows (pid 0, summed count) merge by comm.
	type procKey struct {
		comm string
		pid  int32
	}
	byProc := make(map[procKey]*ProcRate)
	for _, p := range rec.Processes {
		comm := cleanComm(p.Comm)
		if comm == "" {
			comm = "unknown"
		}
		key := procKey{comm: comm, pid: p.PID}
		a := byProc[key]
		if a == nil {
			cp := ProcRate{PID: p.PID, Comm: comm, Aggregate: true}
			byProc[key] = &cp
			a = &cp
		}
		if p.Count > 0 {
			a.Count += p.Count
		} else {
			a.Count++
		}
		a.ReadMBs += p.ReadMBs
		a.WriteMBs += p.WriteMBs
		a.BlockReadMBs += p.BlockReadMBs
		a.BlockWriteMBs += p.BlockWriteMBs
	}
	rec.Processes = rec.Processes[:0]
	for _, a := range byProc {
		rec.Processes = append(rec.Processes, *a)
	}
	sortProcRates(rec.Processes)
	// SMB: identity rows, file path omitted.
	type smbKey struct {
		client, user, share, access string
		pid                         int
		deleted                     bool
	}
	smbAgg := make(map[smbKey]*retainedSMBAgg)
	addSMB := func(client, user, share string, pid int, access string, deleted bool, count int) {
		if count <= 0 {
			count = 1
		}
		// Older redacted rows cannot recover identity.
		if client == "[REDACTED]" {
			client = ""
		}
		if user == "[REDACTED]" {
			user = ""
		}
		if share == "[REDACTED]" {
			share = ""
		}
		key := smbKey{client, user, share, access, pid, deleted}
		a := smbAgg[key]
		if a == nil {
			a = &retainedSMBAgg{Client: client, User: user,
				Share: share, PID: pid, Access: access,
				Deleted: deleted}
			smbAgg[key] = a
		}
		a.Count += count
	}
	for _, a := range rec.SMBAgg {
		addSMB(a.Client, a.User, a.Share, a.PID, a.Access, a.Deleted, a.Count)
	}
	for _, f := range rec.SMBOpen {
		count := 1
		if f.Aggregate && f.Count > 0 {
			count = f.Count
		}
		addSMB(f.Client, f.User, f.Share, f.PID, f.Access, f.Deleted, count)
	}
	rec.SMBAgg = rec.SMBAgg[:0]
	for _, a := range smbAgg {
		rec.SMBAgg = append(rec.SMBAgg, *a)
	}
	sort.Slice(rec.SMBAgg, func(i, j int) bool {
		if rec.SMBAgg[i].Client != rec.SMBAgg[j].Client {
			return naturalLess(rec.SMBAgg[i].Client, rec.SMBAgg[j].Client)
		}
		if rec.SMBAgg[i].User != rec.SMBAgg[j].User {
			return naturalLess(rec.SMBAgg[i].User, rec.SMBAgg[j].User)
		}
		if rec.SMBAgg[i].Share != rec.SMBAgg[j].Share {
			return naturalLess(rec.SMBAgg[i].Share, rec.SMBAgg[j].Share)
		}
		if rec.SMBAgg[i].PID != rec.SMBAgg[j].PID {
			return rec.SMBAgg[i].PID < rec.SMBAgg[j].PID
		}
		if rec.SMBAgg[i].Access != rec.SMBAgg[j].Access {
			return rec.SMBAgg[i].Access < rec.SMBAgg[j].Access
		}
		return !rec.SMBAgg[i].Deleted && rec.SMBAgg[j].Deleted
	})
	metaAgg := make(map[string]*retainedMetaAgg)
	addMeta := func(disk, typ, source string, pid int32, dir bool, count int,
		eventFirst, eventLast time.Time, seqFirst, seqLast uint64,
		captureID string) {
		if count <= 0 {
			count = 1
		}
		source = cleanSourceLabel(source)
		key := disk + "\x00" + typ + "\x00" + source + "\x00" +
			itoa(int(pid)) + "\x00" + map[bool]string{true: "dir", false: "file"}[dir]
		a := metaAgg[key]
		if a == nil {
			a = &retainedMetaAgg{Disk: disk, Type: typ,
				Source: source, PID: pid, Dir: dir}
			metaAgg[key] = a
		}
		a.Count += count
		eventFirst, eventLast = utcTime(eventFirst), utcTime(eventLast)
		if !eventFirst.IsZero() &&
			(a.EventTimeFirst.IsZero() ||
				eventFirst.Before(a.EventTimeFirst)) {
			a.EventTimeFirst = eventFirst
		}
		if eventLast.After(a.EventTimeLast) {
			a.EventTimeLast = eventLast
		}
		if seqFirst > 0 &&
			(a.EventSequence == 0 || seqFirst < a.EventSequence) {
			a.EventSequence = seqFirst
		}
		if seqLast > a.EventSequenceLast {
			a.EventSequenceLast = seqLast
		}
		if captureID != "" {
			a.CaptureCorrelationID = captureID
		}
	}
	for _, a := range rec.MetaAgg {
		addMeta(a.Disk, a.Type, a.Source, a.PID, a.Dir, a.Count,
			a.EventTimeFirst, a.EventTimeLast,
			a.EventSequence, a.EventSequenceLast,
			a.CaptureCorrelationID)
	}
	for _, m := range rec.Metadata {
		pid := m.PID
		if pid == 0 {
			pid = m.pid
		}
		first := m.EventTimeFirst
		if first.IsZero() {
			first = m.Time
		}
		addMeta(m.Disk, m.Type, m.Source, pid, m.Dir, m.Count,
			first, m.Time, m.EventSequence, m.EventSequenceLast,
			m.CaptureCorrelationID)
	}
	rec.MetaAgg = rec.MetaAgg[:0]
	for _, a := range metaAgg {
		rec.MetaAgg = append(rec.MetaAgg, *a)
	}
	sort.Slice(rec.MetaAgg, func(i, j int) bool {
		if rec.MetaAgg[i].Disk != rec.MetaAgg[j].Disk {
			return naturalLess(rec.MetaAgg[i].Disk, rec.MetaAgg[j].Disk)
		}
		if rec.MetaAgg[i].Type != rec.MetaAgg[j].Type {
			return rec.MetaAgg[i].Type < rec.MetaAgg[j].Type
		}
		if rec.MetaAgg[i].Source != rec.MetaAgg[j].Source {
			return rec.MetaAgg[i].Source < rec.MetaAgg[j].Source
		}
		if rec.MetaAgg[i].PID != rec.MetaAgg[j].PID {
			return rec.MetaAgg[i].PID < rec.MetaAgg[j].PID
		}
		return !rec.MetaAgg[i].Dir && rec.MetaAgg[j].Dir
	})
	if rec.Mover != nil {
		// Share/from/to copy groups survive; file rel omitted.
		files := redactMoverFiles(rec.Mover.Files)
		for i := range files {
			files[i].Rel = ""
			if files[i].Share == "[REDACTED]" {
				files[i].Share = ""
			}
		}
		rec.Mover = &MoverState{Active: rec.Mover.Active,
			Files:   files,
			RateMBs: rec.Mover.RateMBs, GapMBs: rec.Mover.GapMBs,
			Aggregate: true}
	}
	if len(rec.Overflow) > 0 {
		merged := make(map[string]*OverflowAgg)
		for _, o := range rec.Overflow {
			proc := cleanSourceLabel(o.Process)
			key := o.Disk + "\x00" + proc + "\x00" + itoa(int(o.PID))
			m := merged[key]
			if m == nil {
				m = &OverflowAgg{Disk: o.Disk, Process: proc,
					PID: o.PID, Aggregate: true}
				merged[key] = m
			}
			m.Reads += o.Reads
			m.Writes += o.Writes
			m.Opens += o.Opens
			m.Events += o.Events
			m.Distinct += o.Distinct
			m.DistinctLowerBound = m.DistinctLowerBound || o.DistinctLowerBound
		}
		rec.Overflow = rec.Overflow[:0]
		for _, m := range merged {
			rec.Overflow = append(rec.Overflow, *m)
		}
		sort.Slice(rec.Overflow, func(i, j int) bool {
			if rec.Overflow[i].Events != rec.Overflow[j].Events {
				return rec.Overflow[i].Events > rec.Overflow[j].Events
			}
			if rec.Overflow[i].Disk != rec.Overflow[j].Disk {
				return naturalLess(rec.Overflow[i].Disk, rec.Overflow[j].Disk)
			}
			if rec.Overflow[i].Process != rec.Overflow[j].Process {
				return rec.Overflow[i].Process < rec.Overflow[j].Process
			}
			return rec.Overflow[i].PID < rec.Overflow[j].PID
		})
	}
	rec.Reads = nil
	rec.Writes = nil
	rec.SMBOpen = nil
	rec.Metadata = nil
	rec.AggregateOnly = true
	return compactSparseRetainedRecord(rec)
}

type segmentInfo struct {
	name       string
	size       int64
	oldest     time.Time // from filename
	newest     time.Time // mtime
	indexSize  int64     // sidecar bytes, when present
	hasIndex   bool
	backupSize int64 // pre-sparse migration backup bytes
}

type segmentDetailCacheEntry struct {
	size      int64
	mtime     time.Time
	offset    int64 // complete lines scanned
	full      int64
	aggregate int64
	eof       bool // scanned to EOF at size/mtime snapshot
}

// Startup fan guard: stored-detail classification is a
// background readout, never a reason to decode every retained
// segment on the first tick after install/restart. Each stats
// pass scans at most this many segment bytes; counts publish
// with StoredDetailScanComplete=false until the paced scan
// catches up. A tmpfs cache survives daemon restart/install
// (not reboot), so the common install path does no rescan.
const (
	storedDetailScanBudgetBytes = 256 << 10
	storedDetailCachePath       = "/var/local/emhttp/plugins/io.lens/detail-cache.json"
	storedDetailCacheMaxBytes   = 1 << 20
)

type storedDetailCacheFile struct {
	Dir     string                                `json:"dir"`
	Entries map[string]storedDetailCacheFileEntry `json:"entries"`
}
type storedDetailCacheFileEntry struct {
	Size      int64 `json:"size"`
	MtimeUnix int64 `json:"mtime_unix"`
	Offset    int64 `json:"offset"`
	Full      int64 `json:"full"`
	Aggregate int64 `json:"aggregate"`
	EOF       bool  `json:"eof"`
}

// retainedLineHasFullDetail reports whether one retained JSONL
// record carries any filename/path/directory detail. Identity
// (share/source/client/user/pid/access) is not filename detail.
// Aggregate-only records, legacy aggregate lists, redacted rows,
// and quiet records with no file fields are aggregate for
// stored-detail purposes: there is nothing for an aggregate
// rewrite to remove from them. A malformed complete line is
// treated as full so the UI never claims aggregates-only (and
// disables Aggregate) over data it could not classify.
func retainedLineHasFullDetail(line []byte) bool {
	line = bytes.TrimSpace(line)
	if len(line) == 0 {
		return false
	}
	var probe struct {
		AggregateOnly bool `json:"aggregate_only"`
		Reads         []struct {
			Rel string `json:"rel"`
		} `json:"reads"`
		Writes []struct {
			Rel string `json:"rel"`
		} `json:"writes"`
		SMBOpen []struct {
			Rel string `json:"rel"`
		} `json:"smb_open"`
		Metadata []struct {
			Old  string `json:"old"`
			New  string `json:"new"`
			Path string `json:"path"`
		} `json:"metadata"`
		Overflow []struct {
			Dir string `json:"dir"`
		} `json:"overflow"`
		Mover *struct {
			Files []struct {
				Rel string `json:"rel"`
			} `json:"files"`
		} `json:"mover"`
	}
	if err := json.Unmarshal(line, &probe); err != nil {
		return true
	}
	if probe.AggregateOnly {
		return false
	}
	full := func(v string) bool {
		return v != "" && v != "[REDACTED]"
	}
	for _, r := range probe.Reads {
		if full(r.Rel) {
			return true
		}
	}
	for _, r := range probe.Writes {
		if full(r.Rel) {
			return true
		}
	}
	for _, r := range probe.SMBOpen {
		if full(r.Rel) {
			return true
		}
	}
	for _, r := range probe.Metadata {
		if full(r.Old) || full(r.New) || full(r.Path) {
			return true
		}
	}
	for _, r := range probe.Overflow {
		if full(r.Dir) {
			return true
		}
	}
	if probe.Mover != nil {
		for _, f := range probe.Mover.Files {
			if full(f.Rel) {
				return true
			}
		}
	}
	return false
}

// loadStoredDetailCache loads the tmpfs detail cache once.
// Entries validate against segment size/mtime before use, so a
// stale cache can only save work, never invent counts.
func (m *retainedManager) loadStoredDetailCache(dir string) {
	if m.detailCacheLoaded {
		return
	}
	m.detailCacheLoaded = true
	if m.detailCache == nil {
		m.detailCache = make(map[string]segmentDetailCacheEntry)
	}
	path := m.detailCachePath
	if path == "" {
		if m.rootOverride != "" {
			return
		}
		path = storedDetailCachePath
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() ||
		info.Size() > storedDetailCacheMaxBytes {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var file storedDetailCacheFile
	if json.Unmarshal(data, &file) != nil || file.Dir != dir {
		return
	}
	for name, e := range file.Entries {
		if _, ok := parseSegmentName(name); !ok ||
			e.Size < 0 || e.Offset < 0 || e.Offset > e.Size ||
			e.Full < 0 || e.Aggregate < 0 {
			continue
		}
		m.detailCache[name] = segmentDetailCacheEntry{
			size: e.Size, mtime: time.Unix(e.MtimeUnix, 0).UTC(),
			offset: e.Offset, full: e.Full,
			aggregate: e.Aggregate, eof: e.EOF}
	}
}

func (m *retainedManager) saveStoredDetailCache(dir string, now time.Time) {
	if !m.detailCacheDirty ||
		(!m.lastDetailCacheSave.IsZero() &&
			now.Sub(m.lastDetailCacheSave) < time.Minute) {
		return
	}
	path := m.detailCachePath
	if path == "" {
		if m.rootOverride != "" {
			return
		}
		path = storedDetailCachePath
	}
	file := storedDetailCacheFile{Dir: dir,
		Entries: make(map[string]storedDetailCacheFileEntry,
			len(m.detailCache))}
	for name, e := range m.detailCache {
		file.Entries[name] = storedDetailCacheFileEntry{
			Size: e.size, MtimeUnix: e.mtime.Unix(),
			Offset: e.offset, Full: e.full,
			Aggregate: e.aggregate, EOF: e.eof}
	}
	data, err := json.Marshal(file)
	if err != nil || len(data) > storedDetailCacheMaxBytes {
		return
	}
	if os.MkdirAll(filepath.Dir(path), 0o700) != nil {
		return
	}
	tmp := path + ".tmp"
	if os.WriteFile(tmp, data, 0o600) != nil {
		return
	}
	if os.Rename(tmp, path) == nil {
		m.detailCacheDirty = false
		m.lastDetailCacheSave = now
	} else {
		_ = os.Remove(tmp)
	}
}

// scanSegmentDetailBudget counts full/aggregate records in one
// segment within a byte budget, reusing the cache for the
// already-scanned prefix. complete=false means the budget ran
// out before EOF; the next stats pass resumes at offset.
func (m *retainedManager) scanSegmentDetailBudget(dir string,
	seg segmentInfo, budget int64) (segmentDetailCacheEntry, int64, bool, error) {
	if m.detailCache == nil {
		m.detailCache = make(map[string]segmentDetailCacheEntry)
	}
	entry, cached := m.detailCache[seg.name]
	// mtime has second granularity in the tmpfs cache; size is
	// the strong validator for sealed segments, and the active
	// segment grows (size changes) on every flush.
	if cached && entry.eof && entry.size == seg.size &&
		entry.offset <= seg.size &&
		(entry.mtime.Equal(seg.newest) ||
			entry.mtime.Unix() == seg.newest.Unix()) {
		return entry, 0, true, nil
	}
	if !cached || seg.size < entry.offset ||
		(entry.eof && entry.size != seg.size) ||
		(seg.size == entry.offset && entry.eof &&
			!entry.mtime.Equal(seg.newest)) {
		entry = segmentDetailCacheEntry{}
	}
	if budget <= 0 {
		return entry, 0, false, nil
	}
	f, err := os.Open(filepath.Join(dir, seg.name))
	if err != nil {
		return entry, 0, false, err
	}
	defer f.Close()
	if entry.offset > 0 {
		if _, err := f.Seek(entry.offset, io.SeekStart); err != nil {
			return entry, 0, false, err
		}
	}
	reader := bufio.NewReaderSize(f, 64<<10)
	var scanned int64
	complete := false
	for {
		if scanned >= budget {
			break
		}
		line, rerr := reader.ReadBytes('\n')
		if len(line) > 0 && line[len(line)-1] == '\n' {
			if retainedLineHasFullDetail(line) {
				entry.full++
			} else if len(bytes.TrimSpace(line)) > 0 {
				entry.aggregate++
			}
			entry.offset += int64(len(line))
			scanned += int64(len(line))
		}
		if rerr == io.EOF {
			complete = true
			break
		}
		if rerr != nil {
			return entry, scanned, false, rerr
		}
	}
	entry.size = seg.size
	entry.mtime = seg.newest
	entry.eof = complete
	m.detailCache[seg.name] = entry
	m.detailCacheDirty = true
	return entry, scanned, complete, nil
}

func (m *retainedManager) scanSegmentDetail(dir string,
	seg segmentInfo) (segmentDetailCacheEntry, error) {
	entry, _, _, err := m.scanSegmentDetailBudget(dir, seg, 1<<62)
	return entry, err
}

// storedDetail counts filename-detail records across segments
// plus the not-yet-flushed RAM batch, paced by a per-pass byte
// budget so daemon startup/install never rescans all history.
func (m *retainedManager) storedDetail(dir string,
	segs []segmentInfo, hasPool bool) (full, aggregate int64, complete bool) {
	complete = true
	if hasPool {
		m.loadStoredDetailCache(dir)
		budget := m.detailScanBudget
		if budget <= 0 {
			budget = storedDetailScanBudgetBytes
		}
		seen := make(map[string]bool, len(segs))
		for _, seg := range segs {
			seen[seg.name] = true
			entry, scanned, segComplete, err :=
				m.scanSegmentDetailBudget(dir, seg, budget)
			budget -= scanned
			if err != nil || !segComplete {
				complete = false
			}
			full += entry.full
			aggregate += entry.aggregate
			if budget <= 0 {
				// Remaining segments contribute cached counts
				// only; scan completeness is honestly false
				// unless every remaining entry is EOF-valid.
				for _, rest := range segs {
					if seen[rest.name] {
						continue
					}
					seen[rest.name] = true
					if e, ok := m.detailCache[rest.name]; ok &&
						e.eof && e.size == rest.size {
						full += e.full
						aggregate += e.aggregate
					} else {
						complete = false
					}
				}
				break
			}
		}
		for name := range m.detailCache {
			if !seen[name] {
				delete(m.detailCache, name)
				m.detailCacheDirty = true
			}
		}
		m.saveStoredDetailCache(dir, m.now())
	} else if len(m.buffer) == 0 {
		complete = false
	}
	for _, line := range m.buffer {
		if retainedLineHasFullDetail(line) {
			full++
		} else if len(bytes.TrimSpace(line)) > 0 {
			aggregate++
		}
	}
	return full, aggregate, complete
}

func storedDetailLabel(full, aggregate int64, complete bool) string {
	if !complete && full == 0 && aggregate == 0 {
		return ""
	}
	switch {
	case full > 0 && aggregate > 0:
		return "mixed"
	case full > 0:
		return "full"
	case aggregate > 0:
		return "aggregate"
	default:
		return "none"
	}
}

type statfsFunc func(path string) (total, free int64, err error)

func realStatfs(path string) (int64, int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bs := int64(st.Bsize)
	return int64(st.Blocks) * bs, int64(st.Bavail) * bs, nil
}

type retainedManager struct {
	cfg      retainedConfig
	statfs   statfsFunc
	now      func() time.Time
	estimate estimateState
	// Estimate persistence (flash). estimatePath is a test hook;
	// empty uses defaultEstimatePath. Loaded lazily on first
	// tick/close/purge or explicitly at daemon startup, merged
	// with any legacy pool estimate, saved at most hourly and on
	// clean shutdown. Fail-soft: errors never stop collection.
	estimatePath         string
	estimateLoaded       bool
	estimateDirty        bool
	lastEstimateSave     time.Time
	estimateSaveInterval time.Duration
	// Test/override hooks; zero values use production defaults.
	rootOverride string // exact history dir, bypasses pool discovery
	minCapFloor  int64
	segmentMax   int64
	seq          int
	stats        RetainedStats
	// RAM batch: marshaled JSONL lines (with newline) awaiting
	// the 15s/256KiB flush. Bounded by bufferCap; oldest records
	// drop first on persistent write errors/pool loss, counted.
	buffer            [][]byte
	bufferedBytes     int64
	bufferSince       time.Time
	lastFlush         time.Time
	lastSync          time.Time
	droppedRecords    int64
	droppedBytes      int64
	lastAggregate     time.Time
	aggregateError    string
	aggregateAttempts int
	// detailCache memoises per-segment stored-detail counts
	// by name, scanning only appended complete lines after
	// the first pass. Aggregate/purge invalidate it because
	// rewrites preserve segment mtimes.
	detailCache              map[string]segmentDetailCacheEntry
	detailCachePath          string // test hook; empty = tmpfs default
	detailCacheLoaded        bool
	detailCacheDirty         bool
	lastDetailCacheSave      time.Time
	detailScanBudget         int64 // test hook; 0 = default budget
	createdAt                time.Time
	minuteSummaryDirOverride string
	minuteSummaryDelay       time.Duration
	statsSegs                []segmentInfo
	statsSegsDir             string
	statsSegsAt              time.Time
	statsSegsVersion         uint64
	// History sidecar index lifecycle: backfill outcome cache,
	// last backfill pass (one segment enqueued per flush
	// interval on the shared async builder), and the observed
	// index/segment byte ratio applied to the would-be-size
	// estimate. indexBuilder is the global single-flight
	// builder shared with RAM history; tests inject their own.
	indexState   indexBackfillState
	indexBuilder *historyIndexBuilder
	// Disk roster emission state for sparse records: last
	// roster stored and ticks since it was stored.
	lastDiskRoster    []string
	ticksSinceRoster  int
	lastIndexBackfill time.Time
	indexRatio        float64
	// Test hooks; zero values use production defaults.
	flushInterval time.Duration
	flushBytes    int64
	bufferCap     int64
	syncInterval  time.Duration
	syncFile      func(*os.File) error
}

func newRetainedManager(cfg retainedConfig) *retainedManager {
	cfg.CaptureFilenames, cfg.Filenames =
		normalizeFilenamePolicy(cfg.CaptureFilenames, cfg.Filenames)
	m := &retainedManager{cfg: cfg, statfs: realStatfs,
		now:          func() time.Time { return time.Now().UTC() },
		indexBuilder: globalIndexBuilder}
	m.indexState.builder = globalIndexBuilder
	return m
}

// builder returns the shared async index builder, aligning
// the backfill state's builder with it (tests may inject a
// builder after construction).
func (m *retainedManager) builder() *historyIndexBuilder {
	b := m.indexBuilder
	if b == nil {
		b = globalIndexBuilder
	}
	m.indexState.builder = b
	return b
}

// poolCandidates lists pool mounts from mount-manager statuses:
// class "pool" only, cache first then natural path order,
// deduplicated by path.
func poolCandidates(statuses []MountStatus) []MountStatus {
	var pools []MountStatus
	seen := make(map[string]bool)
	for _, st := range statuses {
		if st.Class == "pool" && strings.HasPrefix(st.Path, "/mnt/") &&
			!seen[st.Path] {
			seen[st.Path] = true
			pools = append(pools, st)
		}
	}
	sort.Slice(pools, func(i, j int) bool {
		ci, cj := poolLogical(pools[i]) == "cache",
			poolLogical(pools[j]) == "cache"
		if ci != cj {
			return ci
		}
		return naturalLess(pools[i].Path, pools[j].Path)
	})
	return pools
}

func poolLogical(st MountStatus) string {
	if st.Logical != "" {
		return st.Logical
	}
	return filepath.Base(st.Path)
}

// discoverPool picks the retained-history pool for a selection:
// "auto" prefers logical "cache", then natural path order. A
// named selection matches logical name or mount path base and
// never falls back to another pool when missing.
func discoverPool(statuses []MountStatus, selection string) (MountStatus, bool) {
	pools := poolCandidates(statuses)
	if len(pools) == 0 {
		return MountStatus{}, false
	}
	if selection == "" || selection == "auto" {
		return pools[0], true
	}
	for _, st := range pools {
		if poolLogical(st) == selection ||
			filepath.Base(st.Path) == selection {
			return st, true
		}
	}
	return MountStatus{}, false
}

func (m *retainedManager) historyDir(statuses []MountStatus) (dir, pool string, ok bool) {
	if m.rootOverride != "" {
		return m.rootOverride, "test", true
	}
	st, found := discoverPool(statuses, m.cfg.poolSelection())
	if !found {
		return "", "", false
	}
	return filepath.Join(st.Path, retainedDirName, retainedSubdir), poolLogical(st), true
}

// poolList builds the picker readout: every pool mount with
// total/free, marking the one the current selection resolves to.
func (m *retainedManager) poolList(statuses []MountStatus) []RetainedPool {
	pools := poolCandidates(statuses)
	chosen, hasChosen := discoverPool(statuses, m.cfg.poolSelection())
	out := make([]RetainedPool, 0, len(pools))
	for _, st := range pools {
		rp := RetainedPool{Logical: poolLogical(st), Path: st.Path,
			Selected: hasChosen && st.Path == chosen.Path}
		if total, free, err := m.statfs(st.Path); err == nil {
			rp.Total, rp.Free = total, free
		}
		out = append(out, rp)
	}
	return out
}

func (m *retainedManager) depthDays() float64 {
	if m.cfg.DepthHours <= 0 {
		return 1
	}
	return float64(m.cfg.DepthHours) / 24
}

// caps returns total byte caps for the configured depth:
// percent-of-pool per day * depth days. No byte ceiling; the
// percentage stop itself is the bound. Max total has a 50 MiB
// floor so short depths on small pools remain useful.
func (m *retainedManager) caps(total int64) (minCap, maxCap int64) {
	floor := m.minCapFloor
	if floor == 0 {
		floor = retainedMinCap
	}
	days := m.depthDays()
	maxCap = int64(float64(total) * m.cfg.MaxPercent / 100 * days)
	if maxCap < floor {
		maxCap = floor
	}
	minCap = int64(float64(total) * m.cfg.MinPercent / 100 * days)
	if minCap > maxCap {
		minCap = maxCap
	}
	if minCap < 0 {
		minCap = 0
	}
	return minCap, maxCap
}

func (m *retainedManager) perDayBytes(total int64) (minPerDay, maxPerDay int64) {
	return int64(float64(total) * m.cfg.MinPercent / 100),
		int64(float64(total) * m.cfg.MaxPercent / 100)
}

// reserve is the Pressure Point in bytes: PressurePercent of
// pool total, with no GiB floor. 0 disables pressure yielding.
func (m *retainedManager) reserve(total int64) int64 {
	if total <= 0 || m.cfg.PressurePercent <= 0 {
		return 0
	}
	return int64(float64(total) * m.cfg.PressurePercent / 100)
}

func (m *retainedManager) segmentCap(maxCap int64) int64 {
	if m.segmentMax > 0 {
		return m.segmentMax
	}
	c := maxCap / 20
	if c < 256<<10 {
		c = 256 << 10
	}
	if c > 4<<20 {
		c = 4 << 20
	}
	return c
}

const segmentTimeLayout = "20060102T150405"

func segmentName(t time.Time, seq int) string {
	return fmt.Sprintf("segment-%s.%03d.jsonl", t.UTC().Format(segmentTimeLayout), seq)
}

func parseSegmentName(name string) (time.Time, bool) {
	if !strings.HasPrefix(name, "segment-") || !strings.HasSuffix(name, ".jsonl") {
		return time.Time{}, false
	}
	rest := strings.TrimSuffix(strings.TrimPrefix(name, "segment-"), ".jsonl")
	stamp, _, found := strings.Cut(rest, ".")
	if !found {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(segmentTimeLayout, stamp, time.UTC)
	return t, err == nil
}

func (m *retainedManager) scanSegments(dir string) ([]segmentInfo, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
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
		if e.IsDir() {
			continue
		}
		oldest, ok := parseSegmentName(e.Name())
		if !ok {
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
	sort.Slice(segs, func(i, j int) bool { return segs[i].name < segs[j].name })
	return segs, nil
}

// segmentsBytes is total retained bytes for caps, pressure
// and stats: segment bytes plus sidecar index bytes plus
// pre-sparse migration backup bytes (backups count toward
// caps until pruned/purged/rolled back).
func segmentsBytes(segs []segmentInfo) int64 {
	var n int64
	for _, s := range segs {
		n += s.size + s.indexSize + s.backupSize
	}
	return n
}

// pruneSegments deletes oldest whole segments until total <=
// limit or only the active (newest) segment remains when
// keepActive. Depth-expired segments go first regardless.
func (m *retainedManager) pruneSegments(dir string, segs []segmentInfo,
	limit int64, cutoff time.Time) ([]segmentInfo, error) {
	// Depth: drop segments entirely older than cutoff, but never
	// the newest if it is the only one and still being appended;
	// caller rotates it first when expired.
	for len(segs) > 1 && segs[0].newest.Before(cutoff) {
		if err := removeSegmentPairWithBuilder(dir,
			segs[0].name, m.builder()); err != nil {
			return segs, err
		}
		segs = segs[1:]
	}
	for len(segs) > 1 && segmentsBytes(segs) > limit {
		if err := removeSegmentPairWithBuilder(dir,
			segs[0].name, m.builder()); err != nil {
			return segs, err
		}
		segs = segs[1:]
	}
	return segs, nil
}

func (m *retainedManager) estimateFile() string {
	if m.estimatePath != "" {
		return m.estimatePath
	}
	return defaultEstimatePath
}

func (m *retainedManager) estimateSaveEvery() time.Duration {
	if m.estimateSaveInterval > 0 {
		return m.estimateSaveInterval
	}
	return estimateSaveEvery
}

// readEstimateFile loads and validates one estimate file. Bounded
// size, strict JSON shape, sane bucket hours/values and seen
// times; anything else is ignored (fail soft, start fresh).
func readEstimateFile(path string, now time.Time) (estimateState, bool) {
	f, err := os.Open(path)
	if err != nil {
		return estimateState{}, false
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, estimateMaxBytes+1))
	if err != nil || len(b) > estimateMaxBytes {
		return estimateState{}, false
	}
	var st estimateState
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if dec.Decode(&st) != nil || dec.More() {
		return estimateState{}, false
	}
	if st.Buckets == nil || len(st.Buckets) > 169 {
		return estimateState{}, false
	}
	if st.FirstSeen.IsZero() || st.LastSeen.IsZero() ||
		st.LastSeen.Before(st.FirstSeen) ||
		st.LastSeen.Sub(st.FirstSeen) > 7*24*time.Hour+time.Hour ||
		st.LastSeen.After(now.Add(time.Hour)) {
		return estimateState{}, false
	}
	cutoff := now.Add(-7*24*time.Hour).Unix() / 3600
	latest := now.Add(time.Hour).Unix() / 3600
	for h, n := range st.Buckets {
		if h < cutoff || h > latest || n < 0 || n > 1<<40 {
			return estimateState{}, false
		}
	}
	if len(st.BucketSeconds) > 169 || math.IsNaN(st.ObservedSec) ||
		math.IsInf(st.ObservedSec, 0) || st.ObservedSec < 0 ||
		st.ObservedSec > estimateWindowSec+3600 {
		return estimateState{}, false
	}
	for h, sec := range st.BucketSeconds {
		if h < cutoff || h > latest || math.IsNaN(sec) ||
			math.IsInf(sec, 0) || sec < 0 ||
			sec > estimateWindowSec {
			return estimateState{}, false
		}
	}
	return normalizeEstimateState(st), true
}

func estimateTotal(st estimateState) int64 {
	var total int64
	for _, n := range st.Buckets {
		total += n
	}
	return total
}

// mergeEstimate picks the better of two estimate states without
// summing buckets (the same observations may exist in both the
// flash and legacy pool copies, so summing would double-count).
// Newer LastSeen wins; ties go to the larger observed total.
func mergeEstimate(a, b estimateState) estimateState {
	a = normalizeEstimateState(a)
	b = normalizeEstimateState(b)
	if len(a.Buckets) == 0 {
		return b
	}
	if len(b.Buckets) == 0 {
		return a
	}
	if b.LastSeen.After(a.LastSeen) ||
		b.LastSeen.Equal(a.LastSeen) && estimateTotal(b) > estimateTotal(a) {
		return b
	}
	return a
}

// loadEstimateOnce loads the flash estimate and merges any legacy
// pool estimate (when a pool dir is known). Runs regardless of
// the retained toggle or pool availability for the flash copy.
func (m *retainedManager) loadEstimateOnce(statuses []MountStatus) {
	if m.estimateLoaded {
		return
	}
	m.estimateLoaded = true
	now := m.now()
	if st, ok := readEstimateFile(m.estimateFile(), now); ok {
		m.estimate = mergeEstimate(m.estimate, st)
	}
	if dir, _, hasPool := m.historyDir(statuses); hasPool {
		m.mergePoolEstimate(dir)
	}
}

// mergePoolEstimate folds a legacy pool estimate.json into memory
// using mergeEstimate (never summed). Safe to call repeatedly;
// after the first merge the in-memory state is at least as new.
func (m *retainedManager) mergePoolEstimate(dir string) {
	if st, ok := readEstimateFile(filepath.Join(dir, retainedEstimateFn), m.now()); ok {
		merged := mergeEstimate(m.estimate, st)
		if estimateTotal(merged) != estimateTotal(m.estimate) ||
			!merged.LastSeen.Equal(m.estimate.LastSeen) {
			m.estimate = merged
			m.estimateDirty = true
		}
	}
}

// saveEstimateFlash atomically writes the aggregate estimate to
// flash: temp file in the same directory, fsync, rename, dir
// fsync best-effort. Bounded by construction (<=169 buckets).
func (m *retainedManager) saveEstimateFlash(now time.Time) error {
	b, err := json.Marshal(m.estimate)
	if err != nil {
		return err
	}
	if len(b) > estimateMaxBytes {
		return fmt.Errorf("estimate too large: %d bytes", len(b))
	}
	path := m.estimateFile()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := filepath.Join(dir, ".estimate.tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	m.estimateDirty = false
	m.lastEstimateSave = now
	return nil
}

// maybeSaveEstimate persists at most hourly (first save after
// load/observe is immediate so a fresh install establishes the
// file). Fail-soft: the caller ignores errors.
func (m *retainedManager) maybeSaveEstimate(now time.Time) {
	if !m.estimateDirty {
		return
	}
	if !m.lastEstimateSave.IsZero() &&
		now.Sub(m.lastEstimateSave) < m.estimateSaveEvery() {
		return
	}
	_ = m.saveEstimateFlash(now)
}

func (m *retainedManager) flushEvery() time.Duration {
	if m.flushInterval > 0 {
		return m.flushInterval
	}
	return retainedFlushInterval
}
func (m *retainedManager) flushSize() int64 {
	if m.flushBytes > 0 {
		return m.flushBytes
	}
	return retainedFlushBytes
}
func (m *retainedManager) bufferLimit() int64 {
	if m.bufferCap > 0 {
		return m.bufferCap
	}
	return retainedBufferCap
}
func (m *retainedManager) syncEvery() time.Duration {
	if m.syncInterval > 0 {
		return m.syncInterval
	}
	return retainedSyncInterval
}
func (m *retainedManager) doSync(f *os.File) error {
	if m.syncFile != nil {
		return m.syncFile(f)
	}
	return f.Sync()
}

// context builds the stats/cap/pressure view for a pool state.
func (m *retainedManager) context(statuses []MountStatus) (RetainedStats, string, bool) {
	dir, pool, hasPool := m.historyDir(statuses)
	st := RetainedStats{
		Enabled: m.cfg.Enabled, Available: hasPool, Pool: pool,
		SelectedPool: m.cfg.poolSelection(),
		Pools:        m.poolList(statuses),
		DepthHours:   m.cfg.DepthHours, Filenames: m.cfg.Filenames,
		CaptureFilenames:  m.cfg.CaptureFilenames,
		RetainedFilenames: m.cfg.Filenames,
		MinPercent:        m.cfg.MinPercent, MaxPercent: m.cfg.MaxPercent,
		MinPercentPerDay: m.cfg.MinPercent,
		MaxPercentPerDay: m.cfg.MaxPercent,
		DepthDays:        m.depthDays(),
		PressurePercent:  m.cfg.PressurePercent,
		BufferedBytes:    m.bufferedBytes, BufferedRecords: len(m.buffer),
		DroppedRecords: m.droppedRecords, DroppedBytes: m.droppedBytes,
		LastFlush: m.lastFlush, LastSync: m.lastSync,
		LastAggregate: m.lastAggregate, AggregateError: m.aggregateError,
		AggregateAttempts: m.aggregateAttempts,
	}
	if hasPool {
		st.Path = dir
		if total, free, err := m.statfs(dir); err == nil {
			st.PoolTotal, st.PoolFree = total, free
		} else if m.rootOverride == "" {
			if poolSt, ok := discoverPool(statuses, m.cfg.poolSelection()); ok {
				if total, free, err2 := m.statfs(poolSt.Path); err2 == nil {
					st.PoolTotal, st.PoolFree = total, free
				}
			}
		}
		st.MinCapBytes, st.MaxCapBytes = m.caps(st.PoolTotal)
		st.MinPerDayBytes, st.MaxPerDayBytes = m.perDayBytes(st.PoolTotal)
		st.Reserve = m.reserve(st.PoolTotal)
		st.Pressure = st.Reserve > 0 && st.PoolFree < st.Reserve
	}
	return st, dir, hasPool
}

func (m *retainedManager) poolUnavailableReason() string {
	if sel := m.cfg.poolSelection(); sel != "auto" {
		return "selected pool " + sel + " unavailable"
	}
	return "no cache pool available"
}

func (m *retainedManager) enqueue(line []byte, now time.Time) {
	if len(m.buffer) == 0 {
		m.bufferSince = now
	}
	rec := append(append([]byte(nil), line...), '\n')
	m.buffer = append(m.buffer, rec)
	m.bufferedBytes += int64(len(rec))
}

// trimBuffer enforces the hard RAM bound, dropping oldest records
// first and counting every drop. Called after a failed flush or
// when the pool is gone, so a single oversized record still gets
// its immediate flush attempt before any drop.
func (m *retainedManager) trimBuffer() {
	for m.bufferedBytes > m.bufferLimit() && len(m.buffer) > 0 {
		old := m.buffer[0]
		m.buffer = m.buffer[1:]
		m.bufferedBytes -= int64(len(old))
		m.droppedRecords++
		m.droppedBytes += int64(len(old))
	}
	if len(m.buffer) == 0 {
		m.bufferSince = time.Time{}
	}
}

// tick is called once per serve interval with the built snapshot.
// It always observes the would-be record size for the estimate.
// When enabled, the record joins the RAM batch; the batch flushes
// to the cache segment every 15s or 256KiB, whichever first.
// Errors degrade to LastError, never fail the serve loop.
func (m *retainedManager) tick(snap Snapshot, statuses []MountStatus) RetainedStats {
	now := m.now()
	m.loadEstimateOnce(statuses)
	rec := makeRetainedRecord(snap,
		m.cfg.CaptureFilenames && m.cfg.Filenames)
	// Sparse-record roster: store on first tick, roster
	// change, and periodically as a state refresh. The
	// first record of each new segment also gets it at
	// flush time (injectDiskRoster).
	roster := diskRosterOf(snap.Disks)
	m.ticksSinceRoster++
	if len(roster) > 0 && (!sameRoster(roster,
		m.lastDiskRoster) ||
		m.ticksSinceRoster >= retainedRosterEveryTicks) {
		rec.DiskRoster = roster
		m.lastDiskRoster = roster
		m.ticksSinceRoster = 0
	}
	line, err := json.Marshal(rec)
	if err != nil {
		line = nil
	}
	// Estimate first: tracked regardless of toggle/pressure/pool.
	// The observed sidecar index/segment ratio inflates the
	// would-be record size so caps/depth estimates stay honest
	// once indexes exist.
	estimateBytes := len(line) + 1
	if m.indexRatio > 0 {
		estimateBytes = int(float64(estimateBytes)*
			(1+m.indexRatio) + 0.5)
	}
	m.estimate.observe(now, estimateBytes, snap.WindowSec)
	m.estimateDirty = true
	m.maybeSaveEstimate(now)
	if m.cfg.Enabled && line != nil {
		m.enqueue(line, now)
		if m.bufferedBytes >= m.flushSize() ||
			!m.bufferSince.IsZero() && now.Sub(m.bufferSince) >= m.flushEvery() {
			if ferr := m.flush(statuses, now, false); ferr != nil {
				m.trimBuffer()
				st, dir, hasPool := m.context(statuses)
				st.LastError = ferr.Error()
				m.finishStats(&st, dir, hasPool, now)
				return st
			}
		}
	}
	st, dir, hasPool := m.context(statuses)
	if m.cfg.Enabled && !hasPool && len(m.buffer) > 0 {
		// Pool disappeared (or never existed): keep the bounded
		// batch for its return, dropping oldest past the cap.
		m.trimBuffer()
		st, dir, hasPool = m.context(statuses)
		st.LastError = "retained history: " + m.poolUnavailableReason() +
			"; buffering in RAM"
	}
	if hasPool &&
		(m.lastIndexBackfill.IsZero() ||
			now.Sub(m.lastIndexBackfill) >= m.flushEvery()) {
		// Bounded backfill: orphan sweep plus at most one
		// sealed segment enqueued per flush interval, newest
		// first, only while extended history is enabled. The
		// shared async builder paces the actual build; the
		// tick never builds or sleeps for indexing. Orphan
		// sweeping runs even when disabled so a
		// filename-bearing index never lingers segmentless.
		// Fail-soft; segments stay scan-served on any error.
		m.lastIndexBackfill = now
		if segs, err := m.scanSegments(dir); err == nil {
			sweepOrphanIndexesWithBuilder(dir, segs,
				historyIndexSweepLimit, m.builder())
			if m.cfg.Enabled {
				m.indexState.backfillOne(dir, segs)
				m.warmMinuteSummary(dir, segs, now)
			}
		}
	}
	m.finishStats(&st, dir, hasPool, now)
	return st
}

// cachedScanSegments bounds directory/stat scans to once per
// flush interval; segment bytes/progress may lag one interval,
// buffered bytes stay current. Startup/install ticks do not
// stat every segment+sidecar every 2s.
func (m *retainedManager) cachedScanSegments(dir string,
	now time.Time) ([]segmentInfo, error) {
	if m.statsSegs != nil && m.statsSegsDir == dir &&
		m.statsSegsVersion == m.indexState.outcomeVersion() &&
		now.Sub(m.statsSegsAt) < retainedFlushInterval {
		return m.statsSegs, nil
	}
	segs, err := m.scanSegments(dir)
	if err == nil {
		m.statsSegs, m.statsSegsDir, m.statsSegsAt = segs, dir, now
		m.statsSegsVersion = m.indexState.outcomeVersion()
	}
	return segs, err
}

func (m *retainedManager) finishStats(st *RetainedStats, dir string, hasPool bool, now time.Time) {
	st.BufferedBytes = m.bufferedBytes
	st.BufferedRecords = len(m.buffer)
	st.DroppedRecords = m.droppedRecords
	st.DroppedBytes = m.droppedBytes
	st.LastFlush = utcTime(m.lastFlush)
	st.LastSync = utcTime(m.lastSync)
	st.LastAggregate = utcTime(m.lastAggregate)
	st.AggregateError = m.aggregateError
	st.AggregateAttempts = m.aggregateAttempts
	if st.LastError == "" && m.aggregateError != "" {
		st.LastError = m.aggregateError
	}
	st.Paused = m.stats.Paused && st.Pressure
	if hasPool {
		segs, err := m.cachedScanSegments(dir, now)
		if err == nil {
			st.Segments = len(segs)
			var segmentOnly int64
			st.IndexBytes, st.IndexedSegments, segmentOnly =
				indexStats(segs)
			st.IndexProgress = computeIndexProgress(dir, segs,
				&m.indexState, m.builder())
			if segmentOnly > 0 {
				m.indexRatio = float64(st.IndexBytes) /
					float64(segmentOnly)
				if m.indexRatio > 0.5 {
					m.indexRatio = 0.5
				}
			}
			// Bytes = on-disk segments + sidecar indexes +
			// RAM batch.
			st.Bytes = segmentsBytes(segs) + m.bufferedBytes
			if len(segs) > 0 {
				st.Oldest = utcTime(segs[0].oldest)
				st.Newest = utcTime(segs[len(segs)-1].newest)
				st.SpanSec = st.Newest.Sub(st.Oldest).Seconds()
				if st.SpanSec < 0 {
					st.SpanSec = 0
				}
			}
			full, aggregate, complete :=
				m.storedDetail(dir, segs, true)
			st.StoredFullRecords = full
			st.StoredAggregateRecords = aggregate
			st.StoredDetailScanComplete = complete
			st.StoredDetail = storedDetailLabel(full, aggregate,
				complete)
		} else if st.LastError == "" {
			st.LastError = err.Error()
		}
	} else {
		st.Bytes = m.bufferedBytes
		full, aggregate, complete := m.storedDetail(dir, nil, false)
		st.StoredFullRecords = full
		st.StoredAggregateRecords = aggregate
		st.StoredDetailScanComplete = complete
		st.StoredDetail = storedDetailLabel(full, aggregate,
			complete)
	}
	st.Estimate = m.estimate.estimate(now, st.MinCapBytes, st.MaxCapBytes)
	m.stats = *st
}

// flush writes the RAM batch to the active segment, splitting
// across segment rotation as needed. Pressure/cap/depth checks
// run here, at flush time, against current pool state. fsync
// runs every 60s, on rotation, and when forceSync (clean stop).
// On write error the unwritten records stay buffered (bounded by
// trimBuffer at the caller); a partial chunk write is truncated
// back so a retry cannot duplicate or corrupt JSONL.
func (m *retainedManager) flush(statuses []MountStatus, now time.Time, forceSync bool) error {
	if len(m.buffer) == 0 {
		return nil
	}
	st, dir, hasPool := m.context(statuses)
	if !hasPool {
		return fmt.Errorf("retained history: %s", m.poolUnavailableReason())
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	m.mergePoolEstimate(dir)
	cutoff := now.Add(-time.Duration(m.cfg.DepthHours) * time.Hour)
	limit := st.MaxCapBytes
	if st.Pressure {
		limit = st.MinCapBytes
	}
	segs, err := m.scanSegments(dir)
	if err != nil {
		return err
	}
	segs, err = m.pruneSegments(dir, segs, limit, cutoff)
	if err != nil {
		return err
	}
	if st.Pressure && (segmentsBytes(segs) >= st.MinCapBytes && st.MinCapBytes > 0 ||
		st.MinCapBytes == 0 && segmentsBytes(segs) > 0) {
		// Yielded to the floor; pause above it. The batch stays
		// in bounded RAM in case pressure clears.
		m.stats.Paused = true
		return nil
	}
	m.stats.Paused = false
	segCap := m.segmentCap(st.MaxCapBytes)
	for len(m.buffer) > 0 {
		segs, err = m.scanSegments(dir)
		if err != nil {
			return err
		}
		needNew := len(segs) == 0
		var active segmentInfo
		if !needNew {
			active = segs[len(segs)-1]
			if active.size >= segCap || active.newest.Before(cutoff) {
				needNew = true
			}
		}
		var name string
		var activeSize int64
		if needNew {
			if len(segs) > 0 {
				// Rotation: fsync the segment we are leaving,
				// then enqueue its sidecar build now that it
				// is sealed (priority: jumps queued backfill).
				// The paced async builder does the work;
				// failure is fail-soft (scan fallback,
				// backfill retries) and never blocks flush.
				sealed := segs[len(segs)-1]
				if err := m.syncSegment(dir, sealed.name, now); err != nil {
					return err
				}
				m.builder()
				m.indexState.enqueueBuild(dir, sealed, true)
				m.lastIndexBackfill = now
			}
			m.seq++
			name = segmentName(now, m.seq)
			for {
				if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
					break
				}
				m.seq++
				name = segmentName(now, m.seq)
			}
		} else {
			name = active.name
			activeSize = active.size
			// Appending to a previously sealed segment (e.g.
			// after restart) invalidates its sidecar and any
			// queued/running build for it, whether or not a
			// sidecar exists yet; sealed segments only are
			// indexed.
			removeHistoryIndexWithBuilder(dir, name,
				m.builder())
			m.indexState.deleteDone(name)
		}
		if needNew && len(m.buffer) > 0 {
			// First record of a new segment carries the disk
			// roster so sparse reconstruction needs no state
			// from earlier segments.
			injected := injectDiskRoster(m.buffer[0],
				m.lastDiskRoster)
			m.bufferedBytes += int64(len(injected) -
				len(m.buffer[0]))
			m.buffer[0] = injected
		}
		// Take records fitting this segment; always at least one,
		// even if a single record exceeds the segment cap.
		room := segCap - activeSize
		n := 0
		var chunkBytes int64
		for n < len(m.buffer) {
			sz := int64(len(m.buffer[n]))
			if n > 0 && chunkBytes+sz > room {
				break
			}
			chunkBytes += sz
			n++
			if chunkBytes >= room {
				break
			}
		}
		var chunk []byte
		for _, rec := range m.buffer[:n] {
			chunk = append(chunk, rec...)
		}
		f, err := os.OpenFile(filepath.Join(dir, name),
			os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		written, werr := f.Write(chunk)
		if werr != nil || written != len(chunk) {
			// Roll the partial chunk back; if that fails, drop
			// the chunk rather than duplicate/corrupt on retry.
			if terr := f.Truncate(activeSize); terr != nil {
				for _, rec := range m.buffer[:n] {
					m.droppedRecords++
					m.droppedBytes += int64(len(rec))
				}
				m.buffer = m.buffer[n:]
				m.bufferedBytes -= chunkBytes
			}
			f.Close()
			if werr != nil {
				return werr
			}
			return fmt.Errorf("retained history: short write %d/%d", written, len(chunk))
		}
		rotating := len(m.buffer) > n
		if rotating || forceSync || now.Sub(m.lastSync) >= m.syncEvery() {
			if err := m.doSync(f); err != nil {
				f.Close()
				// Records are written; do not retry them.
				m.buffer = m.buffer[n:]
				m.bufferedBytes -= chunkBytes
				m.lastFlush = now
				return err
			}
			m.lastSync = now
		}
		if err := f.Close(); err != nil {
			m.buffer = m.buffer[n:]
			m.bufferedBytes -= chunkBytes
			m.lastFlush = now
			return err
		}
		m.buffer = m.buffer[n:]
		m.bufferedBytes -= chunkBytes
		m.lastFlush = now
	}
	m.bufferSince = time.Time{}
	// Post-flush cap/depth/pressure enforcement.
	segs, err = m.scanSegments(dir)
	if err != nil {
		return err
	}
	if _, err := m.pruneSegments(dir, segs, limit, cutoff); err != nil {
		return err
	}
	return nil
}

func (m *retainedManager) syncSegment(dir, name string, now time.Time) error {
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := m.doSync(f); err != nil {
		return err
	}
	m.lastSync = now
	return nil
}

// close flushes the RAM batch with fsync for a clean daemon stop.
// No-op when nothing is buffered, so disabled/dump runs write
// nothing.
func (m *retainedManager) close(statuses []MountStatus) error {
	m.loadEstimateOnce(statuses)
	var err error
	if len(m.buffer) > 0 {
		err = m.flush(statuses, m.now(), true)
		if err != nil {
			m.trimBuffer()
		}
	}
	// Clean shutdown always persists the aggregate estimate,
	// even when retained history is disabled or no pool exists.
	if m.estimateDirty {
		if serr := m.saveEstimateFlash(m.now()); err == nil {
			err = serr
		}
	}
	return err
}

const (
	aggregateMaxSegments = 20000
	aggregateMaxRecords  = 5000000
	aggregateLineBytes   = 16 << 20
	aggregateTempSuffix  = ".aggregate.tmp"
)

// aggregateExisting rewrites every existing segment and the RAM
// batch to aggregates only. All transformed segments are written
// to temp files in the same directory and fsynced before any
// rename, so a parse/write failure leaves every original segment
// untouched and removes the temps. Renames are same-directory
// (atomic per segment) followed by a directory fsync; a crash
// mid-rename leaves a mixed aggregate/full set that the next
// aggregate run (signal or startup with filenames off) finishes
// idempotently. Segment mtimes are preserved so depth/span do
// not jump. Only on full success does the manager flip to
// filenames-off for new records.
func (m *retainedManager) aggregateExisting(statuses []MountStatus) error {
	// Cancel every in-flight index build first: no
	// filename-bearing sidecar may be published after the
	// privacy switch begins, even for a store whose
	// directory is currently unreachable. Backfill
	// re-enqueues aggregate-only builds afterwards.
	m.builder().invalidateAll()
	m.aggregateAttempts++
	// Rewrites preserve segment mtimes and may partially
	// rename before failing; never trust cached detail counts
	// across an aggregate attempt.
	m.detailCache = nil
	m.detailCacheDirty = true
	err := m.aggregateExistingInner(statuses)
	if err != nil {
		m.aggregateError = err.Error()
		return err
	}
	m.aggregateError = ""
	m.lastAggregate = m.now()
	m.cfg.Filenames = false
	return nil
}

func (m *retainedManager) aggregateExistingInner(statuses []MountStatus) error {
	dir, _, ok := m.historyDir(statuses)
	if !ok {
		if len(m.buffer) == 0 {
			// No pool and nothing buffered: nothing to rewrite.
			// A selected-but-missing pool with data on it is
			// surfaced by the pool warning; we cannot reach it.
			return nil
		}
		return fmt.Errorf("aggregate existing history: %s; originals unchanged",
			m.poolUnavailableReason())
	}
	// Transform the RAM batch first, in memory only; it commits
	// after the segment renames succeed.
	newBuffer := make([][]byte, 0, len(m.buffer))
	var newBuffered int64
	for _, line := range m.buffer {
		out, err := aggregateRetainedLine(bytes.TrimSpace(line))
		if err != nil {
			return fmt.Errorf("aggregate buffered history: %w; originals unchanged", err)
		}
		if out == nil {
			continue
		}
		out = append(out, '\n')
		newBuffer = append(newBuffer, out)
		newBuffered += int64(len(out))
	}
	segs, err := m.scanSegments(dir)
	if err != nil {
		return fmt.Errorf("aggregate existing history: %w; originals unchanged", err)
	}
	if len(segs) > aggregateMaxSegments {
		return fmt.Errorf("aggregate existing history: %d segments exceeds bound %d; export or purge first; originals unchanged",
			len(segs), aggregateMaxSegments)
	}
	// Clean stale temps from a crashed earlier attempt. Temps
	// only ever contain aggregate output, never filenames.
	if entries, rerr := os.ReadDir(dir); rerr == nil {
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), aggregateTempSuffix) {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	type pending struct{ tmp, final string }
	var pend []pending
	cleanup := func() {
		for _, p := range pend {
			_ = os.Remove(p.tmp)
		}
	}
	records := 0
	for _, seg := range segs {
		final := filepath.Join(dir, seg.name)
		if info, lerr := os.Lstat(final); lerr != nil ||
			!info.Mode().IsRegular() {
			cleanup()
			return fmt.Errorf("aggregate existing history: segment %s is not a regular file; originals unchanged", seg.name)
		}
		tmp := final + aggregateTempSuffix
		n, terr := transformSegmentFile(final, tmp, seg.newest,
			aggregateMaxRecords-records)
		records += n
		if terr != nil {
			_ = os.Remove(tmp)
			cleanup()
			return fmt.Errorf("aggregate existing history: %s: %w; originals unchanged",
				seg.name, terr)
		}
		pend = append(pend, pending{tmp: tmp, final: final})
	}
	// Delete every sidecar before any rename begins, so a
	// crash mid-rename cannot leave a filename-bearing index
	// beside an aggregate segment. Failure aborts with
	// originals (and their indexes) unchanged. Backfill
	// rebuilds aggregate-only sidecars afterwards.
	if err := deleteAllHistoryIndexesWithBuilder(dir,
		m.builder()); err != nil {
		cleanup()
		return fmt.Errorf("aggregate existing history: delete sidecar indexes: %w; originals unchanged", err)
	}
	m.indexState.reset()
	m.indexRatio = 0
	if len(pend) > 0 {
		if d, err := os.Open(dir); err == nil {
			_ = m.doSync(d)
			d.Close()
		}
	}
	for i, p := range pend {
		if err := os.Rename(p.tmp, p.final); err != nil {
			for _, rest := range pend[i:] {
				_ = os.Remove(rest.tmp)
			}
			return fmt.Errorf("aggregate existing history: rename %s: %w; retry to finish, export or purge if it persists",
				filepath.Base(p.final), err)
		}
	}
	if len(pend) > 0 {
		if d, err := os.Open(dir); err == nil {
			syncErr := m.doSync(d)
			d.Close()
			if syncErr != nil {
				return fmt.Errorf("aggregate existing history: sync directory: %w", syncErr)
			}
			m.lastSync = m.now()
		}
	}
	m.buffer = newBuffer
	m.bufferedBytes = newBuffered
	if len(m.buffer) == 0 {
		m.bufferSince = time.Time{}
	}
	return nil
}

// aggregateOnStartup finishes a privacy switch after restart:
// with capture off or retained filenames off, any filename
// records left by a crash mid-rename (or a config edited while
// stopped) are aggregated before the first tick, including
// segments stored while extended history is currently off.
// Failure is recorded in stats; new records still aggregate
// and the query endpoint enforces aggregates while config
// says aggregate. Increasing detail later affects only new
// records; existing aggregates are never un-aggregated.
func (m *retainedManager) aggregateOnStartup(statuses []MountStatus) {
	if m.cfg.CaptureFilenames && m.cfg.Filenames {
		return
	}
	if err := m.aggregateExisting(statuses); err != nil {
		fmt.Fprintln(os.Stderr, "aggregate existing history:", err)
	}
}

func aggregateRetainedLine(line []byte) ([]byte, error) {
	if len(bytes.TrimSpace(line)) == 0 {
		return nil, nil
	}
	var rec retainedRecord
	dec := json.NewDecoder(bytes.NewReader(line))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&rec); err != nil {
		return nil, err
	}
	if dec.More() {
		return nil, fmt.Errorf("trailing data after record")
	}
	if rec.Version != 1 {
		return nil, fmt.Errorf("unsupported record version %d", rec.Version)
	}
	return json.Marshal(aggregateRetainedRecord(rec))
}

// transformSegmentFile streams one segment to its temp file,
// aggregating each record. An incomplete final line (crash
// mid-flush, no newline, unparseable) is dropped: it cannot be
// kept without risking filename retention. Any other malformed
// or oversized line fails the whole switch with originals intact.
// segmentDiskRoster collects the disk roster union for a
// segment (disk_roster fields plus legacy disks devices, in
// first-seen order) so an aggregate rewrite can stamp it on
// the first record and sparse reconstruction stays exact.
func segmentDiskRoster(src string) []string {
	in, err := os.Open(src)
	if err != nil {
		return nil
	}
	defer in.Close()
	reader := bufio.NewReaderSize(in, 64<<10)
	var roster []string
	seen := make(map[string]bool)
	add := func(name string) {
		if name != "" && !seen[name] {
			seen[name] = true
			roster = append(roster, name)
		}
	}
	for {
		line, _, rerr := readBoundedLine(reader,
			aggregateLineBytes)
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			var rec retainedRecord
			if json.Unmarshal(trimmed, &rec) == nil {
				for _, name := range rec.DiskRoster {
					add(name)
				}
				for _, d := range rec.Disks {
					add(d.Device)
				}
			}
		}
		if rerr != nil {
			break
		}
	}
	return roster
}

func transformSegmentFile(src, tmp string, mtime time.Time, recordBudget int) (int, error) {
	roster := segmentDiskRoster(src)
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	fail := func(err error) (int, error) {
		out.Close()
		return 0, err
	}
	reader := bufio.NewReaderSize(in, 64<<10)
	writer := bufio.NewWriterSize(out, 64<<10)
	records := 0
	for {
		line, hasNewline, rerr := readBoundedLine(reader, aggregateLineBytes)
		if len(line) > 0 {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 {
				agg, aerr := aggregateRetainedLine(trimmed)
				if aerr != nil {
					if !hasNewline && rerr == io.EOF {
						break // incomplete tail: drop it
					}
					return fail(aerr)
				}
				records++
				if records > recordBudget {
					return fail(fmt.Errorf("record bound exceeded; export or purge first"))
				}
				if records == 1 {
					agg = bytes.TrimSuffix(
						injectDiskRoster(agg, roster),
						[]byte{'\n'})
				}
				if _, werr := writer.Write(agg); werr != nil {
					return fail(werr)
				}
				if werr := writer.WriteByte('\n'); werr != nil {
					return fail(werr)
				}
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return fail(rerr)
		}
	}
	if err := writer.Flush(); err != nil {
		return fail(err)
	}
	if err := out.Sync(); err != nil {
		return fail(err)
	}
	if err := out.Close(); err != nil {
		return 0, err
	}
	if !mtime.IsZero() {
		_ = os.Chtimes(tmp, mtime, mtime)
	}
	return records, nil
}

// readBoundedLine reads one line without loading an unbounded
// malformed line into memory.
func readBoundedLine(r *bufio.Reader, max int) ([]byte, bool, error) {
	var line []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(line)+len(chunk) > max+1 {
			return nil, false, fmt.Errorf("record exceeds %d bytes", max)
		}
		line = append(line, chunk...)
		switch err {
		case nil:
			return line, true, nil
		case bufio.ErrBufferFull:
			continue
		case io.EOF:
			return line, false, io.EOF
		default:
			return line, false, err
		}
	}
}

// purgeExtended deletes only extended-history segment files and
// clears the not-yet-flushed RAM batch. It deliberately leaves the
// aggregate estimate (flash and any legacy pool copy) untouched;
// purge accumulated data is the broader operation that clears it.
// Works even when currently disabled, so leftovers from a previous
// enablement can always be nuked. Only segment files inside our
// validated history directory are touched.
func (m *retainedManager) purgeExtended(statuses []MountStatus) error {
	return m.purgeExtendedSync(statuses, true)
}

func (m *retainedManager) purgeExtendedSync(statuses []MountStatus, syncDir bool) error {
	// Cancel in-flight index builds before deleting
	// anything, so none can recreate a sidecar afterwards.
	m.builder().invalidateAll()
	m.detailCache = nil
	m.detailCacheDirty = true
	m.indexState.reset()
	m.indexRatio = 0
	// RAM batch first: purged records must never flush later.
	m.buffer = nil
	m.bufferedBytes = 0
	m.bufferSince = time.Time{}
	m.aggregateError = ""
	dir, _, ok := m.historyDir(statuses)
	if !ok {
		return nil
	}
	if entries, rerr := os.ReadDir(dir); rerr == nil {
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), aggregateTempSuffix) {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	// Sidecars (incl. orphans) go with the segments: they
	// carry the same filename sensitivity.
	if err := deleteAllHistoryIndexesWithBuilder(dir,
		m.builder()); err != nil {
		return err
	}
	segs, err := m.scanSegments(dir)
	if err != nil {
		return err
	}
	for _, s := range segs {
		if err := removeSegmentPairWithBuilder(dir, s.name,
			m.builder()); err != nil {
			return err
		}
	}
	if !syncDir {
		return nil
	}
	// fsync the directory so the deletions themselves are durable.
	if d, err := os.Open(dir); err == nil {
		if err := m.doSync(d); err != nil {
			d.Close()
			return err
		}
		m.lastSync = m.now()
		return d.Close()
	}
	return nil
}

// purge is the accumulated-data purge: extended-history segments
// and RAM batch (purgeExtended) plus the persisted aggregate
// estimate and in-memory estimate state. Only files matching our
// segment/estimate names inside our directory are touched.
func (m *retainedManager) purge(statuses []MountStatus) error {
	m.estimate = estimateState{}
	m.estimateLoaded = true // do not reload what purge deletes
	m.estimateDirty = false
	m.lastEstimateSave = time.Time{}
	// Flash estimate goes too, pool or no pool.
	for _, path := range []string{m.estimateFile(),
		filepath.Join(filepath.Dir(m.estimateFile()), ".estimate.tmp")} {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err := m.purgeExtendedSync(statuses, false); err != nil {
		return err
	}
	// Legacy pool estimate copy, if the pool is present.
	if dir, _, ok := m.historyDir(statuses); ok {
		for _, name := range []string{retainedEstimateFn, ".estimate.tmp"} {
			if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		if d, err := os.Open(dir); err == nil {
			if err := m.doSync(d); err != nil {
				d.Close()
				return err
			}
			m.lastSync = m.now()
			return d.Close()
		}
	}
	return nil
}

// isOwnRetainedRel reports whether a mount-relative path is inside
// our hidden retained-history directory, so daemon writes never
// attribute themselves (feedback loop).
func isOwnRetainedRel(rel string) bool {
	rel = strings.TrimPrefix(rel, "/")
	return rel == retainedDirName || strings.HasPrefix(rel, retainedDirName+"/")
}
