# History index cache — design and built contract (2026-12-27)

Status: index and word-wheel search built on
`feature/history-index`, live-tested iteratively on Erebor, and
still unmerged/unreleased; Jer gates merge/release. The sort optimization
(counts only on range/table/filter change, per-record decorate
cache, probe only when needed) is preserved; the sidecar attacks
the remaining cost, the full-range segment scan itself.

## Problem, measured

A History sort/page/count/search request rescans every JSONL
segment in range in PHP: decode each record, normalize rows,
match filters, collect locators, sort. Synthetic benchmark with
the real `config.php` (Jer-like row mix, ~4.2 KB/record):

| Range | Records / bytes | Sort by File, before | After uncommitted fix |
|---|---|---|---|
| 6 h | 10,800 / 45.7 MB | 3,153 ms | 1,711 ms |
| 24 h | 43,200 / 182.9 MB | 12,180 ms (12 s cap) | 6,407 ms |
| 6 h search | 10,800 / 45.7 MB | 7,562 ms | 4,180 ms |

That is seconds of single-core PHP per click — the audible fan.
JS rendering is negligible by comparison. Segments rotate at
≤ 4 MiB (`segmentCap`), so a 24 h range is ~46 segment files;
the newest is the active append tail, the rest are immutable.

## Requirements

Exact current semantics, no approximations:

- Sort by any displayed column, asc/desc, nulls last either way,
  chronological tie-break, exact `total_rows`/`total_pages`,
  page jump to any depth, 50,000-row sorted export.
- Dropdown counts for all seven tables under the same
  range/disk/search/correlation/element filters; detail
  (aggregate/full) counts; `complete=false` honesty under caps.
- Search `q`: case-insensitive substring over the decorated row
  JSON haystack.
- Correlation exact/prefix match; element filters with identity
  semantics (client/user via SMB source strings, share via path
  prefix, file via rel/path/old/new, process via sources+comm),
  same-dimension OR, cross-dimension AND/OR left-to-right.
- Metadata range by event receipt with 1 h lookahead; aggregate
  rows by event first/last overlap.
- Filename policy: full vs aggregate row sets, including
  `forceAggregate` collapsing stored full rows at query time
  while a privacy switch is pending, and mixed datasets.
- Active segment appends (flush every 15 s / 256 KiB); purge
  (extended and accumulated), aggregate-in-place, pressure/
  depth/cap pruning, pool disappearance.
- Privacy: an index containing filenames is exactly as
  sensitive as the segment. Same directory, `0600`, counted in
  caps, deleted by purge, rewritten by aggregate, never in the
  existing-history download, never on flash.
- Crash consistency: a torn/stale index must never produce
  wrong rows; worst case it is ignored and that segment is
  scanned the current way.
- Bounds everywhere: builder RAM, index bytes, query RAM,
  backfill CPU. No new runtime dependency; daemon stays
  stdlib-only static Go; PHP stays dependency-free.

## Options evaluated

### A. Daemon-written per-segment columnar sidecar (recommended)

For each sealed segment, the daemon writes
`segment-….jsonl.idx` beside it: a record directory plus, per
table and per detail set (full/aggregate), dictionary-encoded
string columns, typed numeric/bool columns with null bitmaps,
multi-value columns (disks, sources, match identities), and
row locators (record index, row index). PHP query reads only
the columns the request needs, evaluates range/disk/filter/
search/counts over compact arrays, sorts matching values with
the existing PHP comparator, then fetches only the page's rows
from JSONL through the existing locator fetch + decorate path.

Prototype (synthetic 24 h, 43,200 records, 167.7 MB JSONL,
~3.9 KB/record, writes table only, Python — pessimistic vs PHP
`unpack`/`sort` on typed arrays):

- Sidecar size 4.57 MB for writes (129,600 rows); all seven
  tables estimated 12–20 MB, roughly 7–12% of segment bytes.
  Dictionary repetition (same files/sources every tick) is
  what makes this small; worst case all-unique strings the
  dictionary approaches the JSONL string bytes, still bounded
  by segment size.
- Load + sort writes by File: ~212 ms (vs 6,407 ms PHP scan).
- Filter count (share=media): ~4 ms.
- Build from JSONL re-read: 3.15 s in Python for 168 MB;
  incremental build in the daemon from the record struct it
  already has is near-free per tick, and backfill re-read in
  Go is ~15 ms per 4 MiB segment.

Pros: no dependency; immutable sealed segments make
invalidation trivial (size/mtime/record-count in header,
mismatch = ignore + scan); PHP keeps owning exact sort/filter
semantics for the page fetch; index is deletable cache, JSONL
remains source of truth; rollback = old plugin ignores `.idx`.
Cons: projection logic (normalize + aggregate mapping) must be
mirrored in Go and kept in differential-test lockstep with
PHP; a second on-disk format to version; index bytes consume
pool cap.

### B. SQLite database on the pool

Prototype: rows table for reads+writes only, projection
columns + search haystack + 4 indexes: 132.1 MB against a
167.7 MB segment, before processes/SMB/metadata/disks and
before sort indexes for other columns. Queries are excellent
(sort page ~0–4 ms, count 2 ms, `LIKE` search 238 ms,
correlation 6 ms), but:

- Go stdlib has no SQLite driver. CGO breaks the static
  binary; a pure-Go driver is a large third-party dependency
  in a root daemon.
- PHP `pdo_sqlite` presence on Unraid is unverified; the query
  path would depend on it.
- Dual-write consistency (JSONL + DB) across crash, purge,
  aggregate rewrite, pressure pruning, and pool loss is a
  second storage engine to keep honest; WAL files, vacuum,
  and cap accounting included.
- Collation mismatch: exact sort is PHP `strnatcasecmp` with
  numeric-string float comparison and nulls-last; SQLite
  `COLLATE NOCASE` is not that order. Exactness would need
  custom collation or post-sort in PHP, surrendering much of
  the win.
- Search substring needs FTS5 trigram or a haystack column
  (the 132 MB above includes one).

Rejected: dependency + dual-write + collation, for query speed
the sidecar already reaches.

### C. PHP tmpfs locator/projection cache

Cache matched locators + sort values (or full projections) in
`/var/local/...` keyed by query fingerprint + segment
generation. First click still scans seconds; sort change needs
values for the new column, so the cache must hold all columns
— PHP arrays for 130k rows are >100 MB and unserialize per
request costs seconds itself. Active-segment appends change
the generation every flush, so live-edge ranges miss anyway.
Filenames in tmpfs need purge coupling. Rejected as primary;
a small result cache could layer later if profiling asks.

### D. Daemon query service (Go scans on demand)

PHP asks the daemon over a socket; Go scans segments
(parallel) and returns locators. Prototype Go full decode +
sort of the 168 MB synthetic: 2.4 s single worker, 1.8 s on
4 workers — better than PHP, still a fan spin per click, and
it duplicates normalize/filter/sort semantics in Go behind an
IPC + auth surface. Rejected: pays the semantics-duplication
cost of A without A's persistent win.

### E. Record-directory-only sidecar

Offsets/times/correlation/counts per record. Helps range
pruning, correlation lookup, and unfiltered counts; does
nothing for sort-by-file, element filters, or search, which
are the reported pain. Insufficient alone; it is included as
one section of A.

### F. Pre-sorted index per column / replace JSONL with columnar primary store

Pre-sorting multiplies storage by column count and still
needs filter evaluation. Replacing JSONL makes the index the
source of truth: migration, download/export format, audit
story, and crash recovery all change at once. Both rejected;
A keeps JSONL authoritative and the index disposable.

## Recommended design (A), in detail

### Files and lifecycle

- `segment-YYYYMMDDTHHMMSS.mmm.jsonl.idx` beside each sealed
  segment, same hidden pool directory (or RAM-ring tmpfs),
  `0600`, written to `.idx.tmp`, fsynced, renamed, directory
  fsynced — same pattern as aggregate temps.
- Sealed segments only. The active tail (≤ 4 MiB) is scanned
  with the current PHP path and merged; that bounds tail cost
  to ~150 ms and removes append-invalidation entirely. RAM
  ring segments get the same treatment; its active segment is
  likewise scanned.
- Header: magic, format version, segment name, segment size,
  segment mtime, record count, first/last record time,
  section directory (offset/length per section), CRC32C of
  the sidecar body. Query validates name+size+mtime against
  the segment listing it already stats; any mismatch, unknown
  version, or CRC failure = ignore sidecar, scan that segment
  the current way. Wrong answers are structurally impossible:
  page rows are always fetched from JSONL by locator and
  decorated by PHP; the index only decides which locators
  match and in what order, and differential tests pin that
  decision to the scan path.
- Build triggers: daemon at segment rotation (incremental
  column builders accumulated per tick from the retained
  record struct, RAM-bounded; fall back to re-reading the
  sealed segment if the builder bound trips), plus bounded
  background backfill for pre-existing segments — at most one
  segment or ~4 MiB of input per flush interval, newest
  first, only while extended history is enabled and the pool
  is present. Queries during backfill mix indexed and scanned
  segments transparently.
- Prune/pressure/depth: segment and sidecar deleted as a
  pair; orphan sidecars swept by the daemon on the same
  bounded cadence. Index bytes count toward min/max caps,
  pressure yielding, Accumulated-data readout, and the
  estimate (apply the observed index/segment ratio). If a
  sidecar would exceed 50% of its segment's bytes
  (pathological all-unique strings), skip writing it; that
  segment stays scan-served.
- Purge extended/accumulated: delete sidecars with segments,
  RAM ring sidecars with RAM segments. Aggregate-in-place:
  delete all sidecars before segment renames begin (so a crash
  mid-rename cannot leave a full-detail index beside
  aggregate segments), rebuild aggregate-only sidecars after;
  query-time `forceAggregate` enforcement is unchanged and
  remains the privacy backstop. Filenames-off segments get
  aggregate-set columns only — no filename dictionary exists
  to leak. Capture-off RAM records likewise.
- Download/export: sidecars excluded, exactly like aggregate
  temps today. File-viewer manifest lists index bytes per
  segment so the Accumulated readout stays honest.

### Projection contents

Per detail set (full, aggregate) per table, the normalized
row fields PHP sorts/filters/searches on today, e.g.:

- reads/writes: rel, share, disks[], sources[], direction,
  dir, events, reads, writes, opens, files, last_seen.
- metadata: type, disk, share, source, pid, dir, count,
  path/old/new, event_time_first/last, event_sequence
  first/last, capture correlation id.
- processes: comm, pid, count, read/write/block rates.
- smb: client, user, share, rel, access, pid, deleted, count.
- overflow: disk, process, pid, dir, reads/writes/opens/
  events, distinct_refused, distinct_lower_bound.
- disks: logical/device, read/write MB/s, IOPS, util — this
  also serves `retained_disk_series` bucketing without a scan.
- Record directory: offset, length, capture time (unixnano),
  window_sec, sequence, correlation id (dictionary), per-table
  row counts, detail flag. Range, correlation prefix, records
  in range, and unfiltered counts come from here.
- Match-identity multi-columns mirroring
  `iolens_retained_filter_match`: file values (rel/path/old/
  new), share, client, user, source list, process candidates,
  disk list. The Go builder derives them; differential tests
  compare against PHP on synthetic corpora.

Both detail sets are stored when the segment holds full rows
(aggregate set derived in Go via the existing
`aggregateRetainedRecord` path), so a pending privacy switch
queries the aggregate set with no scan and no filename
dictionary read. Aggregate-only segments store one set.

### Query path

1. List segments as today. For each segment in range: valid
   sidecar → column evaluation; else current streamed scan
   of that segment (active tail always this path). Existing
   caps/deadline apply to scanned bytes; indexed segments do
   not consume scan caps, so `complete=false` only when a
   fallback scan truncates.
2. Matching locators + sort values merge across segments;
   existing PHP comparator sorts (nulls last, seq tie-break);
   locator cap 250,000 retained initially, with exact totals
   from columns even when `sort_truncated`. Raising the cap
   via a bounded top-k heap for shallow pages is a follow-up,
   not v1.
3. Counts for other tables evaluate their columns under the
   same predicates; the uncommitted `count=1` gating stays,
   so sort/page clicks skip even that.
4. Search: candidate rows from dictionary substring scan
   (unique strings, not rows), numeric/bool/correlation/time
   string forms from columns and the record directory; every
   candidate verified against the exact decorated haystack by
   fetching its record. Queries that could match across JSON
   syntax boundaries (contain `"{}[]:,` or backslash, or are a
   substring of a JSON key name) fall back to scanning —
   exactness preserved, exotic queries pay today's cost.
5. Page fetch, decorate, response shape: unchanged.

### Bounds and costs (24 h synthetic, extrapolated)

- Disk: +7–12% of segment bytes typical, hard skip at 50%.
  Counts toward caps, so depth shrinks slightly at fixed cap
  — the honest trade, shown in Accumulated data.
- Daemon CPU: incremental builder per tick is dictionary
  inserts for rows already in hand; rotation writes ~0.5 MB
  sidecar per 4 MiB segment. Backfill ≤ ~15 ms Go parse per
  segment per flush interval.
- Query CPU/RAM: sort-by-file target < 300 ms at 24 h
  (prototype 212 ms in Python including loading all writes
  columns; PHP reads only needed columns, segment by
  segment, releasing dictionaries as it goes). Filter/count
  single-digit ms. Search dictionary scan over unique strings
  plus candidate verification.
- 7 d: ~7× rows; column evaluation and PHP sort of matching
  values scale linearly, still well under the current 12 s
  cap behavior, and totals stay exact past the locator cap.

### Migration and rollback

No segment format change. Old segments backfill in background;
until indexed they scan as today. Sidecar format version in
header; unknown versions ignored and rebuilt. Rollback to a
pre-index plugin: `.idx` files are ignored by segment listing
and query (verified against current name regexes), left as
orphans for the next index-aware purge/sweep; they contain
filename dictionaries, so the release notes must say a
rollback leaves them beside segments until purged — same
sensitivity, same directory, no new exposure.

## Implementation plan

1. Go: sidecar format + builder from `retainedRecord`
   (full + aggregate sets), rotation write, backfill loop,
   pair-delete in prune/purge, delete-before-aggregate,
   cap/stats accounting, orphan sweep. Unit tests: round-trip,
   header validation, builder bound fallback, lifecycle pairs.
2. PHP: sidecar reader + column evaluation merged with
   per-segment scan fallback; search candidates + verification
   + exotic fallback; series from disks columns. Response
   shape unchanged.
3. Differential tests: synthetic corpora (full, aggregate,
   mixed, legacy shapes, metadata lookahead, multi-disk,
   element AND/OR, correlation prefix, search incl. exotic)
   asserting index path == scan path for rows, order, totals,
   counts, detail counts. Existing six JS suites plus Go
   vet/test; PHP lint on Erebor after install, per habit.
4. Docs: DESIGN/AUDIT (index sensitivity, purge/aggregate
   coupling, download exclusion), README, CHANGES, Accumulated
   readout. Benchmark on synthetic 24 h/7 d before asking for
   install/release go; verify visible History sort on Erebor
   only on Jer's go.

## Decisions for Jer

Decided 2026-12-27 (Jer approved the recommended defaults):

- Index bytes count toward caps/pressure: **yes**, honest
  accounting; depth at fixed cap drops ~10%.
- Backfill pace: **one segment per flush interval**.
- Keep 250,000 locator cap in v1: **yes**; top-k heap is a
  follow-up.
- Exotic search fallback to scan: **yes**, subject to the
  search-extension design below (grammar/wildcard/regex do
  not change the exotic rule; quoted JSON-punctuation phrases
  remain the fallback case).

## Search extension: word-wheel, multi-term, wildcard, regex

Added 2026-12-27 at Jer's request. Question: does the sidecar
also power (a) word-wheel autocomplete that reaches beyond the
page in view, in the free-text search boxes, and (b) richer
search — multi-term, wildcard, regex? Answer: yes, the
dictionaries are exactly the right substrate, with one added
structure (a token dictionary) and one hard rule (regex never
runs in PHP's backtracking engine over unbounded input).

### What exists today

One free-text search box in the product: History explorer
Search (`retainedSearch`, placeholder "file, process, client,
correlation ID…"), plus the Correlation prefix box beside it.
Live sections have no free-text search; they have element
filter pivots. So "search boxes" v1 = History Search, with the
Correlation box getting prefix suggestions for free from the
record directory. A live-view search box is a separate product
decision (see scope below), not an index problem.

Current `q` semantics: one case-insensitive substring over the
decorated row JSON haystack, ≤ 200 bytes, control chars
rejected. Everything below must either preserve that as the
default interpretation of a bare term or explicitly version
the change in release notes — silently reinterpreting existing
queries (e.g. a filename containing `*` or `OR`) is not
acceptable.

### Why dictionaries fit word-wheel

Autocomplete needs, per keystroke: candidate values matching a
prefix/substring, ranked, with counts, scoped to
range/table/filters/privacy detail — over the whole retained
range, not the visible page. The sidecar already stores, per
sealed segment, the unique string values per column
(dictionary) and row→dictionary-id columns. That gives:

- **Value prefix**: dictionary stored sorted → binary search
  to the prefix range, walk matches. No row scan.
- **Token prefix** (the useful one for paths): needs one added
  structure, a per-segment **token dictionary**: tokens split
  from path/name/identity values, each with postings to
  dictionary value ids (or directly a frequency + example
  value). Typing `mov` suggests `movies`, `movie-night.mkv`
  path components, etc., even mid-path.
- **Substring**: scan unique dictionary values, not rows.
  60k unique values scanned in ~9 ms (prototype below); rows
  would be 10–100× that. Acceptable per debounced keystroke;
  trigram index only if profiling demands.
- **Counts/ranking**: exact in-range counts require counting
  row→id occurrences under range/filter predicates — that is
  the column evaluation the index already does, but per
  keystroke over 7 d it is the expensive part. Cheaper:
  per-segment dictionary frequencies stored in the sidecar
  (value count + last-seen record time per dictionary entry),
  summed over segments intersecting the range. Counts are
  then exact for whole segments, approximate only at range
  edges and under element filters — label suggestions with
  counts as "in range" only when computed exactly, otherwise
  show no count or a `~`. Ranking does not need exact counts:
  frequency + recency + prefix-quality is enough (below).

### Tokenization

Tokens are for suggestion and multi-term candidate generation
only; exact verification always runs against real rows, so
tokenization can be generous without correctness risk.

- Split values on `/ \ . _ - space` and camelCase humps;
  keep the full basename and full value as tokens too.
  `media/Movies/Alpha.Remux-1080p.mkv` → `media`, `movies`,
  `alpha`, `remux`, `1080p`, `mkv`, `alpha.remux-1080p.mkv`.
- Identities tokenized whole and by part: client IP
  (`192.0.2.25` + octets), user, share, process/comm, disk,
  access, type. Correlation IDs are not tokenized; prefix
  only, from the record directory.
- Case-fold for matching (Unicode simple fold in Go builder;
  PHP verification uses existing `stripos` semantics — note
  `stripos` is ASCII-insensitive only, so non-ASCII case
  variants are candidates that verification may reject;
  suggestions must therefore be verified or labelled, never
  promised as matches).
- Bounds: token length 2–64, ≤ 32 tokens per value, token
  dictionary counts toward the 50%-of-segment skip rule.
  Prototype: 60k unique paths → 10k unique tokens, 47 KB of
  token strings; postings 478k entries before compression —
  postings are the size risk, so store token→value-id
  postings delta/varint encoded and cap tokens per segment,
  dropping lowest-frequency tokens first (suggestions degrade,
  search correctness does not).

### Suggestion ranking and UI

Ranking, in order: exact token-prefix beats value-prefix
beats substring; then in-range frequency; then recency
(last-seen); then shorter value. Field priority breaks ties
(file/share/process/client/user before dir/type/access).
Fuzzy (edit-distance) matching: **not v1** — it needs a
different structure (deletion neighborhood / BK-tree) and
fuzzy suggestions over filenames mostly suggest noise;
revisit only if Jer asks after living with prefix+substring.

Endpoint: `action=retained_suggest`, dual CSRF, read-only,
same source/range/table/disks/filters/detail params as
`retained_query` plus `prefix` (current term being typed,
≤ 64 bytes) and `limit` ≤ 20. Response: suggestions with
`value`, `field`, `kind` (token/value/identity), optional
count, and `complete` flag when unindexed segments were
skipped or caps hit. Hard server budget: ~250 ms deadline,
dictionary sections only, never a JSONL scan — a suggestion
request must never spin the fan; if it cannot answer from
indexes + active tail dictionaries, it answers partially and
says so.

UI: combobox pattern on the Search input — listbox popup,
`aria-expanded`/`aria-activedescendant`, Up/Down to move,
Enter/Tab to accept (replaces only the current term, keeps
the rest of the query), Esc closes, mouse click accepts.
Debounce ~150 ms, minimum 2 chars, in-flight request aborted
on next keystroke, stale responses dropped by sequence
number. Suggestion shows field label (File/Share/Client/…)
and count when exact. Accepting a suggestion inserts it as a
quoted term if it contains spaces or grammar characters.
Correlation box: same combobox, prefix over correlation
dictionary, shows capture time + table counts for the
capture if cheap from record directory.

### Query grammar (multi-term, wildcard, regex)

Proposed grammar, deliberately small:

```
query  := or
or     := and (OR and)*
and    := unary (AND? unary)*        ; juxtaposition = AND
unary  := NOT unary | -term | atom
atom   := '(' or ')' | phrase | scoped | term
phrase := '"' ... '"'                ; exact substring, spaces kept
scoped := field ':' (phrase | term)  ; file: share: client: user:
                                     ; process: disk: type: access:
                                     ; source: dir: correlation:
term   := bareword with optional * ? wildcards
regex  := '/' pattern '/'            ; explicit, opt-in per term
```

- Bare single term with no grammar characters = today's
  substring search, unchanged. Multi-term juxtaposition ANDs
  terms, each term substring-matched against the row haystack
  (so `alpha remux` matches a row containing both anywhere —
  the behavior users expect, and a superset of today's
  phrase-with-space only when quoted).
- `AND`/`OR`/`NOT` uppercase only; lowercase are literal
  terms. `-term` is NOT sugar. Parentheses group; precedence
  NOT > AND > OR. Caps: ≤ 16 terms, ≤ 512 bytes total,
  nesting ≤ 4. Parse errors return `bad_q` with position so
  UI can underline, never a silent empty result.
- Field scopes match against that field's values (the
  match-identity columns), not the whole haystack:
  `share:media client:192.0.2.25`, `file:*.mkv`,
  `process:smbd`. Unknown field = parse error listing valid
  fields. This is where the index pays twice: scoped terms
  evaluate one dictionary, unscoped terms evaluate all.
- Wildcards: `*` = any run, `?` = single char, anchored to
  the value for scoped terms (`file:*.mkv`), substring-
  anchored for unscoped terms (`*remux*` ≡ `remux`). Escape
  with `\*`, `\?`, `\\`. A term that is only wildcards is a
  parse error. Wildcard matching runs over dictionary values
  (candidate generation), then exact row verification.
- Regex: `/pattern/` term, case-insensitive, matched against
  field values (scoped) or haystack (unscoped). See safety.

### Regex safety: not PHP preg over rows

PHP `preg_*` is PCRE — backtracking. `(a+)+$` against a
crafted filename is a CPU denial-of-service on the NAS, and
the pattern is user input. Options:

1. **Go RE2 in the daemon** (recommended if regex ships):
   RE2 is linear-time, no catastrophic backtracking —
   prototype: `(a+)+$`, `(a|aa)+$`, `.*.*.*b` against
   100k-char input each ~8 ms. But it needs an IPC path
   PHP→daemon for candidate evaluation, or daemon-side
   dictionary scan returning matching value ids. That is a
   new daemon surface (auth: same-host socket, fixed request
   shape, bounded pattern ≤ 256 bytes, bounded response).
   RE2 syntax ≠ PCRE (no backrefs/lookahead) — document as
   RE2 syntax; most filename patterns are unaffected.
2. **PHP preg over dictionary values only**, with
   `pcre.backtrack_limit` set low, per-value length cap,
   deadline checks between values, and pattern screening
   (reject nested quantifiers heuristically). Screening is
   bypassable; backtrack limit converts DoS into wrong/empty
   results that must be labelled incomplete. Acceptable only
   as a stopgap, not the design.
3. **Translate regex to candidate generation + verification**:
   extract required literal substrings from the pattern,
   dictionary-scan for those, verify candidates with preg on
   bounded values. Helps common patterns, does not bound
   adversarial ones with no literals (`/.*.*.*b/`).

Recommendation: regex is **v2**, via daemon RE2 over
dictionaries, returning matching dictionary ids per
segment/field; PHP then does exact row verification as with
every other candidate path. Wildcard + multi-term + field
scopes cover most real need in v1 without the IPC surface.
If Jer wants regex in v1 anyway, option 2 with strict limits
and honest `complete=false` labelling is the fallback, with
the understanding it is replaced by RE2.

### Exact verification (unchanged principle)

Index/dictionary/token/regex paths only generate candidate
locators. A row is returned only after PHP fetches it from
JSONL, decorates it, and evaluates the full parsed query
against the decorated row/fields. Suggestion counts may be
approximate (labelled); result rows, totals, and dropdown
counts may not. NOT terms are evaluated as set difference
over candidate locators within the range — exact, but a
pure-NOT query (`-remux`) has no positive candidate set and
falls back to column evaluation over all rows in range
(still indexed, no JSONL scan; just slower). Exotic queries
that could match across JSON syntax (today's fallback rule)
keep falling back to scan in v1 — Jer approved exotic
fallback, subject to this search design; the grammar above
does not change that, since quoted phrases containing JSON
punctuation are exactly the exotic case.

### Privacy: capture/aggregate detail

Suggestions are a leak channel if scoped wrong: suggesting a
filename the current detail policy would redact defeats
aggregate mode. Rules mirror query exactly:

- Detail set selection identical to `retained_query`
  (capture off → aggregate everywhere; retain off → aggregate
  for extended, full for RAM; pending switch →
  `forceAggregate`). Suggest reads only that detail set's
  dictionaries/token dictionary. Aggregate set has no file
  tokens to suggest — file suggestions simply do not appear;
  share/client/user/process suggestions remain, matching what
  aggregate rows show.
- `[REDACTED]` is never suggested. Counts in aggregate mode
  count aggregate rows.
- Suggest endpoint is read-only, dual CSRF, same directory
  validation; it returns values already visible to the
  authenticated session through query, just sooner. No new
  exposure class, but AUDIT must list it.
- Purge/aggregate coupling already covers token dictionaries
  because they live inside the sidecar: deleted with segment,
  deleted before aggregate renames, rebuilt aggregate-only.

### Active tail and unindexed segments

- Active tail: **superseded by live feedback 2026-12-28.**
  Jer's 1H RAM range was one active segment; skipping it made
  suggestions empty while rows existed. Suggest now scans the
  active segment live, newest records first, inside shared
  caps (4 MiB / 8192 records / 200k rows / 120 ms of the
  250 ms budget), same detail set/predicates as query, no
  disk cache. Fully scanned = covered for exact counts;
  partial = `complete=false`, counts omitted.
- Unindexed sealed segments (backfill pending, skipped
  >50% sidecar, corrupt/missing token chunk, v1 sidecar):
  newest-first bounded scan while budget remains; fully
  scanned segments count as covered, the rest are skipped
  with `complete=false`. Response carries
  indexed/scanned/skipped segment counts.
- RAM ring: same sidecar treatment, so 1H RAM preset gets
  word-wheel too; capture-off RAM has aggregate dictionaries
  only, consistent with above.

### Scope: which boxes, which tables

- History Search: full grammar + word-wheel, all seven
  tables (suggestions scoped to selected table by default,
  with field label; option later: cross-table suggestions
  showing which tables contain the term — counts per table
  are already computed for the dropdown on query, but per
  keystroke cross-table is 7× dictionary work; v1 selected
  table only).
- Correlation box: prefix suggestions only, no grammar.
- Live sections (Reads/Writes/By-disk/Metadata/Processes/
  SMB): no free-text box exists; adding one is a product
  decision. If added later, it searches the current snapshot
  + RAM ring in browser/JS over already-loaded rows plus
  RAM-ring suggest endpoint — no new index need. Not v1.
- Export-by-range uses the same parsed query; cursor
  fingerprint must include grammar version so old cursors
  cannot be replayed under new semantics.

### Prototype evidence (synthetic, 2026-12-27)

Python, 60,379 unique path/identity values (2.9 MB of
strings), 10,117 unique tokens (47 KB), zipf-ish frequencies:

| Operation | Median |
|---|---|
| Value prefix via sorted dictionary + bisect | 2.1 ms |
| Token prefix | < 0.01 ms |
| Substring scan over unique values | 9.0 ms |
| Wildcard `*.mkv` over values | 16.7 ms |
| Wildcard `*final*cut*` over values | 38.8 ms |
| Regex over values (backtracking engine) | 93 ms |
| Multi-term token AND (posting intersection) | 0.04–0.08 ms |

Go RE2: pathological patterns on 100k input ~8 ms each
(linear); regex over 60k values 114 ms. Python backtracking
`(a+)+$` on 41 chars did not finish within the 120 s
benchmark budget — the concrete reason regex does not run
in PHP preg over unbounded input. PHP `unpack`/array work
should beat Python on dictionary scans; treat these as
pessimistic. Per-keystroke budget 250 ms is comfortable for
prefix/token/substring; wildcard/regex are executed-search
operations, not per-keystroke, and still sub-second over
dictionaries vs multi-second row scans today.

### Recommended v1 / later split

V1 (with the index): token dictionary in sidecar; History
Search word-wheel (token+value prefix, substring fallback,
ranked, counts when exact, combobox keyboard/ARIA);
Correlation prefix suggestions; multi-term AND/OR/NOT,
quoted phrases, field scopes, wildcards; exact verification;
exotic fallback to scan (approved); suggest endpoint with
deadline + `complete` honesty.

Later: regex via daemon RE2 (v2, needs IPC design + AUDIT);
fuzzy suggestions; cross-table suggestions; live-view search
box; trigram index if substring/wildcard profiling demands.

### Decisions for Jer (search)

Decided by the recommended defaults Jer approved for building:

- Full grammar v1: juxtaposition=AND, uppercase AND/OR/NOT,
  `-term`, parentheses, quoted phrases, `field:term`,
  `*`/`?` wildcards with escapes.
- Regex deferred to v2 daemon RE2; v1 `/pattern/` terms
  parse-error clearly and PHP preg never runs a user pattern.
- Suggestion counts shown only when exact for the requested
  range/filters/detail; otherwise omitted, never `~count`.
- Selected-table suggestions v1; Correlation prefix
  suggestions included. Cross-table and fuzzy remain later.

## Implementation contract (feature/history-index, 2026-12-27)

Jer approved building/testing the index first, word-wheel on
top, no ship until both are cooked. Approved defaults above
stand. The sidecar format (v2 with the token dictionary;
v1 sidecars carry no token chunks: PHP can still use them for exact query, suggest falls back to bounded scan, and daemon validation/backfill rebuilds them as v2) is
deliberately boring and disposable:

- File: `<segment>.jsonl.idx`, mode `0600`, written via
  `.idx.tmp` + fsync + rename + directory fsync. First line
  is a JSON header (`magic=IOLENSIDX`, `version=2`, segment
  name/size/mtime-seconds, record count, payload byte count,
  `payload_encoding=gzip-chunks`, and a chunk directory).
  The rest of the file is 29 gzip(JSON) chunks: `records`,
  `native.<table>`, `aggregate.<table>`,
  `tokens.native.<table>` and `tokens.aggregate.<table>`
  for the seven tables (an aggregate table identical to
  native aliases both its table and token chunks to the
  native ones), each with offset/length/
  `crc32b` in the header, so PHP decompresses only what a
  query reads. Dictionaries and packed ids compress to
  roughly a tenth of segment bytes (uncompressed columnar
  JSON measured 57%). PHP without zlib ignores sidecars
  and scans. Any header/CRC/shape mismatch, symlink, or
  unknown version makes PHP ignore the sidecar and scan that
  segment exactly as today.
- Payload record directory is columnar: packed little-endian
  base64 columns for record offset/length, capture
  seconds/nanos, window seconds, sequence, aggregate flag,
  plus dictionary columns for correlation/boot/window-start/
  window-end instants. PHP reconstructs the same record facts
  `iolens_retained_decorate_row` consumes.
- Payload row sets are `native` (PHP
  `iolens_retained_rows($rec,$table,false)`) and `aggregate`
  (same with `true`), for all seven tables. The Go builder
  mirrors that derivation + normalization; differential tests
  pin Go projection == PHP scan. An aggregate table identical
  to native is stored as `{"same":"native.<table>"}` (and
  its token chunk as `{"same":"tokens.native.<table>"}`).
- Each table is columnar: `n`, packed record-index and
  row-index columns, an ordered field list, and one column
  per field. String/array/object columns are dictionary
  encoded (sorted dictionary, narrowest-width packed ids);
  record/row locators are narrowest-width too; integer
  columns use the narrowest of 1/2/4/8 bytes; float columns
  are packed little-endian; bool columns are
  packed bytes. Sentinels distinguish missing from explicit
  null. Sorted string dictionaries are the word-wheel
  substrate, alongside the token dictionary below.
- Token chunk (one per set/table, built separately from
  that set's normalized rows so aggregate chunks carry no
  filename tokens from redacted rows), contract v2 (v1
  token chunks are invalid and rebuilt; the sidecar stays
  v2): `{"v":2,"fields":[...],"tokens":"<newline-joined
  sorted folded tokens>","values":"<newline-joined sorted
  unique full values>","entries":{"n":N,"token":<b64 narrow
  ids>,"field":<b64 u8 ids>,"value":<b64 narrow ids>,
  "kind":<b64 u8>,"count":<b64 narrow unsigned>,
  "last":<b64 narrow unsigned>},"truncated":bool}`. The
  packed form exists because the v1 JSON-array form was
  too expensive for PHP to decode/process per segment
  (synthetic 1,000 records x 4 reads, 4,000 unique paths:
  ~1.12 MB JSON, ~220 KB gzipped; suggest processed only
  ~2 of 46 segments in 240 ms). PHP now does one `explode`
  per dictionary plus one `unpack` per entry column
  instead of materializing an array per entry. "Narrow" is
  little-endian unsigned at the narrowest of 1/2/4 bytes
  per entry (width = decoded length / `n`; `unpack`
  `C*`/`v*`/`V*`); `field`/`kind` are always one byte per
  entry. `last` stores lastRecIdx+1 (0 would decode to -1;
  the builder never emits 0). An empty dictionary is `""`,
  which PHP must special-case (`explode` of `""` yields
  `[""]`). Dictionaries hold only referenced strings.
  Kind 0=token (split part/basename), 1=value (whole
  path-like value), 2=identity (whole identity value);
  fields are the actual row fields with entries, sorted,
  and PHP maps them to scope/label. Entries sort by
  tokenId, then within one token by count desc, lastRecIdx
  desc, value byte-length asc, value asc, field asc, kind
  priority identity>value>token, so PHP binary-searches
  the token range and takes its best suggestions first;
  count is rows where the field value yields the token
  (array/object string leaves once per row/value) and
  lastRecIdx the maximum record index. Suggestable fields
  only: rel/path/old/new/dir and share/client/user/comm/
  process/disk/device/logical/disks/sources/source/type/
  access/direction/detail; correlation/time/numeric/
  aggregate fields and empty/`[REDACTED]` values are never
  tokenized. A value containing an ASCII control byte
  (0x00-0x1F incl. newline/tab, or 0x7F) is excluded from
  the token chunk entirely: PHP suggest rejects control
  values anyway, the newline-joined dictionaries stay
  unambiguous, and exact search still sees the value in
  the table chunk. Split on non-alphanumerics (incl.
  `/ \ . _ -` and whitespace) and camelCase,
  Unicode-lowercased, token-kind 2-64 runes, at most 32
  tokens per value (whole + basename first);
  whole-value/identity tokens cap at 128 runes so
  long-path prefix typing matches. Entries cap at 250,000
  per chunk, dropping lowest-frequency token-kind entries
  first (value/identity only if they alone exceed the
  cap), `truncated=true`. Go validation accepts only this
  v2 shape (canonical base64, narrowest widths, ordering,
  no duplicate tuples, every dictionary string
  referenced). Measured on the Go benchmark's synthetic
  segment (same 1,000x4/4,000-unique-path shape,
  `media/Title N/movie-N.mkv`): 27,998 entries, 12,000
  tokens, 4,005 values, 718,951 B JSON, 162,424 B gzipped
  (BestSpeed, the builder's level).
- Builder refuses (no sidecar, scan fallback) on malformed,
  blank, oversized, or time-unparseable lines, and skips
  writing when the sidecar would exceed 50% of segment bytes.
  Sealed segments only; active tail always scans.
- PHP paged query and disk-series merge indexed segments
  with scanned segments in segment order, preserving seq
  tie-breaks, totals, detail/table counts, metadata
  lookahead, locator cap, and `complete=false` honesty.
  Indexed segments do not consume scan caps. Search uses
  dictionary/column candidates verified against the exact
  decorated haystack (unescaped slashes/Unicode, so bare
  `sync/`, `sync/Downloads`, quoted, and scoped paths match
  literally; slash atoms use dictionary candidates). Exotic
  queries (JSON punctuation, backslash, or a substring of a
  row key name) fall back to scanning that segment. Cursor export
  remains scan-served in v1.
- Lifecycle: rotation/backfill enqueue into a paced,
  single-flight background builder (cooperative yield + load
  gate; never synchronous in the daemon tick), pair-delete on
  prune/purge, orphan sweep, sidecars deleted before
  aggregate renames and rebuilt by backfill, excluded from
  download, listed in the manifest, counted in caps/
  pressure/stats/Accumulated readout. RAM ring segments get
  the same treatment within its byte bound.

## Built benchmark (feature/history-index, 2026-12-27)

Synthetic Jer-like corpus, 2 s records averaging 3.4 KB
(4 reads + 4 writes + 6 processes + 4 SMB + 7 disks +
metadata every 5th record, 5,000-path dictionary),
4 MiB segments, PHP 8.4 CLI on the dev VM. Scan numbers are
the pre-index optimized scan; at 7 d every scan query hits
the 12 s deadline incomplete, so 7 d index numbers are
complete-result times with no honest scan comparison.

- Index size: 11.3% of segment bytes at both 24 h
  (16.6 MB / 147 MB) and 7 d (116 MB / 1.03 GB).
- Builder: ~0.9 s CPU per 4 MiB segment; backfill of a
  full 7 d history at one segment per 15 s flush interval
  takes about an hour of wall time, spread out.
- 24 h index vs scan: writes sort by file 2.1 s vs 5.9 s
  (count=0), 1.9 s vs 8.8 s (count=1, header counts);
  reads sort by events 1.0 s vs 4.8 s; metadata sort
  0.7 s vs 7.6 s; processes/disks sort ~1.0-1.4 s vs
  ~4.7 s; disk series 1.2 s vs 3.9 s; search "Title 42"
  with counts 2.0 s complete vs 12 s deadline-incomplete.
- 7 d index, complete: writes sort by file 3.4 s with
  counts (250k locator cap reached, exact totals), reads
  sort by events 3.4 s, metadata sort 3.4 s, disk series
  6.2 s, search with counts ~12 s. Indexed evaluation is
  bounded by the same 12 s wall clock as scanning; past
  it the result is `complete=false`, never silently wrong.
- Differential: 147 index-vs-scan queries over full /
  aggregate / mixed / legacy segments (all seven tables,
  sorts, ranges, disk/correlation/element filters, search
  incl. exotic, force-aggregate, disk series) exact modulo
  scanned/index byte accounting; corrupt, stale-mtime, and
  symlinked sidecars fall back to scan with identical
  results.

- Word-wheel benchmark (synthetic, PHP 8.4 CLI): 46 sealed
  segments + active tail, 1,000 records and 4,000 reads per
  segment, 4,000 unique paths per segment from a 5,000-path
  dictionary, segment bytes padded to a Jer-like 3.5 MB.
  Packed token chunks brought the sidecar total to 5.7% of
  segment bytes in this corpus. `retained_suggest` inside
  its 240 ms budget processed 44-46 of 46 sealed segments
  for prefix (`mov`, `title`), substring (`ovi`), and
  active-tail-inclusive prefix queries, returning 10
  suggestions with `complete=false` (deadline/cap/active
  honesty, counts omitted); correlation prefix processed
  all 46 sealed segments in ~84 ms in-process, counts
  omitted because the exact-count reload is capped at 16
  segments. Before packing, the same corpus processed only
  2 segments for prefix and returned no substring
  suggestions. Go token-chunk benchmark (20,000 rows,
  27,998 entries): ~80 ms build+marshal, 719 KB JSON /
  162 KB gzip chunk. Differential grammar coverage:
  72 parser/evaluator cases and 156 index-vs-scan paged
  queries exact, plus cursor/export, suggest
  ranking/privacy/count/active-tail, corrupt/truncated
  token fallback, and v1 sidecar compatibility.


## Live-feedback fixes (2026-12-28, unreleased)

- Empty RAM suggestions: bounded active-tail/unindexed scan
  above; synthetic 1H active segment (1800 records, 1.7 MB,
  `sync/Downloads/desktop.ini` every record) suggests `down`
  with exact count 1800 inside the 120 ms scan budget.
- Fan during backfill/sort: builder is asynchronous, paced,
  single-flight across RAM+Extended, load-gated, and
  cancellation-safe against purge/aggregate/prune. History
  search/sort changes during a running query queue a re-query
  instead of dropping intent and painting stale rows.
- `sync/` search: unescaped-slash/Unicode haystack and
  candidate forms; differential tests pin bare/quoted/scoped
  path forms index-vs-scan.
- Indexing progress under Snapshots: RAM + Extended percent,
  sealed segments, records, bytes, remaining, queued/building,
  measured ETA only, complete state; percent repeated in
  History/search hints and suggest notes.
- Touch pivot menu: visible ⋯ chip / 350 ms press-and-hold /
  focus button opens Pivot/AND/OR/Copy for every data cell
  including Time and Correlation; iOS selection/callout
  suppressed only on pivotable cells, desktop modifiers and
  plain copy unchanged.
- Sparse idle persistence: only observed device/process/table
  activity is stored; absent reconstructs as zero/absent.
  Mixed sparse/legacy segments, index, suggest, series, and
  counts must agree with legacy zero-filled records.

### Sparse migration of existing segments (gated, not run live)

Existing sealed segments can be compacted to sparse form only
through a gated migration: dry-run first (segments, records,
before bytes, projected after bytes), rewrite each segment to
a temp file, verify differential counts/series/search
semantics against the original, rebuild its sidecar, then
atomically replace. Any verification failure leaves the
original untouched. Backups/rollback, cap accounting, crash
recovery, and purge coupling must be explicit before a live
run; migration is paced/load-gated like indexing and never
runs on Erebor data without Jer's explicit go. Report
before/after bytes and records for release/forum notes.

Builder pacing (built): one global single-flight builder,
5 ms slices, sleep ratio 32 (~3% of one core), max pace
sleep 2 s, 5 s minimum between starts, load gate
(/proc/pressure/cpu some-avg10 > 20 or full-avg10 > 5, or
load1 > max(2, 0.75×NumCPU), fail-open), generation/
cancellation with rename under the builder mutex.
Progress stats: `index_progress` per store + combined
`indexing`; ETA measured-only (≥2 attempts, last ≤8,
stale after 10 min), `remaining_records` always null.
Sparse sizes (synthetic): idle full 1580 → 137 B, idle
aggregate 1764 → 159 B, busy full 2527 → 1770 B; idle
corpus 3600 records 7,609,293 → 496,881 B (93.5% saved),
~91.3 MB/day → 6.0 MB/day. Migration trigger/report,
backup/rollback, and verification are implemented in the
daemon (`migrate_sparse.go`) with UI dry-run/apply in
Accumulated data; not run on live data in this pass.
