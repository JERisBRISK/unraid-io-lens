# Branching and release practice

I/O Lens is published, so `main` is always releasable.

- Large or uncertain features go on `feature/<name>` branches.
- Feature branches may be built and staged for Jer's local
  Erebor testing, but are not tagged, released, or merged
  until Jer has tried them and explicitly approves.
- Do not bump the public plugin version, changelog release
  section, or main `.plg` on a feature branch. Local test
  packages are installed from staged files by hash, never
  by pointing the public `.plg` at an unreleased asset.
- Small fixes that are safe to ship may still go directly
  to `main` in the established build/install/tag flow, each
  gated on Jer's explicit go.
- Before merging a feature branch: tests and vet pass,
  preview/harness checks pass, AUDIT and privacy wording are
  updated for any new writes or data retention, README and
  CA/forum claims match shipped behavior, and Jer verifies
  on Erebor.
- Merge as a pull-request-style review even when branch
  protection does not require it. After merge, bump version
  and changelog on `main`, stage hash-verified, and install
  plus tag only on Jer's explicit go.
- Rollback remains the previous public release; a feature
  branch never becomes the distributed package by accident.
