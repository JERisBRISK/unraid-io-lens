# Plugin packaging

`scripts/build-package.sh [VERSION]` builds the static daemon
(`go vet` + `go test` + CGO-free build), assembles
`dist/io.lens-<VERSION>-x86_64-1.txz` from `../source`, and
regenerates `io.lens.plg` here. Building publishes nothing — cutting
a release is a separate, deliberate step (see
`../docs/PUBLISHING.md`).

## Changelog and version gate

Release notes live in `CHANGES.md` in this directory, grouped by
version, newest first. Work in progress accumulates under the
`### Unreleased - feature/extended-history` section at the top. The
build **fails if `CHANGES.md` has no `### <VERSION> ` section** for
the version being built, so at release time the Unreleased section
is renamed to the dated release version first and its notes never
silently lump into the previous version. The whole changelog is
XML-escaped into the `.plg` `<CHANGES>` element.

Versions are Unraid date versions (`YYYY.MM.DD` plus an optional
single trailing letter) and compare **lexically**: every published
version must sort strictly after the previous one (latest public:
2026.12.24e on `main`). Never use two trailing letters.

## Feature-branch builds

Do not bump the public version, changelog release section, or the
`main` `.plg` on a feature branch. Local test packages for Jer's
Erebor testing are built at the **same version as the public
release** and installed from staged files verified by hash — never
by pointing the public `.plg` at an unreleased asset, and never
tagged or released. `IOLENS_PACKAGE_URL=<url-to-txz>` can point a
test `.plg` at a privately hosted copy; the default package URL is
the GitHub release asset `releases/download/v<VERSION>/...`.

## Release (CI)

`.github/workflows/release.yml` is the release path: Jer pushes a
`v<VERSION>` tag (that push is the publish decision), CI validates
the tag format, builds with `scripts/build-package.sh <VERSION>`,
creates/updates the GitHub release with the `.txz` asset, then
copies the regenerated `io.lens.plg` — whose SHA256/MD5 were
computed from that exact CI-built `.txz` — onto `main` and pushes
if changed. Asset first, `.plg` sync second, so `main` never points
at a missing download; re-running is idempotent. The `.plg`'s
`pluginURL` is the raw GitHub `main` `.plg`, so Plugin Manager
self-updates, and it verifies the downloaded package against the
recorded SHA256/MD5 before `upgradepkg` runs.

## Package contents, hashes, and modes

- The build writes `version.txt`, installs the daemon as
  `io-lensd`, and generates the Slackware `install/slack-desc`.
- Modes are normalized before packing: directories `0755` (setgid
  stripped, so a root tar extraction cannot apply workspace
  permissions to system directories), files `0644`, except
  `etc/rc.d/rc.io.lens` and `io-lensd`, which are `0755`.
- The tar is deterministic-ish (sorted names, fixed owner/mtime);
  SHA256 and MD5 of the finished `.txz` are computed and embedded
  in the `.plg` entities.
- The generated `.plg` is validated as XML at build time
  (python3 or xmllint; the build fails if neither is available or
  the XML does not parse), so unescaped `<`, `>`, or `&` in the
  description/changelog cannot ship an unparseable plugin file.
