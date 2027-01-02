package main

import (
	"bufio"
	"os"
	"sort"
	"strconv"
	"strings"
)

// Mount is a filesystem we may watch.
type Mount struct {
	Device string `json:"device"`
	Path   string `json:"path"`
	FSType string `json:"fstype"`
	// Class: array|pool|share|exclusive|unassigned|nested|dataset|flash.
	Class string `json:"class,omitempty"`
	// Logical is the UI disk/pool/share name this mount attributes to.
	Logical string `json:"logical,omitempty"`
	// MajorMinor identifies the superblock in mountinfo; duplicate
	// views (binds, subvolumes, datasets, exclusive shares) share it.
	MajorMinor string `json:"-"`
	Root       string `json:"-"`
	Degraded   string `json:"degraded,omitempty"`
	Watch      bool   `json:"watch"`
}

// discoverMounts reads /proc/mounts (no disk access) and returns the
// Unraid-relevant mounts under /mnt: array disks, pools/cache,
// unassigned devices, and the shfs user-share merge. /mnt/user0 is the
// array-only view of the same shares and is skipped to avoid double
// reporting; exclusive shares bypass shfs and appear as their own mount.
func discoverMounts(procMounts string) ([]Mount, error) {
	f, err := os.Open(procMounts)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var mounts []Mount
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		var dev, path, fstype, majorMinor, root string
		if strings.Contains(procMounts, "mountinfo") {
			sep := -1
			for i, f := range fields {
				if f == "-" {
					sep = i
					break
				}
			}
			if sep < 0 || len(fields) < sep+3 || len(fields) < 5 {
				continue
			}
			majorMinor, root = fields[2], unescapeMount(fields[3])
			path, fstype, dev = unescapeMount(fields[4]), fields[sep+1], fields[sep+2]
		} else {
			if len(fields) < 3 {
				continue
			}
			dev, path, fstype = fields[0], unescapeMount(fields[1]), fields[2]
		}
		if !strings.HasPrefix(path, "/mnt/") || path == "/mnt/user0" {
			continue
		}
		switch fstype {
		case "xfs", "btrfs", "zfs", "ext4", "fuse.shfs", "ntfs3", "vfat", "exfat":
			mounts = append(mounts, Mount{Device: dev, Path: path, FSType: fstype, MajorMinor: majorMinor, Root: root, Watch: true})
		}
	}
	sort.Slice(mounts, func(i, j int) bool { return mounts[i].Path < mounts[j].Path })
	return mounts, sc.Err()
}

func unescapeMount(s string) string {
	r := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return r.Replace(s)
}

// DiskInfo is one entry from Unraid's disks.ini (in RAM at
// /var/local/emhttp/disks.ini). Empty DISK_NP slots are filtered out.
type DiskInfo struct {
	Name     string // parity, disk1, cache, ...
	Device   string // sdc, nvme1n1p1, ...
	Type     string // Parity, Data, Cache, ...
	Status   string
	FSType   string
	Spundown bool
}

func parseDisksINI(path string) ([]DiskInfo, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var disks []DiskInfo
	var cur *DiskInfo
	flush := func() {
		if cur != nil && cur.Device != "" && cur.Status != "DISK_NP" {
			disks = append(disks, *cur)
		}
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			flush()
			cur = &DiskInfo{Name: strings.Trim(line, "[]")}
			continue
		}
		if cur == nil {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		v = strings.Trim(strings.TrimSpace(v), `"`)
		switch strings.TrimSpace(k) {
		case "name":
			cur.Name = v
		case "device":
			cur.Device = v
		case "type":
			cur.Type = v
		case "status":
			cur.Status = v
		case "fsType":
			cur.FSType = v
		case "spundown":
			cur.Spundown = v == "1"
		}
	}
	flush()
	return disks, nil
}

// DiskStat is one /proc/diskstats line, counters cumulative since boot.
type DiskStat struct {
	Device       string
	Reads        uint64
	SectorsRead  uint64
	Writes       uint64
	SectorsWrite uint64
	IOTimeMillis uint64
}

func parseDiskstats(path string) (map[string]DiskStat, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	out := make(map[string]DiskStat)
	for _, line := range strings.Split(string(data), "\n") {
		f := strings.Fields(line)
		if len(f) < 14 {
			continue
		}
		num := func(i int) uint64 {
			n, _ := strconv.ParseUint(f[i], 10, 64)
			return n
		}
		// Fields: major minor name reads merges sectorsRead msReading
		// writes merges sectorsWritten msWriting iosInProgress msIO ...
		out[f[2]] = DiskStat{
			Device:       f[2],
			Reads:        num(3),
			SectorsRead:  num(5),
			Writes:       num(7),
			SectorsWrite: num(9),
			IOTimeMillis: num(12),
		}
	}
	return out, nil
}

// DiskRate is a per-device rate over a sampling interval. Sectors are
// 512 bytes by kernel definition, regardless of physical sector size.
type DiskRate struct {
	Device       string     `json:"device"`
	Members      []DiskRate `json:"members,omitempty"` // pool members, Diagnostics
	memberDevice string
	ReadMBs      float64 `json:"read_mbs,omitempty"`
	WriteMBs     float64 `json:"write_mbs,omitempty"`
	ReadIOPS     float64 `json:"read_iops,omitempty"`
	WriteIOPS    float64 `json:"write_iops,omitempty"`
	UtilPct      float64 `json:"util_pct,omitempty"`
}

// partitionParent returns the whole-disk name for a partition device,
// or "" if dev does not look like a partition.
func partitionParent(dev string) string {
	// nvme0n1p1, mmcblk0p1: parent ends in a digit, separator is 'p'.
	if i := strings.LastIndex(dev, "p"); i > 0 && isAllDigits(dev[i+1:]) && isDigit(dev[i-1]) {
		return dev[:i]
	}
	// sda1, vdb2: trailing digits after a letter (sd/vd/xvd/hd only,
	// so nvme1n1 is not mistaken for a partition of nvme1n).
	if !strings.HasPrefix(dev, "sd") && !strings.HasPrefix(dev, "vd") &&
		!strings.HasPrefix(dev, "xvd") && !strings.HasPrefix(dev, "hd") {
		return ""
	}
	i := len(dev)
	for i > 0 && isDigit(dev[i-1]) {
		i--
	}
	if i < len(dev) && i > 0 && !isDigit(dev[i-1]) {
		return dev[:i]
	}
	return ""
}

func isDigit(b byte) bool { return b >= '0' && b <= '9' }

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isDigit(s[i]) {
			return false
		}
	}
	return true
}

// splitNamedRates separates rates for devices named in disks.ini
// (parity, diskN, cache pools, flash — renamed to their Unraid names)
// from everything else the kernel reports (unassigned devices, the
// boot NVMe's sibling namespaces, zram, ...). Only named devices get
// tile cells / disk-strip cards; the rest are diagnostics-only, so a
// stray zram0 never looks like an array member. Unassigned devices
// are deliberately in the "other" bucket: they are not array/pool
// members, and disks.ini is the one authoritative roster. If
// disks.ini could not be read (deviceName empty), all rates pass
// through as named rather than blanking the UI.
func splitNamedRates(rates []DiskRate, deviceName map[string]string) (named, other []DiskRate) {
	if len(deviceName) == 0 {
		return rates, nil
	}
	namedIdx := make(map[string]int)
	for _, r := range rates {
		if name, ok := deviceName[r.Device]; ok {
			member := r
			r.Device = name
			if i, dup := namedIdx[name]; dup {
				// Multi-device pool: one logical device in cards/
				// history; members retained for Diagnostics.
				n := &named[i]
				if len(n.Members) == 0 {
					first := *n
					first.Members = nil
					first.Device = n.memberDevice
					n.Members = append(n.Members, first)
				}
				n.ReadMBs += r.ReadMBs
				n.WriteMBs += r.WriteMBs
				n.ReadIOPS += r.ReadIOPS
				n.WriteIOPS += r.WriteIOPS
				if r.UtilPct > n.UtilPct {
					n.UtilPct = r.UtilPct
				}
				n.Members = append(n.Members, member)
				continue
			}
			r.memberDevice = member.Device
			namedIdx[name] = len(named)
			named = append(named, r)
		} else {
			other = append(other, r)
		}
	}
	// Diagnostics chips must not swap places between polls
	// (2026.12.23k): other devices sort by natural device name
	// only, never by rate, so equal/idle devices stay put.
	sort.Slice(other, func(i, j int) bool {
		return naturalLess(other[i].Device, other[j].Device)
	})
	return named, other
}

// naturalLess compares strings with embedded digit runs compared
// numerically (disk2 < disk10, nvme0n1 < zram0), so device and
// mount lists have one stable order regardless of map iteration.
func naturalLess(a, b string) bool {
	ia, ib := 0, 0
	for ia < len(a) && ib < len(b) {
		ca, cb := a[ia], b[ib]
		if isDigit(ca) && isDigit(cb) {
			ja, jb := ia, ib
			for ja < len(a) && isDigit(a[ja]) {
				ja++
			}
			for jb < len(b) && isDigit(b[jb]) {
				jb++
			}
			na := strings.TrimLeft(a[ia:ja], "0")
			nb := strings.TrimLeft(b[ib:jb], "0")
			if len(na) != len(nb) {
				return len(na) < len(nb)
			}
			if na != nb {
				return na < nb
			}
			ia, ib = ja, jb
			continue
		}
		if ca != cb {
			return ca < cb
		}
		ia++
		ib++
	}
	return len(a)-ia < len(b)-ib
}

func diskRates(prev, cur map[string]DiskStat, seconds float64) []DiskRate {
	if seconds <= 0 {
		return nil
	}
	var rates []DiskRate
	for dev, c := range cur {
		p, ok := prev[dev]
		if !ok {
			continue
		}
		// Skip partitions when the whole disk is also present
		// (nvme1n1p1 vs nvme1n1, sda1 vs sda): same bytes twice.
		if parent := partitionParent(dev); parent != "" {
			if _, hasParent := cur[parent]; hasParent {
				continue
			}
		}
		// md* devices are Unraid's logical layer over the physical
		// disks; counting both would double every byte.
		if strings.HasPrefix(dev, "md") || strings.HasPrefix(dev, "loop") ||
			strings.HasPrefix(dev, "ram") {
			continue
		}
		d := func(a, b uint64) float64 {
			if a < b {
				return 0
			}
			return float64(a-b) / seconds
		}
		r := DiskRate{
			Device:    dev,
			ReadMBs:   d(c.SectorsRead, p.SectorsRead) * 512 / 1e6,
			WriteMBs:  d(c.SectorsWrite, p.SectorsWrite) * 512 / 1e6,
			ReadIOPS:  d(c.Reads, p.Reads),
			WriteIOPS: d(c.Writes, p.Writes),
			UtilPct:   d(c.IOTimeMillis, p.IOTimeMillis) / 10, // ms/s -> %
		}
		if r.UtilPct > 100 {
			r.UtilPct = 100
		}
		rates = append(rates, r)
	}
	sort.Slice(rates, func(i, j int) bool {
		ti := rates[i].ReadMBs + rates[i].WriteMBs
		tj := rates[j].ReadMBs + rates[j].WriteMBs
		if ti != tj {
			return ti > tj
		}
		return naturalLess(rates[i].Device, rates[j].Device)
	})
	return rates
}
