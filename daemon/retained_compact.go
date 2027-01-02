package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// Sparse retained records.
//
// Idle records used to repeat the full zero disk array and
// zero process rows every tick (~2.47KB/2s live, ~107MB/day
// before caps). Records are now sparse: only observed
// activity is stored, and every reader reconstructs absence
// as zero. Exact semantics (PHP/JS must match):
//
//   - disks: only disks with a nonzero rate (read/write
//     MB/s, read/write IOPS, or util) appear; pool members
//     likewise. Absent roster disk = all rates zero that
//     tick. The roster itself is NOT in every record: a
//     record carries disk_roster (ordered named-disk list)
//     when it is the first record of a segment, when the
//     roster changes, after daemon restart, and periodically
//     (retainedRosterEveryTicks) as a state refresh. Readers
//     scan a segment in file order maintaining roster state;
//     disk_roster replaces it. With no roster record in
//     range (legacy segment, partial download), roster =
//     union of devices seen in range plus the live snapshot
//     roster. Series bucket averages divide by the bucket's
//     total record window_sec (record directory), never by
//     window_sec of rows present for that disk, so a disk
//     active one tick in a bucket is not inflated. Disks
//     table/counts synthesize a zero row per roster disk
//     absent from a record, giving legacy-identical counts
//     when the roster is unchanged. The index builder does
//     this synthesis into the disks table (roster order), so
//     index counts/suggest match legacy zero-filled records;
//     the PHP scan path must do the same from disk_roster.
//   - processes: only processes with a nonzero rate appear.
//     Absent = not observed active that tick (no roster is
//     stored; processes come and go). Process table counts
//     and suggest therefore count observed-active rows only,
//     in sparse and mixed segments alike; legacy zero rows
//     in old records remain stored rows until aggregated.
//   - reads/writes rows with reads=writes=0, metadata/
//     meta_agg/smb_agg/file_agg rows with count/files/events
//     all zero, and overflow rows with every counter zero
//     are omitted. Empty tables are omitted entirely
//     (missing table = no rows). SMB open rows are presence
//     observations and are kept even with no rate.
//   - Zero/default fields omit everywhere (missing = 0 /
//     false / "" / empty list): disk/process rates, joined
//     reads/writes/dir/share/disks/sources, SMB identity/
//     deleted, metadata disk/source/count, overflow
//     counters, diag counters. Joined share also omits when
//     derivable from rel's first component; last_seen omits
//     when zero (missing = unknown, not year 1).
//   - Header derivation: window_start/window_end omit when
//     they equal [time-window_sec, time]; missing both =
//     derive exactly that. boot_epoch/sequence omit when
//     correlation_id encodes them exactly; missing = parse
//     correlation_id (boot stamp + zero-padded sequence).
//     correlation_id and time/window_sec are always stored,
//     so per-capture correlation sequence/time continuity
//     is preserved record by record. No RLE/heartbeat: every
//     capture remains its own record.
//   - metadata capture_correlation_id omits when it equals
//     the record correlation_id (missing = record's);
//     event_time_first omits when it equals the event time
//     (missing = event time). meta_agg capture id likewise.
//     Metadata sequence ranges (metadata_seq_from/to and
//     per-event sequences) are stored whenever nonzero, so
//     delta continuity is unchanged.
//
// Old segments remain readable as-is: legacy zero rows are
// ordinary stored rows, and every derivation above only
// fills fields that are missing. Aggregate rewrite reads
// either shape (Go unmarshal expands derivations) and
// writes sparse; purge/download semantics are unchanged
// apart from the smaller JSON shape.

const retainedRosterEveryTicks = 900

// parseCorrelationID splits a correlation ID into boot epoch
// and sequence. ok=false for legacy/non-conforming IDs.
func parseCorrelationID(id string) (time.Time, uint64, bool) {
	// <26-char boot stamp>-<8 hex>-<12-digit sequence> (48 chars)
	if len(id) != 48 || id[26] != '-' || id[35] != '-' {
		return time.Time{}, 0, false
	}
	stamp := id[:26]
	if stamp[15] != '.' || stamp[25] != 'Z' {
		return time.Time{}, 0, false
	}
	base, err := time.ParseInLocation("20060102T150405",
		stamp[:15], time.UTC)
	if err != nil {
		return time.Time{}, 0, false
	}
	nanos, err := strconv.Atoi(stamp[16:25])
	if err != nil {
		return time.Time{}, 0, false
	}
	seq, err := strconv.ParseUint(id[36:], 10, 64)
	if err != nil {
		return time.Time{}, 0, false
	}
	boot := base.Add(time.Duration(nanos) * time.Nanosecond)
	if bootEpochStamp(boot) != stamp {
		return time.Time{}, 0, false
	}
	return boot, seq, true
}

// diskRosterOf is the ordered named-disk roster for a
// snapshot (live snapshot disks remain the full roster;
// only retained/history records are sparse).
func diskRosterOf(disks []DiskRate) []string {
	if len(disks) == 0 {
		return nil
	}
	roster := make([]string, 0, len(disks))
	for _, d := range disks {
		roster = append(roster, d.Device)
	}
	return roster
}

func sameRoster(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func diskRateActive(d DiskRate) bool {
	if d.ReadMBs != 0 || d.WriteMBs != 0 || d.ReadIOPS != 0 ||
		d.WriteIOPS != 0 || d.UtilPct != 0 {
		return true
	}
	for _, m := range d.Members {
		if diskRateActive(m) {
			return true
		}
	}
	return false
}

func sparseDiskRates(disks []DiskRate) []DiskRate {
	var out []DiskRate
	for _, d := range disks {
		if !diskRateActive(d) {
			continue
		}
		if len(d.Members) > 0 {
			d.Members = sparseDiskRates(d.Members)
		}
		out = append(out, d)
	}
	return out
}

func procRateActive(p ProcRate) bool {
	return p.ReadMBs != 0 || p.WriteMBs != 0 ||
		p.BlockReadMBs != 0 || p.BlockWriteMBs != 0
}

// compactSparseRetainedRecord drops zero-activity rows.
// It never mutates shared snapshot slices: filtered tables
// are fresh slices.
func compactSparseRetainedRecord(rec retainedRecord) retainedRecord {
	rec.Disks = sparseDiskRates(rec.Disks)
	var procs []ProcRate
	for _, p := range rec.Processes {
		if procRateActive(p) {
			procs = append(procs, p)
		}
	}
	rec.Processes = procs
	filterRows := func(rows []*JoinedRow) []*JoinedRow {
		var out []*JoinedRow
		for _, r := range rows {
			if r != nil && (r.Reads != 0 || r.Writes != 0) {
				out = append(out, r)
			}
		}
		return out
	}
	rec.Reads = filterRows(rec.Reads)
	rec.Writes = filterRows(rec.Writes)
	var metadata []MetadataEvent
	for _, m := range rec.Metadata {
		if m.Count != 0 {
			metadata = append(metadata, m)
		}
	}
	rec.Metadata = metadata
	var overflow []OverflowAgg
	for _, o := range rec.Overflow {
		if o.Reads != 0 || o.Writes != 0 || o.Opens != 0 ||
			o.Events != 0 || o.Distinct != 0 {
			overflow = append(overflow, o)
		}
	}
	rec.Overflow = overflow
	var fileAgg []retainedFileAgg
	for _, a := range rec.FileAgg {
		if a.Files != 0 || a.Events != 0 {
			fileAgg = append(fileAgg, a)
		}
	}
	rec.FileAgg = fileAgg
	var smbAgg retainedSMBAggs
	for _, a := range rec.SMBAgg {
		if a.Count != 0 {
			smbAgg = append(smbAgg, a)
		}
	}
	rec.SMBAgg = smbAgg
	var metaAgg []retainedMetaAgg
	for _, a := range rec.MetaAgg {
		if a.Count != 0 {
			metaAgg = append(metaAgg, a)
		}
	}
	rec.MetaAgg = metaAgg
	return rec
}

// retainedRecordJSON is the stored shape: pointer instants
// so derivable window/boot fields can omit entirely
// (omitempty never omits a zero time.Time).
type retainedRecordJSON struct {
	Version            int               `json:"v"`
	AggregateOnly      bool              `json:"aggregate_only,omitempty"`
	Time               time.Time         `json:"time"`
	WindowSec          float64           `json:"window_sec"`
	WindowStart        *time.Time        `json:"window_start,omitempty"`
	WindowEnd          *time.Time        `json:"window_end,omitempty"`
	BootEpoch          *time.Time        `json:"boot_epoch,omitempty"`
	Sequence           uint64            `json:"sequence,omitempty"`
	CorrelationID      string            `json:"correlation_id,omitempty"`
	DiskRoster         []string          `json:"disk_roster,omitempty"`
	Disks              []DiskRate        `json:"disks,omitempty"`
	Reads              []*JoinedRow      `json:"reads,omitempty"`
	Writes             []*JoinedRow      `json:"writes,omitempty"`
	Processes          []ProcRate        `json:"processes,omitempty"`
	SMBOpen            []SMBOpenFile     `json:"smb_open,omitempty"`
	Metadata           []MetadataEvent   `json:"metadata,omitempty"`
	Mover              *MoverState       `json:"mover,omitempty"`
	Noise              int               `json:"system_noise,omitempty"`
	Overflows          int               `json:"overflows,omitempty"`
	ReadsTruncated     int               `json:"reads_truncated,omitempty"`
	WritesTruncated    int               `json:"writes_truncated,omitempty"`
	ProcessesTruncated int               `json:"processes_truncated,omitempty"`
	SMBTruncated       int               `json:"smb_truncated,omitempty"`
	MetadataTruncated  int               `json:"metadata_truncated,omitempty"`
	MetadataSeqFrom    uint64            `json:"metadata_seq_from,omitempty"`
	MetadataSeqTo      uint64            `json:"metadata_seq_to,omitempty"`
	SampledDropped     int               `json:"sampled_dropped,omitempty"`
	Overflow           []OverflowAgg     `json:"overflow,omitempty"`
	FileAgg            []retainedFileAgg `json:"file_agg,omitempty"`
	SMBAgg             retainedSMBAggs   `json:"smb_agg,omitempty"`
	MetaAgg            []retainedMetaAgg `json:"meta_agg,omitempty"`
}

func timePtr(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// MarshalJSON writes the sparse shape: derivable header and
// metadata fields omit; everything else follows the struct
// tags (zero fields omit, empty tables omit).
func (rec retainedRecord) MarshalJSON() ([]byte, error) {
	out := retainedRecordJSON{
		Version: rec.Version, AggregateOnly: rec.AggregateOnly,
		Time: rec.Time, WindowSec: rec.WindowSec,
		WindowStart:   timePtr(rec.WindowStart),
		WindowEnd:     timePtr(rec.WindowEnd),
		BootEpoch:     timePtr(rec.BootEpoch),
		Sequence:      rec.Sequence,
		CorrelationID: rec.CorrelationID,
		DiskRoster:    rec.DiskRoster,
		Disks:         rec.Disks, Reads: rec.Reads,
		Writes: rec.Writes, Processes: rec.Processes,
		SMBOpen: rec.SMBOpen, Mover: rec.Mover,
		Noise: rec.Noise, Overflows: rec.Overflows,
		ReadsTruncated:     rec.ReadsTruncated,
		WritesTruncated:    rec.WritesTruncated,
		ProcessesTruncated: rec.ProcessesTruncated,
		SMBTruncated:       rec.SMBTruncated,
		MetadataTruncated:  rec.MetadataTruncated,
		MetadataSeqFrom:    rec.MetadataSeqFrom,
		MetadataSeqTo:      rec.MetadataSeqTo,
		SampledDropped:     rec.SampledDropped,
		Overflow:           rec.Overflow,
		FileAgg:            rec.FileAgg, SMBAgg: rec.SMBAgg,
	}
	start, end := windowBounds(rec.Time, rec.WindowSec)
	if rec.WindowStart.Equal(start) && rec.WindowEnd.Equal(end) {
		out.WindowStart, out.WindowEnd = nil, nil
	}
	if boot, seq, ok := parseCorrelationID(rec.CorrelationID); ok &&
		boot.Equal(rec.BootEpoch) && seq == rec.Sequence {
		out.BootEpoch, out.Sequence = nil, 0
	}
	if len(rec.Metadata) > 0 {
		metadata := append([]MetadataEvent(nil), rec.Metadata...)
		for i := range metadata {
			if metadata[i].CaptureCorrelationID != "" &&
				metadata[i].CaptureCorrelationID ==
					rec.CorrelationID {
				metadata[i].CaptureCorrelationID = ""
			}
			if !metadata[i].EventTimeFirst.IsZero() &&
				metadata[i].EventTimeFirst.Equal(metadata[i].Time) {
				metadata[i].EventTimeFirst = time.Time{}
			}
		}
		out.Metadata = metadata
	}
	if len(rec.MetaAgg) > 0 {
		metaAgg := append([]retainedMetaAgg(nil), rec.MetaAgg...)
		for i := range metaAgg {
			if metaAgg[i].CaptureCorrelationID != "" &&
				metaAgg[i].CaptureCorrelationID ==
					rec.CorrelationID {
				metaAgg[i].CaptureCorrelationID = ""
			}
		}
		out.MetaAgg = metaAgg
	}
	return json.Marshal(out)
}

// UnmarshalJSON reads legacy and sparse shapes alike and
// expands derivations, so Go consumers (aggregate rewrite,
// stored-detail scan) see the full record either way.
func (rec *retainedRecord) UnmarshalJSON(data []byte) error {
	var in retainedRecordJSON
	if err := json.Unmarshal(data, &in); err != nil {
		return err
	}
	*rec = retainedRecord{
		Version: in.Version, AggregateOnly: in.AggregateOnly,
		Time: in.Time, WindowSec: in.WindowSec,
		Sequence: in.Sequence, CorrelationID: in.CorrelationID,
		DiskRoster: in.DiskRoster,
		Disks:      in.Disks, Reads: in.Reads, Writes: in.Writes,
		Processes: in.Processes, SMBOpen: in.SMBOpen,
		Metadata: in.Metadata, Mover: in.Mover,
		Noise: in.Noise, Overflows: in.Overflows,
		ReadsTruncated:     in.ReadsTruncated,
		WritesTruncated:    in.WritesTruncated,
		ProcessesTruncated: in.ProcessesTruncated,
		SMBTruncated:       in.SMBTruncated,
		MetadataTruncated:  in.MetadataTruncated,
		MetadataSeqFrom:    in.MetadataSeqFrom,
		MetadataSeqTo:      in.MetadataSeqTo,
		SampledDropped:     in.SampledDropped,
		Overflow:           in.Overflow,
		FileAgg:            in.FileAgg, SMBAgg: in.SMBAgg,
		MetaAgg: in.MetaAgg,
	}
	if in.WindowStart != nil {
		rec.WindowStart = *in.WindowStart
	}
	if in.WindowEnd != nil {
		rec.WindowEnd = *in.WindowEnd
	}
	if in.BootEpoch != nil {
		rec.BootEpoch = *in.BootEpoch
	}
	if rec.BootEpoch.IsZero() || rec.Sequence == 0 {
		if boot, seq, ok := parseCorrelationID(
			rec.CorrelationID); ok {
			if rec.BootEpoch.IsZero() {
				rec.BootEpoch = boot
			}
			if rec.Sequence == 0 {
				rec.Sequence = seq
			}
		}
	}
	normalizeRetainedRecordTimes(rec)
	for i := range rec.Metadata {
		if rec.Metadata[i].EventTimeFirst.IsZero() {
			rec.Metadata[i].EventTimeFirst = rec.Metadata[i].Time
		}
	}
	return nil
}

// injectDiskRoster returns line with disk_roster set, for
// the first record written to a new segment. Lines that
// already carry a roster, or cannot be parsed, pass through
// unchanged (fail-soft: roster refreshes periodically).
func injectDiskRoster(line []byte, roster []string) []byte {
	if len(roster) == 0 ||
		strings.Contains(string(line), `"disk_roster"`) {
		return line
	}
	var rec retainedRecord
	if err := json.Unmarshal(line, &rec); err != nil {
		return line
	}
	rec.DiskRoster = roster
	out, err := json.Marshal(rec)
	if err != nil {
		return line
	}
	return append(out, '\n')
}

// expandSparseIndexRecord applies sparse-record
// reconstruction to one parsed segment record before the
// index builder derives rows: metadata capture/first-time
// defaults, and zero disk rows synthesized for roster disks
// absent from the sparse disks array (roster order, so
// disks table counts/order/suggest match legacy zero-filled
// records). Roster state is per segment, updated only by
// disk_roster fields; legacy records without one keep their
// stored rows exactly.
func expandSparseIndexRecord(rec *phpVal, roster *[]string) {
	if v := rec.get("disk_roster"); v != nil &&
		v.kind == phpList {
		var names []string
		for _, el := range v.list {
			if el != nil && el.kind == phpString &&
				el.s != "" {
				names = append(names, el.s)
			}
		}
		if len(names) > 0 {
			*roster = names
		}
	}
	correlation := rec.get("correlation_id")
	for _, key := range []string{"metadata", "meta_agg"} {
		for _, raw := range phpListValues(rec.get(key)) {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			// phpRowFromValue copies the pair slice; write
			// back through the original object when it is
			// one, so derived rows see the expansion.
			target := raw
			if raw.kind != phpObject {
				continue
			}
			_ = row
			if target.get("capture_correlation_id") == nil &&
				correlation != nil &&
				correlation.kind == phpString {
				target.set("capture_correlation_id",
					phpStringVal(correlation.s))
			}
			if key == "metadata" &&
				target.get("event_time_first") == nil {
				if t := target.get("time"); t != nil &&
					t.kind == phpString {
					target.set("event_time_first",
						phpStringVal(t.s))
				}
			}
		}
	}
	if len(*roster) == 0 {
		return
	}
	existing := make(map[string]*phpVal)
	var extra []*phpVal
	inRoster := make(map[string]bool, len(*roster))
	for _, name := range *roster {
		inRoster[name] = true
	}
	for _, raw := range phpListValues(rec.get("disks")) {
		row, ok := phpRowFromValue(raw)
		if !ok {
			extra = append(extra, raw)
			continue
		}
		device := phpStr(row, "device")
		if device != "" && inRoster[device] {
			if _, dup := existing[device]; !dup {
				existing[device] = raw
				continue
			}
		}
		extra = append(extra, raw)
	}
	disks := &phpVal{kind: phpList}
	for _, name := range *roster {
		if raw, ok := existing[name]; ok {
			disks.list = append(disks.list, raw)
		} else {
			zero := phpObjectVal()
			zero.set("device", phpStringVal(name))
			disks.list = append(disks.list, zero)
		}
	}
	disks.list = append(disks.list, extra...)
	rec.set("disks", disks)
}

// MarshalJSON omits a zero EventTimeFirst (missing means
// "same as time" for sparse records; live snapshot events
// with no coalescing likewise omit it).
func (e MetadataEvent) MarshalJSON() ([]byte, error) {
	type metadataEventAlias MetadataEvent
	out := struct {
		metadataEventAlias
		EventTimeFirst *time.Time `json:"event_time_first,omitempty"`
	}{metadataEventAlias: metadataEventAlias(e)}
	if !e.EventTimeFirst.IsZero() {
		first := e.EventTimeFirst
		out.EventTimeFirst = &first
	}
	return json.Marshal(out)
}
