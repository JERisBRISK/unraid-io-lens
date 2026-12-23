# io-lensd

Static Go daemon (built in CI; Unraid ships no Go toolchain).
Read-only: fanotify per mount (fd group for reads/writes, fid group
on disk/cache mounts for rename/create/delete), /proc/diskstats,
/proc/<pid>/io,
smbstatus --json, Docker/VM attribution. Serves aggregated JSON to
the plugin pages from a RAM ring buffer. See ../docs/DESIGN.md.
