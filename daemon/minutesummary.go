package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

// Disk minute summaries: pre-aggregated per-minute disk rates
// for sealed extended-history segments, written to plugin
// tmpfs so the PHP Snapshots series can bucket minutes instead
// of decoding every record/index chunk over multiple days
// (the reload fan burst). Production is background work: one
// sealed segment per flush interval, only after a startup
// delay, newest first. A summary is a disposable cache keyed
// by segment name+size+mtime; PHP validates before use and
// falls back to indexed/scan aggregation per segment.
//
// File format (NDJSON, two lines):
//   line 1: {"version":1,"dir":...,"segment":...,"size":N,
//            "mtime_unix":N}
//   line 2: {"<unixMinute>":{"window_sec":F,"samples":N,
//            "disks":{"dev":[readWeighted,writeWeighted,
//            window,readPeak,writePeak,n]}}}
// Averages divide weighted sums by the minute's total record
// window (sparse absent disk = zero that tick).

const (
	minuteSummaryDirDefault   = "/var/local/emhttp/plugins/io.lens/minute-summaries"
	minuteSummaryStartupDelay = 2 * time.Minute
	minuteSummaryMaxBytes     = 8 << 20
)

type minuteSummaryHeader struct {
	Version   int    `json:"version"`
	Dir       string `json:"dir"`
	Segment   string `json:"segment"`
	Size      int64  `json:"size"`
	MtimeUnix int64  `json:"mtime_unix"`
}

type minuteSummaryBucket struct {
	WindowSec float64               `json:"window_sec"`
	Samples   int                   `json:"samples"`
	Disks     map[string][6]float64 `json:"disks,omitempty"`
}

func (m *retainedManager) minuteSummaryDir() string {
	if m.minuteSummaryDirOverride != "" {
		return m.minuteSummaryDirOverride
	}
	if m.rootOverride != "" {
		return ""
	}
	return minuteSummaryDirDefault
}

func minuteSummaryValid(path, dir string, seg segmentInfo) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	line, err := bufio.NewReaderSize(f, 4096).ReadBytes('\n')
	if err != nil && len(line) == 0 {
		return false
	}
	var h minuteSummaryHeader
	if json.Unmarshal(line, &h) != nil {
		return false
	}
	return h.Version == 1 && h.Dir == dir &&
		h.Segment == seg.name && h.Size == seg.size &&
		h.MtimeUnix == seg.newest.Unix()
}

// warmMinuteSummary builds at most one missing sealed-segment
// summary per call (flush-interval cadence from tick), newest
// first, after the startup delay. Returns true when it built.
func (m *retainedManager) warmMinuteSummary(dir string,
	segs []segmentInfo, now time.Time) bool {
	outDir := m.minuteSummaryDir()
	if outDir == "" || len(segs) < 2 {
		return false
	}
	if m.createdAt.IsZero() {
		m.createdAt = now
	}
	delay := m.minuteSummaryDelay
	if delay == 0 {
		delay = minuteSummaryStartupDelay
	}
	if now.Sub(m.createdAt) < delay {
		return false
	}
	if os.MkdirAll(outDir, 0o700) != nil {
		return false
	}
	for i := len(segs) - 2; i >= 0; i-- {
		seg := segs[i]
		path := filepath.Join(outDir, seg.name+".json")
		if minuteSummaryValid(path, dir, seg) {
			continue
		}
		if err := buildMinuteSummary(dir, seg, path); err != nil {
			return false
		}
		return true
	}
	return false
}

func buildMinuteSummary(dir string, seg segmentInfo,
	outPath string) error {
	f, err := os.Open(filepath.Join(dir, seg.name))
	if err != nil {
		return err
	}
	defer f.Close()
	minutes := make(map[string]*minuteSummaryBucket)
	reader := bufio.NewReaderSize(f, 64<<10)
	for {
		line, rerr := reader.ReadBytes('\n')
		if len(line) > 0 && line[len(line)-1] == '\n' {
			var rec struct {
				Time      time.Time  `json:"time"`
				WindowSec float64    `json:"window_sec"`
				Disks     []DiskRate `json:"disks"`
			}
			if json.Unmarshal(line, &rec) == nil &&
				!rec.Time.IsZero() {
				win := rec.WindowSec
				if win <= 0 || win > 3600 {
					win = 1
				}
				key := strconv.FormatInt(
					rec.Time.Unix()/60*60, 10)
				b := minutes[key]
				if b == nil {
					b = &minuteSummaryBucket{
						Disks: make(map[string][6]float64)}
					minutes[key] = b
				}
				b.WindowSec += win
				b.Samples++
				for _, d := range rec.Disks {
					if d.Device == "" {
						continue
					}
					a := b.Disks[d.Device]
					a[0] += d.ReadMBs * win
					a[1] += d.WriteMBs * win
					a[2] += win
					if d.ReadMBs > a[3] {
						a[3] = d.ReadMBs
					}
					if d.WriteMBs > a[4] {
						a[4] = d.WriteMBs
					}
					a[5]++
					b.Disks[d.Device] = a
				}
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return rerr
		}
	}
	header, err := json.Marshal(minuteSummaryHeader{
		Version: 1, Dir: dir, Segment: seg.name,
		Size: seg.size, MtimeUnix: seg.newest.Unix()})
	if err != nil {
		return err
	}
	body, err := json.Marshal(minutes)
	if err != nil || len(header)+len(body)+2 > minuteSummaryMaxBytes {
		if err == nil {
			err = io.ErrShortBuffer
		}
		return err
	}
	tmp := outPath + ".tmp"
	data := append(append(header, '\n'), body...)
	data = append(data, '\n')
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, outPath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
