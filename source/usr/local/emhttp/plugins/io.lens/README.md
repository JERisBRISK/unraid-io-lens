# I/O Lens plugin files

Installed to `/usr/local/emhttp/plugins/io.lens/` by the .txz package.
Daemon binary: `io-lensd` in this directory (static Go, built by
`scripts/build-package.sh`); lifecycle via `/etc/rc.d/rc.io.lens`.
State (RAM only): `/var/local/emhttp/plugins/io.lens/state.json`,
served read-only by `state.php`. Config: `default.cfg` here,
user overrides in `/boot/config/plugins/io.lens/io.lens.cfg`.
See `docs/DESIGN.md` in the repo for provenance labelling and the
opt-in Main tab link injection (`IOLensButtons.page`, default off),
the optional Main tab summary (`IOLensMain.page`, `main_summary`),
and the CSRF-gated daemon restart action in `config.php`.
