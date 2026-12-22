package main

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ProcIO is a snapshot of /proc/<pid>/io plus identity. RChar/WChar are
// bytes moved through read/write syscalls (including page cache, pipes
// and sockets); ReadBytes/WriteBytes are bytes that reached the block
// layer. Fanotify tells us which files; these tell us how much.
type ProcIO struct {
	PID        int32
	Comm       string
	RChar      uint64
	WChar      uint64
	ReadBytes  uint64
	WriteBytes uint64
}

func readProcIO(pid int32) (ProcIO, error) {
	p := ProcIO{PID: pid}
	if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
		p.Comm = strings.TrimSpace(string(comm))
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
	PID           int32
	Comm          string
	ReadMBs       float64 // rchar delta
	WriteMBs      float64 // wchar delta
	BlockReadMBs  float64
	BlockWriteMBs float64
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
