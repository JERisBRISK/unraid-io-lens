/* Series stale-while-revalidate + minute-summary PHP
 * tests. Behavioural coverage with a real PHP binary
 * when available (PHP_BIN, php on PATH, or the dev-VM
 * static build at /tmp/iolens-php/php): config.php runs
 * in a harness with the retained context and the cache/
 * summary directories stubbed to a synthetic corpus.
 * Pins: cold deferrable multi-day request defers without
 * computing, revalidate computes and caches exact+latest,
 * exact repeat hits, bucket roll serves stale (labelled,
 * cached window preserved, no recompute), index size is
 * not in the fingerprint, minute summaries fold exactly
 * (boundary minutes labelled, bad headers fall back,
 * wrapped minutes tolerated), summary-covered cold
 * requests compute inline, purge rejects stale, and a
 * held compute lock serves stale instead of parallel
 * aggregation. Without PHP, source assertions still run.
 *
 * Run: node tests/series-swr-php.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const configPath = path.join(root,
  'source/usr/local/emhttp/plugins/io.lens/config.php');
const code = fs.readFileSync(configPath, 'utf8');

for (const needle of [
  'function iolens_series_stale_hit',
  'function iolens_series_deferred',
  'function iolens_minute_summary_header',
  'function iolens_minute_summary_eval',
  'function iolens_series_summary_covered',
  'IOLENS_SERIES_CACHE_TTL = 21600',
  'IOLENS_SERIES_STALE_TTL = 604800',
  "'boundary_partial'",
  "'summary_segments'",
  'compute.lock',
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
const fpFn = code.slice(
  code.indexOf('function iolens_series_cache_file'),
  code.indexOf('function iolens_series_latest_file'));
assert.ok(!fpFn.includes('.idx'),
  'series fingerprint excludes index size');
console.log('ok series SWR/summary source contract');

function findPhp() {
  const candidates = [process.env.PHP_BIN, 'php',
    '/tmp/iolens-php/php'].filter(Boolean);
  for (const candidate of candidates) {
    const r = spawnSync(candidate, ['-v'],
      { encoding: 'utf8' });
    if (r.status === 0 && /PHP \d/.test(r.stdout || '')) {
      return candidate;
    }
  }
  return null;
}
const php = findPhp();
if (!php) {
  console.log('skip behavioural PHP tests: no PHP binary ' +
    '(set PHP_BIN)');
  console.log('series-swr-php tests passed (source only)');
  process.exit(0);
}
const lint = spawnSync(php, ['-l', configPath],
  { encoding: 'utf8' });
assert.strictEqual(lint.status, 0,
  'php -l config.php: ' + lint.stdout + lint.stderr);

function removeFunction(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, 'function present: ' + name);
  let j = src.indexOf('{', i);
  let depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') {
      depth--;
      if (depth === 0) return src.slice(0, i) + src.slice(k + 1);
    }
  }
  throw new Error('unbalanced function ' + name);
}
let harness = code.slice(0,
  code.indexOf("if ($_SERVER['REQUEST_METHOD'] === 'GET')"));
for (const fn of ['iolens_retained_aggregate_only',
                  'iolens_retained_context',
                  'iolens_series_cache_dir',
                  'iolens_minute_summary_dir']) {
  harness = removeFunction(harness, fn);
}
harness += String.raw`
function iolens_retained_aggregate_only($source = 'extended') {
    return false;
}
function iolens_series_cache_dir() {
    return getenv('SERIES_CACHE_DIR');
}
function iolens_minute_summary_dir() {
    return getenv('SERIES_SUMMARY_DIR');
}
function iolens_retained_context($source = 'extended') {
    $path = getenv('SERIES_DIR');
    $segments = [];
    $names = scandir($path); sort($names, SORT_STRING);
    foreach ($names as $name) {
        if (!preg_match('/^segment-([0-9]{8}T[0-9]{6})\.[0-9]{3}\.jsonl$/', $name, $m)) continue;
        $full = $path . '/' . $name;
        $start = DateTimeImmutable::createFromFormat(
            '!Ymd\THis', $m[1], new DateTimeZone('UTC'));
        $segments[] = ['name' => $name,
            'size' => filesize($full),
            'mtime' => filemtime($full),
            'start' => $start->getTimestamp(),
            'index_bytes' => 0];
    }
    $info = ['source' => $source, 'available' => true,
        'path' => $path, 'pool' => 'cache',
        'segments' => count($segments), 'bytes' => 0,
        'segment_bytes' => 0, 'index_bytes' => 0,
        'indexed_segments' => 0, 'oldest' => null,
        'newest' => null, 'span_sec' => null];
    return [true, $path, $segments, $info];
}
$_POST = json_decode(getenv('SERIES_POST'), true);
iolens_retained_disk_series();
`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),
  'iolens-series-test-'));
const harnessPath = path.join(tmp, 'harness.php');
fs.writeFileSync(harnessPath, harness);
const harnessLint = spawnSync(php, ['-l', harnessPath],
  { encoding: 'utf8' });
assert.strictEqual(harnessLint.status, 0,
  'php -l harness: ' + harnessLint.stdout +
  harnessLint.stderr);

function runSeries(dir, cacheDir, summaryDir, post) {
  const r = spawnSync(php, [harnessPath], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      SERIES_DIR: dir, SERIES_CACHE_DIR: cacheDir,
      SERIES_SUMMARY_DIR: summaryDir,
      SERIES_POST: JSON.stringify(post) }),
    maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(r.status, 0,
    'php exit: ' + r.stderr + r.stdout.slice(0, 500));
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    assert.fail('non-JSON output: ' +
      r.stdout.slice(0, 500) + r.stderr.slice(0, 500));
  }
}

/* Corpus: three 12h segments from 2026-12-20T00:00Z,
 * one record per 10 minutes, disk1 read 10 / write 2. */
const T0 = Date.UTC(2026, 11, 20) / 1000;
function segName(startSec) {
  const d = new Date(startSec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return 'segment-' + d.getUTCFullYear() +
    p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + 'T' +
    p(d.getUTCHours()) + p(d.getUTCMinutes()) +
    p(d.getUTCSeconds()) + '.000.jsonl';
}
function writeSegment(dir, startSec, hours, read) {
  const lines = [];
  for (let t = startSec; t < startSec + hours * 3600;
       t += 600) {
    lines.push(JSON.stringify({ v: 1,
      time: new Date(t * 1000).toISOString()
        .replace(/\.\d{3}Z$/, 'Z'),
      window_sec: 600,
      disks: [{ device: 'disk1', read_mbs: read,
                write_mbs: 2 }] }));
  }
  const name = segName(startSec);
  const full = path.join(dir, name);
  fs.writeFileSync(full, lines.join('\n') + '\n');
  const mtime = startSec + hours * 3600 - 600;
  fs.utimesSync(full, mtime, mtime);
  return { name, full, mtime,
           size: fs.statSync(full).size };
}
function makeCorpus(label) {
  const dir = path.join(tmp, label);
  const cacheDir = path.join(tmp, label + '-cache');
  const summaryDir = path.join(tmp, label + '-summaries');
  for (const d of [dir, cacheDir, summaryDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const segs = [0, 12, 24].map((h) =>
    writeSegment(dir, T0 + h * 3600, 12, 10));
  return { dir, cacheDir, summaryDir, segs };
}
function writeSummary(corpus, seg, minutes, wrapped) {
  const header = { version: 1, dir: corpus.dir,
    segment: seg.name, size: seg.size,
    mtime_unix: seg.mtime };
  const line2 = wrapped ? { minutes } : minutes;
  fs.writeFileSync(
    path.join(corpus.summaryDir, seg.name + '.json'),
    JSON.stringify(header) + '\n' +
    JSON.stringify(line2) + '\n');
}
function minutesFor(startSec, hours, read) {
  const minutes = {};
  for (let t = startSec; t < startSec + hours * 3600;
       t += 600) {
    minutes[String(t)] = { window_sec: 600, samples: 1,
      disks: { disk1: [read * 600, 1200, 600, read, 2, 1] } };
  }
  return minutes;
}
const FROM = T0;
const TO = T0 + 2 * 86400; // 2-day window, ends in past
function seriesPost(extra) {
  return Object.assign({ action: 'retained_disk_series',
    source: 'extended', from: String(FROM),
    to: String(TO), buckets: '360', disk: '', disks: '',
    deferrable: '1', revalidate: '0' }, extra || {});
}

/* ---- cold defer -> revalidate -> exact -> stale ---- */
const a = makeCorpus('a');
let res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost());
assert.strictEqual(res.ok, true);
assert.strictEqual(res.deferred, true,
  'cold deferrable multi-day defers');
assert.deepStrictEqual(res.series, []);
assert.strictEqual(res.complete, false);
assert.ok(res.retry_after_sec >= 1);
assert.strictEqual(
  fs.readdirSync(a.cacheDir)
    .filter((f) => f.endsWith('.json')).length, 0,
  'deferred request computed/cached nothing');
console.log('ok cold deferrable defers without computing');

res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost({ revalidate: '1' }));
assert.strictEqual(res.deferred, false);
assert.strictEqual(res.cached, false);
assert.strictEqual(res.stale, false);
assert.strictEqual(res.complete, true);
assert.strictEqual(res.summary_segments, 0);
assert.ok(res.scanned_segments >= 3, 'scan fallback used');
const disk1 = res.series.find((s) => s.disk === 'disk1');
assert.ok(disk1 && disk1.points.length > 0);
assert.strictEqual(disk1.points[0][1], 10,
  'scan read average');
const cachedFiles = fs.readdirSync(a.cacheDir)
  .filter((f) => f.endsWith('.json'));
assert.strictEqual(cachedFiles.length, 2,
  'exact + latest cache entries written: ' + cachedFiles);
console.log('ok revalidate computes, caches exact+latest');

res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost());
assert.strictEqual(res.cached, true, 'exact repeat hits');
assert.strictEqual(res.stale, false);
assert.strictEqual(res.complete, true);

/* Index backfill (junk .idx files appear/grow) must not
 * invalidate the exact entry. */
for (const seg of a.segs) {
  fs.writeFileSync(seg.full + '.idx', 'x'.repeat(4096));
}
res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost());
assert.strictEqual(res.cached, true,
  'index size excluded from fingerprint');
assert.strictEqual(res.stale, false);
console.log('ok exact hit; .idx growth does not invalidate');

/* Bucket roll: corrupt the segment payloads in place
 * (same size, same mtime) so any recompute would see
 * read=99; the stale answer must still carry read=10,
 * proving no synchronous aggregation ran. */
for (const seg of a.segs) {
  const body = fs.readFileSync(seg.full, 'utf8')
    .replaceAll('"read_mbs":10', '"read_mbs":99');
  fs.writeFileSync(seg.full, body);
  fs.utimesSync(seg.full, seg.mtime, seg.mtime);
}
const ROLL = 960;
res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost({ from: String(FROM + ROLL),
               to: String(TO + ROLL) }));
assert.strictEqual(res.stale, true,
  'bucket roll serves stale');
assert.strictEqual(res.cached, true);
assert.strictEqual(res.complete, false,
  'stale never labelled complete for requested window');
assert.strictEqual(res.from, FROM,
  'cached window preserved, not relabelled');
assert.strictEqual(res.to, TO);
assert.strictEqual(res.requested_from, FROM + ROLL);
assert.strictEqual(res.requested_to, TO + ROLL);
assert.ok(res.retry_after_sec >= 1);
assert.strictEqual(
  res.series.find((s) => s.disk === 'disk1').points[0][1],
  10, 'stale series served without recomputing');
console.log('ok bucket roll stale, labelled, no recompute');

/* Revalidation of the rolled window computes fresh. */
res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost({ from: String(FROM + ROLL),
               to: String(TO + ROLL), revalidate: '1' }));
assert.strictEqual(res.stale, false);
assert.strictEqual(res.cached, false);
assert.strictEqual(
  res.series.find((s) => s.disk === 'disk1').points[0][1],
  99, 'revalidate recomputes current data');
console.log('ok delayed revalidate refreshes cache');

/* Span change beyond a roll step is not served stale:
 * a 1-day window inside the cached 2-day window defers
 * (cold for that shape) instead of showing 2-day data. */
res = runSeries(a.dir, a.cacheDir, a.summaryDir,
  seriesPost({ to: String(FROM + 86400) }));
assert.strictEqual(res.deferred, true,
  'different span not served stale');
assert.strictEqual(res.stale, false);

/* Purge: every cached segment name is gone, so the
 * latest entry must not resurrect old rates. */
const purged = makeCorpus('purged');
for (const seg of purged.segs) fs.unlinkSync(seg.full);
writeSegment(purged.dir, T0 + 3600, 12, 10);
writeSegment(purged.dir, T0 + 13 * 3600, 12, 10);
writeSegment(purged.dir, T0 + 25 * 3600, 12, 10);
fs.cpSync(a.cacheDir, purged.cacheDir, { recursive: true });
res = runSeries(purged.dir, purged.cacheDir,
  purged.summaryDir,
  seriesPost({ from: String(FROM + ROLL),
               to: String(TO + ROLL) }));
assert.strictEqual(res.stale, false,
  'purge rejects stale latest');
assert.strictEqual(res.deferred, true);
console.log('ok span change and purge reject stale');

/* ---- minute summaries ---- */
const b = makeCorpus('b');
writeSummary(b, b.segs[0], minutesFor(T0, 12, 10));
writeSummary(b, b.segs[1], minutesFor(T0 + 12 * 3600, 12, 20));
/* Cold deferrable with full sealed-summary coverage
 * computes inline (cheap minute folding). */
res = runSeries(b.dir, b.cacheDir, b.summaryDir,
  seriesPost());
assert.strictEqual(res.deferred, false,
  'summary-covered cold request computes inline');
assert.strictEqual(res.summary_segments, 2,
  'both sealed segments folded from summaries');
assert.strictEqual(res.scanned_segments, 1,
  'only the active segment scans');
assert.strictEqual(res.complete, true);
const bDisk = res.series.find((s) => s.disk === 'disk1');
assert.strictEqual(bDisk.points[0][1], 10,
  'summary read average, first segment');
const later = bDisk.points.find(
  (p) => p[0] >= T0 + 12 * 3600);
assert.strictEqual(later[1], 20,
  'summary read average, second segment');
assert.strictEqual(later[5], 1, 'summary samples summed');
console.log('ok minute summaries fold exactly, cold inline');

/* Boundary minute: from cuts the first minute in half;
 * it is excluded and labelled, never rounded in. */
const c = makeCorpus('c');
writeSummary(c, c.segs[0], minutesFor(T0, 12, 10));
res = runSeries(c.dir, c.cacheDir, c.summaryDir, {
  action: 'retained_disk_series', source: 'extended',
  from: String(T0 + 30), to: String(T0 + 3600),
  buckets: '60', disk: '', disks: '',
  deferrable: '0', revalidate: '0' });
assert.strictEqual(res.summary_segments, 1);
assert.strictEqual(res.boundary_partial, true,
  'partial boundary minute labelled');
assert.strictEqual(res.complete, false);
assert.strictEqual(res.records_in_range, 5,
  'boundary minute samples excluded (6 - 1)');
console.log('ok boundary minute excluded + labelled');

/* Bad header (size mismatch) falls back to scan;
 * wrapped {"minutes":{...}} line 2 is accepted. */
const d = makeCorpus('d');
const badSeg = Object.assign({}, d.segs[0],
  { size: d.segs[0].size + 1 });
writeSummary(d, badSeg, minutesFor(T0, 12, 10));
res = runSeries(d.dir, d.cacheDir, d.summaryDir, {
  action: 'retained_disk_series', source: 'extended',
  from: String(T0), to: String(T0 + 3600),
  buckets: '60', disk: '', disks: '',
  deferrable: '0', revalidate: '0' });
assert.strictEqual(res.summary_segments, 0,
  'header mismatch ignores summary');
assert.ok(res.scanned_segments >= 1, 'scan fallback');
assert.strictEqual(
  res.series.find((s) => s.disk === 'disk1').points[0][1],
  10, 'fallback values from JSONL');
const dCache2 = path.join(tmp, 'd-cache2');
fs.mkdirSync(dCache2);
writeSummary(d, d.segs[0], minutesFor(T0, 12, 10), true);
res = runSeries(d.dir, dCache2, d.summaryDir, {
  action: 'retained_disk_series', source: 'extended',
  from: String(T0), to: String(T0 + 3600),
  buckets: '60', disk: '', disks: '',
  deferrable: '0', revalidate: '0' });
assert.strictEqual(res.summary_segments, 1,
  'wrapped minutes object accepted');
console.log('ok summary validation fallback + wrapped form');

/* ---- compute lock contention ---- */
(async () => {
  const lockPath = path.join(a.cacheDir, 'compute.lock');
  const readyPath = path.join(tmp, 'lock-ready');
  const holder = spawn(php, ['-r',
    '$f=fopen($argv[1],"c"); flock($f,LOCK_EX);' +
    'file_put_contents($argv[2],"1"); sleep(10);',
    lockPath, readyPath], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100 &&
         !fs.existsSync(readyPath); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(readyPath), 'lock holder ready');
    /* Even a revalidation must not aggregate in parallel
     * with the lock holder: stale is served instead. */
    const locked = runSeries(a.dir, a.cacheDir,
      a.summaryDir,
      seriesPost({ from: String(FROM + 2 * ROLL),
                   to: String(TO + 2 * ROLL),
                   revalidate: '1' }));
    assert.strictEqual(locked.stale, true,
      'compute lock busy serves stale, no parallel scan');
    assert.strictEqual(locked.cached, true);
    console.log('ok compute lock serializes aggregation');
  } finally {
    holder.kill('SIGKILL');
  }
  console.log('series-swr-php tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
