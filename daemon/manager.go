package main

import (
	"fmt"
	"hash/maphash"
	"sort"
	"time"
)

// mountManager reconciles watchers against live mounts/roster.
// Array start/stop, pool add/remove, exclusive-share changes, and
// disk replacement are picked up within one reconcile tick (5s)
// without a daemon restart; zero mounts is a live, honest state
// (Diagnostics says so), never an exit.
type mountManager struct {
	// captureFilenames/seed are the filename policy shared
	// with every watcher and the aggregator. Production sets
	// them before the first reconcile; the constructor
	// defaults to full capture for existing callers/tests.
	captureFilenames bool
	seed             maphash.Seed
	fixed            []Mount // explicit -mounts list; nil = discover
	events           chan FileEvent
	metaEvents       chan MetadataEvent
	metaOver         chan struct{}
	meta             *metadataStore
	watchers         map[string]*watcher
	metas            map[string]*metaWatcher
	status           map[string]MountStatus
	failedAt         map[string]time.Time
	deviceName       map[string]string
	disks            []DiskInfo
}

func newMountManager(fixed []Mount, events chan FileEvent,
	metaEvents chan MetadataEvent, metaOver chan struct{},
	meta *metadataStore) *mountManager {
	return &mountManager{captureFilenames: true, seed: maphash.MakeSeed(),
		fixed: fixed, events: events, metaEvents: metaEvents,
		metaOver: metaOver, meta: meta,
		watchers: make(map[string]*watcher), metas: make(map[string]*metaWatcher),
		status: make(map[string]MountStatus), failedAt: make(map[string]time.Time),
		deviceName: make(map[string]string)}
}

func (mm *mountManager) reconcile() {
	var mounts []Mount
	if mm.fixed != nil {
		mounts = append(mounts, mm.fixed...)
	} else {
		var err error
		mounts, err = discoverMounts("/proc/self/mountinfo")
		if err != nil || len(mounts) == 0 {
			mounts, err = discoverMounts("/proc/mounts")
		}
		if err != nil {
			fmt.Println("reconcile: discover mounts:", err)
			mounts = nil
		}
	}
	disks, _ := parseDisksINI("/var/local/emhttp/disks.ini")
	mm.disks = disks
	mm.deviceName = make(map[string]string)
	for _, d := range disks {
		if d.Device != "" {
			mm.deviceName[d.Device] = d.Name
			// disks.ini may name a partition (nvme1n1p1) while
			// diskstats rates are whole-disk (nvme1n1).
			if parent := partitionParent(d.Device); parent != "" {
				if _, ok := mm.deviceName[parent]; !ok {
					mm.deviceName[parent] = d.Name
				}
			}
		}
	}
	mounts = classifyMounts(mounts, disks)
	desired := make(map[string]Mount)
	for _, m := range mounts {
		desired[mountKey(m)] = m
	}
	// Remove vanished/changed watchers.
	for key, w := range mm.watchers {
		if _, ok := desired[key]; !ok || !desired[key].Watch {
			w.close()
			delete(mm.watchers, key)
			fmt.Printf("watch %-16s removed\n", w.mount)
		}
	}
	for key, w := range mm.metas {
		if _, ok := desired[key]; !ok || !desired[key].Watch {
			w.close()
			delete(mm.metas, key)
		}
	}
	mm.status = make(map[string]MountStatus)
	for _, m := range mounts {
		key := mountKey(m)
		st := MountStatus{Path: m.Path, Device: m.Device, FSType: m.FSType,
			Class: m.Class, Logical: m.Logical, Watch: "skipped",
			Metadata: "n/a", Degraded: m.Degraded}
		if m.Watch {
			if w, ok := mm.watchers[key]; ok {
				st.Watch = w.markKind
			} else if time.Since(mm.failedAt[key]) > 30*time.Second {
				w, err := newWatcherMount(m)
				if err == nil {
					w.captureFilenames = mm.captureFilenames
					w.seed = mm.seed
				}
				if err != nil {
					st.Watch = "failed"
					st.Degraded = err.Error()
					mm.failedAt[key] = time.Now()
					fmt.Printf("watch %-16s FAILED: %v\n", m.Path, err)
				} else {
					mm.watchers[key] = w
					go w.run(mm.events)
					st.Watch = w.markKind
					fmt.Printf("watch %-16s ok (%s %s %s, %s mark)\n",
						m.Path, m.Class, m.Device, m.FSType, w.markKind)
				}
			} else {
				st.Watch = "failed"
			}
			if !isShfsMount(m) {
				if mw, ok := mm.metas[key]; ok {
					st.Metadata = mw.markKind
				} else if time.Since(mm.failedAt["meta"+key]) > 30*time.Second {
					mw, err := newMetaWatcherMount(m)
					if err == nil {
						mw.captureFilenames = mm.captureFilenames
						mw.seed = mm.seed
					}
					if err != nil {
						st.Metadata = "failed"
						mm.failedAt["meta"+key] = time.Now()
						fmt.Printf("metadata %-16s skipped: %v\n", m.Path, err)
					} else {
						mm.metas[key] = mw
						go mw.run(mm.metaEvents, mm.metaOver)
						st.Metadata = mw.markKind
						fmt.Printf("metadata %-16s ok (%s mark)\n", m.Path, mw.markKind)
					}
				} else {
					st.Metadata = "failed"
				}
			}
		}
		mm.status[key] = st
	}
	// Metadata roster for legacy snapshot fields.
	mm.meta.mounts = mm.meta.mounts[:0]
	mm.meta.failed = mm.meta.failed[:0]
	for _, st := range mm.statuses() {
		if st.Metadata == "filesystem" || st.Metadata == "mount" {
			mm.meta.mounts = append(mm.meta.mounts, st.Logical)
		} else if st.Metadata == "failed" {
			mm.meta.failed = append(mm.meta.failed, st.Logical)
		}
	}
}

func (mm *mountManager) statuses() []MountStatus {
	out := make([]MountStatus, 0, len(mm.status))
	for _, st := range mm.status {
		out = append(out, st)
	}
	sort.Slice(out, func(i, j int) bool { return naturalLess(out[i].Path, out[j].Path) })
	return out
}

func (mm *mountManager) metaWatchers() []*metaWatcher {
	out := make([]*metaWatcher, 0, len(mm.metas))
	for _, w := range mm.metas {
		out = append(out, w)
	}
	return out
}

func (mm *mountManager) close() {
	for _, w := range mm.watchers {
		w.close()
	}
	for _, w := range mm.metas {
		w.close()
	}
}
