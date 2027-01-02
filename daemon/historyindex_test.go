package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"
)

// --- sidecar decode helpers (mirror the PHP reader contract) ---

type idxMissingT struct{}

var idxMissing = idxMissingT{}

type idxColJSON struct {
	T    string   `json:"t"`
	Dict []string `json:"d"`
	V    string   `json:"v"`
}

type idxTableJSON struct {
	N      int                   `json:"n"`
	Same   string                `json:"same"`
	Rec    string                `json:"rec"`
	Row    string                `json:"row"`
	Fields []string              `json:"fields"`
	Cols   map[string]idxColJSON `json:"cols"`
}

type idxDictJSON struct {
	Dict []string `json:"d"`
	V    string   `json:"v"`
}

type idxRecordsJSON struct {
	N           int         `json:"n"`
	Offset      string      `json:"offset"`
	Len         string      `json:"len"`
	TimeSec     string      `json:"time_sec"`
	TimeNanos   string      `json:"time_nanos"`
	WindowSec   string      `json:"window_sec"`
	Sequence    string      `json:"sequence"`
	Aggregate   string      `json:"aggregate"`
	Correlation idxDictJSON `json:"correlation"`
	Boot        idxDictJSON `json:"boot"`
	WindowStart idxDictJSON `json:"window_start"`
	WindowEnd   idxDictJSON `json:"window_end"`
}

type idxTokenEntriesJSON struct {
	N     int    `json:"n"`
	Token string `json:"token"`
	Field string `json:"field"`
	Value string `json:"value"`
	Kind  string `json:"kind"`
	Count string `json:"count"`
	Last  string `json:"last"`
}

// idxTokenJSON is the v2 token chunk wire shape: newline-
// joined dictionaries and packed base64 entry columns.
type idxTokenJSON struct {
	V         int                 `json:"v"`
	Fields    []string            `json:"fields"`
	Tokens    string              `json:"tokens"`
	Values    string              `json:"values"`
	Entries   idxTokenEntriesJSON `json:"entries"`
	Truncated bool                `json:"truncated"`
	Same      string              `json:"-"`
}

func (c idxTokenJSON) tokenList() []string {
	return splitTokenDictionary(c.Tokens)
}

func (c idxTokenJSON) valueList() []string {
	return splitTokenDictionary(c.Values)
}

type idxPayloadJSON struct {
	Records idxRecordsJSON `json:"records"`
	Sets    struct {
		Native    map[string]idxTableJSON `json:"native"`
		Aggregate map[string]idxTableJSON `json:"aggregate"`
	} `json:"sets"`
	Native          map[string]idxTableJSON `json:"-"`
	Aggregate       map[string]idxTableJSON `json:"-"`
	TokensNative    map[string]idxTokenJSON `json:"-"`
	TokensAggregate map[string]idxTokenJSON `json:"-"`
}

func decodeIdxColumn(t *testing.T, col idxColJSON, n int) []any {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(col.V)
	if err != nil {
		t.Fatalf("column %s base64: %v", col.T, err)
	}
	out := make([]any, n)
	switch col.T {
	case "i", "i8", "i16", "i32":
		width := 8
		switch col.T {
		case "i8":
			width = 1
		case "i16":
			width = 2
		case "i32":
			width = 4
		}
		if len(raw) != width*n {
			t.Fatalf("%s column bytes %d for %d rows", col.T, len(raw), n)
		}
		missing := int64(-1) << (8*width - 1)
		if width == 8 {
			missing = math.MinInt64
		}
		for i := range out {
			var u uint64
			for b := 0; b < width; b++ {
				u |= uint64(raw[width*i+b]) << (8 * b)
			}
			v := int64(u)
			if width < 8 && v >= int64(1)<<(8*width-1) {
				v -= int64(1) << (8 * width)
			}
			switch v {
			case missing:
				out[i] = idxMissing
			case missing + 1:
				out[i] = nil
			default:
				out[i] = v
			}
		}
	case "f":
		if len(raw) != 8*n {
			t.Fatalf("f column bytes %d for %d rows", len(raw), n)
		}
		for i := range out {
			v := math.Float64frombits(
				binary.LittleEndian.Uint64(raw[8*i:]))
			switch {
			case math.IsInf(v, 1):
				out[i] = idxMissing
			case math.IsInf(v, -1):
				out[i] = nil
			default:
				out[i] = v
			}
		}
	case "b":
		if len(raw) != n {
			t.Fatalf("b column bytes %d for %d rows", len(raw), n)
		}
		for i := range out {
			switch raw[i] {
			case 0:
				out[i] = false
			case 1:
				out[i] = true
			case 2:
				out[i] = idxMissing
			case 3:
				out[i] = nil
			default:
				t.Fatalf("bool byte %d", raw[i])
			}
		}
	case "s", "j":
		if !sort.IsSorted(sort.StringSlice(col.Dict)) {
			t.Fatalf("%s dictionary not sorted: %v", col.T, col.Dict)
		}
		if n > 0 && len(raw)%n != 0 {
			t.Fatalf("dict column bytes %d for %d rows", len(raw), n)
		}
		width := 4
		if n > 0 {
			width = len(raw) / n
		}
		sentinel := uint32(1)<<(8*width) - 1
		for i := range out {
			var id uint32
			for b := 0; b < width; b++ {
				id |= uint32(raw[width*i+b]) << (8 * b)
			}
			switch id {
			case sentinel:
				out[i] = idxMissing
			case sentinel - 1:
				out[i] = nil
			default:
				if int(id) >= len(col.Dict) {
					t.Fatalf("dict id %d out of range", id)
				}
				if col.T == "s" {
					out[i] = col.Dict[id]
				} else {
					out[i] = json.RawMessage(col.Dict[id])
				}
			}
		}
	default:
		t.Fatalf("unknown column type %q", col.T)
	}
	return out
}

func decodePackedU32(t *testing.T, packed string, n int) []any {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(packed)
	if err != nil || (n > 0 && len(raw)%n != 0) {
		t.Fatalf("packed narrow bytes %d err %v for %d", len(raw), err, n)
	}
	width := 4
	if n > 0 {
		width = len(raw) / n
	}
	out := make([]any, n)
	for i := range out {
		var v uint32
		for b := 0; b < width; b++ {
			v |= uint32(raw[width*i+b]) << (8 * b)
		}
		out[i] = int64(v)
	}
	return out
}

func decodeIdxTable(t *testing.T, table idxTableJSON) []map[string]any {
	t.Helper()
	if len(table.Fields) != len(table.Cols) {
		t.Fatalf("fields/cols misaligned: %v vs %d cols",
			table.Fields, len(table.Cols))
	}
	rows := make([]map[string]any, table.N)
	for i := range rows {
		rows[i] = make(map[string]any)
	}
	for _, field := range table.Fields {
		vals := decodeIdxColumn(t, table.Cols[field], table.N)
		for i, v := range vals {
			rows[i][field] = v
		}
	}
	if table.Rec != "" || table.N == 0 {
		vals := decodePackedU32(t, table.Rec, table.N)
		for i, v := range vals {
			rows[i]["__rec"] = v
		}
		vals = decodePackedU32(t, table.Row, table.N)
		for i, v := range vals {
			rows[i]["__row"] = v
		}
	}
	return rows
}

func decodeIdxRecords(t *testing.T, rec idxRecordsJSON) []map[string]any {
	t.Helper()
	rows := make([]map[string]any, rec.N)
	for i := range rows {
		rows[i] = make(map[string]any)
	}
	packed := func(name, s string, size int,
		conv func([]byte) any) {
		raw, err := base64.StdEncoding.DecodeString(s)
		if err != nil || len(raw) != size*rec.N {
			t.Fatalf("records %s bytes %d err %v", name, len(raw), err)
		}
		for i := range rows {
			rows[i][name] = conv(raw[size*i : size*(i+1)])
		}
	}
	u32 := func(b []byte) any {
		return int64(binary.LittleEndian.Uint32(b))
	}
	packed("offset", rec.Offset, 4, u32)
	packed("length", rec.Len, 4, u32)
	packed("time_sec", rec.TimeSec, 4, func(b []byte) any {
		return int64(int32(binary.LittleEndian.Uint32(b)))
	})
	packed("time_nanos", rec.TimeNanos, 4, u32)
	packed("window_sec", rec.WindowSec, 8, func(b []byte) any {
		v := math.Float64frombits(binary.LittleEndian.Uint64(b))
		if math.IsNaN(v) {
			return idxMissing
		}
		return v
	})
	packed("sequence", rec.Sequence, 8, func(b []byte) any {
		v := binary.LittleEndian.Uint64(b)
		if v == ^uint64(0) {
			return idxMissing
		}
		return int64(v)
	})
	packed("aggregate_only", rec.Aggregate, 1, func(b []byte) any {
		return b[0] == 1
	})
	for name, dc := range map[string]idxDictJSON{
		"correlation_id": rec.Correlation,
		"boot_epoch":     rec.Boot,
		"window_start":   rec.WindowStart,
		"window_end":     rec.WindowEnd,
	} {
		vals := decodeIdxColumn(t,
			idxColJSON{T: "s", Dict: dc.Dict, V: dc.V}, rec.N)
		for i, v := range vals {
			rows[i][name] = v
		}
	}
	return rows
}

func readSidecar(t *testing.T, dir, segment string) (
	historyIndexHeader, idxPayloadJSON) {
	t.Helper()
	data, err := os.ReadFile(historyIndexPath(dir, segment))
	if err != nil {
		t.Fatal(err)
	}
	nl := bytes.IndexByte(data, '\n')
	if nl < 0 {
		t.Fatal("sidecar has no header line")
	}
	var header historyIndexHeader
	if err := json.Unmarshal(data[:nl], &header); err != nil {
		t.Fatal(err)
	}
	payload := data[nl+1:]
	if header.PayloadBytes != int64(len(payload)) {
		t.Fatalf("payload_bytes %d != %d",
			header.PayloadBytes, len(payload))
	}
	if header.Encoding != "gzip-chunks" {
		t.Fatalf("encoding = %q", header.Encoding)
	}
	if header.Version != 2 || len(header.Chunks) != 29 {
		t.Fatalf("version/chunks = %d/%d, want 2/29",
			header.Version, len(header.Chunks))
	}
	chunkRaw := map[string]json.RawMessage{}
	for key, chunk := range header.Chunks {
		if chunk.Same != "" {
			continue
		}
		raw := payload[chunk.Offset : chunk.Offset+chunk.Length]
		if fmt.Sprintf("%08x", crc32b(raw)) != chunk.CRC32B {
			t.Fatalf("chunk %s crc32b mismatch", key)
		}
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		plain, err := io.ReadAll(gz)
		if err != nil {
			t.Fatal(err)
		}
		chunkRaw[key] = plain
	}
	var decoded idxPayloadJSON
	if err := json.Unmarshal(chunkRaw["records"],
		&decoded.Records); err != nil {
		t.Fatal(err)
	}
	decoded.Native = map[string]idxTableJSON{}
	decoded.Aggregate = map[string]idxTableJSON{}
	decoded.TokensNative = map[string]idxTokenJSON{}
	decoded.TokensAggregate = map[string]idxTokenJSON{}
	for _, table := range historyIndexTables {
		var tbl idxTableJSON
		if err := json.Unmarshal(chunkRaw["native."+table],
			&tbl); err != nil {
			t.Fatal(err)
		}
		decoded.Native[table] = tbl
		if chunk := header.Chunks["aggregate."+table]; chunk.Same != "" {
			decoded.Aggregate[table] = idxTableJSON{Same: "native"}
			continue
		}
		var atbl idxTableJSON
		if err := json.Unmarshal(
			chunkRaw["aggregate."+table], &atbl); err != nil {
			t.Fatal(err)
		}
		decoded.Aggregate[table] = atbl
	}
	for _, table := range historyIndexTables {
		var tok idxTokenJSON
		if err := json.Unmarshal(
			chunkRaw["tokens.native."+table], &tok); err != nil {
			t.Fatal(err)
		}
		decoded.TokensNative[table] = tok
		chunk := header.Chunks["tokens.aggregate."+table]
		if chunk.Same != "" {
			if chunk.Same != "tokens.native."+table {
				t.Fatalf("token alias %s -> %q",
					table, chunk.Same)
			}
			resolved := tok
			resolved.Same = chunk.Same
			decoded.TokensAggregate[table] = resolved
			continue
		}
		var atok idxTokenJSON
		if err := json.Unmarshal(
			chunkRaw["tokens.aggregate."+table],
			&atok); err != nil {
			t.Fatal(err)
		}
		decoded.TokensAggregate[table] = atok
	}
	return header, decoded
}

// idxRecord builds one retained record line. The pad field is
// record-level (never indexed) and keeps small projection
// fixtures under the 50% sidecar bound.
func idxRecord(extra string) string {
	return `{"v":1,"time":"2026-12-23T12:00:00.500Z",` +
		`"window_sec":2,"sequence":7,` +
		`"correlation_id":"abc-123",` +
		`"boot_epoch":"2026-12-20T00:00:00Z",` +
		`"window_start":"2026-12-23T11:59:58.500Z",` +
		`"window_end":"2026-12-23T12:00:00.500Z",` + extra +
		`"pad":"` + strings.Repeat("x", 30000) + `"}`
}

func writeIdxSegment(t *testing.T, dir, name string,
	lines []string) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	content := strings.Join(lines, "\n") + "\n"
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	mtime := time.Date(2026, 12, 23, 12, 30, 0, 0, time.UTC)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	return path
}

func buildIdx(t *testing.T, dir, name string,
	lines []string) (historyIndexHeader, idxPayloadJSON) {
	t.Helper()
	writeIdxSegment(t, dir, name, lines)
	result, err := buildHistoryIndex(dir, name)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Built {
		t.Fatalf("sidecar not built: %+v", result)
	}
	info, err := os.Stat(historyIndexPath(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("sidecar mode %v, want 0600", info.Mode().Perm())
	}
	segInfo, _ := os.Stat(filepath.Join(dir, name))
	if err := validateHistoryIndex(dir, name, segInfo.Size(),
		segInfo.ModTime().Unix()); err != nil {
		t.Fatalf("validate: %v", err)
	}
	return readSidecar(t, dir, name)
}

func TestCRC32BVector(t *testing.T) {
	// PHP hash('crc32b', '123456789') === 'cbf43926'.
	if got := fmt.Sprintf("%08x", crc32b([]byte("123456789"))); got != "cbf43926" {
		t.Fatalf("crc32b = %s, want cbf43926", got)
	}
}

func TestHistoryIndexRoundTripFullRecord(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.001.jsonl"
	rec := idxRecord(
		`"disks":[{"device":"disk1","read_mbs":1.5,"write_mbs":2,"read_iops":10,"util_pct":25}],` +
			`"reads":[{"rel":"media/secret.mkv","share":"media","disks":["disk1"],"sources":["SMB 192.0.2.9 (alex)"],"reads":10,"opens":2,"last_seen":"2026-12-23T12:00:00Z","custom_str":"hi","custom_int":42,"custom_float":1.25,"custom_bool":true,"custom_null":null,"custom_obj":{"b":1,"a":[1,2.5,"x"]},"custom_big":99999999999999999999}],` +
			`"writes":[{"rel":"media/new.mkv","share":"media","disks":["cache"],"sources":["smbd"],"writes":4}],` +
			`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5,"write_mbs":0.5}],` +
			`"smb_open":[{"client":"192.0.2.9","user":"alex","share":"media","rel":"secret.mkv","access":"R","pid":42}],` +
			`"metadata":[{"time":"2026-12-23T11:59:59Z","event_time_first":"2026-12-23T11:59:58Z","type":"rename","old":"media/a.mkv","new":"media/b.mkv","disk":"disk1","share":"media","source":"shfs (share)","pid":9,"count":2,"event_sequence":100,"event_sequence_last":101,"capture_correlation_id":"abc-123"}],` +
			`"overflow":[{"disk":"disk1","process":"smbd[42]","pid":42,"dir":"media/sub","reads":3,"writes":1,"opens":1,"events":5,"distinct_refused":7,"distinct_lower_bound":true}],`)
	header, payload := buildIdx(t, dir, name, []string{rec, rec})

	if header.Magic != "IOLENSIDX" || header.Version != 2 ||
		header.Segment != name || header.RecordCount != 2 ||
		header.SegmentMtime !=
			time.Date(2026, 12, 23, 12, 30, 0, 0, time.UTC).Unix() {
		t.Fatalf("header wrong: %+v", header)
	}
	if payload.Records.N != 2 {
		t.Fatalf("payload wrong: records=%d", payload.Records.N)
	}
	records := decodeIdxRecords(t, payload.Records)
	wantSec := time.Date(2026, 12, 23, 12, 0, 0, 0,
		time.UTC).Unix()
	if records[0]["offset"] != int64(0) ||
		records[0]["length"] != int64(len(rec)+1) ||
		records[1]["offset"] != int64(len(rec)+1) ||
		records[0]["time_sec"] != wantSec ||
		records[0]["time_nanos"] != int64(500000000) ||
		records[0]["window_sec"] != 2.0 ||
		records[0]["sequence"] != int64(7) ||
		records[0]["aggregate_only"] != false ||
		records[0]["correlation_id"] != "abc-123" ||
		records[0]["boot_epoch"] != "2026-12-20T00:00:00Z" ||
		records[0]["window_start"] != "2026-12-23T11:59:58.500Z" ||
		records[0]["window_end"] != "2026-12-23T12:00:00.500Z" {
		t.Fatalf("record directory wrong: %v", records[0])
	}

	reads := decodeIdxTable(t, payload.Native["reads"])
	if len(reads) != 2 || reads[0]["__rec"] != int64(0) ||
		reads[1]["__rec"] != int64(1) ||
		reads[0]["__row"] != int64(0) {
		t.Fatalf("native reads locators wrong: %v", reads)
	}
	r := reads[0]
	if r["rel"] != "media/secret.mkv" || r["share"] != "media" ||
		r["direction"] != "read" || r["dir"] != false ||
		r["detail"] != "full" || r["aggregate"] != false ||
		r["reads"] != int64(10) || r["events"] != int64(10) ||
		r["files"] != int64(1) || r["opens"] != int64(2) ||
		r["custom_str"] != "hi" || r["custom_int"] != int64(42) ||
		r["custom_float"] != 1.25 || r["custom_bool"] != true ||
		r["custom_null"] != nil {
		t.Fatalf("native read row wrong: %v", r)
	}
	if got := string(r["custom_obj"].(json.RawMessage)); got != `{"b":1,"a":[1,2.5,"x"]}` {
		t.Fatalf("custom_obj = %s", got)
	}
	if got := string(r["custom_big"].(json.RawMessage)); got != "99999999999999999999" {
		t.Fatalf("custom_big = %s", got)
	}
	if got := string(r["disks"].(json.RawMessage)); got != `["disk1"]` {
		t.Fatalf("disks = %s", got)
	}
	if got := string(r["sources"].(json.RawMessage)); got != `["SMB 192.0.2.9 (alex)"]` {
		t.Fatalf("sources = %s", got)
	}

	aggReads := decodeIdxTable(t, payload.Aggregate["reads"])
	ar := aggReads[0]
	if ar["rel"] != "[REDACTED]" || ar["share"] != "media" ||
		ar["detail"] != "aggregate" || ar["aggregate"] != true ||
		ar["files"] != int64(1) || ar["events"] != int64(10) ||
		ar["reads"] != int64(10) || ar["writes"] != int64(0) {
		t.Fatalf("aggregate read row wrong: %v", ar)
	}
	if _, ok := ar["custom_str"]; ok {
		t.Fatalf("aggregate row leaked unknown field: %v", ar)
	}

	meta := decodeIdxTable(t, payload.Native["metadata"])[0]
	if meta["old"] != "media/a.mkv" || meta["new"] != "media/b.mkv" ||
		meta["type"] != "rename" || meta["count"] != int64(2) ||
		meta["pid"] != int64(9) || meta["dir"] != false {
		t.Fatalf("native metadata wrong: %v", meta)
	}
	aggMeta := decodeIdxTable(t, payload.Aggregate["metadata"])[0]
	if aggMeta["old"] != "[REDACTED]" ||
		aggMeta["new"] != "[REDACTED]" ||
		aggMeta["count"] != int64(2) ||
		aggMeta["event_time_first"] != "2026-12-23T11:59:58Z" ||
		aggMeta["event_time_last"] != "2026-12-23T11:59:59Z" ||
		aggMeta["event_sequence"] != int64(100) ||
		aggMeta["event_sequence_last"] != int64(101) ||
		aggMeta["capture_correlation_id"] != "abc-123" {
		t.Fatalf("aggregate metadata wrong: %v", aggMeta)
	}

	smb := decodeIdxTable(t, payload.Native["smb"])[0]
	if smb["rel"] != "secret.mkv" || smb["client"] != "192.0.2.9" ||
		smb["count"] != int64(1) || smb["deleted"] != false {
		t.Fatalf("native smb wrong: %v", smb)
	}
	aggSMB := decodeIdxTable(t, payload.Aggregate["smb"])[0]
	if aggSMB["rel"] != "[REDACTED]" ||
		aggSMB["client"] != "192.0.2.9" ||
		aggSMB["user"] != "alex" || aggSMB["count"] != int64(1) {
		t.Fatalf("aggregate smb wrong: %v", aggSMB)
	}

	proc := decodeIdxTable(t, payload.Native["processes"])[0]
	if proc["comm"] != "smbd" || proc["pid"] != int64(42) ||
		proc["count"] != int64(2) || proc["read_mbs"] != 1.5 ||
		proc["aggregate"] != false {
		t.Fatalf("native process wrong: %v", proc)
	}
	if _, ok := proc["disks"]; ok {
		t.Fatalf("process row kept disks: %v", proc)
	}
	aggProc := decodeIdxTable(t, payload.Aggregate["processes"])[0]
	if aggProc["aggregate"] != true || aggProc["count"] != int64(2) ||
		aggProc["read_mbs"] != 1.5 {
		t.Fatalf("aggregate process wrong: %v", aggProc)
	}

	ov := decodeIdxTable(t, payload.Native["overflow"])[0]
	if ov["dir"] != "media/sub" || ov["process"] != "smbd[42]" ||
		ov["distinct_refused"] != int64(7) ||
		ov["distinct_lower_bound"] != true {
		t.Fatalf("native overflow wrong: %v", ov)
	}
	aggOv := decodeIdxTable(t, payload.Aggregate["overflow"])[0]
	if aggOv["dir"] != "[REDACTED]" ||
		aggOv["process"] != "smbd (SMB client)" ||
		aggOv["events"] != int64(5) ||
		aggOv["distinct_lower_bound"] != true {
		t.Fatalf("aggregate overflow wrong: %v", aggOv)
	}

	// Disks carry no filename detail: aggregate is same-as-native.
	if payload.Aggregate["disks"].Same != "native" {
		t.Fatalf("aggregate disks not deduped: %+v",
			payload.Aggregate["disks"])
	}
	disk := decodeIdxTable(t, payload.Native["disks"])[0]
	if disk["device"] != "disk1" || disk["read_mbs"] != 1.5 ||
		disk["aggregate"] != false || disk["detail"] != "full" {
		t.Fatalf("disk row wrong: %v", disk)
	}
	// write_mbs was integer syntax in the segment: stays int.
	if disk["write_mbs"] != int64(2) {
		t.Fatalf("write_mbs type changed: %v (%T)",
			disk["write_mbs"], disk["write_mbs"])
	}
}

func TestHistoryIndexMissingVsNullAndSortedDict(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.002.jsonl"
	mk := func(rel, extra string) string {
		return idxRecord(`"reads":[{"rel":"` + rel +
			`","reads":1` + extra + `}],`)
	}
	lines := []string{
		mk("media/b.mkv", `,"extra":null`),
		mk("media/a.mkv", ``),
		mk("media/c.mkv", `,"extra":"x"`),
		mk("media/a.mkv", `,"extra":"x"`),
	}
	_, payload := buildIdx(t, dir, name, lines)
	reads := decodeIdxTable(t, payload.Native["reads"])
	if reads[0]["extra"] != nil ||
		reads[1]["extra"] != idxMissing ||
		reads[2]["extra"] != "x" {
		t.Fatalf("missing vs null wrong: %v %v %v",
			reads[0]["extra"], reads[1]["extra"], reads[2]["extra"])
	}
	// rel dictionary is sorted bytewise.
	table := payload.Native["reads"]
	for _, field := range table.Fields {
		if field == "rel" {
			want := []string{"[REDACTED]", "media/a.mkv",
				"media/b.mkv", "media/c.mkv"}
			// Native set has no redacted rel; aggregate does.
			_ = want
			if !reflect.DeepEqual(table.Cols[field].Dict,
				[]string{"media/a.mkv", "media/b.mkv",
					"media/c.mkv"}) {
				t.Fatalf("rel dict = %v", table.Cols[field].Dict)
			}
		}
	}
}

func TestHistoryIndexAggregateOnlyLegacySMBMap(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.003.jsonl"
	rec := idxRecord(
		`"aggregate_only":true,` +
			`"file_agg":[{"disk":"disk1","dir":"read","share":"media","source":"smbd","files":3,"events":9},{"disk":"cache","dir":"write","share":"media","source":"smbd","files":1,"events":2}],` +
			`"meta_agg":[{"disk":"disk1","type":"create","source":"shfs (share)","pid":9,"count":4,"event_time_first":"2026-12-23T11:59:58Z","event_time_last":"2026-12-23T11:59:59Z","event_sequence":50,"event_sequence_last":53}],` +
			`"smb_agg":{"R":2,"W":1},` +
			`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5,"aggregate":true}],` +
			`"overflow":[{"disk":"disk1","process":"rsync","pid":7,"reads":1,"writes":1,"opens":0,"events":2,"distinct_refused":3,"aggregate":true}],` +
			`"disks":[{"device":"disk1","read_mbs":1.5}],`)
	_, payload := buildIdx(t, dir, name, []string{rec, rec})

	reads := decodeIdxTable(t, payload.Native["reads"])
	if len(reads) != 2 || reads[0]["rel"] != "[REDACTED]" ||
		reads[0]["files"] != int64(3) ||
		reads[0]["events"] != int64(9) ||
		reads[0]["detail"] != "aggregate" {
		t.Fatalf("file_agg reads wrong: %v", reads)
	}
	smb := decodeIdxTable(t, payload.Native["smb"])
	// Legacy access-count map, insertion order R then W.
	if len(smb) != 4 || smb[0]["access"] != "R" ||
		smb[0]["count"] != int64(2) || smb[0]["client"] != "" ||
		smb[0]["rel"] != "[REDACTED]" ||
		smb[1]["access"] != "W" || smb[1]["count"] != int64(1) {
		t.Fatalf("legacy smb_agg wrong: %v", smb)
	}
	meta := decodeIdxTable(t, payload.Native["metadata"])[0]
	if meta["path"] != "[REDACTED]" || meta["type"] != "create" ||
		meta["count"] != int64(4) ||
		meta["event_sequence"] != int64(50) {
		t.Fatalf("meta_agg wrong: %v", meta)
	}
	// Aggregate-only segment: aggregate set equals native
	// except processes, where PHP's aggregate merge adds the
	// zero rate fields the stored row omitted.
	for _, table := range historyIndexTables {
		if table == "processes" {
			continue
		}
		if payload.Aggregate[table].Same != "native" {
			t.Errorf("aggregate %s not same-as-native: %+v",
				table, payload.Aggregate[table])
		}
	}
	aggProc := decodeIdxTable(t, payload.Aggregate["processes"])[0]
	if aggProc["write_mbs"] != 0.0 || aggProc["count"] != int64(2) {
		t.Fatalf("aggregate process wrong: %v", aggProc)
	}
	records := decodeIdxRecords(t, payload.Records)
	if records[0]["aggregate_only"] != true {
		t.Fatalf("aggregate_only flag wrong: %v", records[0])
	}
}

func TestHistoryIndexMixedAndLegacyShapes(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.004.jsonl"
	// Mixed: file_agg plus an aggregate joined row (skipped,
	// file_agg is authoritative) plus a full row.
	mixed := idxRecord(
		`"file_agg":[{"disk":"disk1","dir":"read","share":"media","source":"smbd","files":2,"events":5}],` +
			`"reads":[{"rel":"[REDACTED]","share":"media","disks":["disk1"],"sources":["smbd"],"reads":5,"files":2,"aggregate":true},` +
			`{"rel":"media/full.mkv","share":"media","disks":["disk1"],"sources":["smbd"],"reads":3}],`)
	// Legacy stored shapes.
	legacy := idxRecord(
		`"reads":[{"rel":"media/old.mkv","disk":"disk2","source":"smbd","dir":"read","reads":3,"last_seen":"0001-01-01T00:00:00Z","members":[1],"_hidden":1}],` +
			`"processes":[{"process":"ffmpeg","pid":"7"}],` +
			`"overflow":[{"comm":"rsync","disk":"disk1","events":"5"}],` +
			`"disks":[{"device":"disk1","logical":"disk1","pool":"cache","read_mbs":1.5}],` +
			`"metadata":[{"time":"2026-12-23T11:59:59Z","type":"delete","path":"backups/x","disk":"disk2","source":"shfs"}],`)
	_, payload := buildIdx(t, dir, name, []string{mixed, legacy})

	reads := decodeIdxTable(t, payload.Native["reads"])
	// Record 0: full row then file_agg row (aggregate joined
	// row skipped). Record 1: legacy row.
	if len(reads) != 3 {
		t.Fatalf("native reads = %d, want 3: %v", len(reads), reads)
	}
	if reads[0]["rel"] != "media/full.mkv" ||
		reads[0]["detail"] != "full" ||
		reads[1]["rel"] != "[REDACTED]" ||
		reads[1]["files"] != int64(2) ||
		reads[1]["events"] != int64(5) {
		t.Fatalf("mixed native reads wrong: %v", reads)
	}
	legacyRow := reads[2]
	if legacyRow["share"] != "media" || // derived from rel prefix
		legacyRow["direction"] != "read" ||
		legacyRow["dir"] != false ||
		legacyRow["events"] != int64(3) {
		t.Fatalf("legacy read row wrong: %v", legacyRow)
	}
	if got := string(legacyRow["disks"].(json.RawMessage)); got != `["disk2"]` {
		t.Fatalf("legacy disks = %s", got)
	}
	if got := string(legacyRow["sources"].(json.RawMessage)); got != `["smbd"]` {
		t.Fatalf("legacy sources = %s", got)
	}
	for _, gone := range []string{"last_seen", "members",
		"_hidden", "disk", "source"} {
		if v, ok := legacyRow[gone]; ok && v != idxMissing {
			t.Fatalf("legacy row kept %s=%v", gone, v)
		}
	}
	// Aggregate set: record 0 collapses full+file_agg into one
	// merged row (same disk/share/source): files 2+1, events 5+3.
	aggReads := decodeIdxTable(t, payload.Aggregate["reads"])
	if len(aggReads) != 2 || aggReads[0]["files"] != int64(3) ||
		aggReads[0]["events"] != int64(8) ||
		aggReads[0]["rel"] != "[REDACTED]" {
		t.Fatalf("mixed aggregate reads wrong: %v", aggReads)
	}

	proc := decodeIdxTable(t, payload.Native["processes"])[0]
	if proc["comm"] != "ffmpeg" || proc["pid"] != int64(7) ||
		proc["count"] != int64(1) {
		t.Fatalf("legacy process wrong: %v", proc)
	}
	ov := decodeIdxTable(t, payload.Native["overflow"])[0]
	if ov["process"] != "rsync" || ov["events"] != int64(5) ||
		ov["distinct_lower_bound"] != false {
		t.Fatalf("legacy overflow wrong: %v", ov)
	}
	disk := decodeIdxTable(t, payload.Native["disks"])[0]
	if disk["device"] != "disk1" {
		t.Fatalf("disk device lost: %v", disk)
	}
	if got := string(disk["disks"].(json.RawMessage)); got != `["disk1","cache"]` {
		t.Fatalf("disk disks = %s", got)
	}
	if _, ok := disk["logical"]; ok {
		if disk["logical"] != idxMissing {
			t.Fatalf("disk kept logical: %v", disk)
		}
	}
	meta := decodeIdxTable(t, payload.Native["metadata"])[0]
	if meta["share"] != "backups" || meta["count"] != int64(1) {
		t.Fatalf("legacy metadata wrong: %v", meta)
	}
}

func TestHistoryIndexProcessOverflowMerge(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.005.jsonl"
	rec := idxRecord(
		`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5,"write_mbs":1},{"comm":"smbd","pid":42,"read_mbs":2.5},{"comm":"smbd","pid":43,"read_mbs":1}],` +
			`"overflow":[{"disk":"disk1","process":"smbd[42]","pid":42,"dir":"media/a","events":3,"distinct_refused":2},{"disk":"disk1","process":"smbd[99]","pid":42,"dir":"media/b","events":4,"distinct_refused":1,"distinct_lower_bound":true}],` +
			`"smb_open":[{"client":"10.0.0.1","user":"alex","share":"media","rel":"a.mkv","access":"R","pid":42},{"client":"10.0.0.1","user":"alex","share":"media","rel":"b.mkv","access":"R","pid":42}],` +
			`"metadata":[{"time":"2026-12-23T11:59:59Z","type":"create","path":"media/a","disk":"disk1","source":"shfs","pid":9,"count":1,"event_sequence":10},{"time":"2026-12-23T11:59:58Z","type":"create","path":"media/b","disk":"disk1","source":"shfs","pid":9,"count":2,"event_sequence":9,"event_sequence_last":12}],`)
	_, payload := buildIdx(t, dir, name, []string{rec})

	aggProc := decodeIdxTable(t, payload.Aggregate["processes"])
	if len(aggProc) != 2 || aggProc[0]["pid"] != int64(42) ||
		aggProc[0]["count"] != int64(3) ||
		aggProc[0]["read_mbs"] != 4.0 ||
		aggProc[1]["pid"] != int64(43) {
		t.Fatalf("process merge wrong: %v", aggProc)
	}
	aggOv := decodeIdxTable(t, payload.Aggregate["overflow"])
	if len(aggOv) != 1 || aggOv[0]["events"] != int64(7) ||
		aggOv[0]["distinct_refused"] != int64(3) ||
		aggOv[0]["distinct_lower_bound"] != true ||
		aggOv[0]["process"] != "smbd (SMB client)" {
		t.Fatalf("overflow merge wrong: %v", aggOv)
	}
	aggSMB := decodeIdxTable(t, payload.Aggregate["smb"])
	if len(aggSMB) != 1 || aggSMB[0]["count"] != int64(2) {
		t.Fatalf("smb merge wrong: %v", aggSMB)
	}
	aggMeta := decodeIdxTable(t, payload.Aggregate["metadata"])
	if len(aggMeta) != 1 || aggMeta[0]["count"] != int64(3) ||
		aggMeta[0]["event_time_first"] != "2026-12-23T11:59:58Z" ||
		aggMeta[0]["event_time_last"] != "2026-12-23T11:59:59Z" ||
		aggMeta[0]["event_sequence"] != int64(9) ||
		aggMeta[0]["event_sequence_last"] != int64(12) {
		t.Fatalf("metadata merge wrong: %v", aggMeta)
	}
}

func TestHistoryIndexHeaderValidation(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.006.jsonl"
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	writeIdxSegment(t, dir, name, []string{rec})
	if _, err := buildHistoryIndex(dir, name); err != nil {
		t.Fatal(err)
	}
	segInfo, _ := os.Stat(filepath.Join(dir, name))
	size, mtime := segInfo.Size(), segInfo.ModTime().Unix()
	if !historyIndexHeaderValid(dir, name, size, mtime) {
		t.Fatal("fresh sidecar header invalid")
	}
	if historyIndexHeaderValid(dir, name, size+1, mtime) {
		t.Fatal("size mismatch accepted")
	}
	if historyIndexHeaderValid(dir, name, size, mtime+1) {
		t.Fatal("mtime mismatch accepted")
	}
	if err := validateHistoryIndex(dir, name, size, mtime); err != nil {
		t.Fatal(err)
	}
	// Corrupt one payload byte: header still matches, CRC fails.
	idxPath := historyIndexPath(dir, name)
	data, _ := os.ReadFile(idxPath)
	data[len(data)-2] ^= 0x01
	if err := os.WriteFile(idxPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if !historyIndexHeaderValid(dir, name, size, mtime) {
		t.Fatal("header check should not read payload")
	}
	if err := validateHistoryIndex(dir, name, size, mtime); err == nil {
		t.Fatal("CRC corruption accepted")
	}
	// Old (v1) and unknown versions are invalid, so
	// backfill rebuilds them as v2.
	data, _ = os.ReadFile(idxPath)
	data = bytes.Replace(data, []byte(`"version":2`),
		[]byte(`"version":1`), 1)
	if err := os.WriteFile(idxPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if historyIndexHeaderValid(dir, name, size, mtime) {
		t.Fatal("old version accepted")
	}
	data = bytes.Replace(data, []byte(`"version":1`),
		[]byte(`"version":3`), 1)
	if err := os.WriteFile(idxPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if historyIndexHeaderValid(dir, name, size, mtime) {
		t.Fatal("unknown version accepted")
	}
	// Symlink sidecar is invalid.
	if err := os.Remove(idxPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, name), idxPath); err != nil {
		t.Fatal(err)
	}
	if historyIndexHeaderValid(dir, name, size, mtime) {
		t.Fatal("symlink sidecar accepted")
	}
	if err := validateHistoryIndex(dir, name, size, mtime); err == nil {
		t.Fatal("symlink sidecar validated")
	}
}

func TestHistoryIndexRefusalsAndSkip(t *testing.T) {
	good := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	cases := []struct {
		name  string
		lines []string
	}{
		{"malformed", []string{good, `{"v":1,"time":`}},
		{"blank", []string{good, ``, good}},
		{"bad-time", []string{
			`{"v":1,"time":"not-a-time","pad":"` +
				strings.Repeat("x", 30000) + `"}`}},
		{"no-time", []string{`{"v":1,"pad":"` +
			strings.Repeat("x", 30000) + `"}`}},
		{"not-object", []string{`[1,2,3]`}},
		{"trailing", []string{good + ` {}`}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			name := "segment-20261223T120000.007.jsonl"
			writeIdxSegment(t, dir, name, tc.lines)
			// A stale sidecar must be removed on refusal.
			if err := os.WriteFile(historyIndexPath(dir, name),
				[]byte("stale"), 0o600); err != nil {
				t.Fatal(err)
			}
			_, err := buildHistoryIndex(dir, name)
			if !errors.Is(err, errHistoryIndexRefused) {
				t.Fatalf("err = %v, want refusal", err)
			}
			if _, err := os.Stat(
				historyIndexPath(dir, name)); !os.IsNotExist(err) {
				t.Fatalf("stale sidecar remains, stat err=%v", err)
			}
		})
	}
	t.Run("invalid-utf8", func(t *testing.T) {
		dir := t.TempDir()
		name := "segment-20261223T120000.007.jsonl"
		line := "{\"v\":1,\"time\":\"2026-12-23T12:00:00Z\"," +
			"\"reads\":[{\"rel\":\"media/\xff.mkv\"}]}"
		writeIdxSegment(t, dir, name, []string{line})
		if _, err := buildHistoryIndex(dir, name); !errors.Is(
			err, errHistoryIndexRefused) {
			t.Fatalf("err = %v, want refusal", err)
		}
	})
	t.Run("oversized-line", func(t *testing.T) {
		dir := t.TempDir()
		name := "segment-20261223T120000.007.jsonl"
		line := `{"v":1,"time":"2026-12-23T12:00:00Z","pad":"` +
			strings.Repeat("x", historyIndexMaxLineBytes) + `"}`
		writeIdxSegment(t, dir, name, []string{line})
		if _, err := buildHistoryIndex(dir, name); !errors.Is(
			err, errHistoryIndexRefused) {
			t.Fatalf("err = %v, want refusal", err)
		}
	})
	t.Run("over-50-percent-skip", func(t *testing.T) {
		dir := t.TempDir()
		name := "segment-20261223T120000.007.jsonl"
		tiny := `{"v":1,"time":"2026-12-23T12:00:00Z",` +
			`"reads":[{"rel":"media/a.mkv","reads":1}]}`
		writeIdxSegment(t, dir, name, []string{tiny})
		result, err := buildHistoryIndex(dir, name)
		if err != nil || !result.Skipped || result.Built {
			t.Fatalf("result=%+v err=%v, want skip", result, err)
		}
		if _, err := os.Stat(
			historyIndexPath(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("skipped sidecar written, stat err=%v", err)
		}
	})
	t.Run("empty-skip", func(t *testing.T) {
		dir := t.TempDir()
		name := "segment-20261223T120000.007.jsonl"
		if err := os.WriteFile(filepath.Join(dir, name),
			nil, 0o600); err != nil {
			t.Fatal(err)
		}
		result, err := buildHistoryIndex(dir, name)
		if err != nil || !result.Skipped {
			t.Fatalf("result=%+v err=%v, want skip", result, err)
		}
	})
}

// --- lifecycle tests -------------------------------------------------

func idxExists(dir, segment string) bool {
	_, err := os.Stat(historyIndexPath(dir, segment))
	return err == nil
}

func TestHistoryIndexRotationBuildAndStats(t *testing.T) {
	m, dir, cur, _ := flushTestManager(t)
	m.statfs = func(string) (int64, int64, error) {
		return 1_000_000_000_000, 500_000_000_000, nil
	}
	now := *cur
	line := []byte(idxRecord(
		`"reads":[{"rel":"media/a.mkv","share":"media","disks":["disk1"],"sources":["smbd"],"reads":1}],`))
	m.segmentMax = int64(len(line)+1) * 2
	for i := 0; i < 3; i++ {
		m.enqueue(line, now)
	}
	if err := m.flush(nil, now, false); err != nil {
		t.Fatal(err)
	}
	// Rotation enqueues on the async builder; wait for it.
	waitBuilderIdle(t, m.builder())
	segs, err := m.scanSegments(dir)
	if err != nil || len(segs) != 2 {
		t.Fatalf("segments = %v err=%v", segs, err)
	}
	if !idxExists(dir, segs[0].name) {
		t.Fatal("sealed segment not indexed after rotation")
	}
	if idxExists(dir, segs[1].name) {
		t.Fatal("active segment indexed")
	}
	if err := validateHistoryIndex(dir, segs[0].name,
		segs[0].size, segs[0].newest.Unix()); err != nil {
		t.Fatal(err)
	}
	st, sdir, hasPool := m.context(nil)
	m.finishStats(&st, sdir, hasPool, now)
	if st.IndexBytes <= 0 || st.IndexedSegments != 1 ||
		st.IndexProgress.IndexedSegments != 1 ||
		st.IndexProgress.RemainingSegments != 0 ||
		st.IndexProgress.Percent != 100 ||
		st.Bytes != segmentsBytes(segs)+m.bufferedBytes ||
		st.Bytes <= segs[0].size+segs[1].size {
		t.Fatalf("stats do not include index: %+v", st)
	}
	// Estimate ratio is observed and applied on the next tick.
	if m.indexRatio <= 0 {
		t.Fatal("index ratio not observed")
	}
	snapLine, _ := json.Marshal(
		makeRetainedRecord(testSnap(now), true))
	m.tick(testSnap(now), nil)
	if estimateTotal(m.estimate) <= int64(len(snapLine)+1) {
		t.Fatalf("estimate did not apply index ratio: total=%d line=%d",
			estimateTotal(m.estimate), len(snapLine)+1)
	}
}

func TestHistoryIndexBackfillBoundNewestFirst(t *testing.T) {
	m, dir := testRetained(t, retainedConfig{Enabled: true,
		DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01,
		CaptureFilenames: true, Filenames: true},
		1_000_000_000_000, 500_000_000_000)
	m.segmentMax = 1 << 30
	m.flushBytes = 1 << 30
	cur := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m.now = func() time.Time { return cur }
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	names := []string{
		"segment-20261223T090000.001.jsonl",
		"segment-20261223T100000.001.jsonl",
		"segment-20261223T110000.001.jsonl",
		"segment-20261223T120000.001.jsonl", // active tail
	}
	for _, name := range names {
		writeIdxSegment(t, dir, name, []string{rec})
	}
	m.tick(testSnap(cur), nil)
	waitBuilderIdle(t, m.builder())
	if !idxExists(dir, names[2]) || idxExists(dir, names[1]) ||
		idxExists(dir, names[0]) || idxExists(dir, names[3]) {
		t.Fatalf("first backfill not newest-sealed-only: %v",
			[]bool{idxExists(dir, names[0]), idxExists(dir, names[1]),
				idxExists(dir, names[2]), idxExists(dir, names[3])})
	}
	st, sdir, hasPool := m.context(nil)
	m.finishStats(&st, sdir, hasPool, cur)
	if st.IndexedSegments != 1 || st.IndexBytes <= 0 ||
		st.IndexProgress.SealedSegments != 3 ||
		st.IndexProgress.IndexedSegments != 1 ||
		st.IndexProgress.RemainingSegments != 2 {
		t.Fatalf("stats after backfill: %+v progress=%+v",
			st, st.IndexProgress)
	}
	// Same interval: no more backfill enqueued.
	m.buffer, m.bufferedBytes = nil, 0
	m.tick(testSnap(cur.Add(time.Second)), nil)
	waitBuilderIdle(t, m.builder())
	if idxExists(dir, names[1]) {
		t.Fatal("backfill enqueued twice in one flush interval")
	}
	// Next interval: exactly one more, next-newest.
	m.buffer, m.bufferedBytes = nil, 0
	cur = cur.Add(retainedFlushInterval)
	m.tick(testSnap(cur), nil)
	waitBuilderIdle(t, m.builder())
	if !idxExists(dir, names[1]) || idxExists(dir, names[0]) {
		t.Fatal("second interval backfill wrong")
	}
}

func TestHistoryIndexBackfillRefusedDoesNotBlock(t *testing.T) {
	dir := t.TempDir()
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	valid := "segment-20261223T090000.001.jsonl"
	bad := "segment-20261223T100000.001.jsonl"
	active := "segment-20261223T110000.001.jsonl"
	writeIdxSegment(t, dir, valid, []string{rec})
	writeIdxSegment(t, dir, bad, []string{`{"v":1,"time":`})
	writeIdxSegment(t, dir, active, []string{rec})
	m := newRetainedManager(retainedConfig{})
	segs, err := m.scanSegments(dir)
	if err != nil {
		t.Fatal(err)
	}
	state := indexBackfillState{builder: newFastIndexBuilder(t)}
	if !state.backfillOne(dir, segs) {
		t.Fatal("first backfill enqueued nothing")
	}
	waitBuilderIdle(t, state.builder)
	if idxExists(dir, bad) || idxExists(dir, valid) {
		t.Fatal("refused segment indexed or valid built early")
	}
	if entry, ok := state.entry(bad); !ok ||
		entry.outcome != indexOutcomeRefused {
		t.Fatalf("refused outcome not cached: %+v ok=%v",
			entry, ok)
	}
	segs, _ = m.scanSegments(dir)
	if !state.backfillOne(dir, segs) {
		t.Fatal("second backfill blocked by refused segment")
	}
	waitBuilderIdle(t, state.builder)
	if !idxExists(dir, valid) {
		t.Fatal("valid segment not built after refusal")
	}
	segs, _ = m.scanSegments(dir)
	if state.backfillOne(dir, segs) {
		t.Fatal("backfill attempted with nothing left")
	}
}

func TestHistoryIndexOrphanSweepBounded(t *testing.T) {
	dir := t.TempDir()
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	active := "segment-20261223T120000.001.jsonl"
	writeIdxSegment(t, dir, active, []string{rec})
	for i := 0; i < 20; i++ {
		name := fmt.Sprintf(
			"segment-20261223T10%02d00.001.jsonl.idx", i)
		if err := os.WriteFile(filepath.Join(dir, name),
			[]byte("orphan"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	tmp := active + historyIndexTmpSuf
	if err := os.WriteFile(filepath.Join(dir, tmp),
		[]byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	m := newRetainedManager(retainedConfig{})
	segs, _ := m.scanSegments(dir)
	if removed := sweepOrphanIndexes(dir, segs, 16); removed != 16 {
		t.Fatalf("sweep removed %d, want bound 16", removed)
	}
	if removed := sweepOrphanIndexes(dir, segs, 16); removed != 5 {
		t.Fatalf("second sweep removed %d, want 5", removed)
	}
	if _, err := os.Stat(filepath.Join(dir, active)); err != nil {
		t.Fatal("active segment swept")
	}
}

func TestHistoryIndexPairDeletePruneCaps(t *testing.T) {
	dir := t.TempDir()
	names := []string{
		"segment-20261223T090000.001.jsonl",
		"segment-20261223T100000.001.jsonl",
		"segment-20261223T110000.001.jsonl",
	}
	for _, name := range names {
		writeIdxSegment(t, dir, name,
			[]string{strings.Repeat("x", 99)})
		if err := os.WriteFile(historyIndexPath(dir, name),
			[]byte(strings.Repeat("i", 50)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	m := newRetainedManager(retainedConfig{})
	segs, err := m.scanSegments(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := segmentsBytes(segs); got != 3*(100+50) {
		t.Fatalf("segmentsBytes = %d, want %d incl. index",
			got, 3*150)
	}
	// Limit that only fits two pairs: oldest pair pruned.
	cutoff := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	segs, err = m.pruneSegments(dir, segs, 300, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if len(segs) != 2 {
		t.Fatalf("segs after prune = %d", len(segs))
	}
	if _, err := os.Stat(filepath.Join(dir, names[0])); !os.IsNotExist(err) {
		t.Fatal("pruned segment remains")
	}
	if idxExists(dir, names[0]) {
		t.Fatal("pruned segment sidecar remains")
	}
	if !idxExists(dir, names[1]) || !idxExists(dir, names[2]) {
		t.Fatal("surviving sidecars deleted")
	}
}

func TestHistoryIndexPressureIncludesIndexBytes(t *testing.T) {
	m, dir := testRetained(t, retainedConfig{Enabled: true,
		DepthHours: 24, MinPercent: 0.01, MaxPercent: 0.01,
		PressurePercent: 2, CaptureFilenames: true,
		Filenames: true}, 1_000_000, 0)
	// minCap = 100 bytes; segment alone (90) is under it,
	// segment+index (140) is over: pressure must pause.
	name := "segment-20261223T110000.001.jsonl"
	writeIdxSegment(t, dir, name, []string{strings.Repeat("x", 89)})
	if err := os.WriteFile(historyIndexPath(dir, name),
		[]byte(strings.Repeat("i", 50)), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	line, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	m.enqueue(line, now)
	if err := m.flush(nil, now, false); err != nil {
		t.Fatal(err)
	}
	if len(m.buffer) != 1 || !m.stats.Paused {
		t.Fatalf("pressure did not pause on index bytes: buffer=%d paused=%v",
			len(m.buffer), m.stats.Paused)
	}
}

func TestHistoryIndexPurgeAndAggregate(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	line, _ := json.Marshal(makeRetainedRecord(testSnap(now), true))
	lines := make([]string, 1000)
	for i := range lines {
		lines[i] = string(line)
	}
	setup := func(t *testing.T) (*retainedManager, string, string) {
		m, dir := testRetained(t, retainedConfig{Enabled: true,
			DepthHours: 24, MinPercent: 0.005, MaxPercent: 0.01,
			CaptureFilenames: true, Filenames: true},
			1_000_000_000_000, 500_000_000_000)
		name := "segment-20261223T110000.001.jsonl"
		writeIdxSegment(t, dir, name, lines)
		if result, err := buildHistoryIndex(dir, name); err != nil ||
			!result.Built {
			t.Fatalf("setup build: %+v err=%v", result, err)
		}
		if !idxExists(dir, name) {
			t.Fatal("setup sidecar missing")
		}
		// Orphan sidecar + tmp.
		orphan := "segment-20261223T100000.001.jsonl"
		_ = os.WriteFile(historyIndexPath(dir, orphan),
			[]byte("orphan"), 0o600)
		_ = os.WriteFile(filepath.Join(dir,
			name+historyIndexTmpSuf), []byte("tmp"), 0o600)
		return m, dir, name
	}
	assertGone := func(t *testing.T, dir, name string) {
		t.Helper()
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), historyIndexSuffix) ||
				strings.HasSuffix(e.Name(), historyIndexTmpSuf) {
				t.Fatalf("sidecar remains after purge/aggregate: %s",
					e.Name())
			}
		}
		_ = name
	}

	t.Run("purge-extended", func(t *testing.T) {
		m, dir, name := setup(t)
		if err := m.purgeExtended(nil); err != nil {
			t.Fatal(err)
		}
		assertGone(t, dir, name)
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatal("segment remains after purge")
		}
	})
	t.Run("purge-accumulated", func(t *testing.T) {
		m, dir, name := setup(t)
		if err := m.purge(nil); err != nil {
			t.Fatal(err)
		}
		assertGone(t, dir, name)
	})
	t.Run("aggregate-deletes-sidecars", func(t *testing.T) {
		m, dir, name := setup(t)
		if err := m.aggregateExisting(nil); err != nil {
			t.Fatal(err)
		}
		assertGone(t, dir, name)
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), "secret-title") {
			t.Fatal("aggregate segment kept filename")
		}
	})
	t.Run("aggregate-failure-preserves", func(t *testing.T) {
		m, dir, name := setup(t)
		bad := "segment-20261223T113000.001.jsonl"
		writeIdxSegment(t, dir, bad, []string{`{"v":1,"time":`})
		if err := m.aggregateExisting(nil); err == nil {
			t.Fatal("aggregate should fail on malformed segment")
		}
		data, _ := os.ReadFile(filepath.Join(dir, name))
		if !strings.Contains(string(data), "secret-title") {
			t.Fatal("failed aggregate rewrote original")
		}
		if !idxExists(dir, name) {
			t.Fatal("failed aggregate deleted sidecar beside " +
				"still-full segment")
		}
	})
}

func TestRAMHistoryIndexLifecycle(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	snap := Snapshot{Time: now, WindowSec: 2,
		CaptureFilenames: true, captureSet: true,
		Reads: []*JoinedRow{{Rel: "media/a.mkv", Share: "media",
			Disks: []string{"disk1"}, Sources: []string{"smbd"},
			Reads: 1, LastSeen: now}}}
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)

	t.Run("backfill-and-stats", func(t *testing.T) {
		dir := t.TempDir()
		sealed := "segment-20261223T110000.001.jsonl"
		active := "segment-20261223T115500.001.jsonl"
		writeIdxSegment(t, dir, sealed, []string{rec})
		writeIdxSegment(t, dir, active, []string{rec})
		r := newRAMHistory(dir)
		r.indexBuilder = newFastIndexBuilder(t)
		r.now = func() time.Time { return now }
		if _, err := r.tick(snap); err != nil {
			t.Fatal(err)
		}
		waitBuilderIdle(t, r.builder())
		stats := r.stats()
		if !idxExists(dir, sealed) || idxExists(dir, active) {
			t.Fatal("RAM backfill wrong")
		}
		if stats.IndexBytes <= 0 || stats.IndexedSegments != 1 ||
			stats.IndexProgress.IndexedSegments != 1 ||
			stats.IndexProgress.RemainingSegments != 0 {
			t.Fatalf("RAM stats missing index: %+v progress=%+v",
				stats, stats.IndexProgress)
		}
		var segBytes int64
		for _, seg := range r.segmentInfos() {
			segBytes += seg.size
		}
		if stats.Bytes != segBytes+stats.IndexBytes {
			t.Fatalf("RAM Bytes %d != segments %d + index %d",
				stats.Bytes, segBytes, stats.IndexBytes)
		}
	})
	t.Run("prune-pair", func(t *testing.T) {
		dir := t.TempDir()
		old := "segment-20261223T100000.001.jsonl"
		active := "segment-20261223T115500.001.jsonl"
		writeIdxSegment(t, dir, old, []string{rec})
		writeIdxSegment(t, dir, active, []string{rec})
		if err := os.WriteFile(historyIndexPath(dir, old),
			[]byte("stale"), 0o600); err != nil {
			t.Fatal(err)
		}
		r := newRAMHistory(dir)
		r.indexBuilder = newFastIndexBuilder(t)
		r.now = func() time.Time { return now }
		if _, err := r.tick(snap); err != nil {
			t.Fatal(err)
		}
		waitBuilderIdle(t, r.builder())
		if _, err := os.Stat(filepath.Join(dir, old)); !os.IsNotExist(err) {
			t.Fatal("old RAM segment not pruned")
		}
		if idxExists(dir, old) {
			t.Fatal("old RAM sidecar not pair-pruned")
		}
	})
	t.Run("purge", func(t *testing.T) {
		dir := t.TempDir()
		name := "segment-20261223T110000.001.jsonl"
		writeIdxSegment(t, dir, name, []string{rec})
		_ = os.WriteFile(historyIndexPath(dir, name),
			[]byte("idx"), 0o600)
		orphan := "segment-20261223T100000.001.jsonl"
		_ = os.WriteFile(historyIndexPath(dir, orphan),
			[]byte("orphan"), 0o600)
		r := newRAMHistory(dir)
		r.indexBuilder = newFastIndexBuilder(t)
		if err := r.purge(); err != nil {
			t.Fatal(err)
		}
		entries, _ := os.ReadDir(dir)
		if len(entries) != 0 {
			t.Fatalf("RAM purge left files: %v", entries)
		}
	})
	t.Run("rotation-build", func(t *testing.T) {
		dir := t.TempDir()
		sealed := "segment-20261223T110000.001.jsonl"
		lines := make([]string, 0, 200)
		size := 0
		for size <= ramHistorySegmentMax {
			lines = append(lines, rec)
			size += len(rec) + 1
		}
		writeIdxSegment(t, dir, sealed, lines)
		r := newRAMHistory(dir)
		r.indexBuilder = newFastIndexBuilder(t)
		r.now = func() time.Time { return now }
		rotSnap := snap
		rotSnap.Time = now.Add(123 * time.Millisecond)
		if _, err := r.tick(rotSnap); err != nil {
			t.Fatal(err)
		}
		waitBuilderIdle(t, r.builder())
		if !idxExists(dir, sealed) {
			t.Fatal("RAM rotation did not build sidecar")
		}
		if len(r.segments()) != 2 {
			t.Fatalf("RAM segments = %v", r.segments())
		}
	})
}

func TestHistoryIndexLegacyRecordDirectoryAndMixedColumns(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.008.jsonl"
	pad := strings.Repeat("x", 30000)
	// Legacy record: no window/correlation/boot fields,
	// numeric-string window/sequence, non-string correlation.
	legacy := `{"v":1,"time":"2026-12-23T12:00:00+01:00",` +
		`"window_sec":"2.5","sequence":"9",` +
		`"correlation_id":42,` +
		`"processes":[{"comm":"a","pid":1,"read_mbs":5,"count":127}],` +
		`"pad":"` + pad + `"}`
	modern := idxRecord(
		`"processes":[{"comm":"a","pid":1,"read_mbs":5.5,"count":-127}],`)
	_, payload := buildIdx(t, dir, name, []string{legacy, modern})
	records := decodeIdxRecords(t, payload.Records)
	wantSec := time.Date(2026, 12, 23, 11, 0, 0, 0,
		time.UTC).Unix()
	if records[0]["time_sec"] != wantSec ||
		records[0]["window_sec"] != 2.5 ||
		records[0]["sequence"] != int64(9) ||
		records[0]["correlation_id"] != nil ||
		records[0]["boot_epoch"] != idxMissing ||
		// Missing window bounds derive from time-window_sec
		// (sparse semantics, legacy records included).
		records[0]["window_start"] != "2026-12-23T10:59:57.5Z" ||
		records[0]["window_end"] != "2026-12-23T11:00:00Z" {
		t.Fatalf("legacy record directory wrong: %v", records[0])
	}
	proc := decodeIdxTable(t, payload.Native["processes"])
	// Mixed int/float read_mbs stays typed via json dictionary.
	if got := string(proc[0]["read_mbs"].(json.RawMessage)); got != "5" {
		t.Fatalf("read_mbs int form = %s", got)
	}
	if got := string(proc[1]["read_mbs"].(json.RawMessage)); got != "5.5" {
		t.Fatalf("read_mbs float form = %s", got)
	}
	// count 127 / -127: -127 is the i8 null sentinel, so the
	// column promotes to i16 and both values survive. Note
	// normalize maps count<=0 to 1, so use pid instead below.
	if proc[0]["count"] != int64(127) || proc[1]["count"] != int64(1) {
		t.Fatalf("count wrong: %v %v", proc[0]["count"],
			proc[1]["count"])
	}
}

func TestHistoryIndexSurrogateEscapeRefused(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.009.jsonl"
	line := `{"v":1,"time":"2026-12-23T12:00:00Z",` +
		`"reads":[{"rel":"media/\ud800.mkv","reads":1}],"pad":"` +
		strings.Repeat("x", 30000) + `"}`
	writeIdxSegment(t, dir, name, []string{line})
	if _, err := buildHistoryIndex(dir, name); !errors.Is(
		err, errHistoryIndexRefused) {
		t.Fatalf("err = %v, want refusal", err)
	}
}

// --- token dictionary tests ------------------------------------------

type idxTokenEntry struct {
	token, field, value string
	kind, count, last   int64
}

// idxTokenEntries decodes a v2 chunk's packed columns the
// way PHP does: explode the dictionaries, unpack each
// column at its derived width, last = stored-1.
func idxTokenEntries(chunk idxTokenJSON) []idxTokenEntry {
	n := chunk.Entries.N
	col := func(name, packed string, u8 bool) []uint64 {
		var vals []uint64
		var err error
		if u8 {
			vals, err = unpackTokenU8(packed, n)
		} else {
			vals, _, err = unpackNarrowUnsigned(packed, n)
		}
		if err != nil {
			panic(fmt.Sprintf("token chunk %s column: %v", name, err))
		}
		return vals
	}
	tokenIDs := col("token", chunk.Entries.Token, false)
	fieldIDs := col("field", chunk.Entries.Field, true)
	valueIDs := col("value", chunk.Entries.Value, false)
	kinds := col("kind", chunk.Entries.Kind, true)
	counts := col("count", chunk.Entries.Count, false)
	lasts := col("last", chunk.Entries.Last, false)
	tokens, values := chunk.tokenList(), chunk.valueList()
	out := make([]idxTokenEntry, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, idxTokenEntry{
			token: tokens[tokenIDs[i]],
			field: chunk.Fields[fieldIDs[i]],
			value: values[valueIDs[i]],
			kind:  int64(kinds[i]), count: int64(counts[i]),
			last: int64(lasts[i]) - 1})
	}
	return out
}

func findTokenEntry(chunk idxTokenJSON, token, field,
	value string, kind int64) (idxTokenEntry, bool) {
	for _, e := range idxTokenEntries(chunk) {
		if e.token == token && e.field == field &&
			e.value == value && e.kind == kind {
			return e, true
		}
	}
	return idxTokenEntry{}, false
}

func tokenChunkHasToken(chunk idxTokenJSON, token string) bool {
	for _, tok := range chunk.tokenList() {
		if tok == token {
			return true
		}
	}
	return false
}

func tokenChunkHasField(chunk idxTokenJSON, field string) bool {
	for _, f := range chunk.Fields {
		if f == field {
			return true
		}
	}
	return false
}

func occTokens(occs []tokenOccurrence) []string {
	out := make([]string, 0, len(occs))
	for _, occ := range occs {
		out = append(out, occ.token)
	}
	return out
}

func TestHistoryTokenization(t *testing.T) {
	// Path value: whole value, basename, split parts with
	// camelCase, separators / . _ - and folding.
	occs := tokenOccurrencesForValue(false,
		"media/Movies/AlphaRemux-1080p_final.Cut.mkv")
	if occs[0].kind != historyTokenKindValue ||
		occs[0].token !=
			"media/movies/alpharemux-1080p_final.cut.mkv" {
		t.Fatalf("value occurrence wrong: %+v", occs[0])
	}
	want := []string{
		"media/movies/alpharemux-1080p_final.cut.mkv",
		"alpharemux-1080p_final.cut.mkv", // basename
		"media", "movies", "alpha", "remux", "1080p",
		"final", "cut", "mkv",
	}
	if got := occTokens(occs); !reflect.DeepEqual(got, want) {
		t.Fatalf("path tokens = %v, want %v", got, want)
	}
	for _, occ := range occs[1:] {
		if occ.kind != historyTokenKindToken {
			t.Fatalf("part kind wrong: %+v", occ)
		}
	}
	// Backslash separators and acronym camel boundary.
	occs = tokenOccurrencesForValue(false,
		`Shows\SMBClient\ep_01.mkv`)
	if got := occTokens(occs); !reflect.DeepEqual(got,
		[]string{`shows\smbclient\ep_01.mkv`,
			"ep_01.mkv", "shows", "smb", "client", "ep",
			"01", "mkv"}) {
		t.Fatalf("backslash tokens = %v", got)
	}
	// Identity: whole plus parts; IP octets under 2 runes
	// drop, the whole identity still prefix-matches.
	occs = tokenOccurrencesForValue(true, "192.0.2.25")
	if occs[0].kind != historyTokenKindIdentity ||
		occs[0].token != "192.0.2.25" {
		t.Fatalf("identity occurrence wrong: %+v", occs[0])
	}
	if got := occTokens(occs); !reflect.DeepEqual(got,
		[]string{"192.0.2.25", "192", "25"}) {
		t.Fatalf("IP tokens = %v", got)
	}
	occs = tokenOccurrencesForValue(true, "Alex.Smith-Jones")
	if got := occTokens(occs); !reflect.DeepEqual(got,
		[]string{"alex.smith-jones", "alex", "smith",
			"jones"}) {
		t.Fatalf("user tokens = %v", got)
	}
	// Unicode folding.
	occs = tokenOccurrencesForValue(false,
		"Média/CAFÉ ÜberFile.mkv")
	for _, wantTok := range []string{"média", "café", "über",
		"file", "mkv"} {
		found := false
		for _, tok := range occTokens(occs) {
			if tok == wantTok {
				found = true
			}
		}
		if !found {
			t.Fatalf("unicode tokens %v missing %q",
				occTokens(occs), wantTok)
		}
	}
	// Long path: whole-value token capped at 128 runes (a
	// typed prefix still matches), token-kind capped at 64.
	longPart := strings.Repeat("a", 100)
	longPath := "media/" + longPart + "/" +
		strings.Repeat("b", 100) + ".mkv"
	occs = tokenOccurrencesForValue(false, longPath)
	if got := len([]rune(occs[0].token)); got != 128 {
		t.Fatalf("value token runes = %d, want 128", got)
	}
	if !strings.HasPrefix(occs[0].token,
		"media/"+strings.Repeat("a", 60)) {
		t.Fatalf("value token prefix broken: %q", occs[0].token)
	}
	for _, occ := range occs[1:] {
		if got := len([]rune(occ.token)); got > 64 || got < 2 {
			t.Fatalf("token-kind %q runes %d outside 2..64",
				occ.token, got)
		}
	}
	// At most 32 tokens per value, whole + basename kept.
	var deep strings.Builder
	for i := 0; i < 50; i++ {
		fmt.Fprintf(&deep, "part%02d/", i)
	}
	deep.WriteString("final.mkv")
	occs = tokenOccurrencesForValue(false, deep.String())
	if len(occs) != 32 {
		t.Fatalf("deep path tokens = %d, want cap 32",
			len(occs))
	}
	if occs[1].token != "final.mkv" {
		t.Fatalf("basename dropped under cap: %v",
			occTokens(occs))
	}
	// Empty / redacted / punctuation-only yield nothing;
	// single-character identity and value still yield their
	// whole entry (token-kind minimum does not apply).
	for _, value := range []string{"", "  ", "[REDACTED]",
		"[redacted]", "---", "/"} {
		if occs := tokenOccurrencesForValue(false, value); occs != nil {
			t.Fatalf("value %q yielded %v", value, occs)
		}
		if occs := tokenOccurrencesForValue(true, value); occs != nil {
			t.Fatalf("identity %q yielded %v", value, occs)
		}
	}
	if occs := tokenOccurrencesForValue(true, "R"); len(occs) != 1 ||
		occs[0].token != "r" ||
		occs[0].kind != historyTokenKindIdentity {
		t.Fatalf("access identity = %v", occs)
	}
	if occs := tokenOccurrencesForValue(false, "a"); len(occs) != 1 ||
		occs[0].kind != historyTokenKindValue {
		t.Fatalf("short value = %v", occs)
	}
}

func tokenTestRow(pairs ...phpPair) *phpVal {
	return &phpVal{kind: phpObject, pairs: pairs}
}

func TestHistoryTokenChunkCountsAndLeaves(t *testing.T) {
	sources := &phpVal{kind: phpList, list: []*phpVal{
		phpStringVal("smbd"), phpStringVal("smbd"),
		phpRowOf(phpPairOf("nested", phpStringVal("smbd"))),
		phpStringVal("[REDACTED]"),
	}}
	acc := &indexTableAccum{
		rows: []*phpVal{
			tokenTestRow(
				phpPairOf("rel",
					phpStringVal("media/secret.mkv")),
				phpPairOf("share", phpStringVal("media")),
				phpPairOf("sources", sources),
				phpPairOf("disks",
					phpStringListVal([]string{
						"disk1", "disk1"})),
				phpPairOf("correlation_id",
					phpStringVal("corr-secret")),
				phpPairOf("capture_correlation_id",
					phpStringVal("corr-secret")),
				phpPairOf("time",
					phpStringVal("2026-12-23T12:00:00Z")),
				phpPairOf("aggregate", phpBoolVal(false)),
				phpPairOf("custom", phpStringVal("nope")),
			),
			tokenTestRow(
				phpPairOf("rel",
					phpStringVal("media/secret.mkv")),
				phpPairOf("share", phpStringVal("media")),
				phpPairOf("sources",
					phpStringListVal([]string{"smbd"})),
			),
			tokenTestRow(
				phpPairOf("rel",
					phpStringVal("media/other.mkv")),
				phpPairOf("share", phpStringVal("media")),
				phpPairOf("sources",
					phpStringListVal([]string{"nfs"})),
			),
		},
		recIdx: []int64{0, 5, 3},
		rowIdx: []int64{0, 0, 0},
	}
	chunk := buildTokenChunk(acc, historyIndexTokenMaxEntries)
	raw, err := json.Marshal(chunk)
	if err != nil {
		t.Fatal(err)
	}
	var decoded idxTokenJSON
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.V != 2 || decoded.Truncated {
		t.Fatalf("chunk header wrong: %+v", decoded)
	}
	if !reflect.DeepEqual(decoded.Fields,
		[]string{"disks", "rel", "share", "sources"}) {
		t.Fatalf("fields = %v", decoded.Fields)
	}
	if !sort.IsSorted(sort.StringSlice(decoded.tokenList())) ||
		!sort.IsSorted(sort.StringSlice(decoded.valueList())) {
		t.Fatalf("tokens/values unsorted: %q %q",
			decoded.Tokens, decoded.Values)
	}
	if err := validateTokenChunk(raw, 6); err != nil {
		t.Fatalf("built chunk does not validate: %v", err)
	}
	// Entry order: token asc, then within a token count
	// desc, last desc, value byte-length asc, value asc,
	// field asc, kind priority identity>value>token.
	entries := idxTokenEntries(decoded)
	for i := 1; i < len(entries); i++ {
		a, b := entries[i-1], entries[i]
		ordered := a.token < b.token ||
			(a.token == b.token && (a.count > b.count ||
				(a.count == b.count && (a.last > b.last ||
					(a.last == b.last &&
						(len(a.value) < len(b.value) ||
							(len(a.value) == len(b.value) &&
								(a.value < b.value ||
									(a.value == b.value &&
										(a.field < b.field ||
											(a.field == b.field &&
												a.kind > b.kind)))))))))))
		if !ordered {
			t.Fatalf("entries out of order: %+v then %+v",
				a, b)
		}
	}
	check := func(token, field, value string, kind, count,
		last int64) {
		t.Helper()
		e, ok := findTokenEntry(decoded, token, field, value,
			kind)
		if !ok || e.count != count || e.last != last {
			t.Fatalf("entry %q/%s/%q/kind%d = %+v ok=%v, "+
				"want count=%d last=%d",
				token, field, value, kind, e, ok, count, last)
		}
	}
	check("media/secret.mkv", "rel", "media/secret.mkv",
		historyTokenKindValue, 2, 5)
	check("secret.mkv", "rel", "media/secret.mkv",
		historyTokenKindToken, 2, 5)
	check("secret", "rel", "media/secret.mkv",
		historyTokenKindToken, 2, 5)
	check("media", "share", "media",
		historyTokenKindIdentity, 3, 5)
	// Array/object leaves counted once per row/value even
	// when repeated and nested.
	check("smbd", "sources", "smbd",
		historyTokenKindIdentity, 2, 5)
	check("disk1", "disks", "disk1",
		historyTokenKindIdentity, 1, 0)
	for _, banned := range []string{"corr-secret", "corr",
		"nope", "redacted", "2026"} {
		if tokenChunkHasToken(decoded, banned) {
			t.Fatalf("excluded token %q present", banned)
		}
	}
	// Empty chunk: empty dictionaries are "" (not [""]),
	// packed columns are "", never null.
	empty, err := json.Marshal(buildTokenChunk(
		&indexTableAccum{}, historyIndexTokenMaxEntries))
	if err != nil {
		t.Fatal(err)
	}
	if string(empty) != `{"v":2,"fields":[],"tokens":"",`+
		`"values":"","entries":{"n":0,"token":"",`+
		`"field":"","value":"","kind":"","count":"",`+
		`"last":""},"truncated":false}` {
		t.Fatalf("empty token chunk = %s", empty)
	}
}

func TestHistoryTokenChunkBounds(t *testing.T) {
	if historyIndexTokenMaxEntries != 250000 {
		t.Fatalf("entry cap = %d, want 250000",
			historyIndexTokenMaxEntries)
	}
	acc := &indexTableAccum{}
	add := func(rec int64, field, value string) {
		acc.rows = append(acc.rows, tokenTestRow(
			phpPairOf(field, phpStringVal(value))))
		acc.recIdx = append(acc.recIdx, rec)
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	for i := 0; i < 5; i++ {
		add(int64(i), "rel", "media/frequent.mkv")
	}
	for i := 0; i < 6; i++ {
		add(int64(10+i), "rel",
			fmt.Sprintf("rare%d/unique%d.mkv", i, i))
	}
	// 7 value entries + many token entries; cap 12 keeps
	// every value entry and the 5 best token entries.
	chunk := buildTokenChunk(acc, 12)
	if !chunk.Truncated || chunk.Entries.N != 12 {
		t.Fatalf("bounded chunk truncated=%v entries=%d",
			chunk.Truncated, chunk.Entries.N)
	}
	var decoded idxTokenJSON
	raw, _ := json.Marshal(chunk)
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	values, tokens := 0, 0
	for _, e := range idxTokenEntries(decoded) {
		switch e.kind {
		case historyTokenKindValue:
			values++
		case historyTokenKindToken:
			tokens++
		}
	}
	if values != 7 || tokens != 5 {
		t.Fatalf("kept values/tokens = %d/%d, want 7/5",
			values, tokens)
	}
	for _, wantTok := range []string{"mkv", "frequent",
		"frequent.mkv", "media"} {
		if !tokenChunkHasToken(decoded, wantTok) {
			t.Fatalf("frequent token %q dropped; tokens=%v",
				wantTok, decoded.tokenList())
		}
	}
	// Value/identity alone over the cap: hard cap, best
	// (frequent/recent) identities survive.
	acc = &indexTableAccum{}
	for i := 0; i < 3; i++ {
		add2 := tokenTestRow(phpPairOf("share",
			phpStringVal("alpha")))
		acc.rows = append(acc.rows, add2)
		acc.recIdx = append(acc.recIdx, int64(i))
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	for i := 0; i < 9; i++ {
		acc.rows = append(acc.rows, tokenTestRow(
			phpPairOf("share", phpStringVal(
				fmt.Sprintf("share%02d", i)))))
		acc.recIdx = append(acc.recIdx, int64(10+i))
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	chunk = buildTokenChunk(acc, 4)
	if !chunk.Truncated || chunk.Entries.N != 4 {
		t.Fatalf("identity cap truncated=%v entries=%d",
			chunk.Truncated, chunk.Entries.N)
	}
	foundAlpha := false
	chunkTokens := splitTokenDictionary(chunk.Tokens)
	chunkValues := splitTokenDictionary(chunk.Values)
	for _, v := range chunkValues {
		if v == "alpha" {
			foundAlpha = true
		}
	}
	if len(chunkTokens) != len(chunkValues) {
		t.Fatalf("unreferenced tokens/values kept: %v %v",
			chunkTokens, chunkValues)
	}
	if !foundAlpha {
		t.Fatalf("frequent identity dropped: %v", chunkValues)
	}
}

func TestHistoryTokenChunkV2OrderAndControlExclusion(t *testing.T) {
	acc := &indexTableAccum{}
	add := func(rec int64, pairs ...phpPair) {
		acc.rows = append(acc.rows, tokenTestRow(pairs...))
		acc.recIdx = append(acc.recIdx, rec)
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	rel := func(rec int64, value string) {
		add(rec, phpPairOf("rel", phpStringVal(value)))
	}
	// One shared token ("media") with every ordering key:
	// count desc, then last desc, then value byte-length
	// asc, value asc, field asc.
	rel(0, "qq/media.mkv")
	rel(0, "qq/media.mkv")
	rel(0, "qq/media.mkv") // count 3, last 0: first
	rel(3, "rr/media.mkv")
	rel(11, "rr/media.mkv") // count 2, last 11
	rel(4, "aa/media.mkv")
	rel(10, "aa/media.mkv") // count 2, last 10, short value
	rel(4, "mm/media.mkv")
	rel(10, "mm/media.mkv") // same length, value after aa
	rel(4, "zz/media-longer.mkv")
	rel(10, "zz/media-longer.mkv") // longer value last
	add(0, phpPairOf("share", phpStringVal("media")))
	add(0, phpPairOf("disks",
		phpStringListVal([]string{"media"})))
	// Control values never enter the chunk: PHP suggest
	// rejects them and the newline-joined dictionaries
	// could not carry them. Exact search still sees them
	// in the table chunk (unchanged).
	rel(12, "media/bad\nname.mkv")
	rel(12, "media/bad\x7fname.mkv")
	rel(12, "media/\x01hidden.mkv")
	add(12, phpPairOf("share", phpStringVal("bad\tshare")))
	add(12, phpPairOf("user", phpStringVal("bad\ruser")))

	chunk := buildTokenChunk(acc, historyIndexTokenMaxEntries)
	raw, err := json.Marshal(chunk)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateTokenChunk(raw, 13); err != nil {
		t.Fatalf("built v2 chunk does not validate: %v", err)
	}
	var wire map[string]json.RawMessage
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire) != 6 {
		t.Fatalf("wire keys = %v", wire)
	}
	for _, key := range []string{"v", "fields", "tokens",
		"values", "entries", "truncated"} {
		if _, ok := wire[key]; !ok {
			t.Fatalf("wire missing key %q: %s", key, raw)
		}
	}
	var entryKeys map[string]json.RawMessage
	if err := json.Unmarshal(wire["entries"], &entryKeys); err != nil {
		t.Fatal(err)
	}
	if len(entryKeys) != 7 {
		t.Fatalf("entry keys = %v", entryKeys)
	}
	for _, key := range []string{"n", "token", "field",
		"value", "kind", "count", "last"} {
		if _, ok := entryKeys[key]; !ok {
			t.Fatalf("entries missing key %q", key)
		}
	}
	var decoded idxTokenJSON
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.V != 2 || !strings.Contains(decoded.Tokens, "\n") ||
		!strings.Contains(decoded.Values, "\n") {
		t.Fatalf("dictionaries not newline-joined strings: %+v",
			decoded)
	}
	for _, dict := range [][]string{decoded.tokenList(),
		decoded.valueList()} {
		for _, s := range dict {
			if tokenValueHasControl(s) {
				t.Fatalf("control string in dictionary: %q", s)
			}
		}
	}
	for _, banned := range []string{"bad", "name", "hidden"} {
		if tokenChunkHasToken(decoded, banned) {
			t.Fatalf("control value leaked token %q", banned)
		}
	}
	// The "media" token group, best suggestions first.
	var media []idxTokenEntry
	for _, e := range idxTokenEntries(decoded) {
		if e.token == "media" {
			media = append(media, e)
		}
	}
	wantMedia := []struct{ field, value string }{
		{"rel", "qq/media.mkv"},
		{"rel", "rr/media.mkv"},
		{"rel", "aa/media.mkv"},
		{"rel", "mm/media.mkv"},
		{"rel", "zz/media-longer.mkv"},
		{"disks", "media"},
		{"share", "media"},
	}
	if len(media) != len(wantMedia) {
		t.Fatalf("media entries = %+v", media)
	}
	for i, want := range wantMedia {
		if media[i].field != want.field ||
			media[i].value != want.value {
			t.Fatalf("media entry %d = %+v, want %s/%s",
				i, media[i], want.field, want.value)
		}
	}
	// Packed columns: field/kind one byte per entry, the
	// rest narrow; last stores lastRecIdx+1.
	n := decoded.Entries.N
	width := func(name, packed string) int {
		rawCol, err := base64.StdEncoding.DecodeString(packed)
		if err != nil || n == 0 || len(rawCol)%n != 0 {
			t.Fatalf("%s column bytes %d err %v for n=%d",
				name, len(rawCol), err, n)
		}
		return len(rawCol) / n
	}
	if w := width("field", decoded.Entries.Field); w != 1 {
		t.Fatalf("field width = %d, want 1", w)
	}
	if w := width("kind", decoded.Entries.Kind); w != 1 {
		t.Fatalf("kind width = %d, want 1", w)
	}
	for name, packed := range map[string]string{
		"token": decoded.Entries.Token,
		"value": decoded.Entries.Value,
		"count": decoded.Entries.Count,
		"last":  decoded.Entries.Last,
	} {
		if w := width(name, packed); w != 1 && w != 2 && w != 4 {
			t.Fatalf("%s width = %d, want 1/2/4", name, w)
		}
	}
	lasts, _, err := unpackNarrowUnsigned(decoded.Entries.Last, n)
	if err != nil {
		t.Fatal(err)
	}
	entries := idxTokenEntries(decoded)
	for i, e := range entries {
		if int64(lasts[i]) != e.last+1 {
			t.Fatalf("entry %d stored last %d, want lastRec+1=%d",
				i, lasts[i], e.last+1)
		}
	}
}

func TestHistoryTokenChunkV2ColumnWidths(t *testing.T) {
	widthOf := func(t *testing.T, packed string, n int) int {
		t.Helper()
		raw, err := base64.StdEncoding.DecodeString(packed)
		if err != nil || len(raw)%n != 0 {
			t.Fatalf("column bytes %d err %v for n=%d",
				len(raw), err, n)
		}
		return len(raw) / n
	}
	// 300 unique identities plus one frequent value: ids,
	// count and last all exceed uint8, so 2-byte columns.
	acc := &indexTableAccum{}
	for i := 0; i < 300; i++ {
		acc.rows = append(acc.rows, tokenTestRow(
			phpPairOf("share", phpStringVal(
				fmt.Sprintf("share%03d", i))),
			phpPairOf("user", phpStringVal("frequent"))))
		acc.recIdx = append(acc.recIdx, int64(i))
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	chunk := buildTokenChunk(acc, historyIndexTokenMaxEntries)
	raw, _ := json.Marshal(chunk)
	if err := validateTokenChunk(raw, 300); err != nil {
		t.Fatalf("2-byte chunk does not validate: %v", err)
	}
	n := chunk.Entries.N
	for name, packed := range map[string]string{
		"token": chunk.Entries.Token,
		"value": chunk.Entries.Value,
		"count": chunk.Entries.Count,
		"last":  chunk.Entries.Last,
	} {
		if w := widthOf(t, packed, n); w != 2 {
			t.Fatalf("%s width = %d, want 2 (n=%d)", name, w, n)
		}
	}
	if w := widthOf(t, chunk.Entries.Field, n); w != 1 {
		t.Fatalf("field width = %d, want 1", w)
	}
	// Past 65,535 ids the id columns widen to 4 bytes;
	// count/last stay narrow.
	acc = &indexTableAccum{}
	for i := 0; i < 66000; i++ {
		acc.rows = append(acc.rows, tokenTestRow(
			phpPairOf("share", phpStringVal(
				fmt.Sprintf("share%06d", i)))))
		acc.recIdx = append(acc.recIdx, 0)
		acc.rowIdx = append(acc.rowIdx, 0)
	}
	chunk = buildTokenChunk(acc, historyIndexTokenMaxEntries)
	raw, _ = json.Marshal(chunk)
	if err := validateTokenChunk(raw, 1); err != nil {
		t.Fatalf("4-byte chunk does not validate: %v", err)
	}
	n = chunk.Entries.N
	if w := widthOf(t, chunk.Entries.Token, n); w != 4 {
		t.Fatalf("token width = %d, want 4 (n=%d)", w, n)
	}
	if w := widthOf(t, chunk.Entries.Value, n); w != 4 {
		t.Fatalf("value width = %d, want 4 (n=%d)", w, n)
	}
	if w := widthOf(t, chunk.Entries.Count, n); w != 1 {
		t.Fatalf("count width = %d, want 1", w)
	}
	if w := widthOf(t, chunk.Entries.Last, n); w != 1 {
		t.Fatalf("last width = %d, want 1", w)
	}
}

func TestValidateTokenChunkV2(t *testing.T) {
	base := func() tokenChunkPayload {
		return tokenChunkPayload{
			V:      2,
			Fields: []string{"rel", "share"},
			Tokens: "aa\nbb",
			Values: "aa\nbb",
			Entries: tokenChunkEntries{
				N:     2,
				Token: packNarrowUnsigned([]uint64{0, 1}),
				Field: packTokenU8([]uint64{0, 1}),
				Value: packNarrowUnsigned([]uint64{0, 1}),
				Kind:  packTokenU8([]uint64{1, 2}),
				Count: packNarrowUnsigned([]uint64{1, 1}),
				Last:  packNarrowUnsigned([]uint64{1, 2}),
			},
		}
	}
	marshal := func(c tokenChunkPayload) []byte {
		raw, err := json.Marshal(c)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	if err := validateTokenChunk(marshal(base()), 2); err != nil {
		t.Fatalf("base v2 chunk rejected: %v", err)
	}
	empty := tokenChunkPayload{V: 2, Fields: []string{}}
	if err := validateTokenChunk(marshal(empty), 0); err != nil {
		t.Fatalf("empty v2 chunk rejected: %v", err)
	}
	// Kind priority within identical keys: identity before
	// token validates, the reverse does not (below).
	kindOrder := base()
	kindOrder.Fields = []string{"rel"}
	kindOrder.Tokens, kindOrder.Values = "aa", "aa"
	kindOrder.Entries.Field = packTokenU8([]uint64{0, 0})
	kindOrder.Entries.Token = packNarrowUnsigned([]uint64{0, 0})
	kindOrder.Entries.Value = packNarrowUnsigned([]uint64{0, 0})
	kindOrder.Entries.Kind = packTokenU8([]uint64{2, 0})
	kindOrder.Entries.Last = packNarrowUnsigned([]uint64{1, 1})
	if err := validateTokenChunk(marshal(kindOrder), 1); err != nil {
		t.Fatalf("identity-before-token rejected: %v", err)
	}

	mutate := func(fn func(*tokenChunkPayload)) []byte {
		c := base()
		fn(&c)
		return marshal(c)
	}
	cases := map[string][]byte{
		"v1 shape": []byte(`{"v":1,"fields":["rel"],` +
			`"tokens":["aa"],"values":["aa"],` +
			`"entries":[[0,0,0,1,1,0]],"truncated":false}`),
		"v1 version": mutate(func(c *tokenChunkPayload) {
			c.V = 1
		}),
		"unknown key": []byte(strings.Replace(
			string(marshal(base())), `"truncated":false}`,
			`"truncated":false,"extra":1}`, 1)),
		"missing truncated": []byte(strings.Replace(
			string(marshal(base())), `,"truncated":false}`,
			`}`, 1)),
		"trailing data": append(marshal(base()), []byte(" {}")...),
		"unsorted tokens": mutate(func(c *tokenChunkPayload) {
			c.Tokens = "bb\naa"
		}),
		"duplicate values": mutate(func(c *tokenChunkPayload) {
			c.Values = "aa\naa"
		}),
		"empty dictionary entry": mutate(
			func(c *tokenChunkPayload) {
				c.Tokens = "aa\n\nbb"
			}),
		"control value": mutate(func(c *tokenChunkPayload) {
			c.Values = "aa\nb\tb"
		}),
		"redacted value": mutate(func(c *tokenChunkPayload) {
			c.Values = "[REDACTED]\nbb"
		}),
		"unsuggestable field": mutate(
			func(c *tokenChunkPayload) {
				c.Fields = []string{"rel", "secret"}
			}),
		"bad base64": mutate(func(c *tokenChunkPayload) {
			c.Entries.Token = "!!!"
		}),
		"non-canonical base64": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Token = strings.TrimRight(
					c.Entries.Token, "=")
			}),
		"field column short": mutate(func(c *tokenChunkPayload) {
			c.Entries.Field = packTokenU8([]uint64{0})
		}),
		"non-narrow token width": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Token = packBase64(
					[]byte{0, 0, 1, 0})
			}),
		"width three": mutate(func(c *tokenChunkPayload) {
			c.Entries.Token = packBase64(
				[]byte{0, 0, 0, 1, 0, 0})
		}),
		"n mismatch": mutate(func(c *tokenChunkPayload) {
			c.Entries.N = 3
		}),
		"n over cap": mutate(func(c *tokenChunkPayload) {
			c.Entries.N = historyIndexTokenMaxEntries + 1
		}),
		"token id out of range": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Token =
					packNarrowUnsigned([]uint64{0, 2})
			}),
		"field id out of range": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Field = packTokenU8([]uint64{0, 2})
			}),
		"value id out of range": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Value =
					packNarrowUnsigned([]uint64{0, 2})
			}),
		"kind out of range": mutate(func(c *tokenChunkPayload) {
			c.Entries.Kind = packTokenU8([]uint64{1, 3})
		}),
		"count zero": mutate(func(c *tokenChunkPayload) {
			c.Entries.Count =
				packNarrowUnsigned([]uint64{0, 1})
		}),
		"last zero": mutate(func(c *tokenChunkPayload) {
			c.Entries.Last =
				packNarrowUnsigned([]uint64{0, 2})
		}),
		"last beyond records": mutate(
			func(c *tokenChunkPayload) {
				c.Entries.Last =
					packNarrowUnsigned([]uint64{1, 3})
			}),
		"duplicate tuple": mutate(func(c *tokenChunkPayload) {
			c.Entries.Token =
				packNarrowUnsigned([]uint64{0, 0})
			c.Entries.Field = packTokenU8([]uint64{0, 0})
			c.Entries.Value =
				packNarrowUnsigned([]uint64{0, 0})
			c.Entries.Kind = packTokenU8([]uint64{1, 1})
			c.Entries.Count =
				packNarrowUnsigned([]uint64{2, 1})
			c.Entries.Last =
				packNarrowUnsigned([]uint64{1, 1})
		}),
		"token order": mutate(func(c *tokenChunkPayload) {
			c.Entries.Token =
				packNarrowUnsigned([]uint64{1, 0})
			c.Entries.Field = packTokenU8([]uint64{1, 0})
			c.Entries.Value =
				packNarrowUnsigned([]uint64{1, 0})
			c.Entries.Kind = packTokenU8([]uint64{2, 1})
		}),
		"count ascending within token": mutate(
			func(c *tokenChunkPayload) {
				c.Fields = []string{"rel"}
				c.Tokens = "aa"
				c.Entries.Token =
					packNarrowUnsigned([]uint64{0, 0})
				c.Entries.Field = packTokenU8([]uint64{0, 0})
				c.Entries.Kind = packTokenU8([]uint64{1, 1})
				c.Entries.Count =
					packNarrowUnsigned([]uint64{1, 2})
				c.Entries.Last =
					packNarrowUnsigned([]uint64{1, 1})
			}),
		"kind priority reversed": mutate(
			func(c *tokenChunkPayload) {
				c.Fields = []string{"rel"}
				c.Tokens, c.Values = "aa", "aa"
				c.Entries.Token =
					packNarrowUnsigned([]uint64{0, 0})
				c.Entries.Field = packTokenU8([]uint64{0, 0})
				c.Entries.Value =
					packNarrowUnsigned([]uint64{0, 0})
				c.Entries.Kind = packTokenU8([]uint64{0, 2})
				c.Entries.Last =
					packNarrowUnsigned([]uint64{1, 1})
			}),
		"unreferenced dictionary": mutate(
			func(c *tokenChunkPayload) {
				c.Fields = []string{"rel"}
				c.Tokens = "aa\nbb\ncc"
				c.Values = "aa\nbb\ncc"
				c.Entries = tokenChunkEntries{
					N: 3,
					Token: packNarrowUnsigned(
						[]uint64{0, 1, 1}),
					Field: packTokenU8([]uint64{0, 0, 0}),
					Value: packNarrowUnsigned(
						[]uint64{0, 1, 2}),
					Kind: packTokenU8([]uint64{1, 1, 1}),
					Count: packNarrowUnsigned(
						[]uint64{3, 2, 1}),
					Last: packNarrowUnsigned(
						[]uint64{1, 1, 1}),
				}
			}),
	}
	for name, raw := range cases {
		if err := validateTokenChunk(raw, 2); err == nil {
			t.Errorf("%s: invalid chunk accepted: %s", name, raw)
		}
	}
}

func TestHistoryIndexTokenChunksFormatAliasPrivacy(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.010.jsonl"
	rec := idxRecord(
		`"disks":[{"device":"disk1","read_mbs":1.5}],` +
			`"reads":[{"rel":"media/secret.mkv","share":"media","disks":["disk1"],"sources":["SMB 192.0.2.9 (alex)"],"reads":10}],` +
			`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5}],` +
			`"smb_open":[{"client":"192.0.2.9","user":"alex","share":"media","rel":"secret.mkv","access":"R","pid":42}],` +
			`"metadata":[{"time":"2026-12-23T11:59:59Z","type":"rename","old":"media/a.mkv","new":"media/b.mkv","disk":"disk1","share":"media","source":"shfs (share)","pid":9,"count":2}],` +
			`"overflow":[{"disk":"disk1","process":"smbd[42]","pid":42,"dir":"media/sub","reads":3,"events":5}],`)
	header, payload := buildIdx(t, dir, name,
		[]string{rec, rec})
	if header.Version != 2 || len(header.Chunks) != 29 {
		t.Fatalf("header version/chunks = %d/%d",
			header.Version, len(header.Chunks))
	}
	for _, key := range historyIndexChunkKeys() {
		if _, ok := header.Chunks[key]; !ok {
			t.Fatalf("missing chunk %s", key)
		}
	}
	nativeReads := payload.TokensNative["reads"]
	if e, ok := findTokenEntry(nativeReads, "secret",
		"rel", "media/secret.mkv",
		historyTokenKindToken); !ok || e.count != 2 ||
		e.last != 1 {
		t.Fatalf("native secret token = %+v ok=%v", e, ok)
	}
	if _, ok := findTokenEntry(nativeReads,
		"media/secret.mkv", "rel", "media/secret.mkv",
		historyTokenKindValue); !ok {
		t.Fatal("native value entry missing")
	}
	if _, ok := findTokenEntry(nativeReads, "media",
		"share", "media", historyTokenKindIdentity); !ok {
		t.Fatal("native share identity missing")
	}
	if _, ok := findTokenEntry(nativeReads,
		"smb 192.0.2.9 (alex)", "sources",
		"SMB 192.0.2.9 (alex)",
		historyTokenKindIdentity); !ok {
		t.Fatal("native source identity missing")
	}
	// Aggregate chunks: no filename tokens/values/fields,
	// identities that aggregate rows show remain.
	aggReads := payload.TokensAggregate["reads"]
	if aggReads.Same != "" {
		t.Fatal("aggregate reads token chunk aliased")
	}
	for _, banned := range []string{"secret", "secret.mkv",
		"mkv", "media/secret.mkv"} {
		if tokenChunkHasToken(aggReads, banned) {
			t.Fatalf("aggregate reads leaked token %q", banned)
		}
	}
	if tokenChunkHasField(aggReads, "rel") {
		t.Fatalf("aggregate reads kept rel field: %v",
			aggReads.Fields)
	}
	if _, ok := findTokenEntry(aggReads, "media", "share",
		"media", historyTokenKindIdentity); !ok {
		t.Fatal("aggregate share identity missing")
	}
	aggMeta := payload.TokensAggregate["metadata"]
	for _, banned := range []string{"a.mkv", "b.mkv", "mkv"} {
		if tokenChunkHasToken(aggMeta, banned) {
			t.Fatalf("aggregate metadata leaked %q", banned)
		}
	}
	if _, ok := findTokenEntry(aggMeta, "rename", "type",
		"rename", historyTokenKindIdentity); !ok {
		t.Fatal("aggregate type identity missing")
	}
	aggSMB := payload.TokensAggregate["smb"]
	if tokenChunkHasToken(aggSMB, "secret") ||
		tokenChunkHasField(aggSMB, "rel") {
		t.Fatal("aggregate smb leaked filename")
	}
	for field, value := range map[string]string{
		"client": "192.0.2.9", "user": "alex",
		"access": "R",
	} {
		if _, ok := findTokenEntry(aggSMB,
			strings.ToLower(value), field, value,
			historyTokenKindIdentity); !ok {
			t.Fatalf("aggregate smb %s identity missing",
				field)
		}
	}
	aggOv := payload.TokensAggregate["overflow"]
	if tokenChunkHasToken(aggOv, "sub") ||
		tokenChunkHasField(aggOv, "dir") {
		t.Fatal("aggregate overflow leaked dir")
	}
	if _, ok := findTokenEntry(aggOv, "smbd (smb client)",
		"process", "smbd (SMB client)",
		historyTokenKindIdentity); !ok {
		t.Fatal("aggregate overflow process identity missing")
	}
	// Disks table identical across sets: token chunk aliases.
	if got := payload.TokensAggregate["disks"].Same; got !=
		"tokens.native.disks" {
		t.Fatalf("aggregate disks token alias = %q", got)
	}
	if _, ok := findTokenEntry(payload.TokensNative["disks"],
		"disk1", "device", "disk1",
		historyTokenKindIdentity); !ok {
		t.Fatal("disk device identity missing")
	}
	// Processes differ across sets (detail), so no alias and
	// each set carries its own detail token.
	if payload.TokensAggregate["processes"].Same != "" ||
		!tokenChunkHasToken(
			payload.TokensNative["processes"], "full") ||
		!tokenChunkHasToken(
			payload.TokensAggregate["processes"],
			"aggregate") {
		t.Fatal("process token sets not separate")
	}
	// Deterministic: rebuilding the same segment elsewhere
	// yields identical sidecar bytes.
	dir2 := t.TempDir()
	buildIdx(t, dir2, name, []string{rec, rec})
	a, _ := os.ReadFile(historyIndexPath(dir, name))
	b, _ := os.ReadFile(historyIndexPath(dir2, name))
	if !bytes.Equal(a, b) {
		t.Fatal("sidecar build not deterministic")
	}
}

func TestHistoryIndexTokenAggregateOnlyPrivacy(t *testing.T) {
	dir := t.TempDir()
	name := "segment-20261223T120000.011.jsonl"
	rec := idxRecord(
		`"aggregate_only":true,` +
			`"file_agg":[{"disk":"disk1","dir":"read","share":"media","source":"smbd","files":3,"events":9}],` +
			`"meta_agg":[{"disk":"disk1","type":"create","source":"shfs (share)","pid":9,"count":4}],` +
			`"smb_agg":{"R":2},` +
			`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5,"aggregate":true}],` +
			`"overflow":[{"disk":"disk1","process":"rsync","pid":7,"events":2,"aggregate":true}],` +
			`"disks":[{"device":"disk1","read_mbs":1.5}],`)
	_, payload := buildIdx(t, dir, name, []string{rec, rec})
	// Capture/aggregate rows are redacted, so no filename
	// token exists in either set to suggest.
	for _, set := range []map[string]idxTokenJSON{
		payload.TokensNative, payload.TokensAggregate} {
		for table, chunk := range set {
			for _, banned := range []string{"secret", "mkv",
				"redacted"} {
				if tokenChunkHasToken(chunk, banned) {
					t.Fatalf("%s token chunk leaked %q",
						table, banned)
				}
			}
			for _, field := range []string{"rel", "path",
				"old", "new"} {
				if tokenChunkHasField(chunk, field) {
					t.Fatalf("%s token chunk kept %s",
						table, field)
				}
			}
		}
	}
	if _, ok := findTokenEntry(payload.TokensNative["reads"],
		"media", "share", "media",
		historyTokenKindIdentity); !ok {
		t.Fatal("aggregate-only share identity missing")
	}
	// Identical aggregate tables alias their token chunks;
	// processes (aggregate merge adds rate fields) does not,
	// even though its tokens happen to match.
	for _, table := range []string{"reads", "writes",
		"metadata", "smb", "overflow", "disks"} {
		if got := payload.TokensAggregate[table].Same; got !=
			"tokens.native."+table {
			t.Errorf("aggregate %s token alias = %q",
				table, got)
		}
	}
	if got := payload.TokensAggregate["processes"].Same; got != "" {
		t.Fatalf("processes token chunk aliased: %q", got)
	}
}

func TestHistoryIndexOldVersionRebuildsViaBackfill(t *testing.T) {
	dir := t.TempDir()
	rec := idxRecord(`"reads":[{"rel":"media/a.mkv","reads":1}],`)
	sealed := "segment-20261223T110000.001.jsonl"
	active := "segment-20261223T120000.001.jsonl"
	writeIdxSegment(t, dir, sealed, []string{rec})
	writeIdxSegment(t, dir, active, []string{rec})
	if _, err := buildHistoryIndex(dir, sealed); err != nil {
		t.Fatal(err)
	}
	// Downgrade the header to v1 in place (same length).
	idxPath := historyIndexPath(dir, sealed)
	data, err := os.ReadFile(idxPath)
	if err != nil {
		t.Fatal(err)
	}
	data = bytes.Replace(data, []byte(`"version":2`),
		[]byte(`"version":1`), 1)
	if err := os.WriteFile(idxPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	segInfo, _ := os.Stat(filepath.Join(dir, sealed))
	if historyIndexHeaderValid(dir, sealed, segInfo.Size(),
		segInfo.ModTime().Unix()) {
		t.Fatal("v1 sidecar header accepted")
	}
	m := newRetainedManager(retainedConfig{})
	segs, err := m.scanSegments(dir)
	if err != nil {
		t.Fatal(err)
	}
	state := indexBackfillState{builder: newFastIndexBuilder(t)}
	if !state.backfillOne(dir, segs) {
		t.Fatal("backfill did not enqueue v1 rebuild")
	}
	waitBuilderIdle(t, state.builder)
	header, _ := readSidecar(t, dir, sealed)
	if header.Version != 2 || len(header.Chunks) != 29 {
		t.Fatalf("rebuilt header = v%d chunks=%d",
			header.Version, len(header.Chunks))
	}
	if err := validateHistoryIndex(dir, sealed,
		segInfo.Size(), segInfo.ModTime().Unix()); err != nil {
		t.Fatal(err)
	}
}

var tokenChunkSink tokenChunkPayload
var sidecarSink historyIndexResult

// BenchmarkHistoryTokenChunk mirrors the synthetic segment
// behind the v2 packing: 1,000 records x 4 reads, 4,000
// unique paths (the v1 JSON-array chunk measured ~1.12 MB,
// ~220 KB gzipped, and PHP suggest got through only ~2 such
// segments in its 240 ms budget). json_B/gzip_B report the
// packed chunk size per segment; gzip is BestSpeed, the
// level the builder writes.
func BenchmarkHistoryTokenChunk(b *testing.B) {
	acc := &indexTableAccum{}
	for i := 0; i < 4000; i++ {
		acc.rows = append(acc.rows, tokenTestRow(
			phpPairOf("rel", phpStringVal(fmt.Sprintf(
				"media/Title %d/movie-%d.mkv", i, i))),
			phpPairOf("share", phpStringVal("media")),
			phpPairOf("disks",
				phpStringListVal([]string{"disk1"})),
			phpPairOf("sources", phpStringListVal(
				[]string{"SMB 192.0.2.9 (alex)"})),
			phpPairOf("direction", phpStringVal("read")),
			phpPairOf("detail", phpStringVal("full")),
		))
		acc.recIdx = append(acc.recIdx, int64(i/4))
		acc.rowIdx = append(acc.rowIdx, int64(i%4))
	}
	chunk := buildTokenChunk(acc, historyIndexTokenMaxEntries)
	raw, err := json.Marshal(chunk)
	if err != nil {
		b.Fatal(err)
	}
	var compressed bytes.Buffer
	gz, err := gzip.NewWriterLevel(&compressed, gzip.BestSpeed)
	if err != nil {
		b.Fatal(err)
	}
	if _, err := gz.Write(raw); err != nil {
		b.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		b.Fatal(err)
	}
	b.Logf("token chunk: entries=%d tokens=%d values=%d "+
		"json=%dB gzip=%dB", chunk.Entries.N,
		len(splitTokenDictionary(chunk.Tokens)),
		len(splitTokenDictionary(chunk.Values)),
		len(raw), compressed.Len())
	b.ReportMetric(float64(len(raw)), "json_B")
	b.ReportMetric(float64(compressed.Len()), "gzip_B")
	b.ReportMetric(float64(chunk.Entries.N), "entries")
	b.ReportAllocs()
	b.SetBytes(int64(len(raw)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		chunk := buildTokenChunk(acc,
			historyIndexTokenMaxEntries)
		raw, err := json.Marshal(chunk)
		if err != nil {
			b.Fatal(err)
		}
		tokenChunkSink = chunk
		_ = raw
	}
}

func BenchmarkBuildHistoryIndex(b *testing.B) {
	dir := b.TempDir()
	name := "segment-20261223T120000.001.jsonl"
	line := `{"v":1,"time":"2026-12-23T12:00:00.500Z",` +
		`"window_sec":2,"sequence":7,` +
		`"correlation_id":"abc-123",` +
		`"reads":[{"rel":"media/Title 42/movie-42.mkv","share":"media","disks":["disk1"],"sources":["smbd"],"reads":10}],` +
		`"writes":[{"rel":"media/new.mkv","share":"media","disks":["cache"],"sources":["smbd"],"writes":4}],` +
		`"processes":[{"comm":"smbd","pid":42,"count":2,"read_mbs":1.5}],` +
		`"smb_open":[{"client":"192.0.2.9","user":"alex","share":"media","rel":"movie-42.mkv","access":"R","pid":42}],` +
		`"disks":[{"device":"disk1","read_mbs":1.5}],` +
		`"pad":"` + strings.Repeat("x", 3000) + `"}`
	lines := make([]string, 1000)
	for i := range lines {
		lines[i] = line
	}
	content := strings.Join(lines, "\n") + "\n"
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		b.Fatal(err)
	}
	mtime := time.Date(2026, 12, 23, 12, 30, 0, 0, time.UTC)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		b.Fatal(err)
	}
	result, err := buildHistoryIndex(dir, name)
	if err != nil || !result.Built {
		b.Fatalf("setup build: %+v err=%v", result, err)
	}
	b.ReportAllocs()
	b.SetBytes(int64(len(content)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		result, err := buildHistoryIndex(dir, name)
		if err != nil || !result.Built {
			b.Fatalf("build: %+v err=%v", result, err)
		}
		sidecarSink = result
	}
}
