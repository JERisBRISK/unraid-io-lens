# Tests

Daemon tests are Go (`daemon/*_test.go`):

```sh
cd daemon && go test ./...
```

Explorer/config schema tests are Node with test-only
dependencies (the plugin itself ships no JS dependencies and
needs no build step). Install them outside the repo, e.g.:

```sh
mkdir -p /tmp/iolens-test && cd /tmp/iolens-test
npm init -y && npm install jsdom php-parser
cd <repo>
TZ=America/Los_Angeles NODE_PATH=/tmp/iolens-test/node_modules \
  node tests/retained-explorer.test.js
NODE_PATH=/tmp/iolens-test/node_modules \
  node tests/retained-schema-php.test.js
```

- `retained-explorer.test.js` drives the real `io-lens.js`
  full page in jsdom with mocked state/config endpoints:
  all-aggregate (badge instead of an Aggregate column,
  unified Disk/Sources, Time first in the display zone (default UTC) + Correlation), mixed
  (compact Detail column), full, all-empty Share/Sources
  hiding, legacy saved-sort migration, normalized sort ids,
  metadata event vs capture window, display-zone transform, Snapshots placement, copy view, and CSV export schema.
- `retained-schema-php.test.js` parses `config.php` with
  php-parser (no PHP binary assumed), checks for
  unparenthesized nested ternaries in the retained code, and
  pins the normalized retained-row contract (unified
  `disks`/`sources`/`share`/`detail`, one record instant,
  dataset-wide detail counts, legacy sort aliases). Where a
  PHP binary exists, `php -l` on `config.php` remains the
  authoritative lint (see docs/AUDIT.md).
