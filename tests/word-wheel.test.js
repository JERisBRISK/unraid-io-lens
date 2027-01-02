/* History word-wheel (retained_suggest combobox) tests.
 *
 * Drives the real io-lens.js full page in jsdom with mocked
 * state/config endpoints: combobox ARIA + keyboard, accept
 * replacing only the current term (field: scope preserved,
 * quoting without double-quoting), correlation whole-value
 * accept, debounce/min-chars, stale-response drop, the
 * complete=false note, no-suggestions state, Enter-to-query
 * with nothing highlighted, and bad_q parse-error display.
 *
 * Run:  TZ=America/Los_Angeles NODE_PATH=<dir with jsdom> \
 *         node tests/word-wheel.test.js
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

const TIME = '2026-12-24T10:14:07Z';
const ROW = {
  time: TIME, window_sec: 2, aggregate: true,
  detail: 'aggregate', rel: '[REDACTED]', share: 'media',
  disks: ['disk3'], sources: ['SMB 192.0.2.50 (exampleuser)'],
  direction: 'read', dir: false, files: 4, events: 120,
  reads: 120, writes: 0
};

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
    capture_filenames: true,
    ram_history: { bytes: 8192, segments: 11,
      indexed_segments: 5, sealed_segments: 10,
      index_remaining_segments: 5,
      indexed_segment_bytes: 5000,
      index_remaining_segment_bytes: 5000,
      indexed_records: 500,
      index_remaining_records: 500,
      index_eta_sec: 480 },
    retained: { available: true, enabled: true,
      pool: 'cache', bytes: 4096, segments: 2,
      indexed_segments: 0, sealed_segments: 1,
      index_remaining_segments: 1,
      filenames: false, stored_detail: 'aggregate',
      stored_full_records: 0, stored_aggregate_records: 3,
      pools: [{ logical: 'cache' }] }
  };
}

async function makePage(scenario) {
  scenario = scenario || {};
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="root"></div></body>',
    { url: 'http://localhost/Settings/IOLens',
      runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const calls = { posts: [] };
  window.localStorage.setItem('iolens.refreshSec', '0');
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.fetch = (url, opts) => {
    const respond = (body, status) => Promise.resolve({
      ok: (status || 200) < 400, status: status || 200,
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
      if (params.action === 'retained_suggest') {
        const out = scenario.suggest
          ? scenario.suggest(params, calls)
          : { ok: true, suggestions: [], complete: true };
        return Promise.resolve(out).then((body) =>
          respond(body));
      }
      if (params.action === 'retained_query') {
        if (scenario.badQuery &&
            (params.q || '').includes('BAD')) {
          return respond({ ok: false, error: 'bad_q',
            position: 7,
            message: 'unbalanced parenthesis' }, 400);
        }
        return respond({ ok: true, rows: [ROW],
          total_rows: 1, total_pages: 1, page: 1,
          complete: true, sort_truncated: false,
          scanned_records: 10, records_in_range: 10,
          scanned_bytes: 4096, truncated_scan: false,
          detail: { aggregate: 1, full: 0 },
          table_counts: { reads: 1 },
          table_counts_complete: true,
          next_cursor: null });
      }
      return respond({ ok: true, cfg: {} });
    }
    return respond(Object.assign({}, defaultCfg, {
      ok: true, retained_enabled: 'yes',
      capture_filenames: 'no', retained_filenames: 'no',
      display_time_zone: 'UTC'
    }));
  };
  window.eval(jsSource);
  window.IOLens.initFull(window.document.getElementById('root'));
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 10));
    const table = window.document.querySelector(
      '.iol-retained-table');
    if (table && table.querySelector('tbody tr td') &&
        !table.querySelector('tr[data-iol-empty]')) break;
  }
  return { window, calls, document: window.document };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function searchInput(document) {
  return document.querySelector(
    'input[aria-label="Search history"]');
}
function corrInput(document) {
  return document.querySelector(
    'input[aria-label="Filter history by correlation ID"]');
}
function type(window, input, value, cursor) {
  input.focus();
  input.value = value;
  const at = cursor == null ? value.length : cursor;
  input.setSelectionRange(at, at);
  input.dispatchEvent(new window.Event('input',
    { bubbles: true }));
}
function key(window, input, name) {
  const ev = new window.KeyboardEvent('keydown',
    { key: name, bubbles: true, cancelable: true });
  input.dispatchEvent(ev);
  return ev;
}
function options(document, kind) {
  return Array.from(document.querySelectorAll(
    '#iol-retained-suggest-' + kind + ' [role="option"]'));
}
function suggestCalls(calls) {
  return calls.posts.filter(
    (p) => p.action === 'retained_suggest');
}
function queryCalls(calls) {
  return calls.posts.filter(
    (p) => p.action === 'retained_query');
}

const HARBOR = { value: 'Harbor Lights (2024)', field: 'file',
  label: 'File', kind: 'value',
  insert: 'Harbor Lights (2024)', matched_token: 'harbor',
  count: 42 };

(async () => {
  /* 1. Combobox wiring, suggestion rows, incomplete note,
   * ArrowDown + Enter accept replacing only the current
   * term (quoted), rest of the query preserved. */
  {
    const { window, document, calls } = await makePage({
      suggest: () => ({ ok: true, suggestions: [HARBOR,
        { value: 'media', field: 'share', label: 'Share',
          kind: 'identity', insert: 'media' }],
        complete: false, indexed_segments: 161,
        scanned_segments: 1, skipped_segments: 3 })
    });
    const input = searchInput(document);
    assert.strictEqual(input.getAttribute('role'), 'combobox');
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'false');
    assert.strictEqual(input.getAttribute('aria-controls'),
      'iol-retained-suggest-search');
    assert.match(input.placeholder, /share:media/);
    assert.match(input.title, /Regex is not supported yet/);
    const help = document.getElementById(
      'iol-retained-search-help');
    assert.match(help.textContent, /field:term/);
    assert.match(help.textContent, /regex not yet/);
    assert.strictEqual(
      input.getAttribute('aria-describedby'), help.id);

    type(window, input, 'share:media har');
    await wait(230); // 150ms debounce + fetch
    const sent = suggestCalls(calls);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].kind, 'search');
    assert.strictEqual(sent[0].prefix, 'har');
    assert.ok(+sent[0].limit <= 20);
    assert.strictEqual(sent[0].table, 'reads');
    assert.ok(sent[0].source && sent[0].from && sent[0].to);
    assert.ok('disks' in sent[0] && 'filters' in sent[0] &&
      'correlation_id' in sent[0]);
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'true');
    const rows = options(document, 'search');
    assert.strictEqual(rows.length, 2);
    assert.match(rows[0].textContent, /Harbor Lights \(2024\)/);
    assert.match(rows[0].textContent, /File/);
    assert.match(rows[0].textContent, /×42/);
    assert.match(rows[0].textContent, /matched “harbor”/);
    assert.doesNotMatch(rows[1].textContent, /×/,
      'no count shown when the server sent none');
    const note = document.querySelector(
      '.iol-retained-suggest-note');
    assert.match(note.textContent,
      /may miss older unindexed captures/);
    assert.match(note.textContent,
      /161 indexed, 1 scanned, 3 skipped/);
    assert.match(note.textContent,
      /Indexing 50% complete/);
    const progress = document.querySelector(
      '.iol-index-progress');
    assert.ok(progress, 'indexing progress under Snapshots');
    assert.strictEqual(progress.getAttribute('role'),
      'progressbar');
    assert.match(progress.textContent, /Indexing history/);
    assert.match(progress.textContent, /RAM indexing 50%/);
    assert.match(progress.textContent,
      /Extended History indexing 0.0%/);
    assert.match(progress.textContent, /500\/1,000 records/);
    assert.match(progress.textContent, /ETA ~8m/);
    assert.match(help.textContent, /Indexing 50% complete/);

    key(window, input, 'ArrowDown');
    assert.strictEqual(rows[0].getAttribute('aria-selected'),
      'true');
    assert.strictEqual(
      input.getAttribute('aria-activedescendant'), rows[0].id);
    key(window, input, 'Enter');
    assert.strictEqual(input.value,
      'share:media "Harbor Lights (2024)"');
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'false');
    await wait(30);
    const queries = queryCalls(calls);
    assert.strictEqual(queries[queries.length - 1].q,
      'share:media "Harbor Lights (2024)"',
      'accept queries with the completed term');
    console.log('ok combobox rows/note + Enter accept ' +
      'current term only');
  }

  /* 2. Field scope preserved without double scope/quotes;
   * Tab accepts only when highlighted. */
  {
    const { window, document } = await makePage({
      suggest: (params) => params.prefix === 'quar'
        ? { ok: true, complete: true, suggestions: [
            { value: 'Quarterly Report.docx', field: 'file',
              label: 'File', kind: 'value',
              insert: '"Quarterly Report.docx"', count: 9 }] }
        : { ok: true, complete: true, suggestions: [
            { value: 'media', field: 'share', label: 'Share',
              kind: 'identity', insert: 'share:media',
              count: 128 }] }
    });
    const input = searchInput(document);
    type(window, input, 'file:quar');
    await wait(230);
    key(window, input, 'ArrowDown');
    const tab = key(window, input, 'Tab');
    assert.strictEqual(tab.defaultPrevented, true,
      'Tab accepts a highlighted suggestion');
    assert.strictEqual(input.value,
      'file:"Quarterly Report.docx"',
      'scope kept, server quoting not doubled');

    type(window, input, 'share:med');
    await wait(230);
    key(window, input, 'ArrowDown');
    key(window, input, 'Enter');
    assert.strictEqual(input.value, 'share:media',
      'redundant server scope dropped, typed scope kept');

    /* Tab with nothing highlighted: normal focus movement. */
    type(window, input, 'share:med');
    await wait(230);
    const tab2 = key(window, input, 'Tab');
    assert.strictEqual(tab2.defaultPrevented, false);
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'false', 'Tab closes the popup');
    console.log('ok field scope + quoting + Tab rules');
  }

  /* 3. Mouse accept, Esc close, ArrowUp wrap, Enter with
   * nothing highlighted still queries. */
  {
    const { window, document, calls } = await makePage({
      suggest: () => ({ ok: true, complete: true,
        suggestions: [HARBOR,
          { value: 'harbor-lights.mkv', field: 'file',
            label: 'File', kind: 'token',
            insert: 'harbor-lights.mkv', count: 18 }] })
    });
    const input = searchInput(document);
    type(window, input, 'har');
    await wait(230);
    key(window, input, 'ArrowUp'); // wraps to last
    const rows = options(document, 'search');
    assert.strictEqual(rows[1].getAttribute('aria-selected'),
      'true');
    key(window, input, 'Escape');
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'false');
    assert.strictEqual(input.value, 'har',
      'Esc leaves the typed term alone');

    type(window, input, 'har');
    await wait(230);
    options(document, 'search')[1].dispatchEvent(
      new window.MouseEvent('mousedown',
        { bubbles: true, cancelable: true }));
    assert.strictEqual(input.value, 'harbor-lights.mkv',
      'mouse accept replaces the term');

    const before = queryCalls(calls).length;
    type(window, input, 'harbor');
    await wait(230); // popup open, nothing highlighted
    assert.strictEqual(input.getAttribute('aria-expanded'),
      'true');
    key(window, input, 'Enter');
    await wait(30);
    assert.ok(queryCalls(calls).length > before,
      'Enter with no highlight queries');
    assert.strictEqual(input.value, 'harbor');
    console.log('ok mouse/Esc/ArrowUp wrap/Enter queries');
  }

  /* 4. Correlation combobox: whole-value accept, prefix
   * travels as prefix (not as the correlation filter). */
  {
    const id = '1766500000000000001-abcd-000000000001';
    const { window, document, calls } = await makePage({
      suggest: () => ({ ok: true, complete: true,
        suggestions: [{ value: id, field: 'correlation',
          label: 'Correlation', kind: 'correlation',
          insert: id, count: 12 }] })
    });
    const input = corrInput(document);
    assert.strictEqual(input.getAttribute('role'), 'combobox');
    type(window, input, '17665junk');
    await wait(230);
    const sent = suggestCalls(calls);
    assert.strictEqual(sent[0].kind, 'correlation');
    assert.strictEqual(sent[0].prefix, '17665junk');
    assert.strictEqual(sent[0].correlation_id, '');
    key(window, input, 'ArrowDown');
    key(window, input, 'Enter');
    assert.strictEqual(input.value, id,
      'correlation accept replaces the whole value');
    await wait(30);
    const queries = queryCalls(calls);
    assert.strictEqual(
      queries[queries.length - 1].correlation_id, id);
    console.log('ok correlation combobox whole-value accept');
  }

  /* 5. Min 2 chars, debounce, stale responses dropped. */
  {
    const pending = [];
    const { window, document, calls } = await makePage({
      suggest: (params) => new Promise((resolve) => {
        pending.push({ params, resolve });
      })
    });
    const input = searchInput(document);
    type(window, input, 'h');
    await wait(230);
    assert.strictEqual(suggestCalls(calls).length, 0,
      'one character does not suggest');
    type(window, input, 'ha');
    await wait(230);
    assert.strictEqual(pending.length, 1);
    type(window, input, 'har');
    await wait(230);
    assert.strictEqual(pending.length, 2);
    pending[1].resolve({ ok: true, complete: true,
      suggestions: [HARBOR] });
    await wait(30);
    assert.match(options(document, 'search')[0].textContent,
      /Harbor Lights/);
    pending[0].resolve({ ok: true, complete: true,
      suggestions: [{ value: 'stale-value', field: 'file',
        label: 'File', kind: 'value',
        insert: 'stale-value' }] });
    await wait(30);
    assert.match(options(document, 'search')[0].textContent,
      /Harbor Lights/, 'stale response dropped by sequence');
    console.log('ok min-chars + stale drop');
  }

  /* 6. No-suggestions state stays unobtrusive. */
  {
    const { window, document } = await makePage({
      suggest: () => ({ ok: true, suggestions: [],
        complete: false, indexed_segments: 10,
        skipped_segments: 2 })
    });
    const input = searchInput(document);
    type(window, input, 'zz');
    await wait(230);
    assert.strictEqual(options(document, 'search').length, 0);
    const note = document.querySelector(
      '.iol-retained-suggest-note');
    assert.match(note.textContent, /No suggestions/);
    assert.match(note.textContent, /unindexed/);
    console.log('ok no-suggestions + incomplete note');
  }

  /* 7. bad_q parse error: status + aria-invalid/describedby,
   * previous rows kept (never a silent empty result). */
  {
    const { window, document } = await makePage({
      badQuery: true,
      suggest: () => ({ ok: true, suggestions: [],
        complete: true })
    });
    const input = searchInput(document);
    const status = document.querySelector(
      '.iol-retained-status');
    assert.match(document.querySelector(
      '.iol-retained-table tbody').textContent, /media/);
    type(window, input, '(BAD');
    await wait(600); // 400ms query debounce + fetch
    assert.match(status.textContent,
      /History search syntax error at position 7/);
    assert.match(status.textContent,
      /unbalanced parenthesis/);
    assert.strictEqual(input.getAttribute('aria-invalid'),
      'true');
    assert.match(input.getAttribute('aria-describedby'),
      /iol-retained-search-error/);
    const error = document.getElementById(
      'iol-retained-search-error');
    assert.match(error.textContent, /position 7/);
    assert.notStrictEqual(error.style.display, 'none');
    assert.match(document.querySelector(
      '.iol-retained-table tbody').textContent, /media/,
      'previous rows kept on parse error');
    type(window, input, 'media');
    assert.strictEqual(input.getAttribute('aria-invalid'),
      null, 'editing clears the parse error');
    console.log('ok bad_q position/message + aria + rows kept');
  }

  console.log('word-wheel tests passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
