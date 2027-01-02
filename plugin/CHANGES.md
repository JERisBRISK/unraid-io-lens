### 2027.01.02 -- 2027-01-02
- Light-theme contrast: LED label shadow now follows the
  page background (dark halo on Black/Gray, white halo on
  White/Azure) instead of a fixed dark shadow that made
  tile text look fuzzy/unsharp on light themes. The
  read/write rate markers sit on a theme-matched chip so
  they stay readable over the disk fill in every theme.

### 2027.01.01 -- 2027-01-01
- Dashboard tile header gains a pop-out icon (native
  external-link) opening the Overview minimal window.
  Graph labels (Snapshots and History) now draw on a
  translucent black mask so they stay readable over
  saturated bars regardless of color preset.
- Overview section at the top of the full Settings page:
  the dashboard/Main widget live above Settings, collapsible
  and deep-linkable (#iol-overview), with the same pop-out
  button as other sections. ?popout=overview is a minimal
  monitoring window; its footer links open the full page
  sections in a named window instead of replacing the widget.
- Array operations are now named in the overview: parity
  check/sync, data rebuild/clear, and read check show label,
  percent, paused/correcting state, and error count on the
  dashboard tile/Main/Overview widget file area, and in
  the Disks graph unattributed note. The daemon reads
  Unraid's own emhttp resync state; raw-sector load still has
  no files to attribute, but it no longer looks mysterious.
- Daemon startup and plugin install no longer pile work onto
  the CPU at once: indexing waits 90 seconds and then runs
  paced at roughly 1% of a core, stored-detail and segment-stat
  scans are budgeted/cached, and minute summaries warm one
  segment per flush after a two-minute delay.
- Page reload no longer spikes CPU/fans: the Snapshots
  Extended series fetch is idle-deferred, its window is
  bucket-quantized, and complete disk-series responses for
  past ranges cache in plugin tmpfs (segment-fingerprint
  keyed, stampede-locked), so repeat reloads inside a
  bucket aggregate nothing. When the window rolls, the
  prior series is served stale-while-revalidate (labelled
  stale, one delayed background refresh) instead of a
  synchronous multi-day aggregation on first page; a cold
  cache defers likewise. Sealed segments fold daemon
  minute summaries when present. History auto-query
  staggers behind the Snapshots fetch instead of running
  in parallel, the Settings file viewer loads only when
  visible, and the compaction report loads at idle.
- File/Share pivot menus offer exact vs under-this-path
  (nfk/… matches nfk and everything below it). An exact
  File filter ANDed with a wildcard search previously read
  as a broken wildcard (Nfk* showing only exact nfk rows);
  Search help/status now warn when an exact element filter
  constrains a wildcard, and wildcard semantics are pinned
  by tests: unscoped Nfk*/nfk/* are case-insensitive and
  substring-anchored, file:nfk* anchors to the whole File
  value, file:nfk/* requires the slash.
- Drag-select no longer jumps or cancels when the previous
  selection query completes: selection queries are
  serialized latest-wins (a newer selection queues behind
  the running batch and only the newest runs next), graph
  domains/handles freeze during drag and query, a
  completion landing mid-drag defers its render until the
  drag ends, and stale batches are dropped without
  touching the newer drag or selection.
- Snapshots no longer loads as a RAM-only last-minute graph
  and then snaps to the long Extended History domain: the
  full domain is reserved immediately from retained
  oldest/newest stats, with a loading placeholder (no
  misleading bars) until the Extended series arrives.
- Snapshots uses a broken time axis on long domains:
  Extended History compresses on the left while RAM always
  keeps a usable last inch on the right (120px desktop,
  88px phone), with boundary/scale labels and separate
  rulers per segment. Hover, drag, touch handles, overlay,
  and keyboard mapping are exact in both segments, so the
  last 30 minutes of RAM stay selectable.
- Asset URLs are now cache-busted per package build, not
  just per version: the build stamps asset-version.txt
  (build time + content hashes) and every page appends it
  to io-lens.js/css, with a runtime content-hash fallback.
  Same-version test builds previously produced identical
  asset URLs (and normalized mtimes), so iOS Safari could
  keep running a previous build's JS with no touch-pivot
  chips or SELECT RANGE button.
- History sort and page clicks on long ranges are roughly
  twice as fast: other-table dropdown counts are only
  recomputed when range, table, or filters change (they do
  not depend on sort or page), per-record timestamp facts
  are cached across rows instead of re-parsed per row, and
  rows are only decorated when a filter, search, or sort
  key actually needs decorated fields.
- History queries over sealed segments now use a daemon-written
  columnar sidecar index (`segment-....jsonl.idx`, same hidden
  directory, 0600) instead of rescanning every JSONL record in
  PHP for each sort, page, count, search, or disk-series
  request. The active segment still scans, any missing or
  invalid index falls back to scanning that segment, and rows,
  totals, counts, and ordering are unchanged. Index bytes
  count toward the extended-history caps and Accumulated-data
  readout; indexes are deleted with their segments on prune
  and purge, deleted before an aggregate-in-place rewrite and
  rebuilt afterwards, and excluded from the existing-history
  download. A rollback to a pre-index version leaves `.idx`
  files beside the segments until purged; they carry the same
  filename detail as the segments beside them.
- History Search gains a word-wheel and a search grammar.
  Suggestions reach beyond the visible page across the
  selected table/range from sidecar token/value dictionaries
  (Correlation suggestions by prefix), ranked token-prefix,
  value-prefix, then substring, with exact counts only when
  coverage is complete. The active segment and newest
  unindexed segments are scanned live within a bounded
  budget, so recent rows suggest before indexing catches up;
  incomplete coverage is labelled with indexed/scanned/
  skipped counts. Bare path terms match literally: sync,
  sync/, sync/Downloads, quoted, and file:-scoped paths all
  find the same rows. Grammar:
  juxtaposition AND, uppercase AND/OR/NOT, -term,
  parentheses, quoted phrases, field scopes
  (file/share/client/user/process/disk/type/access/source/
  dir/correlation), and * ? wildcards with escapes. Bare
  terms keep substring semantics; parse errors report
  position/message. Regex /pattern/ terms are deferred to a
  future daemon RE2 implementation and currently return a
  clear parse error instead of running PHP's backtracking
  regex engine. Index candidates are always verified against
  exact decorated rows; aggregate filename policy applies to
  suggestions, so redacted filenames are never suggested.
- Indexing runs as a paced background builder instead of
  synchronous per-flush work, and Snapshots shows live
  indexing progress for RAM and Extended History (percent,
  sealed segments, records, bytes, remaining, measured ETA
  when available, complete state). History/search hints and
  suggestion empty/incomplete notes repeat the indexing
  percent while it is incomplete. Changing search or sort
  while a History query is running now queues a re-query
  with the newest controls instead of leaving stale rows.
- Sparse idle persistence: only observed device/process/
  table activity is stored (absent disk = zero that tick,
  roster reconstructed; absent process = not active; empty
  tables and zero/default fields omitted; window/boot/
  sequence derived from time/correlation when omitted).
  Synthetic idle record 1580 → 137 bytes; a synthetic idle
  day 91.3 MB → 6.0 MB. Existing sealed segments are not
  rewritten automatically; they can be compacted manually from
  Accumulated data: dry-run report first,
  then apply rewrites/verifies/atomically replaces each
  segment, keeps a .pre-sparse.bak backup counted toward
  caps for rollback, and rebuilds indexes paced. The active
  segment is never migrated.
- Touch pivot menu: no per-cell chips (they ate narrow
  columns). The row copy column is the one 44px touch
  action, opening a bottom-sheet cell picker, then
  Pivot / AND / OR / Copy; long-press a cell opens its
  menu directly (title/native popup suppressed, focus ⋯
  is keyboard-only, copy-only menu for non-pivotable
  cells), plain tap copies consistently, and the
  menu closes on scroll/outside/action with poll visual
  updates frozen while it is open. iOS native
  selection/callout is suppressed only on pivotable cells;
  desktop modifiers and ordinary text selection are
  unchanged. Touch detection is capability-first;
  UA/platform only supplements iOS/iPadOS callout handling
  when touch points exist. Numeric pivots bucket by
  displayed precision (0.05 => 0.045–<0.055, ≥/< options);
  chips show the bucket, copy keeps the exact value.
- Touch range-select mode on Snapshots, History, and Disks
  graphs: SELECT RANGE, drag-and-release filters on any
  release (up/touchend/cancel/outside, last point), tap
  start/end and handle drags stay staged for APPLY,
  CANCEL/CLEAR; vertical scroll preserved outside
  the mode, mouse/keyboard selection unchanged. Touch
  scrolling is blocked
  non-passively while selecting, competing graph drag
  handlers cannot steal the gesture, and poll graph
  rerenders freeze while selecting/dragging.

### 2026.12.25 - 2026-12-25
- Graph colors are now contrast-adjusted against the light or
  dark page background, preserving hue. College Navy Seahawks
  read/write series no longer disappear into dark Snapshots,
  Disks, History, or Diagnostics graphs, and White series remain
  visible on light themes. Exact preset colors stay in Settings
  and saved config; historical Extended History Snapshots bars
  remain greytones.
- Snapshots gains an adaptive time ruler: short domains show
  quarter-hour minor ticks and labelled hour majors, day-scale
  domains show hourly minors and six-hour majors, and multi-day
  domains step coarser with day labels instead of clutter.

### 2026.12.24f - 2026-12-24
- Clicking the only selected Disk card again now deselects
  back to all disks in the current set, so the graph, cards,
  and legend render every disk; under a filter that means
  every disk the filtered rows touched, never disks outside
  the filter. Ctrl/cmd+click toggling off the last disk does
  the same.
- New built-in read/write color presets: Christmas green/red
  and reversed; University of Washington purple/gold and
  reversed; Seattle Seahawks variants pairing Action Green,
  College Navy, and Wolf Gray in every direction; Western
  Washington University variants pairing Viking Blue, Viking
  Light Blue, Viking Gray, and White; and Evergreen State
  College green/white and reversed. Exact colors are used
  for fills and lines, while small text keeps the existing
  light/dark contrast adjustment.
- Timestamps and correlation: every snapshot, RAM history
  point, extended record, and metadata event now carries one
  stored UTC RFC3339Nano instant. A new Display time zone
  setting in primary Settings (above the Main options;
  default UTC, Local browser, or any IANA zone) transforms
  presentation only and persists on flash. Default columns
  run general to specific: Correlation, then the one Time
  column headed `Time (UTC)` or the selected zone
  abbreviation, then disk/share/source/process identity,
  file detail, and counts/rates. Provenance sublabels and
  tooltips distinguish metadata event receipt from the
  coalesced capture window (start/end/duration); duplicate
  Time Utc/Capture window columns never render. Each
  capture window has a sortable Correlation ID (daemon boot
  epoch + random boot suffix + monotonic sequence), shown
  compactly with full-ID tooltip/copy, inherited by rows,
  searchable/filterable in Extended History, and exported
  with `time_utc`, `time_kind`, window bounds, and legacy
  flags. Metadata events carry a monotonic event sequence
  and the capture correlation that drained them. Old
  segments/state migrate on read; records without a stored
  ID derive a labelled legacy fallback. Sorting and ranges
  compare the stored instant at nanosecond precision, and
  custom From/To inputs are wall time in the display zone.
- Table columns can be reordered and resized in every
  full-page, pop-out, By-disk, and Extended History table:
  drag a header to move it (a plain click still sorts; the
  click after a drag is suppressed), drag the right-edge
  handle to resize, Alt+Left/Right moves the focused column,
  and Alt+Shift+Left/Right resizes it. Order and widths
  persist per table in flash config `table_columns`
  (By-disk tables share one layout; Extended History
  subtypes keep separate layouts), dynamic columns slot in
  at their default position, and RESET COLUMNS in each
  footer restores the general-to-specific defaults.
- Snapshots section immediately after Settings, above
  Disks: an overall capture timeline, always stacked bars
  (read up, write down; shared graph_type does not apply)
  over the actual collected oldest-to-newest domain, with
  no empty depth space. Historical Extended History bars
  are greytones, current RAM bars use the read/write
  colors, and a dashed boundary marker, legend, and hover
  source label show where RAM begins. Drag or keyboard
  (Shift+arrows, Enter, Escape) selects a range; hover
  shows display-zone time, UTC, source, and Correlation ID
  or bucket range. A selection restricts Disks, reads,
  writes, by-disk, metadata, processes, SMB, diagnostics,
  and Extended History to that absolute range, aggregated
  honestly across its capture windows (event/count sums,
  window-weighted rate averages), while capture continues
  live and the fixed selection slides right-to-left inside
  the actual domain. Ctrl/Cmd+Click any Correlation cell
  (or Ctrl/Cmd+Enter when focused) focuses every view on
  that exact capture without scrolling away from the
  clicked section; plain click still copies, and the
  tooltip spells out both. A compact flyover centered
  below the Unraid menu strip (top in popouts), marked
  with a filter icon, shows the active filter, with an
  accessible × to return to Live;
  CLEAR / LIVE does the same. Recent selections query a
  bounded tmpfs RAM record ring (last hour, capture policy
  applied); older selections query Extended History.
  Snapshots can be popped out.
- Extended Metadata range matching now uses event receipt
  time (aggregate event first/last overlap), with a bounded
  scan lookahead for events drained into later records, so
  a rename inside a narrow custom range is no longer hidden
  by its record landing after the range end. Status now
  distinguishes records in range from the whole segment
  scan (prefix included). Stored detail and the Aggregate
  Extended History button reflect actual stored/buffered
  records (mixed/full/aggregate), not the current policy
  flag; turning Retain filenames on now restarts the daemon
  so the policy actually applies.
- Contextual filename policy replaces the binary
  retained-filenames switch with three states: Aggregates
  everywhere, Full detail live with aggregates in extended
  history, and Full detail everywhere (`capture_filenames`
  for live history, `retained_filenames` for extended
  history; capture off with retain on is invalid and
  normalizes to retain off). Settings always shows the
  primary Capture filenames in live history control, usable
  with no pool and extended history off. Retain filenames
  sits under Keep extended history and is enabled only when
  extended history is enabled with a pool available; with
  live capture off it is disabled with an explanation, and
  asking to retain filenames while capture is off confirms
  that live capture will also turn on. With capture off, the
  daemon scrubs at the aggregation boundary: paths are
  handled only transiently while events are classified, and
  filename/directory detail never enters RAM history, live
  metadata, SMB/process views, Mover naming, overflow groups,
  retained records, or exports made from them; share, client,
  user, source, access, and PID identity remain. Upgrading a config without `capture_filenames`
  defaults capture to on and preserves the existing
  `retained_filenames` choice. Capture sits above the Main-tab
  summary/links controls. Capture-off live views keep their
  shape/headings and show `[REDACTED]` for file paths/names
  only, collapsed by disk/direction/share/source (SMB by
  client/user/share/PID/access, metadata by
  disk/type/source/PID), with tooltips pointing to Capture
  filenames; extended aggregate rows point to Retain
  filenames and present File as `[REDACTED]` with identity
  intact.
- Extended-history Pool dropdown is capped at 320px instead
  of consuming the full settings row; the pool free-space
  text sits beside it and wraps in the remaining space.
- Wizard Step 7 success shows Close only, without a disabled
  Back button. Failure keeps Back to the summary alongside
  Retry and Close.
- Wizard Step 3 shows three filename-detail cards (Aggregates
  everywhere; Full detail live, aggregates in extended
  history; Full detail everywhere) with synthetic excerpts.
  The cards are clickable and keyboard selectable, syncing
  the radio buttons and selected highlight without
  preventing text selection in the excerpts.
  Step 6 summary labels and values no longer overlap; the
  definition list stacks on narrow screens.
- Reducing filename detail aggregates existing extended
  history in place: wizard Step 3.b appears on any reduction
  (and the direct Settings controls get the same modal),
  offers a download first through the usual export dialog
  (.zip / .tar.gz, optional ZIP AES-256 password) over the
  exact raw segments plus manifest when stored detail
  exists, then rewrites existing records to aggregates,
  removing file paths/filenames/directories while preserving
  timestamps, disks, shares, sources, process/PID identity,
  metadata counts, and SMB client/user/share/PID/access
  counts. Segments stored while
  extended history is currently off are included and remain
  reachable for aggregate or purge. Turning Capture
  filenames off while Retain filenames is on follows the
  same download/aggregate path, then turns both off and
  scrubs filename detail from daemon RAM and the browser
  Pause snapshot. After a successful download the forward
  button reads CONTINUE and notes the download; cancelling
  or failing keeps CONTINUE WITHOUT DOWNLOAD. Aggregation
  failure leaves originals unchanged and blocks the switch.
  Increasing detail cannot recover existing aggregates;
  only new records carry full detail, and mixed
  aggregate/full rows are labelled by the explorer Detail
  column (all-aggregate results carry a badge instead) in
  search, sort, copy, and export.
- Support copy spells out Functional Neurological Disorder
  (FND), links Elly's GoFundMe directly, and says bug reports
  and kind words are always appreciated.
- Deep-link anchors land reliably: #iol-support (and every
  other section anchor, including #iol-history and the
  Settings subsections) auto-opens its target and settles
  below the sticky tab bar, re-checking position as config,
  the first snapshot, and the Extended-history auto-query
  change layout heights above it. Scrolling or interacting
  cancels the settle; hash changes and same-page anchor
  clicks re-arm it.
- Extended history's deep-link anchor is #iol-history and
  its pop-out slug is ?popout=history; the dashboard-tile
  footer link and persisted collapse state use the same
  iol-history name.
- Purging Extended history (or accumulated data, or
  disable-and-clear) now clears Pause/selection/explorer
  state and reloads the page at the same URL on success,
  so no table can keep showing pre-purge rows. The success
  message and a short-lived auto-query gate cross the
  reload, so the signal-async purge cannot resurrect
  purged history from a pre-purge snapshot or an immediate
  re-query racing segment deletion. A failed purge does
  not reload.
- The Extended history disk filter is a checkbox-list popover
  (All disks plus each known disk) instead of a datalist text
  input whose popup would not stay open, so several disks can
  be queried at once; the button summarizes the selection,
  APPLY commits and re-queries table and graph from page 1,
  Cancel/Escape/outside click reverts, and the selection is
  preserved across polls. The backend accepts a validated
  `disks` comma list (at most 64) on the query, disk-series,
  and export paths, with the legacy single `disk` param still
  accepted and unioned when both are sent.
- Diagnostics earns its graph icon: FANOTIFY, EVENTS BY MOUNT,
  and METADATA boxes now carry last-60-minutes sparklines
  (fanotify overflows/dropped/system noise, events per mount,
  metadata counts by type) from the daemon history ring,
  respecting the shared graph type, with peak legends and
  non-zero-only inspection tooltips. Plain-English tooltips
  explain the Fanotify section, each counter, events by mount,
  metadata counts, and mounts watched/degraded. Graphs settle
  at the bottom of their diagnostics box with text rows
  justified to the top. The Mounts (watched / degraded) list
  now lives inside the Plugin box under the version row,
  instead of claiming its own diagnostics box. A graph with
  nothing to draw yet shows no title or legend: diagnostics
  graph blocks hide entirely while collecting history, and
  the Extended-history graph compact state leaves only its
  status line. Diagnostics graph inspection is a floating
  tooltip overlay anchored at the inspected point (legend
  stable above the graph), so hovering or data ticking
  beneath a stationary pointer no longer makes the graph
  pop vertically.
- Table columns use fixed layout with explicit colgroups:
  compact time/type/source/disk/numeric columns keep one
  best-fit width across sorts and pages, file/path columns
  absorb the remaining width, and narrow screens scroll the
  table instead of redistributing spare width into early
  columns and leaving gaps before Type/File. The copy-row
  column has explicit room for its icon button, and compact
  time/numeric cells clip with an ellipsis instead of painting
  over neighbouring columns. The table's summed column width
  is enforced as its actual width, so wide tables (Extended
  history especially) scroll horizontally inside their wrapper
  instead of compressing columns into each other; File,
  path, and Process columns stay flexible with generous
  minimums, Last Seen/Time Unix get accurate widths, and
  clipped cells carry the full value as a tooltip. Source,
  Sources, and Client columns are compact (16-17rem) so
  short values like "shfs (share)" do not claim File/Dir
  width; long SMB client values wrap with the full value
  in the tooltip. Boolean Dir columns in reads/writes/
  metadata are compact (7rem), while overflow Dir remains
  a flexible directory-path column; Type is compact too.
- Extended history (opt-in, cache pool required):
  samples flow from the daemon's RAM aggregation window into
  a bounded RAM batch, then to append-only JSONL segments in
  the pool's hidden .io-lens/history directory. The batch
  flushes every 15 seconds or at 256 KiB, whichever comes
  first. fsync runs every 60 seconds and on segment rotation,
  purge, and clean daemon stop, so a crash or power loss can
  lose roughly the last minute of extended-history samples. Cache
  pressure prunes oldest segments down to the guaranteed
  minimum and pauses growth above that floor. Size caps are
  percent of pool per day of depth (defaults 0.005%/day
  guaranteed, 0.01%/day opportunistic, stops to 0.1%/day);
  total cap scales with selected depth. Pressure Point
  slider (default 2% of pool, stops 0-10%; 0 disables
  pressure yielding): when free space on the cache pool is
  less than this, I/O Lens pauses increases and culls its
  oldest entries instead, reducing competition with other
  cache pool requests for remaining space.
- Retention size estimate persists while disabled: a tiny
  aggregate estimate.json on flash beside the config (hourly
  would-be extended-history bytes, observed window seconds, first/last
  seen, no filenames),
  written atomically at most hourly and on clean daemon stop,
  loaded at startup with or without a cache pool. It is the
  second persistent file, shown in Accumulated data; purge
  deletes it. Legacy pool estimate files merge without
  double-counting (newer/larger copy wins, buckets never sum).
  The average uses actual observed tick-window time, and
  estimated days stay suppressed until 24 hours of usage has
  been observed; labels show the
  observed duration instead of a partial-day extrapolation.
- Extended-history records carry full process and SMB open-file lists
  (live view still caps at 200 rows each), bounded at 5,000
  rows each per tick with explicit truncated counts in the
  record; aggregate retained records are built from the
  full lists before scrubbing. Pool
  picker: Auto (prefer cache) or a named logical pool; a
  missing selected pool is unavailable and never silently
  falls back to another pool.
- Missing selected pool now shows a visible warning in
  Settings and Extended history explaining historical capture
  is disabled, with "Select a new pool to resume capturing
  historical data" after interrupted capture ("begin" only
  for first-time setup). A guided Set up extended history
  wizard walks pool, depth, filename-detail policy (Step 3:
  three cards with synthetic excerpts for Aggregates
  everywhere, Full detail live with aggregate extended
  history, and Full detail everywhere; Step 3.b on any
  reduction in detail), per-day caps, and Pressure Point.
  Summary is step 6 of 7; Apply and enable saves the settings, advances
  to step 7, restarts the daemon, and verifies extended
  history is enabled/available before showing success with
  pool/depth/caps and Close only. Restart or verification
  failure shows the error with Back, Retry restart, and Close.
- Extended history settings now carry a detailed plain-English
  tooltip and accessible description on each sub-setting
  (enable, setup wizard, pool, depth, guaranteed minimum,
  opportunistic maximum, Pressure Point, and Retain
  filenames), as does the primary Capture filenames in live
  history control, instead of one shared section tooltip.
  The Extended history and Accumulated data row labels are top-justified against
  their multi-line controls. EXPORT SNAPSHOT now matches the
  PAUSE button height and all-caps toolbar styling. SET UP
  EXTENDED HISTORY and pager buttons (COPY VIEW, EXPORT TABLE,
  EXPORT RANGE, QUERY, PREV/NEXT) use the same normalized
  all-caps button height/padding.
- History (renamed from Extended history; Settings and
  Accumulated keep Extended History storage terminology) sits
  below Diagnostics and above Support, with Support last, set
  off as the page footer by a subtle horizontal rule above
  it. Dashboard-tile footer links follow the same order.
  Default 1H is the always-available RAM ring; 24H/3D/7D
  light up only after Extended History storage has persisted
  more than 1H/24H/3D, dimmed with a reason tooltip until
  then, with fallback to 1H if a selected preset becomes
  unavailable. CUSTOM covers manual ranges and Snapshots
  selections. The generic disk-activity graph is above the
  time/filter/search controls and table, and the table
  dropdown shows per-table counts in the current range from
  the same bounded scan, and the History header sums those
  counts across all tables (≥ on a partial scan). Exact Correlation focus queries the
  store the clicked row came from and clears leftover
  search/disk filters so the scoped record shows; Snapshots
  marks an exact capture with a high-contrast line, while
  range selections show only the overlay/edges (no midpoint
  line), its hover
  tooltip is a compact three lines with full detail in the
  status line, and the filter flyover is nudged up with
  theme-foreground funnel/X. Ctrl/Cmd+Click any data cell
  pivots all views to that element (Time, Correlation,
  Client, User, Share, Access, File, Disk, Source, Process,
  Type, …; Ctrl+Click File then Correlation pivots from
  file to exact capture), Shift+Ctrl/Cmd+Click ANDs a
  dimension, Alt+Ctrl/Cmd+Click ORs across dimensions, and
  same-dimension values always OR (Share media OR nfk).
  Flyover chips show the left-to-right parenthesized
  expression, e.g. `(((Share: media OR nfk) AND
  (Client: 192.0.2.25)) OR (Access: RW))`, and dismiss
  individually; plain click copies, keyboard equivalent
  included, backend exact field filters respect counts.
  A non-time pivot adds no implicit time range; an explicit
  Snapshots range or exact capture is a separate Range/
  Capture chip ANDed with the elements, so dismissing an
  element leaves the range and dismissing the range leaves
  the elements (flyover × clears all). Element-only filters
  live-update on the View refresh cadence over the sliding
  available domain (Disks graph/tables/counts advance as
  matching records arrive; History re-queries in place and
  keeps your selected preset/From/To/source instead of
  flipping to a CUSTOM RAM range; Pause freezes them),
  while explicit Range/Capture terms stay fixed.
  Handled Shift+Click gestures do not select page text;
  ordinary selection elsewhere is preserved. Time cells
  pivot to their exact capture. Section headers show
  `(x in range)` counts (zero dimmed, still expandable;
  Diagnostics excluded and always lit), and
  Disks honors range/element filters before disk selection,
  with rates labelled measured disk totals rather than
  element-attributed bytes; its graph domain matches the
  exact capture/range (clock labels, domain-sized bins,
  live span selector disabled, visible bars/lines,
  filtered legend files; graph dots are hover/tap/keyboard
  inspection-only, not persistent markers). Cell pivots preserve scroll
  position/section, with the flyover showing the filter.
  Heaviest reads/writes and By-disk rows now carry a Windows
  column counting distinct capture windows aggregated into
  each row (live: 1); section text and Windows/event
  tooltips explain that their event counts are selected-range
  totals, while History Reads/Writes show raw per-capture
  rows with per-capture counts.
- History explorer with server-side pagination,
  time/disk/search filters, copy view, and bounded export by time
  range. Explorer columns use one normalized schema:
  Correlation then one Time column in the display zone
  (compact zone abbreviation; no Time Utc/Capture window/
  Record Time/Time Unix duplicates, capture provenance in
  tooltip/export), unified Disk and Sources columns with
  Share identity populated from stored aggregates (or hidden
  when every row's identity is unknown), no Aggregate column
  (all-aggregate badge, mixed-only compact Detail column),
  all-empty/duplicate/internal columns hidden, and compact
  Reads/Writes/Direction/Detail/count widths. config.php
  normalizes full, aggregate, and legacy row shapes
  (share/sources/disks/detail/direction) and returns
  dataset-wide detail counts; legacy saved sorts migrate to
  the displayed columns. Copy view and CSV export match the
  displayed columns exactly. Columns are sortable across the full matching range
  (click to sort, click again to invert, aria-sort, remembered
  per table); sorting more than 250,000 matching rows reports
  sort-truncated with exact totals instead of silently sorting a
  prefix, and scan-capped totals are labelled partial. Every
  table footer, History included, shows Rows per page
  (persisted), the row range, and Page X / Y with an editable
  page number: Enter jumps, invalid or out-of-range input
  cancels and restores the current page. The explorer auto-queries once when the section first
  becomes visible with data (preset From/To refreshed to now at
  query time; preset clicks query immediately), so the default
  1H RAM view is never empty until another window is picked.
  Disk activity in range draws for the selected range and disk
  filter regardless of the table below, from a bounded
  server-side time-bucket aggregate (240 buckets, complete
  versus partial scan labelled). Legend chips use the exact
  per-disk read/write colors and solid/dashed styles drawn in
  the graph; hover, tap, or arrow-key inspection snaps to a
  bucket and shows its time range plus only non-zero per-disk
  read/write MB/s directions (No activity when idle; the
  per-disk graph tooltip omits zero directions too). Dragging
  horizontally on the graph selects a time slice with an overlay
  and range label; releasing snaps to whole buckets, sets Custom
  From/To, and re-queries table and graph for that slice (a small
  click still inspects a bucket, Escape cancels, Shift+arrows
  plus Enter is the keyboard path). The graph type selector offers Lines, Lines (smoothed),
  Stacked bars, and Stacked area, sharing the persisted
  graph_type preference with the per-disk graph. With no data
  the graph block collapses to its title, selector, and status
  instead of reserving blank canvas height. Aggregation overflow past the 20,000-entry cap is aggregated
  by disk/process/directory in full-detail live mode (disk/process/source only when live capture is off)
  and shown in Diagnostics/extended-history records.
  Extended-history metadata is per-tick new-event deltas with sequence ranges
  and explicit truncation counts.
- Pagination for all full-page tables (page sizes persist in flash;
  By-disk tables share size), copy view, table export, and snapshot
  export (zip or tar.gz; optional WinZip AES-256 password for zip,
  password stays in the browser, archive filenames remain visible).
  Purge accumulated data deletes RAM history, live metadata,
  fid cache, extended-history segments, and estimate statistics;
  PURGE EXTENDED HISTORY deletes only extended-history segments
  and buffered records. Settings remain either way.
- View refresh sits directly after Daemon collection interval
  in the left Settings column. The Extended history ON/OFF
  badge uses neutral theme foreground (white in dark mode,
  black in light mode), not the user's read/write colors.
  File-viewer REFRESH/COPY and tabs use the same normalized
  all-caps button height/padding; its close button is a
  matching 34px square.
- Extended history checkboxes are grouped: Retain filenames
  sits directly under Keep extended history, enabled only
  when extended history is enabled with a pool available and
  live capture is on, disabled with an explanation when
  capture is off. Turning Keep off
  when extended-history data exists asks Keep history, Clear
  history, or Cancel; Cancel leaves capture enabled, Keep
  disables capture after daemon restart while preserving the
  gathered segments, and Clear disables and purges only them
  (RAM history, live metadata, fid cache, and estimate remain).
  Accumulated data uses one Extended history block: manifest
  path/copy first, then usage meter, summary, and PURGE
  EXTENDED HISTORY. The file-viewer tab and manifest heading
  also say Extended history. The collapsed Extended history
  settings header shows an ON/OFF badge. Purge accumulated
  data is clarified as clearing RAM history/metadata/fid
  cache, Extended history segments, and the flash estimate;
  settings remain.
  Settings is two columns on wide screens: general settings
  and Accumulated data left, Extended history top-right, and
  the file viewer below it aligned with Accumulated data and
  sticky while scrolling there. Narrow screens stack general,
  Extended history, Accumulated data, viewer, then refresh.
  Extended history and Accumulated data are collapsible
  subsections with whole-header chevron toggles, persisted in
  section_states and open by default.
- Section pop-outs: an external-link button at the right of
  every section title except Support opens that section alone
  in a new minimal-chrome window (?popout=<section>) for
  passive monitoring on a second monitor or in tiled windows.
  The popout keeps live polling and the shared pause and stays
  expanded. Popout windows lose the UNRAID banner, nav, title
  strip, and footer (body-class-scoped CSS over the known
  Dynamix chrome ids, fail-open if they are renamed), and no
  section inside a popout carries a pop-out button; an OPEN
  FULL PAGE link in the pause bar leads back instead.
  Support is the page footer and has no pop-out;
  ?popout=support falls back to the full page at Support.

### 2026.12.24e - 2026-12-23
- Release notes are grouped by version, newest first,
  so it is clear which release contains which change.
  The changelog now lives in plugin/CHANGES.md; future
  builds add a new section at the top, and the build
  fails if the version being built has no section.

### 2026.12.24d - 2026-12-23
- Section headers: clicking anywhere on a full-page section
  header (icon, title, or chevron) expands/collapses it,
  with the same persisted open/closed state. Support at the
  bottom is always open (no toggle) and its paragraph wraps
  naturally to the page width.

### 2026.12.24c - 2026-12-23
- P1 readiness: many-disk dashboard tile wraps LED cells and
  collapses above 12 disks behind a +N aggregate expand
  button; full-page disk cards scroll in their own box and
  the graph comes first on narrow screens, so 24-30 disk
  servers stay usable.
- Light-theme contrast and accessibility: read/write text
  colors are adjusted to WCAG AA contrast against the page
  background (fills and lines keep the exact chosen colors);
  copy cells are keyboard-operable, copy/pause/metric/viewer
  controls carry labels and pressed/expanded state, toasts
  are a live region, and the graph can be inspected with
  touch or arrow/Home/End keys.
- Stop/update failure recovery: rc stop returns failure if
  the verified daemon survives TERM+KILL and keeps its
  pidfile/state; rc start verifies the spawned daemon is
  alive; install no longer stops the daemon before the
  package download, so a failed download leaves the old
  daemon running; remove aborts if stop or removepkg fails
  instead of deleting files under a live daemon.
- Privacy wording: server history is RAM-only, with the one
  browser exception stated wherever the claim appears --
  Pause stores the frozen snapshot (filenames, SMB
  user/client) in browser localStorage until Resume.
- Support thread is live on the Unraid forum; the plugin
  Support link and Community Applications metadata point
  there (GitHub issues remain available too).
- Disk graph span selector (1/5/10/30/60 minutes, persisted
  in flash config graph_span, default 60): the axis no longer
  auto-picks the available span, and the label states actual
  available history versus the selected span, noting history
  clears on daemon restart.
- Disk graph right edge touches "now": lines, smoothed, and
  stacked area now end the time domain at the latest history
  point instead of quantizing up to the next bar-bin
  boundary, which left data hanging up to one bin (26s at a
  2s interval) short of the edge. Stacked bars keep stable
  epoch bins with the current partial bin at the right, and
  the range label names the bin width.

### 2026.12.24a - 2026-12-23
- Full-page section headers are collapsible: chevron button
  with aria-expanded on every section (Settings through
  Support), open/closed persisted in flash config
  (section_states, whitelist-validated), and anchor deep
  links auto-open their target section.
- Disk graph lines no longer run over the Y axis labels:
  compact left margin brings the axis left, and every graph
  type (lines, smoothed, stacked bars, stacked area) is
  clipped to the plot area so data starts at the axis.
- P0 readiness for other servers: mount and disk roster are
  reconciled every 5 seconds, so array start/stop, pool and
  unassigned-device changes, and exclusive shares are picked
  up without a daemon restart, and zero mounts no longer
  exits the daemon. Diagnostics lists every mount with its
  class (array/pool/share/exclusive/unassigned/nested/
  dataset), logical name, watch and metadata mark kind, and
  any degraded reason; duplicate superblock views (bind
  mounts, subvolumes, exclusive shares) are not watched
  separately, so events are not double-reported. Metadata
  parent resolution no longer holds a mount fd open, which
  could block array unmount.
- Bounded on busy systems: aggregation caps at 20,000
  distinct files per window with a visible sampled-out
  counter in Diagnostics, process labels are cached,
  smbstatus refreshes off the event path at most every
  5 seconds, Processes and SMB rows cap at 200 with
  truncation counters, and history targets 60 minutes at
  any interval with a byte bound on many-disk systems.
  Multi-device pools show as one logical device in cards
  and history, with member rates in Diagnostics.

### 2026.12.24 - 2026-12-23
- By disk lists every named disk (parity, data, cache/pool,
  flash), activity or not: it is the jump target of the Main
  READS/WRITES links, so a quiet disk now shows "0 files"
  and expands to the empty note instead of vanishing and
  reading as a broken link. A ?disk= deep link unfolds and
  highlights its disk even when empty.

### 2026.12.23z - 2026-12-23
- Main tab READS/WRITES links actually appear: with
  main_links enabled they never showed live, because the
  first cell textContent concatenates the status orb help
  text with the device name ("...spin down deviceDisk 1"),
  so the word-boundary name regex never matched. The disk
  is now identified from the device link href
  (/Main/Device?name=disk1, /Main/Flash?name=flash, named
  pools inside pool tables), with an end-anchored text
  fallback; annotation runs on the next animation frame
  after each nchan row swap. Opt-in and fail-silent as
  before.

### 2026.12.23y - 2026-12-23
- Graph file legend no longer shows a section for disks with
  no attributed files at the shown point: empty per-disk
  boxes pushed the graph vertical boundaries around as
  hover/latest moved. Active-but-unattributed disks collapse
  into one compact combined note (writeback / parity flush
  or metadata, with rates); if nothing is attributed, that
  note -- or a plain empty line -- is the whole legend body.

### 2026.12.23x - 2026-12-23
- Stacked bars truly stop rebinning: bin width was derived
  from window_sec, the daemon measured elapsed float, so it
  jittered every poll and epoch bin boundaries shifted
  despite the anchoring. Bin width now snaps to the nominal
  collection interval (1/2/5/10s steps), a fixed absolute
  duration; closed bins are immutable, only the current
  partial bin changes, and the axis right edge steps by one
  bin boundary at a time. The graph span is also held for
  the session (window scrolls) instead of stepping up and
  compressing every bar as a fresh daemon history grows.

### 2026.12.23w - 2026-12-23
- Graph hover dots line up with the bars: stacked-bars hover
  now snaps to the nearest bin -- crosshair on the bin-slot
  centre, each dot on its own read/write bar centre at the
  cumulative segment top, tooltip reporting the bin means
  over the bin time range and anchored to the snapped
  position. Previously hover snapped to the nearest raw
  history point, so dots sat between the side-by-side bars
  at raw heights the bin-mean segments never reached.
  Lines, smoothed lines, and stacked area keep snapping to
  the exact history point.
- Graph file legend sections are unmistakable: each selected
  disk gets its own boxed section with a headed divider,
  read/write dots, file count, left accent in that disk's
  color, and clear spacing from the next disk; files under a
  heading belong to that disk only. Top read/write keys stay
  grouped in per-disk pills.

### 2026.12.23v - 2026-12-23
- Stacked bars no longer reshuffle history every poll: bins
  are epoch-anchored with a fixed width chosen from the
  maximum history ring (13 sample intervals, about 140 bins
  at a full ring) instead of re-slicing the current points
  into 140 bins on every poll, which shifted every bin
  boundary as history grew. Only the current partial bin
  changes. The time span is quantized to nice steps and the
  Y ceiling only steps up within a session, so lines,
  smoothed lines, and stacked area keep their historical
  shape too.
- Disk graph legend grouped by disk: the file legend beside
  the graph now has one heading per selected disk in selection
  order, and every file row carries a dot (and R/W badge) in
  the exact per-disk variant color its graph line uses.
  Selected disk cards' sparklines, rates, and util bars use
  those same variant colors, and the read/write keys above
  the graph are grouped per disk. A selected disk with no
  attributed file still shows its group, with the
  writeback/parity-flush explanation when it is active.

### 2026.12.23u - 2026-12-23
- Disk graph colors: multi-disk lines were gray-mixed variants
  and hard to tell apart. Each further selected disk now
  hue-rotates both theme colors by a complementary offset
  (180/90/270/45 degrees, saturation/lightness preserved);
  the first disk keeps your exact colors. Colorblind-safe
  keeps its blue/orange families (small nudges + lightness
  steps) and Monochrome steps lightness. Legend swatches
  match the lines exactly.
- Disk graph types: a selector beside IOPS/MB/s offers Lines
  (jagged), Lines (smoothed, monotone cubic so it never dips
  below zero), Stacked bars (read/write stacks side by side,
  binned for a full history ring) and Stacked area. Stacks
  are per direction across the selected disks; hover and
  Combined stats unchanged. The choice persists in flash
  config (graph_type, validated server-side).

### 2026.12.23t - 2026-12-23
- Pause now freezes one shared snapshot: pausing captures the
  snapshot on screen into browser storage, and the full page,
  dashboard tile, and Main summary all render that same frozen
  data -- including after navigating away and back, where
  Heaviest reads/writes and By disk previously came back empty
  because each view fetched one fresh (quiet) window and held
  it. Paused status shows the pause time; Resume clears the
  frozen snapshot and jumps to latest. Storage is bounded
  (history trims first if it will not fit); no server state.
- Disk graph multi-select: ctrl/cmd+click toggles disk cards,
  shift+click selects the range from the anchor disk (plain
  click stays single). Each selected disk graphs its read and
  write lines in attenuated variants of the theme colors,
  named in the legend; hover files cover all selected disks
  with the disk named, and avg/peak stats are the combined
  simultaneous sums. Selection persists in browser storage.

### 2026.12.23s - 2026-12-23
- Installed Plugins list metadata: the plugin README now starts
  with a bold I/O Lens title and a concise description instead
  of a Markdown H1 (which rendered huge, "I/O Lens plugin
  files"), and the .plg carries icon="io-lens-icon.png" plus a
  support link, so the list shows our icon instead of the
  default green puzzle piece.

### 2026.12.23r - 2026-12-23
- Section anchor links (tile/Main footer, gear) now land on
  the section heading: scroll-margin-top on section headings
  raised from 12px to 76px so the heading clears Dynamix's
  sticky tab bar instead of hiding under it with only the
  first data line visible.

### 2026.12.23q - 2026-12-23
- Metadata events: renames now split into separate
  File (old name) and File (new name) columns so each can
  be sorted and copied independently (sorting by the new
  name was impossible when old -> new shared one cell).
  The old-name column is omitted when no rename is
  retained, and blank on create/delete rows. Copy-table
  TSV carries both headers; a saved meta=file table sort
  migrates to file_new.
- Stop daemon button on the Settings Daemon status line,
  behind a warning dialog (disk activity monitoring ceases
  and I/O Lens will not function properly until the daemon
  is started again) with Cancel as the default choice.
  Backend action=stop_daemon joins start/restart: same dual
  CSRF, whitelist map to the fixed rc verb, update lock
  refuses it mid-install. rc stop only signals a
  verified-pid daemon and now also removes the RAM
  state.json so the tile and banner show the stopped state
  (with Start) instead of a stale snapshot.

### 2026.12.23o - 2026-12-23
- Sortable table headers on every full-page table (Heaviest
  reads/writes, By disk, Metadata events, Processes, SMB
  open files): click a column header to sort by it, click
  again to invert, arrow shows direction, keyboard
  accessible with aria-sort. Default sort is each table's
  leftmost column ascending, except Metadata events whose
  leftmost time column stays newest-first. The chosen
  column and direction per table persist in flash config
  (table_sorts, whitelist-validated in config.php), saved
  on header click and restored on load. Copy-table follows
  the displayed order.
- Settings grid alignment: every row (Color preset, Preview,
  Main tab toggles, Daemon status/collection, Accumulated
  data, View refresh) shares one label column and one control
  column capped at 820px, whether the file viewer is open or
  closed. Controls fill the control column so dropdown,
  sliders and daemon buttons line up with the Accumulated
  data subsection right edge instead of stretching full-page.
- Save As for colors: name the current read/write set as a
  saved preset in the Color preset dropdown (max 12,
  duplicate name overwrites after confirm, Delete button for
  a selected saved preset). Persisted in flash config as
  custom_presets_b64 (base64url JSON, validated server-side);
  editing colors returns to unsaved Custom.
- File viewer reopen bar removed: the viewer exists only
  while a file is being viewed. It opens by clicking an
  Accumulated-data file/path and closes with the close
  button; open/file preferences are still persisted.
- Accumulated data: the clear-on-reboot note and Purge
  accumulated data button moved to the top of the section,
  above the per-file sections, with a horizontal rule
  below the button separating it from State. Confirm and
  CSRF behavior unchanged.

### 2026.12.23l - 2026-12-23
- Attribution note: spaces around the slashes (parity /
  scrub / metadata / unattributed) and left-aligned
  instead of justified, so narrow/phone widths no longer
  stretch word spacing. All I/O Lens paragraphs are now
  left-aligned against Dynamix's justified base style.
- Deterministic ordering everywhere: non-array device chips
  (nvme0n1, zram0, ...) sort by natural device name in the
  daemon and defensively in the UI, so they never swap
  places between polls. Same tie-break audit for events by
  mount, metadata mounts/counts, processes, SMB open files,
  and equal-activity file rows.
- Graph IOPS / MB/s segmented toggle: Dynamix base-button
  margins and gradient reset, both halves carry full
  borders with a visible shared divider in either selected
  state, no overlap.
- Mobile color settings fixed: hex inputs are a fixed
  9ch monospace instead of stretched full-width, color
  pickers are a fixed 44x28 instead of a wide iOS oval,
  and each Read/Write color group (label + picker + hex)
  wraps as one unit on narrow screens. Settings rows
  cannot overflow narrow viewports.

### 2026.12.23i - 2026-12-23
- Metadata events show full timestamps in two copyable
  columns, Time (local) with timezone label and Time (UTC),
  newest first.
- Arrows inverted to disk-centric: read is up (data coming
  up off the disk), write is down (data going down onto
  it), everywhere: section icons, disk cards, tile/Main
  counters, graph legend, Diagnostics chips, Settings
  color labels. Colors unchanged.

### 2026.12.23h - 2026-12-23
- Section icons on every full-page heading (Settings, Disks,
  Heaviest reads/writes, By disk, Metadata, Processes, SMB,
  Diagnostics, Support), monochrome line style.
- Pause control moved to just above Disks, near the data;
  View refresh slider is now the last Settings row.
- Colors compressed to two lines: preset, then Preview with
  Read color and Write color inline.
- Tile/Main status line (active total, idle, daemon error)
  is center-justified like the footer links above/below it.

### 2026.12.23f - 2026-12-23
- Tile/Main version now leads the status line itself
  (idle: vVERSION - All disks quiet - last activity...;
  active: vVERSION - N MB/s total...), footer version
  span removed so it never duplicates.
- Support section gets a hand-and-star icon left of its
  heading and sharing copy: if money is tight, sharing
  I/O Lens and sharing Elly's GoFundMe both help. Same
  copy on the support page and in the README.

### 2026.12.23e - 2026-12-23
- Disk cards now read row-major in disk order (Parity, Disk1
  across the top row, then Disk2, Disk3, ... Cache, Flash)
  instead of column-major (Parity, Disk4 across the top).
  Graph-right layout and narrow-screen stacking unchanged.

### 2026.12.23d - 2026-12-23
- Fix version showing as unknown (and missing banner/tile
  version and asset cache-buster): Dynamix eval()s .page
  content, so __DIR__ pointed at the layout include dir.
  Pages now read version.txt by absolute plugin path.
- Support is its own section at the bottom of the full page
  (anchor iol-support, tile footer link), linking the
  support page with plugin and family options, replacing
  the PayPal-only footer line.

### 2026.12.23c - 2026-12-23
- Version now also shown as the first Diagnostics row
  (Plugin group, click-to-copy), and the banner version
  lookup falls back to a document-wide banner search.

### 2026.12.23b and earlier - 2026-12-23
- Dashboard tile / Main top-files rows pack at the top at
  natural uniform height when only 2-3 files are active;
  the 4-row height reserve moved from the table (which
  stretched its rows to fill) to a wrapper below the rows.
- File viewer close button is a small 28x28 square with
  subtle native styling instead of Dynamix's default wide
  gradient button; reopen bar proportionate. Hover/focus
  states, title and aria labels retained.
- File viewer can be closed with the button left of its
  title and reopened from a compact bar; clicking an
  Accumulated-data file opens it. Open/closed and the last
  viewed file are remembered in plugin config on flash
  (viewer_open / viewer_file).
- Diagnostics is its own section (anchor iol-diagnostics,
  tile footer link): Fanotify counters, events-by-mount
  chips, metadata mounts/counts, non-array device rates and
  the attribution note as grouped copyable rows instead of
  one word-salad line.
- Horizontal-overflow guards: tables scroll inside their
  own wrapper, flex/grid children shrink, long words break,
  so nothing widens the page into a bottom scrollbar.
- File viewer Wrap and Auto-refresh are remembered user
  preferences, stored server-side in plugin config
  (viewer_wrap / viewer_autorefresh on flash), so they
  survive sessions, reboots and plugin updates.
- Asset cache-busting: pages load io-lens.js/css with
  ?v=<version>, so an update cannot leave the browser running
  the previous build's JS/CSS. Banner version made more
  legible (13px, 90% opacity).
- Dashboard tile, full page (disk strip + sparklines, heaviest
  reads/writes, by-disk groups, processes, SMB open files),
  freeze + click-to-copy, Main tab, opt-in Main tab links.
- Daemon serve mode with JSON snapshot; smbstatus attribution.
- Settings file viewer in the empty space right of the
  setting rows (stacks below on narrow screens): tabs for
  state/config/log/pidfile, scrollable monospace contents,
  refresh/copy/wrap/auto-refresh, truncation notice.
  Read-only enum endpoint, dual CSRF, 2 MiB cap.
- Settings Accumulated data readout restructured into
  per-file sections (state/config/log/pidfile), each with
  its own size and relevant stats; paths render true-case
  monospace instead of Dynamix button uppercase.
