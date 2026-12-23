#!/usr/bin/env bash
# Build the I/O Lens Slackware package (.txz) and plugin file (.plg).
#
#   scripts/build-package.sh [VERSION]
#
# VERSION is an Unraid date version (YYYY.MM.DD[.letter]); default is
# today's date. The .txz lands in dist/ (gitignored) and the generated
# plugin/io.lens.plg is written into the repo. The .plg downloads the
# .txz from a GitHub release asset (docs/DESIGN.md packaging plan);
# override with IOLENS_PACKAGE_URL for a test build hosted elsewhere.
# This script publishes nothing.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
VERSION="${1:-$(date +%Y.%m.%d)}"
GO="${GO:-$HOME/workspace/tools/go/bin/go}"
[ -x "$GO" ] || GO="$(command -v go)"
PKG_NAME="io.lens-${VERSION}-x86_64-1.txz"
DIST="$ROOT/dist"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$DIST"

echo "== building daemon (static) =="
(cd daemon && CGO_ENABLED=0 "$GO" vet ./... && CGO_ENABLED=0 "$GO" test ./... \
  && CGO_ENABLED=0 "$GO" build -trimpath -ldflags='-s -w' \
       -o "$STAGE/io-lensd" .)

echo "== assembling package tree =="
cp -a source/. "$STAGE/pkg/"
mkdir -p "$STAGE/pkg/usr/local/emhttp/plugins/io.lens"
printf '%s\n' "$VERSION" > "$STAGE/pkg/usr/local/emhttp/plugins/io.lens/version.txt"
install -m 0755 "$STAGE/io-lensd" \
  "$STAGE/pkg/usr/local/emhttp/plugins/io.lens/io-lensd"
chmod 0755 "$STAGE/pkg/etc/rc.d/rc.io.lens"
# Slackware package description (install/slack-desc, 11 lines max body).
mkdir -p "$STAGE/pkg/install"
cat > "$STAGE/pkg/install/slack-desc" <<'EOF'
io.lens: io.lens (I/O Lens - why are my disks active?)
io.lens:
io.lens: Live file read/write activity per disk: which files, at what
io.lens: rate, and where the requests come from (process, container,
io.lens: VM, or SMB client). Dashboard tile, full page under
io.lens: Settings - User Utilities, Main tab, optional Main tab
io.lens: READS/WRITES deep links (opt-in, default off), freeze and
io.lens: click-to-copy. Read-only root daemon, server history in RAM,
io.lens: no telemetry; sleeping disks stay asleep.
io.lens:
io.lens: https://github.com/JERisBRISK/unraid-io-lens
EOF

# Normalize modes: stage dirs inherit workspace perms (2770), and a
# root tar extraction would otherwise apply them to existing system
# directories (/, /etc, /usr/local/emhttp/plugins). Audit 2026-12-22.
find "$STAGE/pkg" -type d -exec chmod u=rwx,go=rx,g-s {} +
find "$STAGE/pkg" -type f -exec chmod 0644 {} +
chmod 0755 "$STAGE/pkg/etc/rc.d/rc.io.lens" \
  "$STAGE/pkg/usr/local/emhttp/plugins/io.lens/io-lensd"

echo "== creating ${PKG_NAME} =="
# Deterministic-ish tar: sorted names, fixed owner/mtime.
tar --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime='2026-01-01 00:00:00' \
    -cJf "$DIST/$PKG_NAME" -C "$STAGE/pkg" .
SHA256="$(sha256sum "$DIST/$PKG_NAME" | cut -d' ' -f1)"
MD5="$(md5sum "$DIST/$PKG_NAME" | cut -d' ' -f1)"
PACKAGE_URL="${IOLENS_PACKAGE_URL:-https://github.com/JERisBRISK/unraid-io-lens/releases/download/v${VERSION}/${PKG_NAME}}"
echo "sha256: $SHA256"

echo "== generating plugin/io.lens.plg =="
cat > plugin/io.lens.plg <<EOF
<?xml version='1.0' standalone='yes'?>
<!DOCTYPE PLUGIN [
<!ENTITY name "io.lens">
<!ENTITY author "JERisBRISK">
<!ENTITY version "${VERSION}">
<!ENTITY pluginURL "https://raw.githubusercontent.com/JERisBRISK/unraid-io-lens/main/plugin/io.lens.plg">
<!ENTITY package "${PKG_NAME}">
<!ENTITY packageURL "${PACKAGE_URL}">
<!ENTITY packageSHA256 "${SHA256}">
<!ENTITY packageMD5 "${MD5}">
<!ENTITY cfgdir "/boot/config/plugins/&name;">
]>
<PLUGIN name="&name;" author="&author;" version="&version;"
        pluginURL="&pluginURL;" min="7.2.0"
        launch="Settings/IOLens" icon="io-lens-icon.png"
        support="https://forums.unraid.net/topic/201708-plugin-io-lens-why-are-my-disks-active/">
<DESCRIPTION>
I/O Lens - why are my disks active? Live file read/write activity
per disk: which files, at what rate, and where the requests come
from (process or SMB client, plus Mover and rename/create/delete
events). Dashboard tile, full page under Settings - User
Utilities, Main tab summary, pause and click-to-copy. Disclosure:
installs a read-only root daemon (fanotify + /proc + smbstatus,
server history in RAM, no telemetry, never reads array files;
Pause stores a frozen snapshot in your browser localStorage
until Resume).
Optional Main tab READS/WRITES link injection is opt-in and OFF
by default.
</DESCRIPTION>
<CHANGES>
### ${VERSION}
- Section headers: clicking anywhere on a full-page section
  header (icon, title, or chevron) expands/collapses it,
  with the same persisted open/closed state. Support at the
  bottom is always open (no toggle) and its paragraph wraps
  naturally to the page width.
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
- Full-page section headers are collapsible: whole header
  row is a button with aria-expanded on every section
  (Settings through Diagnostics; Support always open),
  open/closed persisted in flash config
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
- By disk lists every named disk (parity, data, cache/pool,
  flash), activity or not: it is the jump target of the Main
  READS/WRITES links, so a quiet disk now shows "0 files"
  and expands to the empty note instead of vanishing and
  reading as a broken link. A ?disk= deep link unfolds and
  highlights its disk even when empty.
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
- Graph file legend no longer shows a section for disks with
  no attributed files at the shown point: empty per-disk
  boxes pushed the graph vertical boundaries around as
  hover/latest moved. Active-but-unattributed disks collapse
  into one compact combined note (writeback / parity flush
  or metadata, with rates); if nothing is attributed, that
  note -- or a plain empty line -- is the whole legend body.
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
- Installed Plugins list metadata: the plugin README now starts
  with a bold I/O Lens title and a concise description instead
  of a Markdown H1 (which rendered huge, "I/O Lens plugin
  files"), and the .plg carries icon="io-lens-icon.png" plus a
  support link, so the list shows our icon instead of the
  default green puzzle piece.
- Section anchor links (tile/Main footer, gear) now land on
  the section heading: scroll-margin-top on section headings
  raised from 12px to 76px so the heading clears Dynamix's
  sticky tab bar instead of hiding under it with only the
  first data line visible.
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
- Metadata events show full timestamps in two copyable
  columns, Time (local) with timezone label and Time (UTC),
  newest first.
- Arrows inverted to disk-centric: read is up (data coming
  up off the disk), write is down (data going down onto
  it), everywhere: section icons, disk cards, tile/Main
  counters, graph legend, Diagnostics chips, Settings
  color labels. Colors unchanged.
- Section icons on every full-page heading (Settings, Disks,
  Heaviest reads/writes, By disk, Metadata, Processes, SMB,
  Diagnostics, Support), monochrome line style.
- Pause control moved to just above Disks, near the data;
  View refresh slider is now the last Settings row.
- Colors compressed to two lines: preset, then Preview with
  Read color and Write color inline.
- Tile/Main status line (active total, idle, daemon error)
  is center-justified like the footer links above/below it.
- Tile/Main version now leads the status line itself
  (idle: vVERSION - All disks quiet - last activity...;
  active: vVERSION - N MB/s total...), footer version
  span removed so it never duplicates.
- Support section gets a hand-and-star icon left of its
  heading and sharing copy: if money is tight, sharing
  I/O Lens and sharing Elly's GoFundMe both help. Same
  copy on the support page and in the README.
- Disk cards now read row-major in disk order (Parity, Disk1
  across the top row, then Disk2, Disk3, ... Cache, Flash)
  instead of column-major (Parity, Disk4 across the top).
  Graph-right layout and narrow-screen stacking unchanged.
- Fix version showing as unknown (and missing banner/tile
  version and asset cache-buster): Dynamix eval()s .page
  content, so __DIR__ pointed at the layout include dir.
  Pages now read version.txt by absolute plugin path.
- Support is its own section at the bottom of the full page
  (anchor iol-support, tile footer link), linking the
  support page with plugin and family options, replacing
  the PayPal-only footer line.
- Version now also shown as the first Diagnostics row
  (Plugin group, click-to-copy), and the banner version
  lookup falls back to a document-wide banner search.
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
  ?v=&lt;version&gt;, so an update cannot leave the browser running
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
</CHANGES>
<FILE Run="/bin/bash">
<INLINE><![CDATA[
# Update lock first (2026.12.22u): config.php refuses
# start/restart/purge while this fresh lock exists, so the UI
# cannot fight the installer. The rc script ignores the lock,
# so the installer's own start below is never blocked. A
# crashed install leaves a lock that config.php treats as
# stale after 10 minutes.
mkdir -p /var/local/emhttp/plugins/io.lens
# Do not stop the daemon before the package download
# (2026.12.24c): if the download/hash fails, the old daemon
# keeps running instead of leaving monitoring stopped with
# Start locked out. The post-install block stops/restarts
# after upgradepkg; a token watchdog clears this lock if the
# install never reaches that block.
lock=/var/local/emhttp/plugins/io.lens/update.lock
token="\$\$-\$(date +%s)"
printf '%s\n' "\$token" > "\$lock"
( sleep 600
  if [[ "\$(cat "\$lock" 2>/dev/null)" == "\$token" ]]; then
    rm -f "\$lock"
  fi ) >/dev/null 2>&1 &
]]></INLINE>
</FILE>
<FILE Name="&cfgdir;/&package;" Run="/sbin/upgradepkg --install-new --reinstall">
<URL>&packageURL;</URL>
<MD5>&packageMD5;</MD5>
<SHA256>&packageSHA256;</SHA256>
</FILE>
<FILE Run="/bin/bash">
<INLINE><![CDATA[
set -e
name="io.lens"
# Release the update lock on any exit from this block; the
# explicit rm after daemon start is the normal path.
trap 'rm -f /var/local/emhttp/plugins/io.lens/update.lock' EXIT
cfgdir="/boot/config/plugins/\$name"
mkdir -p "\$cfgdir"
if [[ ! -f "\$cfgdir/\$name.cfg" ]]; then
  install -m 0644 "/usr/local/emhttp/plugins/\$name/default.cfg" "\$cfgdir/\$name.cfg"
fi
chmod 0755 /etc/rc.d/rc.io.lens
if ! /etc/rc.d/rc.io.lens restart; then
  echo "I/O Lens installed but daemon restart failed; see /var/log/io-lensd.log" >&2
  exit 1
fi
rm -f /var/local/emhttp/plugins/io.lens/update.lock
echo "I/O Lens installed. Open Settings - User Utilities - I/O Lens."
]]></INLINE>
</FILE>
<FILE Run="/bin/bash" Method="remove">
<INLINE><![CDATA[
name="io.lens"
mkdir -p /var/local/emhttp/plugins/io.lens
: > /var/local/emhttp/plugins/io.lens/update.lock
if [[ -x /etc/rc.d/rc.io.lens ]] && ! /etc/rc.d/rc.io.lens stop; then
  rm -f /var/local/emhttp/plugins/io.lens/update.lock
  echo "I/O Lens remove aborted: daemon failed to stop" >&2
  exit 1
fi
if ! /sbin/removepkg "\$name"; then
  rm -f /var/local/emhttp/plugins/io.lens/update.lock
  if [[ -x /etc/rc.d/rc.io.lens ]]; then
    /etc/rc.d/rc.io.lens start || true
  fi
  echo "I/O Lens remove failed in removepkg; daemon restart attempted" >&2
  exit 1
fi
rm -rf /usr/local/emhttp/plugins/io.lens
rm -f /var/run/io-lensd.pid
rm -rf /var/local/emhttp/plugins/io.lens
echo "I/O Lens removed. Config kept in /boot/config/plugins/io.lens/."
]]></INLINE>
</FILE>
</PLUGIN>
EOF

echo "== validating plugin/io.lens.plg XML =="
# The .plg is XML: unescaped <, >, or & in DESCRIPTION/CHANGES
# text (e.g. "?v=<version>") makes it unparseable and the plugin
# manager rejects it. Fail the build instead of shipping that.
if command -v python3 >/dev/null 2>&1; then
  python3 -c "import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])" \
    plugin/io.lens.plg
elif command -v xmllint >/dev/null 2>&1; then
  xmllint --noout plugin/io.lens.plg
else
  echo "error: need python3 or xmllint to validate plugin/io.lens.plg" >&2
  exit 1
fi
echo "plugin/io.lens.plg: valid XML"

echo "done: dist/${PKG_NAME} + plugin/io.lens.plg (version ${VERSION})"
echo "NOTE: nothing published. Release asset must exist at:"
echo "  ${PACKAGE_URL}"
