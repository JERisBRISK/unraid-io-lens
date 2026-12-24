/* Table column layout tests (node + jsdom): drag reorder,
 * resize, keyboard alternatives, flash persistence payload,
 * reset, and duplicate-time column scrubbing. */
'use strict';
process.env.TZ = process.env.TZ || 'America/Los_Angeles';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); }
catch (e) { ({ JSDOM } = require('/tmp/iolens-test/node_modules/jsdom')); }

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
const TIME = '2026-12-24T20:48:07.104657687Z';
const fileRow = {
  rel: 'media/Movies/example.mkv', share: 'media',
  disks: ['disk5'], sources: ['SMB 192.0.2.50 (alex)'],
  reads: 989, writes: 0, dir: false, last_seen: TIME
};
function snapshot() {
  return {
    time: TIME, window_sec: 2,
    window_start: '2026-12-24T20:48:05.104657687Z',
    window_end: TIME,
    correlation_id: '20261224T204551.101494314Z-ddcb35c1-000000000068',
    boot_epoch: '2026-12-24T20:45:51.101494314Z', sequence: 68,
    mounts: [], other_disks: [],
    disks: [{ device: 'disk5', read_mbs: 3, write_mbs: 0,
      read_iops: 5, write_iops: 0, util_pct: 3 }],
    processes: [{ comm: 'smbd', pid: 4242, read_mbs: 3,
      write_mbs: 0, block_read_mbs: 3, block_write_mbs: 0 }],
    reads: [fileRow], writes: [],
    smb_open: [{ client: '192.0.2.50', user: 'alex',
      share: 'media', rel: 'Movies/example.mkv',
      access: 'R', count: 1, pid: 4242 }],
    metadata: [{ time: TIME, type: 'rename',
      old: 'media/a.mkv', new: 'media/b.mkv', disk: 'disk5',
      source: 'smbd', pid: 4242, dir: false, count: 1,
      event_sequence: 85 }],
    metadata_counts: {}, metadata_mounts: [], history: [],
    events_by_mount: {}, system_noise: 0, overflows: 0,
    dropped_pid0: 0, sampled_dropped: 0, overflow: [],
    mover: { active: false, files: [] },
    data: { state_bytes: 1, history_points: 0,
      history_span_sec: 0, history_bytes: 0,
      metadata_count: 1, fid_cache_count: 0 },
    capture_filenames: true,
    retained: { available: true, enabled: true, pool: 'cache',
      bytes: 4096, segments: 1, filenames: true,
      stored_detail: 'full', stored_full_records: 1,
      stored_aggregate_records: 0,
      pools: [{ logical: 'cache' }] }
  };
}
async function settle() {
  for (let i = 0; i < 12; i++)
    await new Promise((r) => setTimeout(r, 10));
}
async function makePage(tableColumns) {
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens',
      runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = { posts: [] };
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.fetch = (url, opts) => {
    const respond = (body) => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body))
    });
    if (String(url).includes('state.php'))
      return respond(snapshot());
    if (opts && opts.method === 'POST') {
      const params = {};
      new window.URLSearchParams(opts.body.toString())
        .forEach((v, k) => { params[k] = v; });
      calls.posts.push(params);
      if (params.action === 'retained_disk_series')
        return respond({ ok: true, series: [], buckets: 0,
          bucket_sec: 360, complete: true });
      if (params.action === 'retained_query')
        return respond({ ok: true, rows: [Object.assign({
          time: TIME, time_utc: TIME, capture_time: TIME,
          capture_time_utc: TIME, window_sec: 2,
          aggregate: false, detail: 'full',
          correlation_id:
            '20261224T204551.101494314Z-ddcb35c1-000000000068'
        }, fileRow)], total_rows: 1, total_pages: 1, page: 1,
          complete: true, sort_truncated: false,
          scanned_records: 1, records_in_range: 1,
          scanned_bytes: 100, truncated_scan: false,
          detail: { aggregate: 0, full: 1 } });
      return respond({ ok: true, cfg: {} });
    }
    return respond(Object.assign({}, defaultCfg, {
      ok: true, retained_enabled: 'yes',
      capture_filenames: 'yes', retained_filenames: 'yes',
      table_columns: tableColumns || '',
      display_time_zone: 'UTC'
    }));
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  await settle();
  return { window, document: window.document, calls };
}
function tableByTitle(document, title) {
  return document.querySelector(
    'table[data-iol-title="' + title + '"]');
}
function colIds(table) {
  return Array.from(table.querySelectorAll(
    'thead th[data-iol-col]'))
    .map((th) => th.getAttribute('data-iol-col'));
}
function pointer(window, type, x, y) {
  const ev = new window.MouseEvent(type, {
    bubbles: true, cancelable: true, button: 0,
    clientX: x, clientY: y || 0
  });
  return ev;
}

(async () => {
  /* Defaults: general to specific, one Time column. */
  {
    const { document } = await makePage('');
    assert.deepStrictEqual(colIds(tableByTitle(
      document, 'Heaviest reads')),
      ['correlation_id', 'time', 'disks', 'share', 'source',
       'file', 'windows', 'events', 'other', 'last_seen']);
    const heaviest = tableByTitle(document, 'Heaviest reads');
    const windowsCell = heaviest.querySelector(
      'tbody td[data-copy="1"]');
    assert.ok(windowsCell, 'live Heaviest row shows Windows=1');
    assert.match(windowsCell.title,
      /Aggregated from 1 capture window/);
    assert.match(document.body.textContent,
      /Read events is a range total/);
    assert.match(document.body.textContent,
      /History Reads instead shows one raw row per capture window/);
    assert.match(document.body.textContent,
      /History rows are raw per-capture records/);
    assert.deepStrictEqual(colIds(tableByTitle(
      document, 'Metadata events')),
      ['correlation_id', 'time', 'event_sequence', 'type',
       'disk', 'source', 'pid', 'file_old', 'file_new',
       'count']);
    assert.deepStrictEqual(colIds(tableByTitle(
      document, 'SMB open files')),
      ['correlation_id', 'time', 'client', 'user', 'share',
       'access', 'file', 'count', 'pid']);
    const retained = document.querySelector(
      '.iol-retained-table');
    assert.deepStrictEqual(colIds(retained),
      ['correlation_id', 'time', 'disks', 'share', 'sources',
       'rel', 'reads'],
      'retained duplicate time_utc/capture_time scrubbed');
    console.log('ok defaults general-to-specific, one Time');
  }

  /* Persisted layout applies on load. */
  {
    const { document } = await makePage(
      'reads=file@640,correlation_id,time@300,disks,share,source,events,other,last_seen;' +
      'retained-reads=rel@700,correlation_id,time,disks,share,sources,reads');
    assert.deepStrictEqual(colIds(tableByTitle(
      document, 'Heaviest reads')).slice(0, 3),
      ['file', 'correlation_id', 'time']);
    const fileCol = tableByTitle(document, 'Heaviest reads')
      .querySelector('col[data-iol-col="file"]');
    assert.strictEqual(fileCol.style.width, '640px');
    assert.deepStrictEqual(colIds(document.querySelector(
      '.iol-retained-table')).slice(0, 3),
      ['rel', 'correlation_id', 'time']);
    console.log('ok persisted order/widths apply');
  }

  /* Drag reorder suppresses sort click; resize persists;
   * keyboard move/resize; reset restores defaults. */
  {
    const { window, document, calls } = await makePage('');
    const table = tableByTitle(document, 'Heaviest reads');
    const heads = Array.from(table.querySelectorAll(
      'thead th[data-iol-col]'));
    heads.forEach((th, i) => {
      th.getBoundingClientRect = () => ({
        left: i * 100, right: i * 100 + 100, width: 100,
        top: 0, bottom: 30, height: 30
      });
    });
    const fileBtn = table.querySelector(
      'th[data-iol-col="file"] .iol-sortbtn');
    fileBtn.dispatchEvent(pointer(window, 'pointerdown', 550));
    document.dispatchEvent(pointer(window, 'pointermove', 240));
    document.dispatchEvent(pointer(window, 'pointerup', 240));
    await settle();
    assert.strictEqual(colIds(tableByTitle(
      document, 'Heaviest reads'))[2], 'file',
      'drag moved File before Disk(s)');
    assert.ok(calls.posts.some((p) =>
      p.table_columns && p.table_columns.includes('reads=') &&
      p.table_columns.includes('file,disks')),
      'drag order posted to flash config');
    assert.ok(!calls.posts.some((p) => p.table_sorts),
      'drag did not sort');

    const table2 = tableByTitle(document, 'Heaviest reads');
    const handle = table2.querySelector(
      'th[data-iol-col="file"] .iol-col-resize');
    handle.dispatchEvent(pointer(window, 'pointerdown', 300));
    document.dispatchEvent(pointer(window, 'pointermove', 380));
    document.dispatchEvent(pointer(window, 'pointerup', 380));
    await settle();
    assert.ok(calls.posts.some((p) =>
      p.table_columns && /file@624/.test(p.table_columns)),
      'resize width posted: ' + JSON.stringify(calls.posts));

    const table3 = tableByTitle(document, 'Heaviest reads');
    const shareBtn = table3.querySelector(
      'th[data-iol-col="share"] .iol-sortbtn');
    shareBtn.focus();
    shareBtn.dispatchEvent(new window.KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'ArrowLeft',
      altKey: true
    }));
    await settle();
    assert.ok(colIds(tableByTitle(document,
      'Heaviest reads')).indexOf('share') <
      colIds(tableByTitle(document,
        'Heaviest reads')).indexOf('disks'),
      'Alt+Left moved Share');
    const shareBtn2 = tableByTitle(document, 'Heaviest reads')
      .querySelector('th[data-iol-col="share"] .iol-sortbtn');
    shareBtn2.dispatchEvent(new window.KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'ArrowRight',
      altKey: true, shiftKey: true
    }));
    await settle();
    assert.ok(calls.posts.some((p) =>
      p.table_columns && /share@240/.test(p.table_columns)),
      'Alt+Shift+Right resized Share');

    const reset = Array.from(document.querySelectorAll(
      '.iol-pager-btn')).find((b) =>
        b.textContent === 'RESET COLUMNS');
    reset.click();
    await settle();
    assert.deepStrictEqual(colIds(tableByTitle(
      document, 'Heaviest reads')).slice(0, 3),
      ['correlation_id', 'time', 'disks']);
    assert.ok(calls.posts.some((p) =>
      p.table_columns === '' ||
      (p.table_columns && !p.table_columns.includes('reads='))),
      'reset posted');
    console.log('ok drag/resize/keyboard/reset persistence');
  }
  console.log('table-columns tests passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
