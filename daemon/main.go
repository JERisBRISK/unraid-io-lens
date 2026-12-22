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
	flag.Parse()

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
	if disks, err := parseDisksINI("/var/local/emhttp/disks.ini"); err == nil && len(disks) > 0 {
		fmt.Print("disks.ini:")
		for _, d := range disks {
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
		fmt.Printf("watch %-16s ok (%s %s)\n", m.Path, m.Device, m.FSType)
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

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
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

	for {
		select {
		case e := <-events:
			if e.Mask&fanQOverflow != 0 {
				overflows++
				continue
			}
			agg.add(e)
		case <-stop:
			fmt.Println("\nstopped")
			return
		case now := <-ticker.C:
			elapsed := now.Sub(lastReport).Seconds()
			lastReport = now
			report(agg, prevStats, prevProc, elapsed, *topN, overflows)
			prevStats, _ = parseDiskstats("/proc/diskstats")
			prevProc = snapshotProcs(agg)
			agg = newAggregator()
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

func report(agg *aggregator, prevStats map[string]DiskStat,
	prevProc map[int32]ProcIO, elapsed float64, topN, overflows int) {

	fmt.Printf("\n== %s  window %.0fs  files=%d pids=%d overflows=%d ==\n",
		time.Now().Format("15:04:05"), elapsed, len(agg.files), len(agg.pids), overflows)

	if cur, err := parseDiskstats("/proc/diskstats"); err == nil {
		fmt.Println("-- disk rates (physical devices; md* excluded)")
		shown := 0
		for _, r := range diskRates(prevStats, cur, elapsed) {
			if r.ReadMBs+r.WriteMBs < 0.01 && r.ReadIOPS+r.WriteIOPS < 1 {
				continue
			}
			fmt.Printf("   %-10s read %8.2f MB/s %6.0f iops   write %8.2f MB/s %6.0f iops   util %5.1f%%\n",
				r.Device, r.ReadMBs, r.ReadIOPS, r.WriteMBs, r.WriteIOPS, r.UtilPct)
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

	printFiles := func(title string, score func(*FileAgg) int) {
		fmt.Println(title)
		rows := agg.top(topN, score)
		if len(rows) == 0 {
			fmt.Println("   (none)")
			return
		}
		for _, f := range rows {
			comm := ""
			if p, err := readProcIO(f.PID); err == nil {
				comm = p.Comm
			}
			fmt.Printf("   R=%-4d W=%-4d %-14s pid=%-7d [%s] %s\n",
				f.Reads, f.Writes, comm, f.PID, f.Mount, f.Path)
		}
	}
	printFiles("-- heaviest reads (fanotify events, coalesced)",
		func(f *FileAgg) int { return f.Reads })
	printFiles("-- heaviest writes (fanotify events, coalesced)",
		func(f *FileAgg) int { return f.Writes })
}
