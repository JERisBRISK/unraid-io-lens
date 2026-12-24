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

// RAM history ring: the same retained-format record as extended
// history, kept for the last hour on tmpfs so the Snapshots
// selection can query/aggregate any recent capture windows
// honestly (full rows, not just graph points), whether or not
// extended history is enabled. Capture policy applies exactly
// as live: capture-off records are aggregate-only. Bounded by
// age (65 minutes) and bytes; oldest segments prune first.
const (
	ramHistoryDirDefault = "/var/local/emhttp/plugins/io.lens/ram-history"
	ramHistoryMaxAge     = 65 * time.Minute
	ramHistoryMaxBytes   = 64 << 20
	ramHistorySegmentMax = 4 << 20
)

type RAMHistoryStats struct {
	Path     string    `json:"path"`
	Bytes    int64     `json:"bytes"`
	Segments int       `json:"segments"`
	Oldest   time.Time `json:"oldest,omitempty"`
	Newest   time.Time `json:"newest,omitempty"`
}

type ramHistory struct {
	dir string
	now func() time.Time
}

func newRAMHistory(dir string) *ramHistory {
	if dir == "" {
		dir = ramHistoryDirDefault
	}
	return &ramHistory{dir: dir,
		now: func() time.Time { return time.Now().UTC() }}
}

func (r *ramHistory) segmentPath(t time.Time) string {
	// Same naming as extended-history segments so one PHP
	// query path serves both sources.
	return filepath.Join(r.dir, fmt.Sprintf("segment-%s.%03d.jsonl",
		t.UTC().Format(segmentTimeLayout), t.Nanosecond()/1e6))
}

func (r *ramHistory) segments() []string {
	entries, err := os.ReadDir(r.dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "segment-") &&
			strings.HasSuffix(e.Name(), ".jsonl") {
			out = append(out, filepath.Join(r.dir, e.Name()))
		}
	}
	sort.Strings(out)
	return out
}

// tick appends one capture record and prunes by age/bytes.
// Errors are swallowed by the caller: RAM history must never
// take down collection.
func (r *ramHistory) tick(snap Snapshot) (RAMHistoryStats, error) {
	rec := makeRetainedRecord(snap, snap.CaptureFilenames)
	line, err := json.Marshal(rec)
	if err != nil {
		return r.stats(), err
	}
	if err := os.MkdirAll(r.dir, 0o700); err != nil {
		return r.stats(), err
	}
	segs := r.segments()
	target := ""
	if len(segs) > 0 {
		if info, err := os.Stat(segs[len(segs)-1]); err == nil &&
			info.Size()+int64(len(line))+1 <= ramHistorySegmentMax {
			target = segs[len(segs)-1]
		}
	}
	if target == "" {
		target = r.segmentPath(snap.Time)
	}
	f, err := os.OpenFile(target,
		os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return r.stats(), err
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		f.Close()
		return r.stats(), err
	}
	if err := f.Close(); err != nil {
		return r.stats(), err
	}
	r.prune()
	return r.stats(), nil
}

func (r *ramHistory) prune() {
	cutoff := r.now().Add(-ramHistoryMaxAge)
	segs := r.segments()
	var total int64
	sizes := make([]int64, len(segs))
	for i, seg := range segs {
		if info, err := os.Stat(seg); err == nil {
			sizes[i] = info.Size()
			total += sizes[i]
		}
	}
	for i, seg := range segs {
		if len(segs)-i <= 1 {
			break // always keep the active segment
		}
		name := filepath.Base(seg)
		stamp := strings.TrimSuffix(
			strings.TrimPrefix(name, "segment-"), ".jsonl")
		if dot := strings.LastIndex(stamp, "."); dot > 0 {
			stamp = stamp[:dot]
		}
		started, err := time.Parse(
			segmentTimeLayout, stamp)
		tooOld := err == nil && started.Before(cutoff)
		if tooOld || total > ramHistoryMaxBytes {
			if os.Remove(seg) == nil {
				total -= sizes[i]
			}
		}
	}
}

func (r *ramHistory) purge() error {
	segs := r.segments()
	var firstErr error
	for _, seg := range segs {
		if err := os.Remove(seg); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (r *ramHistory) stats() RAMHistoryStats {
	st := RAMHistoryStats{Path: r.dir}
	segs := r.segments()
	st.Segments = len(segs)
	for _, seg := range segs {
		if info, err := os.Stat(seg); err == nil {
			st.Bytes += info.Size()
			if st.Oldest.IsZero() || info.ModTime().Before(st.Oldest) {
				// Segment name carries the start instant;
				// mtime approximates the newest write.
			}
			if info.ModTime().After(st.Newest) {
				st.Newest = info.ModTime().UTC()
			}
		}
		name := filepath.Base(seg)
		stamp := strings.TrimSuffix(
			strings.TrimPrefix(name, "segment-"), ".jsonl")
		if dot := strings.LastIndex(stamp, "."); dot > 0 {
			stamp = stamp[:dot]
		}
		if started, err := time.Parse(
			segmentTimeLayout, stamp); err == nil {
			if st.Oldest.IsZero() || started.Before(st.Oldest) {
				st.Oldest = started.UTC()
			}
		}
	}
	return st
}
