package main

import (
	"encoding/json"
	"hash/maphash"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func assertNoLeaks(t *testing.T, label string, b []byte, leaks ...string) {
	t.Helper()
	for _, leak := range leaks {
		if strings.Contains(string(b), leak) {
			t.Errorf("%s leaks %q: %s", label, leak, b)
		}
	}
}

func TestNormalizeFilenamePolicy(t *testing.T) {
	for _, tc := range []struct {
		capture, retained, wantCapture, wantRetained bool
	}{
		{false, false, false, false}, // aggregates everywhere
		{false, true, false, false},  // invalid -> retain off
		{true, false, true, false},   // full live, aggregate extended
		{true, true, true, true},     // full everywhere
	} {
		capture, retained := normalizeFilenamePolicy(tc.capture, tc.retained)
		if capture != tc.wantCapture || retained != tc.wantRetained {
			t.Errorf("normalize(%v,%v) = %v,%v want %v,%v",
				tc.capture, tc.retained, capture, retained,
				tc.wantCapture, tc.wantRetained)
		}
	}
	// Retained manager defensively normalizes the invalid state.
	m := newRetainedManager(retainedConfig{
		DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01,
		CaptureFilenames: false, Filenames: true,
	})
	if m.cfg.CaptureFilenames || m.cfg.Filenames {
		t.Errorf("manager policy not normalized: %+v", m.cfg)
	}
	st, _, _ := m.context(nil)
	if st.CaptureFilenames || st.Filenames || st.RetainedFilenames {
		t.Errorf("stats policy wrong: %+v", st)
	}
	// Capture on preserves retained off (existing live-full /
	// extended-aggregate behavior).
	m = newRetainedManager(retainedConfig{
		DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01,
		CaptureFilenames: true, Filenames: false,
	})
	if !m.cfg.CaptureFilenames || m.cfg.Filenames {
		t.Errorf("capture-on/retain-off not preserved: %+v", m.cfg)
	}
}

func captureOffSnapshot(t *testing.T) (Snapshot, *aggregator, *metadataStore) {
	t.Helper()
	seed := maphash.MakeSeed()
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	agg := newAggregatorWithCapture(false, seed)
	add := func(e FileEvent, n int) {
		for i := 0; i < n; i++ {
			agg.add(e)
		}
	}
	// SMB stream: share layer smbd + disk layer shfs, same file.
	add(FileEvent{Time: now, Mount: "/mnt/user", Class: "share",
		Logical: "user", Path: "/mnt/user/media/secret-title.mkv",
		PID: 4242, Mask: fanAccess, source: "smbd"}, 3)
	add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/media/secret-title.mkv",
		PID: 777, Mask: fanAccess, source: "shfs"}, 5)
	// Direct write on cache by rsync.
	add(FileEvent{Time: now, Mount: "/mnt/cache", Class: "pool",
		Logical: "cache", Path: "/mnt/cache/media/new-secret.mkv",
		PID: 888, Mask: fanModify, source: "rsync"}, 2)
	// Share-layer-only read (no disk layer in window).
	add(FileEvent{Time: now, Mount: "/mnt/user", Class: "share",
		Logical: "user", Path: "/mnt/user/sync/only-secret.bin",
		PID: 4242, Mask: fanAccess, source: "smbd"}, 2)
	// Mount-root noise, dropped pid0, unresolved path.
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1", PID: 999,
		Mask: fanAccess | fanOndir, source: "emhttpd"})
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/media/secret-title.mkv",
		PID: 0, Mask: fanAccess, source: "kernel"})
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "", PID: 4242, Mask: fanAccess,
		source: "smbd"})

	meta := newMetadataStoreWithCapture(false, seed)
	meta.add(MetadataEvent{Time: now, Type: "rename",
		Old: "media/secret-title.mkv", New: "media/renamed-secret.mkv",
		Disk: "disk1", Source: "SMB 192.0.2.9 (alex)", Count: 1, pid: 4242})
	meta.add(MetadataEvent{Time: now.Add(time.Second), Type: "rename",
		Old: "media/other-secret.mkv", New: "media/other-renamed.mkv",
		Disk: "disk1", Source: "smbd", Count: 1, pid: 4242})
	meta.add(MetadataEvent{Time: now.Add(2 * time.Second), Type: "create",
		Path: "sync/created-secret.txt", Disk: "cache",
		Source: "rsync", Count: 1, pid: 888, Dir: true})

	// SMB cache: full status scrubbed to access counts.
	smbCached.mu.Lock()
	smbCached.captureFilenames = false
	smbCached.st = SMBStatus{}
	smbCached.clients = map[int]SMBClient{
		4242: {Client: "192.0.2.9", User: "alex"},
		4243: {Client: "192.0.2.10", User: "sam"},
	}
	smbCached.aggregate = aggregateSMBOpen([]SMBOpenFile{
		{Share: "media", Rel: "media/secret-title.mkv",
			Client: "192.0.2.9", User: "alex", PID: 4242, Access: "R"},
		{Share: "media", Rel: "media/secret-title.mkv",
			Client: "192.0.2.9", User: "alex", PID: 4242, Access: "R"},
		{Share: "media", Rel: "media/other-secret.mkv",
			Client: "192.0.2.10", User: "sam", PID: 4243, Access: "R"},
		{Share: "sync", Rel: "sync/created-secret.txt",
			Client: "192.0.2.9", User: "alex", PID: 4242, Access: "RW"},
	})
	smbCached.ok = true
	smbCached.mu.Unlock()
	t.Cleanup(func() {
		smbCached.mu.Lock()
		smbCached.captureFilenames = true
		smbCached.st = SMBStatus{}
		smbCached.aggregate = nil
		smbCached.clients = nil
		smbCached.ok = false
		smbCached.mu.Unlock()
	})

	// Process baseline: pid identity survives redaction.
	baseline := newProcBaseline(seed)
	baseline.byPID[111] = ProcIO{PID: 111, Comm: "smbd", RChar: 1_000_000}
	baseline.byPID[112] = ProcIO{PID: 112, Comm: "smbd", RChar: 2_000_000}
	baseline.byPID[222] = ProcIO{PID: 222, Comm: "rsync", WChar: 1_000_000}
	scanner := func(comms map[string]bool) []procObservation {
		var out []procObservation
		for _, obs := range []procObservation{
			{pid: 111, comm: "smbd", io: ProcIO{Comm: "smbd", RChar: 3_000_000}},
			{pid: 112, comm: "smbd", io: ProcIO{Comm: "smbd", RChar: 4_000_000}},
			{pid: 222, comm: "rsync", io: ProcIO{Comm: "rsync", WChar: 5_000_000}},
		} {
			if comms[obs.comm] {
				out = append(out, obs)
			}
		}
		return out
	}
	snap := buildSnapshotWithBaseline(agg, meta, nil, baseline,
		2, 10, 0, nil, scanner)
	snap.Time = now
	snap.RetainedFilenames = false
	return snap, agg, meta
}

func TestCaptureOffSnapshotHistoryMetadataSMBProcess(t *testing.T) {
	snap, agg, _ := captureOffSnapshot(t)
	if len(agg.files) != 0 {
		t.Fatalf("capture-off aggregator stored files: %d", len(agg.files))
	}
	if len(agg.pids) == 0 {
		t.Error("capture-off aggregator lost accessor pids")
	}
	for key := range agg.eventsByMount {
		if strings.Contains(key, "secret") {
			t.Errorf("events_by_mount key leaks filename: %q", key)
		}
	}
	if snap.CaptureFilenames || snap.RetainedFilenames {
		t.Errorf("snapshot policy wrong: capture=%v retained=%v",
			snap.CaptureFilenames, snap.RetainedFilenames)
	}
	if snap.Noise != 1 || snap.DroppedPID0 != 1 || agg.droppedNoPath != 1 {
		t.Errorf("noise/dropped wrong: noise=%d pid0=%d nopath=%d",
			snap.Noise, snap.DroppedPID0, agg.droppedNoPath)
	}
	// Reads: disk1/read/media/SMB client (joined disk counts,
	// files=1) and share-only sync read. Writes: cache/rsync.
	var diskRead, shareRead *JoinedRow
	for _, r := range snap.Reads {
		if len(r.Disks) == 1 && r.Disks[0] == "disk1" {
			diskRead = r
		}
		if len(r.Disks) == 0 {
			shareRead = r
		}
	}
	if diskRead == nil || diskRead.Rel != "[REDACTED]" ||
		diskRead.Share != "media" || !diskRead.Aggregate ||
		diskRead.Direction != "read" || diskRead.Files != 1 ||
		diskRead.Reads != 5 || len(diskRead.Sources) != 1 ||
		diskRead.Sources[0] != "SMB 192.0.2.9 (alex)" || diskRead.Dir {
		t.Errorf("disk read group wrong: %+v", diskRead)
	}
	if shareRead == nil || shareRead.Share != "sync" ||
		shareRead.Reads != 2 || shareRead.Files != 1 ||
		len(shareRead.Sources) != 1 ||
		shareRead.Sources[0] != "SMB 192.0.2.9 (alex)" {
		t.Errorf("share-only read group wrong: %+v", shareRead)
	}
	if len(snap.Writes) != 1 || snap.Writes[0].Disks[0] != "cache" ||
		snap.Writes[0].Share != "media" ||
		snap.Writes[0].Sources[0] != "rsync" ||
		snap.Writes[0].Writes != 2 || snap.Writes[0].Files != 1 ||
		snap.Writes[0].Direction != "write" {
		t.Errorf("write group wrong: %+v", snap.Writes)
	}
	// Metadata collapsed by disk/type/source/pid, names redacted.
	// The two renames share source identity after the first
	// event's SMB label is preserved and the second is bare
	// smbd, so they are distinct identity groups.
	if len(snap.Metadata) != 3 {
		t.Fatalf("metadata groups = %+v", snap.Metadata)
	}
	for _, m := range snap.Metadata {
		if !m.Aggregate {
			t.Errorf("metadata not aggregate: %+v", m)
		}
		if m.Type == "rename" {
			if m.Old != "[REDACTED]" || m.New != "[REDACTED]" ||
				m.Count != 1 || m.PID != 4242 || m.Disk != "disk1" ||
				(m.Source != "SMB 192.0.2.9 (alex)" && m.Source != "smbd") {
				t.Errorf("rename group wrong: %+v", m)
			}
		}
		if m.Type == "create" && (m.Path != "[REDACTED]" ||
			m.Count != 1 || m.Source != "rsync" || m.PID != 888 || !m.Dir) {
			t.Errorf("create group wrong: %+v", m)
		}
	}
	// SMB collapsed by client/user/share/pid/access; only
	// the file path is redacted. Two identical media/R opens
	// collapse to count=2; other identity rows stay distinct.
	if len(snap.SMBOpen) != 3 {
		t.Fatalf("smb groups = %+v", snap.SMBOpen)
	}
	for _, f := range snap.SMBOpen {
		if f.Rel != "[REDACTED]" || f.Share == "" ||
			f.Client == "" || f.User == "" || f.PID == 0 ||
			!f.Aggregate {
			t.Errorf("smb group wrong: %+v", f)
		}
		if f.Client == "192.0.2.9" && f.Share == "media" &&
			f.Access == "R" && f.Count != 2 {
			t.Errorf("smb collapsed count = %d, want 2", f.Count)
		}
	}
	// Processes per pid, identity preserved.
	if len(snap.Processes) != 3 {
		t.Fatalf("processes = %+v", snap.Processes)
	}
	procs := map[int32]ProcRate{}
	for _, p := range snap.Processes {
		procs[p.PID] = p
		if p.PID == 0 || !p.Aggregate || p.Count != 1 {
			t.Errorf("process identity wrong: %+v", p)
		}
	}
	if procs[111].Comm != "smbd" || procs[111].ReadMBs != 1 ||
		procs[112].Comm != "smbd" || procs[112].ReadMBs != 1 ||
		procs[222].Comm != "rsync" || procs[222].WriteMBs != 2 {
		t.Errorf("process rates wrong: %+v", procs)
	}
	if snap.nextBaseline == nil || len(snap.nextBaseline.byPID) != 3 {
		t.Errorf("next baseline wrong: %+v", snap.nextBaseline)
	}
	// History labels are redacted aggregate groups per disk.
	snap.Disks = []DiskRate{{Device: "disk1"}, {Device: "cache"}}
	hp := historyPoint(snap)
	if len(hp.Files["disk1"]) != 1 ||
		hp.Files["disk1"][0].Rel != "[REDACTED]" ||
		!hp.Files["disk1"][0].Aggregate ||
		hp.Files["disk1"][0].Files != 1 ||
		hp.Files["disk1"][0].Share != "media" ||
		hp.Files["disk1"][0].Source != "SMB 192.0.2.9 (alex)" ||
		hp.Files["disk1"][0].Evs != 2.5 {
		t.Errorf("history disk1 wrong: %+v", hp.Files["disk1"])
	}
	if len(hp.Files["cache"]) != 1 ||
		hp.Files["cache"][0].Rel != "[REDACTED]" ||
		hp.Files["cache"][0].Source != "rsync" {
		t.Errorf("history cache wrong: %+v", hp.Files["cache"])
	}
	b, _ := json.Marshal(snap)
	assertNoLeaks(t, "snapshot", b,
		"secret", "media/", "sync/")
	if !strings.Contains(string(b), "192.0.2.9") ||
		!strings.Contains(string(b), `"share":"media"`) ||
		!strings.Contains(string(b), `"pid":4242`) {
		t.Errorf("snapshot lost non-filename identity: %s", b)
	}
	if !strings.Contains(string(b), "[REDACTED]") ||
		!strings.Contains(string(b), `"capture_filenames":false`) ||
		!strings.Contains(string(b), `"retained_filenames":false`) {
		t.Errorf("snapshot missing redacted/policy fields: %s", b)
	}
	hb, _ := json.Marshal(hp)
	assertNoLeaks(t, "history", hb, "secret", "media/", "sync/")
}

func TestCaptureOffRetainedRecordNoPseudoPaths(t *testing.T) {
	snap, _, _ := captureOffSnapshot(t)
	// Even filenames=true cannot materialize redacted rows in
	// a retained record from a capture-off snapshot.
	rec := makeRetainedRecord(snap, true)
	if !rec.AggregateOnly || len(rec.Reads) != 0 || len(rec.Writes) != 0 ||
		len(rec.SMBOpen) != 0 || len(rec.Metadata) != 0 {
		t.Fatalf("retained record not aggregate-only: %+v", rec)
	}
	files := map[string]retainedFileAgg{}
	for _, a := range rec.FileAgg {
		files[a.Disk+"/"+a.Dir+"/"+a.Share] = a
	}
	if files["disk1/read/media"].Files != 1 ||
		files["disk1/read/media"].Events != 5 ||
		files["disk1/read/media"].Source != "SMB 192.0.2.9 (alex)" ||
		files["cache/write/media"].Files != 1 ||
		files["cache/write/media"].Events != 2 ||
		files["/read/sync"].Files != 1 ||
		files["/read/sync"].Events != 2 {
		t.Errorf("file_agg wrong: %+v", rec.FileAgg)
	}
	if len(rec.SMBAgg) != 3 {
		t.Errorf("smb_agg wrong: %+v", rec.SMBAgg)
	}
	for _, a := range rec.SMBAgg {
		if a.Client == "" || a.User == "" || a.Share == "" || a.PID == 0 {
			t.Errorf("smb_agg identity lost: %+v", a)
		}
		if a.Client == "192.0.2.9" && a.Share == "media" &&
			a.Access == "R" && a.Count != 2 {
			t.Errorf("smb_agg collapsed count wrong: %+v", a)
		}
	}
	if len(rec.MetaAgg) != 3 {
		t.Errorf("meta_agg wrong: %+v", rec.MetaAgg)
	}
	for _, p := range rec.Processes {
		if p.PID == 0 || !p.Aggregate {
			t.Errorf("retained process identity lost: %+v", p)
		}
	}
	b, _ := json.Marshal(rec)
	assertNoLeaks(t, "retained record", b,
		"[REDACTED]", "secret", "media/", "sync/")
	if !strings.Contains(string(b), `"share":"media"`) ||
		!strings.Contains(string(b), `"client":"192.0.2.9"`) {
		t.Errorf("retained record lost identity: %s", b)
	}
}

func TestCaptureOffOverflowRedactedDir(t *testing.T) {
	seed := maphash.MakeSeed()
	now := time.Now()
	agg := newAggregatorWithCapture(false, seed)
	agg.capEntries = 1
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/media/seed-secret.mkv",
		PID: 10, Mask: fanAccess, source: "rsync"})
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/secret-dir/file-secret.mkv",
		PID: 42, Mask: fanAccess | fanOpen, source: "rsync"})
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/secret-dir/other-secret.mkv",
		PID: 43, Mask: fanModify, source: "rsync"})
	if agg.droppedSampled != 2 || len(agg.overflowDirs) != 0 {
		t.Fatalf("overflow state wrong: dropped=%d dirs=%v",
			agg.droppedSampled, agg.overflowDirs)
	}
	ov := agg.overflowSnapshot()
	if len(ov) != 2 {
		t.Fatalf("overflow groups wrong: %+v", ov)
	}
	for _, g := range ov {
		if g.Disk != "disk1" || g.Process != "rsync" ||
			g.Dir != "[REDACTED]" || g.PID == 0 || !g.Aggregate ||
			g.Events != 1 || g.Distinct != 1 {
			t.Fatalf("overflow group wrong: %+v", g)
		}
	}
	// Retained aggregate strips the redacted pseudo-dir.
	snap := buildSnapshotWithBaseline(agg, newMetadataStoreWithCapture(false, seed),
		nil, newProcBaseline(seed), 2, 10, 0, nil,
		func(map[string]bool) []procObservation { return nil })
	rec := makeRetainedRecord(snap, false)
	if len(rec.Overflow) != 2 {
		t.Fatalf("retained overflow wrong: %+v", rec.Overflow)
	}
	for _, g := range rec.Overflow {
		if g.Dir != "" || g.PID == 0 || !g.Aggregate {
			t.Fatalf("retained overflow wrong: %+v", g)
		}
	}
	b, _ := json.Marshal(rec)
	assertNoLeaks(t, "retained overflow", b,
		"[REDACTED]", "secret", "secret-dir")
}

func TestCaptureOffMoverRedactedGroupsAndRetainedIdentity(t *testing.T) {
	files := redactMoverFiles([]MoverFile{
		{Rel: "media/secret-a.mkv", Share: "media", From: "cache", To: "disk1"},
		{Rel: "media/secret-b.mkv", Share: "media", From: "cache", To: "disk1"},
		{Rel: "sync/secret-c.bin", Share: "sync", From: "cache", To: "disk2"},
	})
	if len(files) != 2 || files[0].Count != 2 ||
		files[0].Rel != "[REDACTED]" || files[0].Share != "media" ||
		files[0].From != "cache" || files[0].To != "disk1" ||
		!files[0].Aggregate {
		t.Fatalf("redacted mover groups wrong: %+v", files)
	}
	now := time.Now()
	snap := Snapshot{
		Time: now, WindowSec: 2, CaptureFilenames: false,
		captureSet: true,
		Disks:      []DiskRate{{Device: "cache"}, {Device: "disk1"}, {Device: "parity"}},
		Mover: &MoverState{Active: true, Aggregate: true,
			RateMBs: 40, Files: files},
	}
	applyMoverRate(snap.Mover, 40)
	hp := historyPoint(snap)
	if len(hp.Files["cache"]) != 2 ||
		hp.Files["cache"][0].Rel != "[REDACTED]" ||
		!hp.Files["cache"][0].Aggregate ||
		hp.Files["cache"][0].Files != 2 {
		t.Errorf("mover history wrong: %+v", hp.Files)
	}
	rec := makeRetainedRecord(snap, true)
	if rec.Mover == nil || len(rec.Mover.Files) != 2 ||
		rec.Mover.RateMBs != 40 || !rec.Mover.Aggregate ||
		rec.Mover.Files[0].Rel != "" ||
		rec.Mover.Files[0].Share != "media" ||
		rec.Mover.Files[0].From != "cache" ||
		rec.Mover.Files[0].To != "disk1" ||
		rec.Mover.Files[0].Count != 2 {
		t.Fatalf("retained mover wrong: %+v", rec.Mover)
	}
	b, _ := json.Marshal(rec)
	assertNoLeaks(t, "retained mover", b,
		"[REDACTED]", "secret", "media/")
}

func TestCaptureOffWatcherAndMetadataPreScrub(t *testing.T) {
	seed := maphash.MakeSeed()
	now := time.Now()
	w := &watcher{
		mount: "/mnt/user/media", captureFilenames: false, seed: seed,
		info:     Mount{Path: "/mnt/user/media", Class: "exclusive", Logical: "media"},
		pidComms: make(map[int32]string),
	}
	ev, ok := w.preScrub(now, fanAccess, 424242,
		"/mnt/user/media/secret-title.mkv")
	if !ok || !ev.preScrubbed || ev.Path != "" || ev.PID != 424242 ||
		ev.aggregateHash == 0 || ev.disk != "" || ev.share != "media" ||
		ev.Mount != "/mnt/user/media" || ev.Logical != "media" {
		t.Fatalf("pre-scrubbed event wrong: %+v ok=%v", ev, ok)
	}
	mw := &metaWatcher{
		mount: "/mnt/disk1", logical: "disk1",
		captureFilenames: false, seed: seed,
		cache: newFidCache(), pidComms: make(map[int32]string),
	}
	h := []byte{1, 2, 3, 4}
	buf := buildMetaEvent(fanRename, 424242,
		buildFidRecord(fanInfoOldDFIDName, h, "secret-before.txt"),
		buildFidRecord(fanInfoNewDFIDName, h, "secret-after.txt"))
	raw, _, ok := parseMetaEvent(buf)
	if !ok {
		t.Fatal("parse failed")
	}
	metaEv, ok := mw.convert(raw, now)
	if !ok || !metaEv.Aggregate || metaEv.Old != "" ||
		metaEv.New != "" || metaEv.Path != "" || metaEv.pid != 424242 ||
		metaEv.PID != 424242 ||
		metaEv.dedupeHash == 0 || len(mw.cache.paths) != 0 {
		t.Fatalf("aggregate metadata convert wrong: %+v ok=%v cache=%v",
			metaEv, ok, mw.cache.paths)
	}
	store := newMetadataStoreWithCapture(false, seed)
	store.add(metaEv)
	// Duplicate delivery on another disk inside dedupe window.
	dup := metaEv
	dup.Disk = "disk2"
	dup.Time = now.Add(100 * time.Millisecond)
	store.add(dup)
	if len(store.events) != 1 || store.events[0].Count != 1 ||
		store.events[0].Old != "[REDACTED]" ||
		store.events[0].New != "[REDACTED]" {
		t.Fatalf("metadata dedupe/redact wrong: %+v", store.events)
	}
}

func TestCaptureOffRetainedManagerAndStartupAggregate(t *testing.T) {
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	// Existing full segment, then startup under capture-off /
	// retain-on (invalid) aggregates it in place.
	m, dir := testRetained(t, retainedConfig{
		Enabled: true, DepthHours: 24, MinPercent: 0.005,
		MaxPercent: 0.01, CaptureFilenames: true, Filenames: true,
	}, 1_000_000_000, 500_000_000)
	m.tick(testSnap(now), nil)
	if err := m.close(nil); err != nil {
		t.Fatal(err)
	}
	m2 := newRetainedManager(retainedConfig{
		Enabled: false, DepthHours: 24, MinPercent: 0.005,
		MaxPercent: 0.01, CaptureFilenames: false, Filenames: true,
	})
	m2.rootOverride = dir
	m2.estimatePath = m.estimatePath
	m2.minCapFloor = 1000
	m2.segmentMax = 600
	m2.statfs = func(string) (int64, int64, error) {
		return 1_000_000_000, 500_000_000, nil
	}
	m2.now = func() time.Time { return now }
	if m2.cfg.Filenames {
		t.Fatal("capture-off manager retained filenames not normalized")
	}
	m2.aggregateOnStartup(nil)
	segs, _ := m2.scanSegments(dir)
	if len(segs) != 1 {
		t.Fatalf("segments = %v", segs)
	}
	b, err := os.ReadFile(filepath.Join(dir, segs[0].name))
	if err != nil {
		t.Fatal(err)
	}
	assertNoLeaks(t, "startup-aggregated segment", b,
		"[REDACTED]", "secret-title", "media/", "new.mkv")
	if m2.aggregateError != "" || m2.lastAggregate.IsZero() {
		t.Errorf("startup aggregate stats wrong: %q %v",
			m2.aggregateError, m2.lastAggregate)
	}
	// New capture-off records also carry no pseudo-paths.
	snap, _, _ := captureOffSnapshot(t)
	m2.cfg.Enabled = true
	st := m2.tick(snap, nil)
	if st.CaptureFilenames || st.Filenames || st.RetainedFilenames {
		t.Errorf("tick stats policy wrong: %+v", st)
	}
	if err := m2.close(nil); err != nil {
		t.Fatal(err)
	}
	segs, _ = m2.scanSegments(dir)
	for _, seg := range segs {
		b, err := os.ReadFile(filepath.Join(dir, seg.name))
		if err != nil {
			t.Fatal(err)
		}
		assertNoLeaks(t, "capture-off segment", b,
			"[REDACTED]", "secret", "media/", "sync/")
	}
}

func TestCaptureOnRetainOffLiveFullExtendedAggregate(t *testing.T) {
	now := time.Now()
	agg := newAggregatorWithCapture(true, maphash.MakeSeed())
	agg.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array",
		Logical: "disk1", Path: "/mnt/disk1/media/secret-title.mkv",
		PID: 424242, Mask: fanAccess})
	snap := buildSnapshot(agg, newMetadataStore(), nil, nil, 2, 10, 0, nil)
	if !snap.CaptureFilenames || len(snap.Reads) != 1 ||
		snap.Reads[0].Rel != "media/secret-title.mkv" {
		t.Fatalf("capture-on live snapshot wrong: %+v", snap.Reads)
	}
	rec := makeRetainedRecord(snap, false)
	b, _ := json.Marshal(rec)
	assertNoLeaks(t, "retain-off record", b, "secret-title", "media/")
	if len(rec.FileAgg) != 1 || rec.FileAgg[0].Disk != "disk1" ||
		rec.FileAgg[0].Share != "media" {
		t.Errorf("retain-off file_agg wrong: %+v", rec.FileAgg)
	}
}

func TestRetainedSMBAggLegacyMapUnmarshal(t *testing.T) {
	var rec retainedRecord
	if err := json.Unmarshal([]byte(
		`{"v":1,"aggregate_only":true,"smb_agg":{"RW":1,"R":2}}`), &rec); err != nil {
		t.Fatal(err)
	}
	if len(rec.SMBAgg) != 2 || rec.SMBAgg[0].Access != "R" ||
		rec.SMBAgg[0].Count != 2 || rec.SMBAgg[1].Access != "RW" ||
		rec.SMBAgg[1].Count != 1 {
		t.Fatalf("legacy smb_agg wrong: %+v", rec.SMBAgg)
	}
	// Aggregating a legacy record preserves access counts and
	// rewrites to the identity-row array shape.
	agg := aggregateRetainedRecord(rec)
	b, _ := json.Marshal(agg)
	if !strings.Contains(string(b), `"smb_agg":[{"access":"R","count":2}`) {
		t.Fatalf("legacy smb_agg not rewritten as rows: %s", b)
	}
}
