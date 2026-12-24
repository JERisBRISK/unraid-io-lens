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
  recent list repeated.
- The flash aggregate estimate (`estimate.json` beside the config)
  records hourly would-be extended-history bytes and observed
  window time — no filenames — written atomically at most hourly
  and on clean stop, so size estimates work before opt-in. Purge
  deletes it along with RAM history and extended segments.

See `../docs/DESIGN.md` for the full design and `../docs/AUDIT.md`
for the safety audit.
