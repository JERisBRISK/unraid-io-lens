package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Legacy zero-filled segment lines for migration tests.
func legacySegmentLines(t *testing.T, records int,
	busy bool) []string {
	t.Helper()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	var lines []string
	for seq := 1; seq <= records; seq++ {
		snap := sparseSyntheticSnap(
			now.Add(time.Duration(seq)*2*time.Second),
			busy, uint64(seq))
		rec := makeRetainedRecord(snap, true)
		rec.Disks = snap.Disks
		rec.Processes = snap.Processes
		data, err := json.Marshal(rec)
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(data, &m); err != nil {
			t.Fatal(err)
		}
		m["boot_epoch"] = json.RawMessage(
			`"` + snap.BootEpoch.Format(time.RFC3339Nano) + `"`)
		m["sequence"] = json.RawMessage(fmt.Sprint(seq))
		m["window_start"] = json.RawMessage(
			`"` + snap.WindowStart.Format(time.RFC3339Nano) + `"`)
		m["window_end"] = json.RawMessage(
			`"` + snap.WindowEnd.Format(time.RFC3339Nano) + `"`)
		// True legacy shape: explicit zero rate fields.
		for _, table := range []string{"disks", "processes"} {
			var rows []map[string]json.RawMessage
			if err := json.Unmarshal(m[table], &rows); err != nil {
				t.Fatal(err)
			}
			for _, row := range rows {
				for _, field := range []string{"read_mbs",
					"write_mbs", "read_iops", "write_iops",
					"util_pct", "block_read_mbs",
					"block_write_mbs"} {
					if _, ok := row[field]; !ok {
						row[field] = json.RawMessage("0")
					}
				}
			}
			encoded, err := json.Marshal(rows)
			if err != nil {
				t.Fatal(err)
			}
			m[table] = encoded
		}
		out, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		lines = append(lines, string(out))
	}
	return lines
}

func writeSegmentLines(t *testing.T, dir, name string,
	lines []string) segmentInfo {
	t.Helper()
	data := strings.Join(lines, "\n") + "\n"
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return segmentInfo{name: name, size: info.Size(),
		newest: info.ModTime()}
}

func TestSparseMigrationDryRunAndApply(t *testing.T) {
	b := newFastIndexBuilder(t)
	dir := t.TempDir()
	sealedName := "segment-20261223T110000.001.jsonl"
	activeName := "segment-20261223T120000.001.jsonl"
	sealed := writeSegmentLines(t, dir, sealedName,
		legacySegmentLines(t, 600, false))
	active := writeSegmentLines(t, dir, activeName,
		legacySegmentLines(t, 5, false))
	if _, err := buildHistoryIndex(dir, sealedName); err != nil {
		t.Fatal(err)
	}
	stores := []sparseMigrationStore{{name: "extended",
		dir: dir, segs: []segmentInfo{sealed, active}}}

	// Dry-run: reports projected saving, touches nothing.
	report := runSparseMigration("dry-run", stores, b)
	if report.Error != "" || len(report.Segments) != 2 {
		t.Fatalf("dry-run report = %+v", report)
	}
	var dry SegmentMigrationReport
	for _, seg := range report.Segments {
		if seg.Segment == sealedName {
			dry = seg
		}
		if seg.Segment == activeName &&
			seg.Skipped != "active segment" {
			t.Fatalf("active not skipped: %+v", seg)
		}
	}
	if !dry.Verified || dry.Applied || dry.Records != 600 ||
		dry.AfterBytes >= dry.BeforeBytes/2 {
		t.Fatalf("dry-run segment = %+v", dry)
	}
	if info, _ := os.Stat(filepath.Join(dir, sealedName)); info.Size() != sealed.size {
		t.Fatal("dry-run modified segment")
	}
	if _, err := os.Stat(filepath.Join(dir,
		sealedName+sparseBackupSuffix)); !os.IsNotExist(err) {
		t.Fatal("dry-run created backup")
	}
	t.Logf("idle corpus dry-run: %d -> %d bytes (%.1f%% saved)",
		report.BeforeBytes, report.AfterBytes,
		report.PercentSaved)

	// Apply: atomic replace, backup kept, index rebuilt.
	var state indexBackfillState
	state.builder = b
	stores[0].state = &state
	report = runSparseMigration("apply", stores, b)
	var applied SegmentMigrationReport
	for _, seg := range report.Segments {
		if seg.Segment == sealedName {
			applied = seg
		}
	}
	if !applied.Applied || !applied.Verified ||
		!applied.IndexQueued ||
		applied.BackupBytes != sealed.size {
		t.Fatalf("apply segment = %+v report=%+v",
			applied, report)
	}
	info, err := os.Stat(filepath.Join(dir, sealedName))
	if err != nil || info.Size() != applied.AfterBytes {
		t.Fatalf("migrated size = %v err=%v", info, err)
	}
	if !info.ModTime().Equal(sealed.newest) {
		t.Fatal("migration did not preserve mtime")
	}
	backup, err := os.Stat(filepath.Join(dir,
		sealedName+sparseBackupSuffix))
	if err != nil || backup.Size() != sealed.size {
		t.Fatalf("backup = %v err=%v", backup, err)
	}
	if _, err := os.Stat(filepath.Join(dir,
		sealedName+sparseMigrateTmpSuffix)); !os.IsNotExist(err) {
		t.Fatal("temp left behind")
	}
	// Migrated records verify against the backup originals.
	legacy, err := readSegmentRecords(filepath.Join(dir,
		sealedName+sparseBackupSuffix))
	if err != nil {
		t.Fatal(err)
	}
	migrated, err := readSegmentRecords(
		filepath.Join(dir, sealedName))
	if err != nil {
		t.Fatal(err)
	}
	if err := verifySparseEquivalence(legacy, migrated); err != nil {
		t.Fatal(err)
	}
	if len(migrated[0].DiskRoster) != 8 {
		t.Fatalf("roster not stamped: %+v", migrated[0])
	}
	// Index rebuild queued on the builder completes and
	// validates against the migrated segment.
	waitBuilderIdle(t, b)
	if err := validateHistoryIndex(dir, sealedName,
		info.Size(), info.ModTime().Unix()); err != nil {
		t.Fatalf("rebuilt index invalid: %v", err)
	}

	// Re-apply is a no-op skip (backup present).
	sealed2 := sealed
	sealed2.size = info.Size()
	sealed2.backupSize = backup.Size()
	stores[0].segs = []segmentInfo{sealed2, active}
	report = runSparseMigration("apply", stores, b)
	for _, seg := range report.Segments {
		if seg.Segment == sealedName &&
			!strings.Contains(seg.Skipped, "already migrated") {
			t.Fatalf("re-apply not skipped: %+v", seg)
		}
	}

	// Rollback restores the original bytes, consumes backup.
	if err := rollbackSparseSegment(dir, sealedName, b,
		&state); err != nil {
		t.Fatal(err)
	}
	info, err = os.Stat(filepath.Join(dir, sealedName))
	if err != nil || info.Size() != sealed.size {
		t.Fatalf("rollback size = %v err=%v", info, err)
	}
	if _, err := os.Stat(filepath.Join(dir,
		sealedName+sparseBackupSuffix)); !os.IsNotExist(err) {
		t.Fatal("rollback left backup")
	}
	waitBuilderIdle(t, b)
}

func TestSparseMigrationVerifyFailureLeavesOriginal(t *testing.T) {
	b := newFastIndexBuilder(t)
	dir := t.TempDir()
	name := "segment-20261223T110000.001.jsonl"
	// Unknown field: migration must refuse to rewrite a
	// segment it cannot fully account for.
	lines := legacySegmentLines(t, 3, false)
	lines[1] = strings.Replace(lines[1], `"v":1`,
		`"v":1,"mystery_field":true`, 1)
	seg := writeSegmentLines(t, dir, name, lines)
	active := writeSegmentLines(t, dir,
		"segment-20261223T120000.001.jsonl",
		legacySegmentLines(t, 1, false))
	report := runSparseMigration("apply",
		[]sparseMigrationStore{{name: "extended", dir: dir,
			segs: []segmentInfo{seg, active}}}, b)
	var got SegmentMigrationReport
	for _, s := range report.Segments {
		if s.Segment == name {
			got = s
		}
	}
	if got.Applied || got.Error == "" {
		t.Fatalf("expected refusal, got %+v", got)
	}
	info, err := os.Stat(filepath.Join(dir, name))
	if err != nil || info.Size() != seg.size {
		t.Fatalf("original touched: %v %v", info, err)
	}
	if _, err := os.Stat(filepath.Join(dir,
		name+sparseBackupSuffix)); !os.IsNotExist(err) {
		t.Fatal("backup created on failure")
	}
	if _, err := os.Stat(filepath.Join(dir,
		name+sparseMigrateTmpSuffix)); !os.IsNotExist(err) {
		t.Fatal("temp left on failure")
	}
}

func TestSparseMigrationCancelledByInvalidateAll(t *testing.T) {
	b := newFastIndexBuilder(t)
	dir := t.TempDir()
	name := "segment-20261223T110000.001.jsonl"
	seg := writeSegmentLines(t, dir, name,
		legacySegmentLines(t, 10, false))
	gen := b.beginMigration()
	b.invalidateAll() // purge/aggregate
	report := applySparseSegment("extended", dir, seg, b, gen,
		nil)
	if report.Applied || report.Error == "" {
		t.Fatalf("cancelled migration applied: %+v", report)
	}
	info, err := os.Stat(filepath.Join(dir, name))
	if err != nil || info.Size() != seg.size {
		t.Fatalf("original touched: %v %v", info, err)
	}
}

func TestSparseMigrationRequestGate(t *testing.T) {
	dir := t.TempDir()
	oldReq, oldReport := sparseMigrateRequestPath,
		sparseMigrateReportPath
	sparseMigrateRequestPath = filepath.Join(dir, "req.json")
	sparseMigrateReportPath = filepath.Join(dir, "report.json")
	t.Cleanup(func() {
		sparseMigrateRequestPath = oldReq
		sparseMigrateReportPath = oldReport
	})
	b := newFastIndexBuilder(t)
	ctrl := &sparseMigrationController{}
	stores := func() []sparseMigrationStore { return nil }

	// Apply without confirm is refused, report written.
	if err := os.WriteFile(sparseMigrateRequestPath,
		[]byte(`{"mode":"apply"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if pollSparseMigrationRequest(ctrl, stores, b) {
		t.Fatal("unconfirmed apply launched")
	}
	data, err := os.ReadFile(sparseMigrateReportPath)
	if err != nil || !strings.Contains(string(data),
		"confirm=") {
		t.Fatalf("refusal report = %s err=%v", data, err)
	}
	if _, err := os.Stat(sparseMigrateRequestPath); !os.IsNotExist(err) {
		t.Fatal("request not consumed")
	}
	// Dry-run launches.
	if err := os.WriteFile(sparseMigrateRequestPath,
		[]byte(`{"mode":"dry-run"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !pollSparseMigrationRequest(ctrl, stores, b) {
		t.Fatal("dry-run not launched")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		data, err = os.ReadFile(sparseMigrateReportPath)
		if err == nil && strings.Contains(string(data),
			`"mode": "dry-run"`) &&
			!strings.Contains(string(data), "confirm=") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("dry-run report never landed: %s", data)
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Join the migration goroutine before path cleanup.
	for {
		ctrl.mu.Lock()
		running := ctrl.running
		ctrl.mu.Unlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("migration goroutine never finished")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Synthetic idle corpus reduction for release/forum numbers:
// 1 day at 2s cadence would be 43200 records; measure 3600
// (2h) and extrapolate in the log.
func TestSparseIdleCorpusReduction(t *testing.T) {
	lines := legacySegmentLines(t, 3600, false)
	var before int64
	for _, line := range lines {
		before += int64(len(line)) + 1
	}
	dir := t.TempDir()
	name := "segment-20261223T110000.001.jsonl"
	seg := writeSegmentLines(t, dir, name, lines)
	active := writeSegmentLines(t, dir,
		"segment-20261223T120000.001.jsonl",
		legacySegmentLines(t, 1, false))
	b := newFastIndexBuilder(t)
	report := runSparseMigration("dry-run",
		[]sparseMigrationStore{{name: "extended", dir: dir,
			segs: []segmentInfo{seg, active}}}, b)
	if report.Error != "" {
		t.Fatalf("report = %+v", report)
	}
	t.Logf("idle corpus 3600 records: %d -> %d bytes "+
		"(%.1f%% saved); per day x12: %.1fMB -> %.1fMB",
		report.BeforeBytes, report.AfterBytes,
		report.PercentSaved,
		float64(report.BeforeBytes)*12/1e6,
		float64(report.AfterBytes)*12/1e6)
	if report.PercentSaved < 85 {
		t.Fatalf("idle saving only %.1f%%", report.PercentSaved)
	}
}

func BenchmarkSparseMigrationDryRun(b *testing.B) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	var records []retainedRecord
	for seq := 1; seq <= 1800; seq++ {
		snap := sparseSyntheticSnap(
			now.Add(time.Duration(seq)*2*time.Second),
			false, uint64(seq))
		rec := makeRetainedRecord(snap, true)
		rec.Disks = snap.Disks
		rec.Processes = snap.Processes
		records = append(records, rec)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sparse, err := sparseTransformRecords(records, nil)
		if err != nil {
			b.Fatal(err)
		}
		if err := verifySparseEquivalence(records, sparse); err != nil {
			b.Fatal(err)
		}
		data, err := marshalSparseRecords(sparse, nil)
		if err != nil {
			b.Fatal(err)
		}
		b.ReportMetric(float64(len(data)), "after-bytes")
	}
}
