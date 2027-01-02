# I/O Lens for Unraid

**Why are my disks active?** I/O Lens shows live file read/write activity
on your Unraid array, pools, and cache: which files are being touched, on
which disk, at what rate, and what is touching them (process, SMB client,
or Mover).

![I/O Lens disk cards and graph during synthetic activity](docs/screenshots/disks-graph.png)

*Action shots use synthetic sample data — invented filenames, a
TEST-NET client address, and media/sync/backups shares — not a real
server.*

> Status: public releases are published on GitHub (latest public
> release on `main`: 2026.12.25), the
> [Unraid forum support thread](https://forums.unraid.net/topic/201708-plugin-io-lens-why-are-my-disks-active/)
> is live, and I/O Lens is listed in Community Applications
> (approved 2026-12-24; verified in Apps under Recently Added on
> 2027-01-01).

## Action shots

The dashboard tile during a busy window — per-disk share of current
I/O, with the top attributed files underneath:

![I/O Lens dashboard tile during synthetic activity](docs/screenshots/dashboard-tile.png)

Activity grouped by disk, with the SMB client touching each file:

![I/O Lens by-disk attribution with synthetic data](docs/screenshots/by-disk.png)

SMB open files from `smbstatus`, the reliable client attribution when
async writes produce no accessor event:

![I/O Lens SMB open files with synthetic data](docs/screenshots/smb-open-files.png)

Diagnostics, with last-60-minutes sparklines for fanotify counters,
events by mount, and metadata counts by type:

![I/O Lens diagnostics with synthetic data](docs/screenshots/diagnostics.png)

Snapshots timeline — always stacked bars over the actual
collected range (historical Extended History in greytones,
current RAM in read/write colors, with a boundary marker and
adaptive time rulers). The full domain is reserved on load
with a loading placeholder until the Extended series arrives,
so the graph does not snap from a RAM-only minute to days.
On long domains the axis breaks: Extended History compresses
on the left while RAM keeps a usable last inch on the right
(120px desktop, 88px phone), each side with its own ruler
scale, so recent RAM ranges stay selectable.
Drag-select any range and every view below restricts to it,
aggregated across its capture windows, while capture
continues live. Heaviest reads/writes therefore show range
totals with a Windows column counting the distinct capture
windows summed into each row; History Reads/Writes show the
raw per-capture rows behind those totals, so one History row
normally has a smaller event count than the Heaviest aggregate:

![I/O Lens snapshots timeline with synthetic data](docs/screenshots/snapshots.png)

History — the last hour from RAM is always available (the default
1H preset); longer presets light up only once Extended History
storage (opt-in, off by default) has actually persisted past the
previous threshold (24H after >1H, 3D after >24H, 7D after >3D),
so a preset never zooms into mostly-empty time. Query a time range
across reads, writes, metadata, processes, SMB, overflow, and
disks, with per-disk activity graphed for the selected range:

![I/O Lens History with synthetic data](docs/screenshots/history.png)

History search word-wheel — suggestions reach beyond the page
in view across the selected range/table, with field labels and
exact counts when coverage is complete. The active segment and
newest unindexed segments are scanned live within a small
budget, so recent rows suggest immediately; an honest note
with indexing percent appears when older unindexed captures
may still be missing:

![I/O Lens History search suggestions with synthetic data](docs/screenshots/history-search-suggestions.png)

Filter pivots: Ctrl/Cmd+Click a File cell, then
Shift+Ctrl/Cmd+Click its Source cell to AND a second dimension.
On touch screens, press and hold a cell (or use the row
copy action's cell picker) for Pivot / AND / OR / Copy.
Numeric cells pivot by displayed precision (0.05 means
0.045–<0.055, with ≥/< options); copy keeps exact values.
File/Share cells also offer **under this path**
(`nfk/…` matches `nfk` and everything below it) beside the
exact pivot, because an exact `File: nfk` filter ANDed with
a wildcard search like `Nfk*` correctly excludes deeper
paths; the Search help warns when that pairing is active:
The flyover shows the expression; element-only filters
live-update as matching records arrive:

![I/O Lens filter flyover with synthetic data](docs/screenshots/filters.png)

![I/O Lens mobile pivot menu with synthetic data](docs/screenshots/mobile-pivot-menu.png)

On touch screens, Snapshots, History, and Disks graphs have
an explicit **SELECT RANGE** mode: drag and release to
filter, or tap start, tap end, drag the handles, then
APPLY / CANCEL / CLEAR. Selection queries are serialized
latest-wins and graph domains/handles freeze during a drag
and its query, so a completing query cannot cancel or jump
a newer drag; stale results are dropped. Graphs scroll
vertically outside the mode; touch-action locks only while
selecting:

![I/O Lens mobile range-select mode with synthetic data](docs/screenshots/mobile-range-select.png)

Extended history settings — pool, depth, filename-detail choice,
per-day size caps, and Pressure Point:

![I/O Lens extended history settings with synthetic data](docs/screenshots/extended-history-settings.png)

The guided extended-history setup wizard, including the
filename-detail choice:

![I/O Lens extended history setup wizard with synthetic data](docs/screenshots/extended-history-wizard.png)

*All screenshots use synthetic sample data, not a real server.*

## Features

- **UTC timestamps + correlation** — stored instants are UTC
  RFC3339Nano; Settings → Display time zone (default UTC,
  Local browser, or IANA) transforms presentation only.
  Default columns run general to specific: Correlation, then
  the one Time column (event receipt for metadata, capture
  window otherwise), then disk/share/source/process identity,
  file detail, and counts/rates. Each capture window carries
  a sortable Correlation ID (boot epoch + sequence),
  and copy/export include `time_utc`, `time_kind`, window
  bounds, and the full correlation ID.
- **Snapshots selection** — drag or keyboard-select a range
  on the overall timeline after Settings; all views restrict
  to it while capture continues live. Ctrl/Cmd+Click any
  Correlation or Time cell (or Ctrl/Cmd+Enter when focused) to
  focus every view on that exact capture; plain click still
  copies. Pivoting stays in place — the flyover shows the
  filter instead of scrolling the page to Snapshots. Exact captures get a high-contrast timeline line;
  range selections show only the overlay and its edges.
  Disks, Heaviest reads/writes, By disk, Metadata,
  Processes, and SMB headers show `(x in range)` for the
  live window or active filter; the History header sums
  the counts across all its tables (≥ on a partial scan).
  Zero-count
  headers dimmed but still expandable. Diagnostics has no
  count and always stays lit because it also carries
  plugin/mount state, not just event data. Under a
  filter, Disks first narrows to disks the filtered rows
  touched, then disk selection applies to graph/cards/legend/
  files; card/graph rates are labelled measured disk totals
  in range, not bytes attributed to the filtered element.
  The Disks graph domain is the selection itself (exact
  capture or range, clock-labelled, bins sized to that
  domain, live span selector disabled), with visible
  bars/lines and legend files from the filtered rows.
  Graph dots appear only during hover/tap/keyboard
  inspection, never as persistent markers. A compact flyover below the Unraid menu strip,
  marked with a filter icon, shows the active
  range/capture, and its × or CLEAR / LIVE returns to live.

- **Dashboard tile** in the native Dynamix tile layout (fold, gear,
  column placement): per-disk read/write rates with LED-style cells, a
  live summary line naming the busiest disk, and the top 4 heaviest
  files. Idle disks collapse out of the way instead of churning rows.
- **Full page** under Settings → User Utilities → I/O Lens:
  - Disk cards beside a large graph — time × IOPS (MB/s toggle),
    60 minutes of history. Click a card to graph one disk;
    click the only selected card again to graph all disks in
    the current (possibly filtered) set. Ctrl/cmd+click toggles
    disks, or shift+click to select a range.
    Additional disks get complementary hue-shifted variants of your
    read/write colors, matched in the grouped per-disk legend, card
    sparklines, and file dots; disks with no attributed files at the
    shown point are omitted from the legend. Graph types: jagged
    lines, smoothed lines, stacked bars, and stacked area. Stacked
    bars use fixed absolute-time bins, so closed bars do not change
    height as new data arrives. Hover any point to see which files
    were active at that moment.
  - **Heaviest Reads / Heaviest Writes**: the files generating the most
    attributed file events, with share-relative path (full path on
    hover), disk, and source. Under a Snapshots range or element
    filter each row aggregates the same file/share/disk/source
    across the selected capture windows; **Windows** shows how
    many distinct windows were summed (live view: 1), and the
    event count is that range total. History Reads/Writes are
    raw per-capture rows, not aggregates.
  - Activity grouped **by disk**, a **Metadata events** list (renames
    with old and new name in separate columns, creates, deletes, with
    disk and source), a **Processes** table, and **SMB open files**
    (client, user, share per open file). Every table header is
    sortable; click again to invert, and each table's sort column,
    direction, and page size persist in flash config. Drag a
    header to reorder columns or its right edge to resize;
    Alt+Left/Right moves the focused column and
    Alt+Shift+Left/Right resizes it. Column order/widths persist
    per table in flash config (By-disk tables share one layout;
    Extended History tables keep separate layouts), and RESET
    COLUMNS in each footer restores defaults. Tables paginate
    (10/25/50/100 rows; By-disk tables share one page size with separate
    page numbers; footer shows Page X / Y, type a page and press
    Enter to jump), with **Copy view** for the current page and
    **Export table** for all rows in the current sort order.
  - **Mover copies are named** where possible, by pairing the source
    and `.partial` destination from shfs open file descriptors — Mover's
    server-side copy generates almost no file events of its own. When a
    copy cannot be named, the UI says so instead of guessing.
  - A **Diagnostics** section: fanotify counters, events by mount,
    metadata counts, non-array device rates, and the attribution notes
    behind the numbers above. The fanotify, events-by-mount, and
    metadata boxes carry last-60-minutes sparklines (fanotify
    overflows/dropped/system noise, events per mount, metadata counts
    by type) that respect the shared graph type, with peak legends
    and hover inspection; a graph with nothing to draw yet hides
    instead of reserving blank space.
  - **Section pop-outs**: an external-link button at the right of
    every section title except Support opens that section alone in a
    new minimal-chrome window (`?popout=<section>`, e.g.
    `?popout=history` for History) for passive monitoring on
    a second monitor or in tiled windows. The pop-out keeps live
    polling and the shared Pause state, stays expanded, drops the
    Unraid banner/nav/footer, and carries an OPEN FULL PAGE link back;
    sections inside a pop-out have no pop-out buttons of their own.
  - **History** (below Diagnostics, above Support): the
    generic Disk activity graph first, then the
    time/filter/search controls row, then the table. The
    default 1H preset queries the always-available RAM ring;
    24H/3D/7D stay dimmed with a reason tooltip until Extended
    History storage is enabled and has persisted more than
    1H/24H/3D respectively (a selected preset that becomes
    unavailable falls back to 1H), and CUSTOM represents a
    manual range or a Snapshots selection, querying RAM inside
    the last hour and Extended History beyond it. The table
    dropdown shows per-table counts in the current range
    and the History header sums them across all tables
    (≥ on a partial scan; Diagnostics excluded, always lit).
    Ctrl/Cmd+Click any data cell (Time, Correlation, Client,
    User, Share, Access, File, Disk, Source, Process, Type,
    and other identity/count cells) pivots every view to that
    element, replacing other element filters;
    Shift+Ctrl/Cmd+Click ANDs another dimension and
    Alt+Ctrl/Cmd+Click ORs across dimensions; multiple values
    in the same dimension always OR together, whichever
    modifier added them. A non-time element pivot adds only
    that element filter — no implicit time range from the
    History preset or the clicked row's capture window — and
    live-updates on the View refresh cadence over the sliding
    available domain as new matching records arrive (Disks
    graph/tables/counts advance; History re-queries with the
    element filter applied but keeps the preset, From/To, and
    source you selected, so 3D stays 3D under a path filter;
    Pause freezes it). An
    explicit Snapshots drag range (or an exact Time/
    Correlation capture) is a separate time term with its
    own Range/Capture chip, ANDed with the element
    expression. The flyover chips show the parenthesized
    expression, evaluated strictly left-to-right with no
    operator precedence; dismissing an element chip leaves
    an explicit range standing, dismissing the Range/
    Capture chip leaves the element expression, and the
    flyover × clears everything back to Live. Pivoting preserves the clicked section's scroll
    position. Plain click still copies, and Ctrl/Cmd+Enter is the
    keyboard equivalent (Shift/Alt variants included). On touch
    devices, pressing and holding a data cell (Time and
    Correlation included) or using the row picker opens a
    Pivot / AND / OR / Copy menu; the floating ⋯ button is
    keyboard-focus only, never a touch popup; scrolling cancels press-and-hold, plain
    tap elsewhere still copies, and iOS native selection/
    callout is suppressed only on pivotable cells (Copy stays
    in the menu; ordinary page text remains selectable).
    Touch controls are capability-first (coarse pointer,
    no-hover with touch points, or an actual touch pointer);
    UA/platform is never the sole gate and only adds the
    iOS/iPadOS callout workaround when touch points prove
    a touchscreen, so touchscreen desktops keep selection.
    Handled Shift+Click gestures (disk-card ranges, filter
    ANDs, graph selection) do not start or extend browser
    text selection; ordinary selection elsewhere is preserved.
    Backend History filtering is exact per field and the
    counts respect it. Worked example: Ctrl+Click a File cell
    pivots to `(File: media/Movies/harbor-lights.mkv)`; then
    Ctrl+Click that row's Correlation cell pivots from File
    to the exact capture, replacing the File filter. To build
    an expression instead, Ctrl+Click Share `media`, then
    Shift- or Alt+Ctrl+Click Share `nfk` for
    `(Share: media OR nfk)`, Shift+Ctrl+Click Client
    `192.0.2.25` for `((Share: media OR nfk) AND
    (Client: 192.0.2.25))`, then Alt+Ctrl+Click Access `RW`
    for `(((Share: media OR nfk) AND (Client: 192.0.2.25))
    OR (Access: RW))` — read left to right, exactly as the
    chips parenthesize it
    (e.g. `Writes (0 in range)`, `SMB (1365 in range)`) from
    the same bounded scan, respecting range, disk, search,
    correlation, and source. Time presets or a custom range, a checkbox disk filter
    (All disks or any subset), server-side pagination over
    reads, writes, metadata deltas, processes, SMB, overflow, and disks
    with sortable columns (sorted across the full matching range,
    remembered per table), Page X / Y with type-to-jump, a footer
    Rows-per-page control like every other table, copy view, and
    bounded export-by-range in the current sort order. Search
    is a small grammar: juxtaposition means AND, with uppercase
    `AND`/`OR`/`NOT`, `-term`, parentheses, quoted phrases,
    field scopes (`file:`, `share:`, `client:`, `user:`,
    `process:`, `disk:`, `type:`, `access:`, `source:`, `dir:`,
    `correlation:`), and `*`/`?` wildcards (escape with `\*`,
    `\?`, `\\`). A bare term keeps the old case-insensitive
    substring meaning; unscoped wildcards are
    substring-anchored and case-insensitive (`Nfk*` and
    `nfk/*` find deeper paths), while scoped wildcards
    anchor to the whole field value (`file:nfk*` matches
    `nfk` and below; `file:nfk/*` requires the slash). Regex terms (`/pattern/`) are not supported
    yet and return a parse error pointing at wildcards; regex
    is deferred to a future daemon RE2 implementation rather
    than PHP's backtracking engine. Parse errors show their
    position and message and keep the previous rows. The
    Bare path terms match literally (`sync`, `sync/`, and
    `sync/Downloads` all find `sync/Downloads/...`), as do
    quoted and `file:`-scoped paths. The Search and Correlation
    boxes are word-wheel comboboxes: suggestions come from the
    sidecar token/value dictionaries for the selected table and
    range (Correlation by prefix), ranked token-prefix,
    value-prefix, then substring, with counts shown only when
    exact for the requested range/filters/detail. The active
    segment and newest unindexed segments are also scanned
    live within a bounded per-keystroke budget (newest records
    first), so a 1H RAM search suggests from rows that exist
    even before any segment is indexed; anything not fully
    covered is labelled incomplete with indexed/scanned/skipped
    counts and indexing percent, while the executed search
    remains exact. Snapshots shows live indexing progress
    (percent, sealed segments, records, bytes, remaining, and
    a measured ETA when available) for RAM and Extended
    History, and History/search hints repeat the percent while
    indexing is incomplete. Aggregate
    filename policy applies to suggestions exactly as to rows:
    no file suggestions and never `[REDACTED]`. There is
    one Time column in the selected display zone (compact zone
    abbreviation, e.g. `2026-12-24 02:14:07 PST`); duplicate
    Time Utc/Capture window columns never render, with capture
    provenance in the Time tooltip and export fields. Disk and
    Sources are single unified columns, and there is no
    Aggregate column: an all-aggregate result carries an
    "Aggregate rows · filenames redacted" badge, a mixed
    aggregate/full result gets one compact Detail column, and
    all-empty or duplicate columns (unknown Share/Sources,
    zero other-direction counts, Events duplicating Reads)
    hide instead of taking width. Copy view and CSV export use
    exactly the displayed columns. It auto-queries the
    default 1H RAM range when first visible, and Disk activity in range
    graphs per-disk read/write averages for the selected range
    regardless of the table below. A multi-day audit is
    never loaded into the browser at once.
- **Main tab summary** (toggle in Settings, on by default): a compact
  I/O Lens block on the Main tab with the top files.
- **Main tab READS/WRITES links** (opt-in, **off by default**): small
  links beside each disk's READS/WRITES values that jump to the full
  page filtered to that disk. This is the one feature that injects into
  a stock Unraid page, which is why it is opt-in.
- **Pause, copy, and export**: pausing captures the on-screen
  snapshot, and the tile, Main summary, and full page all render that
  same frozen data, including after navigating away and back, while
  the daemon keeps collecting. Resume jumps to the latest. Click a
  cell or row to copy it; **Copy view** copies the current table page,
  **Export table** downloads all rows in the current sort order, and
  **Export snapshot** downloads one CSV per table plus a provenance
  manifest as `.zip` or `.tar.gz`. ZIP password protection uses
  WinZip AES-256 in the browser (filenames inside the archive remain
  visible; tar.gz has no native password encryption, so it is plain).
  Exports reflect the filename-detail policy below: full-detail
  exports can contain filenames, share names, usernames, and client
  IPs; aggregate exports redact file paths/names only and keep
  share/client/user/source/PID identity. CSV
  cells are guarded against spreadsheet formula injection.
Arrows are disk-centric: ↑ read is data coming up off the disk, ↓ write is data going down onto it.

- **Color presets and custom colors** for read/write accents, stored in
  plugin config on flash. Built-ins include Christmas (green/red and
  reversed), University of Washington (purple `#4B2E83` / gold
  `#B7A57A`, both directions), Seattle Seahawks variants from Action
  Green `#69BE28`, College Navy `#002244`, and Wolf Gray `#A5ACAF`,
  Western Washington University variants from Viking Blue `#00285E`,
  Viking Light Blue `#5387BD`, Viking Gray `#C2C4C6`, and White, and
  Evergreen State College green `#006838` / White in both directions.
  Exact colors stay in Settings and saved config. Graph fills,
  lines, and legend swatches are contrast-adjusted against the
  page background for light and dark themes, preserving hue, so
  College Navy remains visible on dark graphs and White remains
  visible on light graphs; small read/write text gets a stronger
  adjustment. Historical Extended History bars in Snapshots stay
  greytones by design. Save As stores your own named presets
  beside the built-ins; Delete removes a saved preset and keeps its
  colors as Custom.
- **Filename detail is contextual, with three choices**:
  **Aggregates everywhere** (no filenames in live history or
  extended history), **Full detail live, aggregates in extended
  history**, or **Full detail everywhere**. Settings always shows
  the primary **Capture filenames in live history** control, even
  with no pool or with extended history off, so the live choice is
  usable on its own. **Retain filenames** sits in the Extended
  history settings and is enabled only when extended history is
  enabled with a pool available; if live capture is off it stays
  disabled with an explanation, because extended history cannot
  retain detail that live capture does not collect. Asking to
  retain filenames while capture is off (for example, choosing
  Full detail everywhere in the setup wizard) first confirms that
  live capture will also turn on. Reducing detail offers a
  download of existing extended history first (below), aggregates
  existing extended records in place, and — when turning live
  capture off — scrubs filename detail from daemon RAM and from
  any browser Pause snapshot. Increasing detail cannot recover
  filenames from existing aggregates; only new records carry full
  detail, and mixed aggregate/full rows are labelled. With
  capture off, live views keep their usual shape and headings;
  only file path/name fields show `[REDACTED]`, while share,
  client, user, source, access, and PID identity remain.
  Indistinguishable rows collapse by disk, direction, share,
  and source (SMB by client/user/share/PID/access, metadata by
  disk/type/source/PID), and redacted-file tooltips say to
  enable Capture filenames in Settings. Extended aggregate
  rows point to Retain filenames instead. The Capture checkbox sits above the Main-tab summary
  and Main READS/WRITES links in primary Settings.
- **Extended history** (opt-in, **off by default**, cache
  pool required): keep 1, 2, 4, 8, 12, or 24 hours, or 3 or 7 days,
  of history in append-only JSONL segments under the selected pool's
  hidden `.io-lens/history/` directory, never inside a user share, so
  Mover does not move it onto array disks. A guided setup wizard and
  direct sliders cover pool choice (Auto prefers cache; a missing
  selected pool warns visibly and never silently falls back),
  the filename-detail choice above, guaranteed/opportunistic size
  caps as percent of pool **per day of depth** (defaults 0.005%/day and 0.01%/day, stops
  to 0.1%/day; total cap scales with depth), and a **Pressure Point**
  slider (default 2% of pool free; 0 disables pressure yielding).
  When free space falls below the Pressure Point, I/O Lens pauses
  increases and culls its oldest entries toward the guaranteed floor
  instead of competing with other cache-pool requests. Samples flow
  RAM aggregation window → bounded RAM batch → cache-pool segment,
  flushing every 15 seconds or 256 KiB, with `fsync` every 60 seconds
  and on rotation, purge, and clean stop; a crash or power loss can
  lose roughly the last minute of retained samples. The setup
  wizard's Step 3 presents the three filename-detail choices as
  cards; Step 3.b appears whenever a change reduces detail.
  Reducing detail offers a download first through the usual export
  dialog (.zip / .tar.gz, optional ZIP AES-256 password) over the
  exact raw segments plus manifest (wizard Step 3.b or the direct
  Settings controls), then aggregates existing extended history in
  place: file paths, filenames, and directories are removed
  while timestamps, disks, shares, sources, process/PID
  identity, metadata counts, and SMB client/user/share/PID/
  access counts survive.
  That applies to stored segments even if extended history is
  currently off; those segments can still be aggregated or purged
  rather than becoming unreachable. Turning Capture filenames off
  while Retain filenames is on follows the same
  download/aggregate path, then turns both off and scrubs RAM and
  Pause detail. Failure leaves originals unchanged and blocks the
  switch. Switching back cannot recover filenames from existing
  aggregates; only new records carry full detail, and mixed
  aggregate/full rows are labelled by the explorer's Detail
  column (all-aggregate results carry a badge instead) in
  search, sort, copy, and export. Sealed segments get a
  columnar sidecar index (`segment-....jsonl.idx`, same hidden
  directory and permissions; v2 adds per-table token
  dictionaries for word-wheel search) so History sort/page/count/search
  and the disk-activity graph do not rescan every JSONL record
  on each click; the active segment still scans, a missing or
  invalid index falls back to scanning, and results are
  identical either way. Index bytes count toward the caps
  above and the Accumulated-data readout, indexes are deleted
  with their segments on prune/purge and before an
  aggregate-in-place rewrite (then rebuilt), and they are
  excluded from the existing-history download. Rolling back to
  a pre-index version leaves `.idx` files beside the segments
  until purged; they contain the same filename detail as the
  segment beside them. New records are sparse: only observed
  disk/process/table activity is stored, while every capture
  keeps its time and Correlation ID. Existing sealed segments
  are never rewritten automatically; Accumulated data offers a
  dry-run sparse-compaction report first, then an explicit apply
  that verifies and atomically replaces each segment, keeps a
  counted `.pre-sparse.bak` rollback backup, and never touches
  the active segment.
- **Settings data readout and file viewer**: exact paths and sizes for
  the plugin's own files (RAM state/log/pidfile, flash config and
  aggregate estimate, and retained-history segments when enabled), a
  read-only viewer limited to those own files/manifests (fixed
  whitelist, CSRF-protected, 2 MiB cap), a retained-history usage
  meter with guaranteed/opportunistic watermarks, and separate Purge
  controls for all accumulated data versus extended history only.
  In Accumulated data, **PURGE EXTENDED HISTORY** and
  **AGGREGATE EXTENDED HISTORY** sit on one line with a gap and
  wrap on narrow screens; tooltips, aria labels, and confirm
  dialogs spell out the Extended-history scope.

## Measured vs. attributed — read this before trusting a number

I/O Lens is careful about what it actually knows:

- **Measured**: per-disk read/write byte rates and IOPS come from
  `/proc/diskstats`. These are real device counters.
- **Attributed**: per-file activity comes from fanotify file events.
  Files are ranked by **attributed events per second**, *not* by
  per-file MB/s — fanotify reports that a file was accessed, not how
  many bytes moved, and I/O Lens does not invent a byte rate it cannot
  measure. The heaviest file by events is usually the answer to "why is
  this disk awake," but a single large sequential stream can move more
  bytes with fewer events.
- Some write paths (async I/O, io_uring, writeback flushes, parity
  writes) lose the accessor identity before the event fires. When that
  happens the activity is shown without a source, or attributed via
  `smbstatus` for SMB clients, and the UI labels the gap rather than
  blaming the wrong process.
- Per-process byte counters come from `/proc/<pid>/io` where the kernel
  exposes them.

## How it works / privacy

A small static Go daemon runs as root (fanotify requires it). It is
read-only with respect to your files: it never opens, stats, lists,
reads, or writes array/share file contents. Its only writes are its
own RAM state/log/pidfile, flash config/estimate, tmpfs history/index
and series caches, and — only if you opt in — retained-history
segments, sidecar indexes, minute summaries, and gated compaction
reports/backups in its hidden pool directory. It
fuses:

- fanotify file events per mount (no per-directory watches), plus a
  directory-entry group per disk/cache mount for rename/create/delete;
- `/proc/diskstats` for per-device rates;
- `/proc/<pid>/io` for per-process byte counters;
- `smbstatus --json` for SMB client attribution;
- shfs open file descriptors to name Mover copies.

Privacy and safety properties, by design:

- **No telemetry, no network calls.** The daemon never phones home;
  the web UI talks only to your own server.
- **Default history is RAM-only on the server** (target 60 minutes,
  byte-bounded on many-disk systems). Extended history is
  opt-in and off by default; when enabled it persists on the selected
  cache pool and survives restart until depth/cap/pressure pruning or
  purge. Persisted data is your plugin settings on flash, a tiny
  aggregate size-estimate file beside them (hourly would-be retained
  bytes, no filenames, written at most hourly and on clean stop so
  size estimates work before you opt in), and any retained segments
  you enabled. With Capture filenames off, the daemon redacts file
  paths, filenames, and directories only, at its aggregation
  boundary: a path is handled only transiently while an event is
  classified, and no file path/name/directory detail enters RAM
  history, live metadata, SMB/process views, Mover naming, overflow
  groups, retained records, or exports made from them — file fields
  show `[REDACTED]`. Share, client, user, source, access, and PID
  identity deliberately remain in those views, records, and exports,
  so aggregate mode still answers who/what is active, just not which
  file; redact that identity yourself before posting copies
  publicly. With capture on but Retain filenames off, live views
  keep full detail and only the retained records are aggregated the
  same way (paths/names/directories removed, identity kept). One browser exception:
  Pause stores the frozen snapshot (which, in a full-detail live
  mode, includes filenames and SMB user/client) in that browser's
  localStorage until you Resume, so every view shows the same
  frozen data; turning live capture off scrubs that snapshot too.
  Export archives are generated in the browser; export passwords never leave
  the tab. Redact state/log/export copies before posting them
  publicly.
- **Sleeping disks stay asleep.** The daemon never opens, stats, or
  lists files on the array — it only receives events for activity that
  is already happening.
- The daemon's only writes are its own files: RAM state/log/pidfile,
  flash estimate, tmpfs RAM-history segments/indexes, detail and
  series caches, and opt-in extended-history segments, sidecar
  indexes, minute summaries, and gated compaction reports/backups.
  Config is written by the CSRF-gated settings endpoint. Purge
  accumulated data deletes RAM history, live metadata/fid caches,
  extended-history segments/indexes/backups, and estimate
  statistics; Purge extended history deletes its segments,
  indexes, backups, and buffered records.
  Settings remain either way. A successful purge (including
  disable-and-clear) clears Pause/selection view state and
  reloads the page at the same URL; a failed purge does not. Settings exposes explicit, CSRF-gated Start, Stop,
  and Restart controls (Stop asks for confirmation first, since
  monitoring ceases until it is started again) and a restart prompt
  when daemon-read settings such as collection interval or retained
  history options change.
- Aggregation is bounded: 20,000 distinct file/process entries per
  window, with overflow aggregated by disk/process/directory in
  full-detail live mode (disk/process/source only when live
  capture is off, so no directory survives the scrub) and shown in
  Diagnostics and retained records instead of silently dropped.
  Retained metadata is per-tick new-event deltas, not the live
  recent-50 list repeated.

Attribution limits, honestly: SMB clients and Mover copies are named;
NFS clients, Docker containers, and VMs are not yet identified beyond
the host process name. Parity/scrub/metadata activity is rates-only.

## Requirements

- Unraid **7.2.0 or newer** (developed and verified on 7.2.9) (the dashboard tile uses the current native
  tile structure).
- x86_64. No Docker container, no extra dependencies.

## Installation

### Community Applications

In the Unraid web UI: **Apps** tab → search **I/O Lens** →
Install. Community Applications approved the submission on
2026-12-24, and the listing was verified in Apps under Recently
Added on 2027-01-01.

### Manual install from the plugin URL

In the Unraid web UI: **Plugins → Install Plugin**, paste this URL, and
click Install:

```
https://raw.githubusercontent.com/JERisBRISK/unraid-io-lens/main/plugin/io.lens.plg
```

The `.plg` downloads its package (`.txz`) from the matching
[GitHub release](https://github.com/JERisBRISK/unraid-io-lens/releases)
asset and verifies it against the SHA256/MD5 recorded in the `.plg`.

### Build from source

Requires Go 1.24 (the daemon is a static, CGO-free binary; vet and
tests run as part of the build):

```bash
git clone https://github.com/JERisBRISK/unraid-io-lens.git
cd unraid-io-lens
scripts/build-package.sh            # or: scripts/build-package.sh 2026.12.23
```

This produces `dist/io.lens-<VERSION>-x86_64-1.txz` and regenerates
`plugin/io.lens.plg` with matching hashes. Then either:

- copy the `.txz` to `/boot/config/plugins/io.lens/` on your server and
  install the plugin file from there (Plugins → Install Plugin, or
  `plugin install /boot/config/plugins/io.lens/io.lens.plg` over SSH
  with the `.plg` copied alongside), or
- host the `.txz` somewhere your server can reach and rebuild with
  `IOLENS_PACKAGE_URL=<url-to-txz> scripts/build-package.sh <VERSION>`
  so the generated `.plg` points at your copy.

The build script publishes nothing; it only writes `dist/` and
`plugin/io.lens.plg` locally.

## Configuration

Everything lives on the I/O Lens page under Settings → User Utilities,
and preferences persist in `/boot/config/plugins/io.lens/io.lens.cfg`
on flash, so they survive reboots and plugin updates:

- **View refresh rate** — one setting for the tile, Main summary, and
  full page; Pause freezes the same snapshot across all three.
- **Daemon collection interval** — 1/2/5/10 s; changing it offers a
  "Restart daemon now" button, since the daemon reads it at startup.
- **Main tab summary** toggle (default on) and **Main tab
  READS/WRITES links** opt-in (default off).
- **Read/write colors** — built-in presets, custom RGB, and your own
  saved presets via Save As.
- **Graph type** (jagged/smoothed lines, stacked bars, stacked area),
  **table sort** column/direction, and **page size** per table.
- **Capture filenames in live history** — the primary
  filename-detail control, always available in Settings, with or
  without a pool. Combined with **Retain filenames** under
  Extended history it gives Aggregates everywhere, Full detail
  live with aggregates in extended history, or Full detail
  everywhere; capture off with retain on is not a valid
  combination and is normalized to retain off. Upgrading a config
  that predates the capture setting defaults capture to on and
  preserves the existing Retain filenames choice, so neither live
  nor extended behavior changes silently.
- **Extended history** — wizard or direct controls for pool,
  depth, Retain filenames, guaranteed/opportunistic per-day caps,
  and Pressure Point; daemon restart applies changes.
- **File viewer** preferences (wrap, auto-refresh, open/closed, last
  viewed file).

## Uninstall

Plugins → I/O Lens → Remove (or `plugin remove io.lens`). Uninstalling
stops the daemon and removes the plugin files, but **keeps your config,
aggregate estimate, and any cached package in
`/boot/config/plugins/io.lens/`**, plus any extended-history segments
under the selected pool's `.io-lens/history/`, so a reinstall picks up
your settings and history. Purge extended history first, or delete
those locations manually, if you want every trace gone.

## Support

- Bug reports and feature requests:
  [GitHub issues](https://github.com/JERisBRISK/unraid-io-lens/issues)
- Unraid forum support thread:
  [I/O Lens support](https://forums.unraid.net/topic/201708-plugin-io-lens-why-are-my-disks-active/)

When reporting a problem, the Diagnostics section and the Settings file
viewer (state/log tabs) are the most useful things to copy into your
report — pause first, then click to copy.

## Support development

I/O Lens is free and open source, with nothing gated. If it helped
you find what was grinding your disks and you'd like to give back,
the [support page](https://jerisbrisk.github.io/unraid-io-lens/support/)
has the options, entirely optional. If money is tight, sharing I/O Lens with another Unraid user and sharing [Elly's GoFundMe](https://www.gofundme.com/f/help-elly-fight-sudden-dystonia-and-fnd) are both great ways to help. Bug reports and kind words are always appreciated.

- [Support development via PayPal](https://www.paypal.com/paypalme/jeremya)
- [Support development via Venmo](https://venmo.com/u/jerisbrisk)
  (@jerisbrisk)
- [Support development via Cash App](https://cash.app/$brisk) ($brisk)
- [Support our family via GoFundMe](https://www.gofundme.com/f/help-elly-fight-sudden-dystonia-and-fnd)
  — our daughter Elly was suddenly struck by Functional Neurological
  Disorder (FND) this fall; the fundraiser helps with medical and
  therapy costs and household stability while we care for her.

## License

MIT — see [LICENSE](LICENSE).
