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
    history: (scenario.ramSpanSec
      ? [NOW - scenario.ramSpanSec, NOW - 1800, NOW - 60]
      : [NOW - 60]).map((ht) => ({
      time: new Date(ht * 1000).toISOString(),
      window_sec: 2, correlation_id: CORR,
      window_start: new Date((ht - 2) * 1000).toISOString(),
      window_end: new Date(ht * 1000).toISOString(),
      disks: { disk1: [12, 3], disk3: [9, 3],
        disk5: [6, 3] },
      iops: { disk1: [40, 10], disk3: [30, 10],
        disk5: [20, 10] } })),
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
      depth_hours: Math.max(24, Math.ceil(span / 3600)),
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
        const ext = scenario.span &&
          (params.buckets === '360' || scenario.graphSeries)
          ? [{ disk: 'disk1',
              points: [[+params.from || NOW - scenario.span,
                4, 1]] }] : [];
        const body = { ok: true, series: ext,
          from: +params.from || NOW - 3600,
          to: +params.to || NOW,
          buckets: +params.buckets || 240,
          bucket_sec: Math.max(1,
            ((+params.to || NOW) -
             (+params.from || NOW - 3600)) /
            (+params.buckets || 240)),
          complete: true };
        if (params.buckets === '360' &&
            scenario.seriesDelayMs) {
          return new Promise((resolve) =>
            setTimeout(() => resolve(respond(body)),
              scenario.seriesDelayMs)).then((r) => r);
        }
        return respond(body);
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
        const body = { ok: true, rows: outRows,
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
          table_counts_complete: !scenario.partialCounts };
        if (params.limit === '500' &&
            scenario.selectionDelayMs) {
          return new Promise((resolve) =>
            setTimeout(() => resolve(respond(body)),
              scenario.selectionDelayMs));
        }
        return respond(body);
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
  if (scenario.initialWaitMs) {
    await new Promise((r) =>
      setTimeout(r, scenario.initialWaitMs));
  } else {
    await settle();
  }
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

  /* Snapshots load: full domain reserved from retained
   * oldest/newest before the Extended series arrives, with
   * a loading placeholder instead of RAM-only bars; domain
   * and legend do not move when the series lands. */
  {
    const page = await makePage({ span: 259200, ramSpanSec: 3600,
      seriesDelayMs: 400, initialWaitMs: 60 });
    const graph = page.document.querySelector('.iol-snap-graph');
    const loading = page.document.querySelector(
      '.iol-snap-loading');
    assert.strictEqual(graph.getAttribute(
      'data-extended-state'), 'loading');
    assert.strictEqual(graph.getAttribute('aria-busy'), 'true');
    assert.notStrictEqual(loading.style.display, 'none',
      'loading placeholder visible');
    assert.match(loading.textContent,
      /Loading Extended History/);
    const fromBefore = graph.getAttribute('data-domain-from');
    const toBefore = graph.getAttribute('data-domain-to');
    assert.strictEqual(fromBefore, String(NOW - 259200),
      'domain reserved at retained oldest, not RAM start');
    assert.ok(+toBefore >= NOW - 60,
      'domain reserved through newest/RAM');
    assert.match(page.document.querySelector(
      '.iol-snap-legend').textContent,
      /Extended History read/,
      'legend reserved before series arrives');
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    assert.strictEqual(graph.getAttribute(
      'data-extended-state'), 'ready');
    assert.strictEqual(loading.style.display, 'none',
      'placeholder hides when series lands');
    assert.strictEqual(graph.getAttribute('data-domain-from'),
      fromBefore, 'domain does not snap on series arrival');
    /* Broken axis: RAM keeps its last inch on a 3-day
     * domain; hover/drag mapping is exact per segment. */
    assert.strictEqual(graph.getAttribute('data-axis'),
      'broken');
    assert.strictEqual(graph.getAttribute('data-ram-width'),
      '120', 'desktop RAM minimum width');
    const boundaryX = +graph.getAttribute('data-boundary-x');
    assert.strictEqual(boundaryX, 772);
    assert.match(jsSource, /width < 560 \? 88 : 120/,
      'phone RAM minimum width');
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousemove', { bubbles: true,
        clientX: boundaryX + 60 }));
    assert.match(page.document.querySelector(
      '.iol-snap-readout').textContent,
      new RegExp(new Date((NOW - 1800) * 1000)
        .toISOString().slice(0, 16)),
      'RAM hover maps to boundary + 30m');
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousedown', { bubbles: true, cancelable: true,
        clientX: boundaryX + 10 }));
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousemove', { bubbles: true,
        clientX: boundaryX + 70 }));
    assert.match(page.document.querySelector(
      '.iol-snap-tip').textContent, /30m/,
      'RAM drag selects 30 minutes');
    page.document.dispatchEvent(new page.window.MouseEvent(
      'mouseup', { bubbles: true }));
    await settle();
    assert.strictEqual(preset(page.document, 'CUSTOM')
      .getAttribute('aria-pressed'), 'true',
      'RAM range selection applies');
    console.log('ok Snapshots reserved domain + placeholder');
    console.log('ok Snapshots broken axis RAM inch');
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
    assert.match(tip.textContent, /release to filter/);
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

  /* Mobile pivot: visible ⋯ chip / shorter press-and-hold /
   * focus button open Pivot/AND/OR/Copy; iOS native
   * selection/callout suppressed only on pivotable cells;
   * scroll cancels press; correlation/time included. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const cell = (field, value) => page.document.querySelector(
      '.iol-retained-table td[data-filter-field="' + field +
      '"][data-filter-value="' + value + '"]');
    const menu = () => page.document.querySelector(
      '.iol-cell-menu');
    const action = (name) => page.document.querySelector(
      '[data-cell-action="' + name + '"]');
    const pointer = (type, x, y) => {
      const ev = new page.window.Event(type,
        { bubbles: true, cancelable: true });
      ev.pointerType = 'touch';
      ev.pointerId = 7;
      ev.clientX = x; ev.clientY = y;
      return ev;
    };
    // iOS: native selection/context callout must not win on
    // pivotable cells; CSS scopes callout/user-select off.
    // Capability-first detection combos: UA alone never
    // gates; iOS/platform only with real touch points.
    const setEnv = (ua, platform, touch, coarse, noHover) => {
      Object.defineProperty(page.window.navigator,
        'userAgent', { value: ua, configurable: true });
      Object.defineProperty(page.window.navigator,
        'platform', { value: platform, configurable: true });
      Object.defineProperty(page.window.navigator,
        'maxTouchPoints', { value: touch, configurable: true });
      page.window.matchMedia = (q) => ({
        matches: (q.includes('coarse') && coarse) ||
          (q.includes('hover: none') && noHover),
        media: q, addEventListener() {},
        removeEventListener() {} });
      const ev = new page.window.Event('selectstart',
        { bubbles: true, cancelable: true });
      cell('share', 'media').dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (Windows NT 10.0) Chrome/140',
      'Win32', 0, false, false), false, 'desktop: no touch pivot');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (Windows NT 10.0) Chrome/140',
      'Win32', 10, false, false), false,
      'touchscreen desktop (fine+hover): selection preserved');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605',
      'iPhone', 0, false, false), false,
      'iPhone UA alone does not gate');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0) Safari/605',
      'iPhone', 5, false, false), true,
      'iPhone UA + touch points: callout workaround');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605',
      'MacIntel', 5, false, false), true,
      'iPadOS desktop UA + touch points');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (Linux; Android 16; Pixel) Chrome/140',
      'Linux armv8l', 5, true, true), true,
      'Android coarse pointer');
    assert.strictEqual(setEnv(
      'Mozilla/5.0 (X11; Linux x86_64) Chrome/140',
      'Linux x86_64', 5, false, true), true,
      'no-hover + touch points, no UA needed');
    assert.ok(page.document.querySelector(
      '.iolens.iol-touch-pivot'),
      'touch pivot class synced for CSS chip/callout');
    const css = require('fs').readFileSync(
      'source/usr/local/emhttp/plugins/io.lens/io-lens.css',
      'utf8');
    assert.match(css, /\.iol-touch-pivot td\[data-filter-field\][\s\S]*-webkit-touch-callout: none/);
    assert.match(css, /\.iol-touch-pivot td\[data-correlation-id\][\s\S]*-webkit-user-select: none/);
    assert.doesNotMatch(css,
      /\.iol-touch-pivot td\[data-filter-field\]::after/,
      'no per-cell chip overlay');
    assert.doesNotMatch(css, /padding-left: 42px/,
      'no chip padding eating narrow columns');
    assert.match(css,
      /\.iol-touch-pivot \.iol-copybtn \{[\s\S]*width: 44px; height: 44px/,
      'row action 44px target, compact glyph');
    assert.match(css,
      /\.iol-touch-pivot \.iol-cell-menu \{[\s\S]*bottom: 8px/,
      'bottom-sheet menu on touch');
    // Scroll movement cancels press-and-hold.
    cell('share', 'media').dispatchEvent(
      pointer('pointerdown', 10, 10));
    cell('share', 'media').dispatchEvent(
      pointer('pointermove', 10, 40));
    await new Promise((r) => setTimeout(r, 450));
    assert.strictEqual(menu().style.display, 'none',
      'scroll cancels press-and-hold menu');
    // Long-press opens; AND applies.
    cell('share', 'media').dispatchEvent(
      pointer('pointerdown', 10, 10));
    await new Promise((r) => setTimeout(r, 450));
    assert.notStrictEqual(menu().style.display, 'none',
      '350ms press-and-hold opens cell menu before iOS callout');
    assert.strictEqual(menu().getAttribute('role'), 'menu');
    assert.match(menu().textContent, /Pivot/);
    assert.match(menu().textContent, /AND/);
    assert.match(menu().textContent, /OR/);
    assert.match(menu().textContent, /Copy value/);
    assert.notStrictEqual(
      page.document.activeElement, action('pivot'),
      'touch menu does not focus (focus scroll would close it)');
    action('and').click();
    await settle(); await settle();
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /Share: media/);
    // Plain tap copies consistently (no edge-zone guessing);
    // the row action opens the cell picker bottom sheet.
    const tap = new page.window.MouseEvent('click',
      { bubbles: true, cancelable: true, clientX: 0 });
    tap.pointerType = 'touch';
    cell('share', 'nfk').dispatchEvent(tap);
    assert.strictEqual(menu().style.display, 'none',
      'plain tap does not open menu');
    assert.ok(page.calls.copied.includes('nfk'),
      'plain tap copies value');
    const rowBtn = cell('share', 'nfk').closest('tr')
      .querySelector('[data-iol-copy="row"]');
    rowBtn.click();
    assert.notStrictEqual(menu().style.display, 'none',
      'row action opens cell picker');
    assert.match(menu().textContent, /pick a cell/);
    assert.match(menu().textContent, /Copy row/);
    const pickerItem = Array.from(menu()
      .querySelectorAll('[data-row-cell]')).find((b) =>
      b.textContent.includes('nfk'));
    pickerItem.click();
    assert.match(menu().textContent, /OR/);
    // Scroll closes the menu; reopen via picker for OR.
    await new Promise((r) => setTimeout(r, 450));
    page.document.dispatchEvent(new page.window.Event(
      'scroll', { bubbles: true }));
    assert.strictEqual(menu().style.display, 'none',
      'scroll closes cell menu');
    rowBtn.click();
    Array.from(menu().querySelectorAll('[data-row-cell]'))
      .find((b) => b.textContent.includes('nfk')).click();
    action('or').click();
    await settle(); await settle();
    assert.match(page.document.querySelector(
      '.iol-filter-flyover-chips').textContent,
      /nfk/);
    // Focus affordance is keyboard-only: Tab modality then
    // focusing a cell shows the ⋯ button; Copy copies
    // without filtering. Touch focus must not show it.
    const corrCell = page.document.querySelector(
      '.iol-retained-table td[data-correlation-id="' + CORR + '"]');
    page.document.dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'Tab' }));
    corrCell.focus();
    const menuBtn = page.document.querySelector(
      '.iol-cell-menu-btn');
    assert.notStrictEqual(menuBtn.style.display, 'none',
      'focus shows cell-actions button');
    assert.strictEqual(menuBtn.getAttribute('aria-haspopup'),
      'menu');
    menuBtn.click();
    assert.match(menu().textContent, /focus this capture/);
    action('copy').click();
    await settle();
    assert.ok(page.calls.copied.includes(CORR),
      'menu Copy copies correlation ID');
    // Time cell long-press pivots to its capture; Esc closes
    // and returns focus first.
    const timeCell = page.document.querySelector(
      '.iol-retained-table td[data-filter-field="time"]');
    timeCell.dispatchEvent(pointer('pointerdown', 5, 5));
    await new Promise((r) => setTimeout(r, 450));
    assert.match(menu().textContent, /Time:/);
    menu().dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'Escape' }));
    assert.strictEqual(menu().style.display, 'none',
      'Esc closes cell menu');
    assert.strictEqual(page.document.activeElement, timeCell,
      'Esc returns focus to cell');
    console.log('ok mobile pivot row picker/bottom sheet');
  }

  /* Touch range-select mode on Snapshots/History/Disks:
     explicit SELECT RANGE, tap start/end, handles,
     APPLY/CANCEL/CLEAR, touch-action only while selecting. */
  {
    const page = await makePage({ span: 90000 });
    const doc = page.document;
    const selectBtns = Array.from(doc.querySelectorAll(
      '.iol-range-select-btn'));
    assert.strictEqual(selectBtns.length, 3,
      'SELECT RANGE on Snapshots, History, and Disks graphs');
    const css = require('fs').readFileSync(
      'source/usr/local/emhttp/plugins/io.lens/io-lens.css',
      'utf8');
    assert.match(css, /\.iol-snap-graph \{[^}]*touch-action: pan-y;/,
      'Snapshots scrolls vertically outside select mode');
    assert.match(css, /\.iol-range-selecting \{ touch-action: none/,
      'touch-action none only while selecting');
    const snapBtn = selectBtns.find((b) =>
      b.getAttribute('aria-label').includes('Snapshots'));
    const graph = doc.querySelector('.iol-snap-graph');
    assert.ok(!graph.classList.contains('iol-range-selecting'));
    snapBtn.click();
    assert.strictEqual(snapBtn.getAttribute('aria-pressed'),
      'true');
    assert.ok(graph.classList.contains('iol-range-selecting'),
      'select mode locks touch-action');
    const handles = doc.querySelectorAll(
      '.iol-snap-graph-box .iol-range-handle');
    assert.strictEqual(handles.length, 2);
    assert.notStrictEqual(handles[0].style.display, 'none',
      'start handle visible');
    const tap = (x) => {
      for (const type of ['pointerdown', 'pointerup']) {
        const ev = new page.window.Event(type,
          { bubbles: true, cancelable: true });
        ev.pointerType = 'touch'; ev.pointerId = 9;
        ev.clientX = x; ev.clientY = 20;
        graph.dispatchEvent(ev);
      }
    };
    tap(300); tap(700);
    const bar = snapBtn.closest('.iol-range-select-bar');
    const apply = Array.from(bar.querySelectorAll('button'))
      .find((b) => b.textContent === 'APPLY');
    assert.strictEqual(apply.disabled, false,
      'tap start/end enables APPLY');
    // Handle keyboard adjust preserved.
    handles[1].dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'ArrowRight' }));
    apply.click();
    await settle(); await settle();
    assert.ok(!graph.classList.contains('iol-range-selecting'),
      'APPLY exits select mode');
    assert.match(doc.querySelector('.iol-graph-range')
      .textContent, /selected range/,
      'touch range applies to every view');
    // Cancel path on History graph.
    const histBtn = selectBtns.find((b) =>
      b.getAttribute('aria-label').includes('History'));
    histBtn.click();
    const histBar = histBtn.closest('.iol-range-select-bar');
    Array.from(histBar.querySelectorAll('button'))
      .find((b) => b.textContent === 'CANCEL').click();
    assert.strictEqual(histBtn.getAttribute('aria-pressed'),
      'false', 'CANCEL exits History select mode');
    console.log('ok touch range-select mode (3 graphs)');
  }

  /* iOS drag cancellation: pointercancel mid-drag on any
   * graph preserves mode/handles/selection; touchmove is
   * blocked non-passively while selecting; poll graph
   * rerenders freeze while selecting (source guards). */
  {
    const page = await makePage({ span: 90000,
      disks: ['disk1', 'disk3'], graphSeries: true });
    const doc = page.document;
    preset(doc, '24h').click();
    await settle(); await settle();
    doc.querySelector('.iol-retained-graph')
      .getBoundingClientRect = () => ({ left: 0, top: 0,
        width: 720, height: 140, right: 720, bottom: 140 });
    doc.querySelector('.iol-graph-box')
      .getBoundingClientRect = () => ({ left: 0, top: 0,
        width: 720, height: 340, right: 720, bottom: 340 });
    doc.querySelector('.iol-snap-graph-box')
      .getBoundingClientRect = () => ({ left: 0, top: 0,
        width: 720, height: 150, right: 720, bottom: 150 });
    const surfaces = [
      ['Snapshots', doc.querySelector('.iol-snap-graph'),
        '.iol-snap-graph-box'],
      ['History', doc.querySelector('.iol-retained-graph'),
        '.iol-retained-graph-box'],
      ['Disks', doc.querySelector('.iol-graph-box'),
        '.iol-graph-box']];
    for (const [label, surface, boxSel] of surfaces) {
      const btn = Array.from(doc.querySelectorAll(
        '.iol-range-select-btn')).find((b) =>
        b.getAttribute('aria-label').includes(label));
      btn.click();
      assert.strictEqual(btn.getAttribute('aria-pressed'),
        'true', label + ' selecting');
      const fire = (type, x) => {
        const ev = new page.window.Event(type,
          { bubbles: true, cancelable: true });
        ev.pointerType = 'touch'; ev.pointerId = 7;
        ev.clientX = x; ev.clientY = 20;
        surface.dispatchEvent(ev);
        return ev;
      };
      fire('pointerdown', 300);
      fire('pointermove', 650);
      const tm = fire('touchmove', 660);
      assert.strictEqual(tm.defaultPrevented, true,
        label + ' touchmove blocked while selecting');
      fire('pointercancel', 650);
      await settle(); await settle();
      /* A real drag is release-to-filter on ANY release,
         pointercancel included: mode exits, range applied. */
      assert.strictEqual(btn.getAttribute('aria-pressed'),
        'false', label + ' drag applies on pointercancel');
      const bar = btn.closest('.iol-range-select-bar');
      assert.match(bar.textContent, /Range applied/,
        label + ' applied feedback after pointercancel');
      if (label === 'History') {
        assert.strictEqual(preset(doc, 'CUSTOM')
          .getAttribute('aria-pressed'), 'true',
          'History drag re-queries slice');
      } else {
        assert.ok(doc.querySelector('.iol-filter-range-chip'),
          label + ' range chip after pointercancel drag');
      }
      const clearLive = Array.from(doc.querySelectorAll('button'))
        .find((b) => b.textContent === 'CLEAR / LIVE');
      if (clearLive && !clearLive.disabled) clearLive.click();
      await settle(); await settle();
    }
    assert.match(jsSource,
      /snapRangeMode\.state\.active \|\| snapDrag/,
      'Snapshots poll freeze guard');
    assert.match(jsSource,
      /retainedRangeMode\.state\.active/,
      'History poll freeze guard');
    assert.match(jsSource,
      /diskRangeMode\.state\.active \|\| snapDrag \|\|\s+selectionQueryBusy\(\)\) && diskGraphDomain/,
      'Disks poll freeze guard (no SVG swap mid-drag)');
    assert.match(jsSource, /passive: false, capture: true/,
      'non-passive touch blockers');
    assert.match(jsSource, /stopImmediatePropagation/,
      'range handlers beat competing graph drag handlers');
    console.log('ok iOS pointercancel drag applies + poll freeze');
  }

  /* Release-to-filter reliability: window release outside,
     touchend, bogus clientX 0, handle staged, direct-graph
     cancel; tap/small drag never filters. Cell long-press:
     no focus chip/title popup on touch, copy-only menu for
     non-pivotable cells, keyboard chip preserved. */
  {
    const page = await makePage({ span: 90000,
      disks: ['disk1'], graphSeries: true, focusRow: true });
    const doc = page.document;
    const fireOn = (target, type, x, id) => {
      const ev = new page.window.Event(type,
        { bubbles: true, cancelable: true });
      ev.pointerType = 'touch'; ev.pointerId = id || 11;
      ev.clientX = x; ev.clientY = 20;
      target.dispatchEvent(ev);
      return ev;
    };
    const snapBtn = Array.from(doc.querySelectorAll(
      '.iol-range-select-btn')).find((b) =>
      b.getAttribute('aria-label').includes('Snapshots'));
    const graph = doc.querySelector('.iol-snap-graph');
    // Small drag in select mode: staged tap, no filter.
    snapBtn.click();
    fireOn(graph, 'pointerdown', 300);
    fireOn(graph, 'pointermove', 304);
    fireOn(graph, 'pointerup', 304);
    assert.strictEqual(snapBtn.getAttribute('aria-pressed'),
      'true', 'small drag stays staged');
    assert.ok(!doc.querySelector('.iol-filter-range-chip'),
      'small drag does not filter');
    // Handle drag: staged, feedback, no auto-apply.
    const handle = doc.querySelector(
      '.iol-snap-graph-box .iol-range-handle-end');
    fireOn(handle, 'pointerdown', 650, 12);
    fireOn(handle, 'pointermove', 700, 12);
    fireOn(page.window, 'pointerup', 700, 12);
    assert.strictEqual(snapBtn.getAttribute('aria-pressed'),
      'true', 'handle release stays staged');
    assert.match(snapBtn.closest('.iol-range-select-bar')
      .textContent, /Handle set/,
      'handle staged feedback');
    // Canvas drag released on window with clientX 0:
    // last tracked point wins and filters.
    fireOn(graph, 'pointerdown', 300, 13);
    fireOn(graph, 'pointermove', 650, 13);
    assert.match(snapBtn.closest('.iol-range-select-bar')
      .textContent, /Release to filter/,
      'drag feedback before release');
    fireOn(page.window, 'pointerup', 0, 13);
    await settle(); await settle();
    assert.strictEqual(snapBtn.getAttribute('aria-pressed'),
      'false', 'window release exits select mode');
    assert.ok(doc.querySelector('.iol-filter-range-chip'),
      'window release with clientX 0 still filters');
    Array.from(doc.querySelectorAll('button'))
      .find((b) => b.textContent === 'CLEAR / LIVE').click();
    await settle(); await settle();
    // Direct Snapshots drag, touchend outside graph.
    fireOn(graph, 'pointerdown', 300, 14);
    fireOn(graph, 'pointermove', 650, 14);
    const te = new page.window.Event('touchend',
      { bubbles: true, cancelable: true });
    te.changedTouches = [{ clientX: 650, clientY: 20 }];
    page.window.dispatchEvent(te);
    await settle(); await settle();
    assert.ok(doc.querySelector('.iol-filter-range-chip'),
      'direct drag touchend outside filters');
    Array.from(doc.querySelectorAll('button'))
      .find((b) => b.textContent === 'CLEAR / LIVE').click();
    await settle(); await settle();
    // Direct History drag, pointercancel applies.
    preset(doc, '24h').click();
    await settle(); await settle();
    const histGraph = doc.querySelector('.iol-retained-graph');
    histGraph.getBoundingClientRect = () => ({ left: 0,
      top: 0, width: 720, height: 140, right: 720,
      bottom: 140 });
    fireOn(histGraph, 'pointerdown', 200, 15);
    fireOn(histGraph, 'pointermove', 600, 15);
    fireOn(page.window, 'pointercancel', 600, 15);
    await settle(); await settle();
    assert.strictEqual(preset(doc, 'CUSTOM')
      .getAttribute('aria-pressed'), 'true',
      'History drag pointercancel re-queries slice');
    // Cell long-press unification.
    const cell = doc.querySelector(
      '.iol-retained-table td[data-filter-field="file"]') ||
      doc.querySelector('td[data-filter-field]');
    assert.ok(cell, 'pivotable cell present');
    const titleBefore = cell.title;
    assert.ok(titleBefore, 'cell carries title tooltip');
    fireOn(cell, 'pointerdown', 10, 16);
    assert.strictEqual(cell.title, '',
      'title stashed during touch hold');
    cell.focus();
    assert.strictEqual(doc.querySelector('.iol-cell-menu-btn')
      .style.display, 'none',
      'no focus chip on touch modality');
    await new Promise((r) => setTimeout(r, 380));
    const menu = doc.querySelector('.iol-cell-menu');
    assert.notStrictEqual(menu.style.display, 'none',
      'long-press opens Pivot menu');
    assert.match(menu.textContent, /Pivot/,
      'Pivot action in long-press menu');
    assert.strictEqual(cell.title, titleBefore,
      'title restored after menu opens');
    fireOn(cell, 'pointerup', 10, 16);
    doc.dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'Escape' }));
    menu.dispatchEvent(new page.window.KeyboardEvent(
      'keydown', { bubbles: true, key: 'Escape' }));
    // Non-pivotable copyable cell: copy-only menu.
    const copyCell = Array.from(doc.querySelectorAll(
      'td[data-copy]')).find((td) =>
      !td.getAttribute('data-filter-field') &&
      !td.getAttribute('data-correlation-id'));
    if (copyCell) {
      fireOn(copyCell, 'pointerdown', 10, 17);
      await new Promise((r) => setTimeout(r, 380));
      assert.notStrictEqual(menu.style.display, 'none',
        'copy cell long-press opens menu');
      assert.match(menu.textContent, /Copy value/,
        'copy-only menu for non-pivotable cell');
      assert.ok(!/Pivot/.test(menu.textContent),
        'no Pivot for non-pivotable cell');
      fireOn(copyCell, 'pointerup', 10, 17);
    }
    // Numeric bucket: displayed 0.05, exact copy preserved,
    // chip/menu human label, backend range in posts.
    assert.match(jsSource, /0\.045|numericBucket/,
      'numeric bucket code present');
    cell.setAttribute('data-filter-field', 'read_mbs');
    cell.setAttribute('data-filter-value', '0.054804123');
    cell.setAttribute('data-filter-label', 'Read MB/s');
    cell.setAttribute('data-filter-min', '0.045');
    cell.setAttribute('data-filter-max', '0.055');
    cell.setAttribute('data-filter-display', '0.05');
    cell.setAttribute('data-filter-range', '0.045–<0.055');
    cell.setAttribute('data-copy', '0.054804123');
    fireOn(cell, 'pointerdown', 10, 18);
    await new Promise((r) => setTimeout(r, 380));
    assert.match(menu.textContent, /0\.05 \(0\.045–<0\.055\)/,
      'numeric menu human bucket label');
    assert.match(menu.textContent, /≥0\.045/);
    assert.match(menu.textContent, /<0\.055/);
    Array.from(menu.querySelectorAll('[data-cell-action]'))
      .find((b) => b.getAttribute('data-cell-action') ===
        'pivot').click();
    await settle(); await settle();
    const chipText = doc.querySelector(
      '.iol-filter-flyover-chips').textContent;
    assert.match(chipText, /Read MB\/s: 0\.05/,
      'numeric chip shows displayed bucket');
    assert.ok(!chipText.includes('0.054804'),
      'chip hides exact precision');
    const filterPost = page.calls.posts.filter((x) =>
      x.filters && x.filters.includes('read_mbs')).pop();
    assert.ok(filterPost, 'numeric filter posted');
    assert.match(filterPost.filters, /"min":0\.045/);
    assert.match(filterPost.filters, /"max":0\.055/);
    console.log('ok release-to-filter + cell long-press unify');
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
   * sliding domain, and the filtered tables advance. History
   * re-queries too, but its user-selected preset/From/To/source
   * are not the element filter's internal scope and must not
   * be rewritten by the pivot or the poll. Explicit
   * capture/range terms stay fixed. */
  {
    const page = await makePage({ span: 90000, focusRow: true });
    preset(page.document, '24h').click();
    await settle();
    const historyFrom = page.document.querySelector(
      '[aria-label="History from"]');
    const historyTo = page.document.querySelector(
      '[aria-label="History to"]');
    const chosenFrom = historyFrom.value;
    const chosenTo = historyTo.value;
    const shareCell = page.document.querySelector(
      '.iol-retained-table td[data-filter-field="share"]' +
      '[data-filter-value="media"]');
    shareCell.dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    assert.strictEqual(preset(page.document, '24h')
      .getAttribute('aria-pressed'), 'true',
      'element pivot preserves History preset');
    assert.strictEqual(historyFrom.value, chosenFrom,
      'element pivot preserves History From');
    assert.strictEqual(historyTo.value, chosenTo,
      'element pivot preserves History To');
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
    assert.strictEqual(preset(page.document, '24h')
      .getAttribute('aria-pressed'), 'true',
      'live element refresh preserves History preset');
    assert.strictEqual(historyFrom.value, chosenFrom,
      'live element refresh preserves History From');
    assert.strictEqual(historyTo.value, chosenTo,
      'live element refresh preserves History To');
    assert.strictEqual(historyQueries().at(-1).source,
      'extended', 'live refresh preserves History source');
    assert.strictEqual(historyQueries().at(-1).from,
      String(Date.parse(chosenFrom + 'Z') / 1000),
      'History query keeps chosen From, not element scope');
    assert.strictEqual(historyQueries().at(-1).to,
      String(Date.parse(chosenTo + 'Z') / 1000),
      'History query keeps chosen To, not sliding scope');
    assert.strictEqual(sectionCount(page.document, 'iol-history'),
      '(1440 in range)',
      'History counts stay scoped to the chosen range');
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

  /* Regression (Jer video): filtering under a path flipped
   * History from 3D back to a CUSTOM RAM-hour range on poll.
   * Element pivot, live-refresh poll, and delayed selection
   * query completion must all preserve the preset, From/To,
   * and source the user chose, even when the preset changes
   * while a poll/query is still in flight. */
  {
    const page = await makePage({ span: 90000, focusRow: true,
      selectionDelayMs: 350 });
    const doc = page.document;
    const fromInput = doc.querySelector(
      '[aria-label="History from"]');
    const toInput = doc.querySelector(
      '[aria-label="History to"]');
    const historyQueries = () => queries(page.calls).filter(
      (p) => p.limit !== '500' && p.filters &&
        p.filters.includes('"media"'));
    const assertHistoryRange = (label, from, to, msg) => {
      assert.strictEqual(preset(doc, label)
        .getAttribute('aria-pressed'), 'true', msg + ' preset');
      assert.strictEqual(preset(doc, 'CUSTOM')
        .getAttribute('aria-pressed'), 'false',
        msg + ' not CUSTOM');
      assert.strictEqual(fromInput.value, from, msg + ' From');
      assert.strictEqual(toInput.value, to, msg + ' To');
      const q = historyQueries().at(-1);
      assert.ok(q, msg + ' History query with element filter');
      assert.strictEqual(q.source, 'extended',
        msg + ' History source');
      assert.strictEqual(q.from,
        String(Date.parse(from + 'Z') / 1000),
        msg + ' query From');
      assert.strictEqual(q.to,
        String(Date.parse(to + 'Z') / 1000),
        msg + ' query To');
    };
    preset(doc, '3d').click();
    await settle();
    let chosenFrom = fromInput.value;
    let chosenTo = toInput.value;
    const shareCell = doc.querySelector(
      '.iol-retained-table td[data-filter-field="share"]' +
      '[data-filter-value="media"]');
    assert.ok(shareCell, 'share cell for element pivot');
    shareCell.dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); // selection batch still in flight
    assert.strictEqual(preset(doc, '3d')
      .getAttribute('aria-pressed'), 'true',
      'pivot in flight preserves 3D');
    assert.strictEqual(fromInput.value, chosenFrom);
    assert.strictEqual(toInput.value, chosenTo);
    await new Promise((r) => setTimeout(r, 550));
    await settle(); await settle();
    assertHistoryRange('3d', chosenFrom, chosenTo,
      'element pivot completion');
    // Live-refresh poll in flight while user re-picks 3D:
    // completion must not flip it back to CUSTOM/RAM.
    preset(doc, '24h').click();
    await settle();
    page.scenario.nowOffset = 60;
    const pauseBtn = () => Array.from(
      doc.querySelectorAll('button')).find(
        (b) => /Pause|Resume/.test(b.textContent));
    pauseBtn().click(); // Resume: poll + live refresh starts
    await settle();
    preset(doc, '3d').click();
    chosenFrom = fromInput.value;
    chosenTo = toInput.value;
    pauseBtn().click(); // Pause: no further polls interfere
    await new Promise((r) => setTimeout(r, 550));
    await settle(); await settle();
    assertHistoryRange('3d', chosenFrom, chosenTo,
      'overlapping poll/query completion');
    const elementQueries = queries(page.calls).filter(
      (p) => p.limit === '500' && p.filters &&
        p.filters.includes('"media"'));
    assert.strictEqual(elementQueries.at(-1).to,
      String(NOW + 61),
      'element scope still slides for the other views');
    console.log('ok element filter preserves History preset ' +
      'across pivot/poll/query');
  }

  /* Path pivot exact-vs-under + exact-filter wildcard
     warning (Jer, Nfk* screenshot), and overlapping
     drag/query serialization latest-wins. */
  {
    const page = await makePage({ span: 90000,
      disks: ['disk1'], graphSeries: true, focusRow: true });
    const doc = page.document;
    const fileCell = Array.from(doc.querySelectorAll(
      'td[data-filter-field="file"]')).find((td) =>
      td.getAttribute('data-filter-value') ===
        'media/Movies/example.mkv');
    assert.ok(fileCell, 'file cell for path pivot menu');
    const fireTouch = (target, type, id) => {
      const ev = new page.window.Event(type,
        { bubbles: true, cancelable: true });
      ev.pointerType = 'touch'; ev.pointerId = id;
      ev.clientX = 10; ev.clientY = 20;
      target.dispatchEvent(ev);
    };
    fireTouch(fileCell, 'pointerdown', 31);
    await new Promise((r) => setTimeout(r, 380));
    const menu = doc.querySelector('.iol-cell-menu');
    assert.match(menu.textContent, /Pivot exact/,
      'path menu offers exact pivot');
    assert.match(menu.textContent,
      /Pivot under this path/,
      'path menu offers under-this-path pivot');
    fireTouch(fileCell, 'pointerup', 31);
    Array.from(menu.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Pivot under this path'))
      .click();
    await settle(); await settle();
    assert.ok(queries(page.calls).some((p) =>
      p.filters && p.filters.includes('path_prefix')),
      'under-this-path posts path_prefix filter');
    assert.match(doc.querySelector('.iol-filter-flyover')
      .textContent, /media\/Movies\/example\.mkv\/…/,
      'chip labels prefix filter');
    doc.querySelector('.iol-filter-flyover-clear').click();
    await settle(); await settle();
    // Exact File pivot + wildcard search warning.
    const fileCell2 = Array.from(doc.querySelectorAll(
      'td[data-filter-field="file"]')).find((td) =>
      td.getAttribute('data-filter-value') ===
        'media/Movies/example.mkv');
    fileCell2.dispatchEvent(new page.window.MouseEvent(
      'click', { bubbles: true, ctrlKey: true }));
    await settle(); await settle();
    const search = doc.querySelector(
      '.iol-retained-search-input');
    search.value = 'Nfk*';
    search.dispatchEvent(new page.window.Event('input',
      { bubbles: true }));
    assert.match(doc.querySelector(
      '.iol-retained-search-help').textContent,
      /Exact element filter \(File: media\/Movies\/example\.mkv\) also applies/,
      'search help warns exact filter constrains wildcard');
    assert.match(doc.querySelector(
      '.iol-retained-search-help').textContent,
      /under this path/,
      'warning points at under-this-path pivot');
    console.log('ok path pivot exact/under + wildcard warning');
  }
  {
    const page = await makePage({ span: 90000,
      disks: ['disk1'], graphSeries: true,
      selectionDelayMs: 300 });
    const doc = page.document;
    const graph = doc.querySelector('.iol-snap-graph');
    const domainFrom = graph.getAttribute('data-domain-from');
    const drag = (x1, x2) => {
      graph.dispatchEvent(new page.window.MouseEvent(
        'mousedown', { bubbles: true, cancelable: true,
          clientX: x1 }));
      graph.dispatchEvent(new page.window.MouseEvent(
        'mousemove', { bubbles: true, clientX: x2 }));
      page.window.dispatchEvent(new page.window.MouseEvent(
        'mouseup', { bubbles: true, clientX: x2 }));
    };
    const batchCount = () => queries(page.calls)
      .filter((p) => p.limit === '500').length;
    drag(300, 500);
    assert.match(doc.querySelector('.iol-snap-readout')
      .textContent, /Querying selected range/);
    const firstBatch = batchCount();
    assert.strictEqual(firstBatch, 8,
      'first selection batch started');
    // Drag 2 while batch 1 is still querying: domain
    // frozen, no second batch yet (serialized).
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousedown', { bubbles: true, cancelable: true,
        clientX: 550 }));
    graph.dispatchEvent(new page.window.MouseEvent(
      'mousemove', { bubbles: true, clientX: 700 }));
    assert.strictEqual(
      graph.getAttribute('data-domain-from'), domainFrom,
      'domain frozen during overlapping drag');
    page.window.dispatchEvent(new page.window.MouseEvent(
      'mouseup', { bubbles: true, clientX: 700 }));
    assert.strictEqual(batchCount(), firstBatch,
      'second selection queued, not racing');
    await new Promise((r) => setTimeout(r, 450));
    assert.ok(batchCount() > firstBatch,
      'queued latest selection starts after stale settles');
    await new Promise((r) => setTimeout(r, 450));
    await settle();
    assert.ok(doc.querySelector('.iol-filter-range-chip'),
      'latest drag range chip survives stale completion');
    assert.doesNotMatch(doc.querySelector('.iol-snap-readout')
      .textContent, /Querying selected range/,
      'latest selection finished querying');
    assert.match(jsSource, /selectionQueryPending/,
      'latest-wins queue present');
    assert.match(jsSource, /selectionDeferredRender/,
      'completion deferred during drag');
    assert.match(jsSource, /frozenDomain/,
      'range-mode domain frozen');
    console.log('ok overlapping drag/query latest-wins');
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
