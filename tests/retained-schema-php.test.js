/* config.php retained-schema tests (node + php-parser).
 *
 * No PHP binary is assumed: php-parser proves config.php
 * parses as PHP (including that new ternaries are
 * parenthesized/valid), and source assertions pin the
 * normalized retained-row contract the explorer relies on:
 * unified disks/sources/share/detail, one record instant
 * (no record_time/time_unix fields), detail counts, and
 * legacy sort aliases. Behavioural PHP coverage still runs
 * where a PHP binary exists (php -l on Erebor per
 * docs/AUDIT.md); this guards the schema in CI-less checkouts.
 *
 * Run: NODE_PATH=<dir with php-parser> \
 *        node tests/retained-schema-php.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let Engine;
try {
  Engine = require('php-parser');
} catch (e) {
  try {
    Engine = require('/tmp/iolens-test/node_modules/php-parser');
  } catch (e2) {
    console.error('php-parser not found; install it test-only ' +
      '(see tests/README.md)');
    process.exit(2);
  }
}

const configPath = path.join(__dirname, '..',
  'source/usr/local/emhttp/plugins/io.lens/config.php');
const code = fs.readFileSync(configPath, 'utf8');
const parser = new Engine({
  parser: { php7: true }, ast: { withPositions: true }
});
const ast = parser.parseCode(code, 'config.php');
assert.ok(ast.children.length > 50, 'config.php parses');
console.log('ok config.php parses (' +
  ast.children.length + ' top-level nodes)');

/* Nested ternaries must be parenthesized (PHP 8 fatal
 * otherwise); the parser above accepts some forms PHP 8
 * rejects, so also scan for the unparenthesized pattern in
 * the retained sections. */
const retained = code.slice(
  code.indexOf('function iolens_retained_normalize_row'),
  code.indexOf('function iolens_retained_disk_series'));
assert.ok(retained.length > 1000, 'retained section found');
const retainedCodeOnly = retained
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/'(?:[^'\\]|\\.)*'/g, "''")
  .replace(/\?\?/g, 'NN');
assert.doesNotMatch(retainedCodeOnly,
  /\?[^:;()]*\?[^:;]*:/,
  'no unparenthesized nested ternary in retained code');
console.log('ok no unparenthesized nested ternaries');

/* Normalized schema helpers exist and cover every table. */
for (const needle of [
  'function iolens_retained_normalize_row',
  'function iolens_retained_normalize_rows',
  "['reads', 'writes', 'metadata', 'smb']",
  "'aggregate' : 'full'",
  'iolens_retained_string_list',
  'hasFileAgg', 'hasMetaAgg', 'hasSMBAgg'
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
console.log('ok normalize helpers + legacy dedupe present');

/* One record instant: rows carry time + window_sec only;
 * record_time/time_unix survive solely as sort aliases and
 * saved-sort migration inputs, never as emitted fields. */
assert.doesNotMatch(code, /\['record_time'\]\s*=/,
  'record_time is never emitted');
assert.doesNotMatch(code, /\['time_unix'\]\s*=/,
  'time_unix is never emitted');
assert.match(code, /'record_time' => 'time'/);
assert.match(code, /'time_unix' => 'time'/);
assert.match(code, /'aggregate' => 'detail'/);
assert.match(code, /'disk' => 'disks'/);
assert.match(code, /'source' => 'sources'/);
console.log('ok single instant + legacy sort migration');

/* Paged query reports dataset-wide detail counts and sorts
 * display-column ids by normalized values. */
assert.match(code, /'detail' => \['aggregate' => \$detailAggregate/);
assert.match(code, /'capture_time', 'time_local', 'time_utc'/);
assert.match(code, /function iolens_retained_sort_value/);
console.log('ok detail counts + sort aliases');

/* Metadata belongs to its event-time range, with a bounded
 * scan lookahead for events drained into later records;
 * scanned_records is the whole segment scan (prefix included)
 * while records_in_range is the in-range record count. */
for (const needle of [
  'function iolens_retained_metadata_row_in_range',
  'IOLENS_RETAINED_METADATA_LOOKAHEAD_SEC = 3600',
  'iolens_retained_scan_end($table, $range)',
  "'records_in_range' => $recordsInRange",
  'iolens_retained_record_in_range($range, $recTime)'
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
assert.ok((code.match(/iolens_retained_metadata_row_in_range\(/g) || [])
  .length >= 3, 'cursor + paged metadata range filters present');
console.log('ok metadata event-time range + scan counts');

/* Timestamp/correlation contract: UTC instant parsing with
 * nanoseconds, row decoration, correlation filter, RAM
 * source, display-zone validation. */
for (const needle of [
  'function iolens_parse_instant',
  'function iolens_retained_decorate_row',
  'function iolens_retained_correlation_param',
  'function iolens_legacy_correlation_id',
  'function iolens_normalize_display_time_zone',
  'function iolens_retained_source_param',
  "'correlation_id' => $correlation",
  'bad_display_time_zone',
  'bad_correlation_id',
  'bad_source',
  "$row['time_kind'] = 'event'",
  'iol-snapshots'
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
console.log('ok timestamp/correlation/source contract');

/* Table column layout persistence: strict whitelist, bounded
 * widths, duplicate time spellings excluded. */
for (const needle of [
  'function iolens_validate_table_columns',
  'function iolens_normalize_table_columns',
  'IOLENS_TABLE_LAYOUT_COLUMNS',
  'bad_table_columns',
  "'table_columns', 'graph_type'"
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
const layout = code.slice(
  code.indexOf('const IOLENS_TABLE_LAYOUT_COLUMNS'),
  code.indexOf('function iolens_validate_table_columns'));
assert.doesNotMatch(layout, /'time_utc'|'capture_time'/,
  'layout columns exclude duplicate time displays');
assert.match(layout, /'windows'/,
  'Heaviest Windows column persists in layout whitelist');
assert.match(code,
  /'disks', 'source', 'windows', 'events'/,
  'Heaviest Windows column persists in sort whitelist');
console.log('ok table column layout whitelist');

/* Long-range sort cost guards: other-table counts only on
 * count=1 (sort/page clicks reuse on-screen counts), the
 * decorated probe only when something matches decorated
 * fields, and per-record decorate facts cached across rows. */
for (const needle of [
  "$wantCounts = ($_POST['count'] ?? '') === '1';",
  'if ($wantCounts) {',
  "'table_counts' => $wantCounts",
  '$needProbe = $correlation !== null',
  'static $factsKey = null;'
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
const jsCode = fs.readFileSync(path.join(__dirname, '..',
  'source/usr/local/emhttp/plugins/io.lens/io-lens.js'), 'utf8');
assert.ok(jsCode.includes('tableCountsKey === countsKey'),
  'JS reuses dropdown counts across sort/page clicks');
console.log('ok long-range sort cost guards');

console.log('retained-schema-php tests passed');
