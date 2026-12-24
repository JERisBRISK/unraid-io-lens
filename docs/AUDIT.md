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
`io-lens.js`. Audited at `acfaf1c`; fixes below landed after the audit
and are included in the staged build.

Classification: **(a)** additive / own files only, **(b)** design
intent (observation), **(c)** out of intent / destructive risk.

## Verdict

No category-(c) operation exists in the shipped code paths. The daemon
never opens, stats, lists, reads, or writes array/share files; the
only files it writes are its RAM state JSON. Install/remove/config
writes are confined to `io.lens`-namespaced paths. Six fragile spots
were found and hardened (next section); none was destructive as
written, but each relied on an assumption an adversarial review
shouldn't accept.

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
   lines/keys. Non-string CSRF token fails closed cleanly.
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
| SIGUSR1 purge (2026.12.22u) | main.go, snapshot.go, metadata.go | (a) | Clears only the daemon's own accumulated RAM state: history ring, retained metadata list/counts, fid->path caches (mutex-guarded vs watcher goroutines). No files touched; collection continues; no restart. Only config.php sends it, after pid/argv0 verification. |

Not present, verified by grep + read: `os.Open`/`Create`/`WriteFile`
on anything except `/proc/mounts` and the state temp file; no
`os.Stat`/`Lstat` except the smbstatus binary check; no network code
at all (no sockets, no HTTP client, no telemetry); no writes to
`/boot`, `/mnt`, or any share; history is a bounded in-RAM ring
(target 60 min, byte-trimmed on many-disk systems). Browser
Pause is the one exception to server RAM-only history: the frozen
snapshot (filenames, SMB user/client) is stored in that browser's
localStorage until Resume; it is never sent anywhere.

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
| Pre-install block (2026.12.22u): `mkdir -p` RAM state dir, create `update.lock`, `rc.io.lens stop` if present — before upgradepkg | (a) | Lock makes config.php refuse start/stop/restart/purge (409) while fresh (<10 min); rc itself ignores the lock so installer start is never blocked. Stale lock expires by age. |
| `chmod 0755 /etc/rc.d/rc.io.lens`; `rc.io.lens restart`; `rm -f update.lock` (trap EXIT also removes it) | (a) | Our file; starts our daemon; lock released after start or on block exit. |

`/boot` writes total: our cfg dir (config + cached `.txz`) and the
plugin manager's own registration of `io.lens.plg`. Nothing else on
flash is touched.

### Remove (`.plg` remove block)

| Operation | Class | Notes |
|---|---|---|
| Create `update.lock` in RAM state dir, then `rc.io.lens stop` | (a) | Lock gates config.php actions during removal; removed with the RAM dir below. Verified-pid kill only (fix 1). |
| `removepkg io.lens` | (a) | Removes exactly the files the package installed, per Slackware's package record. `name` is a literal in the script. |
| `rm -rf /usr/local/emhttp/plugins/io.lens` | (a) | Literal path, no variables — no empty-var expansion footgun. |
| `rm -f /var/run/io-lensd.pid`; `rm -rf /var/local/emhttp/plugins/io.lens` | (a) | Literal RAM paths. |
| Config + cached package in `/boot/config/plugins/io.lens/` are **kept** | (a) | Deliberate (standard Unraid behaviour); full purge is a manual delete of that one directory, owner's choice. Plugin manager moves the `.plg` to `plugins-removed/`. |

### Web endpoints and pages

| Operation | Class | Notes |
|---|---|---|
| `state.php` reads fixed RAM state path, echoes JSON | (b) | No user input reaches the path; clean JSON 503 when absent. |
| `config.php` GET reads cfg; POST writes cfg | (a) | POST: CSRF token required, `hash_equals` against var.ini, fails closed; whitelist of keys (`enabled`, `interval` restricted to 1/2/5/10, `top`, `main_links`, `main_summary`, colors); all values normalized (fix 4); atomic tmp+rename inside our cfg dir; no path input, so no traversal. |
| `config.php` POST `action=start_daemon|stop_daemon|restart_daemon` | (a), intended | Web-triggered start/stop/restart of our OWN daemon (restart added 2026.12.22j so a changed collection interval can be applied from Settings; start added 2026.12.22o for the daemon-down banner; stop added 2026.12.23p behind a warning dialog with Cancel as the default choice). Same dual-field CSRF + `hash_equals` fail-closed check runs first; `action` is whitelist-mapped (`start_daemon`->`start`, `stop_daemon`->`stop`, `restart_daemon`->`restart`, anything else 400); command is `/etc/rc.d/rc.io.lens <fixed verb>` with no user input interpolated; rc start/stop are idempotent; rc stop only signals a verified-pid daemon (numeric pidfile + argv[0] exactly our binary, identity re-verified before any kill -9) and removes only our RAM pidfile + state.json so views show the stopped state instead of a stale snapshot. No other action exists. |
| `config.php` POST `action=purge_data` (2026.12.22u) | (a), intended | Same dual CSRF fail-closed check; update-lock gate first (fresh lock -> 409 `update_in_progress`, also for start/stop/restart; GET reports the flag read-only, never persisted). Pid from fixed pidfile, numeric + argv[0] exactly our daemon binary (mirrors rc `daemon_pid`), then `posix_kill(SIGUSR1)` (fixed `/bin/kill -USR1 <verified pid>` fallback only if posix missing). No user input reaches the signal. Daemon clears only its own RAM accumulations. |
| `config.php` POST `action=get_file` (2026.12.22x) | (b), intended | Settings file viewer. Same dual CSRF fail-closed check; `file` is an enum (`state`/`config`/`log`/`pidfile`) whitelist-mapped to four fixed paths — no path input exists, so no traversal. Read-only, capped at 2 MiB (log tail, others head) with truncated flag; absent file returns clean `exists:false`. Update lock does not gate reads. Contents already shown in the UI tables, same-origin authenticated session; viewer renders via `textContent` only. |
| Pages poll `state.php`/`config.php` on the same origin | (b) | Only network requests in the UI; no external URLs, CDNs, fonts, or telemetry (the two `http://www.w3.org/2000/svg` strings are XML namespace identifiers, not requests). |
| Full page / tile / Main tab render into their own containers | (a) | All daemon strings inserted via `textContent` — a hostile filename cannot inject HTML/JS. Clipboard writes only on explicit click. |
| Main-links injection (`IOLensButtons.page`) | (b), opt-in | Outputs nothing unless `main_links="yes"` (default off). When on: only on `/Main`, appends an `<a>` beside READS/WRITES cells, never modifies existing values/DOM, duplicate-guarded, fail-silent try/catch, MutationObserver re-annotation after nchan tbody swaps. No Unraid core file is modified. It does `parse_ini_file` of our cfg on each page load (flash read, cached by the OS). |

## What install + remove leaves behind

After remove: `/boot/config/plugins/io.lens/` (config + cached
package) and the `.plg` in `plugins-removed/`. Everything else —
daemon, pages, rc script, RAM state, pidfile — is gone. The array,
shares, other plugins, and Unraid core files are untouched at every
stage.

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

On `feature/extended-history`, retained history is opt-in and
default off. The aggregate size estimate persists on flash at
`/boot/config/plugins/io.lens/estimate.json` (second persistent
file; hourly would-be byte buckets + first/last seen, no
filenames; bounded, validated on load, atomic write at most
hourly and on clean stop; purge deletes it). When enabled, the daemon writes only its own
append-only JSONL segments under a hidden top-level pool
directory (`/mnt/<pool>/.io-lens/history/`, 0700/0600), never
inside a user share, so Mover does not move it to array disks.
Caps are percent-of-pool per day of depth (stops to 0.1%/day,
total = pct/day * depth days, max total floored at 50 MiB,
no byte ceiling); under
cache pressure (free space below the user-set Pressure
Point, default 2% of pool, 0 disables) it prunes oldest
segments down to the guaranteed floor and pauses above it. Purge deletes retained segments.
Pool selection is auto (prefer cache) or a validated logical
pool name; a missing selected pool is unavailable, never a
silent fallback. Retained process/SMB lists are bounded at
5,000 rows each per tick with explicit truncated counts
(live view remains 200). Filenames-off stores aggregates only. Export archives are
generated in the browser; export passwords never leave the tab.
This branch is not released until Jer verifies and approves merge.
