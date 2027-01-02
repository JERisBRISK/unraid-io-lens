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
NODE_PATH=/tmp/iolens-test/node_modules \
  node tests/purge-refresh-correlation.test.js
TZ=America/Los_Angeles NODE_PATH=/tmp/iolens-test/node_modules \
  node tests/table-columns.test.js
TZ=America/Los_Angeles NODE_PATH=/tmp/iolens-test/node_modules \
  node tests/history-presets.test.js
  node tests/color-presets.test.js
  node tests/word-wheel.test.js
  node tests/history-search-php.test.js
  node tests/asset-cache-bust.test.js
  node tests/reload-burst.test.js
  node tests/series-swr-php.test.js
```

- `retained-explorer.test.js` drives the real `io-lens.js`
  full page in jsdom with mocked state/config endpoints:
  all-aggregate (badge instead of an Aggregate column,
  unified Disk/Sources, Correlation then one Time in the
  display zone (default UTC), duplicate time columns
  scrubbed), mixed
  (compact Detail column), full, all-empty Share/Sources
  hiding, legacy saved-sort migration, normalized sort ids,
  metadata event vs capture window, display-zone transform, Snapshots placement, copy view, and CSV export schema.
- `table-columns.test.js` drives default general-to-specific
  order, persisted order/widths, header drag reorder with
  sort-click suppression, edge resize, Alt-arrow move/resize,
  RESET COLUMNS, duplicate `time_utc`/`capture_time`
  scrubbing in History, and the Heaviest Windows column /
  aggregate-versus-raw History wording (live Windows=1).
- `purge-refresh-correlation.test.js` drives purge success
  (accumulated, extended, disable-and-clear) and failure,
  asserting reload-at-same-URL with Pause/selection state
  cleared only on success, plus Correlation plain-click copy,
  Ctrl+Click / Ctrl+Enter exact-capture focus across every
  selection table, the filter flyover ×, and the Snapshots
  actual-domain stacked-bar boundary/legend.
- `history-presets.test.js` drives History preset
  availability (default RAM 1H, strict >1H/>24H/>3D persisted
  gates, dimmed reasons, fallback to 1H, CUSTOM source),
  the History rename, dropdown/section-header counts (zero dimmed;
  Diagnostics count-free and always lit; History header
  sums all table counts, ≥ when partial),
  Time-cell exact-capture pivot, filtered Disks set/rates,
  only-selected disk click expanding to all disks in the
  current live or filtered set,
  controls-below-
  graph layout, the compact Snapshots tooltip, flyover CSS,
  and separate explicit-range/element filter terms (non-time
  pivots add no implicit range; Range/Capture and element
  chips dismiss independently; flyover × clears all;
  element-only filters live-requery over the sliding domain
  with Pause freezing them and History preset/From/To/source
  preserved across pivot, overlapping poll, and delayed query
  completion, while explicit capture/range
  terms stay fixed), mobile pivot menu (visible ⋯ chip, 350 ms press,
  selectstart suppression, focus button, scroll-cancel, Esc,
  Time/Correlation cells), and Heaviest aggregation across distinct
  capture windows (Windows count + tooltip versus History
  raw per-capture rows).
- `color-presets.test.js` pins the built-in preset ids and
  exact read/write colors (including Christmas, UW,
  Seahawks, WWU, and Evergreen variants), asserts the
  io-lens.js dropdown data and config.php whitelist agree, and
  pins hue-preserving graph contrast adjustment (3.5:1 fills,
  lines, and legend swatches; 4.5:1 small text) for dark College
  Navy and light White series across Snapshots, Disks, History,
  and Diagnostics.
- `word-wheel.test.js` drives the History Search/Correlation
  comboboxes in jsdom: ARIA listbox behavior, keyboard/mouse
  accept replacing only the current term, field-scope and
  quoting preservation, stale-response drop, incomplete
  suggestion note with scanned count and indexing percent,
  Snapshots indexing progress bar, and bad_q
  position/message handling.
- `history-search-php.test.js` pins the search grammar and
  `retained_suggest` contract; with a PHP binary (PHP_BIN,
  PATH, or /tmp/iolens-php/php) it also runs parser/evaluator
  units, index-vs-scan differential grammar queries across
  tables (including bare/quoted/scoped slash paths), cursor
  export, suggest ranking/privacy/exact-count, active-only
  RAM and unindexed-sealed bounded scan, corrupt/truncated
  token fallback, and v1 sidecar compatibility.
- `retained-schema-php.test.js` parses `config.php` with
  php-parser (no PHP binary assumed), checks for
  unparenthesized nested ternaries in the retained code, and
  pins the normalized retained-row contract (unified
  `disks`/`sources`/`share`/`detail`, one record instant,
  dataset-wide detail counts, legacy sort aliases). Where a
  PHP binary exists, `php -l` on `config.php` remains the
  authoritative lint (see docs/AUDIT.md).
- `asset-cache-bust.test.js` pins per-build asset
  cache-busting: all asset-loading pages use the build
  stamp (runtime content-hash fallback), never version
  alone, and the build script stamps a unique
  asset-version.txt (time + PID/random + JS/CSS hashes).

- `reload-burst.test.js` counts initial requests on a
  synthetic reload (4 days persisted): only config + state
  in flight at first paint, Snapshots series idle-deferred,
  bucket-quantized and deferrable (identical params on a
  second reload, so the PHP tmpfs series cache hits;
  stale/deferred answers paint labelled and schedule one
  delayed revalidate=1), History auto-query staggered
  behind it, viewer/compaction-report lazy. Source checks
  pin the PHP series cache (exact + stale latest +
  compute flock, index size excluded from the
  fingerprint) and the minute-summary reader.
- `series-swr-php.test.js` runs the PHP series endpoint
  in a stubbed-context harness (when a PHP binary is
  available): cold deferrable multi-day requests defer
  without computing, revalidate computes and caches
  exact+latest, bucket rolls serve stale labelled with
  the cached window preserved and no recompute, index
  growth does not invalidate, minute summaries fold
  exactly (boundary minutes labelled, bad headers fall
  back to scan, wrapped minutes tolerated), purge/span
  changes reject stale, and a held compute lock serves
  stale instead of parallel aggregation.
