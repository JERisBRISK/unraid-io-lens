# io-lensd

Static, CGO-free Go daemon (built in CI / by
`scripts/build-package.sh`; Unraid ships no Go toolchain). Runs as
root because fanotify requires it. It is read-only toward user
files: it never opens, stats, lists, reads, or writes array/share
file contents, so sleeping disks stay asleep, and it makes no
network calls. Its only writes are its own RAM state/log/pidfile, a
tiny aggregate estimate file on flash, and — only when the user opts
in — extended-history segments in the selected cache pool's hidden
`.io-lens/history/` directory.

Inputs it fuses into the aggregated JSON snapshot the plugin pages
poll:

- fanotify file events per mount (no per-directory watches) for
  read/write attribution, plus a directory-entry (fid) group per
  disk/cache mount for metadata events: renames (old and new name),
  creates, and deletes. Mount/disk roster is reconciled
  periodically so array start/stop and pool changes are picked up
  without a restart; duplicate superblock views are not watched
  separately.
- `/proc/diskstats` for measured per-device read/write byte rates
  and IOPS. Per-file ranking is attributed events per second, not
  per-file MB/s — fanotify reports access, not bytes moved.
- `/proc/<pid>/io` for per-process byte counters where the kernel
  exposes them.
- `smbstatus --json` for SMB client/user/share attribution of open
  files (the reliable identity when async writes produce no
  accessor event).
- shfs open file descriptors to name Mover copies, by pairing the
  source with its `.partial` destination; when a copy cannot be
  named, the snapshot says so instead of guessing.

Attribution limits: SMB clients and Mover copies are named; NFS
clients, Docker containers, and VMs are **not** identified beyond
the host process name. Parity/scrub/metadata-only activity is
rates-only.

Filename detail and history:

- Live history is a RAM ring (target 60 minutes, byte-bounded on
  many-disk systems). Aggregation is bounded (20,000 distinct
  file/process entries per window); overflow is aggregated and
  reported in Diagnostics/extended records, never silently dropped.
- With Capture filenames off, the daemon redacts file
  paths/names/directories only, at the aggregation boundary: paths
  are handled transiently while an event is classified and never
  enter RAM history, metadata, SMB/process views, Mover naming,
  overflow groups, or retained records. Share, client, user,
  source, access, and PID identity remain. Turning capture off
  scrubs filename detail already in RAM.
- Extended history is opt-in and off by default (cache pool
  required): samples flow RAM aggregation window → bounded RAM
  batch → append-only JSONL segments under the pool's hidden
  `.io-lens/history/`, flushing every 15 seconds or 256 KiB with
  `fsync` every 60 seconds and on rotation, purge, and clean stop,
  so a crash can lose roughly the last minute. Per-day
  guaranteed/opportunistic caps and a Pressure Point free-space
  floor bound its growth; a missing selected pool warns and never
  silently falls back. With Retain filenames off, retained records
  are aggregated the same way as capture-off (paths/names/
  directories removed, identity and counts kept), including
  rewriting existing segments in place when detail is reduced.
  Retained metadata is per-tick new-event deltas, not the live
  recent list repeated. Sealed segments (extended and RAM ring)
  get a columnar `.jsonl.idx` sidecar index (v2, including
  per-table token dictionaries for History word-wheel
  suggestions) in the same
  directory (0600) so History queries need not rescan JSONL;
  index bytes count toward caps/pressure, sidecars are
  pair-deleted on prune/purge, deleted before aggregate
  rewrites and rebuilt by bounded backfill, and skipped when
  they would exceed half the segment size.
- The flash aggregate estimate (`estimate.json` beside the config)
  records hourly would-be extended-history bytes and observed
  window time — no filenames — written atomically at most hourly
  and on clean stop, so size estimates work before opt-in. Purge
  deletes it along with RAM history and extended segments.

Index building and sparse records:

- Sidecar builds run on one global single-flight async builder
  (extended + RAM share it; rotation jumps queued backfill).
  Builds wait 90 s after daemon startup, then are cooperatively
  paced to roughly 1% of one core
  (2 ms work slices, 96x sleep, 20 s minimum start interval) and
  defer under CPU pressure/load (`/proc/pressure/cpu`,
  `/proc/loadavg`, fail-open). Purge/aggregate/prune cancel
  queued and running builds by generation, and a rename gate
  revalidates segment size/mtime, so a build never recreates a
  filename-bearing sidecar after deletion. Progress is exposed
  as `index_progress` in retained/RAM stats and combined
  `indexing` in the snapshot; ETA is null until at least two
  measured builds.
- Retained/RAM records are sparse: only observed
  device/process/table activity is stored, zero/default fields
  omit, and derivable header fields (window bounds,
  boot/sequence, metadata capture/first-time, joined share)
  omit. `disk_roster` on segment-first/roster-change/periodic
  records names every disk; an absent roster disk means zero
  that tick, and the index builder synthesizes its zero row so
  counts/suggest/series match legacy zero-filled records.
  Every capture remains its own record with its correlation
  ID and time. Legacy segments remain readable.
- Existing segments can be migrated to sparse form only via a
  gated request file (`migrate-sparse.request` in the plugin
  state dir; dry-run by default, apply requires an exact
  confirm string). Dry-run reports before/projected-after
  bytes; apply rewrites sealed segments to temp, verifies
  differential semantics, atomically replaces, keeps a
  `.pre-sparse.bak` backup (counted toward caps, deleted on
  prune/purge/aggregate, consumed by rollback), and queues an
  index rebuild. The active segment is never migrated. The
  report lands in `migrate-sparse-report.json`.

See `../docs/DESIGN.md` for the full design and `../docs/AUDIT.md`
for the safety audit.

Startup fan guard: stored-detail classification scans at most
256 KiB of segments per stats pass (publishing
`stored_detail_scan_complete=false` until caught up) and caches
per-segment counts in plugin tmpfs (`detail-cache.json`, counts
only) across daemon restart/install. Segment directory scans for
stats run at most once per flush interval. Per-sealed-segment
disk minute summaries warm in plugin tmpfs
(`minute-summaries/`, disk rates only), one segment per flush
interval after a two-minute startup delay, so Snapshots series
bucket minutes instead of aggregating days of records in PHP.
