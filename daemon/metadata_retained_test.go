package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func metaTick(t *testing.T, s *metadataStore) (Snapshot, retainedRecord) {
	t.Helper()
	snap := buildSnapshot(newAggregator(), s, nil, nil, 2, 10, 0, nil)
	return snap, makeRetainedRecord(snap, true)
}

func TestRetainedMetadataNoRepeatsAndDeltaCounts(t *testing.T) {
	s := newMetadataStore()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	ev := MetadataEvent{Time: now, Type: "rename", Old: "media/a.mkv",
		New: "media/b.mkv", Disk: "disk1", Source: "shfs (share)", Count: 1, pid: 10}
	s.add(ev)
	ev.Time = now.Add(3 * time.Second)
	s.add(ev) // coalesces live to Count=2; retained delta this tick = 2

	snap, rec := metaTick(t, s)
	if len(snap.Metadata) != 1 || snap.Metadata[0].Count != 2 {
		t.Fatalf("live recent list changed: %+v", snap.Metadata)
	}
	if len(rec.Metadata) != 1 || rec.Metadata[0].Count != 2 {
		t.Fatalf("first retained delta wrong: %+v", rec.Metadata)
	}
	if rec.MetadataSeqFrom != 1 || rec.MetadataSeqTo != 2 {
		t.Fatalf("seq range = %d..%d, want 1..2", rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
	if b, _ := json.Marshal(snap); strings.Contains(string(b), "retainedMetadata") {
		t.Fatalf("retained delta leaked into state JSON: %s", b)
	}

	// Next tick with no new events: live list still shows recent-50,
	// retained record must be empty, not a repeat.
	snap, rec = metaTick(t, s)
	if len(snap.Metadata) != 1 {
		t.Fatalf("live recent list should persist: %+v", snap.Metadata)
	}
	if len(rec.Metadata) != 0 || rec.MetadataSeqFrom != 0 || rec.MetadataSeqTo != 0 {
		t.Fatalf("retained repeated old metadata: %+v seq %d..%d",
			rec.Metadata, rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}

	// One more identical occurrence: retained delta is 1, even though
	// live coalesced total is now 3.
	ev.Time = now.Add(6 * time.Second)
	s.add(ev)
	snap, rec = metaTick(t, s)
	if snap.Metadata[0].Count != 3 {
		t.Fatalf("live total = %d, want 3", snap.Metadata[0].Count)
	}
	if len(rec.Metadata) != 1 || rec.Metadata[0].Count != 1 {
		t.Fatalf("retained delta should be 1: %+v", rec.Metadata)
	}
	if rec.MetadataSeqFrom != 3 || rec.MetadataSeqTo != 3 {
		t.Fatalf("seq range = %d..%d, want 3..3", rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
}

func TestRetainedMetadataBurstBeyondRecentCap(t *testing.T) {
	s := newMetadataStore()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	for i := 0; i < 120; i++ {
		s.add(MetadataEvent{Time: now.Add(time.Duration(i) * time.Millisecond),
			Type: "create", Path: fmt.Sprintf("sync/f%03d", i), Disk: "cache",
			Source: "rsync", Count: 1, pid: 11})
	}
	snap, rec := metaTick(t, s)
	if len(snap.Metadata) != metaCap {
		t.Fatalf("live cap = %d, want %d", len(snap.Metadata), metaCap)
	}
	if len(rec.Metadata) != 120 {
		t.Fatalf("retained burst = %d, want 120", len(rec.Metadata))
	}
	if rec.MetadataSeqFrom != 1 || rec.MetadataSeqTo != 120 {
		t.Fatalf("seq range = %d..%d", rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
	// Filenames-off aggregates derive from new events only.
	s.add(MetadataEvent{Time: now.Add(time.Second), Type: "delete",
		Path: "sync/gone", Disk: "cache", Source: "rsync", Count: 1, pid: 11})
	snap = buildSnapshot(newAggregator(), s, nil, nil, 2, 10, 0, nil)
	off := makeRetainedRecord(snap, false)
	if len(off.MetaAgg) != 1 || off.MetaAgg[0].Type != "delete" || off.MetaAgg[0].Count != 1 {
		t.Fatalf("filenames-off meta agg should be new-only delete=1: %+v", off.MetaAgg)
	}
}

func TestRetainedMetadataQueueBoundAndPurge(t *testing.T) {
	s := newMetadataStore()
	s.pendingCap = 3
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	for i := 0; i < 5; i++ {
		s.add(MetadataEvent{Time: now, Type: "create",
			Path: fmt.Sprintf("sync/f%d", i), Disk: "cache",
			Source: "rsync", Count: 1, pid: 11})
	}
	snap, rec := metaTick(t, s)
	if len(rec.Metadata) != 3 || rec.MetadataTruncated != 2 {
		t.Fatalf("bound wrong: retained=%d truncated=%d", len(rec.Metadata), rec.MetadataTruncated)
	}
	if snap.MetadataDropped != 2 {
		t.Fatalf("snapshot diagnostics metadata_dropped=%d, want 2", snap.MetadataDropped)
	}
	if rec.MetadataSeqFrom != 1 || rec.MetadataSeqTo != 5 {
		t.Fatalf("seq should cover drops too: %d..%d", rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}

	// Purge clears queue and watermark: queued-but-undrained events
	// never appear. Sequence does not restart: event identity is
	// monotonic for the daemon boot.
	s.add(MetadataEvent{Time: now, Type: "create", Path: "sync/queued",
		Disk: "cache", Source: "rsync", Count: 1, pid: 11})
	s.purge()
	_, rec = metaTick(t, s)
	if len(rec.Metadata) != 0 || rec.MetadataSeqFrom != 0 {
		t.Fatalf("purge left queued metadata: %+v", rec.Metadata)
	}
	s.add(MetadataEvent{Time: now, Type: "create", Path: "sync/after",
		Disk: "cache", Source: "rsync", Count: 1, pid: 11})
	_, rec = metaTick(t, s)
	if len(rec.Metadata) != 1 || rec.MetadataSeqFrom != 7 || rec.MetadataSeqTo != 7 ||
		rec.Metadata[0].EventSequence != 7 ||
		rec.Metadata[0].CaptureCorrelationID == "" ||
		rec.Metadata[0].CaptureCorrelationID != rec.CorrelationID {
		t.Fatalf("post-purge seq wrong: %+v %d..%d", rec.Metadata,
			rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
}

func TestPurgePendingRetainedPreservesLiveMetadata(t *testing.T) {
	s := newMetadataStore()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	s.add(MetadataEvent{Time: now, Type: "create", Path: "sync/queued",
		Disk: "cache", Source: "rsync", Count: 1, pid: 11})
	s.purgePendingRetained()
	if len(s.events) != 1 || s.totalCounts["create"] != 1 ||
		s.windowCounts["create"] != 1 {
		t.Fatalf("live metadata not preserved: events=%d total=%v window=%v",
			len(s.events), s.totalCounts, s.windowCounts)
	}
	_, rec := metaTick(t, s)
	if len(rec.Metadata) != 0 || rec.MetadataSeqFrom != 0 ||
		rec.MetadataSeqTo != 0 {
		t.Fatalf("queued delta survived extended purge: %+v %d..%d",
			rec.Metadata, rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
	s.add(MetadataEvent{Time: now, Type: "create", Path: "sync/after",
		Disk: "cache", Source: "rsync", Count: 1, pid: 11})
	_, rec = metaTick(t, s)
	if len(rec.Metadata) != 1 || rec.MetadataSeqFrom != 2 ||
		rec.MetadataSeqTo != 2 {
		t.Fatalf("sequence should continue after extended purge: %+v %d..%d",
			rec.Metadata, rec.MetadataSeqFrom, rec.MetadataSeqTo)
	}
}
