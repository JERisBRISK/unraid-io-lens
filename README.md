# I/O Lens for Unraid

**Why are my disks active?** I/O Lens shows live file read/write activity
on your Unraid array, pools, cache, and unassigned devices — which files,
on which disk, at what rate, and where the requests are coming from
(process, Docker container, VM, or SMB client).

> Status: early development. Not yet installable. Design notes live in
> [docs/DESIGN.md](docs/DESIGN.md).

## What it will show

- **Dashboard tile** with per-disk read/write rates and the current
  heaviest reader and writer.
- **Full page** under Settings → User Utilities: disk cards (two columns) beside a large
  expanded graph of the selected disk — time × IOPS (MB/s toggle),
  60-minute history, click a card to switch, hover to see which
  files were active at that moment — plus ranked Heaviest Reads / Heaviest Writes tables,
  activity grouped by disk, and a Metadata events list — renames
  (old → new), creates, and deletes with disk and source, so bulk
  renames stop looking like unexplained disk grinding. Mover
  copies are named too (from shfs open fds — Mover's server-side
  copy generates almost no file events), with an honest gap label
  when a copy can't be named.
- **Main tab summary** (optional, Settings toggle) plus opt-in
  **Main tab links** beside the READS/WRITES values, jumping to the
  full page filtered to that disk.
- **Pause and click-to-copy** everywhere: pause the live views
  (one View refresh rate governs tile, Main summary, and full page),
  then copy a cell, a row, or a whole table for sharing. Daemon
  collection interval (1/2/5/10s) is a separate Settings slider,
  applied via an explicit daemon restart.

## How it works

A small read-only daemon fuses fanotify file events (per mount, no
per-directory watches; a second directory-entry group per disk/cache
mount captures rename/create/delete), `/proc/diskstats` per-device rates,
per-process byte counters from `/proc/<pid>/io`, and source enrichment
(Docker/VM identity, `smbstatus --json` for SMB clients). Numbers are
labelled Measured / Attributed / Estimated — I/O Lens would rather
show its confidence than fake precision.

History is kept in RAM only. The daemon never stats, lists, or reads
array files, so sleeping disks stay asleep. No telemetry, no network
calls. The only process it can restart is its own daemon, from
Settings, CSRF-gated, to apply a collection-interval change.

## Requirements

Unraid 7.2 or newer (responsive dashboard tile structure).

## License

MIT — see [LICENSE](LICENSE).
