package main

import (
	"hash/fnv"
	"hash/maphash"
	"path"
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
	// captureFilenames=false scrubs file paths/names at this
	// aggregation boundary: files stay empty and only hashed
	// joined identities plus disk/share/process/source/pid
	// identity aggregates are kept for the window.
	// newAggregator is the legacy full-capture constructor;
	// production passes the configured policy.
	captureFilenames bool
	seed             maphash.Seed
	files            map[string]*FileAgg
	pids             map[int32]bool
	// Capture-off state: hashed joined identities, process
	// comms seen, and a pid -> comm cache so /proc comm is
	// read once per accessor per window.
	aggregate    map[uint64]*aggJoined
	processComms map[string]bool
	pidComms     map[int32]string
	noise        int
	// Diagnostics: raw events per mount, and events dropped because
	// the accessor pid was 0/kernel (async writeback, io_uring) or
	// the path could not be resolved.
	eventsByMount  map[string]int
	droppedPID0    int
	droppedNoPath  int
	droppedSampled int // refused events at cap (preserved counter)
	capEntries     int
	overflow       map[string]*OverflowAgg
	overflowDirs   map[string]bool
	overflowKeys   map[uint64]bool
	overflowDirCap int
	overflowCap    int
	overflowKeyCap int
}

// OverflowAgg summarizes events refused because the 20,000-entry
// aggregator cap was full. It is deliberately coarse and bounded:
// at most overflowGroupCap groups, overflowDirCap distinct parent
// directories, and overflowDistinctCap exact refused-key hashes.
// Beyond those bounds activity folds into "other" groups and
// Distinct becomes a lower bound (DistinctLowerBound).
type OverflowAgg struct {
	Disk               string `json:"disk,omitempty"`
	Process            string `json:"process,omitempty"`
	PID                int32  `json:"pid,omitempty"`
	Dir                string `json:"dir,omitempty"`
	Reads              int    `json:"reads,omitempty"`
	Writes             int    `json:"writes,omitempty"`
	Opens              int    `json:"opens,omitempty"`
	Events             int    `json:"events,omitempty"`
	Distinct           int    `json:"distinct_refused,omitempty"`
	DistinctLowerBound bool   `json:"distinct_lower_bound,omitempty"`
	// Aggregate marks capture-off (or retained aggregate)
	// groups: disk/process/pid identity survives, Dir displays
	// "[REDACTED]" live and is stripped in retained aggregates.
	// Capture-on live overflow may still carry Dir; extended
	// aggregate records strip it at the retained boundary.
	Aggregate bool `json:"aggregate,omitempty"`
}

const (
	overflowGroupCap    = 512
	overflowDirCap      = 256
	overflowDistinctCap = 8192
	overflowDirMaxRunes = 200
)

const aggregatorCap = 20000

func newAggregator() *aggregator {
	return newAggregatorWithCapture(true, maphash.Seed{})
}

func newAggregatorWithCapture(capture bool, seed maphash.Seed) *aggregator {
	if seed == (maphash.Seed{}) {
		seed = maphash.MakeSeed()
	}
	return &aggregator{
		captureFilenames: capture, seed: seed,
		files: make(map[string]*FileAgg), pids: make(map[int32]bool),
		aggregate:     make(map[uint64]*aggJoined),
		processComms:  make(map[string]bool),
		pidComms:      make(map[int32]string),
		eventsByMount: make(map[string]int), capEntries: aggregatorCap,
		overflow:       make(map[string]*OverflowAgg),
		overflowDirs:   make(map[string]bool),
		overflowKeys:   make(map[uint64]bool),
		overflowDirCap: overflowDirCap, overflowCap: overflowGroupCap,
		overflowKeyCap: overflowDistinctCap,
	}
}

// commForPID resolves an accessor pid to its bare comm for
// process-rate scanning. Source labels are resolved
// separately and may carry SMB client/user identity.
func (a *aggregator) commForPID(pid int32) string {
	if pid <= 0 {
		return "kernel"
	}
	if a.pidComms == nil {
		a.pidComms = make(map[int32]string)
	}
	if comm, ok := a.pidComms[pid]; ok {
		return comm
	}
	comm := readProcComm(pid)
	if len(a.pidComms) >= 4096 {
		a.pidComms = make(map[int32]string)
	}
	a.pidComms[pid] = comm
	return comm
}

// addAggregate is the capture-off aggregation boundary. The
// event file path is a transient classification input only
// (production fanotify watchers pre-scrub before the event
// channel; this path also scrubs direct events). Share,
// accessor pid, source label, and comm are non-filename
// identity and remain for the window.
func (a *aggregator) addAggregate(e FileEvent) {
	if a.aggregate == nil {
		a.aggregate = make(map[uint64]*aggJoined)
	}
	if a.processComms == nil {
		a.processComms = make(map[string]bool)
	}
	if a.pids == nil {
		a.pids = make(map[int32]bool)
	}
	if a.eventsByMount == nil {
		a.eventsByMount = make(map[string]int)
	}
	disk := e.disk
	share := e.share
	rel := ""
	if !e.preScrubbed {
		disk = aggregateDiskName(e.Class, e.Logical, e.Mount)
		rel = strings.TrimPrefix(strings.TrimPrefix(e.Path, e.Mount), "/")
		if isOwnRetainedRel(rel) {
			return
		}
		if share == "" {
			share = shareNameForRel(e.Class, e.Logical, rel,
				e.Mask&fanOndir != 0)
		}
	}
	a.eventsByMount[aggregateMountLabel(e.Class, e.Logical, e.Mount)]++
	if e.droppedPID0 || e.PID <= 0 {
		a.droppedPID0++
		return
	}
	if e.noPath {
		a.droppedNoPath++
		return
	}
	source := cleanSourceLabel(e.source)
	comm := e.comm
	if e.source == "" && !e.preScrubbed {
		source = cachedSourceLabel(e.PID)
	}
	if comm == "" {
		comm = processCommFromSource(source)
		if comm == "unknown" && !e.preScrubbed {
			comm = a.commForPID(e.PID)
		}
	}
	comm = cleanComm(comm)
	if comm != "" && comm != "unknown" && comm != "kernel" {
		a.processComms[comm] = true
	}
	a.pids[e.PID] = true
	identity := e.aggregateHash
	if !e.preScrubbed {
		if e.Path == "" {
			a.droppedNoPath++
			return
		}
		if rel == "" {
			a.noise += boolToInt(e.IsRead()) + boolToInt(e.IsWrite()) +
				boolToInt(e.Mask&fanOpen != 0)
			return
		}
		identity = aggregateIdentityHash(a.seed, e.Class, e.Mount, rel)
	} else if identity == 0 {
		// Pre-scrubbed mount-root touch: system noise only.
		a.noise += boolToInt(e.IsRead()) + boolToInt(e.IsWrite()) +
			boolToInt(e.Mask&fanOpen != 0)
		return
	}
	state, ok := a.aggregate[identity]
	if !ok {
		if a.capEntries > 0 && len(a.aggregate) >= a.capEntries {
			a.droppedSampled++
			a.addAggregateOverflow(e, disk, source, identity)
			return
		}
		state = &aggJoined{
			disks:       make(map[string]*aggDiskCounts),
			sources:     make(map[string]bool),
			diskSources: make(map[string]bool),
			pids:        make(map[int32]bool),
		}
		a.aggregate[identity] = state
	}
	if state.share == "" {
		state.share = share
	}
	state.pids[e.PID] = true
	if e.Time.After(state.lastSeen) {
		state.lastSeen = e.Time
	}
	if disk == "" {
		if e.IsRead() {
			state.shareReads++
		}
		if e.IsWrite() {
			state.shareWrites++
		}
		if source != "shfs" {
			state.sources[source] = true
		} else {
			state.diskSources[source] = true
		}
		return
	}
	counts := state.disks[disk]
	if counts == nil {
		counts = &aggDiskCounts{}
		state.disks[disk] = counts
	}
	if e.IsRead() {
		counts.reads++
	}
	if e.IsWrite() {
		counts.writes++
	}
	state.diskSources[source] = true
	if source != "shfs" {
		state.sources[source] = true
	}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func (a *aggregator) add(e FileEvent) {
	e.Time = utcTime(e.Time)
	if !a.captureFilenames {
		a.addAggregate(e)
		return
	}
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
			a.addOverflow(e, key)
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

func truncateRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

// addAggregateOverflow groups refused capture-off activity
// by disk + process/source + pid. Directory/file identity is
// redacted; distinct refused identities are the same keyed
// hashes used for aggregation, bounded as in full mode.
func (a *aggregator) addAggregateOverflow(e FileEvent, disk, source string, identity uint64) {
	if a.overflow == nil {
		a.overflow = make(map[string]*OverflowAgg)
		a.overflowDirs = make(map[string]bool)
		a.overflowKeys = make(map[uint64]bool)
		a.overflowDirCap = overflowDirCap
		a.overflowCap = overflowGroupCap
		a.overflowKeyCap = overflowDistinctCap
	}
	if disk == "" {
		disk = "unknown"
	}
	source = cleanSourceLabel(source)
	pid := e.PID
	key := disk + "\x00" + source + "\x00" + itoa(int(pid))
	g := a.overflow[key]
	if g == nil {
		if len(a.overflow) >= a.overflowCap-1 && key != "other\x00other\x000" {
			disk, source, pid = "other", "other", 0
			key = "other\x00other\x000"
			g = a.overflow[key]
		}
		if g == nil {
			g = &OverflowAgg{Disk: disk, Process: source, PID: pid,
				Dir: "[REDACTED]", Aggregate: true}
			a.overflow[key] = g
		}
	}
	g.Events++
	if e.IsRead() {
		g.Reads++
	}
	if e.IsWrite() {
		g.Writes++
	}
	if e.Mask&fanOpen != 0 {
		g.Opens++
	}
	if !a.overflowKeys[identity] {
		if len(a.overflowKeys) >= a.overflowKeyCap {
			g.DistinctLowerBound = true
		} else {
			a.overflowKeys[identity] = true
			g.Distinct++
		}
	}
}

func (a *aggregator) addOverflow(e FileEvent, refusedKey string) {
	if a.overflow == nil {
		a.overflow = make(map[string]*OverflowAgg)
		a.overflowDirs = make(map[string]bool)
		a.overflowKeys = make(map[uint64]bool)
		a.overflowDirCap = overflowDirCap
		a.overflowCap = overflowGroupCap
		a.overflowKeyCap = overflowDistinctCap
	}
	disk := e.Logical
	if disk == "" {
		disk = strings.TrimPrefix(e.Mount, "/mnt/")
	}
	if disk == "" {
		disk = "unknown"
	}
	rel := strings.TrimPrefix(e.Path, e.Mount)
	dir := path.Dir("/" + strings.TrimPrefix(rel, "/"))
	dir = truncateRunes(dir, overflowDirMaxRunes)
	if !a.overflowDirs[dir] {
		if len(a.overflowDirs) >= a.overflowDirCap {
			dir = "other"
		} else {
			a.overflowDirs[dir] = true
		}
	}
	pid := e.PID
	key := disk + "\x00" + itoa(int(pid)) + "\x00" + dir
	g := a.overflow[key]
	if g == nil {
		// Reserve the final slot for the all-other bucket.
		if len(a.overflow) >= a.overflowCap-1 && key != "other\x000\x00other" {
			disk, pid, dir = "other", 0, "other"
			key = "other\x000\x00other"
			g = a.overflow[key]
		}
		if g == nil {
			g = &OverflowAgg{Disk: disk, PID: pid, Dir: dir}
			a.overflow[key] = g
		}
	}
	g.Events++
	if e.IsRead() {
		g.Reads++
	}
	if e.IsWrite() {
		g.Writes++
	}
	if e.Mask&fanOpen != 0 {
		g.Opens++
	}
	h := fnv.New64a()
	_, _ = h.Write([]byte(refusedKey))
	sum := h.Sum64()
	if !a.overflowKeys[sum] {
		if len(a.overflowKeys) >= a.overflowKeyCap {
			g.DistinctLowerBound = true
		} else {
			a.overflowKeys[sum] = true
			g.Distinct++
		}
	}
}

// overflowSnapshot returns bounded, deterministically ordered
// overflow groups. Process labels resolve here, once per bounded
// group, through the existing label cache rather than per event.
func (a *aggregator) overflowSnapshot() []OverflowAgg {
	if len(a.overflow) == 0 {
		return nil
	}
	out := make([]OverflowAgg, 0, len(a.overflow))
	for _, g := range a.overflow {
		cp := *g
		if !a.captureFilenames {
			// Defensive scrub: aggregate overflow keeps
			// disk/process/pid identity; only Dir is redacted.
			cp.Dir = "[REDACTED]"
			cp.Process = cleanSourceLabel(cp.Process)
			cp.Aggregate = true
		} else if cp.PID > 0 {
			cp.Process = cachedSourceLabel(cp.PID)
		}
		out = append(out, cp)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Events != out[j].Events {
			return out[i].Events > out[j].Events
		}
		if out[i].Disk != out[j].Disk {
			return naturalLess(out[i].Disk, out[j].Disk)
		}
		if out[i].Process != out[j].Process {
			return out[i].Process < out[j].Process
		}
		if out[i].PID != out[j].PID {
			return out[i].PID < out[j].PID
		}
		return out[i].Dir < out[j].Dir
	})
	return out
}
