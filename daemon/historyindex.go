package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

// History sidecar index (feature/history-index): a disposable
// columnar cache beside each sealed JSONL segment, written by
// the daemon and read by PHP. The segment remains the source of
// truth; any doubt about a sidecar means PHP scans the segment
// exactly as before. Format v2 (PHP must match exactly); v1
// sidecars are invalid and rebuilt by backfill:
//
//	File: <segment>.jsonl.idx, mode 0600, written via
//	<segment>.jsonl.idx.tmp + fsync + rename + directory fsync.
//	Line 1: compact JSON header, then '\n':
//	  {"magic":"IOLENSIDX","version":2,"segment":<name>,
//	   "segment_size":<bytes>,"segment_mtime":<unix seconds>,
//	   "record_count":<n>,"payload_bytes":<n>,
//	   "payload_encoding":"gzip-chunks",
//	   "chunks":{<key>:{"o":<off>,"l":<len>,"crc32b":<hex>}
//	             |{"same":<key>},...},
//	   "counts":{"native":{<table>:<rows>,...},
//	             "aggregate":{<table>:<rows>,...}}}
//	crc32b is PHP hash('crc32b', chunk): IEEE CRC-32 over the
//	gzip chunk bytes. The payload is the rest of the file (no
//	trailing newline); payload_bytes must equal the remaining
//	byte count, chunk offsets are payload-relative, and the
//	segment size+mtime-seconds must match or it is stale.
//
//	Chunks (29): "records", "native.<table>",
//	"aggregate.<table>", "tokens.native.<table>" and
//	"tokens.aggregate.<table>" for tables reads,writes,
//	metadata,processes,smb,overflow,disks. Each non-alias
//	chunk is gzip(compact JSON), so PHP decompresses only
//	what a query reads. "native" rows are PHP
//	iolens_retained_rows(rec,table,false) after
//	iolens_retained_normalize_row; "aggregate" is the same
//	with forceAggregate=true. When an aggregate table is
//	identical to native (same rows, record indexes and row
//	indexes), "aggregate.<table>" is {"same":"native.<table>"}
//	and "tokens.aggregate.<table>" is
//	{"same":"tokens.native.<table>"}; PHP resolves aliases.
//	Native and aggregate token sets are otherwise built
//	separately from their own rows, so aggregate chunks carry
//	no filename tokens from redacted rows.
//
//	A table chunk is {"n":<rows>,"rec":<packed>,"row":<packed>,
//	"fields":[<field>,...],"cols":{<field>:<column>,...}}.
//	"rec" is the record index in the segment, "row" the row
//	index within that record's derived row list for the
//	table/set, so PHP can fetch the page row from JSONL by
//	(offset,row). The records chunk is the columnar record
//	directory (offset/length, capture instant, window_sec,
//	sequence, aggregate flag, correlation/boot/window
//	instants) PHP decorate consumes.
//
//	A token chunk (contract v2; v1 token chunks are invalid
//	and rebuilt) is {"v":2,"fields":[<field>,...],
//	"tokens":"<newline-joined sorted folded tokens>",
//	"values":"<newline-joined sorted unique full values>",
//	"entries":{"n":<entries>,"token":<b64 narrow ids>,
//	"field":<b64 u8 ids>,"value":<b64 narrow ids>,
//	"kind":<b64 u8>,"count":<b64 narrow unsigned>,
//	"last":<b64 narrow unsigned>},"truncated":<bool>}.
//	The packed form keeps PHP decode to one explode per
//	dictionary plus unpack per entry column, instead of
//	materializing an array per entry. Fields, tokens and
//	values are sorted bytewise and hold only entries'
//	references; an empty dictionary is "" (PHP explode of ""
//	yields [""], so PHP must special-case it to no entries).
//	"Narrow" is little-endian unsigned at the narrowest of
//	1/2/4 bytes per entry that fits the column maximum
//	(PHP: width = decoded length / n, unpack C*/v*/V*);
//	field and kind are always exactly one byte per entry.
//	"last" stores lastRecIdx+1, so 0 would decode to -1
//	(the builder never emits 0: every entry has a record).
//	Entries are sorted by tokenId, then within one token by
//	count desc, lastRecIdx desc, value byte-length asc,
//	value asc, field asc, and kind priority identity (2)
//	before value (1) before token (0), so PHP binary-searches
//	the token range and can take its best suggestions first.
//	Kind 0=token (split part or basename), 1=value (whole
//	path-like value), 2=identity (whole identity value).
//	Count is rows in the set/table where that field value
//	yields the token (array/object string leaves counted
//	once per row/value); lastRecIdx is the maximum record
//	index. Only suggestable string fields are tokenized
//	(rel/path/old/new/dir, share/client/user/comm/process/
//	disk/device/logical/disks/sources/source/type/access/
//	direction/detail); correlation/time/numeric/aggregate
//	fields and empty/"[REDACTED]" values are not. A value
//	containing an ASCII control byte (0x00-0x1F, incl.
//	newline/tab, or 0x7F) is excluded from the token chunk
//	entirely: PHP suggest rejects control values anyway, the
//	newline-joined dictionaries stay unambiguous, and exact
//	search still sees the value in the table chunk. Tokens
//	derived from kept values therefore never contain a
//	newline either.
//	Tokens split on non-alphanumerics (incl. / \ . _ - and
//	whitespace) and camelCase, Unicode-lowercased, 2..64
//	runes, at most 32 per value; whole-value/identity tokens
//	are folded and capped at 128 runes so long-path prefix
//	typing still matches. Entries cap at 250,000 per chunk,
//	dropping lowest-frequency token-kind entries first (then
//	value/identity only if they alone exceed the cap) and
//	setting truncated=true.
//
//	A <column> is one of:
//	  {"t":"i8"|"i16"|"i32"|"i64","d":<b64>}
//	    little-endian signed integers per row, narrowest width
//	    that fits; the width's minimum = missing, minimum+1 =
//	    explicit null (PHP: unpack C*/v*/V*/q* + sign adjust;
//	    q is machine-order, so PHP must verify little-endian
//	    and fall back to scanning otherwise)
//	  {"t":"f64","d":<b64>}  little-endian float64 per row
//	    (finite values only); +Inf = missing, -Inf = null
//	  {"t":"bool","d":<b64>} one byte per row:
//	    0=false 1=true 2=missing 3=explicit null
//	  {"t":"str","dict":[<sorted strings>],"d":<b64>}
//	    little-endian uint32 dictionary ids per row;
//	    0xFFFFFFFF = missing, 0xFFFFFFFE = explicit null
//	  {"t":"json","dict":[<sorted JSON texts>],"d":<b64>}
//	    same ids/sentinels; each dict entry is JSON text
//	    whose json_decode(...,true) is the exact PHP value
//	    (mixed-type, array/object, big-number and non-finite
//	    columns). Nulls use the sentinel, never a dict entry.
//	Base64 is standard with padding. Dictionaries are sorted
//	bytewise (Go string order). Integer syntax in the segment
//	stays integer, float syntax stays float; a column mixing
//	them (or any types) uses "json" so PHP types survive.
//
// The builder refuses (no sidecar, scan fallback) on blank,
// malformed, invalid-UTF-8, oversized (>16 MiB line, >64 MiB
// segment) or capture-time-unparseable records, and skips
// writing when the sidecar would exceed 50% of segment bytes.
// Refusal/skip removes any stale sidecar beside the segment.

const (
	historyIndexMagic   = "IOLENSIDX"
	historyIndexVersion = 2
	historyIndexSuffix  = ".idx"
	historyIndexTmpSuf  = ".idx.tmp"
	// Bounds: sealed segments rotate at <=4 MiB in production;
	// 64 MiB leaves generous legacy headroom while bounding
	// builder RAM (segment bytes + value tree + payload).
	historyIndexMaxSegmentBytes = 64 << 20
	historyIndexMaxLineBytes    = 16 << 20 // PHP retained line cap
	historyIndexMaxRecords      = 1000000
	historyIndexMaxRows         = 4000000
	historyIndexHeaderMaxBytes  = 64 << 10
	// Orphan sweep bound per backfill pass.
	historyIndexSweepLimit = 16
	// Token dictionary (word-wheel) bounds, per chunk.
	historyIndexTokenVersion       = 2
	historyIndexTokenMaxEntries    = 250000
	historyIndexTokenMinRunes      = 2
	historyIndexTokenMaxRunes      = 64
	historyIndexTokenMaxPerValue   = 32
	historyIndexValueTokenMaxRunes = 128
)

// Token entry kinds in a token chunk.
const (
	historyTokenKindToken    = 0 // split part or basename
	historyTokenKindValue    = 1 // whole path-like value
	historyTokenKindIdentity = 2 // whole identity value
)

var historyIndexTables = []string{
	"reads", "writes", "metadata", "processes", "smb",
	"overflow", "disks",
}

var errHistoryIndexRefused = errors.New("history index refused")

type historyIndexHeader struct {
	Magic        string                       `json:"magic"`
	Version      int                          `json:"version"`
	Segment      string                       `json:"segment"`
	SegmentSize  int64                        `json:"segment_size"`
	SegmentMtime int64                        `json:"segment_mtime"`
	RecordCount  int                          `json:"record_count"`
	PayloadBytes int64                        `json:"payload_bytes"`
	Encoding     string                       `json:"payload_encoding"`
	Chunks       map[string]historyIndexChunk `json:"chunks"`
	// Counts[set][table] = row count, so an unbounded
	// dropdown-count query need not load every table chunk.
	Counts map[string]map[string]int `json:"counts"`
}

// One gzip(JSON) chunk per record directory / set-table /
// set-table token dictionary, so PHP decompresses only what
// a query reads. Same aliases an aggregate chunk to its
// native counterpart when the aggregate table is identical.
type historyIndexChunk struct {
	Offset int64  `json:"o"`
	Length int64  `json:"l"`
	CRC32B string `json:"crc32b,omitempty"`
	Same   string `json:"same,omitempty"`
}

type historyIndexResult struct {
	Built   bool
	Skipped bool // >50% of segment, or empty segment
	Bytes   int64
	Records int
}

func historyIndexPath(dir, segment string) string {
	return filepath.Join(dir, segment+historyIndexSuffix)
}

// crc32b is PHP hash('crc32b', ...): standard IEEE CRC-32
// (check value for "123456789" is cbf43926).
func crc32b(data []byte) uint32 {
	return crc32.ChecksumIEEE(data)
}

// --- PHP value tree -------------------------------------------------
//
// Rows are derived by mirroring config.php
// iolens_retained_rows + iolens_retained_normalize_row over a
// generic ordered value tree, so legacy shapes and unknown
// fields survive exactly as PHP would see them. Object pair
// order is stored order; set() keeps an existing key's
// position and appends new keys, like a PHP array.

type phpKind int

const (
	phpNull phpKind = iota
	phpBool
	phpInt
	phpFloat
	phpString
	phpList
	phpObject
	// phpRawNumber is a JSON number PHP decodes to a value Go
	// int64/float64 cannot hold exactly (big integer, overflow
	// to INF, underflow): the literal is kept verbatim.
	phpRawNumber
)

type phpPair struct {
	k string
	v *phpVal
}

type phpVal struct {
	kind  phpKind
	b     bool
	i     int64
	f     float64
	s     string // string value, or raw-number literal
	lit   string // original float literal, when parsed
	list  []*phpVal
	pairs []phpPair
}

func phpBoolVal(v bool) *phpVal { return &phpVal{kind: phpBool, b: v} }
func phpIntVal(v int64) *phpVal { return &phpVal{kind: phpInt, i: v} }
func phpFloatVal(v float64) *phpVal {
	return &phpVal{kind: phpFloat, f: v}
}
func phpStringVal(v string) *phpVal { return &phpVal{kind: phpString, s: v} }
func phpNullVal() *phpVal           { return &phpVal{kind: phpNull} }
func phpObjectVal() *phpVal         { return &phpVal{kind: phpObject} }

func (o *phpVal) get(key string) *phpVal {
	if o == nil || o.kind != phpObject {
		return nil
	}
	for _, p := range o.pairs {
		if p.k == key {
			return p.v
		}
	}
	return nil
}

func (o *phpVal) set(key string, v *phpVal) {
	for i := range o.pairs {
		if o.pairs[i].k == key {
			o.pairs[i].v = v
			return
		}
	}
	o.pairs = append(o.pairs, phpPair{k: key, v: v})
}

func (o *phpVal) unset(keys ...string) {
	for _, key := range keys {
		for i := range o.pairs {
			if o.pairs[i].k == key {
				o.pairs = append(o.pairs[:i], o.pairs[i+1:]...)
				break
			}
		}
	}
}

func (o *phpVal) copyRow() *phpVal {
	cp := &phpVal{kind: phpObject,
		pairs: append([]phpPair(nil), o.pairs...)}
	return cp
}

// phpRowFromValue converts a stored value to a row object the
// way PHP sees an array: objects keep keys, lists get numeric
// keys, anything else is not an array.
func phpRowFromValue(v *phpVal) (*phpVal, bool) {
	if v == nil {
		return nil, false
	}
	switch v.kind {
	case phpObject:
		return v.copyRow(), true
	case phpList:
		row := phpObjectVal()
		for i, el := range v.list {
			row.pairs = append(row.pairs,
				phpPair{k: strconv.Itoa(i), v: el})
		}
		return row, true
	}
	return nil, false
}

// phpListValues mirrors array_values($rec[$key]) when the
// stored value is an array (list or object), else empty.
func phpListValues(v *phpVal) []*phpVal {
	if v == nil {
		return nil
	}
	switch v.kind {
	case phpList:
		return v.list
	case phpObject:
		out := make([]*phpVal, 0, len(v.pairs))
		for _, p := range v.pairs {
			out = append(out, p.v)
		}
		return out
	}
	return nil
}

func phpIsArray(v *phpVal) bool {
	return v != nil && (v.kind == phpList || v.kind == phpObject)
}

// phpEmpty mirrors PHP empty(): missing/null/false/0/0.0/""/"0"
// and empty arrays are empty.
func phpEmpty(v *phpVal) bool {
	if v == nil {
		return true
	}
	switch v.kind {
	case phpNull:
		return true
	case phpBool:
		return !v.b
	case phpInt:
		return v.i == 0
	case phpFloat:
		return v.f == 0
	case phpString:
		return v.s == "" || v.s == "0"
	case phpList:
		return len(v.list) == 0
	case phpObject:
		return len(v.pairs) == 0
	case phpRawNumber:
		return phpRawNumberZero(v.s)
	}
	return false
}

func phpRawNumberZero(lit string) bool {
	for _, c := range lit {
		if c >= '1' && c <= '9' {
			// A nonzero mantissa digit before any exponent
			// means nonzero (underflow to 0.0 in PHP still
			// counts as empty, e.g. 1e-999; check via float).
			f, err := strconv.ParseFloat(lit, 64)
			if err == nil {
				return f == 0
			}
			return f == 0
		}
		if c == 'e' || c == 'E' {
			break
		}
	}
	return true
}

func phpClampInt(f float64) int64 {
	if math.IsNaN(f) {
		return 0
	}
	if f >= 9223372036854775808.0 {
		return math.MaxInt64
	}
	if f <= -9223372036854775809.0 {
		return math.MinInt64
	}
	return int64(f)
}

// phpScanNumericPrefix parses a leading PHP numeric prefix
// ("12abc" -> 12, "  -3.5e2x" -> -350, "abc" -> no match).
func phpScanNumericPrefix(s string) (float64, bool) {
	i := 0
	for i < len(s) && strings.IndexByte(" \t\n\r\v\f", s[i]) >= 0 {
		i++
	}
	start := i
	if i < len(s) && (s[i] == '+' || s[i] == '-') {
		i++
	}
	digits := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
		digits++
	}
	if i < len(s) && s[i] == '.' {
		j := i + 1
		frac := 0
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
			frac++
		}
		if digits > 0 || frac > 0 {
			i = j
			digits += frac
		}
	}
	if digits == 0 {
		return 0, false
	}
	if i < len(s) && (s[i] == 'e' || s[i] == 'E') {
		j := i + 1
		if j < len(s) && (s[j] == '+' || s[j] == '-') {
			j++
		}
		exp := 0
		for j < len(s) && s[j] >= '0' && s[j] <= '9' {
			j++
			exp++
		}
		if exp > 0 {
			i = j
		}
	}
	f, err := strconv.ParseFloat(s[start:i], 64)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) {
			return f, true // +/-Inf or 0, as PHP floatval
		}
		return 0, false
	}
	return f, true
}

func phpIntval(v *phpVal) int64 {
	if v == nil {
		return 0
	}
	switch v.kind {
	case phpBool:
		if v.b {
			return 1
		}
		return 0
	case phpInt:
		return v.i
	case phpFloat:
		return phpClampInt(v.f)
	case phpString:
		if f, ok := phpScanNumericPrefix(v.s); ok {
			return phpClampInt(f)
		}
		return 0
	case phpRawNumber:
		f, _ := strconv.ParseFloat(v.s, 64)
		return phpClampInt(f)
	case phpList, phpObject:
		if phpEmpty(v) {
			return 0
		}
		return 1
	}
	return 0
}

func phpFloatval(v *phpVal) float64 {
	if v == nil {
		return 0
	}
	switch v.kind {
	case phpBool:
		if v.b {
			return 1
		}
		return 0
	case phpInt:
		return float64(v.i)
	case phpFloat:
		return v.f
	case phpString:
		if f, ok := phpScanNumericPrefix(v.s); ok {
			return f
		}
		return 0
	case phpRawNumber:
		f, _ := strconv.ParseFloat(v.s, 64)
		return f
	case phpList, phpObject:
		if phpEmpty(v) {
			return 0
		}
		return 1
	}
	return 0
}

var phpNumericStringRe = regexp.MustCompile(
	`^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*\z`)

func phpIsNumeric(v *phpVal) bool {
	if v == nil {
		return false
	}
	switch v.kind {
	case phpInt, phpFloat, phpRawNumber:
		return true
	case phpString:
		return phpNumericStringRe.MatchString(v.s)
	}
	return false
}

// phpStr mirrors the $str closure in iolens_retained_rows:
// the string value, or ” for anything else/missing.
func phpStr(row *phpVal, key string) string {
	if v := row.get(key); v != nil && v.kind == phpString {
		return v.s
	}
	return ""
}

// phpStringList mirrors iolens_retained_string_list.
func phpStringList(values []*phpVal) []string {
	var out []string
	seen := make(map[string]bool)
	var walk func(v *phpVal)
	walk = func(v *phpVal) {
		if v == nil {
			return
		}
		switch v.kind {
		case phpList:
			for _, el := range v.list {
				walk(el)
			}
		case phpObject:
			for _, p := range v.pairs {
				walk(p.v)
			}
		case phpString:
			s := strings.Trim(v.s, " \t\n\r\x00\v")
			if s == "" || s == "[REDACTED]" || seen[s] {
				return
			}
			seen[s] = true
			out = append(out, s)
		}
	}
	for _, v := range values {
		walk(v)
	}
	return out
}

func phpStringListVal(list []string) *phpVal {
	out := &phpVal{kind: phpList}
	for _, s := range list {
		out.list = append(out.list, phpStringVal(s))
	}
	return out
}

var phpInstantRe = regexp.MustCompile(
	`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})` +
		`(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})\n?\z`)

// phpParseInstant mirrors iolens_parse_instant, including the
// preg_match '$'-before-trailing-newline quirk.
func phpParseInstant(s string) (sec int64, nanos int, utc string, ok bool) {
	m := phpInstantRe.FindStringSubmatch(s)
	if m == nil {
		return 0, 0, "", false
	}
	atoi := func(v string) int { n, _ := strconv.Atoi(v); return n }
	year, month, day := atoi(m[1]), atoi(m[2]), atoi(m[3])
	hour, min, secOfMin := atoi(m[4]), atoi(m[5]), atoi(m[6])
	if year < 1 || month < 1 || month > 12 || day < 1 ||
		day > daysInMonth(year, month) || hour > 23 ||
		min > 59 || secOfMin > 60 {
		return 0, 0, "", false
	}
	if m[7] != "" {
		nanos, _ = strconv.Atoi(m[7] + strings.Repeat("0", 9-len(m[7])))
	}
	offset := int64(0)
	if m[8] != "Z" {
		oh, om := atoi(m[8][1:3]), atoi(m[8][4:6])
		if oh > 14 || om > 59 {
			return 0, 0, "", false
		}
		offset = int64(oh*3600 + om*60)
		if m[8][0] == '-' {
			offset = -offset
		}
	}
	sec = time.Date(year, time.Month(month), day, hour, min,
		secOfMin, 0, time.UTC).Unix() - offset
	return sec, nanos, phpFormatInstantUTC(sec, nanos), true
}

func daysInMonth(year, month int) int {
	switch month {
	case 2:
		if year%4 == 0 && (year%100 != 0 || year%400 == 0) {
			return 29
		}
		return 28
	case 4, 6, 9, 11:
		return 30
	}
	return 31
}

func phpFormatInstantUTC(sec int64, nanos int) string {
	base := time.Unix(sec, 0).UTC().Format("2006-01-02T15:04:05")
	if nanos <= 0 {
		return base + "Z"
	}
	frac := strings.TrimRight(fmt.Sprintf("%09d", nanos), "0")
	return base + "." + frac + "Z"
}

var phpSurrogateEscapeRe = regexp.MustCompile(
	`\\u[dD][89aAbB][0-9a-fA-F]{2}`)

var phpCorrelationRe = regexp.MustCompile(
	`^[A-Za-z0-9][A-Za-z0-9._:-]*\n?\z`)

func phpValidCorrelationID(v *phpVal) bool {
	return v != nil && v.kind == phpString && v.s != "" &&
		len(v.s) <= 128 && phpCorrelationRe.MatchString(v.s)
}

// parsePHPValue decodes one JSON value into the ordered tree.
// Depth is bounded like PHP json_decode's default 512.
func parsePHPValue(dec *json.Decoder, depth int) (*phpVal, error) {
	if depth > 512 {
		return nil, fmt.Errorf("JSON nesting too deep")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := phpObjectVal()
			for dec.More() {
				kt, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, _ := kt.(string)
				val, err := parsePHPValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				obj.set(key, val) // duplicate: last wins, first position
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return obj, nil
		case '[':
			list := &phpVal{kind: phpList}
			for dec.More() {
				val, err := parsePHPValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				list.list = append(list.list, val)
			}
			if _, err := dec.Token(); err != nil {
				return nil, err
			}
			return list, nil
		}
		return nil, fmt.Errorf("unexpected delimiter %q", t)
	case bool:
		return phpBoolVal(t), nil
	case string:
		return phpStringVal(t), nil
	case nil:
		return phpNullVal(), nil
	case json.Number:
		return phpNumberVal(string(t)), nil
	case float64:
		return phpFloatVal(t), nil
	}
	return nil, fmt.Errorf("unexpected JSON token %T", tok)
}

func phpNumberVal(lit string) *phpVal {
	if !strings.ContainsAny(lit, ".eE") {
		if n, err := strconv.ParseInt(lit, 10, 64); err == nil {
			return phpIntVal(n)
		}
		return &phpVal{kind: phpRawNumber, s: lit}
	}
	f, err := strconv.ParseFloat(lit, 64)
	if err != nil {
		// Overflow to INF / underflow: keep the literal so
		// PHP json_decode of the dict entry reproduces it.
		return &phpVal{kind: phpRawNumber, s: lit}
	}
	return &phpVal{kind: phpFloat, f: f, lit: lit}
}

func parsePHPRecord(line []byte) (*phpVal, error) {
	dec := json.NewDecoder(bytes.NewReader(line))
	dec.UseNumber()
	rec, err := parsePHPValue(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		if err == nil {
			return nil, fmt.Errorf("trailing data after record")
		}
		return nil, err
	}
	if rec.kind != phpObject {
		return nil, fmt.Errorf("record is not a JSON object")
	}
	return rec, nil
}

func phpValEqual(a, b *phpVal) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.kind != b.kind {
		return false
	}
	switch a.kind {
	case phpNull:
		return true
	case phpBool:
		return a.b == b.b
	case phpInt:
		return a.i == b.i
	case phpFloat:
		return math.Float64bits(a.f) == math.Float64bits(b.f)
	case phpString, phpRawNumber:
		return a.s == b.s
	case phpList:
		if len(a.list) != len(b.list) {
			return false
		}
		for i := range a.list {
			if !phpValEqual(a.list[i], b.list[i]) {
				return false
			}
		}
		return true
	case phpObject:
		if len(a.pairs) != len(b.pairs) {
			return false
		}
		for _, p := range a.pairs {
			if !phpValEqual(p.v, b.get(p.k)) {
				return false
			}
		}
		return true
	}
	return false
}

// --- PHP row derivation mirror --------------------------------------

// phpNormalizeRow mirrors iolens_retained_normalize_row. The row
// is mutated in place; callers pass a copy.
func phpNormalizeRow(row *phpVal, table string) *phpVal {
	aggregate := !phpEmpty(row.get("aggregate"))
	row.set("aggregate", phpBoolVal(aggregate))
	detail := "full"
	if aggregate {
		detail = "aggregate"
	}
	row.set("detail", phpStringVal(detail))
	row.unset("members", "pids", "aggregate_only", "v",
		"system_noise", "overflows", "sampled_dropped",
		"reads_truncated", "writes_truncated",
		"processes_truncated", "smb_truncated",
		"metadata_truncated", "metadata_seq_from",
		"metadata_seq_to")
	for i := 0; i < len(row.pairs); {
		if strings.HasPrefix(row.pairs[i].k, "_") &&
			row.pairs[i].k != "" {
			row.pairs = append(row.pairs[:i], row.pairs[i+1:]...)
			continue
		}
		i++
	}
	row.set("disks", phpStringListVal(phpStringList([]*phpVal{
		row.get("disks"), row.get("disk"), row.get("device"),
		row.get("logical"), row.get("pool")})))
	row.unset("disk", "logical", "pool")
	if table != "disks" {
		row.unset("device")
	}
	share := ""
	if v := row.get("share"); v != nil && v.kind == phpString &&
		v.s != "[REDACTED]" {
		share = v.s
	}
	if share == "" && (table == "reads" || table == "writes" ||
		table == "metadata") {
		for _, key := range []string{"rel", "path", "new", "old"} {
			v := row.get(key)
			if v == nil || v.kind != phpString ||
				v.s == "[REDACTED]" {
				continue
			}
			if slash := strings.IndexByte(v.s, '/'); slash > 0 {
				share = v.s[:slash]
				break
			}
		}
	}
	switch table {
	case "reads", "writes", "metadata", "smb":
		row.set("share", phpStringVal(share))
	default:
		row.unset("share")
	}
	if table == "reads" || table == "writes" ||
		table == "metadata" {
		row.set("sources", phpStringListVal(phpStringList(
			[]*phpVal{row.get("sources"), row.get("source")})))
	} else {
		row.unset("sources")
	}
	row.unset("source")
	switch table {
	case "reads", "writes":
		direction := "read"
		if table == "writes" {
			direction = "write"
		}
		if v := row.get("direction"); v != nil &&
			v.kind == phpString &&
			(v.s == "read" || v.s == "write") {
			direction = v.s
		} else if v := row.get("dir"); v != nil &&
			v.kind == phpString &&
			(v.s == "read" || v.s == "write") {
			direction = v.s
		}
		row.set("direction", phpStringVal(direction))
		dirVal := row.get("dir")
		row.set("dir", phpBoolVal(dirVal != nil &&
			dirVal.kind == phpBool && dirVal.b))
		reads := phpIntval(row.get("reads"))
		writes := phpIntval(row.get("writes"))
		events := phpIntval(row.get("events"))
		if events <= 0 {
			if table == "reads" {
				events = reads
			} else {
				events = writes
			}
		}
		row.set("reads", phpIntVal(reads))
		row.set("writes", phpIntVal(writes))
		row.set("events", phpIntVal(events))
		files := phpIntval(row.get("files"))
		if files <= 0 {
			files = 1
		}
		row.set("files", phpIntVal(files))
		if v := row.get("last_seen"); v != nil &&
			v.kind != phpNull {
			if v.kind != phpString || v.s == "" ||
				strings.HasPrefix(v.s, "0001-") {
				row.unset("last_seen")
			}
		}
	case "metadata":
		row.set("dir", phpBoolVal(!phpEmpty(row.get("dir"))))
		count := phpIntval(row.get("count"))
		if count <= 0 {
			count = 1
		}
		row.set("count", phpIntVal(count))
		row.unset("direction")
	case "smb":
		for _, key := range []string{"client", "user", "access"} {
			v := row.get(key)
			s := ""
			if v != nil && v.kind == phpString &&
				v.s != "[REDACTED]" {
				s = v.s
			}
			row.set(key, phpStringVal(s))
		}
		row.set("deleted",
			phpBoolVal(!phpEmpty(row.get("deleted"))))
		count := phpIntval(row.get("count"))
		if count <= 0 {
			count = 1
		}
		row.set("count", phpIntVal(count))
		row.unset("direction")
	case "processes":
		comm := row.get("comm")
		if comm == nil || comm.kind != phpString || comm.s == "" {
			s := ""
			if v := row.get("process"); v != nil &&
				v.kind == phpString {
				s = v.s
			}
			row.set("comm", phpStringVal(s))
		}
		row.unset("process")
		count := phpIntval(row.get("count"))
		if count <= 0 {
			count = 1
		}
		row.set("count", phpIntVal(count))
		row.unset("direction", "disks")
	case "overflow":
		proc := row.get("process")
		if proc == nil || proc.kind != phpString || proc.s == "" {
			s := ""
			if v := row.get("comm"); v != nil &&
				v.kind == phpString {
				s = v.s
			}
			row.set("process", phpStringVal(s))
		}
		row.unset("comm")
		for _, key := range []string{"reads", "writes", "opens",
			"events", "distinct_refused"} {
			row.set(key, phpIntVal(phpIntval(row.get(key))))
		}
		row.set("distinct_lower_bound",
			phpBoolVal(!phpEmpty(row.get("distinct_lower_bound"))))
		row.unset("direction")
	case "disks":
		row.unset("direction")
	}
	if v := row.get("pid"); v != nil && v.kind != phpNull {
		row.set("pid", phpIntVal(phpIntval(v)))
	}
	return row
}

func phpNormalizeRows(rows []*phpVal, table string) []*phpVal {
	for _, row := range rows {
		phpNormalizeRow(row, table)
	}
	return rows
}

// phpAggMap is a PHP insertion-ordered assoc array of rows.
type phpAggMap struct {
	order []string
	rows  map[string]*phpVal
}

func newPHPAggMap() *phpAggMap {
	return &phpAggMap{rows: make(map[string]*phpVal)}
}

func (m *phpAggMap) getOrCreate(key string,
	create func() *phpVal) *phpVal {
	if row, ok := m.rows[key]; ok {
		return row
	}
	row := create()
	m.rows[key] = row
	m.order = append(m.order, key)
	return row
}

func (m *phpAggMap) values() []*phpVal {
	out := make([]*phpVal, 0, len(m.order))
	for _, key := range m.order {
		out = append(out, m.rows[key])
	}
	return out
}

func phpRowOf(pairs ...phpPair) *phpVal {
	return &phpVal{kind: phpObject, pairs: pairs}
}

func phpPairOf(k string, v *phpVal) phpPair { return phpPair{k: k, v: v} }

// phpRetainedRows mirrors iolens_retained_rows(rec, table,
// forceAggregate) including normalize. rec is not mutated.
func phpRetainedRows(rec *phpVal, table string,
	forceAggregate bool) []*phpVal {
	recordAggregate := !phpEmpty(rec.get("aggregate_only")) ||
		forceAggregate
	list := func(key string) []*phpVal {
		return phpListValues(rec.get(key))
	}
	switch table {
	case "reads", "writes":
		dir := "read"
		if table == "writes" {
			dir = "write"
		}
		agg := newPHPAggMap()
		addAgg := func(disk, share, source string,
			files, events *phpVal) {
			if share == "[REDACTED]" {
				share = ""
			}
			key := disk + "\x00" + share + "\x00" + source
			row := agg.getOrCreate(key, func() *phpVal {
				disks := []string{}
				if disk != "" {
					disks = []string{disk}
				}
				sources := []string{}
				if source != "" {
					sources = []string{source}
				}
				return phpRowOf(
					phpPairOf("aggregate", phpBoolVal(true)),
					phpPairOf("rel", phpStringVal("[REDACTED]")),
					phpPairOf("share", phpStringVal(share)),
					phpPairOf("disk", phpStringVal(disk)),
					phpPairOf("disks", phpStringListVal(disks)),
					phpPairOf("dir", phpStringVal(dir)),
					phpPairOf("direction", phpStringVal(dir)),
					phpPairOf("sources", phpStringListVal(sources)),
					phpPairOf("files", phpIntVal(0)),
					phpPairOf("events", phpIntVal(0)),
					phpPairOf("reads", phpIntVal(0)),
					phpPairOf("writes", phpIntVal(0)),
				)
			})
			row.set("files", phpIntVal(
				phpIntval(row.get("files"))+phpIntval(files)))
			row.set("events", phpIntVal(
				phpIntval(row.get("events"))+phpIntval(events)))
			row.set(table, phpIntVal(
				phpIntval(row.get(table))+phpIntval(events)))
		}
		hasFileAgg := false
		for _, a := range list("file_agg") {
			row, ok := phpRowFromValue(a)
			if !ok {
				continue
			}
			aggDir := ""
			if v := row.get("dir"); v != nil &&
				v.kind == phpString &&
				(v.s == "read" || v.s == "write") {
				aggDir = v.s
			} else if v := row.get("direction"); v != nil &&
				v.kind == phpString {
				aggDir = v.s
			}
			if aggDir != dir {
				continue
			}
			hasFileAgg = true
			sources := phpStringList([]*phpVal{
				row.get("sources"), row.get("source")})
			addAgg(phpStr(row, "disk"), phpStr(row, "share"),
				strings.Join(sources, ", "),
				row.get("files"), row.get("events"))
		}
		var out []*phpVal
		for _, raw := range list(table) {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			rowAggregate := !phpEmpty(row.get("aggregate")) ||
				phpStr(row, "rel") == "[REDACTED]"
			if hasFileAgg && rowAggregate {
				continue
			}
			if !forceAggregate {
				row.set("aggregate", phpBoolVal(rowAggregate))
				out = append(out, row)
				continue
			}
			events := phpIntval(row.get(table))
			files := int64(1)
			if rowAggregate && phpIntval(row.get("files")) > 0 {
				files = phpIntval(row.get("files"))
			}
			sources := phpStringList([]*phpVal{
				row.get("sources"), row.get("source")})
			share := phpStr(row, "share")
			if share == "" {
				normalized := phpNormalizeRow(row.copyRow(), table)
				share = phpStr(normalized, "share")
			}
			disks := phpStringList([]*phpVal{row.get("disks"),
				row.get("disk"), row.get("device")})
			if len(disks) == 0 {
				disks = []string{""}
			}
			for _, disk := range disks {
				addAgg(disk, share, strings.Join(sources, ", "),
					phpIntVal(files), phpIntVal(events))
			}
		}
		out = append(out, agg.values()...)
		return phpNormalizeRows(out, table)
	case "metadata":
		agg := newPHPAggMap()
		addAgg := func(disk, typ, share, source string,
			pid *phpVal, isDir *phpVal, count *phpVal,
			facts *phpVal) {
			if share == "[REDACTED]" {
				share = ""
			}
			pidInt := phpIntval(pid)
			dirBool := !phpEmpty(isDir)
			dirKey := "file"
			if dirBool {
				dirKey = "dir"
			}
			key := disk + "\x00" + typ + "\x00" + share + "\x00" +
				source + "\x00" + strconv.FormatInt(pidInt, 10) +
				"\x00" + dirKey
			row := agg.getOrCreate(key, func() *phpVal {
				r := phpRowOf(
					phpPairOf("aggregate", phpBoolVal(true)),
					phpPairOf("disk", phpStringVal(disk)),
					phpPairOf("type", phpStringVal(typ)),
					phpPairOf("share", phpStringVal(share)),
					phpPairOf("source", phpStringVal(source)),
					phpPairOf("pid", phpIntVal(pidInt)),
					phpPairOf("dir", phpBoolVal(dirBool)),
					phpPairOf("count", phpIntVal(0)),
				)
				if typ == "rename" {
					r.set("old", phpStringVal("[REDACTED]"))
					r.set("new", phpStringVal("[REDACTED]"))
				} else {
					r.set("path", phpStringVal("[REDACTED]"))
				}
				return r
			})
			c := phpIntval(count)
			if c <= 0 {
				c = 1
			}
			row.set("count",
				phpIntVal(phpIntval(row.get("count"))+c))
			if facts == nil {
				return
			}
			for _, tk := range []string{"event_time_first",
				"event_time_last"} {
				fv := facts.get(tk)
				if fv == nil || fv.kind != phpString {
					continue
				}
				sec, nanos, utc, ok := phpParseInstant(fv.s)
				if !ok {
					continue
				}
				existing := row.get(tk)
				replace := existing == nil
				if existing != nil &&
					existing.kind == phpString {
					es, en, _, eok := phpParseInstant(existing.s)
					if !eok || (tk == "event_time_first" &&
						(sec < es || sec == es && nanos < en)) ||
						(tk == "event_time_last" &&
							(sec > es || sec == es && nanos > en)) {
						replace = true
					}
				}
				if replace {
					row.set(tk, phpStringVal(utc))
				}
			}
			seqFirst := phpIntval(facts.get("event_sequence"))
			if seqFirst > 0 && (phpEmpty(row.get("event_sequence")) ||
				seqFirst < phpIntval(row.get("event_sequence"))) {
				row.set("event_sequence", phpIntVal(seqFirst))
			}
			seqLast := phpIntval(facts.get("event_sequence_last"))
			if seqLast > phpIntval(row.get("event_sequence_last")) {
				row.set("event_sequence_last", phpIntVal(seqLast))
			}
			if phpValidCorrelationID(
				facts.get("capture_correlation_id")) {
				row.set("capture_correlation_id",
					facts.get("capture_correlation_id"))
			}
		}
		hasMetaAgg := false
		for _, a := range list("meta_agg") {
			row, ok := phpRowFromValue(a)
			if !ok {
				continue
			}
			hasMetaAgg = true
			sources := phpStringList([]*phpVal{
				row.get("sources"), row.get("source")})
			disks := phpStringList([]*phpVal{
				row.get("disks"), row.get("disk")})
			share := phpStr(row, "share")
			if share == "" {
				normalized := phpNormalizeRow(row.copyRow(), table)
				share = phpStr(normalized, "share")
			}
			disk := ""
			if len(disks) > 0 {
				disk = disks[0]
			}
			addAgg(disk, phpStr(row, "type"), share,
				strings.Join(sources, ", "), row.get("pid"),
				row.get("dir"), row.get("count"), row)
		}
		var out []*phpVal
		for _, raw := range list("metadata") {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			rowAggregate := !phpEmpty(row.get("aggregate")) ||
				phpStr(row, "path") == "[REDACTED]" ||
				phpStr(row, "old") == "[REDACTED]" ||
				phpStr(row, "new") == "[REDACTED]"
			if hasMetaAgg && rowAggregate {
				continue
			}
			if !forceAggregate {
				row.set("aggregate", phpBoolVal(rowAggregate))
				out = append(out, row)
				continue
			}
			sources := phpStringList([]*phpVal{
				row.get("sources"), row.get("source")})
			disks := phpStringList([]*phpVal{
				row.get("disks"), row.get("disk")})
			share := phpStr(row, "share")
			if share == "" {
				normalized := phpNormalizeRow(row.copyRow(), table)
				share = phpStr(normalized, "share")
			}
			disk := ""
			if len(disks) > 0 {
				disk = disks[0]
			}
			facts := phpObjectVal()
			first := row.get("event_time_first")
			if first == nil || first.kind == phpNull {
				first = row.get("time")
			}
			facts.set("event_time_first", first)
			facts.set("event_time_last", row.get("time"))
			facts.set("event_sequence", row.get("event_sequence"))
			facts.set("event_sequence_last",
				row.get("event_sequence_last"))
			facts.set("capture_correlation_id",
				row.get("capture_correlation_id"))
			addAgg(disk, phpStr(row, "type"), share,
				strings.Join(sources, ", "), row.get("pid"),
				row.get("dir"), row.get("count"), facts)
		}
		out = append(out, agg.values()...)
		return phpNormalizeRows(out, table)
	case "smb":
		agg := newPHPAggMap()
		addAgg := func(client, user, share string, pid *phpVal,
			access string, deleted *phpVal, count *phpVal) {
			if client == "[REDACTED]" {
				client = ""
			}
			if user == "[REDACTED]" {
				user = ""
			}
			if share == "[REDACTED]" {
				share = ""
			}
			pidInt := phpIntval(pid)
			delBool := !phpEmpty(deleted)
			delKey := "open"
			if delBool {
				delKey = "deleted"
			}
			key := client + "\x00" + user + "\x00" + share +
				"\x00" + strconv.FormatInt(pidInt, 10) + "\x00" +
				access + "\x00" + delKey
			row := agg.getOrCreate(key, func() *phpVal {
				return phpRowOf(
					phpPairOf("aggregate", phpBoolVal(true)),
					phpPairOf("client", phpStringVal(client)),
					phpPairOf("user", phpStringVal(user)),
					phpPairOf("share", phpStringVal(share)),
					phpPairOf("rel", phpStringVal("[REDACTED]")),
					phpPairOf("access", phpStringVal(access)),
					phpPairOf("pid", phpIntVal(pidInt)),
					phpPairOf("deleted", phpBoolVal(delBool)),
					phpPairOf("count", phpIntVal(0)),
				)
			})
			c := phpIntval(count)
			if c <= 0 {
				c = 1
			}
			row.set("count",
				phpIntVal(phpIntval(row.get("count"))+c))
		}
		stored := rec.get("smb_agg")
		hasSMBAgg := phpIsArray(stored) && !phpEmpty(stored)
		if phpIsArray(stored) {
			if stored.kind == phpObject {
				for _, p := range stored.pairs {
					if row, ok := phpRowFromValue(p.v); ok {
						addAgg(phpStr(row, "client"),
							phpStr(row, "user"),
							phpStr(row, "share"),
							row.get("pid"),
							phpStr(row, "access"),
							row.get("deleted"),
							row.get("count"))
					} else {
						// Legacy access-count map {"R":2}.
						addAgg("", "", "", nil, p.k, nil, p.v)
					}
				}
			} else {
				for i, v := range stored.list {
					if row, ok := phpRowFromValue(v); ok {
						addAgg(phpStr(row, "client"),
							phpStr(row, "user"),
							phpStr(row, "share"),
							row.get("pid"),
							phpStr(row, "access"),
							row.get("deleted"),
							row.get("count"))
					} else {
						addAgg("", "", "", nil,
							strconv.Itoa(i), nil, v)
					}
				}
			}
		}
		var out []*phpVal
		for _, raw := range list("smb_open") {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			rowAggregate := !phpEmpty(row.get("aggregate")) ||
				phpStr(row, "rel") == "[REDACTED]"
			if hasSMBAgg && rowAggregate {
				continue
			}
			if !forceAggregate {
				row.set("aggregate", phpBoolVal(rowAggregate))
				out = append(out, row)
				continue
			}
			count := int64(1)
			if rowAggregate && phpIntval(row.get("count")) > 0 {
				count = phpIntval(row.get("count"))
			}
			addAgg(phpStr(row, "client"), phpStr(row, "user"),
				phpStr(row, "share"), row.get("pid"),
				phpStr(row, "access"), row.get("deleted"),
				phpIntVal(count))
		}
		out = append(out, agg.values()...)
		return phpNormalizeRows(out, table)
	case "processes":
		if !forceAggregate {
			var out []*phpVal
			for _, raw := range list("processes") {
				row, ok := phpRowFromValue(raw)
				if !ok {
					continue
				}
				row.set("aggregate", phpBoolVal(
					recordAggregate ||
						!phpEmpty(row.get("aggregate"))))
				out = append(out, row)
			}
			return phpNormalizeRows(out, table)
		}
		byProc := newPHPAggMap()
		for _, raw := range list("processes") {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			comm := phpStr(row, "comm")
			pid := phpIntval(row.get("pid"))
			key := comm + "\x00" + strconv.FormatInt(pid, 10)
			aggRow := byProc.getOrCreate(key, func() *phpVal {
				return phpRowOf(
					phpPairOf("comm", phpStringVal(comm)),
					phpPairOf("pid", phpIntVal(pid)),
					phpPairOf("count", phpIntVal(0)),
					phpPairOf("read_mbs", phpFloatVal(0)),
					phpPairOf("write_mbs", phpFloatVal(0)),
					phpPairOf("block_read_mbs", phpFloatVal(0)),
					phpPairOf("block_write_mbs", phpFloatVal(0)),
					phpPairOf("aggregate", phpBoolVal(true)),
				)
			})
			count := phpIntval(row.get("count"))
			if count <= 0 {
				count = 1
			}
			aggRow.set("count", phpIntVal(
				phpIntval(aggRow.get("count"))+count))
			for _, k := range []string{"read_mbs", "write_mbs",
				"block_read_mbs", "block_write_mbs"} {
				aggRow.set(k, phpFloatVal(
					phpFloatval(aggRow.get(k))+
						phpFloatval(row.get(k))))
			}
		}
		return phpNormalizeRows(byProc.values(), table)
	case "overflow":
		if !forceAggregate {
			var out []*phpVal
			for _, raw := range list("overflow") {
				row, ok := phpRowFromValue(raw)
				if !ok {
					continue
				}
				aggregate := recordAggregate ||
					!phpEmpty(row.get("aggregate"))
				row.set("aggregate", phpBoolVal(aggregate))
				if aggregate {
					row.set("dir", phpStringVal("[REDACTED]"))
				}
				out = append(out, row)
			}
			return phpNormalizeRows(out, table)
		}
		merged := newPHPAggMap()
		for _, raw := range list("overflow") {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			proc := phpStr(row, "process")
			if strings.HasPrefix(proc, "smbd[") {
				proc = "smbd (SMB client)"
			}
			disk := phpStr(row, "disk")
			pid := phpIntval(row.get("pid"))
			key := disk + "\x00" + proc + "\x00" +
				strconv.FormatInt(pid, 10)
			aggRow := merged.getOrCreate(key, func() *phpVal {
				return phpRowOf(
					phpPairOf("disk", phpStringVal(disk)),
					phpPairOf("process", phpStringVal(proc)),
					phpPairOf("pid", phpIntVal(pid)),
					phpPairOf("dir", phpStringVal("[REDACTED]")),
					phpPairOf("reads", phpIntVal(0)),
					phpPairOf("writes", phpIntVal(0)),
					phpPairOf("opens", phpIntVal(0)),
					phpPairOf("events", phpIntVal(0)),
					phpPairOf("distinct_refused", phpIntVal(0)),
					phpPairOf("aggregate", phpBoolVal(true)),
				)
			})
			for _, k := range []string{"reads", "writes", "opens",
				"events", "distinct_refused"} {
				aggRow.set(k, phpIntVal(
					phpIntval(aggRow.get(k))+
						phpIntval(row.get(k))))
			}
			if !phpEmpty(row.get("distinct_lower_bound")) {
				aggRow.set("distinct_lower_bound",
					phpBoolVal(true))
			}
		}
		return phpNormalizeRows(merged.values(), table)
	default: // disks
		var out []*phpVal
		for _, raw := range list("disks") {
			row, ok := phpRowFromValue(raw)
			if !ok {
				continue
			}
			row.set("aggregate", phpBoolVal(false))
			out = append(out, row)
		}
		return phpNormalizeRows(out, table)
	}
}

// --- Columnar payload encoding --------------------------------------

type indexColumn struct {
	T    string
	Dict []string // str/json only
	D    string   // base64 packed little-endian
}

func (c indexColumn) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteString(`{"t":`)
	t, _ := json.Marshal(c.T)
	buf.Write(t)
	if c.T == "s" || c.T == "j" {
		dict := c.Dict
		if dict == nil {
			dict = []string{}
		}
		buf.WriteString(`,"d":`)
		d, err := json.Marshal(dict)
		if err != nil {
			return nil, err
		}
		buf.Write(d)
	}
	buf.WriteString(`,"v":`)
	d, _ := json.Marshal(c.D)
	buf.Write(d)
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

type indexTablePayload struct {
	N      int
	Same   bool   // aggregate table identical to native
	Rec    string // base64 packed uint32 record indexes
	Row    string // base64 packed uint32 row indexes
	Fields []string
	Cols   []indexColumn // aligned with Fields
}

func (t indexTablePayload) MarshalJSON() ([]byte, error) {
	if t.Same {
		return []byte(`{"same":"native"}`), nil
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, `{"n":%d,"rec":`, t.N)
	b, err := json.Marshal(t.Rec)
	if err != nil {
		return nil, err
	}
	buf.Write(b)
	buf.WriteString(`,"row":`)
	b, err = json.Marshal(t.Row)
	if err != nil {
		return nil, err
	}
	buf.Write(b)
	fields := t.Fields
	if fields == nil {
		fields = []string{}
	}
	b, err = json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	buf.WriteString(`,"fields":`)
	buf.Write(b)
	buf.WriteString(`,"cols":{`)
	for i, field := range fields {
		if i > 0 {
			buf.WriteByte(',')
		}
		fb, err := json.Marshal(field)
		if err != nil {
			return nil, err
		}
		buf.Write(fb)
		buf.WriteByte(':')
		cb, err := json.Marshal(t.Cols[i])
		if err != nil {
			return nil, err
		}
		buf.Write(cb)
	}
	buf.WriteString(`}}`)
	return buf.Bytes(), nil
}

func packBase64(raw []byte) string {
	return base64.StdEncoding.EncodeToString(raw)
}

func encodeIntColumn(vals []*phpVal) indexColumn {
	// Narrowest width whose range (excluding the two sentinel
	// values at its minimum) holds every value.
	width := 8
	for _, w := range []int{1, 2, 4, 8} {
		lo := -(int64(1) << (8*w - 1)) + 2
		hi := (int64(1) << (8*w - 1)) - 1
		if w == 8 {
			lo, hi = math.MinInt64+2, math.MaxInt64
		}
		fits := true
		for _, v := range vals {
			if v == nil || v.kind == phpNull {
				continue
			}
			if v.i < lo || v.i > hi {
				fits = false
				break
			}
		}
		if fits {
			width = w
			break
		}
	}
	raw := make([]byte, width*len(vals))
	missing := -(int64(1) << (8*width - 1))
	if width == 8 {
		missing = math.MinInt64
	}
	for i, v := range vals {
		var n int64
		switch {
		case v == nil:
			n = missing
		case v.kind == phpNull:
			n = missing + 1
		default:
			n = v.i
		}
		for b := 0; b < width; b++ {
			raw[width*i+b] = byte(uint64(n) >> (8 * b))
		}
	}
	t := "i"
	if width < 8 {
		t = fmt.Sprintf("i%d", 8*width)
	}
	return indexColumn{T: t, D: packBase64(raw)}
}

func encodeDictColumn(t string, entries []string,
	vals []*phpVal, pacer indexPacer) (indexColumn, error) {
	if err := paceCheckpoint(pacer); err != nil {
		return indexColumn{}, err
	}
	// entries aligns with vals; missing/null rows are
	// distinguished via vals and never enter the dictionary.
	dictSet := make(map[string]bool)
	for i, v := range vals {
		if v != nil && v.kind != phpNull {
			dictSet[entries[i]] = true
		}
	}
	dict := make([]string, 0, len(dictSet))
	for e := range dictSet {
		dict = append(dict, e)
	}
	sort.Strings(dict)
	if err := paceCheckpoint(pacer); err != nil {
		return indexColumn{}, err
	}
	ids := make(map[string]uint32, len(dict))
	for i, e := range dict {
		ids[e] = uint32(i)
	}
	// Narrowest id width; top two values are null/missing
	// sentinels, so the dictionary must fit below them.
	width := 4
	if len(dict) <= 253 {
		width = 1
	} else if len(dict) <= 65533 {
		width = 2
	}
	raw := make([]byte, width*len(vals))
	sentinel := uint32(1)<<(8*width) - 1
	for i, v := range vals {
		var id uint32
		switch {
		case v == nil:
			id = sentinel
		case v.kind == phpNull:
			id = sentinel - 1
		default:
			id = ids[entries[i]]
		}
		for b := 0; b < width; b++ {
			raw[width*i+b] = byte(id >> (8 * b))
		}
	}
	return indexColumn{T: t, Dict: dict, D: packBase64(raw)}, nil
}

// phpEncodeJSONValue renders a value as JSON text whose PHP
// json_decode(...,true) reproduces the exact PHP value.
func phpEncodeJSONValue(v *phpVal) (string, error) {
	var buf bytes.Buffer
	if err := phpWriteJSONValue(&buf, v); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func phpWriteJSONValue(buf *bytes.Buffer, v *phpVal) error {
	switch v.kind {
	case phpNull:
		buf.WriteString("null")
	case phpBool:
		if v.b {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case phpInt:
		buf.WriteString(strconv.FormatInt(v.i, 10))
	case phpRawNumber:
		buf.WriteString(v.s)
	case phpFloat:
		if math.IsNaN(v.f) {
			return fmt.Errorf("%w: NaN value", errHistoryIndexRefused)
		}
		if math.IsInf(v.f, 1) {
			buf.WriteString("1e999")
			return nil
		}
		if math.IsInf(v.f, -1) {
			buf.WriteString("-1e999")
			return nil
		}
		if v.lit != "" {
			buf.WriteString(v.lit)
			return nil
		}
		s := strconv.FormatFloat(v.f, 'g', -1, 64)
		if !strings.ContainsAny(s, ".eE") {
			s += ".0" // stay a PHP float, not int
		}
		buf.WriteString(s)
	case phpString:
		b, err := json.Marshal(v.s)
		if err != nil {
			return err
		}
		buf.Write(b)
	case phpList:
		buf.WriteByte('[')
		for i, el := range v.list {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := phpWriteJSONValue(buf, el); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case phpObject:
		buf.WriteByte('{')
		for i, p := range v.pairs {
			if i > 0 {
				buf.WriteByte(',')
			}
			b, err := json.Marshal(p.k)
			if err != nil {
				return err
			}
			buf.Write(b)
			buf.WriteByte(':')
			if err := phpWriteJSONValue(buf, p.v); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	}
	return nil
}

// encodeIndexColumn picks the narrowest exact column type for
// one field's values (nil = missing, phpNull = explicit null).
func encodeIndexColumn(vals []*phpVal,
	pacer indexPacer) (indexColumn, error) {
	if err := paceCheckpoint(pacer); err != nil {
		return indexColumn{}, err
	}
	kinds := make(map[phpKind]bool)
	for _, v := range vals {
		if v != nil && v.kind != phpNull {
			kinds[v.kind] = true
		}
	}
	if len(kinds) == 1 {
		for kind := range kinds {
			switch kind {
			case phpBool:
				raw := make([]byte, len(vals))
				for i, v := range vals {
					switch {
					case v == nil:
						raw[i] = 2
					case v.kind == phpNull:
						raw[i] = 3
					case v.b:
						raw[i] = 1
					}
				}
				return indexColumn{T: "b",
					D: packBase64(raw)}, nil
			case phpString:
				entries := make([]string, len(vals))
				for i, v := range vals {
					if v != nil && v.kind == phpString {
						entries[i] = v.s
					}
				}
				return encodeDictColumn("s", entries, vals, pacer)
			case phpInt:
				collision := false
				for _, v := range vals {
					if v != nil && v.kind == phpInt &&
						(v.i == math.MinInt64 ||
							v.i == math.MinInt64+1) {
						collision = true
					}
				}
				if !collision {
					return encodeIntColumn(vals), nil
				}
			case phpFloat:
				finite := true
				for _, v := range vals {
					if v != nil && v.kind == phpFloat &&
						(math.IsInf(v.f, 0) ||
							math.IsNaN(v.f)) {
						finite = false
					}
				}
				if finite {
					raw := make([]byte, 8*len(vals))
					for i, v := range vals {
						var f float64
						switch {
						case v == nil:
							f = math.Inf(1)
						case v.kind == phpNull:
							f = math.Inf(-1)
						default:
							f = v.f
						}
						binary.LittleEndian.PutUint64(
							raw[8*i:], math.Float64bits(f))
					}
					return indexColumn{T: "f",
						D: packBase64(raw)}, nil
				}
			}
		}
	}
	if len(kinds) == 0 {
		// All missing/null: empty string dictionary.
		return encodeDictColumn("s",
			make([]string, len(vals)), vals, pacer)
	}
	entries := make([]string, len(vals))
	for i, v := range vals {
		if i%512 == 0 {
			if err := paceCheckpoint(pacer); err != nil {
				return indexColumn{}, err
			}
		}
		if v == nil || v.kind == phpNull {
			continue
		}
		entry, err := phpEncodeJSONValue(v)
		if err != nil {
			return indexColumn{}, err
		}
		entries[i] = entry
	}
	return encodeDictColumn("j", entries, vals, pacer)
}

// indexTableAccum collects one table/set's rows across records.
type indexTableAccum struct {
	rows   []*phpVal
	recIdx []int64
	rowIdx []int64
}

func (a *indexTableAccum) add(recIdx int, rows []*phpVal) {
	for i, row := range rows {
		a.rows = append(a.rows, row)
		a.recIdx = append(a.recIdx, int64(recIdx))
		a.rowIdx = append(a.rowIdx, int64(i))
	}
}

func (a *indexTableAccum) equal(o *indexTableAccum,
	pacer indexPacer) (bool, error) {
	if len(a.rows) != len(o.rows) {
		return false, nil
	}
	for i := range a.rows {
		if i%1024 == 0 {
			if err := paceCheckpoint(pacer); err != nil {
				return false, err
			}
		}
		if a.recIdx[i] != o.recIdx[i] ||
			a.rowIdx[i] != o.rowIdx[i] ||
			!phpValEqual(a.rows[i], o.rows[i]) {
			return false, nil
		}
	}
	return true, nil
}

func (a *indexTableAccum) payload(
	pacer indexPacer) (indexTablePayload, error) {
	var fields []string
	seen := make(map[string]bool)
	for i, row := range a.rows {
		if i%1024 == 0 {
			if err := paceCheckpoint(pacer); err != nil {
				return indexTablePayload{}, err
			}
		}
		for _, p := range row.pairs {
			if !seen[p.k] {
				seen[p.k] = true
				fields = append(fields, p.k)
			}
		}
	}
	cols := make([]indexColumn, 0, len(fields))
	for _, field := range fields {
		vals := make([]*phpVal, len(a.rows))
		for i, row := range a.rows {
			vals[i] = row.get(field)
		}
		col, err := encodeIndexColumn(vals, pacer)
		if err != nil {
			return indexTablePayload{}, err
		}
		cols = append(cols, col)
	}
	packIdx := func(idxs []int64) string {
		var max int64
		for _, n := range idxs {
			if n > max {
				max = n
			}
		}
		width := 4
		if max <= 255 {
			width = 1
		} else if max <= 65535 {
			width = 2
		}
		raw := make([]byte, width*len(idxs))
		for i, n := range idxs {
			for b := 0; b < width; b++ {
				raw[width*i+b] = byte(uint64(n) >> (8 * b))
			}
		}
		return packBase64(raw)
	}
	return indexTablePayload{N: len(a.rows),
		Rec: packIdx(a.recIdx), Row: packIdx(a.rowIdx),
		Fields: fields, Cols: cols}, nil
}

// recordDirectoryPayload builds the records directory object
// the PHP reader consumes: packed little-endian base64 columns
// plus dictionary columns for the instant/correlation strings.
// Missing window_sec is NaN, missing sequence is 2^64-1, and
// missing/null dictionary values share the null sentinel.
func recordDirectoryPayload(fieldVals map[string][]*phpVal,
	pacer indexPacer) (json.RawMessage, error) {
	if err := paceCheckpoint(pacer); err != nil {
		return nil, err
	}
	n := len(fieldVals["offset"])
	packU64 := func(field string, conv func(*phpVal) uint64) string {
		raw := make([]byte, 8*n)
		for i, v := range fieldVals[field] {
			binary.LittleEndian.PutUint64(raw[8*i:], conv(v))
		}
		return packBase64(raw)
	}
	packU32 := func(field string, conv func(*phpVal) uint32) string {
		raw := make([]byte, 4*n)
		for i, v := range fieldVals[field] {
			binary.LittleEndian.PutUint32(raw[4*i:], conv(v))
		}
		return packBase64(raw)
	}
	intOf := func(v *phpVal) int64 {
		if v == nil {
			return 0
		}
		return v.i
	}
	dictCol := func(field string) (json.RawMessage, error) {
		vals := fieldVals[field]
		entries := make([]string, n)
		for i, v := range vals {
			if v != nil && v.kind == phpString {
				entries[i] = v.s
			}
		}
		col, err := encodeDictColumn("s", entries, vals, pacer)
		if err != nil {
			return nil, err
		}
		var buf bytes.Buffer
		buf.WriteString(`{"d":`)
		dict := col.Dict
		if dict == nil {
			dict = []string{}
		}
		b, err := json.Marshal(dict)
		if err != nil {
			return nil, err
		}
		buf.Write(b)
		buf.WriteString(`,"v":`)
		b, err = json.Marshal(col.D)
		if err != nil {
			return nil, err
		}
		buf.Write(b)
		buf.WriteByte('}')
		return buf.Bytes(), nil
	}
	aggregateRaw := make([]byte, n)
	for i, v := range fieldVals["aggregate_only"] {
		if v != nil && v.b {
			aggregateRaw[i] = 1
		}
	}
	var buf bytes.Buffer
	fmt.Fprintf(&buf, `{"n":%d`, n)
	writeCol := func(name, packed string) error {
		b, err := json.Marshal(packed)
		if err != nil {
			return err
		}
		fmt.Fprintf(&buf, `,"%s":`, name)
		buf.Write(b)
		return nil
	}
	cols := []struct {
		name   string
		packed string
	}{
		{"offset", packU32("offset", func(v *phpVal) uint32 {
			return uint32(intOf(v))
		})},
		{"len", packU32("length", func(v *phpVal) uint32 {
			return uint32(intOf(v))
		})},
		{"time_sec", packU32("time_sec", func(v *phpVal) uint32 {
			return uint32(intOf(v))
		})},
		{"time_nanos", packU32("time_nanos", func(v *phpVal) uint32 {
			return uint32(intOf(v))
		})},
		{"window_sec", packU64("window_sec", func(v *phpVal) uint64 {
			if v == nil || v.kind != phpFloat {
				return math.Float64bits(math.NaN())
			}
			return math.Float64bits(v.f)
		})},
		{"sequence", packU64("sequence", func(v *phpVal) uint64 {
			if v == nil || v.kind != phpInt {
				return ^uint64(0)
			}
			return uint64(v.i)
		})},
		{"aggregate", packBase64(aggregateRaw)},
	}
	for _, c := range cols {
		if err := writeCol(c.name, c.packed); err != nil {
			return nil, err
		}
	}
	for _, dc := range []struct{ name, field string }{
		{"correlation", "correlation_id"},
		{"boot", "boot_epoch"},
		{"window_start", "window_start"},
		{"window_end", "window_end"},
	} {
		raw, err := dictCol(dc.field)
		if err != nil {
			return nil, err
		}
		fmt.Fprintf(&buf, `,"%s":`, dc.name)
		buf.Write(raw)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// --- Token dictionary chunks -----------------------------------------
//
// One token chunk per set/table powers word-wheel suggestions:
// PHP prefix-matches folded tokens, then suggests the full
// value with its field, kind, row count and recency. Native
// and aggregate chunks are built from their own normalized
// rows only, so an aggregate chunk can never suggest a
// filename its rows redact; the sole sharing is the alias
// when the aggregate table is identical to native.

// tokenChunkEntries is the packed entry columns of a v2
// token chunk: one base64 string per column, aligned by
// entry index. Token/Value/Count/Last are narrow unsigned
// (see packNarrowUnsigned); Field/Kind are one byte each.
type tokenChunkEntries struct {
	N     int    `json:"n"`
	Token string `json:"token"`
	Field string `json:"field"`
	Value string `json:"value"`
	Kind  string `json:"kind"`
	Count string `json:"count"`
	Last  string `json:"last"` // lastRecIdx+1; 0 would be -1
}

type tokenChunkPayload struct {
	V         int               `json:"v"`
	Fields    []string          `json:"fields"`
	Tokens    string            `json:"tokens"` // newline-joined
	Values    string            `json:"values"` // newline-joined
	Entries   tokenChunkEntries `json:"entries"`
	Truncated bool              `json:"truncated"`
}

// tokenValueHasControl reports whether a value contains an
// ASCII control byte. Such values are excluded from token
// chunks (PHP suggest rejects them; exact search still sees
// them in the table chunk), which also keeps the
// newline-joined token/value dictionaries unambiguous.
func tokenValueHasControl(value string) bool {
	for i := 0; i < len(value); i++ {
		if value[i] < 0x20 || value[i] == 0x7f {
			return true
		}
	}
	return false
}

// packNarrowUnsigned packs unsigned values little-endian at
// the narrowest of 1/2/4 bytes per value that fits the
// maximum, base64-encoded. PHP derives the width from the
// decoded length divided by the entry count and unpacks
// C*/v*/V*. Builder bounds (<=250k entries, <=4M rows,
// <=1M records) keep every token-chunk column inside uint32;
// a wider maximum would pack at 8 bytes and fail validation,
// degrading to a scan rather than truncating silently.
func packNarrowUnsigned(vals []uint64) string {
	var max uint64
	for _, v := range vals {
		if v > max {
			max = v
		}
	}
	width := 1
	switch {
	case max > math.MaxUint32:
		width = 8
	case max > math.MaxUint16:
		width = 4
	case max > math.MaxUint8:
		width = 2
	}
	raw := make([]byte, width*len(vals))
	for i, v := range vals {
		for b := 0; b < width; b++ {
			raw[width*i+b] = byte(v >> (8 * b))
		}
	}
	return packBase64(raw)
}

// packTokenU8 packs one byte per entry (field ids, kinds).
func packTokenU8(vals []uint64) string {
	raw := make([]byte, len(vals))
	for i, v := range vals {
		raw[i] = byte(v)
	}
	return packBase64(raw)
}

// splitTokenDictionary splits a newline-joined token/value
// dictionary; "" is the empty dictionary, not one empty
// string.
func splitTokenDictionary(joined string) []string {
	if joined == "" {
		return nil
	}
	return strings.Split(joined, "\n")
}

// historyIndexTokenFields is the suggestable-field whitelist:
// true = identity field (whole value is an identity entry),
// false = path-like field (whole value is a value entry).
// Everything else (correlation_id, capture_correlation_id,
// time/instants, numeric and aggregate fields, unknown
// fields) is never tokenized. PHP maps the actual field name
// to its suggestion scope/label.
var historyIndexTokenFields = map[string]bool{
	"rel": false, "path": false, "old": false, "new": false,
	"dir":   false,
	"share": true, "client": true, "user": true,
	"comm": true, "process": true, "disk": true,
	"device": true, "logical": true, "disks": true,
	"sources": true, "source": true, "type": true,
	"access": true, "direction": true, "detail": true,
}

type tokenOccurrence struct {
	token string
	kind  int
}

// capTokenRunes truncates s to at most n runes. A truncated
// token still prefix-matches what the user types; the full
// value travels separately in the chunk's values array.
func capTokenRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	count := 0
	for i := range s {
		if count == n {
			return s[:i]
		}
		count++
	}
	return s
}

// tokenParts splits a value into folded parts on any
// non-letter/digit rune (covers / \ . _ - whitespace and
// other punctuation) and on camelCase humps, including
// acronym boundaries ("SMBClient" -> "smb", "client").
// Letter/digit transitions do not split ("1080p", "disk1").
func tokenParts(value string) []string {
	runes := []rune(value)
	var parts []string
	start := -1
	flush := func(end int) {
		if start >= 0 && end > start {
			parts = append(parts,
				strings.ToLower(string(runes[start:end])))
		}
		start = -1
	}
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush(i)
			continue
		}
		if start < 0 {
			start = i
			continue
		}
		prev := runes[i-1]
		camel := unicode.IsUpper(r) &&
			(unicode.IsLower(prev) || unicode.IsDigit(prev) ||
				(unicode.IsUpper(prev) && i+1 < len(runes) &&
					unicode.IsLower(runes[i+1])))
		if camel {
			flush(i)
			start = i
		}
	}
	flush(len(runes))
	return parts
}

// tokenBasename is the last non-empty path component
// (split on / and \), or "" when there is none.
func tokenBasename(value string) string {
	trimmed := strings.TrimRight(value, `/\`)
	if idx := strings.LastIndexAny(trimmed, `/\`); idx >= 0 {
		return trimmed[idx+1:]
	}
	return trimmed
}

// tokenOccurrencesForValue yields the deduplicated
// (token,kind) pairs one field value contributes: the whole
// value first (value or identity kind, folded, capped at
// 128 runes so a long path's typed prefix still matches),
// then for path-like values the basename, then split parts
// (token kind, 2..64 runes). At most 32 per value. Empty,
// "[REDACTED]" and punctuation-only values yield nothing.
func tokenOccurrencesForValue(identity bool,
	value string) []tokenOccurrence {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" ||
		strings.EqualFold(trimmed, "[REDACTED]") {
		return nil
	}
	hasAlnum := false
	for _, r := range trimmed {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			hasAlnum = true
			break
		}
	}
	if !hasAlnum {
		return nil
	}
	kind := historyTokenKindValue
	if identity {
		kind = historyTokenKindIdentity
	}
	whole := capTokenRunes(strings.ToLower(trimmed),
		historyIndexValueTokenMaxRunes)
	occs := []tokenOccurrence{{token: whole, kind: kind}}
	seen := map[string]bool{whole: true}
	addToken := func(candidate string) {
		if len(occs) >= historyIndexTokenMaxPerValue {
			return
		}
		token := capTokenRunes(candidate,
			historyIndexTokenMaxRunes)
		if utf8.RuneCountInString(token) <
			historyIndexTokenMinRunes || seen[token] {
			return
		}
		seen[token] = true
		occs = append(occs, tokenOccurrence{
			token: token, kind: historyTokenKindToken})
	}
	if !identity {
		if base := tokenBasename(trimmed); base != "" &&
			base != trimmed {
			addToken(strings.ToLower(base))
		}
	}
	for _, part := range tokenParts(trimmed) {
		if len(occs) >= historyIndexTokenMaxPerValue {
			break
		}
		addToken(part)
	}
	return occs
}

// collectTokenLeaves appends the string leaves of a field
// value (the value itself, or leaves of arrays/objects).
func collectTokenLeaves(v *phpVal, depth int, out *[]string) {
	if v == nil || depth > 512 {
		return
	}
	switch v.kind {
	case phpString:
		*out = append(*out, v.s)
	case phpList:
		for _, el := range v.list {
			collectTokenLeaves(el, depth+1, out)
		}
	case phpObject:
		for _, p := range v.pairs {
			collectTokenLeaves(p.v, depth+1, out)
		}
	}
}

type tokenEntryKey struct {
	tokenID int
	fieldID int
	valueID int
	kind    int
}

type tokenEntryAgg struct {
	count   int64
	lastRec int64
}

// buildTokenChunk aggregates one set/table's token entries.
// Count is the number of rows where the field value yields
// the token (a value repeated within one row's array/object
// leaves counts once for that row); lastRecIdx is the
// maximum record index. Over maxEntries, lowest-frequency
// token-kind entries drop first (ties: older, then
// token/field/value order) and truncated is set;
// value/identity entries drop only if they alone exceed
// the cap, so the cap is hard. Strings are interned to ids
// up front so the hot aggregation map keys are integers.
func buildTokenChunk(acc *indexTableAccum,
	maxEntries int) tokenChunkPayload {
	chunk, _ := buildTokenChunkPaced(acc, maxEntries, nil)
	return chunk
}

// buildTokenChunkPaced is buildTokenChunk with cooperative
// pacing checkpoints in the aggregation loop and around the
// ranking/final sorts (sorts themselves are uninterruptible;
// the pacer sleeps proportionally to their elapsed time at
// the next checkpoint).
func buildTokenChunkPaced(acc *indexTableAccum,
	maxEntries int, pacer indexPacer) (tokenChunkPayload, error) {
	var fields, tokens, values []string
	est := len(acc.rows) * 4
	if maxEntries >= 0 && est > maxEntries {
		est = maxEntries
	}
	if est < 16 {
		est = 16
	}
	fieldIDs := make(map[string]int, len(historyIndexTokenFields))
	tokenIDs := make(map[string]int, len(acc.rows)+16)
	valueIDs := make(map[string]int, len(acc.rows)+16)
	intern := func(list *[]string, ids map[string]int,
		s string) int {
		if id, ok := ids[s]; ok {
			return id
		}
		id := len(*list)
		ids[s] = id
		*list = append(*list, s)
		return id
	}
	// Repeated values (the same file every tick) tokenize
	// and intern once per chunk.
	type occID struct {
		tokenID int
		kind    int
	}
	type cachedValue struct {
		valueID int
		occs    []occID
	}
	type valueKey struct {
		field string
		value string
	}
	occCache := make(map[valueKey]cachedValue, len(acc.rows)+16)
	entries := make(map[tokenEntryKey]tokenEntryAgg, est)
	var seenFields []string
	var leaves []string
	seenValues := make(map[string]bool)
	for i, row := range acc.rows {
		if i%256 == 0 {
			if err := paceCheckpoint(pacer); err != nil {
				return tokenChunkPayload{}, err
			}
		}
		recIdx := acc.recIdx[i]
		seenFields = seenFields[:0]
		for _, pair := range row.pairs {
			identity, ok := historyIndexTokenFields[pair.k]
			if !ok {
				continue
			}
			duplicate := false
			for _, seen := range seenFields {
				if seen == pair.k {
					duplicate = true
					break
				}
			}
			if duplicate {
				continue
			}
			seenFields = append(seenFields, pair.k)
			fieldID := intern(&fields, fieldIDs, pair.k)
			leaves = leaves[:0]
			collectTokenLeaves(pair.v, 0, &leaves)
			if len(leaves) > 1 {
				clear(seenValues)
				unique := leaves[:0]
				for _, leaf := range leaves {
					if !seenValues[leaf] {
						seenValues[leaf] = true
						unique = append(unique, leaf)
					}
				}
				leaves = unique
			}
			for _, value := range leaves {
				if tokenValueHasControl(value) {
					// PHP suggest rejects control values;
					// excluding them keeps the
					// newline-joined dictionaries exact.
					// The table chunk still carries the
					// value for exact search.
					continue
				}
				vk := valueKey{field: pair.k, value: value}
				cached, hit := occCache[vk]
				if !hit {
					occs := tokenOccurrencesForValue(
						identity, value)
					cached.valueID = -1
					if len(occs) > 0 {
						cached.valueID = intern(
							&values, valueIDs, value)
						for _, occ := range occs {
							cached.occs = append(
								cached.occs, occID{
									tokenID: intern(
										&tokens,
										tokenIDs,
										occ.token),
									kind: occ.kind})
						}
					}
					occCache[vk] = cached
				}
				for _, occ := range cached.occs {
					key := tokenEntryKey{
						tokenID: occ.tokenID,
						fieldID: fieldID,
						valueID: cached.valueID,
						kind:    occ.kind}
					agg := entries[key]
					if agg.count == 0 ||
						recIdx > agg.lastRec {
						agg.lastRec = recIdx
					}
					agg.count++
					entries[key] = agg
				}
			}
		}
	}

	if err := paceCheckpoint(pacer); err != nil {
		return tokenChunkPayload{}, err
	}
	truncated := false
	if maxEntries >= 0 && len(entries) > maxEntries {
		truncated = true
		type ranked struct {
			key tokenEntryKey
			agg tokenEntryAgg
		}
		var primary, tokenKind []ranked
		for key, agg := range entries {
			if key.kind == historyTokenKindToken {
				tokenKind = append(tokenKind,
					ranked{key, agg})
			} else {
				primary = append(primary,
					ranked{key, agg})
			}
		}
		// Best first: frequent, recent, then deterministic
		// token/field/value/kind order.
		rank := func(list []ranked) {
			sort.Slice(list, func(a, b int) bool {
				ka, kb := list[a], list[b]
				if ka.agg.count != kb.agg.count {
					return ka.agg.count > kb.agg.count
				}
				if ka.agg.lastRec != kb.agg.lastRec {
					return ka.agg.lastRec > kb.agg.lastRec
				}
				if ta, tb := tokens[ka.key.tokenID],
					tokens[kb.key.tokenID]; ta != tb {
					return ta < tb
				}
				if fa, fb := fields[ka.key.fieldID],
					fields[kb.key.fieldID]; fa != fb {
					return fa < fb
				}
				if va, vb := values[ka.key.valueID],
					values[kb.key.valueID]; va != vb {
					return va < vb
				}
				return ka.key.kind < kb.key.kind
			})
		}
		rank(primary)
		rank(tokenKind)
		keepPrimary := primary
		keepToken := tokenKind
		if len(primary) > maxEntries {
			keepPrimary = primary[:maxEntries]
			keepToken = nil
		} else if room := maxEntries - len(primary); len(tokenKind) > room {
			keepToken = tokenKind[:room]
		}
		entries = make(map[tokenEntryKey]tokenEntryAgg,
			len(keepPrimary)+len(keepToken))
		for _, item := range keepPrimary {
			entries[item.key] = item.agg
		}
		for _, item := range keepToken {
			entries[item.key] = item.agg
		}
	}

	// Final lists hold only strings surviving entries
	// reference, sorted bytewise; rank maps interned ids to
	// sorted ids, so comparing ids compares the strings.
	rankedList := func(list []string,
		referenced []bool) ([]string, []int) {
		order := make([]int, 0, len(list))
		for id, used := range referenced {
			if used {
				order = append(order, id)
			}
		}
		sort.Slice(order, func(a, b int) bool {
			return list[order[a]] < list[order[b]]
		})
		sorted := make([]string, 0, len(order))
		rank := make([]int, len(list))
		for newID, oldID := range order {
			sorted = append(sorted, list[oldID])
			rank[oldID] = newID
		}
		return sorted, rank
	}
	fieldUsed := make([]bool, len(fields))
	tokenUsed := make([]bool, len(tokens))
	valueUsed := make([]bool, len(values))
	for key := range entries {
		fieldUsed[key.fieldID] = true
		tokenUsed[key.tokenID] = true
		valueUsed[key.valueID] = true
	}
	sortedFields, fieldRank := rankedList(fields, fieldUsed)
	sortedTokens, tokenRank := rankedList(tokens, tokenUsed)
	sortedValues, valueRank := rankedList(values, valueUsed)
	type finalEntry struct {
		tokenID, fieldID, valueID, kind int
		count, lastRec                  int64
	}
	final := make([]finalEntry, 0, len(entries))
	for key, agg := range entries {
		final = append(final, finalEntry{
			tokenID: tokenRank[key.tokenID],
			fieldID: fieldRank[key.fieldID],
			valueID: valueRank[key.valueID],
			kind:    key.kind,
			count:   agg.count, lastRec: agg.lastRec})
	}
	// TokenId groups stay contiguous for PHP's binary search;
	// within a token, best suggestions come first: frequent,
	// recent, shorter value, then value/field order and kind
	// priority (identity, then value, then token). Value and
	// field ids compare as their strings (sorted lists).
	if err := paceCheckpoint(pacer); err != nil {
		return tokenChunkPayload{}, err
	}
	sort.Slice(final, func(a, b int) bool {
		ea, eb := final[a], final[b]
		if ea.tokenID != eb.tokenID {
			return ea.tokenID < eb.tokenID
		}
		if ea.count != eb.count {
			return ea.count > eb.count
		}
		if ea.lastRec != eb.lastRec {
			return ea.lastRec > eb.lastRec
		}
		if la, lb := len(sortedValues[ea.valueID]),
			len(sortedValues[eb.valueID]); la != lb {
			return la < lb
		}
		if ea.valueID != eb.valueID {
			return ea.valueID < eb.valueID
		}
		if ea.fieldID != eb.fieldID {
			return ea.fieldID < eb.fieldID
		}
		return ea.kind > eb.kind
	})
	colToken := make([]uint64, len(final))
	colField := make([]uint64, len(final))
	colValue := make([]uint64, len(final))
	colKind := make([]uint64, len(final))
	colCount := make([]uint64, len(final))
	colLast := make([]uint64, len(final))
	if err := paceCheckpoint(pacer); err != nil {
		return tokenChunkPayload{}, err
	}
	for i, e := range final {
		colToken[i] = uint64(e.tokenID)
		colField[i] = uint64(e.fieldID)
		colValue[i] = uint64(e.valueID)
		colKind[i] = uint64(e.kind)
		colCount[i] = uint64(e.count)
		colLast[i] = uint64(e.lastRec + 1) // 0 would decode -1
	}
	return tokenChunkPayload{
		V:      historyIndexTokenVersion,
		Fields: sortedFields,
		Tokens: strings.Join(sortedTokens, "\n"),
		Values: strings.Join(sortedValues, "\n"),
		Entries: tokenChunkEntries{
			N:     len(final),
			Token: packNarrowUnsigned(colToken),
			Field: packTokenU8(colField),
			Value: packNarrowUnsigned(colValue),
			Kind:  packTokenU8(colKind),
			Count: packNarrowUnsigned(colCount),
			Last:  packNarrowUnsigned(colLast),
		},
		Truncated: truncated,
	}, nil
}

// --- Builder ---------------------------------------------------------

// removeHistoryIndexFiles deletes sidecar+tmp without
// touching builder state. The builder core itself uses it
// for refuse/skip cleanup (gated on still being current);
// lifecycle callers use removeHistoryIndexWithBuilder so an
// in-flight async build is cancelled first.
func removeHistoryIndexFiles(dir, segment string) {
	_ = os.Remove(historyIndexPath(dir, segment))
	_ = os.Remove(filepath.Join(dir, segment+historyIndexTmpSuf))
}

// removeHistoryIndexWithBuilder cancels any queued/running
// build for the segment, then deletes its sidecar+tmp. The
// cancellation generation is bumped before the deletes, and
// the builder rename gate is atomic against it, so a build
// can never recreate the sidecar after this call.
func removeHistoryIndexWithBuilder(dir, segment string,
	builder *historyIndexBuilder) {
	builder.invalidate(dir, segment)
	removeHistoryIndexFiles(dir, segment)
}

func removeHistoryIndex(dir, segment string) {
	removeHistoryIndexWithBuilder(dir, segment,
		globalIndexBuilder)
}

// removeSegmentPairWithBuilder deletes sidecar first (a
// crash then leaves a scan-served segment, never a filename
// index orphaned by this call), then the segment, cancelling
// any async build for it first.
func removeSegmentPairWithBuilder(dir, segment string,
	builder *historyIndexBuilder) error {
	removeHistoryIndexWithBuilder(dir, segment, builder)
	// Migration backup carries the same sensitivity and
	// goes with the segment (prune/purge coupling).
	_ = os.Remove(filepath.Join(dir, segment+sparseBackupSuffix))
	_ = os.Remove(filepath.Join(dir, segment+sparseMigrateTmpSuffix))
	err := os.Remove(filepath.Join(dir, segment))
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func removeSegmentPair(dir, segment string) error {
	return removeSegmentPairWithBuilder(dir, segment,
		globalIndexBuilder)
}

func syncHistoryDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// historyIndexBuildOptions injects the async builder's
// pacing/cancellation into the synchronous core. The zero
// value is the plain synchronous build tests use.
type historyIndexBuildOptions struct {
	pacer indexPacer
	// valid reports whether this build is still the current
	// generation; refuse/skip sidecar cleanup is skipped
	// (and cancellation returned) when it is not, so a
	// superseded build cannot delete a newer sidecar.
	valid func() bool
	// renameGate publishes the tmp sidecar atomically
	// against invalidation, revalidating segment size/mtime
	// and tmp size. Nil renames directly.
	renameGate func(segSize int64, segMtime time.Time,
		tmpPath string, tmpSize int64,
		rename func() error) error
}

func (o historyIndexBuildOptions) stillValid() bool {
	return o.valid == nil || o.valid()
}

// buildHistoryIndex builds (or rebuilds) the sidecar for one
// sealed segment file synchronously. Production builds go
// through the paced async builder (historyindex_builder.go),
// which calls buildHistoryIndexWithOptions. Refusals wrap
// errHistoryIndexRefused and remove any stale sidecar; >50%
// and empty segments return Skipped. Other errors are I/O
// errors worth retrying later.
func buildHistoryIndex(dir, segment string) (historyIndexResult, error) {
	return buildHistoryIndexWithOptions(dir, segment,
		historyIndexBuildOptions{})
}

func buildHistoryIndexWithOptions(dir, segment string,
	opts historyIndexBuildOptions) (historyIndexResult, error) {
	var result historyIndexResult
	refuse := func(format string, args ...any) (historyIndexResult, error) {
		if !opts.stillValid() {
			return result, errHistoryIndexBuildCancelled
		}
		removeHistoryIndexFiles(dir, segment)
		return result, fmt.Errorf("%w: %s",
			errHistoryIndexRefused, fmt.Sprintf(format, args...))
	}
	if err := paceCheckpoint(opts.pacer); err != nil {
		return result, err
	}
	if _, ok := parseSegmentName(segment); !ok {
		return refuse("bad segment name %q", segment)
	}
	segPath := filepath.Join(dir, segment)
	info, err := os.Lstat(segPath)
	if err != nil {
		return result, err
	}
	if !info.Mode().IsRegular() {
		return refuse("segment %s is not a regular file", segment)
	}
	if info.Size() == 0 {
		if !opts.stillValid() {
			return result, errHistoryIndexBuildCancelled
		}
		removeHistoryIndexFiles(dir, segment)
		result.Skipped = true
		return result, nil
	}
	if info.Size() > historyIndexMaxSegmentBytes {
		return refuse("segment %s is %d bytes, over index bound %d",
			segment, info.Size(), historyIndexMaxSegmentBytes)
	}
	data, err := os.ReadFile(segPath)
	if err != nil {
		return result, err
	}
	if int64(len(data)) != info.Size() {
		return result, fmt.Errorf("%w: %s size",
			errHistoryIndexSegmentChanged, segment)
	}
	if after, err := os.Lstat(segPath); err != nil ||
		after.Size() != info.Size() ||
		!after.ModTime().Equal(info.ModTime()) {
		if err != nil {
			return result, err
		}
		return result, fmt.Errorf("%w: %s",
			errHistoryIndexSegmentChanged, segment)
	}
	if err := paceCheckpoint(opts.pacer); err != nil {
		return result, err
	}

	fieldVals := make(map[string][]*phpVal)
	native := make(map[string]*indexTableAccum)
	aggregate := make(map[string]*indexTableAccum)
	for _, table := range historyIndexTables {
		native[table] = &indexTableAccum{}
		aggregate[table] = &indexTableAccum{}
	}
	totalRows := 0
	var diskRoster []string // sparse roster state, per segment
	offset := int64(0)
	recIdx := 0
	for offset < int64(len(data)) {
		if err := paceCheckpoint(opts.pacer); err != nil {
			return result, err
		}
		lineEnd := bytes.IndexByte(data[offset:], '\n')
		var line []byte
		var length int64
		if lineEnd < 0 {
			line = data[offset:]
			length = int64(len(line))
		} else {
			line = data[offset : offset+int64(lineEnd)+1]
			length = int64(len(line))
		}
		if length > historyIndexMaxLineBytes+1 {
			return refuse("record %d exceeds %d bytes",
				recIdx, historyIndexMaxLineBytes)
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			return refuse("blank line at offset %d", offset)
		}
		if !utf8.Valid(trimmed) {
			return refuse("record %d is not valid UTF-8", recIdx)
		}
		if phpSurrogateEscapeRe.Match(trimmed) {
			// Go and PHP disagree on lone-surrogate escapes;
			// scan fallback keeps semantics exact.
			return refuse("record %d has a surrogate escape", recIdx)
		}
		rec, err := parsePHPRecord(trimmed)
		if err != nil {
			return refuse("record %d malformed: %v", recIdx, err)
		}
		timeVal := rec.get("time")
		if timeVal == nil || timeVal.kind != phpString {
			return refuse("record %d has no capture time", recIdx)
		}
		sec, nanos, _, ok := phpParseInstant(timeVal.s)
		if !ok {
			return refuse("record %d capture time %q unparseable",
				recIdx, timeVal.s)
		}
		if recIdx >= historyIndexMaxRecords {
			return refuse("segment exceeds %d records",
				historyIndexMaxRecords)
		}
		expandSparseIndexRecord(rec, &diskRoster)
		addFact := func(field string, v *phpVal) {
			fieldVals[field] = append(fieldVals[field], v)
		}
		addFact("offset", phpIntVal(offset))
		addFact("length", phpIntVal(length))
		addFact("time_sec", phpIntVal(sec))
		addFact("time_nanos", phpIntVal(int64(nanos)))
		if v := rec.get("window_sec"); v == nil {
			addFact("window_sec", nil)
		} else if phpIsNumeric(v) {
			addFact("window_sec", phpFloatVal(phpFloatval(v)))
		} else {
			addFact("window_sec", phpNullVal())
		}
		if v := rec.get("sequence"); v == nil {
			// Sparse records omit sequence when the
			// correlation ID encodes it exactly.
			if corr := rec.get("correlation_id"); corr != nil &&
				corr.kind == phpString {
				if _, seq, ok := parseCorrelationID(corr.s); ok {
					addFact("sequence", phpIntVal(int64(seq)))
				} else {
					addFact("sequence", nil)
				}
			} else {
				addFact("sequence", nil)
			}
		} else if phpIsNumeric(v) {
			addFact("sequence", phpIntVal(phpIntval(v)))
		} else {
			addFact("sequence", phpNullVal())
		}
		addFact("aggregate_only",
			phpBoolVal(!phpEmpty(rec.get("aggregate_only"))))
		for _, field := range []string{"correlation_id",
			"boot_epoch", "window_start", "window_end"} {
			if v := rec.get(field); v == nil {
				// Sparse derivations: boot_epoch from the
				// correlation ID; window bounds from
				// time-window_sec when both are missing.
				derived := ""
				switch field {
				case "boot_epoch":
					if corr := rec.get("correlation_id"); corr != nil &&
						corr.kind == phpString {
						if boot, _, ok := parseCorrelationID(
							corr.s); ok {
							derived = phpFormatInstantUTC(
								boot.Unix(), boot.Nanosecond())
						}
					}
				case "window_start", "window_end":
					if rec.get("window_start") == nil &&
						rec.get("window_end") == nil {
						if field == "window_end" {
							derived = phpFormatInstantUTC(sec, nanos)
						} else if wv := rec.get("window_sec"); wv != nil &&
							phpIsNumeric(wv) {
							dur := int64(phpFloatval(wv) * 1e9)
							startTotal := sec*1e9 + int64(nanos) - dur
							derived = phpFormatInstantUTC(
								startTotal/1e9,
								int(startTotal%1e9))
						}
					}
				}
				if derived != "" {
					addFact(field, phpStringVal(derived))
				} else {
					addFact(field, nil)
				}
			} else if v.kind == phpString {
				addFact(field, phpStringVal(v.s))
			} else {
				addFact(field, phpNullVal())
			}
		}
		for _, table := range historyIndexTables {
			nativeRows := phpRetainedRows(rec, table, false)
			aggRows := phpRetainedRows(rec, table, true)
			totalRows += len(nativeRows) + len(aggRows)
			if totalRows > historyIndexMaxRows {
				return refuse("segment exceeds %d indexed rows",
					historyIndexMaxRows)
			}
			native[table].add(recIdx, nativeRows)
			aggregate[table].add(recIdx, aggRows)
		}
		offset += length
		recIdx++
	}
	result.Records = recIdx

	// failPhase passes cancellation/stale outcomes through
	// untouched; other phase errors are refusals.
	failPhase := func(err error) (historyIndexResult, error) {
		if errors.Is(err, errHistoryIndexBuildCancelled) ||
			errors.Is(err, errHistoryIndexSegmentChanged) {
			return result, err
		}
		return refuse("%v", err)
	}
	recordsPayload, err := recordDirectoryPayload(fieldVals,
		opts.pacer)
	if err != nil {
		return failPhase(err)
	}
	if err := paceCheckpoint(opts.pacer); err != nil {
		return result, err
	}
	chunkJSON := map[string][]byte{}
	rb, err := json.Marshal(recordsPayload)
	if err != nil {
		return refuse("%v", err)
	}
	chunkJSON["records"] = rb
	chunkSame := map[string]string{}
	for _, set := range []struct {
		name string
		acc  map[string]*indexTableAccum
	}{{"native", native}, {"aggregate", aggregate}} {
		for _, table := range historyIndexTables {
			key := set.name + "." + table
			tokenKey := "tokens." + key
			// The aggregate token chunk aliases the native
			// one only when the aggregate table itself is
			// identical to native; otherwise each set's
			// tokens come from its own rows.
			if err := paceCheckpoint(opts.pacer); err != nil {
				return result, err
			}
			if set.name == "aggregate" {
				equal, err := aggregate[table].equal(
					native[table], opts.pacer)
				if err != nil {
					return failPhase(err)
				}
				if equal {
					chunkSame[key] = "native." + table
					chunkSame[tokenKey] =
						"tokens.native." + table
					continue
				}
			}
			tp, err := set.acc[table].payload(opts.pacer)
			if err != nil {
				return failPhase(err)
			}
			if err := paceCheckpoint(opts.pacer); err != nil {
				return result, err
			}
			tpb, err := json.Marshal(tp)
			if err != nil {
				return refuse("%v", err)
			}
			chunkJSON[key] = tpb
			if err := paceCheckpoint(opts.pacer); err != nil {
				return result, err
			}
			tokenChunk, err := buildTokenChunkPaced(
				set.acc[table],
				historyIndexTokenMaxEntries, opts.pacer)
			if err != nil {
				return failPhase(err)
			}
			if err := paceCheckpoint(opts.pacer); err != nil {
				return result, err
			}
			tokenBytes, err := json.Marshal(tokenChunk)
			if err != nil {
				return refuse("%v", err)
			}
			chunkJSON[tokenKey] = tokenBytes
		}
	}
	// Deterministic chunk order: records, native tables,
	// aggregate tables, native token chunks, aggregate token
	// chunks (29 total). Each chunk gzips independently.
	var payload bytes.Buffer
	chunks := map[string]historyIndexChunk{}
	chunkOrder := []string{"records"}
	for _, prefix := range []string{"native", "aggregate",
		"tokens.native", "tokens.aggregate"} {
		for _, table := range historyIndexTables {
			chunkOrder = append(chunkOrder, prefix+"."+table)
		}
	}
	for _, key := range chunkOrder {
		if same, ok := chunkSame[key]; ok {
			chunks[key] = historyIndexChunk{Same: same}
			continue
		}
		if err := paceCheckpoint(opts.pacer); err != nil {
			return result, err
		}
		var compressed bytes.Buffer
		gz, err := gzip.NewWriterLevel(&compressed,
			gzip.BestSpeed)
		if err != nil {
			return result, err
		}
		// Gzip in slices so pacing checkpoints bound the
		// compression burst per work slice.
		raw := chunkJSON[key]
		for len(raw) > 0 {
			n := 32 << 10
			if n > len(raw) {
				n = len(raw)
			}
			if _, err := gz.Write(raw[:n]); err != nil {
				return result, err
			}
			raw = raw[n:]
			if err := paceCheckpoint(opts.pacer); err != nil {
				return result, err
			}
		}
		if err := gz.Close(); err != nil {
			return result, err
		}
		chunks[key] = historyIndexChunk{
			Offset: int64(payload.Len()),
			Length: int64(compressed.Len()),
			CRC32B: fmt.Sprintf("%08x",
				crc32b(compressed.Bytes())),
		}
		payload.Write(compressed.Bytes())
	}
	header := historyIndexHeader{
		Magic: historyIndexMagic, Version: historyIndexVersion,
		Segment: segment, SegmentSize: info.Size(),
		SegmentMtime: info.ModTime().Unix(),
		RecordCount:  recIdx,
		PayloadBytes: int64(payload.Len()),
		Encoding:     "gzip-chunks",
		Chunks:       chunks,
		Counts: map[string]map[string]int{
			"native": {}, "aggregate": {},
		},
	}
	for _, table := range historyIndexTables {
		header.Counts["native"][table] = len(native[table].rows)
		header.Counts["aggregate"][table] = len(aggregate[table].rows)
	}
	headerBytes, err := json.Marshal(header)
	if err != nil {
		return result, err
	}
	total := int64(len(headerBytes)) + 1 + int64(payload.Len())
	if total*2 > info.Size() {
		if !opts.stillValid() {
			return result, errHistoryIndexBuildCancelled
		}
		removeHistoryIndexFiles(dir, segment)
		result.Skipped = true
		result.Bytes = total
		return result, nil
	}

	tmpPath := filepath.Join(dir, segment+historyIndexTmpSuf)
	_ = os.Remove(tmpPath) // never follow a planted tmp symlink
	f, err := os.OpenFile(tmpPath,
		os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return result, err
	}
	writeErr := func() error {
		if _, err := f.Write(headerBytes); err != nil {
			return err
		}
		if _, err := f.Write([]byte{'\n'}); err != nil {
			return err
		}
		if _, err := f.Write(payload.Bytes()); err != nil {
			return err
		}
		if err := f.Chmod(0o600); err != nil {
			return err
		}
		if err := f.Sync(); err != nil {
			return err
		}
		return f.Close()
	}()
	if writeErr != nil {
		f.Close()
		_ = os.Remove(tmpPath)
		return result, writeErr
	}
	if err := paceCheckpoint(opts.pacer); err != nil {
		_ = os.Remove(tmpPath)
		return result, err
	}
	rename := func() error {
		return os.Rename(tmpPath,
			historyIndexPath(dir, segment))
	}
	var renameErr error
	if opts.renameGate != nil {
		renameErr = opts.renameGate(info.Size(),
			info.ModTime(), tmpPath, total, rename)
	} else if !opts.stillValid() {
		renameErr = errHistoryIndexBuildCancelled
	} else {
		renameErr = rename()
	}
	if renameErr != nil {
		_ = os.Remove(tmpPath)
		return result, renameErr
	}
	if err := syncHistoryDir(dir); err != nil {
		return result, err
	}
	result.Built = true
	result.Bytes = total
	return result, nil
}

// --- Validation ------------------------------------------------------

func readHistoryIndexHeader(idxPath string) (
	historyIndexHeader, int64, int64, error) {
	var header historyIndexHeader
	info, err := os.Lstat(idxPath)
	if err != nil {
		return header, 0, 0, err
	}
	if !info.Mode().IsRegular() {
		return header, 0, 0, fmt.Errorf("sidecar is not a regular file")
	}
	f, err := os.Open(idxPath)
	if err != nil {
		return header, 0, 0, err
	}
	defer f.Close()
	reader := bufio.NewReaderSize(f, 4096)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		return header, 0, 0, fmt.Errorf("sidecar header unreadable")
	}
	if int64(len(line)) > historyIndexHeaderMaxBytes {
		return header, 0, 0, fmt.Errorf("sidecar header too large")
	}
	if err := json.Unmarshal(bytes.TrimSpace(line), &header); err != nil {
		return header, 0, 0, fmt.Errorf("sidecar header malformed")
	}
	return header, int64(len(line)), info.Size(), nil
}

// historyIndexChunkKeys is the exact v2 chunk directory:
// records, both sets' tables, both sets' token chunks.
func historyIndexChunkKeys() []string {
	keys := []string{"records"}
	for _, prefix := range []string{"native", "aggregate",
		"tokens.native", "tokens.aggregate"} {
		for _, table := range historyIndexTables {
			keys = append(keys, prefix+"."+table)
		}
	}
	return keys
}

// historyIndexChunkAlias is the only alias a chunk key may
// carry ("" = the chunk must be present, never an alias).
func historyIndexChunkAlias(key string) string {
	for _, table := range historyIndexTables {
		switch key {
		case "aggregate." + table:
			return "native." + table
		case "tokens.aggregate." + table:
			return "tokens.native." + table
		}
	}
	return ""
}

func historyIndexHeaderMatches(header historyIndexHeader,
	segment string, segSize, segMtimeSec, headerLen,
	idxSize int64) bool {
	if header.Magic != historyIndexMagic ||
		header.Version != historyIndexVersion ||
		header.Segment != segment ||
		header.SegmentSize != segSize ||
		header.SegmentMtime != segMtimeSec ||
		header.RecordCount < 0 ||
		header.PayloadBytes <= 0 ||
		headerLen+header.PayloadBytes != idxSize ||
		header.Encoding != "gzip-chunks" ||
		len(header.Chunks) != 1+4*len(historyIndexTables) {
		return false
	}
	for _, key := range historyIndexChunkKeys() {
		chunk, ok := header.Chunks[key]
		if !ok {
			return false
		}
		if alias := historyIndexChunkAlias(key); chunk.Same != "" {
			// Only aggregate chunks alias, only to their
			// native counterpart, with no payload of
			// their own. An old-version or mis-aliased
			// sidecar fails here and backfill rebuilds it.
			if alias == "" || chunk.Same != alias ||
				chunk.Offset != 0 || chunk.Length != 0 ||
				chunk.CRC32B != "" {
				return false
			}
			continue
		}
		if chunk.Offset < 0 || chunk.Length <= 0 ||
			len(chunk.CRC32B) != 8 {
			return false
		}
	}
	return true
}

// unpackNarrowUnsigned decodes one packed token-chunk
// column: canonical base64 of little-endian unsigned values
// at the narrowest of 1/2/4 bytes per entry. It returns the
// values and the column maximum.
func unpackNarrowUnsigned(packed string, n int) ([]uint64, uint64, error) {
	raw, err := base64.StdEncoding.Strict().DecodeString(packed)
	if err != nil || packBase64(raw) != packed {
		return nil, 0, fmt.Errorf("not canonical base64")
	}
	if n == 0 {
		if len(raw) != 0 {
			return nil, 0, fmt.Errorf("packed column for 0 entries")
		}
		return nil, 0, nil
	}
	if len(raw)%n != 0 {
		return nil, 0, fmt.Errorf("packed column length %d for %d entries", len(raw), n)
	}
	width := len(raw) / n
	if width != 1 && width != 2 && width != 4 {
		return nil, 0, fmt.Errorf("packed column width %d", width)
	}
	vals := make([]uint64, n)
	var max uint64
	for i := range vals {
		var v uint64
		for b := 0; b < width; b++ {
			v |= uint64(raw[width*i+b]) << (8 * b)
		}
		vals[i] = v
		if v > max {
			max = v
		}
	}
	// The builder emits the narrowest width; anything wider
	// is not a chunk it wrote.
	want := 1
	if max > math.MaxUint16 {
		want = 4
	} else if max > math.MaxUint8 {
		want = 2
	}
	if width != want {
		return nil, 0, fmt.Errorf("packed column width %d, want narrowest %d", width, want)
	}
	return vals, max, nil
}

// unpackTokenU8 decodes a one-byte-per-entry token column
// (field ids, kinds) from canonical base64.
func unpackTokenU8(packed string, n int) ([]uint64, error) {
	raw, err := base64.StdEncoding.Strict().DecodeString(packed)
	if err != nil || packBase64(raw) != packed {
		return nil, fmt.Errorf("not canonical base64")
	}
	if len(raw) != n {
		return nil, fmt.Errorf("u8 column length %d for %d entries", len(raw), n)
	}
	vals := make([]uint64, n)
	for i, b := range raw {
		vals[i] = uint64(b)
	}
	return vals, nil
}

// validateTokenChunk checks one v2 token chunk's shape:
// version (v1 token chunks are rejected), sorted unique
// newline-joined dictionaries with no control bytes, packed
// entry columns at canonical narrow widths, entry ids in
// range, kinds, counts, recency, entry ordering (tokenId,
// then count/last desc, value byte-length/value/field asc,
// kind priority identity>value>token), no duplicate entry
// tuples, and every dictionary string referenced.
func validateTokenChunk(raw []byte, recordCount int) error {
	var probe struct {
		V       *int     `json:"v"`
		Fields  []string `json:"fields"`
		Tokens  *string  `json:"tokens"`
		Values  *string  `json:"values"`
		Entries *struct {
			N     *int    `json:"n"`
			Token *string `json:"token"`
			Field *string `json:"field"`
			Value *string `json:"value"`
			Kind  *string `json:"kind"`
			Count *string `json:"count"`
			Last  *string `json:"last"`
		} `json:"entries"`
		Truncated *bool `json:"truncated"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&probe); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return fmt.Errorf("token chunk trailing data")
	}
	if probe.V == nil || *probe.V != historyIndexTokenVersion ||
		probe.Fields == nil || probe.Tokens == nil ||
		probe.Values == nil || probe.Entries == nil ||
		probe.Truncated == nil ||
		probe.Entries.N == nil || probe.Entries.Token == nil ||
		probe.Entries.Field == nil || probe.Entries.Value == nil ||
		probe.Entries.Kind == nil || probe.Entries.Count == nil ||
		probe.Entries.Last == nil {
		return fmt.Errorf("token chunk header shape mismatch")
	}
	n := *probe.Entries.N
	if n < 0 || n > historyIndexTokenMaxEntries ||
		len(probe.Fields) > len(historyIndexTokenFields) {
		return fmt.Errorf("token chunk size out of bounds")
	}
	tokens := splitTokenDictionary(*probe.Tokens)
	values := splitTokenDictionary(*probe.Values)
	if len(tokens) > n || len(values) > n {
		// Every dictionary string is referenced by an entry.
		return fmt.Errorf("token chunk dictionary larger than entries")
	}
	sortedUnique := func(list []string) bool {
		for i, s := range list {
			if s == "" || tokenValueHasControl(s) ||
				(i > 0 && list[i-1] >= s) {
				return false
			}
		}
		return true
	}
	if !sortedUnique(probe.Fields) || !sortedUnique(tokens) ||
		!sortedUnique(values) {
		return fmt.Errorf("token chunk lists not sorted unique")
	}
	for _, field := range probe.Fields {
		if _, ok := historyIndexTokenFields[field]; !ok {
			return fmt.Errorf(
				"token chunk field %q not suggestable", field)
		}
	}
	for _, value := range values {
		if strings.EqualFold(strings.TrimSpace(value),
			"[REDACTED]") {
			return fmt.Errorf("token chunk holds redacted value")
		}
	}
	tokenIDs, _, err := unpackNarrowUnsigned(*probe.Entries.Token, n)
	if err != nil {
		return fmt.Errorf("token chunk token column: %w", err)
	}
	fieldIDs, err := unpackTokenU8(*probe.Entries.Field, n)
	if err != nil {
		return fmt.Errorf("token chunk field column: %w", err)
	}
	valueIDs, _, err := unpackNarrowUnsigned(*probe.Entries.Value, n)
	if err != nil {
		return fmt.Errorf("token chunk value column: %w", err)
	}
	kinds, err := unpackTokenU8(*probe.Entries.Kind, n)
	if err != nil {
		return fmt.Errorf("token chunk kind column: %w", err)
	}
	counts, _, err := unpackNarrowUnsigned(*probe.Entries.Count, n)
	if err != nil {
		return fmt.Errorf("token chunk count column: %w", err)
	}
	lasts, _, err := unpackNarrowUnsigned(*probe.Entries.Last, n)
	if err != nil {
		return fmt.Errorf("token chunk last column: %w", err)
	}
	fieldUsed := make([]bool, len(probe.Fields))
	tokenUsed := make([]bool, len(tokens))
	valueUsed := make([]bool, len(values))
	seen := make(map[[4]uint64]bool, n)
	for i := 0; i < n; i++ {
		tokenID, fieldID, valueID := tokenIDs[i], fieldIDs[i], valueIDs[i]
		kind, count, last := kinds[i], counts[i], lasts[i]
		// last stores lastRecIdx+1: 1..recordCount. 0 would
		// decode to -1, which no real entry has.
		if tokenID >= uint64(len(tokens)) ||
			fieldID >= uint64(len(probe.Fields)) ||
			valueID >= uint64(len(values)) ||
			kind > historyTokenKindIdentity ||
			count < 1 || last < 1 ||
			last > uint64(recordCount) {
			return fmt.Errorf("token chunk entry %d invalid", i)
		}
		tuple := [4]uint64{tokenID, fieldID, valueID, kind}
		if seen[tuple] {
			return fmt.Errorf("token chunk entry %d duplicate", i)
		}
		seen[tuple] = true
		fieldUsed[fieldID] = true
		tokenUsed[tokenID] = true
		valueUsed[valueID] = true
		if i == 0 {
			continue
		}
		// Strictly increasing under the builder's entry
		// order. Value/field ids compare as their strings
		// (sorted dictionaries).
		prev := i - 1
		less := false
		switch {
		case tokenIDs[prev] != tokenID:
			less = tokenIDs[prev] < tokenID
		case counts[prev] != count:
			less = counts[prev] > count
		case lasts[prev] != last:
			less = lasts[prev] > last
		case len(values[valueIDs[prev]]) != len(values[valueID]):
			less = len(values[valueIDs[prev]]) < len(values[valueID])
		case valueIDs[prev] != valueID:
			less = valueIDs[prev] < valueID
		case fieldIDs[prev] != fieldID:
			less = fieldIDs[prev] < fieldID
		default:
			less = kinds[prev] > kind
		}
		if !less {
			return fmt.Errorf(
				"token chunk entries out of order at %d", i)
		}
	}
	for _, used := range [][]bool{fieldUsed, tokenUsed, valueUsed} {
		for _, u := range used {
			if !u {
				return fmt.Errorf(
					"token chunk dictionary entry unreferenced")
			}
		}
	}
	return nil
}

// historyIndexHeaderValid is the cheap backfill check: header
// identity vs the segment, without reading the payload.
func historyIndexHeaderValid(dir, segment string,
	segSize, segMtimeSec int64) bool {
	_, ok := historyIndexHeaderInfo(dir, segment, segSize,
		segMtimeSec)
	return ok
}

// historyIndexHeaderInfo is historyIndexHeaderValid plus
// the header record count, for progress stats.
func historyIndexHeaderInfo(dir, segment string,
	segSize, segMtimeSec int64) (int, bool) {
	header, headerLen, idxSize, err := readHistoryIndexHeader(
		historyIndexPath(dir, segment))
	if err != nil {
		return 0, false
	}
	if !historyIndexHeaderMatches(header, segment, segSize,
		segMtimeSec, headerLen, idxSize) {
		return 0, false
	}
	return header.RecordCount, true
}

// validateHistoryIndex fully validates a sidecar against its
// segment: header, payload size, CRC32B, and payload shape.
func validateHistoryIndex(dir, segment string,
	segSize, segMtimeSec int64) error {
	idxPath := historyIndexPath(dir, segment)
	header, headerLen, idxSize, err := readHistoryIndexHeader(idxPath)
	if err != nil {
		return err
	}
	if !historyIndexHeaderMatches(header, segment, segSize,
		segMtimeSec, headerLen, idxSize) {
		return fmt.Errorf("sidecar header does not match segment")
	}
	data, err := os.ReadFile(idxPath)
	if err != nil {
		return err
	}
	if int64(len(data)) != idxSize {
		return fmt.Errorf("sidecar changed during validation")
	}
	payload := data[headerLen:]
	for key, chunk := range header.Chunks {
		if chunk.Same != "" {
			if _, ok := header.Chunks[chunk.Same]; !ok ||
				chunk.Offset != 0 || chunk.Length != 0 {
				return fmt.Errorf(
					"sidecar chunk %s bad alias", key)
			}
			continue
		}
		if chunk.Offset < 0 || chunk.Length <= 0 ||
			chunk.Offset+chunk.Length >
				int64(len(payload)) ||
			fmt.Sprintf("%08x", crc32b(
				payload[chunk.Offset:chunk.Offset+chunk.Length])) !=
				chunk.CRC32B {
			return fmt.Errorf("sidecar chunk %s CRC mismatch",
				key)
		}
		gz, err := gzip.NewReader(bytes.NewReader(
			payload[chunk.Offset : chunk.Offset+chunk.Length]))
		if err != nil {
			return fmt.Errorf("sidecar chunk %s not gzip: %w",
				key, err)
		}
		raw, err := io.ReadAll(io.LimitReader(gz, 64<<20))
		if err != nil {
			return fmt.Errorf("sidecar chunk %s gunzip: %w",
				key, err)
		}
		if key == "records" {
			var probe struct {
				N int `json:"n"`
			}
			if err := json.Unmarshal(raw, &probe); err != nil ||
				probe.N != header.RecordCount {
				return fmt.Errorf(
					"sidecar records chunk shape mismatch")
			}
		}
		if strings.HasPrefix(key, "tokens.") {
			if err := validateTokenChunk(raw,
				header.RecordCount); err != nil {
				return fmt.Errorf(
					"sidecar chunk %s shape mismatch: %w",
					key, err)
			}
		}
	}
	return nil
}

// --- Lifecycle helpers ----------------------------------------------

// sweepOrphanIndexesWithBuilder removes up to limit orphan
// sidecars/tmp files: tmp files always (outside a build they
// are crash leftovers), sidecars whose segment is gone or
// which are not regular files. A tmp beside a queued/running
// build is that build's work in progress and is left alone;
// other removals cancel any build for the segment first so
// it cannot recreate the file after the sweep. Returns how
// many were removed.
func sweepOrphanIndexesWithBuilder(dir string,
	segs []segmentInfo, limit int,
	builder *historyIndexBuilder) int {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	present := make(map[string]bool, len(segs))
	for _, seg := range segs {
		present[seg.name] = true
	}
	removed := 0
	for _, e := range entries {
		if removed >= limit {
			break
		}
		name := e.Name()
		var segment string
		orphan := false
		switch {
		case strings.HasSuffix(name, ".jsonl"+historyIndexTmpSuf):
			segment = strings.TrimSuffix(name, historyIndexTmpSuf)
			orphan = true
		case strings.HasSuffix(name, ".jsonl"+historyIndexSuffix):
			segment = strings.TrimSuffix(name, historyIndexSuffix)
			if !present[segment] {
				orphan = true
			} else if info, err := e.Info(); err != nil ||
				!info.Mode().IsRegular() {
				orphan = true
			}
		case strings.HasSuffix(name, ".jsonl"+sparseBackupSuffix):
			segment = strings.TrimSuffix(name, sparseBackupSuffix)
			orphan = !present[segment]
		case strings.HasSuffix(name,
			".jsonl"+sparseMigrateTmpSuffix):
			segment = strings.TrimSuffix(name,
				sparseMigrateTmpSuffix)
			orphan = true
		default:
			continue
		}
		if _, ok := parseSegmentName(segment); !ok || !orphan {
			continue
		}
		if strings.HasSuffix(name, historyIndexTmpSuf) &&
			builder.isQueuedOrRunning(dir, segment) {
			continue // live build tmp, not a crash leftover
		}
		builder.invalidate(dir, segment)
		if os.Remove(filepath.Join(dir, name)) == nil {
			removed++
		}
	}
	return removed
}

func sweepOrphanIndexes(dir string, segs []segmentInfo,
	limit int) int {
	return sweepOrphanIndexesWithBuilder(dir, segs, limit,
		globalIndexBuilder)
}

// deleteAllHistoryIndexesWithBuilder cancels every build
// for dir, then removes every segment sidecar/tmp in dir.
// Used before aggregate renames and on purge: a
// filename-bearing index must never survive beside an
// aggregate segment, and a cancelled build's rename gate
// refuses to recreate one afterwards.
func deleteAllHistoryIndexesWithBuilder(dir string,
	builder *historyIndexBuilder) error {
	builder.invalidateDir(dir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var firstErr error
	for _, e := range entries {
		name := e.Name()
		var segment string
		switch {
		case strings.HasSuffix(name, ".jsonl"+historyIndexTmpSuf):
			segment = strings.TrimSuffix(name, historyIndexTmpSuf)
		case strings.HasSuffix(name, ".jsonl"+historyIndexSuffix):
			segment = strings.TrimSuffix(name, historyIndexSuffix)
		case strings.HasSuffix(name, ".jsonl"+sparseBackupSuffix):
			// Backups hold pre-migration records: aggregate
			// and purge must not leave filename detail in them.
			segment = strings.TrimSuffix(name, sparseBackupSuffix)
		case strings.HasSuffix(name,
			".jsonl"+sparseMigrateTmpSuffix):
			segment = strings.TrimSuffix(name,
				sparseMigrateTmpSuffix)
		default:
			continue
		}
		if _, ok := parseSegmentName(segment); !ok {
			continue
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil &&
			!os.IsNotExist(err) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func deleteAllHistoryIndexes(dir string) error {
	return deleteAllHistoryIndexesWithBuilder(dir,
		globalIndexBuilder)
}

// indexOutcome is the cached per-segment build outcome.
type indexOutcome int

const (
	indexOutcomeUnknown indexOutcome = iota
	indexOutcomeValid                // header-valid sidecar on disk
	indexOutcomeBuilt                // builder published a sidecar
	indexOutcomeRefused              // builder refused; scan fallback
	indexOutcomeSkipped              // >50% of segment, or empty
)

// indexBackfillState remembers per-segment outcomes so a
// refused/skipped/valid segment is not retried or revalidated
// every flush interval. Entries are pruned to live segments.
// The builder goroutine records completions through it, so
// it is mutex-guarded; epoch bumps on reset so a completion
// racing a purge/aggregate reset cannot repopulate the
// cache for a segment that no longer exists.
type indexCacheEntry struct {
	segSize  int64
	segMtime int64 // unix seconds
	idxSize  int64 // -1 when absent
	idxMtime int64
	records  int64 // indexed records; -1 unknown, 0 none
	outcome  indexOutcome
}

type indexBackfillState struct {
	mu      sync.Mutex
	done    map[string]indexCacheEntry
	epoch   uint64
	version uint64               // bumps on outcome changes (stats cache)
	builder *historyIndexBuilder // nil = global builder
}

func (s *indexBackfillState) builderOrGlobal() *historyIndexBuilder {
	if s.builder != nil {
		return s.builder
	}
	return globalIndexBuilder
}

func (s *indexBackfillState) reset() {
	s.mu.Lock()
	s.done = nil
	s.epoch++
	s.version++
	s.mu.Unlock()
}

func (s *indexBackfillState) entry(
	segment string) (indexCacheEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.done[segment]
	return entry, ok
}

func (s *indexBackfillState) deleteDone(segment string) {
	s.mu.Lock()
	if _, ok := s.done[segment]; ok {
		delete(s.done, segment)
		s.version++
	}
	s.mu.Unlock()
}

func (s *indexBackfillState) outcomeVersion() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.version
}

func (s *indexBackfillState) pruneDone(present map[string]bool) {
	s.mu.Lock()
	for name := range s.done {
		if !present[name] {
			delete(s.done, name)
		}
	}
	s.mu.Unlock()
}

func (s *indexBackfillState) markDoneLocked(dir, segment string,
	seg segmentInfo, records int64, outcome indexOutcome) {
	if s.done == nil {
		s.done = make(map[string]indexCacheEntry)
	}
	entry := indexCacheEntry{segSize: seg.size,
		segMtime: seg.newest.Unix(), idxSize: -1,
		records: records, outcome: outcome}
	if info, err := os.Lstat(
		historyIndexPath(dir, segment)); err == nil {
		entry.idxSize = info.Size()
		entry.idxMtime = info.ModTime().Unix()
	}
	s.done[segment] = entry
	s.version++
}

func (s *indexBackfillState) markDoneOutcome(dir string,
	seg segmentInfo, records int64, outcome indexOutcome) {
	s.mu.Lock()
	s.markDoneLocked(dir, seg.name, seg, records, outcome)
	s.mu.Unlock()
}

func (s *indexBackfillState) markDone(dir, segment string,
	seg segmentInfo) {
	s.markDoneOutcome(dir, seg, -1, indexOutcomeValid)
}

// completionCallback records a builder outcome in the cache.
// It captures the state epoch at enqueue: after a reset
// (purge/aggregate) the callback is a no-op. Segment size/
// mtime are re-stat'ed so the entry matches what is on disk
// now, not what was queued.
func (s *indexBackfillState) completionCallback(dir,
	segment string) func(historyIndexResult, error) {
	s.mu.Lock()
	epoch := s.epoch
	s.mu.Unlock()
	return func(result historyIndexResult, err error) {
		outcome := indexOutcomeBuilt
		switch {
		case errors.Is(err, errHistoryIndexRefused):
			outcome = indexOutcomeRefused
		case result.Skipped:
			outcome = indexOutcomeSkipped
		case err != nil:
			return
		}
		info, serr := os.Lstat(filepath.Join(dir, segment))
		if serr != nil {
			return
		}
		seg := segmentInfo{name: segment, size: info.Size(),
			newest: info.ModTime()}
		s.mu.Lock()
		if s.epoch == epoch {
			s.markDoneLocked(dir, segment, seg,
				int64(result.Records), outcome)
		}
		s.mu.Unlock()
	}
}

// enqueueBuild queues one segment on the shared builder.
// Rotation passes priority=true so a freshly sealed segment
// jumps queued backfill. Returns true when a new request
// was queued (false when deduped against queued/running).
func (s *indexBackfillState) enqueueBuild(dir string,
	seg segmentInfo, priority bool) bool {
	queued, _ := s.builderOrGlobal().enqueue(dir, seg.name,
		priority, s.completionCallback(dir, seg.name))
	return queued
}

// backfillOne enqueues at most one sealed segment's sidecar
// build on the async builder, newest first; it never builds
// synchronously. Segments already queued/running are
// skipped so each pass enqueues the next-oldest candidate.
// The newest segment is the active tail: any stale sidecar
// beside it is removed, any queued build for it cancelled,
// and it is never enqueued. Returns true when a build was
// enqueued (attempted).
func (s *indexBackfillState) backfillOne(dir string,
	segs []segmentInfo) bool {
	if len(segs) == 0 {
		return false
	}
	builder := s.builderOrGlobal()
	present := make(map[string]bool, len(segs))
	for _, seg := range segs {
		present[seg.name] = true
	}
	s.pruneDone(present)
	active := segs[len(segs)-1]
	removeHistoryIndexWithBuilder(dir, active.name, builder)
	s.deleteDone(active.name)
	for i := len(segs) - 2; i >= 0; i-- {
		seg := segs[i]
		if builder.isQueuedOrRunning(dir, seg.name) {
			continue
		}
		idxInfo, idxErr := os.Lstat(historyIndexPath(dir, seg.name))
		idxSize, idxMtime := int64(-1), int64(0)
		if idxErr == nil {
			idxSize = idxInfo.Size()
			idxMtime = idxInfo.ModTime().Unix()
		}
		if entry, ok := s.entry(seg.name); ok &&
			entry.segSize == seg.size &&
			entry.segMtime == seg.newest.Unix() &&
			entry.idxSize == idxSize &&
			entry.idxMtime == idxMtime {
			continue
		}
		if idxErr == nil && idxInfo.Mode().IsRegular() {
			if records, ok := historyIndexHeaderInfo(dir,
				seg.name, seg.size,
				seg.newest.Unix()); ok {
				s.markDoneOutcome(dir, seg,
					int64(records), indexOutcomeValid)
				continue
			}
		}
		s.enqueueBuild(dir, seg, false)
		return true
	}
	return false
}

// indexStats sums sidecar bytes beside all segments and
// counts sealed segments (all but the active tail) with a
// sidecar present. Header-valid indexed/remaining counts
// for progress live in computeIndexProgress.
func indexStats(segs []segmentInfo) (indexBytes int64,
	indexed int, segmentBytes int64) {
	for i, seg := range segs {
		segmentBytes += seg.size
		if seg.hasIndex {
			indexBytes += seg.indexSize
			if i < len(segs)-1 {
				indexed++
			}
		}
	}
	return indexBytes, indexed, segmentBytes
}
