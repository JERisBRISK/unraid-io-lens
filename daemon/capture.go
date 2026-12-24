package main

import (
	"hash/maphash"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Contextual filename policy: capture_filenames governs live
// detail and retained_filenames governs extended history. The
// only states are aggregates everywhere (off/off), full live
// with aggregate extended history (on/off), and full everywhere
// (on/on). Capture off with retain on is invalid and always
// normalizes to retain off: extended history cannot retain
// detail live capture never collects, and normalization must
// never silently turn live capture on.
func normalizeFilenamePolicy(capture, retained bool) (bool, bool) {
	if !capture {
		retained = false
	}
	return capture, retained
}

// aggregateSource is the process/source label that may survive
// capture-off scrubbing: a bare comm such as "smbd", "shfs", or
// "rsync". Client addresses, usernames, parenthetical detail,
// and pid fallbacks never survive. Capture-on/retain-off keeps
// the existing live labels and only applies this scrub at the
// retained boundary; capture-off applies it at aggregation.
func aggregateSource(source string) string {
	source = strings.TrimSpace(source)
	if source == "" || strings.HasPrefix(source, "pid ") {
		return "unknown"
	}
	if strings.HasPrefix(source, "SMB ") ||
		strings.HasPrefix(source, "smbd[") ||
		strings.HasPrefix(source, "smbd (") {
		return "smbd"
	}
	if i := strings.Index(source, " ("); i >= 0 {
		source = source[:i]
	}
	if i := strings.IndexAny(source, " \t"); i >= 0 {
		source = source[:i]
	}
	source = cleanComm(source)
	if source == "" {
		return "unknown"
	}
	return source
}

// aggregateMetadataSource keeps the one generic share-layer
// label ("shfs (share)") because it names no share, user, or
// client; every other source collapses to bare comm.
func aggregateMetadataSource(source string) string {
	if strings.TrimSpace(source) == "shfs (share)" {
		return "shfs (share)"
	}
	return aggregateSource(source)
}

func readProcComm(pid int32) string {
	if pid <= 0 {
		return "kernel"
	}
	data, err := os.ReadFile("/proc/" + itoa(int(pid)) + "/comm")
	if err != nil {
		return "unknown"
	}
	return aggregateSource(strings.TrimSpace(string(data)))
}

// aggregateDiskName is the disk identity that may survive
// capture-off scrubbing. Share and exclusive-share mounts have
// no disk identity here: their logical name is a share name and
// must never be displayed as a disk. Array/pool/flash logical
// names and unassigned device mount names are disk identities.
func aggregateDiskName(class, logical, mount string) string {
	if class == "share" || class == "exclusive" || mount == "/mnt/user" ||
		strings.HasPrefix(mount, "/mnt/user/") {
		return ""
	}
	if logical != "" {
		return logical
	}
	if mount != "" {
		return mountBase(mount)
	}
	return ""
}

func aggregateMountLabel(class, logical, mount string) string {
	if disk := aggregateDiskName(class, logical, mount); disk != "" {
		return disk
	}
	if class == "share" || class == "exclusive" || mount == "/mnt/user" ||
		strings.HasPrefix(mount, "/mnt/user/") {
		return "share"
	}
	return "unknown"
}

func hashWithSeed(seed maphash.Seed, parts ...string) uint64 {
	var h maphash.Hash
	h.SetSeed(seed)
	for _, p := range parts {
		_, _ = h.WriteString(p)
		_ = h.WriteByte(0)
	}
	return h.Sum64()
}

// joinedNamespace mirrors joinFiles: share/array/pool views of
// one share file join, other mount classes are separate
// namespaces. The namespace string (which can contain a share
// mount path) is only a transient hash input in capture-off
// mode; the keyed hash is the only identity retained for the
// aggregation window, and it is discarded with the window.
func joinedNamespace(class, mount string) string {
	if class != "" && class != "share" && class != "array" &&
		class != "pool" {
		return class + ":" + mount
	}
	return "share"
}

func aggregateIdentityHash(seed maphash.Seed, class, mount, rel string) uint64 {
	return hashWithSeed(seed, joinedNamespace(class, mount), rel)
}

// aggDiskCounts is one disk's read/write event counts for one
// hashed joined identity.
type aggDiskCounts struct {
	reads  int
	writes int
}

// aggJoined is capture-off aggregation state for one hashed
// joined identity. It deliberately has no path, share, user,
// client address, pid, or directory field. Sources are bare
// comm labels only. The map key is a keyed hash of the joined
// namespace+relative path, held only for one window so share
// and disk layers can join and distinct files can be counted
// without storing filenames in RAM state.
type aggJoined struct {
	disks       map[string]*aggDiskCounts
	shareReads  int
	shareWrites int
	sources     map[string]bool // non-shfs comm labels
	diskSources map[string]bool // disk-layer comm labels (fallback)
	lastSeen    time.Time
}

func (s *aggJoined) sourceKey() string {
	var sources []string
	for source := range s.sources {
		if source != "" && source != "unknown" {
			sources = append(sources, source)
		}
	}
	sort.Strings(sources)
	if len(sources) > 0 {
		return strings.Join(sources, ", ")
	}
	if s.diskSources["shfs"] {
		return "shfs"
	}
	for source := range s.diskSources {
		if source != "" && source != "unknown" {
			return source
		}
	}
	if s.sources["unknown"] || s.diskSources["unknown"] {
		return "unknown"
	}
	return "unknown"
}

func (s *aggJoined) diskTotals() (reads, writes int) {
	for _, c := range s.disks {
		reads += c.reads
		writes += c.writes
	}
	return reads, writes
}

// aggregateRows collapses hashed joined identities into live
// activity groups by disk + direction + process/source. Each
// row carries one source label, the distinct-file count for
// that group/direction, and no filename/directory/share path.
// Share-layer-only activity keeps an empty disk list rather
// than inventing a disk or naming the share.
func (a *aggregator) aggregateRows() (reads, writes []*JoinedRow) {
	type groupKey struct {
		disk, dir, source string
	}
	groups := make(map[groupKey]*JoinedRow)
	add := func(disk, dir, source string, events int, lastSeen time.Time) {
		if events <= 0 {
			return
		}
		key := groupKey{disk: disk, dir: dir, source: source}
		row := groups[key]
		if row == nil {
			row = &JoinedRow{
				Rel: "[REDACTED]", Share: "[REDACTED]",
				Sources:   []string{source},
				Aggregate: true, Direction: dir,
			}
			if disk != "" {
				row.Disks = []string{disk}
			} else {
				row.Disks = []string{}
			}
			groups[key] = row
		}
		if dir == "read" {
			row.Reads += events
		} else {
			row.Writes += events
		}
		row.Files++
		if lastSeen.After(row.LastSeen) {
			row.LastSeen = lastSeen
		}
	}
	for _, state := range a.aggregate {
		source := state.sourceKey()
		diskReads, diskWrites := state.diskTotals()
		if diskReads+diskWrites > 0 {
			for disk, counts := range state.disks {
				add(disk, "read", source, counts.reads, state.lastSeen)
				add(disk, "write", source, counts.writes, state.lastSeen)
			}
			continue
		}
		add("", "read", source, state.shareReads, state.lastSeen)
		add("", "write", source, state.shareWrites, state.lastSeen)
	}
	for _, row := range groups {
		if row.Direction == "read" {
			reads = append(reads, row)
		} else {
			writes = append(writes, row)
		}
	}
	reads = rankedRows(reads, func(r *JoinedRow) int { return r.Reads })
	writes = rankedRows(writes, func(r *JoinedRow) int { return r.Writes })
	return reads, writes
}

// aggregateFileAgg is the retained-history file aggregate for a
// capture-off window. It matches the capture-on/retain-off
// retained boundary semantics (one joined identity contributes
// its joined event total to each disk it touched, share-only
// identities use the empty disk) without ever materializing a
// filename row. Live activity groups above are per-disk event
// counts; this internal form exists so retained files/events
// do not double-count a file merely because two sources
// touched it in the same window.
func (a *aggregator) aggregateFileAgg() []retainedFileAgg {
	agg := make(map[string]*retainedFileAgg)
	add := func(disk, dir string, events int) {
		if events <= 0 {
			return
		}
		key := disk + "\x00" + dir
		row := agg[key]
		if row == nil {
			row = &retainedFileAgg{Disk: disk, Dir: dir}
			agg[key] = row
		}
		row.Files++
		row.Events += events
	}
	for _, state := range a.aggregate {
		diskReads, diskWrites := state.diskTotals()
		if diskReads+diskWrites > 0 {
			for disk := range state.disks {
				add(disk, "read", diskReads)
				add(disk, "write", diskWrites)
			}
			continue
		}
		add("", "read", state.shareReads)
		add("", "write", state.shareWrites)
	}
	out := make([]retainedFileAgg, 0, len(agg))
	for _, row := range agg {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Disk != out[j].Disk {
			return naturalLess(out[i].Disk, out[j].Disk)
		}
		return out[i].Dir < out[j].Dir
	})
	return out
}

// aggregateSMBOpen collapses smbstatus open files by access
// mask. Share, relative path, client, and user display as
// [REDACTED] to preserve table shape; pid and deleted state
// do not survive. Retained aggregates keep access counts
// only, with no redacted pseudo-path fields.
func aggregateSMBOpen(open []SMBOpenFile) []SMBOpenFile {
	counts := make(map[string]int)
	for _, f := range open {
		if f.Aggregate && f.Count > 0 {
			counts[f.Access] += f.Count
		} else {
			counts[f.Access]++
		}
	}
	accesses := make([]string, 0, len(counts))
	for access := range counts {
		accesses = append(accesses, access)
	}
	sort.Strings(accesses)
	out := make([]SMBOpenFile, 0, len(accesses))
	for _, access := range accesses {
		out = append(out, SMBOpenFile{
			Share: "[REDACTED]", Rel: "[REDACTED]",
			Client: "[REDACTED]", User: "[REDACTED]",
			Access: access, Count: counts[access], Aggregate: true,
		})
	}
	return out
}

// scrubMountStatuses removes share-identifying mount roster
// detail from a capture-off snapshot. Disk/pool mount paths and
// logical names remain; share/exclusive mounts collapse to the
// generic share layer and degraded text (which can embed a
// duplicate-view mount path) is dropped for those mounts.
func scrubMountStatuses(in []MountStatus) []MountStatus {
	if in == nil {
		return nil
	}
	out := make([]MountStatus, len(in))
	copy(out, in)
	for i := range out {
		if out[i].Class == "exclusive" ||
			strings.HasPrefix(out[i].Path, "/mnt/user/") {
			out[i].Path = "/mnt/user/[REDACTED]"
			out[i].Logical = "[REDACTED]"
			out[i].Degraded = ""
		}
	}
	return out
}

// procObservation is one transient /proc process observation.
// The pid exists only while a capture-off snapshot/baseline is
// being built; stored baselines key counters by a keyed pid
// hash plus comm, never by raw pid.
type procObservation struct {
	pid  int32
	comm string
	io   ProcIO
}

type procBaselineEntry struct {
	comm string
	io   ProcIO
}

// procBaseline is the previous-window process counter baseline.
// Capture-on keeps the existing pid-keyed form. Capture-off
// stores only keyed pid hashes, comm labels, and counters, so
// aggregate process rates can still be exact per process
// without retaining pids in RAM state.
type procBaseline struct {
	seed   maphash.Seed
	byPID  map[int32]ProcIO
	byHash map[uint64]procBaselineEntry
}

func newProcBaseline(seed maphash.Seed) *procBaseline {
	if seed == (maphash.Seed{}) {
		seed = maphash.MakeSeed()
	}
	return &procBaseline{
		seed:   seed,
		byPID:  make(map[int32]ProcIO),
		byHash: make(map[uint64]procBaselineEntry),
	}
}

func (b *procBaseline) pidHash(pid int32) uint64 {
	return hashWithSeed(b.seed, "pid", itoa(int(pid)))
}

// scanProcObservations enumerates /proc transiently and returns
// counters for processes whose comm is in comms. Raw pids in
// the result must not be stored by capture-off callers.
func scanProcObservations(comms map[string]bool) []procObservation {
	if len(comms) == 0 {
		return nil
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}
	var out []procObservation
	for _, entry := range entries {
		pid64, err := strconv.ParseInt(entry.Name(), 10, 32)
		if err != nil || pid64 <= 0 {
			continue
		}
		pid := int32(pid64)
		comm := readProcComm(pid)
		if !comms[comm] {
			continue
		}
		io, err := readProcIO(pid)
		if err != nil {
			continue
		}
		io.PID = 0
		io.Comm = comm
		out = append(out, procObservation{pid: pid, comm: comm, io: io})
	}
	return out
}

type procScanner func(comms map[string]bool) []procObservation

// aggregateProcRates sums per-process deltas by comm. A process
// contributes only when the same hashed identity and comm were
// in the previous baseline, matching capture-on first-window
// behavior. Returned rows have pid 0 and an aggregate count of
// contributing processes.
func aggregateProcRates(prev *procBaseline,
	current []procObservation, elapsed float64) []ProcRate {
	if prev == nil {
		return nil
	}
	byComm := make(map[string]*ProcRate)
	for _, obs := range current {
		entry, ok := prev.byHash[prev.pidHash(obs.pid)]
		if !ok || entry.comm != obs.comm {
			continue
		}
		rate := procRate(entry.io, obs.io, elapsed)
		agg := byComm[obs.comm]
		if agg == nil {
			agg = &ProcRate{Comm: obs.comm, Aggregate: true}
			byComm[obs.comm] = agg
		}
		agg.ReadMBs += rate.ReadMBs
		agg.WriteMBs += rate.WriteMBs
		agg.BlockReadMBs += rate.BlockReadMBs
		agg.BlockWriteMBs += rate.BlockWriteMBs
		agg.Count++
	}
	out := make([]ProcRate, 0, len(byComm))
	for _, agg := range byComm {
		out = append(out, *agg)
	}
	sortProcRates(out)
	return out
}

// nextProcBaseline builds the stored baseline for the next
// window. Capture-on preserves pid-keyed counters for pids the
// aggregator saw. Capture-off scans only comms seen this
// window and stores hashed identities.
func nextProcBaseline(prev *procBaseline, agg *aggregator,
	scanner procScanner) *procBaseline {
	if prev == nil {
		prev = newProcBaseline(maphash.Seed{})
	}
	next := newProcBaseline(prev.seed)
	if agg == nil {
		return next
	}
	if agg.captureFilenames {
		for pid := range agg.pids {
			if io, err := readProcIO(pid); err == nil {
				next.byPID[pid] = io
			}
		}
		return next
	}
	if scanner == nil {
		scanner = scanProcObservations
	}
	for _, obs := range scanner(agg.processComms) {
		io := obs.io
		io.PID = 0
		io.Comm = obs.comm
		next.byHash[next.pidHash(obs.pid)] = procBaselineEntry{
			comm: obs.comm, io: io,
		}
	}
	return next
}
