package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// Retained history (feature/extended-history): opt-in, cache-pool
// only, append-only JSONL segments under a hidden top-level pool
// directory (/mnt/<pool>/.io-lens/history). Hidden + outside every
// share means Unraid Mover never carries it to array disks.
// Disabled is the default and preserves prior behavior exactly:
// no pool writes at all; only the in-memory would-be-size estimate
// is tracked so the UI can show what enabling would cost.

// retainedRowCap bounds retained reads/writes per direction per
// tick. It equals the aggregator cap: joined rows cannot exceed
// distinct aggregated (mount,path,pid) entries, so in practice
// every attributed row is retained and truncation is zero; the
// cap exists so a pathological window still has a hard bound,
// with any excess counted in the record, never silent.
const retainedRowCap = aggregatorCap

func capRetainedRows(rows []*JoinedRow) ([]*JoinedRow, int) {
	if len(rows) > retainedRowCap {
		return rows[:retainedRowCap], len(rows) - retainedRowCap
	}
	return rows, 0
}

const (
	retainedDirName    = ".io-lens"
	retainedSubdir     = "history"
	retainedEstimateFn = "estimate.json"
	retainedMinCap     = 50 << 20  // 50 MiB floor for the max cap
	retainedMaxCap     = 500 << 20 // 500 MiB ceiling for the max cap
	retainedReserveMin = 10 << 30  // 10 GiB free-space reserve floor
)

type retainedConfig struct {
	Enabled    bool
	DepthHours int
	MinPercent float64
	MaxPercent float64
	Filenames  bool
}

func (c retainedConfig) validate() error {
	switch c.DepthHours {
	case 1, 2, 4, 8, 12, 24, 72, 168:
	default:
		return fmt.Errorf("retained depth must be 1,2,4,8,12,24,72 or 168 hours")
	}
	if c.MinPercent < 0 || c.MaxPercent < 0 || c.MinPercent > 100 || c.MaxPercent > 100 {
		return fmt.Errorf("retained percents must be 0..100")
	}
	if c.MinPercent > c.MaxPercent {
		return fmt.Errorf("retained min percent must not exceed max percent")
	}
	return nil
}

// RetainedStats is the snapshot readout for Settings/UI.
type RetainedStats struct {
	Enabled     bool      `json:"enabled"`
	Available   bool      `json:"available"` // a pool mount exists
	Pool        string    `json:"pool,omitempty"`
	Path        string    `json:"path,omitempty"`
	Bytes       int64     `json:"bytes"`
	Segments    int       `json:"segments"`
	Oldest      time.Time `json:"oldest,omitempty"`
	Newest      time.Time `json:"newest,omitempty"`
	SpanSec     float64   `json:"span_sec"`
	DepthHours  int       `json:"depth_hours"`
	Filenames   bool      `json:"filenames"`
	MinPercent  float64   `json:"min_percent"`
	MaxPercent  float64   `json:"max_percent"`
	MinCapBytes int64     `json:"min_cap_bytes"`
	MaxCapBytes int64     `json:"max_cap_bytes"`
	PoolTotal   int64     `json:"pool_total_bytes,omitempty"`
	PoolFree    int64     `json:"pool_free_bytes,omitempty"`
	Reserve     int64     `json:"reserve_bytes,omitempty"`
	Pressure    bool      `json:"pressure"`
	Paused      bool      `json:"paused"`
	LastError   string    `json:"last_error,omitempty"`
	Estimate    Estimate  `json:"estimate"`
}

// Estimate is the rolling 7-day would-be retained-size heuristic:
// hourly buckets of bytes that would have been written, tracked
// regardless of the toggle. Aggregate only, never filenames.
type Estimate struct {
	ObservedDays   float64 `json:"observed_days"`
	AvgBytesPerDay float64 `json:"avg_bytes_per_day"`
	MinDays        float64 `json:"min_days,omitempty"`
	MaxDays        float64 `json:"max_days,omitempty"`
}

type estimateState struct {
	Buckets   map[int64]int64 `json:"buckets"` // unix hour -> bytes
	FirstSeen time.Time       `json:"first_seen,omitempty"`
	LastSeen  time.Time       `json:"last_seen,omitempty"`
}

func (e *estimateState) observe(now time.Time, n int) {
	if e.Buckets == nil {
		e.Buckets = make(map[int64]int64)
	}
	hour := now.Unix() / 3600
	e.Buckets[hour] += int64(n)
	if e.FirstSeen.IsZero() || now.Before(e.FirstSeen) {
		e.FirstSeen = now
	}
	if now.After(e.LastSeen) {
		e.LastSeen = now
	}
	cutoff := now.Add(-7*24*time.Hour).Unix() / 3600
	for h := range e.Buckets {
		if h < cutoff {
			delete(e.Buckets, h)
		}
	}
	if e.FirstSeen.Before(now.Add(-7 * 24 * time.Hour)) {
		e.FirstSeen = now.Add(-7 * 24 * time.Hour)
	}
}

func (e *estimateState) estimate(now time.Time, minCap, maxCap int64) Estimate {
	var total int64
	for _, n := range e.Buckets {
		total += n
	}
	if total == 0 || e.FirstSeen.IsZero() {
		return Estimate{}
	}
	observed := now.Sub(e.FirstSeen)
	if observed > 7*24*time.Hour {
		observed = 7 * 24 * time.Hour
	}
	if observed < time.Hour {
		observed = time.Hour // avoid absurd extrapolation minute one
	}
	days := observed.Hours() / 24
	avg := float64(total) / days
	est := Estimate{ObservedDays: days, AvgBytesPerDay: avg}
	if avg > 0 {
		est.MinDays = float64(minCap) / avg
		est.MaxDays = float64(maxCap) / avg
	}
	return est
}

// retainedRecord is one JSONL line: one serve tick. Reads/Writes
// carry every attributed joined row (retainedRowCap bound), not
// the live topN. With filenames off, file rows/SMB/metadata collapse to
// per-disk/type aggregates with no rels, shares, sources, users,
// or client addresses.
type retainedRecord struct {
	Version   int             `json:"v"`
	Time      time.Time       `json:"time"`
	WindowSec float64         `json:"window_sec"`
	Disks     []DiskRate      `json:"disks,omitempty"`
	Reads     []*JoinedRow    `json:"reads,omitempty"`
	Writes    []*JoinedRow    `json:"writes,omitempty"`
	Processes []ProcRate      `json:"processes,omitempty"`
	SMBOpen   []SMBOpenFile   `json:"smb_open,omitempty"`
	Metadata  []MetadataEvent `json:"metadata,omitempty"`
	Mover     *MoverState     `json:"mover,omitempty"`
	Noise     int             `json:"system_noise,omitempty"`
	Overflows int             `json:"overflows,omitempty"`
	// Truncation accounting: rows beyond retainedRowCap per
	// direction, and distinct entries the aggregator refused at
	// its cap (sampled_dropped). Zero in normal operation.
	ReadsTruncated  int           `json:"reads_truncated,omitempty"`
	WritesTruncated int           `json:"writes_truncated,omitempty"`
	SampledDropped  int           `json:"sampled_dropped,omitempty"`
	Overflow        []OverflowAgg `json:"overflow,omitempty"`
	// Filenames-off aggregates.
	FileAgg []retainedFileAgg `json:"file_agg,omitempty"`
	SMBAgg  map[string]int    `json:"smb_agg,omitempty"`
	MetaAgg []retainedMetaAgg `json:"meta_agg,omitempty"`
}

type retainedFileAgg struct {
	Disk   string `json:"disk"`
	Dir    string `json:"dir"` // read|write
	Files  int    `json:"files"`
	Events int    `json:"events"`
}

type retainedMetaAgg struct {
	Disk  string `json:"disk"`
	Type  string `json:"type"`
	Count int    `json:"count"`
}

func makeRetainedRecord(snap Snapshot, filenames bool) retainedRecord {
	// Every attributed joined row for the window, not the live
	// snapshot's topN slice. Fall back to the snapshot lists when
	// full rows are absent (tests, older construction paths).
	reads, writes := snap.allReads, snap.allWrites
	if reads == nil {
		reads = snap.Reads
	}
	if writes == nil {
		writes = snap.Writes
	}
	rec := retainedRecord{Version: 1, Time: snap.Time,
		WindowSec: snap.WindowSec, Disks: snap.Disks,
		Noise: snap.Noise, Overflows: snap.Overflows,
		ReadsTruncated:  snap.readsTruncated,
		WritesTruncated: snap.writesTruncated,
		SampledDropped:  snap.SampledDropped,
		Overflow:        snap.Overflow}
	if filenames {
		rec.Reads, rec.Writes = reads, writes
		rec.Processes = snap.Processes
		rec.SMBOpen = snap.SMBOpen
		rec.Metadata = snap.Metadata
		rec.Mover = snap.Mover
		return rec
	}
	agg := make(map[string]*retainedFileAgg)
	add := func(rows []*JoinedRow, dir string) {
		for _, r := range rows {
			events := r.Reads
			if dir == "write" {
				events = r.Writes
			}
			disks := r.Disks
			if len(disks) == 0 {
				disks = []string{""}
			}
			for _, d := range disks {
				key := d + "\x00" + dir
				a := agg[key]
				if a == nil {
					a = &retainedFileAgg{Disk: d, Dir: dir}
					agg[key] = a
				}
				a.Files++
				a.Events += events
			}
		}
	}
	add(reads, "read")
	add(writes, "write")
	for _, a := range agg {
		rec.FileAgg = append(rec.FileAgg, *a)
	}
	sort.Slice(rec.FileAgg, func(i, j int) bool {
		if rec.FileAgg[i].Disk != rec.FileAgg[j].Disk {
			return naturalLess(rec.FileAgg[i].Disk, rec.FileAgg[j].Disk)
		}
		return rec.FileAgg[i].Dir < rec.FileAgg[j].Dir
	})
	// Processes: aggregate by comm, no pids.
	byComm := make(map[string]*ProcRate)
	for _, p := range snap.Processes {
		a := byComm[p.Comm]
		if a == nil {
			cp := ProcRate{Comm: p.Comm}
			byComm[p.Comm] = &cp
			a = &cp
		}
		a.ReadMBs += p.ReadMBs
		a.WriteMBs += p.WriteMBs
		a.BlockReadMBs += p.BlockReadMBs
		a.BlockWriteMBs += p.BlockWriteMBs
	}
	for _, a := range byComm {
		rec.Processes = append(rec.Processes, *a)
	}
	sortProcRates(rec.Processes)
	if len(snap.SMBOpen) > 0 {
		rec.SMBAgg = make(map[string]int)
		for _, f := range snap.SMBOpen {
			rec.SMBAgg[f.Access]++
		}
	}
	metaAgg := make(map[string]*retainedMetaAgg)
	for _, m := range snap.Metadata {
		key := m.Disk + "\x00" + m.Type
		a := metaAgg[key]
		if a == nil {
			a = &retainedMetaAgg{Disk: m.Disk, Type: m.Type}
			metaAgg[key] = a
		}
		a.Count += m.Count
	}
	for _, a := range metaAgg {
		rec.MetaAgg = append(rec.MetaAgg, *a)
	}
	sort.Slice(rec.MetaAgg, func(i, j int) bool {
		if rec.MetaAgg[i].Disk != rec.MetaAgg[j].Disk {
			return naturalLess(rec.MetaAgg[i].Disk, rec.MetaAgg[j].Disk)
		}
		return rec.MetaAgg[i].Type < rec.MetaAgg[j].Type
	})
	if snap.Mover != nil {
		rec.Mover = &MoverState{Active: snap.Mover.Active,
			RateMBs: snap.Mover.RateMBs, GapMBs: snap.Mover.GapMBs}
	}
	// Overflow filenames-off: disk/process counts only; directory
	// paths and pids are stripped, groups merged.
	if len(snap.Overflow) > 0 {
		merged := make(map[string]*OverflowAgg)
		for _, o := range snap.Overflow {
			// Process labels can carry SMB client/user detail;
			// filenames-off keeps only the bare process name.
			proc := o.Process
			if strings.HasPrefix(proc, "SMB ") || proc == "smbd (SMB client)" {
				proc = "smbd"
			}
			if i := strings.Index(proc, " ("); i >= 0 {
				proc = proc[:i]
			}
			o.Process = proc
			key := o.Disk + "\x00" + o.Process
			m := merged[key]
			if m == nil {
				m = &OverflowAgg{Disk: o.Disk, Process: o.Process}
				merged[key] = m
			}
			m.Reads += o.Reads
			m.Writes += o.Writes
			m.Opens += o.Opens
			m.Events += o.Events
			m.Distinct += o.Distinct
			m.DistinctLowerBound = m.DistinctLowerBound || o.DistinctLowerBound
		}
		rec.Overflow = rec.Overflow[:0]
		for _, m := range merged {
			rec.Overflow = append(rec.Overflow, *m)
		}
		sort.Slice(rec.Overflow, func(i, j int) bool {
			if rec.Overflow[i].Events != rec.Overflow[j].Events {
				return rec.Overflow[i].Events > rec.Overflow[j].Events
			}
			if rec.Overflow[i].Disk != rec.Overflow[j].Disk {
				return naturalLess(rec.Overflow[i].Disk, rec.Overflow[j].Disk)
			}
			return rec.Overflow[i].Process < rec.Overflow[j].Process
		})
	}
	return rec
}

type segmentInfo struct {
	name   string
	size   int64
	oldest time.Time // from filename
	newest time.Time // mtime
}

type statfsFunc func(path string) (total, free int64, err error)

func realStatfs(path string) (int64, int64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bs := int64(st.Bsize)
	return int64(st.Blocks) * bs, int64(st.Bavail) * bs, nil
}

type retainedManager struct {
	cfg      retainedConfig
	statfs   statfsFunc
	now      func() time.Time
	estimate estimateState
	// Test/override hooks; zero values use production defaults.
	rootOverride string // exact history dir, bypasses pool discovery
	minCapFloor  int64
	maxCapCeil   int64
	reserveFloor int64
	segmentMax   int64
	seq          int
	lastSync     time.Time
	stats        RetainedStats
}

func newRetainedManager(cfg retainedConfig) *retainedManager {
	return &retainedManager{cfg: cfg, statfs: realStatfs, now: time.Now}
}

// discoverPool picks the retained-history pool from mount-manager
// statuses: class "pool" only, preferring logical "cache", then
// natural path order. No pool means the feature cannot enable.
func discoverPool(statuses []MountStatus) (MountStatus, bool) {
	var pools []MountStatus
	for _, st := range statuses {
		if st.Class == "pool" && strings.HasPrefix(st.Path, "/mnt/") {
			pools = append(pools, st)
		}
	}
	if len(pools) == 0 {
		return MountStatus{}, false
	}
	sort.Slice(pools, func(i, j int) bool {
		ci, cj := pools[i].Logical == "cache", pools[j].Logical == "cache"
		if ci != cj {
			return ci
		}
		return naturalLess(pools[i].Path, pools[j].Path)
	})
	return pools[0], true
}

func (m *retainedManager) historyDir(statuses []MountStatus) (dir, pool string, ok bool) {
	if m.rootOverride != "" {
		return m.rootOverride, "test", true
	}
	st, found := discoverPool(statuses)
	if !found {
		return "", "", false
	}
	return filepath.Join(st.Path, retainedDirName, retainedSubdir), st.Logical, true
}

func (m *retainedManager) caps(total int64) (minCap, maxCap int64) {
	floor := m.minCapFloor
	if floor == 0 {
		floor = retainedMinCap
	}
	ceil := m.maxCapCeil
	if ceil == 0 {
		ceil = retainedMaxCap
	}
	maxCap = int64(float64(total) * m.cfg.MaxPercent / 100)
	if maxCap < floor {
		maxCap = floor
	}
	if maxCap > ceil {
		maxCap = ceil
	}
	minCap = int64(float64(total) * m.cfg.MinPercent / 100)
	if minCap > maxCap {
		minCap = maxCap
	}
	if minCap < 0 {
		minCap = 0
	}
	return minCap, maxCap
}

func reserveBytes(total int64) int64 {
	r := total / 20 // 5%
	if r < retainedReserveMin {
		r = retainedReserveMin
	}
	return r
}

func (m *retainedManager) reserve(total int64) int64 {
	if m.reserveFloor > 0 {
		r := total / 20
		if r < m.reserveFloor {
			r = m.reserveFloor
		}
		return r
	}
	return reserveBytes(total)
}

func (m *retainedManager) segmentCap(maxCap int64) int64 {
	if m.segmentMax > 0 {
		return m.segmentMax
	}
	c := maxCap / 20
	if c < 256<<10 {
		c = 256 << 10
	}
	if c > 4<<20 {
		c = 4 << 20
	}
	return c
}

const segmentTimeLayout = "20060102T150405"

func segmentName(t time.Time, seq int) string {
	return fmt.Sprintf("segment-%s.%03d.jsonl", t.UTC().Format(segmentTimeLayout), seq)
}

func parseSegmentName(name string) (time.Time, bool) {
	if !strings.HasPrefix(name, "segment-") || !strings.HasSuffix(name, ".jsonl") {
		return time.Time{}, false
	}
	rest := strings.TrimSuffix(strings.TrimPrefix(name, "segment-"), ".jsonl")
	stamp, _, found := strings.Cut(rest, ".")
	if !found {
		return time.Time{}, false
	}
	t, err := time.ParseInLocation(segmentTimeLayout, stamp, time.UTC)
	return t, err == nil
}

func (m *retainedManager) scanSegments(dir string) ([]segmentInfo, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var segs []segmentInfo
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		oldest, ok := parseSegmentName(e.Name())
		if !ok {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		segs = append(segs, segmentInfo{name: e.Name(), size: info.Size(),
			oldest: oldest, newest: info.ModTime()})
	}
	sort.Slice(segs, func(i, j int) bool { return segs[i].name < segs[j].name })
	return segs, nil
}

func segmentsBytes(segs []segmentInfo) int64 {
	var n int64
	for _, s := range segs {
		n += s.size
	}
	return n
}

// pruneSegments deletes oldest whole segments until total <=
// limit or only the active (newest) segment remains when
// keepActive. Depth-expired segments go first regardless.
func (m *retainedManager) pruneSegments(dir string, segs []segmentInfo,
	limit int64, cutoff time.Time) ([]segmentInfo, error) {
	// Depth: drop segments entirely older than cutoff, but never
	// the newest if it is the only one and still being appended;
	// caller rotates it first when expired.
	for len(segs) > 1 && segs[0].newest.Before(cutoff) {
		if err := os.Remove(filepath.Join(dir, segs[0].name)); err != nil && !os.IsNotExist(err) {
			return segs, err
		}
		segs = segs[1:]
	}
	for len(segs) > 1 && segmentsBytes(segs) > limit {
		if err := os.Remove(filepath.Join(dir, segs[0].name)); err != nil && !os.IsNotExist(err) {
			return segs, err
		}
		segs = segs[1:]
	}
	return segs, nil
}

func (m *retainedManager) loadEstimate(dir string) {
	if len(m.estimate.Buckets) > 0 {
		return // already tracking in memory this run
	}
	b, err := os.ReadFile(filepath.Join(dir, retainedEstimateFn))
	if err != nil {
		return
	}
	var st estimateState
	if json.Unmarshal(b, &st) == nil && st.Buckets != nil {
		m.estimate = st
	}
}

func (m *retainedManager) saveEstimate(dir string) error {
	b, err := json.Marshal(m.estimate)
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, ".estimate.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, retainedEstimateFn))
}

// tick is called once per serve interval with the built snapshot.
// It always observes the would-be record size for the estimate;
// it writes only when enabled and a pool exists. Returns stats
// for the snapshot readout. Errors degrade to LastError, never
// fail the serve loop.
func (m *retainedManager) tick(snap Snapshot, statuses []MountStatus) RetainedStats {
	now := m.now()
	rec := makeRetainedRecord(snap, m.cfg.Filenames)
	line, err := json.Marshal(rec)
	if err != nil {
		line = nil
	}
	dir, pool, hasPool := m.historyDir(statuses)
	st := RetainedStats{
		Enabled: m.cfg.Enabled, Available: hasPool, Pool: pool,
		DepthHours: m.cfg.DepthHours, Filenames: m.cfg.Filenames,
		MinPercent: m.cfg.MinPercent, MaxPercent: m.cfg.MaxPercent,
	}
	if hasPool {
		st.Path = dir
		if total, free, err := m.statfs(dir); err == nil {
			// dir may not exist yet; statfs on the pool path then.
			st.PoolTotal, st.PoolFree = total, free
		} else if m.rootOverride == "" {
			if poolSt, ok := discoverPool(statuses); ok {
				if total, free, err2 := m.statfs(poolSt.Path); err2 == nil {
					st.PoolTotal, st.PoolFree = total, free
				}
			}
		}
		st.MinCapBytes, st.MaxCapBytes = m.caps(st.PoolTotal)
		st.Reserve = m.reserve(st.PoolTotal)
		st.Pressure = st.PoolTotal > 0 && st.PoolFree <= st.Reserve
	}
	// Estimate first: tracked regardless of toggle/pressure.
	m.estimate.observe(now, len(line)+1)

	if m.cfg.Enabled && hasPool {
		if err := m.appendRecord(dir, line, now, &st); err != nil {
			st.LastError = err.Error()
		}
	}
	// Refresh segment readout (also when disabled, so a previous
	// enablement's leftovers are visible and purgeable).
	if hasPool {
		if segs, err := m.scanSegments(dir); err == nil {
			st.Segments = len(segs)
			st.Bytes = segmentsBytes(segs)
			if len(segs) > 0 {
				st.Oldest = segs[0].oldest
				st.Newest = segs[len(segs)-1].newest
				st.SpanSec = st.Newest.Sub(st.Oldest).Seconds()
				if st.SpanSec < 0 {
					st.SpanSec = 0
				}
			}
		} else if st.LastError == "" {
			st.LastError = err.Error()
		}
	}
	st.Estimate = m.estimate.estimate(now, st.MinCapBytes, st.MaxCapBytes)
	m.stats = st
	return st
}

func (m *retainedManager) appendRecord(dir string, line []byte,
	now time.Time, st *RetainedStats) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	m.loadEstimate(dir)
	segs, err := m.scanSegments(dir)
	if err != nil {
		return err
	}
	cutoff := now.Add(-time.Duration(m.cfg.DepthHours) * time.Hour)
	limit := st.MaxCapBytes
	if st.Pressure {
		// Yield down to the guaranteed floor, then pause above it.
		limit = st.MinCapBytes
	}
	segs, err = m.pruneSegments(dir, segs, limit, cutoff)
	if err != nil {
		return err
	}
	if st.Pressure && segmentsBytes(segs) >= st.MinCapBytes && st.MinCapBytes > 0 {
		st.Paused = true
		return m.saveEstimate(dir)
	}
	if st.Pressure && st.MinCapBytes == 0 && segmentsBytes(segs) > 0 {
		st.Paused = true
		return m.saveEstimate(dir)
	}
	// Rotate when the active segment is full or entirely expired.
	segCap := m.segmentCap(st.MaxCapBytes)
	needNew := len(segs) == 0
	if !needNew {
		active := segs[len(segs)-1]
		if active.size+int64(len(line))+1 > segCap || active.newest.Before(cutoff) {
			needNew = true
		}
	}
	var name string
	if needNew {
		m.seq++
		name = segmentName(now, m.seq)
		// Avoid colliding with an existing segment from a prior run
		// in the same second.
		for {
			if _, err := os.Stat(filepath.Join(dir, name)); os.IsNotExist(err) {
				break
			}
			m.seq++
			name = segmentName(now, m.seq)
		}
	} else {
		name = segs[len(segs)-1].name
	}
	f, err := os.OpenFile(filepath.Join(dir, name),
		os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(line, '\n')); err != nil {
		f.Close()
		return err
	}
	// Bounded fsync: at most every 30s; a crash loses at most the
	// tail of the current segment, which JSONL readers skip.
	if now.Sub(m.lastSync) >= 30*time.Second {
		_ = f.Sync()
		m.lastSync = now
	}
	if err := f.Close(); err != nil {
		return err
	}
	// Post-append cap enforcement (active segment may have pushed
	// us over; oldest segments yield, active stays).
	segs, err = m.scanSegments(dir)
	if err != nil {
		return err
	}
	if _, err := m.pruneSegments(dir, segs, limit, cutoff); err != nil {
		return err
	}
	return m.saveEstimate(dir)
}

// purge deletes retained segments + persisted estimate and clears
// the in-memory estimate. Works even when currently disabled, so
// leftovers from a previous enablement can always be nuked. Only
// files matching our segment/estimate names inside our directory
// are touched.
func (m *retainedManager) purge(statuses []MountStatus) error {
	m.estimate = estimateState{}
	dir, _, ok := m.historyDir(statuses)
	if !ok {
		return nil
	}
	segs, err := m.scanSegments(dir)
	if err != nil {
		return err
	}
	for _, s := range segs {
		if err := os.Remove(filepath.Join(dir, s.name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	for _, name := range []string{retainedEstimateFn, ".estimate.tmp"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

// isOwnRetainedRel reports whether a mount-relative path is inside
// our hidden retained-history directory, so daemon writes never
// attribute themselves (feedback loop).
func isOwnRetainedRel(rel string) bool {
	rel = strings.TrimPrefix(rel, "/")
	return rel == retainedDirName || strings.HasPrefix(rel, retainedDirName+"/")
}
