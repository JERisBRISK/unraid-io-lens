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
