package main

import (
	"sort"
	"strings"
)

// classifyMounts assigns class/logical identity and dedupes
// superblocks. Filesystem fanotify marks are superblock-wide, so
// watching a bind mount, btrfs subvolume, ZFS dataset view, or
// exclusive-share view of an already-watched filesystem would
// double-report every event. The shallowest, most authoritative
// view wins; duplicates stay visible in Diagnostics as degraded.
func classifyMounts(mounts []Mount, disks []DiskInfo) []Mount {
	roster := make(map[string]DiskInfo)
	for _, d := range disks {
		roster[d.Name] = d
	}
	out := append([]Mount(nil), mounts...)
	sort.Slice(out, func(i, j int) bool {
		if len(out[i].Path) != len(out[j].Path) {
			return len(out[i].Path) < len(out[j].Path)
		}
		return naturalLess(out[i].Path, out[j].Path)
	})
	for i := range out {
		m := &out[i]
		m.Watch = true
		m.Degraded = ""
		base := mountBase(m.Path)
		parent := ""
		for _, o := range out {
			if o.Path != m.Path && strings.HasPrefix(m.Path, o.Path+"/") &&
				len(o.Path) > len(parent) {
				parent = o.Path
			}
		}
		switch {
		case m.Path == "/mnt/user" || m.FSType == "fuse.shfs" && parent == "":
			m.Class, m.Logical = "share", "user"
		case strings.HasPrefix(m.Path, "/mnt/user/"):
			m.Class, m.Logical = "exclusive", strings.TrimPrefix(m.Path, "/mnt/user/")
		case roster[base].Name == base && parent == "":
			m.Logical = base
			t := strings.ToLower(roster[base].Type)
			switch {
			case strings.Contains(t, "cache") || strings.Contains(t, "pool"):
				m.Class = "pool"
			case base == "flash":
				m.Class = "flash"
			default:
				m.Class = "array"
			}
		case strings.HasPrefix(m.Path, "/mnt/disks/") || strings.HasPrefix(m.Path, "/mnt/remotes/"):
			rest := strings.TrimPrefix(strings.TrimPrefix(m.Path, "/mnt/disks/"), "/mnt/remotes/")
			name, _, _ := strings.Cut(rest, "/")
			m.Logical = name
			if parent != "" && !strings.HasSuffix(parent, "/"+name) {
				m.Class = "nested"
			} else {
				m.Class = "unassigned"
			}
		case parent != "":
			m.Logical = mountBase(parent)
			if m.FSType == "zfs" {
				m.Class = "dataset"
			} else {
				m.Class = "nested"
			}
		default:
			m.Class, m.Logical = "unassigned", base
		}
		if m.Logical == "" {
			m.Logical = base
		}
	}
	seen := make(map[string]string)
	rank := func(c string) int {
		switch c {
		case "array", "pool", "flash":
			return 0
		case "share":
			return 1
		case "unassigned":
			return 2
		case "exclusive":
			return 3
		default:
			return 4
		}
	}
	order := make([]int, len(out))
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool {
		ma, mb := out[order[a]], out[order[b]]
		if rank(ma.Class) != rank(mb.Class) {
			return rank(ma.Class) < rank(mb.Class)
		}
		return len(ma.Path) < len(mb.Path)
	})
	for _, i := range order {
		m := &out[i]
		if m.MajorMinor == "" || strings.HasPrefix(m.MajorMinor, "0:") {
			continue
		}
		if kept, dup := seen[m.MajorMinor]; dup {
			m.Watch = false
			m.Degraded = "duplicate superblock view of " + kept +
				"; not watched separately (would double-report)"
		} else {
			seen[m.MajorMinor] = m.Path
		}
	}
	sort.Slice(out, func(i, j int) bool { return naturalLess(out[i].Path, out[j].Path) })
	return out
}

func mountKey(m Mount) string {
	return m.Path + "\x00" + m.Device + "\x00" + m.FSType + "\x00" + m.Class + "\x00" + m.Logical
}
