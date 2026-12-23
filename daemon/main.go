// io-lensd: I/O Lens daemon for Unraid.
//
// Current milestone: foreground dump mode for validating attribution on
// a real server. It watches every Unraid mount with fanotify, samples
// /proc/diskstats and per-process byte counters, and prints the
// heaviest readers/writers every interval. Read-only: it never opens,
// stats, or lists array files, so sleeping disks stay asleep.
package main

import (
	"flag"
	"fmt"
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
	if *serve {
		if err := validateStatePath(*statePath); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}

	var mounts []Mount
	if *mountList != "" {
		for _, p := range strings.Split(*mountList, ",") {
			mounts = append(mounts, Mount{Path: strings.TrimSpace(p)})
		}
	} else {
		var err error
		mounts, err = discoverMounts("/proc/mounts")
		if err != nil {
			fmt.Fprintln(os.Stderr, "discover mounts:", err)
			os.Exit(1)
		}
	}
	deviceName := make(map[string]string)
	if disks, err := parseDisksINI("/var/local/emhttp/disks.ini"); err == nil && len(disks) > 0 {
		fmt.Print("disks.ini:")
		for _, d := range disks {
			deviceName[d.Device] = d.Name
			fmt.Printf(" %s=%s(%s%s)", d.Name, d.Device, d.Type,
				map[bool]string{true: ",spundown", false: ""}[d.Spundown])
		}
		fmt.Println()
	}

	events := make(chan FileEvent, 8192)
	var watchers []*watcher
	for _, m := range mounts {
		w, err := newWatcher(m.Path)
		if err != nil {
			fmt.Printf("watch %-16s FAILED: %v\n", m.Path, err)
			continue
		}
		fmt.Printf("watch %-16s ok (%s %s, %s mark)\n", m.Path, m.Device, m.FSType, w.markKind)
		watchers = append(watchers, w)
		go w.run(events)
	}
	if len(watchers) == 0 {
		fmt.Fprintln(os.Stderr, "no mounts could be watched (need root / CAP_SYS_ADMIN)")
		os.Exit(1)
	}
	defer func() {
		for _, w := range watchers {
			w.close()
		}
	}()

	// Metadata (rename/create/delete) groups: disk/cache mounts
	// only, never shfs. A mount refusing fid marks is skipped
	// fail-silent; reads/writes capture is unaffected.
	meta := newMetadataStore()
	metaEvents := make(chan MetadataEvent, 4096)
	metaOverflows := make(chan struct{}, 16)
	var metaWatchers []*metaWatcher
	for _, m := range mounts {
		if isShfsMount(m) {
			continue
		}
		mw, err := newMetaWatcher(m.Path)
		if err != nil {
			fmt.Printf("metadata %-16s skipped: %v\n", m.Path, err)
			meta.failed = append(meta.failed, mountBase(m.Path))
			continue
		}
		fmt.Printf("metadata %-16s ok (%s mark)\n", m.Path, mw.markKind)
		meta.mounts = append(meta.mounts, mountBase(m.Path))
		metaWatchers = append(metaWatchers, mw)
		go mw.run(metaEvents, metaOverflows)
	}
	defer func() {
		for _, w := range metaWatchers {
			w.close()
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	// SIGUSR1 = purge accumulated data (history ring, retained
	// metadata, fid caches) without restarting; sent only by
	// config.php action=purge_data after pid/argv0 verification.
	// Handled in the main loop so history/metadata mutation is
	// single-threaded; fid caches are mutex-guarded for the
	// watcher goroutines.
	purge := make(chan os.Signal, 1)
	signal.Notify(purge, syscall.SIGUSR1)
	deadline := time.Time{}
	if *seconds > 0 {
		deadline = time.Now().Add(time.Duration(*seconds) * time.Second)
	}
	ticker := time.NewTicker(time.Duration(*interval) * time.Second)
	defer ticker.Stop()

	agg := newAggregator()
	prevStats, _ := parseDiskstats("/proc/diskstats")
	prevProc := make(map[int32]ProcIO)
	lastReport := time.Now()
	overflows := 0
	var history []HistoryPoint
	lastStateBytes := 0
	lastStateErr := ""
	const historyCap = 1800 // 60 min at 2s interval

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
		case <-purge:
			purgeAccumulated(&history, meta, metaWatchers)
			fmt.Println("purged accumulated data (history, metadata, fid cache)")
		case <-stop:
			fmt.Println("\nstopped")
			return
		case now := <-ticker.C:
			elapsed := now.Sub(lastReport).Seconds()
			lastReport = now
			if *serve {
				snap := buildSnapshot(agg, meta, prevStats, prevProc, elapsed, *topN, overflows, deviceName)
				history = append(history, historyPoint(snap))
				if len(history) > historyCap {
					history = history[len(history)-historyCap:]
				}
				snap.History = history
				fidCount := 0
				for _, w := range metaWatchers {
					fidCount += w.cacheLen()
				}
				snap.Data = computeDataStats(history, meta,
					fidCount, lastStateBytes)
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
				report(agg, meta, prevStats, prevProc, elapsed, *topN, overflows, deviceName, *raw)
			}
			prevStats, _ = parseDiskstats("/proc/diskstats")
			prevProc = snapshotProcs(agg)
			agg = newAggregator()
			meta.resetWindow()
			meta.overflows = 0
			overflows = 0
			if !deadline.IsZero() && now.After(deadline) {
				return
			}
		}
	}
}

func snapshotProcs(agg *aggregator) map[int32]ProcIO {
	out := make(map[int32]ProcIO)
	for pid := range agg.pids {
		if p, err := readProcIO(pid); err == nil {
			out[pid] = p
		}
	}
	return out
}

func report(agg *aggregator, meta *metadataStore, prevStats map[string]DiskStat,
	prevProc map[int32]ProcIO, elapsed float64, topN, overflows int,
	deviceName map[string]string, raw bool) {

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
	sort.Slice(rates, func(i, j int) bool {
		return rates[i].ReadMBs+rates[i].WriteMBs > rates[j].ReadMBs+rates[j].WriteMBs
	})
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
		return
	}

	rows, noise := joinFiles(agg, sourceLabel)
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
