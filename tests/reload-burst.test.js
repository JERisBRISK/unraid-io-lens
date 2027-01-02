/* Reload fan-burst audit (node + jsdom): a plain page
 * reload must not fire every heavyweight PHP request in
 * parallel. Counts initial requests and their order:
 * Snapshots series is idle-deferred, bucket-quantized
 * (identical params on reload -> server series cache)
 * and deferrable (stale-while-revalidate: a bucket roll
 * serves the prior complete series stale, cold defers,
 * one delayed revalidation computes), History auto-query
 * staggers behind it, the file viewer and compaction
 * report are lazy/idle. Source checks pin the PHP tmpfs
 * series cache (exact + stale latest + compute lock,
 * index size excluded from the fingerprint) and the
 * minute-summary reader. */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch (e) {
  ({ JSDOM } = require('/tmp/iolens-test/node_modules/jsdom'));
}
const repo = path.join(__dirname, '..');
const pluginDir = path.join(repo,
  'source/usr/local/emhttp/plugins/io.lens');
const jsSource = fs.readFileSync(
  path.join(pluginDir, 'io-lens.js'), 'utf8');
const phpSource = fs.readFileSync(
  path.join(pluginDir, 'config.php'), 'utf8');
const NOW = Math.floor(Date.now() / 1000);
const SPAN = 4 * 86400; // Jer: ~4 days persisted

function snapshot() {
  return {
    time: new Date(NOW * 1000).toISOString(), window_sec: 2,
    mounts: [], other_disks: [], processes: [],
    disks: [{ device: 'disk1', read_mbs: 1, write_mbs: 0,
      read_iops: 4, write_iops: 0, util_pct: 1 }],
    reads: [], writes: [], smb_open: [], metadata: [],
    metadata_counts: {}, metadata_mounts: [],
    history: [{ time: new Date((NOW - 60) * 1000).toISOString(),
      window_sec: 2,
      correlation_id: (NOW - 60) + '000000000-abcd-000000000042',
      window_start: new Date((NOW - 62) * 1000).toISOString(),
      window_end: new Date((NOW - 60) * 1000).toISOString(),
      disks: { disk1: [1, 0] }, iops: { disk1: [4, 0] } }],
    events_by_mount: {}, system_noise: 0, overflows: 0,
    dropped_pid0: 0, sampled_dropped: 0,
    mover: { active: false, files: [] },
    data: { state_bytes: 1, history_points: 1,
      history_span_sec: 60, history_bytes: 10,
      metadata_count: 0, fid_cache_count: 0 },
    capture_filenames: true,
    ram_history: { bytes: 1024, segments: 1,
      oldest: new Date((NOW - 3600) * 1000).toISOString(),
      newest: new Date(NOW * 1000).toISOString() },
    retained: { available: true, enabled: true,
      pool: 'cache', bytes: 4096, segments: 110,
      span_sec: SPAN,
      oldest: new Date((NOW - SPAN) * 1000).toISOString(),
      newest: new Date(NOW * 1000).toISOString(),
      depth_hours: 168, filenames: true,
      stored_detail: 'full',
      pools: [{ logical: 'cache' }] }
  };
}

async function makePage(seriesResponder) {
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens',
      runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = [];
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.fetch = (url, opts) => {
    const respond = (body) => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)) });
    if (String(url).includes('state.php')) {
      calls.push({ kind: 'state' });
      return respond(snapshot());
    }
    if (opts && opts.method === 'POST') {
      const params = {};
      new window.URLSearchParams(opts.body.toString())
        .forEach((v, k) => { params[k] = v; });
      calls.push({ kind: 'post', params });
      if (params.action === 'retained_disk_series') {
        const fresh = { ok: true,
          series: [{ disk: 'disk1',
            points: [[+params.from, 4, 1, 4, 1, 10]] }],
          from: +params.from, to: +params.to,
          buckets: +params.buckets,
          bucket_sec: Math.max(1, Math.ceil(
            (+params.to - +params.from) / +params.buckets)),
          complete: true, cached: false, stale: false,
          deferred: false };
        return respond(seriesResponder
          ? seriesResponder(params, fresh) : fresh);
      }
      if (params.action === 'retained_query') {
        return respond({ ok: true, rows: [], total_rows: 0,
          total_pages: 1, page: 1, complete: true,
          scanned_records: 1, records_in_range: 1,
          scanned_bytes: 10, truncated_scan: false,
          detail: { aggregate: 0, full: 0 },
          table_counts: { reads: 0, writes: 0, metadata: 0,
            processes: 0, smb: 0, overflow: 0, disks: 0 },
          table_counts_complete: true });
      }
      if (params.action === 'get_file') {
        return respond({ ok: true, file: params.file,
          path: '/x', exists: true, size: 2, mtime: NOW,
          content: '{}', truncated: false, shown_bytes: 2,
          offset: 0 });
      }
      return respond({ ok: true, report: null });
    }
    calls.push({ kind: 'config' });
    return respond({ ok: true, retained_enabled: 'yes',
      capture_filenames: 'yes', retained_filenames: 'yes',
      viewer_open: 'yes', viewer_file: 'state',
      display_time_zone: 'UTC' });
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  return { window, calls };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function posts(calls, action, buckets) {
  return calls.filter((c) => c.kind === 'post' &&
    c.params.action === action &&
    (buckets === undefined ||
      c.params.buckets === buckets));
}

(async () => {
  const first = await makePage();
  /* Synchronously after init, before any idle callback or
   * fetch resolution: only cheap config + state are in
   * flight. No heavyweight PHP work in parallel with
   * first paint. (requestIdleCallback may legitimately
   * fire within tens of ms once the browser is idle.) */
  assert.strictEqual(
    posts(first.calls, 'retained_disk_series').length, 0,
    'no series fetch before idle');
  assert.strictEqual(
    posts(first.calls, 'retained_query').length, 0,
    'History auto-query staggered behind Snapshots');
  assert.strictEqual(
    posts(first.calls, 'get_file').length, 0,
    'viewer lazy');
  assert.strictEqual(
    posts(first.calls, 'migrate_sparse_report').length, 0,
    'migrate report idle');
  assert.ok(first.calls.some((c) => c.kind === 'state'),
    'state poll immediate');
  assert.ok(first.calls.some((c) => c.kind === 'config'),
    'config immediate');

  await sleep(700);
  const snapSeries = posts(first.calls,
    'retained_disk_series', '360');
  assert.strictEqual(snapSeries.length, 1,
    'Snapshots series fetched once after idle');
  const bucket = Math.max(60, Math.ceil(SPAN / 360));
  assert.strictEqual(+snapSeries[0].params.from % bucket, 0,
    'Snapshots fetchFrom bucket-quantized');
  assert.strictEqual(+snapSeries[0].params.to % bucket, 0,
    'Snapshots fetchTo bucket-quantized');
  /* History auto-query ran after Snapshots settled, with
   * its graph series; viewer + report loaded lazily. */
  assert.strictEqual(
    posts(first.calls, 'retained_query').length, 1,
    'History auto-query once');
  assert.strictEqual(
    posts(first.calls, 'retained_disk_series', '240').length,
    1, 'History graph series once');
  /* First-page series requests are deferrable: the
   * server may serve stale/deferred instead of a
   * synchronous multi-day aggregation. */
  assert.strictEqual(snapSeries[0].params.deferrable, '1',
    'Snapshots series deferrable');
  assert.strictEqual(snapSeries[0].params.revalidate, '0',
    'Snapshots first fetch not a revalidation');
  const histSeries = posts(first.calls,
    'retained_disk_series', '240')[0];
  assert.strictEqual(histSeries.params.deferrable, '1',
    'History auto graph deferrable');
  assert.strictEqual(histSeries.params.revalidate, '0',
    'History auto graph not a revalidation');
  assert.strictEqual(
    posts(first.calls, 'get_file').length, 1,
    'viewer loaded once visible/idle');
  assert.strictEqual(
    posts(first.calls, 'migrate_sparse_report').length, 1,
    'migrate report once');
  const order = first.calls
    .filter((c) => c.kind === 'post')
    .map((c) => c.params.action +
      (c.params.buckets ? ':' + c.params.buckets : ''));
  assert.ok(order.indexOf('retained_disk_series:360') <
    order.indexOf('retained_query'),
    'Snapshots series before History query: ' + order);

  /* Second reload inside the same bucket requests byte-
   * identical Snapshots params: server cache hit, zero
   * segment aggregation. */
  const second = await makePage();
  await sleep(700);
  const snap2 = posts(second.calls,
    'retained_disk_series', '360');
  assert.strictEqual(snap2.length, 1, 'reload series once');
  assert.strictEqual(snap2[0].params.from,
    snapSeries[0].params.from, 'identical quantized from');
  assert.strictEqual(snap2[0].params.to,
    snapSeries[0].params.to, 'identical quantized to');

  /* Stale-while-revalidate: a bucket-roll answer marked
   * stale paints immediately (state=stale, cached window
   * preserved) and exactly one delayed revalidation
   * (revalidate=1, JS floor 2s) refreshes it. No compute
   * request rides the first page. */
  const stalePage = await makePage((params, fresh) => {
    if (params.buckets !== '360' ||
        params.revalidate === '1') return fresh;
    return Object.assign({}, fresh, {
      cached: true, stale: true, complete: false,
      from: +params.from - bucket,
      to: +params.to - bucket,
      requested_from: +params.from,
      requested_to: +params.to,
      retry_after_sec: 1 }); // JS floor: 2s
  });
  await sleep(700);
  let staleCalls = posts(stalePage.calls,
    'retained_disk_series', '360');
  assert.strictEqual(staleCalls.length, 1,
    'stale answer: no immediate revalidation');
  const staleCanvas = stalePage.window.document
    .querySelector('.iol-snap-graph');
  assert.strictEqual(
    staleCanvas.getAttribute('data-extended-state'),
    'stale', 'stale series labelled stale');
  await sleep(2600);
  staleCalls = posts(stalePage.calls,
    'retained_disk_series', '360');
  assert.strictEqual(staleCalls.length, 2,
    'one delayed revalidation after stale');
  assert.strictEqual(staleCalls[1].params.revalidate, '1',
    'revalidation flagged');
  assert.strictEqual(staleCalls[1].params.deferrable, '1',
    'revalidation still deferrable-shaped');
  assert.strictEqual(
    staleCanvas.getAttribute('data-extended-state'),
    'ready', 'fresh revalidation clears stale');

  /* Cold deferred: placeholder state, no series, one
   * delayed retry computes. */
  const coldPage = await makePage((params, fresh) => {
    if (params.buckets !== '360' ||
        params.revalidate === '1') return fresh;
    return Object.assign({}, fresh, {
      series: [], complete: false, deferred: true,
      retry_after_sec: 1 }); // JS floor: 2s
  });
  await sleep(700);
  let coldCalls = posts(coldPage.calls,
    'retained_disk_series', '360');
  assert.strictEqual(coldCalls.length, 1,
    'deferred answer: no immediate retry');
  const coldCanvas = coldPage.window.document
    .querySelector('.iol-snap-graph');
  assert.strictEqual(
    coldCanvas.getAttribute('data-extended-state'),
    'deferred', 'cold series labelled deferred');
  await sleep(2600);
  coldCalls = posts(coldPage.calls,
    'retained_disk_series', '360');
  assert.strictEqual(coldCalls.length, 2,
    'one delayed retry after deferred');
  assert.strictEqual(coldCalls[1].params.revalidate, '1',
    'cold retry flagged revalidate');
  assert.strictEqual(
    coldCanvas.getAttribute('data-extended-state'),
    'ready', 'cold retry lands series');

  /* PHP cache contract. */
  for (const needle of [
    'function iolens_series_cache_file',
    'function iolens_series_cache_hit',
    'function iolens_series_stale_hit',
    'function iolens_series_deferred',
    'function iolens_minute_summary_eval',
    '/var/local/emhttp/plugins/io.lens/series-cache',
    '/var/local/emhttp/plugins/io.lens/minute-summaries',
    'LOCK_EX | LOCK_NB',
    "'cached' => false",
    "$res['cached'] = true",
    'IOLENS_SERIES_CACHE_TTL = 21600',
    'IOLENS_SERIES_STALE_TTL = 604800',
    'compute.lock',
    'latest-',
  ]) {
    assert.ok(phpSource.includes(needle),
      'config.php missing: ' + needle);
  }
  /* Index backfill must not invalidate the exact cache:
   * the fingerprint builder never stats .idx files. */
  const fpFn = phpSource.slice(
    phpSource.indexOf('function iolens_series_cache_file'),
    phpSource.indexOf('function iolens_series_latest_file'));
  assert.ok(!fpFn.includes('.idx'),
    'series fingerprint excludes index size');
  console.log('ok reload burst: initial posts ' +
    JSON.stringify(order));
  console.log('ok quantized Snapshots window bucket=' +
    bucket + 's; reload params identical (cache hit)');
  console.log('ok stale/deferred first page: placeholder ' +
    'or stale series, one delayed revalidate=1 each');
  process.exit(0); // page intervals would hold Node open
})().catch((e) => { console.error(e); process.exit(1); });
