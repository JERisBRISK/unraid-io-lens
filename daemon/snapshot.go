package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Snapshot is the JSON state the plugin pages consume. Written
// atomically to a RAM filesystem path by serve mode; the web UI polls
// it. Numbers carry their provenance: disk rates and process byte
// rates are measured, file rows are attributed by fanotify/smbstatus
// join, event counts are coalesced activity ranking, not operations.
type Snapshot struct {
	Time       time.Time     `json:"time"`
	WindowSec  float64       `json:"window_sec"`
	Disks      []DiskRate    `json:"disks"`                 // disks.ini-named only (tile/strip)
	OtherDisks []DiskRate    `json:"other_disks,omitempty"` // diagnostics only
	Processes  []ProcRate    `json:"processes"`
	Reads      []*JoinedRow  `json:"reads"`
	Writes     []*JoinedRow  `json:"writes"`
	SMBOpen    []SMBOpenFile `json:"smb_open,omitempty"`
	// Metadata is the retained recent rename/create/delete list
	// (newest first, capped); counts are this window's totals.
	Metadata       []MetadataEvent `json:"metadata,omitempty"`
	MetadataCounts map[string]int  `json:"metadata_counts,omitempty"`
	MetadataMounts []string        `json:"metadata_mounts,omitempty"`
	// Mover is present only while Unraid Mover runs: files named
	// from shfs open fds, or a gap rate when unnamed (mover.go).
	Mover *MoverState `json:"mover,omitempty"`
	Noise          int             `json:"system_noise"`
	Overflows      int             `json:"overflows"`
	DroppedPID0    int             `json:"dropped_pid0"`
	Events         map[string]int  `json:"events_by_mount"`
	History        []HistoryPoint  `json:"history,omitempty"`
}

// HistoryPoint is one interval of per-disk rates for sparklines and
// the expanded disk graph. IOPS is additive (2026.12.22r): older UIs
// ignore it, newer UIs tolerate its absence from an older daemon.
type HistoryPoint struct {
	Time  time.Time             `json:"time"`
	Disks map[string][2]float64 `json:"disks"` // name -> [read MB/s, write MB/s]
	IOPS  map[string][2]float64 `json:"iops,omitempty"` // name -> [read IOPS, write IOPS]
	// Files is the bounded top-files-per-disk at this point (top 2
	// reads + top 2 writes per disk with attributed rows, plus any
	// named Mover copy) for the graph hover legend (2026.12.22t).
	// Only disks with rows appear. At 1800 points a typical active
	// point (2 disks x 4 files) adds ~0.8 KB, ~1.4 MB worst-typical
	// over the full ring; paths capped at 200 runes in history only.
	Files map[string][]HistoryFile `json:"files,omitempty"`
}

// HistoryFile is one attributed file at a history point.
type HistoryFile struct {
	Rel     string  `json:"rel"`
	Source  string  `json:"source,omitempty"`
	Dir     string  `json:"dir"` // "read" | "write"
	Evs     float64 `json:"evs,omitempty"`
	RateMBs float64 `json:"rate_mbs,omitempty"` // Mover process-level only
}

func buildSnapshot(agg *aggregator, meta *metadataStore, prevStats map[string]DiskStat,
	prevProc map[int32]ProcIO, elapsed float64, topN, overflows int,
	deviceName map[string]string) Snapshot {

	snap := Snapshot{
		Time: time.Now(), WindowSec: elapsed, Overflows: overflows,
		DroppedPID0: agg.droppedPID0, Events: agg.eventsByMount,
	}
	if meta != nil {
		snap.Metadata = meta.snapshotEvents()
		if len(meta.windowCounts) > 0 {
			snap.MetadataCounts = meta.windowCounts
		}
		snap.MetadataMounts = meta.mounts
		snap.Overflows += meta.overflows
	}
	if cur, err := parseDiskstats("/proc/diskstats"); err == nil {
		snap.Disks, snap.OtherDisks = splitNamedRates(
			diskRates(prevStats, cur, elapsed), deviceName)
	}
	for pid := range agg.pids {
		cur, err := readProcIO(pid)
		if err != nil {
			continue
		}
		if prev, ok := prevProc[pid]; ok {
			snap.Processes = append(snap.Processes, procRate(prev, cur, elapsed))
		}
	}
	sort.Slice(snap.Processes, func(i, j int) bool {
		return snap.Processes[i].ReadMBs+snap.Processes[i].WriteMBs >
			snap.Processes[j].ReadMBs+snap.Processes[j].WriteMBs
	})
	rows, noise := joinFiles(agg, sourceLabel)
	snap.Noise = noise
	if st, err := fetchSMBStatus(); err == nil {
		snap.SMBOpen = st.Open
		enrichWithSMB(rows, st)
	}
	if mover := detectMover(); mover != nil {
		applyMoverRate(mover, shfsBlockWrite(snap.Processes))
		snap.Mover = mover
	}
	snap.Reads = topRows(rows, topN, func(r *JoinedRow) int { return r.Reads })
	snap.Writes = topRows(rows, topN, func(r *JoinedRow) int { return r.Writes })
	return snap
}

// validateStatePath confines serve-mode state writes to RAM
// locations owned by this plugin (or /tmp for manual test runs).
// The daemon runs as root; a stray -state argument must never be
// able to overwrite a file on the array, flash, or elsewhere.
func validateStatePath(path string) error {
	clean := filepath.Clean(path)
	for _, prefix := range []string{
		"/var/local/emhttp/plugins/io.lens/",
		"/tmp/",
	} {
		if strings.HasPrefix(clean, prefix) && clean != strings.TrimSuffix(prefix, "/") {
			return nil
		}
	}
	return fmt.Errorf("state path %q refused: must be under "+
		"/var/local/emhttp/plugins/io.lens/ or /tmp/ (RAM only)", path)
}

// writeSnapshotAtomic writes JSON via temp file + rename so readers
// never see a partial state.
func writeSnapshotAtomic(path string, snap Snapshot) error {
	data, err := json.Marshal(snap)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".state-*.json")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		os.Remove(tmp.Name())
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func historyPoint(snap Snapshot) HistoryPoint {
	hp := HistoryPoint{Time: snap.Time,
		Disks: make(map[string][2]float64),
		IOPS:  make(map[string][2]float64)}
	for _, d := range snap.Disks {
		hp.Disks[d.Device] = [2]float64{d.ReadMBs, d.WriteMBs}
		hp.IOPS[d.Device] = [2]float64{d.ReadIOPS, d.WriteIOPS}
	}
	hp.Files = historyFiles(snap)
	return hp
}

func capRel(rel string) string {
	r := []rune(rel)
	if len(r) > 200 {
		return string(r[:199]) + "…"
	}
	return rel
}

// historyFiles picks top 2 read + top 2 write rows per disk (rows
// arrive ranked) plus named Mover copies on their from/to disks.
func historyFiles(snap Snapshot) map[string][]HistoryFile {
	win := snap.WindowSec
	if win <= 0 {
		win = 2
	}
	out := make(map[string][]HistoryFile)
	counts := make(map[string]int) // disk|dir -> kept
	add := func(rows []*JoinedRow, dir string) {
		for _, r := range rows {
			events := r.Reads
			if dir == "write" {
				events = r.Writes
			}
			for _, disk := range r.Disks {
				key := disk + "|" + dir
				if counts[key] >= 2 {
					continue
				}
				counts[key]++
				out[disk] = append(out[disk], HistoryFile{
					Rel: capRel(r.Rel), Dir: dir,
					Source: strings.Join(r.Sources, ", "),
					Evs:    float64(events) / win,
				})
			}
		}
	}
	add(snap.Reads, "read")
	add(snap.Writes, "write")
	if snap.Mover != nil {
		for _, f := range snap.Mover.Files {
			hf := HistoryFile{Rel: capRel(f.Rel),
				Source: "Mover (shfs copy)", RateMBs: f.RateMBs}
			if f.From != "" {
				r := hf
				r.Dir = "read"
				out[f.From] = append(out[f.From], r)
			}
			w := hf
			w.Dir = "write"
			out[f.To] = append(out[f.To], w)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// shfsBlockWrite is the measured shfs block-write rate (process
// level; can include non-Mover writes, labelled as such in the UI).
func shfsBlockWrite(procs []ProcRate) float64 {
	var rate float64
	for _, p := range procs {
		if p.Comm == "shfs" && p.BlockWriteMBs > rate {
			rate = p.BlockWriteMBs
		}
	}
	return rate
}
