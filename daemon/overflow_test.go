package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func overflowEvent(path string, pid int32, mask uint64) FileEvent {
	return FileEvent{Time: time.Now(), Mount: "/mnt/disk1", Logical: "disk1",
		Path: "/mnt/disk1/" + path, PID: pid, Mask: mask}
}

func TestOverflowAggregation(t *testing.T) {
	a := newAggregator()
	a.capEntries = 2
	a.add(overflowEvent("a/one", 10, fanAccess))
	a.add(overflowEvent("a/two", 10, fanAccess))
	// Refused: same key twice (distinct counts once), another key.
	a.add(overflowEvent("media/movie.mkv", 42, fanAccess|fanOpen))
	a.add(overflowEvent("media/movie.mkv", 42, fanModify))
	a.add(overflowEvent("media/other.mkv", 42, fanAccess))
	if a.droppedSampled != 3 {
		t.Fatalf("sampled_dropped=%d want 3", a.droppedSampled)
	}
	ov := a.overflowSnapshot()
	if len(ov) != 1 {
		t.Fatalf("overflow groups=%d want 1: %+v", len(ov), ov)
	}
	g := ov[0]
	if g.Disk != "disk1" || g.PID != 42 || g.Dir != "/media" ||
		g.Events != 3 || g.Reads != 2 || g.Writes != 1 || g.Opens != 1 ||
		g.Distinct != 2 {
		t.Fatalf("bad overflow group %+v", g)
	}
}

func TestOverflowDirectoryCapOther(t *testing.T) {
	a := newAggregator()
	a.capEntries = 1
	a.overflowDirCap = 2
	a.add(overflowEvent("seed", 1, fanAccess))
	for i := 0; i < 5; i++ {
		a.add(overflowEvent(fmt.Sprintf("dir%d/f", i), 7, fanAccess))
	}
	if len(a.overflowDirs) > 2 {
		t.Fatalf("dirs tracked=%d exceeds cap", len(a.overflowDirs))
	}
	foundOther := false
	for _, g := range a.overflowSnapshot() {
		if g.Dir == "other" {
			foundOther = true
			if g.Events != 3 {
				t.Fatalf("other events=%d want 3", g.Events)
			}
		}
	}
	if !foundOther {
		t.Fatal("no other directory bucket")
	}
}

func TestOverflowGroupAndDistinctBounds(t *testing.T) {
	a := newAggregator()
	a.capEntries = 1
	a.overflowCap = 4
	a.overflowKeyCap = 3
	a.add(overflowEvent("seed", 1, fanAccess))
	for i := 0; i < 50; i++ {
		a.add(overflowEvent(fmt.Sprintf("d/f%d", i), int32(100+i), fanAccess))
	}
	if len(a.overflow) > 4 {
		t.Fatalf("groups=%d exceeds cap", len(a.overflow))
	}
	if len(a.overflowKeys) > 3 {
		t.Fatalf("distinct hashes=%d exceeds cap", len(a.overflowKeys))
	}
	lower := false
	for _, g := range a.overflowSnapshot() {
		lower = lower || g.DistinctLowerBound
	}
	if !lower {
		t.Fatal("distinct lower-bound flag not set")
	}
}

func TestOverflowSnapshotAndRetained(t *testing.T) {
	a := newAggregator()
	a.capEntries = 1
	a.add(overflowEvent("seed", 1, fanAccess))
	a.add(overflowEvent("secret-dir/file.mkv", 42, fanAccess))
	snap := buildSnapshot(a, newMetadataStore(), nil, nil, 2, 10, 0, nil)
	if snap.SampledDropped != 1 || len(snap.Overflow) != 1 {
		t.Fatalf("snapshot sampled=%d overflow=%+v", snap.SampledDropped, snap.Overflow)
	}
	b, _ := json.Marshal(snap)
	if !strings.Contains(string(b), `"overflow"`) ||
		!strings.Contains(string(b), `"sampled_dropped":1`) {
		t.Fatalf("snapshot JSON missing overflow: %s", b)
	}
	rec := makeRetainedRecord(snap, true)
	if len(rec.Overflow) != 1 || rec.Overflow[0].Dir != "/secret-dir" {
		t.Fatalf("retained overflow %+v", rec.Overflow)
	}
	off := makeRetainedRecord(snap, false)
	if len(off.Overflow) != 1 || off.Overflow[0].Dir != "" ||
		off.Overflow[0].PID != 0 || off.Overflow[0].Disk != "disk1" {
		t.Fatalf("filenames-off overflow %+v", off.Overflow)
	}
	snap.Overflow[0].Process = "SMB 192.0.2.25 (alex)"
	off2 := makeRetainedRecord(snap, false)
	if len(off2.Overflow) != 1 || off2.Overflow[0].Process != "smbd" {
		t.Fatalf("filenames-off process not stripped: %+v", off2.Overflow)
	}
	ob, _ := json.Marshal(off2)
	if strings.Contains(string(ob), "secret-dir") ||
		strings.Contains(string(ob), "192.0.2.25") ||
		strings.Contains(string(ob), "alex") {
		t.Fatalf("filenames-off leaked directory: %s", ob)
	}
}
