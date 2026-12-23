package main

import "testing"

func TestParseMountRel(t *testing.T) {
	cases := []struct {
		path, mount, rel string
		ok               bool
	}{
		{"/mnt/cache/media/Movies/example.mkv", "cache", "media/Movies/example.mkv", true},
		{"/mnt/disk5/media/example.iso.partial", "disk5", "media/example.iso.partial", true},
		{"/mnt/user/media/example.mkv", "", "", false},  // share layer
		{"/mnt/user0/media/example.mkv", "", "", false}, // share layer
		{"/mnt/cache", "", "", false},
		{"/mnt/cache/", "", "", false},
		{"/etc/passwd", "", "", false},
		{"socket:[123]", "", "", false},
		{"/mnt/disk1/media/gone.mkv (deleted)", "disk1", "media/gone.mkv", true},
	}
	for _, c := range cases {
		mount, rel, ok := parseMountRel(c.path)
		if mount != c.mount || rel != c.rel || ok != c.ok {
			t.Errorf("parseMountRel(%q) = %q %q %v, want %q %q %v",
				c.path, mount, rel, ok, c.mount, c.rel, c.ok)
		}
	}
}

func TestPairMoverFiles(t *testing.T) {
	fds := []openFD{
		// Mover copy: cache source read + disk5 .partial write.
		{Mount: "cache", Rel: "media/Movies/example.mkv", Write: false},
		{Mount: "disk5", Rel: "media/Movies/example.mkv.partial", Write: true},
		// SMB stream reads: no .partial, never paired.
		{Mount: "disk1", Rel: "media/Movies/other.mkv", Write: false},
		{Mount: "disk4", Rel: "media/Movies/other.mkv", Write: false},
		// Unpaired .partial write still names the file.
		{Mount: "disk2", Rel: "backups/archive.tar.partial", Write: true},
		// Duplicate dest fd deduped.
		{Mount: "disk5", Rel: "media/Movies/example.mkv.partial", Write: true},
		// Read fd on a .partial is not a source.
		{Mount: "cache", Rel: "backups/archive.tar.partial", Write: false},
	}
	files := pairMoverFiles(fds)
	if len(files) != 2 {
		t.Fatalf("got %d files: %+v", len(files), files)
	}
	// Sorted by rel: backups/... before media/...
	if files[0].Rel != "backups/archive.tar" || files[0].To != "disk2" ||
		files[0].From != "" || files[0].Share != "backups" {
		t.Errorf("unpaired file wrong: %+v", files[0])
	}
	if files[1].Rel != "media/Movies/example.mkv" ||
		files[1].From != "cache" || files[1].To != "disk5" ||
		files[1].Share != "media" {
		t.Errorf("paired file wrong: %+v", files[1])
	}
}

func TestPairMoverFilesSameMountNotSource(t *testing.T) {
	files := pairMoverFiles([]openFD{
		{Mount: "disk5", Rel: "media/example.mkv", Write: false},
		{Mount: "disk5", Rel: "media/example.mkv.partial", Write: true},
	})
	if len(files) != 1 || files[0].From != "" {
		t.Fatalf("same-mount source must not pair: %+v", files)
	}
}

func TestFDWriteMode(t *testing.T) {
	// Flags observed live on shfs fds 2026-12-22 (octal).
	if fdWriteMode("pos:\t0\nflags:\t0100000\n") { // O_RDONLY|O_LARGEFILE
		t.Error("read fd classified as write")
	}
	if !fdWriteMode("pos:\t0\nflags:\t0100001\n") { // O_WRONLY|O_LARGEFILE
		t.Error("write fd classified as read")
	}
	if !fdWriteMode("flags:\t0104002\n") { // O_RDWR|...
		t.Error("rdwr fd classified as read")
	}
	if fdWriteMode("pos:\t0\n") {
		t.Error("missing flags classified as write")
	}
}

func TestApplyMoverRateGap(t *testing.T) {
	// Named file: rate filled, no gap.
	st := &MoverState{Active: true, Files: []MoverFile{{Rel: "media/a.mkv"}}}
	applyMoverRate(st, 79)
	if st.GapMBs != 0 || st.Files[0].RateMBs != 79 || st.RateMBs != 79 {
		t.Errorf("named: %+v", st)
	}
	// Unnamed + real bytes: gap label rate.
	st = &MoverState{Active: true}
	applyMoverRate(st, 79)
	if st.GapMBs != 79 {
		t.Errorf("gap: %+v", st)
	}
	// Unnamed + idle: no gap noise.
	st = &MoverState{Active: true}
	applyMoverRate(st, 0.2)
	if st.GapMBs != 0 {
		t.Errorf("idle gap: %+v", st)
	}
	applyMoverRate(nil, 79) // must not panic
}

func TestHistoryFilesBounded(t *testing.T) {
	row := func(rel, disk string, reads, writes int) *JoinedRow {
		return &JoinedRow{Rel: rel, Disks: []string{disk},
			Sources: []string{"SMB 192.0.2.50 (exampleuser)"},
			Reads:   reads, Writes: writes}
	}
	snap := Snapshot{WindowSec: 2,
		Reads: []*JoinedRow{
			row("media/a.mkv", "disk1", 200, 0),
			row("media/b.mkv", "disk1", 100, 0),
			row("media/c.mkv", "disk1", 50, 0), // third: dropped
		},
		Writes: []*JoinedRow{row("media/d.mkv", "disk1", 0, 80)},
		Mover: &MoverState{Active: true, Files: []MoverFile{
			{Rel: "media/e.iso", From: "cache", To: "disk5", RateMBs: 79},
		}},
	}
	files := historyFiles(snap)
	if len(files["disk1"]) != 3 {
		t.Fatalf("disk1 files = %+v, want top2 read + 1 write", files["disk1"])
	}
	if files["disk1"][0].Evs != 100 {
		t.Errorf("evs = %v, want 100", files["disk1"][0].Evs)
	}
	if len(files["cache"]) != 1 || files["cache"][0].Dir != "read" ||
		len(files["disk5"]) != 1 || files["disk5"][0].Dir != "write" ||
		files["disk5"][0].RateMBs != 79 {
		t.Errorf("mover history wrong: %+v", files)
	}
}
