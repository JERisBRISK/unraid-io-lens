package main

import (
	"encoding/binary"
	"testing"
	"time"
)

// buildMetaEvent assembles a synthetic fanotify event with fid info
// records, mirroring the kernel layout verified on Erebor.
func buildMetaEvent(mask uint64, pid int32, recs ...[]byte) []byte {
	metaLen := 24
	total := metaLen
	for _, r := range recs {
		total += len(r)
	}
	buf := make([]byte, total)
	binary.LittleEndian.PutUint32(buf[0:4], uint32(total))
	buf[4] = 3 // FANOTIFY_METADATA_VERSION
	binary.LittleEndian.PutUint16(buf[6:8], uint16(metaLen))
	binary.LittleEndian.PutUint64(buf[8:16], mask)
	binary.LittleEndian.PutUint32(buf[16:20], 0xffffffff) // FAN_NOFD
	binary.LittleEndian.PutUint32(buf[20:24], uint32(pid))
	off := metaLen
	for _, r := range recs {
		copy(buf[off:], r)
		off += len(r)
	}
	return buf
}

func buildFidRecord(typ uint8, handle []byte, name string) []byte {
	recLen := 12 + 8 + len(handle)
	if name != "" {
		recLen += len(name) + 1
	}
	rec := make([]byte, recLen)
	rec[0] = typ
	binary.LittleEndian.PutUint16(rec[2:4], uint16(recLen))
	// fsid bytes 4:12 left zero (synthetic)
	binary.LittleEndian.PutUint32(rec[12:16], uint32(len(handle)))
	binary.LittleEndian.PutUint32(rec[16:20], 1) // handle_type
	copy(rec[20:], handle)
	if name != "" {
		copy(rec[20+len(handle):], name)
	}
	return rec
}

func TestParseMetaRenameEvent(t *testing.T) {
	h := []byte{1, 2, 3, 4, 5, 6, 7, 8}
	buf := buildMetaEvent(fanRename|fanOndir, 4242,
		buildFidRecord(fanInfoOldDFIDName, h, "old-name.mkv"),
		buildFidRecord(fanInfoNewDFIDName, h, "new-name.mkv"),
		buildFidRecord(fanInfoFID, h, ""),
	)
	ev, n, ok := parseMetaEvent(buf)
	if !ok || n != len(buf) || ev.pid != 4242 || len(ev.records) != 3 {
		t.Fatalf("parse: ok=%v n=%d pid=%d recs=%d", ok, n, ev.pid, len(ev.records))
	}
	if ev.records[0].typ != fanInfoOldDFIDName || ev.records[0].name != "old-name.mkv" {
		t.Fatalf("old rec = %+v", ev.records[0])
	}
	if ev.records[1].typ != fanInfoNewDFIDName || ev.records[1].name != "new-name.mkv" {
		t.Fatalf("new rec = %+v", ev.records[1])
	}
	if len(ev.records[0].handle) != 8+len(h) {
		t.Fatalf("handle len = %d", len(ev.records[0].handle))
	}
}

func TestParseMetaCreateDelete(t *testing.T) {
	h := []byte{9, 9, 9, 9}
	for _, mask := range []uint64{fanCreate, fanDelete} {
		buf := buildMetaEvent(mask, 7, buildFidRecord(fanInfoDFIDName, h, "file.txt"))
		ev, _, ok := parseMetaEvent(buf)
		if !ok || len(ev.records) != 1 || ev.records[0].name != "file.txt" {
			t.Fatalf("mask %x: %+v ok=%v", mask, ev, ok)
		}
	}
}

func TestParseMetaMalformed(t *testing.T) {
	h := []byte{1, 2, 3, 4}
	good := buildMetaEvent(fanRename, 1,
		buildFidRecord(fanInfoOldDFIDName, h, "a"),
		buildFidRecord(fanInfoNewDFIDName, h, "b"))
	cases := map[string][]byte{
		"empty":        {},
		"short":        good[:10],
		"truncated":    good[:len(good)-3],
		"zero len":     make([]byte, 24),
		"huge len":     nil,
		"meta>event":   nil,
		"bad rec len":  nil,
		"huge handle":  nil,
		"unknown type": buildMetaEvent(fanCreate, 1, buildFidRecord(99, h, "x")),
	}
	// huge event_len
	b := append([]byte(nil), good...)
	binary.LittleEndian.PutUint32(b[0:4], 0xffffff00)
	cases["huge len"] = b
	// metadata_len beyond event
	b = append([]byte(nil), good...)
	binary.LittleEndian.PutUint16(b[6:8], 0xff00)
	cases["meta>event"] = b
	// record len beyond event
	b = append([]byte(nil), good...)
	binary.LittleEndian.PutUint16(b[24+2:24+4], 0xff00)
	cases["bad rec len"] = b
	// handle_bytes beyond record
	b = append([]byte(nil), good...)
	binary.LittleEndian.PutUint32(b[24+12:24+16], 0xffffff00)
	cases["huge handle"] = b

	for name, buf := range cases {
		ev, _, ok := parseMetaEvent(buf) // must not panic
		if name == "unknown type" {
			if !ok || len(ev.records) != 0 {
				t.Fatalf("%s: ok=%v recs=%d, want ok with 0 records", name, ok, len(ev.records))
			}
			continue
		}
		if ok && len(ev.records) > 0 && name != "bad rec len" && name != "huge handle" {
			t.Fatalf("%s: unexpectedly parsed records %+v", name, ev.records)
		}
	}
	// Random garbage must never panic.
	seed := uint32(12345)
	for i := 0; i < 500; i++ {
		buf := make([]byte, i%300)
		for j := range buf {
			seed = seed*1664525 + 1013904223
			buf[j] = byte(seed >> 24)
		}
		parseMetaEvent(buf)
	}
}

func TestMetadataStoreCoalesceDedupeCap(t *testing.T) {
	s := newMetadataStore()
	now := time.Now()
	base := MetadataEvent{Time: now, Type: "rename", Old: "media/a.mkv",
		New: "media/b.mkv", Disk: "disk1", Source: "shfs (share)", Count: 1, pid: 10}
	s.add(base)
	// Same op on another mount inside dedupe window: dropped.
	dup := base
	dup.Disk = "disk2"
	dup.Time = now.Add(100 * time.Millisecond)
	s.add(dup)
	if len(s.events) != 1 || s.events[0].Count != 1 {
		t.Fatalf("dedupe failed: %+v", s.events)
	}
	// Same op later: coalesces into count.
	again := base
	again.Time = now.Add(3 * time.Second)
	s.add(again)
	if len(s.events) != 1 || s.events[0].Count != 2 {
		t.Fatalf("coalesce failed: %+v", s.events)
	}
	if s.windowCounts["rename"] != 3 {
		t.Fatalf("window counts = %v", s.windowCounts)
	}
	// Cap retained list.
	for i := 0; i < metaCap+20; i++ {
		s.add(MetadataEvent{Time: now.Add(time.Duration(i) * time.Second),
			Type: "create", Path: "sync/f" + itoa(i), Disk: "cache",
			Source: "rsync", Count: 1, pid: 11})
	}
	if len(s.events) != metaCap {
		t.Fatalf("cap: len=%d want %d", len(s.events), metaCap)
	}
	evs := s.snapshotEvents()
	if evs[0].Path != "sync/f"+itoa(metaCap+19) {
		t.Fatalf("newest first: %q", evs[0].Path)
	}
	s.resetWindow()
	if len(s.windowCounts) != 0 || s.totalCounts["create"] != metaCap+20 {
		t.Fatalf("counts after reset: window=%v total=%v", s.windowCounts, s.totalCounts)
	}
}

func TestFidCacheBounded(t *testing.T) {
	c := newFidCache()
	for i := 0; i < metaCacheCap+50; i++ {
		c.put("k"+itoa(i), "media/dir"+itoa(i))
	}
	if len(c.paths) != metaCacheCap {
		t.Fatalf("cache size = %d", len(c.paths))
	}
	if _, ok := c.get("k0"); ok {
		t.Fatal("oldest should be evicted")
	}
	if p, ok := c.get("k" + itoa(metaCacheCap+49)); !ok || p == "" {
		t.Fatal("newest missing")
	}
}

func TestRelToMountAndJoin(t *testing.T) {
	if got := relToMount("/mnt/disk1", "/mnt/disk1/media/Movies"); got != "media/Movies" {
		t.Fatalf("rel = %q", got)
	}
	if got := relToMount("/mnt/cache", "/mnt/cache"); got != "" {
		t.Fatalf("mount root rel = %q", got)
	}
	if got := joinRel("media/Movies", "x.mkv"); got != "media/Movies/x.mkv" {
		t.Fatalf("join = %q", got)
	}
	if got := joinRel("", "x.mkv"); got != "x.mkv" {
		t.Fatalf("join root = %q", got)
	}
	if !isShfsMount(Mount{Path: "/mnt/user", FSType: "fuse.shfs"}) ||
		!isShfsMount(Mount{Path: "/mnt/user"}) ||
		isShfsMount(Mount{Path: "/mnt/disk1", FSType: "xfs"}) {
		t.Fatal("isShfsMount wrong")
	}
}

func TestMetaConvertUnresolvedParent(t *testing.T) {
	// Nonexistent mount: on-demand open fails, name kept with … parent.
	w := &metaWatcher{mount: "/nonexistent/cache", logical: "cache", cache: newFidCache(), captureFilenames: true}
	h := []byte{1, 2, 3, 4}
	buf := buildMetaEvent(fanRename, 999999,
		buildFidRecord(fanInfoOldDFIDName, h, "before.txt"),
		buildFidRecord(fanInfoNewDFIDName, h, "after.txt"))
	raw, _, ok := parseMetaEvent(buf)
	if !ok {
		t.Fatal("parse failed")
	}
	ev, ok := w.convert(raw, time.Now())
	if !ok || ev.Type != "rename" || ev.Old != "…/before.txt" ||
		ev.New != "…/after.txt" || ev.Disk != "cache" {
		t.Fatalf("convert = %+v ok=%v", ev, ok)
	}
	// Cached parent resolves without syscall.
	w.cache.put(string(raw.records[0].fsid[:])+"\x00"+string(raw.records[0].handle), "appdata/scratch")
	ev, ok = w.convert(raw, time.Now())
	if !ok || ev.Old != "appdata/scratch/before.txt" {
		t.Fatalf("cached convert = %+v", ev)
	}
}
