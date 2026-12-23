package main

import (
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// Mover visibility (2026.12.22t). Modern Unraid Mover does not copy
// files in userspace: /usr/libexec/unraid/move asks shfs over a
// socket and shfs performs a server-side copy, generating almost no
// fanotify access/modify events (~a dozen/window vs ~750-990 for SMB
// streaming, measured live 2026-12-22). The file rows therefore
// never named what Mover was moving.
//
// But shfs holds named fds for the copy: a read fd on the source
// mount (e.g. /mnt/cache/<share>/<path>) and a write fd on the
// destination mount with a ".partial" suffix (e.g.
// /mnt/disk5/<share>/<path>.partial), same share-relative path.
// Sampling those fd readlinks once per window names the file
// reliably for large copies. Readlink only: the daemon never opens,
// stats, or lists the files themselves, so sleeping disks stay
// asleep. Bounded: only shfs pids, capped fd scan, capped file list.
//
// Fallback gap label: Mover running but no pair found (small files
// between samples, future shfs changes) and shfs block-write bytes
// unexplained -> surface the process-level rate as unattributed
// Mover activity instead of silence.

// MoverFile is one in-flight Mover copy, named from shfs open fds.
// RateMBs is the shfs process block-write rate (process-level,
// labelled as such in the UI) — never an invented per-file rate.
type MoverFile struct {
	Rel     string  `json:"rel"`
	Share   string  `json:"share"`
	From    string  `json:"from"` // source mount base, e.g. cache
	To      string  `json:"to"`   // destination mount base, e.g. disk5
	RateMBs float64 `json:"rate_mbs,omitempty"`
}

// MoverState is the additive snapshot field. Present only while
// Mover is running. GapMBs > 0 means active but unnamed: the UI
// shows the gap label with this process-level rate.
type MoverState struct {
	Active  bool        `json:"active"`
	Files   []MoverFile `json:"files,omitempty"`
	GapMBs  float64     `json:"gap_mbs,omitempty"`
	RateMBs float64     `json:"rate_mbs,omitempty"` // shfs block write
}

// openFD is one shfs fd resolved to a mount-relative path.
type openFD struct {
	Mount string // mount base, e.g. cache, disk5
	Rel   string // share-relative path
	Write bool   // fdinfo access mode != O_RDONLY
}

// parseMountRel splits /mnt/<mount>/<rel>. Share-layer mounts
// (user/user0) are excluded: Mover copies live at the disk layer.
func parseMountRel(path string) (mount, rel string, ok bool) {
	path = strings.TrimSuffix(path, " (deleted)")
	if !strings.HasPrefix(path, "/mnt/") {
		return "", "", false
	}
	rest := strings.TrimPrefix(path, "/mnt/")
	mount, rel, found := strings.Cut(rest, "/")
	if !found || mount == "" || rel == "" ||
		mount == "user" || mount == "user0" {
		return "", "", false
	}
	return mount, rel, true
}

// pairMoverFiles matches write fds on "<rel>.partial" with read fds
// on the same rel on a different mount. Unpaired .partial writes
// still name the destination file (source mount unknown), because
// the name is the valuable part; From is then empty.
func pairMoverFiles(fds []openFD) []MoverFile {
	sources := make(map[string]string) // rel -> source mount
	for _, fd := range fds {
		if !fd.Write && !strings.HasSuffix(fd.Rel, ".partial") {
			if _, seen := sources[fd.Rel]; !seen {
				sources[fd.Rel] = fd.Mount
			}
		}
	}
	seen := make(map[string]bool)
	var files []MoverFile
	for _, fd := range fds {
		if !fd.Write || !strings.HasSuffix(fd.Rel, ".partial") {
			continue
		}
		rel := strings.TrimSuffix(fd.Rel, ".partial")
		key := rel + "\x00" + fd.Mount
		if seen[key] {
			continue
		}
		seen[key] = true
		from := sources[rel]
		if from == fd.Mount {
			from = "" // same-mount pair is not a Mover copy shape
		}
		share, _, _ := strings.Cut(rel, "/")
		files = append(files, MoverFile{
			Rel: rel, Share: share, From: from, To: fd.Mount,
		})
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].Rel != files[j].Rel {
			return files[i].Rel < files[j].Rel
		}
		return files[i].To < files[j].To
	})
	if len(files) > 16 {
		files = files[:16]
	}
	return files
}

// fdWriteMode parses /proc/<pid>/fdinfo/<fd> flags (octal); the low
// two bits are the access mode (0=O_RDONLY, 1=O_WRONLY, 2=O_RDWR).
func fdWriteMode(fdinfo string) bool {
	for _, line := range strings.Split(fdinfo, "\n") {
		if v, ok := strings.CutPrefix(line, "flags:"); ok {
			n, err := strconv.ParseUint(strings.TrimSpace(v), 8, 64)
			return err == nil && n&0x3 != 0
		}
	}
	return false
}

const maxFDScan = 8192

// detectMover scans /proc for the Mover process and shfs, and if
// Mover is running, samples shfs fd readlinks to name in-flight
// copies. Rate fields are filled by the caller from process rates.
func detectMover() *MoverState {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	active := false
	var shfsPIDs []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		commBytes, err := os.ReadFile(filepath.Join("/proc", e.Name(), "comm"))
		if err != nil {
			continue
		}
		switch strings.TrimSpace(string(commBytes)) {
		case "shfs":
			shfsPIDs = append(shfsPIDs, pid)
		case "move":
			// Confirm identity via cmdline: comm "move" alone could
			// be an unrelated binary.
			cmd, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline"))
			if err == nil && strings.Contains(string(cmd), "unraid/move") {
				active = true
			}
		}
	}
	if !active {
		return nil
	}
	st := &MoverState{Active: true}
	var fds []openFD
	scanned := 0
	for _, pid := range shfsPIDs {
		fdDir := filepath.Join("/proc", strconv.Itoa(pid), "fd")
		fdEntries, err := os.ReadDir(fdDir)
		if err != nil {
			continue
		}
		for _, fe := range fdEntries {
			if scanned >= maxFDScan {
				break
			}
			scanned++
			target, err := os.Readlink(filepath.Join(fdDir, fe.Name()))
			if err != nil {
				continue
			}
			mount, rel, ok := parseMountRel(target)
			if !ok {
				continue
			}
			write := false
			if info, err := os.ReadFile(filepath.Join(
				"/proc", strconv.Itoa(pid), "fdinfo", fe.Name())); err == nil {
				write = fdWriteMode(string(info))
			}
			fds = append(fds, openFD{Mount: mount, Rel: rel, Write: write})
		}
	}
	st.Files = pairMoverFiles(fds)
	return st
}

// applyMoverRate fills process-level rates and the gap label.
// shfsBlockWriteMBs is the measured shfs block-write rate; it can
// include non-Mover writes, so the UI labels it process-level.
func applyMoverRate(st *MoverState, shfsBlockWriteMBs float64) {
	if st == nil || !st.Active {
		return
	}
	st.RateMBs = shfsBlockWriteMBs
	for i := range st.Files {
		st.Files[i].RateMBs = shfsBlockWriteMBs
	}
	if len(st.Files) == 0 && shfsBlockWriteMBs > 1 {
		st.GapMBs = shfsBlockWriteMBs
	}
}
