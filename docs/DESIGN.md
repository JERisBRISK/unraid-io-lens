# I/O Lens for Unraid — design note (2026-12-22)

> **Current status (2026-12-24, `feature/extended-history`) — read
> this first.** Most of this document is the historical record:
> the 2026-12-22 design, Erebor probes, and open questions are
> preserved as written, with later implementation notes appended
> below them. Where an early plan and a later note conflict, the
> later note — and the implemented summary at the end — wins.
> In particular, these early plans are superseded or unresolved:
>
> - **Extended history is implemented on this branch** (opt-in
>   retained history, History explorer, Snapshots timeline,
>   correlation/time and element filter pivots with AND/OR chips,
>   wizard, contextual filename policy), built locally and
>   installed/live-tested iteratively
>   on Erebor by Jer. It is **unmerged and unreleased**; nothing
>   below should be read as claiming it shipped publicly.
> - **Docker/VM/NFS source enrichment was not built** beyond
>   process names (SMB client/user/share via `smbstatus` *is*
>   built). No container-name, VM-name, or NFS-client attribution
>   exists in the shipped code.
> - **RAM-only / no-write and web-read-only no longer hold** as
>   absolutes: config and the aggregate estimate persist on
>   flash, opt-in retained segments write to the selected cache
>   pool, and the web endpoint has CSRF-gated config, daemon
>   start/stop/restart, purge, and aggregate actions. The core
>   guarantee is unchanged — the daemon never opens/stats/lists
>   user files and never writes to shares or array disks (see
>   `docs/AUDIT.md`).
> - **Not shipped:** the live recent-events/first-touch list,
>   exclusions, and the original
>   10 s/60 s/5 min/60 min window selector. (Metadata events,
>   table pagination/sort, graph span, collection interval, and
>   view refresh are separate, shipped controls.)
> - **Icon placeholder is resolved:** the final microscope-lens
>   mark (SVG + PNG) is in use everywhere; see the icon notes
>   below.
> - **Plugin id `io.lens` was chosen** and the plugin is public;
>   Community Applications approved the submission on 2026-12-24
>   at 1:06 PM PST; it was not yet visible in the Apps store as
>   of 1:32 PM PST. The
>   plugin-id name-collision check is still open.

Name approved by Jer 2026-12-22: **I/O Lens — why are my disks active?**
Plugin id / repo name TBD after a name-collision check (avoid "File Activity"
and "Disk Activity", both taken). *(Superseded: id `io.lens`
chosen, CA submission approved 2026-12-24; the collision check itself is still
open — see banner.)* General-purpose plugin; Erebor is the
first test box, nothing may be hardcoded to it.

Target first: Jer's Erebor — UGREEN DXP6800 Pro, Unraid 7.2.9, parity + 5×18 TB
data (59/90 TB), 1 TB cache, i5-1235U, 16 GB. Shares include media, nfk, sync.

## Verdict

Feasible and tractable, with one honest caveat: no single kernel API gives
"bytes per file per process per disk" on Unraid. The plugin therefore fuses
four measured sources and labels every number Measured / Attributed /
Estimated instead of pretending to precision it does not have.

## Why not just use the existing plugins?

- **File Activity / File Activity Next / v2** (dlandon / dkaser fork):
  inotify-based log of open/write/modify events per disk. inotify has no
  process attribution and no byte counts, needs a watch per directory
  (watch-limit pain on a 59 TB media tree), and a constant read of one file
  barely registers. No dashboard tile, no Main tab links, no freeze/copy.
- **Open Files**: snapshot of who holds what open; no rates, no history.
- **Dynamix Active Streams**: SMB/AFP open streams with client identity;
  nothing about local/Docker/VM activity or per-disk load.
- **Disk Activity** (DerekChan65535): proves Main tab JS injection works
  (real-time % column), but shows utilization only, not files/processes.

I/O Lens differentiator: live per-disk load + heaviest readers/writers by
file and source, with history, in the three places Jer asked for.

## Data sources (daemon, static Go binary, root, read-only toward user files)

1. **fanotify** (not inotify): one mark per mount — /mnt/diskN, cache/pool,
   unassigned — plus /mnt/user. Events FAN_ACCESS/FAN_MODIFY/FAN_OPEN/
   FAN_CLOSE_* carry pid + an fd whose /proc/self/fd link gives the path.
   No per-directory watches, no tree walk, nothing that wakes a disk.
   Limitation: events have no byte count, and identical events coalesce.
2. **/proc/diskstats** deltas (1 s): per-device read/write MB/s, IOPS,
   utilization, await. This is the ground truth for "grinding", including
   parity work no file event explains. Residual (disk bytes with no file
   attribution) is shown as its own row: parity check/rebuild, scrub,
   SMART, metadata, atime.
3. **/proc/<pid>/io** deltas for pids seen by fanotify: rchar/wchar
   (syscall bytes) and read_bytes/write_bytes (block bytes). Fused with
   fanotify file events to rank heaviest readers/writers; single-file
   processes are near-exact, multi-file splits are labelled Estimated.
   Open-fd position deltas (/proc/<pid>/fdinfo) refine sequential streams.
4. **Source enrichment**: /proc/<pid>/{comm,cmdline,cgroup} →
   process, Docker container name (cgroup id, cached docker inspect),
   VM name (qemu cmdline); `smbstatus --json` (2 s poll) → SMB client
   IP/host, user, share for smbd pids; NFS client list where available.
   The shfs problem: SMB reads via /mnt/user show smbd at the share layer
   and shfs at the disk layer. Probe 2 (2026-12-22) showed a fanotify
   mount mark on /mnt/user SUCCEEDS on Erebor's 6.12.98 kernel with an
   fd-reporting group (the ENODEV-for-zero-fsid rule applies to
   file-handle groups), so both layers can be watched directly and
   joined on share-relative path + timing; smbstatus adds the client,
   a /proc fd scan catches anything fanotify coalesced away.
   Direct-disk and exclusive-share (shfs-bypassing) access attribute
   directly. NFS is the weakest source: nfsd kernel threads plus
   /proc/fs/nfsd/clients, timing-join only, labelled Estimated.
   Live-verified 2026-12-22 with daemon dump mode during SMB
   streaming: smbd events on /mnt/user/<share>/<path> pair with shfs
   events on /mnt/diskN/<share>/<path>; smbd read/write syscall rates
   match the serving disk's read rate, shfs block-read rate matches
   diskstats. Lessons: comm truncates smbd client address (recover
   from cmdline); emhttpd+shfs poll every mount root every window
   (bucket as system noise); browsing a share enumerates its
   directory on every disk (the all-disks-spin mechanism); small
   periodic parity+data writes with no file events are filesystem
   metadata — label unattributed disk activity honestly.
   *(Annotation, 2026-12-24: the Docker container-name, VM-name,
   and NFS-client enrichment sketched above was not built.
   Sources are process names, plus SMB client/user/share from
   `smbstatus` and the shfs/Mover labels described below.)*

Later, only if v1 attribution proves too fuzzy on Erebor: byte-exact
syscall tracing. Unraid kernels ship without BTF (CONFIG_DEBUG_INFO_NONE),
so CO-RE eBPF is out; classic tracepoint BPF or perf_event_open on
sys_enter/exit_read/write remains possible if the probe shows
CONFIG_FTRACE_SYSCALLS. Overhead and CA-review cost say: not in v1.

## Safety / do-no-harm rules

- Never stat/list/read array files; only /proc, /sys, /var/local/emhttp
  (RAM), smbstatus, and fanotify fds. Sleeping disks stay asleep; the
  daemon must not become the thing that spins them up.
- History is a RAM ring buffer (default 60 min, 1 s buckets per disk,
  top-N files/processes per bucket). Nothing written to flash or array
  except config on change. No telemetry, no network calls.
  *(Superseded in part: the flash aggregate estimate and opt-in
  cache-pool retained segments were added later; still nothing
  written to shares/array disks, no telemetry, no network calls.)*
- Web API is read-only, served through emhttp auth; no kill/stop actions.
  *(Superseded: CSRF-gated config writes and own-daemon
  start/stop/restart, purge, and aggregate actions exist; see
  `docs/AUDIT.md` for the complete whitelist. Still no action
  against any other process or user file.)*
- Paths and client IPs are sensitive: local-only, and copy actions copy
  exactly what is on screen (freeze first, then copy).

## UI (Jer’s four requirements)

1. **Dashboard tile** — `.page` with Menu="Dashboard", Unraid 7.2+
   tile-header structure (like UGREEN NAS Control). Compact: per-disk
   read/write MB/s bars, top reader, top writer, parity state, click
   through to the full page. Polls JSON every 2 s; pauses when hidden.
2. **Full page** — Menu="Utilities" (Settings → User Utilities, same slot
   as UGREEN NAS Control). Sections:
   - Disk strip: one card per device (parity, disk1–5, cache, UD) with
     sparkline (60 min), current MB/s + IOPS, spun-down state.
   - Heaviest reads / Heaviest writes: ranked tables (file, share, disk,
     source process/container/client, MB/s, events/s, last seen,
     confidence label).
   - By disk: expandable groups, same columns, filtered per device.
     Every named disk is always listed (parity/data/cache/flash);
     a quiet disk shows "0 files" and expands to the empty note
     (2026.12.24), since this section is the Main READS/WRITES
     links' jump target and a missing disk reads as a broken link.
   - Recent events: last accesses incl. first-touch-after-idle
     ("what woke disk3 at 02:14?"). *(Not shipped.)*
   - Controls: window (10 s / 60 s / 5 min / 60 min), freeze/resume
     (also auto-freeze on text selection), filter box, exclusions
     (appdata/system by default, configurable). *(Window selector,
     filter box, and exclusions not shipped; pause/resume shipped,
     without auto-freeze on selection.)*
   - Copy: click any cell copies it; row button copies TSV/JSON record;
     table-corner button copies the whole table as Markdown + TSV.
     Frozen state is what gets copied, with timestamp + window header.
3. **Main tab links** — no supported hook edits stock Main cells, so:
   (a) supported fallback: own tab via Menu="Main:9";
   (b) opt-in JS injection (Menu="Buttons" page runs in <head> on every
   page; precedent: Disk Activity plugin, Themer) that activates only on
   /Main, finds READS/WRITES cells, appends a small link icon →
   full page with ?disk=disk3&dir=read, that group unfolded/highlighted.
   Version-gated, fail-silent if selectors miss, toggle in settings.
   Dynamix DOM changes have broken this pattern before (7.3 FS column),
   so it is an enhancement, never a dependency.
4. **Auto-update** — daemon aggregates 1 s buckets; UI polls 2 s
   (dashboard) / 1–2 s (full page), diffs rows in place so selection and
   scroll survive; freeze stops rendering, not collection, and shows
   "frozen at HH:MM:SS, N s behind" with one-click catch-up.

## Packaging & publishing

- Repo layout (Bible Mahjong pattern: Jer creates repo + deploy key,
  Maia pushes every green iteration): source/, plugin/*.plg template,
  build script producing Slackware .txz + .plg with sha256, GitHub
  Actions builds the static Go binary and release assets; .plg
  pluginURL points at raw GitHub main so Plugin Manager self-updates.
- Install for testing: Plugins → Install Plugin → raw .plg URL.
- Community Applications ("marketplace"): public repo, OSI LICENSE,
  ca_profile.xml (non-empty Profile), plugins/<name>.xml wrapper with
  PluginURL/Support/Project/Overview/Category/Icon on an approved image
  host (raw.githubusercontent.com), forum support thread, then
  ca.unraid.net/submit → Validate → Scan → manual review (plugins are
  always manually reviewed). Root daemon + Main tab injection must be
  disclosed plainly in the submission. *(Update: submission made;
  manual review/collision check still open — see banner.)*
- Versioning: Unraid date versions (YYYY.MM.DD[.letter]). Letters must sort after
  earlier same-day builds, so when they exhaust (z, then aa
  sorts before z lexically) the date rolls to the next day:
  2026.12.22z -> 2026.12.23.

## Milestones

0. Probe Erebor — DONE 2026-12-22 (probe-erebor.sh + probe2-fanotify.pl).
   Fanotify confirmed on /tmp and btrfs cache; mount mark on shfs
   /mnt/user succeeds; events coalesce (one mask=0x3b event for
   create+read+delete) and deleted paths carry a " (deleted)" suffix
   to strip. tracefs exists in /proc/filesystems, just unmounted.
   Daemon MVP (foreground dump mode, stdlib-only Go, unit-tested,
   static 1.7 MB binary) built same day for live validation on Erebor.
   Findings:
   kernel 6.12.98-Unraid, no /proc/config.gz, no BTF, tracefs not
   mounted, perf_event_paranoid=2, /proc/<pid>/io present, iostat/
   iotop/lsof present, smbstatus 4.22.10 with --json, SMB+NFS enabled.
   Data disks are /dev/mdNp1 XFS mounts; diskstats carries both sdX
   (physical, use for parity+data truth) and mdNp1 (logical, do not
   double-count). Cache is btrfs on nvme. disks.ini lists empty
   DISK_NP slots — filter on device non-empty + status. UGREEN page
   headers to mirror: Menu="Dashboard:0", Menu="Utilities",
   Title, Icon="<plugin>.png". Main READS/WRITES live in
   ArrayDevices/CacheDevices/BootDevice .page files.
1. Daemon core + CLI dump (JSON) tested against synthetic load
   (dd/rsync/SMB copy) on Erebor; verify spun-down disks stay down.
2. Full page + dashboard tile; freeze/copy; history sparklines.
3. Main tab link injection + Main tab fallback.
4. .plg packaging, GitHub release flow, install-from-URL test,
   uninstall cleanliness.
5. CA submission pack (icon, screenshots, forum thread draft) for Jer
   to submit; iterate on reviewer feedback.

## Open questions for Jer

*(Historical, 2026-12-22. Name resolved as I/O Lens / `io.lens`;
60 min RAM default kept with opt-in extended history on this
branch; exclusions/filter not shipped; SMB identification built,
NFS/Plex/Jellyfin client enrichment not built.)*

- Name: I/O Lens? "Why Is It Spinning?"? Something Erebor-flavoured for
  the repo but generic for CA?
- History depth default (60 min RAM ring is cheap; 24 h top-N is too).
- Exclusions default: hide appdata/system/docker.img noise, or show all
  with a filter chip?
- Is SMB the main source to identify, or also NFS/Plex/Jellyfin clients?

## Implementation notes (2026-12-22, plugin pages)

- Pages share one dependency-free `io-lens.js`/`io-lens.css` in the
  plugin dir; `.page` files are thin shells. All daemon strings are
  inserted via `textContent` (filename XSS). No external requests.
- Full page sections shipped: disk strip + sparklines, heaviest
  reads/writes, by-disk expandable groups (`?disk=&dir=` deep link
  unfolds/highlights/scrolls), Processes (measured), SMB open files
  (measured), diagnostics. Pause pauses rendering only, banner shows
  paused-at + seconds behind. Copy: cell / row TSV / whole-table TSV
  with provenance header. Poll 2 s, keyed in-place row updates,
  expanded state and scroll preserved, pauses when tab hidden.
- Diagnostics graphs (Jer, 2026-12-23): the section icon is a
  graph, so FANOTIFY, EVENTS BY MOUNT, and METADATA boxes carry
  last-60m sparklines from the daemon history ring. History
  points gained an additive `diag` field (overflows,
  dropped_pid0, system_noise, bounded events-by-mount and
  metadata-by-type counts; tail folds into "other"); older
  points/daemons read as zeroes. Graphs respect the shared
  graph type, legend shows per-series peak, tooltip/keyboard
  inspection shows only non-zero series. Plain-English help
  tooltips (title + aria-describedby) explain the Fanotify
  section, each counter, events by mount, metadata counts, and
  mounts watched/degraded (filesystem vs mount marks, metadata
  marks, degraded fallback, share-layer metadata=n/a).
  Each diagnostics box is a full-height flex column: text
  rows/chips stay justified to the top and the graph block
  settles at the bottom (`margin-top: auto`), so negative
  space collects between text and graph instead of below it.
  The Plugin box also carries the Mounts (watched / degraded)
  list as a subsection under the version row (Jer,
  2026-12-23), with its help tooltip preserved, instead of a
  separate grid box. A diagnostics graph with nothing to draw
  yet (collecting history, or no series) hides its whole
  block — no orphan title/legend (Jer, 2026-12-23); the
  Extended-history graph compact state likewise hides title,
  type selector, and legend, leaving only its status line.
  Diagnostics inspection is a floating tooltip overlay
  (absolute inside a relative graph box, crosshair at the
  inspected point, legend stable above the graph with two
  reserved lines), never an in-flow readout below the graph:
  the bottom-settled block must not grow on hover or as
  values tick beneath a stationary pointer, or the graph
  pops vertically (Jer, 2026-12-23). Inspection state
  survives the per-tick diagnostics rebuild when the pointer
  is still over the graph or keyboard focus was lost to the
  rebuild; keyboard tooltips anchor deterministically at the
  inspected point. Extended-history and per-disk graphs
  already use absolute tooltips in relative boxes, so they
  have no equivalent layout shift.
- Section pop-outs (Jer, 2026-12-23): every full-page section
  title except Support (the page footer, no pop-out) carries
  an external-link button at its right edge
  (sibling of the collapse toggle, never nested) opening the
  same page as `?popout=<section>` in a new window with
  minimal browser chrome (`popup=yes,toolbar=no,menubar=no,
  location=no,status=no,scrollbars=yes,resizable=yes`, sized
  per section; browsers may retain an address bar for
  security). Popout mode shows only that section, always
  expanded, plus the pause/status bar; polling and the shared
  view pause behave as on the full page. Popout windows also
  lose the Dynamix chrome (Jer, 2026-12-23): initFull adds an
  `iol-popout-page` body class only in popout mode and the CSS
  hides the known Dynamix 7.2 chrome ids (#header banner,
  #nav-block/#menu nav, #title/div.title strip, #footer) plus
  consolidated-header variants, resetting header/sidebar
  offsets so the page scrolls normally; selectors fail open
  if Dynamix renames its chrome. No section inside a popout
  carries a pop-out button (a popped-out section cannot be
  popped out again); the pause bar carries an OPEN FULL PAGE
  link back to the full page at that section, and the version
  rides there instead of the hidden title strip. `disk`/`dir` ride
  along for disks/reads/writes/by-disk. Unknown popout values
  fall back to the full page; ?popout=support falls back to
  the full page anchored at Support.
- Dashboard tile uses the 7.2+ `tile-header` structure; plugin
  declares `min="7.2.0"` (no pre-7.2 fallback).
- Main links: `Menu="Main:9"` summary tab always; READS/WRITES cell
  injection via `Menu="Buttons"` page that outputs nothing unless
  `main_links="yes"` in config (default off, toggle on full page,
  CSRF-checked `config.php`). Fail-silent, Main tab only.
- State: daemon writes `/var/local/emhttp/plugins/io.lens/state.json`
  (RAM); `state.php` serves it read-only with no-cache headers and a
  JSON 503 when absent. Lifecycle: `/etc/rc.d/rc.io.lens`
  start/stop/status/restart, idempotent, identity-checked stop.
  Binary lives in the plugin dir. Config defaults in `default.cfg`,
  overrides on flash, written only on change.
- Packaging: `scripts/build-package.sh` -> Slackware .txz in `dist/`
  (gitignored) + generated `plugin/io.lens.plg`; package URL is a
  GitHub release asset (override `IOLENS_PACKAGE_URL`). Nothing is
  published by the build.
- Not yet: recent-events/first-touch list, window selector, filter
  box, exclusions, Docker/VM source enrichment, NFS attribution.
  Icon is a generated placeholder pending Jer's pick.
  *(Still not shipped as of 2026-12-24, except the icon: the
  placeholder was replaced by the final mark below.)*
- Dashboard tile = concept **A2a** (Jer, 2026-12-22): per-disk LED
  cells (parity/data/cache/flash as reported), read/write LEDs, %
  of current total I/O, ↑/↓ MB/s (disk-centric arrows:
  ↑ read is data coming up off the disk, ↓ write is data going
  down onto it), bottom-up background fill whose
  height is the disk's absolute % share, split read-color (bottom)
  / write-color (above) by ratio. Top-4 most active files
  (reads+writes combined, dominant-direction R/W badge, disk,
  source) ranked by **events/s** — chosen over an apportioned
  per-file MB/s estimate to avoid invented precision. Idle (total
  ≤0.05 MB/s and no file rows) collapses to one line with
  last-activity note. Main tab summary reuses the tile.
- Path display everywhere: `share/.../filename` (share/root folder
  + literal `...` + filename; `share/file` as-is), full path in
  hover tooltip; click-to-copy still copies the full path/record.
- Read/write colors configurable (Jer, 2026-12-22): presets
  Classic `#4caf7d`/`#e8a33d` (default), Colorblind-safe
  `#56b4e9`/`#e69f00`, Unraid `#1abc9c`/`#f15a29`, Purple/teal
  `#2dd4bf`/`#a78bfa`, Monochrome `#e8e8e8`/`#8a8a8a`, Christmas
  green `#159947`/red `#d62828` and reversed, University of
  Washington purple `#4b2e83`/gold `#b7a57a` and reversed, all six
  ordered Seattle Seahawks pairs from Action Green `#69be28`,
  College Navy `#002244`, and Wolf Gray `#a5acaf`, eight Western
  Washington University pairs from Viking Blue `#00285e`, Viking
  Light Blue `#5387bd`, Viking Gray `#c2c4c6`, and White
  (light/blue, gray/blue, white/blue, and light/gray, each in both
  directions), and Evergreen State College green `#006838`/White
  and reversed, plus Custom
  via color picker + hex field (kept in sync; picking switches
  preset to Custom). Config keys `color_preset`/`color_read`/
  `color_write`; `config.php` whitelists the preset enum and
  strictly validates `#rrggbb` (400 otherwise, no cfg/CSS
  injection), normalizes on read/write. Exact colors stay in
  Settings/config (`--iol-read`/`--iol-write`). Graph fills,
  lines, legend swatches, LEDs, R/W badge backgrounds, sparkline
  series, and util-bar split use hue-preserving variants
  contrast-adjusted to at least 3.5:1 against the actual page
  background (`--iol-read-graph`/`--iol-write-graph` plus
  `graphColor()` / `diskColor()` for per-disk variants), so
  College Navy `#002244` is visible on dark Snapshots RAM and
  White is visible on light graphs. Small text derives separately
  at 4.5:1. Historical Extended History Snapshots bars remain
  greytones intentionally.
  settings preview live and persist on change. Save As
  (2026.12.23n, Jer): name the current set as a saved preset
  in the dropdown (max 12, duplicate overwrites after
  confirm, Delete for a selected saved preset); persisted on
  flash as `custom_presets_b64` (base64url JSON array of
  name/read/write, name 1-40 chars sanitized, colors strict
  `#rrggbb`, all validated in config.php; selection is
  `color_preset=saved:<base64url(name)>`, editing colors
  returns to unsaved Custom).
- Disk roster (2026-12-22 live feedback): tile cells and the
  full-page disk strip show only devices named in `disks.ini`
  (parity, diskN, cache pools, flash). Everything else the kernel
  reports (unassigned devices, sibling NVMe namespaces, zram, ...)
  goes to snapshot `other_disks` and appears only in the full-page
  diagnostics line — unassigned devices are deliberately not array
  members, and `disks.ini` is the authoritative roster. If
  `disks.ini` is unreadable, all devices pass through rather than
  blanking the UI. Tile ↑/↓ counters render as fixed halves with a
  divider (no run-together "↑0↓0", no jitter as digits change).
- Pause + refresh control (Jer, 2026-12-22 live feedback): FREEZE
  renamed PAUSE/RESUME with explanatory tooltip; a Refresh slider
  next to it sets view polling to 0/1/2/5/10/30 s (default 2 s,
  persisted in localStorage). PAUSE sets refresh to 0 immediately;
  RESUME restores the previous non-zero rate; sliding above 0 also
  resumes. View-only — daemon collection interval is unchanged, and
  the control is labelled as such. A view opened while paused still
  renders the first snapshot, then holds.
- Config-save CSRF lesson (2026-12-22, found live): Unraid's
  `local_prepend.php` validates `$_POST['csrf_token']` on every POST
  and then **unsets it**, so a plugin endpoint that re-checks
  `csrf_token` itself always fails (every save returned
  `bad_csrf_token`; bare "Save failed" toast hid the reason). Fix:
  JS sends the token twice — `csrf_token` for the prepend,
  `iolens_csrf` for `config.php`'s own fail-closed check — and save
  toasts now surface the server's error reason + HTTP status
  (empty response = prepend rejected the POST, e.g. stale session).
- Native tile chrome + fold (Jer, 2026-12-22 dashboard video/comp):
  tile registered via `$mytiles['io.lens']['column1']` (column
  placement, movable/dismissible) with header and content as separate
  `<tr>`s. That is the whole native mechanism: Dynamix
  `addProperties()` appends its chevron to
  `.tile-header-right-controls`, `openClose()`/`mixedView()` fold by
  hiding `tr:gt(0)`, and state persists server-side in
  `dashboard_settings.json` (`hidden_content`, keyed by md5 of the
  tbody title) — no localStorage or own toggle needed. Default
  expanded, matching native tiles. Header reuses native
  `tile-header*` classes (uppercase title, subtitle, `.control`
  gear/chevron squares from DashStats.css/default-base.css) and theme
  variables (`--border-color`, `--alt-text-color`) so light/dark
  themes both work; content stays flat/muted with native link color.
  Deliberate divergence: LED disk cells with configured read/write
  fill colors (A2a data display), not native table rows. Live summary
  (total ↑/↓ MB/s + busiest disk, or "All disks quiet · last
  activity HH:MM") occupies the native subtitle position, so the
  folded header-only tile still reports activity at fixed height.
  Gear → `/Settings/IOLens#iol-settings`; expanded tile footer links
  Full page · Reads · Writes · By disk · Processes · SMB to section
  anchors (`iol-reads` etc.) on the full page, scroll-on-load after
  first render; `?disk=&dir=` deep links take precedence.
- Calmer tile (same feedback): idle collapse is bytes-based with
  hysteresis — enter idle at ≤0.1 MB/s total, exit above 0.25 MB/s —
  regardless of file-event rows (share browsing touches files at
  ~0 MB/s and previously kept the tile expanded and churning). Row
  ordering is deterministic (events desc, path asc tie-break) on tile,
  Heaviest reads/writes, and By-disk groups. Expanded file list
  reserves ~5 rows of height to reduce layout lurch without the
  waste of a full 10-row reserve.
- Tile init timing + banner (2026.12.22g, live bug in e/f): the
  `$mytiles` tbody is echoed by DashStats `customTiles()` when the
  dashboard columns render — after the Dashboard:0 page's own scripts
  have executed. Initialising immediately therefore found no
  `#iolens-tile` element, threw, and left the tile on "Loading…"
  forever (daemon/state were healthy). Tile init now defers to
  DOMContentLoaded (same pattern as UGREEN's tile), `initTile`/
  `initFull` no-op on a missing root, state polling has a 5s fetch
  timeout, and tile errors show the reason + "retrying…" instead of
  eternal Loading. Regression page:
  `preview/tile-deferred-test.html` reproduces the real script/markup
  order (scripts first, tbody later) with healthy and
  daemon_not_running modes. Separately, the dashboard page must NOT
  set `Title=`: the tabless layout renders a `<div class="title">`
  banner for any titled page, which appeared as a stray "I/O Lens"
  strip above the dashboard. Tagline is now "Why are my disks
  active?" (solid-state disks don't spin).
- Main summary toggle + shared refresh + collection interval
  (2026.12.22j, Jer): the Main tab summary section is optional
  (`main_summary`, default yes, Settings toggle). `IOLensMain.page`
  has no `Title=` header — the tabless layout renders a title banner
  for any titled page regardless of body, so the page emits the same
  banner markup itself only when enabled and outputs nothing at all
  when disabled. The View refresh slider (0/1/2/5/10/30s, 0=pause)
  now governs ALL views — full page, dashboard tile, Main summary —
  via one localStorage key; tile/Main watch it once a second so
  pause/resume reaches an already-open dashboard, and show
  "· paused" in their summary/total lines. View refresh is repaint
  only. Separately, a Daemon collection interval slider in Settings
  (1/2/5/10s, default 2) persists config `interval` (config.php
  accepts only those steps, 400 otherwise; read-back snaps to the
  nearest step) but does NOT auto-restart: when configured interval
  differs from the running snapshot `window_sec` (nearest-step
  compare, window is measured elapsed), an inline notice offers
  "Restart daemon now", including on page load with a pre-existing
  mismatch. Restart is `POST action=restart_daemon` on config.php:
  same dual-field CSRF, fixed absolute `/etc/rc.d/rc.io.lens
  restart`, no user input in the command; rc re-reads `interval`
  from cfg (digits-only, range-checked) so the new cadence applies.
  Notice clears when a snapshot window matches (polled directly, so
  it works while views are paused). Tile/Main top-files source
  column widened (190px, path truncates first) so SMB client labels
  show whole. Also fixed: parentheses in `default.cfg` `#` comments
  made PHP `parse_ini_file` fail wholesale, silently voiding every
  default; comments are now paren-free.
- Icon final + tile footer links (2026.12.22k, Jer): one monochrome
  mark everywhere — microscope lens over a NAND package (left, trace
  legs) and half-circle platter (right) crossed by the actuator arm,
  thick base at the pivot cylinder below/outside the platter tapering
  to a point about halfway across it (base narrowed ~50% from the
  first Alt draft at Jer's request). Hand-authored SVG
  (`io.lens.svg`, `currentColor`, inherits theme like native icons),
  inlined in the dashboard tile header (replacing fa-search), the
  Main summary banner (replacing fa-th), and the full-page toolbar.
  Dynamix `Icon=` slots (Settings tile, page banners) use
  `io.lens.png`, the same artwork rendered 256px; CA wrapper Icon
  URL points at that PNG on raw GitHub. (o: PNG artwork pure white
  like native plugin icons — Dynamix has no light-theme img
  filter/invert, and even the white theme keeps dark tile
  backgrounds, --dashboard-background-color #303030, so white is
  correct in both themes; the earlier mid-gray read as washed-out
  beside native icons.)
  Tile footer nav links enlarged per Jer: 11px -> 16px (old size
  ~8.25pt + 4pt) in two rows (Full page/Reads/Writes, then
  By disk/Processes/SMB) with padded tap targets; the
  events/s note stays small at left. Main summary shares the tile
  footer, so it matches.
- Tile footer links back to native size (2026.12.22l, Jer): 16px
  two-row footer chewed up too much tile height live. Native Dynamix
  dashboard link/body text is 1.3rem on a 62.5% root = 13px default
  (verified in default-base.css on Erebor), so footer links are now
  1.3rem (scales with the user's custom font size), single row,
  wrapping gracefully on a narrow tile; Main summary matches.
- Settings one-per-line + title-bar icon (2026.12.22m, Jer): full-page
  Settings reworked from one crammed flex row to one setting per line
  (label column left, control right, stacked under 640px): Color
  preset, Read color, Write color, Preview, Show summary on Main tab,
  Main tab READS/WRITES links (moved out of the toolbar into
  Settings), Daemon collection interval (+ restart notice below).
  Save logic/tooltips unchanged. Title-bar icon fix: Dynamix
  `tab_title()` resolves a `.png` Icon= under `<plugin>/icons/`, not
  the plugin root — ours was at the root, so the full-page banner
  fell back to the fa-th grid glyph. Added `icons/io.lens.png` (same
  artwork; root copy kept for Settings tile/CA URL) and removed the
  inline SVG mark from the full-page toolbar next to Pause — the
  mark now lives in the title bar, tile header, and Main banner.
- Rename/move capture: probed live on Erebor 2026-12-22 (scratch
  dirs on cache + appdata share only, cleaned up; disk1 mark-only,
  untouched). Findings: (1) FAN_REPORT_DFID_NAME and
  FAN_REPORT_DFID_NAME_TARGET groups take FAN_MARK_FILESYSTEM marks
  on btrfs cache and XFS disk1; shfs /mnt/user refuses both
  filesystem (ENODEV) and mount (EINVAL) fid marks — zero fsid, as
  predicted. (2) Disk layer still sees share-layer operations:
  rename via /mnt/user/appdata delivered on the cache group with
  pid=shfs, full old/new names — attribution is "shfs (share)"
  unless correlated with the fd group's accessor events. (3)
  FAN_RENAME delivers ONE event with OLD_DFID_NAME + NEW_DFID_NAME
  + target FID records (same-dir and cross-dir); MOVED_FROM/TO
  also fire, so subscribe RENAME|CREATE|DELETE only to avoid
  triple-reporting. No cookie exists in fanotify metadata;
  RENAME makes pairing unnecessary. (4) Parent path resolution via
  open_by_handle_at(O_PATH) on the mount fd + /proc/self/fd
  readlink works on btrfs; deleted parents give ESTALE or a
  " (deleted)" suffix, so resolve promptly and keep a fid->path
  cache seeded from resolved events. Design: second fanotify
  group per disk/cache mount (never shfs), metadata-events list
  in snapshot/UI (rename old->new, create, delete; disk + source),
  separate from heaviest reads/writes ranking.
- Rename/metadata capture built (2026.12.22n, rides with m): second
  FAN_REPORT_DFID_NAME_TARGET group per disk/cache mount (never
  shfs; refusing mounts skipped fail-silent, listed in diagnostics).
  Subscribe RENAME|CREATE|DELETE|ONDIR|EVENT_ON_CHILD only.
  Bounds-checked fid-record parsing (malformed-input unit tests),
  prompt parent resolution via open_by_handle_at(O_PATH)+readlink,
  bounded 512-entry fid->path cache, unresolved parents shown as
  …/name. Source: pid comm; shfs labelled "shfs (share)" honestly
  (no invented SMB client correlation). Retained recent list
  (50, newest first, across windows) with identical-repeat
  coalescing into Count and 500ms cross-mount dedupe; per-window
  counts in snapshot diagnostics. Snapshot additive fields:
  metadata / metadata_counts / metadata_mounts. Full page gets a
  Metadata events section (#iol-metadata) after By disk; tile
  unchanged (footer already carries six native-size links; a
  seventh would wrap/churn the tile Jer asked to keep calm).
  Dump mode prints the same list. Pause/refresh govern it like
  every other full-page table.
- Daemon-down UX + white icon (2026.12.22o, Jer): tile/Main error
  state collapses like idle — one line "⚠️ Daemon not running —
  retrying… · Settings" (timeout/network worded distinctly), no
  empty LED/file box; subtitle matches; auto-recovers next good
  snapshot. Full page shows a warning banner "⚠️ I/O Lens daemon
  is stopped" with Start daemon button, cleared on next snapshot;
  Settings gains a Daemon status row (Running/Stopped + Start/
  Restart; Stop added 2026.12.23p behind a warning dialog —
  monitoring ceases until started again — with Cancel as the
  default focused choice, Esc/backdrop cancel; rc stop also
  removes the RAM state.json so tile/banner show the stopped
  state instead of rendering the stale snapshot as running).
  Backend `action=start_daemon` joins restart_daemon:
  same dual CSRF, whitelist map to fixed rc verb, no user input
  in command. Transient 2026-12-22 18:14 timeout investigated
  read-only: daemon up since install, log clean, state.json
  advancing every 2s, load ~0 — cause unproven, evidence points
  at browser/webGui request path, not the daemon.
- Main links never appeared (fixed 2026.12.22p, Jer report):
  three stacked causes, all verified against Dynamix 7.2.9
  sources on Erebor. (1) Header selector
  `tr:first-child td` matches only the FIRST cell of a row
  (:first-child binds to the td), and Dynamix headers are
  thead <td> cells ("Reads"/"Writes", CSS-uppercased), so the
  READS/WRITES columns were never found. (2) Device names
  render spaced ("Disk 1" via my_disk), the disk regex wanted
  "disk1". (3) Row bodies are replaced wholesale by the nchan
  device_list feed, so a bounded retry loop would lose links
  on refresh. Fix: thead-row header scan with colspan-aware
  column mapping, spaced-name normalization
  (Parity/Disk N/Cache/Flash -> parity/diskN/cache/flash,
  total/unassigned rows skipped), MutationObserver
  re-annotation (idempotent), inline link styling (io-lens.css
  is not loaded on Main). Buttons page emission itself was
  verified working with main_links="yes" via PHP CLI render.
  Regression fixture: preview/main-links-test.html.
  (4) 2026.12.23z, Jer still saw no links live with
  main_links="yes" (config, Buttons discovery, and PHP emission
  all verified read-only on Erebor): the first cell's
  textContent concatenates the status orb help span with the
  device name, no separator ("...spin down deviceDisk 1"), so
  the \b-anchored name regex never matched; the fixture had
  omitted the help span. Disk identity now comes from the
  device link href (/Main/Device?name=disk1,
  /Main/Flash?name=flash; named pools only inside pool_device
  tbodys), with an end-anchored text fallback, rAF annotation
  after each nchan swap, and the fixture carries faithful
  device_info() markup.

- Expanded disk graph (2026.12.22r, Jer picked layout B over A
  beneath): full-page Disks cards fill two columns left
  row-major in disk order (2026.12.23e; originally column-major,
  which read oddly as Parity/Disk4 across the top), large
  graph right always visible, narrow screens stack graph below
  cards. Click/Enter/Space on a card selects it (accent outline);
  default is busiest disk at first snapshot, then sticky across
  polls; ?disk= deep link selects that disk. Chart: time X axis
  from actual ring span (-60m..now at full ring), Y IOPS default
  with MB/s toggle persisted in localStorage, read/write series
  in Settings colors, gridlines + axis labels, legend, avg/peak
  stats, hover crosshair tooltip (clock + read/write values).
  Daemon history ring now carries per-point read/write IOPS
  (additive `iops` map beside MB/s `disks`; old UI ignores it,
  new UI notes "predates IOPS history" against an old daemon).
- Tile top-files uniform rows (2026.12.22r, Jer): the big
  standout #1 row was not ours — Dynamix
  `table.dashboard tr:first-child > td` (1.6rem bold, 1rem
  vertical padding, verified default-base.css on Erebor) leaks
  into the nested top-files table, and tr:last-child adds 20px
  bottom padding. Scoped override: all rows 12px/1.35, uniform
  padding, #1 bold only (iol-tile-top), sorted ev/s desc. Main
  summary shares initTile, fixed with it. Preview harness now
  reproduces the Dynamix leak rule as a regression fixture.
- Mover naming + graph hover file legend (2026.12.22t, Jer):
  Mover copies were invisible in file rows — /usr/libexec/unraid/
  move asks shfs over a socket, shfs server-side copies in-kernel,
  ~a dozen fanotify events/window vs 750-990 SMB. Probe live
  2026-12-22: shfs holds named fds — read fd on source mount
  (/mnt/cache/<share>/<path>, flags 0100000) + write fd on dest
  mount with .partial suffix (/mnt/disk5/<share>/<path>.partial,
  0100001), same share-relative path, stable across samples.
  Daemon samples shfs fd readlinks + fdinfo access mode once per
  window only while Mover runs (comm move + cmdline unraid/move),
  pairs .partial dest with same-rel source on another mount
  (unpaired .partial still names the file), bounded scan/list,
  readlink only — never opens/stats/lists the files. Snapshot
  additive `mover` {active, files[{rel,share,from,to,rate_mbs}],
  gap_mbs, rate_mbs}; rate is shfs process block-write, labelled
  process-level, never per-file invented. Fallback gap label:
  active but unnamed + block write >1 MB/s -> "Mover (shfs
  server-side copy) ~X MB/s — file unnamed". UI: full-page banner,
  Heaviest writes + By disk row (events —), tile/Main top-4 row
  (~MB/s instead of ev/s, deduped vs fanotify rows). Live scratch
  daemon validated naming against the running Mover.
  Graph legend: history points carry bounded top files per disk
  (top 2 read + top 2 write joined rows + named Mover copies;
  rel/source/dir/evs, Mover rate; paths capped 200 runes in
  history only; typical active point ~0.8 KB, ~1.4 MB over the
  1800-point ring). Hover crosshair updates a right-side legend
  panel beside the chart (260px; below chart under 900px) listing
  that disk's files at the hovered point with R/W badge, source,
  ev/s; defaults to latest point, hover preserved across polls
  by time, mouseleave returns to latest, pause holds as before.
- Accumulated data, purge, mover stale, update lock, icon
  cache-bust (2026.12.22u, Jer): graph-legend root cause verified
  from live history — a finished Mover copy's destination disk
  kept reading+writing at tens of MB/s for ~a minute after the
  rename completed and the next copy was already named on another
  disk; that tail is writeback / parity read-modify-write flush
  with no current file, not a mapping bug. Fix: history Mover
  entries also land on parity disks present in the snapshot
  (write, source "Mover parity"), and an empty-but-active legend
  point explains the unattributed tail with read/write rates
  (quiet empty points stay plain). Since 2026.12.23y disks with
  no attributed file at the shown point get no legend section
  at all (empty boxes pushed the graph boundaries around);
  active-but-unattributed disks collapse into one compact
  combined note, and an all-empty point shows just that note
  or a plain empty line. Settings gains an Accumulated
  data row: state.json bytes (previous snapshot size, lags one
  interval), history points/span/approx bytes (marshaled ring
  length), metadata retained count, fid cache count — additive
  snapshot `data` stats from the serve loop. Exact paths are
  click-to-copy (state/log/pidfile RAM; at that build config on
  flash was the only persistent file and history/metadata were
  daemon RAM + state.json. Superseded by opt-in retained history
  and flash estimate below. Pause is
  the browser exception: the frozen snapshot lives in
  localStorage until Resume). Purge button + confirm
  dialog POSTs `action=purge_data` (dual CSRF, fail-closed);
  config.php verifies pidfile pid numeric + argv[0] exactly the
  daemon binary, then SIGUSR1; the daemon main loop clears all
  accumulated data (RAM history ring, live metadata, fid caches,
  extended-history segments/batch, and aggregate estimate)
  without restarting, and the UI zeroes readout/graph
  immediately. The separate PURGE EXTENDED HISTORY control and
  disable-and-clear choice POST `action=purge_extended_history`,
  which sends SIGUSR2 after the same identity/update-lock checks
  and deletes only extended-history segments, its RAM batch, and
  queued retained metadata deltas; RAM history, live metadata,
  fid caches, and the estimate remain. Mover banner is its own strip with
  a MOVER heading label; stale snapshot / unreachable daemon
  retains the last-seen text marked stale with last-seen time,
  never presented as live. Update lock: .plg pre-install block creates
  `/var/local/emhttp/plugins/io.lens/update.lock` with a token
  watchdog (cleared after 10 minutes if install never reaches
  post-install) but does not stop the daemon before the
  package download, so a failed download leaves the old
  daemon running; post-install restarts it and removes the
  lock (trap on exit); remove aborts if stop/removepkg fails. config.php
  refuses start/stop/restart/purge with 409 `update_in_progress`
  while the lock is fresh (<10 min; stale locks expire), GET
  reports `update_in_progress`, UI disables Start/Stop/Restart/Purge
  and shows "Update in progress" (re-checked every 10s). The rc
  script ignores the lock, so the installer's own start is never
  blocked — config.php is the gate. Icon cache-bust: artwork is
  verified pure white; the title-bar grid fallback was a stale
  cached name, so the PNG is renamed `io.lens.png` ->
  `io-lens-icon.png` at plugin root (Settings tile/CA URL) and
  `icons/` (Dynamix Icon= resolution), `Icon=` updated on all
  three pages, CA wrapper Icon URL updated to match.

- Banner icon root cause (2026.12.22v): Dynamix `tab_title()`
  reads the page `Tag=` header, NOT `Icon=` (Icon is the
  Settings panel tile). With no Tag it derives
  `icons/<title-lowercase-no-spaces>.png` — for "I/O Lens"
  that is `icons/i/olens.png`, which cannot exist, so the
  banner always fell back to fa-th grid. Fix: `Tag=
  "io-lens-icon.png"` on all pages; verified by running
  Dynamix's own tab_title() under PHP CLI on Erebor (emits
  the icon img; without Tag emits fa-th). Version display:
  build script stamps `version.txt` into the package from
  the build VERSION (single source, no manual drift);
  pages embed it in IOLENS_CONFIG; full page puts `v<version>`
  right-justified in the banner strip's empty span.right
  (toolbar fallback), tile/Main footer shows it small.

- Accumulated-data per-file sections (2026.12.22w, Jer): the
  cluttered one-line summary is gone. Settings shows State /
  Config / Log / Pidfile sections, each with its own size and
  relevant detail (state: history points/span/bytes, metadata
  retained, fid cache; config: flash/persistent note; pidfile:
  identity-verified pid). Config/log sizes + pid come from
  config.php GET `data_files` (fixed paths, stat only, null when
  absent; refreshed with the 10s lock re-check). Path buttons
  opt out of Dynamix button uppercase (`text-transform: none`)
  so paths render true-case monospace.

- Settings file viewer (2026.12.22x, Jer): Settings section is
  two columns on wide screens — setting rows left, a sticky file
  viewer right in the previously empty space; narrow screens
  stack the viewer below. Tabs State/Config/Log/Pidfile over a
  scrollable true-case monospace `pre`, size/mtime header,
  Refresh + Copy buttons, Wrap toggle, opt-in Auto-refresh
  (5s, only while the document is visible); manual refresh and
  tab switch re-read. Wrap/Auto-refresh are remembered user
  preferences (2026.12.22z, Jer): server-side config keys
  `viewer_wrap`/`viewer_autorefresh` (yes/no, default no/no,
  whitelisted + normalized in config.php, in default.cfg) on
  flash, so they survive sessions, reboots and updates;
  toggling saves immediately, failure reverts with a toast.
  Viewer open/closed and last file are likewise remembered
  (2026.12.23, Jer): `viewer_open` (yes/no, default yes)
  and `viewer_file` (state/config/log/pidfile enum, default
  state); a ‹ button left of the title closes it entirely
  (no reopen bar, 2026.12.23n: the viewer exists only while a
  file is being viewed), clicking an Accumulated-data file
  opens it and a tab switches; both save.
  (View refresh rate and disk-graph metric remain
  localStorage-only for now.) Table sorts are likewise
  remembered (2026.12.23o, Jer): every full-page table header
  is a sort button (click sorts, click again inverts, arrow
  + aria-sort show direction, keyboard accessible); default
  sort is the Time column newest-first. Default column order
  runs general to specific: Correlation, Time, disk/share/
  source/process identity, file detail, counts/rates, Last
  Seen. Chosen column+direction per table persist in flash
  config `table_sorts` (semicolon entries
  table=column:asc|desc, table/column/dir whitelist-validated
  in config.php), saved on header click, restored on load;
  copy-table follows the displayed order. Column order and
  widths are likewise remembered: drag a header to reorder
  (6px threshold, so a plain click still sorts and the click
  after a drag is suppressed), drag its right-edge handle to
  resize, Alt+Left/Right moves the focused column, and
  Alt+Shift+Left/Right resizes it. Layout persists in flash
  `table_columns` (`table=col@widthPx,...`, strict table/
  column whitelist, widths 48..1600px; By-disk tables share
  one layout, Extended History subtypes keep separate
  layouts, popouts share the full-page layout). Dynamic
  columns slot in at their default neighbour position, and
  RESET COLUMNS in each table footer restores defaults. Metadata renames split into
  separate File (old name) / File (new name) columns
  (2026.12.23q, Jer) so each sorts/copies independently; the
  old-name column is omitted when no rename is retained and
  blank on create/delete rows. A saved meta=file sort
  migrates to file_new in both UI and config.php.
  Clicking an Accumulated-data
  file section or its path opens that tab (⧉ beside the
  path copies it).
  state.json pretty-prints when whole and parseable, raw
  otherwise. Backend: `config.php` POST `action=get_file` with
  `file` an enum mapped to the four fixed paths (no path input,
  no traversal), same dual-CSRF fail-closed check, read capped
  at 2 MiB (full state ring ~1.4 MB fits whole; log returns its
  tail, others their head) with `truncated`/`shown_bytes`/
  `offset` in the JSON and a truncation notice in the UI;
  absent file is a clean `exists:false`, not an error. The
  update lock does not gate reads. Contents are what the UI
  already displays (state.json carries the same filenames and
  client addresses as the tables), served same-origin to the
  authenticated webGui session; rendering is `textContent`
  only, so a hostile filename cannot inject markup (harness
  regression: `<img onerror>` / `<script>` filename strings
  stay inert text).

- Asset cache-busting + banner version legibility
  (2026.12.22y): after the x update Jer still saw no version
  in the banner — the browser was running the previous
  build's cached io-lens.js, because pages loaded
  io-lens.js/css with no cache-buster. All three pages that
  load external assets (full, dashboard, Main; Buttons is
  inline-only) append a cache-buster to both URLs. It was
  `?v=<version.txt>` until 2026-12-28, when same-version
  feature builds (identical version, normalized package
  mtimes) left iOS Safari running a previous build's JS
  with no touch-pivot chips or SELECT RANGE. The build now
  stamps `asset-version.txt` with a per-build unique stamp
  (UTC build time + PID/random + JS/CSS content hashes)
  and pages use `?v=<version>-<stamp>`, falling back to a
  runtime sha256 content hash per asset, then version. Banner version bumped
  from 12px/65% opacity (easy to miss at the far right) to
  13px/90%/600 weight; tile/Main footer version stays small.

- 2026.12.22aa: Diagnostics own section (grouped copyable rows/chips, anchor iol-diagnostics, tile footer link); horizontal-overflow guards (table scroll wrappers, shrinkable flex/grid children, anywhere wrapping) after a tiny bottom scrollbar on the full page.

- Shared frozen pause + graph multi-select (2026.12.23t, Jer):
  pausing captures the on-screen snapshot to localStorage
  (`iolens.frozenSnapshot`, bounded — history trims, then drops
  history file lists, then history, if quota refuses) and every
  view renders that same frozen data, including after
  navigation; previously each view fetched one fresh window on
  open and held it, so returning to Settings while paused
  showed empty Heaviest/By-disk tables. Resume clears the
  frozen snapshot and fetches latest; paused status carries
  the pause timestamp. Disk graph: ctrl/cmd+click toggles
  cards, shift+click ranges from the anchor, ctrl+shift adds a
  range, plain click single; selection persists in
  localStorage. Per-disk read/write lines use attenuated
  (gray-mixed, lower-opacity) variants of the theme colors,
  named in the legend; hover files span selected disks; stats
  avg/peak are of the combined simultaneous series.

- Graph colors + types (2026.12.23u, Jer): gray-mixed
  attenuation was too hard to tell apart, so each further
  selected disk hue-rotates both base colors by a complementary
  offset (180/90/270/45... degrees, saturation/lightness
  preserved; first disk keeps the exact user colors).
  Colorblind-safe keeps blue/orange families with small hue
  nudges + lightness steps; near-gray bases step lightness.
  Legend/lines/hover dots share the variant function. Graph
  type selector beside IOPS/MB/s: Lines (jagged), Lines
  (smoothed, monotone cubic, never below zero), Stacked bars
  (read/write stacks side by side, binned to 140 groups),
  Stacked area (per-direction stacks). Persisted to flash
  config `graph_type`, whitelist-validated in config.php.

- Legend grouped by disk (2026.12.23v, Jer): the graph file
  legend has one heading per selected disk in selection order
  (read/write dots in the heading), each file row carries a
  dot and R/W badge in the exact per-disk variant color of its
  graph line, and selected cards' sparklines/rates/util bars
  use the same variants so dots match sparklines too. Top
  read/write keys are grouped per disk in pills. Disks with no
  attributed file keep their group with a per-disk
  empty/writeback note (per-disk MB/s carried in history
  points as perMB).

- Stable graph geometry (2026.12.23v, Jer video): stacked-bar
  bins were pts.length/140 slices, so each appended point
  shifted every bin boundary and all historical bars changed
  height per poll; Y rescale compounded it. Bins are now
  epoch-anchored, fixed width = 13 sample intervals (1800-pt
  ring / ~140 bins), mean per disk/dir; only the current
  partial bin changes on append. Time span quantized to nice
  steps, right edge quantized to the bin boundary; Y ceiling
  monotonic per metric+selection within a session, stepping
  up only when a peak exceeds it. Lines/smoothed/area share the
  stable axis/ceiling.

- Planned: opt-in extended history retention (2026-12-23, Jer).
  *(Implemented on `feature/extended-history` and live-tested
  iteratively on Erebor; unmerged/unreleased — see banner and
  the implemented summary at the end. Planning details below
  that conflict with the later per-day-cap / Pressure Point /
  contextual-filename decisions are superseded by those.)*
  Default remains 60 minutes in RAM only. Extended retention is
  available only when Unraid reports a cache pool; the plugin
  writes to that pool as Unraid virtualizes it (one device, a
  mirrored pair, or a larger pool are the same target from the
  plugin's point of view). No cache pool means the option is
  disabled with an explanation. There is no flash fallback
  (small, slow, wear-sensitive boot device; settings only) and
  no array fallback (retention must not wake array disks).
  Configurable depth up to 24 hours, bounded by both time and a
  hard size cap, whichever is reached first, because active
  systems generate more attribution data than quiet ones.
  Cap is percentage-based with guardrails (Jer, 2026-12-23):
  choices 0.005% / 0.01% / 0.025% / 0.05% of total pool
  size, default 0.01%, with the resulting MB shown beside
  each choice. Effective cap is clamped to 50 MB minimum
  (below that retention is not useful) and 500 MB maximum
  for the 24-hour feature. On a 1 TB pool the choices are
  roughly 50 / 100 / 250 / 500 MB. No published average
  Unraid cache-pool size was found; guidance is anecdotal
  and usage-dependent, commonly 250 GB-1 TB for home
  systems. Percentage of total is not enough on a busy
  cache day: retention always yields to real work. Before
  writing a new segment, check free space; effective cap is
  also limited to free space above a reserve of the greater
  of 5% of the pool or 10 GB. If free space falls below the
  reserve, prune oldest retained segments first and pause
  retained writes until free space recovers above the
  reserve with hysteresis, rather than competing with file
  transfers, appdata, or VMs. Do not preallocate the cap.
  Initial sizing from Erebor: a typical active history point is
  about 0.8 KB; at the 2-second collection interval, 24 hours
  is 43,200 points, or roughly 35 MB before metadata/SMB event
  records and filesystem overhead. Quiet periods should cost
  materially less; busy systems are protected by the size cap
  and by dropping oldest segments first. Storage format should
  be append-only circular segments so a crash loses at most the
  current segment, with bounded write/fsync frequency. The
  daemon must exclude its own history writes from attribution
  so retention does not create a feedback loop on the cache.
  Privacy fidelity was originally planned as a simple filenames
  on/off choice for the retained history; that binary model is
  superseded by the contextual filename policy recorded with the
  wizard design below (Aggregates everywhere / Full detail live,
  aggregates in extended history / Full detail everywhere, driven
  by `capture_filenames` for live history and
  `retained_filenames` for extended history). No obfuscation mode
  in the first version. Retained tables
  need pagination before this ships, especially metadata and
  SMB events, which can be noisy during client housekeeping.
  Cache-pressure policy is two sliders, not a checkbox
  (Jer, 2026-12-23): guaranteed minimum history and
  opportunistic maximum history, both percentage-of-pool
  with resulting MB shown, minimum never above maximum.
  Normal retention grows toward the maximum, bounded by the
  24-hour depth. Under cache pressure, prune oldest retained
  segments down toward, but not below, the guaranteed
  minimum, and pause growth above that floor until pressure
  clears. Minimum equal to maximum means no yielding: the
  buffer is defended at that size. Minimum below maximum is
  the yieldable buffer. Minimum zero yields all retained
  history under pressure. Suggested defaults on a 1 TB pool:
  minimum 0.005% (about 50 MB), maximum 0.01% (about
  100 MB). Preservation still does not preallocate future
  growth; if the pool fills anyway, new retained writes
  pause/fail closed rather than deleting below the floor,
  and the UI warns that a defended floor can contribute to
  cache-full behavior.
  Slider coupling: minimum can never exceed maximum.
  Dragging minimum past maximum pulls maximum up with it;
  dragging maximum below minimum pulls minimum down with
  it. The whole retained-history section has its own on/off
  toggle, default off, and the toggle can be enabled only
  when a cache pool exists. Without a cache pool the section
  remains visible but disabled, sliders still expressed as
  percentages of cache-pool size, with a note that extended
  history requires a cache pool. With a pool, each percentage
  also shows the resulting size in parentheses, formatted as
  MB or GB as appropriate for that pool.
  Slider UX: stack vertically, guaranteed minimum on top
  and opportunistic maximum below, exact same width, units,
  stops, and gradations, so alignment and coupled movement
  are visually obvious while dragging either thumb.
  Optional later niceness, not retention v1: at the low-water
  mark, offer a separate opt-in to request Mover instead of
  only eating retained history. Verified on Erebor's Unraid
  7.2.9 mover script (read-only): `mover start|stop|status`
  exist; start refuses a second instance via pidfile; stop
  TERM-kills the mover process tree and removes the pidfile.
  Forum reports say the current file finishes first, but the
  script itself does not prove that for every helper state,
  so do not promise a clean 10-second flush. Starting Mover
  also follows every share's configured direction, including
  cache-prefer shares that can move array-to-cache, wakes
  array disks, competes with transfers, and can conflict
  with Mover Tuning or the user's schedule. If ever built:
  default off, only stop a Mover run I/O Lens itself started,
  never one already running, target-free-space stop with
  cooldown, inhibit during parity check/rebuild, and log the
  decision. Mover Tuning already provides threshold/watchdog
  behavior for users who want that policy today.
  Purge accumulated data clears RAM and extended history
  together; Purge extended history clears only extended-history
  segments/buffer. The Accumulated-data readout shows extended
  size, span, cap, and pool location.

- Planned: pagination for every full-page data table
  (2026-12-23, Jer). No table may grow unboundedly in the
  page: Heaviest reads, Heaviest writes, each By-disk table,
  Metadata events, Processes, and SMB open files all page.
  Sort the complete dataset first, then slice the current
  page; changing sort column or inverting direction resets
  that table to page 1. Live polls keep the selected page,
  clamp it if the dataset shrinks, and re-sort fresh rows
  into place. Controls show rows-per-page, row range, total,
  previous/next, and page x of y, keyboard accessible with
  aria labels. Page size choices and persistence and whether
  By-disk tables share one page size are open UX decisions.
  Copy/export (Jer, 2026-12-23): each table gets Copy view
  for the current page and Export table for all rows in the
  current sort order. A separate Export snapshot downloads a
  zip with one CSV or TSV file per table, plus a manifest
  carrying timestamp, plugin version, sort/page state, and
  measured-versus-attributed provenance. Generate the zip in
  the browser so export writes nothing on the server; escape
  CSV/TSV correctly, guard spreadsheet formula injection,
  and warn that full-detail exports can contain filenames, share
  names, usernames, and client IPs. Aggregate-policy exports
  redact file paths/names only and keep share/client/user/
  source/PID identity; see the contextual filename policy
  below. Export snapshot opens a dialog
  offering .zip or .tar.gz and an optional password checkbox
  with password entry. Password is used only in the browser,
  never sent to or stored on the server. ZIP encryption must
  use a modern AES mode rather than legacy ZipCrypto, with
  filename metadata visibility disclosed. tar.gz has no
  native password encryption, so password protection is
  ZIP-only and tar.gz is plain (Jer, 2026-12-23); modern
  Linux tools handle AES ZIP fine. No in-browser-memory
  encryption layer: Unraid web access is often plain HTTP,
  so credential/session exposure dominates that threat and
  export password protection is the meaningful boundary. Retained
  history pagination must be server-side/cursor-based so a
  24-hour audit is never loaded into the browser at once.

  Default slider positions are honest percentages, minimum
  0.005% and maximum 0.01%, so larger pools get proportionally
  more history rather than back-calculating percentages from
  a fixed 100 MB target (Jer, 2026-12-23). Resulting MB/GB is
  shown beside each percentage.
  Retention estimate: track would-be retained bytes per
  rolling 24-hour period for seven days, regardless of the
  retained-history toggle, as tiny aggregate statistics with
  no filenames. Persisted on flash at
  /boot/config/plugins/io.lens/estimate.json (second
  persistent file; hourly buckets + observed window seconds
  per bucket + first/last seen, bounded
  and validated on load, atomic write at most hourly and on
  clean shutdown, loaded at startup enabled or not, pool or
  not). Legacy pool estimate.json merges by choosing the
  newer copy (ties: larger total), never summing buckets, so
  the same observations cannot double-count. Purge deletes
  flash and pool copies. The denominator is actual summed
  tick-window time, never a floored wall-clock span, so the
  average does not drift through the first hour. Estimated
  days are suppressed until a full 24 hours of usage has been
  observed (a partial day extrapolates badly); slider and
  wizard labels instead say the estimate is available once
  more usage has been observed, with the observed
  duration shown in seconds/minutes/hours/days as appropriate.
  After 24 hours each slider label shows roughly how many days
  of retention that size represents based on the observed
  window, with duration and average bytes/day visible.
  Estimates update as
  the rolling average changes and must be labelled estimates,
  not guarantees. Depth is a stepped slider: 1, 2, 4, 8,
  12, and 24 hours, then 3 and 7 days (Jer, 2026-12-23).
  With the feature off, the default remains 60 minutes in
  RAM only; enabling it defaults to 24 hours.
  Accumulated-data/file-viewer callout: show the retained
  history pool and exact directory path, total size, segment
  count, retained span, guaranteed/opportunistic caps, and
  pressure state beside the existing RAM/flash/log files.
  Clicking it opens a bounded segment listing/manifest in
  the viewer rather than dumping raw segment contents.
  Purge extended history button in that callout, one click
  plus confirmation naming size and segment count. Extended
  history survives restart unlike the RAM ring. Confirmation
  states that only extended-history segments and buffered
  records are deleted; RAM history, live metadata, fid caches,
  rolling estimate statistics, and settings remain. Purge
  accumulated data is the broader control that clears all of
  those accumulated stores.
  Mover exclusion: retained history lives directly on the
  pool under a top-level hidden directory, for example
  `/mnt/cache/.io-lens/history/`, never inside a user share.
  Erebor's Unraid 7.2.9 mover script only moves configured
  share directories and explicitly does not move hidden
  top-level pool directories or top-level pool files, so
  Mover cannot carry retained history onto array disks.
  Verify the chosen name does not collide with a share.
  Retained-history usage meter in the management callout,
  using the same disk-card iconography/colors as the
  dashboard: actual retained bytes filled against configured
  maximum, guaranteed-minimum marker on the same bar, and
  labels for actual/minimum/maximum, retained span, and
  pressure state, so low/high watermarks are visible at a
  glance.

  Flush flow (Jer, 2026-12-23): RAM aggregation window ->
  bounded RAM batch -> append-only JSONL segment on cache
  pool. Flush every 15 seconds or 256 KiB, whichever first.
  fsync every 60 seconds and on segment rotation, purge, and
  clean daemon stop. Crash/power-loss bound is roughly the
  last minute of retained samples. Document this flow in
  release notes when the feature merges.

  Per-day caps (Jer, 2026-12-23): guaranteed/opportunistic
  sliders are percent of pool per day of depth, stops 0,
  0.0025, 0.005, 0.01, 0.025, 0.05, 0.1%/day, defaults
  0.005/0.01%/day. Total cap = pct/day * depth days
  (depth hours/24). No byte ceiling; max total floored at
  50 MiB. Legacy whole-set 0.25/0.5 values migrate to
  0.1%/day.
  Pressure Point (Jer, 2026-12-23): user slider, percent of
  pool total free space, stops 0, 0.5, 1, 2, 5, 10%, default
  2%. Reserve bytes = pressure percent * pool total, no GiB
  floor; 0 disables pressure yielding (caps still apply).
  Help text: "When free space on the cache pool is less than this, I/O Lens will pause increases and instead begin culling its oldest entries to make room for new ones. This reduces the chance that I/O Lens data storage will compete with other cache pool requests for remaining space."
  This supersedes the earlier greater-of-5%-or-10-GiB reserve.
  This supersedes earlier whole-set percentage/500 MB text.

  Retained process/SMB lists and pool picker (2026-12-23):
  live snapshot Processes/SMB rows remain capped at 200;
  retained records carry the full lists bounded at 5,000 each
  per tick, excess counted as processes_truncated /
  smb_truncated in the record. Aggregate retained records
  (`retained_filenames=no`, which includes every
  `capture_filenames=no` configuration) are built from the full
  retained lists before scrubbing, so counts stay complete even
  though names do not survive. Pool selection is
  retained_pool=auto (default, prefer cache) or a logical
  pool name ([A-Za-z0-9_-]{1,64}, matching logical name or
  mount path base); a missing selected pool is unavailable
  with no silent fallback. Snapshot retained stats expose
  selected_pool and pools[] (logical/path/total/free/selected)
  for the Settings picker.

  Missing-pool warning and setup wizard (Jer, 2026-12-23):
  if the selected pool disappears or extended history is
  enabled but unavailable, Settings and Retained explorer
  show a visible warning naming the selected pool, explaining
  historical capture is disabled with no silent fallback, and
  call out "Select a new pool to resume capturing historical
  data" when prior capture existed (enabled or retained
  bytes/segments present), or "begin" only for first-time
  setup. Buttons focus the pool picker or open a guided
  "Set up extended history" wizard: pool, depth, filename-detail
  policy, guaranteed/opportunistic per-day caps, Pressure
  Point, summary (step 6 of 7) with total cap/estimate, then
  apply/restart/verify (step 7 of 7).
  Contextual filename policy (feature branch, unreleased;
  supersedes the earlier binary retained-filenames model):
  filename detail is a three-state choice, not two independent
  toggles. `capture_filenames` governs live history and
  `retained_filenames` governs extended history, giving exactly
  Aggregates everywhere (capture off, retain off), Full detail
  live with aggregates in extended history (capture on, retain
  off), and Full detail everywhere (capture on, retain on).
  Capture off with retain on is invalid: extended history cannot
  retain detail live capture never collects, so that combination
  is normalized to retain off rather than silently turning live
  capture on. Migration: a config with no `capture_filenames`
  key defaults capture to yes and preserves the existing
  `retained_filenames` value, so an upgrade changes neither live
  nor extended behavior. Settings shows Capture filenames in
  live history as the primary control, always available — with
  no pool and with extended history off, the live choice still
  works on its own. Retain filenames lives in the Extended
  history settings, grouped under Keep extended history, and is
  enabled only when extended history is enabled with a pool
  available; when live capture is off it is disabled with an
  explanation saying so. Asking to retain filenames while
  capture is off (choosing Full detail everywhere in the wizard)
  confirms first that live capture will also turn on; it never
  creates the invalid combination silently.
  Daemon boundary: with `capture_filenames=no` the daemon
  scrubs at the aggregation boundary. Paths from fanotify event
  fds, metadata parent resolution, `smbstatus`, and Mover fd
  pairing exist only transiently while an event is classified
  by disk/share/source; file path, filename, and directory
  detail is removed before anything reaches RAM history/state,
  the live metadata list, SMB/process views, Mover naming,
  overflow groups (disk/process/PID, directory redacted), the
  retained batch/segments, or copy/export made from any of
  those. Share/client/user/source/access/PID identity and
  disk/process/source aggregates remain. Presentation keeps
  the existing table/tile/graph shapes and Heaviest
  Reads/Writes headings: file fields show `[REDACTED]`,
  indistinguishable redacted rows collapse by
  disk+direction+share+source (SMB by
  client/user/share/PID/access, metadata by
  disk/type/source/PID) with counts summed, and
  tooltips read "To see file names, enable Capture filenames in
  Settings" live or point to Retain filenames for extended
  aggregate rows. Capture sits above Show summary on Main tab
  and Main READS/WRITES links. With capture on and retain
  off, the same scrub applies only at the retained-history
  boundary, so live views keep full detail and extended records
  are aggregates. With both on, both keep full detail subject
  to the existing caps and truncation counters.
  Wizard Step 3 shows three cards, one per state, with synthetic
  record excerpts from the same window (aggregates everywhere;
  full live excerpt beside an aggregate extended excerpt; full
  detail everywhere) so the privacy tradeoff is concrete. Each
  card is clickable and keyboard selectable, staying in sync
  with its radio button and highlight; dragging to select
  excerpt text does not change the choice. Any Step 3 choice
  that reduces detail relative to the current state — Full
  detail everywhere to either lower state, or Full detail live
  to Aggregates everywhere — inserts Step 3.b, which states
  what will be aggregated or scrubbed before anything is
  applied. When existing extended records carry stored detail,
  Step 3.b offers DOWNLOAD EXISTING HISTORY, CONTINUE WITHOUT
  DOWNLOAD, and Back; download opens the usual export dialog
  (.zip / .tar.gz, optional ZIP AES-256 password, browser
  compression) over the exact raw segments plus manifest,
  fetched from config.php and repackaged in the browser with no
  row/page bounds, and closing the dialog returns to Step 3.b.
  After a successful download, Step 3.b notes that existing
  history was downloaded and the forward button reads CONTINUE;
  cancelling or failing the export keeps CONTINUE WITHOUT
  DOWNLOAD. The direct Settings controls get the same modal,
  dialog, and label change. Reducing detail then aggregates
  existing extended history in place (file paths, filenames,
  and directories removed; timestamps, disks, shares, sources,
  process/PID identity, metadata counts, and SMB
  client/user/share/PID/access counts preserved) —
  including stored segments left behind while extended history
  is currently off, which remain reachable for aggregate or
  purge instead of being stranded with detail the new policy
  forbids. Turning Capture filenames off while Retain filenames
  is on runs that same download/aggregate path, then turns
  both off and scrubs filename detail from daemon RAM (history,
  live metadata, fid cache, retained batch) and from the
  browser Pause snapshot in localStorage, so no frozen
  full-detail copy survives the switch. Apply signals the
  daemon (SIGWINCH) to rewrite segments + RAM batch: all
  transformed temp segments are fsynced before any rename, so
  parse/write failure leaves originals untouched, removes
  temps, records aggregate_error, and blocks finalizing the
  switch with export/purge guidance. Renames are same-directory
  with directory fsync and preserved segment mtimes; a crash
  mid-rename leaves a mixed set that startup under an
  aggregate policy finishes idempotently before the first tick.
  Query/export enforce aggregates whenever the applicable
  policy says aggregate (capture off, or retain off for
  extended records), so a pending/failed transform cannot leak
  through the explorer. Increasing detail warns existing
  aggregates cannot recover filenames; only new records are
  full detail. Mixed datasets label every row aggregate
  true/false (aggregate_only record marker covers
  process/overflow rows), columns union across pages, and
  search/sort/export/graph handle both kinds. Applying the wizard saves all retained settings
  through the existing path, enables the toggle, advances to
  step 7, restarts the daemon through the existing
  restart_daemon backend, and polls state until retained
  history reports enabled/available with the chosen settings
  (30-second timeout). Success shows pool/depth/caps and
  Close only, with no Back button; failure shows the error
  with Back to the summary, Retry restart (or Retry apply if
  saving failed), and Close. Direct sliders remain.
  Each direct Extended history sub-setting (enable, setup
  wizard, pool, depth, guaranteed minimum, opportunistic
  maximum, Pressure Point, Retain filenames) and the primary
  Capture filenames in live history control have their own detailed
  plain-English title tooltip plus an aria-describedby help
  text; the settings row itself carries no shared title, so
  hovering a control explains that control. Extended history
  and Accumulated data labels are top-justified against their
  multi-line controls, while single-line settings stay centered.
  The Retain filenames checkbox is grouped directly under
  Keep extended history, enabled only when extended history is
  enabled with a pool available and live capture is on, and
  disabled with an explanation when capture is off (see the
  contextual filename policy above). Unchecking Keep while
  retained bytes, segments, or buffered records exist opens a modal with Keep
  history, Clear history, and Cancel (Cancel focused/default);
  Cancel reverts the checkbox and saves nothing, Keep saves
  disabled capture and preserves segments, Clear saves disabled
  capture then uses the extended-only purge backend
  (`action=purge_extended_history`, SIGUSR2). With no
  retained data, unchecking saves directly without a prompt.
  Accumulated data merges the segment manifest and usage
  meter into one Extended history block (manifest path/copy,
  meter, summary, PURGE EXTENDED HISTORY); the file-viewer
  tab and manifest heading also say Extended history. The
  collapsed Extended history settings header carries an
  ON/OFF badge from the enabled setting/state, and its
  collapse/expand aria-label refreshes immediately when the
  state changes. Purge accumulated data copy states that it
  clears RAM history/metadata/fid cache, Extended history
  segments, and the flash estimate, with settings remaining;
  PURGE EXTENDED HISTORY copy states the narrower scope.
  All three purge paths clear the explorer in the browser the
  moment the purge is signalled (rows, graph/series, status,
  cursors, meter), because the signal is asynchronous and the
  daemon deletes segments after config.php returns; auto-query
  stays gated until a snapshot confirms no segments remain, so
  neither a stale view nor a pre-purge snapshot poll resurrects
  purged history. Manual QUERY reads post-purge server truth.
  Wide Settings layout is a two-column grid: general settings
  (with View refresh directly after Daemon collection interval)
  and Accumulated data left, Extended history top-right, file
  viewer below it on the Accumulated-data grid row (tops
  aligned, viewer sticky). Narrow widths stack in DOM order:
  general, Extended history, Accumulated data, viewer. The
  Extended history ON/OFF badge uses the neutral theme/header
  foreground (white in dark mode, black in light mode), never
  the user's read/write colors. Extended history and
  Accumulated data headers are whole-header collapse toggles
  with chevrons and aria-expanded/controls, persisted as
  iol-settings-extended/iol-settings-data in section_states,
  default open; collapsing one only hides its body.

  Section placement (Jer, 2026-12-23): Extended history
  sits below Diagnostics and above Support. The
  always-available recent-data sections (Disks, Heaviest
  reads/writes, By disk, Metadata, Processes, SMB,
  Diagnostics) come first; the optional explorer, which can
  view historical versions of the others, sits just above
  Support, which stays last, set off as the page footer by a
  subtle theme-aware horizontal rule above it (full page only;
  popout windows start clean). Support carries no pop-out
  button. Extended history's anchor is #iol-history, its
  pop-out slug is ?popout=history, and its collapse state
  persists under iol-history; the dashboard-tile footer
  links follow the same order.

  Deep-link anchors (#iol-settings, #iol-disks, #iol-reads,
  #iol-writes, #iol-by-disk, #iol-metadata, #iol-processes,
  #iol-smb, #iol-diagnostics, #iol-history, #iol-support,
  plus the Settings subsections) auto-open their target
  (and the Settings parent for subsections) without
  rewriting saved collapse preferences, and land below
  Dynamix's sticky tab bar via a 76px scroll offset. The
  sections are JS-built after the browser's native hash
  jump, and config arrival (collapse states, viewer prefs),
  the first snapshot (tables/graphs filling in), and the
  Extended-history auto-query triggered by landing near it
  all change heights above the target, so one scroll on
  first render lands at an offset the layout outgrows
  (Jer: #iol-support did not scroll). A bounded settle
  watcher re-checks and corrects the target position for a
  few seconds, re-armed when config and the first snapshot
  land and on hashchange/same-page anchor clicks; wheel,
  touch, pointer, navigation keys, or a scroll position
  away from the target cancel it, and a cancelled anchor is
  not re-armed by late arrivals. An explicit hash wins over
  the ?disk= group scroll; ?disk= alone still scrolls to
  its By-disk group.

  The explorer disk filter is a checkbox-list popover (All
  disks plus each known disk from the snapshot and retained
  pools), not a datalist text input: the datalist popup would
  not stay open reliably and clicking its text was unreliable
  (Jer, 2026-12-23), and one disk at a time cannot answer
  "these three disks". The button summarizes the committed
  selection (all disks / names / N disks); the popover edits
  a pending copy, APPLY commits and re-queries table and
  graph from page 1, and Cancel, Escape, or an outside click
  closes and reverts. Checking every known disk normalizes
  to all disks, so historical disks missing from the
  snapshot are not silently excluded. The checkbox list
  rebuilds only when the known-disk set changes, selected
  disks that disappear stay listed (they may still exist in
  the retained range), and a pending edit is never clobbered
  by a poll, so the selection survives polling. Backend:
  retained_query (cursor, paged, and therefore export) and
  retained_disk_series accept a `disks` comma list of at
  most 64 shape-validated, deduplicated names; a row matches
  when any of its disks is selected. The legacy single
  `disk` param is still accepted and unioned when both are
  sent, responses echo `disks` plus legacy `disk` (the name
  only for a single selection), and a single-disk cursor
  fingerprint is unchanged so pre-multi-disk cursors stay
  valid. Controls share the 34px peer height.

  Explorer column schema (Jer, 2026-12-24): config.php
  normalizes every retained row to one schema per table before
  it reaches the browser — `aggregate` plus `detail`
  (`aggregate`|`full`), unified `disks[]` (from
  disks/disk/device/logical/pool) and `sources[]` (from
  sources/source), `share` identity (derived from a legacy
  `share/...` path when the stored row predates the share
  field; never invented when unknown), and `direction`
  separated from the boolean directory flag `dir` that
  aggregate joined rows used to overload. Legacy records
  carrying both an aggregate list (`file_agg`/`meta_agg`/
  `smb_agg`) and the aggregate rows it was derived from emit
  only the list, so activity is never double-counted. Rows
  carry one stored UTC instant plus `window_sec`; the
  explorer renders Correlation then the one Time column in
  the selected display zone, compact (`2026-12-24 02:14:07
  PST`, zone abbreviation or GMT offset, never the IANA name
  per row). Duplicate `time_utc`/`capture_time` display
  columns never render: metadata event provenance and the
  capture window live in the Time tooltip and export fields.
  There is no Aggregate column: the paged query returns
  dataset-wide `detail {aggregate, full}` counts, an
  all-aggregate result shows an "Aggregate rows · filenames
  redacted" badge, a mixed result gets one compact Detail
  column, and all-full shows neither. All-empty columns
  (unknown Share/Sources, all-redacted File, all-false flags,
  count/files stuck at 1, zero other-direction counts),
  duplicates (Events == Reads/Writes, Direction implied by
  the table), and internal keys hide; Reads/Writes/Direction/
  Detail/count columns are compact best-fit widths. The column
  set unions across pages/sorts of one query and resets when
  table/range/disks/search changes. Sort ids are the displayed
  columns (`correlation_id`, `time`, `disks`, `sources`,
  `detail`, ...); legacy saved sorts (`time_local`,
  `time_utc`, `capture_time`, `record_time`, `time_unix`,
  `disk`, `source`, `aggregate`) migrate to the one Time /
  unified columns in both
  config.php and the UI, and the server sorts legacy spellings
  by the same normalized values with unknown identity last.
  Copy view and CSV export use exactly the displayed columns,
  with the aggregate/mixed state in the copy provenance line
  and export status. The synthetic explorer screenshot must be
  regenerated against this schema (Correlation, one Time,
  unified Disk/Sources, badge/Detail) whenever it is refreshed.

  History presets/layout/counts (Jer, 2026-12-24): the
  explorer section is **History** (Settings/Accumulated keep
  Extended History storage terminology). Default 1H queries
  the always-available RAM ring and auto-runs once when first
  visible; 24H/3D/7D are dimmed with a reason tooltip until
  Extended History storage is enabled on an available pool
  and the actual persisted span exceeds 1H/24H/3D
  respectively, and a selected preset that becomes
  unavailable falls back to 1H. CUSTOM represents a manual
  range or Snapshots selection (RAM inside the last hour,
  Extended beyond it; exact Correlation focus keeps the
  source store the clicked row came from and clears leftover
  search/disk filters so the scoped record shows). The
  generic Disk activity graph sits above the
  time/filter/search controls row, table below. The table
  dropdown carries per-table counts in the current range
  from the same bounded paged scan (range/disk/search/
  correlation/source respected, metadata by event time with
  lookahead; partial scans show ≥ lower bounds). The
  History section header sums all table_counts rather than
  showing only the selected table, with ≥ when either the
  table-count scan or the paged scan is partial. Snapshots
  hover is a compact ≤3-line translucent tooltip (time/source,
  R/W, short correlation) with full UTC/window/bucket detail
  in the status line below; dragging shows the range summary
  only. A high-contrast vertical line marks an exact capture;
  range selections use only the selection overlay and its
  edges, with no midpoint line. The filter flyover
  sits at top:52px (6px in pop-outs) with theme-foreground
  funnel/X and a compact pill X with an expanded hit area.
  Element filter expression (Jer, 2026-12-24):
  Ctrl/Cmd+Click pivots (replaces element filters; e.g.
  File -> Correlation pivots from the file to its exact
  capture), Shift+Ctrl/Cmd+Click ANDs a dimension,
  Alt+Ctrl/Cmd+Click ORs across dimensions, and multiple
  values in one dimension always OR (Share media/nfk via
  either modifier). Terms carry an explicit op and evaluate
  strictly left-to-right in backend, History counts, and
  live/Snapshots aggregation alike; flyover chips render
  the parenthesized expression, e.g.
  `(((Share: media OR nfk) AND (Client: 192.0.2.25)) OR
  (Access: RW))`, each chip dismissible, × clears to Live.
  Time is a separate term, never an implicit side effect
  of a non-time pivot (Jer): Ctrl+Click File/Share/etc.
  adds only the element filter, internally querying the
  full available span of the clicked row's store with no
  range chip, overlay, or readout range. An explicit
  Snapshots drag range keeps its own Range chip ANDed with
  the element expression; an exact Time/Correlation
  capture is inherently a time term with a Capture chip
  (Shift/Alt adds an element to it, while a plain Ctrl
  pivot from the capture to a non-time element replaces
  the capture rather than keeping its window). Dismissing
  an element chip leaves an explicit range/capture
  standing; dismissing the Range/Capture chip leaves the
  element expression re-scoped to the full available
  store; the flyover × clears all terms to Live. Dragging
  a Snapshots range while element filters are active adds
  the time term without discarding the elements.
  Element-only filters live-update: each unpaused View
  refresh poll whose available domain (RAM ring or Extended
  History newest/oldest) has advanced re-queries the
  selection tables over the sliding scope and History with
  the element filters applied, one refresh in flight at a
  time. The element scope is internal only: History keeps
  the user-selected preset, From/To, and source across the
  pivot, poll, and query completion (only an explicit
  Range/Capture term rewrites History to CUSTOM), preserving
  History page/search/disk choices and an all-filtered-disks
  selection as new disks match. Explicit Range/Capture
  terms are fixed absolute time and never re-query; Pause
  freezes element-only filters like the live views, and
  Resume catches up on the next poll.
  Plain click copies; Ctrl/Cmd+Enter (+Shift/Alt) is the
  keyboard form; cell tooltips spell the modifiers out.
  Handled Shift+Click controls (disk cards, filter cells,
  graph selection) preventDefault at mousedown/pointerdown
  and clear accidental ranges; ordinary text selection
  elsewhere is untouched.
  Pivots never scroll to Snapshots: the clicked section is
  anchored through the filtered re-render (user scroll
  during the query wins) and the flyover shows the filter.
  Under a selection the Disks graph domain equals the
  selection (exact capture or range), not the live span
  preference: clock axis labels, bins sized to the domain
  (<=~140, never finer than capture spacing), span selector
  disabled, single captures drawn as visible bars/lines,
  and legend files only from filtered rows in the domain.
  Dots are inspection-only (hover/tap/keyboard, nonzero
  series only) and hide on leave/blur; no persistent point
  markers.
  Time cells carry their row Correlation ID so Time pivots
  to the exact capture. Section headers for Disks, Reads,
  Writes, By disk, Metadata, Processes, SMB, and History
  show `(x in range)` (≥ on partial History scans), update
  on live polls/selection queries, include the count in the
  toggle aria-label, and dim title/icon at zero while
  keeping count readable and section expandable.
  Diagnostics deliberately has no count and never dims:
  it also carries plugin/mount state unrelated to the
  filtered events.
  Disks under a selection/filter: filtered rows define the
  disk set first, selected disks intersect that set (busiest
  filtered disk if none survive, pre-filter selection restored
  on CLEAR/LIVE), graph points/legend files come from the
  filtered captures, and rates are measured disk totals over
  the range labelled not element-attributed bytes. Clicking
  the only selected disk card again (or ctrl/cmd-toggling it
  off) expands selection to every disk in the current set —
  all live disks unfiltered, only filtered disks under a
  filter — rather than leaving an empty graph. Disks with
  attributed rows but no measured rows say attributed only. Disk activity in range is independent of
  the selected table: POST action=retained_disk_series streams
  the segments under the same dual-CSRF and validated-directory
  rules as retained_query and returns bounded time buckets
  (60/120/240/360, UI uses 240; range capped at 31 days) of
  window-weighted per-disk read/write average MB/s plus peaks
  and totals. Scan caps (400,000 records, 1 GiB, 12s, 64 disks)
  are sized for a full 7-day depth at a 2s interval; hitting a
  cap returns complete=false with scanned_through, and the
  status labels the graph a partial scan rather than presenting
  a prefix as the whole range. Reload fan burst: complete
  series responses for ranges ending in the past cache in
  plugin tmpfs keyed by parameters + segment fingerprint
  (sealed name/size/mtime, index size excluded so backfill
  does not invalidate; 6-hour fresh TTL, disk rates only),
  plus a newest-per-source/buckets/disks "latest" entry
  for stale-while-revalidate. First-page series fetches
  (Snapshots, History auto-query graph) are deferrable:
  on a bucket roll the prior complete series is served
  immediately marked stale/cached with its cached window
  preserved and complete=false, cold with no cache
  returns a deferred placeholder, and the JS schedules
  one delayed, backoff-capped revalidation off the
  first-page path -- a multi-day aggregation never runs
  synchronously on first page while a stale entry
  exists. A global compute flock serializes multi-hour
  aggregations (losers serve stale/deferred). Sealed
  segments prefer the daemon's per-segment minute
  summaries (NDJSON in tmpfs minute-summaries/, header
  validated against dir/segment/size/mtime; whole
  minutes fold exactly into buckets, partial boundary
  minutes are excluded and labelled boundary_partial),
  falling back per segment to the sidecar index, then
  the JSONL scan; with full summary coverage even a
  cold deferrable request computes inline. The
  Snapshots fetch window is bucket-quantized and
  idle-deferred, History auto-query staggers behind
  the Snapshots fetch, and the file viewer / compaction
  report load lazily. Colors are the per-disk graph's
  diskColor variants over the user's read/write colors, so the
  legend chips, lines/fills, crosshair dots, and tooltip dots
  all carry the exact drawn color and opacity; read is solid,
  write dashed in line modes. The graph type selector shares
  the persisted graph_type preference with the per-disk graph
  (Lines jagged/smoothed monotone-cubic, Stacked bars with
  side-by-side read/write stacks, Stacked area per direction;
  stacked y-max is the combined bucket total). Sparse buckets
  stay missing (line gaps) rather than fabricated zeroes.
  Hover/tap and keyboard inspection
  (arrows/Home/End/Escape on the focusable canvas) snap to a
  bucket with crosshair, dots, and a tooltip giving the bucket
  time range plus only the non-zero per-disk read/write average
  MB/s directions; an idle bucket reads No activity. The
  per-disk graph tooltip likewise omits zero directions.
  Click-drag time slicing (Jer, 2026-12-23): dragging
  horizontally on the graph overlays the selected slice with a
  range label; release snaps outward to whole buckets, writes
  the slice into Custom From/To, and re-queries table and
  graph for it. A sub-threshold click keeps bucket tooltip
  inspection, Escape cancels a drag without querying, pointer
  capture tracks mouse/touch drags (touch-action pan-y lets
  vertical scroll win and cancels via pointercancel), text
  selection is suppressed, and Shift+arrows/Home/End extends a
  keyboard selection that Enter applies. X-domain is
  the selected range. With no series data (loading, error,
  empty, off) the graph block collapses to title, selector, and
  status; canvas height is only reserved when data draws.

  Implemented on feature branch (2026-12-23/24): the planned
  retained history, pagination, copy/export, overflow aggregates,
  metadata deltas, per-day caps, Pressure Point, pool
  picker/missing-pool warning/wizard, extended-history explorer
  paged sort/count query (sortable columns across the full
  matching range, Page X / Y type-to-jump, footer Rows per page
  persisted like live tables; 250,000-locator sort cap with exact
  totals and sort-truncated labelling, chronological page window
  locator-bounded at any depth), and cursor export-by-range
  described above are built on `feature/extended-history` and
  have been installed and live-tested iteratively on Erebor by
  Jer (including the wizard aggregate/download path and
  capture-off SMB rows). The branch remains unmerged and
  unreleased pending Jer's merge decision; that live testing is
  not a claim that every merge gate (clean server, array stop,
  no-pool system, and the like) has been run — see the
  verification section of `docs/AUDIT.md`.
  Filename redaction is identity-preserving: aggregate modes
  remove only file paths, filenames, and directories, showing
  `[REDACTED]` in the preserved table/tile/graph shapes and
  collapsing rows by disk/direction/share/source (SMB by
  client/user/share/PID/access, metadata by
  disk/type/source/PID); share, client, user, source, and PID
  identity, timestamps, counts, and rates survive, in live views,
  retained records, the in-place aggregate transform, and
  exports alike. Section pop-outs are browser-only: every
  full-page section except Support opens the same page as
  `?popout=<section>` in a new window showing only that section
  (always expanded, no nested pop-out button) plus the
  pause/status bar with an OPEN FULL PAGE link; no server state
  is created by popping out. Diagnostics is its own section:
  fanotify counters, events-by-mount, and metadata counts with
  last-60m sparklines, mounts watched/degraded under the Plugin
  box, plain-English help tooltips, floating inspection tooltips
  that never shift layout, and graph blocks that hide entirely
  until they have something to draw.
  Earlier whole-set cap, 500 MB ceiling, greater-of-reserve, and
  open page-size wording in the planning notes is superseded by
  the per-day/Pressure Point/flash page-size decisions recorded
  above; the binary retained-filenames wording is likewise
  superseded by the contextual filename policy (three Step 3
  cards, Step 3.b on any reduction in detail).


## Timestamps, correlation, and Snapshots selection

Stored instants are UTC RFC3339Nano everywhere (snapshot,
RAM history point, extended record, metadata event receipt).
Display is a transform: Settings `display_time_zone`
(default UTC; `local` or an IANA zone) persists on flash and
only changes presentation, graph axes, and From/To wall-time
interpretation. Sorting, ranges, copy, and export use the
stored instant; export carries `time_utc`, `time_kind`
(`event` for metadata receipt, `capture_window` for coalesced
records), window bounds, and correlation fields.

Each capture window gets a Correlation ID
`<boot-epoch-UTC>-<random-suffix>-<sequence>`, sortable by
boot then window and unique across restarts. Rows inherit it
from their snapshot/record rather than repeating it per row
in segments; metadata events additionally store a monotonic
event sequence and the capture correlation that drained
them. Legacy records derive a labelled legacy fallback from
segment/time/offset on read.

The Snapshots section (after Settings, above Disks) graphs
overall capture activity from RAM history plus Extended
History when enabled. It always draws stacked bars (read up,
write down), ignoring the shared graph_type preference, over
the actual collected oldest-to-newest domain with no empty
depth space. The domain is reserved immediately from
retained oldest/newest stats while the Extended series
fetches asynchronously, with a loading placeholder and no
bars until it lands, so first paint never shows a RAM-only
minute that snaps to days. On long domains the time axis
breaks at the RAM boundary: Extended compresses left, RAM
keeps a minimum 120px (88px phone) right segment, with
boundary/scale labels and per-segment rulers; piecewise-
linear mapping is shared by bars, hover, drag, touch
handles, overlay, and keyboard. Historical Extended bars
are greytones, current
RAM bars use contrast-adjusted read/write graph colors, and a
dashed boundary marker plus legend/tooltip source label where
RAM begins. The bottom ruler adapts to domain width and span:
quarter-hour minor ticks with longer, labelled hour majors on
short domains; hourly minors with six-hour majors around a
day; then six-hour/twelve-hour minors with day majors (weekly
majors beyond that) so multi-day domains do not clutter. Ticks
align to the selected display time zone, including DST.
Selecting an absolute range restricts every view to it,
aggregated across the selected windows (sums for
events/counts, window-weighted averages for rates), while
Heaviest reads/writes and By-disk file rows expose that
aggregation explicitly: a Windows column counts distinct
capture windows folded into each file/share/disk/source row
(live view: 1), event counts are range totals, and section
text plus Windows/event tooltips contrast them with History
Reads/Writes raw per-capture rows. History section text
states the same distinction from the raw-record side, while
capture continues live; the fixed selection slides
right-to-left inside the advancing actual domain.
Ctrl/Cmd+Click a Correlation cell in any table (or
Ctrl/Cmd+Enter when focused; plain click/Enter still copies)
focuses every view on that exact Correlation ID as a
single-capture Snapshots selection, including the Extended
explorer correlation filter and graph, without scrolling
away from the clicked section. A compact fixed
flyover centered below the Unraid menu strip (top of the
window in popouts), marked with a filter icon, shows the
active range times and capture
count, or the exact focused capture; its accessible × and
CLEAR / LIVE exit to live. Recent ranges query a bounded
tmpfs RAM record ring (last hour, same record format and
capture policy as extended history, purged with accumulated
data); older ranges query Extended History through the same
validated endpoint (`source=ram|extended`).

## History sidecar index (feature/history-index, unreleased)

Long-range History sort/page/count/search requests originally
rescanned every JSONL segment in PHP (seconds of single-core
CPU at 24 h; the audible fan). Sealed segments now carry a
daemon-written columnar sidecar (`<segment>.jsonl.idx`, same
hidden directory, 0600): record directory plus native and
aggregate normalized row sets for all seven tables,
dictionary-encoded strings with sorted dictionaries (the
word-wheel substrate), packed numeric/bool columns, header
validation (segment name/size/mtime, per-chunk CRCs), and scan
fallback for any missing/invalid index or the active tail.
PHP merges indexed and scanned segments in order with exact
totals, counts, ordering, metadata lookahead, and
`complete=false` honesty; search candidates from dictionaries
are verified against the exact decorated haystack, exotic
queries scan. Index bytes count toward caps/pressure and the
Accumulated readout; sidecars pair-delete on prune/purge,
delete before aggregate renames and rebuild by a paced,
single-flight background builder (5 ms work slices at ~3%
of one core, 5 s minimum between build starts, /proc
pressure/load gate failing open; rotation/backfill only
enqueue), are excluded from
the existing-history download, and are skipped past 50% of
segment bytes. Full rationale, alternatives, and the format
contract: `docs/HISTORY-INDEX-DESIGN.md`.

Word-wheel search is built on the same sidecars (format v2):
per-set/per-table token chunks (folded tokens split on path
separators, dots, underscores, hyphens, spaces, and camelCase,
plus full values/basenames and identity values, with row
frequency and last record) feed `retained_suggest`, a
dual-CSRF read-only endpoint with a ~250 ms budget. Sealed
indexed segments read dictionaries; the active segment and
newest unindexed/corrupt-token segments get a bounded live
scan (newest records first, shared byte/record/row/time caps,
same detail set and predicates as query), so suggestions are
never empty merely because indexing has not caught up.
Anything not fully covered sets `complete=false` with
indexed/scanned/skipped counts; counts are shown only when
exact for the requested range/filters/detail. Snapshots
shows live indexing progress (RAM + Extended percent, sealed
segments, records, bytes, remaining, measured ETA only) and
History/search hints repeat the percent while incomplete.
Bare path terms match literally (`sync/`, `sync/Downloads`)
via an unescaped-slash/Unicode haystack; slash atoms use
dictionary candidates plus exact verification, other exotic
atoms scan. Changing search/sort during a History query
queues a re-query with the newest controls (no stale rows).
Touch cells open a Pivot/AND/OR/Copy menu from a 300 ms
press-and-hold or the row picker; the floating ⋯ button is
keyboard-modality only. Title tooltips are stashed during a
touch hold and native selection/callout suppressed on
copyable cells, so no Safari popup wins. Non-pivotable
copyable cells get the same menu with Copy only. Numeric
pivots bucket by displayed precision (0.05 => 0.045–<0.055,
plus ≥min/<max menu options); backend range values match
min<=actual<max in the shared filter matcher, so indexed
and scan paths agree; chips show the displayed bucket and
copy keeps the exact value.
Detection is capability-first: coarse pointer, no-hover +
touch points, or an actual touch/pen pointer. UA/platform
is never the sole gate; iPhone/iPad UA or MacIntel with
>1 touch point (iPadOS desktop UA) only enables the
callout workaround when touch points exist. Touchscreen
desktops (fine pointer + hover) keep desktop behavior.
Graph range selection on touch is an explicit SELECT RANGE
mode (Snapshots/History/Disks): a canvas drag filters on
any release (pointerup/touchend/pointercancel/lost capture/
window release outside, last tracked point, bogus clientX 0
ignored); taps and handle drags stay staged for APPLY.
Direct Snapshots/History drags finalize the same way;
tap/small drags inspect only. Draggable 44px handles,
APPLY/CANCEL/CLEAR, aria-live feedback; touch-action:none
only while selecting, pan-y scroll otherwise. Mouse drag
and Shift+arrow/Enter preserved.
Search grammar v1 adds juxtaposition-AND, uppercase
AND/OR/NOT, `-term`, parentheses, quoted phrases, field
scopes, and `*`/`?` wildcards over the old substring atom;
index/token paths only generate candidates and PHP verifies
the parsed query against exact decorated rows in paged,
cursor/export, and count paths. Regex `/pattern/` is
deferred to v2 daemon RE2 and parse-errors clearly in v1;
PHP preg never runs a user pattern. Nothing ships until Jer
gates merge/install/release.
