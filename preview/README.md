# UI preview (synthetic data)

Serve the repo root and open the preview:

    python3 -m http.server 8931 --bind 127.0.0.1
    # http://127.0.0.1:8931/preview/index.html?disk=disk3&dir=write

Loads the exact shipped `io-lens.css`/`io-lens.js` and feeds them
`sample-state.json` (invented filenames, TEST-NET 192.0.2.x clients)
with a fresh timestamp + jitter. Never put real snapshot data here.
The preview reports its version as `preview`, not a release number,
so screenshots never claim a stale or unreleased plugin version.

## Action scene (README/forum screenshots)

    preview/index.html?action=1&disk=disk2

That loads `action-state.json` (invented titles, TEST-NET client
192.0.2.25, user `alex`, media/sync/backups shares) with an
8-minute history window and a Disk2 read spike peaking around
156 MB/s. The action scene also mocks the current extended-history
UI end to end, deterministically (no `Math.random` in the mocks):

- Config: `capture_filenames=yes`, `retained_filenames=yes`,
  `retained_enabled=yes`, `retained_pool=cache`,
  `retained_depth_hours=168` (7 days),
  `retained_min_pct=0.005`, `retained_max_pct=0.01`
  (percent of pool per day), `retained_pressure_pct=2`, and
  `page_sizes` with 10 rows for reads, writes, by-disk, metadata,
  processes, SMB, and retained. Outside the action scene,
  `table_sorts` and `table_columns` persist across preview
  reloads via localStorage, simulating flash config.
- State: `capture_filenames` / `retained_filenames` booleans plus a
  `retained` object with pool list (synthetic 1 TB `cache` pool),
  bytes/segments/span, caps, Pressure Point reserve, buffered
  records, last flush/fsync, and the size `estimate`.
- History points carry deterministic `diag` counters
  (overflows, dropped_pid0, system_noise, events by mount,
  metadata by type) so the Diagnostics last-60-minutes graphs draw
  the same shape on every poll and every run.
- `retained_query` answers both query shapes:
  - Paged explorer queries (`page`/`sort`/`dir`/`count`) with
    full-detail invented rows for reads, writes, metadata,
    processes, SMB, overflow, and disks, honoring the disk filter,
    search text, sort column/direction, and page size. Totals,
    `complete`, and scanned record/byte counts are included.
  - Cursor queries (`cursor=preview:<offset>`) for export-by-range.
- `retained_disk_series` returns multi-disk bucketed series
  (parity, disk1-disk5, cache) with read/write averages, peaks,
  sample counts, and totals for the selected range and disk filter.
- `get_file` serves synthetic `estimate` JSON and a `retained`
  segment manifest alongside state/config/log/pidfile.
- `purge_data`, `purge_extended_history`, and
  `aggregate_extended_history` only flip in-memory preview flags:
  purged history reports zero bytes/segments and empty query and
  series results, and aggregated history returns `[REDACTED]`
  aggregate rows that keep share, client, user, source, and PID
  identity. `retained_download` returns a tiny synthetic tar so
  the download-offer export dialog works. Nothing leaves the tab.

## Other scenes

Query hooks that predate the action scene still work, for example
`?disk=disk3&dir=write`, `?legend=1`, `?legend=empty`, `?many=24`,
`?theme=light`, `?preset=colorblind`, `?append=1`, `?lock=1`,
`?viewer=1`, `?swaporder=1`, and `?norenames=1`. They use the
sample scene unless combined with `action=1`.

## Screenshots

Capture all README/forum shots from the action scene:

    node scripts/capture-screenshots.mjs

Dependency-free (Node 22+ built-ins only): the script launches
Chromium headless and speaks Chrome DevTools Protocol directly.
It serves the repo files through CDP Fetch interception on a
synthetic `http://iolens.preview/` origin, so no local web server
or network listener is needed. It freezes the clock
(2026-12-23 08:46 America/Los_Angeles) and pins the timezone so
timestamps, ranges, and graphs are reproducible, waits for the
tile, disk graph, by-disk, SMB, diagnostics graphs, Snapshots
timeline, History query rows and disk graph, a File+Source
filter-pivot flyover, and settings text
before clipping each section (the settings shot is the whole
Settings section; `full-page.png` is the title bar plus the first
viewport of the app, not the entire multi-screen page), opens the
setup wizard and
navigates to Step 3 (filename-detail choice) without applying
anything, and refuses to capture if the page text contains
anything that looks like a real identity or LAN address.

Chromium discovery: `CHROMIUM_PATH` first, then
`PLAYWRIGHT_CHROMIUM_PATH`, then common paths including
`/opt/meta-chromium/chrome`, `/usr/bin/chromium`, and
`/usr/bin/google-chrome`. Options:

    CHROMIUM_PATH=/path/to/chrome node scripts/capture-screenshots.mjs
    node scripts/capture-screenshots.mjs --out-dir /tmp/shots
    node scripts/capture-screenshots.mjs --chromium /path/to/chrome
    node scripts/capture-screenshots.mjs --date 2026-12-23T16:46:05Z

Output (default `docs/screenshots/`):

- `dashboard-tile.png`
- `disks-graph.png`
- `by-disk.png`
- `smb-open-files.png`
- `diagnostics.png`
- `snapshots.png` (Snapshots timeline + indexing progress)
- `history.png` (History, default RAM 1H)
- `history-search-suggestions.png` (word-wheel popup)
- `filters.png` (File AND Source filter flyover over History)
- `extended-history-settings.png`
- `extended-history-wizard.png` (Step 3)
- `full-page.png`
- `mobile-pivot-menu.png` (390px touch Pivot/AND/OR/Copy menu)

Review the PNGs before committing them. They must show only the
synthetic scene: invented filenames, TEST-NET 192.0.2.25, user
`alex`, media/sync/backups shares, and version `preview`.
