package main

import (
	"testing"
	"time"
)

// Purge (2026.12.22u): history ring, retained metadata, and fid
// caches clear together; capability facts (mounts) survive and
// the stores keep working afterwards (collection continues).
func TestPurgeAccumulated(t *testing.T) {
	now := time.Now()
	history := []HistoryPoint{{Time: now}, {Time: now.Add(2 * time.Second)}}
	meta := newMetadataStore()
	meta.mounts = []string{"disk1", "cache"}
	meta.add(MetadataEvent{Time: now, Type: "rename",
		Old: "media/a.mkv", New: "media/b.mkv", Disk: "disk1",
		Source: "shfs (share)", Count: 1})
	w := &metaWatcher{mount: "/mnt/disk1", cache: newFidCache()}
	w.cache.put("k1", "media")
	w.cache.put("k2", "backups")
	if len(meta.events) != 1 || w.cacheLen() != 2 {
		t.Fatalf("setup wrong: meta=%d fid=%d", len(meta.events), w.cacheLen())
	}

	purgeAccumulated(&history, meta, []*metaWatcher{w, nil})

	if history != nil {
		t.Errorf("history not cleared: %v", history)
	}
	if len(meta.events) != 0 || len(meta.windowCounts) != 0 ||
		len(meta.totalCounts) != 0 {
		t.Errorf("metadata not cleared: %+v", meta)
	}
	if len(meta.mounts) != 2 {
		t.Errorf("mounts capability list must survive purge: %v", meta.mounts)
	}
	if w.cacheLen() != 0 {
		t.Errorf("fid cache not cleared: %d", w.cacheLen())
	}
	if _, ok := w.cache.get("k1"); ok {
		t.Error("fid cache still resolves purged key")
	}
	// Stores remain usable: new data accumulates after purge.
	meta.add(MetadataEvent{Time: now, Type: "create",
		Path: "media/c.mkv", Disk: "disk1", Source: "shfs (share)", Count: 1})
	w.cache.put("k3", "media")
	history = append(history, HistoryPoint{Time: now})
	if len(meta.events) != 1 || w.cacheLen() != 1 || len(history) != 1 {
		t.Error("accumulation broken after purge")
	}
	// Nil metadata store must not panic.
	purgeAccumulated(&history, nil, nil)
	if history != nil {
		t.Error("history not cleared with nil meta")
	}
}

func TestComputeDataStats(t *testing.T) {
	t0 := time.Date(2026, 12, 22, 18, 0, 0, 0, time.UTC)
	history := []HistoryPoint{
		{Time: t0, Disks: map[string][2]float64{"disk1": {1, 2}}},
		{Time: t0.Add(60 * time.Second),
			Disks: map[string][2]float64{"disk1": {3, 4}}},
	}
	meta := newMetadataStore()
	meta.add(MetadataEvent{Time: t0, Type: "delete",
		Path: "media/a.mkv", Disk: "disk1", Source: "shfs (share)", Count: 1})
	ds := computeDataStats(history, meta, 7, 123456)
	if ds.HistoryPoints != 2 || ds.HistorySpanSec != 60 ||
		!ds.HistoryOldest.Equal(t0) ||
		!ds.HistoryNewest.Equal(t0.Add(60*time.Second)) {
		t.Errorf("history stats wrong: %+v", ds)
	}
	if ds.HistoryBytes <= 0 || ds.MetadataCount != 1 ||
		ds.FidCacheCount != 7 || ds.StateBytes != 123456 {
		t.Errorf("size/count stats wrong: %+v", ds)
	}
	empty := computeDataStats(nil, nil, 0, 0)
	if empty.HistoryPoints != 0 || empty.HistoryBytes != 0 ||
		empty.HistorySpanSec != 0 || empty.MetadataCount != 0 {
		t.Errorf("empty stats wrong: %+v", empty)
	}
}

// Mover parity naming (2026.12.22u): a named Mover copy also
// appears as a write on parity disks present in the snapshot,
// so parity's graph legend names the cause; no parity disk in
// the snapshot means no parity entry is invented.
func TestHistoryFilesMoverParity(t *testing.T) {
	snap := Snapshot{WindowSec: 2,
		Disks: []DiskRate{{Device: "parity"}, {Device: "disk3"},
			{Device: "cache"}},
		Mover: &MoverState{Active: true, Files: []MoverFile{
			{Rel: "media/example.mkv", From: "cache", To: "disk3",
				RateMBs: 40},
		}},
	}
	files := historyFiles(snap)
	if len(files["parity"]) != 1 || files["parity"][0].Dir != "write" ||
		files["parity"][0].Source != "Mover parity" ||
		files["parity"][0].Rel != "media/example.mkv" {
		t.Errorf("parity mover entry wrong: %+v", files["parity"])
	}
	if len(files["disk3"]) != 1 || files["disk3"][0].Source != "Mover (shfs copy)" {
		t.Errorf("dest mover entry wrong: %+v", files["disk3"])
	}
	snap.Disks = []DiskRate{{Device: "disk3"}, {Device: "cache"}}
	files = historyFiles(snap)
	if _, ok := files["parity"]; ok {
		t.Errorf("parity entry invented without parity disk: %+v", files)
	}
}
