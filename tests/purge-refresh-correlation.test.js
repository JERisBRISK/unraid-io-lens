/* Purge reload + Correlation focus tests (node + jsdom).
 *
 * Drives the real io-lens.js full page with mocked endpoints.
 * jsdom cannot navigate, so location.reload() surfaces as a
 * VirtualConsole "navigation to another Document" error; that
 * count is the reload assertion, and the URL must be untouched.
 *
 * Run: NODE_PATH=<dir with jsdom> \
 *   node tests/purge-refresh-correlation.test.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  try {
    ({ JSDOM, VirtualConsole } =
      require('/tmp/iolens-test/node_modules/jsdom'));
  } catch (e2) {
    console.error('jsdom not found; install it test-only ' +
      '(see tests/README.md)');
    process.exit(2);
  }
}

const repo = path.join(__dirname, '..');
const pluginDir = path.join(repo,
  'source/usr/local/emhttp/plugins/io.lens');
const jsSource = fs.readFileSync(
  path.join(pluginDir, 'io-lens.js'), 'utf8');
const defaultCfg = {};
fs.readFileSync(path.join(pluginDir, 'default.cfg'), 'utf8')
  .split('\n').forEach((line) => {
    const m = /^([a-z_]+)="([^"]*)"/.exec(line.trim());
    if (m) defaultCfg[m[1]] = m[2];
  });

const CORR = '20261224T120000.000000000Z-abcd-000000000007';
const end = new Date(Date.now() - 1000);
const start = new Date(end.getTime() - 2000);
const END = end.toISOString();
const START = start.toISOString();

function snapshot() {
  return {
    time: END, window_start: START, window_end: END,
    window_sec: 2, correlation_id: CORR, mounts: [],
    disks: [{ device: 'disk3', logical: 'disk3',
      read_mbs: 10, write_mbs: 0, read_iops: 5,
      write_iops: 0, util_pct: 3 }],
    other_disks: [], processes: [],
    reads: [{ rel: 'media/Movies/example.mkv', share: 'media',
      disks: ['disk3'], sources: ['plex (docker)'],
      reads: 12, writes: 0, dir: false, last_seen: END }],
    writes: [], smb_open: [], metadata: [],
    metadata_counts: {}, metadata_mounts: [], overflow: [],
    history: [{ time: END, correlation_id: CORR,
      window_start: START, window_end: END,
      disks: { disk3: [10, 0, 5, 0] },
      diag: { overflows: 0, dropped_pid0: 0,
        system_noise: 0, sampled_dropped: 0,
        events_by_mount: {}, metadata_counts: {} } }],
    events_by_mount: {}, system_noise: 0, overflows: 0,
    dropped_pid0: 0, sampled_dropped: 0,
    mover: { active: false, files: [] },
    data: { state_bytes: 1, history_points: 1,
      history_span_sec: 2, history_bytes: 10,
      metadata_count: 0, fid_cache_count: 0 },
    capture_filenames: true, retained_filenames: true,
    retained: { available: true, enabled: true,
      pool: 'cache', path: '/mnt/cache/.io-lens/history',
      bytes: 4096, segments: 2, filenames: true,
      stored_detail: 'full', stored_full_records: 3,
      oldest: new Date(start.getTime() - 7200000).toISOString(),
      newest: END,
      stored_aggregate_records: 0,
      pools: [{ logical: 'cache', selected: true,
        total_bytes: 1000000000, free_bytes: 900000000 }] }
  };
}

function retainedRow() {
  return { time: END, time_utc: END,
    capture_time: END, capture_time_utc: END,
    window_start_utc: START, window_end_utc: END,
    window_sec: 2, correlation_id: CORR,
    correlation_legacy: false, aggregate: false,
    detail: 'full', rel: 'media/Movies/example.mkv',
    share: 'media', disks: ['disk3'],
    sources: ['plex (docker)'], direction: 'read',
    dir: false, files: 1, events: 12, reads: 12, writes: 0,
    last_seen: END };
}

async function settle() {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function makePage(scenario) {
  scenario = scenario || {};
  const virtualConsole = new VirtualConsole();
  const calls = { posts: [], copied: [], reloads: 0 };
  virtualConsole.on('jsdomError', (err) => {
    if (/navigation to another Document/.test(err.message)) {
      calls.reloads++;
    }
  });
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens' +
        '?disk=disk3#iol-settings',
      runScripts: 'outside-only', pretendToBeVisual: true,
      virtualConsole });
  const { window } = dom;
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.localStorage.setItem('iolens.refreshSecPrev', '5');
  window.localStorage.setItem('iolens.frozenSnapshot',
    JSON.stringify({ pausedAt: END, snap: snapshot() }));
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.HTMLElement.prototype.scrollIntoView = function () {};
  window.confirm = () => true;
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: (text) => {
      calls.copied.push(text); return Promise.resolve();
    } }
  });
  window.fetch = (url, opts) => {
    const respond = (body, status) => Promise.resolve({
      ok: !status || status < 400, status: status || 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body))
    });
    if (String(url).includes('state.php')) {
      return respond(snapshot());
    }
    if (opts && opts.method === 'POST') {
      const params = {};
      new window.URLSearchParams(opts.body.toString())
        .forEach((v, k) => { params[k] = v; });
      calls.posts.push(params);
      if (params.action === 'purge_data' ||
          params.action === 'purge_extended_history') {
        return scenario.purgeOk === false
          ? respond({ ok: false, error: 'purge_failed' }, 500)
          : respond({ ok: true });
      }
      if (params.action === 'retained_disk_series') {
        if (params.source !== 'extended') {
          return respond({ ok: true, series: [], buckets: 0,
            bucket_sec: 2, complete: true });
        }
        return respond({ ok: true, buckets: 1,
          bucket_sec: 3600, complete: true,
          series: [{ disk: 'disk3', points: [[
            Math.floor(start.getTime() / 1000) - 7200,
            5, 2, 5, 2, 10]] }] });
      }
      if (params.action === 'retained_query') {
        const rows = params.table === 'reads'
          ? [retainedRow()] : [];
        if (params.count === '1') {
          return respond({ ok: true, rows,
            total_rows: rows.length, total_pages: 1, page: 1,
            complete: true, sort_truncated: false,
            scanned_records: 1, records_in_range: 1,
            scanned_bytes: 100, truncated_scan: false,
            detail: { aggregate: 0, full: rows.length } });
        }
        return respond({ ok: true, rows, next_cursor: null,
          scanned_records: 1, records_in_range: 1,
          scanned_bytes: 100, truncated_scan: false });
      }
      return respond({ ok: true, cfg: {} });
    }
    return respond(Object.assign({}, defaultCfg, {
      ok: true, retained_enabled: 'yes',
      capture_filenames: 'yes', retained_filenames: 'yes',
      display_time_zone: 'UTC'
    }));
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  await settle();
  return { window, document: window.document, calls };
}

function button(document, text) {
  return Array.from(document.querySelectorAll('button'))
    .find((b) => b.textContent.trim() === text);
}

function assertPurgeReloaded(page, flash) {
  const { window, calls } = page;
  assert.strictEqual(calls.reloads, 1, 'one page reload');
  assert.strictEqual(window.location.search, '?disk=disk3',
    'query preserved');
  assert.strictEqual(window.location.hash, '#iol-settings',
    'hash preserved');
  assert.strictEqual(
    window.localStorage.getItem('iolens.refreshSec'), '5',
    'Pause cleared back to previous refresh rate');
  assert.strictEqual(
    window.localStorage.getItem('iolens.frozenSnapshot'), null,
    'frozen Pause snapshot cleared');
  assert.strictEqual(
    window.sessionStorage.getItem('iolens.purgeFlash'), flash);
  assert.ok(window.sessionStorage.getItem(
    'iolens.purgeAwaitingEmpty'), 'purge gate crosses reload');
}

(async () => {
  /* Accumulated purge success reloads. */
  {
    const page = await makePage();
    button(page.document, 'Purge accumulated data').click();
    await settle();
    assert.ok(page.calls.posts.some(
      (p) => p.action === 'purge_data'));
    assertPurgeReloaded(page,
      'Purged — RAM, Extended history and estimate cleared');
    console.log('ok accumulated purge reloads, Pause cleared');
  }

  /* Extended purge success reloads. */
  {
    const page = await makePage();
    button(page.document, 'PURGE EXTENDED HISTORY').click();
    await settle();
    assert.ok(page.calls.posts.some(
      (p) => p.action === 'purge_extended_history'));
    assertPurgeReloaded(page, 'Extended history purged');
    console.log('ok extended purge reloads');
  }

  /* Disable-and-clear success reloads. */
  {
    const page = await makePage();
    const toggle = page.document.querySelector(
      'input[aria-label="Keep extended history on cache pool"]');
    assert.ok(toggle && toggle.checked, 'retained toggle on');
    toggle.checked = false;
    toggle.dispatchEvent(new page.window.Event('change',
      { bubbles: true }));
    await settle();
    button(page.document, 'Clear history').click();
    await settle();
    assert.ok(page.calls.posts.some(
      (p) => p.action === 'purge_extended_history'));
    assertPurgeReloaded(page,
      'Extended history disabled and cleared — ' +
      'restart daemon to apply');
    console.log('ok disable-and-clear reloads');
  }

  /* Purge failure does not reload or clear Pause. */
  {
    const page = await makePage({ purgeOk: false });
    button(page.document, 'Purge accumulated data').click();
    await settle();
    assert.strictEqual(page.calls.reloads, 0,
      'failure must not reload');
    assert.strictEqual(page.window.localStorage.getItem(
      'iolens.refreshSec'), '0', 'Pause preserved on failure');
    assert.ok(page.window.localStorage.getItem(
      'iolens.frozenSnapshot'), 'frozen snapshot preserved');
    assert.match(page.document.querySelector('.iol-toast')
      .textContent, /Purge failed/);
    console.log('ok purge failure stays put');
  }

  /* Correlation: plain click copies; Ctrl+Click and
   * Ctrl+Enter focus the exact capture; CLEAR / LIVE exits. */
  {
    const page = await makePage();
    const { window, document, calls } = page;
    const cell = () => document.querySelector(
      'td[data-correlation-id="' + CORR + '"]');
    const graph = document.querySelector('.iol-snap-graph');
    assert.strictEqual(graph.getAttribute('data-graph-type'),
      'stacked-bars', 'Snapshots always stacked bars');
    assert.strictEqual(graph.getAttribute('data-domain-from'),
      String(Math.floor(start.getTime() / 1000) - 7200),
      'domain starts at oldest actual Extended sample');
    assert.strictEqual(graph.getAttribute('data-domain-to'),
      String(end.getTime() / 1000),
      'domain ends at newest actual RAM sample');
    assert.strictEqual(graph.getAttribute('data-boundary'),
      String(start.getTime() / 1000),
      'boundary at oldest RAM capture');
    assert.match(document.querySelector('.iol-snap-legend')
      .textContent, /Extended History read/);
    assert.match(document.querySelector('.iol-snap-legend')
      .textContent, /RAM write/);
    assert.match(document.querySelector('.iol-snap-legend')
      .textContent, /RAM begins/);
    assert.strictEqual(graph.getAttribute('data-ruler-minor-sec'),
      '900', 'short Snapshots domain uses quarter-hour minors');
    assert.strictEqual(graph.getAttribute('data-ruler-major-sec'),
      '3600', 'short Snapshots domain uses hour majors');
    assert.strictEqual(document.querySelector(
      '.iol-filter-flyover').style.display, 'none',
      'flyover hidden while live');
    assert.ok(cell(), 'correlation cell rendered');
    assert.match(cell().title,
      new RegExp('Correlation ID: ' + CORR));
    assert.match(cell().title, /Click to copy\./);
    assert.match(cell().title,
      /Ctrl\/Cmd\+Click to focus all views on this capture\./);

    cell().dispatchEvent(new window.MouseEvent('click',
      { bubbles: true }));
    await settle();
    assert.deepStrictEqual(calls.copied, [CORR],
      'plain click copies the full ID');
    assert.ok(!calls.posts.some(
      (p) => p.correlation_id === CORR),
      'plain click does not focus');

    const before = calls.posts.length;
    cell().dispatchEvent(new window.MouseEvent('click',
      { bubbles: true, ctrlKey: true }));
    await settle();
    const focusPosts = calls.posts.slice(before).filter(
      (p) => p.action === 'retained_query');
    assert.deepStrictEqual(
      Array.from(new Set(focusPosts.map((p) => p.table))).sort(),
      ['disks', 'metadata', 'overflow', 'processes',
       'reads', 'smb', 'writes'],
      'every selection table queried');
    assert.ok(focusPosts.every(
      (p) => p.correlation_id === CORR),
      'exact correlation filter on every table');
    assert.deepStrictEqual(calls.copied, [CORR],
      'Ctrl+Click does not copy');
    assert.match(document.querySelector('.iol-snap-readout')
      .textContent, /Focused capture/);
    const corrInput = document.querySelector(
      'input[aria-label="Filter history by ' +
      'correlation ID"]');
    assert.strictEqual(corrInput.value, CORR,
      'explorer correlation filter set exact');
    const clear = button(document, 'CLEAR / LIVE');
    assert.ok(clear && !clear.disabled, 'CLEAR / LIVE enabled');
    const flyover = document.querySelector('.iol-filter-flyover');
    assert.notStrictEqual(flyover.style.display, 'none',
      'flyover visible while filtered');
    assert.doesNotMatch(flyover.textContent, /Filter:/);
    assert.match(flyover.textContent, /Capture/);
    const flyoverIcon = flyover.querySelector(
      '.iol-filter-flyover-icon');
    assert.ok(flyoverIcon, 'flyover filter icon rendered');
    assert.strictEqual(flyoverIcon.getAttribute('role'), 'img');
    assert.strictEqual(flyoverIcon.getAttribute('aria-label'),
      'Filter');
    assert.strictEqual(flyoverIcon.title, 'Filter');
    assert.ok(flyoverIcon.querySelector('svg'),
      'flyover filter icon is inline SVG');
    const flyoverClear = flyover.querySelector(
      '.iol-filter-flyover-clear');
    assert.strictEqual(flyoverClear.getAttribute('aria-label'),
      'Clear all filters and return to Live');

    flyoverClear.click();
    await settle();
    assert.match(document.querySelector('.iol-snap-readout')
      .textContent, /^Live/);
    assert.strictEqual(corrInput.value, '',
      'CLEAR / LIVE clears explorer correlation filter');

    /* Keyboard: Ctrl+Enter focuses from the live table cell. */
    assert.ok(cell(), 'live correlation cell back after clear');
    cell().focus();
    const beforeKeys = calls.posts.length;
    cell().dispatchEvent(new window.KeyboardEvent('keydown',
      { key: 'Enter', ctrlKey: true, bubbles: true }));
    await settle();
    assert.ok(calls.posts.slice(beforeKeys).some(
      (p) => p.action === 'retained_query' &&
        p.correlation_id === CORR),
      'Ctrl+Enter focuses exact capture');
    assert.match(document.querySelector('.iol-snap-readout')
      .textContent, /Focused capture/);
    console.log('ok correlation copy / Ctrl+Click / ' +
      'Ctrl+Enter / flyover CLEAR-LIVE / actual-domain ' +
      'stacked bars');
  }
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
