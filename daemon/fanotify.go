package main

import (
	"encoding/binary"
	"fmt"
	"hash/maphash"
	"os"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// fanotify flag values from linux/fanotify.h. Note FAN_CLOEXEC/FAN_NONBLOCK
// are fanotify-specific small values, not the O_* values.
const (
	fanCloexec        = 0x00000001
	fanNonblock       = 0x00000002
	fanAccess         = 0x00000001
	fanModify         = 0x00000002
	fanCloseWrite     = 0x00000008
	fanCloseNowrite   = 0x00000010
	fanOpen           = 0x00000020
	fanQOverflow      = 0x00004000
	fanOndir          = 0x40000000
	fanEventOnChild   = 0x08000000
	fanMarkAdd        = 0x00000001
	fanMarkMount      = 0x00000010
	fanMarkFilesystem = 0x00000100
)

// atFdcwd is AT_FDCWD; a var so the uintptr conversion is not a
// compile-time constant overflow.
var atFdcwd = -100

// eventMask is what we ask the kernel for. No permission events: I/O Lens
// observes, it never gates access.
const eventMask = fanAccess | fanModify | fanOpen |
	fanCloseWrite | fanCloseNowrite | fanOndir | fanEventOnChild

// FileEvent is one fanotify notification, resolved to a path.
// Identical events coalesce in the kernel queue, so Mask is a set of
// things that happened, not a count of operations.
type FileEvent struct {
	Time    time.Time
	Mount   string // mountpoint whose group reported it (disk attribution)
	Class   string
	Logical string
	Mask    uint64
	PID     int32
	Path    string
	// Capture-off pre-scrubbed classification. When
	// preScrubbed is set, Path is empty and PID is 0; only the
	// keyed joined-identity hash, disk identity, and bare comm
	// source cross the event channel. source/disk may also be
	// set on direct events in tests to simulate classification
	// without a live accessor process.
	preScrubbed   bool
	aggregateHash uint64
	source        string
	disk          string
	droppedPID0   bool
	noPath        bool
}

func (e FileEvent) IsRead() bool  { return e.Mask&fanAccess != 0 }
func (e FileEvent) IsWrite() bool { return e.Mask&fanModify != 0 }

// MaskString renders a mask as R/W/O/C letters for display.
func MaskString(mask uint64) string {
	var b strings.Builder
	if mask&fanAccess != 0 {
		b.WriteByte('R')
	}
	if mask&fanModify != 0 {
		b.WriteByte('W')
	}
	if mask&fanOpen != 0 {
		b.WriteByte('O')
	}
	if mask&(fanCloseWrite|fanCloseNowrite) != 0 {
		b.WriteByte('C')
	}
	if mask&fanQOverflow != 0 {
		b.WriteString(" OVERFLOW")
	}
	if b.Len() == 0 {
		return "-"
	}
	return b.String()
}

// parseEventMetadata decodes one fanotify_event_metadata (24 bytes).
func parseEventMetadata(buf []byte) (eventLen int, mask uint64, fd int32, pid int32, ok bool) {
	if len(buf) < 24 {
		return 0, 0, -1, 0, false
	}
	eventLen = int(binary.LittleEndian.Uint32(buf[0:4]))
	mask = binary.LittleEndian.Uint64(buf[8:16])
	fd = int32(binary.LittleEndian.Uint32(buf[16:20]))
	pid = int32(binary.LittleEndian.Uint32(buf[20:24]))
	return eventLen, mask, fd, pid, eventLen >= 24
}

// watcher owns one fanotify group marking one mount. A group per mount
// gives unambiguous disk attribution and isolates queue overflows.
type watcher struct {
	mount string
	info  Mount
	fd    int
	// captureFilenames=false pre-scrubs in the watcher
	// goroutine: the resolved path and accessor pid are
	// transient classification inputs and never queue on the
	// event channel. seed is shared with the aggregator so
	// share/disk layers of one file hash to one identity.
	// pidComms is hashed-pid -> bare comm, watcher-local.
	captureFilenames bool
	seed             maphash.Seed
	pidComms         map[uint64]string
	// markKind is "filesystem" (superblock-wide: sees bind mounts in
	// other namespaces, e.g. Docker containers) or "mount" (only this
	// vfsmount: container bind-mount access is invisible at this layer).
	markKind string
}

func newWatcherMount(info Mount) (*watcher, error) {
	mount := info.Path
	fd, _, errno := syscall.Syscall(syscall.SYS_FANOTIFY_INIT,
		uintptr(fanCloexec), 0, 0) // blocking reads; one goroutine per mount
	if fd == ^uintptr(0) {
		return nil, fmt.Errorf("fanotify_init: %w", errno)
	}
	path, err := syscall.BytePtrFromString(mount)
	if err != nil {
		syscall.Close(int(fd))
		return nil, err
	}
	// FAN_MARK_FILESYSTEM covers the whole superblock; fall back to
	// FAN_MARK_MOUNT where a filesystem refuses it (e.g. some FUSE).
	for _, cand := range []struct {
		flags uintptr
		kind  string
	}{{fanMarkAdd | fanMarkFilesystem, "filesystem"}, {fanMarkAdd | fanMarkMount, "mount"}} {
		_, _, errno = syscall.Syscall6(syscall.SYS_FANOTIFY_MARK,
			fd, cand.flags, uintptr(eventMask), uintptr(atFdcwd),
			uintptr(unsafe.Pointer(path)), 0)
		if errno == 0 {
			return &watcher{mount: mount, info: info, fd: int(fd), markKind: cand.kind,
				captureFilenames: true, seed: maphash.MakeSeed(),
				pidComms: make(map[uint64]string)}, nil
		}
	}
	syscall.Close(int(fd))
	return nil, fmt.Errorf("fanotify_mark %s: %w", mount, errno)
}

func (w *watcher) sourceForPID(pid int32) string {
	if pid <= 0 {
		return "kernel"
	}
	if w.pidComms == nil {
		w.pidComms = make(map[uint64]string)
	}
	key := hashWithSeed(w.seed, "pid", itoa(int(pid)))
	if source, ok := w.pidComms[key]; ok {
		return source
	}
	source := readProcComm(pid)
	if len(w.pidComms) >= 4096 {
		w.pidComms = make(map[uint64]string)
	}
	w.pidComms[key] = source
	return source
}

// preScrub classifies one capture-off event by disk/source and
// joined-identity hash. ok=false means the event is our own
// retained-history write and is dropped entirely, matching
// full-mode aggregator exclusion.
func (w *watcher) preScrub(now time.Time, mask uint64, pid int32, path string) (FileEvent, bool) {
	rel := strings.TrimPrefix(strings.TrimPrefix(path, w.mount), "/")
	if path != "" && isOwnRetainedRel(rel) {
		return FileEvent{}, false
	}
	ev := FileEvent{
		Time: now, Class: w.info.Class,
		Mask: mask, preScrubbed: true,
		disk: aggregateDiskName(w.info.Class, w.info.Logical, w.mount),
	}
	// Logical is the disk identity only; an exclusive-share
	// logical name is a share name and must not queue.
	ev.Logical = ev.disk
	if ev.Logical == "" && (w.info.Class == "share" ||
		w.info.Class == "exclusive") {
		ev.Logical = "user"
	}
	// Generic mount label only: an exclusive-share mount path
	// would name the share.
	if ev.disk != "" {
		ev.Mount = "/mnt/" + ev.disk
	} else if w.info.Class == "share" || w.info.Class == "exclusive" {
		ev.Mount = "/mnt/user"
	}
	if pid <= 0 {
		ev.droppedPID0 = true
		return ev, true
	}
	ev.source = w.sourceForPID(pid)
	if path == "" {
		ev.noPath = true
		return ev, true
	}
	if rel != "" {
		ev.aggregateHash = aggregateIdentityHash(w.seed, w.info.Class, w.mount, rel)
	}
	return ev, true
}

// run drains events until the fd is closed, resolving paths via the
// event fd symlink. It never opens the file itself, so it cannot wake
// a sleeping disk.
func (w *watcher) run(out chan<- FileEvent) {
	buf := make([]byte, 256*1024)
	for {
		n, err := syscall.Read(w.fd, buf)
		if err != nil {
			return
		}
		now := time.Now()
		for off := 0; off+24 <= n; {
			eventLen, mask, efd, pid, ok := parseEventMetadata(buf[off:n])
			if !ok {
				break
			}
			path := ""
			if efd >= 0 {
				if p, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", efd)); err == nil {
					path = strings.TrimSuffix(p, " (deleted)")
				}
				syscall.Close(int(efd))
			}
			if !w.captureFilenames {
				if ev, ok := w.preScrub(now, mask, pid, path); ok {
					out <- ev
				}
			} else {
				out <- FileEvent{Time: now, Mount: w.mount, Class: w.info.Class, Logical: w.info.Logical, Mask: mask, PID: pid, Path: path}
			}
			off += eventLen
		}
	}
}

func (w *watcher) close() { syscall.Close(w.fd) }

func newWatcher(mount string) (*watcher, error) { return newWatcherMount(Mount{Path: mount}) }
