package main

import (
	"encoding/binary"
	"fmt"
	"hash/maphash"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Directory-entry (metadata) capture: rename/create/delete.
//
// These events are not delivered to the fd-reporting group used for
// reads/writes. They require a FAN_REPORT_DFID_NAME_TARGET group,
// which reports file-handle info records instead of fds (probe on
// Erebor 2026-12-22, docs/DESIGN.md). FAN_RENAME carries both the
// old and new directory-entry names in one event, so no pairing is
// needed; MOVED_FROM/TO are deliberately not subscribed (they would
// triple-report every rename). shfs refuses fid marks (zero fsid),
// so metadata groups exist only on disk/cache mounts — share-layer
// operations still deliver at the disk layer with pid=shfs.
//
// Safety: read-only. Parent paths are resolved with
// open_by_handle_at(O_PATH) + /proc/self/fd readlink, exactly like
// the fd group's path resolution: file contents are never opened,
// nothing is statted or listed, and marks alone cannot wake a
// sleeping disk.
const (
	fanCreate               = 0x00000100
	fanDelete               = 0x00000200
	fanRename               = 0x10000000
	fanReportFID            = 0x00000200
	fanReportDirFID         = 0x00000400
	fanReportName           = 0x00000800
	fanReportTarget         = 0x00001000
	fanReportDFIDNameTarget = fanReportDirFID | fanReportName |
		fanReportFID | fanReportTarget

	fanInfoFID         = 1
	fanInfoDFIDName    = 2
	fanInfoDFID        = 3
	fanInfoOldDFIDName = 10
	fanInfoNewDFIDName = 12
)

const metaEventMask = fanRename | fanCreate | fanDelete |
	fanOndir | fanEventOnChild

// oPath is O_PATH (010000000 octal); Go's syscall package does not
// export it on linux/amd64.
const oPath = 0x200000

// sysOpenByHandleAt is __NR_open_by_handle_at on x86_64 (the only
// architecture Unraid ships); Go's syscall table omits it there.
const sysOpenByHandleAt = 304

const (
	metaCap        = 50   // retained recent events in snapshot/UI
	metaPendingCap = 5000 // new-event deltas queued per retained tick
	metaCacheCap   = 512  // fid -> parent path cache entries
	metaCoalesceIn = 10 * time.Second
	metaDedupeIn   = 500 * time.Millisecond
)

// MetadataEvent is one rename/create/delete, paths relative to the
// mount (share/.../name form, like JoinedRow.Rel). Count > 1 means
// identical events coalesced inside the coalesce window.
type MetadataEvent struct {
	// Time is the latest event receipt instant (UTC
	// RFC3339Nano); EventTimeFirst is the first receipt in
	// a coalesced group. EventSequence..EventSequenceLast
	// is the monotonic per-boot occurrence range;
	// CaptureCorrelationID is the capture window that most
	// recently drained an occurrence into extended history.
	Time                 time.Time `json:"time"`
	EventTimeFirst       time.Time `json:"event_time_first,omitempty"`
	EventSequence        uint64    `json:"event_sequence,omitempty"`
	EventSequenceLast    uint64    `json:"event_sequence_last,omitempty"`
	CaptureCorrelationID string    `json:"capture_correlation_id,omitempty"`
	Type                 string    `json:"type"` // rename | create | delete
	Old                  string    `json:"old,omitempty"`
	New                  string    `json:"new,omitempty"`
	Path                 string    `json:"path,omitempty"` // create/delete
	Disk                 string    `json:"disk,omitempty"`
	Source               string    `json:"source,omitempty"`
	PID                  int32     `json:"pid,omitempty"`
	Dir                  bool      `json:"dir,omitempty"`
	Count                int       `json:"count,omitempty"`
	// Aggregate marks a filename-redacted count row grouped
	// by disk/type/source/pid/dir: Old/New/Path "[REDACTED]",
	// Count is occurrences. Source/PID identity survives.
	Aggregate bool `json:"aggregate,omitempty"`

	pid int32  // internal mirror of PID for dedupe/legacy paths
	seq uint64 // internal: retained delta sequence, not serialized per-event
	// dedupeHash is a keyed hash of the operation identity
	// for capture-off duplicate-mount dedupe. Raw names/pid
	// are transient hash inputs only.
	dedupeHash uint64
}

// fidRecord is one parsed fanotify_event_info_fid record.
type fidRecord struct {
	typ    uint8
	fsid   [8]byte
	handle []byte // opaque struct file_handle, for open_by_handle_at
	name   string // DFID_NAME records only
}

// rawMetaEvent is one parsed metadata notification before path
// resolution.
type rawMetaEvent struct {
	mask    uint64
	pid     int32
	records []fidRecord
}

// parseMetaEvent decodes one event (metadata + info records) from
// buf. Bounds-checked throughout: malformed records stop parsing of
// that event, never panic, never read past eventLen.
func parseMetaEvent(buf []byte) (rawMetaEvent, int, bool) {
	var ev rawMetaEvent
	if len(buf) < 24 {
		return ev, 0, false
	}
	eventLen := int(binary.LittleEndian.Uint32(buf[0:4]))
	metaLen := int(binary.LittleEndian.Uint16(buf[6:8]))
	if eventLen < 24 || eventLen > len(buf) || metaLen < 24 || metaLen > eventLen {
		return ev, 0, false
	}
	ev.mask = binary.LittleEndian.Uint64(buf[8:16])
	ev.pid = int32(binary.LittleEndian.Uint32(buf[20:24]))
	for off := metaLen; off+4 <= eventLen; {
		recLen := int(binary.LittleEndian.Uint16(buf[off+2 : off+4]))
		if recLen < 4 || off+recLen > eventLen {
			break
		}
		rec := buf[off : off+recLen]
		if r, ok := parseFidRecord(rec); ok {
			ev.records = append(ev.records, r)
		}
		off += recLen
	}
	return ev, eventLen, true
}

// parseFidRecord decodes one info record. Layout:
// header(4) fsid(8) file_handle{handle_bytes u32, handle_type i32,
// f_handle[handle_bytes]} [name NUL-terminated].
func parseFidRecord(rec []byte) (fidRecord, bool) {
	var r fidRecord
	if len(rec) < 4 {
		return r, false
	}
	r.typ = rec[0]
	switch r.typ {
	case fanInfoFID, fanInfoDFIDName, fanInfoDFID,
		fanInfoOldDFIDName, fanInfoNewDFIDName:
	default:
		return r, false // pidfd/error/unknown: not ours, skip
	}
	if len(rec) < 12+8 {
		return r, false
	}
	copy(r.fsid[:], rec[4:12])
	handleBytes := int(binary.LittleEndian.Uint32(rec[12:16]))
	if handleBytes < 0 || 12+8+handleBytes > len(rec) {
		return r, false
	}
	r.handle = append([]byte(nil), rec[12:12+8+handleBytes]...)
	if r.typ == fanInfoDFIDName || r.typ == fanInfoOldDFIDName ||
		r.typ == fanInfoNewDFIDName {
		name := rec[12+8+handleBytes:]
		if i := indexByte(name, 0); i >= 0 {
			name = name[:i]
		}
		r.name = string(name)
	}
	return r, true
}

func indexByte(b []byte, c byte) int {
	for i, x := range b {
		if x == c {
			return i
		}
	}
	return -1
}

// fidCache is a bounded fid -> parent-path cache. Deleted parents
// resolve to ESTALE or a " (deleted)" suffix, so caching resolved
// parents keeps later events in the same directory nameable.
type fidCache struct {
	// mu guards paths/order: watcher goroutines resolve parents
	// concurrently with a main-loop purge (SIGUSR1) and with
	// the data-readout count.
	mu    sync.Mutex
	paths map[string]string
	order []string
}

func newFidCache() *fidCache {
	return &fidCache{paths: make(map[string]string)}
}

func (c *fidCache) get(key string) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	p, ok := c.paths[key]
	return p, ok
}

func (c *fidCache) put(key, p string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.paths[key]; !ok {
		c.order = append(c.order, key)
		if len(c.order) > metaCacheCap {
			delete(c.paths, c.order[0])
			c.order = c.order[1:]
		}
	}
	c.paths[key] = p
}

// clear empties the cache (Settings purge). Later events simply
// re-resolve and re-seed it.
func (c *fidCache) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.paths = make(map[string]string)
	c.order = nil
}

func (c *fidCache) len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.paths)
}

// metaWatcher owns one FAN_REPORT_DFID_NAME_TARGET group on one
// disk/cache mount. No mount fd is held: a permanently open mount
// directory can make array unmount return EBUSY. Handle resolution
// opens the mount on demand (O_RDONLY: an O_PATH mount fd makes
// open_by_handle_at fail on btrfs, verified live) and closes it
// immediately.
type metaWatcher struct {
	mount    string
	logical  string
	fd       int
	markKind string
	cache    *fidCache
	// captureFilenames=false never resolves or caches parent
	// paths and never emits names: convert returns a
	// disk/type/source/pid aggregate count event plus a keyed
	// dedupe hash. seed is shared with the daemon policy.
	captureFilenames bool
	seed             maphash.Seed
	pidComms         map[int32]string
	// resolveErrLogged dedupes parent-resolution failure logs.
	resolveErrLogged bool
}

func newMetaWatcherMount(info Mount) (*metaWatcher, error) {
	mount := info.Path
	fd, _, errno := syscall.Syscall(syscall.SYS_FANOTIFY_INIT,
		uintptr(fanCloexec|fanReportDFIDNameTarget), 0, 0)
	if fd == ^uintptr(0) {
		return nil, fmt.Errorf("fanotify_init (fid): %w", errno)
	}
	pathPtr, err := syscall.BytePtrFromString(mount)
	if err != nil {
		syscall.Close(int(fd))
		return nil, err
	}
	var markErr syscall.Errno
	for _, cand := range []struct {
		flags uintptr
		kind  string
	}{{fanMarkAdd | fanMarkFilesystem, "filesystem"}, {fanMarkAdd | fanMarkMount, "mount"}} {
		_, _, markErr = syscall.Syscall6(syscall.SYS_FANOTIFY_MARK,
			fd, cand.flags, uintptr(metaEventMask), uintptr(atFdcwd),
			uintptr(unsafe.Pointer(pathPtr)), 0)
		if markErr == 0 {
			logical := info.Logical
			if logical == "" {
				logical = mountBase(mount)
			}
			return &metaWatcher{mount: mount, logical: logical, fd: int(fd),
				markKind: cand.kind, cache: newFidCache(),
				captureFilenames: true, seed: maphash.MakeSeed(),
				pidComms: make(map[int32]string)}, nil
		}
	}
	syscall.Close(int(fd))
	return nil, fmt.Errorf("fanotify_mark (fid) %s: %w", mount, markErr)
}

// purgeCache clears this watcher's fid->path cache (purge).
func (w *metaWatcher) purgeCache() {
	if w != nil && w.cache != nil {
		w.cache.clear()
	}
}

// cacheLen is this watcher's fid cache entry count (readout).
func (w *metaWatcher) cacheLen() int {
	if w == nil || w.cache == nil {
		return 0
	}
	return w.cache.len()
}

func (w *metaWatcher) close() { syscall.Close(w.fd) }

func newMetaWatcher(mount string) (*metaWatcher, error) {
	return newMetaWatcherMount(Mount{Path: mount})
}

// resolveParent turns a parent-directory fid record into a path
// relative to the mount. O_PATH only: never opens contents.
func (w *metaWatcher) resolveParent(r fidRecord) (string, bool) {
	key := string(r.fsid[:]) + "\x00" + string(r.handle)
	if p, ok := w.cache.get(key); ok {
		return p, true
	}
	if len(r.handle) == 0 {
		return "", false
	}
	mountFd, err := syscall.Open(w.mount,
		syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return "", false
	}
	fd, _, errno := syscall.Syscall(sysOpenByHandleAt,
		uintptr(mountFd), uintptr(unsafe.Pointer(&r.handle[0])),
		uintptr(oPath|syscall.O_CLOEXEC))
	syscall.Close(mountFd)
	if fd == ^uintptr(0) {
		if !w.resolveErrLogged {
			w.resolveErrLogged = true
			fmt.Fprintf(os.Stderr,
				"metadata %s: open_by_handle_at: %v (further failures suppressed)\n",
				w.mount, errno)
		}
		return "", false
	}
	p, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", int(fd)))
	syscall.Close(int(fd))
	if err != nil {
		return "", false
	}
	p = strings.TrimSuffix(p, " (deleted)")
	rel := relToMount(w.mount, p)
	w.cache.put(key, rel)
	return rel, true
}

// relToMount strips the mount prefix: /mnt/disk1/media/x -> media/x.
// Paths outside the mount (bind mounts) pass through trimmed of the
// leading slash so display stays share/.../name shaped.
func relToMount(mount, p string) string {
	if p == mount {
		return ""
	}
	if strings.HasPrefix(p, mount+"/") {
		return strings.TrimPrefix(p, mount+"/")
	}
	return strings.TrimPrefix(p, "/")
}

func joinRel(parent, name string) string {
	if parent == "" {
		return name
	}
	if name == "" {
		return parent
	}
	return path.Join(parent, name)
}

// metaSource labels the actor. Share-layer operations deliver at the
// disk layer with pid=shfs: label that honestly rather than
// inventing a client. Direct disk access keeps its process name.
func metaSource(pid int32) string {
	if pid <= 0 {
		return "kernel"
	}
	if data, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
		if strings.TrimSpace(string(data)) == "shfs" {
			return "shfs (share)"
		}
	}
	return sourceLabel(pid)
}

func (w *metaWatcher) aggregateSourceForPID(pid int32) string {
	// Source identity is not filename detail: SMB client/user
	// labels and shfs (share) survive redaction.
	return metaSource(pid)
}

// convertAggregate classifies a capture-off metadata event by
// disk/type/source/pid/dir. Entry names and parent handles
// are transient dedupe-hash inputs; parent paths are not
// resolved and the fid cache is neither read nor populated.
func (w *metaWatcher) convertAggregate(raw rawMetaEvent, now time.Time) (MetadataEvent, bool) {
	var typ string
	switch {
	case raw.mask&fanRename != 0:
		typ = "rename"
	case raw.mask&fanCreate != 0:
		typ = "create"
	case raw.mask&fanDelete != 0:
		typ = "delete"
	default:
		return MetadataEvent{}, false
	}
	ev := MetadataEvent{
		Time: utcTime(now), Type: typ, Disk: w.logical,
		Source: w.aggregateSourceForPID(raw.pid),
		PID:    raw.pid, Dir: raw.mask&fanOndir != 0,
		Count: 1, Aggregate: true, pid: raw.pid,
	}
	if len(raw.records) > 0 {
		parts := []string{typ, itoa(int(raw.pid))}
		for _, r := range raw.records {
			parts = append(parts, itoa(int(r.typ)),
				string(r.fsid[:]), string(r.handle), r.name)
		}
		ev.dedupeHash = hashWithSeed(w.seed, parts...)
	}
	return ev, true
}

// convert turns a raw event into a MetadataEvent, resolving parent
// paths promptly (deleted parents go stale fast).
func (w *metaWatcher) convert(raw rawMetaEvent, now time.Time) (MetadataEvent, bool) {
	if !w.captureFilenames {
		return w.convertAggregate(raw, now)
	}
	ev := MetadataEvent{
		Time: utcTime(now), Disk: w.logical, Count: 1,
		Dir: raw.mask&fanOndir != 0, pid: raw.pid, PID: raw.pid,
		Source: metaSource(raw.pid),
	}
	entry := func(typ uint8) (string, bool) {
		for _, r := range raw.records {
			if r.typ != typ {
				continue
			}
			parent, ok := w.resolveParent(r)
			if !ok {
				// Parent gone/unresolvable: keep the name, mark
				// the unknown directory honestly.
				return joinRel("…", r.name), r.name != ""
			}
			return joinRel(parent, r.name), true
		}
		return "", false
	}
	switch {
	case raw.mask&fanRename != 0:
		oldP, okOld := entry(fanInfoOldDFIDName)
		newP, okNew := entry(fanInfoNewDFIDName)
		if !okOld && !okNew {
			return ev, false
		}
		ev.Type, ev.Old, ev.New = "rename", oldP, newP
	case raw.mask&fanCreate != 0:
		p, ok := entry(fanInfoDFIDName)
		if !ok {
			return ev, false
		}
		ev.Type, ev.Path = "create", p
	case raw.mask&fanDelete != 0:
		p, ok := entry(fanInfoDFIDName)
		if !ok {
			return ev, false
		}
		ev.Type, ev.Path = "delete", p
	default:
		return ev, false
	}
	return ev, true
}

func (w *metaWatcher) run(out chan<- MetadataEvent, overflows chan<- struct{}) {
	buf := make([]byte, 256*1024)
	for {
		n, err := syscall.Read(w.fd, buf)
		if err != nil {
			return
		}
		for off := 0; off < n; {
			raw, eventLen, ok := parseMetaEvent(buf[off:n])
			if !ok {
				break
			}
			off += eventLen
			if raw.mask&fanQOverflow != 0 {
				select {
				case overflows <- struct{}{}:
				default:
				}
				continue
			}
			// Receipt instant per event, not per read batch:
			// events drained together still order by receipt.
			if ev, ok := w.convert(raw, time.Now().UTC()); ok {
				out <- ev
			}
		}
	}
}

// metadataStore retains the recent metadata events across snapshot
// windows (a rename must not vanish after one 2s window), with
// per-window counts for diagnostics.
type metadataStore struct {
	// captureFilenames=false stores only disk/type/source/pid
	// aggregate counts (live list and retained delta queue).
	// seed keys duplicate-operation dedupe hashes; recent
	// holds hash -> last disk/time for the 500ms dedupe
	// window and is pruned on add/purge.
	captureFilenames bool
	seed             maphash.Seed
	recent           map[uint64]metaRecent
	events           []*MetadataEvent // oldest first, capped
	windowCounts     map[string]int
	totalCounts      map[string]int
	overflows        int
	mounts           []string // mounts with a live metadata group
	failed           []string // mounts that refused fid marks
	// Retained-history delta queue: accepted events since the last
	// serve tick, coalesced by identity so Count is this tick's
	// delta, never the live recent-list total repeated.
	pending      []MetadataEvent
	pendingIndex map[string]int
	pendingCap   int
	pendingDrop  int // events refused at pendingCap since last tick
	nextSeq      uint64
	seqFrom      uint64 // first seq queued since last tick
	seqTo        uint64 // last seq queued since last tick
}

type metaRecent struct {
	disk string
	time time.Time
}

func newMetadataStore() *metadataStore {
	return newMetadataStoreWithCapture(true, maphash.Seed{})
}

func newMetadataStoreWithCapture(capture bool, seed maphash.Seed) *metadataStore {
	if seed == (maphash.Seed{}) {
		seed = maphash.MakeSeed()
	}
	return &metadataStore{
		captureFilenames: capture, seed: seed,
		recent:       make(map[uint64]metaRecent),
		windowCounts: make(map[string]int),
		totalCounts:  make(map[string]int),
		pendingIndex: make(map[string]int),
		pendingCap:   metaPendingCap,
	}
}

func metaPendingKey(ev MetadataEvent) string {
	pid := ev.PID
	if pid == 0 {
		pid = ev.pid
	}
	return ev.Type + "\x00" + ev.Old + "\x00" + ev.New + "\x00" + ev.Path +
		"\x00" + ev.Disk + "\x00" + ev.Source + "\x00" + itoa(int(pid)) +
		"\x00" + map[bool]string{true: "dir", false: "file"}[ev.Dir]
}

// queueDelta records one accepted occurrence for the next retained
// record. Identical identities coalesce within the tick; Count is
// therefore the delta since the previous tick. Distinct identities
// beyond pendingCap are dropped and counted, never queued silently.
// queueDelta returns the occurrence sequence range assigned
// to this event (first,last), so the live coalesced event
// can carry the same identity as its retained delta.
func (s *metadataStore) queueDelta(ev MetadataEvent) (uint64, uint64) {
	if s.pendingIndex == nil {
		s.pendingIndex = make(map[string]int)
	}
	if s.pendingCap <= 0 {
		s.pendingCap = metaPendingCap
	}
	count := ev.Count
	if count <= 0 {
		count = 1
	}
	ev.Time = utcTime(ev.Time)
	first := s.nextSeq + 1
	s.nextSeq += uint64(count)
	last := s.nextSeq
	if s.seqFrom == 0 {
		s.seqFrom = first
	}
	s.seqTo = last
	key := metaPendingKey(ev)
	if i, ok := s.pendingIndex[key]; ok {
		s.pending[i].Count += count
		if s.pending[i].EventTimeFirst.IsZero() {
			s.pending[i].EventTimeFirst = s.pending[i].Time
		}
		s.pending[i].Time = ev.Time
		s.pending[i].EventSequenceLast = last
		s.pending[i].seq = last
		return first, last
	}
	if len(s.pending) >= s.pendingCap {
		s.pendingDrop += count
		return first, last
	}
	delta := ev
	delta.Count = count
	if delta.PID == 0 {
		delta.PID = delta.pid
	}
	delta.pid = delta.PID
	delta.dedupeHash = 0
	delta.seq = last
	delta.EventSequence = first
	delta.EventSequenceLast = last
	if delta.EventTimeFirst.IsZero() {
		delta.EventTimeFirst = delta.Time
	}
	s.pendingIndex[key] = len(s.pending)
	s.pending = append(s.pending, delta)
	return first, last
}

// drainPending returns and clears the retained delta queue,
// stamping each delta (and the live coalesced event it came
// from) with the draining window's correlation ID.
func (s *metadataStore) drainPending(correlationID string) (events []MetadataEvent, dropped int, seqFrom, seqTo uint64) {
	events = s.pending
	for i := range events {
		events[i].CaptureCorrelationID = correlationID
		events[i].Time = utcTime(events[i].Time)
		events[i].EventTimeFirst = utcTime(events[i].EventTimeFirst)
	}
	dropped = s.pendingDrop
	seqFrom, seqTo = s.seqFrom, s.seqTo
	if correlationID != "" && seqTo > 0 {
		for _, e := range s.events {
			if e.EventSequenceLast >= seqFrom &&
				e.EventSequence <= seqTo &&
				e.EventSequenceLast > 0 {
				e.CaptureCorrelationID = correlationID
			}
		}
	}
	s.pending = nil
	s.pendingIndex = make(map[string]int)
	s.pendingDrop = 0
	s.seqFrom, s.seqTo = 0, 0
	return events, dropped, seqFrom, seqTo
}

// addAggregate scrubs file names and coalesces one
// capture-off metadata event into disk/type/source/pid/dir
// counts. It defensively clears any path/name a caller
// supplied, so the live list, retained delta queue, snapshot,
// and exports carry [REDACTED] names with identity intact.
// Duplicate delivery of one operation on another mount inside
// the dedupe window is dropped via keyed hash, matching
// full-mode dedupe without storing the operation.
func (s *metadataStore) addAggregate(ev MetadataEvent) {
	if isOwnRetainedRel(ev.Old) || isOwnRetainedRel(ev.New) ||
		isOwnRetainedRel(ev.Path) {
		return
	}
	if ev.Type != "rename" && ev.Type != "create" && ev.Type != "delete" {
		return
	}
	count := ev.Count
	if count <= 0 {
		count = 1
	}
	pid := ev.PID
	if pid == 0 {
		pid = ev.pid
	}
	scrubbed := MetadataEvent{
		Time: utcTime(ev.Time), Type: ev.Type, Disk: ev.Disk,
		Source: aggregateMetadataSource(ev.Source),
		PID:    pid, Dir: ev.Dir,
		Count: count, Aggregate: true, pid: pid,
	}
	// Preserve table shape with redacted name fields; grouping
	// is disk/type/source/pid/dir and counts sum. Retained
	// aggregates keep identity/count only, never pseudo-paths.
	if scrubbed.Type == "rename" {
		scrubbed.Old, scrubbed.New = "[REDACTED]", "[REDACTED]"
	} else {
		scrubbed.Path = "[REDACTED]"
	}
	// Window/total counters include duplicate-mount delivery,
	// matching full mode; live/retained counts below dedupe it.
	s.windowCounts[scrubbed.Type] += count
	s.totalCounts[scrubbed.Type] += count
	hash := ev.dedupeHash
	if hash == 0 && (ev.Old != "" || ev.New != "" || ev.Path != "") {
		hash = hashWithSeed(s.seed, ev.Type, ev.Old, ev.New, ev.Path,
			itoa(int(pid)))
	}
	if s.recent == nil {
		s.recent = make(map[uint64]metaRecent)
	}
	for h, recent := range s.recent {
		if ev.Time.Sub(recent.time) > metaDedupeIn {
			delete(s.recent, h)
		}
	}
	if hash != 0 {
		if recent, ok := s.recent[hash]; ok &&
			recent.disk != ev.Disk &&
			ev.Time.Sub(recent.time) <= metaDedupeIn {
			return
		}
		if len(s.recent) >= 8192 {
			s.recent = make(map[uint64]metaRecent)
		}
		s.recent[hash] = metaRecent{disk: ev.Disk, time: ev.Time}
	}
	first, last := s.queueDelta(scrubbed)
	for i := len(s.events) - 1; i >= 0; i-- {
		e := s.events[i]
		if e.Type == scrubbed.Type && e.Disk == scrubbed.Disk &&
			e.Source == scrubbed.Source && e.PID == scrubbed.PID &&
			e.Dir == scrubbed.Dir && e.Aggregate {
			e.Count += count
			if e.EventTimeFirst.IsZero() {
				e.EventTimeFirst = e.Time
			}
			e.Time = scrubbed.Time
			if e.EventSequence == 0 {
				e.EventSequence = first
			}
			e.EventSequenceLast = last
			e.seq = last
			s.events = append(append(s.events[:i], s.events[i+1:]...), e)
			return
		}
	}
	e := scrubbed
	e.EventSequence = first
	e.EventSequenceLast = last
	e.EventTimeFirst = e.Time
	e.seq = last
	s.events = append(s.events, &e)
	if len(s.events) > metaCap {
		s.events = s.events[len(s.events)-metaCap:]
	}
}

func (s *metadataStore) add(ev MetadataEvent) {
	ev.Time = utcTime(ev.Time)
	if !s.captureFilenames {
		s.addAggregate(ev)
		return
	}
	if isOwnRetainedRel(ev.Old) || isOwnRetainedRel(ev.New) ||
		isOwnRetainedRel(ev.Path) {
		return
	}
	s.windowCounts[ev.Type]++
	s.totalCounts[ev.Type]++
	// Dedupe: the same operation can deliver on two mounts of one
	// filesystem (bind/exclusive shares). Exact repeats inside
	// 500ms from the same pid are one operation, not two.
	for i := len(s.events) - 1; i >= 0; i-- {
		e := s.events[i]
		if ev.Time.Sub(e.Time) > metaCoalesceIn {
			break
		}
		if e.Type == ev.Type && e.Old == ev.Old && e.New == ev.New &&
			e.Path == ev.Path && e.pid == ev.pid {
			if ev.Time.Sub(e.Time) <= metaDedupeIn && e.Disk != ev.Disk {
				return
			}
			// Coalesce identical repeats (bulk tools touching the
			// same name, retry loops) into a count.
			e.Count++
			if e.EventTimeFirst.IsZero() {
				e.EventTimeFirst = e.Time
			}
			e.Time = ev.Time
			first, last := s.queueDelta(ev)
			if e.EventSequence == 0 {
				e.EventSequence = first
			}
			e.EventSequenceLast = last
			e.seq = last
			// Move to newest position.
			s.events = append(append(s.events[:i], s.events[i+1:]...), e)
			return
		}
	}
	first, last := s.queueDelta(ev)
	e := ev
	e.EventSequence = first
	e.EventSequenceLast = last
	e.EventTimeFirst = e.Time
	e.seq = last
	s.events = append(s.events, &e)
	if len(s.events) > metaCap {
		s.events = s.events[len(s.events)-metaCap:]
	}
}

// snapshotEvents returns retained events newest first (copies, so
// later coalescing cannot mutate a snapshot being marshaled).
func (s *metadataStore) snapshotEvents() []MetadataEvent {
	out := make([]MetadataEvent, 0, len(s.events))
	for i := len(s.events) - 1; i >= 0; i-- {
		out = append(out, *s.events[i])
	}
	return out
}

// purgePendingRetained clears only the not-yet-written
// extended-history metadata delta queue. Live metadata events,
// counts, sequence numbering, and fid caches survive, so an
// extended-history-only purge cannot resurrect queued deltas in
// the next segment while leaving the Metadata view untouched.
func (s *metadataStore) purgePendingRetained() {
	s.pending = nil
	s.pendingIndex = make(map[string]int)
	s.pendingDrop = 0
	s.seqFrom, s.seqTo = 0, 0
}

// purge clears retained events and counts (Settings purge).
// Mounts/failed are capability facts, not accumulated data, and
// stay. Main-loop only, like add/snapshotEvents.
func (s *metadataStore) purge() {
	s.events = nil
	s.recent = make(map[uint64]metaRecent)
	s.windowCounts = make(map[string]int)
	s.totalCounts = make(map[string]int)
	s.pending = nil
	s.pendingIndex = make(map[string]int)
	s.pendingDrop = 0
	// nextSeq is deliberately not reset: event sequences are
	// monotonic for the daemon boot, so a purge cannot make
	// a later event reuse an earlier event's identity.
	s.seqFrom, s.seqTo = 0, 0
}

func (s *metadataStore) resetWindow() {
	s.windowCounts = make(map[string]int)
}

// countsText renders "rename=3 create=1" for dump mode.
func (s *metadataStore) countsText() string {
	var parts []string
	for _, t := range []string{"rename", "create", "delete"} {
		if n := s.windowCounts[t]; n > 0 {
			parts = append(parts, fmt.Sprintf("%s=%d", t, n))
		}
	}
	sort.Strings(parts)
	return strings.Join(parts, " ")
}

// isShfsMount: metadata groups never go on shfs (zero fsid refuses
// fid marks; disk layer sees share operations anyway).
func isShfsMount(m Mount) bool {
	return m.FSType == "fuse.shfs" || m.Path == "/mnt/user"
}
