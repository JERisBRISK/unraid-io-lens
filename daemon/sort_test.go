package main

import "testing"

// 2026.12.23k: nvme0n1/zram0 diagnostics chips swapped places
// between polls because diskRates sorted by rate only and map
// iteration broke ties differently each window.
func TestOtherDisksDeterministicOrder(t *testing.T) {
	names := map[string]string{"sdb": "disk1"}
	for _, rates := range [][]DiskRate{
		{{Device: "zram0"}, {Device: "nvme0n1"}, {Device: "sdb"}},
		{{Device: "nvme0n1"}, {Device: "sdb"}, {Device: "zram0"}},
		// Busy zram must not jump ahead: name order only.
		{{Device: "zram0", ReadMBs: 50}, {Device: "nvme0n1"}},
		{{Device: "nvme0n1", WriteMBs: 9}, {Device: "zram0"}},
	} {
		_, other := splitNamedRates(rates, names)
		if len(other) != 2 || other[0].Device != "nvme0n1" ||
			other[1].Device != "zram0" {
			t.Fatalf("other order = %+v", other)
		}
	}
}

func TestNaturalLess(t *testing.T) {
	for _, c := range [][2]string{
		{"disk2", "disk10"}, {"nvme0n1", "zram0"},
		{"cache", "disk1"}, {"/mnt/disk2", "/mnt/disk10"},
		{"sda", "sdb"}, {"disk1", "disk1a"},
	} {
		if !naturalLess(c[0], c[1]) || naturalLess(c[1], c[0]) {
			t.Fatalf("naturalLess(%q,%q) wrong", c[0], c[1])
		}
	}
	if naturalLess("disk1", "disk1") {
		t.Fatal("equal strings must not be less")
	}
}

func TestDiskRatesTieBreak(t *testing.T) {
	prev := map[string]DiskStat{"zram0": {}, "nvme0n1": {}, "sda": {}}
	cur := map[string]DiskStat{"zram0": {}, "nvme0n1": {}, "sda": {}}
	for i := 0; i < 20; i++ {
		rates := diskRates(prev, cur, 2)
		if len(rates) != 3 || rates[0].Device != "nvme0n1" ||
			rates[1].Device != "sda" || rates[2].Device != "zram0" {
			t.Fatalf("tie order = %+v", rates)
		}
	}
}

func TestSortProcRatesTieBreak(t *testing.T) {
	rates := []ProcRate{
		{PID: 9, Comm: "shfs"}, {PID: 3, Comm: "emhttpd"},
		{PID: 1, Comm: "emhttpd"}, {PID: 2, Comm: "busy", ReadMBs: 5},
	}
	sortProcRates(rates)
	want := []int32{2, 1, 3, 9}
	for i, pid := range want {
		if rates[i].PID != pid {
			t.Fatalf("proc order = %+v", rates)
		}
	}
}
