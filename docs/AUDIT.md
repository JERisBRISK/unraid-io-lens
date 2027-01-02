# I/O Lens safety audit

Requested by Jer, 2026-12-22, before any install on Erebor: *"audit the
code to ensure it's only additive and not destructive outside of what
the design intent of the plugin."* Erebor holds archival files,
computer backups, and media that in many cases exist only there.
Rule: never delete or modify anything we didn't create without Jer's
explicit permission.

Scope: everything that would run on the server — `daemon/*.go`,
`source/etc/rc.d/rc.io.lens`, `plugin/io.lens.plg` install/remove
blocks, `source/usr/local/emhttp/plugins/io.lens/*.php`, `*.page`,
`io-lens.js`. Originally audited 2026-12-22 at `acfaf1c`; the
hardening fixes below landed after that audit. This document was
updated 2026-12-24 for the current `feature/extended-history`
branch (code at `7fd5af0`, extended history unmerged/unreleased),
so the mutating-operation inventory below covers the retained
history, filename-policy, explorer/export, pop-out, and
diagnostics code on that branch, not only the original audit
point.

Classification: **(a)** additive / own files only, **(b)** design
intent (observation), **(c)** out of intent / destructive risk.

## Verdict

No category-(c) operation exists in the audited code paths. The daemon
never opens, stats, lists, reads, or writes array/share file contents.
Its writes are confined to its own RAM state/log/pidfile, the flash
aggregate estimate, and — only when the user opts in — retained-history
segments in its hidden cache-pool directory. Install/remove/config
writes are confined to `io.lens`-namespaced paths. Six fragile spots
were found and hardened (next section); none was destructive as
written, but each relied on an assumption an adversarial review
shouldn't accept.

## Verification — what was actually observed

Feature-branch builds were installed on Erebor iteratively by Jer
and live-tested there through successive rounds of feedback —
that is real-server exercise of the branch as it evolved, not a
single clean-room pass over the final tree. PHP lint was run on
Erebor after PHP changes. Specifically observed live: the setup
wizard's aggregate-existing-history flow including the
pre-aggregate download offer, and capture-off (`capture_filenames`
off) SMB rows rendering redacted with client/user/share identity
preserved.

Not claimed here: that all merge gates are complete, a
clean/fresh-server install, array stop/start behaviour, a
no-cache-pool system, or spun-down-disk restart behaviour. Those
remain open verification items (array-stop and spun-down-restart
live tests in particular still await explicit owner approval;
see P0 readiness below), and this audit's safety conclusions rest
on the code inventory below, not on those unrun tests.

## Hardening fixes from this audit

1. **rc stop pid identity** (`rc.io.lens`): was a substring grep for
   `io-lensd` in `/proc/<pid>/cmdline` — a reused pid running e.g.
   `less /var/log/io-lensd.log` would have matched and been killed.
   Now: pidfile contents must be numeric, and argv[0] must equal
   exactly `/usr/local/emhttp/plugins/io.lens/io-lensd`; the same
   check is re-run before any `kill -9`.
2. **Daemon `-state` path** (`daemon/snapshot.go`): serve mode now
   refuses any state path outside
   `/var/local/emhttp/plugins/io.lens/` or `/tmp/` (RAM only), so a
   stray argument can never make the root daemon overwrite a file on
   the array or flash. Unit-tested, including `..` traversal.
3. **Flag/config validation**: daemon rejects `interval` outside
   1..3600 (0 would panic the ticker), `top` outside 1..1000,
   negative `seconds`. `rc.io.lens` accepts digits-only
   `interval`/`top` from cfg with range checks; cfg values are never
   sourced or evaluated by the shell.
4. **config.php output normalization**: every value written is
   normalized (yes/no, clamped ints), including values read back from
   an existing hand-edited cfg, so cfg contents can't inject extra
   lines/keys. Non-string CSRF token fails closed cleanly. The
   filename-detail keys follow the same rule: a missing
   `capture_filenames` defaults to yes and preserves
   `retained_filenames`; the invalid `capture_filenames=no` +
   `retained_filenames=yes` combination is normalized to retain
   off, never by silently turning live capture on.
5. **Package directory modes** (`scripts/build-package.sh`): the
   staged tree inherited workspace directory modes (2770); a root tar
   extraction could have applied those to existing system directories
   (`/`, `/etc`, `/usr/local/emhttp/plugins`). The build now
   normalizes all directories to 0755 and files to 0644 (daemon and
   rc script 0755) before packing. Found by listing the staged
   `.txz` during this audit.
6. **smbstatus exec path** (`daemon/smb.go`): prefers absolute
   `/usr/bin/smbstatus` (verified on Unraid 7.2.9) over PATH lookup.
   Also: repeated state-write errors are logged once per distinct
   error so a persistent failure can't fill the RAM log.

## Every mutating operation

### Daemon (`io-lensd`, root)

| Operation | Where | Class | Notes |
|---|---|---|---|
| `fanotify_init` + `FAN_MARK_FILESYSTEM`/`FAN_MARK_MOUNT` marks on discovered `/mnt/*` mounts | fanotify.go | (b) | Observation only; mask has no permission events, so the daemon can never gate or block file access. Marking a mount does not read it; sleeping disks are not woken by the mark itself. |
| Read event fd path via `os.Readlink("/proc/self/fd/N")`, then close fd | fanotify.go | (b) | Never opens the event file. This is the core guarantee: no array file is ever opened/stat'ed/listed by the daemon. |
| Second fanotify group `FAN_REPORT_DFID_NAME_TARGET`, marks `FAN_RENAME\|CREATE\|DELETE` on disk/cache mounts only (never shfs) | metadata.go | (b) | Observation only, no permission events. Mounts refusing fid marks are skipped fail-silent. Bounded: 50 retained events, 512-entry fid cache. |
| `open_by_handle_at(O_PATH)` on parent-directory handles + `/proc/self/fd` readlink, then close | metadata.go | (b) | Path resolution only; O_PATH cannot read contents. Never opens/stats/lists the renamed/created/deleted file itself. |
| Read `/proc/mounts`, `/proc/diskstats`, `/proc/<pid>/comm`, `cmdline`, `io` | disks.go, proc.go | (b) | RAM filesystems only. `io` read only for pids fanotify reported. |
| Scan `/proc/*/comm`+`cmdline` for Mover/shfs; `Readlink` shfs `/proc/<pid>/fd/*` + read `fdinfo` flags, once per window only while Mover runs | mover.go | (b) | Names in-flight Mover copies from shfs open fds (.partial dest pairing). Readlink only — never opens/stats/lists the files; sleeping disks not woken. Bounded: shfs pids only, 8192 fd scan cap, 16 files. |
| Read `/var/local/emhttp/disks.ini` | disks.go | (b) | RAM; disk naming/spundown flags. |
| Exec `smbstatus --json` (absolute path, fixed argv, no shell, 3s timeout) | smb.go | (b) | Read-only Samba query. |
| `MkdirAll` state dir, `CreateTemp` + `Rename` state JSON, `Remove` temp on error | snapshot.go | (a) | Path confined by `validateStatePath` to plugin RAM dir or `/tmp`. Atomic replace of our own state file only. |
| Print to stdout/stderr (→ `/var/log/io-lensd.log` via rc) | main.go | (a) | RAM log; error dedupe prevents unbounded growth. |
| Signal handling SIGINT/SIGTERM | main.go | (b) | Clean exit; watcher fds closed by defer. |
| SIGWINCH aggregate existing history | main.go, retained.go | (a), intended rewrite | Reducing filename detail (see contextual policy below) rewrites only I/O Lens extended-history segments + RAM batch to aggregates (file paths/filenames/directories removed; timestamps/disks/shares/sources/process-PID/metadata/SMB client-user-share-PID-access counts preserved), including stored segments left while extended history is off, which stay reachable for aggregate/purge. Turning live capture off additionally scrubs filename detail from daemon RAM (history, live metadata, fid cache). All temp segments fsynced before any same-directory rename; failure leaves originals, removes temps, records aggregate_error, and blocks finalizing the switch. Startup under an aggregate policy finishes a crash-interrupted switch before first tick. Only config.php sends it, after pid/argv0 verification and update-lock gate. |
| SIGUSR1 accumulated purge / SIGUSR2 extended-only purge | main.go, snapshot.go, metadata.go, retained.go | (a), intended deletion | SIGUSR1 clears daemon RAM history, live metadata list/delta queue/counts, and fid caches, and deletes only I/O Lens extended-history segment files in its validated hidden pool directory plus flash/legacy estimate files. SIGUSR2 deletes only those segment files and clears the extended-history RAM batch and queued retained metadata deltas; RAM history, live metadata/counts, fid caches, estimate, and settings remain. Collection continues; no restart. Only config.php sends either signal, after pid/argv0 verification and update-lock gate. If the selected pool is absent, on-disk segments cannot be deleted until it returns. |
| Retained-history segment writes/pruning (opt-in, default off) | retained.go | (a), intended | Append-only JSONL under `/mnt/<selected-pool>/.io-lens/history/` (0700/0600), never inside a user share, so Mover does not move it to array disks. RAM batch flushes every 15s or 256 KiB; fsync every 60s and on rotation/purge/clean stop; crash/power loss can lose roughly the last minute. Per-day caps scale with depth; Pressure Point pruning deletes oldest own segments down to guaranteed floor and pauses above it. Own `.io-lens/` events excluded from attribution. Missing selected pool is unavailable, never silent fallback. |
| Aggregate estimate flash write | retained.go | (a) | `/boot/config/plugins/io.lens/estimate.json`: hourly would-be retained byte buckets + observed window seconds + first/last seen, no filenames. Bounded/validated, atomic temp+rename, at most hourly and on clean stop, loaded whether retained history is enabled or a pool exists. Accumulated purge deletes it; extended-history-only purge leaves it. |
| Aggregation overflow accounting | aggregate.go | (b) | 20,000 distinct `(mount,path,pid)` entries/window cap remains; refused activity aggregates by disk/process/directory with strict group/directory/hash bounds and explicit lower-bound flags, shown in Diagnostics and retained records. With `capture_filenames=no` the scrub runs at the aggregation boundary, so overflow groups are disk/process/PID with directory redacted and no directory stored; paths are handled only transiently while an event is classified. |

Not present: network code (no sockets, no HTTP client, no telemetry)
and no daemon writes outside its own RAM state/log/pidfile, flash
estimate, and opt-in retained segment directory. It never writes to
shares or array disks for retention, and never opens/stats/lists user
files. Default history is a bounded in-RAM ring (target 60 min,
byte-trimmed on many-disk systems); points also carry bounded
diagnostics counters (fanotify overflows/dropped/noise, events
by mount, metadata by type — counts and mount paths already in
the snapshot, no new data classes); retained history persists only
when enabled. Browser Pause stores the frozen snapshot in that
browser's localStorage until Resume — in a full-detail live mode
that includes filenames and SMB user/client; under Aggregates
everywhere it holds only aggregates, and turning live capture off
scrubs any existing Pause snapshot so no frozen full-detail copy
survives. It is never sent anywhere. Export archives are
generated in the browser; passwords never leave the tab.

Residual notes: event channel is bounded (8192); under extreme load
watcher goroutines block and the kernel coalesces/overflows — counts
degrade, nothing is harmed. A pre-planted symlink inside the state
dir could redirect the state write, but planting it requires root
already; accepted.

### Lifecycle (`rc.io.lens`)

| Operation | Class | Notes |
|---|---|---|
| `mkdir -p /var/local/emhttp/plugins/io.lens` | (a) | RAM state dir. |
| `nohup io-lensd -serve -state <RAM path> >> /var/log/io-lensd.log &`, write pidfile `/var/run/io-lensd.pid` | (a) | Fixed argv; cfg values digits-only validated. |
| `kill <pid>`, grace 5s, re-verify, `kill -9 <pid>` | (a) | Only a pid whose argv[0] is exactly our binary (fix 1). |
| `rm -f /var/run/io-lensd.pid` | (a) | Literal path. |
| Read cfg (`grep`, never `source`) | (b) | A malicious cfg cannot execute code. |

### Install (`.plg` + package)

| Operation | Class | Notes |
|---|---|---|
| Plugin manager downloads `.txz` to `/boot/config/plugins/io.lens/` (or skips download if the file already exists there with matching SHA256/MD5 — verified in the Dynamix plugin script on Erebor) | (a) | Package cache in our cfg dir; hash-verified either way. |
| `upgradepkg --install-new --reinstall` extracts the `.txz` to `/` | (a) | Package contains only `usr/local/emhttp/plugins/io.lens/*`, `etc/rc.d/rc.io.lens`, `install/slack-desc` (verified by listing the staged `.txz`). `--reinstall` overwrites only those same paths. No symlinks, no absolute-path entries, no install scripts in the package (`doinst.sh` absent). |
| `mkdir -p /boot/config/plugins/io.lens`; `install default.cfg` **only if cfg absent** | (a) | Never overwrites an existing user config. |
| Pre-install block (2026.12.22u, revised 2026.12.24c): `mkdir -p` RAM state dir, create token `update.lock` with a 10-minute watchdog that clears it if install never reaches post-install — before upgradepkg; the daemon is deliberately **not** stopped before the package download, so a failed download/hash leaves the old daemon running | (a) | Lock makes config.php refuse start/stop/restart/purge/aggregate (409) while fresh (<10 min); read-only actions are exempt (see Web endpoints). rc itself ignores the lock so installer start is never blocked. Stale lock expires by age. |
| `chmod 0755 /etc/rc.d/rc.io.lens`; `rc.io.lens restart`; `rm -f update.lock` (trap EXIT also removes it) | (a) | Our file; starts our daemon; lock released after start or on block exit. |

`/boot` writes total: our cfg dir (config, aggregate estimate, and
cached `.txz`) and the plugin manager's own registration of
`io.lens.plg`. Nothing else on flash is touched.

### Remove (`.plg` remove block)

| Operation | Class | Notes |
|---|---|---|
| Create `update.lock` in RAM state dir, then `rc.io.lens stop` | (a) | Lock gates config.php actions during removal; removed with the RAM dir below. Verified-pid kill only (fix 1). |
| `removepkg io.lens` | (a) | Removes exactly the files the package installed, per Slackware's package record. `name` is a literal in the script. |
| `rm -rf /usr/local/emhttp/plugins/io.lens` | (a) | Literal path, no variables — no empty-var expansion footgun. |
| `rm -f /var/run/io-lensd.pid`; `rm -rf /var/local/emhttp/plugins/io.lens` | (a) | Literal RAM paths. |
| Config, estimate, cached package, and retained segments are **kept** | (a) | Deliberate: reinstall preserves settings/history. Full removal requires purge first or manual deletion of `/boot/config/plugins/io.lens/` and the pool `.io-lens/history/` directory. Plugin manager moves the `.plg` to `plugins-removed/`. |

### Web endpoints and pages

| Operation | Class | Notes |
|---|---|---|
| `state.php` reads fixed RAM state path, echoes JSON | (b) | No user input reaches the path; clean JSON 503 when absent. |
| `config.php` GET reads cfg; POST (no `action`) writes cfg | (a) | POST: dual-field CSRF, `hash_equals` against var.ini, fails closed. Complete persisted-key whitelist, grouped: daemon/display (`enabled`, `interval` restricted to 1/2/5/10, `top` clamped 1–100, `main_links`, `main_summary`); colors (`color_preset` incl. saved-preset form, `color_read`, `color_write` strict `#rrggbb`, `custom_presets_b64` — POST input `custom_presets`, validated name/color list, max 12); remembered UI prefs (`viewer_wrap`, `viewer_autorefresh`, `viewer_open`, `viewer_file` enum state/config/estimate/log/pidfile/retained, `table_sorts`, `page_sizes`, `table_columns` (table/column whitelist, widths 48..1600px, duplicate time spellings excluded), `graph_type`, `graph_span`, `section_states` — each shape/enum-whitelist validated); extended history + filename policy (`retained_enabled`, `retained_depth_hours` stepped whitelist, `retained_min_pct`, `retained_max_pct`, `retained_pressure_pct` — stepped whitelists, `capture_filenames`, `retained_filenames`, `retained_pool` = `auto` or `[A-Za-z0-9_-]{1,64}`). Nothing else is written: GET additionally reports read-only `update_in_progress` and `data_files` (fixed-path stat sizes + identity-verified pid), which are never persisted. All values normalized (fix 4); atomic tmp+rename inside our cfg dir; no path input, so no traversal. A plain config-key POST is not update-lock gated (only the mutating actions below are). |
| `config.php` POST `action=start_daemon|stop_daemon|restart_daemon` | (a), intended | Web-triggered start/stop/restart of our OWN daemon (restart added 2026.12.22j so a changed collection interval can be applied from Settings; start added 2026.12.22o for the daemon-down banner; stop added 2026.12.23p behind a warning dialog with Cancel as the default choice). Same dual-field CSRF + `hash_equals` fail-closed check runs first; `action` is whitelist-mapped (`start_daemon`->`start`, `stop_daemon`->`stop`, `restart_daemon`->`restart`, anything else 400); command is `/etc/rc.d/rc.io.lens <fixed verb>` with no user input interpolated; rc start/stop are idempotent; rc stop only signals a verified-pid daemon (numeric pidfile + argv[0] exactly our binary, identity re-verified before any kill -9) and removes only our RAM pidfile + state.json so views show the stopped state instead of a stale snapshot. The complete POST `action` whitelist is exactly: `start_daemon`, `stop_daemon`, `restart_daemon`, `purge_data`, `purge_extended_history`, `aggregate_extended_history`, `retained_download`, `retained_query`, `retained_disk_series`, `retained_suggest`, `migrate_sparse`, `migrate_sparse_report`, `get_file` — anything else is 400 `bad_action`. |
| `config.php` POST `action=purge_data` / `action=purge_extended_history` / `action=aggregate_extended_history` | (a), intended deletion/rewrite | Same dual CSRF fail-closed check; update-lock gate first (fresh lock -> 409 `update_in_progress`, likewise for start/stop/restart; GET reports the flag read-only, never persisted). The read-only actions are lock-exempt: `get_file`, `retained_query`, `retained_disk_series`, `retained_suggest`, `migrate_sparse_report`, and `retained_download` run during an update, since reading cannot fight the installer. `migrate_sparse` is update-lock gated like the other mutating actions. Pid from fixed pidfile, numeric + argv[0] exactly our daemon binary (mirrors rc `daemon_pid`), then `posix_kill` SIGUSR1 (accumulated purge), SIGUSR2 (extended-only purge), or SIGWINCH (aggregate existing extended history to filename-free aggregates) — fixed `/bin/kill -USR1|-USR2|-WINCH <verified pid>` fallback only if posix missing. No user input reaches the signal. Accumulated purge clears RAM history/live metadata/fid cache and deletes only extended-history segment/estimate files; extended-only purge deletes only segment files and clears its RAM batch/queued retained metadata deltas; aggregate rewrites only own segments/RAM batch (see daemon SIGWINCH row). Settings remain in all three. |
| `config.php` POST `action=get_file` | (b), intended | Settings file viewer. Same dual CSRF fail-closed check; `file` enum (`state`/`config`/`estimate`/`log`/`pidfile`/`retained`) whitelist-maps to those own fixed paths or a bounded retained segment manifest — no arbitrary path input, so no traversal. Retained path comes only from daemon state and must match the hidden pool history shape. Read-only, capped at 2 MiB (log tail, others head) with truncated flag; absent file returns clean `exists:false`. Viewer renders via `textContent` only. |
| `config.php` POST `action=retained_query` / `action=retained_disk_series` | (b), intended | Retained explorer/export-range query (chronological cursor walk for export; page/sort/count mode for the explorer) and disk-activity time-bucket aggregate. Dual CSRF; table/filter/cursor/page/sort/direction/range/bucket inputs strictly validated (page 1..1000000, sort key shape-checked, series range capped at 31 days, buckets 60/120/240/360, disk filter is a comma list of at most 64 shape-checked, deduplicated names (legacy single `disk` accepted and unioned; empty entries or an over-cap list are rejected, never trimmed), series aggregates at most 64 disks); retained directory only from daemon state matching `^/mnt/[A-Za-z0-9_-]+/.io-lens/history$`, non-symlink, realpath-checked; `source=ram` (Snapshots selection, last hour) reads only the fixed tmpfs literal `/var/local/emhttp/plugins/io.lens/ram-history` through the same segment validation, and any other source value is 400 `bad_source`; correlation filter is exact/prefix over the decorated row ID (400 `bad_correlation_id` on bad shape); segment names shape-checked and non-symlink. All stream line-by-line and never load a whole range into memory: cursor query caps at 10,000 records / 16 MiB / 2.5s per request with resumable truncated-scan cursors; paged sort/count and series aggregate cap at 400,000 records / 1 GiB / 12s (sized for 7 days at 2s). Paged mode counts every matching row, keeps only row locators (page window for chronological sorts, at most 250,000 locators for other sorts, then fetches just the requested page), returns sort_truncated with exact totals past the locator cap, and complete=false when a scan cap makes totals cover the scanned prefix only; series returns complete=false with scanned_through likewise. Partial data is labelled, never silent. Rows are normalized to one schema per table (aggregate/detail, unified disks[]/sources[], share identity, direction split from the directory flag; legacy aggregate-list plus derived-row records emit only the list, never double-counted) and decorated with stored-UTC time facts (`time_utc`, `time_kind` event/capture_window, window bounds, capture instant, correlation ID with labelled legacy fallback for old records, metadata event sequence) — no record_time/time_unix fields; the correlation ID contains only boot time, a random boot suffix, and a sequence number (no hostname/user/IP/filename), and no telemetry or network behavior changes; paged mode also returns dataset-wide detail {aggregate, full} counts, and sort keys are the displayed column ids with legacy spellings (time/record_time/time_unix/disk/source/aggregate) sorting by the same normalized values, unknown identity last. Mixed aggregate/full rows are labelled aggregate true/false; when the applicable filename policy says aggregate (capture off, or retain off for extended records), query/export collapse full rows to aggregates so a pending/failed in-place transform cannot leak. Series responses for ranges ending in the past cache in plugin-owned tmpfs (/var/local/emhttp/plugins/io.lens/series-cache, 0700 dir, 0600 files, newest 12 exact + 8 latest, 6-hour fresh TTL, 7-day stale cap): disk rates only, no filenames, keyed by parameters plus a sealed-segment fingerprint (name/size/mtime; index size excluded so backfill does not invalidate) so purge/prune/compaction miss, and the stale latest entry is rejected when no cached segment name survives (purge). Deferrable first-page requests (deferrable/revalidate strictly 0|1) serve stale/deferred instead of a synchronous multi-hour aggregation; a global compute flock plus per-key stampede flock serialize aggregation. Sealed segments may fold daemon minute summaries from the fixed tmpfs literal /var/local/emhttp/plugins/io.lens/minute-summaries/<segment>.json (segment name shape-checked, non-symlink, size-capped; NDJSON header must match dir/segment/size/mtime exactly or the segment falls back to index/scan; disk rates only). Otherwise read-only. |
| `config.php` POST `action=retained_download` | (b), user-initiated | Streams manifest + raw segment JSONL as a tar stream that the browser fetches and repackages through the usual export dialog (.zip / .tar.gz / ZIP AES password; password never leaves the tab) for the pre-aggregate download offer; not a direct user-facing .tar download. Dual CSRF; same validated directory/segment checks as retained_query; no path input; segment count bounded; sizes snapshotted, shrink zero-padded to keep tar valid. Contents can contain filenames/share/user/IP — this is the explicit pre-aggregate download offered before a reduction in detail — served only to the authenticated session that asked. Read-only. |
| `config.php` POST `action=migrate_sparse` / `action=migrate_sparse_report` | (a), intended rewrite | Same dual CSRF fail-closed check. `migrate_sparse` is update-lock gated; mode whitelist is exactly `dry-run` or `apply`, and apply additionally requires the exact `confirm=migrate-sparse` value, revalidated by the daemon from the request file. PHP writes only the fixed plugin tmpfs request file (atomic tmp+rename); the daemon polls that fixed path, skips the active segment, verifies differential equivalence before/after each temp rewrite, preserves mtime, fsyncs, and renames with a counted `.pre-sparse.bak` backup for rollback. Backups retain pre-migration filename detail until prune/purge/aggregate/operator cleanup and have no silent expiry. `migrate_sparse_report` is read-only and returns only the fixed-path compaction report. No user input reaches a filesystem path. |
| Browser copy/export | (a), user-initiated | Copy view, Export table, Export snapshot, and retained Export range generate TSV/CSV/ZIP/tar.gz in the browser. ZIP password uses WinZip AES-256; password never leaves the tab, archive filenames remain visible, tar.gz is plain. Formula-injection guard and privacy warning included. No server write. |
| Section pop-outs; color preview; screenshots/preview harness | (a), browser only | Pop-out buttons `window.open` the same full page as `?popout=<section>` (every section except Support; unknown values fall back to the full page) and the pop-out window shows only that section plus the pause/status bar — no server write, no new endpoint; it polls `state.php`/`config.php` like any other view, and Pause state is the shared browser localStorage snapshot. Settings color Preview is a live in-browser swatch (persisting happens only through the normal whitelisted config POST on change). Repo screenshots and the `preview/` harness use synthetic sample data, are not installed by the package, and never talk to a plugin server. |
| Pages poll `state.php`/`config.php` on the same origin | (b) | Only network requests in the UI; no external URLs, CDNs, fonts, or telemetry (the two `http://www.w3.org/2000/svg` strings are XML namespace identifiers, not requests). |
| Full page / tile / Main tab render into their own containers | (a) | All daemon strings inserted via `textContent` — a hostile filename cannot inject HTML/JS. Clipboard writes only on explicit click. |
| Main-links injection (`IOLensButtons.page`) | (b), opt-in | Outputs nothing unless `main_links="yes"` (default off). When on: only on `/Main`, appends an `<a>` beside READS/WRITES cells, never modifies existing values/DOM, duplicate-guarded, fail-silent try/catch, MutationObserver re-annotation after nchan tbody swaps. No Unraid core file is modified. It does `parse_ini_file` of our cfg on each page load (flash read, cached by the OS). |

## What install + remove leaves behind

After remove: `/boot/config/plugins/io.lens/` (config, estimate, and
cached package), any opt-in retained segments in the pool
`.io-lens/history/`, and the `.plg` in `plugins-removed/`. Everything
else — daemon, pages, rc script, RAM state, pidfile — is gone. The
array, shares, other plugins, and Unraid core files are untouched.

## P0 readiness (2026.12.24a)

- Mount/roster reconciliation every 5s from `/proc/self/mountinfo`
  (fallback `/proc/mounts`) + `disks.ini`: watchers are added/removed
  as the array, pools, exclusive shares, and unassigned devices come
  and go; zero mounts keeps the daemon alive. Diagnostics lists each
  mount's class, logical name, watch/metadata mark kind, and degraded
  reason. Duplicate superblock views (binds, subvolumes, exclusive
  shares) are not watched separately, avoiding double-reporting.
- Metadata parent resolution no longer holds a mount fd (which could
  make array unmount return EBUSY): the mount directory is opened on
  demand per cache miss and closed immediately.
- Bounded busy-system behavior: 20,000 distinct aggregation entries
  per window with a visible sampled-out counter, process-label cache,
  `smbstatus` refreshed off the drain path at most every 5s,
  Processes/SMB rows capped at 200 with truncation counters, history
  byte-bounded. Array-stop and spun-down-restart live tests remain
  pending explicit owner approval; they were not run for this build.

## Feature branch: extended history (unreleased)

On `feature/extended-history`, retained history is opt-in and default
off. The aggregate size estimate persists on flash at
`/boot/config/plugins/io.lens/estimate.json` (second persistent file;
hourly would-be byte buckets + first/last seen, no filenames; bounded,
validated on load, atomic write at most hourly and on clean stop;
purge deletes it). When enabled, the daemon writes only its own
append-only JSONL segments under a hidden top-level pool directory
(`/mnt/<pool>/.io-lens/history/`, 0700/0600), never inside a user
share, so Mover does not move it to array disks. Samples flow RAM
aggregation window -> bounded RAM batch -> segment, flushing every
15 seconds or 256 KiB; fsync every 60 seconds and on rotation, purge,
and clean stop, so crash/power loss can lose roughly the last minute.
Caps are percent-of-pool per day of depth (stops to 0.1%/day, total =
pct/day * depth days, max total floored at 50 MiB, no byte ceiling).
Under cache pressure (free space below the user-set Pressure Point,
default 2% of pool, 0 disables) it prunes oldest own segments down to
the guaranteed floor and pauses above it. Pool selection is Auto
(prefer cache) or a validated logical pool name; a missing selected
pool warns visibly, disables historical capture, and never silently
falls back. A setup wizard applies the same settings as the direct
sliders. Retained records carry every attributed file row subject to
the 20,000-entry aggregation cap plus overflow aggregates, metadata
per-tick deltas, and full process/SMB lists bounded at 5,000 each with
explicit truncated counts. Filename detail follows the contextual
three-state policy: Aggregates everywhere (`capture_filenames=no`,
`retained_filenames=no`), Full detail live with aggregates in
extended history (capture on, retain off), or Full detail
everywhere (both on); capture off with retain on is invalid and
normalizes to retain off, and a config missing `capture_filenames`
defaults capture to yes while preserving `retained_filenames`.
Settings always offers Capture filenames in live history (usable
with no pool and extended history off); Retain filenames is enabled
only with extended history enabled and a pool available, and is
disabled with an explanation when live capture is off — asking to
retain while capture is off confirms that live capture also turns
on. With capture off, the daemon scrubs at the aggregation
boundary: paths from fanotify, metadata resolution, `smbstatus`,
and Mover fd pairing are transient classification inputs only, and
filename/directory detail never reaches RAM history, live
metadata, SMB/process views, Mover naming, overflow groups,
retained records, or exports from them; share/client/user/
source/access/PID identity remains. Wizard Step 3
shows the three states as cards; Step 3.b appears on any reduction
in detail, offers the raw-segment download first when stored
detail exists, then aggregates existing extended history in place
(including segments stored while extended history is off, which
remain aggregate/purge reachable); capture-off live file
fields render `[REDACTED]` in the preserved table/tile/graph
shapes, collapsed by disk/direction/share/source (SMB by
client/user/share/PID/access, metadata by disk/type/source/PID),
with Capture/Retain tooltip guidance as applicable;
turning capture off with retain
on ends with both off and RAM/Pause detail scrubbed. Increasing
detail affects only new records; existing aggregates cannot
recover filenames and mixed rows stay labelled.
Explorer query is server-side paged sort/count with strict scan and
locator caps (cursor walk retained for chronological export);
explorer columns are the normalized schema above (Correlation
then one Time column, unified Disk/Sources, all-aggregate badge versus mixed-only
Detail column, all-empty/duplicate/internal columns hidden), with
copy/export matching the displayed columns and jsdom + php-parser
schema tests under tests/;
export-by-range and snapshot export are browser-generated, with ZIP
WinZip AES-256 password support and passwords never leaving the tab.
Purge deletes retained segments and estimate statistics while settings
remain. This branch is unmerged and unreleased until Jer approves
merge. Verification status is as stated in the Verification
section above: iterative live installs/testing on Erebor by Jer,
PHP lint on Erebor after PHP changes, and the wizard
aggregate/download and capture-off SMB behaviour observed live —
with no claim that all merge gates, a clean server, array stop,
or a no-pool system have been verified.

## Feature branch: history sidecar index (unreleased)

On `feature/history-index`, sealed extended-history and RAM-ring
segments get a daemon-written columnar sidecar index
(`<segment>.jsonl.idx`, same hidden directory, 0600, tmp+fsync+
rename+directory fsync). An index containing filenames is
exactly as sensitive as its segment: same directory and
permissions, counted toward caps/pressure/Accumulated readout,
pair-deleted on prune and both purges, orphan-swept, deleted
before aggregate-in-place renames (so a crash cannot leave a
full-detail index beside aggregate segments) and rebuilt by
bounded backfill, excluded from the existing-history download,
listed in the retained manifest, never on flash, and skipped
when it would exceed 50% of segment bytes. Aggregate-policy
segments store aggregate row sets with no filename dictionary
to leak; query-time aggregate enforcement remains the privacy
backstop while a switch is pending. PHP validates header
(segment name/size/mtime), payload size and per-chunk CRCs, non-symlink
regular file, and shape bounds before use; any mismatch falls
back to scanning that segment, the active tail always scans,
and page rows are fetched from JSONL by locator, so a torn or
stale index cannot produce wrong rows. Building is a paced,
single-flight background job across RAM and Extended History:
rotation/backfill enqueue, the builder yields cooperatively
and defers under system load, and purge/aggregate/prune
invalidation prevents a racing build from recreating a
filename-bearing sidecar after deletion. Indexing progress
stats (sealed/indexed/remaining segments, records, bytes,
queued/building, measured ETA only) are read-only counters. Rollback to a
pre-index plugin ignores `.idx` files and leaves them beside
the segments until purged (same sensitivity, same directory,
no new exposure); release notes must say so. Format v2 token chunks contain
the same filename/identity detail as their segment and detail
set, inside the same 0600 sidecar, so purge/aggregate/
download/cap coupling covers them unchanged. The
`retained_suggest` endpoint is dual-CSRF, read-only, bounded
(prefix/limit/deadline), reads only the detail set the query
would use, never suggests `[REDACTED]`, and returns values
already visible to the authenticated session through query.
Its bounded active-tail/unindexed scan reads the same segment
files query would scan, writes no cache, and applies the same
range/disk/filter/correlation/detail predicates.
Search grammar evaluation is exact against decorated rows;
index/token candidates cannot create rows. Regex terms are
rejected in v1 rather than evaluated by PHP's backtracking
PCRE engine; a future RE2 path needs its own IPC/audit design.
