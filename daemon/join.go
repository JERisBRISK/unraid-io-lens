package main

import (
	"sort"
	"strings"
	"time"
)

// JoinedRow merges the share layer (/mnt/user, accessor pid) and the
// disk layer (/mnt/diskN, shfs pid) of the same file into one row:
// who asked, for what, and which disk(s) served it. Validated live on
// Unraid 7.2.9: smbd events on /mnt/user/<share>/<path> pair with shfs
// events on /mnt/diskN/<share>/<path> in the same window.
type JoinedRow struct {
	Rel      string    `json:"rel"`
	Share    string    `json:"share"`
	Disks    []string  `json:"disks"`
	Sources  []string  `json:"sources"`
	Reads    int       `json:"reads"`
	Writes   int       `json:"writes"`
	Dir      bool      `json:"dir"`
	LastSeen time.Time `json:"last_seen"`
	// Aggregate marks a filename-redacted activity group by
	// disk + direction + share + source. Rel is "[REDACTED]";
	// Share/Sources identity survives, Dir is false, Files is
	// the distinct-file count for the group/direction, and
	// Direction is "read"|"write". Full rows leave these unset.
	Aggregate bool   `json:"aggregate,omitempty"`
	Files     int    `json:"files,omitempty"`
	Direction string `json:"direction,omitempty"`
	// PIDs are the accessor pids seen for this row (internal only):
	// smbstatus enrichment resolves them to SMB clients even when
	// the file itself is not in open_files.
	PIDs []int32 `json:"-"`
}

// joinFiles builds joined rows from one window of aggregated events.
// commOf resolves a pid to a source label. Mount-root touches
// (emhttpd/shfs polling every mount every few seconds) are counted as
// system noise instead of rows.
func joinFiles(agg *aggregator, labelOf func(pid int32) string) (rows []*JoinedRow, noise int) {
	byRel := make(map[string]*JoinedRow)
	diskReads := make(map[string]int)
	diskWrites := make(map[string]int)
	shareReads := make(map[string]int)
	shareWrites := make(map[string]int)

	for _, f := range agg.files {
		rel := strings.TrimPrefix(f.Path, f.Mount)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" {
			noise += f.Reads + f.Writes + f.Opens
			continue
		}
		// Namespace join keys: share-layer and array/pool disk-layer
		// views of one share file join; exclusive/unassigned/nested/
		// dataset views are separate namespaces so an identical
		// relative path elsewhere cannot merge into the share row.
		ns := "share"
		if f.Class != "" && f.Class != "share" && f.Class != "array" && f.Class != "pool" {
			ns = f.Class + ":" + f.Mount
		}
		key := ns + "\x00" + rel
		row, ok := byRel[key]
		if !ok {
			share, _, _ := strings.Cut(rel, "/")
			row = &JoinedRow{Rel: rel, Share: share}
			byRel[key] = row
		}
		if f.Dir {
			row.Dir = true
		}
		if f.PID > 0 {
			seen := false
			for _, p := range row.PIDs {
				seen = seen || p == f.PID
			}
			if !seen {
				row.PIDs = append(row.PIDs, f.PID)
			}
		}
		if f.LastSeen.After(row.LastSeen) {
			row.LastSeen = f.LastSeen
		}
		if f.Mount == "/mnt/user" {
			shareReads[key] += f.Reads
			shareWrites[key] += f.Writes
			if label := labelOf(f.PID); label != "" && label != "shfs" {
				row.Sources = appendUnique(row.Sources, label)
			}
		} else {
			diskReads[key] += f.Reads
			diskWrites[key] += f.Writes
			diskName := f.Logical
			if diskName == "" {
				diskName = mountBase(f.Mount)
			}
			row.Disks = appendUnique(row.Disks, diskName)
			// Direct-disk access (no shfs): the accessor is the source.
			if label := labelOf(f.PID); label != "" && label != "shfs" {
				row.Sources = appendUnique(row.Sources, label)
			}
		}
	}
	for key, row := range byRel {
		if diskReads[key]+diskWrites[key] > 0 {
			row.Reads, row.Writes = diskReads[key], diskWrites[key]
		} else {
			row.Reads, row.Writes = shareReads[key], shareWrites[key]
		}
		sort.Strings(row.Disks)
		sort.Strings(row.Sources)
		rows = append(rows, row)
	}
	return rows, noise
}

func mountBase(mount string) string {
	if i := strings.LastIndex(mount, "/"); i >= 0 {
		return mount[i+1:]
	}
	return mount
}

func appendUnique(s []string, v string) []string {
	for _, x := range s {
		if x == v {
			return s
		}
	}
	return append(s, v)
}

// rankedRows returns every joined row with score > 0, ranked by
// score, most recent first on ties. Retained history uses this
// full ranking; the live snapshot slices it to topN.
func rankedRows(rows []*JoinedRow, score func(*JoinedRow) int) []*JoinedRow {
	var out []*JoinedRow
	for _, r := range rows {
		if score(r) > 0 {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if score(out[i]) != score(out[j]) {
			return score(out[i]) > score(out[j])
		}
		if !out[i].LastSeen.Equal(out[j].LastSeen) {
			return out[i].LastSeen.After(out[j].LastSeen)
		}
		if out[i].Rel != out[j].Rel {
			return out[i].Rel < out[j].Rel
		}
		// Aggregate groups share Rel="[REDACTED]": deterministic
		// share/disk/source/direction order prevents swapping.
		if out[i].Share != out[j].Share {
			return naturalLess(out[i].Share, out[j].Share)
		}
		di, dj := strings.Join(out[i].Disks, ","), strings.Join(out[j].Disks, ",")
		if di != dj {
			return naturalLess(di, dj)
		}
		si, sj := strings.Join(out[i].Sources, ","), strings.Join(out[j].Sources, ",")
		if si != sj {
			return si < sj
		}
		return out[i].Direction < out[j].Direction
	})
	return out
}

// topRows is rankedRows sliced to the live snapshot's topN.
func topRows(rows []*JoinedRow, n int, score func(*JoinedRow) int) []*JoinedRow {
	out := rankedRows(rows, score)
	if len(out) > n {
		out = out[:n]
	}
	return out
}
