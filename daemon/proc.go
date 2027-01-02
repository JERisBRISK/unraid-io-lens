package main

import (
	"fmt"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var ipv4Re = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}\b`)

// cleanComm strips the truncated client address Samba embeds in
// comm ("smbd[192.0.2.5" — kernel comm is 15 chars). The partial
// address is worse than useless in the UI: it looks like a distinct
// source next to the full smbstatus label for the same client.
func cleanComm(comm string) string {
	if strings.HasPrefix(comm, "smbd[") {
		return "smbd"
	}
	return comm
}

// sourceLabel names who is behind a pid. For smbd, recover the full
// client address from cmdline where present; smbstatus enrichment
// (enrichWithSMB) replaces this with the authoritative client label
// whenever it knows one. Never emit the truncated comm form.
func sourceLabel(pid int32) string {
	comm := ""
	if data, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
		comm = strings.TrimSpace(string(data))
	}
	if comm == "" {
		return fmt.Sprintf("pid %d", pid)
	}
	if strings.HasPrefix(comm, "smbd") {
		if cmd, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid)); err == nil {
			if ip := ipv4Re.FindString(strings.ReplaceAll(string(cmd), "\x00", " ")); ip != "" {
				return "SMB " + ip
			}
		}
		return "smbd (SMB client)"
	}
	return comm
}

// ProcIO is a snapshot of /proc/<pid>/io plus identity. RChar/WChar are
// bytes moved through read/write syscalls (including page cache, pipes
// and sockets); ReadBytes/WriteBytes are bytes that reached the block
// layer. Fanotify tells us which files; these tell us how much.
type ProcIO struct {
	PID        int32  `json:"pid"`
	Comm       string `json:"comm"`
	RChar      uint64
	WChar      uint64
	ReadBytes  uint64
	WriteBytes uint64
}

func readProcIO(pid int32) (ProcIO, error) {
	p := ProcIO{PID: pid}
	if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
		p.Comm = cleanComm(strings.TrimSpace(string(comm)))
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/io", pid))
	if err != nil {
		return p, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		n, _ := strconv.ParseUint(strings.TrimSpace(v), 10, 64)
		switch k {
		case "rchar":
			p.RChar = n
		case "wchar":
			p.WChar = n
		case "read_bytes":
			p.ReadBytes = n
		case "write_bytes":
			p.WriteBytes = n
		}
	}
	return p, nil
}

// ProcRate is a process's byte rates over an interval.
type ProcRate struct {
	PID  int32  `json:"pid"`
	Comm string `json:"comm"`
	// Aggregate marks a filename-redacted process row. PID
	// and comm identity survive; Count is 1 for per-process
	// rows (older aggregate records may carry a summed count
	// with PID 0).
	Aggregate     bool    `json:"aggregate,omitempty"`
	Count         int     `json:"count,omitempty"`
	ReadMBs       float64 `json:"read_mbs,omitempty"`
	WriteMBs      float64 `json:"write_mbs,omitempty"`
	BlockReadMBs  float64 `json:"block_read_mbs,omitempty"`
	BlockWriteMBs float64 `json:"block_write_mbs,omitempty"`
}

func procRate(prev, cur ProcIO, seconds float64) ProcRate {
	d := func(a, b uint64) float64 {
		if a < b || seconds <= 0 {
			return 0
		}
		return float64(a-b) / seconds / 1e6
	}
	return ProcRate{
		PID:           cur.PID,
		Comm:          cur.Comm,
		ReadMBs:       d(cur.RChar, prev.RChar),
		WriteMBs:      d(cur.WChar, prev.WChar),
		BlockReadMBs:  d(cur.ReadBytes, prev.ReadBytes),
		BlockWriteMBs: d(cur.WriteBytes, prev.WriteBytes),
	}
}

// sortProcRates ranks by total rate, ties by comm then pid, so
// equal-rate processes never swap between polls (map iteration
// over aggregator pids is unordered).
func sortProcRates(rates []ProcRate) {
	sort.Slice(rates, func(i, j int) bool {
		ti := rates[i].ReadMBs + rates[i].WriteMBs
		tj := rates[j].ReadMBs + rates[j].WriteMBs
		if ti != tj {
			return ti > tj
		}
		if rates[i].Comm != rates[j].Comm {
			return rates[i].Comm < rates[j].Comm
		}
		return rates[i].PID < rates[j].PID
	})
}

// labelCache bounds /proc comm/cmdline reads: joinFiles may resolve
// thousands of pids per window on a busy system. Entries expire so
// pid reuse cannot pin a stale label for long; size is capped.
type labelCache struct {
	mu sync.Mutex
	m  map[int32]labelEntry
}
type labelEntry struct {
	label string
	until time.Time
}

var labels = &labelCache{m: make(map[int32]labelEntry)}

func cachedSourceLabel(pid int32) string {
	now := time.Now()
	labels.mu.Lock()
	if e, ok := labels.m[pid]; ok && now.Before(e.until) {
		labels.mu.Unlock()
		return e.label
	}
	labels.mu.Unlock()
	label := sourceLabel(pid)
	labels.mu.Lock()
	if len(labels.m) >= 4096 {
		labels.m = make(map[int32]labelEntry)
	}
	labels.m[pid] = labelEntry{label, now.Add(30 * time.Second)}
	labels.mu.Unlock()
	return label
}
