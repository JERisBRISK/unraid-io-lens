# Plugin packaging

`scripts/build-package.sh [VERSION]` builds the static daemon, assembles
`dist/io.lens-<VERSION>-x86_64-1.txz` from `../source`, and regenerates
`io.lens.plg` here (date version, sha256/md5, pluginURL = raw GitHub
main so Plugin Manager self-updates). The .plg downloads the .txz from
a GitHub release asset `v<VERSION>`; override with `IOLENS_PACKAGE_URL`
for a test build hosted elsewhere. Building publishes nothing — cutting
the release is a separate, deliberate step.
