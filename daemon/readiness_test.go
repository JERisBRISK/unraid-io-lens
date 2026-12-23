package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestClassifyAndDedupeMounts(t *testing.T) {
	disks := []DiskInfo{
		{Name: "disk1", Device: "sdb", Type: "Data"},
		{Name: "cache", Device: "nvme1n1p1", Type: "Cache"},
		{Name: "tank", Device: "nvme2n1p1", Type: "Pool"},
	}
	mounts := []Mount{
		{Path: "/mnt/user", FSType: "fuse.shfs", MajorMinor: "0:99", Watch: true},
		{Path: "/mnt/disk1", FSType: "xfs", MajorMinor: "8:17", Watch: true},
		{Path: "/mnt/cache", FSType: "btrfs", MajorMinor: "259:1", Watch: true},
		{Path: "/mnt/cache/appdata", FSType: "btrfs", MajorMinor: "259:1", Watch: true},
		{Path: "/mnt/user/media", FSType: "btrfs", MajorMinor: "259:1", Watch: true},
		{Path: "/mnt/tank", FSType: "zfs", MajorMinor: "0:50", Watch: true},
		{Path: "/mnt/tank/photos", FSType: "zfs", MajorMinor: "0:51", Watch: true},
		{Path: "/mnt/disks/usb", FSType: "exfat", MajorMinor: "8:33", Watch: true},
	}
	got := classifyMounts(mounts, disks)
	byPath := map[string]Mount{}
	for _, m := range got {
		byPath[m.Path] = m
	}
	checks := map[string][2]string{
		"/mnt/disk1": {"array", "disk1"}, "/mnt/cache": {"pool", "cache"},
		"/mnt/cache/appdata": {"nested", "cache"},
		"/mnt/user/media":    {"exclusive", "media"},
		"/mnt/tank/photos":   {"dataset", "tank"},
		"/mnt/disks/usb":     {"unassigned", "usb"},
	}
	for path, want := range checks {
		if m := byPath[path]; m.Class != want[0] || m.Logical != want[1] {
			t.Errorf("%s = %s/%s want %v", path, m.Class, m.Logical, want)
		}
	}
	if byPath["/mnt/cache/appdata"].Watch || byPath["/mnt/user/media"].Watch {
		t.Error("duplicate superblock views must not be watched separately")
	}
	if !byPath["/mnt/cache"].Watch || !byPath["/mnt/tank/photos"].Watch {
		t.Error("authoritative/dataset mounts should be watched")
	}
}

func TestPoolMembersAggregate(t *testing.T) {
	rates := []DiskRate{
		{Device: "nvme1n1", ReadMBs: 10, WriteMBs: 1, ReadIOPS: 100, UtilPct: 20},
		{Device: "nvme2n1", ReadMBs: 30, WriteMBs: 2, ReadIOPS: 300, UtilPct: 50},
		{Device: "sda", ReadMBs: 1},
	}
	named, _ := splitNamedRates(rates, map[string]string{
		"nvme1n1": "cache", "nvme2n1": "cache", "sda": "flash"})
	if len(named) != 2 {
		t.Fatalf("named=%d", len(named))
	}
	for _, n := range named {
		if n.Device == "cache" {
			if n.ReadMBs != 40 || len(n.Members) != 2 ||
				n.Members[0].ReadMBs != 10 || n.Members[1].ReadMBs != 30 {
				t.Fatalf("pool aggregate wrong: %+v", n)
			}
		}
	}
}

func TestAggregatorCapVisible(t *testing.T) {
	a := newAggregator()
	a.capEntries = 2
	now := time.Now()
	for _, p := range []string{"/mnt/disk1/a", "/mnt/disk1/b", "/mnt/disk1/c"} {
		a.add(FileEvent{Time: now, Mount: "/mnt/disk1", Path: p, PID: 7, Mask: fanAccess})
	}
	a.add(FileEvent{Time: now, Mount: "/mnt/disk1", Path: "/mnt/disk1/a", PID: 7, Mask: fanAccess})
	if len(a.files) != 2 || a.droppedSampled != 1 {
		t.Fatalf("files=%d sampled=%d", len(a.files), a.droppedSampled)
	}
}

func TestJoinNamespaces(t *testing.T) {
	a := newAggregator()
	now := time.Now()
	a.add(FileEvent{Time: now, Mount: "/mnt/user", Class: "share", Logical: "user",
		Path: "/mnt/user/media/x.mkv", PID: 10, Mask: fanAccess})
	a.add(FileEvent{Time: now, Mount: "/mnt/disk1", Class: "array", Logical: "disk1",
		Path: "/mnt/disk1/media/x.mkv", PID: 11, Mask: fanAccess})
	a.add(FileEvent{Time: now, Mount: "/mnt/disks/usb", Class: "unassigned", Logical: "usb",
		Path: "/mnt/disks/usb/media/x.mkv", PID: 12, Mask: fanAccess})
	rows, _ := joinFiles(a, func(pid int32) string { return "proc" })
	if len(rows) != 2 {
		t.Fatalf("rows=%d %+v", len(rows), rows)
	}
}

func TestHistoryBounds(t *testing.T) {
	if historyCapPoints(1) != 1800 || historyEvery(1) != 2 ||
		historyCapPoints(10) != 360 {
		t.Fatal("history policy wrong")
	}
	var h []HistoryPoint
	for i := 0; i < 2000; i++ {
		disks := map[string][2]float64{}
		for d := 0; d < 30; d++ {
			disks[string(rune('a'+d%26))+itoa(d)] = [2]float64{1, 1}
		}
		h = append(h, HistoryPoint{Time: time.Unix(int64(i), 0), Disks: disks})
	}
	if got := trimHistory(h, 2); len(got) >= 1800 {
		t.Fatalf("byte bound did not trim many-disk history: %d", len(got))
	}
}

func TestDiscoverMountinfo(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "mountinfo")
	data := "36 25 8:17 / /mnt/disk1 rw - xfs /dev/md1p1 rw\n" +
		"37 25 0:99 / /mnt/user rw - fuse.shfs shfs rw\n" +
		"38 25 8:1 / /boot rw - vfat /dev/sda1 rw\n"
	if err := os.WriteFile(p, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
	mounts, err := discoverMounts(p)
	if err != nil || len(mounts) != 2 || mounts[0].MajorMinor == "" {
		t.Fatalf("mounts=%+v err=%v", mounts, err)
	}
}
