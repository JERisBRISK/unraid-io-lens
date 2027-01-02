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
# Per-build unique asset stamp (2026-12-28): pages append it to
# io-lens.js/css URLs. Version alone repeats across same-version
# feature/test builds and tar mtimes are normalized below, so
# browsers (iOS Safari especially) served a previous build's JS
# under an identical URL. Build time + PID/random + content
# hashes make every package build's asset URLs unique.
IOLENS_PLUGIN_DIR="$STAGE/pkg/usr/local/emhttp/plugins/io.lens"
IOLENS_JS_HASH="$(sha256sum "$IOLENS_PLUGIN_DIR/io-lens.js" | cut -c1-8)"
IOLENS_CSS_HASH="$(sha256sum "$IOLENS_PLUGIN_DIR/io-lens.css" | cut -c1-8)"
IOLENS_ASSET_STAMP="$(date -u +%Y%m%d%H%M%S)-$$-$(printf '%04x' "$RANDOM")-${IOLENS_JS_HASH}${IOLENS_CSS_HASH}"
printf '%s\n' "$IOLENS_ASSET_STAMP" > "$IOLENS_PLUGIN_DIR/asset-version.txt"
echo "asset stamp: $IOLENS_ASSET_STAMP"
install -m 0755 "$STAGE/io-lensd" \
  "$STAGE/pkg/usr/local/emhttp/plugins/io.lens/io-lensd"
chmod 0755 "$STAGE/pkg/etc/rc.d/rc.io.lens"
# Slackware package description (install/slack-desc, 11 lines max body).
mkdir -p "$STAGE/pkg/install"
cat > "$STAGE/pkg/install/slack-desc" <<'EOF'
io.lens: io.lens (I/O Lens - why are my disks active?)
io.lens:
io.lens: Live file read/write activity per disk: which files, at what
io.lens: rate, and where requests come from (process or SMB client).
io.lens: Dashboard tile, full page, Main tab, paginated tables, pause,
io.lens: copy/export, optional retained cache-pool history (off by
io.lens: default). Root daemon writes only its own files, no telemetry;
io.lens: sleeping disks stay asleep.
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
# Sorted names, fixed owner/mtime. (Asset stamp above is
# deliberately per-build unique, so package bytes differ per build.)
tar --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime='2026-01-01 00:00:00' \
    -cJf "$DIST/$PKG_NAME" -C "$STAGE/pkg" .
SHA256="$(sha256sum "$DIST/$PKG_NAME" | cut -d' ' -f1)"
MD5="$(md5sum "$DIST/$PKG_NAME" | cut -d' ' -f1)"
PACKAGE_URL="${IOLENS_PACKAGE_URL:-https://github.com/JERisBRISK/unraid-io-lens/releases/download/v${VERSION}/${PKG_NAME}}"
echo "sha256: $SHA256"

echo "== generating plugin/io.lens.plg =="
# Release notes live in plugin/CHANGES.md, grouped by version
# newest first. Future builds add a section at the top; fail
# here if the version being built has no section, so notes
# never silently lump into the previous version. Escape XML
# metacharacters for the .plg CHANGES element.
if ! grep -qF "### ${VERSION} " plugin/CHANGES.md; then
  echo "error: plugin/CHANGES.md has no section for ${VERSION}" >&2
  echo "add a '### ${VERSION} -- YYYY-MM-DD' section at the top" >&2
  exit 1
fi
CHANGES_XML="$(sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' plugin/CHANGES.md)"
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
I/O Lens answers "why are my disks active?" by showing live and
historical file read/write activity per disk: which files, at what rate,
and which process, SMB client, or Mover is responsible. It adds a
dashboard tile, Main tab summary, and a full page under Settings - User
Utilities, with optional extended history on a cache pool and opt-in
Main READS/WRITES links (off by default). Its root daemon never reads or
writes user files, sends no telemetry, and leaves sleeping disks asleep.
</DESCRIPTION>
<CHANGES>
${CHANGES_XML}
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
