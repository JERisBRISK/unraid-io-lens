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
	"sync"
	"time"
)

// Sparse migration of existing segments.
//
// Dry-run first: planSparseMigration reports per-segment
// before bytes/records and projected after bytes without
// touching disk. Apply rewrites each sealed segment to a
// temp file in the same directory, verifies differential
// semantics against the original (counts, disk series with
// absent=zero reconstruction, process/file/metadata/SMB/
// overflow observed rows, correlation/time continuity),
// then atomically replaces it, keeping the original as
// <segment>.pre-sparse.bak for rollback.
//
// Safety properties:
//   - The active (newest) segment is never migrated.
//   - Rewrite/verify is paced and load-gated through the
//     same pacer as index builds; it runs on its own
//     goroutine, never the serve tick.
//   - Purge/aggregate (builder.invalidateAll) bumps the
//     migration generation: an in-flight migration cancels
//     at its next checkpoint and its replace gate refuses,
//     so it cannot resurrect purged/aggregated data.
//   - Crash safety: temp + fsync, verify by re-reading the
//     temp, then rename original->backup, rename
//     temp->segment, fsync directory. A crash leaves either
//     the original, the backup (segment missing: rollback
//     or orphan sweep restores visibility), or the migrated
//     segment with its backup. Segment mtime is preserved.
//   - Backups: one per migrated segment, same directory,
//     mode preserved by rename. Backup bytes count toward
//     caps/pressure/stats (segmentsBytes). Backups are
//     deleted with their segment on prune, and on purge and
//     aggregate (they hold pre-migration filename detail).
//     They are otherwise kept until rollback or operator
//     cleanup; there is no silent expiry, because rollback
//     is the point. Rollback swaps the backup back and
//     deletes the migrated copy.
//   - After replace, the stale sidecar is deleted and an
//     index rebuild is enqueued (priority) on the shared
//     builder. A crash before that leaves a header-stale
//     sidecar, which readers reject to scan fallback and
//     backfill rebuilds.
//
// Gated live trigger (Settings compaction controls): write JSON
// {"mode":"dry-run"} or {"mode":"apply",
// "confirm":"migrate-sparse"} to
// /var/local/emhttp/plugins/io.lens/migrate-sparse.request;
// the daemon polls it on the reconcile tick, deletes it,
// runs dry-run/apply off-tick for extended (if pool
// available) + RAM stores, and atomically writes
// migrate-sparse-report.json beside it (SparseMigrationReport
// shape). Apply without the exact confirm string is
// refused and reported. Nothing runs without the request
// file; this pass does not run it on live data.

const (
	sparseBackupSuffix     = ".pre-sparse.bak"
	sparseMigrateTmpSuffix = ".migrate.tmp"
	sparseMigrateConfirm   = "migrate-sparse"
)

var (
	sparseMigrateRequestPath = "/var/local/emhttp/plugins/io.lens/migrate-sparse.request"
	sparseMigrateReportPath  = "/var/local/emhttp/plugins/io.lens/migrate-sparse-report.json"
)

// SegmentMigrationReport is one segment's dry-run/apply
// outcome. AfterBytes is projected in dry-run, actual in
// apply. Skipped segments carry a reason and no change.
type SegmentMigrationReport struct {
	Store       string `json:"store"`
	Segment     string `json:"segment"`
	Records     int    `json:"records"`
	BeforeBytes int64  `json:"before_bytes"`
	AfterBytes  int64  `json:"after_bytes"`
	BackupBytes int64  `json:"backup_bytes,omitempty"`
	IndexBytes  int64  `json:"index_bytes,omitempty"`
	Skipped     string `json:"skipped,omitempty"`
	Error       string `json:"error,omitempty"`
	Verified    bool   `json:"verified"`
	Applied     bool   `json:"applied"`
	IndexQueued bool   `json:"index_queued,omitempty"`
}

// SparseMigrationReport is the dry-run/apply report shape
// written for PHP/UI. PercentSaved is over migrated (or
// migratable) segment bytes only.
type SparseMigrationReport struct {
	Mode         string                   `json:"mode"` // dry-run|apply
	StartedAt    time.Time                `json:"started_at"`
	FinishedAt   time.Time                `json:"finished_at,omitempty"`
	Segments     []SegmentMigrationReport `json:"segments"`
	Records      int                      `json:"records"`
	BeforeBytes  int64                    `json:"before_bytes"`
	AfterBytes   int64                    `json:"after_bytes"`
	BackupBytes  int64                    `json:"backup_bytes"`
	PercentSaved float64                  `json:"percent_saved"`
	Error        string                   `json:"error,omitempty"`
}

func (r *SparseMigrationReport) finish() {
	r.FinishedAt = time.Now().UTC()
	r.Records, r.BeforeBytes, r.AfterBytes, r.BackupBytes =
		0, 0, 0, 0
	for _, seg := range r.Segments {
		if seg.Skipped != "" {
			continue
		}
		r.Records += seg.Records
		r.BeforeBytes += seg.BeforeBytes
		r.AfterBytes += seg.AfterBytes
		r.BackupBytes += seg.BackupBytes
	}
	if r.BeforeBytes > 0 {
		r.PercentSaved = 100 * float64(
			r.BeforeBytes-r.AfterBytes) / float64(r.BeforeBytes)
	}
}

// sparseRecordKeys is the retainedRecord JSON key set;
// migration refuses unknown keys rather than dropping them.
var sparseRecordKeys = map[string]bool{
	"v": true, "aggregate_only": true, "time": true,
	"window_sec": true, "window_start": true,
	"window_end": true, "boot_epoch": true,
	"sequence": true, "correlation_id": true,
	"disk_roster": true, "disks": true, "reads": true,
	"writes": true, "processes": true, "smb_open": true,
	"metadata": true, "mover": true, "system_noise": true,
	"overflows": true, "reads_truncated": true,
	"writes_truncated": true, "processes_truncated": true,
	"smb_truncated": true, "metadata_truncated": true,
	"metadata_seq_from": true, "metadata_seq_to": true,
	"sampled_dropped": true, "overflow": true,
	"file_agg": true, "smb_agg": true, "meta_agg": true,
}

// readSegmentRecords parses a segment file into records.
// Blank/malformed lines are an error: migration never
// rewrites a segment it cannot fully account for.
func readSegmentRecords(path string) ([]retainedRecord, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	reader := bufio.NewReaderSize(f, 64<<10)
	var records []retainedRecord
	for {
		line, _, rerr := readBoundedLine(reader,
			aggregateLineBytes)
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			// Strict key check: migration refuses records
			// carrying fields it does not understand, so a
			// rewrite can never silently drop data.
			var keys map[string]json.RawMessage
			if err := json.Unmarshal(trimmed, &keys); err != nil {
				return nil, fmt.Errorf("record %d: %w",
					len(records), err)
			}
			for key := range keys {
				if !sparseRecordKeys[key] {
					return nil, fmt.Errorf(
						"record %d: unknown field %q",
						len(records), key)
				}
			}
			var rec retainedRecord
			if err := json.Unmarshal(trimmed, &rec); err != nil {
				return nil, fmt.Errorf("record %d: %w",
					len(records), err)
			}
			if rec.Version != 1 {
				return nil, fmt.Errorf(
					"record %d: unsupported version %d",
					len(records), rec.Version)
			}
			records = append(records, rec)
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return nil, rerr
		}
	}
	return records, nil
}

// sparseTransformRecords rewrites records to sparse form,
// stamping the roster union on the first record when it
// carries none. Aggregate records stay aggregate; full
// records stay full. Pacer checkpoints bound CPU.
func sparseTransformRecords(records []retainedRecord,
	pacer indexPacer) ([]retainedRecord, error) {
	var roster []string
	seen := make(map[string]bool)
	add := func(name string) {
		if name != "" && !seen[name] {
			seen[name] = true
			roster = append(roster, name)
		}
	}
	for _, rec := range records {
		for _, name := range rec.DiskRoster {
			add(name)
		}
		for _, d := range rec.Disks {
			add(d.Device)
		}
	}
	out := make([]retainedRecord, 0, len(records))
	for i, rec := range records {
		if err := paceCheckpoint(pacer); err != nil {
			return nil, err
		}
		if i == 0 && len(rec.DiskRoster) == 0 {
			rec.DiskRoster = roster
		}
		out = append(out, compactSparseRetainedRecord(rec))
	}
	return out, nil
}

func marshalSparseRecords(records []retainedRecord,
	pacer indexPacer) ([]byte, error) {
	var buf bytes.Buffer
	for _, rec := range records {
		if err := paceCheckpoint(pacer); err != nil {
			return nil, err
		}
		line, err := json.Marshal(rec)
		if err != nil {
			return nil, err
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
}

func floatEq(a, b float64) bool {
	return a == b || (math.IsNaN(a) && math.IsNaN(b))
}

// verifySparseEquivalence is the differential check: sparse
// records must reconstruct the legacy semantics exactly
// under absent=zero rules. Disk series compare per roster
// disk per record; process/file/metadata/SMB/overflow
// compare observed (nonzero) rows exactly, with only
// zero rows allowed to drop; correlation/time/window and
// metadata sequence continuity compare expanded values.
func verifySparseEquivalence(legacy, sparse []retainedRecord) error {
	if len(legacy) != len(sparse) {
		return fmt.Errorf("record count %d -> %d",
			len(legacy), len(sparse))
	}
	rosterSeen := make(map[string]bool)
	var roster []string
	for _, rec := range legacy {
		for _, name := range rec.DiskRoster {
			if !rosterSeen[name] {
				rosterSeen[name] = true
				roster = append(roster, name)
			}
		}
		for _, d := range rec.Disks {
			if !rosterSeen[d.Device] {
				rosterSeen[d.Device] = true
				roster = append(roster, d.Device)
			}
		}
	}
	diskRates := func(rec retainedRecord) map[string]DiskRate {
		out := make(map[string]DiskRate)
		for _, d := range rec.Disks {
			out[d.Device] = d
		}
		return out
	}
	for i := range legacy {
		a, b := legacy[i], sparse[i]
		if !a.Time.Equal(b.Time) ||
			!floatEq(a.WindowSec, b.WindowSec) ||
			a.CorrelationID != b.CorrelationID ||
			a.Sequence != b.Sequence ||
			!a.BootEpoch.Equal(b.BootEpoch) ||
			!a.WindowStart.Equal(b.WindowStart) ||
			!a.WindowEnd.Equal(b.WindowEnd) ||
			a.AggregateOnly != b.AggregateOnly ||
			a.Noise != b.Noise || a.Overflows != b.Overflows ||
			a.MetadataSeqFrom != b.MetadataSeqFrom ||
			a.MetadataSeqTo != b.MetadataSeqTo ||
			a.MetadataTruncated != b.MetadataTruncated ||
			a.ReadsTruncated != b.ReadsTruncated ||
			a.WritesTruncated != b.WritesTruncated ||
			a.ProcessesTruncated != b.ProcessesTruncated ||
			a.SMBTruncated != b.SMBTruncated ||
			a.SampledDropped != b.SampledDropped {
			return fmt.Errorf("record %d header/counters differ", i)
		}
		da, db := diskRates(a), diskRates(b)
		for _, name := range roster {
			x, y := da[name], db[name]
			if !floatEq(x.ReadMBs, y.ReadMBs) ||
				!floatEq(x.WriteMBs, y.WriteMBs) ||
				!floatEq(x.ReadIOPS, y.ReadIOPS) ||
				!floatEq(x.WriteIOPS, y.WriteIOPS) ||
				!floatEq(x.UtilPct, y.UtilPct) {
				return fmt.Errorf(
					"record %d disk %s series differs", i, name)
			}
		}
		for name := range db {
			if _, ok := da[name]; !ok &&
				diskRateActive(db[name]) {
				return fmt.Errorf(
					"record %d disk %s appeared", i, name)
			}
		}
		// Processes: nonzero rows preserved exactly.
		var wantProcs []ProcRate
		for _, p := range a.Processes {
			if procRateActive(p) {
				wantProcs = append(wantProcs, p)
			}
		}
		if len(wantProcs) != len(b.Processes) {
			return fmt.Errorf("record %d process count %d -> %d",
				i, len(wantProcs), len(b.Processes))
		}
		for j := range wantProcs {
			if wantProcs[j] != b.Processes[j] {
				return fmt.Errorf(
					"record %d process %d differs", i, j)
			}
		}
		// File rows: nonzero preserved (share expanded).
		for _, table := range []struct {
			name string
			x, y []*JoinedRow
		}{{"reads", a.Reads, b.Reads},
			{"writes", a.Writes, b.Writes}} {
			var want []*JoinedRow
			for _, r := range table.x {
				if r != nil && (r.Reads != 0 || r.Writes != 0) {
					want = append(want, r)
				}
			}
			if len(want) != len(table.y) {
				return fmt.Errorf("record %d %s count %d -> %d",
					i, table.name, len(want), len(table.y))
			}
			for j := range want {
				x, y := want[j], table.y[j]
				if x.Rel != y.Rel || x.Share != y.Share ||
					x.Reads != y.Reads || x.Writes != y.Writes ||
					x.Dir != y.Dir ||
					!x.LastSeen.Equal(y.LastSeen) ||
					strings.Join(x.Disks, ",") !=
						strings.Join(y.Disks, ",") ||
					strings.Join(x.Sources, ",") !=
						strings.Join(y.Sources, ",") {
					return fmt.Errorf(
						"record %d %s row %d differs",
						i, table.name, j)
				}
			}
		}
		// Metadata: nonzero-count events preserved with
		// sequence/capture continuity.
		var wantMeta []MetadataEvent
		for _, m := range a.Metadata {
			if m.Count != 0 {
				wantMeta = append(wantMeta, m)
			}
		}
		if len(wantMeta) != len(b.Metadata) {
			return fmt.Errorf("record %d metadata count %d -> %d",
				i, len(wantMeta), len(b.Metadata))
		}
		for j := range wantMeta {
			x, y := wantMeta[j], b.Metadata[j]
			if !x.Time.Equal(y.Time) ||
				!x.EventTimeFirst.Equal(y.EventTimeFirst) ||
				x.EventSequence != y.EventSequence ||
				x.EventSequenceLast != y.EventSequenceLast ||
				x.CaptureCorrelationID !=
					y.CaptureCorrelationID ||
				x.Type != y.Type || x.Old != y.Old ||
				x.New != y.New || x.Path != y.Path ||
				x.Disk != y.Disk || x.Source != y.Source ||
				x.PID != y.PID || x.Dir != y.Dir ||
				x.Count != y.Count {
				return fmt.Errorf(
					"record %d metadata %d differs", i, j)
			}
		}
		if len(a.SMBOpen) != len(b.SMBOpen) {
			return fmt.Errorf("record %d smb count differs", i)
		}
		for j := range a.SMBOpen {
			if a.SMBOpen[j] != b.SMBOpen[j] {
				return fmt.Errorf("record %d smb %d differs", i, j)
			}
		}
		// Aggregate tables: nonzero rows preserved.
		if err := verifyAggCounts(i, a, b); err != nil {
			return err
		}
	}
	return nil
}

func verifyAggCounts(i int, a, b retainedRecord) error {
	var wantFile []retainedFileAgg
	for _, x := range a.FileAgg {
		if x.Files != 0 || x.Events != 0 {
			wantFile = append(wantFile, x)
		}
	}
	if len(wantFile) != len(b.FileAgg) {
		return fmt.Errorf("record %d file_agg count differs", i)
	}
	for j := range wantFile {
		if wantFile[j] != b.FileAgg[j] {
			return fmt.Errorf("record %d file_agg %d differs", i, j)
		}
	}
	var wantSMB []retainedSMBAgg
	for _, x := range a.SMBAgg {
		if x.Count != 0 {
			wantSMB = append(wantSMB, x)
		}
	}
	if len(wantSMB) != len(b.SMBAgg) {
		return fmt.Errorf("record %d smb_agg count differs", i)
	}
	for j := range wantSMB {
		if wantSMB[j] != b.SMBAgg[j] {
			return fmt.Errorf("record %d smb_agg %d differs", i, j)
		}
	}
	var wantMeta []retainedMetaAgg
	for _, x := range a.MetaAgg {
		if x.Count != 0 {
			wantMeta = append(wantMeta, x)
		}
	}
	if len(wantMeta) != len(b.MetaAgg) {
		return fmt.Errorf("record %d meta_agg count differs", i)
	}
	for j := range wantMeta {
		x, y := wantMeta[j], b.MetaAgg[j]
		if x.Disk != y.Disk || x.Type != y.Type ||
			x.Source != y.Source || x.PID != y.PID ||
			x.Dir != y.Dir || x.Count != y.Count ||
			!x.EventTimeFirst.Equal(y.EventTimeFirst) ||
			!x.EventTimeLast.Equal(y.EventTimeLast) ||
			x.EventSequence != y.EventSequence ||
			x.EventSequenceLast != y.EventSequenceLast ||
			x.CaptureCorrelationID != y.CaptureCorrelationID {
			return fmt.Errorf("record %d meta_agg %d differs", i, j)
		}
	}
	var wantOverflow []OverflowAgg
	for _, x := range a.Overflow {
		if x.Reads != 0 || x.Writes != 0 || x.Opens != 0 ||
			x.Events != 0 || x.Distinct != 0 {
			wantOverflow = append(wantOverflow, x)
		}
	}
	if len(wantOverflow) != len(b.Overflow) {
		return fmt.Errorf("record %d overflow count differs", i)
	}
	for j := range wantOverflow {
		if wantOverflow[j] != b.Overflow[j] {
			return fmt.Errorf("record %d overflow %d differs", i, j)
		}
	}
	return nil
}

// planSparseSegment dry-runs one segment: projected after
// bytes and verification, no disk writes.
func planSparseSegment(store, dir string, seg segmentInfo,
	pacer indexPacer) SegmentMigrationReport {
	report := SegmentMigrationReport{
		Store: store, Segment: seg.name,
		BeforeBytes: seg.size, IndexBytes: seg.indexSize,
	}
	records, err := readSegmentRecords(
		filepath.Join(dir, seg.name))
	if err != nil {
		report.Error = err.Error()
		return report
	}
	report.Records = len(records)
	sparse, err := sparseTransformRecords(records, pacer)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	if err := verifySparseEquivalence(records, sparse); err != nil {
		report.Error = "verify: " + err.Error()
		return report
	}
	data, err := marshalSparseRecords(sparse, pacer)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	report.AfterBytes = int64(len(data))
	report.Verified = true
	return report
}

// applySparseSegment rewrites one sealed segment. The
// caller guarantees seg is not the active tail. On any
// failure before the replace gate, the original is
// untouched and the temp is removed.
func applySparseSegment(store, dir string, seg segmentInfo,
	builder *historyIndexBuilder, gen uint64,
	state *indexBackfillState) SegmentMigrationReport {
	report := SegmentMigrationReport{
		Store: store, Segment: seg.name,
		BeforeBytes: seg.size, IndexBytes: seg.indexSize,
	}
	pacer := newPacedPacer(builder, func() bool {
		return !builder.migrationCurrent(gen)
	})
	segPath := filepath.Join(dir, seg.name)
	info, err := os.Lstat(segPath)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	if !info.Mode().IsRegular() {
		report.Skipped = "not a regular file"
		return report
	}
	records, err := readSegmentRecords(segPath)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	report.Records = len(records)
	sparse, err := sparseTransformRecords(records, pacer)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	if err := verifySparseEquivalence(records, sparse); err != nil {
		report.Error = "verify: " + err.Error()
		return report
	}
	data, err := marshalSparseRecords(sparse, pacer)
	if err != nil {
		report.Error = err.Error()
		return report
	}
	report.AfterBytes = int64(len(data))
	if int64(len(data)) >= seg.size {
		report.Skipped = "no saving"
		report.AfterBytes = seg.size
		return report
	}
	tmpPath := segPath + sparseMigrateTmpSuffix
	backupPath := segPath + sparseBackupSuffix
	_ = os.Remove(tmpPath)
	fail := func(err error) SegmentMigrationReport {
		_ = os.Remove(tmpPath)
		report.Error = err.Error()
		return report
	}
	f, err := os.OpenFile(tmpPath,
		os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fail(err)
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return fail(err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fail(err)
	}
	if err := f.Close(); err != nil {
		return fail(err)
	}
	// Verify by re-reading the temp exactly as a reader
	// would, before anything is replaced.
	reread, err := readSegmentRecords(tmpPath)
	if err != nil {
		return fail(fmt.Errorf("verify temp: %w", err))
	}
	if err := verifySparseEquivalence(records, reread); err != nil {
		return fail(fmt.Errorf("verify temp: %w", err))
	}
	report.Verified = true
	_ = os.Chtimes(tmpPath, info.ModTime(), info.ModTime())
	// Cancel any index build for the old segment form, then
	// replace atomically against purge/aggregate.
	builder.invalidate(dir, seg.name)
	replaceErr := builder.migrationGate(gen, func() error {
		// Revalidate the original is unchanged.
		nowInfo, err := os.Lstat(segPath)
		if err != nil {
			return err
		}
		if nowInfo.Size() != info.Size() ||
			!nowInfo.ModTime().Equal(info.ModTime()) {
			return errHistoryIndexSegmentChanged
		}
		if err := os.Rename(segPath, backupPath); err != nil {
			return err
		}
		if err := os.Rename(tmpPath, segPath); err != nil {
			// Roll back: restore the original.
			_ = os.Rename(backupPath, segPath)
			return err
		}
		return syncHistoryDir(dir)
	})
	if replaceErr != nil {
		return fail(replaceErr)
	}
	report.Applied = true
	report.BackupBytes = seg.size
	// Stale sidecar out, rebuild queued on the paced builder.
	removeHistoryIndexWithBuilder(dir, seg.name, builder)
	if state != nil {
		state.deleteDone(seg.name)
		state.enqueueBuild(dir, segmentInfo{
			name: seg.name, size: report.AfterBytes,
			newest: info.ModTime()}, true)
		report.IndexQueued = true
	}
	return report
}

// rollbackSparseSegment restores the pre-sparse backup,
// deleting the migrated segment and queueing an index
// rebuild. The backup is consumed.
func rollbackSparseSegment(dir, segment string,
	builder *historyIndexBuilder,
	state *indexBackfillState) error {
	segPath := filepath.Join(dir, segment)
	backupPath := segPath + sparseBackupSuffix
	if _, err := os.Lstat(backupPath); err != nil {
		return err
	}
	builder.invalidate(dir, segment)
	tmpPath := segPath + sparseMigrateTmpSuffix
	_ = os.Remove(tmpPath)
	if err := os.Rename(segPath, tmpPath); err != nil &&
		!os.IsNotExist(err) {
		return err
	}
	if err := os.Rename(backupPath, segPath); err != nil {
		_ = os.Rename(tmpPath, segPath)
		return err
	}
	_ = os.Remove(tmpPath)
	if err := syncHistoryDir(dir); err != nil {
		return err
	}
	removeHistoryIndexWithBuilder(dir, segment, builder)
	if state != nil {
		state.deleteDone(segment)
		if info, err := os.Lstat(segPath); err == nil {
			state.enqueueBuild(dir, segmentInfo{
				name: segment, size: info.Size(),
				newest: info.ModTime()}, true)
		}
	}
	return nil
}

// runSparseMigration dry-runs or applies across stores.
// stores maps store name to (dir, segments, state); the
// newest segment in each is the active tail and is skipped.
type sparseMigrationStore struct {
	name  string
	dir   string
	segs  []segmentInfo
	state *indexBackfillState
}

func runSparseMigration(mode string,
	stores []sparseMigrationStore,
	builder *historyIndexBuilder) SparseMigrationReport {
	report := SparseMigrationReport{
		Mode: mode, StartedAt: time.Now().UTC(),
	}
	gen := builder.beginMigration()
	pacer := newPacedPacer(builder, func() bool {
		return !builder.migrationCurrent(gen)
	})
	for _, store := range stores {
		for i, seg := range store.segs {
			if i == len(store.segs)-1 {
				report.Segments = append(report.Segments,
					SegmentMigrationReport{
						Store: store.name, Segment: seg.name,
						BeforeBytes: seg.size,
						AfterBytes:  seg.size,
						Skipped:     "active segment",
					})
				continue
			}
			if seg.backupSize > 0 {
				report.Segments = append(report.Segments,
					SegmentMigrationReport{
						Store: store.name, Segment: seg.name,
						BeforeBytes: seg.size,
						AfterBytes:  seg.size,
						BackupBytes: seg.backupSize,
						Skipped:     "already migrated (backup present)",
					})
				continue
			}
			if mode == "apply" {
				report.Segments = append(report.Segments,
					applySparseSegment(store.name, store.dir,
						seg, builder, gen, store.state))
			} else {
				report.Segments = append(report.Segments,
					planSparseSegment(store.name, store.dir,
						seg, pacer))
			}
			if !builder.migrationCurrent(gen) {
				report.Error = "cancelled by purge/aggregate"
				report.finish()
				return report
			}
		}
	}
	sort.Slice(report.Segments, func(i, j int) bool {
		if report.Segments[i].Store != report.Segments[j].Store {
			return report.Segments[i].Store <
				report.Segments[j].Store
		}
		return report.Segments[i].Segment <
			report.Segments[j].Segment
	})
	report.finish()
	return report
}

// --- Gated request-file trigger -----------------------------------

type sparseMigrateRequest struct {
	Mode    string `json:"mode"`
	Confirm string `json:"confirm,omitempty"`
}

type sparseMigrationController struct {
	mu      sync.Mutex
	running bool
}

// pollSparseMigrationRequest checks the request file once.
// It returns true when a migration was launched. The
// request file is consumed either way; the report file is
// written atomically when the run finishes (or immediately
// for a refused request).
func pollSparseMigrationRequest(ctrl *sparseMigrationController,
	stores func() []sparseMigrationStore,
	builder *historyIndexBuilder) bool {
	data, err := os.ReadFile(sparseMigrateRequestPath)
	if err != nil {
		return false
	}
	_ = os.Remove(sparseMigrateRequestPath)
	var req sparseMigrateRequest
	report := SparseMigrationReport{
		StartedAt: time.Now().UTC(),
	}
	if err := json.Unmarshal(data, &req); err != nil {
		report.Mode = "dry-run"
		report.Error = "bad request: " + err.Error()
		report.finish()
		writeSparseMigrationReport(report)
		return false
	}
	report.Mode = req.Mode
	if req.Mode != "dry-run" && req.Mode != "apply" {
		report.Error = "mode must be dry-run or apply"
		report.finish()
		writeSparseMigrationReport(report)
		return false
	}
	if req.Mode == "apply" && req.Confirm != sparseMigrateConfirm {
		report.Error = "apply requires confirm=" +
			sparseMigrateConfirm
		report.finish()
		writeSparseMigrationReport(report)
		return false
	}
	ctrl.mu.Lock()
	if ctrl.running {
		ctrl.mu.Unlock()
		report.Error = "migration already running"
		report.finish()
		writeSparseMigrationReport(report)
		return false
	}
	ctrl.running = true
	ctrl.mu.Unlock()
	// Resolve stores on the caller's goroutine (manager
	// state is single-threaded); the run itself is off-tick.
	storeList := stores()
	go func() {
		defer func() {
			ctrl.mu.Lock()
			ctrl.running = false
			ctrl.mu.Unlock()
		}()
		writeSparseMigrationReport(
			runSparseMigration(req.Mode, storeList, builder))
	}()
	return true
}

func writeSparseMigrationReport(report SparseMigrationReport) {
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return
	}
	tmp := sparseMigrateReportPath + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, sparseMigrateReportPath)
}
