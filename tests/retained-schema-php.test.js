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
assert.match(code, /'record_time' => 'time_local'/);
assert.match(code, /'time_unix' => 'time_local'/);
assert.match(code, /'aggregate' => 'detail'/);
assert.match(code, /'disk' => 'disks'/);
assert.match(code, /'source' => 'sources'/);
console.log('ok single instant + legacy sort migration');

/* Paged query reports dataset-wide detail counts and sorts
 * display-column ids by normalized values. */
assert.match(code, /'detail' => \['aggregate' => \$detailAggregate/);
assert.match(code, /'time_local', 'time_utc'/);
assert.match(code, /function iolens_retained_sort_value/);
console.log('ok detail counts + sort aliases');

console.log('retained-schema-php tests passed');
