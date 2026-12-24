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

// cleanSourceLabel preserves non-filename source identity:
// SMB client/user labels, parenthetical detail, and pid
// fallbacks survive filename redaction. Only Samba's truncated
// comm form is normalized, because it embeds a partial client
// address and looks like a distinct source.
func cleanSourceLabel(source string) string {
	source = strings.TrimSpace(source)
	if source == "" {
		return "unknown"
	}
	if strings.HasPrefix(source, "smbd[") {
		return "smbd (SMB client)"
	}
	return source
}

// aggregateSource is retained as the historical name for the
// source-label cleanup at aggregate boundaries. It no longer
// strips client/user/pid identity: capture/retain filenames
// governs file paths and names only.
func aggregateSource(source string) string {
	return cleanSourceLabel(source)
}

// processCommFromSource derives the bare comm used for process
// rate scanning from a source label. SMB labels map to smbd;
// other labels use their first token ("shfs (share)" -> shfs).
func processCommFromSource(source string) string {
	source = cleanSourceLabel(source)
	if strings.HasPrefix(source, "SMB ") || strings.HasPrefix(source, "smbd") {
		return "smbd"
	}
	if strings.HasPrefix(source, "pid ") {
		return "unknown"
	}
	if i := strings.IndexAny(source, " \t("); i >= 0 {
		source = source[:i]
	}
	source = cleanComm(source)
	if source == "" {
		return "unknown"
	}
	return source
}

// aggregateMetadataSource preserves the actor identity,
// including the generic share-layer label ("shfs (share)")
// and SMB client/user labels.
func aggregateMetadataSource(source string) string {
	return cleanSourceLabel(source)
}

// shareNameForRel extracts the share identity from a
// mount-relative path without retaining the file path. A
// slash proves the first component is a share/directory
// container; at the top level only share/exclusive mounts
// (whose entries are shares) or a directory event prove it,
// so a root filename is never mistaken for a share.
func shareNameForRel(class, logical, rel string, isDir bool) string {
	if class == "exclusive" && logical != "" {
		return logical
	}
	rel = strings.TrimPrefix(rel, "/")
	if rel == "" {
		return ""
	}
	if i := strings.Index(rel, "/"); i >= 0 {
		return rel[:i]
	}
	if class == "share" || isDir {
		return rel
	}
	return ""
}

func readProcComm(pid int32) string {
	if pid <= 0 {
		return "kernel"
	}
	data, err := os.ReadFile("/proc/" + itoa(int(pid)) + "/comm")
	if err != nil {
		return "unknown"
	}
	return cleanComm(strings.TrimSpace(string(data)))
}

// aggregateDiskName is the disk identity for a mount. Share
// and exclusive-share mounts have no disk identity here:
// their logical name is a share name, preserved separately as
// share identity, and must never be displayed as a disk.
// Array/pool/flash logical names and unassigned device mount
// names are disk identities.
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
	if mount != "" {
		return mount
	}
	if disk := aggregateDiskName(class, logical, mount); disk != "" {
		return "/mnt/" + disk
	}
	if class == "share" || class == "exclusive" {
		return "/mnt/user"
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
// joined identity. It deliberately has no file path or
// directory field. Share, accessor pids, and source labels
// are non-filename identity and are retained. The map key is
// a keyed hash of the joined namespace+relative path, held
// only for one window so share and disk layers can join and
// distinct files can be counted without storing filenames.
type aggJoined struct {
	share       string
	disks       map[string]*aggDiskCounts
	shareReads  int
	shareWrites int
	sources     map[string]bool // non-shfs source labels
	diskSources map[string]bool // disk-layer source labels (fallback)
	pids        map[int32]bool
	lastSeen    time.Time
}

func (s *aggJoined) sourceKey(st SMBStatus) string {
	// Resolve SMB accessor pids to authoritative client/user
	// labels when smbstatus knows them; generic smbd labels
	// for those pids are the same clients, not extra sources.
	clients := make(map[string]bool)
	for pid := range s.pids {
		if c, ok := st.ClientsByPID[int(pid)]; ok &&
			(c.Client != "" || c.User != "") {
			clients[smbLabel(c)] = true
		}
	}
	var sources []string
	for source := range s.sources {
		source = cleanSourceLabel(source)
		if source == "" || source == "unknown" {
			continue
		}
		if len(clients) > 0 && isSMBSourceLabel(source) {
			continue
		}
		sources = append(sources, source)
	}
	for label := range clients {
		sources = append(sources, label)
	}
	sort.Strings(sources)
	if len(sources) > 0 {
		return strings.Join(sources, ", ")
	}
	if s.diskSources["shfs"] {
		return "shfs"
	}
	var diskSources []string
	for source := range s.diskSources {
		source = cleanSourceLabel(source)
		if source != "" && source != "unknown" {
			diskSources = append(diskSources, source)
		}
	}
	sort.Strings(diskSources)
	if len(diskSources) > 0 {
		return strings.Join(diskSources, ", ")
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
// activity groups by disk + direction + share + source. Each
// row's Rel is [REDACTED]; share/source identity, the
// distinct-file count, and event counts survive. Share-layer-
// only activity keeps an empty disk list rather than
// inventing a disk.
func (a *aggregator) aggregateRows() (reads, writes []*JoinedRow) {
	return a.aggregateRowsWithSMB(SMBStatus{})
}

func (a *aggregator) aggregateRowsWithSMB(st SMBStatus) (reads, writes []*JoinedRow) {
	type groupKey struct {
		disk, dir, share, source string
	}
	groups := make(map[groupKey]*JoinedRow)
	add := func(disk, dir, share, source string, events int, lastSeen time.Time) {
		if events <= 0 {
			return
		}
		key := groupKey{disk: disk, dir: dir, share: share, source: source}
		row := groups[key]
		if row == nil {
			row = &JoinedRow{
				Rel: "[REDACTED]", Share: share,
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
		source := state.sourceKey(st)
		diskReads, diskWrites := state.diskTotals()
		if diskReads+diskWrites > 0 {
			for disk, counts := range state.disks {
				add(disk, "read", state.share, source, counts.reads, state.lastSeen)
				add(disk, "write", state.share, source, counts.writes, state.lastSeen)
			}
			continue
		}
		add("", "read", state.share, source, state.shareReads, state.lastSeen)
		add("", "write", state.share, source, state.shareWrites, state.lastSeen)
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

// aggregateFileAgg is the retained-history file aggregate for
// a capture-off window. It matches the capture-on/retain-off
// retained boundary semantics (one joined identity contributes
// its joined event total to each disk it touched, share-only
// identities use the empty disk) without ever materializing a
// filename row. Share/source identity groups the aggregate.
func (a *aggregator) aggregateFileAgg() []retainedFileAgg {
	return a.aggregateFileAggWithSMB(SMBStatus{})
}

func (a *aggregator) aggregateFileAggWithSMB(st SMBStatus) []retainedFileAgg {
	agg := make(map[string]*retainedFileAgg)
	add := func(disk, dir, share, source string, events int) {
		if events <= 0 {
			return
		}
		key := disk + "\x00" + dir + "\x00" + share + "\x00" + source
		row := agg[key]
		if row == nil {
			row = &retainedFileAgg{Disk: disk, Dir: dir,
				Share: share, Source: source}
			agg[key] = row
		}
		row.Files++
		row.Events += events
	}
	for _, state := range a.aggregate {
		source := state.sourceKey(st)
		diskReads, diskWrites := state.diskTotals()
		if diskReads+diskWrites > 0 {
			for disk := range state.disks {
				add(disk, "read", state.share, source, diskReads)
				add(disk, "write", state.share, source, diskWrites)
			}
			continue
		}
		add("", "read", state.share, source, state.shareReads)
		add("", "write", state.share, source, state.shareWrites)
	}
	out := make([]retainedFileAgg, 0, len(agg))
	for _, row := range agg {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Disk != out[j].Disk {
			return naturalLess(out[i].Disk, out[j].Disk)
		}
		if out[i].Dir != out[j].Dir {
			return out[i].Dir < out[j].Dir
		}
		if out[i].Share != out[j].Share {
			return naturalLess(out[i].Share, out[j].Share)
		}
		return out[i].Source < out[j].Source
	})
	return out
}

// aggregateSMBOpen collapses smbstatus open files by
// client + user + share + pid + access (+ deleted state).
// Only the file path is redacted; the rest is non-filename
// identity the SMB table exists to show. Count is the number
// of open files collapsed into the row.
func aggregateSMBOpen(open []SMBOpenFile) []SMBOpenFile {
	type key struct {
		client, user, share, access string
		pid                         int
		deleted                     bool
	}
	groups := make(map[key]*SMBOpenFile)
	for _, f := range open {
		k := key{f.Client, f.User, f.Share, f.Access, f.PID, f.Deleted}
		row := groups[k]
		if row == nil {
			row = &SMBOpenFile{
				Share: f.Share, Rel: "[REDACTED]",
				Client: f.Client, User: f.User, PID: f.PID,
				Access: f.Access, Deleted: f.Deleted,
				Aggregate: true,
			}
			groups[k] = row
		}
		if f.Aggregate && f.Count > 0 {
			row.Count += f.Count
		} else {
			row.Count++
		}
	}
	out := make([]SMBOpenFile, 0, len(groups))
	for _, row := range groups {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Client != out[j].Client {
			return naturalLess(out[i].Client, out[j].Client)
		}
		if out[i].User != out[j].User {
			return naturalLess(out[i].User, out[j].User)
		}
		if out[i].Share != out[j].Share {
			return naturalLess(out[i].Share, out[j].Share)
		}
		if out[i].PID != out[j].PID {
			return out[i].PID < out[j].PID
		}
		if out[i].Access != out[j].Access {
			return out[i].Access < out[j].Access
		}
		return !out[i].Deleted && out[j].Deleted
	})
	return out
}

// scrubMountStatuses is now an identity copy: mount paths
// and share logical names are non-filename identity and
// survive capture-off. Kept as a seam so callers do not need
// policy branches.
func scrubMountStatuses(in []MountStatus) []MountStatus {
	if in == nil {
		return nil
	}
	out := make([]MountStatus, len(in))
	copy(out, in)
	return out
}

// procObservation is one /proc process observation. PID and
// comm are non-filename identity and survive capture-off.
type procObservation struct {
	pid  int32
	comm string
	io   ProcIO
}

// procBaseline is the previous-window process counter
// baseline, pid-keyed in both filename modes.
type procBaseline struct {
	seed  maphash.Seed
	byPID map[int32]ProcIO
}

func newProcBaseline(seed maphash.Seed) *procBaseline {
	if seed == (maphash.Seed{}) {
		seed = maphash.MakeSeed()
	}
	return &procBaseline{
		seed:  seed,
		byPID: make(map[int32]ProcIO),
	}
}

// scanProcObservations enumerates /proc and returns counters
// for processes whose comm is in comms.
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
		io.PID = pid
		io.Comm = comm
		out = append(out, procObservation{pid: pid, comm: comm, io: io})
	}
	return out
}

type procScanner func(comms map[string]bool) []procObservation

// aggregateProcRates returns per-process deltas for
// capture-off snapshots. Rows keep pid/comm identity and are
// marked aggregate only because filenames are redacted; a
// process contributes only when it was in the previous
// baseline, matching capture-on first-window behavior.
func aggregateProcRates(prev *procBaseline,
	current []procObservation, elapsed float64) []ProcRate {
	if prev == nil {
		return nil
	}
	var out []ProcRate
	for _, obs := range current {
		entry, ok := prev.byPID[obs.pid]
		if !ok {
			continue
		}
		if entry.Comm != "" && obs.comm != "" && entry.Comm != obs.comm {
			continue
		}
		cur := obs.io
		cur.PID = obs.pid
		if cur.Comm == "" {
			cur.Comm = obs.comm
		}
		rate := procRate(entry, cur, elapsed)
		rate.Aggregate = true
		rate.Count = 1
		out = append(out, rate)
	}
	sortProcRates(out)
	return out
}

// nextProcBaseline builds the stored baseline for the next
// window from accessor pids the aggregator saw, in both
// filename modes. The scanner is a test hook for capture-off
// snapshots built from synthetic observations.
func nextProcBaseline(prev *procBaseline, agg *aggregator,
	scanner procScanner) *procBaseline {
	if prev == nil {
		prev = newProcBaseline(maphash.Seed{})
	}
	next := newProcBaseline(prev.seed)
	if agg == nil {
		return next
	}
	if !agg.captureFilenames && scanner != nil {
		for _, obs := range scanner(agg.processComms) {
			io := obs.io
			io.PID = obs.pid
			io.Comm = obs.comm
			next.byPID[obs.pid] = io
		}
		return next
	}
	for pid := range agg.pids {
		if io, err := readProcIO(pid); err == nil {
			next.byPID[pid] = io
		}
	}
	return next
}
