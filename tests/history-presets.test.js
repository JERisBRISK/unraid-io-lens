/* History preset availability / rename / Snapshots tooltip
 * tests (node + jsdom). Run like the other tests; see
 * tests/README.md. */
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
const cssSource = fs.readFileSync(
  path.join(pluginDir, 'io-lens.css'), 'utf8');
const defaultCfg = {};
fs.readFileSync(path.join(pluginDir, 'default.cfg'), 'utf8')
  .split('\n').forEach((line) => {
    const m = /^([a-z_]+)="([^"]*)"/.exec(line.trim());
    if (m) defaultCfg[m[1]] = m[2];
  });
const NOW = Math.floor(Date.now() / 1000);
const CORR = (NOW - 60) + '000000000-abcd-000000000042';

function snapshot(scenario) {
  const span = scenario.span || 0;
  const now = NOW + (scenario.nowOffset || 0);
  return {
    time: new Date(now * 1000).toISOString(), window_sec: 2,
    mounts: [], other_disks: [], processes: [],
    disks: (scenario.disks || []).map((device, i) => ({
      device, read_mbs: 12 - i * 3, write_mbs: 3,
      read_iops: 40 - i * 10, write_iops: 10, util_pct: 5 })),
    reads: [], writes: [], smb_open: [], metadata: [],
    metadata_counts: {}, metadata_mounts: [],
    history: [{ time: new Date((NOW - 60) * 1000).toISOString(),
      window_sec: 2, correlation_id: CORR,
      window_start: new Date((NOW - 62) * 1000).toISOString(),
      window_end: new Date((NOW - 60) * 1000).toISOString(),
      disks: { disk1: [12, 3], disk3: [9, 3],
        disk5: [6, 3] },
      iops: { disk1: [40, 10], disk3: [30, 10],
        disk5: [20, 10] } }],
    extended_series: span > 3600 ? [{ t: NOW - span, r: 4, w: 1,
      bucket_sec: 3600, disks: {} }] : [],
    events_by_mount: {}, system_noise: 0, overflows: 0,
    dropped_pid0: 0, sampled_dropped: 0,
    mover: { active: false, files: [] },
    data: { state_bytes: 1, history_points: 1,
      history_span_sec: 60, history_bytes: 10,
      metadata_count: 0, fid_cache_count: 0 },
    capture_filenames: true,
    ram_history: { bytes: 1024, segments: 1,
      oldest: new Date((now - 3600) * 1000).toISOString(),
      newest: new Date(now * 1000).toISOString() },
    retained: { available: scenario.available !== false,
      enabled: scenario.enabled !== false, pool: 'cache',
      bytes: span ? 4096 : 0, segments: span ? 2 : 0,
      span_sec: span + (scenario.nowOffset || 0),
      oldest: span ? new Date((NOW - span) * 1000).toISOString()
        : null,
      newest: span ? new Date(now * 1000).toISOString() : null,
      filenames: true, stored_detail: 'full',
      pools: [{ logical: 'cache' }] }
  };
}

async function settle() {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}
async function makePage(scenario) {
  scenario = scenario || {};
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens',
      runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = { posts: [], opened: [] };
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.HTMLCanvasElement.prototype.getContext = () => null;
  calls.copied = [];
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: (t) => {
      calls.copied.push(t); return Promise.resolve();
    } } });
  window.open = (url, name) => {
    calls.opened.push({ url, name }); return {};
  };
  window.fetch = (url, opts) => {
    const respond = (body) => Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)) });
    if (String(url).includes('state.php')) {
      return respond(snapshot(scenario));
    }
    if (opts && opts.method === 'POST') {
      const params = {};
      new window.URLSearchParams(opts.body.toString())
        .forEach((v, k) => { params[k] = v; });
      calls.posts.push(params);
      if (params.action === 'retained_disk_series') {
        const ext = params.buckets === '360' && scenario.span
          ? [{ disk: 'disk1',
              points: [[NOW - scenario.span, 4, 1]] }] : [];
        return respond({ ok: true, series: ext,
          buckets: ext.length, bucket_sec: 3600,
          complete: true });
      }
      if (params.action === 'retained_query') {
        const scoped = params.correlation_id === CORR;
        const rows = scoped || scenario.focusRow ? [{
          time: new Date((NOW - 60) * 1000).toISOString(),
          time_utc: new Date((NOW - 60) * 1000).toISOString(),
          time_kind: 'capture_window', window_sec: 2,
          correlation_id: CORR,
          window_start_utc:
            new Date((NOW - 62) * 1000).toISOString(),
          window_end_utc:
            new Date((NOW - 60) * 1000).toISOString(),
          capture_time_utc:
            new Date((NOW - 60) * 1000).toISOString(),
          aggregate: false, detail: 'full',
          rel: 'media/Movies/example.mkv', share: 'media',
          disks: ['disk3'], sources: ['plex'],
          direction: 'read', dir: false, reads: 10, writes: 0,
          events: 10 }].concat(scoped ? [] : [{
          time: new Date((NOW - 58) * 1000).toISOString(),
          time_utc: new Date((NOW - 58) * 1000).toISOString(),
          time_kind: 'capture_window', window_sec: 2,
          correlation_id: CORR.replace(/42$/, '43'),
          window_start_utc:
            new Date((NOW - 60) * 1000).toISOString(),
          window_end_utc:
            new Date((NOW - 58) * 1000).toISOString(),
          capture_time_utc:
            new Date((NOW - 58) * 1000).toISOString(),
          aggregate: false, detail: 'full',
          rel: 'nfk/Docs/notes.txt', share: 'nfk',
          disks: ['disk1'], sources: ['rsync'],
          direction: 'read', dir: false, reads: 4, writes: 0,
          events: 4 }]) : [];
        const shareMediaOnly = params.limit === '500' && params.filters &&
          params.filters.includes('"media"') &&
          !params.filters.includes('"nfk"');
        const advanced = +params.to >= NOW + 30 && rows.length;
        const mediaRows = rows.slice(0, 1).concat(advanced ? [
          Object.assign({}, rows[0], {
            time: new Date((NOW + 30) * 1000).toISOString(),
            time_utc: new Date((NOW + 30) * 1000).toISOString(),
            correlation_id: CORR.replace(/42$/, '44'),
            window_start_utc:
              new Date((NOW + 28) * 1000).toISOString(),
            window_end_utc:
              new Date((NOW + 30) * 1000).toISOString(),
            capture_time_utc:
              new Date((NOW + 30) * 1000).toISOString(),
            reads: 5, events: 5 })] : []);
        const outRows = params.table === 'disks'
          ? (shareMediaOnly ? mediaRows : rows)
              .map((row) => Object.assign({}, row, {
                read_mbs: 12, write_mbs: 3,
                read_iops: 40, write_iops: 10, util_pct: 5 }))
          : shareMediaOnly ? mediaRows
            : advanced && params.filters &&
                params.filters.includes('"media"')
              ? mediaRows : rows;
        return respond({ ok: true, rows: outRows,
          total_rows: outRows.length,
          total_pages: 1, page: 1, complete: true,
          scanned_records: 1, records_in_range: 0,
          scanned_bytes: 10, truncated_scan: false,
          detail: { aggregate: 0, full: 0 },
          table_counts: scoped
            ? { reads: 1, writes: 1, metadata: 1, processes: 1,
                smb: 1, overflow: 1, disks: 1 }
            : { reads: advanced ? 13 : 12, writes: 0, metadata: 3,
                processes: 44, smb: advanced ? 1366 : 1365,
                overflow: 0, disks: 16 },
          table_counts_complete: !scenario.partialCounts });
      }
      return respond({ ok: true, cfg: {} });
    }
    return respond(Object.assign({}, defaultCfg, {
      ok: true, retained_enabled: 'yes',
      capture_filenames: 'yes', retained_filenames: 'yes',
      display_time_zone: 'UTC' }));
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  await settle();
  return { window, document: window.document, calls, scenario };
}
function preset(document, label) {
  return Array.from(document.querySelectorAll(
    '.iol-retained-preset')).find(
      (b) => b.textContent === label);
}
function sectionCount(document, id) {
  const h = document.getElementById(id);
  const c = h && h.querySelector('.iol-section-count');
  return c ? c.textContent : null;
}
/* Pivot scroll preservation: record any scrollIntoView,
 * fake a scrolled page, and give the clicked section a
 * document position tests can shift to simulate sections
 * above it changing height during the filtered re-render. */
function stubPivotScroll(page, sectionId) {
  const state = { scrollIntoViewCalls: [], scrollY: 4200,
    layoutTop: 4320 };
  page.window.HTMLElement.prototype.scrollIntoView =
    function () { state.scrollIntoViewCalls.push(this); };
  Object.defineProperty(page.window, 'scrollY', {
    configurable: true,
    get: () => state.scrollY,
    set: (v) => { state.scrollY = v; } });
  page.window.scrollBy = (x, y) => { state.scrollY += y; };
  const heading = page.document.getElementById(sectionId);
  heading.getBoundingClientRect = () => ({
    top: state.layoutTop - state.scrollY,
    bottom: state.layoutTop - state.scrollY + 30,
    left: 0, right: 100, width: 100, height: 30 });
  return state;
}
function queries(calls) {
  return calls.posts.filter(
    (p) => p.action === 'retained_query');
}
function series(calls) {
  return calls.posts.filter(
    (p) => p.action === 'retained_disk_series' &&
      p.buckets === '240');
}

(async () => {
  /* Default 1H RAM; longer presets dimmed with reasons while
   * persisted span is under an hour. Rename: History section,
   * Extended History storage terminology retained. */
  {
    const { document, calls } = await makePage({ span: 1800 });
    assert.strictEqual(preset(document, '1h')
      .getAttribute('aria-pressed'), 'true');
    for (const label of ['24h', '3d', '7d']) {
      const b = preset(document, label);
      assert.strictEqual(b.getAttribute('aria-disabled'),
        'true', label + ' dimmed');
      assert.ok(b.classList.contains('iol-preset-unavailable'));
      assert.match(b.title, /more than/);
    }
    assert.match(preset(document, '24h').title,
      /currently 30m 0s/);
    assert.ok(queries(calls).length >= 1);
    assert.ok(queries(calls).every((p) => p.source === 'ram'),
      'default table source RAM');
    assert.ok(series(calls).every((p) => p.source === 'ram'),
      'default graph source RAM');
    const before = queries(calls).length;
    preset(document, '24h').click();
    await settle();
    assert.strictEqual(queries(calls).length, before,
      'unavailable preset click does not query');
    assert.strictEqual(preset(document, '1h')
      .getAttribute('aria-pressed'), 'true');
    assert.ok(Array.from(document.querySelectorAll(
      '.iol-section-title')).some(
        (e) => e.textContent === 'History'),
      'section renamed History');
    assert.match(document.body.textContent,
      /Extended history storage|Extended History/,
      'storage terminology remains');
    assert.match(document.querySelector(
      '.iol-retained-explorer-state').textContent,
      /History · RAM last hour/);
    const options = Array.from(document.querySelectorAll(
      '[aria-label="History table"] option'))
      .map((o) => o.textContent);
    assert.ok(options.includes('Writes (0 in range)'),
      'dropdown zero count: ' + options);
    assert.ok(options.includes('SMB (1365 in range)'),
      'dropdown count: ' + options);
    assert.strictEqual(sectionCount(document, 'iol-history'),
      '(1440 in range)',
      'History header count sums all table_counts');
    assert.strictEqual(sectionCount(document, 'iol-reads'),
      '(0 in range)', 'live Reads header count');
    assert.ok(document.getElementById('iol-reads')
      .classList.contains('iol-section-empty'),
      'empty section header dimmed');
    assert.ok(!document.getElementById('iol-history')
      .classList.contains('iol-section-empty'),
      'non-empty section header not dimmed');
    const readsToggle = document.querySelector(
      '#iol-reads .iol-section-toggle');
    assert.match(readsToggle.getAttribute('aria-label'),
      /currently 0 in range/);
    readsToggle.click();
    assert.strictEqual(readsToggle.getAttribute('aria-expanded'),
      'false', 'empty section still expandable/collapsible');
    readsToggle.click();
    const graph = document.querySelector(
      '.iol-retained-graph-wrap');
    const controls = document.querySelector(
      '.iol-retained-controls');
    const tableWrap = document.querySelector(
      '.iol-retained-table').closest('.iol-table-scroll');
    const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
    assert.ok(graph.compareDocumentPosition(controls) &
      FOLLOWING, 'controls below graph');
    assert.ok(controls.compareDocumentPosition(tableWrap) &
      FOLLOWING, 'table below controls');
    console.log('ok default 1H RAM + dimmed longer presets');
  }

  /* Partial table-count scan: History header sum is a
   * lower bound. */
  {
    const { document } = await makePage(
      { span: 1800, partialCounts: true });
    assert.strictEqual(sectionCount(document, 'iol-history'),
      '(≥1440 in range)',
      'History header partial sum lower bound');
    const options = Array.from(document.querySelectorAll(
      '[aria-label="History table"] option'))
      .map((o) => o.textContent);
    assert.ok(options.includes('SMB (≥1365 in range)'),
      'dropdown partial count: ' + options);
    console.log('ok History header partial count sum');
  }

  /* Clicking the only selected disk deselects to all disks
   * in the current set; ctrl/cmd toggling it off does too. */
  {
    const page = await makePage({
      span: 1800, disks: ['disk1', 'disk3', 'disk5'] });
    const card = (name) => Array.from(
      page.document.querySelectorAll('.iol-disk')).find(
        (c) => c.querySelector('.iol-disk-name')
          .textContent === name);
    const pressed = () => Array.from(
      page.document.querySelectorAll('.iol-disk'))
      .filter((c) => c.getAttribute('aria-pressed') === 'true')
      .map((c) => c.querySelector('.iol-disk-name').textContent);
    const legendDisks = () => Array.from(
      page.document.querySelectorAll(
        '.iol-graph-key-group')).map(
          (g) => g.getAttribute('data-disk'));
    card('disk3').click();
    assert.deepStrictEqual(pressed(), ['disk3']);
    assert.match(card('disk3').title,
      /graph all 3 disks in the current set/);
    card('disk3').click();
    assert.deepStrictEqual(pressed(),
      ['disk1', 'disk3', 'disk5'],
      'click only selected disk selects all cards');
    assert.strictEqual(page.document.querySelector(
      '.iol-graph-title').textContent, 'All disks (3)');
    assert.deepStrictEqual(legendDisks(),
      ['disk1', 'disk3', 'disk5'],
      'all disks render in graph legend');
    assert.deepStrictEqual(JSON.parse(
      page.window.localStorage.getItem(
        'iolens.diskGraphSelection')),
      ['disk1', 'disk3', 'disk5'],
      'all-disks selection persists');
    card('disk3').click();
    assert.deepStrictEqual(pressed(), ['disk3'],
      'plain click from all returns to single disk');
    card('disk3').dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    assert.deepStrictEqual(pressed(),
      ['disk1', 'disk3', 'disk5'],
      'ctrl toggle off last disk selects all');
    console.log('ok only-selected disk click -> all disks');
  }

  /* Strict > thresholds. */
  for (const [span, label, enabled] of [
    [3600, '24h', false], [3601, '24h', true],
    [86400, '3d', false], [86401, '3d', true],
    [259200, '7d', false], [259201, '7d', true]
  ]) {
    const { document } = await makePage({ span });
    assert.strictEqual(preset(document, label)
      .getAttribute('aria-disabled'), enabled ? 'false' : 'true',
      label + ' at span ' + span);
  }
  console.log('ok strict preset span thresholds');

  /* Enabled longer preset queries Extended; disabled storage
   * keeps them dimmed even with old segments. */
  {
    const page = await makePage({ span: 90000 });
    preset(page.document, '24h').click();
    await settle();
    assert.strictEqual(queries(page.calls).at(-1).source,
      'extended');
    assert.strictEqual(series(page.calls).at(-1).source,
      'extended');
    const off = await makePage({ span: 90000, enabled: false });
    assert.strictEqual(preset(off.document, '24h')
      .getAttribute('aria-disabled'), 'true');
    assert.match(preset(off.document, '24h').title,
      /needs Extended History storage/);
    console.log('ok longer preset source + disabled storage gate');
  }

  /* Fallback to 1H when selected preset becomes unavailable. */
  {
    const page = await makePage({ span: 90000 });
    preset(page.document, '3d').click();
    await settle();
    assert.strictEqual(preset(page.document, '3d')
      .getAttribute('aria-pressed'), 'true');
    page.scenario.span = 1800;
    const resume = Array.from(page.document.querySelectorAll(
      'button')).find((b) => /Resume/.test(b.textContent));
    assert.ok(resume, 'resume button');
    resume.click();
    await settle();
    assert.strictEqual(preset(page.document, '1h')
      .getAttribute('aria-pressed'), 'true',
      'falls back to 1H');
    assert.strictEqual(queries(page.calls).at(-1).source, 'ram');
    console.log('ok fallback to 1H');
  }

  /* Manual CUSTOM ranges pick RAM inside the last hour and
   * Extended beyond it. */
  {
    const page = await makePage({ span: 90000 });
    const from = page.document.querySelector(
      '[aria-label="History from"]');
    const to = page.document.querySelector('[aria-label="History to"]');
    const fmt = (t) => new Date(t * 1000).toISOString()
      .slice(0, 16);
    from.value = fmt(NOW - 7200);
    to.value = fmt(NOW);
    from.dispatchEvent(new page.window.Event('change',
      { bubbles: true }));
    await settle();
    assert.strictEqual(preset(page.document, 'CUSTOM')
      .getAttribute('aria-pressed'), 'true');
    assert.strictEqual(series(page.calls).at(-1).source,
      'extended');
    Array.from(page.document.querySelectorAll('button'))
      .find((b) => b.textContent === 'QUERY').click();
    await settle();
    assert.strictEqual(queries(page.calls).at(-1).source,
      'extended');
    from.value = fmt(NOW - 1800);
    from.dispatchEvent(new page.window.Event('change',
      { bubbles: true }));
    await settle();
    assert.strictEqual(series(page.calls).at(-1).source, 'ram');
    console.log('ok CUSTOM source inference');
  }

  /* Snapshots tooltip: max 3 short lines, full detail in the
   * status line; drag shows range summary only. */
  {
    const page = await makePage({ span: 90000 });
    const graph = page.document.querySelector('.iol-snap-graph');
    graph.dispatchEvent(new page.window.MouseEvent('mousemove',
      { bubbles: true, clientX: 895 }));
    const tip = page.document.querySelector('.iol-snap-tip');
    const lines = tip.textContent.split('\n');
    assert.ok(lines.length <= 3, 'tooltip <=3 lines: ' + lines);
    assert.match(lines[0], /RAM/);
    assert.match(lines[1], /MB\/s/);
    assert.ok(!tip.textContent.includes(CORR),
      'full correlation not in tooltip');
    assert.match(page.document.querySelector(
      '.iol-snap-readout').textContent,
      new RegExp('Correlation ID: ' + CORR));
    page.window.getSelection().selectAllChildren(
      page.document.body);
    assert.notStrictEqual(
      page.window.getSelection().toString(), '');
    const snapDown = new page.window.MouseEvent('mousedown',
      { bubbles: true, cancelable: true, clientX: 500 });
    graph.dispatchEvent(snapDown);
    assert.strictEqual(snapDown.defaultPrevented, true,
      'Snapshots graph drag prevents text selection');
    assert.strictEqual(page.window.getSelection().toString(), '',
      'Snapshots graph drag clears accidental selection');
    graph.dispatchEvent(new page.window.MouseEvent('mousemove',
      { bubbles: true, clientX: 700 }));
    assert.ok(tip.textContent.split('\n').length <= 2);
    assert.match(tip.textContent, /release to apply/);
    assert.strictEqual(page.document.querySelector(
      '.iol-snap-focus-line').style.display, 'none',
      'dragging a range has no midpoint focus line');
    page.document.dispatchEvent(new page.window.MouseEvent(
      'mouseup', { bubbles: true }));
    await settle();
    assert.strictEqual(preset(page.document, 'CUSTOM')
      .getAttribute('aria-pressed'), 'true',
      'Snapshots selection uses CUSTOM');
    assert.strictEqual(page.document.querySelector(
      '.iol-snap-focus-line').style.display, 'none',
      'range selection has no midpoint focus line');
    assert.notStrictEqual(page.document.querySelector(
      '.iol-snap-sel').style.display, 'none',
      'range selection overlay/edges remain visible');
    assert.match(page.document.querySelector(
      '.iol-graph-range').textContent, /selected range/,
      'Disks graph domain follows drag selection');
    assert.strictEqual(page.document.querySelector(
      '.iol-graph-span').disabled, true,
      'live span selector disabled under selection');
    assert.ok(!Array.from(page.document.querySelectorAll(
      '.iol-graph-axis')).some((e) => e.textContent === 'now'),
      'selection axis uses clock labels, not live now');
    console.log('ok compact Snapshots tooltip + CUSTOM');
  }

  /* Exact Correlation focus from History: recent Extended
   * row must query Extended (not age-guessed RAM), leftover
   * search must not hide the scoped record, counts reflect
   * the capture, and Snapshots shows the focus line. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const cell = page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]');
    assert.ok(cell, 'History correlation cell');
    assert.strictEqual(cell.getAttribute('data-history-source'),
      'extended');
    const search = page.document.querySelector(
      '[aria-label="Search history"]');
    search.value = 'no-such-thing';
    const before = queries(page.calls).length;
    const scroll = stubPivotScroll(page, 'iol-history');
    cell.dispatchEvent(new page.window.MouseEvent('click',
      { bubbles: true, ctrlKey: true }));
    /* Sections above History shrink during re-render. */
    scroll.layoutTop -= 200;
    await settle(); await settle();
    assert.deepStrictEqual(scroll.scrollIntoViewCalls, [],
      'Correlation pivot does not scroll to Snapshots');
    assert.strictEqual(scroll.scrollY, 4000,
      'History section restored to its viewport position');
    assert.notStrictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none',
      'flyover shows the focused capture');
    const focusQueries = queries(page.calls).slice(before)
      .filter((p) => p.correlation_id === CORR);
    assert.ok(focusQueries.length >= 1, 'focus queries issued');
    assert.ok(focusQueries.every((p) => p.source === 'extended'),
      'focus source extended: ' +
        JSON.stringify(focusQueries.map((p) => p.source)));
    const historyQuery = focusQueries.at(-1);
    assert.strictEqual(historyQuery.q, '',
      'leftover search cleared for exact focus');
    assert.strictEqual(historyQuery.disks, '',
      'leftover disk filter cleared for exact focus');
    assert.ok(page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]'),
      'scoped record shows in History');
    const options = Array.from(page.document.querySelectorAll(
      '[aria-label="History table"] option'))
      .map((o) => o.textContent);
    assert.ok(options.includes('Reads (1 in range)'),
      'focused counts: ' + options);
    const line = page.document.querySelector(
      '.iol-snap-focus-line');
    assert.notStrictEqual(line.style.display, 'none',
      'focus line visible');
    assert.ok(line.classList.contains('iol-snap-focus-exact'));
    assert.notStrictEqual(page.document.querySelector(
      '.iol-snap-sel').style.display, 'none',
      'selection overlay visible');
    assert.strictEqual(sectionCount(page.document, 'iol-history'),
      '(7 in range)',
      'History header count sums focused table_counts');
    assert.strictEqual(sectionCount(page.document, 'iol-reads'),
      '(1 in range)', 'Reads header count follows focus');
    assert.strictEqual(sectionCount(page.document, 'iol-smb'),
      '(1 in range)', 'SMB header count follows focus');
    assert.match(page.document.querySelector(
      '.iol-graph-range').textContent, /exact capture/,
      'Disks graph domain is the exact capture');
    assert.strictEqual(page.document.querySelector(
      '.iol-graph-span').disabled, true,
      'live span selector disabled for exact capture');
    assert.ok(page.document.querySelectorAll(
      '.iol-graph-bar, .iol-graph-line, .iol-graph-area')
      .length >= 1, 'exact capture draws its series');
    assert.strictEqual(page.document.querySelectorAll(
      '.iol-graph-point').length, 0,
      'exact capture has no persistent point dots');
    const diskGraph = page.document.querySelector(
      '.iol-graph-svg');
    const hoverDots = () => Array.from(
      page.document.querySelectorAll('.iol-graph-hover-dot'));
    assert.ok(hoverDots().length >= 1 &&
      hoverDots().every((d) =>
        d.getAttribute('visibility') === 'hidden'),
      'inspection dots hidden before hover/keyboard');
    diskGraph.dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'ArrowLeft' }));
    assert.ok(hoverDots().some((d) =>
        d.getAttribute('visibility') === 'visible'),
      'keyboard inspection shows dots');
    diskGraph.dispatchEvent(new page.window.Event('blur',
      { bubbles: true }));
    assert.ok(hoverDots().every((d) =>
        d.getAttribute('visibility') === 'hidden'),
      'keyboard blur hides inspection dots');
    const graphOverlay = diskGraph.querySelector(
      'rect[fill="transparent"]');
    graphOverlay.dispatchEvent(new page.window.MouseEvent(
      'mousemove', { bubbles: true, clientX: 320,
        clientY: 120 }));
    assert.ok(hoverDots().some((d) =>
        d.getAttribute('visibility') === 'visible'),
      'hover inspection shows dots');
    graphOverlay.dispatchEvent(new page.window.MouseEvent(
      'mouseleave', { bubbles: true }));
    assert.ok(hoverDots().every((d) =>
        d.getAttribute('visibility') === 'hidden'),
      'mouseleave hides inspection dots');
    assert.match(page.document.querySelector(
      '.iol-graph-files').textContent, /example\.mkv/,
      'legend shows filtered exact-capture file');
    assert.ok(!page.document.querySelector(
      '.iol-graph-files').textContent.includes('notes.txt'),
      'legend excludes unfiltered files');
    console.log('ok exact correlation focus from History');
  }

  /* Time cell Ctrl+Click pivots to the exact capture (Jer
   * regression: Time cells carried no Correlation ID, so the
   * focus handler silently returned). */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const timeCell = page.document.querySelector(
      '.iol-retained-table td[data-filter-field="time"]');
    assert.ok(timeCell, 'History Time cell');
    assert.strictEqual(
      timeCell.getAttribute('data-correlation-id'), CORR,
      'Time cell carries its capture Correlation ID');
    const before = queries(page.calls).length;
    const scroll = stubPivotScroll(page, 'iol-history');
    timeCell.dispatchEvent(new page.window.MouseEvent('click',
      { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    assert.deepStrictEqual(scroll.scrollIntoViewCalls, [],
      'Time pivot does not scroll to Snapshots');
    assert.strictEqual(scroll.scrollY, 4200,
      'Time pivot preserves scroll position');
    const focusQueries = queries(page.calls).slice(before)
      .filter((p) => p.correlation_id === CORR);
    assert.ok(focusQueries.length >= 1,
      'Time pivot queries the exact capture');
    assert.ok(page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]'),
      'scoped record shows after Time pivot');
    assert.match(page.document.querySelector(
      '.iol-filter-flyover').textContent, /Capture/);
    for (const id of ['iol-disks', 'iol-reads', 'iol-writes',
        'iol-by-disk', 'iol-metadata', 'iol-processes',
        'iol-smb', 'iol-history']) {
      assert.match(sectionCount(page.document, id) || '',
        /^\(≥?\d+ in range\)$/, id + ' header count');
    }
    assert.strictEqual(
      sectionCount(page.document, 'iol-diagnostics'), null,
      'Diagnostics has no in-range count');
    assert.ok(!page.document.getElementById('iol-diagnostics')
      .classList.contains('iol-section-empty'),
      'Diagnostics header always lit');
    assert.doesNotMatch(page.document.querySelector(
      '#iol-diagnostics .iol-section-toggle')
      .getAttribute('aria-label'), /in range/,
      'Diagnostics toggle label has no count');
    const readsBtn = page.document.querySelector(
      '#iol-reads .iol-section-toggle');
    assert.match(readsBtn.getAttribute('aria-label'),
      /currently 1 in range/);
    console.log('ok Time cell pivot + section header counts');
  }

  /* Element pivot/add/OR semantics + chips + plain copy. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const cell = (field, value) => page.document.querySelector(
      '.iol-retained-table td[data-filter-field="' + field +
      '"][data-filter-value="' + value + '"]');
    assert.ok(cell('share', 'media'), 'share cell filterable');
    assert.ok(cell('share', 'nfk'), 'nfk share cell');
    assert.match(cell('share', 'media').title, /pivot filter/);
    assert.match(cell('share', 'media').title, /Alt\+Ctrl\/Cmd\+Click: OR/);
    page.window.getSelection().selectAllChildren(
      page.document.body);
    const cellDown = new page.window.MouseEvent('mousedown',
      { bubbles: true, cancelable: true, shiftKey: true,
        ctrlKey: true });
    cell('share', 'media').dispatchEvent(cellDown);
    assert.strictEqual(cellDown.defaultPrevented, true,
      'Shift+Ctrl filter cell prevents text selection');
    assert.strictEqual(page.window.getSelection().toString(), '',
      'Shift+Ctrl filter cell clears accidental selection');
    const ordinary = page.document.querySelector(
      '.iol-section-title');
    page.window.getSelection().selectAllChildren(ordinary);
    const ordinaryDown = new page.window.MouseEvent(
      'mousedown', { bubbles: true, cancelable: true,
        shiftKey: true });
    ordinary.dispatchEvent(ordinaryDown);
    assert.strictEqual(ordinaryDown.defaultPrevented, false,
      'ordinary Shift+Click text selection preserved');
    assert.notStrictEqual(
      page.window.getSelection().toString(), '',
      'ordinary selection not cleared');
    page.window.getSelection().removeAllRanges();
    // Plain click copies, does not filter.
    cell('share', 'media').dispatchEvent(
      new page.window.MouseEvent('click', { bubbles: true }));
    await settle();
    assert.ok(page.calls.copied.includes('media'),
      'plain click copies');
    assert.strictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none');
    // Ctrl+Click pivots to Share=media, in place.
    const scroll = stubPivotScroll(page, 'iol-history');
    cell('share', 'media').dispatchEvent(
      new page.window.MouseEvent('click',
        { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    assert.deepStrictEqual(scroll.scrollIntoViewCalls, [],
      'element pivot does not scroll to Snapshots');
    assert.strictEqual(scroll.scrollY, 4200,
      'element pivot preserves scroll position');
    assert.notStrictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none',
      'flyover shows the element filter');
    let last = queries(page.calls).at(-1);
    assert.deepStrictEqual(JSON.parse(last.filters),
      [{ field: 'share', values: ['media'], op: 'AND' }]);
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /\(Share: media\)/);
    assert.doesNotMatch(page.document.querySelector(
      '.iol-filter-flyover').textContent,
      /Range:|Capture:|capture windows/,
      'non-time pivot adds no implicit time range');
    assert.strictEqual(page.document.querySelector(
      '.iol-filter-range-chip'), null,
      'element-only filter has no range chip');
    assert.strictEqual(page.document.querySelector(
      '.iol-snap-sel').style.display, 'none',
      'element-only filter has no Snapshots range overlay');
    const elementQueries = queries(page.calls)
      .filter((p) => p.limit === '500' && p.filters &&
        p.filters.includes('"share"'));
    assert.ok(elementQueries.length >= 1);
    assert.strictEqual(elementQueries.at(-1).from,
      String(NOW - 90001),
      'element query scope is full available Extended span');
    assert.strictEqual(elementQueries.at(-1).to,
      String(NOW + 1));
    const diskCards = Array.from(page.document.querySelectorAll(
      '.iol-disk .iol-disk-name')).map((e) => e.textContent);
    assert.deepStrictEqual(diskCards, ['disk3'],
      'Disks honor element filter before selection');
    const diskCard = page.document.querySelector('.iol-disk');
    page.window.getSelection().selectAllChildren(
      page.document.body);
    const diskDown = new page.window.MouseEvent('mousedown',
      { bubbles: true, cancelable: true, shiftKey: true });
    diskCard.dispatchEvent(diskDown);
    assert.strictEqual(diskDown.defaultPrevented, true,
      'Shift+Click disk card prevents text selection');
    assert.strictEqual(page.window.getSelection().toString(), '',
      'Shift+Click disk card clears accidental selection');
    page.window.getSelection().selectAllChildren(diskCard);
    const diskPlainDown = new page.window.MouseEvent(
      'mousedown', { bubbles: true, cancelable: true });
    diskCard.dispatchEvent(diskPlainDown);
    assert.strictEqual(diskPlainDown.defaultPrevented, false,
      'plain disk-card mousedown selection preserved');
    page.window.getSelection().removeAllRanges();
    assert.match(page.document.querySelector(
      '.iol-disk-filter-note').textContent,
      /measured disk total in range/);
    assert.match(page.document.querySelector(
      '.iol-graph-rate-label').textContent,
      /not element-attributed bytes/);
    assert.match(page.document.querySelector(
      '.iol-graph-range').textContent, /filtered history/,
      'Disks graph labels element-only domain honestly');
    assert.ok(page.document.querySelectorAll(
      '.iol-graph-bar, .iol-graph-line')
      .length >= 1, 'filtered range draws bars/lines');
    assert.strictEqual(page.document.querySelectorAll(
      '.iol-graph-point').length, 0,
      'filtered range has no persistent point dots');
    assert.match(page.document.querySelector(
      '.iol-graph-files').textContent, /example\.mkv/);
    assert.ok(!page.document.querySelector(
      '.iol-graph-files').textContent.includes('notes.txt'),
      'graph legend files filtered');
    // Alt+Ctrl+Click ORs Share=nfk within the dimension.
    cell('share', 'nfk').dispatchEvent(
      new page.window.MouseEvent('click',
        { bubbles: true, ctrlKey: true, altKey: true }));
    await settle(); await settle();
    last = queries(page.calls).at(-1);
    assert.deepStrictEqual(JSON.parse(last.filters),
      [{ field: 'share', values: ['media', 'nfk'], op: 'AND' }]);
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /\(Share: media OR nfk\)/);
    // Clicking the only selected filtered disk expands to
    // all disks the filter touched, and no further.
    const filteredCard = (name) => Array.from(
      page.document.querySelectorAll('.iol-disk')).find(
        (c) => c.querySelector('.iol-disk-name')
          .textContent === name);
    assert.deepStrictEqual(Array.from(
      page.document.querySelectorAll(
        '.iol-disk .iol-disk-name')).map(
          (e) => e.textContent),
      ['disk1', 'disk3'], 'filtered disk set');
    filteredCard('disk1').click();
    filteredCard('disk1').click();
    assert.deepStrictEqual(Array.from(
      page.document.querySelectorAll('.iol-disk'))
      .filter((c) => c.getAttribute('aria-pressed') === 'true')
      .map((c) => c.querySelector('.iol-disk-name').textContent),
      ['disk1', 'disk3'],
      'only-selected click selects all filtered disks');
    assert.strictEqual(page.document.querySelector(
      '.iol-graph-title').textContent, 'All disks (2)');
    assert.deepStrictEqual(Array.from(
      page.document.querySelectorAll('.iol-graph-key-group'))
      .map((g) => g.getAttribute('data-disk')),
      ['disk1', 'disk3'],
      'filtered all-disks legend stays in filter');
    // Shift+Ctrl+Enter ANDs Disk=disk3 as another dimension.
    cell('disk', 'disk3').dispatchEvent(
      new page.window.KeyboardEvent('keydown',
        { bubbles: true, key: 'Enter', ctrlKey: true,
          shiftKey: true }));
    await settle(); await settle();
    last = queries(page.calls).at(-1);
    assert.deepStrictEqual(JSON.parse(last.filters), [
      { field: 'share', values: ['media', 'nfk'], op: 'AND' },
      { field: 'disk', values: ['disk3'], op: 'AND' }]);
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /\(\(Share: media OR nfk\)×AND\(Disk: disk3\)×\)/);
    // Alt+Ctrl+Click ORs across dimensions, left-to-right.
    cell('source', 'rsync').dispatchEvent(
      new page.window.MouseEvent('click',
        { bubbles: true, ctrlKey: true, altKey: true }));
    await settle(); await settle();
    last = queries(page.calls).at(-1);
    assert.deepStrictEqual(JSON.parse(last.filters), [
      { field: 'share', values: ['media', 'nfk'], op: 'AND' },
      { field: 'disk', values: ['disk3'], op: 'AND' },
      { field: 'source', values: ['rsync'], op: 'OR' }]);
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /OR\(Source: rsync\)/);
    // Ctrl+Click Correlation pivots away from element filters.
    const corrCell = page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]');
    corrCell.dispatchEvent(new page.window.MouseEvent('click',
      { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    last = queries(page.calls).at(-1);
    assert.strictEqual(last.correlation_id, CORR);
    assert.strictEqual(last.filters, '',
      'pivot to Correlation replaces element filters');
    // Dismissing the last element chip returns to Live.
    cell('share', 'media').dispatchEvent(
      new page.window.MouseEvent('click',
        { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    assert.doesNotMatch(page.document.querySelector(
      '.iol-filter-flyover').textContent,
      /Range:|Capture:|capture windows/,
      'pivoting from exact capture to Share drops the capture window');
    const chipX = page.document.querySelector(
      '.iol-filter-chip-x');
    assert.ok(chipX, 'chip dismiss button');
    chipX.click();
    await settle(); await settle();
    assert.strictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none',
      'last chip dismiss returns to Live');
    console.log('ok element pivot/add/OR/chips');
  }

  /* Explicit range and element filters are separate terms:
   * X on the element leaves the range, X on the range leaves
   * the element, flyover X clears both. Exact capture behaves
   * as the time term when an element is ANDed onto it. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const graph = page.document.querySelector('.iol-snap-graph');
    graph.dispatchEvent(new page.window.MouseEvent('mousedown',
      { bubbles: true, cancelable: true, clientX: 500 }));
    graph.dispatchEvent(new page.window.MouseEvent('mousemove',
      { bubbles: true, clientX: 700 }));
    page.document.dispatchEvent(new page.window.MouseEvent(
      'mouseup', { bubbles: true }));
    await settle(); await settle();
    assert.ok(page.document.querySelector(
      '.iol-filter-range-chip'), 'explicit range chip');
    assert.match(page.document.querySelector(
      '.iol-filter-range-chip').textContent, /\(Range:/);
    const shareCell = () => page.document.querySelector(
      '.iol-retained-table td[data-filter-field="share"]' +
      '[data-filter-value="media"]');
    assert.ok(shareCell(), 'share cell under explicit range');
    shareCell().dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    let chips = page.document.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.match(chips, /\(Range:/);
    assert.match(chips, /AND\(Share: media\)/);
    // X element leaves explicit range.
    page.document.querySelector(
      '.iol-filter-chip:not(.iol-filter-range-chip) ' +
      '.iol-filter-chip-x').click();
    await settle(); await settle();
    chips = page.document.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.match(chips, /\(Range:/,
      'dismissing element leaves explicit range');
    assert.doesNotMatch(chips, /Share: media/);
    assert.notStrictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none');
    // Re-add element, then X range leaves element only.
    shareCell().dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    page.document.querySelector(
      '.iol-filter-range-chip .iol-filter-chip-x').click();
    await settle(); await settle();
    chips = page.document.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.doesNotMatch(chips, /Range:|capture windows/,
      'dismissing range leaves no time term');
    assert.match(chips, /\(Share: media\)/,
      'dismissing range leaves element filter');
    assert.strictEqual(page.document.querySelector(
      '.iol-snap-sel').style.display, 'none',
      'range overlay gone after range dismiss');
    let last = queries(page.calls)
      .filter((p) => p.limit === '500').at(-1);
    assert.strictEqual(last.from, String(NOW - 90001),
      'element re-scoped to full available store');
    // Flyover X clears everything to Live.
    page.document.querySelector(
      '.iol-filter-flyover-clear').click();
    await settle(); await settle();
    assert.strictEqual(page.document.querySelector(
      '.iol-filter-flyover').style.display, 'none',
      'flyover X clears range and element filters');

    // Exact capture + Shift+Ctrl element: capture chip X
    // leaves the element filter.
    preset(page.document, '24h').click();
    await settle();
    const corrCell = page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]');
    corrCell.dispatchEvent(new page.window.MouseEvent('click',
      { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    assert.match(page.document.querySelector(
      '.iol-filter-range-chip').textContent, /\(Capture:/);
    shareCell().dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true, shiftKey: true }));
    await settle(); await settle();
    chips = page.document.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.match(chips, /\(Capture:/);
    assert.match(chips, /AND\(Share: media\)/);
    page.document.querySelector(
      '.iol-filter-range-chip .iol-filter-chip-x').click();
    await settle(); await settle();
    chips = page.document.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.doesNotMatch(chips, /Capture:|Range:/,
      'dismissing capture leaves no time term');
    assert.match(chips, /\(Share: media\)/,
      'dismissing capture leaves element filter');
    console.log('ok explicit range/element chip dismissal');
  }

  /* Element-only filters live-update on the View refresh
   * cadence: Pause freezes them, Resume re-queries over the
   * sliding domain, and tables/counts/History advance.
   * Explicit capture/range terms stay fixed. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const shareCell = page.document.querySelector(
      '.iol-retained-table td[data-filter-field="share"]' +
      '[data-filter-value="media"]');
    shareCell.dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    const elementQueries = () => queries(page.calls).filter(
      (p) => p.limit === '500' && p.filters &&
        p.filters.includes('"media"'));
    const historyQueries = () => queries(page.calls).filter(
      (p) => p.limit !== '500' && p.filters &&
        p.filters.includes('"media"'));
    const pauseBtn = () => Array.from(
      page.document.querySelectorAll('button')).find(
        (b) => /Pause|Resume/.test(b.textContent));
    assert.strictEqual(elementQueries().at(-1).to,
      String(NOW + 1));
    assert.strictEqual(sectionCount(page.document, 'iol-history'),
      '(1440 in range)');
    assert.match(page.document.querySelector(
      '.iol-snap-readout').textContent, /live-updates/);
    // Resume with no domain advance: no requery.
    let before = elementQueries().length;
    pauseBtn().click(); // Resume
    await settle(); await settle();
    assert.strictEqual(elementQueries().length, before,
      'no requery while domain unchanged');
    // Pause, advance time: frozen, no requery.
    pauseBtn().click(); // Pause
    page.scenario.nowOffset = 60;
    await settle(); await settle();
    assert.strictEqual(elementQueries().length, before,
      'Pause freezes element-only filter');
    assert.strictEqual(sectionCount(page.document, 'iol-history'),
      '(1440 in range)', 'counts frozen while paused');
    // Resume: sliding domain requery, everything advances.
    const historyBefore = historyQueries().length;
    pauseBtn().click(); // Resume
    await settle(); await settle(); await settle();
    assert.ok(elementQueries().length > before,
      'Resume requeries element filter');
    assert.strictEqual(elementQueries().at(-1).from,
      String(NOW - 90001));
    assert.strictEqual(elementQueries().at(-1).to,
      String(NOW + 61), 'domain slides to newest data');
    assert.ok(historyQueries().length > historyBefore,
      'History requeries on live element refresh');
    assert.strictEqual(historyQueries().at(-1).to,
      String(NOW + 61));
    assert.strictEqual(sectionCount(page.document, 'iol-history'),
      '(1442 in range)', 'History counts advance');
    assert.match(page.document.querySelector(
      'table[data-iol-title="Heaviest reads"]').textContent, /15/,
      'filtered table aggregates new matching records');
    const windowsCell = page.document.querySelector(
      'table[data-iol-title="Heaviest reads"] ' +
      'tbody td[data-copy="2"]');
    assert.ok(windowsCell,
      'Heaviest aggregate shows Windows=2');
    assert.match(windowsCell.title,
      /Aggregated across 2 capture windows/);
    assert.match(windowsCell.title,
      /History shows one raw row per capture window/);
    assert.match(page.document.querySelector(
      '.iol-graph-range').textContent, /filtered history/,
      'Disks graph stays on filtered domain');
    // Explicit capture stays fixed across Pause/Resume.
    const corrCell = page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]');
    corrCell.dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    before = queries(page.calls)
      .filter((p) => p.limit === '500').length;
    pauseBtn().click(); // Pause
    page.scenario.nowOffset = 180;
    pauseBtn().click(); // Resume
    await settle(); await settle();
    assert.strictEqual(queries(page.calls)
      .filter((p) => p.limit === '500').length, before,
      'exact capture does not live-requery');
    assert.match(page.document.querySelector(
      '.iol-filter-range-chip').textContent, /\(Capture:/);
    // Explicit range stays fixed too.
    page.document.querySelector(
      '.iol-filter-flyover-clear').click();
    await settle(); await settle();
    const graph = page.document.querySelector('.iol-snap-graph');
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousedown', { bubbles: true, cancelable: true,
        clientX: 500 }));
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousemove', { bubbles: true, clientX: 700 }));
    page.document.dispatchEvent(new page.window.MouseEvent(
      'mouseup', { bubbles: true }));
    await settle(); await settle();
    assert.match(page.document.querySelector(
      '.iol-filter-range-chip').textContent, /\(Range:/);
    before = queries(page.calls)
      .filter((p) => p.limit === '500').length;
    pauseBtn().click(); // Pause
    page.scenario.nowOffset = 300;
    pauseBtn().click(); // Resume
    await settle(); await settle();
    assert.strictEqual(queries(page.calls)
      .filter((p) => p.limit === '500').length, before,
      'explicit range does not live-requery');
    console.log('ok element-only live update + Pause freeze');
  }

  /* Flyover CSS: nudged up, theme-foreground funnel/X,
   * compact pill X with expanded hit area. */
  assert.match(cssSource,
    /\.iol-filter-flyover \{ position: fixed; top: 52px;/);
  assert.match(cssSource,
    /\.iol-popout \.iol-filter-flyover \{ top: 6px; \}/);
  assert.match(cssSource,
    /iol-filter-flyover-icon \{[^}]*color: var\(--text-color/);
  assert.match(cssSource,
    /iol-filter-flyover-clear \{[^}]*min-width: 34px; height: 24px;/);
  assert.match(cssSource,
    /iol-filter-flyover-clear::after \{[^}]*inset: -5px;/);
  assert.match(cssSource,
    /\.iol-snap-tip \{[^}]*pointer-events: none;/);
  assert.match(cssSource,
    /\.iol-snap-tip \{[^}]*rgba\(20,22,25,0\.82\)/);
  console.log('ok flyover + tooltip CSS');
  console.log('history-presets: all ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
