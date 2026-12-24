/* Extended-history explorer column schema tests (node + jsdom).
 *
 * Drives the real io-lens.js full page with mocked state/config
 * endpoints and asserts the rendered explorer table, badge,
 * sort requests, copy view, and CSV export for all-aggregate,
 * mixed, full, and all-empty-identity datasets.
 *
 * Run:  TZ=America/Los_Angeles NODE_PATH=<dir with jsdom> \
 *         node tests/retained-explorer.test.js
 * (jsdom is a test-only dependency; the plugin ships no JS
 * dependencies. See tests/README.md.)
 */
'use strict';
process.env.TZ = process.env.TZ || 'America/Los_Angeles';
const fs = require('fs');
const path = require('path');
const assert = require('assert');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch (e) {
  try {
    ({ JSDOM } = require('/tmp/iolens-test/node_modules/jsdom'));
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

const TIME = '2026-12-24T10:14:07Z'; // 02:14:07 PST
function aggRow(extra) {
  return Object.assign({
    time: TIME, window_sec: 2, aggregate: true,
    detail: 'aggregate', rel: '[REDACTED]', share: 'media',
    disks: ['disk3'], sources: ['SMB 192.0.2.50 (exampleuser)'],
    direction: 'read', dir: false, files: 4, events: 120,
    reads: 120, writes: 0
  }, extra || {});
}
function fullRow(extra) {
  return Object.assign({
    time: TIME, window_sec: 2, aggregate: false,
    detail: 'full', rel: 'media/Movies/example.mkv',
    share: 'media', disks: ['disk3'],
    sources: ['plex (docker)'], direction: 'read', dir: false,
    files: 1, events: 90, reads: 90, writes: 3,
    last_seen: TIME
  }, extra || {});
}

function snapshot() {
  return {
    time: TIME, window_sec: 2, mounts: [],
    disks: [{ device: 'disk3', read_mbs: 10, write_mbs: 0,
      read_iops: 5, write_iops: 0, util_pct: 3 }],
    other_disks: [], processes: [], reads: [], writes: [],
    smb_open: [], metadata: [], metadata_counts: {},
    metadata_mounts: [], history: [], events_by_mount: {},
    system_noise: 0, overflows: 0, dropped_pid0: 0,
    sampled_dropped: 0, mover: { active: false, files: [] },
    data: { state_bytes: 1, history_points: 0,
      history_span_sec: 0, history_bytes: 0,
      metadata_count: 0, fid_cache_count: 0 },
    capture_filenames: false,
    retained: { available: true, enabled: true, pool: 'cache',
      bytes: 4096, segments: 2, filenames: false,
      pools: [{ logical: 'cache' }] }
  };
}

async function makePage(scenario) {
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens',
      runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = { posts: [], copied: [], downloads: [] };
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.HTMLCanvasElement.prototype.getContext = () => null;
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: (text) => {
      calls.copied.push(text); return Promise.resolve();
    } }
  });
  window.URL.createObjectURL = (blob) => {
    calls.downloads.push(blob);
    return 'blob:test';
  };
  window.URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () {
    calls.downloadName = this.download;
  };
  window.fetch = (url, opts) => {
    const respond = (body) => Promise.resolve({
      ok: true, status: 200,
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
      if (params.action === 'retained_disk_series') {
        return respond({ ok: true, series: [], buckets: 0,
          bucket_sec: 360, complete: true });
      }
      if (params.action === 'retained_query') {
        const rows = scenario.rows;
        const agg = rows.filter((r) => r.aggregate).length;
        if (params.count === '1') {
          return respond({ ok: true, rows,
            total_rows: rows.length, total_pages: 1, page: 1,
            complete: true, sort_truncated: false,
            scanned_records: 3, scanned_bytes: 4096,
            truncated_scan: false,
            detail: scenario.detail ||
              { aggregate: agg, full: rows.length - agg } });
        }
        return respond({ ok: true, rows, next_cursor: null,
          scanned_records: 3, scanned_bytes: 4096,
          truncated_scan: false });
      }
      return respond({ ok: true, cfg: {} });
    }
    return respond(Object.assign({}, defaultCfg, {
      ok: true, retained_enabled: 'yes',
      capture_filenames: 'no', retained_filenames: 'no',
      table_sorts: scenario.tableSorts || ''
    }));
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  // Let config + snapshot + auto-query promises settle.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 10));
    const table = window.document.querySelector(
      '.iol-retained-table');
    if (table && table.querySelector('tbody tr td') &&
        !table.querySelector('tr[data-iol-empty]')) break;
  }
  return { window, calls, document: window.document };
}

function headers(document) {
  return Array.from(document.querySelectorAll(
    '.iol-retained-table thead th[data-iol-label]'))
    .map((th) => th.getAttribute('data-iol-label'));
}
function colIds(document) {
  return Array.from(document.querySelectorAll(
    '.iol-retained-table thead th[data-iol-col]'))
    .map((th) => th.getAttribute('data-iol-col'));
}
function bodyRows(document) {
  return Array.from(document.querySelectorAll(
    '.iol-retained-table tbody tr')).map((tr) =>
      Array.from(tr.querySelectorAll('td')).slice(1)
        .map((td) => td.textContent));
}
function badge(document) {
  const el = document.querySelector(
    '.iol-retained-detail-badge');
  return el && el.style.display !== 'none'
    ? el.textContent : '';
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

(async () => {
  /* 1. All-aggregate reads, including legacy duplicate keys
   * the frontend must never union into columns. */
  {
    const legacy = aggRow({ disk: 'disk3', source: 'x',
      record_time: TIME, time_unix: 1766576047,
      members: [{ device: 'disk3' }], pids: [1] });
    const { document, calls } = await makePage({
      rows: [legacy, aggRow({ share: 'sync',
        sources: ['rsync'], disks: ['cache'], files: 2,
        events: 40, reads: 40 })]
    });
    assert.deepStrictEqual(headers(document), [
      'Time (Local)', 'Time (UTC)', 'Window (s)', 'Disk',
      'Share', 'Sources', 'Files', 'Reads'
    ], 'all-aggregate headers');
    assert.strictEqual(badge(document),
      'Aggregate rows · filenames redacted');
    const rows = bodyRows(document);
    assert.match(rows[0][0], /2026-12-24 02:14:07 PST/);
    assert.doesNotMatch(rows[0][0], /America|Los_Angeles/);
    assert.strictEqual(rows[0][1], '2026-12-24 10:14:07 UTC');
    assert.strictEqual(rows[0][3], 'disk3');
    assert.strictEqual(rows[0][4], 'media');
    assert.match(rows[0][5], /SMB 192\.0\.2\.50/);
    // Copy view: same columns, aggregate note in provenance.
    document.querySelector('.iol-retained-pager ' +
      '.iol-pager-btn').click();
    await settle();
    const tsv = calls.copied[calls.copied.length - 1];
    assert.match(tsv, /aggregate rows, filenames redacted/);
    assert.match(tsv, /Time \(Local\)\tTime \(UTC\)/);
    assert.doesNotMatch(tsv, /Time Unix|Record Time|Aggregate\t/);
    // Export: chronological cursor walk, same CSV schema.
    const exportBtn = Array.from(document.querySelectorAll(
      '.iol-retained-pager .iol-pager-btn'))
      .find((b) => b.textContent === 'EXPORT RANGE');
    exportBtn.click();
    await settle();
    assert.strictEqual(calls.downloads.length, 1,
      'export downloads one CSV');
    const csv = await calls.downloads[0].text();
    assert.match(csv, /^Time \(Local\),Time \(UTC\),Window \(s\),Disk,Share,Sources,Files,Reads/m);
    assert.doesNotMatch(csv, /time_unix|record_time|Aggregate/);
    assert.match(csv, /2026-12-24 02:14:07 PST/);
    console.log('ok all-aggregate (badge, unified Disk/Sources, ' +
      'Local/UTC, copy, export)');
  }

  /* 2. Mixed aggregate/full: compact Detail column, File and
   * other-direction Writes return. */
  {
    const { document } = await makePage({
      rows: [aggRow(), fullRow()]
    });
    const heads = headers(document);
    assert.ok(heads.includes('Detail'), 'mixed shows Detail');
    assert.ok(heads.includes('File'), 'mixed shows File');
    assert.ok(heads.includes('Writes'),
      'nonzero other-direction count shows');
    assert.ok(!heads.includes('Aggregate'));
    assert.ok(!heads.includes('Direction'),
      'direction implied by Reads table');
    assert.ok(!heads.includes('Events'),
      'events duplicates reads');
    assert.strictEqual(badge(document),
      'Mixed aggregate/full rows');
    const detailIdx = heads.indexOf('Detail');
    const rows = bodyRows(document);
    assert.strictEqual(rows[0][detailIdx], 'Aggregate');
    assert.strictEqual(rows[1][detailIdx], 'Full');
    console.log('ok mixed (Detail column, no duplicates)');
  }

  /* 3. Full only: no Detail, no badge. */
  {
    const { document } = await makePage({
      rows: [fullRow(), fullRow({ rel: 'sync/a.bin',
        share: 'sync', writes: 0 })]
    });
    assert.ok(!headers(document).includes('Detail'));
    assert.strictEqual(badge(document), '');
    assert.ok(headers(document).includes('File'));
    console.log('ok full (no Detail column or badge)');
  }

  /* 4. All-empty Share/Sources identity hides both columns
   * (legacy aggregates with no identity to recover). */
  {
    const { document } = await makePage({
      rows: [aggRow({ share: '', sources: [] })]
    });
    const heads = headers(document);
    assert.ok(!heads.includes('Share'), 'empty Share hides');
    assert.ok(!heads.includes('Sources'), 'empty Sources hides');
    assert.ok(heads.includes('Disk'));
    console.log('ok all-empty identity columns hide');
  }

  /* 5. Legacy saved sort migrates; header clicks request the
   * normalized sort ids. */
  {
    const { document, calls } = await makePage({
      rows: [aggRow()],
      tableSorts: 'retained-reads=time_unix:desc'
    });
    const firstQuery = calls.posts.find(
      (p) => p.action === 'retained_query');
    assert.strictEqual(firstQuery.sort, 'time_local',
      'time_unix saved sort migrates to time_local');
    assert.strictEqual(firstQuery.dir, 'desc');
    const diskHead = Array.from(document.querySelectorAll(
      '.iol-retained-table thead th'))
      .find((th) => th.getAttribute('data-iol-col') === 'disks');
    diskHead.querySelector('button').click();
    await settle();
    const queries = calls.posts.filter(
      (p) => p.action === 'retained_query');
    assert.strictEqual(queries[queries.length - 1].sort, 'disks');
    const utcHead = Array.from(document.querySelectorAll(
      '.iol-retained-table thead th'))
      .find((th) => th.getAttribute('data-iol-col') ===
        'time_utc');
    utcHead.querySelector('button').click();
    await settle();
    const queries2 = calls.posts.filter(
      (p) => p.action === 'retained_query');
    assert.strictEqual(queries2[queries2.length - 1].sort,
      'time_utc');
    console.log('ok sort migration + normalized sort ids');
  }

  /* 6. Metadata: event-time pair only when it differs;
   * singular disk/source unify into Disk/Sources. */
  {
    const metaRow = {
      time: TIME, event_time: '2026-12-24T10:13:59Z',
      window_sec: 2, aggregate: true, detail: 'aggregate',
      type: 'rename', old: '[REDACTED]', new: '[REDACTED]',
      disk: 'disk1', share: 'media', source: 'smbd',
      pid: 4242, dir: false, count: 3
    };
    const page = await makePage({ rows: [metaRow] });
    const sel = page.document.querySelector(
      'select[aria-label="Extended history table"]');
    sel.value = 'metadata';
    sel.dispatchEvent(new page.window.Event('change',
      { bubbles: true }));
    await settle();
    const heads = headers(page.document);
    assert.deepStrictEqual(heads, [
      'Time (Local)', 'Time (UTC)', 'Event Time (Local)',
      'Event Time (UTC)', 'Window (s)', 'Type', 'Disk',
      'Share', 'Sources', 'PID', 'Count'
    ], 'metadata headers: ' + heads.join(','));
    assert.deepStrictEqual(colIds(page.document).filter(
      (id) => id === 'disks' || id === 'sources'),
      ['disks', 'sources']);
    const rows = bodyRows(page.document);
    assert.match(rows[0][2], /02:13:59 PST/);
    assert.strictEqual(rows[0][8], 'smbd');
    console.log('ok metadata (event pair, unified identity)');
  }

  console.log('retained-explorer tests passed');
  // Page timers (toasts, pollers) would otherwise hold node.
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
