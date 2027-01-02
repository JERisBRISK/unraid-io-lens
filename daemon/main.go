// io-lensd: I/O Lens daemon for Unraid.
//
// Current milestone: foreground dump mode for validating attribution on
// a real server. It watches every Unraid mount with fanotify, samples
// /proc/diskstats and per-process byte counters, and prints the
// heaviest readers/writers every interval. Read-only toward user
// data: it never opens, stats, or lists array files, so sleeping
// disks stay asleep. Writes are RAM state, a tiny aggregate
// estimate file on flash, and, when the user opts in,
// retained-history segments on the cache pool.
package main

import (
	"flag"
	"fmt"
	"hash/maphash"
	"os"
	"os/signal"
	"sort"
	"strings"
	"syscall"
	"time"
)

func main() {
	seconds := flag.Int("seconds", 0, "run this many seconds (0 = until Ctrl-C)")
	interval := flag.Int("interval", 2, "report interval in seconds")
	mountList := flag.String("mounts", "", "comma-separated mounts to watch (default: discover Unraid mounts)")
	topN := flag.Int("top", 10, "rows per list")
	raw := flag.Bool("raw", false, "show unjoined per-mount file rows")
	serve := flag.Bool("serve", false, "service mode: write JSON state instead of printing")
	statePath := flag.String("state", "/var/local/emhttp/plugins/io.lens/state.json",
		"state JSON path for serve mode (RAM filesystem)")
	retained := flag.Bool("retained", false, "opt-in retained history on cache pool")
	retainedDepth := flag.Int("retained-depth-hours", 24, "retained depth: 1,2,4,8,12,24,72,168")
	retainedMin := flag.Float64("retained-min-percent", 0.005, "guaranteed minimum, percent of pool per day")
	retainedMax := flag.Float64("retained-max-percent", 0.01, "opportunistic maximum, percent of pool per day")
	retainedPressure := flag.Float64("retained-pressure-percent", 2, "Pressure Point: percent of pool free space below which retained history yields; 0 disables")
	captureNames := flag.Bool("capture-filenames", true, "capture filenames in live history (off = redacted aggregates everywhere)")
	retainedNames := flag.Bool("retained-filenames", true, "retain filenames in extended history (off = aggregates only; forced off when capture is off)")
	retainedPool := flag.String("retained-pool", "auto", "retained pool: auto or logical pool name")
	flag.Parse()
	if *interval < 1 || *interval > 3600 {
		fmt.Fprintln(os.Stderr, "interval must be 1..3600 seconds")
		os.Exit(2)
	}
	if *topN < 1 || *topN > 1000 {
		fmt.Fprintln(os.Stderr, "top must be 1..1000")
		os.Exit(2)
	}
	if *seconds < 0 {
		fmt.Fprintln(os.Stderr, "seconds must be >= 0")
		os.Exit(2)
	}
	// Contextual filename policy: capture off/retain on is
	// invalid and normalizes to retain off, defensively here
	// as well as in config.php, rc, and the retained manager.
	captureFilenames, retainedFilenames :=
		normalizeFilenamePolicy(*captureNames, *retainedNames)
	retainedCfg := retainedConfig{Enabled: *retained, DepthHours: *retainedDepth,
		MinPercent: *retainedMin, MaxPercent: *retainedMax,
		PressurePercent:  *retainedPressure,
		CaptureFilenames: captureFilenames, Filenames: retainedFilenames,
		Pool: *retainedPool}
	if err := retainedCfg.validate(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	retainedMgr := newRetainedManager(retainedCfg)
	ramHist := newRAMHistory("")
	migrationCtrl := &sparseMigrationController{}
	if *serve {
		if err := validateStatePath(*statePath); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}

	var fixed []Mount
	if *mountList != "" {
		for _, p := range strings.Split(*mountList, ",") {
			fixed = append(fixed, Mount{Path: strings.TrimSpace(p), Watch: true})
		}
	}
	// One keyed-hash seed for the daemon lifetime: watchers,
	// aggregator windows, metadata dedupe, and hashed process
	// baselines agree on identities without storing raw
	// paths/pids in capture-off mode.
	seed := maphash.MakeSeed()
	events := make(chan FileEvent, 8192)
	meta := newMetadataStoreWithCapture(captureFilenames, seed)
	metaEvents := make(chan MetadataEvent, 4096)
	metaOverflows := make(chan struct{}, 16)
	mgr := newMountManager(fixed, events, metaEvents, metaOverflows, meta)
	mgr.captureFilenames = captureFilenames
	mgr.seed = seed
	mgr.reconcile()
	// Load flash estimate (and merge any legacy pool copy) at
	// startup, retained enabled or not, pool or no pool.
	retainedMgr.loadEstimateOnce(mgr.statuses())
	// Privacy switch after restart: capture off or retained
	// filenames off aggregates any filename records left
	// behind before the first tick writes or state is served.
	retainedMgr.aggregateOnStartup(mgr.statuses())
	defer mgr.close()
	smbCached.setCapture(captureFilenames)
	smbStop := make(chan struct{})
	defer close(smbStop)
	go smbCached.refreshLoop(smbStop)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	// SIGUSR1 = purge accumulated data (RAM history ring, live
	// metadata, fid caches, extended-history segments/batch, and
	// the aggregate estimate) without restarting; sent only by
	// config.php action=purge_data after pid/argv0 verification.
	// SIGUSR2 = purge extended history only (segments, RAM batch,
	// and queued retained metadata deltas), leaving RAM history,
	// live metadata, fid caches, and the estimate untouched; sent
	// only by config.php action=purge_extended_history after the
	// same verification. Both are handled in the main loop so
	// history/metadata mutation is single-threaded; fid caches are
	// mutex-guarded for the watcher goroutines.
	purge := make(chan os.Signal, 1)
	signal.Notify(purge, syscall.SIGUSR1)
	purgeExtended := make(chan os.Signal, 1)
	signal.Notify(purgeExtended, syscall.SIGUSR2)
	// SIGWINCH = aggregate existing extended history in place
	// (filenames -> aggregates privacy switch), sent only by
	// config.php action=aggregate_extended_history after the
	// same pid/argv0 verification. Handled in the main loop so
	// segment/RAM-batch rewriting cannot race a tick or flush.
	aggregate := make(chan os.Signal, 1)
	signal.Notify(aggregate, syscall.SIGWINCH)
	deadline := time.Time{}
	if *seconds > 0 {
		deadline = time.Now().Add(time.Duration(*seconds) * time.Second)
	}
	ticker := time.NewTicker(time.Duration(*interval) * time.Second)
	defer ticker.Stop()
	reconcileTicker := time.NewTicker(5 * time.Second)
	defer reconcileTicker.Stop()

	agg := newAggregatorWithCapture(captureFilenames, seed)
	prevStats, _ := parseDiskstats("/proc/diskstats")
	baseline := newProcBaseline(seed)
	lastReport := time.Now()
	overflows := 0
	var history []HistoryPoint
	lastStateBytes := 0
	lastStateErr := ""
	tickCount := 0

	for {
		select {
		case e := <-events:
			if e.Mask&fanQOverflow != 0 {
				overflows++
				continue
			}
			agg.add(e)
		case e := <-metaEvents:
			meta.add(e)
		case <-metaOverflows:
			meta.overflows++
		case <-reconcileTicker.C:
			mgr.reconcile()
			// Gated sparse-migration request (dry-run/apply);
			// runs off-tick, paced, report file for PHP/UI.
			pollSparseMigrationRequest(migrationCtrl,
				func() []sparseMigrationStore {
					var stores []sparseMigrationStore
					if dir, _, ok := retainedMgr.historyDir(
						mgr.statuses()); ok {
						if segs, err := retainedMgr.scanSegments(
							dir); err == nil {
							stores = append(stores,
								sparseMigrationStore{
									name: "extended", dir: dir,
									segs:  segs,
									state: &retainedMgr.indexState})
						}
					}
					stores = append(stores,
						sparseMigrationStore{
							name: "ram", dir: ramHist.dir,
							segs:  ramHist.segmentInfos(),
							state: &ramHist.indexState})
					return stores
				}, globalIndexBuilder)
		case <-purge:
			purgeAccumulated(&history, meta, mgr.metaWatchers())
			if err := ramHist.purge(); err != nil {
				fmt.Fprintln(os.Stderr, "purge RAM history:", err)
			}
			if err := retainedMgr.purge(mgr.statuses()); err != nil {
				fmt.Fprintln(os.Stderr, "purge accumulated:", err)
			}
			fmt.Println("purged accumulated data (RAM history, metadata, fid cache, extended history, estimate)")
		case <-purgeExtended:
			meta.purgePendingRetained()
			if err := retainedMgr.purgeExtended(mgr.statuses()); err != nil {
				fmt.Fprintln(os.Stderr, "purge extended history:", err)
			}
			fmt.Println("purged extended history (segments and buffered records only)")
		case <-aggregate:
			if err := retainedMgr.aggregateExisting(mgr.statuses()); err != nil {
				fmt.Fprintln(os.Stderr, "aggregate existing history:", err)
			} else {
				fmt.Println("aggregated existing extended history in place; aggregate policy")
			}
		case <-stop:
			if err := retainedMgr.close(mgr.statuses()); err != nil {
				fmt.Fprintln(os.Stderr, "flush retained on stop:", err)
			}
			fmt.Println("\nstopped")
			return
		case now := <-ticker.C:
			elapsed := now.Sub(lastReport).Seconds()
			lastReport = now
			if *serve {
				snap := buildSnapshotWithBaseline(agg, meta, prevStats, baseline, elapsed, *topN, overflows, mgr.deviceName, nil)
				snap.RetainedFilenames = retainedMgr.cfg.Filenames
				snap.Mounts = mgr.statuses()
				if !captureFilenames {
					snap.Mounts = scrubMountStatuses(snap.Mounts)
				}
				if snap.nextBaseline != nil {
					baseline = snap.nextBaseline
				} else {
					baseline = nextProcBaseline(baseline, agg, nil)
				}
				tickCount++
				if tickCount%historyEvery(*interval) == 0 || len(history) == 0 {
					history = trimHistory(append(history, historyPoint(snap)), *interval)
				}
				snap.History = history
				fidCount := 0
				for _, w := range mgr.metaWatchers() {
					fidCount += w.cacheLen()
				}
				snap.Data = computeDataStats(history, meta,
					fidCount, lastStateBytes)
				retainedStats := retainedMgr.tick(snap, snap.Mounts)
				snap.Retained = &retainedStats
				var ramProgress *HistoryIndexProgress
				if ramStats, err := ramHist.tick(snap); err == nil {
					snap.RAMHistory = &ramStats
					ramProgress = &ramStats.IndexProgress
				}
				snap.Indexing = combineIndexProgress(
					&retainedStats.IndexProgress, ramProgress,
					globalIndexBuilder)
				if n, err := writeSnapshotAtomic(*statePath, snap); err != nil {
					// Log once per distinct error: a persistent
					// failure must not fill the RAM log.
					if err.Error() != lastStateErr {
						fmt.Fprintln(os.Stderr, "write state:", err)
						lastStateErr = err.Error()
					}
				} else {
					lastStateErr = ""
					lastStateBytes = n
				}
			} else {
				baseline = report(agg, meta, prevStats, baseline, elapsed, *topN, overflows, mgr.deviceName, *raw)
			}
			prevStats, _ = parseDiskstats("/proc/diskstats")
			agg = newAggregatorWithCapture(captureFilenames, seed)
			meta.resetWindow()
			meta.overflows = 0
			overflows = 0
			if !deadline.IsZero() && now.After(deadline) {
				if err := retainedMgr.close(mgr.statuses()); err != nil {
					fmt.Fprintln(os.Stderr, "flush retained on stop:", err)
				}
				return
			}
		}
	}
}

// reportAggregate prints capture-off dump mode in the same
// sections/headings as full mode, with [REDACTED] file fields
// collapsed by disk/direction/share/source and SMB identity.
// It builds the same aggregate snapshot serve mode writes, so
// dump output cannot leak file paths state.json scrubs.
func reportAggregate(agg *aggregator, meta *metadataStore,
	prevStats map[string]DiskStat, baseline *procBaseline,
	elapsed float64, topN, overflows int,
	deviceName map[string]string) *procBaseline {

	snap := buildSnapshotWithBaseline(agg, meta, prevStats, baseline,
		elapsed, topN, overflows, deviceName, nil)
	fmt.Printf("\n== %s  window %.0fs  aggregate groups reads=%d writes=%d overflows=%d dropped(pid0=%d nopath=%d) ==\n",
		time.Now().Format("15:04:05"), elapsed, len(snap.allReads),
		len(snap.allWrites), overflows, agg.droppedPID0, agg.droppedNoPath)
	if len(agg.eventsByMount) > 0 {
		var parts []string
		for m, n := range agg.eventsByMount {
			parts = append(parts, fmt.Sprintf("%s=%d", m, n))
		}
		sort.Strings(parts)
		fmt.Printf("   events: %s\n", strings.Join(parts, " "))
	}
	fmt.Println("-- disk rates (physical devices; md* excluded)")
	shown := 0
	for _, r := range append(append([]DiskRate(nil), snap.Disks...), snap.OtherDisks...) {
		if r.ReadMBs+r.WriteMBs < 0.01 && r.ReadIOPS+r.WriteIOPS < 1 {
			continue
		}
		fmt.Printf("   %-16s read %8.2f MB/s %6.0f iops   write %8.2f MB/s %6.0f iops   util %5.1f%%\n",
			r.Device, r.ReadMBs, r.ReadIOPS, r.WriteMBs, r.WriteIOPS, r.UtilPct)
		if shown++; shown >= topN {
			break
		}
	}
	if shown == 0 {
		fmt.Println("   (idle)")
	}
	fmt.Println("-- process byte rates (per pid; syscall bytes; block bytes in parens)")
	shown = 0
	for _, r := range snap.Processes {
		if r.ReadMBs+r.WriteMBs < 0.01 {
			continue
		}
		fmt.Printf("   %-16s pid=%-7d read %8.2f (%6.2f) MB/s   write %8.2f (%6.2f) MB/s\n",
			r.Comm, r.PID, r.ReadMBs, r.BlockReadMBs, r.WriteMBs, r.BlockWriteMBs)
		if shown++; shown >= topN {
			break
		}
	}
	if shown == 0 {
		fmt.Println("   (no measured byte movement; first window has no baseline)")
	}
	if len(snap.SMBOpen) > 0 {
		fmt.Println("-- SMB open files (smbstatus, aggregate by client/user/share/pid/access)")
		for i, f := range snap.SMBOpen {
			if i >= topN {
				break
			}
			fmt.Printf("   %s user=%s share=%s pid=%d access=%s count=%d %s\n",
				f.Client, f.User, f.Share, f.PID, f.Access, f.Count, f.Rel)
		}
	}
	printGroups := func(title string, rows []*JoinedRow, dir string) {
		fmt.Println(title)
		if len(rows) == 0 {
			fmt.Println("   (none)")
			return
		}
		for _, r := range rows {
			events := r.Reads
			if dir == "write" {
				events = r.Writes
			}
			evSec := 0.0
			if elapsed > 0 {
				evSec = float64(events) / elapsed
			}
			fmt.Printf("   %s share=%s disks=%-18s source=%-22s files=%-4d events=%-4d %.1f ev/s\n",
				r.Rel, r.Share, strings.Join(r.Disks, ","),
				strings.Join(r.Sources, ","), r.Files, events, evSec)
		}
	}
	printGroups("-- heaviest reads (aggregate by disk/direction/share/source)", snap.Reads, "read")
	printGroups("-- heaviest writes (aggregate by disk/direction/share/source)", snap.Writes, "write")
	if snap.Noise > 0 {
		fmt.Printf("-- system noise: %d mount-root touches (emhttpd/shfs polling)\n", snap.Noise)
	}
	if len(snap.Overflow) > 0 {
		fmt.Println("-- overflow (aggregate by disk/process/pid)")
		for i, o := range snap.Overflow {
			if i >= topN {
				break
			}
			fmt.Printf("   disk=%-12s process=%-16s pid=%-7d dir=%s events=%d distinct=%d\n",
				o.Disk, o.Process, o.PID, o.Dir, o.Events, o.Distinct)
		}
	}
	printMetadata(meta, topN)
	if snap.Mover != nil && snap.Mover.Active {
		if len(snap.Mover.Files) == 0 {
			fmt.Printf("-- mover active, file [REDACTED] (shfs block write %.1f MB/s)\n", snap.Mover.RateMBs)
		}
		for _, f := range snap.Mover.Files {
			fmt.Printf("-- mover copy %s -> %s %s share=%s count=%d (shfs block write %.1f MB/s, process-level)\n",
				f.From, f.To, f.Rel, f.Share, f.Count, f.RateMBs)
		}
	}
	if snap.nextBaseline != nil {
		return snap.nextBaseline
	}
	return nextProcBaseline(baseline, agg, nil)
}

func report(agg *aggregator, meta *metadataStore, prevStats map[string]DiskStat,
	baseline *procBaseline, elapsed float64, topN, overflows int,
	deviceName map[string]string, raw bool) *procBaseline {

	if !agg.captureFilenames {
		return reportAggregate(agg, meta, prevStats, baseline,
			elapsed, topN, overflows, deviceName)
	}
	var prevProc map[int32]ProcIO
	if baseline != nil {
		prevProc = baseline.byPID
	}

	fmt.Printf("\n== %s  window %.0fs  files=%d pids=%d overflows=%d dropped(pid0=%d nopath=%d) ==\n",
		time.Now().Format("15:04:05"), elapsed, len(agg.files), len(agg.pids), overflows,
		agg.droppedPID0, agg.droppedNoPath)
	if len(agg.eventsByMount) > 0 {
		var parts []string
		for m, n := range agg.eventsByMount {
			parts = append(parts, fmt.Sprintf("%s=%d", mountBase(m), n))
		}
		sort.Strings(parts)
		fmt.Printf("   events: %s\n", strings.Join(parts, " "))
	}

	if cur, err := parseDiskstats("/proc/diskstats"); err == nil {
		fmt.Println("-- disk rates (physical devices; md* excluded)")
		shown := 0
		for _, r := range diskRates(prevStats, cur, elapsed) {
			if r.ReadMBs+r.WriteMBs < 0.01 && r.ReadIOPS+r.WriteIOPS < 1 {
				continue
			}
			name := r.Device
			if n, ok := deviceName[r.Device]; ok {
				name = n + "(" + r.Device + ")"
			}
			fmt.Printf("   %-16s read %8.2f MB/s %6.0f iops   write %8.2f MB/s %6.0f iops   util %5.1f%%\n",
				name, r.ReadMBs, r.ReadIOPS, r.WriteMBs, r.WriteIOPS, r.UtilPct)
			if shown++; shown >= topN {
				break
			}
		}
		if shown == 0 {
			fmt.Println("   (idle)")
		}
	}

	// Process byte rates for pids fanotify saw, joined by pid.
	var rates []ProcRate
	for pid := range agg.pids {
		cur, err := readProcIO(pid)
		if err != nil {
			continue
		}
		if prev, ok := prevProc[pid]; ok {
			rates = append(rates, procRate(prev, cur, elapsed))
		}
	}
	sortProcRates(rates)
	fmt.Println("-- process byte rates (syscall bytes; block bytes in parens)")
	shown := 0
	for _, r := range rates {
		if r.ReadMBs+r.WriteMBs < 0.01 {
			continue
		}
		fmt.Printf("   %-16s pid=%-7d read %8.2f (%6.2f) MB/s   write %8.2f (%6.2f) MB/s\n",
			r.Comm, r.PID, r.ReadMBs, r.BlockReadMBs, r.WriteMBs, r.BlockWriteMBs)
		if shown++; shown >= topN {
			break
		}
	}
	if shown == 0 {
		fmt.Println("   (no measured byte movement; first window has no baseline)")
	}

	if raw {
		printFiles := func(title string, score func(*FileAgg) int) {
			fmt.Println(title)
			rows := agg.top(topN, score)
			if len(rows) == 0 {
				fmt.Println("   (none)")
				return
			}
			for _, f := range rows {
				fmt.Printf("   R=%-4d W=%-4d %-18s pid=%-7d [%s] %s\n",
					f.Reads, f.Writes, sourceLabel(f.PID), f.PID, f.Mount, f.Path)
			}
		}
		printFiles("-- heaviest reads (raw, per mount)",
			func(f *FileAgg) int { return f.Reads })
		printFiles("-- heaviest writes (raw, per mount)",
			func(f *FileAgg) int { return f.Writes })
		return nextProcBaseline(baseline, agg, nil)
	}

	rows, noise := joinFiles(agg, cachedSourceLabel)
	if st, err := fetchSMBStatus(); err != nil {
		fmt.Printf("-- SMB open files unavailable: %v\n", err)
	} else {
		enrichWithSMB(rows, st)
		if len(st.Open) > 0 {
			fmt.Println("-- SMB open files (smbstatus)")
		}
		for i, f := range st.Open {
			if i >= topN {
				break
			}
			fmt.Printf("   %-22s user=%-12s %s\n", f.Client, f.User, f.Rel)
		}
	}
	printJoined := func(title string, score func(*JoinedRow) int) {
		fmt.Println(title)
		top := topRows(rows, topN, score)
		if len(top) == 0 {
			fmt.Println("   (none)")
			return
		}
		for _, r := range top {
			kind := ""
			if r.Dir {
				kind = " [dir]"
			}
			fmt.Printf("   R=%-4d W=%-4d %-22s disks=%-18s %s%s\n",
				r.Reads, r.Writes, strings.Join(r.Sources, ","),
				strings.Join(r.Disks, ","), r.Rel, kind)
		}
	}
	printJoined("-- heaviest reads (joined share+disk layers)",
		func(r *JoinedRow) int { return r.Reads })
	printJoined("-- heaviest writes (joined share+disk layers)",
		func(r *JoinedRow) int { return r.Writes })
	if noise > 0 {
		fmt.Printf("-- system noise: %d mount-root touches (emhttpd/shfs polling)\n", noise)
	}
	printMetadata(meta, topN)
	if mover := detectMover(); mover != nil {
		applyMoverRate(mover, shfsBlockWrite(rates))
		if len(mover.Files) == 0 {
			fmt.Printf("-- mover active, file unnamed (shfs server-side copy, block write %.1f MB/s)\n", mover.RateMBs)
		}
		for _, f := range mover.Files {
			fmt.Printf("-- mover copy %s -> %s %s (shfs block write %.1f MB/s, process-level)\n",
				f.From, f.To, f.Rel, f.RateMBs)
		}
	}
	return nextProcBaseline(baseline, agg, nil)
}

// printMetadata shows recent rename/create/delete events (retained
// across windows, newest first) plus this window's counts.
func printMetadata(meta *metadataStore, topN int) {
	if meta == nil {
		return
	}
	counts := meta.countsText()
	fmt.Printf("-- metadata events (rename/create/delete)%s\n",
		map[bool]string{true: "  window: " + counts, false: ""}[counts != ""])
	events := meta.snapshotEvents()
	if len(events) == 0 {
		fmt.Println("   (none)")
		return
	}
	for i, e := range events {
		if i >= topN {
			break
		}
		what := e.Path
		if e.Type == "rename" {
			what = e.Old + " -> " + e.New
		}
		kind := ""
		if e.Dir {
			kind = " [dir]"
		}
		cnt := ""
		if e.Count > 1 {
			cnt = fmt.Sprintf(" x%d", e.Count)
		}
		fmt.Printf("   %s %-6s %-14s %-18s %s%s%s\n",
			e.Time.Format("15:04:05"), e.Type, e.Disk, e.Source, what, kind, cnt)
	}
}
