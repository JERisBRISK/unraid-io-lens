package main

import (
	"sort"
	"strings"
	"time"
)

// FileAgg accumulates events for one (mount, path, pid) in a window.
// Event counts are coalesced by the kernel, so they rank activity,
// not operations; byte rates come from process counters.
type FileAgg struct {
	Mount     string
	Class     string
	Logical   string
	Path      string
	PID       int32
	Comm      string
	Reads     int
	Writes    int
	Opens     int
	Dir       bool
	LastSeen  time.Time
	FirstSeen time.Time
}

type aggregator struct {
	files map[string]*FileAgg
	pids  map[int32]bool
	// Diagnostics: raw events per mount, and events dropped because
	// the accessor pid was 0/kernel (async writeback, io_uring) or
	// the path could not be resolved.
	eventsByMount  map[string]int
	droppedPID0    int
	droppedNoPath  int
	droppedSampled int // new distinct entries refused at cap
	capEntries     int
}

const aggregatorCap = 20000

func newAggregator() *aggregator {
	return &aggregator{
		files: make(map[string]*FileAgg), pids: make(map[int32]bool),
		eventsByMount: make(map[string]int), capEntries: aggregatorCap,
	}
}

func (a *aggregator) add(e FileEvent) {
	// Never attribute our own retained-history writes.
	if isOwnRetainedRel(strings.TrimPrefix(e.Path, e.Mount)) {
		return
	}
	a.eventsByMount[e.Mount]++
	if e.PID <= 0 {
		a.droppedPID0++
		return
	}
	if e.Path == "" {
		a.droppedNoPath++
		return
	}
	key := e.Mount + "\x00" + e.Path + "\x00" + itoa(int(e.PID))
	f, ok := a.files[key]
	if !ok {
		if a.capEntries > 0 && len(a.files) >= a.capEntries {
			// Bounded busy-system behavior: existing entries keep
			// counting; new distinct files are sampled out and
			// the refusal is visible in Diagnostics, never silent.
			a.droppedSampled++
			return
		}
		f = &FileAgg{Mount: e.Mount, Class: e.Class, Logical: e.Logical,
			Path: e.Path, PID: e.PID, FirstSeen: e.Time}
		a.files[key] = f
	}
	if e.IsRead() {
		f.Reads++
	}
	if e.IsWrite() {
		f.Writes++
	}
	if e.Mask&fanOpen != 0 {
		f.Opens++
	}
	if e.Mask&fanOndir != 0 {
		f.Dir = true
	}
	f.LastSeen = e.Time
	a.pids[e.PID] = true
}

// top returns the highest-activity files, reads and writes ranked
// separately by the caller via the score function.
func (a *aggregator) top(n int, score func(*FileAgg) int) []*FileAgg {
	var all []*FileAgg
	for _, f := range a.files {
		if score(f) > 0 {
			all = append(all, f)
		}
	}
	sort.Slice(all, func(i, j int) bool {
		if score(all[i]) != score(all[j]) {
			return score(all[i]) > score(all[j])
		}
		if !all[i].LastSeen.Equal(all[j].LastSeen) {
			return all[i].LastSeen.After(all[j].LastSeen)
		}
		if all[i].Path != all[j].Path {
			return all[i].Path < all[j].Path
		}
		return all[i].PID < all[j].PID
	})
	if len(all) > n {
		all = all[:n]
	}
	return all
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b [12]byte
	pos := len(b)
	for i > 0 {
		pos--
		b[pos] = byte('0' + i%10)
		i /= 10
	}
	return string(b[pos:])
}
