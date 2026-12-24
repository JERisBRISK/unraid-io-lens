package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestParseEventMetadata(t *testing.T) {
	buf := make([]byte, 24)
	binary.LittleEndian.PutUint32(buf[0:4], 24)
	binary.LittleEndian.PutUint64(buf[8:16], fanAccess|fanModify|fanOpen)
	binary.LittleEndian.PutUint32(buf[16:20], 7)
	binary.LittleEndian.PutUint32(buf[20:24], 1234)
	eventLen, mask, fd, pid, ok := parseEventMetadata(buf)
	if !ok || eventLen != 24 || fd != 7 || pid != 1234 {
		t.Fatalf("bad parse: len=%d fd=%d pid=%d ok=%v", eventLen, fd, pid, ok)
	}
	if got := MaskString(mask); got != "RWO" {
		t.Fatalf("MaskString = %q, want RWO", got)
	}
	if _, _, _, _, ok := parseEventMetadata(buf[:10]); ok {
		t.Fatal("short buffer should not parse")
	}
}

func TestDiscoverMountsFilters(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "mounts")
	content := `shfs /mnt/user fuse.shfs rw 0 0
shfs /mnt/user0 fuse.shfs rw 0 0
/dev/md1p1 /mnt/disk1 xfs rw 0 0
/dev/nvme1n1p1 /mnt/cache btrfs rw 0 0
tmpfs /mnt/disks/usb tmpfs rw 0 0
proc /proc proc rw 0 0
`
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	mounts, err := discoverMounts(p)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, m := range mounts {
		paths = append(paths, m.Path)
	}
	want := []string{"/mnt/cache", "/mnt/disk1", "/mnt/user"}
	if len(paths) != len(want) {
		t.Fatalf("mounts = %v, want %v", paths, want)
	}
	for i := range want {
		if paths[i] != want[i] {
			t.Fatalf("mounts = %v, want %v", paths, want)
		}
	}
}

func TestParseDisksINIFiltersEmptySlots(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "disks.ini")
	content := `["parity"]
name="parity"
device="sdc"
status="DISK_OK"
type="Parity"
spundown="0"
["disk1"]
name="disk1"
device="sdb"
status="DISK_OK"
type="Data"
fsType="xfs"
spundown="1"
["disk2"]
name="disk2"
device=""
status="DISK_NP"
type="Data"
`
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	disks, err := parseDisksINI(p)
	if err != nil {
		t.Fatal(err)
	}
	if len(disks) != 2 || disks[0].Name != "parity" || !disks[1].Spundown {
		t.Fatalf("disks = %+v", disks)
	}
}

func TestDiskRatesExcludeMDAndCompute(t *testing.T) {
	prev := map[string]DiskStat{
		"sdb":   {Device: "sdb", Reads: 100, SectorsRead: 2000, Writes: 10, SectorsWrite: 100, IOTimeMillis: 1000},
		"md1p1": {Device: "md1p1", Reads: 100, SectorsRead: 2000},
	}
	cur := map[string]DiskStat{
		"sdb":   {Device: "sdb", Reads: 300, SectorsRead: 2000 + 204800, Writes: 110, SectorsWrite: 100 + 102400, IOTimeMillis: 3000},
		"md1p1": {Device: "md1p1", Reads: 300, SectorsRead: 2000 + 204800},
	}
	rates := diskRates(prev, cur, 2)
	if len(rates) != 1 || rates[0].Device != "sdb" {
		t.Fatalf("rates = %+v", rates)
	}
	// 204800 sectors * 512 B / 2 s = 52.4288 MB/s
	if rates[0].ReadMBs < 52.4 || rates[0].ReadMBs > 52.5 {
		t.Fatalf("ReadMBs = %v", rates[0].ReadMBs)
	}
	if rates[0].UtilPct != 100 {
		t.Fatalf("UtilPct = %v, want capped 100", rates[0].UtilPct)
	}
}

func TestSplitNamedRates(t *testing.T) {
	rates := []DiskRate{
		{Device: "sdc"}, {Device: "sdb"}, {Device: "nvme1n1"},
		{Device: "nvme0n1"}, {Device: "zram0"}, {Device: "sda"},
	}
	names := map[string]string{
		"sdc": "parity", "sdb": "disk1", "nvme1n1": "cache", "sda": "flash",
	}
	named, other := splitNamedRates(rates, names)
	if len(named) != 4 || len(other) != 2 {
		t.Fatalf("named=%+v other=%+v", named, other)
	}
	for _, want := range []string{"parity", "disk1", "cache", "flash"} {
		found := false
		for _, r := range named {
			found = found || r.Device == want
		}
		if !found {
			t.Fatalf("named missing %q: %+v", want, named)
		}
	}
	if other[0].Device != "nvme0n1" || other[1].Device != "zram0" {
		t.Fatalf("other = %+v", other)
	}
	// No disks.ini: pass everything through rather than blank the UI.
	named, other = splitNamedRates(rates, nil)
	if len(named) != len(rates) || other != nil {
		t.Fatalf("fallback named=%+v other=%+v", named, other)
	}
}

func TestParseSMBStatusAndEnrich(t *testing.T) {
	// Real Samba 4.22 schema, verified live on Unraid 7.2.9
	// 2026-12-22: pid is a string, service_path (not sharepath),
	// opens map keyed "pid/fd" with access_mask.text.
	data := []byte(`{
	  "sessions": {"3162973744": {"remote_machine": "192.168.1.50",
	    "username": "jer", "server_id": {"pid": "1602678"}}},
	  "open_files": {"/mnt/user/media/Movies/x.iso": {
	    "service_path": "/mnt/user/media",
	    "filename": "Movies/x.iso", "num_pending_deletes": 0,
	    "opens": {"1602678/1795": {"server_id": {"pid": "1602678"},
	      "access_mask": {"text": "R"}}}}}
	}`)
	st, err := parseSMBStatus(data)
	if err != nil || len(st.Open) != 1 {
		t.Fatalf("open = %+v err=%v", st.Open, err)
	}
	if st.Open[0].Rel != "media/Movies/x.iso" || st.Open[0].Client != "192.168.1.50" {
		t.Fatalf("open[0] = %+v", st.Open[0])
	}
	if st.ClientsByPID[1602678].Client != "192.168.1.50" {
		t.Fatalf("clientsByPID = %+v", st.ClientsByPID)
	}
	rows := []*JoinedRow{{Rel: "media/Movies/x.iso", Share: "media"}}
	enrichWithSMB(rows, st)
	if len(rows[0].Sources) != 1 || rows[0].Sources[0] != "SMB 192.168.1.50 (jer)" {
		t.Fatalf("sources = %v", rows[0].Sources)
	}
}

func TestEnrichSMBLabelMerge(t *testing.T) {
	st := SMBStatus{
		Open: []SMBOpenFile{
			{Share: "media", Rel: "media/a.mkv", Client: "192.0.2.50", User: "jer", PID: 100},
			{Share: "media", Rel: "media/a.mkv", Client: "192.0.2.51", User: "sam", PID: 101},
		},
		ClientsByPID: map[int]SMBClient{
			100: {Client: "192.0.2.50", User: "jer"},
			200: {Client: "192.0.2.60", User: "jer"},
		},
	}
	rows := []*JoinedRow{
		// Truncated comm + smbstatus duplicate for same client, plus a
		// second distinct client on the same file: two clean labels.
		{Rel: "media/a.mkv", Sources: []string{"smbd[192.0.2.5", "SMB 192.0.2.50"}},
		// File not in open_files, but accessor pid is a known session.
		{Rel: "sync/b.bin", Sources: []string{"smbd (SMB client)"}, PIDs: []int32{200}},
		// No client known anywhere: truncated forms collapse to one
		// honest generic label; non-SMB sources untouched.
		{Rel: "sync/c.bin", Sources: []string{"smbd[192.0.2.9", "smbd", "rsync"}},
		// Cmdline-recovered full address, no smbstatus match: kept.
		{Rel: "sync/d.bin", Sources: []string{"SMB 192.0.2.70"}},
	}
	enrichWithSMB(rows, st)
	want := [][]string{
		{"SMB 192.0.2.50 (jer)", "SMB 192.0.2.51 (sam)"},
		{"SMB 192.0.2.60 (jer)"},
		{"rsync", "smbd (SMB client)"},
		{"SMB 192.0.2.70"},
	}
	for i, w := range want {
		got := rows[i].Sources
		if len(got) != len(w) {
			t.Fatalf("row %d sources = %v, want %v", i, got, w)
		}
		for j := range w {
			if got[j] != w[j] {
				t.Fatalf("row %d sources = %v, want %v", i, got, w)
			}
		}
	}
	if cleanComm("smbd[192.0.2.5") != "smbd" || cleanComm("rsync") != "rsync" {
		t.Fatal("cleanComm wrong")
	}
}

func TestPartitionParent(t *testing.T) {
	cases := map[string]string{
		"nvme1n1p1": "nvme1n1",
		"sda1":      "sda",
		"sdb":       "",
		"nvme1n1":   "",
		"md1p1":     "md1",
	}
	for dev, want := range cases {
		if got := partitionParent(dev); got != want {
			t.Errorf("partitionParent(%q) = %q, want %q", dev, got, want)
		}
	}
}

func TestAggregatorRanking(t *testing.T) {
	a := newAggregator()
	now := time.Now()
	for i := 0; i < 3; i++ {
		a.add(FileEvent{Time: now, Mount: "/mnt/disk1", Mask: fanAccess, PID: 10, Path: "/mnt/disk1/media/a.mkv"})
	}
	a.add(FileEvent{Time: now, Mount: "/mnt/user", Mask: fanModify, PID: 11, Path: "/mnt/user/sync/b.bin"})
	reads := a.top(10, func(f *FileAgg) int { return f.Reads })
	if len(reads) != 1 || reads[0].Reads != 3 {
		t.Fatalf("reads = %+v", reads)
	}
	writes := a.top(10, func(f *FileAgg) int { return f.Writes })
	if len(writes) != 1 || writes[0].PID != 11 {
		t.Fatalf("writes = %+v", writes)
	}
}

func TestJoinShareAndDiskLayers(t *testing.T) {
	a := newAggregator()
	now := time.Now()
	// SMB stream: smbd on share layer, shfs on disk5, same relative path.
	for i := 0; i < 40; i++ {
		a.add(FileEvent{Time: now, Mount: "/mnt/user", Mask: fanAccess, PID: 100, Path: "/mnt/user/media/movie.mkv"})
	}
	for i := 0; i < 170; i++ {
		a.add(FileEvent{Time: now, Mount: "/mnt/disk5", Mask: fanAccess, PID: 200, Path: "/mnt/disk5/media/movie.mkv"})
	}
	// Share browsing touches the directory on every disk.
	for _, d := range []string{"disk1", "disk2", "disk3"} {
		a.add(FileEvent{Time: now, Mount: "/mnt/" + d, Mask: fanAccess | fanOndir, PID: 200, Path: "/mnt/" + d + "/swap"})
	}
	a.add(FileEvent{Time: now, Mount: "/mnt/user", Mask: fanAccess | fanOndir, PID: 100, Path: "/mnt/user/swap"})
	// Mount-root polling noise.
	a.add(FileEvent{Time: now, Mount: "/mnt/disk1", Mask: fanAccess | fanOndir, PID: 300, Path: "/mnt/disk1"})

	labels := map[int32]string{100: "smbd 192.168.1.50", 200: "shfs", 300: "emhttpd"}
	rows, noise := joinFiles(a, func(pid int32) string { return labels[pid] })
	if noise != 1 {
		t.Fatalf("noise = %d, want 1", noise)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %+v", rows)
	}
	top := topRows(rows, 10, func(r *JoinedRow) int { return r.Reads })
	if top[0].Rel != "media/movie.mkv" || top[0].Reads != 170 ||
		len(top[0].Disks) != 1 || top[0].Disks[0] != "disk5" ||
		len(top[0].Sources) != 1 || top[0].Sources[0] != "smbd 192.168.1.50" {
		t.Fatalf("movie row = %+v", top[0])
	}
	if top[1].Rel != "swap" || !top[1].Dir || len(top[1].Disks) != 3 {
		t.Fatalf("swap row = %+v", top[1])
	}
}

func TestValidateStatePath(t *testing.T) {
	ok := []string{
		"/var/local/emhttp/plugins/io.lens/state.json",
		"/tmp/io-lens-maia/state.json",
	}
	for _, p := range ok {
		if err := validateStatePath(p); err != nil {
			t.Errorf("validateStatePath(%q) = %v, want nil", p, err)
		}
	}
	bad := []string{
		"/mnt/user/media/state.json",
		"/boot/config/plugins/io.lens/state.json",
		"/var/local/emhttp/plugins/io.lens/../../disks.ini",
		"/tmp/../boot/state.json",
		"relative/state.json",
		"/etc/passwd",
	}
	for _, p := range bad {
		if err := validateStatePath(p); err == nil {
			t.Errorf("validateStatePath(%q) = nil, want refusal", p)
		}
	}
}

func TestHistoryPointCarriesIOPS(t *testing.T) {
	snap := Snapshot{Time: time.Unix(1700000000, 0), Disks: []DiskRate{
		{Device: "disk1", ReadMBs: 12.5, WriteMBs: 3, ReadIOPS: 320, WriteIOPS: 18},
		{Device: "cache", ReadMBs: 0, WriteMBs: 797.45, ReadIOPS: 0, WriteIOPS: 5200},
	}}
	hp := historyPoint(snap)
	if got := hp.Disks["disk1"]; got != [2]float64{12.5, 3} {
		t.Fatalf("disks[disk1] = %v, want [12.5 3]", got)
	}
	if got := hp.IOPS["disk1"]; got != [2]float64{320, 18} {
		t.Fatalf("iops[disk1] = %v, want [320 18]", got)
	}
	if got := hp.IOPS["cache"]; got != [2]float64{0, 5200} {
		t.Fatalf("iops[cache] = %v, want [0 5200]", got)
	}
	if !hp.Time.Equal(snap.Time) {
		t.Fatalf("time = %v, want %v", hp.Time, snap.Time)
	}
}

func TestHistoryPointCarriesDiag(t *testing.T) {
	events := map[string]int{"/mnt/cache": 12, "/mnt/disk1": 9}
	snap := Snapshot{Time: time.Unix(1700000000, 0),
		Overflows: 2, DroppedPID0: 3, Noise: 63,
		Events:         events,
		MetadataCounts: map[string]int{"rename": 61, "create": 4}}
	hp := historyPoint(snap)
	if hp.Diag == nil || hp.Diag.Overflows != 2 ||
		hp.Diag.Dropped != 3 || hp.Diag.Noise != 63 {
		t.Fatalf("diag = %+v", hp.Diag)
	}
	if hp.Diag.Events["/mnt/cache"] != 12 ||
		hp.Diag.Metadata["rename"] != 61 {
		t.Fatalf("diag maps = %+v", hp.Diag)
	}
	// Copies, not aliases: later window mutation must not
	// rewrite history.
	events["/mnt/cache"] = 999
	if hp.Diag.Events["/mnt/cache"] != 12 {
		t.Fatalf("diag events aliased snapshot map")
	}
}

func TestBoundedCountsFoldsTail(t *testing.T) {
	in := map[string]int{}
	for i := 0; i < 40; i++ {
		in[string(rune('a'+i%26))+string(rune('0'+i/26))] = i + 1
	}
	out := boundedCounts(in, 32)
	if len(out) > 32 {
		t.Fatalf("bounded len = %d, want <= 32", len(out))
	}
	total, want := 0, 0
	for _, v := range out {
		total += v
	}
	for _, v := range in {
		want += v
	}
	if total != want {
		t.Fatalf("bounded total = %d, want %d (tail folded)", total, want)
	}
	if boundedCounts(nil, 32) != nil {
		t.Fatalf("nil in should stay nil")
	}
}
