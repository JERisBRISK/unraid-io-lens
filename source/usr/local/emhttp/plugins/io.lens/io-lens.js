/* I/O Lens web UI. Original code, no external dependencies.
 *
 * Consumes the daemon snapshot JSON (see daemon/snapshot.go):
 *   {time, window_sec, disks[], processes[], reads[], writes[],
 *    smb_open[], system_noise, overflows, dropped_pid0,
 *    events_by_mount{}, history[]}
 * reads/writes/processes/smb_open may be null when empty.
 *
 * Provenance, per docs/DESIGN.md: disk and process byte rates are
 * Measured; file rows are Attributed by fanotify/smbstatus join and
 * ranked by coalesced event counts, not byte counts. The UI labels
 * them that way and never invents per-file MB/s (tile shows ev/s).
 *
 * All daemon-supplied strings (paths, usernames, client addresses)
 * are inserted with textContent only: a crafted filename must not be
 * able to inject markup into the Unraid web UI.
 */
(function () {
  'use strict';
  var CFG = window.IOLENS_CONFIG || {};
  var STATE_URL = CFG.stateUrl || '/plugins/io.lens/state.php';
  var CONFIG_URL = CFG.configUrl || '/plugins/io.lens/config.php';
  var FULL_URL = CFG.fullPageUrl || '/Settings/IOLens';
  var POLL_MS = CFG.pollMs || 2000;

  /* Shared view refresh rate (seconds; 0 = paused). One localStorage
     key governs ALL I/O Lens views — full page, dashboard tile, Main
     tab summary — since they share an origin. This is view polling
     only: the daemon's collection interval (config `interval`,
     default 2s) is separate and unchanged by the slider. Views read
     the stored value each poll cycle (tile/Main also watch it once a
     second so pausing/resuming on the full page reaches an already
     open dashboard, including resuming from paused). */
  var REFRESH_STEPS = [0, 1, 2, 5, 10, 30];
  function storedRefresh(key, fallback) {
    try {
      var v = parseInt(localStorage.getItem(key), 10);
      return REFRESH_STEPS.indexOf(v) >= 0 ? v : fallback;
    } catch (e) { return fallback; }
  }
  function storedRefreshSec() {
    return storedRefresh('iolens.refreshSec', 2);
  }

  /* Shared frozen snapshot (2026.12.23t): pausing captures the
     snapshot on screen into localStorage so EVERY view — full
     page, dashboard tile, Main summary, including after navigating
     away and back — renders that same frozen data, instead of
     each view fetching one fresh (possibly quiet) window and
     holding that. Bounded: if the full snapshot will not fit,
     history is trimmed, then history file lists dropped, then
     history dropped entirely; the tables always survive. Resume
     clears it and fetches latest. No server state involved. */
  var FROZEN_KEY = 'iolens.frozenSnapshot';
  function loadFrozen() {
    try {
      var raw = localStorage.getItem(FROZEN_KEY);
      if (!raw) return null;
      var f = JSON.parse(raw);
      if (!f || !f.snap || !Array.isArray(f.snap.disks)) return null;
      return f;
    } catch (e) { return null; }
  }
  function storeFrozen(snap, pausedAt) {
    if (!snap) return;
    var at = (pausedAt || new Date()).toISOString();
    var variants = [snap];
    if (Array.isArray(snap.history) && snap.history.length > 600) {
      var trimmed = JSON.parse(JSON.stringify(snap));
      trimmed.history = trimmed.history.slice(-600);
      variants.push(trimmed);
    }
    if (Array.isArray(snap.history) && snap.history.length) {
      var noFiles = JSON.parse(JSON.stringify(snap));
      noFiles.history.forEach(function (h) { delete h.files; });
      variants.push(noFiles);
      var noHist = JSON.parse(JSON.stringify(snap));
      noHist.history = [];
      variants.push(noHist);
    }
    for (var i = 0; i < variants.length; i++) {
      try {
        localStorage.setItem(FROZEN_KEY, JSON.stringify(
          { pausedAt: at, snap: variants[i] }));
        return;
      } catch (e) { /* quota: try the next smaller variant */ }
    }
  }
  function clearFrozen() {
    try { localStorage.removeItem(FROZEN_KEY); } catch (e) {}
  }
  function scrubFrozenForCaptureOff() {
    var f = loadFrozen();
    if (f && f.snap && f.snap.capture_filenames !== false) {
      clearFrozen();
    }
  }

  /* Successful purges reload the page (Jer): in-memory tables,
     Snapshots selection, explorer rows/cursors and other view
     state cannot be trusted to reset piecemeal. location.reload
     preserves the exact query string and hash. Two one-shot
     sessionStorage values cross that reload: a flash message so
     the success toast is not lost, and a short-lived gate that
     keeps Extended-history auto-query from racing the daemon's
     asynchronous segment deletion and resurrecting purged rows.
     The gate clears when a snapshot confirms no segments remain
     (or on a manual QUERY, which reads server truth). */
  var PURGE_FLASH_KEY = 'iolens.purgeFlash';
  var PURGE_GATE_KEY = 'iolens.purgeAwaitingEmpty';
  function markPurgeReload(message) {
    try {
      sessionStorage.setItem(PURGE_FLASH_KEY, message);
      sessionStorage.setItem(PURGE_GATE_KEY,
        String(Date.now()));
    } catch (e) { /* reload still resets in-memory state */ }
  }
  function consumePurgeFlash() {
    try {
      var message = sessionStorage.getItem(PURGE_FLASH_KEY);
      sessionStorage.removeItem(PURGE_FLASH_KEY);
      return message || '';
    } catch (e) { return ''; }
  }
  function purgeGateActive() {
    try {
      var at = parseInt(sessionStorage.getItem(PURGE_GATE_KEY), 10);
      if (!at || Date.now() - at > 5 * 60 * 1000) {
        sessionStorage.removeItem(PURGE_GATE_KEY);
        return false;
      }
      return true;
    } catch (e) { return false; }
  }
  function clearPurgeGate() {
    try { sessionStorage.removeItem(PURGE_GATE_KEY); }
    catch (e) {}
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  /* Shift+Click is a handled gesture on disk cards, table
     filter cells, and graph selection, but browsers treat it
     as "extend the text selection" starting at mousedown —
     before the click handler runs. Guard only those handled
     combinations: preventDefault at mousedown/pointerdown
     and clear any accidental range. Ordinary text selection
     everywhere else is untouched. */
  function preventAccidentalTextSelection(ev) {
    if (ev) ev.preventDefault();
    try {
      var sel = window.getSelection && window.getSelection();
      if (sel) sel.removeAllRanges();
    } catch (e) { /* selection API is best-effort */ }
  }
  function fmtMBs(v) {
    v = +v || 0;
    if (v >= 100) return v.toFixed(0);
    if (v >= 10) return v.toFixed(1);
    if (v > 0) return v.toFixed(2);
    return '0';
  }
  function fmtCompact(v) { // tile cell sub-line: no decimals >= 10
    v = +v || 0;
    if (v >= 10) return String(Math.round(v));
    if (v > 0) return v.toFixed(1);
    return '0';
  }
  /* ---------- timestamps & correlation ----------
   * Stored instants are always UTC RFC3339Nano strings. The
   * display time zone (Settings, default UTC) only transforms
   * presentation; sorting, ranges, copy and export use the
   * stored instant. Fractional digits beyond milliseconds
   * are preserved as text so nanoseconds survive JS. */
  var displayTimeZone = 'UTC';
  function browserTimeZoneName() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone ||
        'local';
    } catch (e) { return 'local'; }
  }
  function validDisplayTimeZone(v) {
    if (v === 'local' || v === 'UTC') return v;
    if (typeof v !== 'string' || !v) return 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: v });
      return v;
    } catch (e) { return 'UTC'; }
  }
  function effectiveTimeZone() {
    return displayTimeZone === 'local'
      ? undefined : displayTimeZone;
  }
  function displayZoneName() {
    return displayTimeZone === 'local'
      ? browserTimeZoneName() : displayTimeZone;
  }
  var INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?$/;
  function parseInstant(v) {
    if (v instanceof Date) {
      if (isNaN(v.getTime())) return null;
      v = v.toISOString();
    }
    if (typeof v === 'number' && isFinite(v)) {
      v = new Date(v).toISOString();
    }
    if (typeof v !== 'string') return null;
    var m = INSTANT_RE.exec(v.trim());
    if (!m) {
      var parsed = Date.parse(v);
      if (isNaN(parsed)) return null;
      return parseInstant(new Date(parsed).toISOString());
    }
    var frac = (m[7] || '') + '000000000';
    var nanos = frac.slice(0, 9);
    var msPart = parseInt(nanos.slice(0, 3), 10);
    var offsetMin = 0;
    if (m[8] && m[8] !== 'Z') {
      var sign = m[8][0] === '-' ? -1 : 1;
      var digits = m[8].slice(1).replace(':', '');
      offsetMin = sign * (parseInt(digits.slice(0, 2), 10) * 60 +
        parseInt(digits.slice(2, 4), 10));
    }
    var epochMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4],
      +m[5], +m[6], msPart) - offsetMin * 60000;
    var d = new Date(epochMs);
    if (isNaN(d.getTime())) return null;
    var utcFrac = nanos.replace(/0+$/, '');
    var utc = d.toISOString().replace(/\.\d{3}Z$/,
      (utcFrac ? '.' + utcFrac : '') + 'Z');
    return { ms: epochMs, nanos: nanos, utc: utc,
      sort: d.toISOString().replace(/\.\d{3}Z$/,
        '.' + nanos + 'Z'),
      sec: Math.floor(epochMs / 1000), date: d };
  }
  function normalizeInstantUTC(v) {
    var p = parseInstant(v);
    return p ? p.utc : null;
  }
  function instantSortKey(v) {
    var p = parseInstant(v);
    return p ? p.sort : null;
  }
  function zoneParts(date, zone) {
    var opts = { year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit',
      second: '2-digit', hourCycle: 'h23',
      timeZoneName: 'short' };
    if (zone) opts.timeZone = zone;
    var parts = {};
    try {
      new Intl.DateTimeFormat('en-US', opts)
        .formatToParts(date).forEach(function (part) {
          parts[part.type] = part.value;
        });
    } catch (e) {
      opts.timeZone = 'UTC';
      new Intl.DateTimeFormat('en-US', opts)
        .formatToParts(date).forEach(function (part) {
          parts[part.type] = part.value;
        });
    }
    return parts;
  }
  function zoneOffsetLabel(date, zone) {
    if (!zone || zone === 'UTC') return 'UTC+00:00';
    var opts = { timeZone: zone, timeZoneName: 'longOffset',
      hour: '2-digit', hourCycle: 'h23' };
    var name = '';
    try {
      new Intl.DateTimeFormat('en-US', opts)
        .formatToParts(date).forEach(function (part) {
          if (part.type === 'timeZoneName') name = part.value;
        });
    } catch (e) { /* fall through */ }
    var m = /GMT([+-])(\d{2}):(\d{2})/.exec(name || '');
    if (m) return 'UTC' + m[1] + m[2] + ':' + m[3];
    if (/GMT/.test(name || '')) return 'UTC+00:00';
    return '';
  }
  function zoneAbbreviation(date, zone) {
    if (displayTimeZone === 'UTC' && !zone) return 'UTC';
    var parts = zoneParts(date || new Date(),
      zone || effectiveTimeZone());
    var abbr = parts.timeZoneName || '';
    if (!abbr || /^GMT/.test(abbr)) {
      abbr = zoneOffsetLabel(date || new Date(),
        zone || effectiveTimeZone() || browserTimeZoneName())
        .replace('UTC', 'GMT');
    }
    return abbr;
  }
  function timeHeaderLabel(instant, prefix) {
    var p = parseInstant(instant) ||
      parseInstant(new Date().toISOString());
    return (prefix || 'Time') + ' (' +
      zoneAbbreviation(p.date) + ')';
  }
  /* "2026-12-24 02:14:07 PST · UTC-08:00" in the selected
   * display zone. */
  function fmtInstant(v) {
    var p = parseInstant(v);
    if (!p) return '—';
    if (displayTimeZone === 'UTC') {
      return p.utc.replace('T', ' ')
        .replace(/(\.\d+)?Z$/, '') + ' UTC';
    }
    var zone = effectiveTimeZone();
    var parts = zoneParts(p.date, zone);
    var abbr = zoneAbbreviation(p.date, zone);
    var offset = zoneOffsetLabel(p.date,
      zone || browserTimeZoneName());
    return parts.year + '-' + parts.month + '-' + parts.day +
      ' ' + parts.hour + ':' + parts.minute + ':' +
      parts.second + ' ' + abbr +
      (offset ? ' · ' + offset : '');
  }
  function fmtInstantUTC(v) {
    var p = parseInstant(v);
    return p ? p.utc : '—';
  }
  function fmtTime(d) {
    var p = parseInstant(d instanceof Date ? d.toISOString() : d);
    if (!p) return '—';
    if (displayTimeZone === 'UTC') {
      return p.utc.slice(11, 19) + ' UTC';
    }
    var parts = zoneParts(p.date, effectiveTimeZone());
    return parts.hour + ':' + parts.minute + ':' + parts.second +
      ' ' + zoneAbbreviation(p.date);
  }
  function fmtClockAxis(d) {
    var p = parseInstant(d instanceof Date ? d.toISOString() : d);
    if (!p) return '—';
    if (displayTimeZone === 'UTC') return p.utc.slice(11, 19);
    var parts = zoneParts(p.date, effectiveTimeZone());
    return parts.hour + ':' + parts.minute + ':' + parts.second;
  }
  function fmtDateTime(d, utc) {
    return utc ? fmtInstantUTC(d) : fmtInstant(d);
  }
  function fmtDateTimeCompact(d, utc) {
    return utc ? fmtInstantUTC(d) : fmtInstant(d);
  }
  /* Wall-clock input value in the selected display zone. */
  function inputValueInZone(epochSec) {
    var d = new Date(epochSec * 1000);
    if (displayTimeZone === 'UTC') {
      return d.toISOString().slice(0, 19);
    }
    var parts = zoneParts(d, effectiveTimeZone());
    return parts.year + '-' + parts.month + '-' + parts.day +
      'T' + parts.hour + ':' + parts.minute + ':' + parts.second;
  }
  function zoneOffsetMinutesAt(epochMs, zone) {
    var parts = zoneParts(new Date(epochMs), zone);
    var asUTC = Date.UTC(+parts.year, +parts.month - 1,
      +parts.day, +parts.hour, +parts.minute, +parts.second);
    return Math.round((asUTC - epochMs) / 60000);
  }
  /* Interpret a datetime-local value as wall time in the
   * selected display zone; returns epoch seconds or null.
   * Iterating the offset handles DST transitions. */
  function epochFromInputInZone(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
      .exec(String(value || '').trim());
    if (!m) return null;
    var wallUTC = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4],
      +m[5], +(m[6] || 0));
    if (displayTimeZone === 'UTC') return wallUTC / 1000;
    var zone = effectiveTimeZone() || browserTimeZoneName();
    var guess = wallUTC;
    for (var i = 0; i < 3; i++) {
      guess = wallUTC - zoneOffsetMinutesAt(guess, zone) * 60000;
    }
    return Math.round(guess / 1000);
  }
  function compactCorrelation(id, legacy) {
    if (!id) return '—';
    if (legacy) return 'legacy';
    var m = /-([0-9a-f]{4})-0*(\d+)$/.exec(id);
    if (m) return '…' + m[1] + '-' + m[2];
    return id.length > 18 ? '…' + id.slice(-16) : id;
  }
  function legacyCorrelationFor(instant) {
    var p = parseInstant(instant);
    return 'legacy:' + (p ? p.utc : 'unknown');
  }
  function snapshotFacts(snap) {
    if (!snap) return {};
    var capture = normalizeInstantUTC(snap.time);
    var windowSec = typeof snap.window_sec === 'number'
      ? snap.window_sec : null;
    var end = normalizeInstantUTC(snap.window_end) || capture;
    var start = normalizeInstantUTC(snap.window_start);
    if (!start && end && windowSec !== null) {
      var p = parseInstant(end);
      start = new Date(p.ms - windowSec * 1000).toISOString();
    }
    var legacy = !snap.correlation_id;
    return {
      capture_time_utc: capture, window_start_utc: start,
      window_end_utc: end, window_sec: windowSec,
      correlation_id: snap.correlation_id ||
        legacyCorrelationFor(capture),
      correlation_legacy: legacy,
      boot_epoch: normalizeInstantUTC(snap.boot_epoch),
      sequence: typeof snap.sequence === 'number'
        ? snap.sequence : null
    };
  }
  function stampLiveRows(snap) {
    var facts = snapshotFacts(snap);
    function stamp(rows, kind) {
      arr(rows).forEach(function (row) {
        if (!row || typeof row !== 'object') return;
        row._window_start_utc = facts.window_start_utc;
        row._window_end_utc = facts.window_end_utc;
        row._window_sec = facts.window_sec;
        row._correlation_id = facts.correlation_id;
        row._correlation_legacy = facts.correlation_legacy;
        row._boot_epoch = facts.boot_epoch;
        row._sequence = facts.sequence;
        row._capture_time_utc = facts.capture_time_utc;
        if (kind === 'event') {
          row._time_utc = normalizeInstantUTC(row.time) ||
            facts.capture_time_utc;
          row._time_kind = 'event';
          row._event_sequence =
            typeof row.event_sequence === 'number'
              ? row.event_sequence : null;
          row._event_sequence_last =
            typeof row.event_sequence_last === 'number'
              ? row.event_sequence_last : null;
          row._capture_correlation_id =
            row.capture_correlation_id || facts.correlation_id;
        } else {
          row._time_utc = facts.capture_time_utc;
          row._time_kind = 'capture_window';
        }
      });
    }
    stamp(snap.reads); stamp(snap.writes);
    stamp(snap.processes); stamp(snap.smb_open);
    stamp(snap.disks); stamp(snap.other_disks);
    stamp(snap.metadata, 'event');
    stamp(snap.overflow);
    if (snap.mover) stamp(snap.mover.files);
    return facts;
  }
  function timeTooltip(row) {
    var lines = [];
    var kind = row._time_kind || row.time_kind;
    var primary = row._time_utc || row.time_utc || row.time;
    if (kind === 'event') {
      lines.push('Event time (receipt)');
      lines.push('UTC: ' + fmtInstantUTC(primary));
      var first = row.event_time_first;
      if (first && normalizeInstantUTC(first) !==
          normalizeInstantUTC(primary)) {
        lines.push('First event UTC: ' + fmtInstantUTC(first));
      }
    } else {
      lines.push('Capture window (coalesced)');
      lines.push('Window end UTC: ' + fmtInstantUTC(primary));
    }
    var start = row._window_start_utc || row.window_start_utc;
    var end = row._window_end_utc || row.window_end_utc;
    var windowSec = row._window_sec !== undefined
      ? row._window_sec : row.window_sec;
    if (start || end) {
      lines.push('Capture window: ' + fmtInstantUTC(start) +
        ' → ' + fmtInstantUTC(end) +
        (windowSec !== null && windowSec !== undefined
          ? ' (' + windowSec + 's)' : ''));
    }
    var corr = row._correlation_id || row.correlation_id;
    if (corr) {
      lines.push('Correlation ID: ' + corr +
        ((row._correlation_legacy || row.correlation_legacy)
          ? ' (legacy fallback)' : ''));
    }
    return lines.join('\n');
  }
  function timeColumn() {
    return {
      id: 'time',
      label: function () { return timeHeaderLabel(); },
      cls: 'iol-col-time iol-col-compact', width: '24rem',
      sortType: 'date',
      value: function (r) {
        return fmtInstant(r._time_utc || r.time_utc || r.time);
      },
      sub: function (r) {
        var kind = r._time_kind || r.time_kind;
        if (kind === 'event') return 'event time';
        var w = r._window_sec !== undefined
          ? r._window_sec : r.window_sec;
        return 'capture window' +
          (w !== null && w !== undefined ? ' · ' + w + 's' : '');
      },
      copy: function (r) {
        return normalizeInstantUTC(r._time_utc || r.time_utc ||
          r.time) || '';
      },
      title: function (r) { return timeTooltip(r); },
      sortValue: function (r) {
        return instantSortKey(r._time_utc || r.time_utc || r.time);
      }
    };
  }
  function correlationColumn() {
    return {
      id: 'correlation_id', label: 'Correlation',
      cls: 'iol-col-correlation iol-col-compact', width: '15rem',
      value: function (r) {
        return compactCorrelation(
          r._correlation_id || r.correlation_id,
          r._correlation_legacy || r.correlation_legacy);
      },
      sub: function (r) {
        return (r._correlation_legacy || r.correlation_legacy)
          ? 'legacy fallback' : '';
      },
      copy: function (r) {
        return r._correlation_id || r.correlation_id || '';
      },
      title: function (r) {
        var id = r._correlation_id || r.correlation_id || '';
        return 'Correlation ID: ' + id +
          ((r._correlation_legacy || r.correlation_legacy)
            ? '\nLegacy fallback derived from segment/time; ' +
              'not stored with the record.' : '') +
          '\nClick to copy.' +
          '\nCtrl/Cmd+Click to focus all views on this capture.' +
          '\nKeyboard: Ctrl/Cmd+Enter pivots; ' +
                  'Shift+Ctrl/Cmd+Enter adds.';
      },
      sortValue: function (r) {
        return r._correlation_id || r.correlation_id || null;
      }
    };
  }
  /* Machine-readable export schema: the displayed Time column
   * expands to stored-UTC fields; Correlation stays whole. */
  function exportColumns(columns) {
    var out = [];
    (columns || []).forEach(function (c) {
      if (c.id === 'time') {
        ['time_utc', 'time_kind', 'window_start_utc',
         'window_end_utc', 'window_sec'].forEach(function (id) {
          out.push({ id: id, label: id });
        });
      } else {
        out.push({ id: c.id,
          label: (typeof c.label === 'function' ||
            c.id === 'correlation_id' ||
            c.id === 'event_sequence')
            ? c.id : c.label, column: c });
      }
    });
    return out;
  }
  function exportValue(row, exp) {
    switch (exp.id) {
      case 'time_utc':
        return normalizeInstantUTC(row._time_utc ||
          row.time_utc || row.time) || '';
      case 'time_kind':
        return row._time_kind || row.time_kind || '';
      case 'window_start_utc':
        return row._window_start_utc || row.window_start_utc || '';
      case 'window_end_utc':
        return row._window_end_utc || row.window_end_utc || '';
      case 'window_sec': {
        var w = row._window_sec !== undefined
          ? row._window_sec : row.window_sec;
        return w === null || w === undefined ? '' : w;
      }
      case 'capture_time_utc':
        return row._capture_time_utc || row.capture_time_utc ||
          row.capture_time || '';
      case 'correlation_id':
        return row._correlation_id || row.correlation_id || '';
      case 'correlation_legacy':
        return (row._correlation_legacy ||
          row.correlation_legacy) ? 'true' : 'false';
      case 'event_sequence':
        return row._event_sequence !== undefined &&
          row._event_sequence !== null
          ? row._event_sequence
          : (row.event_sequence === null ||
             row.event_sequence === undefined
             ? '' : row.event_sequence);
      default:
        if (exp.column) {
          return exp.column.copy
            ? exp.column.copy(row) : exp.column.value(row);
        }
        return row[exp.id] === null || row[exp.id] === undefined
          ? '' : row[exp.id];
    }
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  var REDACTED = '[REDACTED]';
  var CAPTURE_REDACTED_TITLE =
    'To see file names, enable Capture filenames in Settings.';
  var RETAIN_REDACTED_TITLE =
    'To see file names in extended history, enable Retain ' +
    'filenames in Settings. Existing aggregate rows cannot ' +
    'recover filenames.';
  function isRedacted(v) { return v === REDACTED; }
  function redactedTitle(v, fallback) {
    return isRedacted(v) ? CAPTURE_REDACTED_TITLE : (fallback || v || '');
  }
  function fileRowKey(r, dir) {
    return [r.rel || '', r.share || '', arr(r.disks).join(','),
      dir || r.direction || '', arr(r.sources).join(','),
      r.aggregate ? 'aggregate' : 'full',
      r.mover ? 'mover' : ''].join('|');
  }
  function fmtBytes(v) {
    v = +v || 0;
    if (v <= 0) return '0 B';
    if (v < 1024) return Math.round(v) + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (v / (1024 * 1024)).toFixed(2).replace(/0$/, '')
      .replace(/\.$/, '') + ' MB';
  }
  /* Human-facing retained-history numbers: at most two decimal
     places, trailing zeros trimmed (0.08333... -> 0.08, 5.20 -> 5.2).
     Exact values remain in copy/export paths. */
  function fmtNumMax2(v) {
    return (+v || 0).toFixed(2).replace(/\.?0+$/, '');
  }
  /* Depth duration: hours below a day rather than a fraction of
     a day (2 hours, not 0.08333333333333333 days). */
  function fmtDepthDuration(hours) {
    var h = +hours || 24;
    if (h < 24) return fmtNumMax2(h) + (h === 1 ? ' hour' : ' hours');
    var d = h / 24;
    return fmtNumMax2(d) + (d === 1 ? ' day' : ' days');
  }
  /* Observed-usage duration for the retention estimate:
     seconds/minutes/hours early on, days once it is meaningful.
     Estimated days are suppressed until 24h observed (daemon
     min_days/max_days agree); labels show observed time instead. */
  function fmtObservedDuration(observedDays) {
    var sec = Math.max(0, (+observedDays || 0) * 86400);
    // Truncate, never round up: 23.99h must not read "24 hours"
    // while the estimate is still below the 24-hour gate.
    function num(v) {
      return (Math.floor(v * 10) / 10).toFixed(1).replace(/\.0$/, '');
    }
    if (sec < 60) {
      var s = Math.floor(sec);
      return s + (s === 1 ? ' second' : ' seconds');
    }
    if (sec < 3600) {
      var m = num(sec / 60);
      return m + (m === '1' ? ' minute' : ' minutes');
    }
    if (sec < 86400) {
      var h = num(sec / 3600);
      return h + (h === '1' ? ' hour' : ' hours');
    }
    var d = num(sec / 86400);
    return d + (d === '1' ? ' day' : ' days');
  }
  function fmtSpan(sec) {
    sec = Math.max(0, Math.round(+sec || 0));
    if (sec < 60) return sec + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
    return Math.floor(sec / 3600) + 'h ' +
      Math.floor((sec % 3600) / 60) + 'm';
  }

  /* ---------- read/write colors (config: color_preset/read/write) ---------- */
  var PRESETS = {
    classic:    { label: 'Classic (green / amber)',   read: '#4caf7d', write: '#e8a33d' },
    colorblind: { label: 'Colorblind-safe (blue / orange)', read: '#56b4e9', write: '#e69f00' },
    unraid:     { label: 'Unraid (teal / orange)',    read: '#1abc9c', write: '#f15a29' },
    purpleteal: { label: 'Purple / teal',             read: '#2dd4bf', write: '#a78bfa' },
    mono:       { label: 'Monochrome (light / gray)', read: '#e8e8e8', write: '#8a8a8a' },
    christmas:  { label: 'Christmas (green / red)', read: '#159947', write: '#d62828' },
    'christmas-reversed': { label: 'Christmas reversed (red / green)', read: '#d62828', write: '#159947' },
    uw:         { label: 'University of Washington (purple / gold)', read: '#4b2e83', write: '#b7a57a' },
    'uw-reversed': { label: 'University of Washington reversed (gold / purple)', read: '#b7a57a', write: '#4b2e83' },
    'seahawks-action-navy': { label: 'Seattle Seahawks (Action Green / College Navy)', read: '#69be28', write: '#002244' },
    'seahawks-navy-action': { label: 'Seattle Seahawks (College Navy / Action Green)', read: '#002244', write: '#69be28' },
    'seahawks-action-gray': { label: 'Seattle Seahawks (Action Green / Wolf Gray)', read: '#69be28', write: '#a5acaf' },
    'seahawks-gray-action': { label: 'Seattle Seahawks (Wolf Gray / Action Green)', read: '#a5acaf', write: '#69be28' },
    'seahawks-navy-gray': { label: 'Seattle Seahawks (College Navy / Wolf Gray)', read: '#002244', write: '#a5acaf' },
    'seahawks-gray-navy': { label: 'Seattle Seahawks (Wolf Gray / College Navy)', read: '#a5acaf', write: '#002244' },
    'wwu-light-blue': { label: 'Western Washington University (Viking Light Blue / Viking Blue)', read: '#5387bd', write: '#00285e' },
    'wwu-blue-light': { label: 'Western Washington University (Viking Blue / Viking Light Blue)', read: '#00285e', write: '#5387bd' },
    'wwu-gray-blue': { label: 'Western Washington University (Viking Gray / Viking Blue)', read: '#c2c4c6', write: '#00285e' },
    'wwu-blue-gray': { label: 'Western Washington University (Viking Blue / Viking Gray)', read: '#00285e', write: '#c2c4c6' },
    'wwu-white-blue': { label: 'Western Washington University (White / Viking Blue)', read: '#ffffff', write: '#00285e' },
    'wwu-blue-white': { label: 'Western Washington University (Viking Blue / White)', read: '#00285e', write: '#ffffff' },
    'wwu-light-gray': { label: 'Western Washington University (Viking Light Blue / Viking Gray)', read: '#5387bd', write: '#c2c4c6' },
    'wwu-gray-light': { label: 'Western Washington University (Viking Gray / Viking Light Blue)', read: '#c2c4c6', write: '#5387bd' },
    evergreen:  { label: 'Evergreen State College (green / white)', read: '#006838', write: '#ffffff' },
    'evergreen-reversed': { label: 'Evergreen State College reversed (white / green)', read: '#ffffff', write: '#006838' },
    custom:     { label: 'Custom',                    read: null,      write: null }
  };
  var colors = { read: PRESETS.classic.read, write: PRESETS.classic.write,
                 graphRead: PRESETS.classic.read,
                 graphWrite: PRESETS.classic.write,
                 preset: 'classic' };
  function validHex(v) {
    return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)
      ? v.toLowerCase() : null;
  }
  /* Contrast-derived variants: preset colors are exact brand /
     user choices, but some are nearly invisible in one theme
     (College Navy on a dark page, White or Monochrome on a light
     page). Keep exact colors in Settings fields and saved config.
     Derive text at 4.5:1 and graph fills/lines/legend swatches
     at 3.5:1 by walking HSL lightness away from the actual page
     background, preserving hue and saturation. Extended History
     Snapshots bars deliberately stay greytones. */
  function parseColor(v) {
    var m = /^#([0-9a-f]{6})$/i.exec(v || '');
    if (m) { var n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
    m = /^hsl\((\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)%[ ,]+(\d+(?:\.\d+)?)%\)$/i.exec(v || '');
    if (m) return hslToRgb(+m[1], +m[2] / 100, +m[3] / 100);
    m = /^rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/i.exec(v || '');
    if (m) return [+m[1], +m[2], +m[3]];
    return null;
  }
  function hslToRgb(h, sat, l) {
    h = ((h % 360) + 360) % 360 / 360;
    var q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    var p = 2 * l - q;
    function f(t) {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    return sat === 0 ? [l * 255, l * 255, l * 255]
      : [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
  }
  function rgbToHsl(rgb) {
    var r = rgb[0] / 255, g = rgb[1] / 255, b = rgb[2] / 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    var l = (mx + mn) / 2, hue = 0;
    var sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1) || 1);
    if (d) {
      if (mx === r) hue = 60 * (((g - b) / d) % 6);
      else if (mx === g) hue = 60 * ((b - r) / d + 2);
      else hue = 60 * ((r - g) / d + 4);
    }
    return [(hue + 360) % 360, sat, l];
  }
  function luminance(rgb) {
    function f(v) { v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  }
  function contrast(a, b) {
    var x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  function pageBackground(root) {
    var node = root;
    while (node && node !== document.documentElement) {
      var bg = window.getComputedStyle(node).backgroundColor;
      var rgb = parseColor(bg);
      var alpha = /rgba\([^)]*,\s*([0-9.]+)\)/.exec(bg || '');
      if (rgb && (!alpha || +alpha[1] > 0.05)) return rgb;
      node = node.parentElement;
    }
    return window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: light)').matches
      ? [255, 255, 255] : [28, 30, 33];
  }
  function contrastColor(color, root, target) {
    var rgb = parseColor(color);
    if (!rgb) return color;
    var bg = pageBackground(root || document.body);
    if (contrast(rgb, bg) >= target) return color;
    var hsl = rgbToHsl(rgb);
    var darken = luminance(bg) > 0.35;
    for (var i = 1; i <= 80; i++) {
      var l = darken ? hsl[2] - i * 0.0125 : hsl[2] + i * 0.0125;
      if (l < 0 || l > 1) break;
      var cand = hslToRgb(hsl[0], hsl[1], l);
      if (contrast(cand, bg) >= target) {
        return 'hsl(' + Math.round(hsl[0]) + ' ' +
          Math.round(hsl[1] * 100) + '% ' + Math.round(l * 100) + '%)';
      }
    }
    return darken ? '#111' : '#fff';
  }
  function textColor(color, root) {
    return contrastColor(color, root, 4.5);
  }
  function graphColor(color, root) {
    return contrastColor(color, root, 3.5);
  }
  function applyColors(root, read, write) {
    var r = validHex(read), w = validHex(write);
    if (r) colors.read = r;
    if (w) colors.write = w;
    colors.graphRead = graphColor(colors.read, root);
    colors.graphWrite = graphColor(colors.write, root);
    root.style.setProperty('--iol-read', colors.read);
    root.style.setProperty('--iol-write', colors.write);
    root.style.setProperty('--iol-read-graph', colors.graphRead);
    root.style.setProperty('--iol-write-graph', colors.graphWrite);
    root.style.setProperty('--iol-read-text', textColor(colors.read, root));
    root.style.setProperty('--iol-write-text', textColor(colors.write, root));
    /* LED label shadow must match the theme background: a
       dark halo that crisps white text on Black/Gray makes
       dark text look fuzzy on White/Azure (manilx/Jer). */
    var lightPage = luminance(pageBackground(root)) > 0.35;
    root.style.setProperty('--iol-led-shadow',
      lightPage
        ? '0 1px 2px rgba(255,255,255,.9), 0 0 2px rgba(255,255,255,.7)'
        : '0 1px 3px rgba(0,0,0,.85), 0 0 2px rgba(0,0,0,.6)');
    /* Rate markers sit on the fill, not the page: give them
       a theme-matched chip so contrast holds on light themes
       where pale fills wash out the small text (Jer). */
    root.style.setProperty('--iol-led-chip',
      lightPage ? 'rgba(255,255,255,.72)' : 'rgba(0,0,0,.45)');
  }
  // Fetch config, apply colors to this root, hand cfg to callback.
  // Fail-soft: preview/no endpoint keeps Classic defaults.
  function loadConfig(root, cb) {
    fetch(CONFIG_URL, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (cfg) {
        cfg = cfg || {};
        displayTimeZone = validDisplayTimeZone(
          cfg.display_time_zone);
        if (cfg.capture_filenames === 'no') {
          scrubFrozenForCaptureOff();
        }
        var preset = (PRESETS[cfg.color_preset]
          || /^saved:[A-Za-z0-9_-]+$/.test(cfg.color_preset || ''))
          ? cfg.color_preset : 'classic';
        var builtin = PRESETS[preset] || PRESETS.classic;
        var read = validHex(cfg.color_read) ||
          (builtin.read || PRESETS.classic.read);
        var write = validHex(cfg.color_write) ||
          (builtin.write || PRESETS.classic.write);
        colors.preset = preset;
        applyColors(root, read, write);
        if (cb) cb(cfg, preset, read, write);
      })
      .catch(function () {
        applyColors(root, colors.read, colors.write);
        if (cb) cb(null, 'classic', colors.read, colors.write);
      });
  }
  // POST to config.php with the dual CSRF fields; resolves
  // {status, res, text} (res = parsed JSON or null), rejects
  // only on network failure.
  function postConfig(fields, signal) {
    var body = new URLSearchParams();
    Object.keys(fields).forEach(function (k) { body.set(k, fields[k]); });
    if (CFG.csrf) {
      // csrf_token is for Unraid's local_prepend.php, which validates
      // it on every POST and then unsets it; iolens_csrf is the copy
      // config.php itself validates. Both are required.
      body.set('csrf_token', CFG.csrf);
      body.set('iolens_csrf', CFG.csrf);
    }
    var opts = { method: 'POST', body: body };
    /* Optional AbortSignal (word-wheel suggestions): a newer
       keystroke aborts the in-flight suggest instead of letting
       it land after the term has moved on. */
    if (signal) opts.signal = signal;
    return fetch(CONFIG_URL, opts)
      .then(function (r) {
        return r.text().then(function (text) {
          var res = null;
          try { res = JSON.parse(text); } catch (e) { /* not JSON */ }
          return { status: r.status, res: res, text: text };
        });
      });
  }
  // done(ok, errText). errText carries the server's reason so a failed
  // save is diagnosable from the toast, not a bare "Save failed".
  function saveConfig(root, fields, done) {
    postConfig(fields)
      .then(function (out) {
        if (out.res && out.res.ok) { done(true); return; }
        if (out.res && out.res.error) {
          done(false, out.res.error + ' (HTTP ' + out.status + ')');
        } else if (!out.text) {
          // local_prepend.php exits with an empty body when it
          // rejects a POST (missing/wrong csrf_token, stale session).
          done(false, 'empty response — Unraid rejected the request ' +
            '(stale session? reload the page)');
        } else {
          done(false, 'unexpected response (HTTP ' + out.status + ')');
        }
      })
      .catch(function () { done(false, 'network error'); });
  }

  /* share/.../filename display; full path stays in title + copy value. */
  function shortPath(path) {
    var parts = String(path || '').split('/').filter(function (x) {
      return x !== '';
    });
    if (parts.length <= 2) return parts.join('/');
    return parts[0] + '/.../' + parts[parts.length - 1];
  }

  /* ---------- copy helpers ---------- */
  var toastTimer = null;
  function toast(root, msg, ms) {
    var t = root.querySelector('.iol-toast');
    if (!t) { t = el('div', 'iol-toast');
      t.setAttribute('role', 'status');
      t.setAttribute('aria-live', 'polite');
      root.appendChild(t); }
    t.textContent = msg;
    t.classList.add('iol-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('iol-show'); },
      ms || 1400);
  }
  function copyText(root, text) {
    function done() { toast(root, 'Copied'); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) {}
      if (ok) done(); else toast(root, 'Copy failed');
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  }
  // Event delegation: cell click copies the cell, row button copies the
  // record as TSV, table-corner button copies the whole table as TSV
  // with a provenance/timestamp header.
  /* Element filters: Ctrl/Cmd+Click a data cell pivots all
     views to that element (replacing other element filters);
     Shift+Ctrl/Cmd+Click adds it as another dimension
     (replacing only the same dimension). Plain click copies.
     Keyboard: Ctrl/Cmd+Enter pivots, Shift+Ctrl/Cmd+Enter adds. */
  var FILTER_FIELD_BY_COLUMN = {
    correlation_id: 'correlation_id', time: 'time',
    last_seen: 'time', disks: 'disk', disk: 'disk',
    device: 'disk', share: 'share', source: 'source',
    sources: 'source', file: 'file', rel: 'file', path: 'file',
    file_old: 'file', file_new: 'file', process: 'process',
    comm: 'process', pid: 'pid', client: 'client',
    user: 'user', access: 'access', type: 'type',
    detail: 'detail', direction: 'direction', dir: 'dir',
    deleted: 'deleted', event_sequence: 'event_sequence',
    count: 'count', events: 'events', reads: 'reads',
    writes: 'writes', files: 'files', read_mbs: 'read_mbs',
    write_mbs: 'write_mbs', block_read: 'block_read_mbs',
    block_write: 'block_write_mbs',
    block_read_mbs: 'block_read_mbs',
    block_write_mbs: 'block_write_mbs',
    read_iops: 'read_iops', write_iops: 'write_iops',
    util_pct: 'util_pct', opens: 'opens',
    distinct_refused: 'distinct_refused'
  };
  var FILTER_LABELS = {
    correlation_id: 'Correlation', time: 'Time', disk: 'Disk',
    share: 'Share', source: 'Source', file: 'File',
    process: 'Process', pid: 'PID', client: 'Client',
    user: 'User', access: 'Access', type: 'Type',
    detail: 'Detail', direction: 'Direction', dir: 'Directory',
    deleted: 'Deleted', event_sequence: 'Event seq',
    count: 'Count', events: 'Events', reads: 'Reads',
    writes: 'Writes', files: 'Files'
  };
  function filterValueClean(value) {
    var v = String(value === null || value === undefined
      ? '' : value).trim()
      .replace(/^📁\s*/, '').replace(/^#/, '');
    if (!v || v === '—' || v === '[REDACTED]') return '';
    return v;
  }
  var NUMERIC_BUCKET_FIELDS = {
    read_mbs: 1, write_mbs: 1, block_read_mbs: 1,
    block_write_mbs: 1, read_iops: 1, write_iops: 1,
    util_pct: 1, count: 1, events: 1, reads: 1,
    writes: 1, files: 1, opens: 1, distinct_refused: 1
  };
  /* Numeric pivot by displayed precision (Jer): exact
     0.054804... is useless as a filter. Displayed 0.05
     buckets to 0.045–<0.055; copy keeps the exact value.
     Integer displays of integer values stay exact. */
  function numericBucket(field, exactValue, displayed) {
    if (!NUMERIC_BUCKET_FIELDS[field]) return null;
    var exact = Number(exactValue);
    if (!isFinite(exact)) return null;
    var text = String(displayed || '').trim()
      .replace(/,/g, '').replace(/%$/, '');
    if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
    var shown = Number(text);
    if (!isFinite(shown)) return null;
    var decimals = text.indexOf('.') >= 0
      ? text.split('.')[1].length : 0;
    if (!decimals && Number.isInteger(exact) &&
        shown === exact) return null;
    var step = Math.pow(10, -decimals);
    var min = shown - step / 2;
    var max = shown + step / 2;
    function fmt(n) {
      return String(Number(n.toPrecision(12)));
    }
    return { min: min, max: max, label: text,
      rangeLabel: fmt(min) + '–<' + fmt(max) };
  }
  function filterValueText(v) {
    if (v && typeof v === 'object') {
      if (v.path_prefix) {
        return v.label || (v.path_prefix + '/\u2026');
      }
      return v.label || ((v.min !== null && v.min !== undefined
          ? '≥' + v.min : '') +
        (v.max !== null && v.max !== undefined
          ? '<' + v.max : ''));
    }
    return String(v);
  }
  function markFilterCell(td, columnId, value, row) {
    var field = FILTER_FIELD_BY_COLUMN[columnId];
    var v = filterValueClean(value);
    if (!field || !v) {
      td.removeAttribute('data-filter-field');
      return;
    }
    td.setAttribute('data-filter-field', field);
    td.setAttribute('data-filter-value', v);
    td.setAttribute('data-filter-label',
      FILTER_LABELS[field] || columnId);
    var mainEl = td.querySelector
      ? td.querySelector('.iol-cell-main') : null;
    var bucket = numericBucket(field, v,
      mainEl ? mainEl.textContent : td.textContent);
    if (bucket) {
      td.setAttribute('data-filter-min', String(bucket.min));
      td.setAttribute('data-filter-max', String(bucket.max));
      td.setAttribute('data-filter-display', bucket.label);
      td.setAttribute('data-filter-range', bucket.rangeLabel);
    } else {
      td.removeAttribute('data-filter-min');
      td.removeAttribute('data-filter-max');
      td.removeAttribute('data-filter-display');
      td.removeAttribute('data-filter-range');
    }
    if (row) {
      td.setAttribute('data-window-start',
        row._window_start_utc || row.window_start_utc || '');
      td.setAttribute('data-window-end',
        row._window_end_utc || row.window_end_utc || '');
      td.setAttribute('data-capture-time',
        row._capture_time_utc || row.capture_time_utc ||
        row.capture_time || row.time_utc || row.time || '');
      if (row._history_source) {
        td.setAttribute('data-history-source',
          row._history_source);
      }
      /* Time pivots to its exact capture, so the cell must
         carry the row Correlation ID too — without it the
         focus handler had a window but no capture to query
         and silently did nothing (Jer). */
      var corrId = row._correlation_id || row.correlation_id;
      if (corrId && (field === 'time' ||
          field === 'correlation_id')) {
        td.setAttribute('data-correlation-id', corrId);
        td.setAttribute('data-correlation-legacy',
          (row._correlation_legacy || row.correlation_legacy)
            ? 'true' : 'false');
      }
    }
    var hint = '\nCtrl/Cmd+Click: pivot filter to this ' +
      (FILTER_LABELS[field] || field) +
      '. Shift+Ctrl/Cmd+Click: AND a dimension. ' +
      'Alt+Ctrl/Cmd+Click: OR (same dimension values ' +
      'always OR; expression is left-to-right). ' +
      'Plain click copies. On touch, press and hold ' +
      'for Pivot / AND / OR / Copy.';
    if (td.title && td.title.indexOf('pivot filter') < 0) {
      td.title += hint;
    }
  }
  /* Explicit touch range-select mode (iOS/mobile): dragging
     on a graph fights page scroll and native gestures, so
     SELECT RANGE enters a mode where tap-start / tap-end
     (or drag, or drag the handles) sets the range, then
     APPLY / CANCEL / CLEAR decide. touch-action:none applies
     only while selecting; outside the mode graphs keep
     pan-y scroll and existing mouse/keyboard behavior. */
  function makeRangeSelectMode(opts) {
    var toolbar = el('div', 'iol-range-select-bar');
    var selectBtn = el('button', 'iol-pager-btn iol-range-select-btn',
      'SELECT RANGE');
    selectBtn.type = 'button';
    selectBtn.setAttribute('aria-pressed', 'false');
    selectBtn.setAttribute('aria-label',
      'Select a time range on the ' + opts.label + ' graph');
    var status = el('span', 'iol-range-select-status', '');
    status.setAttribute('aria-live', 'polite');
    var applyBtn = el('button', 'iol-pager-btn', 'APPLY');
    applyBtn.type = 'button'; applyBtn.disabled = true;
    var cancelBtn = el('button', 'iol-pager-btn', 'CANCEL');
    cancelBtn.type = 'button';
    var clearBtn = el('button', 'iol-pager-btn', 'CLEAR');
    clearBtn.type = 'button';
    [applyBtn, cancelBtn, clearBtn].forEach(function (b) {
      b.style.display = 'none'; });
    toolbar.appendChild(selectBtn);
    toolbar.appendChild(status);
    toolbar.appendChild(applyBtn);
    toolbar.appendChild(cancelBtn);
    toolbar.appendChild(clearBtn);
    var handles = ['start', 'end'].map(function (which) {
      var h = el('button', 'iol-range-handle iol-range-handle-' +
        which, which === 'start' ? '◂' : '▸');
      h.type = 'button';
      h.style.display = 'none';
      h.setAttribute('aria-label', which === 'start'
        ? 'Range start handle. Arrow keys adjust.'
        : 'Range end handle. Arrow keys adjust.');
      opts.box.appendChild(h);
      return h;
    });
    var state = { active: false, start: null, end: null,
      down: null, handleDrag: null, dragging: false,
      frozenDomain: null };
    /* Freeze the domain for the whole select interaction:
       a poll or a completing selection query must not
       slide the axis (and handles) under the finger. */
    function domain() {
      if (state.active && state.frozenDomain) {
        return state.frozenDomain;
      }
      return opts.domain() || null;
    }
    function valid() {
      return state.start !== null && state.end !== null &&
        Math.abs(state.end - state.start) >= (opts.minSpan || 2);
    }
    function paint() {
      var on = state.active;
      selectBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      selectBtn.textContent = on ? 'SELECTING…' : 'SELECT RANGE';
      [applyBtn, cancelBtn, clearBtn].forEach(function (b) {
        b.style.display = on ? '' : 'none'; });
      applyBtn.disabled = !valid();
      if (opts.surface.classList) {
        opts.surface.classList.toggle('iol-range-selecting', on);
      }
      if (opts.box.classList) {
        opts.box.classList.toggle('iol-range-selecting', on);
      }
      status.textContent = !on ? (state._statusMsg || '') :
        state._statusMsg ? state._statusMsg :
        state.down && Math.abs((state.down.lastX || state.down.x) -
            state.down.x) >= 8
          ? 'Release to filter'
          : state._tapStage === 'end'
            ? 'Tap the range end, or drag a handle'
            : 'Tap the range start, drag to filter, or drag a handle';
      handles.forEach(function (h, i) {
        var t = i === 0 ? state.start : state.end;
        if (!on || t === null || !opts.xPct) {
          h.style.display = 'none'; return;
        }
        var pct = opts.xPct(t);
        if (pct === null || !isFinite(pct)) {
          h.style.display = 'none'; return;
        }
        h.style.display = '';
        h.style.left = Math.max(0, Math.min(100, pct)) + '%';
        h.setAttribute('aria-valuetext',
          new Date(t * 1000).toISOString());
      });
      if (opts.paint) opts.paint(state);
    }
    function setTimes(a, b) {
      state.start = a; state.end = b; paint();
    }
    function enter() {
      var d = opts.domain() || null;
      state.frozenDomain = d
        ? { from: d.from, to: d.to } : null;
      state.active = true;
      state._statusMsg = '';
      if (state.start === null && d) {
        state.start = d.from + (d.to - d.from) * 0.25;
        state.end = d.from + (d.to - d.from) * 0.75;
      }
      paint();
      if (opts.surface.focus) {
        try { opts.surface.focus({ preventScroll: true }); }
        catch (e) { /* focus is best-effort */ }
      }
    }
    function exit(clearPaint) {
      state.active = false;
      state.down = null; state.handleDrag = null;
      state.dragging = false;
      state.frozenDomain = null;
      if (clearPaint) { state.start = null; state.end = null; }
      paint();
      if (opts.onExit) opts.onExit();
    }
    selectBtn.addEventListener('click', function () {
      if (state.active) exit(true); else enter();
    });
    cancelBtn.addEventListener('click', function () {
      exit(true);
      if (opts.cancel) opts.cancel();
    });
    clearBtn.addEventListener('click', function () {
      exit(true);
      if (opts.clear) opts.clear();
    });
    function applySelection() {
      if (!valid()) return false;
      var from = Math.floor(Math.min(state.start, state.end));
      var to = Math.ceil(Math.max(state.start, state.end));
      exit(false);
      state._statusMsg = 'Range applied';
      paint();
      opts.apply(from, to);
      return true;
    }
    applyBtn.addEventListener('click', applySelection);
    function timeAt(ev) {
      var t = opts.timeAt(ev.clientX);
      var d = domain();
      if (t === null || t === undefined || !isFinite(t)) return null;
      if (d) t = Math.max(d.from, Math.min(d.to, t));
      return t;
    }
    function eventClientX(ev) {
      if (!ev) return null;
      var x = ev.clientX;
      if ((x === undefined || x === null || !isFinite(x)) &&
          ev.changedTouches && ev.changedTouches.length) {
        x = ev.changedTouches[0].clientX;
      }
      if (x === undefined || x === null || !isFinite(x)) {
        return null;
      }
      /* iOS sometimes reports pointerup at clientX 0 after a
         drag far from the left edge; that is a lost point,
         not a jump to the domain start. */
      var last = state.down ? state.down.lastX
        : (state.handleDrag ? state.handleDrag.lastX : null);
      if (x === 0 && last !== null && last !== undefined &&
          Math.abs(last) > 40) return null;
      return x;
    }
    function updateDownPoint(ev) {
      if (!state.down) return;
      var x = eventClientX(ev);
      if (x === null) return;
      var t = timeAt({ clientX: x });
      if (t !== null) {
        state.down.lastX = x;
        state.down.lastT = t;
      }
    }
    function stopEv(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) {
        ev.stopImmediatePropagation();
      }
    }
    function finishDown(cancelled, ev) {
      if (!state.down) return;
      updateDownPoint(ev);
      var down = state.down;
      state.down = null;
      state.dragging = false;
      /* Any release finalizes a real drag: pointerup,
         touchend, pointercancel, lost capture, or a release
         outside the surface (window fallback below), all at
         the last known point. A drag is release-to-filter;
         only taps and handle adjustments stay staged for
         APPLY, preserving tap-start/tap-end exactness. */
      var t = down.lastT !== undefined ? down.lastT : down.t;
      if (Math.abs((down.lastX || down.x) - down.x) >= 8) {
        state.start = down.t; state.end = t;
        state._tapStage = 'start';
        if (!applySelection()) {
          state._statusMsg = 'Range too small — drag wider';
          paint();
        }
      } else if (!cancelled) {
        if (state._tapStage === 'end') {
          state._statusMsg = valid() || Math.abs(t - state.start) >= (opts.minSpan || 2)
            ? 'Tap range set — tap APPLY to filter' : '';
          setTimes(state.start, t);
          state._tapStage = 'start';
        } else {
          state._statusMsg = '';
          setTimes(t, state.end);
          state._tapStage = 'end';
        }
      } else {
        paint();
      }
    }
    opts.surface.addEventListener('pointerdown', function (ev) {
      if (!state.active) return;
      stopEv(ev);
      var t = timeAt(ev);
      if (t === null) return;
      state._statusMsg = '';
      state.down = { x: ev.clientX, t: t, id: ev.pointerId,
        lastX: ev.clientX, lastT: t };
      state.dragging = true;
      try { opts.surface.setPointerCapture(ev.pointerId); }
      catch (e) { /* best-effort */ }
    }, true);
    opts.surface.addEventListener('pointermove', function (ev) {
      if (!state.active || !state.down ||
          ev.pointerId !== state.down.id) return;
      stopEv(ev);
      var t = timeAt(ev);
      if (t !== null) {
        state.down.lastX = ev.clientX;
        state.down.lastT = t;
      }
      if (Math.abs(ev.clientX - state.down.x) < 8) return;
      if (t !== null) setTimes(state.down.t, t); else paint();
    }, true);
    opts.surface.addEventListener('pointerup', function (ev) {
      if (!state.active || !state.down ||
          ev.pointerId !== state.down.id) return;
      stopEv(ev);
      try {
        opts.surface.releasePointerCapture(ev.pointerId);
      } catch (e) { /* already released */ }
      finishDown(false, ev);
    }, true);
    opts.surface.addEventListener('pointercancel', function (ev) {
      if (!state.active || !state.down ||
          ev.pointerId !== state.down.id) return;
      stopEv(ev);
      finishDown(true, ev);
    }, true);
    opts.surface.addEventListener('lostpointercapture',
      function (ev) {
        if (state.active && state.down &&
            ev.pointerId === state.down.id) finishDown(true, ev);
      }, true);
    /* Release outside the surface: pointer capture is
       unreliable on iOS, and handles/toolbar can become the
       target. Window fallbacks finalize idempotently with
       the last tracked point. */
    ['pointerup', 'pointercancel', 'touchend', 'touchcancel']
      .forEach(function (type) {
        window.addEventListener(type, function (ev) {
          if (!state.active) return;
          var cancelled = type.indexOf('cancel') >= 0;
          if (state.down &&
              (ev.pointerId === undefined ||
               ev.pointerId === state.down.id)) {
            finishDown(cancelled, ev);
          } else if (state.handleDrag &&
              (ev.pointerId === undefined ||
               ev.pointerId === state.handleDrag.id)) {
            finishHandle(ev);
          }
        }, true);
      });
    window.addEventListener('pointermove', function (ev) {
      if (!state.active || !state.down ||
          ev.pointerId !== state.down.id) return;
      updateDownPoint(ev);
      if (Math.abs(state.down.lastX - state.down.x) >= 8) {
        setTimes(state.down.t, state.down.lastT);
      }
    }, true);
    /* iOS Safari: touch-action alone does not reliably stop
       scroll/gesture takeover, so block touch scrolling
       with non-passive listeners while selecting. */
    [opts.surface, opts.box].forEach(function (node) {
      if (!node || !node.addEventListener) return;
      ['touchstart', 'touchmove', 'gesturestart'].forEach(
        function (type) {
          node.addEventListener(type, function (ev) {
            if (state.active) stopEv(ev);
          }, { passive: false, capture: true });
        });
    });
    ['mousedown', 'mousemove', 'mouseup', 'click'].forEach(
      function (type) {
        opts.surface.addEventListener(type, function (ev) {
          if (state.active) stopEv(ev);
        }, true);
      });
    opts.surface.addEventListener('keydown', function (ev) {
      if (!state.active) return;
      if (ev.key === 'Escape') {
        ev.preventDefault(); ev.stopPropagation();
        exit(true);
        if (opts.cancel) opts.cancel();
      } else if (ev.key === 'Enter' && valid()) {
        ev.preventDefault(); ev.stopPropagation();
        applyBtn.click();
      }
    }, true);
    function finishHandle(ev) {
      var drag = state.handleDrag;
      if (!drag) return;
      var x = eventClientX(ev);
      if (x !== null) {
        var t = timeAt({ clientX: x });
        if (t !== null) {
          if (drag.which === 0) state.start = t;
          else state.end = t;
        }
      }
      state.handleDrag = null;
      state.dragging = false;
      /* Handles refine a staged tap range; they do not
         auto-apply, so both ends can be adjusted. */
      state._statusMsg = valid()
        ? 'Handle set — tap APPLY to filter'
        : 'Range too small — drag wider';
      paint();
    }
    handles.forEach(function (h, i) {
      h.addEventListener('pointerdown', function (ev) {
        if (!state.active) return;
        stopEv(ev);
        state.handleDrag = { which: i, id: ev.pointerId,
          lastX: ev.clientX };
        state.dragging = true;
        try { h.setPointerCapture(ev.pointerId); }
        catch (e) { /* best-effort */ }
      });
      h.addEventListener('pointermove', function (ev) {
        if (!state.handleDrag ||
            ev.pointerId !== state.handleDrag.id) return;
        stopEv(ev);
        var x = eventClientX(ev);
        if (x === null) return;
        state.handleDrag.lastX = x;
        var t = timeAt({ clientX: x });
        if (t === null) return;
        state._statusMsg = '';
        if (i === 0) setTimes(t, state.end);
        else setTimes(state.start, t);
      });
      ['pointerup', 'pointercancel', 'lostpointercapture']
        .forEach(function (type) {
          h.addEventListener(type, function (ev) {
            if (!state.handleDrag ||
                ev.pointerId !== state.handleDrag.id) return;
            stopEv(ev);
            finishHandle(ev);
          });
        });
      ['touchstart', 'touchmove', 'gesturestart'].forEach(
        function (type) {
          h.addEventListener(type, function (ev) {
            if (state.active) stopEv(ev);
          }, { passive: false, capture: true });
        });
      h.addEventListener('keydown', function (ev) {
        if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') {
          return;
        }
        var d = domain();
        if (!d) return;
        ev.preventDefault();
        var step = (d.to - d.from) / (ev.shiftKey ? 20 : 100);
        var delta = ev.key === 'ArrowLeft' ? -step : step;
        if (i === 0) setTimes(state.start + delta, state.end);
        else setTimes(state.start, state.end + delta);
      });
    });
    paint();
    return { toolbar: toolbar, state: state, paint: paint,
      enter: enter, exit: exit, setTimes: setTimes };
  }
  function wireCopy(root, getSnapshot, onCorrelationFocus,
                    onElementFilter) {
    function cellFacts(cell, add, or) {
      var sectionEl = cell.closest
        ? cell.closest('[data-iol-section]') : null;
      return {
        field: cell.getAttribute('data-filter-field') ||
          'correlation_id',
        value: cell.getAttribute('data-filter-value') || '',
        label: cell.getAttribute('data-filter-label') || '',
        correlationId:
          cell.getAttribute('data-correlation-id') || '',
        windowStart: cell.getAttribute('data-window-start'),
        windowEnd: cell.getAttribute('data-window-end'),
        captureTime: cell.getAttribute('data-capture-time'),
        legacy:
          cell.getAttribute('data-correlation-legacy') ===
            'true',
        source: cell.getAttribute('data-history-source') || '',
        bucket: cell.getAttribute('data-filter-min') !== null
          ? { min: Number(cell.getAttribute('data-filter-min')),
              max: Number(cell.getAttribute('data-filter-max')),
              label: cell.getAttribute('data-filter-display') || '',
              rangeLabel:
                cell.getAttribute('data-filter-range') || '' }
          : null,
        add: !!add,
        or: !!or,
        pathPrefix: false,
        anchorSectionId: sectionEl
          ? sectionEl.getAttribute('data-iol-section') : ''
      };
    }
    function dispatchCell(cell, add, or) {
      dispatchCellFacts(cellFacts(cell, add, or));
    }
    function dispatchCellFacts(facts) {
      if ((facts.field === 'correlation_id' ||
           facts.field === 'time') && onCorrelationFocus) {
        onCorrelationFocus(facts);
      } else if (onElementFilter) {
        onElementFilter(facts);
      }
    }
    function filterCellFrom(target) {
      if (!target || !target.closest) return null;
      return target.closest('[data-filter-field]') ||
        target.closest('[data-correlation-id]');
    }
    /* Capability-first touch detection (Jer asked about UA):
       primary pointer coarse, or no-hover with touch points,
       decides. UA/platform is never the sole gate; it only
       adds the iOS/iPadOS callout workaround when media
       queries misreport (iPadOS desktop UA + touch points),
       and even then requires real touch capability. A
       touchscreen desktop (fine pointer, hover, touch
       points) keeps desktop selection/modifiers. An actual
       touch/pen pointerdown also proves capability. */
    var sawTouchPointer = false;
    function mediaMatches(query) {
      return !!(window.matchMedia &&
        window.matchMedia(query).matches);
    }
    function touchPivotControls() {
      if (sawTouchPointer) return true;
      if (mediaMatches('(pointer: coarse)')) return true;
      var nav = window.navigator || {};
      var touchPoints = nav.maxTouchPoints || 0;
      if (touchPoints > 0 &&
          mediaMatches('(hover: none)')) return true;
      var ua = nav.userAgent || '';
      var platform = nav.platform || '';
      var iosLike = /iPhone|iPad|iPod/.test(ua) ||
        (platform === 'MacIntel' && touchPoints > 1);
      return iosLike && touchPoints > 0;
    }
    function syncTouchPivotClass() {
      var on = touchPivotControls();
      if (root.classList) {
        root.classList.toggle('iol-touch-pivot', on);
      }
      return on;
    }

    /* Touch/focus cell action menu: desktop modifiers are
       undiscoverable on a phone, and iOS Safari wins a plain
       long-press with native selection/callout. So the
       visible ⋯ chip on each pivotable cell is primary;
       a shorter press-and-hold is fallback, with selection
       and context menu suppressed only on those cells (CSS
       touch-callout/user-select plus selectstart below).
       Plain tap elsewhere still copies via the cell, Copy
       remains in the menu, scrolling cancels press-and-hold,
       and ordinary page text stays selectable. */
    syncTouchPivotClass();
    var cellMenu = el('div', 'iol-cell-menu');
    cellMenu.setAttribute('role', 'menu');
    cellMenu.style.display = 'none';
    root.appendChild(cellMenu);
    var cellMenuBtn = el('button', 'iol-cell-menu-btn', '⋯');
    cellMenuBtn.type = 'button';
    cellMenuBtn.setAttribute('aria-haspopup', 'menu');
    cellMenuBtn.setAttribute('aria-expanded', 'false');
    cellMenuBtn.setAttribute('aria-label',
      'Cell actions: pivot, AND, OR, or copy');
    cellMenuBtn.title = 'Cell actions';
    cellMenuBtn.style.display = 'none';
    root.appendChild(cellMenuBtn);
    var menuCell = null;
    var menuOpenedAt = 0;
    var focusCell = null;
    var suppressClickUntil = 0;
    /* Focus ⋯ chip is a keyboard affordance only. On touch,
       tapping a tabindex cell focused it and the chip popped
       up instead of (or over) the long-press Pivot menu —
       the remnant Jer saw on some cells. Track modality:
       chip shows only after keyboard input. */
    var lastInputModality = 'keyboard';
    var titleStash = null;
    function stashTitle(cell) {
      restoreTitle();
      if (!cell || !cell.title) return;
      titleStash = { cell: cell, title: cell.title };
      cell.removeAttribute('title');
    }
    function restoreTitle() {
      if (titleStash && titleStash.cell.isConnected &&
          !titleStash.cell.title) {
        titleStash.cell.title = titleStash.title;
      }
      titleStash = null;
    }
    function closeCellMenu(returnFocus) {
      if (cellMenu.style.display === 'none') return;
      cellMenu.style.display = 'none';
      if (document.body && document.body.classList) {
        document.body.classList.remove('iol-cell-menu-open');
      }
      cellMenuBtn.setAttribute('aria-expanded', 'false');
      if (menuCell) {
        menuCell.removeAttribute('aria-expanded');
      }
      var cell = menuCell;
      menuCell = null;
      if (returnFocus && cell && cell.isConnected) {
        cell.focus();
      }
    }
    function positionCellMenu(cell) {
      if (syncTouchPivotClass()) {
        cellMenu.style.display = '';
        cellMenu.style.left = '8px';
        cellMenu.style.right = '8px';
        cellMenu.style.bottom = '8px';
        cellMenu.style.top = 'auto';
        return;
      }
      var rect = cell.getBoundingClientRect();
      cellMenu.style.display = '';
      var width = Math.min(320,
        Math.max(240, cellMenu.offsetWidth || 280));
      var left = Math.max(8, Math.min(rect.left,
        window.innerWidth - width - 8));
      var top = rect.bottom + 4;
      var height = cellMenu.offsetHeight || 220;
      if (top + height > window.innerHeight - 8) {
        top = Math.max(8, rect.top - height - 4);
      }
      cellMenu.style.left = left + 'px';
      cellMenu.style.top = top + 'px';
    }
    function openCellMenu(cell) {
      menuOpenedAt = Date.now();
      showFocusMenuBtn(null);
      restoreTitle();
      if (document.body && document.body.classList) {
        document.body.classList.add('iol-cell-menu-open');
      }
      if (!cell) return;
      menuCell = cell;
      if (window.getSelection) {
        window.getSelection().removeAllRanges();
      }
      var facts = cellFacts(cell, false, false);
      var isCapture = facts.field === 'correlation_id' ||
        facts.field === 'time';
      var label = facts.label ||
        (isCapture ? 'Capture' : facts.field);
      var value = facts.bucket
        ? facts.bucket.label + ' (' + facts.bucket.rangeLabel + ')'
        : facts.value || facts.correlationId ||
          cell.getAttribute('data-copy') || '';
      cellMenu.textContent = '';
      cellMenu.setAttribute('aria-label',
        'Actions for ' + label + ' ' + value);
      var head = el('div', 'iol-cell-menu-head',
        label + ': ' + value);
      head.title = value;
      cellMenu.appendChild(head);
      /* Non-pivotable copyable cells (empty/redacted/unknown
         column, diagnostics values) get the same menu with
         Copy only, never the native callout or focus chip. */
      var pivotable = !!(cell.getAttribute('data-filter-field') ||
        cell.getAttribute('data-correlation-id')) &&
        !!(onElementFilter || onCorrelationFocus);
      var actions = pivotable ? [
        ['pivot', isCapture
          ? 'Pivot — focus this capture'
          : 'Pivot — filter to this ' + label],
        ['and', isCapture
          ? 'AND — add this capture'
          : 'AND — add this ' + label],
        ['or', isCapture
          ? 'OR — add this capture'
          : 'OR — add this ' + label],
        ['copy', 'Copy value']
      ] : [['copy', 'Copy value']];
      if (pivotable && facts.bucket) {
        actions.splice(3, 0,
          ['gte', 'Pivot — ≥' + facts.bucket.min],
          ['lt', 'Pivot — <' + facts.bucket.max]);
      }
      /* Path pivot exact-vs-under (Jer, Nfk* screenshot):
         exact File:nfk excludes nfk/... by design, which
         reads as a broken wildcard when search is ANDed
         with it. Offer the under-this-path form beside
         the exact pivot/AND/OR for File and Share cells. */
      var isPathCell = pivotable && !isCapture &&
        (facts.field === 'file' || facts.field === 'share') &&
        !!facts.value;
      if (isPathCell) {
        actions[0][1] = 'Pivot exact — filter to this ' +
          label;
        actions.splice(3, 0,
          ['pivot-under', 'Pivot under this path — ' +
            facts.value + '/\u2026'],
          ['and-under', 'AND under this path — ' +
            facts.value + '/\u2026'],
          ['or-under', 'OR under this path — ' +
            facts.value + '/\u2026']);
      }
      actions.forEach(function (pair) {
        var item = el('button', 'iol-cell-menu-item',
          pair[1]);
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.setAttribute('data-cell-action', pair[0]);
        item.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var action = pair[0];
          var target = menuCell;
          suppressClickUntil = 0;
          closeCellMenu(false);
          if (!target) return;
          if (action === 'copy') {
            copyText(root,
              target.getAttribute('data-copy') || facts.value);
          } else {
            var f = cellFacts(target,
              action === 'and' || action === 'and-under',
              action === 'or' || action === 'or-under');
            if (action.indexOf('under') >= 0) {
              f.pathPrefix = true;
            }
            if (action === 'gte' && f.bucket) {
              f.bucket = { min: f.bucket.min, max: null,
                label: '≥' + f.bucket.min,
                rangeLabel: '≥' + f.bucket.min };
            } else if (action === 'lt' && f.bucket) {
              f.bucket = { min: null, max: f.bucket.max,
                label: '<' + f.bucket.max,
                rangeLabel: '<' + f.bucket.max };
            }
            dispatchCellFacts(f);
          }
        });
        cellMenu.appendChild(item);
      });
      cell.setAttribute('aria-haspopup', 'menu');
      cell.setAttribute('aria-expanded', 'true');
      cellMenuBtn.setAttribute('aria-expanded', 'true');
      positionCellMenu(cell);
      var first = cellMenu.querySelector(
        '[data-cell-action="pivot"]') ||
        cellMenu.querySelector('[data-cell-action="copy"]');
      /* Focusing on touch scrolls the sheet into view and
         our scroll-close would instantly dismiss it. */
      if (first && !syncTouchPivotClass()) first.focus();
    }
    function openRowPicker(tr) {
      menuOpenedAt = Date.now();
      if (document.body && document.body.classList) {
        document.body.classList.add('iol-cell-menu-open');
      }
      var cells = Array.prototype.slice.call(
        tr.querySelectorAll(
          'td[data-filter-field], td[data-correlation-id]'));
      if (!cells.length) return false;
      menuCell = tr;
      cellMenu.textContent = '';
      cellMenu.setAttribute('aria-label', 'Row actions');
      cellMenu.appendChild(el('div', 'iol-cell-menu-head',
        'Row actions \u2014 pick a cell'));
      var seen = {};
      cells.forEach(function (cell) {
        var facts = cellFacts(cell, false, false);
        var key = facts.field + '\u0000' + facts.value;
        if (seen[key]) return;
        seen[key] = true;
        var label = facts.label || facts.field;
        var value = facts.value || facts.correlationId ||
          cell.getAttribute('data-copy') || '';
        var item = el('button', 'iol-cell-menu-item',
          label + ': ' + value);
        item.type = 'button';
        item.setAttribute('role', 'menuitem');
        item.setAttribute('data-row-cell', facts.field);
        item.addEventListener('click', function (ev) {
          ev.preventDefault(); ev.stopPropagation();
          openCellMenu(cell);
        });
        cellMenu.appendChild(item);
      });
      var copyRow = el('button', 'iol-cell-menu-item',
        'Copy row');
      copyRow.type = 'button';
      copyRow.setAttribute('role', 'menuitem');
      copyRow.addEventListener('click', function (ev) {
        ev.preventDefault(); ev.stopPropagation();
        closeCellMenu(false);
        copyText(root, rowTSV(tr));
      });
      cellMenu.appendChild(copyRow);
      positionCellMenu(tr);
      var first = cellMenu.querySelector('[role="menuitem"]');
      if (first && !syncTouchPivotClass()) first.focus();
      return true;
    }
    function showFocusMenuBtn(cell) {
      focusCell = cell;
      if (!cell) {
        cellMenuBtn.style.display = 'none';
        return;
      }
      var rect = cell.getBoundingClientRect();
      cellMenuBtn.style.display = '';
      cellMenuBtn.style.left = Math.max(4,
        Math.min(rect.right - 44,
          window.innerWidth - 48)) + 'px';
      cellMenuBtn.style.top = Math.max(4,
        rect.top + (rect.height - 44) / 2) + 'px';
    }
    cellMenuBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (focusCell) openCellMenu(focusCell);
    });
    cellMenu.addEventListener('keydown', function (ev) {
      var items = Array.prototype.slice.call(
        cellMenu.querySelectorAll('[role="menuitem"]'));
      var index = items.indexOf(document.activeElement);
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeCellMenu(true);
      } else if (ev.key === 'ArrowDown' ||
                 ev.key === 'ArrowUp' ||
                 ev.key === 'Home' || ev.key === 'End') {
        ev.preventDefault();
        var next = ev.key === 'Home' ? 0
          : ev.key === 'End' ? items.length - 1
          : (index + (ev.key === 'ArrowDown' ? 1 : -1) +
             items.length) % items.length;
        if (items[next]) items[next].focus();
      } else if (ev.key === 'Tab') {
        closeCellMenu(false);
      }
    });
    document.addEventListener('pointerdown', function (ev) {
      if (cellMenu.style.display !== 'none' &&
          !cellMenu.contains(ev.target) &&
          ev.target !== cellMenuBtn) {
        closeCellMenu(false);
      }
    }, true);
    window.addEventListener('resize', function () {
      closeCellMenu(false);
      showFocusMenuBtn(null);
    });
    /* Menu must not persist through scroll or a poll
       rerender replacing its cell (Jer video). */
    ['scroll', 'wheel', 'touchmove'].forEach(function (type) {
      document.addEventListener(type, function (ev) {
        if (Date.now() - menuOpenedAt < 400) return;
        if (cellMenu.style.display !== 'none' &&
            !cellMenu.contains(ev.target)) {
          closeCellMenu(false);
        }
        showFocusMenuBtn(null);
      }, { capture: true, passive: true });
    });
    root.addEventListener('focusin', function (ev) {
      if (lastInputModality !== 'keyboard') {
        showFocusMenuBtn(null);
        return;
      }
      var cell = filterCellFrom(ev.target);
      if (cell && ev.target === cell) showFocusMenuBtn(cell);
    });
    document.addEventListener('keydown', function () {
      lastInputModality = 'keyboard';
    }, true);
    root.addEventListener('focusout', function (ev) {
      if (ev.relatedTarget === cellMenuBtn ||
          (ev.relatedTarget &&
           cellMenu.contains(ev.relatedTarget))) return;
      if (filterCellFrom(ev.target) === focusCell) {
        showFocusMenuBtn(null);
      }
    });

    var pressTimer = null;
    var pressStart = null;
    function cancelPress() {
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = null;
      pressStart = null;
    }
    function pressCellFrom(target) {
      return filterCellFrom(target) ||
        (target && target.closest
          ? target.closest('td[data-copy]') : null);
    }
    root.addEventListener('pointerdown', function (ev) {
      if (ev.pointerType === 'mouse') {
        lastInputModality = 'mouse';
        return;
      }
      if (ev.pointerType !== 'touch' &&
          ev.pointerType !== 'pen') return;
      lastInputModality = 'touch';
      sawTouchPointer = true;
      syncTouchPivotClass();
      showFocusMenuBtn(null);
      var cell = pressCellFrom(ev.target);
      if (!cell) return;
      /* Suppress Safari title tooltip/callout for the hold:
         title carries the full value + pivot hint on most
         cells and pops instead of our menu on some. */
      stashTitle(cell);
      cancelPress();
      pressStart = { x: ev.clientX, y: ev.clientY,
        cell: cell, pointerId: ev.pointerId };
      pressTimer = setTimeout(function () {
        var start = pressStart;
        cancelPress();
        if (start && start.cell.isConnected) {
          suppressClickUntil = Date.now() + 800;
          openCellMenu(start.cell);
        }
      }, 300);
    });
    /* touchstart fallback: some iOS cell targets (nested
       spans/buttons) delay pointer events; stashing the
       title early keeps the native popup from winning. */
    root.addEventListener('touchstart', function (ev) {
      lastInputModality = 'touch';
      sawTouchPointer = true;
      syncTouchPivotClass();
      showFocusMenuBtn(null);
      var cell = pressCellFrom(ev.target);
      if (cell) stashTitle(cell);
    }, { passive: true, capture: true });
    root.addEventListener('pointermove', function (ev) {
      if (!pressStart || ev.pointerId !== pressStart.pointerId) {
        return;
      }
      if (Math.abs(ev.clientX - pressStart.x) > 10 ||
          Math.abs(ev.clientY - pressStart.y) > 10) {
        cancelPress();
      }
    });
    root.addEventListener('pointerup', function () {
      cancelPress();
      setTimeout(restoreTitle, 350);
    });
    root.addEventListener('pointercancel', function () {
      cancelPress();
      restoreTitle();
    });
    root.addEventListener('contextmenu', function (ev) {
      var cell = pressCellFrom(ev.target);
      if (cell && syncTouchPivotClass()) {
        ev.preventDefault();
        suppressClickUntil = Date.now() + 800;
        openCellMenu(cell);
      }
    });
    root.addEventListener('selectstart', function (ev) {
      if (syncTouchPivotClass() && pressCellFrom(ev.target)) {
        ev.preventDefault();
      }
    });

    root.addEventListener('mousedown', function (ev) {
      if (!ev.shiftKey || !(ev.ctrlKey || ev.metaKey) ||
          !ev.target.closest) return;
      var cell = filterCellFrom(ev.target);
      if (cell && (onElementFilter || onCorrelationFocus))
        preventAccidentalTextSelection(ev);
    });
    root.addEventListener('click', function (ev) {
      if (Date.now() < suppressClickUntil &&
          pressCellFrom(ev.target)) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.target.closest) {
        var cell = filterCellFrom(ev.target);
        if (cell && (onElementFilter || onCorrelationFocus)) {
          ev.preventDefault(); ev.stopPropagation();
          if (ev.shiftKey) preventAccidentalTextSelection(null);
          dispatchCell(cell, !!ev.shiftKey, !!ev.altKey);
          return;
        }
      }
      var btn = ev.target.closest ? ev.target.closest('[data-iol-copy]') : null;
      if (btn) {
        ev.preventDefault(); ev.stopPropagation();
        var kind = btn.getAttribute('data-iol-copy');
        if (kind === 'row' && syncTouchPivotClass()) {
          var pickerRow = btn.closest('tr');
          if (pickerRow && openRowPicker(pickerRow)) return;
        }
        if (kind === 'row') {
          var tr = btn.closest('tr');
          if (tr) copyText(root, rowTSV(tr));
        } else if (kind === 'table') {
          var table = btn.closest('table');
          if (table) copyText(root, tableTSV(table, getSnapshot()));
        }
        return;
      }
      var td = ev.target.closest ? ev.target.closest('[data-copy]') : null;
      if (td && !window.getSelection().toString()) {
        copyText(root, td.getAttribute('data-copy'));
      }
    });
    root.addEventListener('keydown', function (ev) {
      if ((ev.key === 'ContextMenu' ||
           (ev.key === 'F10' && ev.shiftKey)) &&
          ev.target.closest) {
        var menuTarget = filterCellFrom(ev.target);
        if (menuTarget) {
          ev.preventDefault();
          ev.stopPropagation();
          openCellMenu(menuTarget);
          return;
        }
      }
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) &&
          ev.target.closest) {
        var cell = filterCellFrom(ev.target);
        if (cell && (onElementFilter || onCorrelationFocus)) {
          ev.preventDefault(); ev.stopPropagation();
          dispatchCell(cell, !!ev.shiftKey, !!ev.altKey);
          return;
        }
      }
      var td = ev.target.closest ? ev.target.closest('[data-copy]') : null;
      if (!td || ev.target.closest('button, a, input, select, textarea'))
        return;
      ev.preventDefault();
      copyText(root, td.getAttribute('data-copy'));
    });
  }
  function makeCopyable(node, label) {
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', label || 'Copy value');
    node.title = node.title || 'Click or press Enter to copy';
  }
  function markCorrelationCell(td, row) {
    var id = row._correlation_id || row.correlation_id || '';
    if (!id) {
      td.removeAttribute('data-correlation-id');
      return;
    }
    td.setAttribute('data-correlation-id', id);
    td.setAttribute('data-window-start',
      row._window_start_utc || row.window_start_utc || '');
    td.setAttribute('data-window-end',
      row._window_end_utc || row.window_end_utc || '');
    td.setAttribute('data-capture-time',
      row._capture_time_utc || row.capture_time_utc ||
      row.capture_time || row.time_utc || row.time || '');
    td.setAttribute('data-correlation-legacy',
      (row._correlation_legacy || row.correlation_legacy)
        ? 'true' : 'false');
    /* Which store this row came from (ram|extended): exact
       focus must query that same store, not guess by age —
       a recent Extended row may no longer be in the RAM ring
       after a restart, and vice versa. */
    if (row._history_source) {
      td.setAttribute('data-history-source',
        row._history_source);
    } else {
      td.removeAttribute('data-history-source');
    }
  }
  function rowCells(tr) {
    var out = [];
    tr.querySelectorAll('td').forEach(function (td) {
      if (td.hasAttribute('data-nocopy')) return;
      out.push(td.hasAttribute('data-copy') ? td.getAttribute('data-copy')
                                            : td.textContent.trim());
    });
    return out;
  }
  function rowTSV(tr) {
    if (tr._iolRow && tr._iolColumns) {
      return exportColumns(tr._iolColumns).map(function (c) {
        return exportValue(tr._iolRow, c);
      }).join('\t');
    }
    return rowCells(tr).join('\t');
  }
  function tableTSV(table, snap) {
    var lines = [];
    var title = table.getAttribute('data-iol-title') || 'I/O Lens';
    var when = snap && snap.time ? new Date(snap.time) : new Date();
    var facts = snap ? snapshotFacts(snap) : {};
    lines.push('# I/O Lens — ' + title + ' — snapshot ' +
      (normalizeInstantUTC(when.toISOString()) ||
        when.toISOString()) +
      (snap ? ' — window ' + (+snap.window_sec || 0).toFixed(1) +
        's' : '') +
      ' — display_time_zone=' + displayZoneName() +
      (facts.correlation_id
        ? ' — correlation_id=' + facts.correlation_id : ''));
    lines.push('# Times are stored UTC (time_utc); ' +
      'time_kind is event or capture_window.');
    var head = exportColumns(table._iolColumns || [])
      .map(function (c) { return c.label; });
    lines.push(head.join('\t'));
    table.querySelectorAll('tbody tr').forEach(function (tr) {
      if (tr.hasAttribute('data-iol-empty')) return;
      lines.push(rowTSV(tr));
    });
    return lines.join('\n');
  }


  /* ---------- pagination, copy/export, snapshot archive ----------
     Every full-page table shares this path. Sorting always runs on
     the complete dataset first; renderRows then slices one page.
     Page sizes persist in flash config `page_sizes`, keyed by
     table kind (all By-disk tables share one size, separate page
     numbers); localStorage is a fallback/migration source.
     Exports are generated entirely in the browser: nothing is
     written on the server and an export password never leaves it. */
  var PAGE_SIZES = [10, 25, 50, 100];
  var PAGE_SIZE_KINDS = ['reads', 'writes', 'bydisk', 'meta',
    'proc', 'smb', 'retained'];
  var pageSizeState = {}; // kind -> size, from flash config
  var pageSizeDirty = {}; // changed before config load finished
  var pageSizesLoaded = false;
  function tableKind(tableId) {
    return tableId.indexOf('bydisk-') === 0 ? 'bydisk' : tableId;
  }
  function localPageSize(kind) {
    try {
      var v = parseInt(localStorage.getItem(
        'iolens.pageSize.' + kind), 10);
      return PAGE_SIZES.indexOf(v) >= 0 ? v : null;
    } catch (e) { return null; }
  }
  function storedPageSize(kind) {
    return pageSizeState[kind] || localPageSize(kind) || 25;
  }
  function serializePageSizes() {
    return Object.keys(pageSizeState).sort().map(function (kind) {
      return kind + '=' + pageSizeState[kind];
    }).join(';');
  }
  var pageSizeSaveChain = Promise.resolve();
  function savePageSizes(table) {
    var value = serializePageSizes();
    pageSizeSaveChain = pageSizeSaveChain.then(function () {
      return postConfig({ page_sizes: value }).then(function (out) {
        if (!(out.res && out.res.ok)) {
          var root = table && table.closest
            ? table.closest('.iolens') || table : table;
          if (root) toast(root, 'Page-size save failed: ' +
            ((out.res && out.res.error) || ('HTTP ' + out.status)) +
            ' (kept in this browser)', 4000);
        }
      }).catch(function () {
        /* offline preview; localStorage fallback already stored */
      });
    });
  }
  function storePageSize(kind, size, table) {
    pageSizeState[kind] = size;
    pageSizeDirty[kind] = true;
    try {
      localStorage.setItem('iolens.pageSize.' + kind, String(size));
    } catch (e) { /* storage unavailable; size still applies */ }
    if (pageSizesLoaded) savePageSizes(table);
  }
  /* Restore flash page sizes; migrate any localStorage-only sizes
     (from the first pagination build, or kinds flash lacks) into
     flash. Kinds changed this session before load keep the newer
     choice. */
  function applyPersistedPageSizes(raw, root) {
    var flash = {};
    if (typeof raw === 'string') {
      raw.split(';').forEach(function (entry) {
        var m = /^([a-z]+)=([0-9]+)$/.exec(entry.trim());
        if (m && PAGE_SIZE_KINDS.indexOf(m[1]) >= 0 &&
            PAGE_SIZES.indexOf(parseInt(m[2], 10)) >= 0)
          flash[m[1]] = parseInt(m[2], 10);
      });
    }
    var migrated = false;
    PAGE_SIZE_KINDS.forEach(function (kind) {
      if (pageSizeDirty[kind]) {
        if (flash[kind] !== pageSizeState[kind]) migrated = true;
        return;
      }
      if (flash[kind]) {
        pageSizeState[kind] = flash[kind];
        try {
          localStorage.setItem('iolens.pageSize.' + kind,
            String(flash[kind]));
        } catch (e) { /* fallback copy only */ }
      } else {
        var local = localPageSize(kind);
        if (local) {
          pageSizeState[kind] = local;
          migrated = true;
        }
      }
    });
    pageSizesLoaded = true;
    allSortTables.forEach(function (t) {
      var size = storedPageSize(tableKind(t._iolTableId));
      if (t._iolPageSize !== size) {
        t._iolPageSize = size;
        if (t.isConnected) rerenderTable(t);
        else paintPagination(t);
      }
    });
    if (migrated) savePageSizes(root);
  }
  function rerenderTable(table) {
    var last = table._iolLast;
    if (last) renderRows(table, last.rows, last.keyOf, last.emptyText);
    else paintPagination(table);
  }
  function paintPagination(table) {
    var pager = table._iolPager;
    if (!pager) return;
    var total = table._iolTotal || 0;
    var size = table._iolPageSize || 25;
    var pages = Math.max(1, Math.ceil(total / size));
    if (table._iolPage > pages) table._iolPage = pages;
    if (table._iolPage < 1) table._iolPage = 1;
    var start = total ? (table._iolPage - 1) * size + 1 : 0;
    var end = Math.min(total, table._iolPage * size);
    pager.range.textContent = start + '–' + end + ' of ' + total +
      ' rows';
    if (document.activeElement !== pager.pageInput) {
      pager.pageInput.value = String(table._iolPage);
    }
    pager.pageTotal.textContent = String(pages);
    pager.prev.disabled = table._iolPage <= 1;
    pager.next.disabled = table._iolPage >= pages;
    pager.select.value = String(size);
  }
  function buildPagination(table) {
    var title = table.getAttribute('data-iol-title') || 'table';
    var bar = el('div', 'iol-pager');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', title + ' pagination and export');
    var copyBtn = el('button', 'iol-pager-btn', 'COPY VIEW');
    copyBtn.type = 'button';
    copyBtn.title = 'Copy the current page of ' + title + ' as TSV';
    copyBtn.setAttribute('aria-label',
      'Copy current page of ' + title + ' as TSV');
    copyBtn.addEventListener('click', function () {
      var root = table.closest('.iolens') || table;
      copyText(root, tableTSV(table, null));
    });
    var resetColsBtn = el('button', 'iol-pager-btn',
      'RESET COLUMNS');
    resetColsBtn.type = 'button';
    resetColsBtn.title = 'Reset ' + title +
      ' column order and widths to defaults';
    resetColsBtn.setAttribute('aria-label',
      'Reset ' + title + ' column order and widths');
    resetColsBtn.addEventListener('click', function () {
      resetTableColumns(table);
    });
    var exportBtn = el('button', 'iol-pager-btn', 'EXPORT TABLE');
    exportBtn.type = 'button';
    exportBtn.title = 'Download all rows of ' + title +
      ' in the current sort order as CSV';
    exportBtn.setAttribute('aria-label',
      'Export all rows of ' + title + ' as CSV');
    exportBtn.addEventListener('click', function () {
      downloadBytes(new Blob([utf8Bytes(
        csvText(tableMatrix(table, table._iolSortedRows || [])))],
        { type: 'text/csv;charset=utf-8' }),
        exportSlug(table._iolTableId) + '.csv');
      var root = table.closest('.iolens') || table;
      toast(root, 'Exported ' + title);
    });
    var sizeLabel = el('label', 'iol-pager-size');
    sizeLabel.appendChild(document.createTextNode('Rows per page '));
    var select = document.createElement('select');
    select.setAttribute('aria-label',
      'Rows per page for ' + title);
    PAGE_SIZES.forEach(function (n) {
      var opt = el('option', '', String(n));
      opt.value = String(n);
      select.appendChild(opt);
    });
    select.value = String(table._iolPageSize);
    select.addEventListener('change', function () {
      var size = parseInt(select.value, 10);
      if (PAGE_SIZES.indexOf(size) < 0) size = 25;
      var kind = tableKind(table._iolTableId);
      storePageSize(kind, size, table);
      /* By-disk tables share the size; each keeps its own page
         number (clamped by renderRows if the size grew). */
      allSortTables.forEach(function (t) {
        if (tableKind(t._iolTableId) !== kind) return;
        t._iolPageSize = size;
        if (t._iolPager) t._iolPager.select.value = String(size);
        if (t !== table && t.isConnected) rerenderTable(t);
      });
      rerenderTable(table);
    });
    sizeLabel.appendChild(select);
    var range = el('span', 'iol-pager-range', '0–0 of 0 rows');
    range.setAttribute('aria-live', 'polite');
    var prev = el('button', 'iol-pager-btn', '‹ PREV');
    prev.type = 'button';
    prev.setAttribute('aria-label', 'Previous page of ' + title);
    prev.addEventListener('click', function () {
      if (table._iolPage > 1) { table._iolPage--; rerenderTable(table); }
    });
    var page = el('span', 'iol-pager-page');
    page.appendChild(document.createTextNode('Page '));
    var pageInput = document.createElement('input');
    pageInput.type = 'text';
    pageInput.inputMode = 'numeric';
    pageInput.className = 'iol-pager-page-input';
    pageInput.value = '1';
    pageInput.setAttribute('aria-label',
      'Page number for ' + title + '; Enter jumps');
    pageInput.title = 'Type a page number and press Enter to jump';
    var pageTotal = el('span', 'iol-pager-page-total', '1');
    page.appendChild(pageInput);
    page.appendChild(document.createTextNode(' / '));
    page.appendChild(pageTotal);
    function restorePageInput() {
      pageInput.value = String(table._iolPage);
    }
    pageInput.addEventListener('focus', function () {
      pageInput.select();
    });
    pageInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        restorePageInput(); pageInput.blur(); return;
      }
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      var pages = Math.max(1, Math.ceil(
        (table._iolTotal || 0) / table._iolPageSize));
      var raw = pageInput.value.trim();
      var target = /^[0-9]+$/.test(raw) ? parseInt(raw, 10) : NaN;
      if (!isFinite(target) || target < 1 || target > pages) {
        restorePageInput(); // invalid/out-of-range cancels
        return;
      }
      table._iolPage = target;
      rerenderTable(table);
      pageInput.blur();
    });
    pageInput.addEventListener('blur', restorePageInput);
    var next = el('button', 'iol-pager-btn', 'NEXT ›');
    next.type = 'button';
    next.setAttribute('aria-label', 'Next page of ' + title);
    next.addEventListener('click', function () {
      var pages = Math.max(1, Math.ceil(
        (table._iolTotal || 0) / table._iolPageSize));
      if (table._iolPage < pages) {
        table._iolPage++; rerenderTable(table);
      }
    });
    bar.appendChild(copyBtn);
    bar.appendChild(exportBtn);
    bar.appendChild(resetColsBtn);
    bar.appendChild(sizeLabel);
    bar.appendChild(range);
    bar.appendChild(prev);
    bar.appendChild(page);
    bar.appendChild(next);
    table._iolPager = { bar: bar, select: select, range: range,
      prev: prev, page: page, pageInput: pageInput,
      pageTotal: pageTotal, next: next,
      resetCols: resetColsBtn };
    paintPagination(table);
    return bar;
  }
  function exportSlug(v) {
    return String(v || 'table').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'table';
  }
  /* Spreadsheet formula injection guard: a filename or username
     beginning with =, +, -, @ (or tab/CR then one of those) must
     open as text, never as a formula. */
  function safeCell(v) {
    var s = v === null || v === undefined ? '' : String(v);
    if (/^[\t\r ]*[=+\-@]/.test(s)) s = "'" + s;
    return s;
  }
  function csvText(matrix) {
    return matrix.map(function (row) {
      return row.map(function (cell) {
        var s = safeCell(cell);
        return /[",\r\n]/.test(s)
          ? '"' + s.replace(/"/g, '""') + '"' : s;
      }).join(',');
    }).join('\r\n') + '\r\n';
  }
  function tableMatrix(table, rows) {
    var cols = exportColumns(table._iolColumns);
    var matrix = [cols.map(function (c) { return c.label; })];
    (rows || []).forEach(function (row) {
      matrix.push(cols.map(function (c) {
        return exportValue(row, c);
      }));
    });
    return matrix;
  }
  function utf8Bytes(str) {
    if (window.TextEncoder) return new TextEncoder().encode(str);
    var bin = unescape(encodeURIComponent(str));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function downloadBytes(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }
  function stampName(d) {
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
      '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  /* --- archive writers (ZIP deflate/AES, ustar+gzip) --- */
  /* CompressionStream is available in current Chrome/Edge,
     Firefox and Safari; older browsers fall back to stored
     entries, disclosed in the dialog and manifest. */
  function compressionAvailable(format) {
    try {
      return typeof CompressionStream !== 'undefined' &&
        typeof Blob !== 'undefined' &&
        typeof Response !== 'undefined' &&
        !!new CompressionStream(format);
    } catch (e) { return false; }
  }
  function compressBytes(data, format) {
    if (!compressionAvailable(format))
      return Promise.resolve({ data: data, compressed: false });
    try {
      var stream = new Blob([data]).stream()
        .pipeThrough(new CompressionStream(format));
      return new Response(stream).arrayBuffer().then(function (buf) {
        return { data: new Uint8Array(buf), compressed: true };
      }).catch(function () {
        return { data: data, compressed: false };
      });
    } catch (e) {
      return Promise.resolve({ data: data, compressed: false });
    }
  }
  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = [];
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++)
          c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++)
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  function ByteSink() { this.parts = []; this.length = 0; }
  ByteSink.prototype.add = function (bytes) {
    this.parts.push(bytes); this.length += bytes.length;
  };
  ByteSink.prototype.u16 = function (v) {
    this.add(new Uint8Array([v & 255, (v >>> 8) & 255]));
  };
  ByteSink.prototype.u32 = function (v) {
    this.add(new Uint8Array([v & 255, (v >>> 8) & 255,
      (v >>> 16) & 255, (v >>> 24) & 255]));
  };
  ByteSink.prototype.bytes = function () {
    var out = new Uint8Array(this.length), off = 0;
    this.parts.forEach(function (part) {
      out.set(part, off); off += part.length;
    });
    return out;
  };
  function dosDateTime(d) {
    var year = Math.max(1980, d.getFullYear());
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) |
        Math.floor(d.getSeconds() / 2),
      date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) |
        d.getDate()
    };
  }
  /* WinZip AES (AE-2, AES-256) needs PBKDF2-HMAC-SHA1, AES-CTR
     with a little-endian counter starting at 1, and an
     HMAC-SHA1 authentication code. WebCrypto is unavailable on
     plain-HTTP Unraid pages, so the primitives are implemented
     here in plain JS; the password is used only in this tab. */
  function sha1(bytes) {
    var ml = bytes.length;
    var total = ((ml + 9 + 63) >> 6) << 6;
    var msg = new Uint8Array(total);
    msg.set(bytes); msg[ml] = 0x80;
    var dv = new DataView(msg.buffer);
    dv.setUint32(total - 4, (ml * 8) >>> 0);
    dv.setUint32(total - 8, Math.floor(ml / 0x20000000));
    var h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476,
      0xC3D2E1F0];
    var w = new Array(80);
    function rol(v, n) { return (v << n) | (v >>> (32 - n)); }
    for (var off = 0; off < total; off += 64) {
      var i, t;
      for (i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (i = 16; i < 80; i++)
        w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
      for (i = 0; i < 80; i++) {
        var f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
        else if (i < 60) {
          f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC;
        } else { f = b ^ c ^ d; k = 0xCA62C1D6; }
        t = (rol(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rol(b, 30); b = a; a = t;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0;
      h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0;
    }
    var out = new Uint8Array(20), odv = new DataView(out.buffer);
    h.forEach(function (v, i) { odv.setUint32(i * 4, v >>> 0); });
    return out;
  }
  function hmacSha1(key, data) {
    var k = key.length > 64 ? sha1(key) : key;
    var inner = new Uint8Array(64 + data.length);
    var outer = new Uint8Array(64 + 20);
    for (var i = 0; i < 64; i++) {
      var kb = i < k.length ? k[i] : 0;
      inner[i] = kb ^ 0x36; outer[i] = kb ^ 0x5C;
    }
    inner.set(data, 64);
    outer.set(sha1(inner), 64);
    return sha1(outer);
  }
  function pbkdf2Sha1(password, salt, iterations, dkLen) {
    var out = new Uint8Array(dkLen), done = 0, block = 1;
    while (done < dkLen) {
      var first = new Uint8Array(salt.length + 4);
      first.set(salt);
      new DataView(first.buffer).setUint32(salt.length, block);
      var u = hmacSha1(password, first), t = new Uint8Array(u);
      for (var i = 1; i < iterations; i++) {
        u = hmacSha1(password, u);
        for (var j = 0; j < 20; j++) t[j] ^= u[j];
      }
      var take = Math.min(20, dkLen - done);
      out.set(t.subarray(0, take), done);
      done += take; block++;
    }
    return out;
  }
  var AES_SBOX = null;
  function aesSbox() {
    if (AES_SBOX) return AES_SBOX;
    /* Generate the S-box (GF(2^8) inverse + affine transform)
       instead of embedding a 256-entry table that could carry
       a transcription error. */
    var exp = new Uint8Array(512), log = new Uint8Array(256);
    var x = 1;
    for (var i = 0; i < 255; i++) {
      exp[i] = x; log[x] = i;
      var doubled = ((x << 1) ^ ((x & 0x80) ? 0x11B : 0)) & 0xFF;
      x = doubled ^ x; // multiply by generator 3
    }
    for (i = 255; i < 512; i++) exp[i] = exp[i - 255];
    AES_SBOX = new Uint8Array(256);
    for (i = 0; i < 256; i++) {
      var inv = i === 0 ? 0 : exp[255 - log[i]];
      var s = inv;
      s ^= ((inv << 1) | (inv >>> 7)) & 0xFF;
      s ^= ((inv << 2) | (inv >>> 6)) & 0xFF;
      s ^= ((inv << 3) | (inv >>> 5)) & 0xFF;
      s ^= ((inv << 4) | (inv >>> 4)) & 0xFF;
      AES_SBOX[i] = (s ^ 0x63) & 0xFF;
    }
    return AES_SBOX;
  }
  function aes256ExpandKey(key) {
    var sbox = aesSbox(), w = new Uint8Array(240);
    w.set(key);
    var rcon = 1;
    function xtime(v) {
      return ((v << 1) ^ ((v & 0x80) ? 0x11B : 0)) & 0xFF;
    }
    for (var i = 8; i < 60; i++) {
      var t = [w[(i - 1) * 4], w[(i - 1) * 4 + 1],
        w[(i - 1) * 4 + 2], w[(i - 1) * 4 + 3]];
      if (i % 8 === 0) {
        t = [sbox[t[1]] ^ rcon, sbox[t[2]], sbox[t[3]], sbox[t[0]]];
        rcon = xtime(rcon);
      } else if (i % 8 === 4) {
        t = [sbox[t[0]], sbox[t[1]], sbox[t[2]], sbox[t[3]]];
      }
      for (var j = 0; j < 4; j++)
        w[i * 4 + j] = w[(i - 8) * 4 + j] ^ t[j];
    }
    return w;
  }
  function aesEncryptBlock(roundKeys, input) {
    var sbox = aesSbox(), state = new Uint8Array(16);
    function xtime(v) {
      return ((v << 1) ^ ((v & 0x80) ? 0x11B : 0)) & 0xFF;
    }
    function addRound(round) {
      for (var i = 0; i < 16; i++)
        state[i] ^= roundKeys[round * 16 + i];
    }
    state.set(input);
    addRound(0);
    for (var round = 1; round <= 14; round++) {
      var i, r, c, tmp = new Uint8Array(16);
      for (i = 0; i < 16; i++) state[i] = sbox[state[i]];
      for (r = 0; r < 4; r++)
        for (c = 0; c < 4; c++)
          tmp[c * 4 + r] = state[((c + r) % 4) * 4 + r];
      state.set(tmp);
      if (round < 14) {
        for (c = 0; c < 4; c++) {
          var a0 = state[c * 4], a1 = state[c * 4 + 1],
            a2 = state[c * 4 + 2], a3 = state[c * 4 + 3];
          state[c * 4] = xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3;
          state[c * 4 + 1] = a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3;
          state[c * 4 + 2] = a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3);
          state[c * 4 + 3] = (xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3);
        }
      }
      addRound(round);
    }
    return state;
  }
  function winZipAesEncrypt(data, passwordBytes) {
    if (!window.crypto || !crypto.getRandomValues)
      throw new Error('Secure random numbers are unavailable ' +
        'in this browser, so password protection cannot be used.');
    var salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    var derived = pbkdf2Sha1(passwordBytes, salt, 1000, 66);
    var encKey = derived.subarray(0, 32);
    var macKey = derived.subarray(32, 64);
    var pwVerify = derived.subarray(64, 66);
    var roundKeys = aes256ExpandKey(encKey);
    var cipher = new Uint8Array(data.length);
    var counter = new Uint8Array(16);
    for (var off = 0; off < data.length; off += 16) {
      /* Little-endian 128-bit counter, starting at 1. */
      for (var i = 0; i < 16; i++) {
        counter[i] = (counter[i] + 1) & 0xFF;
        if (counter[i] !== 0) break;
      }
      var stream = aesEncryptBlock(roundKeys, counter);
      var take = Math.min(16, data.length - off);
      for (i = 0; i < take; i++)
        cipher[off + i] = data[off + i] ^ stream[i];
    }
    var auth = hmacSha1(macKey, cipher).subarray(0, 10);
    var out = new Uint8Array(16 + 2 + cipher.length + 10);
    out.set(salt, 0); out.set(pwVerify, 16);
    out.set(cipher, 18); out.set(auth, 18 + cipher.length);
    return out;
  }
  /* files: [{name, data, payload?, method?}] where payload is
     the deflated bytes and method 8, or absent for stored (0).
     With a password the payload is compressed first, then
     AES-encrypted, as WinZip AES requires; the extra field
     records the actual compression method. */
  function zipArchive(files, password) {
    var sink = new ByteSink(), central = [];
    var dt = dosDateTime(new Date());
    var passwordBytes = password ? utf8Bytes(password) : null;
    files.forEach(function (file) {
      var name = utf8Bytes(file.name);
      var data = file.data;
      var method = file.method === 8 && file.payload ? 8 : 0;
      var body = method === 8 ? file.payload : data;
      var crc = crc32(data);
      var payload = passwordBytes
        ? winZipAesEncrypt(body, passwordBytes) : body;
      var offset = sink.length;
      var extra = new Uint8Array(0);
      if (passwordBytes) {
        /* AES extra field 0x9901: AE-2, vendor AE, strength 3
           (AES-256), actual method (0 store / 8 deflate). */
        extra = new Uint8Array([0x01, 0x99, 7, 0, 2, 0,
          0x41, 0x45, 3, method, 0]);
      }
      sink.u32(0x04034B50);
      sink.u16(passwordBytes ? 51 : 20);
      sink.u16(0x0800 | (passwordBytes ? 1 : 0)); // UTF-8, encrypted
      sink.u16(passwordBytes ? 99 : method);
      sink.u16(dt.time); sink.u16(dt.date);
      sink.u32(passwordBytes ? 0 : crc); // AE-2 stores CRC 0
      sink.u32(payload.length);
      sink.u32(data.length);
      sink.u16(name.length); sink.u16(extra.length);
      sink.add(name); sink.add(extra); sink.add(payload);
      central.push({ name: name, extra: extra, crc: crc,
        method: method,
        payload: payload.length, size: data.length, offset: offset });
    });
    var centralStart = sink.length;
    central.forEach(function (entry) {
      sink.u32(0x02014B50);
      sink.u16(51); // version made by
      sink.u16(passwordBytes ? 51 : 20);
      sink.u16(0x0800 | (passwordBytes ? 1 : 0));
      sink.u16(passwordBytes ? 99 : entry.method);
      sink.u16(dt.time); sink.u16(dt.date);
      sink.u32(passwordBytes ? 0 : entry.crc);
      sink.u32(entry.payload);
      sink.u32(entry.size);
      sink.u16(entry.name.length); sink.u16(entry.extra.length);
      sink.u16(0); sink.u16(0); sink.u16(0);
      sink.u32(0); sink.u32(entry.offset);
      sink.add(entry.name); sink.add(entry.extra);
    });
    var centralSize = sink.length - centralStart;
    sink.u32(0x06054B50);
    sink.u16(0); sink.u16(0);
    sink.u16(central.length); sink.u16(central.length);
    sink.u32(centralSize);
    sink.u32(centralStart);
    sink.u16(0);
    return sink.bytes();
  }
  function tarArchive(files) {
    var sink = new ByteSink();
    var mtime = Math.floor(Date.now() / 1000);
    function field(header, off, len, text) {
      var bytes = utf8Bytes(text);
      header.set(bytes.subarray(0, len), off);
    }
    function octal(header, off, len, value) {
      var text = value.toString(8);
      while (text.length < len - 1) text = '0' + text;
      field(header, off, len - 1, text);
    }
    files.forEach(function (file) {
      var header = new Uint8Array(512);
      field(header, 0, 100, file.name);
      octal(header, 100, 8, 0o644);
      octal(header, 108, 8, 0);
      octal(header, 116, 8, 0);
      octal(header, 124, 12, file.data.length);
      octal(header, 136, 12, mtime);
      for (var i = 148; i < 156; i++) header[i] = 0x20;
      header[156] = 0x30; // regular file
      field(header, 257, 6, 'ustar');
      field(header, 263, 2, '00');
      var sum = 0;
      for (i = 0; i < 512; i++) sum += header[i];
      var chk = sum.toString(8);
      while (chk.length < 6) chk = '0' + chk;
      field(header, 148, 6, chk);
      header[154] = 0; header[155] = 0x20;
      sink.add(header);
      sink.add(file.data);
      var pad = (512 - (file.data.length % 512)) % 512;
      if (pad) sink.add(new Uint8Array(pad));
    });
    sink.add(new Uint8Array(1024));
    return sink.bytes();
  }
  function gzipStored(data) {
    /* Fallback only, when CompressionStream gzip is unavailable:
       valid gzip using stored DEFLATE blocks. */
    var sink = new ByteSink();
    sink.add(new Uint8Array([0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 0, 255]));
    for (var off = 0; off < data.length || off === 0; off += 65535) {
      var take = Math.min(65535, data.length - off);
      var last = off + take >= data.length;
      sink.add(new Uint8Array([last ? 1 : 0,
        take & 255, (take >>> 8) & 255,
        (~take) & 255, ((~take) >>> 8) & 255]));
      sink.add(data.subarray(off, off + take));
      if (last) break;
    }
    sink.u32(crc32(data));
    sink.u32(data.length >>> 0);
    return sink.bytes();
  }
  function snapshotFiles(snap, format, encrypted, compression) {
    var tables = allSortTables.filter(function (t) {
      return t.isConnected && t._iolLast;
    });
    var seen = {}, files = [], manifestTables = [];
    tables.forEach(function (table) {
      var base = exportSlug(table._iolTableId);
      var name = base + '.csv', n = 2;
      while (seen[name]) name = base + '-' + (n++) + '.csv';
      seen[name] = true;
      var rows = table._iolSortedRows || [];
      files.push({ name: name, data: utf8Bytes(
        csvText(tableMatrix(table, rows))) });
      manifestTables.push({
        file: name,
        table: table._iolTableId,
        title: table.getAttribute('data-iol-title') || '',
        rows: rows.length,
        sort: table._iolSort ? {
          column: table._iolSort.col,
          direction: table._iolSort.dir > 0 ? 'asc' : 'desc'
        } : null,
        page: table._iolPage || 1,
        page_size: table._iolPageSize || 25
      });
    });
    var facts = snap ? snapshotFacts(snap) : {};
    var manifest = {
      generated_at: new Date().toISOString(),
      snapshot_time_utc: normalizeInstantUTC(
        snap && snap.time),
      window_start_utc: facts.window_start_utc || null,
      window_end_utc: facts.window_end_utc || null,
      window_sec: snap ? (+snap.window_sec || null) : null,
      boot_epoch: facts.boot_epoch || null,
      sequence: facts.sequence,
      correlation_id: facts.correlation_id || null,
      correlation_legacy: !!facts.correlation_legacy,
      display_time_zone: displayZoneName(),
      time_provenance: 'time_utc is the stored UTC instant; ' +
        'time_kind is event (metadata receipt) or ' +
        'capture_window (coalesced snapshot/extended record).',
      plugin_version: pluginVersion() || null,
      format: format,
      encrypted: !!encrypted,
      compression: compression || 'stored',
      provenance: 'Disk/process byte rates are measured; file ' +
        'rows are attributed by fanotify/smbstatus join and ' +
        'ranked by coalesced event counts, not byte counts.',
      privacy: 'This export can contain filenames, share names, ' +
        'usernames, and client IP addresses. Handle accordingly.',
      tables: manifestTables
    };
    files.push({ name: 'manifest.json', data: utf8Bytes(
      JSON.stringify(manifest, null, 2) + '\n') });
    return files;
  }
  /* Build the archive bytes. ZIP entries deflate via
     CompressionStream when available (stored per-entry when
     deflate is unavailable or would grow the entry); tar.gz
     gzips the whole tar, falling back to stored gzip blocks.
     The manifest records which path was taken. */
  /* makeFiles(encrypted, compressionLabel) returns archive
     entries with manifest.json last; it is called again with
     the actual compression label so the manifest discloses
     the path taken. Entry data must be identical across calls
     (only the manifest may change). */
  function prepareArchive(makeFiles, format, password) {
    if (format === 'tar.gz') {
      var label = compressionAvailable('gzip')
        ? 'gzip (CompressionStream)'
        : 'stored (CompressionStream unavailable)';
      var tar = tarArchive(makeFiles(false, label));
      return compressBytes(tar, 'gzip').then(function (out) {
        if (out.compressed) return out.data;
        if (label.indexOf('stored') === 0) return gzipStored(tar);
        /* Compression failed mid-stream: rebuild so the manifest
           discloses the stored fallback. */
        return gzipStored(tarArchive(makeFiles(
          false, 'stored (CompressionStream failed)')));
      });
    }
    var probe = compressionAvailable('deflate-raw');
    var first = makeFiles(!!password,
      probe ? 'deflate (CompressionStream)'
            : 'stored (CompressionStream unavailable)');
    return Promise.all(first.map(function (file) {
      return compressBytes(file.data, 'deflate-raw');
    })).then(function (outs) {
      var anyDeflated = false, anyStored = false;
      outs.forEach(function (out, i) {
        if (out.compressed && out.data.length < first[i].data.length) {
          anyDeflated = true;
        } else anyStored = true;
      });
      var label = !probe
        ? 'stored (CompressionStream unavailable)'
        : anyDeflated && anyStored
          ? 'deflate (CompressionStream), stored where smaller'
          : anyDeflated ? 'deflate (CompressionStream)'
          : 'stored (deflate would not shrink entries)';
      var files = makeFiles(!!password, label);
      /* Reuse first-pass results for table CSVs (identical bytes);
         compress only the regenerated manifest. */
      return compressBytes(files[files.length - 1].data,
        'deflate-raw').then(function (manifestOut) {
        files.forEach(function (file, i) {
          var out = i < outs.length - 1 ? outs[i] : manifestOut;
          if (out.compressed && out.data.length < file.data.length) {
            file.payload = out.data;
            file.method = 8;
          }
        });
        return zipArchive(files, password);
      });
    });
  }
  function prepareSnapshotArchive(snap, format, password) {
    return prepareArchive(function (encrypted, compression) {
      return snapshotFiles(snap, format, encrypted, compression);
    }, format, password);
  }
  /* Parse the ustar stream config.php returns for
     retained_download so the browser can repackage the exact
     raw segments through the usual export dialog (zip /
     tar.gz / ZIP AES password) instead of forcing a bare
     .tar download (Jer). Validates bounds and names; the
     manifest is regenerated by the caller with the chosen
     format/encryption/compression. */
  function parseTarArchive(bytes) {
    function text(off, len) {
      var end = off;
      while (end < off + len && bytes[end] !== 0) end++;
      var slice = bytes.subarray(off, end);
      return window.TextDecoder
        ? new TextDecoder().decode(slice)
        : String.fromCharCode.apply(null, slice);
    }
    var files = [], off = 0;
    while (off + 512 <= bytes.length) {
      var empty = true;
      for (var i = 0; i < 512; i++) {
        if (bytes[off + i] !== 0) { empty = false; break; }
      }
      if (empty) break;
      var name = text(off, 100);
      var prefix = text(off + 345, 155);
      if (prefix) name = prefix + '/' + name;
      var sizeText = text(off + 124, 12).trim();
      var size = sizeText ? parseInt(sizeText, 8) : 0;
      var type = String.fromCharCode(bytes[off + 156] || 48);
      if (!name || name.charAt(0) === '/' ||
          name.split('/').indexOf('..') >= 0 ||
          !isFinite(size) || size < 0 ||
          off + 512 + size > bytes.length ||
          (type !== '0' && type !== '\0')) {
        throw new Error('existing-history download was not a ' +
          'valid segment archive');
      }
      files.push({ name: name,
        data: bytes.slice(off + 512, off + 512 + size) });
      off += 512 + Math.ceil(size / 512) * 512;
    }
    if (!files.length) {
      throw new Error('existing-history download was empty');
    }
    return files;
  }
  /* Fetch manifest + raw segments from config.php (dual CSRF,
     validated server-side) and build archive entries with a
     regenerated manifest last, ready for prepareArchive. */
  function fetchExistingHistoryArchive(format, password) {
    var body = new URLSearchParams();
    body.set('action', 'retained_download');
    if (CFG.csrf) {
      body.set('csrf_token', CFG.csrf);
      body.set('iolens_csrf', CFG.csrf);
    }
    return fetch(CONFIG_URL, { method: 'POST', body: body })
      .then(function (r) {
        if (!r.ok) {
          return r.text().then(function (text) {
            var reason = text;
            try {
              var parsed = JSON.parse(text);
              if (parsed && parsed.error) reason = parsed.error;
            } catch (e) { /* keep raw text */ }
            throw new Error('existing-history download failed: ' +
              (reason || ('HTTP ' + r.status)));
          });
        }
        return r.arrayBuffer();
      })
      .then(function (buf) {
        var entries = parseTarArchive(new Uint8Array(buf));
        var manifest = null, segments = [];
        entries.forEach(function (entry) {
          if (entry.name === 'manifest.json') {
            try {
              manifest = JSON.parse(window.TextDecoder
                ? new TextDecoder().decode(entry.data)
                : String.fromCharCode.apply(null, entry.data));
            } catch (e) { manifest = null; }
          } else if (/^history\/[^/]+\.jsonl$/.test(entry.name)) {
            segments.push(entry);
          }
        });
        if (!segments.length) {
          throw new Error('existing-history download contained ' +
            'no segments');
        }
        manifest = manifest || {};
        return prepareArchive(function (encrypted, compression) {
          var out = segments.map(function (entry) {
            return { name: entry.name, data: entry.data };
          });
          var m = {};
          Object.keys(manifest).forEach(function (k) {
            m[k] = manifest[k];
          });
          m.format = format;
          m.encrypted = !!encrypted;
          m.compression = compression || 'stored';
          m.plugin_version = pluginVersion() || null;
          m.privacy = 'Raw extended-history segments. Filename ' +
            'records can contain filenames, share names, ' +
            'usernames, and client IP addresses. Handle ' +
            'accordingly.';
          out.push({ name: 'manifest.json', data: utf8Bytes(
            JSON.stringify(m, null, 2) + '\n') });
          return out;
        }, format, password);
      });
  }
  var exportDialogSeq = 0;
  /* The usual export dialog: .zip / .tar.gz choice, optional
     ZIP AES-256 password, browser compression. opts.prepare
     (format, password) resolves archive bytes; stacking above
     a wizard/confirm modal is supported (later overlay, higher
     z-index, parent key handlers stand down while it is open,
     close returns focus to the opener). */
  function openExportDialog(root, opts) {
    var overlay = el('div', 'iol-dialog-overlay');
    overlay.style.zIndex = String(10000 +
      root.querySelectorAll('.iol-dialog-overlay').length + 1);
    var box = el('div', 'iol-dialog iol-export-dialog');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    var titleId = 'iol-export-title-' + (++exportDialogSeq);
    box.setAttribute('aria-labelledby', titleId);
    var title = el('div', 'iol-dialog-title', opts.title);
    title.id = titleId;
    box.appendChild(title);
    var warn = el('p', 'iol-dialog-body', opts.warn);
    box.appendChild(warn);
    var formatRow = el('div', 'iol-export-row');
    formatRow.setAttribute('role', 'radiogroup');
    formatRow.setAttribute('aria-label', 'Archive format');
    function formatOption(value, label, checked) {
      var lab = el('label', 'iol-export-choice');
      var input = document.createElement('input');
      input.type = 'radio'; input.name = 'iol-export-format';
      input.value = value; input.checked = !!checked;
      lab.appendChild(input);
      lab.appendChild(document.createTextNode(' ' + label));
      formatRow.appendChild(lab);
      return input;
    }
    var zipRadio = formatOption('zip', '.zip', true);
    var tarRadio = formatOption('tar.gz', '.tar.gz', false);
    box.appendChild(formatRow);
    var pwLabel = el('label', 'iol-export-choice');
    var pwBox = document.createElement('input');
    pwBox.type = 'checkbox';
    pwLabel.appendChild(pwBox);
    pwLabel.appendChild(document.createTextNode(
      ' Password-protect (ZIP AES-256 only)'));
    box.appendChild(pwLabel);
    var pwRow = el('div', 'iol-export-pw');
    var pwInput = document.createElement('input');
    pwInput.type = 'password';
    pwInput.placeholder = 'Password';
    pwInput.setAttribute('aria-label', 'Export password');
    pwInput.autocomplete = 'new-password';
    var pwConfirm = document.createElement('input');
    pwConfirm.type = 'password';
    pwConfirm.placeholder = 'Confirm password';
    pwConfirm.setAttribute('aria-label', 'Confirm export password');
    pwConfirm.autocomplete = 'new-password';
    pwRow.appendChild(pwInput);
    pwRow.appendChild(pwConfirm);
    pwRow.style.display = 'none';
    box.appendChild(pwRow);
    var canDeflate = compressionAvailable('deflate-raw');
    var canGzip = compressionAvailable('gzip');
    var note = el('p', 'iol-export-note',
      'The password is used only in this browser tab and is ' +
      'never sent to or stored on the server. ZIP filenames ' +
      'remain visible; file contents are encrypted. ' +
      ((canDeflate && canGzip)
        ? 'Archives are compressed in your browser.'
        : 'This browser lacks CompressionStream, so archives ' +
          'will be stored uncompressed (still valid .zip/.tar.gz).'));
    box.appendChild(note);
    var error = el('p', 'iol-export-error');
    error.setAttribute('role', 'alert');
    box.appendChild(error);
    var row = el('div', 'iol-dialog-row');
    var cancelBtn = el('button', 'iol-dialog-cancel', 'Cancel');
    cancelBtn.type = 'button';
    var downloadBtn = el('button', 'iol-export-download', 'Download');
    downloadBtn.type = 'button';
    row.appendChild(cancelBtn);
    row.appendChild(downloadBtn);
    box.appendChild(row);
    overlay.appendChild(box);
    var opener = document.activeElement;
    var closed = false;
    function syncFormat() {
      var tar = tarRadio.checked;
      pwBox.disabled = tar;
      if (tar) pwBox.checked = false;
      pwRow.style.display = pwBox.checked && !tar ? '' : 'none';
      error.textContent = '';
    }
    zipRadio.addEventListener('change', syncFormat);
    tarRadio.addEventListener('change', syncFormat);
    pwBox.addEventListener('change', syncFormat);
    function close() {
      closed = true;
      document.removeEventListener('keydown', onKey, true);
      pwInput.value = ''; pwConfirm.value = '';
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (opener && opener.focus) opener.focus();
    }
    function focusables() {
      return Array.prototype.slice.call(box.querySelectorAll(
        'input:not([disabled]), button:not([disabled])'))
        .filter(function (n) { return n.offsetParent !== null; });
    }
    function onKey(ev) {
      if (ev.key === 'Escape') { ev.preventDefault(); close(); }
      if (ev.key === 'Tab') {
        var items = focusables();
        if (!items.length) return;
        var first = items[0], last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) {
          ev.preventDefault(); last.focus();
        } else if (!ev.shiftKey &&
            document.activeElement === last) {
          ev.preventDefault(); first.focus();
        }
      }
      if (ev.key === 'Enter' &&
          document.activeElement !== cancelBtn) {
        ev.preventDefault(); downloadBtn.click();
      }
    }
    cancelBtn.addEventListener('click', close);
    overlay.addEventListener('click', function (ev) {
      if (ev.target === overlay) close();
    });
    downloadBtn.addEventListener('click', function () {
      var format = tarRadio.checked ? 'tar.gz' : 'zip';
      var password = '';
      if (pwBox.checked) {
        if (!pwInput.value) {
          error.textContent = 'Enter a password, or uncheck ' +
            'password protection.';
          pwInput.focus(); return;
        }
        if (pwInput.value !== pwConfirm.value) {
          error.textContent = 'Passwords do not match.';
          pwConfirm.focus(); return;
        }
        password = pwInput.value;
      }
      downloadBtn.disabled = true;
      downloadBtn.textContent = 'Preparing…';
      error.textContent = '';
      opts.prepare(format, password)
        .then(function (bytes) {
          if (closed) return; // cancelled while preparing
          downloadBytes(new Blob([bytes], { type: format === 'zip'
            ? 'application/zip' : 'application/gzip' }),
            opts.filenameBase + '-' + stampName(new Date()) +
              '.' + format);
          close();
          toast(root, opts.successToast);
          if (opts.onSuccess) opts.onSuccess();
        }).catch(function (e) {
          if (closed) return;
          downloadBtn.disabled = false;
          downloadBtn.textContent = 'Download';
          error.textContent = 'Export failed: ' +
            (e && e.message ? e.message : e);
        });
    });
    document.addEventListener('keydown', onKey, true);
    root.appendChild(overlay);
    syncFormat();
    zipRadio.focus();
  }

  function openSnapshotExport(root, getSnapshot) {
    openExportDialog(root, {
      title: 'Export snapshot',
      warn: 'One CSV per table plus a manifest, generated in ' +
        'your browser. Exports can contain filenames, share ' +
        'names, usernames, and client IP addresses.',
      filenameBase: 'io-lens-snapshot',
      successToast: 'Snapshot exported',
      prepare: function (format, password) {
        return prepareSnapshotArchive(getSnapshot(), format,
          password);
      }
    });
  }
  /* Step 3.b / direct-toggle download: same dialog, exact raw
     segments + manifest, so the pre-aggregate copy is complete
     (no row/page bounds) in the format Jer chose. */
  function openExistingHistoryExport(root, retainedSnap, onSuccess) {
    var size = retainedSnap && retainedSnap.bytes
      ? ' (' + fmtBytes(retainedSnap.bytes) + ' of segments, ' +
        'loaded into this browser tab to repackage)'
      : '';
    openExportDialog(root, {
      title: 'Export existing extended history',
      warn: 'Raw segment files plus a manifest' + size +
        ', generated in your browser. This is the complete ' +
        'existing history before aggregation removes ' +
        'filenames, share names, usernames, and client IP ' +
        'addresses from the copy on the pool.',
      filenameBase: 'io-lens-extended-history',
      successToast: 'Existing extended history exported',
      onSuccess: onSuccess,
      prepare: fetchExistingHistoryArchive
    });
  }

  /* ---------- table rendering with keyed row reuse ---------- */
  /* Sortable headers (Jer 2026-12-22): click a column header to
     sort by it, click again to invert; the arrow shows the
     direction. Default sort is each table's leftmost column
     ascending — except Metadata events, whose leftmost column
     is time and stays newest-first (descending), as its
     provenance line promises. The chosen column+direction per
     table persists in flash config `table_sorts`
     ("reads=file:asc;meta=count:desc;bydisk-disk3=events:desc"),
     saved on header click and restored on load, so it survives
     sessions, reboots and updates like the viewer prefs.
     config.php whitelists table/column/dir; unknown entries are
     dropped there and ignored here. Sort state lives outside
     the snapshot, so it persists across polls and new data
     re-sorts into place; the incoming default order is the
     tie-break. Copy-table reads the DOM, so it always matches
     the displayed order.
     columns: [{id, label, num, value(row)->string,
                copy(row)->string, sort(row)->number|string,
                sortType:'num'|'date'|'str'}]
     sort defaults to the displayed value (parsed numeric for
     num columns, natural string otherwise). */
  var tableSortState = {}; // tableId -> {col, dir: 1 asc | -1 desc}
  var tableSortDirty = {}; // clicked before config load finished
  var allSortTables = [];
  var tableColumnState = {}; // layoutKey -> {order:[], widths:{}}
  var tableColumnDirty = {};
  var tableColumnsLoaded = false;
  var TABLE_LAYOUT_KEYS = ['reads', 'writes', 'bydisk', 'meta',
    'proc', 'smb', 'retained-reads', 'retained-writes',
    'retained-metadata', 'retained-processes', 'retained-smb',
    'retained-overflow', 'retained-disks'];
  function tableLayoutKey(tableId) {
    tableId = String(tableId || '');
    return tableId.indexOf('bydisk-') === 0 ? 'bydisk' : tableId;
  }
  function validColumnWidth(v) {
    v = Math.round(+v || 0);
    return v >= 48 && v <= 1600 ? v : null;
  }
  function parseTableColumns(raw) {
    var out = {};
    if (typeof raw !== 'string') return out;
    raw.split(';').forEach(function (entry) {
      var eq = entry.indexOf('=');
      if (eq < 1) return;
      var key = entry.slice(0, eq).trim();
      if (TABLE_LAYOUT_KEYS.indexOf(key) < 0) return;
      var order = [], widths = {}, seen = {};
      entry.slice(eq + 1).split(',').forEach(function (part) {
        var m = /^([a-z][a-z0-9_]*)(?:@([0-9]+))?$/
          .exec(part.trim());
        if (!m || seen[m[1]] || order.length >= 24) return;
        seen[m[1]] = true;
        order.push(m[1]);
        var w = m[2] ? validColumnWidth(m[2]) : null;
        if (w) widths[m[1]] = w;
      });
      if (order.length) out[key] = { order: order, widths: widths };
    });
    return out;
  }
  function serializeTableColumns() {
    return Object.keys(tableColumnState).sort().map(function (key) {
      var st = tableColumnState[key];
      var cols = (st.order || []).map(function (id) {
        return id + (st.widths && st.widths[id]
          ? '@' + st.widths[id] : '');
      });
      return cols.length ? key + '=' + cols.join(',') : '';
    }).filter(Boolean).join(';');
  }
  var columnSaveChain = Promise.resolve();
  function saveTableColumns(table) {
    if (!tableColumnsLoaded) return;
    var value = serializeTableColumns();
    columnSaveChain = columnSaveChain.then(function () {
      return postConfig({ table_columns: value })
        .then(function (out) {
          if (!(out.res && out.res.ok)) {
            var root = table && table.closest
              ? table.closest('.iolens') || table : table;
            if (root) toast(root, 'Column layout save failed: ' +
              ((out.res && out.res.error) ||
               ('HTTP ' + out.status)), 4000);
          }
        }).catch(function () {
          /* offline preview; layout still applies this session */
        });
    });
  }
  function arrangeColumnIds(layoutKey, defaultIds) {
    var st = tableColumnState[layoutKey];
    if (!st || !st.order || !st.order.length)
      return defaultIds.slice();
    var present = {};
    defaultIds.forEach(function (id) { present[id] = true; });
    var out = st.order.filter(function (id) {
      return present[id];
    });
    defaultIds.forEach(function (id, idx) {
      if (out.indexOf(id) >= 0) return;
      /* Dynamic columns (Metadata old name, mixed Detail)
         slot in before their next default neighbour, so a
         saved layout survives columns appearing/disappearing. */
      var at = out.length;
      for (var i = idx + 1; i < defaultIds.length; i++) {
        var pos = out.indexOf(defaultIds[i]);
        if (pos >= 0) { at = pos; break; }
      }
      out.splice(at, 0, id);
    });
    return out;
  }
  function arrangeColumns(layoutKey, columns) {
    var byId = {};
    (columns || []).forEach(function (c) {
      byId[c.id] = Object.assign({}, c);
    });
    return arrangeColumnIds(layoutKey,
      (columns || []).map(function (c) { return c.id; }))
      .map(function (id) { return byId[id]; });
  }
  function columnWidthPx(layoutKey, c) {
    var st = tableColumnState[layoutKey];
    if (st && st.widths && st.widths[c.id])
      return st.widths[c.id];
    return null;
  }
  function defaultColumnWidthPx(c) {
    var rem = parseFloat(c.width || c.minWidth || '16rem');
    return Math.round((isFinite(rem) ? rem : 16) * 16);
  }
  function refreshTableColumns(table, focusId) {
    if (!table) return;
    if (table._iolRefreshColumns) {
      table._iolRefreshColumns(focusId);
      return;
    }
    if (table._iolDefaultColumns) {
      table._iolColumns = arrangeColumns(
        tableLayoutKey(table._iolTableId),
        table._iolDefaultColumns);
      applyTableLayout(table, table._iolColumns);
      var oldHead = table.querySelector('thead');
      if (oldHead) table.replaceChild(buildTableHead(table),
        oldHead);
      paintSortHeaders(table);
      rerenderTable(table);
    }
    if (focusId) {
      var btn = table.querySelector(
        'th[data-iol-col="' + focusId + '"] .iol-sortbtn');
      if (btn) btn.focus();
    }
  }
  function applyPersistedTableColumns(raw) {
    var parsed = parseTableColumns(raw);
    TABLE_LAYOUT_KEYS.forEach(function (key) {
      if (tableColumnDirty[key]) return;
      if (parsed[key]) tableColumnState[key] = parsed[key];
      else delete tableColumnState[key];
    });
    tableColumnsLoaded = true;
    allSortTables.forEach(function (table) {
      refreshTableColumns(table);
    });
    document.querySelectorAll('.iol-retained-table')
      .forEach(function (table) {
        if (table._iolRefreshColumns)
          table._iolRefreshColumns();
      });
    if (Object.keys(tableColumnDirty).length)
      saveTableColumns(document.querySelector('.iolens'));
  }
  function setTableColumnOrder(table, displayedIds) {
    var key = tableLayoutKey(table._iolTableId);
    var old = tableColumnState[key] || { order: [], widths: {} };
    var order = displayedIds.slice();
    (old.order || []).forEach(function (id) {
      if (order.indexOf(id) < 0) order.push(id);
    });
    tableColumnState[key] = { order: order,
      widths: old.widths || {} };
    tableColumnDirty[key] = true;
    saveTableColumns(table);
  }
  function moveTableColumn(table, colId, targetIndex, focus) {
    var ids = Array.from(
      table.querySelectorAll('thead th[data-iol-col]'))
      .map(function (th) {
        return th.getAttribute('data-iol-col');
      });
    var from = ids.indexOf(colId);
    if (from < 0) return false;
    targetIndex = Math.max(0,
      Math.min(ids.length - 1, targetIndex));
    if (from === targetIndex) return false;
    ids.splice(from, 1);
    ids.splice(targetIndex, 0, colId);
    setTableColumnOrder(table, ids);
    refreshTableColumns(table, focus ? colId : null);
    return true;
  }
  function setTableColumnWidth(table, colId, width, save) {
    var key = tableLayoutKey(table._iolTableId);
    var st = tableColumnState[key] ||
      { order: [], widths: {} };
    if (!st.order.length) {
      st.order = Array.from(
        table.querySelectorAll('thead th[data-iol-col]'))
        .map(function (th) {
          return th.getAttribute('data-iol-col');
        });
    }
    st.widths = st.widths || {};
    var w = validColumnWidth(width);
    if (w) st.widths[colId] = w;
    else delete st.widths[colId];
    tableColumnState[key] = st;
    tableColumnDirty[key] = true;
    if (save) saveTableColumns(table);
  }
  function resetTableColumns(table) {
    var key = tableLayoutKey(table._iolTableId);
    delete tableColumnState[key];
    tableColumnDirty[key] = true;
    saveTableColumns(table);
    /* By-disk layout is shared: refresh every live table with
       the same layout key, plus the retained explorer. */
    allSortTables.forEach(function (t) {
      if (tableLayoutKey(t._iolTableId) === key)
        refreshTableColumns(t);
    });
    if (table._iolRefreshColumns)
      table._iolRefreshColumns();
    var root = table.closest && table.closest('.iolens');
    if (root) toast(root, 'Column order and widths reset');
  }
  /* Header drag/resize. A plain click still sorts: reorder
     starts only after a 6px pointer move, and the click that
     follows a drag/resize is suppressed. Keyboard: Alt+←/→
     moves the focused column, Alt+Shift+←/→ resizes it. */
  function enhanceColumnHeader(table, th, btn, colId, label) {
    btn.title += ' Drag header to reorder; Alt+Left/Right ' +
      'moves it. Drag the right edge to resize; ' +
      'Alt+Shift+Left/Right resizes.';
    btn.setAttribute('aria-keyshortcuts',
      'Alt+ArrowLeft Alt+ArrowRight');
    var handle = el('span', 'iol-col-resize');
    handle.tabIndex = 0;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', 'Resize ' + label +
      ' column');
    handle.title = 'Drag to resize ' + label +
      ' column. Arrow keys resize; Delete resets width.';
    th.appendChild(handle);

    btn.addEventListener('keydown', function (ev) {
      if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')
        return;
      ev.preventDefault();
      ev.stopPropagation();
      var ids = Array.from(
        table.querySelectorAll('thead th[data-iol-col]'))
        .map(function (n) {
          return n.getAttribute('data-iol-col');
        });
      var idx = ids.indexOf(colId);
      var delta = ev.key === 'ArrowLeft' ? -1 : 1;
      if (ev.shiftKey) {
        var c = (table._iolColumns || []).filter(function (x) {
          return x.id === colId;
        })[0] || {};
        var cur = columnWidthPx(
          tableLayoutKey(table._iolTableId), c) ||
          Math.round(th.getBoundingClientRect().width) ||
          defaultColumnWidthPx(c);
        setTableColumnWidth(table, colId,
          cur + delta * 16, true);
        refreshTableColumns(table, colId);
      } else {
        moveTableColumn(table, colId, idx + delta, true);
      }
    });
    handle.addEventListener('keydown', function (ev) {
      var c = (table._iolColumns || []).filter(function (x) {
        return x.id === colId;
      })[0] || {};
      var cur = columnWidthPx(
        tableLayoutKey(table._iolTableId), c) ||
        Math.round(th.getBoundingClientRect().width) ||
        defaultColumnWidthPx(c);
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        setTableColumnWidth(table, colId,
          cur + (ev.key === 'ArrowLeft' ? -16 : 16), true);
        refreshTableColumns(table);
        var h = table.querySelector(
          'th[data-iol-col="' + colId + '"] .iol-col-resize');
        if (h) h.focus();
      } else if (ev.key === 'Delete' ||
                 ev.key === 'Backspace') {
        ev.preventDefault();
        setTableColumnWidth(table, colId, null, true);
        refreshTableColumns(table);
      }
    });

    btn.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 || ev.ctrlKey || ev.metaKey ||
          ev.altKey) return;
      var startX = ev.clientX, startY = ev.clientY;
      var dragging = false, targetIndex = null;
      var heads = Array.from(
        table.querySelectorAll('thead th[data-iol-col]'));
      var fromIndex = heads.indexOf(th);
      function clearMarks() {
        heads.forEach(function (n) {
          n.classList.remove('iol-col-drop-before');
          n.classList.remove('iol-col-drop-after');
        });
        th.classList.remove('iol-col-dragging');
      }
      function onMove(moveEv) {
        if (!dragging &&
            Math.hypot(moveEv.clientX - startX,
              moveEv.clientY - startY) < 6) return;
        dragging = true;
        th.classList.add('iol-col-dragging');
        targetIndex = heads.length - 1;
        for (var i = 0; i < heads.length; i++) {
          var r = heads[i].getBoundingClientRect();
          if (moveEv.clientX < r.left + r.width / 2) {
            targetIndex = i;
            break;
          }
        }
        clearMarks();
        th.classList.add('iol-col-dragging');
        var target = heads[targetIndex];
        if (target && target !== th) {
          target.classList.add(targetIndex < fromIndex
            ? 'iol-col-drop-before' : 'iol-col-drop-after');
        }
      }
      function onUp() {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        clearMarks();
        if (!dragging) return;
        btn._iolSuppressClickUntil = Date.now() + 500;
        if (targetIndex !== null)
          moveTableColumn(table, colId, targetIndex, false);
      }
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });

    handle.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      var c = (table._iolColumns || []).filter(function (x) {
        return x.id === colId;
      })[0] || {};
      var startX = ev.clientX;
      var startWidth = columnWidthPx(
        tableLayoutKey(table._iolTableId), c) ||
        Math.round(th.getBoundingClientRect().width) ||
        defaultColumnWidthPx(c);
      var moved = false;
      function onMove(moveEv) {
        var w = validColumnWidth(
          startWidth + moveEv.clientX - startX);
        if (!w) return;
        moved = true;
        setTableColumnWidth(table, colId, w, false);
        applyTableLayout(table, table._iolColumns || []);
      }
      function onUp() {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        if (moved) {
          saveTableColumns(table);
          refreshTableColumns(table);
        }
      }
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    });
    handle.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    });
  }
  function defaultTableSort(columns) {
    var c = columns.filter(function (x) {
      return x.id === 'time';
    })[0] || columns[0];
    return { col: c.id, dir: c.sortType === 'date' ? -1 : 1 };
  }
  function serializeTableSorts() {
    return Object.keys(tableSortState).sort().map(function (id) {
      var s = tableSortState[id];
      return id + '=' + s.col + ':' + (s.dir > 0 ? 'asc' : 'desc');
    }).join(';');
  }
  var sortSaveChain = Promise.resolve();
  function saveTableSorts(table) {
    var value = serializeTableSorts();
    sortSaveChain = sortSaveChain.then(function () {
      return postConfig({ table_sorts: value }).then(function (out) {
        if (!(out.res && out.res.ok)) {
          var root = table.closest('.iolens') || table;
          toast(root, 'Sort save failed: ' +
            ((out.res && out.res.error) || ('HTTP ' + out.status)),
            4000);
        }
      }).catch(function () { /* offline preview; sort still works */ });
    });
  }
  /* Restore persisted sorts from config. Tables already clicked
     this session keep the user's newer choice. */
  function applyPersistedTableSorts(raw) {
    if (typeof raw !== 'string') return;
    raw.split(';').forEach(function (entry) {
      var m = /^([a-z0-9][a-z0-9_-]*)=([a-z0-9_]+):(asc|desc)$/
        .exec(entry.trim());
      if (!m || tableSortDirty[m[1]]) return;
      /* Back-compat (2026.12.23q): Metadata's single File column
         split into file_old/file_new; a saved meta=file sort
         meant the displayed name, so migrate it to file_new. */
      var col = (m[1] === 'meta' && m[2] === 'file')
        ? 'file_new' : m[2];
      if (m[1] === 'meta' &&
          (col === 'time_local' || col === 'time_utc')) {
        col = 'time';
      }
      tableSortState[m[1]] = { col: col,
        dir: m[3] === 'asc' ? 1 : -1 };
    });
    allSortTables.forEach(function (table) {
      var s = tableSortState[table._iolTableId];
      if (!s) return;
      /* A persisted column may be temporarily absent (Metadata
         File (old name) when no renames are retained): keep it
         in tableSortState so it returns with the column, but
         fall back to the default sort while it is hidden. */
      var known = table._iolColumns.some(function (c) {
        return c.id === s.col;
      });
      if (!known) {
        table._iolSort = defaultTableSort(table._iolColumns);
        paintSortHeaders(table);
        return;
      }
      table._iolSort = s;
      table._iolPage = 1;
      paintSortHeaders(table);
      var last = table._iolLast;
      if (last) renderRows(table, last.rows, last.keyOf,
        last.emptyText);
    });
  }
  function colLabel(c) {
    return typeof c.label === 'function' ? c.label() : c.label;
  }
  function sortValue(c, row) {
    if (c.sortValue) return c.sortValue(row);
    if (c.sort) return c.sort(row);
    var v = c.value(row);
    return c.num ? (parseFloat(v) || 0) : v;
  }
  function applyTableSort(table, rows) {
    var s = table._iolSort;
    if (!s || rows.length < 2) return rows;
    var c = null;
    table._iolColumns.forEach(function (col) {
      if (col.id === s.col) c = col;
    });
    if (!c) return rows;
    return rows.map(function (row, i) { return [row, i]; })
      .sort(function (x, y) {
        var a = sortValue(c, x[0]), b = sortValue(c, y[0]), d;
        if (typeof a === 'number' && typeof b === 'number') {
          d = a - b;
        } else {
          d = naturalCmp(a, b);
        }
        return d ? d * s.dir : x[1] - y[1];
      })
      .map(function (pair) { return pair[0]; });
  }
  function paintSortHeaders(table) {
    var s = table._iolSort;
    table.querySelectorAll('thead th[data-iol-col]')
      .forEach(function (th) {
        var col = null;
        table._iolColumns.forEach(function (c) {
          if (c.id === th.getAttribute('data-iol-col')) col = c;
        });
        if (col && typeof col.label === 'function') {
          var label = colLabel(col);
          th.setAttribute('data-iol-label', label);
          var span = th.querySelector('.iol-sortbtn span');
          if (span) span.textContent = label;
        }
      });
    table.querySelectorAll('thead th[data-iol-label]')
      .forEach(function (th) {
        var arrow = th.querySelector('.iol-sort-arrow');
        if (s && th.getAttribute('data-iol-col') === s.col) {
          th.setAttribute('aria-sort',
            s.dir > 0 ? 'ascending' : 'descending');
          if (arrow) arrow.textContent = s.dir > 0 ? '▲' : '▼';
          th.classList.add('iol-sorted');
        } else {
          th.removeAttribute('aria-sort');
          if (arrow) arrow.textContent = '↕';
          th.classList.remove('iol-sorted');
        }
      });
  }
  /* Stable column widths: each column descriptor may carry a
     fixed `width` (compact best-fit: time/type/source/disk/
     numeric) or omit it to flex (file/path absorbs the table's
     remaining width), with `minWidth` as its floor in the
     table min-width sum. The colgroup is rebuilt only when the
     column set changes, never on sort/page/render, so columns
     cannot shift because a sort surfaced longer values. */
  function tableColgroup(table, columns) {
    var group = el('colgroup');
    var corner = el('col');
    corner.style.width = '4.8rem';
    corner.setAttribute('data-iol-col', 'copy');
    group.appendChild(corner);
    var key = tableLayoutKey(table && table._iolTableId);
    columns.forEach(function (c) {
      var col = el('col');
      var custom = columnWidthPx(key, c);
      if (custom) col.style.width = custom + 'px';
      else if (c.width) col.style.width = c.width;
      else col.setAttribute('data-iol-flex', c.minWidth || '');
      col.setAttribute('data-iol-col', c.id);
      group.appendChild(col);
    });
    return group;
  }
  function applyTableLayout(table, columns) {
    var old = table.querySelector('colgroup');
    var group = tableColgroup(table, columns);
    if (old) table.replaceChild(group, old);
    else table.insertBefore(group, table.firstChild);
    var key = tableLayoutKey(table._iolTableId);
    var totalPx = 4.8 * 16;
    columns.forEach(function (c) {
      totalPx += columnWidthPx(key, c) ||
        defaultColumnWidthPx(c);
    });
    /* Enforce summed widths as actual width: excess scrolls
       inside .iol-table-scroll instead of compressing fixed
       columns and painting over neighbours. Flexible columns
       absorb spare width on wide screens unless the user has
       explicitly resized them. */
    table.style.width = 'max(100%, ' + totalPx + 'px)';
    table.style.minWidth = totalPx + 'px';
    table.setAttribute('data-iol-table-width-rem',
      String(totalPx / 16));
  }
  function buildTableHead(table) {
    var columns = table._iolColumns, tableId = table._iolTableId;
    var thead = el('thead'), htr = el('tr');
    var corner = el('th', 'iol-col-corner');
    corner.setAttribute('data-nocopy', '');
    var cb = el('button', 'iol-copybtn', '⧉');
    cb.type = 'button'; cb.title = 'Copy view: current page (TSV)';
    cb.setAttribute('aria-label', 'Copy current page as TSV');
    cb.setAttribute('data-iol-copy', 'table');
    corner.appendChild(cb); htr.appendChild(corner);
    columns.forEach(function (c) {
      var th = el('th', (c.num ? 'iol-num ' : '') + (c.cls || ''));
      th.scope = 'col';
      th.setAttribute('data-iol-label', colLabel(c));
      th.setAttribute('data-iol-col', c.id);
      var btn = el('button', 'iol-sortbtn');
      btn.type = 'button';
      btn.title = 'Sort by ' + colLabel(c) +
        ' (click again to invert; remembered).';
      btn.appendChild(el('span', '', colLabel(c)));
      var arrow = el('span', 'iol-sort-arrow', '↕');
      arrow.setAttribute('aria-hidden', 'true');
      btn.appendChild(arrow);
      btn.addEventListener('click', function () {
        if (btn._iolSuppressClickUntil &&
            Date.now() < btn._iolSuppressClickUntil) return;
        var cur = table._iolSort;
        if (cur && cur.col === c.id) {
          cur.dir = -cur.dir;
          tableSortState[tableId] = cur;
        } else {
          table._iolSort = { col: c.id,
            dir: (c.num || c.sortType === 'date') ? -1 : 1 };
          tableSortState[tableId] = table._iolSort;
        }
        tableSortDirty[tableId] = true;
        table._iolPage = 1;
        paintSortHeaders(table);
        var last = table._iolLast;
        if (last) renderRows(table, last.rows, last.keyOf,
          last.emptyText);
        saveTableSorts(table);
      });
      th.appendChild(btn);
      enhanceColumnHeader(table, th, btn, c.id, colLabel(c));
      htr.appendChild(th);
    });
    thead.appendChild(htr);
    return thead;
  }
  function makeTable(title, columns, tableId) {
    var table = el('table', 'iol-table');
    table.setAttribute('data-iol-title', title);
    table._iolDefaultColumns = columns.map(function (c) {
      return Object.assign({}, c);
    });
    table._iolTableId = tableId;
    table._iolColumns = arrangeColumns(
      tableLayoutKey(tableId), table._iolDefaultColumns);
    table._iolPage = 1;
    table._iolPageSize = storedPageSize(tableKind(tableId));
    table._iolTotal = 0;
    table._iolSortedRows = [];
    if (!tableSortState[tableId]) {
      tableSortState[tableId] = defaultTableSort(columns);
    }
    table._iolSort = tableSortState[tableId];
    allSortTables.push(table);
    applyTableLayout(table, table._iolColumns);
    table.appendChild(buildTableHead(table));
    table.appendChild(el('tbody'));
    paintSortHeaders(table);
    var wrap = el('div', 'iol-table-wrap');
    var scroll = el('div', 'iol-table-scroll');
    scroll.appendChild(table);
    wrap.appendChild(scroll);
    wrap.appendChild(buildPagination(table));
    wrap._iolTable = table;
    return wrap;
  }
  /* Swap a table's default column set in place (Metadata File
     (old name) appears only while a rename is retained), then
     re-apply the user's saved order/widths. */
  function setTableColumns(wrap, columns) {
    var table = wrap._iolTable || wrap;
    var same = table._iolDefaultColumns.length ===
        columns.length &&
      table._iolDefaultColumns.every(function (c, i) {
        return c.id === columns[i].id &&
          colLabel(c) === colLabel(columns[i]);
      });
    if (same) return;
    table._iolDefaultColumns = columns.map(function (c) {
      return Object.assign({}, c);
    });
    table._iolColumns = arrangeColumns(
      tableLayoutKey(table._iolTableId),
      table._iolDefaultColumns);
    applyTableLayout(table, table._iolColumns);
    var oldHead = table.querySelector('thead');
    table.replaceChild(buildTableHead(table), oldHead);
    table.querySelector('tbody').textContent = '';
    var saved = tableSortState[table._iolTableId];
    var known = saved && columns.some(function (c) {
      return c.id === saved.col;
    });
    table._iolSort = known ? saved : defaultTableSort(columns);
    paintSortHeaders(table);
  }
  function renderRows(table, rows, keyOf, emptyText) {
    if (table._iolTable) table = table._iolTable;
    /* Remember the default-ordered rows so a header click can
       re-render immediately, and apply any chosen sort on every
       poll so fresh data lands in sorted position. */
    table._iolLast = { rows: rows, keyOf: keyOf,
      emptyText: emptyText };
    rows = applyTableSort(table, rows);
    table._iolSortedRows = rows;
    table._iolTotal = rows.length;
    var pageCount = Math.max(1, Math.ceil(
      rows.length / table._iolPageSize));
    if (table._iolPage > pageCount) table._iolPage = pageCount;
    if (table._iolPage < 1) table._iolPage = 1;
    rows = rows.slice((table._iolPage - 1) * table._iolPageSize,
      table._iolPage * table._iolPageSize);
    paintPagination(table);
    paintSortHeaders(table);
    var tbody = table.querySelector('tbody');
    var columns = table._iolColumns;
    var existing = {};
    tbody.querySelectorAll('tr[data-iol-key]').forEach(function (tr) {
      existing[tr.getAttribute('data-iol-key')] = tr;
    });
    var seen = {};
    if (!rows.length) {
      tbody.textContent = '';
      var tr0 = el('tr'); tr0.setAttribute('data-iol-empty', '');
      var td0 = el('td', 'iol-empty', emptyText || 'No activity in this window.');
      td0.colSpan = columns.length + 1; tr0.appendChild(td0);
      tbody.appendChild(tr0);
      return;
    }
    var empty = tbody.querySelector('tr[data-iol-empty]');
    if (empty) empty.remove();
    rows.forEach(function (row, idx) {
      var key = keyOf(row);
      seen[key] = true;
      var tr = existing[key];
      if (!tr) {
        tr = el('tr'); tr.setAttribute('data-iol-key', key);
        var c0 = el('td', 'iol-col-corner');
        c0.setAttribute('data-nocopy', '');
        var b = el('button', 'iol-copybtn', '⧉');
        b.type = 'button'; b.title = 'Copy row (TSV)';
        b.setAttribute('aria-label', 'Copy row as TSV');
        b.setAttribute('data-iol-copy', 'row');
        c0.appendChild(b); tr.appendChild(c0);
        columns.forEach(function () { tr.appendChild(el('td')); });
      }
      tr._iolRow = row;
      tr._iolColumns = columns;
      columns.forEach(function (c, i) {
        var td = tr.children[i + 1];
        var v = c.value(row);
        var sub = c.sub ? c.sub(row) : '';
        var main = td.querySelector('.iol-cell-main');
        if (!main) {
          td.textContent = '';
          main = el('span', 'iol-cell-main');
          td.appendChild(main);
          td.appendChild(el('span', 'iol-cell-sub'));
        }
        if (main.textContent !== v) main.textContent = v;
        var subEl = td.querySelector('.iol-cell-sub');
        if (subEl.textContent !== sub) subEl.textContent = sub;
        subEl.style.display = sub ? '' : 'none';
        td.className = (c.num ? 'iol-num ' : '') + (c.cls || '');
        td.setAttribute('data-copy', c.copy ? c.copy(row) : v);
        /* Full value as tooltip: compact cells ellipsis-clip,
           and reused rows must not keep a stale title. */
        td.title = c.title ? c.title(row)
          : (c.copy ? c.copy(row) : v);
        if (c.id === 'correlation_id') {
          markCorrelationCell(td, row);
          makeCopyable(td, 'Copy Correlation ID: ' +
            (c.copy ? c.copy(row) : v) +
            '. Ctrl or Cmd plus Enter pivots all views ' +
            'to this capture; Shift adds it as a dimension');
        } else {
          td.removeAttribute('data-correlation-id');
          makeCopyable(td, 'Copy ' + colLabel(c) + ': ' +
            (c.copy ? c.copy(row) : v) +
            '. Ctrl or Cmd plus Enter pivots the filter ' +
            'to this value; Shift adds another dimension');
        }
        markFilterCell(td, c.id, c.copy ? c.copy(row) : v, row);
      });
      var ref = tbody.children[idx];
      if (ref !== tr) tbody.insertBefore(tr, ref || null);
    });
    Object.keys(existing).forEach(function (k) {
      if (!seen[k]) existing[k].remove();
    });
  }

  /* ---------- shared column sets ---------- */
  function captureWindowCount(r) {
    var n = +((r && (r.capture_windows || r._windows)) || 0);
    return n > 0 ? n : 1;
  }
  function fileColumns(dir) {
    return [
      correlationColumn(), timeColumn(),
      { id: 'disks', label: 'Disk(s)', cls: 'iol-col-wrap', width: '18rem',
        value: function (r) { return arr(r.disks).join(', ') || '—'; },
        sort: function (r) { return arr(r.disks).join(', '); } },
      { id: 'share', label: 'Share', cls: 'iol-col-wrap', width: '14rem',
        value: function (r) { return r.share || '—'; },
        sort: function (r) { return r.share || ''; } },
      { id: 'source', label: 'Source', cls: 'iol-col-wrap', width: '17rem',
        value: function (r) { return arr(r.sources).join(', ') || '—'; },
        sort: function (r) { return arr(r.sources).join(', '); } },
      { id: 'file', label: 'File', cls: 'iol-path', minWidth: '34rem',
        value: function (r) { return (r.dir ? '📁 ' : '') + shortPath(r.rel); },
        copy: function (r) { return r.rel; },
        title: function (r) { return redactedTitle(r.rel); },
        sort: function (r) { return r.rel || ''; } },
      { id: 'windows', label: 'Windows', num: true, width: '10rem',
        value: function (r) {
          return String(captureWindowCount(r)); },
        title: function (r) {
          var n = captureWindowCount(r);
          return n === 1
            ? 'Aggregated from 1 capture window. History ' +
              'shows the raw row for that capture.'
            : 'Aggregated across ' + n + ' capture windows ' +
              'in the selected range/filter. History shows ' +
              'one raw row per capture window, so its event ' +
              'counts are per capture, not this total.';
        },
        sort: function (r) { return captureWindowCount(r); } },
      { id: 'events', label: dir === 'read' ? 'Read events' : 'Write events', num: true, width: '11.5rem',
        value: function (r) { return r.mover ? '—'
          : String(dir === 'read' ? r.reads : r.writes); },
        title: function (r) {
          var n = captureWindowCount(r);
          return (dir === 'read' ? 'Read' : 'Write') +
            ' events summed across ' + n + ' capture ' +
            (n === 1 ? 'window' : 'windows') +
            '. History Reads/Writes rows are raw per-capture ' +
            'rows, so one History row will normally be ' +
            'smaller than this aggregate.';
        },
        sort: function (r) {
          return (dir === 'read' ? r.reads : r.writes) || 0; } },
      { id: 'other', label: 'Other dir', num: true, width: '10.5rem',
        value: function (r) { return r.mover ? '—'
          : String(dir === 'read' ? r.writes : r.reads); },
        title: function (r) {
          var n = captureWindowCount(r);
          return 'Other-direction events summed across ' + n +
            ' capture ' + (n === 1 ? 'window' : 'windows') +
            ' in the selected range/filter.';
        },
        sort: function (r) {
          return (dir === 'read' ? r.writes : r.reads) || 0; } },
      { id: 'last_seen', label: function () {
          return timeHeaderLabel(null, 'Last seen'); },
        cls: 'iol-col-time iol-col-compact', width: '24rem',
        sortType: 'date',
        value: function (r) {
          return r.last_seen ? fmtInstant(r.last_seen) : '—';
        },
        sub: function (r) {
          return captureWindowCount(r) > 1
            ? 'latest aggregated window'
            : 'last event in window'; },
        copy: function (r) {
          return normalizeInstantUTC(r.last_seen) || ''; },
        title: function (r) {
          return 'Last seen UTC: ' + fmtInstantUTC(r.last_seen) +
            ' (latest of ' + captureWindowCount(r) +
            ' aggregated capture ' +
            (captureWindowCount(r) === 1 ? 'window' : 'windows') +
            ')'; },
        sortValue: function (r) {
          return instantSortKey(r.last_seen); } }
    ];
  }
  var procColumns = [
    correlationColumn(), timeColumn(),
    { id: 'process', label: 'Process', cls: 'iol-col-wrap', minWidth: '20rem',
      value: function (p) { return p.comm || ('pid ' + p.pid); },
      sort: function (p) { return p.comm || ''; } },
    { id: 'pid', label: 'PID', num: true, width: '8rem',
      value: function (p) { return p.pid ? String(p.pid) : '—'; },
      sort: function (p) { return p.pid || 0; } },
    { id: 'read_mbs', label: 'Read MB/s', num: true, width: '12rem',
      value: function (p) { return fmtMBs(p.read_mbs); },
      sort: function (p) { return p.read_mbs || 0; } },
    { id: 'write_mbs', label: 'Write MB/s', num: true, width: '12rem',
      value: function (p) { return fmtMBs(p.write_mbs); },
      sort: function (p) { return p.write_mbs || 0; } },
    { id: 'block_read', label: 'Block R MB/s', num: true, width: '13.5rem',
      value: function (p) { return fmtMBs(p.block_read_mbs); },
      sort: function (p) { return p.block_read_mbs || 0; } },
    { id: 'block_write', label: 'Block W MB/s', num: true, width: '13.5rem',
      value: function (p) { return fmtMBs(p.block_write_mbs); },
      sort: function (p) { return p.block_write_mbs || 0; } }
  ];
  /* Metadata events (2026.12.23q): renames split into separate
     File (old name) / File (new name) columns so each sorts and
     copies independently — sorting by the new name was impossible
     when "old -> new" shared one cell. The old-name column is
     omitted entirely when no rename is retained; create/delete
     rows leave it blank. Paths are mount-relative
     share/.../name; display shortens, copy/title keep full form.
     Separate from byte I/O ranking by design. */
  function metaOld(m) {
    return m.type === 'rename' ? (m.old || '') : '';
  }
  function metaNew(m) {
    return m.type === 'rename' ? (m.new || '') : (m.path || '');
  }
  function metaColumns(hasRename) {
    var cols = [
      correlationColumn(), timeColumn(),
      { id: 'event_sequence', label: 'Event seq',
        cls: 'iol-col-compact', width: '12rem', num: true,
        value: function (m) {
          var first = m._event_sequence !== undefined
            ? m._event_sequence : m.event_sequence;
          var last = m._event_sequence_last !== undefined
            ? m._event_sequence_last : m.event_sequence_last;
          if (first === null || first === undefined) return '—';
          return last && last !== first
            ? '#' + first + '–' + last : '#' + first;
        },
        copy: function (m) {
          var first = m._event_sequence !== undefined
            ? m._event_sequence : m.event_sequence;
          return first === null || first === undefined
            ? '' : String(first);
        },
        title: function (m) {
          return 'Metadata event sequence (daemon boot): ' +
            (m.event_sequence || '—') +
            (m.event_sequence_last &&
             m.event_sequence_last !== m.event_sequence
              ? '–' + m.event_sequence_last : '') +
            '\nCapture correlation: ' +
            (m._capture_correlation_id ||
             m.capture_correlation_id || '—');
        },
        sortValue: function (m) {
          return m.event_sequence || null; } },
      { id: 'type', label: 'Type', cls: 'iol-meta-type iol-col-compact', width: '9.5rem',
        value: function (m) { return (m.dir ? '📁 ' : '') + (m.type || '—'); },
        sort: function (m) { return m.type || ''; } },
      { id: 'disk', label: 'Disk', cls: 'iol-col-compact', width: '11rem', value: function (m) { return m.disk || '—'; },
        sort: function (m) { return m.disk || ''; } },
      { id: 'source', label: 'Source', cls: 'iol-col-wrap', width: '16rem', value: function (m) { return m.source || '—'; },
        sort: function (m) { return m.source || ''; } },
      { id: 'pid', label: 'PID', num: true, width: '8rem',
        value: function (m) { return m.pid ? String(m.pid) : '—'; },
        sort: function (m) { return m.pid || 0; } }
    ];
    if (hasRename) {
      cols.push({ id: 'file_old', label: 'File (old name)', cls: 'iol-path', minWidth: '28rem',
        value: function (m) {
          var p = metaOld(m); return p ? shortPath(p) : '';
        },
        copy: function (m) { return metaOld(m); },
        title: function (m) { return redactedTitle(metaOld(m)); },
        sort: function (m) { return metaOld(m); } });
    }
    cols.push(
      { id: 'file_new', label: 'File (new name)', cls: 'iol-path', minWidth: '28rem',
        value: function (m) {
          var p = metaNew(m); return p ? shortPath(p) : '';
        },
        copy: function (m) { return metaNew(m); },
        title: function (m) { return redactedTitle(metaNew(m)); },
        sort: function (m) { return metaNew(m); } },
      { id: 'count', label: 'Count', num: true, width: '8.5rem',
        value: function (m) { return String(m.count || 1); },
        sort: function (m) { return m.count || 1; } });
    return cols;
  }
  var smbColumns = [
    correlationColumn(), timeColumn(),
    { id: 'client', label: 'Client', cls: 'iol-col-wrap', width: '17rem', value: function (f) { return f.client || '—'; }, title: function (f) { return f.client || ''; },
      sort: function (f) { return f.client || ''; } },
    { id: 'user', label: 'User', cls: 'iol-col-wrap', width: '14rem', value: function (f) { return f.user || '—'; }, title: function (f) { return f.user || ''; },
      sort: function (f) { return f.user || ''; } },
    { id: 'share', label: 'Share', cls: 'iol-col-wrap', width: '16rem', value: function (f) { return f.share || '—'; }, title: function (f) { return f.share || ''; },
      sort: function (f) { return f.share || ''; } },
    { id: 'access', label: 'Access', cls: 'iol-col-compact', width: '11rem', value: function (f) { return f.access || '—'; },
      sort: function (f) { return f.access || ''; } },
    { id: 'file', label: 'File', cls: 'iol-path', minWidth: '34rem',
      value: function (f) { return shortPath(f.rel); },
      copy: function (f) { return f.rel; },
      title: function (f) { return redactedTitle(f.rel); },
      sort: function (f) { return f.rel || ''; } },
    { id: 'count', label: 'Count', num: true, width: '8.5rem',
      value: function (f) { return String(f.count || 1); },
      sort: function (f) { return f.count || 1; } },
    { id: 'pid', label: 'PID', num: true, width: '8rem',
      value: function (f) { return f.pid ? String(f.pid) : '—'; },
      sort: function (f) { return f.pid || 0; } }
  ];

  /* Mover (2026.12.22t): shfs server-side copy generates almost
     no fanotify events, so the daemon names in-flight copies from
     shfs open fds (snap.mover.files) or reports a gap rate when
     active-but-unnamed. Rate is shfs process-level block write,
     labelled as such — never an invented per-file rate. */
  function moverRows(snap) {
    var m = snap && snap.mover;
    if (!m || !m.active) return [];
    return arr(m.files).map(function (f) {
      return { rel: f.rel, share: f.share, disks: [f.to],
        sources: ['Mover (shfs copy)'], reads: 0, writes: 0,
        dir: false, mover: true, moverFrom: f.from || '',
        moverRate: f.rate_mbs || m.rate_mbs || 0,
        aggregate: !!f.aggregate, files: f.count || f.files || 1,
        direction: 'write', last_seen: snap.time,
        _time_utc: normalizeInstantUTC(snap.time),
        _time_kind: 'capture_window',
        _window_start_utc: normalizeInstantUTC(snap.window_start),
        _window_end_utc: normalizeInstantUTC(snap.window_end) ||
          normalizeInstantUTC(snap.time),
        _window_sec: snap.window_sec,
        _correlation_id: snap.correlation_id ||
          legacyCorrelationFor(snap.time),
        _correlation_legacy: !snap.correlation_id,
        _capture_time_utc: normalizeInstantUTC(snap.time) };
    });
  }
  function moverText(snap) {
    var m = snap && snap.mover;
    if (!m || !m.active) return '';
    var rows = moverRows(snap);
    if (rows.length) {
      return rows.map(function (r) {
        return shortPath(r.rel) + ' ' +
          (r.moverFrom ? r.moverFrom + ' → ' : '→ ') + r.disks[0];
      }).join('; ') + ' · shfs block write ~' +
        fmtMBs(m.rate_mbs || 0) + ' MB/s (process-level)';
    }
    if (m.gap_mbs > 0) {
      return '~' + fmtMBs(m.gap_mbs) + ' MB/s — ' +
        (snap.capture_filenames === false ? REDACTED +
          ' (Capture filenames off)'
          : 'file unnamed (no open-fd pair this window)');
    }
    return 'Running — no copy in flight this window';
  }

  /* Array operation (parity check/sync, data rebuild/clear,
     read check): raw-sector md-driver load with no files for
     fanotify to name. The daemon reads Unraid's own resync
     state; the UI labels it wherever unattributed array load
     would otherwise look mysterious. */
  function arrayOperationText(snap) {
    var op = snap && snap.array_operation;
    if (!op || !op.label) return '';
    var pct = Math.max(0, Math.min(100, +op.percent || 0));
    return op.label + ' ' + pct.toFixed(1) + '%' +
      (op.state === 'paused' ? ' · paused' : '') +
      (op.correcting && /check/i.test(op.label)
        ? ' · correcting' : '') +
      (+op.errors > 0 ? ' · ' + op.errors + ' errors' : '');
  }

  /* Canvas graph labels get a translucent black mask behind
     the text (Jer): user color choices can put orange/grey
     labels straight over saturated bars, and contrast should
     not depend on the preset. */
  function maskedCanvasText(ctx, text, x, y, color) {
    var w = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(x - 3, y - 10, w + 6, 14);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }

  /* ---------- sparkline ---------- */
  /* Fluid width: the viewBox is a fixed coordinate space, CSS sizes
     the svg to 100% of the card's inner width, and
     preserveAspectRatio="none" stretches the history across the full
     width at any card size / window resize with no redraw. Vector
     rendering keeps it crisp at any devicePixelRatio;
     vector-effect="non-scaling-stroke" (below) keeps the line weight
     uniform despite the horizontal stretch. */
  function sparkline(history, diskName, readColor, writeColor) {
    var W = 140, H = 30;
    var pts = arr(history).map(function (h) {
      var d = (h.disks || {})[diskName];
      return d ? [d[0] || 0, d[1] || 0] : [0, 0];
    });
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '100%'); svg.setAttribute('height', H);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('preserveAspectRatio', 'none');
    if (pts.length < 2) return svg;
    var max = 1;
    pts.forEach(function (p) { max = Math.max(max, p[0], p[1]); });
    [0, 1].forEach(function (series) {
      var line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', series === 0 ? (readColor || colors.graphRead)
        : (writeColor || colors.graphWrite));
      line.setAttribute('stroke-width', '1.5');
      line.setAttribute('vector-effect', 'non-scaling-stroke');
      line.setAttribute('points', pts.map(function (p, i) {
        var x = (i / (pts.length - 1)) * (W - 2) + 1;
        var y = H - 2 - (p[series] / max) * (H - 4);
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' '));
      svg.appendChild(line);
    });
    return svg;
  }

  /* ---------- poller ---------- */
  // View-side polling only; the daemon's collection interval is
  // separate. intervalMs 0 = paused: the initial fetch still happens
  // (so a paused view has something to show), then nothing is
  // scheduled until setIntervalMs(>0) resumes with an immediate fetch.
  function poller(onSnapshot, onError, intervalMs) {
    var stopped = false, timer = null, inFlight = false;
    var lastDelivered = null;
    function deliver(snap) { lastDelivered = snap; onSnapshot(snap); }
    var interval = (intervalMs === undefined) ? POLL_MS : intervalMs;
    function schedule() {
      clearTimeout(timer);
      if (!stopped && interval > 0) timer = setTimeout(tick, interval);
    }
    function tick() {
      if (stopped || inFlight) return;
      if (document.hidden) { schedule(); return; }
      inFlight = true;
      /* Timeout: a hung state request must surface as a visible
         error with a reason, never an eternal "Loading…". */
      var ctl = (typeof AbortController !== 'undefined')
        ? new AbortController() : null;
      var killer = ctl ? setTimeout(function () { ctl.abort(); }, 5000)
                       : null;
      fetch(STATE_URL, { cache: 'no-store',
                         signal: ctl ? ctl.signal : undefined })
        .then(function (r) { return r.json().then(function (j) {
          return { ok: r.ok, body: j }; }); })
        .then(function (res) {
          if (stopped) return;
          if (res.ok && res.body && !res.body.error) {
            /* Paused with no frozen snapshot (pause was set before
               any view had data): this one fetch becomes the
               frozen snapshot every view then shares. */
            if (interval <= 0 && !loadFrozen())
              storeFrozen(res.body, new Date());
            deliver(res.body);
          }
          else onError(res.body || {});
        })
        .catch(function (e) {
          if (stopped) return;
          onError(e && e.name === 'AbortError'
            ? { error: 'timeout', detail: 'state request timed out' }
            : { error: 'network',
                detail: 'could not reach state endpoint' });
        })
        .then(function () {
          if (killer) clearTimeout(killer);
          inFlight = false; schedule();
        });
    }
    /* Opened while paused: render the shared frozen snapshot,
       never fetch a fresh window to hold. Fetch once only when
       no frozen snapshot exists yet. */
    if (interval <= 0) {
      var frozen0 = loadFrozen();
      if (frozen0) deliver(frozen0.snap); else tick();
    } else tick();
    return {
      stop: function () { stopped = true; clearTimeout(timer); },
      setIntervalMs: function (ms) {
        var wasPaused = interval <= 0;
        interval = ms;
        if (interval > 0) {
          if (wasPaused) { clearFrozen(); tick(); } else schedule();
        } else {
          clearTimeout(timer);
          /* Paused from another view: adopt its frozen snapshot
             so this view shows the same data. Paused here with
             none stored yet: freeze what is on screen. */
          var frozen = loadFrozen();
          if (frozen && frozen.snap !== lastDelivered)
            deliver(frozen.snap);
          else if (!frozen && lastDelivered)
            storeFrozen(lastDelivered, new Date());
        }
      }
    };
  }

  function diskSort(a, b) {
    function rank(n) {
      if (/^parity/.test(n)) return 0;
      if (/^disk\d+$/.test(n)) return 1;
      if (/cache|pool/.test(n)) return 2;
      if (n === 'flash') return 4;
      return 3;
    }
    var d = rank(a.device) - rank(b.device);
    return d || a.device.localeCompare(b.device, undefined, { numeric: true });
  }

  /* Natural name order (disk2 < disk10, nvme0n1 < zram0) for
     map-derived lists, so chips/rows never swap between polls
     (2026.12.23k). Defensive: daemon sorts too. */
  function naturalCmp(a, b) {
    return String(a).localeCompare(String(b), undefined,
      { numeric: true });
  }

  /* Deterministic row order: events desc, path asc as tie-break, so
     equal-activity rows don't swap places between polls. */
  function rowSort(a, b) {
    var d = ((b.reads || 0) + (b.writes || 0)) -
            ((a.reads || 0) + (a.writes || 0));
    if (d) return d;
    return a.rel < b.rel ? -1 : (a.rel > b.rel ? 1 : 0);
  }



  function pluginVersion() {
    return (window.IOLENS_CONFIG && window.IOLENS_CONFIG.version) || '';
  }
  /* Version right-justified in the Dynamix banner strip: the
     tabless layout emits an empty span.right in div.title
     immediately preceding our root. Fail-silent if that markup
     changes; toolbar fallback. */
  function showVersionInBanner(root) {
    var v = pluginVersion();
    if (!v) return;
    /* Popout windows hide the Dynamix title strip, so the
       version rides in the popout pause bar instead. */
    if (document.body &&
        document.body.classList.contains('iol-popout-page')) return;
    try {
      var node = root, title = null;
      while (node && !title) {
        var sib = node.previousElementSibling;
        while (sib && !title) {
          if (sib.matches && sib.matches('div.title')) title = sib;
          else if (sib.querySelector) {
            var inner = sib.querySelectorAll('div.title');
            if (inner.length) title = inner[inner.length - 1];
          }
          sib = sib.previousElementSibling;
        }
        node = node.parentElement;
      }
      if (!title || title.textContent.indexOf('I/O Lens') === -1) {
        // Sibling walk can miss when Dynamix wraps the banner
        // differently; fall back to any banner naming us.
        var titles = document.querySelectorAll('div.title');
        for (var i = 0; i < titles.length; i++) {
          if (titles[i].textContent.indexOf('I/O Lens') !== -1) {
            title = titles[i];
            break;
          }
        }
      }
      if (title && title.textContent.indexOf('I/O Lens') !== -1 &&
          !title.querySelector('.iol-version')) {
        var span = el('span', 'iol-version', 'v' + v);
        span.title = 'I/O Lens version ' + v;
        var right = title.querySelector('span.right');
        if (right) right.appendChild(span);
        else {
          span.style.float = 'right';
          title.appendChild(span);
        }
        return;
      }
    } catch (e) { /* fall through to toolbar */ }
    var tb = root.querySelector('.iol-toolbar');
    if (tb && !tb.querySelector('.iol-version')) {
      var s2 = el('span', 'iol-version', 'v' + v);
      s2.style.marginLeft = 'auto';
      tb.appendChild(s2);
    }
  }

  /* ================= full page ================= */
  function initFull(root) {
    if (!root) return;
    root.classList.add('iolens');
    var params = new URLSearchParams(location.search);
    var wantDisk = params.get('disk') || '';
    var wantDir = params.get('dir') || '';
    /* Section pop-out (Jer): ?popout=<section> shows only that
       section plus the minimal pause/status bar, for passive
       monitoring on a second monitor or in tiled windows.
       Accepts the short slug (disks) or the full anchor id
       (iol-disks); unknown values fall back to the full page.
       Support has no pop-out (Jer): it is the page footer, so
       ?popout=support falls back to the full page anchored at
       Support instead of a dedicated window. */
    var POPOUT_SECTIONS = {
      overview: 'iol-overview',
      settings: 'iol-settings', disks: 'iol-disks',
      reads: 'iol-reads', writes: 'iol-writes',
      'by-disk': 'iol-by-disk',
      metadata: 'iol-metadata', processes: 'iol-processes',
      smb: 'iol-smb', diagnostics: 'iol-diagnostics',
      history: 'iol-history', snapshots: 'iol-snapshots'
    };
    var popoutSlug = (params.get('popout') || '')
      .replace(/^iol-/, '');
    var popoutId = POPOUT_SECTIONS[popoutSlug] || '';
    var popoutFallbackAnchor =
      popoutSlug === 'support' ? 'iol-support' : '';
    if (popoutId) {
      root.classList.add('iol-popout');
      root.setAttribute('data-popout', popoutSlug);
      /* Body class scopes the Dynamix-chrome hiding CSS
         (UNRAID banner/nav/footer) to popout windows only;
         the full page never carries it. Fail-open: if the
         body is unreachable or Dynamix renames its chrome,
         the popout simply keeps the stock frame. */
      try {
        document.body.classList.add('iol-popout-page');
        document.documentElement.classList.add('iol-popout-page');
      } catch (e) { /* chrome stays; popout still works */ }
    }
    var lastSnap = null, scrolled = false;
    var expanded = {};
    if (wantDisk) expanded[wantDisk] = true;

    /* Refresh rate shared by all I/O Lens views (full page, tile,
       Main tab summary) via localStorage; daemon collection interval
       is separate. Steps in seconds; 0 = paused. */
    var refreshSec = storedRefreshSec();
    var lastNonZeroSec = storedRefresh('iolens.refreshSecPrev', 2) || 2;
    if (refreshSec > 0) lastNonZeroSec = refreshSec;
    var frozenInit = refreshSec === 0 ? loadFrozen() : null;
    var pausedAt = refreshSec === 0
      ? (frozenInit && frozenInit.pausedAt
          ? new Date(frozenInit.pausedAt) : new Date())
      : null;
    function isPaused() { return refreshSec === 0; }
    /* Reload fan burst (Jer): a plain page reload used to
       fire every heavyweight request at once -- Snapshots
       full-depth series, History auto-query + counts +
       graph series, the file viewer's state.json, the
       compaction report -- several PHP workers scanning in
       parallel. Non-urgent initial work now waits for idle,
       History auto-query staggers behind the Snapshots
       series, and the viewer loads only when visible. */
    function whenIdle(fn) {
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(fn, { timeout: 1500 });
      } else {
        setTimeout(fn, 100);
      }
    }

    root.textContent = '';
    var toolbar = el('div', 'iol-toolbar iol-top-toolbar');
    var pauseBtn = el('button', 'iol-pause-btn');
    pauseBtn.type = 'button';
    var refreshLabel = el('label', 'iol-refresh');
    var refreshSlider = document.createElement('input');
    refreshSlider.type = 'range';
    refreshSlider.min = '0';
    refreshSlider.max = String(REFRESH_STEPS.length - 1);
    refreshSlider.step = '1';
    refreshSlider.setAttribute('aria-label',
      'Refresh interval for all I/O Lens views in seconds; ' +
      '0 pauses updates');
    var refreshValue = el('span', 'iol-refresh-value');
    refreshLabel.appendChild(refreshSlider);
    refreshLabel.appendChild(refreshValue);
    refreshLabel.title = 'How often I/O Lens views refresh from the ' +
      'daemon snapshot — this page, the dashboard tile, and the Main ' +
      'tab summary. 0 = paused. View refresh only — the daemon keeps ' +
      'collecting at its own interval either way.';
    var status = el('span', 'iol-status', 'Waiting for first snapshot…');
    var mainLinksLabel = el('label');
    var mainLinksBox = document.createElement('input');
    mainLinksBox.type = 'checkbox'; mainLinksBox.disabled = true;
    mainLinksLabel.appendChild(mainLinksBox);
    mainLinksLabel.appendChild(document.createTextNode(
      ' Main tab READS/WRITES links (opt-in)'));
    mainLinksLabel.title = 'Adds 🔍 links beside each disk\'s ' +
      'READS/WRITES counters on the Main tab, jumping here filtered ' +
      'to that disk. Off by default because it modifies Unraid\'s ' +
      'Main tab; fail-silent if that layout changes.';
    /* Pause + status sit just above Disks (near the data view);
       View refresh slider sits beside Daemon collection
       interval in Settings. Toolbar
       remains as the version-banner fallback anchor. */
    root.appendChild(toolbar);
    showVersionInBanner(root);

    var banner = el('div', 'iol-paused-banner');
    root.appendChild(banner);
    var purgeFlash = consumePurgeFlash();
    if (purgeFlash) toast(root, purgeFlash, 5000);
    /* Daemon-down banner: shown when the state endpoint errors
       (503 daemon_not_running, timeout, or network), cleared on the
       next good snapshot. Start button posts action=start_daemon. */
    var daemonBanner = el('div', 'iol-daemon-banner');
    daemonBanner.style.display = 'none';
    var daemonBannerText = el('span');
    var startBtn = el('button', 'iol-start-btn', 'Start daemon');
    startBtn.type = 'button';
    startBtn.title = 'Start the I/O Lens daemon via its rc script.';
    daemonBanner.appendChild(daemonBannerText);
    daemonBanner.appendChild(document.createTextNode(' '));
    daemonBanner.appendChild(startBtn);
    root.appendChild(daemonBanner);
    /* Mover banner (2026.12.22u): own strip with a clear
       heading label, body text, and a stale marker. When the
       snapshot goes stale or the daemon becomes unreachable,
       the last-seen mover state is retained but marked stale
       with its last-seen time — never presented as live. */
    /* Array-operation text for the Disks graph note; the
       visible stripe lives in the Overview widget's file
       area, so no duplicate full-page banner (Jer). */
    var lastArrayText = '';
    var moverBanner = el('div', 'iol-mover-banner');
    moverBanner.style.display = 'none';
    var moverHead = el('span', 'iol-mover-head', 'Mover');
    var moverBody = el('span', 'iol-mover-body');
    var moverStale = el('span', 'iol-mover-stale');
    moverBanner.appendChild(moverHead);
    moverBanner.appendChild(moverBody);
    moverBanner.appendChild(moverStale);
    moverBanner.title = 'Named from shfs open file descriptors ' +
      '(readlink only); Mover copies generate almost no fanotify ' +
      'events. Rate is the shfs process block-write rate.';
    root.appendChild(moverBanner);
    var lastMoverText = '', lastMoverAt = null;
    function paintMover(text, stale, at) {
      if (!text) {
        moverBanner.style.display = 'none';
        moverBanner.classList.remove('iol-stale');
        return;
      }
      moverBanner.style.display = '';
      moverBanner.classList.toggle('iol-stale', !!stale);
      moverBody.textContent = text;
      moverStale.textContent = stale
        ? ' · stale — last seen ' +
          (at ? fmtTime(at) : 'unknown') +
          ' (daemon unreachable or snapshot old)'
        : '';
    }
    var daemonState = 'unknown'; // unknown | running | stopped
    var daemonDetail = '';
    /* Update lock (2026.12.22u): config GET reports
       update_in_progress while the .plg install/remove lock is
       fresh; Start/Stop/Restart/Purge disable until it clears. The
       server also refuses with 409 update_in_progress. */
    var updateInProgress = false;
    var statusValue = null, statusStartBtn = null,
        statusStopBtn = null, statusRestartBtn = null;
    var purgeBtn = null, retainedPurgeBtn = null,
        retainedAggregateBtn = null,
        updateNotice = null, dataSections = null,
        dataFileStats = null;
    function paintDaemonState() {
      var stopped = daemonState === 'stopped';
      daemonBanner.style.display = stopped ? '' : 'none';
      if (stopped) {
        daemonBannerText.textContent = '⚠️ I/O Lens daemon is ' +
          'stopped' + (daemonDetail ? ' (' + daemonDetail + ')' : '') +
          '. Start it here, or check Settings below.';
      }
      if (statusValue) {
        statusValue.textContent = daemonState === 'running'
          ? '● Running'
          : stopped ? '⚠️ Stopped' +
              (daemonDetail ? ' (' + daemonDetail + ')' : '')
          : '… Checking';
        statusValue.classList.toggle('iol-warn', stopped);
      }
      if (statusStartBtn) {
        statusStartBtn.disabled = !stopped || updateInProgress;
      }
      if (statusStopBtn) {
        statusStopBtn.disabled =
          daemonState !== 'running' || updateInProgress;
      }
      if (statusRestartBtn) {
        statusRestartBtn.disabled =
          daemonState !== 'running' || updateInProgress;
      }
      startBtn.disabled = updateInProgress;
      if (purgeBtn) {
        purgeBtn.disabled = updateInProgress || stopped;
      }
      if (retainedPurgeBtn) {
        retainedPurgeBtn.disabled = updateInProgress || stopped ||
          !(typeof retainedSnap !== 'undefined' && retainedSnap &&
            retainedSnap.bytes > 0);
      }
      if (retainedAggregateBtn) {
        retainedAggregateBtn.disabled = updateInProgress ||
          stopped || !(retainedSnap && retainedSnap.bytes > 0) ||
          retainedSnap.filenames === false;
      }
      if (updateNotice) {
        updateNotice.style.display = updateInProgress ? '' : 'none';
      }
      var rb = root.querySelector('.iol-restart-notice .iol-restart-btn');
      if (rb) rb.disabled = updateInProgress;
    }
    function setUpdateInProgress(on) {
      updateInProgress = !!on;
      paintDaemonState();
    }
    function setDaemonState(state, detail) {
      daemonState = state;
      daemonDetail = detail || '';
      paintDaemonState();
    }
    function waitForSnapshot(done) {
      var tries = 0;
      (function check() {
        fetch(STATE_URL, { cache: 'no-store' })
          .then(function (r) { return r.json().then(function (j) {
            return { ok: r.ok, body: j }; }); })
          .then(function (res) {
            if (res.ok && res.body && !res.body.error) {
              setDaemonState('running');
              if (!isPaused() || !lastSnap) render(res.body);
              done(true);
              return;
            }
            throw new Error('not yet');
          })
          .catch(function () {
            if (++tries < 20) { setTimeout(check, 1000); return; }
            done(false);
          });
      })();
    }
    function daemonAction(action, verb) {
      [startBtn, statusStartBtn, statusStopBtn, statusRestartBtn,
       purgeBtn]
        .forEach(function (b) {
          if (b) b.disabled = true;
        });
      saveConfig(root, { action: action }, function (ok, err) {
        if (!ok) {
          if (String(err).indexOf('update_in_progress') !== -1) {
            setUpdateInProgress(true);
            toast(root, 'Update in progress — try again when ' +
              'it finishes', 4000);
            return;
          }
          paintDaemonState();
          toast(root, verb + ' failed: ' + err, 4000);
          return;
        }
        if (action === 'stop_daemon') {
          /* rc stop removes the RAM snapshot, so polls now
             503 and the banner/tile show the stopped state;
             paint it immediately rather than waiting. */
          setDaemonState('stopped');
          toast(root, 'Daemon stopped — disk activity ' +
            'monitoring has ceased until it is started again',
            5000);
          return;
        }
        toast(root, 'Daemon ' + verb.toLowerCase() + 'ing…');
        waitForSnapshot(function (seen) {
          paintDaemonState();
          toast(root, seen ? 'Daemon running'
            : verb + ' sent; snapshot not seen yet', seen ? 2500 : 4000);
        });
      });
    }
    startBtn.addEventListener('click', function () {
      daemonAction('start_daemon', 'Start');
    });
    /* Stop confirmation (2026.12.23p): a real dialog so Cancel
       is the default (focused) choice — window.confirm cannot
       guarantee that. Esc / backdrop click also cancel. */
    function confirmStopDaemon() {
      var overlay = el('div', 'iol-dialog-overlay');
      var box = el('div', 'iol-dialog');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'iol-stop-title');
      box.setAttribute('aria-describedby', 'iol-stop-body');
      var title = el('div', 'iol-dialog-title',
        'Stop the I/O Lens daemon?');
      title.id = 'iol-stop-title';
      var body = el('p', 'iol-dialog-body',
        'If the daemon is stopped, disk activity monitoring ' +
        'will cease and I/O Lens will not function properly ' +
        'until it is started again.');
      body.id = 'iol-stop-body';
      var row = el('div', 'iol-dialog-row');
      var cancelBtn = el('button', 'iol-dialog-cancel', 'Cancel');
      cancelBtn.type = 'button';
      var stopBtn = el('button', 'iol-dialog-stop', 'Stop daemon');
      stopBtn.type = 'button';
      row.appendChild(cancelBtn);
      row.appendChild(stopBtn);
      box.appendChild(title);
      box.appendChild(body);
      box.appendChild(row);
      overlay.appendChild(box);
      function close() {
        document.removeEventListener('keydown', onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (statusStopBtn) statusStopBtn.focus();
      }
      function onKey(ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); close(); }
        if (ev.key === 'Tab') {
          /* Keep focus inside the two-button dialog. */
          ev.preventDefault();
          (document.activeElement === cancelBtn
            ? stopBtn : cancelBtn).focus();
        }
      }
      cancelBtn.addEventListener('click', close);
      overlay.addEventListener('click', function (ev) {
        if (ev.target === overlay) close();
      });
      stopBtn.addEventListener('click', function () {
        close();
        daemonAction('stop_daemon', 'Stop');
      });
      document.addEventListener('keydown', onKey, true);
      root.appendChild(overlay);
      cancelBtn.focus();
    }

    /* Collapsible sections (Jer P1): the whole header row
       (icon + title + chevron) is one native <button> with
       aria-expanded; open/closed persisted in flash config
       section_states. Support is always open (no toggle).
       Deep-link anchors auto-open their target
       (applySectionStates + hash handling) without rewriting
       the saved preference. */
    var sectionStates = {};
    var sectionEls = {};
    function paintSection(id) {
      var rec = sectionEls[id];
      if (!rec) return;
      /* Popout mode: only the target section shows, always
         expanded; every other section's heading, provenance,
         and body hide regardless of saved collapse state. */
      var hiddenByPopout = !!popoutId && popoutId !== id;
      var closed = !hiddenByPopout && popoutId !== id &&
        rec.collapsible && sectionStates[id] === 'closed';
      if (rec.btn) {
        rec.btn.setAttribute('aria-expanded',
          closed ? 'false' : 'true');
        var stateSuffix = rec.stateText
          ? ', currently ' + rec.stateText : '';
        rec.btn.setAttribute('aria-label',
          (closed ? 'Expand ' : 'Collapse ') + rec.title +
          stateSuffix);
        rec.btn.title = (closed ? 'Expand ' : 'Collapse ') +
          rec.title + stateSuffix;
      }
      if (rec.chevron) {
        rec.chevron.textContent = closed ? '▸' : '▾';
      }
      if (rec.h) {
        rec.h.style.display = hiddenByPopout ? 'none' : '';
      }
      if (rec.prov) {
        rec.prov.style.display =
          (hiddenByPopout || closed) ? 'none' : '';
      }
      rec.holder.style.display =
        (hiddenByPopout || closed) ? 'none' : '';
    }
    /* Section header counts (Jer): "(x in range)" beside
       Disks/Reads/Writes/By disk/Metadata/Processes/SMB/
       History so a collapsed section still says whether
       anything inside is worth opening. Counts follow the
       active selection/filter, or the live window.
       Diagnostics is deliberately excluded: it always stays
       lit because it also carries plugin/mount state that is
       not an event count. */
    var SECTION_COUNT_IDS = {
      'iol-disks': true, 'iol-reads': true,
      'iol-writes': true, 'iol-by-disk': true,
      'iol-metadata': true, 'iol-processes': true,
      'iol-smb': true,
      'iol-history': true
    };
    function setSectionCount(id, count, complete) {
      var rec = sectionEls[id];
      if (!rec || !rec.countEl) return;
      var n = Math.max(0, Math.floor(+count || 0));
      var text = '(' + (complete === false ? '≥' : '') +
        n + ' in range)';
      rec.countEl.textContent = text;
      rec.countEl.setAttribute('aria-label',
        text.slice(1, -1));
      rec.countEl.title = rec.title + ': ' + text.slice(1, -1) +
        (complete === false
          ? ' (partial scan: lower bound)' : '');
      rec.stateText = text.slice(1, -1);
      if (rec.h) {
        rec.h.classList.toggle('iol-section-empty', n === 0);
      }
      paintSection(id);
    }
    function updateSectionCounts(counts) {
      Object.keys(counts || {}).forEach(function (id) {
        var v = counts[id];
        if (v && typeof v === 'object') {
          setSectionCount(id, v.count, v.complete);
        } else {
          setSectionCount(id, v, true);
        }
      });
    }
    /* Deep-link anchor scrolling (Jer: #iol-support landed
       nowhere). The sections are built by JS after the browser
       has already tried its native hash jump, and the page
       keeps changing height above the target afterwards:
       config arrives async and applies saved collapse states,
       the first snapshot fills every table/graph, and landing
       on Support makes History visible, whose
       auto-query then expands above Support. A single
       scrollIntoView 50ms after the first render therefore
       lands at a scroll offset the layout immediately
       outgrows. Instead, arm a bounded settle watcher that
       re-checks the target's position for a few seconds and
       corrects drift, re-armed when config and the first
       snapshot land. Any sign the user is driving (wheel,
       touch, navigation keys, pointer, or a scroll position
       away from the target) cancels it, and a cancelled
       anchor is not re-armed by late config/snapshot
       arrivals — only a fresh hashchange or anchor click
       forces it again. */
    var anchorScrollId = '';
    var anchorScrollCancelledId = '';
    var anchorScrollToken = 0;
    var anchorScrollTimers = [];
    var anchorScrollAttemptAt = 0;
    function hashAnchorId() {
      if (popoutId) return '';
      var raw = location.hash && location.hash.length > 1
        ? location.hash.slice(1) : '';
      if (!raw) return popoutFallbackAnchor;
      try { return decodeURIComponent(raw); }
      catch (e) { return raw; }
    }
    function anchorTarget(id) {
      var rec = sectionEls[id];
      if (rec) return rec.h || rec.btn;
      return document.getElementById(id);
    }
    function openAnchorSection(id) {
      /* Settings subsections live inside Settings: open the
         parent too, or the target stays display:none. */
      if (id.indexOf('iol-settings-') === 0 &&
          sectionEls['iol-settings']) {
        sectionStates['iol-settings'] = 'open';
        paintSection('iol-settings');
      }
      if (sectionEls[id] && sectionEls[id].collapsible) {
        sectionStates[id] = 'open';
        paintSection(id);
      }
    }
    function cancelAnchorScroll(byUser) {
      if (byUser && anchorScrollId) {
        anchorScrollCancelledId = anchorScrollId;
      }
      anchorScrollToken++;
      anchorScrollTimers.forEach(clearTimeout);
      anchorScrollTimers = [];
      anchorScrollId = '';
    }
    function anchorDesiredY(target) {
      var rect = target.getBoundingClientRect();
      var y = window.scrollY ||
        document.documentElement.scrollTop || 0;
      var margin = 76;
      try {
        var parsed = parseFloat(
          window.getComputedStyle(target).scrollMarginTop);
        /* Floor at the sticky-bar clearance: before our CSS
           applies, computed scroll-margin reads 0. */
        if (isFinite(parsed)) margin = Math.max(margin, parsed);
      } catch (e) { /* keep the CSS default */ }
      var docHeight = Math.max(
        document.documentElement.scrollHeight || 0,
        document.body ? document.body.scrollHeight || 0 : 0);
      var maxY = Math.max(0,
        docHeight - (window.innerHeight || 0));
      return Math.min(maxY, Math.max(0, rect.top + y - margin));
    }
    function attemptAnchorScroll(token, id) {
      if (token !== anchorScrollToken ||
          hashAnchorId() !== id) return;
      openAnchorSection(id);
      var target = anchorTarget(id);
      if (!target) return;
      var desired = anchorDesiredY(target);
      var y = window.scrollY ||
        document.documentElement.scrollTop || 0;
      anchorScrollAttemptAt = Date.now();
      if (Math.abs(y - desired) > 2) {
        /* scrollTo with the computed sticky offset, rather
           than scrollIntoView alone, so the heading clears
           Dynamix's sticky tab bar even if the scroll-margin
           CSS has not applied yet. */
        window.scrollTo({ top: desired, left: 0,
          behavior: 'auto' });
      }
    }
    function scheduleAnchorScroll(force) {
      if (popoutId) return;
      var id = hashAnchorId();
      if (!id || !sectionEls[id] || !anchorTarget(id)) {
        cancelAnchorScroll(false);
        return;
      }
      if (!force && id === anchorScrollCancelledId) return;
      if (force) anchorScrollCancelledId = '';
      cancelAnchorScroll(false);
      anchorScrollId = id;
      openAnchorSection(id);
      var token = anchorScrollToken;
      [0, 50, 150, 350, 700, 1200, 2000, 3200, 5000]
        .forEach(function (delay, i, delays) {
          anchorScrollTimers.push(setTimeout(function () {
            attemptAnchorScroll(token, id);
            if (i === delays.length - 1 &&
                token === anchorScrollToken) {
              anchorScrollId = '';
              anchorScrollTimers = [];
            }
          }, delay));
        });
    }
    ['wheel', 'touchmove', 'pointerdown'].forEach(
      function (type) {
        window.addEventListener(type, function () {
          if (anchorScrollId) cancelAnchorScroll(true);
        }, { passive: true });
      });
    window.addEventListener('keydown', function (ev) {
      if (!anchorScrollId) return;
      var t = ev.target;
      var tag = t && t.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' ||
          tag === 'TEXTAREA' || (t && t.isContentEditable)) {
        return;
      }
      if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp',
           'ArrowDown', ' '].indexOf(ev.key) !== -1) {
        cancelAnchorScroll(true);
      }
    });
    window.addEventListener('scroll', function () {
      /* A scroll position away from the target shortly after
         our own correction means the user grabbed the
         scrollbar (no wheel/pointer event reaches us).
         Layout shifts alone do not fire this with an
         off-target position: scroll anchoring moves scrollY
         and the desired position together. */
      if (!anchorScrollId ||
          Date.now() - anchorScrollAttemptAt < 150) return;
      var target = anchorTarget(anchorScrollId);
      if (!target) return;
      var y = window.scrollY ||
        document.documentElement.scrollTop || 0;
      if (Math.abs(y - anchorDesiredY(target)) > 4) {
        cancelAnchorScroll(true);
      }
    }, { passive: true });
    window.addEventListener('resize', function () {
      if (anchorScrollId) scheduleAnchorScroll(false);
    });
    window.addEventListener('load', function () {
      if (anchorScrollId) scheduleAnchorScroll(false);
    });
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () {
        if (anchorScrollId) scheduleAnchorScroll(false);
      }).catch(function () { /* fonts are best-effort */ });
    }
    /* Same-page anchor clicks (including re-clicking the
       current hash, which fires no hashchange). The click
       lands after the pointerdown cancel above, so force. */
    root.addEventListener('click', function (ev) {
      var a = ev.target && ev.target.closest
        ? ev.target.closest('a[href^="#"]') : null;
      if (!a) return;
      var id = a.getAttribute('href').slice(1);
      if (id && sectionEls[id] && anchorTarget(id)) {
        setTimeout(function () {
          scheduleAnchorScroll(true);
        }, 0);
      }
    });
    /* Pop-out URL/window: minimal browser chrome like the
       built-in Terminal window. Browsers may retain an address
       bar for security; popup=yes plus the toolbar/menubar/
       location/status switches ask for the smallest chrome
       allowed. disk/dir ride along only where they steer the
       section (disks, reads, writes, by-disk). */
    function popoutUrl(id) {
      var slug = id.replace(/^iol-/, '');
      var q = new URLSearchParams();
      q.set('popout', slug);
      if (wantDisk && (slug === 'disks' || slug === 'reads' ||
          slug === 'writes' || slug === 'by-disk')) {
        q.set('disk', wantDisk);
        if (wantDir) q.set('dir', wantDir);
      }
      return FULL_URL + '?' + q.toString();
    }
    function fullPageUrl(id) {
      var q = new URLSearchParams();
      if (wantDisk) {
        q.set('disk', wantDisk);
        if (wantDir) q.set('dir', wantDir);
      }
      var qs = q.toString();
      return FULL_URL + (qs ? '?' + qs : '') + '#' + id;
    }
    var POPOUT_SIZES = {
      overview: [780, 560],
      settings: [980, 920], disks: [1240, 880],
      reads: [1120, 820], writes: [1120, 820],
      'by-disk': [1120, 860], history: [1180, 880],
      metadata: [1120, 820], processes: [1120, 820],
      smb: [1120, 820], diagnostics: [1040, 860],
      snapshots: [1180, 640]
    };
    function openPopout(id, title) {
      var slug = id.replace(/^iol-/, '');
      var size = POPOUT_SIZES[slug] || [1100, 820];
      var availW = (window.screen && screen.availWidth) || size[0];
      var availH = (window.screen && screen.availHeight) || size[1];
      var w = Math.min(size[0], availW);
      var hgt = Math.min(size[1], availH);
      var features = 'popup=yes,toolbar=no,menubar=no,' +
        'location=no,status=no,scrollbars=yes,resizable=yes' +
        ',width=' + w + ',height=' + hgt;
      var win = window.open(popoutUrl(id),
        'iolens-popout-' + slug, features);
      if (win) { win.focus(); return; }
      toast(root, 'Pop-out blocked by the browser; allow ' +
        'pop-ups for this site to open ' + title +
        ' in a new window.', 5000);
    }
    function saveSectionStates() {
      var value = Object.keys(sectionStates).filter(function (k) {
        return !!sectionEls[k] && sectionEls[k].collapsible;
      }).sort().map(function (k) {
        return k + ':' + sectionStates[k];
      }).join(';');
      postConfig({ section_states: value }).catch(function () {
        toast(root, 'Save failed: section state');
      });
    }
    function applySectionStates(value) {
      String(value || '').split(';').forEach(function (entry) {
        var m = /^(iol-[a-z-]+):(open|closed)$/.exec(entry.trim());
        if (m) sectionStates[m[1]] = m[2];
      });
      /* Anchor deep link auto-opens its target for this view
         (without rewriting the saved preference). */
      var hash = hashAnchorId();
      if (hash) openAnchorSection(hash);
      if (wantDisk) sectionStates['iol-by-disk'] = 'open';
      if (popoutId) sectionStates[popoutId] = 'open';
      Object.keys(sectionEls).forEach(paintSection);
    }
    window.addEventListener('hashchange', function () {
      if (popoutId) return;
      var hash = hashAnchorId();
      if (!hash) {
        cancelAnchorScroll(false);
        anchorScrollCancelledId = '';
        return;
      }
      openAnchorSection(hash);
      scheduleAnchorScroll(true);
    });
    function section(title, prov, id, iconSvg, collapsible, popout) {
      var h = el('h3', 'iol-section-h iol-section-head');
      if (id) {
        h.id = id;
        h.setAttribute('data-iol-section', id);
      }
      var btn = null;
      var chevron = null;
      var head = h;
      if (id && collapsible !== false) {
        btn = el('button', 'iol-section-toggle');
        btn.type = 'button';
        btn.setAttribute('aria-expanded', 'true');
        btn.setAttribute('aria-controls', id + '-body');
        btn.setAttribute('aria-label', 'Collapse ' + title);
        h.appendChild(btn);
        head = btn;
      }
      if (iconSvg) {
        var ic = el('span', 'iol-section-icon');
        ic.innerHTML = iconSvg;
        head.appendChild(ic);
      }
      head.appendChild(el('span', 'iol-section-title', title));
      var countEl = null;
      if (id && SECTION_COUNT_IDS[id]) {
        countEl = el('span', 'iol-section-count',
          '(0 in range)');
        countEl.setAttribute('aria-label', '0 in range');
        head.appendChild(countEl);
        h.classList.add('iol-section-empty');
      }
      if (btn) {
        chevron = el('span', 'iol-section-chevron', '▾');
        chevron.setAttribute('aria-hidden', 'true');
        btn.appendChild(chevron);
      }
      /* Pop-out button at the right of the title, a sibling of
         the collapse toggle (never nested) so activating it
         cannot toggle the section. Inside a popout window no
         section carries one (Jer): a popped-out section cannot
         be popped out again, and the way back is the OPEN
         FULL PAGE link in the popout pause bar. */
      var popBtn = null;
      if (id && popoutId === id) {
        document.title = 'I/O Lens — ' + title;
      }
      if (id && popout !== false && !popoutId) {
        popBtn = el('button', 'iol-section-popout');
        popBtn.type = 'button';
        popBtn.innerHTML =
          '<svg viewBox="0 0 24 24" fill="none" ' +
          'stroke="currentColor" stroke-width="2" ' +
          'stroke-linecap="round" stroke-linejoin="round" ' +
          'aria-hidden="true">' +
          '<path d="M14 4h6v6"/><path d="M20 4 11 13"/>' +
          '<path d="M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6' +
          'a1 1 0 0 1 1-1h6"/></svg>';
        var popLabel = 'Open ' + title + ' in new window';
        popBtn.setAttribute('aria-label', popLabel);
        popBtn.title = popLabel;
        popBtn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          openPopout(id, title);
        });
        h.appendChild(popBtn);
      }
      root.appendChild(h);
      var provEl = prov ? el('p', 'iol-prov', prov) : null;
      if (provEl) {
        if (id) provEl.setAttribute('data-iol-section', id);
        root.appendChild(provEl);
      }
      var holder = el('div');
      if (id) {
        holder.id = id + '-body';
        holder.setAttribute('data-iol-section', id);
      }
      root.appendChild(holder);
      if (id) {
        sectionEls[id] = {
          btn: btn, chevron: chevron, prov: provEl, h: h,
          holder: holder, title: title, popBtn: popBtn,
          countEl: countEl, stateText: countEl
            ? '0 in range' : '',
          collapsible: collapsible !== false
        };
        if (btn) {
          btn.addEventListener('click', function () {
            /* The popout target stays expanded; collapsing it
               would also poison the saved full-page state. */
            if (popoutId === id) return;
            if (anchorScrollId === id) cancelAnchorScroll(true);
            sectionStates[id] =
              sectionStates[id] === 'closed' ? 'open' : 'closed';
            paintSection(id);
            saveSectionStates();
          });
        }
        paintSection(id);
      }
      return holder;
    }
    function sectionIcon(paths) {
      return '<svg viewBox="0 0 64 64" fill="none" ' +
        'stroke="currentColor" stroke-width="3.4" ' +
        'stroke-linecap="round" stroke-linejoin="round" ' +
        'aria-hidden="true">' + paths + '</svg>';
    }
    var ICONS = {
      overview: sectionIcon(
        '<rect x="8" y="10" width="48" height="34" rx="5"/>' +
        '<path d="M16 34 h8 l4-10 7 18 5-8 h8"/>' +
        '<path d="M22 54 h20"/>'),
      settings: sectionIcon(
        '<circle cx="32" cy="32" r="8"/>' +
        '<path stroke-width="6" d="M32 10 v8 M32 46 v8 M10 32 h8 ' +
        'M46 32 h8 M16.5 16.5 l5.5 5.5 M42 42 l5.5 5.5 ' +
        'M47.5 16.5 L42 22 M22 42 l-5.5 5.5"/>'),
      disks: sectionIcon(
        '<ellipse cx="32" cy="16" rx="22" ry="8"/>' +
        '<path d="M10 16 v16 c0 4.4 9.9 8 22 8 s22-3.6 22-8 V16"/>' +
        '<path d="M10 32 v16 c0 4.4 9.9 8 22 8 s22-3.6 22-8 V32"/>'),
      reads: sectionIcon(
        '<path d="M32 42 V8 M18 22 l14-14 14 14"/>' +
        '<path d="M10 52 h44"/>'),
      writes: sectionIcon(
        '<path d="M32 8 v34 M18 28 l14 14 14-14"/>' +
        '<path d="M10 52 h44"/>'),
      byDisk: sectionIcon(
        '<rect x="8" y="10" width="20" height="20" rx="4"/>' +
        '<rect x="36" y="10" width="20" height="20" rx="4"/>' +
        '<rect x="8" y="38" width="20" height="18" rx="4"/>' +
        '<rect x="36" y="38" width="20" height="18" rx="4"/>' +
        '<circle cx="18" cy="20" r="3" fill="currentColor" stroke="none"/>' +
        '<circle cx="46" cy="47" r="3" fill="currentColor" stroke="none"/>'),
      metadata: sectionIcon(
        '<path d="M10 10 h24 l20 20 -24 24 -20-20 Z"/>' +
        '<circle cx="21" cy="21" r="4"/>'),
      processes: sectionIcon(
        '<rect x="18" y="18" width="28" height="28" rx="4"/>' +
        '<rect x="27" y="27" width="10" height="10"/>' +
        '<path d="M24 18 V8 M32 18 V8 M40 18 V8 M24 56 v-10 ' +
        'M32 56 v-10 M40 56 v-10 M18 24 H8 M18 32 H8 M18 40 H8 ' +
        'M56 24 h-10 M56 32 h-10 M56 40 h-10"/>'),
      smb: sectionIcon(
        '<path d="M8 18 a4 4 0 0 1 4-4 h12 l6 8 h22 a4 4 0 0 1 4 4 ' +
        'v22 a4 4 0 0 1-4 4 H12 a4 4 0 0 1-4-4 Z"/>' +
        '<path d="M8 30 h48"/>'),
      diagnostics: sectionIcon(
        '<rect x="8" y="10" width="48" height="44" rx="6"/>' +
        '<path d="M14 34 h10 l5-12 8 22 5-10 h8"/>'),
      retained: sectionIcon(
        '<path d="M10 14 h44 v36 H10 Z"/>' +
        '<path d="M10 24 h44 M20 14 v36 M20 34 h24 M20 43 h16"/>'),
      filter: sectionIcon(
        '<path d="M10 12 h44 L38 34 v16 l-12 6 V34 Z"/>')
    };
    /* Overview: the dashboard/Main summary widget at the top
       of the full Settings page, so the at-a-glance answer is
       here without leaving for Dashboard or Main. It is a
       normal section, so it collapses, persists, deep-links
       (#iol-overview), and pops out (?popout=overview) as a
       minimal monitoring window whose footer links tie back
       to the full page sections. */
    var overviewHolder = section('Overview',
      'The dashboard widget, live: per-disk share of current ' +
      'I/O, top attributed files, array-operation state, and ' +
      'footer links into the full page. Pop it out for a ' +
      'minimal monitoring window.',
      'iol-overview', ICONS.overview);
    var overviewTile = el('div', 'iol-overview-tile');
    overviewHolder.appendChild(overviewTile);
    initTile(overviewTile, { overview: true });
    var diskHolder = section('Disks',
      'Measured — /proc/diskstats deltas. Time is the capture window. Click a card to graph it; ' +
      'click the only selected card again to graph all disks in the current set. ' +
      'Ctrl/cmd+click toggles disks, shift+click selects a range. ' +
      'Read / write over the daemon history ring (Settings colors, ' +
      'hue-shifted per additional disk so lines stay distinct).',
      'iol-disks', ICONS.disks);
    var readsHolder = section('Heaviest reads',
      'Attributed — fanotify/smbstatus join. Each row aggregates ' +
      'the same file/share/disk/source across the capture windows ' +
      'in the selected range or filter (Windows shows how many; ' +
      'live view is one window), so Read events is a range total. ' +
      'History Reads instead shows one raw row per capture window. ' +
      'Events are not bytes; see Processes for measured rates. ' +
      'Click any table column header to sort by it, again to ' +
      'invert; the choice is remembered.', 'iol-reads', ICONS.reads);
    var writesHolder = section('Heaviest writes',
      'Attributed — fanotify/smbstatus join. Each row aggregates ' +
      'the same file/share/disk/source across the capture windows ' +
      'in the selected range or filter (Windows shows how many; ' +
      'live view is one window), so Write events is a range total. ' +
      'History Writes instead shows one raw row per capture window. ' +
      'Events are not bytes; see Processes for measured rates.',
      'iol-writes', ICONS.writes);
    var byDiskHolder = section('By disk',
      'Attributed — same aggregated rows as Heaviest reads/writes, ' +
      'grouped by the disk(s) they touched; Windows is the number ' +
      'of capture windows summed into each row. History shows the ' +
      'raw per-capture rows behind those totals. A directory ' +
      'browse can touch every disk at once.', 'iol-by-disk', ICONS.byDisk);
    var metaHolder = section('Metadata events',
      'Measured — Time is event receipt time. Fanotify directory-entry events at the disk layer: ' +
      'renames (old and new name in separate columns), ' +
      'creates, deletes, most recent first. ' +
      'Share operations report source “shfs (share)”. Metadata is ' +
      'not byte I/O, so these never enter the heaviest lists above.',
      'iol-metadata', ICONS.metadata);
    var procHolder = section('Processes',
      'Measured — Time is the capture window. /proc/<pid>/io deltas for processes seen touching files. ' +
      'Syscall bytes (Read/Write) vs block-device bytes (Block R/W).', 'iol-processes', ICONS.processes);
    var smbHolder = section('SMB open files',
      'Measured — Time is the capture window. smbstatus --json. The reliable client attribution when ' +
      'async SMB writes produce no fanotify accessor event.', 'iol-smb', ICONS.smb);
    var diagHolder = section('Diagnostics',
      'Measured — daemon counters for this window, grouped so the ' +
      'numbers can be read (and copied) without word salad.',
      'iol-diagnostics', ICONS.diagnostics);
    /* History sits below Diagnostics and above Support
       (Jer): RAM last hour always, plus opt-in Extended
       History storage when it has actually accumulated. */
    var retainedHolder = section('History',
      'RAM last hour always; longer ranges use opt-in Extended ' +
      'History storage on a cache pool when enough has actually ' +
      'been persisted. Queried server-side so multi-day ranges ' +
      'are never loaded into the browser at once. Provenance ' +
      'follows the selected ' +
      'table (disk/process/SMB measured, file rows attributed). ' +
      'Correlation comes first, then one Time column: event ' +
      'receipt for Metadata, capture window for every other ' +
      'table, with capture provenance in the Time tooltip. ' +
      'History rows are raw per-capture records; Heaviest ' +
      'reads/writes aggregate those rows across the selected ' +
      'range/filter and show the summed capture-window count ' +
      'in Windows.',
      'iol-history', ICONS.retained);
    var supportIcon =
      '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" ' +
      'stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" ' +
      'aria-hidden="true">' +
      '<polygon points="32,4 35.2,12.2 44,12.6 37.2,18 39.4,26.5 ' +
      '32,21.8 24.6,26.5 26.8,18 20,12.6 28.8,12.2" ' +
      'fill="currentColor" stroke="none"/>' +
      '<path d="M14 10 v6 M11 13 h6 M50 8 v6 M47 11 h6"/>' +
      '<path d="M6 40 L16 40 C22 48 32 52 42 48 L56 40 ' +
      'C59 38 57 33 53 34 L40 38 L50 28 C52 25 48 22 45 24 ' +
      'L30 34 C24 31 18 32 14 36 L6 36 Z"/>' +
      '<path d="M6 36 V52 M14 36 V50"/></svg>';
    /* Footer rule (Jer): Support reads as the page footer, set
       off from the data sections above it by a subtle rule.
       Full page only; popout windows start clean. */
    if (!popoutId) {
      var supportRule = el('hr', 'iol-support-rule');
      supportRule.setAttribute('aria-hidden', 'true');
      root.appendChild(supportRule);
    }
    var supportHolder = section('Support',
      'I/O Lens is free and open source, entirely optional to ' +
      'support, and nothing is gated.', 'iol-support', supportIcon,
      false, false);
    var supportP = el('p', 'iol-support-body');
    supportP.appendChild(document.createTextNode(
      'If it helped you find what was grinding your disks, ' +
      'you can chip in toward development, or toward our ' +
      'family as we care for our daughter through Functional ' +
      'Neurological Disorder (FND), at '));
    var supportA = el('a', '', 'the support page');
    supportA.href = 'https://jerisbrisk.github.io/unraid-io-lens/support/';
    supportA.target = '_blank';
    supportA.rel = 'noopener noreferrer';
    supportP.appendChild(supportA);
    supportP.appendChild(document.createTextNode(
      '. If money is tight, sharing I/O Lens with another ' +
      'Unraid user and sharing '));
    var gofundmeA = el('a', '', 'Elly\'s GoFundMe');
    gofundmeA.href =
      'https://www.gofundme.com/f/help-elly-fight-sudden-dystonia-and-fnd';
    gofundmeA.target = '_blank';
    gofundmeA.rel = 'noopener noreferrer';
    supportP.appendChild(gofundmeA);
    supportP.appendChild(document.createTextNode(
      ' are both great ways to help. Bug reports and kind ' +
      'words are always appreciated.'));
    supportHolder.appendChild(supportP);
    var readsTable = makeTable('Heaviest reads', fileColumns('read'), 'reads');
    var writesTable = makeTable('Heaviest writes', fileColumns('write'), 'writes');
    var metaTable = makeTable('Metadata events', metaColumns(false), 'meta');
    var procTable = makeTable('Processes', procColumns, 'proc');
    var smbTable = makeTable('SMB open files', smbColumns, 'smb');
    readsHolder.appendChild(readsTable);
    writesHolder.appendChild(writesTable);
    metaHolder.appendChild(metaTable);
    procHolder.appendChild(procTable);
    smbHolder.appendChild(smbTable);

    /* ---- extended history explorer ----
       Server-side cursor query against config.php
       action=retained_query. The browser only ever holds one
       page for viewing; export walks cursor pages under explicit
       row/byte/page bounds and warns on truncated scans. */
    /* Graph type is shared by the per-disk graph and Extended
       history (flash config graph_type): one preference, two
       selectors kept in sync by setGraphType below. Declared
       here because the History selector is built
       before the per-disk graph panel. */
    var GRAPH_TYPES = [
      ['lines', 'Lines (jagged)'],
      ['smooth', 'Lines (smoothed)'],
      ['bars', 'Stacked bars'],
      ['area', 'Stacked area']
    ];
    var graphType = 'lines';
    var purgeGateAtLoad = purgeGateActive();
    var retainedExplorer = {
      rows: [], columns: [],
      stack: [], loading: false, queried: false, canQuery: false,
      seq: 0, pendingQuery: null,
      exporting: false, exportCancel: false, exportSeq: 0,
      purgedAwaitingEmpty: purgeGateAtLoad,
      scannedRecords: 0, scannedBytes: 0, truncated: false,
      preset: '1h', presetSeconds: 3600,
      source: 'ram', presetAvailability: {},
      extendedSpanSec: 0,
      autoQueried: purgeGateAtLoad,
      page: 1, totalRows: 0, totalPages: 1,
      sort: { col: 'time', dir: 1 }, complete: true,
      columnsTable: null, columnsKey: '', detailCounts: null,
      tableCounts: null, tableCountsComplete: true,
      tableCountsKey: '', pendingCountsKey: '',
      sortTruncated: false,
      hasData: false, graphSeries: [], graphMeta: null,
      graphLoading: false, graphError: '', graphSeq: 0,
      graphKey: '', graphHover: -1, graphGeom: null,
      graphDeferrableOnce: false, graphRetryTimer: null,
      graphRetryCount: 0,
      graphColorKey: '', graphFocused: false,
      graphDrag: null, graphSelection: null
    };
    /* Indexing progress (RAM + Extended): daemon stats when
       present, derived sealed/indexed counts otherwise. The
       active segment is never indexed (it scans live), so
       percent covers sealed segments only; refused/scan-only
       segments are excluded from the denominator and named
       separately. ETA is shown only when the daemon reports
       one from measured build rate. */
    var indexProgressState = null;
    function indexNum(stats, names) {
      for (var i = 0; i < names.length; i++) {
        if (stats && typeof stats[names[i]] === 'number' &&
            isFinite(stats[names[i]])) return stats[names[i]];
      }
      return null;
    }
    function indexStoreModel(label, stats) {
      if (!stats) return null;
      /* Daemon nests progress as index_progress; older
         snapshots carry only segments/indexed_segments. */
      var progress = stats.index_progress || stats;
      stats = Object.assign({}, stats, progress);
      var segments = indexNum(stats, ['segments']) || 0;
      var indexed = indexNum(stats, ['indexed_segments']) || 0;
      var sealed = indexNum(stats, ['sealed_segments',
        'index_sealed_segments']);
      if (sealed === null) {
        sealed = Math.max(0, segments - (segments > 0 ? 1 : 0));
      }
      var refused = indexNum(stats, ['refused_segments',
        'index_refused_segments',
        'index_scan_only_segments']) || 0;
      var remaining = indexNum(stats,
        ['remaining_segments', 'index_remaining_segments']);
      if (remaining === null) {
        remaining = Math.max(0, sealed - indexed - refused);
      }
      var indexedBytes = indexNum(stats,
        ['indexed_segment_bytes', 'index_indexed_bytes']);
      var remainingBytes = indexNum(stats,
        ['remaining_segment_bytes',
         'index_remaining_segment_bytes']);
      var sealedBytes = indexNum(stats,
        ['sealed_segment_bytes', 'index_total_segment_bytes']);
      if (remainingBytes === null && sealedBytes !== null &&
          indexedBytes !== null) {
        remainingBytes = Math.max(0,
          sealedBytes - indexedBytes);
      }
      var indexedRecords = indexNum(stats,
        ['indexed_records', 'index_indexed_records']);
      var remainingRecords = indexNum(stats,
        ['remaining_records', 'index_remaining_records']);
      var sealedRecords = indexNum(stats,
        ['sealed_records', 'index_total_records']);
      if (remainingRecords === null &&
          sealedRecords !== null && indexedRecords !== null) {
        remainingRecords = Math.max(0,
          sealedRecords - indexedRecords);
      }
      var eligible = indexed + remaining;
      var percent = indexNum(stats, ['percent']);
      if (percent !== null) {
        /* daemon percent is indexed/sealed */
      } else if (indexedBytes !== null &&
          remainingBytes !== null &&
          indexedBytes + remainingBytes > 0) {
        percent = 100 * indexedBytes /
          (indexedBytes + remainingBytes);
      } else if (eligible > 0) {
        percent = 100 * indexed / eligible;
      } else {
        percent = 100;
      }
      return { label: label, segments: segments,
        sealed: sealed, indexed: indexed,
        remaining: remaining, refused: refused,
        eligible: eligible, percent: percent,
        indexedBytes: indexedBytes,
        remainingBytes: remainingBytes,
        indexedRecords: indexedRecords,
        remainingRecords: remainingRecords,
        queued: indexNum(stats, ['queued_segments',
          'index_queued_segments']) || 0,
        building: !!(stats.building || stats.index_building),
        deferred: !!stats.deferred,
        etaSec: indexNum(stats, ['eta_seconds',
          'index_eta_sec']),
        complete: remaining <= 0 };
    }
    function indexProgressModel(snap) {
      if (!snap) return null;
      var stores = [];
      var ram = indexStoreModel('RAM', snap.ram_history);
      if (ram) stores.push(ram);
      var ext = indexStoreModel('Extended History',
        snap.retained);
      if (ext && (ext.segments > 0 || ext.sealed > 0 ||
          (snap.retained && snap.retained.enabled))) {
        stores.push(ext);
      }
      if (!stores.length) return null;
      var total = { label: 'All history', segments: 0,
        sealed: 0, indexed: 0, remaining: 0, refused: 0,
        eligible: 0, indexedBytes: 0, remainingBytes: 0,
        indexedRecords: 0, remainingRecords: 0,
        queued: 0, building: false, etaSec: null,
        complete: true, hasBytes: true, hasRecords: true };
      stores.forEach(function (store) {
        total.segments += store.segments;
        total.sealed += store.sealed;
        total.indexed += store.indexed;
        total.remaining += store.remaining;
        total.refused += store.refused;
        total.eligible += store.eligible;
        total.queued += store.queued;
        total.building = total.building || store.building;
        if (store.indexedBytes === null ||
            store.remainingBytes === null) {
          total.hasBytes = false;
        } else {
          total.indexedBytes += store.indexedBytes;
          total.remainingBytes += store.remainingBytes;
        }
        if (store.indexedRecords === null ||
            store.remainingRecords === null) {
          total.hasRecords = false;
        } else {
          total.indexedRecords += store.indexedRecords;
          total.remainingRecords += store.remainingRecords;
        }
        if (store.etaSec !== null) {
          total.etaSec = Math.max(total.etaSec || 0,
            store.etaSec);
        }
        total.complete = total.complete && store.complete;
      });
      if (!total.hasBytes) {
        total.indexedBytes = null;
        total.remainingBytes = null;
      }
      if (!total.hasRecords) {
        total.indexedRecords = null;
        total.remainingRecords = null;
      }
      total.percent = total.hasBytes &&
          total.indexedBytes + total.remainingBytes > 0
        ? 100 * total.indexedBytes /
            (total.indexedBytes + total.remainingBytes)
        : total.eligible > 0
          ? 100 * total.indexed / total.eligible : 100;
      return { stores: stores, total: total,
        ram: ram, extended: ext };
    }
    function indexPercentText(model) {
      if (!model) return '';
      var pct = Math.max(0, Math.min(100, model.percent));
      return (pct >= 99.95 ? '100' :
        pct.toFixed(pct < 10 ? 1 : 0)) + '%';
    }
    function indexStoreText(store) {
      if (!store) return '';
      var parts = [];
      if (store.complete) {
        parts.push(store.label + ' indexing complete');
      } else {
        parts.push(store.label + ' indexing ' +
          indexPercentText(store));
      }
      parts.push(store.indexed + '/' + store.eligible +
        ' sealed segments');
      if (store.indexedRecords !== null &&
          store.remainingRecords !== null) {
        parts.push((store.indexedRecords).toLocaleString() +
          '/' + (store.indexedRecords +
            store.remainingRecords).toLocaleString() +
          ' records');
      }
      if (store.indexedBytes !== null &&
          store.remainingBytes !== null) {
        parts.push(fmtBytes(store.indexedBytes) + '/' +
          fmtBytes(store.indexedBytes +
            store.remainingBytes));
      }
      if (store.remaining > 0) {
        parts.push(store.remaining + ' remaining');
      }
      if (store.refused > 0) {
        parts.push(store.refused + ' scan-only');
      }
      if (!store.complete && store.etaSec !== null &&
          store.etaSec > 0) {
        parts.push('ETA ~' + fmtSpan(store.etaSec));
      }
      return parts.join(' · ');
    }
    function indexProgressHint(source) {
      if (!indexProgressState) return '';
      var store = source === 'extended'
        ? indexProgressState.extended
        : indexProgressState.ram;
      if (!store || store.complete) return '';
      return 'Indexing ' + indexPercentText(store) +
        ' complete; unindexed captures scan exactly and ' +
        'suggestions may miss older unindexed values.';
    }
    /* Auto-query once when the section first becomes visible
       (Jer): default 1H is RAM and always available, so it
       must not sit empty until another window is clicked.
       IntersectionObserver is
       the visibility signal; without it we fall back to querying
       on the first snapshot that reports data. */
    var retainedVisible =
      typeof IntersectionObserver === 'undefined';
    /* Active element filters (pivot/add): [{field,value,label}] */
    var activeElementFilters = [];
    var openRetainedWizard = null;
    var focusRetainedPool = null;
    function retainedWarningInfo(r) {
      if (!r || r.available) return null;
      var selected = r.selected_pool ||
        (typeof retainedCfg !== 'undefined' && retainedCfg
          ? retainedCfg.retained_pool : '');
      var pools = r.pools || [];
      var namedMissing = selected && selected !== 'auto' &&
        !pools.some(function (pool) {
          return pool.logical === selected;
        });
      if (!namedMissing && !r.enabled) return null;
      var priorCapture = !!(r.enabled || r.bytes > 0 ||
        r.segments > 0);
      return {
        selected: selected || 'auto',
        verb: priorCapture ? 'resume' : 'begin',
        namedMissing: !!namedMissing,
        reason: namedMissing
          ? 'Selected pool “' + selected + '” is unavailable, so ' +
            'historical capture is disabled. I/O Lens will not ' +
            'silently fall back to another pool.'
          : 'Extended history is enabled, but no cache pool is ' +
            'available, so historical capture is disabled.'
      };
    }
    function makeRetainedWarning() {
      var warn = el('div', 'iol-retained-warning');
      warn.setAttribute('role', 'alert');
      warn.style.display = 'none';
      var text = el('div', 'iol-retained-warning-text');
      var callout = el('div', 'iol-retained-warning-callout',
        'Select a new pool to begin capturing historical data.');
      var actions = el('div', 'iol-retained-warning-actions');
      var selectBtn = el('button', 'iol-pager-btn',
        'SELECT A NEW POOL');
      selectBtn.type = 'button';
      selectBtn.addEventListener('click', function () {
        if (focusRetainedPool) focusRetainedPool();
      });
      var wizardBtn = el('button',
        'iol-pager-btn iol-retained-setup',
        'SET UP EXTENDED HISTORY');
      wizardBtn.type = 'button';
      wizardBtn.addEventListener('click', function () {
        if (openRetainedWizard) openRetainedWizard();
      });
      actions.appendChild(selectBtn);
      actions.appendChild(wizardBtn);
      warn.appendChild(text);
      warn.appendChild(callout);
      warn.appendChild(actions);
      warn._text = text;
      warn._callout = callout;
      return warn;
    }
    function paintRetainedWarning(warn, r) {
      if (!warn) return;
      var info = retainedWarningInfo(r);
      warn.style.display = info ? '' : 'none';
      if (info) {
        warn._text.textContent = '⚠️ ' + info.reason;
        warn._callout.textContent = 'Select a new pool to ' +
          info.verb + ' capturing historical data.';
      }
    }
    var retainedExplorerWarning = makeRetainedWarning();
    retainedHolder.appendChild(retainedExplorerWarning);
    var retainedStateEl = el('div', 'iol-retained-explorer-state',
      'Waiting for daemon snapshot…');
    retainedStateEl.setAttribute('aria-live', 'polite');
    retainedHolder.appendChild(retainedStateEl);
    /* Controls live below the graph (Jer): the graph is
       generic disk activity for the range, then the
       time/filter/search row, then the table it filters.
       appended after retainedGraphWrap below. */
    var retainedControls = el('div', 'iol-retained-controls');
    function retainedControl(labelText, control) {
      var label = el('label', 'iol-retained-control');
      label.appendChild(el('span', '', labelText));
      label.appendChild(control);
      retainedControls.appendChild(label);
      return control;
    }
    var retainedPresetWrap = el('div', 'iol-retained-presets');
    retainedPresetWrap.setAttribute('role', 'group');
    retainedPresetWrap.setAttribute('aria-label',
      'History time range presets');
    var retainedPresetBtns = {};
    [['1h', 3600], ['24h', 86400], ['3d', 259200],
     ['7d', 604800], ['custom', 0]].forEach(function (pair) {
      var b = el('button', 'iol-pager-btn iol-retained-preset',
        pair[0] === 'custom' ? 'CUSTOM' : pair[0]);
      b.type = 'button';
      b.setAttribute('aria-pressed', pair[0] === '1h' ? 'true' : 'false');
      b.addEventListener('click', function () {
        setRetainedPreset(pair[0], pair[1], pair[0] !== 'custom');
      });
      retainedPresetBtns[pair[0]] = b;
      retainedPresetWrap.appendChild(b);
    });
    retainedControls.appendChild(retainedPresetWrap);
    var retainedFrom = document.createElement('input');
    retainedFrom.type = 'datetime-local';
    retainedFrom.setAttribute('aria-label', 'History from');
    retainedControl('From', retainedFrom);
    var retainedTo = document.createElement('input');
    retainedTo.type = 'datetime-local';
    retainedTo.setAttribute('aria-label', 'History to');
    retainedControl('To', retainedTo);
    var retainedTableSel = document.createElement('select');
    retainedTableSel.setAttribute('aria-label', 'History table');
    var retainedTableLabels = {
      reads: 'Reads', writes: 'Writes', metadata: 'Metadata',
      processes: 'Processes', smb: 'SMB', overflow: 'Overflow',
      disks: 'Disks'
    };
    Object.keys(retainedTableLabels).forEach(function (name) {
      var o = el('option', '', retainedTableLabels[name]);
      o.value = name;
      retainedTableSel.appendChild(o);
    });
    /* Dropdown counts (Jer): "Writes (0 in range)",
       "SMB (1365 in range)" for the current
       range/disk/search/correlation/source, from the same
       bounded backend scan as the table. A partial scan
       shows lower bounds with ≥. Cleared when filters change
       so stale counts never pose as current. */
    function paintRetainedTableCounts() {
      var counts = retainedExplorer.tableCounts;
      Array.prototype.forEach.call(retainedTableSel.options,
        function (o) {
          var base = retainedTableLabels[o.value] || o.value;
          o.textContent = counts &&
              typeof counts[o.value] === 'number'
            ? base + ' (' +
              (retainedExplorer.tableCountsComplete
                ? '' : '≥') +
              counts[o.value] + ' in range)'
            : base;
        });
      retainedTableSel.title = counts
        ? 'Rows per table in the current range' +
          (retainedExplorer.tableCountsComplete
            ? '' : ' (partial scan: lower bounds)')
        : 'History table';
      /* History header count is the sum across every table,
         not just the selected one, so a collapsed History
         section says whether anything at all is in range.
         Partial scans keep the ≥ lower-bound marker. */
      var historyCount = counts
        ? Object.keys(retainedTableLabels).reduce(
            function (sum, name) {
              return sum + (typeof counts[name] === 'number'
                ? Math.max(0, counts[name]) : 0);
            }, 0)
        : retainedExplorer.totalRows;
      setSectionCount('iol-history', historyCount,
        retainedExplorer.tableCountsComplete &&
          retainedExplorer.complete !== false);
    }
    function clearRetainedTableCounts() {
      retainedExplorer.tableCounts = null;
      retainedExplorer.tableCountsKey = '';
      paintRetainedTableCounts();
    }
    retainedControl('Table', retainedTableSel);
    /* Multi-disk filter (Jer): a checkbox-list popover, since
       one disk at a time cannot answer "these three disks".
       Committed selection is a name list; empty means all
       disks. The popover edits a pending copy: APPLY commits
       and re-queries page 1 (table + graph), while Cancel,
       Escape, or an outside click closes and reverts. Not
       wrapped in a <label>: nested labels would forward
       checkbox clicks to the toggle button. */
    var retainedDiskSelection = [];
    var retainedDiskNames = [];
    var retainedDiskOptionsKey = '';
    var retainedDiskWrap = el('div',
      'iol-retained-control iol-retained-disk-wrap');
    retainedDiskWrap.appendChild(el('span', '', 'Disks'));
    var retainedDiskBtn = el('button', 'iol-retained-disk',
      'all disks \u25be');
    retainedDiskBtn.type = 'button';
    retainedDiskBtn.setAttribute('aria-label',
      'History disk filter');
    retainedDiskBtn.setAttribute('aria-haspopup', 'true');
    retainedDiskBtn.setAttribute('aria-expanded', 'false');
    retainedDiskBtn.setAttribute('aria-controls',
      'iol-retained-disk-pop');
    retainedDiskBtn.title =
      'Choose which disks History queries';
    var retainedDiskPop = el('div', 'iol-retained-disk-pop');
    retainedDiskPop.id = 'iol-retained-disk-pop';
    retainedDiskPop.setAttribute('role', 'group');
    retainedDiskPop.setAttribute('aria-label',
      'History disks');
    retainedDiskPop.style.display = 'none';
    var retainedDiskList = el('div', 'iol-retained-disk-list');
    var retainedDiskFoot = el('div', 'iol-retained-disk-foot');
    var retainedDiskApply = el('button', 'iol-pager-btn', 'APPLY');
    retainedDiskApply.type = 'button';
    var retainedDiskCancel = el('button', 'iol-pager-btn', 'CANCEL');
    retainedDiskCancel.type = 'button';
    retainedDiskFoot.appendChild(retainedDiskApply);
    retainedDiskFoot.appendChild(retainedDiskCancel);
    retainedDiskPop.appendChild(retainedDiskList);
    retainedDiskPop.appendChild(retainedDiskFoot);
    retainedDiskWrap.appendChild(retainedDiskBtn);
    retainedDiskWrap.appendChild(retainedDiskPop);
    retainedControls.appendChild(retainedDiskWrap);
    function retainedDiskSummary() {
      var sel = retainedDiskSelection;
      if (!sel.length) return 'all disks';
      if (sel.length <= 2) return sel.join(', ');
      return sel.length + ' disks';
    }
    function paintRetainedDiskBtn() {
      retainedDiskBtn.textContent =
        retainedDiskSummary() + ' \u25be';
      retainedDiskBtn.title = retainedDiskSelection.length
        ? 'History disks: ' +
          retainedDiskSelection.join(', ')
        : 'Choose which disks History queries';
    }
    function retainedDiskPending() {
      var out = [];
      Array.prototype.forEach.call(
        retainedDiskList.querySelectorAll(
          'input[type="checkbox"][data-disk]'),
        function (box) {
          if (box.checked) out.push(box.getAttribute('data-disk'));
        });
      return out;
    }
    function syncRetainedDiskAll() {
      var all = retainedDiskList.querySelector(
        'input[type="checkbox"][data-all]');
      if (all) all.checked = retainedDiskPending().length === 0;
    }
    function buildRetainedDiskList(checked) {
      retainedDiskList.textContent = '';
      function diskRow(name, isAll) {
        var row = el('label', 'iol-retained-disk-row');
        var box = document.createElement('input');
        box.type = 'checkbox';
        if (isAll) box.setAttribute('data-all', '1');
        else box.setAttribute('data-disk', name);
        box.checked = isAll
          ? checked.length === 0
          : checked.indexOf(name) >= 0;
        box.addEventListener('change', function () {
          if (isAll) {
            /* All disks is the empty selection; unchecking it
               with nothing else selected is a no-op. */
            Array.prototype.forEach.call(
              retainedDiskList.querySelectorAll(
                'input[type="checkbox"][data-disk]'),
              function (b) { b.checked = false; });
            box.checked = true;
          } else {
            syncRetainedDiskAll();
          }
        });
        row.appendChild(box);
        row.appendChild(el('span', '', isAll ? 'All disks' : name));
        retainedDiskList.appendChild(row);
      }
      diskRow('', true);
      retainedDiskNames.forEach(function (name) {
        diskRow(name, false);
      });
    }
    function retainedDiskPopOpen() {
      return retainedDiskPop.style.display !== 'none';
    }
    function closeRetainedDiskPop(refocus) {
      if (!retainedDiskPopOpen()) return;
      retainedDiskPop.style.display = 'none';
      retainedDiskBtn.setAttribute('aria-expanded', 'false');
      if (refocus) retainedDiskBtn.focus();
    }
    function openRetainedDiskPop() {
      buildRetainedDiskList(retainedDiskSelection);
      retainedDiskPop.style.display = '';
      retainedDiskBtn.setAttribute('aria-expanded', 'true');
      var first = retainedDiskList.querySelector(
        'input[type="checkbox"]:checked') ||
        retainedDiskList.querySelector('input[type="checkbox"]');
      if (first) first.focus();
    }
    retainedDiskBtn.addEventListener('click', function () {
      if (retainedDiskPopOpen()) closeRetainedDiskPop(false);
      else openRetainedDiskPop();
    });
    retainedDiskCancel.addEventListener('click', function () {
      closeRetainedDiskPop(true);
    });
    retainedDiskApply.addEventListener('click', function () {
      var pending = retainedDiskPending();
      /* Every known disk checked means all disks, including
         any historical disk no longer in the snapshot. */
      if (retainedDiskNames.length &&
          pending.length >= retainedDiskNames.length) {
        pending = [];
      }
      var changed = pending.join('\n') !==
        retainedDiskSelection.join('\n');
      retainedDiskSelection = pending;
      paintRetainedDiskBtn();
      closeRetainedDiskPop(true);
      if (changed) {
        resetRetainedPage();
        if (retainedExplorer.canQuery) {
          runRetainedQuery(1, true);
        }
      }
    });
    retainedDiskWrap.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && retainedDiskPopOpen()) {
        ev.preventDefault();
        ev.stopPropagation();
        closeRetainedDiskPop(true);
      }
    });
    document.addEventListener('click', function (ev) {
      if (retainedDiskPopOpen() &&
          !retainedDiskWrap.contains(ev.target)) {
        closeRetainedDiskPop(false);
      }
    });
    /* Backend params: `disks` comma list, plus legacy `disk`
       when exactly one is selected. */
    function retainedDiskParams() {
      return {
        disk: retainedDiskSelection.length === 1
          ? retainedDiskSelection[0] : '',
        disks: retainedDiskSelection.join(',')
      };
    }
    /* Word-wheel (suggestions) for Search + Correlation.
       Server contract: POST action=retained_suggest with the
       current History query context (table/source/range/disks/
       filters/correlation_id), prefix = current term being
       typed (<= 64 chars), limit <= 20, kind=search|correlation.
       Response {ok, suggestions:[{value, field, label, kind,
       insert, matched_token?, count?}], complete,
       indexed_segments, skipped_segments}. Search grammar is
       server-side (AND/OR/NOT/-term, parentheses, "phrases",
       field:term, * ? wildcards; regex deferred to v2 RE2), so
       the UI only has to find the current term at the cursor,
       complete it, and leave the rest of the query untouched. */
    var RETAINED_SEARCH_FIELDS = ['file', 'share', 'client',
      'user', 'process', 'disk', 'type', 'access', 'source',
      'dir', 'correlation'];
    /* The term at the cursor: {prefix, start, end, field,
       quoted} where [start,end) is the span an accepted
       suggestion replaces. A field: scope and a leading -
       stay outside the span (preserved verbatim); a cursor
       inside a "phrase" completes inside the quotes. prefix is
       the typed text from the term start to the cursor. */
    function retainedCurrentTerm(value, cursor) {
      value = String(value == null ? '' : value);
      cursor = Math.max(0, Math.min(value.length,
        cursor == null ? value.length : cursor));
      var i, inQuote = false, quoteAt = -1;
      for (i = 0; i < cursor; i++) {
        if (value[i] === '\\') { i++; continue; }
        if (value[i] === '"') {
          inQuote = !inQuote;
          quoteAt = inQuote ? i : -1;
        }
      }
      if (inQuote) {
        var qEnd = cursor;
        while (qEnd < value.length && value[qEnd] !== '"') {
          if (value[qEnd] === '\\') qEnd++;
          qEnd++;
        }
        var before = value.slice(0, quoteAt);
        var scoped = /([A-Za-z][A-Za-z0-9_]*):$/.exec(before);
        return { prefix: value.slice(quoteAt + 1, cursor),
          start: quoteAt + 1, end: qEnd,
          field: scoped ? scoped[1].toLowerCase() : '',
          quoted: true };
      }
      var start = cursor, end = cursor;
      while (start > 0 && !/[\s()]/.test(value[start - 1])) {
        start--;
      }
      while (end < value.length && !/[\s()]/.test(value[end])) {
        end++;
      }
      var raw = value.slice(start, end);
      if (!raw || /^(AND|OR|NOT)$/.test(raw)) {
        return { prefix: '', start: cursor, end: cursor,
          field: '', quoted: false };
      }
      var termStart = start;
      if (raw[0] === '-' && raw.length > 1) {
        termStart = start + 1;
        raw = raw.slice(1);
      }
      var field = '';
      var colon = raw.indexOf(':');
      if (colon > 0 &&
          /^[A-Za-z][A-Za-z0-9_]*$/.test(raw.slice(0, colon))) {
        field = raw.slice(0, colon).toLowerCase();
        termStart += colon + 1;
        raw = raw.slice(colon + 1);
      }
      /* Cursor just past a closed phrase, e.g. share:"a b"| :
         complete inside the quotes, not over them. */
      if (raw.length >= 2 && raw[0] === '"' &&
          raw[raw.length - 1] === '"') {
        return { prefix: raw.slice(1, -1), start: termStart + 1,
          end: end - 1, field: field, quoted: true };
      }
      return { prefix: value.slice(termStart, cursor),
        start: termStart, end: end, field: field,
        quoted: false };
    }
    /* Make an accepted insert safe as one grammar term without
       double-quoting what the server already made safe: an
       already-quoted phrase or a field:term stays as sent;
       spaces/grammar characters get quoted (escaping \ and ");
       a bare wildcard pattern (*.mkv) stays bare so the
       wildcard keeps working. */
    function retainedSafeInsert(insert, term) {
      var text = String(insert == null ? '' : insert);
      if (!text) return text;
      if (term && term.field) {
        /* The typed field: scope is preserved, so drop a
           redundant scope the server prefixed to the insert. */
        var scoped = /^([A-Za-z][A-Za-z0-9_]*):([\s\S]*)$/
          .exec(text);
        if (scoped &&
            RETAINED_SEARCH_FIELDS.indexOf(
              scoped[1].toLowerCase()) >= 0) {
          text = scoped[2];
        }
      }
      if (term && term.quoted) {
        /* Already inside quotes: unwrap a quoted insert and
           escape for the surrounding phrase. */
        if (text.length >= 2 && text[0] === '"' &&
            text[text.length - 1] === '"') {
          text = text.slice(1, -1);
        }
        return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      }
      if (text.length >= 2 && text[0] === '"' &&
          text[text.length - 1] === '"') return text;
      if (/^([A-Za-z][A-Za-z0-9_]*):/.test(text) &&
          RETAINED_SEARCH_FIELDS.indexOf(
            text.slice(0, text.indexOf(':')).toLowerCase()) >= 0) {
        return text;
      }
      if (/[\s()"]/.test(text) || text[0] === '-' ||
          /^(AND|OR|NOT)$/.test(text)) {
        return '"' + text.replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"') + '"';
      }
      return text;
    }
    var retainedComboboxes = [];
    function closeRetainedComboboxes(except) {
      retainedComboboxes.forEach(function (box) {
        if (box !== except) box.close();
      });
    }
    /* Accessible combobox (listbox popup) around one input.
       kind 'search' completes the current term; kind
       'correlation' completes the whole value. */
    function makeRetainedCombobox(input, kind, labelText) {
      var wrap = el('span', 'iol-retained-combo');
      var pop = el('div', 'iol-retained-suggest');
      pop.style.display = 'none';
      var list = el('div', 'iol-retained-suggest-list');
      list.id = 'iol-retained-suggest-' + kind;
      list.setAttribute('role', 'listbox');
      list.setAttribute('aria-label', labelText + ' suggestions');
      var note = el('div', 'iol-retained-suggest-note');
      note.style.display = 'none';
      pop.appendChild(list);
      pop.appendChild(note);
      wrap.appendChild(input);
      wrap.appendChild(pop);
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-haspopup', 'listbox');
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-controls', list.id);
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('spellcheck', 'false');
      var state = { items: [], active: -1, open: false,
        seq: 0, timer: null, abort: null, term: null,
        complete: true, indexed: null, scanned: null,
        skipped: null, source: 'ram' };
      function setActive(index) {
        state.active = index;
        Array.prototype.forEach.call(list.children,
          function (row, i) {
            row.setAttribute('aria-selected',
              i === index ? 'true' : 'false');
            row.classList.toggle('iol-suggest-active',
              i === index);
            if (i === index && row.scrollIntoView) {
              row.scrollIntoView({ block: 'nearest' });
            }
          });
        if (index >= 0 && list.children[index]) {
          input.setAttribute('aria-activedescendant',
            list.children[index].id);
        } else {
          input.removeAttribute('aria-activedescendant');
        }
      }
      function close() {
        state.seq++; // drop any in-flight response
        if (state.abort) {
          try { state.abort.abort(); } catch (e) { /* gone */ }
          state.abort = null;
        }
        clearTimeout(state.timer);
        state.open = false;
        state.items = [];
        setActive(-1);
        pop.style.display = 'none';
        input.setAttribute('aria-expanded', 'false');
      }
      function render() {
        list.textContent = '';
        state.items.forEach(function (item, i) {
          var row = el('div', 'iol-retained-suggest-row');
          row.id = list.id + '-opt-' + i;
          row.setAttribute('role', 'option');
          row.setAttribute('aria-selected', 'false');
          var main = el('span', 'iol-suggest-main');
          main.appendChild(el('span', 'iol-suggest-value',
            item.value != null ? item.value : item.insert));
          if (item.matched_token &&
              String(item.matched_token).toLowerCase() !==
                String(item.value || '').toLowerCase()) {
            main.appendChild(el('span', 'iol-suggest-matched',
              'matched “' + item.matched_token + '”'));
          }
          row.appendChild(main);
          var meta = [];
          var fieldLabel = item.label || item.field;
          if (fieldLabel) meta.push(fieldLabel);
          /* Generic kinds (value/token/identity) add nothing
             next to the field label; show only specific ones. */
          if (item.kind && item.kind !== kind &&
              ['search', 'correlation', 'value', 'token',
               'identity'].indexOf(item.kind) < 0) {
            meta.push(item.kind);
          }
          /* Exact count only when the server sent one. */
          if (typeof item.count === 'number' &&
              isFinite(item.count)) {
            meta.push('×' + item.count);
          }
          if (meta.length) {
            row.appendChild(el('span', 'iol-suggest-meta',
              meta.join(' · ')));
          }
          row.addEventListener('mousedown', function (ev) {
            ev.preventDefault(); // keep focus in the input
            accept(i);
          });
          row.addEventListener('mouseenter', function () {
            setActive(i);
          });
          list.appendChild(row);
        });
        var notes = [];
        if (!state.items.length) notes.push('No suggestions');
        if (state.complete === false) {
          var incomplete = 'Suggestions may miss older ' +
            'unindexed captures; recent/active captures ' +
            'are scanned live.';
          var counts = [];
          if (typeof state.indexed === 'number') {
            counts.push(state.indexed + ' indexed');
          }
          if (typeof state.scanned === 'number' &&
              state.scanned > 0) {
            counts.push(state.scanned + ' scanned');
          }
          if (typeof state.skipped === 'number') {
            counts.push(state.skipped + ' skipped');
          }
          if (counts.length) {
            incomplete += ' (' + counts.join(', ') + ')';
          }
          notes.push(incomplete);
        }
        var hint = indexProgressHint(state.source);
        if (hint && (!state.items.length ||
            state.complete === false)) {
          notes.push(hint);
        }
        note.textContent = notes.join(' ');
        note.style.display = notes.length ? '' : 'none';
        pop.style.display = '';
        state.open = true;
        input.setAttribute('aria-expanded', 'true');
        setActive(-1);
      }
      function currentTerm() {
        if (kind === 'correlation') {
          var value = input.value;
          return { prefix: value.trim(), start: 0,
            end: value.length, field: '', quoted: false };
        }
        var cursor = input.selectionStart == null
          ? input.value.length : input.selectionStart;
        return retainedCurrentTerm(input.value, cursor);
      }
      function accept(index) {
        var item = state.items[index];
        if (!item) return false;
        var term = state.term || currentTerm();
        var insert = item.insert != null && item.insert !== ''
          ? item.insert : item.value;
        var text = kind === 'correlation'
          ? String(insert == null ? '' : insert)
          : retainedSafeInsert(insert, term);
        var value = input.value;
        input.value = value.slice(0, term.start) + text +
          value.slice(term.end);
        var caret = term.start + text.length;
        close();
        input.focus();
        try { input.setSelectionRange(caret, caret); }
        catch (e) { /* search inputs always allow this */ }
        clearRetainedTableCounts();
        resetRetainedPage();
        if (kind === 'search') clearRetainedSearchError();
        if (retainedExplorer.queried) {
          clearTimeout(retainedSearchTimer);
          runRetainedQuery(1, kind === 'correlation');
        }
        return true;
      }
      function fetchSuggestions(term) {
        var range = retainedRange();
        if (!range.valid || input.disabled) { close(); return; }
        var diskParams = retainedDiskParams();
        var params = {
          action: 'retained_suggest',
          kind: kind,
          table: retainedTableSel.value,
          source: retainedSource(),
          from: String(range.from), to: String(range.to),
          disk: diskParams.disk, disks: diskParams.disks,
          /* Search suggestions respect the correlation filter;
             correlation suggestions complete that very value,
             so the partial prefix travels as prefix only. */
          correlation_id: kind === 'correlation'
            ? '' : retainedCorrelation.value.trim(),
          filters: activeElementFilters.length
            ? JSON.stringify(activeElementFilters.map(
                function (f) {
                  return { field: f.field, values: f.values,
                    op: f.op || 'AND' };
                }))
            : '',
          prefix: term.prefix.slice(0, 64),
          limit: '10'
        };
        if (term.field) params.field = term.field;
        var seq = ++state.seq;
        if (state.abort) {
          try { state.abort.abort(); } catch (e) { /* gone */ }
        }
        state.abort = typeof AbortController !== 'undefined'
          ? new AbortController() : null;
        postConfig(params,
          state.abort ? state.abort.signal : null)
          .then(function (out) {
            if (seq !== state.seq) return; // stale: dropped
            state.abort = null;
            if (!out.res || out.res.error ||
                !Array.isArray(out.res.suggestions)) {
              close();
              return;
            }
            state.term = term;
            state.items = out.res.suggestions.slice(0, 20);
            state.complete = out.res.complete !== false;
            state.source = params.source;
            state.indexed =
              typeof out.res.indexed_segments === 'number'
                ? out.res.indexed_segments : null;
            state.scanned =
              typeof out.res.scanned_segments === 'number'
                ? out.res.scanned_segments : null;
            state.skipped =
              typeof out.res.skipped_segments === 'number'
                ? out.res.skipped_segments : null;
            closeRetainedComboboxes(box);
            render();
          })
          .catch(function (err) {
            if (seq !== state.seq) return;
            state.abort = null;
            if (err && err.name === 'AbortError') return;
            close(); // suggestions fail unobtrusively
          });
      }
      function schedule() {
        clearTimeout(state.timer);
        if (input.disabled) { close(); return; }
        var term = currentTerm();
        state.term = term;
        if (term.prefix.trim().length < 2) { close(); return; }
        state.timer = setTimeout(function () {
          fetchSuggestions(term);
        }, 150);
      }
      input.addEventListener('input', function () {
        if (kind === 'search') clearRetainedSearchError();
        schedule();
      });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          if (!state.open) { schedule(); return; }
          if (!state.items.length) return;
          var delta = ev.key === 'ArrowDown' ? 1 : -1;
          var next = state.active + delta;
          if (next < 0) next = state.items.length - 1;
          if (next >= state.items.length) next = 0;
          setActive(next);
          return;
        }
        if (ev.key === 'Enter') {
          if (state.open && state.active >= 0) {
            ev.preventDefault();
            accept(state.active);
            return;
          }
          /* No suggestion highlighted: Enter queries, as the
             QUERY button would. */
          ev.preventDefault();
          close();
          clearTimeout(retainedSearchTimer);
          if (retainedExplorer.canQuery) {
            runRetainedQuery(1, kind === 'correlation');
          }
          return;
        }
        if (ev.key === 'Tab') {
          if (state.open && state.active >= 0) {
            ev.preventDefault();
            accept(state.active);
          } else {
            close(); // normal focus movement
          }
          return;
        }
        if (ev.key === 'Escape' && state.open) {
          ev.preventDefault();
          ev.stopPropagation();
          close();
        }
      });
      input.addEventListener('blur', function () { close(); });
      document.addEventListener('click', function (ev) {
        if (state.open && !wrap.contains(ev.target)) close();
      });
      var box = { wrap: wrap, close: close, schedule: schedule,
        state: state };
      retainedComboboxes.push(box);
      return box;
    }
    var retainedSearch = document.createElement('input');
    retainedSearch.type = 'search';
    retainedSearch.className = 'iol-retained-search-input';
    retainedSearch.placeholder =
      'e.g. share:media *.mkv -sample';
    retainedSearch.title = 'Multi-term search: terms AND ' +
      'together; OR, NOT / -term, parentheses and "phrases" ' +
      'group; field:term scopes (share: file: process: ' +
      'client: user: disk:); * and ? are wildcards. Regex is ' +
      'not supported yet.';
    retainedSearch.setAttribute('aria-label', 'Search history');
    var retainedSearchBox = makeRetainedCombobox(
      retainedSearch, 'search', 'Search history');
    var retainedSearchHelp = el('span',
      'iol-retained-search-help',
      'Terms AND together · OR / NOT / -term · field:term · ' +
      '"phrase" · * ? wildcards · regex not yet');
    retainedSearchHelp.id = 'iol-retained-search-help';
    var retainedSearchError = el('span',
      'iol-retained-search-error');
    retainedSearchError.id = 'iol-retained-search-error';
    retainedSearchError.setAttribute('role', 'alert');
    retainedSearchError.style.display = 'none';
    retainedSearch.setAttribute('aria-describedby',
      retainedSearchHelp.id);
    function clearRetainedSearchError() {
      retainedSearch.removeAttribute('aria-invalid');
      retainedSearch.setAttribute('aria-describedby',
        retainedSearchHelp.id);
      retainedSearchError.textContent = '';
      retainedSearchError.style.display = 'none';
    }
    function showRetainedSearchError(text) {
      retainedSearch.setAttribute('aria-invalid', 'true');
      retainedSearch.setAttribute('aria-describedby',
        retainedSearchHelp.id + ' ' + retainedSearchError.id);
      retainedSearchError.textContent = text;
      retainedSearchError.style.display = '';
    }
    retainedControl('Search', retainedSearchBox.wrap);
    /* Help + parse error ride under the Search control; the
       label's flex column stacks them without extra chrome. */
    retainedSearchBox.wrap.parentNode.appendChild(
      retainedSearchHelp);
    retainedSearchBox.wrap.parentNode.appendChild(
      retainedSearchError);
    /* Exact element filter + wildcard search (Jer, Nfk*
       screenshot): the flyover filter and History search
       AND together, so exact File:nfk excludes every
       nfk/... path no matter what the wildcard says.
       That is correct semantics reading as a broken
       wildcard, so the search help/status say it out
       loud whenever the pairing is on screen. */
    function exactFilterWildcardWarning() {
      var q = retainedSearch.value || '';
      if (!/(^|[^\\])[*?]/.test(q)) return '';
      var exact = [];
      activeElementFilters.forEach(function (f) {
        (f.values || []).forEach(function (v) {
          if (typeof v === 'string') {
            exact.push('(' + (f.label || f.field) + ': ' +
              v + ')');
          }
        });
      });
      if (!exact.length) return '';
      return '\u26a0\ufe0f Exact element filter ' +
        exact.join(' ') + ' also applies (AND), so ' +
        'wildcard results cannot include deeper paths ' +
        'below it. Clear that filter chip, or pivot ' +
        'with \u201cunder this path\u201d instead.';
    }
    function paintRetainedSearchHelp() {
      var hint = indexProgressHint(retainedSource());
      var warn = exactFilterWildcardWarning();
      retainedSearchHelp.textContent =
        'Terms AND together \u00b7 OR / NOT / -term \u00b7 ' +
        'field:term \u00b7 "phrase" \u00b7 * ? wildcards \u00b7 ' +
        'regex not yet' + (hint ? ' \u00b7 ' + hint : '') +
        (warn ? ' \u00b7 ' + warn : '');
      retainedSearchHelp.classList.toggle(
        'iol-retained-search-warn', !!warn);
    }
    retainedSearch.addEventListener('input',
      paintRetainedSearchHelp);
    var retainedCorrelation = document.createElement('input');
    retainedCorrelation.type = 'search';
    retainedCorrelation.placeholder = 'correlation ID or prefix';
    retainedCorrelation.setAttribute('aria-label',
      'Filter history by correlation ID');
    retainedCorrelation.title = 'Exact correlation ID or ' +
      'prefix (suggestions complete it); legacy records ' +
      'match their derived legacy ID';
    var retainedCorrelationBox = makeRetainedCombobox(
      retainedCorrelation, 'correlation', 'Correlation');
    retainedControl('Correlation', retainedCorrelationBox.wrap);
    var retainedQueryBtn = el('button', 'iol-pager-btn', 'QUERY');
    retainedQueryBtn.type = 'button';
    retainedControls.appendChild(retainedQueryBtn);
    var retainedGraphWrap = el('div',
      'iol-retained-graph-wrap iol-graph-compact');
    var retainedGraphHead = el('div', 'iol-retained-graph-head');
    var retainedGraphTitle = el('div', 'iol-retained-graph-title',
      'Disk activity in range');
    var retainedGraphTypeSel = el('select',
      'iol-graph-type iol-retained-graph-type');
    retainedGraphTypeSel.title = 'History graph type';
    retainedGraphTypeSel.setAttribute('aria-label',
      'History graph type');
    GRAPH_TYPES.forEach(function (pair) {
      var o = el('option', '', pair[1]);
      o.value = pair[0];
      retainedGraphTypeSel.appendChild(o);
    });
    retainedGraphTypeSel.value = graphType;
    retainedGraphHead.appendChild(retainedGraphTitle);
    retainedGraphHead.appendChild(retainedGraphTypeSel);
    var retainedGraphBox = el('div', 'iol-retained-graph-box');
    var retainedGraph = document.createElement('canvas');
    retainedGraph.className = 'iol-retained-graph';
    retainedGraph.setAttribute('role', 'img');
    retainedGraph.tabIndex = 0;
    retainedGraph.setAttribute('aria-label',
      'History disk activity graph for the selected ' +
      'range. Hover, tap, or use left and right arrow keys to ' +
      'inspect buckets; Home and End jump to the ends. Drag ' +
      'horizontally, or use SELECT RANGE and tap start and end, to select a time slice and re-query it; ' +
      'Shift plus arrow keys extends a selection and Enter ' +
      'applies it; Escape cancels.');
    retainedGraph.title = 'Drag to select a time slice';
    retainedGraph.setAttribute('aria-describedby',
      'iol-retained-graph-tip');
    var retainedGraphSel = el('div', 'iol-retained-graph-sel');
    retainedGraphSel.style.display = 'none';
    retainedGraphSel.setAttribute('aria-hidden', 'true');
    var retainedGraphSelLabel = el('div',
      'iol-retained-graph-sel-label');
    retainedGraphSelLabel.style.display = 'none';
    retainedGraphSelLabel.setAttribute('role', 'status');
    var retainedGraphTip = el('div', 'iol-retained-graph-tip');
    retainedGraphTip.id = 'iol-retained-graph-tip';
    retainedGraphTip.setAttribute('role', 'status');
    retainedGraphTip.style.display = 'none';
    retainedGraphBox.appendChild(retainedGraph);
    retainedGraphBox.appendChild(retainedGraphSel);
    retainedGraphBox.appendChild(retainedGraphSelLabel);
    retainedGraphBox.appendChild(retainedGraphTip);
    var retainedGraphLegend = el('div', 'iol-retained-graph-legend');
    var retainedGraphStatus = el('div',
      'iol-retained-graph-status',
      'Disk activity for the selected range will draw here.');
    retainedGraphWrap.appendChild(retainedGraphHead);
    var retainedRangeMode = makeRangeSelectMode({
      label: 'History', surface: retainedGraph,
      box: retainedGraphBox, minSpan: 1,
      domain: function () {
        var g = retainedExplorer.graphGeom;
        return g ? { from: g.from, to: g.to } : null;
      },
      timeAt: function (clientX) {
        var pt = retainedGraphPoint({ clientX: clientX });
        return pt ? pt.time : null;
      },
      xPct: function (t) {
        var g = retainedExplorer.graphGeom;
        if (!g) return null;
        var frac = (t - g.from) / Math.max(1, g.to - g.from);
        return (g.padL + frac * g.plotW) / g.width * 100;
      },
      paint: function (st) {
        if (st.active && st.start !== null && st.end !== null) {
          retainedExplorer.graphSelection = {
            from: st.start, to: st.end, source: 'touch' };
          paintRetainedGraphSelection();
        }
      },
      apply: function (from, to) {
        retainedExplorer.graphSelection = {
          from: from, to: to, source: 'touch' };
        applyRetainedGraphSelection();
      },
      cancel: function () { clearRetainedGraphSelection(); },
      clear: function () { clearRetainedGraphSelection(); },
      onExit: function () {
        flushDeferredSelectionRender();
      }
    });
    retainedGraphWrap.appendChild(retainedRangeMode.toolbar);
    retainedGraphWrap.appendChild(retainedGraphBox);
    retainedGraphWrap.appendChild(retainedGraphLegend);
    retainedGraphWrap.appendChild(retainedGraphStatus);
    retainedHolder.appendChild(retainedGraphWrap);
    retainedHolder.appendChild(retainedControls);
    var retainedTableWrap = el('div', 'iol-table-scroll');
    var retainedTableEl = el('table', 'iol-table iol-retained-table');
    retainedTableEl.setAttribute('data-iol-title', 'History');
    retainedTableWrap.appendChild(retainedTableEl);
    retainedHolder.appendChild(retainedTableWrap);
    var retainedPager = el('div', 'iol-pager iol-retained-pager');
    var retainedCopyBtn = el('button', 'iol-pager-btn', 'COPY VIEW');
    retainedCopyBtn.type = 'button';
    var retainedResetColsBtn = el('button', 'iol-pager-btn',
      'RESET COLUMNS');
    retainedResetColsBtn.type = 'button';
    retainedResetColsBtn.title =
      'Reset History column order and widths';
    retainedResetColsBtn.setAttribute('aria-label',
      'Reset History column order and widths');
    retainedResetColsBtn.addEventListener('click', function () {
      retainedTableEl._iolTableId = retainedSortId();
      resetTableColumns(retainedTableEl);
    });
    var retainedExportBtn = el('button', 'iol-pager-btn', 'EXPORT RANGE');
    retainedExportBtn.type = 'button';
    retainedExportBtn.title = 'Download the selected History range as CSV. ' +
      'Exports can contain filenames, share names, usernames, and client IPs.';
    var retainedCancelBtn = el('button', 'iol-pager-btn', 'CANCEL EXPORT');
    retainedCancelBtn.type = 'button';
    retainedCancelBtn.style.display = 'none';
    /* Footer controls match live tables: Rows per page (persisted
       as page_sizes kind 'retained'), range, PREV, Page [X] / Y
       with Enter-to-jump, NEXT. */
    var retainedSizeLabel = el('label', 'iol-pager-size');
    retainedSizeLabel.appendChild(
      document.createTextNode('Rows per page '));
    var retainedPageSize = document.createElement('select');
    retainedPageSize.setAttribute('aria-label',
      'Rows per page for History');
    PAGE_SIZES.forEach(function (n) {
      var o = el('option', '', String(n)); o.value = String(n);
      retainedPageSize.appendChild(o);
    });
    retainedPageSize.value = String(storedPageSize('retained'));
    retainedSizeLabel.appendChild(retainedPageSize);
    var retainedRangeEl = el('span', 'iol-pager-range',
      '0–0 of 0 rows');
    retainedRangeEl.setAttribute('aria-live', 'polite');
    var retainedPrevBtn = el('button', 'iol-pager-btn', '‹ PREV');
    retainedPrevBtn.type = 'button';
    retainedPrevBtn.setAttribute('aria-label',
      'Previous page of History');
    var retainedPageEl = el('span', 'iol-pager-page');
    retainedPageEl.appendChild(document.createTextNode('Page '));
    var retainedPageInput = document.createElement('input');
    retainedPageInput.type = 'text';
    retainedPageInput.inputMode = 'numeric';
    retainedPageInput.className = 'iol-pager-page-input';
    retainedPageInput.value = '1';
    retainedPageInput.setAttribute('aria-label',
      'Page number for History; Enter jumps');
    retainedPageInput.title =
      'Type a page number and press Enter to jump';
    var retainedPageTotal = el('span', 'iol-pager-page-total', '1');
    retainedPageEl.appendChild(retainedPageInput);
    retainedPageEl.appendChild(document.createTextNode(' / '));
    retainedPageEl.appendChild(retainedPageTotal);
    var retainedNextBtn = el('button', 'iol-pager-btn', 'NEXT ›');
    retainedNextBtn.type = 'button';
    retainedNextBtn.setAttribute('aria-label',
      'Next page of History');
    /* Detail badge: replaces a per-row Aggregate column when
       every matching row is an aggregate (or flags a mixed
       dataset, which also gets a compact Detail column). */
    var retainedDetailBadge = el('span',
      'iol-retained-detail-badge');
    retainedDetailBadge.style.display = 'none';
    var retainedStatus = el('span', 'iol-retained-status',
      'History queries automatically when visible.');
    retainedStatus.setAttribute('aria-live', 'polite');
    var retainedProgress = document.createElement('progress');
    retainedProgress.className = 'iol-retained-progress';
    retainedProgress.max = 50000; retainedProgress.value = 0;
    retainedProgress.style.display = 'none';
    [retainedCopyBtn, retainedExportBtn, retainedResetColsBtn,
     retainedCancelBtn,
     retainedSizeLabel, retainedRangeEl, retainedPrevBtn,
     retainedPageEl, retainedNextBtn,
     retainedProgress, retainedDetailBadge,
     retainedStatus].forEach(function (n) {
      retainedPager.appendChild(n);
    });
    retainedHolder.appendChild(retainedPager);

    function localInputValue(d) {
      return inputValueInZone(Math.floor(d.getTime() / 1000));
    }
    /* History presets (Jer): 1H is the always-available RAM
       ring and the default. Longer presets light up only when
       Extended History storage is enabled on an available pool
       AND the actual persisted span has passed the previous
       preset threshold (24H after >1H persisted, 3D after
       >24H, 7D after >3D), so a preset never zooms out into
       mostly-empty time. CUSTOM is how a Snapshots selection
       (or a manual From/To) is represented. */
    var RETAINED_PRESET_GATES = {
      '24h': { threshold: 3600, need: 'more than 1 hour' },
      '3d': { threshold: 86400, need: 'more than 24 hours' },
      '7d': { threshold: 259200, need: 'more than 3 days' }
    };
    function retainedPersistedSpanSec(r) {
      if (!r) return 0;
      var span = Math.max(0, +r.span_sec || 0);
      var oldest = parseInstant(r.oldest);
      var newest = parseInstant(r.newest);
      if (oldest && newest && newest.ms > oldest.ms) {
        span = Math.max(span, (newest.ms - oldest.ms) / 1000);
      }
      return span;
    }
    function retainedPresetAvailability(r) {
      var span = retainedPersistedSpanSec(r);
      var out = {
        '1h': { enabled: true,
          title: 'Last hour from RAM (always available)' },
        custom: { enabled: true,
          title: 'Custom range (also used for Snapshots selections)' }
      };
      Object.keys(RETAINED_PRESET_GATES).forEach(function (name) {
        var gate = RETAINED_PRESET_GATES[name];
        var label = name.toUpperCase();
        if (!r || !r.enabled) {
          out[name] = { enabled: false, title: label +
            ' needs Extended History storage: enable it in ' +
            'Settings to persist history beyond the RAM hour.' };
        } else if (!r.available) {
          out[name] = { enabled: false, title: label +
            ' unavailable: the Extended History pool is not ' +
            'available, so nothing is being persisted.' };
        } else if (!(span > gate.threshold)) {
          out[name] = { enabled: false, title: label +
            ' unlocks after ' + gate.need + ' of Extended ' +
            'History has actually been persisted (currently ' +
            fmtSpan(span) + ').' };
        } else {
          out[name] = { enabled: true, title: label +
            ' from Extended History storage (' + fmtSpan(span) +
            ' persisted)' };
        }
      });
      return out;
    }
    function paintRetainedPresetAvailability(r) {
      var x = retainedExplorer;
      x.extendedSpanSec = retainedPersistedSpanSec(r);
      x.presetAvailability = retainedPresetAvailability(r);
      Object.keys(retainedPresetBtns).forEach(function (name) {
        var info = x.presetAvailability[name] ||
          { enabled: true, title: '' };
        var btn = retainedPresetBtns[name];
        /* aria-disabled (not disabled) keeps the reason
           reachable by hover/focus; clicks are guarded in
           setRetainedPreset. CSS dims unavailable presets. */
        btn.setAttribute('aria-disabled',
          info.enabled ? 'false' : 'true');
        btn.classList.toggle('iol-preset-unavailable',
          !info.enabled);
        btn.title = info.title;
      });
      return x.presetAvailability;
    }
    function retainedPresetEnabled(name) {
      var info = retainedExplorer.presetAvailability[name];
      return !info || info.enabled;
    }
    function retainedSource() {
      var x = retainedExplorer;
      if (x.preset === '1h') return 'ram';
      if (x.preset !== 'custom') return 'extended';
      return x.source === 'extended' ? 'extended' : 'ram';
    }
    function retainedSourceLabel() {
      return retainedSource() === 'ram'
        ? 'RAM' : 'Extended History';
    }
    function setRetainedPreset(name, seconds, query) {
      if (!retainedPresetEnabled(name)) return false;
      retainedExplorer.preset = name;
      retainedExplorer.presetSeconds = seconds;
      if (name === '1h') retainedExplorer.source = 'ram';
      else if (name !== 'custom') {
        retainedExplorer.source = 'extended';
      }
      Object.keys(retainedPresetBtns).forEach(function (k) {
        retainedPresetBtns[k].setAttribute('aria-pressed',
          k === name ? 'true' : 'false');
      });
      if (seconds) {
        var to = new Date();
        retainedTo.value = localInputValue(to);
        retainedFrom.value = localInputValue(
          new Date(to.getTime() - seconds * 1000));
      } else if (name === 'custom' && !query) {
        retainedFrom.focus();
      }
      resetRetainedPage();
      if (query) runRetainedQuery(1, true);
      return true;
    }
    function retainedRange() {
      /* From/To are wall time in the selected display zone. */
      var from = epochFromInputInZone(retainedFrom.value);
      var to = epochFromInputInZone(retainedTo.value);
      return { from: from, to: to, valid: from !== null &&
        to !== null && from < to };
    }
    function retainedBaseParams(limit) {
      var range = retainedRange();
      var diskParams = retainedDiskParams();
      return {
        action: 'retained_query',
        source: retainedSource(),
        table: retainedTableSel.value,
        from: String(range.from), to: String(range.to),
        limit: String(limit),
        disk: diskParams.disk, disks: diskParams.disks,
        correlation_id: retainedCorrelation.value.trim(),
        filters: activeElementFilters.length
          ? JSON.stringify(activeElementFilters.map(
              function (f) {
                return { field: f.field, values: f.values,
                op: f.op || 'AND' };
              }))
          : '',
        q: retainedSearch.value.trim()
      };
    }
    function retainedParams(cursor, limit) {
      var params = retainedBaseParams(limit);
      params.cursor = cursor || '';
      return params;
    }
    /* Explorer queries are paged/sorted/counted server-side across
       the full matching range (bounded scan; see config.php
       iolens_retained_query_paged). Export-by-range keeps the
       chronological cursor walk, except a non-chronological sort
       exports one bounded sorted page of up to 50,000 rows. */
    function retainedPagedParams(page, limit) {
      var params = retainedBaseParams(limit);
      params.page = String(page);
      params.sort = retainedExplorer.sort.col;
      params.dir = retainedExplorer.sort.dir > 0 ? 'asc' : 'desc';
      /* Other-table dropdown counts do not depend on sort or
         page, and recounting them is ~30% of a long-range
         scan. Ask only when range/table/filters changed;
         sort and page clicks reuse the counts on screen. */
      var countsKey = [params.source, params.table, params.from,
        params.to, params.disk, params.disks,
        params.correlation_id, params.filters, params.q]
        .join('|');
      retainedExplorer.pendingCountsKey = countsKey;
      params.count = retainedExplorer.tableCounts &&
          retainedExplorer.tableCountsKey === countsKey
        ? '' : '1';
      return params;
    }
    function resetRetainedPage() {
      retainedExplorer.page = 1;
      paintRetainedPager();
    }
    function paintRetainedPager() {
      var x = retainedExplorer;
      var size = parseInt(retainedPageSize.value, 10) || 25;
      var start = x.totalRows ? (x.page - 1) * size + 1 : 0;
      var end = Math.min(x.totalRows, x.page * size);
      if (x.rows.length && x.page === x.totalPages) {
        end = start + x.rows.length - 1;
      }
      retainedRangeEl.textContent = start + '–' + end + ' of ' +
        x.totalRows + ' rows';
      if (document.activeElement !== retainedPageInput) {
        retainedPageInput.value = String(x.page);
      }
      retainedPageTotal.textContent = String(x.totalPages);
      retainedPrevBtn.disabled = !x.canQuery || x.loading ||
        x.exporting || x.page <= 1;
      retainedNextBtn.disabled = !x.canQuery || x.loading ||
        x.exporting || x.page >= x.totalPages;
      retainedPageInput.disabled = !x.canQuery || x.loading ||
        x.exporting;
      retainedQueryBtn.disabled = !x.canQuery || x.loading || x.exporting;
      retainedCopyBtn.disabled = !x.rows.length || x.exporting;
      retainedExportBtn.disabled = !x.canQuery || x.loading || x.exporting;
      retainedCancelBtn.style.display = x.exporting ? '' : 'none';
      retainedProgress.style.display = x.exporting ? '' : 'none';
    }
    function retainedPost(params) {
      return postConfig(params).then(function (out) {
        if (!out.res || out.res.error || !Array.isArray(out.res.rows)) {
          var code = out.res && out.res.error;
          var err = new Error(
            (code && typeof code === 'object'
              ? (code.code || code.message) : code) ||
            ('HTTP ' + out.status));
          /* Keep the server payload: a bad_q parse error
             carries position/message the UI must show instead
             of silently emptying the table. */
          err.res = out.res || null;
          err.status = out.status;
          err.code = code && typeof code === 'object'
            ? (code.code || '') : (code || '');
          throw err;
        }
        return out.res;
      });
    }
    /* Human text for a retained_query failure, or '' when it
       is not a search parse error. bad_q may arrive as
       {error:'bad_q', position, message} or with the detail
       nested under error; accept either. Position is shown
       as sent (its base is the server's to define). */
    function retainedSearchParseError(err) {
      var res = err && err.res;
      var nested = res && res.error &&
        typeof res.error === 'object' ? res.error : {};
      var code = (err && err.code) || nested.code ||
        (res && res.error);
      if (code !== 'bad_q') return '';
      var position = [res && res.position,
        res && res.error_position, res && res.pos,
        nested.position].filter(function (v) {
          return typeof v === 'number' && isFinite(v);
        })[0];
      var message = (res && (res.message || res.detail ||
        res.error_message)) || nested.message || '';
      var text = 'History search syntax error' +
        (position != null ? ' at position ' + position : '') +
        (message ? ': ' + message
          : ' — check parentheses, quotes, and field names. ' +
            'Regex is not supported yet; use * and ? wildcards.');
      return text;
    }
    function retainedQuery(cursor, limit) {
      return retainedPost(retainedParams(cursor, limit));
    }
    function retainedPagedQuery(page, limit) {
      return retainedPost(retainedPagedParams(page, limit));
    }
    function retainedSortId() {
      return 'retained-' + retainedTableSel.value;
    }
    /* Saved sorts from before the schema normalization name
     * columns that no longer exist (Time/Record Time/Time
     * Unix, Disk, Source, Aggregate); map them onto the
     * displayed column instead of losing the preference.
     * config.php migrates the persisted form the same way. */
    var RETAINED_SORT_ALIASES = {
      time_local: 'time', time_utc: 'time',
      capture_time: 'time', record_time: 'time',
      time_unix: 'time', timestamp: 'time', ts: 'time',
      event_time: 'time', event_time_local: 'time',
      event_time_utc: 'time',
      disk: 'disks', device: 'disks', logical: 'disks',
      pool: 'disks', source: 'sources', aggregate: 'detail'
    };
    function retainedSortColumn(col) {
      return RETAINED_SORT_ALIASES[col] || col || 'time';
    }
    function syncRetainedSort() {
      var saved = tableSortState[retainedSortId()];
      retainedExplorer.sort = saved
        ? { col: retainedSortColumn(saved.col), dir: saved.dir }
        : { col: 'time', dir: 1 };
    }
    /* Explorer column schema (Jer): one normalized set per
     * table, derived from the rows actually present.
     *  - Timestamps are Time (Local) + Time (UTC) only; the
     *    record instant arrives once as row.time and the old
     *    Record Time / Time Unix duplicates never render.
     *    Metadata event times get their own Local/UTC pair
     *    only when an event time actually differs.
     *  - No Aggregate column: all-aggregate datasets carry a
     *    status badge instead, mixed datasets get one compact
     *    Detail column, all-full datasets get neither.
     *  - Disk/Disks and Source/Sources are single unified
     *    columns (config.php normalizes the row schema; the
     *    merges here also cover legacy-shaped rows).
     *  - All-empty columns hide (unknown Share/Sources on
     *    legacy aggregates, zero other-direction counts,
     *    all-false flags, count/files stuck at 1), as do
     *    duplicates (Events == Reads, Direction implied by
     *    the Reads/Writes table, all-[REDACTED] file columns)
     *    and internal keys (members, pids, truncation counts).
     * Copy view and CSV export use this same column set, so
     * what is copied is what is shown. */
    var RETAINED_INTERNAL_KEYS = {
      record_time: 1, time_unix: 1, timestamp: 1,
      ts: 1, event_time: 1, event_time_utc: 1,
      event_time_first: 1, capture_time_utc: 1,
      time_utc: 1, capture_time: 1, time_local: 1,
      time_kind: 1, window_start_utc: 1, window_end_utc: 1,
      window_sec: 1, boot_epoch: 1, sequence: 1,
      correlation_legacy: 1, capture_correlation_id: 1,
      event_sequence_last: 1,
      aggregate: 1, detail: 1,
      disk: 1, device: 1,
      logical: 1, pool: 1, source: 1, members: 1, pids: 1,
      aggregate_only: 1, v: 1, system_noise: 1, overflows: 1,
      sampled_dropped: 1
    };
    var RETAINED_TABLE_ORDER = {
      reads: ['correlation_id', 'time', 'detail',
        'disks', 'share', 'sources', 'rel', 'dir', 'files',
        'reads', 'writes', 'events', 'last_seen'],
      writes: ['correlation_id', 'time', 'detail',
        'disks', 'share', 'sources', 'rel', 'dir', 'files',
        'writes', 'reads', 'events', 'last_seen'],
      metadata: ['correlation_id', 'time', 'event_sequence',
        'detail', 'type', 'disks', 'share', 'sources', 'pid',
        'old', 'new', 'path', 'dir', 'count'],
      processes: ['correlation_id', 'time', 'detail',
        'comm', 'pid', 'read_mbs', 'write_mbs',
        'block_read_mbs', 'block_write_mbs', 'count'],
      smb: ['correlation_id', 'time', 'detail',
        'client', 'user', 'share', 'access', 'rel', 'count',
        'pid', 'deleted'],
      overflow: ['correlation_id', 'time', 'detail',
        'disks', 'process', 'pid', 'dir', 'reads',
        'writes', 'opens', 'events', 'distinct_refused',
        'distinct_lower_bound'],
      disks: ['correlation_id', 'time', 'detail',
        'disks', 'read_mbs', 'write_mbs', 'read_iops',
        'write_iops', 'util_pct']
    };
    var RETAINED_KEY_PRIORITY = [
      'correlation_id', 'time', 'event_sequence', 'detail',
      'disks', 'client', 'user', 'share', 'sources',
      'process', 'comm', 'type', 'access', 'pid', 'old',
      'new', 'path', 'rel', 'file', 'dir', 'directory',
      'direction', 'files', 'reads', 'writes', 'opens',
      'events', 'count', 'distinct_refused',
      'distinct_lower_bound', 'read_mbs', 'write_mbs',
      'block_read_mbs', 'block_write_mbs', 'read_iops',
      'write_iops', 'iops', 'util_pct', 'util', 'rate_mbs',
      'last_seen', 'deleted'
    ];
    function retainedRowDisks(row) {
      var out = [], seen = {};
      [row && row.disks, row && row.disk, row && row.device,
       row && row.logical, row && row.pool].forEach(function (v) {
        arr(Array.isArray(v) ? v : (v ? [v] : []))
          .forEach(function (name) {
            if (typeof name === 'string' && name &&
                name !== REDACTED && !seen[name]) {
              seen[name] = true; out.push(name);
            }
          });
      });
      return out;
    }
    function retainedRowSources(row) {
      var out = [], seen = {};
      [row && row.sources, row && row.source].forEach(function (v) {
        arr(Array.isArray(v) ? v : (v ? [v] : []))
          .forEach(function (name) {
            if (typeof name === 'string' && name &&
                name !== REDACTED && !seen[name]) {
              seen[name] = true; out.push(name);
            }
          });
      });
      return out;
    }
    function retainedValuePresent(row, key) {
      if (!row || typeof row !== 'object') return false;
      if (key === 'disks') return retainedRowDisks(row).length > 0;
      if (key === 'sources')
        return retainedRowSources(row).length > 0;
      var v = row[key];
      if (v === null || v === undefined || v === '' ||
          v === false || v === REDACTED) return false;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    }
    /* Detail mix: server counts across the full matching
     * range when available (paged query), else the rows at
     * hand (export walk). */
    function retainedDetailState(rows, detailCounts) {
      var agg = 0, full = 0;
      if (detailCounts &&
          (detailCounts.aggregate || detailCounts.full)) {
        agg = +detailCounts.aggregate || 0;
        full = +detailCounts.full || 0;
      } else {
        (rows || []).forEach(function (row) {
          if (row && row.aggregate === true) agg++;
          else if (row) full++;
        });
      }
      if (agg && full) return 'mixed';
      if (agg) return 'aggregate';
      if (full) return 'full';
      return 'none';
    }
    /* Legacy rows (old segments / preview data) get the same
     * time/correlation facts client-side, labelled legacy. */
    function decorateRetainedRowClient(row, table) {
      if (!row || row._decorated) return row;
      row._decorated = true;
      var capture = normalizeInstantUTC(row.capture_time_utc ||
        row.capture_time || row.time);
      if (!row.capture_time_utc) row.capture_time_utc = capture;
      if (!row.capture_time) row.capture_time = capture;
      if (!row.window_end_utc) row.window_end_utc = capture;
      if (!row.window_start_utc && capture &&
          typeof row.window_sec === 'number') {
        var cp = parseInstant(capture);
        row.window_start_utc = new Date(
          cp.ms - row.window_sec * 1000).toISOString();
      }
      if (table === 'metadata') {
        var event = normalizeInstantUTC(row.event_time_utc ||
          row.event_time || (row.time_kind === 'event'
            ? row.time_utc : null));
        if (event) {
          row.event_time = event;
          row.event_time_utc = event;
          if (!row.time_utc) row.time_utc = event;
          if (!row.time_kind) row.time_kind = 'event';
        }
      }
      if (!row.time_utc) row.time_utc = capture;
      if (!row.time_kind) row.time_kind = 'capture_window';
      if (!row.correlation_id) {
        row.correlation_id = legacyCorrelationFor(capture);
        row.correlation_legacy = true;
      }
      return row;
    }
    function retainedColumns(rows, table, detailCounts) {
      rows = (rows || []).filter(function (row) {
        return row && typeof row === 'object';
      });
      if (!rows.length) return [];
      var candidates = {};
      rows.forEach(function (row) {
        Object.keys(row).forEach(function (k) {
          if (RETAINED_INTERNAL_KEYS[k] || k.charAt(0) === '_' ||
              /_truncated$/.test(k)) return;
          candidates[k] = true;
        });
      });
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, table);
      });
      if (rows.some(function (row) { return row.time_utc; })) {
        candidates.time = true;
        candidates.correlation_id = true;
      }
      if (table === 'metadata' && rows.some(function (row) {
            return row.event_sequence !== null &&
              row.event_sequence !== undefined;
          })) {
        candidates.event_sequence = true;
      }
      if (rows.some(function (row) {
        return retainedRowDisks(row).length;
      })) candidates.disks = true;
      if (rows.some(function (row) {
        return retainedRowSources(row).length;
      })) candidates.sources = true;
      if (retainedDetailState(rows, detailCounts) === 'mixed') {
        candidates.detail = true;
      }
      var keys = Object.keys(candidates).filter(function (key) {
        if (key === 'time' || key === 'correlation_id' ||
            key === 'event_sequence' || key === 'detail') {
          return true;
        }
        /* Direction is implied by the Reads/Writes table
         * itself; a constant column earns no width. It stays
         * available (compact) for any mixed-direction shape. */
        if (key === 'direction' &&
            (table === 'reads' || table === 'writes')) {
          return false;
        }
        /* Last Seen duplicates the record instant on retained
           file rows; Time (Local)/(UTC) already carry it. */
        if (key === 'last_seen' && rows.every(function (row) {
              return !row.last_seen || !row.time ||
                normalizeInstantUTC(row.last_seen) ===
                  normalizeInstantUTC(row.capture_time_utc ||
                    row.time);
            })) {
          return false;
        }
        /* Events duplicates the table-direction count. */
        if (key === 'events' &&
            (table === 'reads' || table === 'writes') &&
            rows.every(function (row) {
              return (+row.events || 0) === (+row[table] || 0);
            })) {
          return false;
        }
        /* Count/files stuck at 1 on every row is noise;
         * grouped counts above 1 are the information. */
        if ((key === 'count' || key === 'files') &&
            rows.every(function (row) {
              return (+row[key] || 0) <= 1;
            })) {
          return false;
        }
        /* Zero other-direction / opens / refused counts and
         * zero pids hide; primary rate columns stay even at
         * zero (idle is the measurement there). */
        if (/^(reads|writes|opens|distinct_refused|pid)$/
            .test(key) &&
            rows.every(function (row) {
              return !(+row[key] > 0);
            })) {
          return false;
        }
        /* All-empty / all-redacted / all-false columns hide:
         * unknown Share/Sources identity, redacted file
         * columns on aggregate rows, directory/deleted flags
         * that never fire. The aggregate badge carries the
         * redaction cue the File column used to repeat. */
        return rows.some(function (row) {
          return retainedValuePresent(row, key);
        });
      });
      return retainedOrderColumns(keys, table).slice(0, 18);
    }
    function retainedOrderColumns(keys, table) {
      var order = RETAINED_TABLE_ORDER[table] || [];
      return keys.slice().sort(function (a, b) {
        var ai = order.indexOf(a), bi = order.indexOf(b);
        if (ai < 0) ai = 100 + RETAINED_KEY_PRIORITY.indexOf(a);
        if (bi < 0) bi = 100 + RETAINED_KEY_PRIORITY.indexOf(b);
        if (ai < 100 && bi >= 100) return -1;
        if (bi < 100 && ai >= 100) return 1;
        return ai - bi || naturalCmp(a, b);
      });
    }
    function retainedInstant(row, key) {
      var raw = key === 'capture_time'
        ? (row && (row.capture_time_utc || row.capture_time ||
            row.time))
        : (row && (row.time_utc || row.event_time || row.time));
      if (!raw) return null;
      var d = typeof raw === 'number'
        ? new Date(raw > 100000000000 ? raw : raw * 1000)
        : new Date(raw);
      return isNaN(d.getTime()) ? null : d;
    }
    function retainedRawValue(row, key) {
      if (key === 'time') {
        return normalizeInstantUTC(row && (row.time_utc ||
          row.time)) || '';
      }
      if (key === 'capture_time') {
        return normalizeInstantUTC(row &&
          (row.capture_time_utc || row.capture_time ||
           row.time)) || '';
      }
      if (key === 'correlation_id') {
        return (row && row.correlation_id) || '';
      }
      if (key === 'event_sequence') {
        var seq = row && row.event_sequence;
        return seq === null || seq === undefined ? '' : String(seq);
      }
      if (key === 'detail')
        return row && row.aggregate === true
          ? 'aggregate' : 'full';
      if (key === 'disks') return retainedRowDisks(row).join(', ');
      if (key === 'sources')
        return retainedRowSources(row).join(', ');
      var v = row ? row[key] : '';
      if (v === null || v === undefined) return '';
      if (Array.isArray(v)) return v.join(', ');
      if (typeof v === 'object') return JSON.stringify(v);
      return String(v);
    }
    function retainedDisplayValue(row, key) {
      if (key === 'time') return fmtInstant(row && row.time_utc);
      if (key === 'capture_time')
        return fmtInstant(row && (row.capture_time_utc ||
          row.capture_time));
      if (key === 'correlation_id') {
        return compactCorrelation(row && row.correlation_id,
          row && row.correlation_legacy);
      }
      if (key === 'event_sequence') {
        var first = row && row.event_sequence;
        var last = row && row.event_sequence_last;
        if (first === null || first === undefined) return '—';
        return last && last !== first
          ? '#' + first + '–' + last : '#' + first;
      }
      if (key === 'detail')
        return row && row.aggregate === true
          ? 'Aggregate' : 'Full';
      if (key === 'direction') {
        var dir = retainedRawValue(row, key);
        return dir
          ? dir.charAt(0).toUpperCase() + dir.slice(1) : '—';
      }
      if (key === 'dir' && typeof (row && row.dir) === 'boolean')
        return row.dir ? 'Yes' : '—';
      if ((key === 'deleted' ||
           key === 'distinct_lower_bound') &&
          typeof (row && row[key]) === 'boolean')
        return row[key] ? 'Yes' : '—';
      var v = row ? row[key] : '';
      if (key === 'last_seen' && v) {
        var seen = new Date(v);
        if (!isNaN(seen.getTime()) &&
            seen.getFullYear() > 2000) {
          return fmtInstant(seen);
        }
        return '—';
      }
      if (typeof v === 'number' && /(_mbs|rate|util)$/.test(key))
        return fmtMBs(v);
      if (typeof v === 'number' && !Number.isInteger(v))
        return fmtNumMax2(v);
      return retainedRawValue(row, key) || '—';
    }
    function retainedLabel(key) {
      var labels = {
        time: timeHeaderLabel(),
        correlation_id: 'Correlation',
        event_sequence: 'Event seq',
        window_sec: 'Window (s)', detail: 'Detail',
        disks: 'Disk', sources: 'Sources', share: 'Share',
        rel: 'File', comm: 'Process', pid: 'PID',
        dir: 'Directory',
        direction: 'Direction', util_pct: 'Util %',
        distinct_refused: 'Distinct Refused',
        distinct_lower_bound: 'Distinct Is Lower Bound'
      };
      if (labels[key]) return labels[key];
      return key.replace(/_/g, ' ').replace(/\b\w/g, function (c) {
        return c.toUpperCase();
      }).replace('Mbs', 'MB/s').replace('Iops', 'IOPS');
    }
    /* Extended-history columns get the same fixed-layout
     * treatment as live tables: known compact keys keep one
     * best-fit width across sorts/pages, file/path keys flex
     * into the remaining width, unknown keys get a stable
     * default instead of sizing to the current page. Counts
     * and Direction are tight (Jer): headers fit, values are
     * short, and the freed width goes to File/Sources. */
    function retainedColumnLayout(key, table) {
      if (/^(time|capture_time|last_seen)$/.test(key))
        return { id: key, width: '24rem',
          cls: 'iol-col-time iol-col-compact' };
      if (key === 'correlation_id')
        return { id: key, width: '15rem',
          cls: 'iol-col-correlation iol-col-compact' };
      if (key === 'event_sequence')
        return { id: key, width: '12rem', cls: 'iol-num' };
      if (/^(file|rel|path|old|new)$/.test(key))
        return { id: key, minWidth: '26rem', cls: 'iol-path' };
      if (key === 'dir' && table !== 'overflow')
        return { id: key, width: '9rem',
          cls: 'iol-col-compact' };
      if (/^(dir|directory)$/.test(key))
        return { id: key, minWidth: '16rem', cls: 'iol-path' };
      if (/^(process|comm)$/.test(key))
        return { id: key, minWidth: '16rem', cls: 'iol-col-wrap' };
      if (key === 'disks')
        return { id: key, width: '9rem', cls: 'iol-col-wrap' };
      /* Source values are usually short ("shfs (share)", a
         process name, or one SMB client); keep the column
         compact and let long client lists wrap, with the full
         value in the cell tooltip. */
      if (key === 'sources' || key === 'client')
        return { id: key, width: '15rem', cls: 'iol-col-wrap' };
      if (key === 'share' || key === 'user')
        return { id: key, width: '10rem', cls: 'iol-col-wrap' };
      if (key === 'type')
        return { id: key, width: '9rem',
          cls: 'iol-meta-type iol-col-compact' };
      if (key === 'access' || key === 'direction' ||
          key === 'detail' || key === 'deleted')
        return { id: key, width: '9.5rem',
          cls: 'iol-col-compact' };
      if (key === 'window_sec')
        return { id: key, width: '9.5rem', cls: 'iol-num' };
      if (key === 'pid')
        return { id: key, width: '7.5rem', cls: 'iol-num' };
      if (/(_mbs|rate_mbs)$/.test(key))
        return { id: key, width: '11.5rem', cls: 'iol-num' };
      if (/_iops$/.test(key))
        return { id: key, width: '11rem', cls: 'iol-num' };
      if (key === 'distinct_lower_bound')
        return { id: key, width: '15rem', cls: 'iol-col-compact' };
      if (key === 'distinct_refused')
        return { id: key, width: '13rem', cls: 'iol-num' };
      if (/^(files|reads|writes|opens|events|count|util|util_pct)$/
          .test(key))
        return { id: key, width: '7.5rem', cls: 'iol-num' };
      /* Unknown keys are variable too: flexible floor, wrap,
         full value in the title tooltip. */
      return { id: key, minWidth: '14rem', cls: 'iol-col-wrap' };
    }
    function paintRetainedDetailBadge() {
      var x = retainedExplorer;
      var state = x.rows.length
        ? retainedDetailState(x.rows, x.detailCounts) : 'none';
      if (state === 'aggregate') {
        retainedDetailBadge.textContent =
          'Aggregate rows · filenames redacted';
        retainedDetailBadge.title = RETAIN_REDACTED_TITLE;
        retainedDetailBadge.style.display = '';
      } else if (state === 'mixed') {
        retainedDetailBadge.textContent =
          'Mixed aggregate/full rows';
        retainedDetailBadge.title =
          'The Detail column marks each row.';
        retainedDetailBadge.style.display = '';
      } else {
        retainedDetailBadge.textContent = '';
        retainedDetailBadge.style.display = 'none';
      }
    }
    function renderRetainedRows() {
      var x = retainedExplorer;
      /* Union the column set across sorts/pages of one query:
         a page whose rows happen to omit an optional value
         (unknown share, zero writes) must not drop its column
         and shift every column after it. The set resets when
         the query itself changes (table/range/disks/search),
         so stale all-empty columns from a previous dataset
         never linger. Detail is dataset-wide via the server
         detail counts, so it cannot flicker per page. */
      var fresh = retainedColumns(x.rows,
        retainedTableSel.value, x.detailCounts);
      var queryKey = [retainedTableSel.value, retainedFrom.value,
        retainedTo.value, retainedDiskSelection.join(','),
        retainedSearch.value.trim(),
        retainedCorrelation.value.trim()].join('|');
      if (x.columnsKey === queryKey && x.columns.length) {
        var union = {};
        x.columns.concat(fresh).forEach(function (k) {
          union[k] = true;
        });
        /* Detail is dataset-wide: if a re-query of the same
         * range is no longer mixed, the badge replaces it. */
        if (retainedDetailState(x.rows, x.detailCounts) !==
            'mixed') {
          delete union.detail;
        }
        x.columns = retainedOrderColumns(Object.keys(union),
          retainedTableSel.value).slice(0, 18);
      } else {
        x.columns = fresh;
        x.columnsKey = queryKey;
        x.columnsTable = retainedTableSel.value;
      }
      x.columns = arrangeColumnIds(retainedSortId(),
        x.columns);
      retainedTableEl._iolTableId = retainedSortId();
      retainedTableEl._iolColumns = x.columns.map(function (key) {
        return retainedColumnLayout(key,
          retainedTableSel.value);
      });
      retainedTableEl._iolRefreshColumns = function (focusId) {
        renderRetainedRows();
        if (focusId) {
          var btn = retainedTableEl.querySelector(
            'th[data-iol-col="' + focusId + '"] .iol-sortbtn');
          if (btn) btn.focus();
        }
      };
      paintRetainedDetailBadge();
      retainedTableEl.textContent = '';
      applyTableLayout(retainedTableEl,
        x.columns.map(function (key) {
          return retainedColumnLayout(key,
            retainedTableSel.value);
        }));
      var thead = el('thead'), htr = el('tr');
      var corner = el('th', 'iol-col-corner');
      corner.setAttribute('data-nocopy', '');
      htr.appendChild(corner);
      x.columns.forEach(function (key) {
        var th = el('th',
          retainedColumnLayout(key, retainedTableSel.value).cls);
        th.scope = 'col';
        th.setAttribute('data-iol-label', retainedLabel(key));
        th.setAttribute('data-iol-col', key);
        var sorted = x.sort.col === key;
        if (sorted) {
          th.setAttribute('aria-sort',
            x.sort.dir > 0 ? 'ascending' : 'descending');
          th.classList.add('iol-sorted');
        }
        var btn = el('button', 'iol-sortbtn');
        btn.type = 'button';
        btn.title = 'Sort by ' + retainedLabel(key) +
          ' across the full matching range (click again to ' +
          'invert; remembered)';
        btn.appendChild(el('span', '', retainedLabel(key)));
        var arrow = el('span', 'iol-sort-arrow',
          sorted ? (x.sort.dir > 0 ? '▲' : '▼') : '↕');
        arrow.setAttribute('aria-hidden', 'true');
        btn.appendChild(arrow);
        btn.addEventListener('click', function () {
          if (btn._iolSuppressClickUntil &&
              Date.now() < btn._iolSuppressClickUntil) return;
          retainedSortClicked(key);
        });
        th.appendChild(btn);
        enhanceColumnHeader(retainedTableEl, th, btn, key,
          retainedLabel(key));
        htr.appendChild(th);
      });
      thead.appendChild(htr);
      retainedTableEl.appendChild(thead);
      var tbody = el('tbody');
      if (!x.rows.length) {
        var tr0 = el('tr'); tr0.setAttribute('data-iol-empty', '');
        var td0 = el('td', 'iol-empty',
          x.queried ? 'No History rows in this range.'
                    : 'Waiting for History data…');
        td0.colSpan = Math.max(2, x.columns.length + 1);
        tr0.appendChild(td0); tbody.appendChild(tr0);
      }
      x.rows.forEach(function (row) {
        decorateRetainedRowClient(row, retainedTableSel.value);
        row._history_source = retainedSource();
        var tr = el('tr');
        tr._iolRow = row;
        tr._iolRetainedColumns = x.columns;
        tr._iolColumns = x.columns.map(function (key) {
          return { id: key, label: retainedLabel(key),
            value: function (r) {
              return retainedRawValue(r, key); },
            copy: function (r) {
              return retainedRawValue(r, key); } };
        });
        var c0 = el('td', 'iol-col-corner');
        c0.setAttribute('data-nocopy', '');
        var b = el('button', 'iol-copybtn', '⧉');
        b.type = 'button'; b.title = 'Copy row (TSV)';
        b.setAttribute('aria-label', 'Copy History row as TSV');
        b.setAttribute('data-iol-copy', 'row');
        c0.appendChild(b); tr.appendChild(c0);
        x.columns.forEach(function (key) {
          var td = el('td',
            retainedColumnLayout(key, retainedTableSel.value).cls);
          var main = el('span', 'iol-cell-main',
            retainedDisplayValue(row, key));
          td.appendChild(main);
          var subText = '';
          if (key === 'time') {
            subText = row.time_kind === 'event'
              ? 'event time'
              : 'capture window' +
                (row.window_sec !== null &&
                 row.window_sec !== undefined
                  ? ' · ' + row.window_sec + 's' : '');
          } else if (key === 'correlation_id' &&
              row.correlation_legacy) {
            subText = 'legacy fallback';
          }
          if (subText) {
            td.appendChild(el('span', 'iol-cell-sub', subText));
          }
          td.setAttribute('data-copy', retainedRawValue(row, key));
          td.title = row.aggregate === true &&
              (/^(file|rel|path|old|new|directory)$/.test(key) ||
               retainedRawValue(row, key) === REDACTED)
            ? RETAIN_REDACTED_TITLE
            : (key === 'time'
              ? timeTooltip(row)
              : key === 'correlation_id'
                ? 'Correlation ID: ' + row.correlation_id +
                  (row.correlation_legacy
                    ? '\nLegacy fallback derived from ' +
                      'segment/time; not stored with the record.'
                    : '') +
                  '\nClick to copy.' +
                  '\nCtrl/Cmd+Click: pivot to this capture. ' +
                  'Shift+Ctrl/Cmd+Click: add as dimension.' +
                  '\nKeyboard: Ctrl/Cmd+Enter pivots; ' +
                  'Shift+Ctrl/Cmd+Enter adds.'
                : (retainedRawValue(row, key) ||
                   retainedLabel(key)));
          if (key === 'correlation_id') {
            markCorrelationCell(td, row);
            makeCopyable(td, 'Copy Correlation ID: ' +
              row.correlation_id +
              '. Ctrl or Cmd plus Enter pivots all views ' +
              'to this capture; Shift adds it as a dimension');
          } else {
            td.removeAttribute('data-correlation-id');
            makeCopyable(td, 'Copy ' + retainedLabel(key) +
              '. Ctrl or Cmd plus Enter pivots the filter ' +
              'to this value; Shift adds another dimension');
          }
          markFilterCell(td, key,
            retainedRawValue(row, key), row);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      retainedTableEl.appendChild(tbody);
      paintRetainedPager();
    }
    function retainedGraphHasData() {
      return retainedExplorer.graphSeries.some(function (entry) {
        return entry && Array.isArray(entry.points) &&
          entry.points.length;
      });
    }
    function fmtBucketSec(sec) {
      sec = +sec || 0;
      if (sec < 60) return fmtNumMax2(sec) + 's';
      if (sec < 3600) return fmtNumMax2(sec / 60) + 'm';
      return fmtNumMax2(sec / 3600) + 'h';
    }
    /* Disk activity in range: server-side time-bucketed aggregate
       (action=retained_disk_series) for the selected range and
       disk filter, regardless of the table below. Colors are the
       same per-disk read/write variants as the per-disk graph
       (diskColor over the user's read/write colors): read solid,
       write dashed in line modes, and the legend swatches carry
       the exact stroke/fill color and dash style drawn. Graph
       type is the shared graph_type preference (lines, smoothed,
       stacked bars, stacked area). Hover/tap/keyboard inspection
       snaps to a bucket with a crosshair and a tooltip of bucket
       range plus per-disk read/write MB/s. The canvas only
       reserves height when there is data to draw; otherwise the
       block collapses to the status line only — no orphan
       title, selector, or legend (Jer). */
    function retainedGraphAtt(i) {
      return {
        read: diskColor(colors.read, i),
        write: diskColor(colors.write, i)
      };
    }
    function retainedGraphCompact(statusText) {
      var x = retainedExplorer;
      /* Never let a loading/empty graph state cancel an
         in-progress drag or staged selection. */
      if (x.graphDrag || retainedRangeMode.state.active) {
        retainedGraphStatus.textContent = statusText;
        return;
      }
      x.graphGeom = null;
      x.graphHover = -1;
      x.graphDrag = null;
      x.graphSelection = null;
      retainedGraph.classList.remove('iol-dragging');
      retainedGraphSel.style.display = 'none';
      retainedGraphSelLabel.style.display = 'none';
      retainedGraphWrap.classList.add('iol-graph-compact');
      retainedGraphLegend.textContent = '';
      retainedGraphStatus.textContent = statusText;
      retainedGraphTip.style.display = 'none';
    }
    function paintRetainedGraphLegend(statusText) {
      var x = retainedExplorer;
      retainedGraphLegend.textContent = '';
      x.graphSeries.forEach(function (entry, i) {
        var att = retainedGraphAtt(i);
        var group = el('span', 'iol-graph-key-group');
        group.setAttribute('data-disk', entry.disk);
        group.title = entry.disk + ': read ' +
          fmtBytes((+entry.read_total_mb || 0) * 1000000) +
          ', write ' +
          fmtBytes((+entry.write_total_mb || 0) * 1000000) +
          ' over ' + (+entry.samples || 0) + ' samples';
        [['read', '↑ Read', att.read, 'solid'],
         ['write', '↓ Write', att.write,
          graphType === 'bars' || graphType === 'area'
            ? 'solid' : 'dashed']]
          .forEach(function (pair) {
            var key = el('span', 'iol-retained-graph-key');
            key.setAttribute('data-disk', entry.disk);
            key.setAttribute('data-dir', pair[0]);
            var swatch = el('span',
              'iol-retained-graph-swatch');
            swatch.style.borderTopColor = pair[2].color;
            swatch.style.borderTopStyle = pair[3];
            swatch.style.opacity = String(pair[2].opacity);
            var label = el('span', '',
              entry.disk + ' ' + pair[1]);
            label.style.color = textColor(pair[2].color, root);
            label.style.opacity = String(pair[2].opacity);
            key.appendChild(swatch);
            key.appendChild(label);
            group.appendChild(key);
          });
        retainedGraphLegend.appendChild(group);
      });
      retainedGraphStatus.textContent = statusText;
    }
    function fmtBucketRange(startSec, endSec) {
      var start = new Date(startSec * 1000);
      var end = new Date(endSec * 1000);
      function day(d) {
        return d.toLocaleDateString(undefined,
          { month: 'short', day: 'numeric' });
      }
      if (start.toDateString() === end.toDateString()) {
        return day(start) + ' ' + fmtTime(start) + '–' +
          fmtTime(end);
      }
      return day(start) + ' ' + fmtTime(start) + '–' +
        day(end) + ' ' + fmtTime(end);
    }
    function hideRetainedGraphTip(redraw) {
      retainedExplorer.graphHover = -1;
      retainedGraphTip.style.display = 'none';
      if (redraw) drawRetainedGraph();
    }
    /* Click-drag time slicing (Jer): dragging horizontally on
       the graph selects a time slice (overlay + range label);
       release snaps the slice to bucket boundaries, writes it
       into Custom From/To, and re-queries table + graph for
       that slice. A small click (under the drag threshold)
       keeps the existing bucket tooltip inspection. Escape
       cancels a drag or keyboard selection without querying.
       Keyboard: Shift+arrows extend a selection from the
       inspected bucket, Enter applies it. Pointer capture
       keeps touch/mouse drags tracking outside the canvas;
       touch-action: pan-y still lets vertical page scroll
       win, which pointercancel then cancels cleanly. */
    var RETAINED_DRAG_MIN_PX = 6;
    function retainedGraphPoint(ev) {
      var geom = retainedExplorer.graphGeom;
      if (!geom || !geom.buckets.length) return null;
      var rect = retainedGraph.getBoundingClientRect();
      if (!rect.width) return null;
      var gx = (ev.clientX - rect.left) / rect.width *
        geom.width;
      var frac = (gx - geom.padL) / geom.plotW;
      frac = Math.max(0, Math.min(1, frac));
      return {
        gx: gx, frac: frac,
        time: geom.from + frac * (geom.to - geom.from),
        index: Math.max(0, Math.min(geom.buckets.length - 1,
          Math.floor((gx - geom.padL) / geom.slot)))
      };
    }
    function paintRetainedGraphSelection() {
      var x = retainedExplorer;
      var geom = x.graphGeom;
      var sel = x.graphSelection;
      if (!geom || !sel) {
        retainedGraphSel.style.display = 'none';
        retainedGraphSelLabel.style.display = 'none';
        return;
      }
      var span = Math.max(1, geom.to - geom.from);
      function xPct(time) {
        var frac = Math.max(0, Math.min(1,
          (time - geom.from) / span));
        return (geom.padL + frac * geom.plotW) / geom.width * 100;
      }
      var leftPct = xPct(Math.min(sel.from, sel.to));
      var rightPct = xPct(Math.max(sel.from, sel.to));
      retainedGraphSel.style.display = 'block';
      retainedGraphSel.style.left = leftPct + '%';
      retainedGraphSel.style.width =
        Math.max(0, rightPct - leftPct) + '%';
      retainedGraphSel.style.top =
        (geom.padT / geom.height * 100) + '%';
      retainedGraphSel.style.height =
        (geom.plotH / geom.height * 100) + '%';
      retainedGraphSelLabel.textContent =
        fmtBucketRange(Math.min(sel.from, sel.to),
          Math.max(sel.from, sel.to)) +
        (sel.source === 'keyboard'
          ? ' · Enter to query · Esc cancels'
          : ' · release to query · Esc cancels');
      retainedGraphSelLabel.style.display = 'block';
      var boxW = retainedGraphBox.clientWidth ||
        retainedGraph.clientWidth || geom.width;
      var labelW = retainedGraphSelLabel.offsetWidth || 220;
      var centerPx = (leftPct + rightPct) / 200 * boxW;
      var labelLeft = Math.max(0,
        Math.min(boxW - labelW - 4, centerPx - labelW / 2));
      retainedGraphSelLabel.style.left = labelLeft + 'px';
      retainedGraphSelLabel.style.top = '2px';
    }
    function clearRetainedGraphSelection() {
      var x = retainedExplorer;
      x.graphDrag = null;
      x.graphSelection = null;
      retainedGraph.classList.remove('iol-dragging');
      retainedGraphSel.style.display = 'none';
      retainedGraphSelLabel.style.display = 'none';
    }
    function applyRetainedGraphSelection() {
      var x = retainedExplorer;
      var geom = x.graphGeom;
      var sel = x.graphSelection;
      if (!geom || !sel) return;
      /* Snap outward to whole buckets so the queried slice is
         exactly the buckets the overlay covered. */
      var lo = Math.min(sel.from, sel.to);
      var hi = Math.max(sel.from, sel.to);
      var from = geom.from + Math.floor(
        (lo - geom.from) / geom.bucketSec) * geom.bucketSec;
      var to = geom.from + Math.ceil(
        (hi - geom.from) / geom.bucketSec) * geom.bucketSec;
      from = Math.max(geom.from, Math.min(from, geom.to - 1));
      to = Math.max(from + 1, Math.min(to, geom.to));
      clearRetainedGraphSelection();
      hideRetainedGraphTip(false);
      x.preset = 'custom';
      x.presetSeconds = 0;
      Object.keys(retainedPresetBtns).forEach(function (k) {
        retainedPresetBtns[k].setAttribute('aria-pressed',
          k === 'custom' ? 'true' : 'false');
      });
      retainedFrom.value = localInputValue(new Date(from * 1000));
      retainedTo.value = localInputValue(new Date(to * 1000));
      resetRetainedPage();
      runRetainedQuery(1, true);
    }
    function inspectRetainedGraph(index) {
      var x = retainedExplorer;
      var geom = x.graphGeom;
      if (!geom || !geom.buckets.length) return;
      index = Math.max(0, Math.min(geom.buckets.length - 1,
        Math.round(index)));
      x.graphHover = index;
      drawRetainedGraph();
      geom = x.graphGeom;
      if (!geom) return;
      var bucket = geom.buckets[index];
      retainedGraphTip.textContent = '';
      retainedGraphTip.appendChild(el('div',
        'iol-retained-graph-tip-head',
        fmtBucketRange(bucket.start,
          bucket.start + geom.bucketSec) +
        ' · bucket averages'));
      var tipRows = 0;
      x.graphSeries.forEach(function (entry, i) {
        var att = retainedGraphAtt(i);
        var v = bucket.values[i];
        if (!v) return; // no sample: omit, never fabricate zero
        var active = [['read', '↑', att.read, +v.r || 0],
                      ['write', '↓', att.write, +v.w || 0]]
          .filter(function (pair) { return pair[3] > 0; });
        if (!active.length) return;
        tipRows++;
        var row = el('div', 'iol-retained-graph-tip-row');
        active.forEach(function (pair, ai) {
          var dot = el('span', 'iol-retained-graph-tip-dot');
          dot.style.background = pair[2].color;
          dot.style.opacity = String(pair[2].opacity);
          row.appendChild(dot);
          row.appendChild(el('span', '',
            (ai === 0 ? entry.disk + ' ' : '') +
            pair[1] + ' ' + fmtMBs(pair[3]) + ' MB/s'));
        });
        retainedGraphTip.appendChild(row);
      });
      if (!tipRows) {
        retainedGraphTip.appendChild(el('div',
          'iol-retained-graph-tip-row', 'No activity'));
      }
      retainedGraphTip.style.display = 'block';
      var boxW = retainedGraphBox.clientWidth ||
        retainedGraph.clientWidth || geom.width;
      var scale = boxW / geom.width;
      var px = (geom.padL + geom.slot * (index + 0.5)) * scale;
      var tipW = retainedGraphTip.offsetWidth || 220;
      var left = px + 12;
      if (left + tipW > boxW - 4) left = px - tipW - 12;
      retainedGraphTip.style.left =
        Math.max(0, Math.min(boxW - tipW - 4, left)) + 'px';
      retainedGraphTip.style.top = '8px';
    }
    function setGraphType(next, save) {
      if (!GRAPH_TYPES.some(function (pair) {
            return pair[0] === next; })) return;
      var prev = graphType;
      graphType = next;
      retainedGraphTypeSel.value = next;
      if (typeof graphTypeSel !== 'undefined' && graphTypeSel) {
        graphTypeSel.value = next;
      }
      drawRetainedGraph();
      if (lastSnap) renderDiskGraph(lastSnap);
      if (!save || next === prev) return;
      saveConfig(root, { graph_type: next }, function (ok, err) {
        if (!ok) {
          graphType = prev;
          retainedGraphTypeSel.value = prev;
          if (typeof graphTypeSel !== 'undefined' &&
              graphTypeSel) graphTypeSel.value = prev;
          drawRetainedGraph();
          if (lastSnap) renderDiskGraph(lastSnap);
          toast(root, 'Graph type save failed: ' + err, 4000);
        }
      });
    }
    retainedGraphTypeSel.addEventListener('change', function () {
      setGraphType(retainedGraphTypeSel.value, true);
    });
    retainedGraph.addEventListener('pointermove', function (ev) {
      var x = retainedExplorer;
      var pt = retainedGraphPoint(ev);
      if (!pt) return;
      var drag = x.graphDrag;
      if (drag && ev.pointerId === drag.pointerId) {
        drag.lastClientX = ev.clientX;
        drag.lastTime = pt.time;
        drag.lastIndex = pt.index;
        if (!drag.moved &&
            Math.abs(ev.clientX - drag.startClientX) <
              RETAINED_DRAG_MIN_PX) return;
        drag.moved = true;
        ev.preventDefault();
        x.graphSelection = {
          from: drag.startTime, to: pt.time, source: 'drag'
        };
        retainedGraphTip.style.display = 'none';
        paintRetainedGraphSelection();
        return;
      }
      if (ev.pointerType === 'mouse' && ev.buttons) return;
      inspectRetainedGraph(pt.index);
    });
    retainedGraph.addEventListener('pointerdown', function (ev) {
      var x = retainedExplorer;
      if (ev.button !== undefined && ev.button !== 0) return;
      var pt = retainedGraphPoint(ev);
      if (!pt) return;
      preventAccidentalTextSelection(ev);
      try {
        retainedGraph.focus({ preventScroll: true });
      } catch (e) { retainedGraph.focus(); }
      try {
        retainedGraph.setPointerCapture(ev.pointerId);
      } catch (e) { /* capture is best-effort */ }
      x.graphDrag = {
        pointerId: ev.pointerId,
        startClientX: ev.clientX, startTime: pt.time,
        startIndex: pt.index, moved: false,
        lastClientX: ev.clientX, lastTime: pt.time,
        lastIndex: pt.index
      };
      x.graphSelection = null;
      retainedGraph.classList.add('iol-dragging');
      inspectRetainedGraph(pt.index);
    });
    function finishRetainedDrag(ev, cancelled) {
      var x = retainedExplorer;
      var drag = x.graphDrag;
      if (!drag || (ev.pointerId !== undefined &&
          ev.pointerId !== drag.pointerId)) return;
      /* Any release finalizes at the last tracked point:
         pointerup, touchend, pointercancel, lost capture,
         or release outside the canvas. iOS may report the
         release at clientX 0 or not deliver it to the
         canvas at all; neither may lose a real drag. */
      var clientX = ev.clientX;
      if ((clientX === undefined || !isFinite(clientX)) &&
          ev.changedTouches && ev.changedTouches.length) {
        clientX = ev.changedTouches[0].clientX;
      }
      var pt = null;
      if (isFinite(clientX) &&
          !(clientX === 0 &&
            Math.abs(drag.lastClientX) > 40)) {
        pt = retainedGraphPoint({ clientX: clientX });
        if (pt) {
          drag.lastClientX = clientX;
          drag.lastTime = pt.time;
          drag.lastIndex = pt.index;
        }
      }
      var moved = Math.abs(drag.lastClientX -
          drag.startClientX) >= RETAINED_DRAG_MIN_PX;
      x.graphDrag = null;
      retainedGraph.classList.remove('iol-dragging');
      try {
        retainedGraph.releasePointerCapture(drag.pointerId);
      } catch (e) { /* already released */ }
      if (moved) {
        if (ev.preventDefault) ev.preventDefault();
        x.graphSelection = {
          from: drag.startTime, to: drag.lastTime,
          source: 'drag'
        };
        applyRetainedGraphSelection();
      } else if (!cancelled) {
        /* Tap/small drag: bucket tooltip inspection only. */
        clearRetainedGraphSelection();
        flushDeferredSelectionRender();
        inspectRetainedGraph(drag.lastIndex);
      } else {
        clearRetainedGraphSelection();
        flushDeferredSelectionRender();
      }
    }
    retainedGraph.addEventListener('pointerup', function (ev) {
      finishRetainedDrag(ev, false);
    });
    retainedGraph.addEventListener('pointercancel', function (ev) {
      finishRetainedDrag(ev, true);
    });
    retainedGraph.addEventListener('lostpointercapture',
      function (ev) { finishRetainedDrag(ev, true); });
    ['pointerup', 'pointercancel', 'touchend', 'touchcancel']
      .forEach(function (type) {
        window.addEventListener(type, function (ev) {
          if (retainedExplorer.graphDrag) {
            finishRetainedDrag(ev,
              type.indexOf('cancel') >= 0);
          }
        }, true);
      });
    window.addEventListener('pointermove', function (ev) {
      var drag = retainedExplorer.graphDrag;
      if (!drag || ev.pointerId !== drag.pointerId) return;
      var pt = retainedGraphPoint(ev);
      if (!pt) return;
      drag.lastClientX = ev.clientX;
      drag.lastTime = pt.time;
      drag.lastIndex = pt.index;
      if (Math.abs(ev.clientX - drag.startClientX) >=
          RETAINED_DRAG_MIN_PX) {
        drag.moved = true;
        retainedExplorer.graphSelection = {
          from: drag.startTime, to: pt.time, source: 'drag'
        };
        retainedGraphTip.style.display = 'none';
        paintRetainedGraphSelection();
      }
    }, true);
    retainedGraph.addEventListener('pointerleave', function () {
      if (retainedExplorer.graphDrag) return;
      if (!retainedExplorer.graphFocused) {
        hideRetainedGraphTip(true);
      }
    });
    retainedGraph.addEventListener('focus', function () {
      retainedExplorer.graphFocused = true;
      var geom = retainedExplorer.graphGeom;
      if (geom && retainedExplorer.graphHover < 0) {
        inspectRetainedGraph(geom.buckets.length - 1);
      }
    });
    retainedGraph.addEventListener('blur', function () {
      retainedExplorer.graphFocused = false;
      if (retainedExplorer.graphDrag) return;
      clearRetainedGraphSelection();
      hideRetainedGraphTip(true);
    });
    retainedGraph.addEventListener('keydown', function (ev) {
      var x = retainedExplorer;
      var geom = x.graphGeom;
      if (!geom || !geom.buckets.length) return;
      var last = geom.buckets.length - 1;
      var idx = x.graphHover < 0 ? last : x.graphHover;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (x.graphDrag || x.graphSelection) {
          clearRetainedGraphSelection();
        } else {
          hideRetainedGraphTip(true);
        }
        return;
      }
      if (ev.key === 'Enter' && x.graphSelection &&
          x.graphSelection.source === 'keyboard') {
        ev.preventDefault();
        applyRetainedGraphSelection();
        return;
      }
      var extend = ev.shiftKey &&
        /^(ArrowLeft|ArrowRight|Home|End)$/.test(ev.key);
      if (ev.key === 'ArrowLeft') idx--;
      else if (ev.key === 'ArrowRight') idx++;
      else if (ev.key === 'Home') idx = 0;
      else if (ev.key === 'End') idx = last;
      else return;
      ev.preventDefault();
      idx = Math.max(0, Math.min(last, idx));
      if (extend) {
        var sel = x.graphSelection;
        var anchor = sel && sel.source === 'keyboard'
          ? sel.anchorIndex
          : (x.graphHover < 0 ? last : x.graphHover);
        var lo = Math.min(anchor, idx);
        var hi = Math.max(anchor, idx);
        x.graphSelection = {
          from: geom.buckets[lo].start,
          to: Math.min(geom.to,
            geom.buckets[hi].start + geom.bucketSec),
          anchorIndex: anchor, focusIndex: idx,
          source: 'keyboard'
        };
        inspectRetainedGraph(idx);
        retainedGraphTip.style.display = 'none';
        paintRetainedGraphSelection();
      } else {
        clearRetainedGraphSelection();
        inspectRetainedGraph(idx);
      }
    });
    function drawRetainedGraph() {
      if ((retainedRangeMode.state.active ||
           retainedExplorer.graphDrag ||
           retainedExplorer.pendingQuery) &&
          retainedExplorer.graphGeom) {
        retainedExplorer.graphDrawPending = true;
        paintRetainedGraphSelection();
        if (retainedRangeMode.state.active) {
          retainedRangeMode.paint();
        }
        return;
      }
      var x = retainedExplorer;
      x.graphDrawPending = false;
      var meta = x.graphMeta;
      x.graphColorKey = colors.read + '|' + colors.write + '|' +
        colors.preset;
      if (x.graphLoading && !retainedGraphHasData()) {
        retainedGraphCompact(
          'Loading disk activity for the selected range…');
        return;
      }
      if (x.graphError) {
        retainedGraphCompact(
          'Disk activity unavailable: ' + x.graphError);
        return;
      }
      if (!meta || !retainedGraphHasData()) {
        retainedGraphCompact(meta && meta.deferred
          ? 'Disk activity deferred — loading shortly…'
          : meta
          ? 'No disk activity samples in this range.'
          : 'Disk activity for the selected range will draw here.');
        return;
      }
      retainedGraphWrap.classList.remove('iol-graph-compact');
      var canvas = retainedGraph;
      var width = Math.max(320, canvas.clientWidth || 720);
      var height = 140;
      var dpr = window.devicePixelRatio || 1;
      canvas.width = width * dpr; canvas.height = height * dpr;
      canvas.style.height = height + 'px';
      var from = +meta.from, to = +meta.to;
      var bucketSec = Math.max(1, +meta.bucket_sec || 1);
      var bucketCount = Math.max(1, Math.min(1000,
        +meta.buckets ||
        Math.floor((to - from) / bucketSec) + 1));
      /* Normalize sparse server points into fixed buckets.
         Missing bucket/disk stays null (no sample), never a
         fabricated zero in the tooltip; stacked geometry treats
         a missing disk in a sampled bucket as contributing 0. */
      var buckets = [];
      for (var bi = 0; bi < bucketCount; bi++) {
        buckets.push({
          start: from + bi * bucketSec,
          values: x.graphSeries.map(function () { return null; }),
          cum: x.graphSeries.map(function () {
            return { r: 0, w: 0 }; }),
          totalR: 0, totalW: 0, sampled: false
        });
      }
      x.graphSeries.forEach(function (entry, di) {
        (entry.points || []).forEach(function (pt) {
          var idx = Math.floor(((+pt[0] || from) - from) /
            bucketSec);
          if (idx < 0 || idx >= bucketCount) return;
          buckets[idx].values[di] = {
            r: Math.max(0, +pt[1] || 0),
            w: Math.max(0, +pt[2] || 0),
            samples: +pt[5] || 0
          };
          buckets[idx].sampled = true;
        });
      });
      buckets.forEach(function (bucket) {
        var cumR = 0, cumW = 0;
        bucket.values.forEach(function (v, di) {
          cumR += v ? v.r : 0;
          cumW += v ? v.w : 0;
          bucket.cum[di] = { r: cumR, w: cumW };
        });
        bucket.totalR = cumR;
        bucket.totalW = cumW;
      });
      var stacked = graphType === 'bars' || graphType === 'area';
      var maxV = 0;
      buckets.forEach(function (bucket) {
        if (stacked) {
          maxV = Math.max(maxV, bucket.totalR, bucket.totalW);
        } else {
          bucket.values.forEach(function (v) {
            if (v) maxV = Math.max(maxV, v.r, v.w);
          });
        }
      });
      if (!(maxV > 0)) maxV = 1;
      var names = x.graphSeries.map(function (entry) {
        return entry.disk;
      });
      var status = meta.stale
        ? 'stale cached range through ' +
          fmtTime(new Date((+meta.to || 0) * 1000)) +
          ' · refreshing'
        : meta.complete
        ? 'complete range'
        : meta.boundary_partial && !meta.truncated_scan
        ? 'complete except partial boundary minutes'
        : '⚠️ partial scan' + (meta.scanned_through
            ? ' through ' +
              fmtTime(new Date(meta.scanned_through * 1000))
            : '') + ' (scan cap reached)';
      paintRetainedGraphLegend(
        retainedSourceLabel() + ' · ' +
        (stacked ? '↑ read stack / ↓ write stack · bucket '
                 : '↑ read solid / ↓ write dashed · bucket ') +
        fmtBucketSec(bucketSec) + ' averages · ' + status +
        ' · ' + (+meta.records_in_range || 0) +
        ' records in range · segment scan ' +
        (+meta.scanned_records || 0) +
        ' records' +
        (+meta.summary_segments
          ? ' · minute summaries ×' +
            (+meta.summary_segments)
          : '') +
        ' · drag to slice time');
      canvas.setAttribute('aria-label',
        'History disk activity (' + retainedSourceLabel() +
        ') for ' + names.join(', ') +
        ', ' + graphType + ' graph, read and write average MB/s ' +
        'per ' + fmtBucketSec(bucketSec) + ' bucket, ' + status +
        '. Hover, tap, or use left and right arrow keys to ' +
        'inspect buckets; Home and End jump to the ends. Drag ' +
        'horizontally, or use SELECT RANGE and tap start and end, to select a time slice and re-query it; ' +
        'Shift plus arrow keys extends a selection and Enter ' +
        'applies it; Escape cancels.');
      var padL = 44, padR = 8, padT = 8, padB = 22;
      var plotW = width - padL - padR;
      var plotH = height - padT - padB;
      var slot = plotW / bucketCount;
      x.graphGeom = {
        width: width, height: height, padL: padL, padR: padR,
        padT: padT, padB: padB, plotW: plotW, plotH: plotH,
        slot: slot, bucketSec: bucketSec, buckets: buckets,
        from: from, to: to, maxV: maxV
      };
      var ctx = canvas.getContext && canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);
      function xCenter(idx) {
        return padL + slot * (idx + 0.5);
      }
      function yOf(v) {
        return padT + plotH - v / maxV * plotH;
      }
      ctx.strokeStyle = 'rgba(128,128,128,.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, padT);
      ctx.lineTo(padL, padT + plotH);
      ctx.lineTo(padL + plotW, padT + plotH);
      ctx.stroke();
      ctx.fillStyle = 'rgba(128,128,128,.95)';
      ctx.font = '11px sans-serif';
      maskedCanvasText(ctx, fmtMBs(maxV) + ' MB/s', 2,
        padT + 4, 'rgba(230,230,230,0.95)');
      maskedCanvasText(ctx,
        fmtClockAxis(new Date(from * 1000)), padL,
        height - 6, 'rgba(230,230,230,0.95)');
      var endLabel = fmtClockAxis(new Date(to * 1000));
      maskedCanvasText(ctx, endLabel,
        Math.max(padL, width - padR -
          ctx.measureText(endLabel).width), height - 6,
        'rgba(230,230,230,0.95)');
      function smoothSegment(xy) {
        /* Monotone cubic (Fritsch-Carlson), as the per-disk
           graph: never overshoots neighbouring bucket values. */
        var n = xy.length;
        if (n < 3) {
          ctx.moveTo(xy[0][0], xy[0][1]);
          xy.slice(1).forEach(function (q) {
            ctx.lineTo(q[0], q[1]); });
          return;
        }
        var dx = [], slope = [], m = [];
        for (var i = 0; i < n - 1; i++) {
          dx[i] = xy[i + 1][0] - xy[i][0] || 1;
          slope[i] = (xy[i + 1][1] - xy[i][1]) / dx[i];
        }
        m[0] = slope[0]; m[n - 1] = slope[n - 2];
        for (var j = 1; j < n - 1; j++) {
          m[j] = slope[j - 1] * slope[j] <= 0 ? 0
            : (slope[j - 1] + slope[j]) / 2;
        }
        for (var k = 0; k < n - 1; k++) {
          if (slope[k] === 0) { m[k] = 0; m[k + 1] = 0; continue; }
          var a = m[k] / slope[k], b = m[k + 1] / slope[k];
          var h = Math.hypot(a, b);
          if (h > 3) {
            m[k] = 3 * a / h * slope[k];
            m[k + 1] = 3 * b / h * slope[k];
          }
        }
        ctx.moveTo(xy[0][0], xy[0][1]);
        for (var q = 0; q < n - 1; q++) {
          ctx.bezierCurveTo(
            xy[q][0] + dx[q] / 3, xy[q][1] + m[q] * dx[q] / 3,
            xy[q + 1][0] - dx[q] / 3,
            xy[q + 1][1] - m[q + 1] * dx[q] / 3,
            xy[q + 1][0], xy[q + 1][1]);
        }
      }
      if (graphType === 'bars') {
        var barW = Math.max(1, slot * 0.42);
        buckets.forEach(function (bucket, idx) {
          if (!bucket.sampled) return;
          var bx = padL + slot * idx;
          [['r', 'read', 0], ['w', 'write', 1]]
            .forEach(function (dir) {
              var cum = 0;
              bucket.values.forEach(function (v, di) {
                var val = v ? v[dir[0]] : 0;
                if (val > 0) {
                  var att = retainedGraphAtt(di)[dir[1]];
                  ctx.globalAlpha = 0.85 * att.opacity;
                  ctx.fillStyle = att.color;
                  ctx.fillRect(
                    bx + dir[2] * slot / 2 + slot * 0.04,
                    yOf(cum + val), barW,
                    Math.max(0.6, yOf(cum) - yOf(cum + val)));
                }
                cum += val;
              });
            });
          ctx.globalAlpha = 1;
        });
      } else if (graphType === 'area') {
        [['r', 'read'], ['w', 'write']].forEach(function (dir) {
          x.graphSeries.forEach(function (entry, di) {
            var att = retainedGraphAtt(di)[dir[1]];
            var run = [];
            function flushRun() {
              if (!run.length) return;
              ctx.beginPath();
              run.forEach(function (idx, n) {
                var px = xCenter(idx);
                var py = yOf(buckets[idx].cum[di][dir[0]]);
                if (n === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
              });
              run.slice().reverse().forEach(function (idx) {
                var below = buckets[idx].cum[di][dir[0]] -
                  (buckets[idx].values[di]
                    ? buckets[idx].values[di][dir[0]] : 0);
                ctx.lineTo(xCenter(idx), yOf(below));
              });
              ctx.closePath();
              ctx.globalAlpha = 0.45 * att.opacity;
              ctx.fillStyle = att.color;
              ctx.fill();
              ctx.globalAlpha = att.opacity;
              ctx.strokeStyle = att.color;
              ctx.lineWidth = 1;
              ctx.setLineDash([]);
              ctx.stroke();
              ctx.globalAlpha = 1;
              run = [];
            }
            buckets.forEach(function (bucket, idx) {
              if (bucket.sampled) run.push(idx);
              else flushRun();
            });
            flushRun();
          });
        });
      } else {
        x.graphSeries.forEach(function (entry, di) {
          [['r', 'read', false], ['w', 'write', true]]
            .forEach(function (dir) {
              var att = retainedGraphAtt(di)[dir[1]];
              ctx.strokeStyle = att.color;
              ctx.globalAlpha = att.opacity;
              ctx.lineWidth = di === 0 ? 1.8 : 1.5;
              ctx.setLineDash(dir[2] ? [5, 4] : []);
              var run = [];
              function flushRun() {
                if (!run.length) return;
                ctx.beginPath();
                if (run.length === 1) {
                  ctx.moveTo(run[0][0] - 2, run[0][1]);
                  ctx.lineTo(run[0][0] + 2, run[0][1]);
                } else if (graphType === 'smooth') {
                  smoothSegment(run);
                } else {
                  run.forEach(function (q, n) {
                    if (n === 0) ctx.moveTo(q[0], q[1]);
                    else ctx.lineTo(q[0], q[1]);
                  });
                }
                ctx.stroke();
                run = [];
              }
              buckets.forEach(function (bucket, idx) {
                var v = bucket.values[di];
                if (v) {
                  run.push([xCenter(idx), yOf(v[dir[0]])]);
                } else flushRun();
              });
              flushRun();
              ctx.setLineDash([]);
              ctx.globalAlpha = 1;
            });
        });
      }
      if (x.graphHover >= 0 && x.graphHover < bucketCount) {
        var hoverIdx = x.graphHover;
        var hoverBucket = buckets[hoverIdx];
        var hx = xCenter(hoverIdx);
        ctx.strokeStyle = 'rgba(128,128,128,.75)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(hx, padT);
        ctx.lineTo(hx, padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        hoverBucket.values.forEach(function (v, di) {
          if (!v && !stacked) return;
          [['r', 'read', -1], ['w', 'write', 1]]
            .forEach(function (dir) {
              var att = retainedGraphAtt(di)[dir[1]];
              var val = stacked
                ? hoverBucket.cum[di][dir[0]]
                : v[dir[0]];
              var dotX = graphType === 'bars'
                ? padL + slot * hoverIdx +
                  (dir[0] === 'r' ? slot * 0.25 : slot * 0.75)
                : hx;
              ctx.globalAlpha = att.opacity;
              ctx.fillStyle = att.color;
              ctx.beginPath();
              ctx.arc(dotX, yOf(val), 3.5, 0, Math.PI * 2);
              ctx.fill();
            });
        });
        ctx.globalAlpha = 1;
      }
    }
    /* Stale-while-revalidate retry (History graph): a
       stale/deferred series answer schedules ONE delayed
       revalidation (single timer, exponential backoff,
       capped) instead of computing on the first page.
       A fresh answer resets the counter. */
    function scheduleRetainedGraphRetry(seq, key, res) {
      var x = retainedExplorer;
      if (x.graphRetryTimer) {
        clearTimeout(x.graphRetryTimer);
        x.graphRetryTimer = null;
      }
      if (x.graphRetryCount >= 4) return;
      var base = Math.max(2,
        +res.retry_after_sec || 30);
      var delay = base * 1000 *
        Math.pow(2, Math.min(3, x.graphRetryCount));
      x.graphRetryCount++;
      x.graphRetryTimer = setTimeout(function () {
        x.graphRetryTimer = null;
        if (seq !== x.graphSeq || key !== x.graphKey) return;
        runRetainedGraph(true, true, { revalidate: true });
      }, delay);
    }
    function runRetainedGraph(force, preserve, opts) {
      var x = retainedExplorer;
      opts = opts || {};
      if (!x.canQuery) {
        x.graphSeq++;
        x.graphSeries = []; x.graphMeta = null;
        x.graphLoading = false; x.graphError = '';
        x.graphKey = '';
        drawRetainedGraph();
        return;
      }
      var range = retainedRange();
      if (!range.valid) {
        x.graphSeq++;
        x.graphSeries = []; x.graphMeta = null;
        x.graphLoading = false;
        x.graphError = 'choose a valid From before To';
        x.graphKey = '';
        drawRetainedGraph();
        return;
      }
      var key = retainedSource() + '|' + range.from + '|' +
        range.to + '|' + retainedDiskSelection.join(',') + '|' +
        retainedCorrelation.value.trim();
      if (!force && key === x.graphKey &&
          (x.graphLoading || x.graphMeta)) return;
      x.graphKey = key;
      x.graphLoading = true;
      x.graphError = '';
      /* Live element-filter refresh keeps the last series on
         screen until the sliding-domain series lands, so the
         graph advances instead of blinking empty each poll. */
      if (!preserve) { x.graphSeries = []; x.graphMeta = null; }
      var seq = ++x.graphSeq;
      drawRetainedGraph();
      var diskParams = retainedDiskParams();
      postConfig({
        action: 'retained_disk_series',
        source: retainedSource(),
        from: String(range.from), to: String(range.to),
        disk: diskParams.disk, disks: diskParams.disks,
        correlation_id: retainedCorrelation.value.trim(),
        buckets: '240',
        deferrable: opts.deferrable ? '1' : '0',
        revalidate: opts.revalidate ? '1' : '0'
      }).then(function (out) {
        if (seq !== x.graphSeq) return;
        if (!out.res || out.res.error ||
            !Array.isArray(out.res.series)) {
          throw new Error((out.res && out.res.error) ||
            ('HTTP ' + out.status));
        }
        if (out.res.deferred) {
          /* Cold multi-hour range, no cache yet: keep
             the placeholder (or the preserved series)
             and retry delayed; never a fan burst. */
          if (!retainedGraphHasData()) {
            x.graphMeta = out.res;
            x.graphSeries = [];
          }
          scheduleRetainedGraphRetry(seq, key, out.res);
          return;
        }
        x.graphMeta = out.res;
        x.graphSeries = out.res.series;
        if (out.res.stale) {
          scheduleRetainedGraphRetry(seq, key, out.res);
        } else {
          x.graphRetryCount = 0;
          if (x.graphRetryTimer) {
            clearTimeout(x.graphRetryTimer);
            x.graphRetryTimer = null;
          }
        }
      }).catch(function (err) {
        if (seq !== x.graphSeq) return;
        if (!preserve) { x.graphSeries = []; x.graphMeta = null; }
        var msg = err && err.message ? err.message : String(err);
        x.graphError = msg === 'bad_range'
          ? 'range too large for the graph (31 days max)'
          : msg === 'bad_disk' ? 'invalid disk filter' : msg;
        x.graphKey = ''; // Query retries the same range
      }).then(function () {
        if (seq === x.graphSeq) {
          x.graphLoading = false;
          drawRetainedGraph();
          /* A slow series scan can expand the graph above
             Support after the anchor settle window; re-settle
             unless the user already took over scrolling. */
          if (hashAnchorId() === 'iol-support') {
            scheduleAnchorScroll(false);
          }
        }
      });
    }
    function retainedSortClicked(key) {
      var x = retainedExplorer;
      if (!x.canQuery || x.exporting) return;
      if (x.sort.col === key) {
        x.sort.dir = -x.sort.dir;
      } else {
        /* First click: strings A→Z; numbers/dates largest or
           newest first, matching live tables. */
        var numeric = /^(time|capture_time|event_sequence|window_sec|pid|reads|writes|opens|events|count|files|distinct_refused|read_mbs|write_mbs|block_read_mbs|block_write_mbs|read_iops|write_iops|iops|util|util_pct|total_mbs|rate_mbs|last_seen)$/
          .test(key);
        x.sort = { col: key, dir: numeric ? -1 : 1 };
      }
      tableSortState[retainedSortId()] = x.sort;
      tableSortDirty[retainedSortId()] = true;
      saveTableSorts(retainedTableEl);
      runRetainedQuery(1, false);
    }
    function runRetainedQuery(page, freshGraph, clampRetry, quiet) {
      var x = retainedExplorer;
      if (!x.canQuery) return;
      if (x.loading || x.exporting) {
        /* Never drop the newest intent: typing/sorting while
           a slow query runs queues one re-query with the
           current controls, instead of leaving the stale
           result (e.g. 0 rows for the previous search) on
           screen. */
        x.pendingQuery = { page: page || 1,
          freshGraph: !!freshGraph, quiet: !!quiet };
        return;
      }
      if (!retainedRange().valid) {
        retainedStatus.textContent = 'Choose a valid From before To.';
        return;
      }
      x.autoQueried = true;
      x.purgedAwaitingEmpty = false;
      clearPurgeGate();
      if (freshGraph) {
        /* Only the first-page auto-query graph is
           deferrable (stale/deferred instead of a
           synchronous multi-hour aggregation); every
           manual query computes as before. */
        var deferrable = x.graphDeferrableOnce;
        x.graphDeferrableOnce = false;
        runRetainedGraph(true, quiet,
          { deferrable: deferrable });
      }
      x.loading = true; x.queried = true;
      var seq = ++x.seq;
      if (!quiet) {
        retainedStatus.textContent = 'Querying History (' +
          retainedSourceLabel() + ')…';
      }
      paintRetainedPager();
      retainedPagedQuery(page, parseInt(retainedPageSize.value, 10))
        .then(function (res) {
          if (seq !== x.seq) return;
          clearRetainedSearchError();
          x.totalRows = +res.total_rows || 0;
          x.totalPages = Math.max(1, +res.total_pages || 1);
          x.complete = res.complete !== false;
          x.sortTruncated = !!res.sort_truncated;
          x.scannedRecords = +res.scanned_records || 0;
          x.recordsInRange = +res.records_in_range || 0;
          x.scannedBytes = +res.scanned_bytes || 0;
          x.truncated = !!res.truncated_scan;
          if (!clampRetry && x.totalRows > 0 &&
              page > x.totalPages) {
            /* Data shrank under us: land on the last page,
               unless a newer queued query supersedes it. */
            x.loading = false;
            if (x.pendingQuery) {
              var pending = x.pendingQuery;
              x.pendingQuery = null;
              runRetainedQuery(pending.page,
                pending.freshGraph, false, pending.quiet);
            } else {
              runRetainedQuery(x.totalPages, false, true,
                quiet);
            }
            return;
          }
          x.page = Math.min(page, x.totalPages);
          x.rows = res.rows;
          x.detailCounts = res.detail || null;
          if (res.table_counts) {
            x.tableCounts = res.table_counts;
            x.tableCountsKey = x.pendingCountsKey;
            x.tableCountsComplete =
              res.table_counts_complete !== false;
          }
          paintRetainedTableCounts();
          var sortText = 'sorted by ' + retainedLabel(x.sort.col) +
            ' ' + (x.sort.dir > 0 ? '↑' : '↓') +
            ' across the full matching range';
          retainedStatus.textContent = x.sortTruncated
            ? '⚠️ Too many matching rows to sort (' + x.totalRows +
              '); narrow the range or search. Page ' + x.page +
              ' / ' + x.totalPages + ' · ' + sortText
            : x.rows.length + ' rows · ' + x.totalRows +
              ' matching · Page ' + x.page + ' / ' + x.totalPages +
              ' · ' + sortText + ' · ' + x.recordsInRange +
              ' records in range · segment scan ' +
              x.scannedRecords + ' records (' +
              fmtBytes(x.scannedBytes) + ')' +
              (x.complete ? ''
                : ' · ⚠️ partial scan; totals cover the scanned ' +
                  'prefix only') +
              (indexProgressHint(retainedSource())
                ? ' · ' + indexProgressHint(retainedSource())
                : '') +
              (exactFilterWildcardWarning()
                ? ' · ' + exactFilterWildcardWarning()
                : '');
          renderRetainedRows();
        })
        .catch(function (err) {
          if (seq !== x.seq) return;
          var parseError = retainedSearchParseError(err);
          if (parseError) {
            /* A syntax error is not an empty result: keep the
               rows on screen, flag the input, and say where
               the query broke. */
            showRetainedSearchError(parseError);
            retainedStatus.textContent = parseError;
            return;
          }
          x.rows = []; x.detailCounts = null;
          clearRetainedTableCounts();
          retainedStatus.textContent = 'History query failed: ' +
            (err && err.message ? err.message : err);
          renderRetainedRows();
        })
        .then(function () {
          if (seq === x.seq) {
            x.loading = false; paintRetainedPager();
            if (x.graphDrawPending && !x.pendingQuery &&
                !x.graphDrag &&
                !retainedRangeMode.state.active) {
              x.graphDrawPending = false;
              drawRetainedGraph();
            }
            if (hashAnchorId() === 'iol-support') {
              scheduleAnchorScroll(false);
            }
            if (x.pendingQuery && !x.exporting) {
              var pending = x.pendingQuery;
              x.pendingQuery = null;
              runRetainedQuery(pending.page,
                pending.freshGraph, false, pending.quiet);
            }
          }
        });
    }
    function retainedMatrix(rows, columns) {
      var cols = exportColumns(columns.map(function (key) {
        return { id: key, label: retainedLabel(key),
          value: function (r) {
            return retainedRawValue(r, key); },
          copy: function (r) {
            return retainedRawValue(r, key); } };
      }));
      /* Correlation legacy flag rides along in export. */
      var corrAt = -1;
      cols.forEach(function (c, i) {
        if (c.id === 'correlation_id') corrAt = i;
      });
      if (corrAt >= 0) {
        cols.splice(corrAt + 1, 0,
          { id: 'correlation_legacy',
            label: 'correlation_legacy' });
      }
      var matrix = [cols.map(function (c) { return c.label; })];
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, retainedTableSel.value);
        matrix.push(cols.map(function (c) {
          return exportValue(row, c);
        }));
      });
      return matrix;
    }
    retainedQueryBtn.addEventListener('click', function () {
      runRetainedQuery(1, true);
    });
    retainedNextBtn.addEventListener('click', function () {
      var x = retainedExplorer;
      if (x.page < x.totalPages) runRetainedQuery(x.page + 1, false);
    });
    retainedPrevBtn.addEventListener('click', function () {
      var x = retainedExplorer;
      if (x.page > 1) runRetainedQuery(x.page - 1, false);
    });
    function restoreRetainedPageInput() {
      retainedPageInput.value = String(retainedExplorer.page);
    }
    retainedPageInput.addEventListener('focus', function () {
      retainedPageInput.select();
    });
    retainedPageInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        restoreRetainedPageInput(); retainedPageInput.blur();
        return;
      }
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      var x = retainedExplorer;
      var raw = retainedPageInput.value.trim();
      var target = /^[0-9]+$/.test(raw) ? parseInt(raw, 10) : NaN;
      if (!isFinite(target) || target < 1 ||
          target > x.totalPages || x.loading || x.exporting) {
        restoreRetainedPageInput(); // invalid/out-of-range cancels
        return;
      }
      retainedPageInput.blur();
      if (target !== x.page) runRetainedQuery(target, false);
    });
    retainedPageInput.addEventListener('blur',
      restoreRetainedPageInput);
    retainedCopyBtn.addEventListener('click', function () {
      var x = retainedExplorer;
      var lines = ['# I/O Lens — History (' +
        retainedSourceLabel() + ') — ' +
        retainedTableSel.value + ' — ' +
        new Date(retainedRange().from * 1000).toISOString() +
        ' to ' +
        new Date(retainedRange().to * 1000).toISOString() +
        ' — display_time_zone=' + displayZoneName() +
        (retainedCorrelation.value.trim()
          ? ' — correlation_id=' +
            retainedCorrelation.value.trim() : '') +
        ' — sorted by ' + retainedLabel(x.sort.col) + ' ' +
        (x.sort.dir > 0 ? 'asc' : 'desc') +
        ' across the full matching range — page ' + x.page +
        ' / ' + x.totalPages + ' of ' + x.totalRows + ' rows' +
        (retainedDetailState(x.rows, x.detailCounts) ===
            'aggregate'
          ? ' — aggregate rows, filenames redacted'
          : retainedDetailState(x.rows, x.detailCounts) ===
              'mixed'
            ? ' — mixed aggregate/full rows (Detail column)'
            : '')];
      retainedMatrix(retainedExplorer.rows, retainedExplorer.columns)
        .forEach(function (row) { lines.push(row.join('\t')); });
      copyText(root, lines.join('\n'));
    });
    retainedCancelBtn.addEventListener('click', function () {
      retainedExplorer.exportCancel = true;
      retainedStatus.textContent = 'Cancelling export…';
    });
    retainedExportBtn.addEventListener('click', function () {
      var x = retainedExplorer;
      if (!x.canQuery || x.exporting || x.loading) return;
      if (!retainedRange().valid) {
        retainedStatus.textContent = 'Choose a valid From before To.';
        return;
      }
      x.exporting = true; x.exportCancel = false;
      var exportSeq = ++x.exportSeq;
      retainedProgress.value = 0;
      paintRetainedPager();
      var rows = [], cursor = '', pages = 0, approxBytes = 0;
      /* Time (Local)/(UTC) ascending is the chronological
         cursor walk; every other sort exports through one
         bounded server-side sorted query. */
      var sortedExport = !(x.sort.col === 'time' &&
        retainedTableSel.value !== 'metadata' &&
        x.sort.dir > 0);
      var truncated = false, boundHit = false, cancelled = false;
      function finish(err) {
        if (exportSeq !== x.exportSeq) return; // purged mid-export
        x.exporting = false;
        paintRetainedPager();
        if (x.pendingQuery && !x.loading) {
          var pending = x.pendingQuery;
          x.pendingQuery = null;
          setTimeout(function () {
            runRetainedQuery(pending.page,
              pending.freshGraph, false, pending.quiet);
          }, 0);
        }
        if (err) {
          var parseError = retainedSearchParseError(err);
          if (parseError) showRetainedSearchError(parseError);
          retainedStatus.textContent = parseError ||
            ('Export failed: ' + err.message);
          return;
        }
        if (!rows.length) {
          retainedStatus.textContent = 'No History rows to export.';
          return;
        }
        var partial = truncated || boundHit || cancelled;
        if (cancelled && !window.confirm(
            'Export cancelled. Download the ' + rows.length +
            ' rows fetched so far as a partial CSV?')) {
          retainedStatus.textContent = 'Export cancelled; no file downloaded.';
          return;
        }
        var columns = arrangeColumnIds(retainedSortId(),
          retainedColumns(rows, retainedTableSel.value));
        var range = retainedRange();
        var name = 'io-lens-history-' + retainedSource() + '-' +
          retainedTableSel.value + '-' +
          stampName(new Date(range.from * 1000)) + '-' +
          stampName(new Date(range.to * 1000)) +
          (partial ? '-partial' : '') + '.csv';
        downloadBytes(new Blob([utf8Bytes(
          csvText(retainedMatrix(rows, columns)))],
          { type: 'text/csv;charset=utf-8' }), name);
        retainedStatus.textContent = 'Exported ' + rows.length +
          ' rows' + (sortedExport
            ? ' sorted by ' + retainedLabel(x.sort.col) + ' ' +
              (x.sort.dir > 0 ? 'asc' : 'desc')
            : ' in ' + pages + ' pages') +
          (retainedDetailState(rows) === 'aggregate'
            ? ' · aggregate rows, filenames redacted'
            : retainedDetailState(rows) === 'mixed'
              ? ' · mixed aggregate/full rows (Detail column)'
              : '') +
          (truncated ? ' · ⚠️ scan truncated; file is partial' : '') +
          (boundHit ? ' · ⚠️ export bound reached; file is partial' : '') +
          (cancelled ? ' · partial after cancel' : '');
        if (partial) toast(root,
          'History export is partial — see History status', 5000);
      }
      if (sortedExport) {
        /* One bounded server-side sorted query (limit 50000)
           instead of re-scanning per 500-row page. */
        retainedPagedQuery(1, 50000).then(function (res) {
          pages = 1;
          truncated = !res.complete || !!res.sort_truncated;
          boundHit = (+res.total_rows || 0) > res.rows.length;
          rows = res.rows;
          retainedProgress.value = rows.length;
          finish();
        }).catch(finish);
        return;
      }
      (function nextPage() {
        if (exportSeq !== x.exportSeq) return; // purged mid-export
        if (x.exportCancel) { cancelled = true; finish(); return; }
        if (pages >= 200 || rows.length >= 50000 ||
            approxBytes >= 25 * 1024 * 1024) {
          boundHit = true; finish(); return;
        }
        retainedQuery(cursor, 500).then(function (res) {
          pages++;
          truncated = truncated || !!res.truncated_scan;
          res.rows.forEach(function (row) {
            if (rows.length < 50000) {
              rows.push(row);
              approxBytes += JSON.stringify(row).length;
            }
          });
          retainedProgress.value = rows.length;
          retainedStatus.textContent = 'Exporting… ' + rows.length +
            ' rows, ' + pages + ' pages, ' +
            (+res.records_in_range || 0) +
            ' records in range, segment scan ' +
            (+res.scanned_records || 0) + ' records' +
            (truncated ? ' · ⚠️ truncated scan' : '');
          cursor = res.next_cursor || '';
          if (!cursor || !res.rows.length) { finish(); return; }
          nextPage();
        }).catch(finish);
      })();
    });
    var retainedSearchTimer = null;
    function retainedFilterChanged(queryNow, graphToo) {
      resetRetainedPage();
      if (queryNow && retainedExplorer.queried) {
        runRetainedQuery(1, !!graphToo);
      } else if (graphToo && retainedExplorer.canQuery) {
        runRetainedGraph(true);
      }
    }
    retainedTableSel.addEventListener('change', function () {
      syncRetainedSort(); // each table remembers its own sort
      retainedFilterChanged(true, false);
    });
    retainedPageSize.addEventListener('change', function () {
      var n = parseInt(retainedPageSize.value, 10);
      if (PAGE_SIZES.indexOf(n) >= 0) {
        storePageSize('retained', n, retainedTableEl);
      }
      retainedFilterChanged(true, false);
    });
    retainedSearch.addEventListener('input', function () {
      clearRetainedTableCounts();
      resetRetainedPage();
      clearTimeout(retainedSearchTimer);
      retainedSearchTimer = setTimeout(function () {
        if (retainedExplorer.queried) runRetainedQuery(1, false);
      }, 400);
    });
    [retainedFrom, retainedTo].forEach(function (input) {
      input.addEventListener('change', function () {
        clearRetainedTableCounts();
        retainedExplorer.preset = 'custom';
        retainedExplorer.presetSeconds = 0;
        var range = retainedRange();
        if (range.valid) {
          /* A manual range inside the RAM ring queries RAM;
             anything reaching further back needs Extended
             History storage. */
          retainedExplorer.source =
            range.from >= Math.floor(Date.now() / 1000) - 3900
              ? 'ram' : 'extended';
        }
        Object.keys(retainedPresetBtns).forEach(function (k) {
          retainedPresetBtns[k].setAttribute('aria-pressed',
            k === 'custom' ? 'true' : 'false');
        });
        resetRetainedPage();
        /* Custom range: graph follows the selected range even
           before the table is re-queried with QUERY. */
        if (retainedExplorer.canQuery) runRetainedGraph(true);
      });
    });
    /* Purge is signal-async: config.php returns once SIGUSR1/2 is
       sent, before the daemon deletes segments. Clear the explorer
       locally at once and gate auto-query until a snapshot confirms
       segments are gone, so neither the stale rows/graph nor a
       pre-purge snapshot poll (or an immediate re-query racing the
       deletion) can resurrect purged history (Jer). Manual QUERY
       remains available and reads post-purge server truth. */
    function clearRetainedExplorerAfterPurge() {
      var x = retainedExplorer;
      closeRetainedComboboxes(null);
      clearRetainedSearchError();
      x.seq++; x.graphSeq++; x.exportSeq++;
      x.loading = false; x.pendingQuery = null;
      x.exporting = false; x.exportCancel = true;
      x.rows = []; x.columns = []; x.columnsTable = null;
      x.columnsKey = ''; x.detailCounts = null;
      clearRetainedTableCounts();
      x.stack = []; x.page = 1; x.totalRows = 0; x.totalPages = 1;
      x.scannedRecords = 0; x.scannedBytes = 0; x.truncated = false;
      x.complete = true; x.sortTruncated = false;
      x.queried = true; x.autoQueried = true;
      x.purgedAwaitingEmpty = true; x.hasData = false;
      x.graphSeries = []; x.graphMeta = null;
      x.graphLoading = false; x.graphError = ''; x.graphKey = '';
      x.graphHover = -1; x.graphGeom = null;
      x.graphDrag = null; x.graphSelection = null;
      retainedProgress.value = 0;
      retainedStatus.textContent =
        'History purged — no rows in this range.';
      paintRetainedPresetAvailability(null);
      setRetainedPreset('1h', 3600, false);
      renderRetainedRows();
      drawRetainedGraph();
      paintRetainedPager();
      /* Zero the accumulated meter/state line immediately; the
         purgedAwaitingEmpty gate in paintData keeps a pre-purge
         snapshot poll from repainting the old totals. */
      if (lastSnap) {
        var zeroed = JSON.parse(JSON.stringify(lastSnap));
        if (zeroed.retained) {
          zeroed.retained.bytes = 0;
          zeroed.retained.segments = 0;
          zeroed.retained.span_sec = 0;
          delete zeroed.retained.oldest;
          delete zeroed.retained.newest;
          zeroed.retained.buffered_bytes = 0;
          zeroed.retained.buffered_records = 0;
          zeroed.retained.dropped_records = 0;
          zeroed.retained.dropped_bytes = 0;
        }
        render(zeroed);
        /* The synthetic zeroed snapshot is not daemon confirmation;
           keep the gate until a real snapshot reports no segments. */
        x.purgedAwaitingEmpty = true;
        x.autoQueried = true;
      }
    }
    var autoQueryWaitingSnap = false;
    function maybeAutoRetainedQuery() {
      var x = retainedExplorer;
      if (x.autoQueried || x.loading || x.exporting ||
          x.purgedAwaitingEmpty ||
          !x.canQuery || !x.hasData || !retainedVisible) return;
      /* Stagger behind the Snapshots series fetch: on a
         reload with History in view, running the auto
         query (+ table counts + graph series) in parallel
         with the multi-day Snapshots aggregation is the
         fan burst. History waits for that one fetch to
         settle (capped), then queries as before. Manual
         QUERY is never staggered. */
      var snapBusy = snapExtendedPromise ||
        snapExtendedDeferred;
      if (snapBusy && !autoQueryWaitingSnap) {
        autoQueryWaitingSnap = true;
        var waited = false;
        var go = function () {
          if (waited) return;
          waited = true;
          autoQueryWaitingSnap = false;
          maybeAutoRetainedQuery();
        };
        if (snapExtendedPromise) {
          snapExtendedPromise.then(go, go);
        } else {
          /* Still idle-deferred: poll briefly until the
           * fetch starts, then wait on its promise. */
          var check = function () {
            if (waited) return;
            if (snapExtendedPromise) {
              snapExtendedPromise.then(go, go);
            } else if (snapExtendedDeferred) {
              setTimeout(check, 25);
            } else go();
          };
          setTimeout(check, 25);
        }
        setTimeout(go, 8000);
        return;
      }
      if (snapBusy) return;
      /* Refresh a preset range to now: From/To were stamped at
         page build and go stale while the section sits below
         the fold or data is still accumulating. */
      if (x.preset !== 'custom') {
        setRetainedPreset(x.preset, x.presetSeconds, false);
      } else {
        resetRetainedPage();
      }
      if (!retainedRange().valid) return;
      x.graphDeferrableOnce = true;
      runRetainedQuery(1, true);
    }
    function updateRetainedExplorerState(snap) {
      var r = snap && snap.retained;
      var x = retainedExplorer;
      var disks = {};
      arr(snap && snap.disks).concat(arr(snap && snap.other_disks))
        .forEach(function (d) {
          var name = d.logical || d.name || d.device;
          if (name) disks[name] = true;
        });
      arr(r && r.pools).forEach(function (pool) {
        if (pool.logical) disks[pool.logical] = true;
      });
      /* Preserve the selection across polls: rebuild the
         checkbox list only when the known-disk set changes,
         keep selected disks that have since disappeared (they
         may still exist in the retained range), and never
         clobber a pending edit while the popover is open. */
      retainedDiskSelection.forEach(function (name) {
        disks[name] = true;
      });
      var diskNames = Object.keys(disks).sort(naturalCmp);
      var diskKey = diskNames.join('\n');
      if (diskKey !== retainedDiskOptionsKey) {
        var pending = retainedDiskPopOpen()
          ? retainedDiskPending() : retainedDiskSelection;
        retainedDiskOptionsKey = diskKey;
        retainedDiskNames = diskNames;
        if (retainedDiskPopOpen()) {
          var active = document.activeElement;
          var activeKey = active && retainedDiskList.contains(active)
            ? (active.getAttribute('data-disk') || '') : null;
          buildRetainedDiskList(pending);
          if (activeKey !== null) {
            Array.prototype.forEach.call(
              retainedDiskList.querySelectorAll(
                'input[type="checkbox"]'),
              function (box) {
                if ((box.getAttribute('data-disk') || '') ===
                    activeKey) box.focus();
              });
          }
        }
      }
      if (x.purgedAwaitingEmpty && r && !(r.segments > 0) &&
          !(typeof purgeReloading !== 'undefined' &&
            purgeReloading)) {
        /* Daemon confirmed the purge: auto-query may resume when
           new history accumulates. The synthetic zeroed
           snapshot during purge reload is not confirmation. */
        x.purgedAwaitingEmpty = false;
        x.autoQueried = false;
        /* The synthetic zeroed snapshot rendered by
           clearRetainedExplorerAfterPurge is not daemon
           confirmation; keep the cross-reload gate until a
           real snapshot after the reload confirms. */
        if (typeof purgeReloading === 'undefined' ||
            !purgeReloading) clearPurgeGate();
      }
      if (x.purgedAwaitingEmpty && r) {
        r = JSON.parse(JSON.stringify(r));
        r.bytes = 0; r.segments = 0; r.span_sec = 0;
        delete r.oldest; delete r.newest;
        r.buffered_bytes = 0; r.buffered_records = 0;
      }
      paintRetainedWarning(retainedExplorerWarning, r);
      paintRetainedPresetAvailability(r);
      if (typeof paintIndexProgress === 'function') {
        paintIndexProgress(snap);
      }
      var ram = snap && snap.ram_history;
      var ramHasData = !!((ram && (ram.bytes > 0 ||
        ram.segments > 0)) || arr(snap && snap.history).length);
      x.hasData = ramHasData ||
        !!(r && (r.bytes > 0 || r.segments > 0));
      /* History is always queryable from the RAM ring once a
         daemon snapshot exists; Extended History storage only
         gates the longer presets. */
      x.canQuery = !!snap;
      if (!snap) {
        retainedStateEl.textContent =
          'History state unavailable from this daemon snapshot.';
      } else if (!r) {
        retainedStateEl.textContent =
          'History · RAM last hour. Extended History state ' +
          'unavailable from this daemon snapshot.';
      } else if (!r.available) {
        retainedStateEl.textContent =
          'History · RAM last hour. Extended History requires ' +
          'a cache pool; no pool is available.';
      } else if (!r.enabled && !(r.bytes > 0 || r.segments > 0)) {
        retainedStateEl.textContent =
          'History · RAM last hour. Extended History is off; ' +
          'enable it in Settings to persist history on ' +
          (r.pool || 'the cache pool') + '.';
      } else {
        retainedStateEl.textContent = r.enabled
          ? 'History · RAM last hour · Extended History on ' +
            (r.pool || 'cache pool') + ' · ' +
            fmtBytes(r.bytes || 0) + ' · ' +
            (r.segments || 0) + ' segments · ' +
            fmtSpan(x.extendedSpanSec) + ' persisted.'
          : 'History · RAM last hour · Extended History ' +
            'collection is off; existing storage on ' +
            (r.pool || 'the cache pool') + ' · ' +
            fmtBytes(r.bytes || 0) + '.';
      }
      if (snap && indexProgressState &&
          !indexProgressState.total.complete) {
        retainedStateEl.textContent += ' Indexing ' +
          indexPercentText(indexProgressState.total) +
          ' complete (' +
          indexProgressState.total.remaining +
          ' sealed segments remaining; unindexed captures ' +
          'scan exactly).';
      }
      /* A selected longer preset can become unavailable
         (purge, pool loss, Extended History disabled): fall
         back to the always-available RAM hour and re-query
         if the explorer was already showing data. */
      if (!retainedPresetEnabled(x.preset)) {
        var wasQueried = x.queried;
        setRetainedPreset('1h', 3600, false);
        if (wasQueried && retainedVisible &&
            !x.loading && !x.exporting) {
          runRetainedQuery(1, true);
        } else {
          x.autoQueried = false;
        }
      }
      [retainedFrom, retainedTo, retainedTableSel, retainedDiskBtn,
       retainedSearch, retainedCorrelation,
       retainedPageSize].forEach(function (input) {
        input.disabled = !x.canQuery;
      });
      if (!x.canQuery) {
        closeRetainedDiskPop(false);
        closeRetainedComboboxes(null);
      }
      if (!x.canQuery && (x.graphMeta || x.graphLoading)) {
        runRetainedGraph(false);
      }
      paintRetainedPager();
      maybeAutoRetainedQuery();
    }
    if (typeof IntersectionObserver !== 'undefined') {
      new IntersectionObserver(function (entries) {
        retainedVisible = entries.some(function (entry) {
          return entry.isIntersecting;
        });
        if (retainedVisible) maybeAutoRetainedQuery();
      }, { threshold: 0.01 }).observe(retainedHolder);
    }
    paintRetainedPresetAvailability(null);
    setRetainedPreset('1h', 3600, false);
    renderRetainedRows();
    drawRetainedGraph();

    wireCopy(root, function () { return lastSnap; },
      focusCorrelationCapture, applyElementFilter);

    /* ---- pause / refresh-rate control ---- */
    var viewPoller = null;
    function syncPauseUI() {
      var paused = isPaused();
      root.classList.toggle('iol-paused', paused);
      pauseBtn.textContent = paused ? '▶ Resume' : '⏸ Pause';
      pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
      pauseBtn.setAttribute('aria-label', paused
        ? 'Resume live updates' : 'Pause live updates');
      pauseBtn.title = paused
        ? 'Resume view updates (refresh every ' + lastNonZeroSec +
          's) and jump to the latest snapshot.'
        : 'Pause view updates on all I/O Lens views so rows stay ' +
          'put to read and copy. The daemon keeps collecting; Resume ' +
          'jumps to the latest snapshot. Sets View refresh to 0.';
      refreshSlider.value = String(REFRESH_STEPS.indexOf(refreshSec));
      refreshValue.textContent = paused ? 'paused (0s)'
        : refreshSec + 's';
      if (paused) updateBanner();
    }
    function setRefresh(sec) {
      var wasPaused = isPaused();
      refreshSec = sec;
      if (sec > 0) {
        lastNonZeroSec = sec;
        pausedAt = null;
        if (wasPaused) status.textContent = 'Resuming…';
      } else if (!wasPaused) {
        pausedAt = new Date();
        /* Freeze exactly what is on screen for every view. If
           nothing has rendered yet, the poller's one fetch
           becomes the frozen snapshot instead. */
        if (lastSnap) storeFrozen(lastSnap, pausedAt);
      } else {
        /* Paused from another view/tab: adopt its timestamp. */
        var f = loadFrozen();
        if (f && f.pausedAt) pausedAt = new Date(f.pausedAt);
      }
      try {
        localStorage.setItem('iolens.refreshSec', String(refreshSec));
        localStorage.setItem('iolens.refreshSecPrev',
          String(lastNonZeroSec));
      } catch (e) { /* storage unavailable; view still works */ }
      syncPauseUI();
      if (viewPoller) viewPoller.setIntervalMs(refreshSec * 1000);
    }
    pauseBtn.addEventListener('click', function () {
      setRefresh(isPaused() ? lastNonZeroSec : 0);
    });
    refreshSlider.addEventListener('input', function () {
      setRefresh(REFRESH_STEPS[+refreshSlider.value]);
    });
    function updateBanner() {
      if (!isPaused() || !pausedAt) return;
      var behind = Math.round((Date.now() - pausedAt.getTime()) / 1000);
      banner.textContent = '⏸ Paused at ' + fmtTime(pausedAt) + ' — ' +
        behind + 's behind. Collection continues; I/O Lens views ' +
        '(this page, dashboard tile, Main tab summary) are paused. ' +
        'Copy actions copy exactly what is shown.';
    }
    setInterval(updateBanner, 1000);
    syncPauseUI();
    // Another tab/view changed the shared refresh rate: follow it.
    window.addEventListener('storage', function (e) {
      if (e.key !== 'iolens.refreshSec') return;
      var sec = storedRefreshSec();
      if (sec !== refreshSec) setRefresh(sec);
    });

    /* ---------- Snapshots selection ----------
     * Overall capture timeline: RAM last hour always, plus
     * extended history when enabled. Drag (or Shift+arrows +
     * Enter) selects an absolute range; every view below is
     * restricted to captures/events in that range, aggregated
     * honestly across the selected windows, while capture
     * continues live in the background. The selection is
     * fixed in absolute time, so as the timeline advances it
     * visually slides right-to-left. CLEAR / LIVE returns to
     * the live snapshot. */
    var snapshotsHolder = section('Snapshots',
      'Overall capture timeline — stacked bars over the ' +
      'actual collected range, historical Extended History ' +
      'in greytones and current RAM in read/write colors. ' +
      'Drag to select a range ' +
      '(or focus the graph, Shift+←/→, Enter): Disks, reads, ' +
      'writes, by-disk, metadata, processes, SMB, diagnostics ' +
      'and History then show only that range, ' +
      'aggregated across its capture windows. Ctrl/Cmd+Click ' +
      'any Correlation cell to focus every view on that one ' +
      'capture, or any data cell to pivot the filter to ' +
      'that element (Shift+Ctrl/Cmd+Click adds a dimension; ' +
      'plain click copies). Capture continues live; the fixed selection ' +
      'slides left as time advances. CLEAR / LIVE returns ' +
      'to live.',
      'iol-snapshots', ICONS.retained);
    var snapGraphWrap = el('div', 'iol-snap-graph-wrap');
    var snapGraphBox = el('div', 'iol-snap-graph-box');
    var snapGraph = document.createElement('canvas');
    snapGraph.className = 'iol-snap-graph';
    snapGraph.tabIndex = 0;
    snapGraph.setAttribute('role', 'img');
    snapGraph.setAttribute('aria-label',
      'Overall capture timeline. Drag, or use SELECT RANGE and tap start and end, to select a time range. ' +
      'Keyboard: left and right arrows move the inspection ' +
      'point, Shift plus arrows extends a selection, Enter ' +
      'applies it, Escape clears to live.');
    var snapSelOverlay = el('div', 'iol-snap-sel');
    snapSelOverlay.style.display = 'none';
    var snapFocusLine = el('div', 'iol-snap-focus-line');
    snapFocusLine.style.display = 'none';
    snapFocusLine.setAttribute('aria-hidden', 'true');
    var snapLoading = el('div', 'iol-snap-loading',
      'Loading Extended History\u2026');
    snapLoading.style.display = 'none';
    snapLoading.setAttribute('role', 'status');
    var snapTip = el('div', 'iol-snap-tip');
    snapTip.style.display = 'none';
    snapTip.setAttribute('role', 'status');
    snapGraphBox.appendChild(snapGraph);
    snapGraphBox.appendChild(snapSelOverlay);
    snapGraphBox.appendChild(snapFocusLine);
    snapGraphBox.appendChild(snapLoading);
    snapGraphBox.appendChild(snapTip);
    snapGraphWrap.appendChild(snapGraphBox);
    var snapLegend = el('div', 'iol-snap-legend');
    snapGraphWrap.appendChild(snapLegend);
    var snapBar = el('div', 'iol-snap-bar');
    var snapReadout = el('span', 'iol-snap-readout',
      'Live — drag on the timeline to restrict every view ' +
      'to a selected range.');
    snapReadout.setAttribute('aria-live', 'polite');
    var snapClearBtn = el('button', 'iol-pager-btn',
      'CLEAR / LIVE');
    snapClearBtn.type = 'button';
    snapClearBtn.disabled = true;
    snapBar.appendChild(snapReadout);
    var snapRangeMode = makeRangeSelectMode({
      label: 'Snapshots', surface: snapGraph,
      box: snapGraphBox, minSpan: 2,
      domain: function () {
        var d = snapDomain(lastSnap);
        return d ? { from: d.from, to: d.to } : null;
      },
      timeAt: function (clientX) { return snapTimeAt(clientX); },
      xPct: function (t) {
        if (!snapGeom) return null;
        return snapXAt(t, snapGeom) / snapGeom.width * 100;
      },
      paint: function (st) {
        if (st.active && st.start !== null && st.end !== null) {
          snapDrag = { from: st.start, to: st.end };
          paintSnapOverlay();
          snapDrag = null;
        }
      },
      apply: function (from, to) {
        applyExplicitRangeSelection(from, to);
      },
      cancel: function () { paintSnapOverlay(); },
      clear: function () { clearSnapshotSelection(); },
      onExit: function () {
        flushDeferredSelectionRender();
      }
    });
    snapBar.appendChild(snapRangeMode.toolbar);
    snapBar.appendChild(snapClearBtn);
    snapshotsHolder.appendChild(snapGraphWrap);
    snapshotsHolder.appendChild(snapBar);
    var snapIndexWrap = el('div', 'iol-index-progress');
    snapIndexWrap.setAttribute('role', 'progressbar');
    snapIndexWrap.setAttribute('aria-label',
      'History indexing progress');
    snapIndexWrap.setAttribute('aria-valuemin', '0');
    snapIndexWrap.setAttribute('aria-valuemax', '100');
    snapIndexWrap.setAttribute('aria-valuenow', '100');
    var snapIndexLabel = el('div', 'iol-index-progress-label',
      'Indexing complete');
    var snapIndexTrack = el('div', 'iol-index-progress-track');
    var snapIndexFill = el('div', 'iol-index-progress-fill');
    snapIndexFill.style.width = '100%';
    snapIndexTrack.appendChild(snapIndexFill);
    var snapIndexDetail = el('div',
      'iol-index-progress-detail');
    snapIndexWrap.appendChild(snapIndexLabel);
    snapIndexWrap.appendChild(snapIndexTrack);
    snapIndexWrap.appendChild(snapIndexDetail);
    snapshotsHolder.appendChild(snapIndexWrap);
    function paintIndexProgress(snap) {
      indexProgressState = indexProgressModel(snap);
      var model = indexProgressState;
      if (!model) {
        snapIndexWrap.style.display = 'none';
        return;
      }
      snapIndexWrap.style.display = '';
      var total = model.total;
      var pct = Math.max(0, Math.min(100, total.percent));
      snapIndexFill.style.width = pct + '%';
      snapIndexWrap.setAttribute('aria-valuenow',
        String(Math.round(pct)));
      snapIndexWrap.classList.toggle('iol-index-complete',
        total.complete);
      snapIndexLabel.textContent = total.complete
        ? 'Indexing complete · ' + total.indexed + '/' +
          total.eligible + ' sealed segments indexed'
        : 'Indexing history · ' + indexPercentText(total) +
          ' · ' + total.remaining + ' segment' +
          (total.remaining === 1 ? '' : 's') + ' remaining' +
          (total.etaSec !== null && total.etaSec > 0
            ? ' · ETA ~' + fmtSpan(total.etaSec) : '');
      snapIndexDetail.textContent =
        model.stores.map(indexStoreText).join('  |  ') +
        ' · active tail scans live';
      snapIndexWrap.title =
        'Sealed history segments get a disposable sidecar ' +
        'index in the background at a paced rate. The ' +
        'active segment is never indexed; it scans live. ' +
        'Unindexed segments still answer exactly by scan.';
      paintRetainedSearchHelp();
    }
    /* Sticky filter flyover: fixed just below the Unraid menu
       strip so the active Snapshots range / exact-capture
       focus stays visible while scrolling the filtered views.
       Appended to root (not the Snapshots section) so it also
       shows in section popouts where Snapshots itself is
       hidden; CSS drops it to the top there, where the menu
       strip is gone. */
    var filterFlyover = el('div', 'iol-filter-flyover');
    filterFlyover.style.display = 'none';
    filterFlyover.setAttribute('role', 'status');
    filterFlyover.setAttribute('aria-live', 'polite');
    var filterFlyoverIcon = el('span',
      'iol-filter-flyover-icon');
    filterFlyoverIcon.innerHTML = ICONS.filter;
    filterFlyoverIcon.setAttribute('role', 'img');
    filterFlyoverIcon.setAttribute('aria-label', 'Filter');
    filterFlyoverIcon.title = 'Filter';
    var filterFlyoverText = el('span',
      'iol-filter-flyover-text');
    var filterFlyoverChips = el('span',
      'iol-filter-flyover-chips');
    var filterFlyoverClear = el('button',
      'iol-filter-flyover-clear', '×');
    filterFlyoverClear.type = 'button';
    filterFlyoverClear.title =
      'Clear all filters and return to Live';
    filterFlyoverClear.setAttribute('aria-label',
      'Clear all filters and return to Live');
    filterFlyoverClear.addEventListener('click', function () {
      clearSnapshotSelection();
    });
    filterFlyover.appendChild(filterFlyoverIcon);
    filterFlyover.appendChild(filterFlyoverText);
    filterFlyover.appendChild(filterFlyoverChips);
    filterFlyover.appendChild(filterFlyoverClear);
    root.appendChild(filterFlyover);
    var snapshotSelection = null; // {from,to,source,records}
    /* Selection queries are serialized latest-wins (Jer
       video): drag 1 applies and queries; drag 2 starts
       before it lands. The completing batch must not
       rerender graphs/tables under drag 2, and drag 2's
       batch must not start until drag 1's settles, or
       the two completions race and the older one can
       paint last / cancel the newer selection. */
    var selectionQuerySeq = 0;
    var selectionQueryRunning = null;
    var selectionQueryPending = null;
    var selectionDeferredRender = null;
    function selectionDragActive() {
      return !!(snapDrag ||
        (typeof snapRangeMode !== 'undefined' &&
          snapRangeMode.state.active) ||
        (typeof retainedRangeMode !== 'undefined' &&
          retainedRangeMode.state.active) ||
        retainedExplorer.graphDrag ||
        (typeof diskRangeMode !== 'undefined' &&
          diskRangeMode &&
          diskRangeMode.state.active));
    }
    function selectionQueryBusy() {
      return !!(selectionQueryRunning ||
        selectionQueryPending ||
        (snapshotSelection &&
          snapshotSelection.queryInFlight));
    }
    var snapExtendedSeries = null; // {from,to,points:[{t,r,w}]}
    var snapExtendedFetchedAt = 0;
    var snapExtendedState = 'none';
    // none|loading|deferred|stale|ready|unavailable
    var snapGeom = null;
    var snapDrag = null;
    var snapHover = null;
    var snapKeyboard = null; // {anchor, cursor} epoch sec

    function snapHistoryPoints(snap) {
      return arr(snap && snap.history).map(function (h) {
        var r = 0, w = 0;
        Object.keys(h.disks || {}).forEach(function (k) {
          r += (h.disks[k] || [])[0] || 0;
          w += (h.disks[k] || [])[1] || 0;
        });
        var p = parseInstant(h.time);
        var ws = parseInstant(h.window_start);
        var we = parseInstant(h.window_end) || p;
        return { t: p ? p.ms / 1000 : 0, r: r, w: w,
          start: ws ? ws.ms / 1000 :
            (p ? p.ms / 1000 - (+h.window_sec || 2) : 0),
          end: we ? we.ms / 1000 : (p ? p.ms / 1000 : 0),
          source: 'ram',
          correlation_id: h.correlation_id || null,
          window_start_utc: h.window_start || null,
          window_end_utc: h.window_end || h.time || null };
      }).filter(function (pt) { return pt.t > 0; })
        .sort(function (a, b) { return a.t - b.t; });
    }
    function snapExtendedPoints() {
      return snapExtendedSeries
        ? snapExtendedSeries.points : [];
    }
    /* Reserve the full collected domain immediately from
       retained oldest/newest stats. The Extended series is
       fetched asynchronously; without this the first paint
       is RAM-only (often just the last minute after a daemon
       restart) and then snaps to the multi-day domain when
       the series lands. Bucket starts/ends from the series
       are clamped to this reserved domain so arrival does
       not move the axis either. A fixed selection slides
       left inside the advancing live domain. */
    function snapReservedExtended(snap) {
      var r = snap && snap.retained;
      if (!r || !r.enabled || !r.available) return null;
      var oldest = parseInstant(r.oldest);
      if (!oldest) return null;
      var snapP = parseInstant(snap.time);
      var to = snapP ? Math.floor(snapP.ms / 1000)
        : Math.floor(Date.now() / 1000);
      var depth = (+r.depth_hours || 24) * 3600;
      var from = Math.max(to - depth,
        Math.floor(oldest.ms / 1000));
      var newest = parseInstant(r.newest);
      return { from: from,
        to: newest ? Math.max(from + 1,
          newest.ms / 1000) : to,
        fetchFrom: from, fetchTo: to };
    }
    function snapDomain(snap) {
      var ram = snapHistoryPoints(snap);
      var ext = snapExtendedPoints();
      var reserved = snapReservedExtended(snap);
      var boundary = ram.length ? ram[0].start : null;
      var from = null, to = null;
      if (reserved) {
        from = reserved.from;
        to = reserved.to;
      } else if (ext.length) {
        from = ext[0].t;
        to = ext[ext.length - 1].t +
          (ext[ext.length - 1].bucket_sec || 0);
      }
      if (ram.length) {
        from = from === null ? ram[0].start
          : Math.min(from, ram[0].start);
        to = to === null ? ram[ram.length - 1].end
          : Math.max(to, ram[ram.length - 1].end);
      }
      if (from === null || to === null || !(to > from)) {
        var now = snap ? (parseInstant(snap.time) || {}).ms / 1000
          : Date.now() / 1000;
        if (!now) now = Date.now() / 1000;
        from = now - 60;
        to = now;
        boundary = null;
      }
      var extendedState = !reserved ? 'none'
        : (snapExtendedSeries
          ? (snapExtendedState === 'stale'
              ? 'stale' : 'ready')
          : (snapExtendedState === 'unavailable' ||
             snapExtendedState === 'deferred'
            ? snapExtendedState : 'loading'));
      return { from: from, to: to, boundary: boundary,
        ram: ram, ext: ext, reserved: reserved,
        extendedState: extendedState };
    }
    var snapExtendedKey = '';
    var snapExtendedPromise = null;
    var snapExtendedDeferred = false;
    var snapExtendedIdleDone = false;
    var snapExtendedRetryTimer = null;
    var snapExtendedRetryCount = 0;
    /* Stale-while-revalidate: the Snapshots fetch is
       always deferrable, so a bucket roll serves the
       prior complete series stale (or defers cold)
       instead of aggregating multi-day history on the
       first page. One delayed revalidation, backoff
       capped, refreshes the cache off that path. */
    function scheduleSnapExtendedRetry(res) {
      if (snapExtendedRetryTimer) {
        clearTimeout(snapExtendedRetryTimer);
        snapExtendedRetryTimer = null;
      }
      if (snapExtendedRetryCount >= 4) return;
      var base = Math.max(2,
        +(res && res.retry_after_sec) || 30);
      var delay = base * 1000 * Math.pow(2,
        Math.min(3, snapExtendedRetryCount));
      snapExtendedRetryCount++;
      snapExtendedRetryTimer = setTimeout(function () {
        snapExtendedRetryTimer = null;
        if (lastSnap) {
          maybeFetchSnapExtended(lastSnap, true);
        }
      }, delay);
    }
    function maybeFetchSnapExtended(snap, revalidate) {
      var reserved = snapReservedExtended(snap);
      if (!reserved) {
        snapExtendedSeries = null;
        snapExtendedState = 'none';
        snapExtendedKey = '';
        return;
      }
      /* Quantize the fetch window to bucket boundaries:
         the Extended portion is historical (RAM covers the
         live edge), so reloads and polls inside one bucket
         (~16 min at 4 days) request identical parameters
         and hit the server-side series cache instead of
         re-aggregating every segment. Refetch only when
         the quantized window rolls, or retry an
         unavailable fetch after a minute. */
      var span = Math.max(1,
        reserved.fetchTo - reserved.fetchFrom);
      var bucket = Math.max(60, Math.ceil(span / 360));
      var from = Math.floor(reserved.fetchFrom / bucket) *
        bucket;
      var to = Math.floor(reserved.fetchTo / bucket) * bucket;
      if (to <= from) to = reserved.fetchTo;
      var key = from + '|' + to;
      if (!revalidate && key === snapExtendedKey &&
          (snapExtendedSeries || snapExtendedPromise ||
           Date.now() - snapExtendedFetchedAt < 60000)) {
        return;
      }
      if (snapExtendedPromise) return;
      if (snapExtendedDeferred) return;
      if (!revalidate && !snapExtendedSeries &&
          !snapExtendedIdleDone) {
        /* First fetch waits for idle so first paint and
           the live tables are not competing with the
           multi-day aggregation for CPU. The reserved
           domain + loading placeholder already paint. */
        snapExtendedDeferred = true;
        snapExtendedState = 'loading';
        whenIdle(function () {
          snapExtendedDeferred = false;
          snapExtendedIdleDone = true;
          if (lastSnap) maybeFetchSnapExtended(lastSnap);
        });
        return;
      }
      snapExtendedKey = key;
      snapExtendedFetchedAt = Date.now();
      if (!snapExtendedSeries) snapExtendedState = 'loading';
      snapExtendedPromise = postConfig({
        action: 'retained_disk_series',
        source: 'extended', from: String(from),
        to: String(to), buckets: '360', disk: '', disks: '',
        deferrable: '1',
        revalidate: revalidate ? '1' : '0' })
        .then(function (out) {
          if (!out.res || !out.res.ok) {
            if (!snapExtendedSeries) {
              snapExtendedState = 'unavailable';
              drawSnapGraph(lastSnap);
            }
            return;
          }
          if (out.res.deferred) {
            /* Cold, no cache: placeholder stays, one
               delayed retry computes. With a series
               already on screen it stays, marked stale. */
            snapExtendedState = snapExtendedSeries
              ? 'stale' : 'deferred';
            drawSnapGraph(lastSnap);
            scheduleSnapExtendedRetry(out.res);
            return;
          }
          var byBucket = {};
          arr(out.res.series).forEach(function (entry) {
            arr(entry.points).forEach(function (pt) {
              var t = Array.isArray(pt) ? pt[0] : pt.t;
              var read = Array.isArray(pt) ? pt[1]
                : pt.read_mbs;
              var write = Array.isArray(pt) ? pt[2]
                : pt.write_mbs;
              var b = byBucket[t] ||
                (byBucket[t] = { t: t, r: 0, w: 0,
                  source: 'extended',
                  bucket_sec: out.res.bucket_sec || 0 });
              b.r += read || 0;
              b.w += write || 0;
            });
          });
          var points = Object.keys(byBucket).map(function (k) {
            return byBucket[k];
          }).sort(function (a, b) { return a.t - b.t; });
          /* A stale answer carries its cached window in
             from/to; keep that, never relabel it as the
             requested window. */
          snapExtendedSeries = {
            from: +out.res.from || from,
            to: +out.res.to || to,
            points: points };
          if (out.res.stale) {
            snapExtendedState = 'stale';
            drawSnapGraph(lastSnap);
            scheduleSnapExtendedRetry(out.res);
          } else {
            snapExtendedState = 'ready';
            snapExtendedRetryCount = 0;
            if (snapExtendedRetryTimer) {
              clearTimeout(snapExtendedRetryTimer);
              snapExtendedRetryTimer = null;
            }
            drawSnapGraph(lastSnap);
          }
        }).catch(function () {
          if (!snapExtendedSeries) {
            snapExtendedState = 'unavailable';
            drawSnapGraph(lastSnap);
          }
        }).then(function () {
          snapExtendedPromise = null;
          /* Window rolled while this fetch was in flight:
             fetch the new window now (deferrable, so the
             server serves stale/deferred, never a burst).
             Same-window calls dedupe inside. */
          if (lastSnap) maybeFetchSnapExtended(lastSnap);
        });
    }
    /* Broken time axis (Jer): Extended History compresses
       on the left, RAM always keeps a usable last inch on
       the right (120px desktop, 88px phone) so the last
       30 minutes stay selectable on multi-day domains.
       Mapping is piecewise-linear and exact in both
       segments; hover, drag, handles, ruler, overlay, and
       keyboard all share these two functions. */
    function snapAxisGeom(domain, width) {
      var padL = 44, padR = 8;
      var plotW = Math.max(1, width - padL - padR);
      var geom = { from: domain.from, to: domain.to,
        boundary: domain.boundary, width: width, height: 150,
        padL: padL, padR: padR, padT: 8, padB: 20,
        plotW: plotW, broken: false,
        boundaryX: padL + plotW, ramWidth: 0,
        extWidth: plotW };
      var b = domain.boundary;
      if (b === null || !(b > domain.from) ||
          !(b < domain.to) ||
          !(domain.reserved || domain.ext.length)) {
        return geom;
      }
      var ramSpan = domain.to - b;
      var natural = plotW * ramSpan /
        Math.max(1, domain.to - domain.from);
      var minRam = width < 560 ? 88 : 120;
      var ramWidth = Math.min(
        Math.max(natural, minRam), plotW * 0.45);
      geom.ramWidth = ramWidth;
      geom.extWidth = plotW - ramWidth;
      geom.boundaryX = padL + geom.extWidth;
      geom.broken = ramWidth > natural + 0.5;
      return geom;
    }
    function snapXAt(t, geom) {
      var plotW = geom.plotW ||
        (geom.width - geom.padL - geom.padR);
      if (!geom.broken && !geom.ramWidth) {
        return geom.padL + plotW * (t - geom.from) /
          Math.max(1, geom.to - geom.from);
      }
      if (t <= geom.boundary) {
        return geom.padL + geom.extWidth *
          (t - geom.from) /
          Math.max(1, geom.boundary - geom.from);
      }
      return geom.boundaryX + geom.ramWidth *
        (t - geom.boundary) /
        Math.max(1, geom.to - geom.boundary);
    }
    function snapTimeFromPx(px, geom) {
      var plotW = geom.plotW ||
        (geom.width - geom.padL - geom.padR);
      px = Math.max(geom.padL,
        Math.min(geom.padL + plotW, px));
      if (!geom.broken && !geom.ramWidth) {
        return geom.from + (px - geom.padL) / plotW *
          (geom.to - geom.from);
      }
      if (px <= geom.boundaryX) {
        return geom.from + (px - geom.padL) /
          Math.max(1, geom.extWidth) *
          (geom.boundary - geom.from);
      }
      return geom.boundary + (px - geom.boundaryX) /
        Math.max(1, geom.ramWidth) *
        (geom.to - geom.boundary);
    }
    function paintSnapLegend(domain) {
      snapLegend.textContent = '';
      function item(color, label) {
        var span = el('span', 'iol-snap-legend-item');
        var sw = el('span', 'iol-snap-legend-swatch');
        sw.style.background = color;
        span.appendChild(sw);
        span.appendChild(document.createTextNode(label));
        snapLegend.appendChild(span);
      }
      if (domain.ext.length || domain.reserved) {
        item('#9aa0a6', 'Extended History read');
        item('#5f6368', 'Extended History write');
      }
      if (domain.ram.length) {
        item(colors.graphRead, 'RAM read');
        item(colors.graphWrite, 'RAM write');
      }
      if (domain.extendedState === 'stale') {
        var staleNote = el('span', 'iol-snap-legend-item',
          'Extended History stale — refreshing…');
        staleNote.title = 'Showing the last complete ' +
          'Extended History series while a fresh one is ' +
          'computed in the background.';
        snapLegend.appendChild(staleNote);
      }
      if ((domain.ext.length || domain.reserved) && domain.ram.length &&
          domain.boundary !== null) {
        var boundary = el('span', 'iol-snap-legend-item',
          '┊ RAM begins ' + fmtInstant(new Date(
            domain.boundary * 1000).toISOString()) +
          ' · broken axis, RAM expanded');
        boundary.title = 'Boundary between historical ' +
          'Extended History (grey, compressed) and current ' +
          'RAM capture (read/write colors, expanded to a ' +
          'usable width). Broken time axis: each side has ' +
          'its own scale and ruler.';
        snapLegend.appendChild(boundary);
      }
      snapLegend.style.display =
        snapLegend.children.length ? '' : 'none';
    }
    function drawSnapGraph(snap) {
      /* Freeze visual updates while selecting/dragging: a
         poll redraw (canvas reset, domain slide) mid-drag
         cancels iOS pointer tracking and moves the target
         under the finger. Data keeps collecting; the graph
         catches up on APPLY/CANCEL. */
      if ((snapRangeMode.state.active || snapDrag ||
           selectionQueryBusy()) && snapGeom) {
        paintSnapOverlay();
        if (snapRangeMode.state.active) snapRangeMode.paint();
        return;
      }
      var domain = snapDomain(snap);
      var width = snapGraphBox.clientWidth || 900;
      var height = 150;
      var dpr = window.devicePixelRatio || 1;
      snapGraph.width = Math.round(width * dpr);
      snapGraph.height = Math.round(height * dpr);
      snapGraph.style.height = height + 'px';
      snapGraph.setAttribute('data-domain-from',
        String(domain.from));
      snapGraph.setAttribute('data-domain-to',
        String(domain.to));
      snapGraph.setAttribute('data-boundary',
        domain.boundary === null ? '' :
          String(domain.boundary));
      snapGraph.setAttribute('data-graph-type', 'stacked-bars');
      snapGraph.setAttribute('data-extended-state',
        domain.extendedState);
      snapGraph.setAttribute('aria-busy',
        domain.extendedState === 'loading' ||
        domain.extendedState === 'deferred'
          ? 'true' : 'false');
      var snapPlaceholder =
        domain.extendedState === 'loading' ||
        domain.extendedState === 'deferred' ||
        domain.extendedState === 'unavailable';
      snapLoading.textContent =
        domain.extendedState === 'unavailable'
          ? 'Extended History unavailable \u2014 retrying\u2026'
          : domain.extendedState === 'deferred'
          ? 'Extended History deferred \u2014 loading shortly\u2026'
          : 'Loading Extended History\u2026';
      snapLoading.style.display = snapPlaceholder ? '' : 'none';
      paintSnapLegend(domain);
      var ctx = snapGraph.getContext &&
        snapGraph.getContext('2d');
      snapGeom = snapAxisGeom(domain, width);
      snapGraph.setAttribute('data-axis',
        snapGeom.broken ? 'broken' : 'linear');
      snapGraph.setAttribute('data-ram-width',
        String(Math.round(snapGeom.ramWidth)));
      snapGraph.setAttribute('data-boundary-x',
        String(Math.round(snapGeom.boundaryX)));
      paintSnapOverlay();
      var rulerSteps = [
        [60, 900], [300, 900], [900, 3600],
        [3600, 21600], [21600, 86400],
        [43200, 86400], [86400, 604800]
      ];
      function chooseRuler(segSpan, segWidth, minMinor) {
        var chosen = rulerSteps[rulerSteps.length - 1];
        for (var i = 0; i < rulerSteps.length; i++) {
          if (rulerSteps[i][0] < (minMinor || 900)) continue;
          if (segWidth * rulerSteps[i][0] /
                Math.max(1, segSpan) >= 8 &&
              segSpan / rulerSteps[i][1] <= 10) {
            chosen = rulerSteps[i];
            break;
          }
        }
        return chosen;
      }
      var extRuler = chooseRuler(
        (domain.boundary || domain.to) - domain.from,
        snapGeom.extWidth);
      var ramRuler = chooseRuler(
        domain.to - (domain.boundary || domain.from),
        snapGeom.ramWidth || snapGeom.plotW, 60);
      var ruler = snapGeom.broken ? extRuler
        : chooseRuler(domain.to - domain.from, snapGeom.plotW);
      snapGraph.setAttribute('data-ruler-minor-sec',
        String(ruler[0]));
      snapGraph.setAttribute('data-ruler-major-sec',
        String(ruler[1]));
      snapGraph.setAttribute('data-ram-ruler-minor-sec',
        String(ramRuler[0]));
      snapGraph.setAttribute('data-ram-ruler-major-sec',
        String(ramRuler[1]));
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      var plotW = Math.max(1,
        width - snapGeom.padL - snapGeom.padR);
      var plotH = height - snapGeom.padT - snapGeom.padB;
      var span = Math.max(1, domain.to - domain.from);
      function x(t) { return snapXAt(t, snapGeom); }
      /* Always stacked bars (Jer), regardless of the shared
         graph_type preference: read stacks up, write stacks
         down. Samples are binned to pixel columns with
         duration-weighted averages so a 7-day domain does
         not overdraw thousands of RAM bars into the last
         hour. Historical Extended bars are greytones; the
         current RAM window uses the read/write colors. */
      var binCount = Math.max(1, Math.floor(plotW));
      var binEdges = [];
      for (var be = 0; be <= binCount; be++) {
        binEdges.push(snapTimeFromPx(
          snapGeom.padL + be * plotW / binCount, snapGeom));
      }
      var bins = [];
      for (var bi = 0; bi < binCount; bi++) {
        bins.push({ extR: 0, extW: 0, extWeight: 0,
          ramR: 0, ramW: 0, ramWeight: 0 });
      }
      function addInterval(pt, start, end, prefix) {
        if (!(end > start)) return;
        var first = Math.max(0, Math.min(binCount - 1,
          Math.floor((x(start) - snapGeom.padL) /
            plotW * binCount)));
        var last = Math.max(0, Math.min(binCount - 1,
          Math.floor((x(Math.min(end, domain.to)) -
            snapGeom.padL) / plotW * binCount)));
        for (var i = first; i <= last; i++) {
          var overlap = Math.min(end, binEdges[i + 1]) -
            Math.max(start, binEdges[i]);
          if (!(overlap > 0)) continue;
          bins[i][prefix + 'R'] += pt.r * overlap;
          bins[i][prefix + 'W'] += pt.w * overlap;
          bins[i][prefix + 'Weight'] += overlap;
        }
      }
      domain.ext.forEach(function (pt) {
        var end = pt.t + (pt.bucket_sec || span / binCount);
        if (domain.boundary !== null) {
          end = Math.min(end, domain.boundary);
        }
        addInterval(pt, pt.t, end, 'ext');
      });
      domain.ram.forEach(function (pt) {
        addInterval(pt, pt.start, pt.end, 'ram');
      });
      var maxR = 0, maxW = 0;
      bins.forEach(function (bin) {
        ['ext', 'ram'].forEach(function (prefix) {
          var weight = bin[prefix + 'Weight'];
          if (!weight) return;
          maxR = Math.max(maxR, bin[prefix + 'R'] / weight);
          maxW = Math.max(maxW, bin[prefix + 'W'] / weight);
        });
      });
      maxR = Math.max(1, maxR);
      maxW = Math.max(1, maxW);
      var scale = plotH / (maxR + maxW);
      var baseline = snapGeom.padT + maxR * scale;
      var axisY = snapGeom.padT + plotH;
      ctx.strokeStyle = 'rgba(128,128,128,0.35)';
      ctx.beginPath();
      ctx.moveTo(snapGeom.padL, snapGeom.padT);
      ctx.lineTo(snapGeom.padL, snapGeom.padT + plotH);
      ctx.lineTo(snapGeom.padL + plotW, snapGeom.padT + plotH);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(128,128,128,0.55)';
      ctx.beginPath();
      ctx.moveTo(snapGeom.padL, baseline);
      ctx.lineTo(snapGeom.padL + plotW, baseline);
      ctx.stroke();
      function drawBin(bin, prefix, readColor, writeColor,
          clipLeft, clipRight) {
        var weight = bin[prefix + 'Weight'];
        if (!weight) return;
        var left = Math.max(clipLeft,
          snapGeom.padL + bin._index * plotW / binCount);
        var right = Math.min(clipRight,
          snapGeom.padL +
            (bin._index + 1) * plotW / binCount);
        if (!(right > left)) return;
        var readH = bin[prefix + 'R'] / weight * scale;
        var writeH = bin[prefix + 'W'] / weight * scale;
        ctx.fillStyle = readColor;
        ctx.fillRect(left, baseline - readH,
          Math.max(1, right - left), readH);
        ctx.fillStyle = writeColor;
        ctx.fillRect(left, baseline,
          Math.max(1, right - left), writeH);
      }
      /* No bars until the Extended series lands: RAM-only
         bars at a reserved multi-day scale (with a RAM-only
         Y scale) would be misleading and would rescale on
         arrival. Axes/ruler/labels/legend are already at
         their final geometry behind the placeholder. */
      if (!snapPlaceholder) bins.forEach(function (bin, i) {
        bin._index = i;
        var boundaryX = domain.boundary === null
          ? snapGeom.padL + plotW : x(domain.boundary);
        drawBin(bin, 'ext', '#9aa0a6', '#5f6368',
          snapGeom.padL, boundaryX);
        drawBin(bin, 'ram', colors.graphRead, colors.graphWrite,
          boundaryX, snapGeom.padL + plotW);
      });
      if (domain.ext.length && domain.ram.length &&
          domain.boundary !== null &&
          domain.boundary > domain.from &&
          domain.boundary < domain.to) {
        var bx = x(domain.boundary);
        ctx.strokeStyle = 'rgba(232,89,12,0.95)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(bx, snapGeom.padT);
        ctx.lineTo(bx, snapGeom.padT + plotH);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(232,89,12,0.95)';
        ctx.font = '11px sans-serif';
        var label = snapGeom.broken
          ? 'RAM last ' + fmtSpan(domain.to - domain.boundary)
          : 'RAM \u2192';
        maskedCanvasText(ctx, label,
          Math.min(width - snapGeom.padR -
            ctx.measureText(label).width, bx + 4),
          snapGeom.padT + 10, 'rgba(255,150,80,0.98)');
        if (snapGeom.broken) {
          ctx.fillStyle = 'rgba(128,128,128,0.95)';
          maskedCanvasText(ctx, 'Extended compressed',
            snapGeom.padL + 72, snapGeom.padT + 10,
            'rgba(230,230,230,0.95)');
          /* Axis-break slashes at the boundary. */
          ctx.strokeStyle = 'rgba(232,89,12,0.95)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          [-4, 2].forEach(function (off) {
            ctx.moveTo(bx + off, axisY + 2);
            ctx.lineTo(bx + off + 5, axisY - 8);
          });
          ctx.stroke();
        }
      }
      ctx.fillStyle = 'rgba(128,128,128,0.9)';
      ctx.font = '11px sans-serif';
      maskedCanvasText(ctx, fmtMBs(maxR) + ' MB/s', 2,
        snapGeom.padT + 10, 'rgba(230,230,230,0.95)');
      /* Adaptive rulers, one per axis segment: Extended
         ticks use the compressed scale, RAM ticks the
         expanded scale (quarter-hour minors/hour majors on
         an hour of RAM). Ticks align to the selected
         display time zone, including DST offsets. */
      function rulerTicks(step, segFrom, segTo) {
        var zone = displayTimeZone === 'UTC' ? 'UTC'
          : (effectiveTimeZone() || browserTimeZoneName());
        var offset = zone === 'UTC' ? 0
          : zoneOffsetMinutesAt(segFrom * 1000, zone) * 60;
        var first = Math.ceil((segFrom + offset) / step) *
          step - offset;
        var ticks = [];
        for (var t = first; t <= segTo && ticks.length < 500;
             t += step) {
          if (zone !== 'UTC') {
            var nextOffset =
              zoneOffsetMinutesAt(t * 1000, zone) * 60;
            if (nextOffset !== offset) {
              offset = nextOffset;
              t = Math.ceil((t + offset) / step) * step - offset;
              if (t > segTo) break;
            }
          }
          ticks.push(t);
        }
        return ticks;
      }
      var rulerSegments = snapGeom.broken
        ? [{ from: domain.from, to: domain.boundary,
             ruler: extRuler },
           { from: domain.boundary, to: domain.to,
             ruler: ramRuler }]
        : [{ from: domain.from, to: domain.to, ruler: ruler }];
      ctx.lineWidth = 1;
      rulerSegments.forEach(function (seg) {
        ctx.strokeStyle = 'rgba(128,128,128,0.55)';
        ctx.beginPath();
        rulerTicks(seg.ruler[0], seg.from, seg.to)
          .forEach(function (t) {
            var tx = x(t);
            ctx.moveTo(tx, axisY);
            ctx.lineTo(tx, axisY - 5);
          });
        ctx.stroke();
        ctx.strokeStyle = 'rgba(128,128,128,0.9)';
        ctx.beginPath();
        rulerTicks(seg.ruler[1], seg.from, seg.to)
          .forEach(function (t) {
            var tx = x(t);
            ctx.moveTo(tx, axisY);
            ctx.lineTo(tx, axisY - 10);
          });
        ctx.stroke();
      });
      function majorLabel(t, majorStep) {
        var d = new Date(t * 1000);
        if (majorStep < 86400) {
          return fmtClockAxis(d).slice(0, 5);
        }
        if (displayTimeZone === 'UTC') {
          return d.toISOString().slice(0, 10);
        }
        var parts = zoneParts(d, effectiveTimeZone());
        return parts.year + '-' + parts.month + '-' + parts.day;
      }
      ctx.fillStyle = 'rgba(128,128,128,0.95)';
      ctx.font = '11px sans-serif';
      function endpointLabel(t) {
        var d = new Date(t * 1000);
        var clock = fmtClockAxis(d) + ' ' + zoneAbbreviation(d);
        return span > 86400
          ? fmtInstant(d.toISOString()).slice(0, 10) + ' ' + clock
          : clock;
      }
      var fromLabelW =
        ctx.measureText(endpointLabel(domain.from)).width;
      var toLabelW =
        ctx.measureText(endpointLabel(domain.to)).width;
      var boundaryLabel = snapGeom.broken
        ? fmtClockAxis(new Date(domain.boundary * 1000))
            .slice(0, 5) : '';
      var boundaryLabelW = boundaryLabel
        ? ctx.measureText(boundaryLabel).width : 0;
      rulerSegments.forEach(function (seg, segIdx) {
        var leftLimit = segIdx === 0
          ? snapGeom.padL + fromLabelW + 12
          : snapGeom.boundaryX + boundaryLabelW / 2 + 8;
        var rightLimit = segIdx === rulerSegments.length - 1
          ? width - snapGeom.padR - toLabelW - 12
          : snapGeom.boundaryX - boundaryLabelW / 2 - 8;
        var lastRight = leftLimit;
        rulerTicks(seg.ruler[1], seg.from, seg.to)
          .forEach(function (t) {
            if (snapGeom.broken &&
                Math.abs(t - domain.boundary) < 1) return;
            var tx = x(t);
            var label = majorLabel(t, seg.ruler[1]);
            var labelW = ctx.measureText(label).width;
            var left = tx - labelW / 2;
            if (left < lastRight ||
                left + labelW > rightLimit) return;
            maskedCanvasText(ctx, label, left, height - 5,
              'rgba(230,230,230,0.95)');
            lastRight = left + labelW + 10;
          });
      });
      if (boundaryLabel &&
          snapGeom.boundaryX + boundaryLabelW / 2 <
            width - snapGeom.padR - toLabelW - 8) {
        ctx.fillStyle = 'rgba(232,89,12,0.95)';
        maskedCanvasText(ctx, boundaryLabel,
          snapGeom.boundaryX - boundaryLabelW / 2,
          height - 5, 'rgba(255,150,80,0.98)');
        ctx.fillStyle = 'rgba(128,128,128,0.95)';
      }
      ctx.fillStyle = 'rgba(128,128,128,0.9)';
      function axisLabel(t) {
        return endpointLabel(t);
      }
      maskedCanvasText(ctx, axisLabel(domain.from),
        snapGeom.padL, height - 5, 'rgba(230,230,230,0.95)');
      var endLabel = axisLabel(domain.to);
      maskedCanvasText(ctx, endLabel,
        width - snapGeom.padR -
          ctx.measureText(endLabel).width, height - 5,
        'rgba(230,230,230,0.95)');
      if (snapHover) {
        ctx.strokeStyle = 'rgba(128,128,128,0.7)';
        ctx.beginPath();
        ctx.moveTo(x(snapHover.t), snapGeom.padT);
        ctx.lineTo(x(snapHover.t), snapGeom.padT + plotH);
        ctx.stroke();
      }
    }
    function paintSnapOverlay() {
      if (!snapGeom) return;
      var sel = snapDrag
        ? { from: Math.min(snapDrag.from, snapDrag.to),
            to: Math.max(snapDrag.from, snapDrag.to) }
        : (snapshotSelection &&
           (snapshotSelection.rangeExplicit ||
            snapshotSelection.correlationId)
          ? snapshotSelection : null);
      if (!sel) {
        snapSelOverlay.style.display = 'none';
        snapFocusLine.style.display = 'none';
        return;
      }
      var left = snapXAt(sel.from, snapGeom);
      var right = snapXAt(sel.to, snapGeom);
      left = Math.max(snapGeom.padL, left);
      right = Math.min(snapGeom.width - snapGeom.padR, right);
      var mid = (left + right) / 2;
      var exactCapture = !!(snapshotSelection &&
        snapshotSelection.correlationId && !snapDrag);
      /* High-contrast vertical line only for an exact capture,
         visible even when a 2-second capture is sub-pixel on a
         multi-day domain. Range selections use the overlay and
         its edges; a midpoint line would imply a focal instant
         that the range does not have. */
      snapFocusLine.style.display = exactCapture ? '' : 'none';
      snapFocusLine.style.left = (mid - 1.5) + 'px';
      snapFocusLine.style.top = snapGeom.padT + 'px';
      snapFocusLine.style.height =
        (snapGeom.height - snapGeom.padT - snapGeom.padB) + 'px';
      snapFocusLine.classList.toggle('iol-snap-focus-exact',
        exactCapture);
      if (right - left < 3) {
        var w = 3;
        left = Math.max(snapGeom.padL,
          Math.min(mid - w / 2,
            snapGeom.width - snapGeom.padR - w));
        right = left + w;
      }
      snapSelOverlay.style.display = '';
      snapSelOverlay.style.left = left + 'px';
      snapSelOverlay.style.width = (right - left) + 'px';
      snapSelOverlay.style.top = snapGeom.padT + 'px';
      snapSelOverlay.style.height =
        (snapGeom.height - snapGeom.padT - snapGeom.padB) + 'px';
    }
    function snapTimeAt(clientX) {
      if (!snapGeom) return null;
      var rect = snapGraph.getBoundingClientRect();
      return snapTimeFromPx(clientX - rect.left, snapGeom);
    }
    function snapNearest(t) {
      var domain = snapDomain(lastSnap);
      var useRam = domain.boundary === null ||
        t >= domain.boundary;
      var points = useRam ? domain.ram : domain.ext;
      var best = null;
      points.forEach(function (pt) {
        if (!best || Math.abs(pt.t - t) <
            Math.abs(best.t - t)) best = pt;
      });
      return best;
    }
    /* Compact Snapshots tooltip (Jer): at most three short
       lines (time/source, R/W, short correlation). Full UTC,
       capture window/bucket, boundary, and selection detail
       go to the status line below the graph and the tooltip
       title, so the cursor/selection stays visible. */
    function snapTipInfo(t) {
      var domain = snapDomain(lastSnap);
      var near = snapNearest(t);
      var source = near
        ? (near.source === 'ram' ? 'RAM' : 'Extended History')
        : '';
      var lines = [fmtInstant(new Date(t * 1000).toISOString()) +
        (source ? ' · ' + source : '')];
      if (near) {
        lines.push('↑ ' + fmtMBs(near.r) + ' MB/s · ↓ ' +
          fmtMBs(near.w) + ' MB/s');
      }
      var boundaryNear = domain.boundary !== null &&
        domain.ext.length && domain.ram.length &&
        Math.abs(t - domain.boundary) <= Math.max(2,
          (t >= domain.boundary
            ? domain.to - domain.boundary
            : domain.boundary - domain.from) / 120);
      if (near && near.correlation_id) {
        lines.push(compactCorrelation(near.correlation_id));
      } else if (boundaryNear) {
        lines.push('┊ RAM begins');
      } else if (near && near.bucket_sec) {
        lines.push(fmtSpan(near.bucket_sec) + ' bucket');
      }
      var detail = ['UTC ' +
        new Date(t * 1000).toISOString()];
      if (source) detail.push(source);
      if (boundaryNear) {
        detail.push('Boundary: Extended History | RAM begins ' +
          fmtInstantUTC(new Date(
            domain.boundary * 1000).toISOString()));
      }
      if (near && near.correlation_id) {
        detail.push('Correlation ID: ' + near.correlation_id);
        if (near.window_start_utc) {
          detail.push('Capture window: ' +
            fmtInstantUTC(near.window_start_utc) + ' → ' +
            fmtInstantUTC(near.window_end_utc));
        }
      } else if (near && near.bucket_sec) {
        detail.push('Extended bucket: ' +
          fmtInstantUTC(new Date(near.t * 1000).toISOString()) +
          ' → ' + fmtInstantUTC(new Date(
            (near.t + near.bucket_sec) * 1000).toISOString()));
      }
      if (snapshotSelection &&
          (snapshotSelection.rangeExplicit ||
           snapshotSelection.correlationId)) {
        detail.push('Selected: ' +
          fmtInstantUTC(new Date(
            snapshotSelection.from * 1000).toISOString()) +
          ' → ' + fmtInstantUTC(new Date(
            snapshotSelection.to * 1000).toISOString()));
      }
      return { lines: lines.slice(0, 3),
        detail: detail.join(' · ') };
    }
    function snapRangeTipInfo(from, to, hint) {
      var lo = Math.min(from, to), hi = Math.max(from, to);
      return {
        lines: [
          fmtInstant(new Date(lo * 1000).toISOString()) +
            ' → ' +
            fmtInstant(new Date(hi * 1000).toISOString()),
          fmtSpan(hi - lo) + (hint ? ' · ' + hint : '')
        ],
        detail: 'Selection UTC ' +
          new Date(lo * 1000).toISOString() + ' → ' +
          new Date(hi * 1000).toISOString() +
          ' · ' + fmtSpan(hi - lo) +
          (hint ? ' · ' + hint : '')
      };
    }
    function paintSnapTip(info, cursorPx) {
      snapTip.textContent = info.lines.join('\n');
      snapTip.title = info.detail;
      snapTip.style.display = '';
      snapReadout.textContent = info.detail;
      snapReadout.title = info.detail;
      var boxW = snapGraphBox.clientWidth || 0;
      var tipW = snapTip.offsetWidth || 220;
      var left = cursorPx + 14;
      if (boxW && left + tipW > boxW - 4) {
        left = cursorPx - tipW - 14;
      }
      if (boxW) {
        left = Math.max(4, Math.min(left, boxW - tipW - 4));
      } else {
        left = Math.max(4, left);
      }
      snapTip.style.left = left + 'px';
      snapTip.style.top = '8px';
    }
    function hideSnapTip() {
      snapTip.style.display = 'none';
      paintSnapReadout();
    }
    var SNAP_DRAG_MIN_PX = 6;
    function snapDragPoint(ev) {
      var clientX = ev && ev.clientX;
      if ((clientX === undefined || !isFinite(clientX)) &&
          ev && ev.changedTouches && ev.changedTouches.length) {
        clientX = ev.changedTouches[0].clientX;
      }
      if (!isFinite(clientX)) return null;
      if (snapDrag && clientX === 0 &&
          Math.abs(snapDrag.lastX) > 40) return null;
      var t = snapTimeAt(clientX);
      return t === null ? null : { x: clientX, t: t };
    }
    function snapDragStart(ev) {
      if (snapRangeMode.state.active || snapDrag) return;
      if (ev.button !== undefined && ev.button !== 0) return;
      var pt = snapDragPoint(ev);
      if (!pt) return;
      preventAccidentalTextSelection(ev);
      snapDrag = { from: pt.t, to: pt.t, startX: pt.x,
        lastX: pt.x, pointerId: ev.pointerId };
      snapHover = { t: pt.t };
      try {
        if (ev.pointerId !== undefined) {
          snapGraph.setPointerCapture(ev.pointerId);
        }
      } catch (e) { /* best-effort */ }
      paintSnapOverlay();
    }
    function snapDragMove(ev) {
      if (snapRangeMode.state.active) return;
      var pt = snapDragPoint(ev);
      if (!pt) return;
      snapHover = { t: pt.t };
      if (snapDrag && (ev.pointerId === undefined ||
          snapDrag.pointerId === undefined ||
          ev.pointerId === snapDrag.pointerId)) {
        snapDrag.to = pt.t;
        snapDrag.lastX = pt.x;
      }
      var rect = snapGraphBox.getBoundingClientRect();
      paintSnapTip(snapDrag &&
          Math.abs(snapDrag.lastX - snapDrag.startX) >=
            SNAP_DRAG_MIN_PX
        ? snapRangeTipInfo(snapDrag.from, snapDrag.to,
            'release to filter')
        : snapTipInfo(pt.t), pt.x - rect.left);
      drawSnapGraph(lastSnap);
    }
    function snapDragFinish(ev, cancelled) {
      if (!snapDrag || snapDrag.keyboard ||
          snapRangeMode.state.active) return;
      if (ev.pointerId !== undefined &&
          snapDrag.pointerId !== undefined &&
          ev.pointerId !== snapDrag.pointerId) return;
      /* Any release finalizes a real drag at the last
         tracked point, inside or outside the canvas. */
      var pt = snapDragPoint(ev);
      if (pt) { snapDrag.to = pt.t; snapDrag.lastX = pt.x; }
      var drag = snapDrag;
      snapDrag = null;
      try {
        if (drag.pointerId !== undefined) {
          snapGraph.releasePointerCapture(drag.pointerId);
        }
      } catch (e) { /* already released */ }
      var from = Math.floor(Math.min(drag.from, drag.to));
      var to = Math.ceil(Math.max(drag.from, drag.to));
      if (Math.abs(drag.lastX - drag.startX) >=
            SNAP_DRAG_MIN_PX && to - from >= 2) {
        applyExplicitRangeSelection(from, to);
      } else {
        /* Tap/small drag: inspection only, no filter.
           A selection render deferred while this drag
           was active may now land. */
        flushDeferredSelectionRender();
        paintSnapOverlay();
        if (!cancelled) {
          var rect = snapGraphBox.getBoundingClientRect();
          paintSnapTip(snapTipInfo(drag.to),
            drag.lastX - rect.left);
        }
      }
    }
    snapGraph.addEventListener('pointerdown', snapDragStart);
    snapGraph.addEventListener('mousedown', snapDragStart);
    snapGraph.addEventListener('pointermove', snapDragMove);
    snapGraph.addEventListener('mousemove', snapDragMove);
    snapGraph.addEventListener('pointerup', function (ev) {
      snapDragFinish(ev, false);
    });
    snapGraph.addEventListener('pointercancel', function (ev) {
      snapDragFinish(ev, true);
    });
    snapGraph.addEventListener('lostpointercapture',
      function (ev) { snapDragFinish(ev, true); });
    ['pointerup', 'pointercancel', 'touchend', 'touchcancel',
     'mouseup'].forEach(function (type) {
      window.addEventListener(type, function (ev) {
        if (snapDrag) {
          snapDragFinish(ev, type.indexOf('cancel') >= 0);
        }
      }, true);
    });
    window.addEventListener('pointermove', function (ev) {
      if (snapDrag) snapDragMove(ev);
    }, true);
    snapGraph.addEventListener('mouseleave', function () {
      if (snapDrag) return;
      snapHover = null;
      hideSnapTip();
      drawSnapGraph(lastSnap);
    });
    snapGraph.addEventListener('blur', function () {
      if (snapDrag) return;
      snapHover = null;
      hideSnapTip();
      drawSnapGraph(lastSnap);
    });
    snapGraph.addEventListener('keydown', function (ev) {
      var domain = snapDomain(lastSnap);
      var step = Math.max(2, (domain.to - domain.from) / 120);
      if (snapKeyboard && domain.boundary !== null) {
        step = Math.max(2, (snapKeyboard.cursor >=
          domain.boundary
          ? domain.to - domain.boundary
          : domain.boundary - domain.from) / 60);
      }
      if (!snapKeyboard) {
        snapKeyboard = { anchor: domain.to - step,
          cursor: domain.to - step };
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        snapKeyboard = null;
        clearSnapshotSelection();
        return;
      }
      if (ev.key === 'Enter') {
        ev.preventDefault();
        var from = Math.floor(Math.min(
          snapKeyboard.anchor, snapKeyboard.cursor));
        var to = Math.ceil(Math.max(
          snapKeyboard.anchor, snapKeyboard.cursor));
        if (to - from >= 2) applyExplicitRangeSelection(from, to);
        return;
      }
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' &&
          ev.key !== 'Home' && ev.key !== 'End') return;
      ev.preventDefault();
      if (ev.key === 'Home') snapKeyboard.cursor = domain.from;
      else if (ev.key === 'End') snapKeyboard.cursor = domain.to;
      else {
        snapKeyboard.cursor +=
          (ev.key === 'ArrowLeft' ? -step : step);
      }
      snapKeyboard.cursor = Math.max(domain.from,
        Math.min(domain.to, snapKeyboard.cursor));
      if (!ev.shiftKey) snapKeyboard.anchor = snapKeyboard.cursor;
      snapHover = { t: snapKeyboard.cursor };
      var cursorPx = snapXAt(snapKeyboard.cursor, snapGeom);
      paintSnapTip(ev.shiftKey
        ? snapRangeTipInfo(snapKeyboard.anchor,
            snapKeyboard.cursor, 'Enter applies')
        : snapTipInfo(snapKeyboard.cursor), cursorPx);
      if (ev.shiftKey) {
        snapDrag = { from: snapKeyboard.anchor,
          to: snapKeyboard.cursor, keyboard: true };
        paintSnapOverlay();
      }
      drawSnapGraph(lastSnap);
      if (ev.shiftKey) paintSnapOverlay();
    });
    snapClearBtn.addEventListener('click', function () {
      clearSnapshotSelection();
    });

    function selectionQueryTable(table, sel) {
      var rows = [];
      var cursor = '';
      var pages = 0;
      function walk() {
        return postConfig({ action: 'retained_query',
          source: sel.source, table: table,
          from: String(sel.from), to: String(sel.to),
          limit: '500', cursor: cursor, disk: '', disks: '',
          correlation_id: sel.correlationId || '',
          filters: sel.filters && sel.filters.length
            ? JSON.stringify(sel.filters.map(function (f) {
                return { field: f.field, values: f.values,
                op: f.op || 'AND' };
              }))
            : '',
          q: '' }).then(function (out) {
          if (!out.res || !out.res.ok) {
            throw new Error((out.res && out.res.error) ||
              ('HTTP ' + out.status));
          }
          rows = rows.concat(arr(out.res.rows));
          sel.records = Math.max(sel.records || 0,
            +out.res.records_in_range || 0);
          cursor = out.res.next_cursor || '';
          pages++;
          if (cursor && pages < 40 && rows.length < 20000) {
            return walk();
          }
          sel.truncated = sel.truncated || !!cursor;
          return rows;
        });
      }
      return walk();
    }
    function aggKey(parts) { return parts.join('\u0000'); }
    function aggregateFileRows(rows, dir) {
      var by = {};
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, dir);
        var key = aggKey([row.rel || '', row.share || '',
          arr(row.disks).join(','), arr(row.sources).join(','),
          row.aggregate ? 'agg' : 'full']);
        var out = by[key];
        if (!out) {
          out = by[key] = Object.assign({}, row,
            { reads: 0, writes: 0, events: 0, _windows: 0,
              capture_windows: 0, _windowKeys: {} });
        }
        out.reads += +row.reads || 0;
        out.writes += +row.writes || 0;
        out.events += +row.events || 0;
        out.files = Math.max(out.files || 0, row.files || 0);
        /* Windows is distinct capture windows folded into
           this aggregate, not raw row count: duplicate rows
           from one capture must not inflate it. */
        var windowKey = row.correlation_id ||
          row.capture_correlation_id ||
          ((row.window_start_utc || '') + '/' +
           (row.window_end_utc || '')) ||
          row.capture_time_utc || row.time_utc || row.time ||
          ('row-' + out._windows);
        if (!out._windowKeys[windowKey]) {
          out._windowKeys[windowKey] = true;
          out._windows++;
          out.capture_windows = out._windows;
        }
        if ((row.capture_time_utc || '') >
            (out.capture_time_utc || '')) {
          out.capture_time_utc = row.capture_time_utc;
          out.time_utc = row.capture_time_utc;
          out._time_utc = row.capture_time_utc;
          out._correlation_id = row.correlation_id;
          out.correlation_id = row.correlation_id;
          out._window_start_utc = row.window_start_utc;
          out._window_end_utc = row.window_end_utc;
          out._window_sec = row.window_sec;
          out.last_seen = row.last_seen || out.last_seen;
        }
        out._time_kind = 'capture_window';
        out.time_kind = 'capture_window';
        out._correlation_legacy = !!row.correlation_legacy;
      });
      return Object.keys(by).map(function (k) {
          var out = by[k];
          delete out._windowKeys;
          return out;
        })
        .sort(function (a, b) {
          return (dir === 'reads' ? b.reads - a.reads
            : b.writes - a.writes);
        });
    }
    function aggregateMetadataRows(rows) {
      var by = {};
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, 'metadata');
        var key = aggKey([row.type || '', row.old || '',
          row.new || '', row.path || '', row.disk || '',
          arr(row.disks).join(','), row.source || '',
          arr(row.sources).join(','), row.pid || 0,
          row.aggregate ? 'agg' : 'full']);
        var out = by[key];
        if (!out) {
          out = by[key] = Object.assign({}, row, { count: 0 });
          out.disk = row.disk || arr(row.disks)[0] || '';
          out.source = row.source ||
            arr(row.sources).join(', ');
        }
        out.count += +row.count || 1;
        if ((row.time_utc || '') > (out.time_utc || '')) {
          out.time = row.time_utc;
          out.time_utc = row.time_utc;
          out._time_utc = row.time_utc;
          out.event_time_first = out.event_time_first ||
            row.event_time_first;
          out._correlation_id = row.correlation_id;
          out._capture_correlation_id =
            row.capture_correlation_id || row.correlation_id;
          out._window_start_utc = row.window_start_utc;
          out._window_end_utc = row.window_end_utc;
          out._window_sec = row.window_sec;
          out._capture_time_utc = row.capture_time_utc;
        }
        if (row.event_sequence &&
            (!out._event_sequence ||
             row.event_sequence < out._event_sequence)) {
          out._event_sequence = row.event_sequence;
          out.event_sequence = row.event_sequence;
        }
        if (row.event_sequence_last &&
            row.event_sequence_last >
              (out._event_sequence_last || 0)) {
          out._event_sequence_last = row.event_sequence_last;
          out.event_sequence_last = row.event_sequence_last;
        }
        out._time_kind = 'event';
        out.time_kind = 'event';
        out._correlation_legacy = !!row.correlation_legacy;
      });
      return Object.keys(by).map(function (k) { return by[k]; })
        .sort(function (a, b) {
          return String(b.time_utc || '')
            .localeCompare(String(a.time_utc || ''));
        });
    }
    function aggregateProcessRows(rows) {
      var by = {};
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, 'processes');
        var key = aggKey([row.comm || '', row.pid || 0]);
        var out = by[key];
        if (!out) {
          out = by[key] = Object.assign({}, row,
            { read_mbs: 0, write_mbs: 0, block_read_mbs: 0,
              block_write_mbs: 0, _weight: 0 });
        }
        var w = +row.window_sec || 1;
        out.read_mbs += (+row.read_mbs || 0) * w;
        out.write_mbs += (+row.write_mbs || 0) * w;
        out.block_read_mbs += (+row.block_read_mbs || 0) * w;
        out.block_write_mbs += (+row.block_write_mbs || 0) * w;
        out._weight += w;
        out._time_utc = row.capture_time_utc;
        out._time_kind = 'capture_window';
        out._correlation_id = row.correlation_id;
        out._correlation_legacy = !!row.correlation_legacy;
        out._window_start_utc = row.window_start_utc;
        out._window_end_utc = row.window_end_utc;
        out._window_sec = row.window_sec;
        out._capture_time_utc = row.capture_time_utc;
      });
      return Object.keys(by).map(function (k) {
        var out = by[k];
        var w = out._weight || 1;
        out.read_mbs /= w; out.write_mbs /= w;
        out.block_read_mbs /= w; out.block_write_mbs /= w;
        return out;
      }).sort(function (a, b) {
        return (b.read_mbs + b.write_mbs) -
          (a.read_mbs + a.write_mbs);
      });
    }
    function aggregateSMBRows(rows) {
      var by = {};
      rows.forEach(function (row) {
        decorateRetainedRowClient(row, 'smb');
        var key = aggKey([row.client || '', row.user || '',
          row.share || '', row.rel || '', row.access || '',
          row.pid || 0]);
        var out = by[key];
        if (!out) out = by[key] = Object.assign({}, row);
        out.count = Math.max(out.count || 1, row.count || 1);
        out._time_utc = row.capture_time_utc;
        out._time_kind = 'capture_window';
        out._correlation_id = row.correlation_id;
        out._correlation_legacy = !!row.correlation_legacy;
        out._window_start_utc = row.window_start_utc;
        out._window_end_utc = row.window_end_utc;
        out._window_sec = row.window_sec;
        out._capture_time_utc = row.capture_time_utc;
      });
      return Object.keys(by).map(function (k) { return by[k]; });
    }
    function selectionSnapClone(sel, diskRows, overflowRows,
                                byTable, measuredDiskRows) {
      var snap = Object.assign({}, lastSnap || {});
      byTable = byTable || {};
      var rawReads = arr(byTable.reads);
      var rawWrites = arr(byTable.writes);
      /* Filter first (Jer): the disk set is only disks the
         filtered rows touched. Measured disk rows are then
         fetched for that set over the same range/capture, so
         rates stay measured disk totals — never presented as
         bytes attributed to the filtered element. */
      var nameSet = {};
      function noteDisk(row) {
        arr(row.disks).forEach(function (d) {
          if (d) nameSet[d] = true;
        });
        var one = row.disk || row.device;
        if (one) nameSet[one] = true;
      }
      if (sel.filters && sel.filters.length) {
        ['reads', 'writes', 'metadata', 'processes', 'smb',
         'disks', 'overflow'].forEach(function (table) {
          arr(byTable[table]).forEach(noteDisk);
        });
      } else {
        arr(measuredDiskRows).forEach(noteDisk);
        arr(diskRows).forEach(noteDisk);
      }
      var names = Object.keys(nameSet).sort(function (a, b) {
        return diskSort({ device: a }, { device: b });
      });
      var attributed = {};
      rawReads.concat(rawWrites).forEach(function (row) {
        arr(row.disks).forEach(function (name) {
          var a = attributed[name] || (attributed[name] = {
            events: 0, files: {} });
          a.events += (+row.reads || 0) + (+row.writes || 0) +
            (+row.events || 0);
          if (row.rel) a.files[row.rel] = true;
        });
      });
      var measured = {};
      arr(measuredDiskRows).forEach(function (row) {
        decorateRetainedRowClient(row, 'disks');
        var name = arr(row.disks)[0] || row.disk ||
          row.device || '';
        if (!name || !nameSet[name]) return;
        var out = measured[name] || (measured[name] = {
          device: name, read_mbs: 0, write_mbs: 0,
          read_iops: 0, write_iops: 0, util_pct: 0,
          _weight: 0, _time_utc: row.capture_time_utc,
          _time_kind: 'capture_window',
          _correlation_id: row.correlation_id,
          _correlation_legacy: !!row.correlation_legacy,
          _window_start_utc: row.window_start_utc,
          _window_end_utc: row.window_end_utc,
          _window_sec: row.window_sec,
          _capture_time_utc: row.capture_time_utc });
        var w = +row.window_sec || 1;
        ['read_mbs', 'write_mbs', 'read_iops', 'write_iops',
         'util_pct'].forEach(function (f) {
          out[f] += (+row[f] || 0) * w;
        });
        out._weight += w;
      });
      var hasElementFilter = !!(sel.filters &&
        sel.filters.length);
      snap.disks = names.map(function (name) {
        var out = measured[name] || {
          device: name, read_mbs: 0, write_mbs: 0,
          read_iops: 0, write_iops: 0, util_pct: 0,
          _weight: 0, _attributedOnly: true };
        if (out._weight) {
          ['read_mbs', 'write_mbs', 'read_iops', 'write_iops',
           'util_pct'].forEach(function (f) {
            out[f] /= out._weight;
          });
        }
        var a = attributed[name];
        out._attributed_events = a ? a.events : 0;
        out._attributed_files = a
          ? Object.keys(a.files).length : 0;
        out._filter_note = out._attributedOnly
          ? 'attributed only · no measured rate in range'
          : hasElementFilter
            ? 'measured disk total in range · ' +
              out._attributed_events + ' attributed events'
            : 'measured in range';
        return out;
      });
      snap._disk_rate_label = hasElementFilter
        ? 'Measured disk totals for filtered disks ' +
          '(not element-attributed bytes)'
        : 'Measured disk totals in range';
      /* Graph points from measured rows for the filtered disk
         set only; legend files are the filtered file rows at
         each capture. */
      var pointsByKey = {};
      arr(measuredDiskRows).forEach(function (row) {
        var name = arr(row.disks)[0] || row.disk ||
          row.device || '';
        if (!name || !nameSet[name]) return;
        var key = row.correlation_id ||
          row.capture_time_utc || row.time_utc || row.time;
        var pt = pointsByKey[key] || (pointsByKey[key] = {
          time: row.capture_time_utc || row.time_utc ||
            row.time,
          window_sec: row.window_sec,
          correlation_id: row.correlation_id,
          window_start: row.window_start_utc,
          window_end: row.window_end_utc,
          disks: {}, iops: {}, files: {} });
        pt.disks[name] = [+row.read_mbs || 0,
          +row.write_mbs || 0];
        pt.iops[name] = [+row.read_iops || 0,
          +row.write_iops || 0];
      });
      rawReads.concat(rawWrites).forEach(function (row) {
        var key = row.correlation_id ||
          row.capture_time_utc || row.time_utc || row.time;
        var pt = pointsByKey[key];
        if (!pt) {
          pt = pointsByKey[key] = {
            time: row.capture_time_utc || row.time_utc ||
              row.time,
            window_sec: row.window_sec,
            correlation_id: row.correlation_id,
            window_start: row.window_start_utc,
            window_end: row.window_end_utc,
            disks: {}, iops: {}, files: {} };
        }
        arr(row.disks).forEach(function (name) {
          if (!nameSet[name]) return;
          var list = pt.files[name] || (pt.files[name] = []);
          list.push({
            rel: row.rel, source: arr(row.sources).join(', '),
            dir: rawWrites.indexOf(row) >= 0
              ? 'write' : 'read',
            evs: ((+row.reads || 0) + (+row.writes || 0) ||
              (+row.events || 0)) /
              Math.max(1, +row.window_sec || 1),
            aggregate: !!row.aggregate,
            files: row.files || 0 });
        });
      });
      var points = Object.keys(pointsByKey).map(function (k) {
        return pointsByKey[k];
      }).filter(function (pt) {
        var p = parseInstant(pt.time);
        return p && p.ms / 1000 >= sel.from - 1 &&
          p.ms / 1000 <= sel.to + 1;
      }).sort(function (a, b) {
        return String(a.time).localeCompare(String(b.time));
      });
      snap.history = points;
      /* The Disks graph domain is the selection itself, not
         the live graph-span preference: an exact capture or
         an old range must not render as an empty live 5m
         window beside a full filtered legend (Jer). */
      snap._selection_domain = {
        from: sel.from, to: sel.to,
        correlationId: sel.correlationId || '',
        rangeExplicit: !!sel.rangeExplicit,
        elementOnly: !!sel.elementOnly,
        records: points.length };
      /* Diagnostics counters summed over selected history
       * points (RAM) — honest totals for the range. */
      var diag = { overflows: 0, dropped_pid0: 0,
        system_noise: 0, sampled_dropped: 0,
        events_by_mount: {}, metadata_counts: {} };
      arr((lastSnap || {}).history).filter(function (h) {
        var p = parseInstant(h.time);
        return p && p.ms / 1000 >= sel.from &&
          p.ms / 1000 <= sel.to &&
          (!sel.correlationId || !h.correlation_id ||
           h.correlation_id === sel.correlationId);
      }).forEach(function (h) {
        var d = h.diag || {};
        diag.overflows += +d.overflows || 0;
        diag.dropped_pid0 += +d.dropped_pid0 || 0;
        diag.system_noise += +d.system_noise || 0;
        diag.sampled_dropped += +d.sampled_dropped || 0;
        Object.keys(d.events || d.events_by_mount || {})
          .forEach(function (k) {
            diag.events_by_mount[k] =
              (diag.events_by_mount[k] || 0) +
              (+(d.events || d.events_by_mount)[k] || 0);
          });
        Object.keys(d.metadata || d.metadata_counts || {})
          .forEach(function (k) {
            diag.metadata_counts[k] =
              (diag.metadata_counts[k] || 0) +
              (+(d.metadata || d.metadata_counts)[k] || 0);
          });
      });
      snap.overflows = diag.overflows;
      snap.dropped_pid0 = diag.dropped_pid0;
      snap.system_noise = diag.system_noise;
      snap.sampled_dropped = diag.sampled_dropped;
      snap.events_by_mount = diag.events_by_mount;
      snap.metadata_counts = diag.metadata_counts;
      snap.overflow = overflowRows || [];
      snap.other_disks = [];
      return snap;
    }
    function filterExpressionText(filters) {
      return (filters || []).reduce(function (expr, f, i) {
        var term = '(' + (f.label || f.field) + ': ' +
          f.values.map(filterValueText).join(' OR ') + ')';
        return i === 0 ? term
          : '(' + expr + ' ' + (f.op || 'AND') + ' ' +
            term + ')';
      }, '');
    }
    function paintFilterChips(sel) {
      filterFlyoverChips.textContent = '';
      var filters = (sel && sel.filters) || [];
      var hasTimeFilter = !!(sel &&
        (sel.rangeExplicit || sel.correlationId));
      if (hasTimeFilter) {
        var rangeChip = el('span',
          'iol-filter-chip iol-filter-range-chip');
        var rangeLabel = sel.correlationId
          ? '(Capture: ' +
            compactCorrelation(sel.correlationId, sel.legacy) +
            ' · ' +
            fmtInstant(new Date(sel.from * 1000).toISOString()) +
            ' → ' +
            fmtInstant(new Date(sel.to * 1000).toISOString()) +
            ')'
          : '(Range: ' +
            fmtInstant(new Date(sel.from * 1000).toISOString()) +
            ' → ' +
            fmtInstant(new Date(sel.to * 1000).toISOString()) +
            (sel.records
              ? ' · ' + sel.records + ' capture windows' : '') +
            ')';
        rangeChip.title = sel.correlationId
          ? 'Exact capture filter: Correlation ID ' +
            sel.correlationId + '. Remove it to keep only ' +
            'the element filters.'
          : 'Explicit time-range filter. Remove it to keep ' +
            'only the element filters.';
        rangeChip.appendChild(el('span',
          'iol-filter-chip-text', rangeLabel));
        var rangeX = el('button', 'iol-filter-chip-x', '×');
        rangeX.type = 'button';
        rangeX.title = sel.correlationId
          ? 'Remove capture filter' : 'Remove time-range filter';
        rangeX.setAttribute('aria-label', rangeX.title);
        rangeX.addEventListener('click', function () {
          dismissRangeFilter();
        });
        rangeChip.appendChild(rangeX);
        filterFlyoverChips.appendChild(rangeChip);
        if (filters.length) {
          filterFlyoverChips.appendChild(el('span',
            'iol-filter-chip-and', 'AND'));
        }
      }
      if (filters.length > 1) {
        filterFlyoverChips.appendChild(el('span',
          'iol-filter-chip-and',
          '('.repeat(filters.length - 1)));
      }
      filters.forEach(function (f, i) {
        if (i > 0) {
          filterFlyoverChips.appendChild(el('span',
            'iol-filter-chip-and', f.op || 'AND'));
        }
        var chip = el('span', 'iol-filter-chip');
        chip.title = 'Filter term: (' +
          (f.label || f.field) + ': ' +
          f.values.map(filterValueText).join(' OR ') + '). Expression evaluates ' +
          'left-to-right; same-dimension values always OR. ' +
          'Ctrl/Cmd+Click pivots, Shift+Ctrl/Cmd+Click ' +
          'ANDs, Alt+Ctrl/Cmd+Click ORs.';
        chip.appendChild(el('span', 'iol-filter-chip-text',
          '(' + (f.label || f.field) + ': ' +
          f.values.map(filterValueText).join(' OR ') + ')'));
        var x = el('button', 'iol-filter-chip-x', '×');
        x.type = 'button';
        x.title = 'Remove this filter dimension';
        x.setAttribute('aria-label', 'Remove filter ' +
          (f.label || f.field) + ' ' + f.values.map(filterValueText).join(' OR '));
        x.addEventListener('click', function () {
          dismissElementFilter(i);
        });
        chip.appendChild(x);
        filterFlyoverChips.appendChild(chip);
        if (i > 0) {
          /* Close the left-to-right parenthesized group:
             (((A) AND (B)) OR (C)) — the opening parens are
             the chips' own, this adds the outer closers. */
          filterFlyoverChips.appendChild(el('span',
            'iol-filter-chip-and', ')'));
        }
      });
    }
    function paintSnapReadout() {
      paintRetainedSearchHelp();
      if (!snapshotSelection) {
        snapReadout.textContent = 'Live — drag on the ' +
          'timeline to restrict every view to a selected range.';
        snapClearBtn.disabled = true;
        filterFlyover.style.display = 'none';
        filterFlyoverText.textContent = '';
        filterFlyoverChips.textContent = '';
        return;
      }
      var sel = snapshotSelection;
      snapClearBtn.disabled = false;
      if (sel.correlationId) {
        snapReadout.textContent = 'Focused capture ' +
          compactCorrelation(sel.correlationId, sel.legacy) +
          ' · ' +
          fmtInstant(new Date(sel.from * 1000).toISOString()) +
          ' → ' +
          fmtInstant(new Date(sel.to * 1000).toISOString()) +
          ' · 1 capture window (' + sel.source + ')' +
          (sel.truncated ? ' · ⚠️ row cap reached' : '') +
          ' · capture continues live';
        if (sel.filters && sel.filters.length) {
          snapReadout.textContent += ' · filters: ' +
            filterExpressionText(sel.filters);
        }
        snapReadout.title = 'All views are filtered to ' +
          'Correlation ID: ' + sel.correlationId +
          '\nCLEAR / LIVE exits this focus.';
        filterFlyoverText.textContent = '';
        filterFlyover.title = 'All views are filtered to ' +
          'Correlation ID: ' + sel.correlationId;
        paintFilterChips(sel);
        filterFlyover.style.display = '';
        return;
      }
      if (sel.elementOnly) {
        /* A non-time element pivot is not a time-range
           filter (Jer): from/to are only the internal query
           scope over the available store, so neither the
           readout nor the flyover presents a range. */
        snapReadout.textContent = 'Filtered to ' +
          filterExpressionText(sel.filters) +
          (sel.truncated ? ' · ⚠️ row cap reached' : '') +
          ' · live-updates as matching records arrive; ' +
          'Pause freezes it';
        snapReadout.title = 'All views are filtered to ' +
          filterExpressionText(sel.filters) +
          '. No time-range filter is active, so this filter ' +
          're-queries on the View refresh cadence over the ' +
          'sliding available domain; Pause freezes it. Drag ' +
          'on the Snapshots timeline to add a fixed range.';
        filterFlyoverText.textContent = '';
        filterFlyover.title = snapReadout.title;
        paintFilterChips(sel);
        filterFlyover.style.display = '';
        return;
      }
      snapReadout.textContent = 'Selected ' +
        fmtInstant(new Date(sel.from * 1000).toISOString()) +
        ' → ' +
        fmtInstant(new Date(sel.to * 1000).toISOString()) +
        ' · UTC ' +
        new Date(sel.from * 1000).toISOString() + ' → ' +
        new Date(sel.to * 1000).toISOString() +
        ' · ' + (sel.records || 0) + ' capture windows (' +
        sel.source + ')' +
        (sel.truncated ? ' · ⚠️ row cap reached' : '') +
        ' · capture continues live';
      snapReadout.title = 'Views below aggregate only this ' +
        'range. Correlation range: ' +
        (sel.fromCorrelation || '—') + ' → ' +
        (sel.toCorrelation || '—');
      filterFlyoverText.textContent = '';
      filterFlyover.title = 'All views are filtered to ' +
        'this range. Correlation range: ' +
        (sel.fromCorrelation || '—') + ' → ' +
        (sel.toCorrelation || '—');
      if (sel.filters && sel.filters.length) {
        snapReadout.textContent += ' · filters: ' +
          filterExpressionText(sel.filters);
      }
      paintFilterChips(sel);
      filterFlyover.style.display = '';
    }
    /* A cell pivot must not yank the page to Snapshots
       (Jer): the flyover already shows the active filter.
       Remember where the clicked section sits in the
       viewport and put it back there after the filtered
       re-render, in case sections above it change height.
       If the user scrolls while the query runs, their
       scroll wins and no correction is applied. */
    function capturePivotScrollAnchor(facts) {
      if (!facts || !facts.anchorSectionId) return null;
      var heading = document.getElementById(
        facts.anchorSectionId);
      if (!heading || !heading.getBoundingClientRect) {
        return null;
      }
      return { sectionId: facts.anchorSectionId,
        top: heading.getBoundingClientRect().top,
        scrollY: window.scrollY || 0 };
    }
    function restorePivotScrollAnchor(anchor) {
      if (!anchor) return;
      if (Math.abs((window.scrollY || 0) -
          anchor.scrollY) > 4) return;
      var heading = document.getElementById(anchor.sectionId);
      if (!heading || !heading.getBoundingClientRect) return;
      var delta = heading.getBoundingClientRect().top -
        anchor.top;
      if (Math.abs(delta) > 1 && window.scrollBy) {
        window.scrollBy(0, delta);
        anchor.scrollY = window.scrollY || 0;
      }
    }
    function applySnapshotSelection(from, to, options) {
      options = options || {};
      var now = Math.floor(Date.now() / 1000);
      var priorSaved = snapshotSelection &&
        snapshotSelection.savedSelectedDisks;
      var sel = { from: from, to: to,
        savedSelectedDisks: priorSaved || null,
        source: options.source ||
          (from >= now - 3900 ? 'ram' : 'extended'),
        correlationId: options.correlationId || '',
        legacy: !!options.legacy,
        filters: options.filters || [],
        rangeExplicit: !!options.rangeExplicit ||
          !!options.correlationId,
        elementOnly: !options.rangeExplicit &&
          !options.correlationId,
        liveRefresh: !!options.liveRefresh,
        priorFilteredDiskNames:
          options.priorFilteredDiskNames || null,
        filteredDiskNames: null,
        queryInFlight: true,
        seq: ++selectionQuerySeq,
        records: 0, truncated: false };
      activeElementFilters = sel.filters.slice();
      snapshotSelection = sel;
      selectionDeferredRender = null;
      snapDrag = null;
      paintSnapReadout();
      drawSnapGraph(lastSnap);
      if (sel.liveRefresh) {
        /* Advance History in parallel with the selection
           tables. sel.from/to are only the element filter's
           internal full-store query scope, not a History
           range the user chose: preserve the selected preset,
           From/To, source, page, search, and disk choices
           exactly, and re-query that range with the element
           filters applied. Rewriting the controls here flipped
           3D/7D back to a CUSTOM RAM-hour range on every poll
           (Jer). */
        retainedCorrelation.value = '';
        if (retainedExplorer.canQuery &&
            !retainedExplorer.loading &&
            !retainedExplorer.exporting) {
          sel.historyLiveStarted = true;
          runRetainedQuery(retainedExplorer.page || 1,
            true, false, true);
        }
      }
      restorePivotScrollAnchor(options.scrollAnchor);
      if (!sel.liveRefresh) {
        snapReadout.textContent = sel.correlationId
          ? 'Querying focused capture…'
          : sel.elementOnly
            ? 'Querying element filter…'
            : 'Querying selected range…';
      }
      startSelectionQuery(sel, options);
    }
    function startSelectionQuery(sel, options) {
      if (selectionQueryRunning) {
        /* Latest wins: replace any queued selection;
           the running batch settles first, then only
           this newest selection queries. */
        selectionQueryPending = { sel: sel,
          options: options };
        sel.queryQueued = true;
        return;
      }
      selectionQueryRunning = sel;
      sel.queryQueued = false;
      var tables = ['reads', 'writes', 'metadata',
        'processes', 'smb', 'disks', 'overflow'];
      var measuredSel = Object.assign({}, sel,
        { filters: [] });
      Promise.all(tables.map(function (table) {
        return selectionQueryTable(table, sel)
          .then(function (rows) { return [table, rows]; })
          .catch(function () { return [table, []]; });
      }).concat([selectionQueryTable('disks', measuredSel)
        .then(function (rows) {
          return ['measuredDisks', rows];
        }).catch(function () {
          return ['measuredDisks', []];
        })])).then(function (pairs) {
        if (selectionQueryRunning === sel) {
          selectionQueryRunning = null;
        }
        sel.queryInFlight = false;
        var pending = selectionQueryPending;
        selectionQueryPending = null;
        if (snapshotSelection !== sel) {
          /* Stale batch: drop it entirely. It must not
             render, clear the newer selection, or cancel
             a drag that started while it ran. */
          if (pending &&
              pending.sel === snapshotSelection) {
            startSelectionQuery(pending.sel,
              pending.options);
          }
          return;
        }
        if (selectionDragActive()) {
          /* Completion landed mid-drag: defer the whole
             render until the drag ends. If the drag
             applies a newer selection, applySnapshot-
             Selection supersedes this sel and the
             deferred render is dropped there. */
          selectionDeferredRender = { sel: sel,
            pairs: pairs, options: options };
          return;
        }
        renderSelectionResults(sel, pairs, options);
        if (pending && pending.sel === snapshotSelection) {
          startSelectionQuery(pending.sel,
            pending.options);
        }
      });
    }
    function flushDeferredSelectionRender() {
      var deferred = selectionDeferredRender;
      if (!deferred || selectionDragActive()) return;
      selectionDeferredRender = null;
      if (deferred.sel !== snapshotSelection) return;
      renderSelectionResults(deferred.sel,
        deferred.pairs, deferred.options);
    }
    function renderSelectionResults(sel, pairs, options) {
      var byTable = {};
      pairs.forEach(function (pair) {
        byTable[pair[0]] = pair[1];
      });
      var all = [];
      pairs.forEach(function (pair) {
        pair[1].forEach(function (row) {
          row._history_source = sel.source;
        });
        all = all.concat(pair[1]);
      });
      var corrs = all.map(function (r) {
        return r.correlation_id;
      }).filter(Boolean).sort();
      sel.fromCorrelation = sel.correlationId ||
        corrs[0] || null;
      sel.toCorrelation = sel.correlationId ||
        corrs[corrs.length - 1] || null;
      if (sel.correlationId) sel.records = 1;
      var reads = aggregateFileRows(byTable.reads, 'reads');
      var writes = aggregateFileRows(byTable.writes, 'writes');
      renderRows(readsTable, reads,
        function (r) { return fileRowKey(r, 'read'); },
        sel.elementOnly
          ? 'No reads attributed for this filter.'
          : 'No reads attributed in the selected range.');
      renderRows(writesTable, writes,
        function (r) { return fileRowKey(r, 'write'); },
        sel.elementOnly
          ? 'No writes attributed for this filter.'
          : 'No writes attributed in the selected range.');
      var clone = selectionSnapClone(sel, byTable.disks,
        byTable.overflow, byTable,
        byTable.measuredDisks);
      clone.reads = reads;
      clone.writes = writes;
      /* Filter first, then disk selection: keep only
         selected disks inside the filtered set; if none
         survive, graph the busiest filtered disk. The
         pre-filter selection is restored on CLEAR/LIVE. */
      if (!sel.savedSelectedDisks) {
        sel.savedSelectedDisks = selectedDisks.slice();
      }
      var filteredNames = arr(clone.disks).map(
        function (d) { return d.device; });
      sel.filteredDiskNames = filteredNames.slice();
      var priorNames = sel.priorFilteredDiskNames;
      var wasAllFiltered = sel.liveRefresh && priorNames &&
        priorNames.length &&
        selectedDisks.length === priorNames.length &&
        priorNames.every(function (d) {
          return selectedDisks.indexOf(d) >= 0;
        });
      selectedDisks = wasAllFiltered
        ? filteredNames.slice()
        : selectedDisks.filter(function (d) {
            return filteredNames.indexOf(d) >= 0;
          });
      if (!selectedDisks.length && clone.disks.length) {
        selectedDisks = [clone.disks.slice().sort(
          function (a, b) {
            return ((b.read_mbs || 0) + (b.write_mbs || 0) +
              (b._attributed_events || 0)) -
              ((a.read_mbs || 0) + (a.write_mbs || 0) +
               (a._attributed_events || 0));
          })[0].device];
      }
      anchorDisk = selectedDisks[0] || null;
      renderDisks(clone);
      var byDiskCount = renderByDisk(clone);
      var meta = aggregateMetadataRows(byTable.metadata);
      setTableColumns(metaTable, metaColumns(meta.some(
        function (m) { return m.type === 'rename'; })));
      renderRows(metaTable, meta,
        function (m) {
          return m.type + '|' + (m.old || '') + '|' +
            (m.new || '') + '|' + (m.path || '') + '|' +
            (m.disk || '') + '|' + (m.source || '');
        },
        sel.elementOnly
          ? 'No metadata events for this filter.'
          : 'No metadata events in the selected range.');
      var procRows = aggregateProcessRows(byTable.processes);
      renderRows(procTable, procRows,
        function (p) {
          return (p.comm || '') + '|pid' + p.pid;
        },
        sel.elementOnly
          ? 'No process activity for this filter.'
          : 'No process activity in the selected range.');
      var smbRows = aggregateSMBRows(byTable.smb);
      renderRows(smbTable, smbRows,
        function (f) {
          return [f.rel || '', f.share || '', f.client || '',
            f.user || '', f.pid || 0, f.access || '']
            .join('|');
        },
        sel.elementOnly
          ? 'No SMB files open for this filter.'
          : 'No SMB files open in the selected range.');
      renderDiagnostics(clone);
      updateSectionCounts({
        'iol-disks': arr(clone.disks).length,
        'iol-reads': reads.length,
        'iol-writes': writes.length,
        'iol-by-disk': byDiskCount,
        'iol-metadata': meta.length,
        'iol-processes': procRows.length,
        'iol-smb': smbRows.length
      });
      /* History follows an explicit range/capture as CUSTOM,
         querying the same source that selection used. An
         element-only pivot has no time term, though: its
         from/to are only the internal full-store scope for
         the other views, so History keeps the preset, From/To,
         and source the user selected (3D stays 3D under a
         path filter) and simply re-queries that range with
         the element filters applied. Only the correlation
         input follows the selection, so replacing an exact
         capture with an element pivot cannot leave a stale
         correlation filter hiding the pivoted records. */
      if (!sel.elementOnly) {
        retainedFrom.value = inputValueInZone(sel.from);
        retainedTo.value = inputValueInZone(sel.to);
      }
      retainedCorrelation.value = sel.correlationId || '';
      if (!sel.liveRefresh &&
          (sel.correlationId || sel.filters.length)) {
        /* Focus/pivot must show the scoped records: leftover
           search/disk filters from browsing must not hide
           them (counts then reflect the active filters).
           Live element refresh preserves the user's History
           search/disk/page choices instead. */
        retainedSearch.value = '';
        retainedDiskSelection = [];
        paintRetainedDiskBtn();
        closeRetainedDiskPop(false);
      }
      if (!sel.elementOnly) {
        retainedExplorer.preset = 'custom';
        retainedExplorer.presetSeconds = 0;
        retainedExplorer.source = sel.source;
        Object.keys(retainedPresetBtns).forEach(function (k) {
          retainedPresetBtns[k].setAttribute('aria-pressed',
            k === 'custom' ? 'true' : 'false');
        });
      }
      if (!sel.liveRefresh) resetRetainedPage();
      if (retainedExplorer.canQuery &&
          !(sel.liveRefresh && sel.historyLiveStarted)) {
        runRetainedQuery(
          sel.liveRefresh ? retainedExplorer.page || 1 : 1,
          true, false, sel.liveRefresh);
      }
      paintSnapReadout();
      drawSnapGraph(lastSnap);
      restorePivotScrollAnchor(options.scrollAnchor);
    }
    function clearSnapshotSelection() {
      selectionQuerySeq++;
      selectionQueryPending = null;
      selectionDeferredRender = null;
      if (!snapshotSelection) {
        paintSnapReadout();
        return;
      }
      var savedDisks = snapshotSelection.savedSelectedDisks;
      snapshotSelection = null;
      snapDrag = null;
      snapKeyboard = null;
      activeElementFilters = [];
      if (savedDisks && savedDisks.length) {
        selectedDisks = savedDisks.slice();
        anchorDisk = selectedDisks[0] || null;
      }
      retainedCorrelation.value = '';
      paintSnapReadout();
      drawSnapGraph(lastSnap);
      if (lastSnap) render(lastSnap);
      /* CLEAR / LIVE exits the filter everywhere, including
         the History explorer, which returns to the default
         always-available RAM hour. */
      setRetainedPreset('1h', 3600, false);
      resetRetainedPage();
      if (retainedExplorer.canQuery) {
        runRetainedQuery(1, true);
      }
    }
    function focusCorrelationCapture(facts) {
      if (!facts || (!facts.correlationId &&
          !facts.windowStart && !facts.captureTime)) return;
      var start = parseInstant(facts.windowStart);
      var end = parseInstant(facts.windowEnd);
      var capture = parseInstant(facts.captureTime);
      var fromMs = start ? start.ms :
        (capture ? capture.ms : Date.now());
      var toMs = end ? end.ms :
        (capture ? capture.ms : fromMs + 1000);
      /* Pad one second each side: backend range bounds are
         whole seconds while window edges carry nanoseconds,
         and the correlation filter itself is exact, so the
         pad can only include the scoped record, never others. */
      var from = Math.floor(fromMs / 1000) - 1;
      var to = Math.ceil(toMs / 1000) + 1;
      if (to <= from) to = from + 1;
      var now = Math.floor(Date.now() / 1000);
      applySnapshotSelection(from, to, {
        correlationId: facts.correlationId,
        rangeExplicit: true,
        legacy: !!facts.legacy,
        /* Pivot (Ctrl) replaces element filters with this
           capture; Shift+Ctrl adds the capture dimension to
           the existing element filters. Time cells pivot to
           the capture window the same way. */
        filters: (facts.add || facts.or)
          ? activeElementFilters.slice() : [],
        source: facts.source === 'ram' ||
            facts.source === 'extended'
          ? facts.source
          : (from >= now - 3900 ? 'ram' : 'extended'),
        scrollAnchor: capturePivotScrollAnchor(facts)
      });
    }
    /* Internal query scope for an element-only filter: the
       full available span of the store the clicked row came
       from. This is deliberately not a time-range filter —
       no range chip, overlay, or readout range is shown —
       it only bounds the backend query to data that exists.
       An explicit Snapshots range or exact capture is a
       separate filter term with its own chip. */
    function elementQueryScope(source) {
      var now = Math.floor(Date.now() / 1000);
      var snap = lastSnap || {};
      if (source === 'extended') {
        var retained = snap.retained || {};
        var oldest = parseInstant(retained.oldest);
        var newest = parseInstant(retained.newest);
        if (oldest && newest && newest.ms > oldest.ms) {
          return { from: Math.floor(oldest.ms / 1000) - 1,
            to: Math.ceil(newest.ms / 1000) + 1,
            source: 'extended' };
        }
        return { from: now - 7 * 86400, to: now,
          source: 'extended' };
      }
      var ram = snap.ram_history || {};
      var ramOldest = parseInstant(ram.oldest);
      var ramNewest = parseInstant(ram.newest);
      if (ramOldest && ramNewest &&
          ramNewest.ms > ramOldest.ms) {
        return { from: Math.floor(ramOldest.ms / 1000) - 1,
          to: Math.ceil(ramNewest.ms / 1000) + 1,
          source: 'ram' };
      }
      var history = arr(snap.history);
      if (history.length) {
        var first = parseInstant(history[0].window_start ||
          history[0].time);
        var last = parseInstant(
          history[history.length - 1].window_end ||
          history[history.length - 1].time);
        if (first && last && last.ms > first.ms) {
          return { from: Math.floor(first.ms / 1000) - 1,
            to: Math.ceil(last.ms / 1000) + 1,
            source: 'ram' };
        }
      }
      return { from: now - 3600, to: now, source: 'ram' };
    }
    /* Element-only filters are live (Jer): no time term was
       chosen, so each View-refresh poll whose available
       domain has advanced re-queries over the sliding scope
       and every filtered view advances with new matching
       records. Explicit ranges and exact captures are fixed
       absolute terms and never re-query. Pause freezes this
       exactly like the live views. One refresh in flight at
       a time; a slow query simply skips polls. */
    function maybeLiveRefreshElementSelection() {
      var sel = snapshotSelection;
      if (!sel || !sel.elementOnly || sel.queryInFlight ||
          isPaused()) return;
      var scope = elementQueryScope(sel.source);
      if (scope.source !== sel.source) return;
      if (scope.from === sel.from && scope.to === sel.to) return;
      if (scope.to < sel.to && scope.from >= sel.from) return;
      applySnapshotSelection(scope.from, scope.to, {
        filters: sel.filters.slice(),
        source: scope.source,
        liveRefresh: true,
        priorFilteredDiskNames: sel.filteredDiskNames
          ? sel.filteredDiskNames.slice() : null
      });
    }
    function applyExplicitRangeSelection(from, to) {
      var sel = snapshotSelection;
      var now = Math.floor(Date.now() / 1000);
      var source = sel && sel.filters && sel.filters.length &&
          sel.source === 'extended'
        ? 'extended'
        : (from >= now - 3900 ? 'ram' : 'extended');
      applySnapshotSelection(from, to, {
        rangeExplicit: true,
        /* Dragging a range adds a time term; it does not
           discard element filters already active. */
        filters: activeElementFilters.slice(),
        source: source
      });
    }
    function applyElementFilter(facts) {
      if (!facts || !facts.field || !facts.value) return;
      var filterValue = facts.bucket
        ? { min: facts.bucket.min, max: facts.bucket.max,
            label: facts.bucket.label }
        : facts.pathPrefix
          ? { path_prefix: facts.value.replace(/\/+$/, ''),
              label: facts.value.replace(/\/+$/, '') +
                '/\u2026' }
          : facts.value;
      var filter = { field: facts.field,
        values: [filterValue], op: facts.or ? 'OR' : 'AND',
        label: facts.label || facts.field };
      var filters;
      if (facts.add || facts.or) {
        /* Same-dimension values always OR together (merge
           into the existing term, whatever its operator).
           A new dimension appends with AND (Shift+Ctrl) or
           OR (Alt+Ctrl); evaluation is left-to-right. */
        var merged = false;
        filters = activeElementFilters.map(function (f) {
          if (f.field !== filter.field) return f;
          merged = true;
          var values = f.values.slice();
          var key = JSON.stringify(filterValue);
          if (!values.some(function (v) {
                return JSON.stringify(v) === key;
              })) {
            values.push(filterValue);
          }
          return { field: f.field, values: values,
            op: f.op || 'AND', label: f.label };
        });
        if (!merged) filters.push(filter);
      } else {
        /* Pivot: this element becomes the element filter. */
        filters = [filter];
      }
      var sel = snapshotSelection;
      var adding = !!(facts.add || facts.or);
      /* An explicit drag range is its own filter term and
         survives an element pivot/add. An exact capture is
         inherently a time filter: Shift/Alt adds the element
         to it, while a plain Ctrl pivot to a non-time
         element replaces the capture instead of silently
         keeping its window as an implicit range (Jer). */
      if (sel && sel.rangeExplicit &&
          (!sel.correlationId || adding)) {
        applySnapshotSelection(sel.from, sel.to, {
          correlationId: sel.correlationId,
          rangeExplicit: true,
          legacy: sel.legacy,
          filters: filters,
          source: sel.source,
          scrollAnchor: capturePivotScrollAnchor(facts)
        });
        return;
      }
      var preferredSource = facts.source === 'ram' ||
          facts.source === 'extended'
        ? facts.source
        : (sel && sel.elementOnly ? sel.source : 'ram');
      var scope = sel && sel.elementOnly && adding
        ? { from: sel.from, to: sel.to, source: sel.source }
        : elementQueryScope(preferredSource);
      applySnapshotSelection(scope.from, scope.to, {
        filters: filters,
        source: scope.source,
        scrollAnchor: capturePivotScrollAnchor(facts)
      });
    }
    function dismissElementFilter(index) {
      var sel = snapshotSelection;
      if (!sel) return;
      var filters = (sel.filters || []).slice();
      filters.splice(index, 1);
      if (!filters.length && sel.elementOnly) {
        clearSnapshotSelection();
        return;
      }
      /* Removing the last element chip leaves an explicit
         range / exact capture standing on its own. */
      applySnapshotSelection(sel.from, sel.to, {
        correlationId: sel.correlationId,
        rangeExplicit: sel.rangeExplicit,
        legacy: sel.legacy,
        filters: filters,
        source: sel.source
      });
    }
    function dismissRangeFilter() {
      var sel = snapshotSelection;
      if (!sel || !(sel.rangeExplicit || sel.correlationId)) {
        return;
      }
      if (!sel.filters || !sel.filters.length) {
        clearSnapshotSelection();
        return;
      }
      /* Removing the range/capture chip leaves the element
         expression, re-scoped to the full available store
         rather than the dismissed window. */
      var scope = elementQueryScope(sel.source);
      applySnapshotSelection(scope.from, scope.to, {
        filters: sel.filters.slice(),
        source: scope.source
      });
    }
    /* Every successful purge ends in a page reload (Jer).
       Clear the state that would otherwise survive or be
       restored around that reload first: the shared Pause
       frozen snapshot (and Pause itself, back to the previous
       nonzero refresh rate), the Snapshots selection and its
       cached Extended series, and the explorer rows/cursors.
       Preferences (sorts, page sizes, colors, graph choices)
       are not purge data and stay. location.reload preserves
       the query string and hash exactly, including popout and
       deep-link state. Failure paths never call this. */
    var purgeReloading = false;
    function reloadAfterSuccessfulPurge(message) {
      if (purgeReloading) return;
      purgeReloading = true;
      markPurgeReload(message);
      snapshotSelection = null;
      snapDrag = null;
      snapKeyboard = null;
      snapHover = null;
      snapExtendedSeries = null;
      snapExtendedFetchedAt = 0;
      snapExtendedState = 'none';
      paintSnapReadout();
      clearRetainedExplorerAfterPurge();
      if (isPaused()) setRefresh(lastNonZeroSec || 2);
      clearFrozen();
      if (viewPoller) viewPoller.stop();
      window.location.reload();
    }

    /* ---- settings: Main-links toggle + read/write colors ---- */
    var settingsHolder = section('Settings',
      'Arrows are disk-centric: \u2191 read is data coming up off the ' +
      'disk, \u2193 write is data going down onto it. Read/write ' +
      'colors apply to LEDs, disk fills, badges, sparklines ' +
      'and util bars everywhere (tile, this page, Main tab); changes ' +
      'preview live and save immediately. View refresh, beside ' +
      'Daemon collection interval, repaints all I/O Lens views; ' +
      'daemon collection interval is ' +
      'the measurement window and needs a daemon restart to apply.',
      'iol-settings', ICONS.settings);
    var setForm = el('div', 'iol-settings');
    /* One setting per line: label column left, control right
       (stacked on narrow widths via CSS). */
    function settingRow(labelText, title) {
      var row = el('div', 'iol-setting');
      if (title) row.title = title;
      row.appendChild(el('span', 'iol-setting-label', labelText));
      var control = el('span', 'iol-setting-control');
      row.appendChild(control);
      setForm.appendChild(row);
      return control;
    }
    var presetSel = document.createElement('select');
    presetSel.disabled = true;
    Object.keys(PRESETS).forEach(function (k) {
      var o = el('option', '', PRESETS[k].label);
      o.value = k;
      presetSel.appendChild(o);
    });
    var presetControl = settingRow('Color preset');
    presetControl.parentNode.classList.add('iol-setting-colors');
    presetControl.appendChild(presetSel);
    /* Colors in two lines (Jer): preset row, then one Preview
       row carrying swatch + Read color + Write color inline. */
    function colorField(labelText) {
      var group = el('span', 'iol-color-group');
      group.appendChild(el('span', 'iol-color-label',
        labelText + ' color'));
      var picker = document.createElement('input');
      picker.type = 'color'; picker.disabled = true;
      picker.setAttribute('aria-label', labelText + ' color picker');
      var hex = document.createElement('input');
      hex.type = 'text'; hex.size = 8; hex.maxLength = 7;
      hex.spellcheck = false; hex.disabled = true;
      hex.setAttribute('aria-label', labelText + ' hex value');
      group.appendChild(picker);
      group.appendChild(hex);
      return { group: group, picker: picker, hex: hex };
    }
    var readField = colorField('\u2191 Read');
    var writeField = colorField('\u2193 Write');
    var swatch = el('span', 'iol-swatch');
    swatch.appendChild(el('span', 'iol-dot iol-dot-r iol-on'));
    swatch.appendChild(el('span', 'iol-badge iol-badge-r', 'R'));
    swatch.appendChild(el('span', 'iol-dot iol-dot-w iol-on'));
    swatch.appendChild(el('span', 'iol-badge iol-badge-w', 'W'));
    var previewControl = settingRow('Preview');
    previewControl.parentNode.classList.add('iol-setting-colors');
    previewControl.appendChild(swatch);
    previewControl.appendChild(readField.group);
    previewControl.appendChild(writeField.group);
    /* Save As (2026.12.23n, Jer): name the current read/write
       colors as a saved preset, persisted in flash config
       (custom_presets). Buttons live on the Color preset line
       beside the dropdown they act on; Delete is enabled only
       when a saved preset is selected. Inline name form, not
       a browser prompt. */
    var saveAsBtn = el('button', 'iol-saveas-btn', 'Save As');
    saveAsBtn.type = 'button'; saveAsBtn.disabled = true;
    saveAsBtn.title = 'Save the current read/write colors as a ' +
      'named preset in the Color preset dropdown';
    var deletePresetBtn = el('button', 'iol-delete-preset-btn',
      'Delete');
    deletePresetBtn.type = 'button'; deletePresetBtn.disabled = true;
    deletePresetBtn.title = 'Delete the selected saved preset';
    presetControl.appendChild(saveAsBtn);
    presetControl.appendChild(deletePresetBtn);
    var saveAsForm = el('span', 'iol-saveas-form');
    saveAsForm.style.display = 'none';
    var saveAsLabel = el('label', 'iol-saveas-label',
      'Preset name');
    var saveAsInput = document.createElement('input');
    saveAsInput.type = 'text'; saveAsInput.maxLength = 40;
    saveAsInput.setAttribute('aria-label', 'Saved preset name');
    saveAsLabel.appendChild(saveAsInput);
    var saveAsConfirm = el('button', 'iol-saveas-confirm', 'Save');
    saveAsConfirm.type = 'button';
    var saveAsCancel = el('button', 'iol-saveas-cancel', 'Cancel');
    saveAsCancel.type = 'button';
    saveAsForm.appendChild(saveAsLabel);
    saveAsForm.appendChild(saveAsConfirm);
    saveAsForm.appendChild(saveAsCancel);
    presetControl.appendChild(saveAsForm);
    var savedPresets = [];
    var captureFilesLabel = el('label', 'iol-setting');
    captureFilesLabel.title = 'Capture filenames in the live ' +
      'view and 60-minute RAM history. Off shows [REDACTED] ' +
      'instead of file paths/names only; share, client, user, ' +
      'source, and PID identity remain. Rows collapse by ' +
      'disk, direction, share, and source. File paths ' +
      'are processed transiently to attribute activity, then ' +
      'discarded rather than stored, displayed, or exported. ' +
      'Turning this off also turns off Retain filenames, ' +
      'aggregates existing extended history after a download ' +
      'offer, clears any frozen Pause snapshot, and restarts ' +
      'the daemon to scrub RAM history.';
    captureFilesLabel.appendChild(el('span', 'iol-setting-label',
      'Capture filenames in live history'));
    var captureFilesBox = document.createElement('input');
    captureFilesBox.type = 'checkbox';
    captureFilesBox.checked = true;
    captureFilesBox.disabled = true;
    captureFilesBox.setAttribute('aria-label',
      'Capture filenames in live history');
    var captureFilesControl = el('span', 'iol-setting-control');
    captureFilesControl.appendChild(captureFilesBox);
    captureFilesLabel.appendChild(captureFilesControl);
    setForm.appendChild(captureFilesLabel);
    var timeZoneLabel = el('label', 'iol-setting');
    timeZoneLabel.title = 'Time zone used to display times. ' +
      'Stored timestamps are always UTC at nanosecond ' +
      'precision; this setting only changes presentation. ' +
      'Copy and export always include the stored UTC instant. ' +
      'Default is UTC.';
    timeZoneLabel.appendChild(el('span', 'iol-setting-label',
      'Display time zone'));
    var timeZoneSelect = document.createElement('select');
    timeZoneSelect.className = 'iol-time-zone-select';
    timeZoneSelect.disabled = true;
    timeZoneSelect.setAttribute('aria-label',
      'Display time zone');
    (function buildTimeZoneOptions() {
      var zones = null;
      try {
        if (Intl.supportedValuesOf) {
          zones = Intl.supportedValuesOf('timeZone');
        }
      } catch (e) { zones = null; }
      if (!zones || !zones.length) {
        zones = ['Africa/Cairo', 'Africa/Johannesburg',
          'America/Anchorage', 'America/Chicago',
          'America/Denver', 'America/Los_Angeles',
          'America/Mexico_City', 'America/New_York',
          'America/Phoenix', 'America/Sao_Paulo',
          'America/Toronto', 'Asia/Dubai', 'Asia/Kolkata',
          'Asia/Seoul', 'Asia/Shanghai', 'Asia/Singapore',
          'Asia/Tokyo', 'Australia/Perth', 'Australia/Sydney',
          'Europe/Berlin', 'Europe/London', 'Europe/Moscow',
          'Europe/Paris', 'Pacific/Auckland',
          'Pacific/Honolulu'];
      }
      var utcOpt = el('option', '', 'UTC');
      utcOpt.value = 'UTC';
      timeZoneSelect.appendChild(utcOpt);
      var localOpt = el('option', '',
        'Local browser (' + browserTimeZoneName() + ')');
      localOpt.value = 'local';
      timeZoneSelect.appendChild(localOpt);
      zones.forEach(function (zone) {
        if (zone === 'UTC') return;
        var o = el('option', '', zone);
        o.value = zone;
        timeZoneSelect.appendChild(o);
      });
      timeZoneSelect.value = displayTimeZone;
    })();
    var timeZoneControl = el('span', 'iol-setting-control');
    timeZoneControl.appendChild(timeZoneSelect);
    timeZoneLabel.appendChild(timeZoneControl);
    setForm.appendChild(timeZoneLabel);
    var mainSummaryLabel = el('label', 'iol-setting');
    mainSummaryLabel.title = 'Show the compact I/O Lens summary ' +
      'section at the bottom of the Main tab. Turn off to remove it ' +
      'from that page entirely (dashboard tile and this page are ' +
      'unaffected). Reload the Main tab to apply.';
    mainSummaryLabel.appendChild(el('span', 'iol-setting-label',
      'Show I/O Lens summary on Main tab'));
    var mainSummaryBox = document.createElement('input');
    mainSummaryBox.type = 'checkbox'; mainSummaryBox.disabled = true;
    var mainSummaryControl = el('span', 'iol-setting-control');
    mainSummaryControl.appendChild(mainSummaryBox);
    mainSummaryLabel.appendChild(mainSummaryControl);
    setForm.appendChild(mainSummaryLabel);
    mainLinksLabel.className = 'iol-setting';
    mainLinksLabel.textContent = '';
    mainLinksLabel.appendChild(el('span', 'iol-setting-label',
      'Main tab READS/WRITES links (opt-in)'));
    var mainLinksControl = el('span', 'iol-setting-control');
    mainLinksControl.appendChild(mainLinksBox);
    mainLinksLabel.appendChild(mainLinksControl);
    setForm.appendChild(mainLinksLabel);
    var statusControl = settingRow('Daemon status',
      'Whether the I/O Lens daemon is producing snapshots. ' +
      'Start/Stop/Restart run the daemon rc script via ' +
      'config.php (CSRF-gated, fixed command). Stopping asks ' +
      'for confirmation first: monitoring ceases until the ' +
      'daemon is started again.');
    statusValue = el('span', 'iol-daemon-status', '… Checking');
    statusStartBtn = el('button', 'iol-start-btn', 'Start daemon');
    statusStartBtn.type = 'button';
    statusStopBtn = el('button', 'iol-stop-btn', 'Stop daemon');
    statusStopBtn.type = 'button';
    statusStopBtn.title = 'Stop the I/O Lens daemon. Disk ' +
      'activity monitoring will cease until it is started again.';
    statusRestartBtn = el('button', 'iol-restart-btn', 'Restart daemon');
    statusRestartBtn.type = 'button';
    statusControl.appendChild(statusValue);
    statusControl.appendChild(statusStartBtn);
    statusControl.appendChild(statusStopBtn);
    statusControl.appendChild(statusRestartBtn);
    statusStartBtn.addEventListener('click', function () {
      daemonAction('start_daemon', 'Start');
    });
    statusStopBtn.addEventListener('click', function () {
      if (!statusStopBtn.disabled) confirmStopDaemon();
    });
    statusRestartBtn.addEventListener('click', function () {
      daemonAction('restart_daemon', 'Restart');
    });
    paintDaemonState();
    /* Daemon collection interval: the daemon's measurement window,
       NOT view repaint. Persisted in config `interval`; the running
       daemon only picks it up on restart, so a mismatch between the
       configured value and the snapshot window shows a restart
       notice with a restart button. */
    var COLLECT_STEPS = [1, 2, 5, 10];
    var collectControl = settingRow('Daemon collection interval',
      'How often the daemon collects a snapshot ' +
      '(its measurement window). Separate from View refresh, which ' +
      'only repaints. Changing this saves the setting but does not ' +
      'restart the daemon; a restart notice appears until the ' +
      'running daemon matches.');
    collectControl.classList.add('iol-refresh');
    var collectSlider = document.createElement('input');
    collectSlider.type = 'range';
    collectSlider.min = '0';
    collectSlider.max = String(COLLECT_STEPS.length - 1);
    collectSlider.step = '1';
    collectSlider.disabled = true;
    collectSlider.setAttribute('aria-label',
      'Daemon collection interval in seconds; restart required ' +
      'to apply');
    var collectValue = el('span', 'iol-refresh-value', '2s');
    collectControl.appendChild(collectSlider);
    collectControl.appendChild(collectValue);
    /* Extended history (feature branch): opt-in cache-pool
       history. Settings save to flash; daemon applies on restart. */
    var RETAINED_DEPTHS = [1,2,4,8,12,24,72,168];
    var RETAINED_PCTS = [0,0.0025,0.005,0.01,0.025,0.05,0.1]; // %/day
    var RETAINED_PRESSURE_PCTS = [0,0.5,1,2,5,10]; // % of pool
    var RETAINED_PRESSURE_HELP = 'When free space on the cache pool is less than this, I/O Lens will pause increases and instead begin culling its oldest entries to make room for new ones. This reduces the chance that I/O Lens data storage will compete with other cache pool requests for remaining space.';
    /* Each Extended history sub-setting carries its own detailed
       plain-English tooltip/help text. Do not put a shared title
       on the whole settings row: browsers would show that same
       section tooltip for every control inside it. */
    var RETAINED_HELP = {
      enable: 'Turn extended history on or off. Off keeps only ' +
        'the live 60-minute history in RAM. On also writes ' +
        'extended-history samples to a hidden .io-lens/history directory ' +
        'on the selected cache pool, where Mover does not move ' +
        'them. A cache pool is required, and changes apply after ' +
        'the daemon restarts.',
      setup: 'Open a guided setup that asks about the pool, ' +
        'history depth, filename privacy, guaranteed and ' +
        'opportunistic size caps, and Pressure Point, then ' +
        'applies those choices and enables extended history.',
      pool: 'Choose which cache pool stores extended history. ' +
        'Auto prefers the pool named cache. If you name a pool ' +
        'and it later disappears, capture is disabled with a ' +
        'warning instead of silently using another pool. ' +
        'Changes apply after the daemon restarts.',
      depth: 'How far back extended history tries to keep ' +
        'samples before the oldest entries are pruned. Longer ' +
        'depth also increases the total size allowed by the ' +
        'per-day caps below. Changes apply after the daemon ' +
        'restarts.',
      min: 'The defended floor for extended history, as a ' +
        'percent of pool size per day of selected depth. When ' +
        'the pool is under pressure, I/O Lens may cull oldest ' +
        'entries down toward this amount, but it tries not to ' +
        'shrink below it. Set it to 0 to let pressure yield all ' +
        'extended history. Changes apply after the daemon ' +
        'restarts.',
      max: 'The normal upper limit for extended history when ' +
        'pool space is plentiful, as a percent of pool size per ' +
        'day of selected depth. Under pressure, history can ' +
        'yield from this maximum down toward the guaranteed ' +
        'minimum. Changes apply after the daemon restarts.',
      pressure: RETAINED_PRESSURE_HELP,
      filenames: 'Choose whether extended-history records include ' +
        'full file paths/names for a detailed audit trail. ' +
        'This requires Capture filenames in live history: ' +
        'filenames discarded live cannot be retained later. ' +
        'Turn this off to store filename-redacted aggregates ' +
        'in extended history while keeping share, client, ' +
        'user, source, and PID identity; live history can ' +
        'still show full detail. ' +
        'Switching off aggregates existing history in place ' +
        'after a download offer; switching back on gives full ' +
        'detail only for new records.'
    };
    function retainedHelp(id, text) {
      var help = el('span', 'iol-sr-only', text);
      help.id = id;
      return help;
    }
    function setRetainedHelp(control, label, id, text) {
      if (label) label.title = text;
      if (control) {
        control.title = text;
        control.setAttribute('aria-describedby', id);
      }
      return retainedHelp(id, text);
    }
    var retainedCfg = { retained_enabled:'no', retained_depth_hours:'24',
      retained_min_pct:'0.005', retained_max_pct:'0.01',
      capture_filenames:'yes',
      retained_pressure_pct:'2', retained_filenames:'yes',
      retained_pool:'auto' };
    var retainedSnap = null;
    var retainedCfgLoaded = false;
    var retainedStateBadge = null;
    function paintRetainedStateBadge() {
      if (!retainedStateBadge) return;
      var on = retainedCfgLoaded
        ? retainedCfg.retained_enabled === 'yes'
        : !!(retainedSnap && retainedSnap.enabled);
      retainedStateBadge.textContent = on ? 'ON' : 'OFF';
      retainedStateBadge.classList.toggle('iol-on', on);
      retainedStateBadge.title = 'Extended history is ' +
        (on ? 'on' : 'off');
      var rec = sectionEls['iol-settings-extended'];
      if (rec) {
        rec.stateText = on ? 'on' : 'off';
        /* Refresh collapse/expand aria-label immediately, not
           only on the next collapse toggle. */
        paintSection('iol-settings-extended');
      }
    }
    var retainedControl = settingRow('Extended history');
    retainedControl.parentNode.classList.add('iol-setting-retained');
    retainedControl.parentNode.firstChild.title =
      RETAINED_HELP.enable;
    var retainedBox = el('div', 'iol-history-settings');
    var retainedToggleLabel = el('label', 'iol-retained-toggle');
    var retainedToggle = document.createElement('input');
    retainedToggle.type = 'checkbox'; retainedToggle.disabled = true;
    retainedToggleLabel.appendChild(retainedToggle);
    retainedToggleLabel.appendChild(document.createTextNode(
      ' Keep extended history on cache pool'));
    retainedToggle.setAttribute('aria-label',
      'Keep extended history on cache pool');
    retainedBox.appendChild(retainedToggleLabel);
    retainedBox.appendChild(setRetainedHelp(retainedToggle,
      retainedToggleLabel, 'iol-retained-enable-help',
      RETAINED_HELP.enable));
    var retainedFilesLabel = el('label', 'iol-retained-toggle');
    var retainedFiles = document.createElement('input');
    retainedFiles.type = 'checkbox'; retainedFiles.disabled = true;
    retainedFilesLabel.appendChild(retainedFiles);
    retainedFilesLabel.appendChild(document.createTextNode(
      ' Retain filenames (off keeps aggregates only)'));
    retainedFiles.setAttribute('aria-label', 'Retain filenames');
    retainedBox.appendChild(retainedFilesLabel);
    retainedBox.appendChild(setRetainedHelp(retainedFiles,
      retainedFilesLabel, 'iol-retained-filenames-help',
      RETAINED_HELP.filenames));
    var retainedFilesNote = el('div', 'iol-retained-note');
    retainedFilesNote.style.display = 'none';
    retainedBox.appendChild(retainedFilesNote);
    var retainedSetupBtn = el('button', 'iol-pager-btn iol-retained-setup',
      'SET UP EXTENDED HISTORY');
    retainedSetupBtn.type = 'button';
    retainedSetupBtn.title = RETAINED_HELP.setup;
    retainedSetupBtn.setAttribute('aria-describedby',
      'iol-retained-setup-help');
    retainedSetupBtn.addEventListener('click', function () {
      if (openRetainedWizard) openRetainedWizard();
    });
    retainedBox.appendChild(retainedSetupBtn);
    retainedBox.appendChild(retainedHelp(
      'iol-retained-setup-help', RETAINED_HELP.setup));
    var retainedSettingsWarning = makeRetainedWarning();
    retainedBox.appendChild(retainedSettingsWarning);
    var retainedNote = el('div', 'iol-retained-note',
      'Without this, I/O Lens keeps 60 minutes in RAM only.');
    retainedBox.appendChild(retainedNote);
    var retainedPoolRow = el('label',
      'iol-retained-slider-row iol-retained-pool-row');
    retainedPoolRow.appendChild(el('span',
      'iol-retained-slider-label', 'Pool'));
    var retainedPoolSel = document.createElement('select');
    retainedPoolSel.className = 'iol-retained-pool';
    retainedPoolSel.disabled = true;
    retainedPoolSel.setAttribute('aria-label',
      'Extended history pool');
    retainedPoolRow.appendChild(retainedPoolSel);
    var retainedPoolValue = el('span', 'iol-retained-slider-value', '…');
    retainedPoolValue.title = RETAINED_HELP.pool;
    retainedPoolRow.appendChild(retainedPoolValue);
    retainedBox.appendChild(retainedPoolRow);
    retainedBox.appendChild(setRetainedHelp(retainedPoolSel,
      retainedPoolRow, 'iol-retained-pool-help',
      RETAINED_HELP.pool));
    var retainedPoolSig = '';
    function paintRetainedPoolOptions() {
      var pools = (retainedSnap && retainedSnap.pools) || [];
      var want = retainedCfg.retained_pool || 'auto';
      var sig = want + '|' + pools.map(function (p) {
        return p.logical + ':' + (p.total_bytes || 0) + ':' +
          (p.free_bytes || 0) + ':' + (p.selected ? 1 : 0);
      }).join(',');
      if (sig !== retainedPoolSig) {
        retainedPoolSig = sig;
        retainedPoolSel.textContent = '';
        var auto = el('option', '', 'Auto (prefer cache)');
        auto.value = 'auto';
        retainedPoolSel.appendChild(auto);
        var seen = {};
        pools.forEach(function (pool) {
          if (!pool.logical || seen[pool.logical]) return;
          seen[pool.logical] = true;
          var o = el('option', '', pool.logical);
          o.value = pool.logical;
          retainedPoolSel.appendChild(o);
        });
        if (want !== 'auto' && !seen[want]) {
          var missing = el('option', '', want + ' (unavailable)');
          missing.value = want;
          retainedPoolSel.appendChild(missing);
        }
      }
      retainedPoolSel.value = want;
      var chosen = null;
      pools.forEach(function (pool) { if (pool.selected) chosen = pool; });
      retainedPoolValue.textContent = !pools.length
        ? 'no cache pool'
        : chosen
          ? chosen.logical + ' · ' + fmtBytes(chosen.free_bytes || 0) +
            ' free of ' + fmtBytes(chosen.total_bytes || 0)
          : 'selected pool unavailable';
      retainedPoolSel.disabled = !pools.length && want === 'auto';
    }
    function retainedSlider(label, aria, helpId, helpText) {
      var row = el('label', 'iol-retained-slider-row');
      row.title = helpText;
      var labelEl = el('span', 'iol-retained-slider-label', label);
      labelEl.title = helpText;
      row.appendChild(labelEl);
      var input = document.createElement('input');
      input.type = 'range'; input.step = '1'; input.disabled = true;
      input.className = 'iol-retained-slider';
      input.setAttribute('aria-label', aria);
      input.title = helpText;
      input.setAttribute('aria-describedby', helpId);
      row.appendChild(input);
      var value = el('span', 'iol-retained-slider-value', '…');
      value.title = helpText;
      row.appendChild(value);
      retainedBox.appendChild(row);
      retainedBox.appendChild(retainedHelp(helpId, helpText));
      return { input:input, value:value };
    }
    var retainedDepth = retainedSlider('Depth',
      'Extended history depth', 'iol-retained-depth-help',
      RETAINED_HELP.depth);
    retainedDepth.input.max = String(RETAINED_DEPTHS.length - 1);
    var retainedMin = retainedSlider('Guaranteed minimum',
      'Guaranteed minimum extended history, percent of cache pool per day',
      'iol-retained-min-help', RETAINED_HELP.min);
    var retainedMax = retainedSlider('Opportunistic maximum',
      'Opportunistic maximum extended history, percent of cache pool per day',
      'iol-retained-max-help', RETAINED_HELP.max);
    retainedMin.input.max = retainedMax.input.max =
      String(RETAINED_PCTS.length - 1);
    var retainedPressure = retainedSlider('Pressure Point',
      'Pressure Point, percent of cache pool free space',
      'iol-retained-pressure-help', RETAINED_HELP.pressure);
    retainedPressure.input.max =
      String(RETAINED_PRESSURE_PCTS.length - 1);
    var retainedPressureNote = el('div', 'iol-retained-note',
      'Changes apply after daemon restart. Under cache pressure, ' +
      'history yields down to the guaranteed minimum.');
    retainedBox.appendChild(retainedPressureNote);
    retainedControl.appendChild(retainedBox);
    function fmtPoolBytes(n) {
      if (!n) return '';
      return ' (' + fmtBytes(n) + ')';
    }
    function retainedPctLabel(pct, depthHours, isMax) {
      var total = retainedSnap && retainedSnap.pool_total_bytes;
      var perDay = total ? total * pct / 100 : 0;
      var depthDays = (depthHours || 24) / 24;
      var totalCap = perDay * depthDays;
      if (isMax && total) totalCap = Math.max(totalCap, 50 * 1024 * 1024);
      var est = retainedSnap && retainedSnap.estimate;
      var days = '';
      if (est && est.avg_bytes_per_day > 0 && totalCap) {
        days = (est.observed_days || 0) >= 1
          ? ', roughly ' +
            fmtNumMax2(totalCap / est.avg_bytes_per_day) +
            ' days based on last ' +
            fmtObservedDuration(est.observed_days) + ' observed'
          : ', estimate available once more usage has been ' +
            'observed (' + fmtObservedDuration(est.observed_days) +
            ' observed)';
      }
      if (!total) return pct + '%/day' + days;
      return pct + '%/day (about ' + fmtBytes(perDay) + '/day, ' +
        fmtBytes(totalCap) + ' total for ' +
        fmtDepthDuration(depthHours) + days + ')';
    }
    function retainedPctIndex(v) {
      var n = parseFloat(v);
      if (n === 0.25 || n === 0.5) n = 0.1; // legacy migration
      var i = RETAINED_PCTS.indexOf(n);
      return i < 0 ? 0 : i;
    }
    function paintRetained() {
      paintRetainedStateBadge();
      paintRetainedPoolOptions();
      paintRetainedWarning(retainedSettingsWarning, retainedSnap);
      var available = !retainedSnap || retainedSnap.available;
      retainedToggle.checked = retainedCfg.retained_enabled === 'yes';
      retainedToggle.disabled = !available && !retainedToggle.checked;
      var captureOn = retainedCfg.capture_filenames !== 'no';
      captureFilesBox.checked = captureOn;
      captureFilesBox.disabled = !retainedCfgLoaded;
      retainedFiles.checked = captureOn &&
        retainedCfg.retained_filenames !== 'no';
      var on = retainedToggle.checked && available;
      [retainedDepth, retainedMin, retainedMax, retainedPressure].forEach(function (x) {
        x.input.disabled = !on;
      });
      retainedFiles.disabled = !on || !captureOn;
      retainedFilesNote.textContent = !captureOn
        ? 'Turn on live filename capture first. Filenames ' +
          'discarded live cannot be retained later.'
        : !available
          ? 'Retain filenames requires a cache pool. Live ' +
            'filename capture above remains available.'
          : !retainedToggle.checked
            ? 'Retain filenames applies when extended history ' +
              'is enabled. Existing stored history can be ' +
              'aggregated or purged in Accumulated data.'
            : '';
      retainedFilesNote.style.display =
        retainedFilesNote.textContent ? '' : 'none';
      retainedDepth.input.value = String(Math.max(0,
        RETAINED_DEPTHS.indexOf(parseInt(retainedCfg.retained_depth_hours,10))));
      var dh = RETAINED_DEPTHS[+retainedDepth.input.value];
      retainedDepth.value.textContent = fmtDepthDuration(dh);
      retainedMin.input.value = String(
        retainedPctIndex(retainedCfg.retained_min_pct));
      retainedMax.input.value = String(
        retainedPctIndex(retainedCfg.retained_max_pct));
      retainedMin.value.textContent = retainedPctLabel(
        RETAINED_PCTS[+retainedMin.input.value], dh);
      retainedMax.value.textContent = retainedPctLabel(
        RETAINED_PCTS[+retainedMax.input.value], dh, true);
      var pressureIdx = RETAINED_PRESSURE_PCTS.indexOf(
        parseFloat(retainedCfg.retained_pressure_pct));
      retainedPressure.input.value = String(
        pressureIdx < 0 ? RETAINED_PRESSURE_PCTS.indexOf(2) : pressureIdx);
      var pressurePct =
        RETAINED_PRESSURE_PCTS[+retainedPressure.input.value];
      var poolTotal = retainedSnap && retainedSnap.pool_total_bytes;
      retainedPressure.value.textContent = pressurePct === 0
        ? '0% (pressure yielding off)'
        : pressurePct + '% of pool' + (poolTotal
            ? ' (about ' + fmtBytes(poolTotal * pressurePct / 100) +
              ' free)'
            : '');
      var selectedMissing = retainedSnap &&
        retainedSnap.selected_pool &&
        retainedSnap.selected_pool !== 'auto' && !available;
      retainedNote.textContent = retainedSnap &&
          retainedSnap.aggregate_error
        ? 'Aggregating existing history failed; originals ' +
          'are unchanged: ' + retainedSnap.aggregate_error +
          ' Download/export or purge the history, then retry ' +
          'the filenames switch.'
        : selectedMissing
        ? 'Selected pool ' + retainedSnap.selected_pool +
          ' is unavailable; extended history will not fall back ' +
          'to another pool. Pick a pool above and restart the daemon.'
        : !available
        ? 'Extended history requires a cache pool. Sliders show ' +
          'percentages of cache-pool size per day.'
        : '';
      retainedNote.style.display =
        retainedNote.textContent ? '' : 'none';
    }
    function saveRetained(done, quiet) {
      retainedCfg.retained_enabled = retainedToggle.checked ? 'yes' : 'no';
      retainedCfg.capture_filenames =
        captureFilesBox.checked ? 'yes' : 'no';
      retainedCfg.retained_filenames =
        captureFilesBox.checked && retainedFiles.checked
          ? 'yes' : 'no';
      if (!captureFilesBox.checked) retainedFiles.checked = false;
      retainedCfg.retained_depth_hours =
        String(RETAINED_DEPTHS[+retainedDepth.input.value]);
      retainedCfg.retained_min_pct =
        String(RETAINED_PCTS[+retainedMin.input.value]);
      retainedCfg.retained_max_pct =
        String(RETAINED_PCTS[+retainedMax.input.value]);
      retainedCfg.retained_pressure_pct =
        String(RETAINED_PRESSURE_PCTS[+retainedPressure.input.value]);
      retainedCfg.retained_pool = retainedPoolSel.value || 'auto';
      paintRetained();
      saveConfig(root, retainedCfg, function (ok, err) {
        if (!quiet) toast(root, ok
          ? 'Extended history saved — restart daemon to apply'
          : 'Save failed: ' + err, ok ? 3000 : 4000);
        if (done) done(ok, err);
      });
    }
    function retainedDataExists() {
      var r = retainedSnap || {};
      return (r.bytes || 0) > 0 || (r.segments || 0) > 0 ||
        (r.buffered_bytes || 0) > 0;
    }
    /* Stored detail is what is actually in segments + the RAM
       batch (daemon stored_detail counts), not the current
       policy flag: older full records remain aggregatable
       after switching policy, and new full records count even
       if a config change has not restarted the daemon yet.
       Older daemons without the counts fall back to the
       policy flag. */
    function retainedStoredFullExists() {
      var r = retainedSnap || {};
      if (!retainedDataExists()) return false;
      if (r.stored_full_records != null ||
          r.stored_detail != null) {
        return (+r.stored_full_records || 0) > 0 ||
          r.stored_detail === 'full' ||
          r.stored_detail === 'mixed';
      }
      return r.filenames !== false;
    }
    function retainedStoredDetailText(r) {
      if (r.stored_detail === 'mixed') {
        return 'mixed aggregate + full detail';
      }
      if (r.stored_detail === 'full') return 'full detail';
      if (r.stored_detail === 'aggregate') {
        return 'aggregates only';
      }
      if (r.stored_detail === 'none') return 'none';
      return r.filenames === false
        ? 'aggregates only'
        : 'filenames retained (may include older ' +
          'aggregate rows)';
    }

    /* Privacy switch helpers: switching Retain filenames ->
       Aggregates only rewrites existing history in place in
       the daemon (SIGWINCH via config.php), after offering a
       download through the usual export dialog. Failure
       leaves originals and blocks the
       switch; export or purge is the guidance then. */
    function downloadExistingHistory(onSuccess) {
      openExistingHistoryExport(root, retainedSnap, onSuccess);
    }
    function aggregateExistingHistory(done) {
      var prevAttempts = retainedSnap
        ? (+retainedSnap.aggregate_attempts || 0) : 0;
      saveConfig(root, { action: 'aggregate_extended_history' },
        function (ok, err) {
          if (!ok) {
            done(false, err,
              /daemon_not_running/.test(err || ''));
            return;
          }
          var deadline = Date.now() + 180000;
          (function poll() {
            fetch(STATE_URL, { cache: 'no-store' })
              .then(function (r) { return r.json(); })
              .then(function (snap) {
                var r = snap && snap.retained;
                if (r && (+r.aggregate_attempts || 0) >
                    prevAttempts) {
                  retainedSnap = r;
                  paintRetained();
                  if (!r.aggregate_error &&
                      r.filenames === false) {
                    done(true);
                  } else {
                    done(false, r.aggregate_error ||
                      'aggregation did not finalize');
                  }
                  return;
                }
                if (Date.now() >= deadline) {
                  done(false, 'aggregation did not report ' +
                    'within 180 seconds');
                  return;
                }
                setTimeout(poll, 1000);
              })
              .catch(function () {
                if (Date.now() >= deadline) {
                  done(false, 'daemon state unavailable ' +
                    'while aggregating');
                  return;
                }
                setTimeout(poll, 1000);
              });
          })();
        });
    }
    function aggregateSwitchBody(captureOff) {
      var r = retainedSnap || {};
      return (captureOff
        ? 'Capture filenames will turn off, so live history ' +
          'will show [REDACTED], any frozen Pause snapshot ' +
          'will be cleared, and the daemon will restart to ' +
          'scrub RAM history. '
        : '') +
        fmtBytes(r.bytes || 0) + ' of existing extended ' +
        'history across ' + (r.segments || 0) + ' segments ' +
        'will be aggregated in place. File paths, filenames, ' +
        'and directories are removed from existing records; ' +
        'timestamps, disks, shares, sources, process/PID ' +
        'identity, metadata counts, and SMB client/user/' +
        'share/PID/access counts are preserved. ' +
        'This cannot be undone. Download the existing history ' +
        'first if you want to keep the full audit detail.';
    }
    function confirmAggregateSwitch(onContinue, onCancel, captureOff) {
      var overlay = el('div', 'iol-dialog-overlay');
      var box = el('div', 'iol-dialog');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby',
        'iol-aggregate-switch-title');
      box.setAttribute('aria-describedby',
        'iol-aggregate-switch-body');
      var title = el('div', 'iol-dialog-title',
        'Aggregate existing history?');
      title.id = 'iol-aggregate-switch-title';
      var body = el('p', 'iol-dialog-body',
        aggregateSwitchBody(captureOff));
      body.id = 'iol-aggregate-switch-body';
      var downloadStatus = el('p', 'iol-dialog-body');
      downloadStatus.setAttribute('role', 'status');
      downloadStatus.style.display = 'none';
      var row = el('div', 'iol-dialog-row');
      var backBtn = el('button', 'iol-dialog-cancel', 'BACK');
      backBtn.type = 'button';
      var downloadBtn = el('button', 'iol-pager-btn',
        'DOWNLOAD EXISTING HISTORY');
      downloadBtn.type = 'button';
      var continueBtn = el('button', 'iol-pager-btn',
        'CONTINUE WITHOUT DOWNLOAD');
      continueBtn.type = 'button';
      row.appendChild(backBtn);
      row.appendChild(downloadBtn);
      row.appendChild(continueBtn);
      box.appendChild(title);
      box.appendChild(body);
      box.appendChild(downloadStatus);
      box.appendChild(row);
      overlay.appendChild(box);
      var buttons = [backBtn, downloadBtn, continueBtn];
      function close(choice) {
        document.removeEventListener('keydown', onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (choice === 'continue') onContinue();
        else if (onCancel) onCancel();
      }
      function onKey(ev) {
        /* Export dialog stacked above owns the keyboard. */
        if (root.querySelector('.iol-export-dialog')) return;
        if (ev.key === 'Escape') {
          ev.preventDefault(); close('back');
        }
        if (ev.key === 'Tab') {
          ev.preventDefault();
          var i = buttons.indexOf(document.activeElement);
          i = ev.shiftKey
            ? (i <= 0 ? buttons.length - 1 : i - 1)
            : (i < 0 || i === buttons.length - 1 ? 0 : i + 1);
          buttons[i].focus();
        }
      }
      backBtn.addEventListener('click', function () {
        close('back');
      });
      downloadBtn.addEventListener('click', function () {
        downloadExistingHistory(function () {
          downloadStatus.textContent =
            'Existing history downloaded.';
          downloadStatus.style.display = '';
          continueBtn.textContent = 'CONTINUE';
        });
      });
      continueBtn.addEventListener('click', function () {
        close('continue');
      });
      overlay.addEventListener('click', function (ev) {
        if (ev.target === overlay) close('back');
      });
      document.addEventListener('keydown', onKey, true);
      root.appendChild(overlay);
      downloadBtn.focus();
    }
    function disableRetained(clearHistory) {
      retainedToggle.checked = false;
      saveRetained(function (ok, err) {
        if (!ok) {
          retainedToggle.checked = true;
          paintRetained();
          return;
        }
        if (!clearHistory) return;
        saveConfig(root, { action:'purge_extended_history' },
          function (purgeOk, purgeErr) {
            if (purgeOk) {
              reloadAfterSuccessfulPurge(
                'Extended history disabled and cleared — ' +
                'restart daemon to apply');
              return;
            }
            toast(root, 'Extended history disabled, but ' +
              'clearing history failed: ' + purgeErr, 5000);
          });
      }, clearHistory);
    }
    function confirmDisableRetained() {
      var r = retainedSnap || {};
      var overlay = el('div', 'iol-dialog-overlay');
      var box = el('div', 'iol-dialog');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby',
        'iol-retained-disable-title');
      box.setAttribute('aria-describedby',
        'iol-retained-disable-body');
      var title = el('div', 'iol-dialog-title',
        'Turn off extended history?');
      title.id = 'iol-retained-disable-title';
      var body = el('p', 'iol-dialog-body',
        fmtBytes(r.bytes || 0) + ' of extended history across ' +
        (r.segments || 0) + ' segments has been gathered. ' +
        'Keep it for later viewing, or clear it now? Clearing ' +
        'deletes only the extended-history segments and buffered ' +
        'records; RAM history, live metadata, fid cache, and ' +
        'the flash estimate remain. Either way, capture stops ' +
        'after the daemon restarts.');
      body.id = 'iol-retained-disable-body';
      var row = el('div', 'iol-dialog-row');
      var cancelBtn = el('button', 'iol-dialog-cancel', 'Cancel');
      cancelBtn.type = 'button';
      var keepBtn = el('button', 'iol-dialog-keep',
        'Keep history');
      keepBtn.type = 'button';
      var clearBtn = el('button', 'iol-dialog-stop',
        'Clear history');
      clearBtn.type = 'button';
      row.appendChild(cancelBtn);
      row.appendChild(keepBtn);
      row.appendChild(clearBtn);
      box.appendChild(title);
      box.appendChild(body);
      box.appendChild(row);
      overlay.appendChild(box);
      var buttons = [cancelBtn, keepBtn, clearBtn];
      function close(choice) {
        document.removeEventListener('keydown', onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (choice === 'keep') disableRetained(false);
        else if (choice === 'clear') disableRetained(true);
        else {
          retainedToggle.checked = true;
          paintRetained();
          retainedToggle.focus();
        }
      }
      function onKey(ev) {
        if (ev.key === 'Escape') {
          ev.preventDefault(); close('cancel');
        }
        if (ev.key === 'Tab') {
          ev.preventDefault();
          var i = buttons.indexOf(document.activeElement);
          i = ev.shiftKey
            ? (i <= 0 ? buttons.length - 1 : i - 1)
            : (i < 0 || i === buttons.length - 1 ? 0 : i + 1);
          buttons[i].focus();
        }
      }
      cancelBtn.addEventListener('click', function () {
        close('cancel');
      });
      keepBtn.addEventListener('click', function () {
        close('keep');
      });
      clearBtn.addEventListener('click', function () {
        close('clear');
      });
      overlay.addEventListener('click', function (ev) {
        if (ev.target === overlay) close('cancel');
      });
      document.addEventListener('keydown', onKey, true);
      root.appendChild(overlay);
      cancelBtn.focus();
    }
    retainedToggle.addEventListener('change', function () {
      if (!retainedToggle.checked && retainedDataExists()) {
        /* Hold the enabled state until Jer chooses; Cancel
           must leave config and capture untouched. */
        retainedToggle.checked = true;
        paintRetained();
        confirmDisableRetained();
        return;
      }
      saveRetained();
    });
    function restartDaemonAfterCaptureChange(message) {
      saveConfig(root, { action: 'restart_daemon' },
        function (ok, err) {
          toast(root, ok ? message
            : message + ' Restarting the daemon to apply ' +
              'failed: ' + err, ok ? 5000 : 7000);
        });
    }
    function finishCaptureOff() {
      captureFilesBox.checked = false;
      retainedFiles.checked = false;
      clearFrozen();
      saveRetained(function (saved, saveErr) {
        if (!saved) {
          captureFilesBox.checked = true;
          retainedFiles.checked =
            retainedCfg.retained_filenames !== 'no';
          paintRetained();
          toast(root, 'Save failed: ' + saveErr, 5000);
          return;
        }
        paintRetained();
        restartDaemonAfterCaptureChange(
          'Capture filenames off; live rows will show ' +
          '[REDACTED] and RAM/Pause detail is scrubbed.');
      }, true);
    }
    captureFilesBox.addEventListener('change', function () {
      if (captureFilesBox.checked) {
        saveRetained(function (saved, saveErr) {
          if (!saved) {
            captureFilesBox.checked = false;
            paintRetained();
            toast(root, 'Save failed: ' + saveErr, 5000);
            return;
          }
          paintRetained();
          restartDaemonAfterCaptureChange(
            'Capture filenames on for new live activity; ' +
            'existing aggregates cannot recover filenames.');
        }, true);
        return;
      }
      var needsAggregate =
        retainedCfg.retained_filenames !== 'no' &&
        retainedDataExists() &&
        (!retainedSnap || retainedStoredFullExists());
      if (!needsAggregate) {
        finishCaptureOff();
        return;
      }
      captureFilesBox.checked = true;
      paintRetained();
      confirmAggregateSwitch(function () {
        toast(root, 'Aggregating existing extended ' +
          'history in place…', 5000);
        aggregateExistingHistory(function (ok, err, stopped) {
          if (ok || stopped) {
            finishCaptureOff();
            return;
          }
          captureFilesBox.checked = true;
          paintRetained();
          toast(root, 'Aggregation failed; originals ' +
            'unchanged and Capture filenames still on: ' +
            err + '. Download/export the history or purge ' +
            'it, then retry.', 7000);
        });
      }, function () {
        captureFilesBox.checked = true;
        paintRetained();
        captureFilesBox.focus();
      }, true);
    });
    retainedFiles.addEventListener('change', function () {
      if (retainedFiles.checked && !captureFilesBox.checked) {
        if (!window.confirm(
            'Retaining filenames also turns on Capture ' +
            'filenames in live history. Filenames discarded ' +
            'live cannot be retained later. Turn both on?')) {
          retainedFiles.checked = false;
          paintRetained();
          return;
        }
        captureFilesBox.checked = true;
        saveRetained(function (saved, saveErr) {
          if (!saved) {
            captureFilesBox.checked = false;
            retainedFiles.checked = false;
            paintRetained();
            toast(root, 'Save failed: ' + saveErr, 5000);
            return;
          }
          paintRetained();
          restartDaemonAfterCaptureChange(
            'Capture and Retain filenames on for new ' +
            'records; existing aggregates stay aggregate.');
        }, true);
        return;
      }
      var switchingOff = !retainedFiles.checked &&
        retainedCfg.retained_filenames !== 'no' &&
        retainedDataExists() &&
        (!retainedSnap || retainedStoredFullExists());
      if (switchingOff) {
        /* Hold the checkbox until aggregation succeeds; a
           silent save would leave filename records behind. */
        retainedFiles.checked = true;
        paintRetained();
        confirmAggregateSwitch(function () {
          toast(root, 'Aggregating existing extended ' +
            'history in place…', 5000);
          aggregateExistingHistory(function (ok, err, stopped) {
            if (ok) {
              retainedFiles.checked = false;
              saveRetained(function (saved, saveErr) {
                toast(root, saved
                  ? 'Existing history aggregated; filenames ' +
                    'off for new records'
                  : 'History aggregated, but saving the ' +
                    'setting failed: ' + saveErr,
                  saved ? 4000 : 5000);
              }, true);
              return;
            }
            if (stopped) {
              retainedFiles.checked = false;
              saveRetained(function (saved, saveErr) {
                toast(root, saved
                  ? 'Filenames off saved; restart the daemon ' +
                    'to aggregate existing history in place'
                  : 'Save failed: ' + saveErr,
                  saved ? 5000 : 4000);
              }, true);
              return;
            }
            retainedFiles.checked = true;
            paintRetained();
            toast(root, 'Aggregation failed; originals ' +
              'unchanged and filenames still on: ' + err +
              '. Download/export the history or purge it, ' +
              'then retry.', 7000);
          });
        }, function () {
          retainedFiles.checked = true;
          paintRetained();
          retainedFiles.focus();
        });
        return;
      }
      var switchingOn = retainedFiles.checked &&
        retainedCfg.retained_filenames === 'no';
      if (switchingOn) {
        /* Apply immediately like Capture-on: saving alone left
           the daemon writing aggregates while config said
           retain, so stored detail and Metadata disagreed
           with the checkboxes until a manual restart. */
        saveRetained(function (saved, saveErr) {
          if (!saved) {
            retainedFiles.checked = false;
            paintRetained();
            toast(root, 'Save failed: ' + saveErr, 5000);
            return;
          }
          paintRetained();
          restartDaemonAfterCaptureChange(
            'Retain filenames on for new records; existing ' +
            'aggregates cannot recover filenames.');
        }, true);
        return;
      }
      saveRetained();
    });
    retainedDepth.input.addEventListener('input', function () {
      retainedCfg.retained_depth_hours =
        String(RETAINED_DEPTHS[+retainedDepth.input.value]);
      paintRetained();
    });
    retainedDepth.input.addEventListener('change', saveRetained);
    retainedMin.input.addEventListener('input', function () {
      if (+retainedMin.input.value > +retainedMax.input.value)
        retainedMax.input.value = retainedMin.input.value;
      retainedCfg.retained_min_pct =
        String(RETAINED_PCTS[+retainedMin.input.value]);
      retainedCfg.retained_max_pct =
        String(RETAINED_PCTS[+retainedMax.input.value]);
      paintRetained();
    });
    retainedMax.input.addEventListener('input', function () {
      if (+retainedMax.input.value < +retainedMin.input.value)
        retainedMin.input.value = retainedMax.input.value;
      retainedCfg.retained_min_pct =
        String(RETAINED_PCTS[+retainedMin.input.value]);
      retainedCfg.retained_max_pct =
        String(RETAINED_PCTS[+retainedMax.input.value]);
      paintRetained();
    });
    retainedMin.input.addEventListener('change', saveRetained);
    retainedMax.input.addEventListener('change', saveRetained);
    retainedPressure.input.addEventListener('input', function () {
      retainedCfg.retained_pressure_pct =
        String(RETAINED_PRESSURE_PCTS[+retainedPressure.input.value]);
      retainedCfg.retained_pool = retainedPoolSel.value || 'auto';
      paintRetained();
    });
    retainedPressure.input.addEventListener('change', saveRetained);
    retainedPoolSel.addEventListener('change', saveRetained);
    focusRetainedPool = function () {
      if (sectionStates['iol-settings'] === 'closed') {
        sectionStates['iol-settings'] = 'open';
        paintSection('iol-settings');
      }
      if (sectionStates['iol-settings-extended'] === 'closed') {
        sectionStates['iol-settings-extended'] = 'open';
        paintSection('iol-settings-extended');
      }
      retainedPoolSel.scrollIntoView({ behavior:'smooth',
        block:'center' });
      setTimeout(function () { retainedPoolSel.focus(); }, 250);
    };
    /* Guided setup wizard: questions swizzle the same retained
       settings as the direct controls; applying saves all of
       them through saveRetained and enables the toggle. */
    openRetainedWizard = function () {
      var pools = (retainedSnap && retainedSnap.pools) || [];
      var state = {
        pool: retainedCfg.retained_pool || 'auto',
        depth: parseInt(retainedCfg.retained_depth_hours, 10) || 24,
        capture: retainedCfg.capture_filenames !== 'no',
        filenames: retainedCfg.capture_filenames !== 'no' &&
          retainedCfg.retained_filenames !== 'no',
        minIdx: retainedPctIndex(retainedCfg.retained_min_pct),
        maxIdx: retainedPctIndex(retainedCfg.retained_max_pct),
        pressureIdx: Math.max(0, RETAINED_PRESSURE_PCTS.indexOf(
          parseFloat(retainedCfg.retained_pressure_pct)))
      };
      if (state.minIdx > state.maxIdx) state.maxIdx = state.minIdx;
      var step = 0;
      var step3b = false;
      var existingHistoryDownloaded = false;
      var originalCapture =
        retainedCfg.capture_filenames !== 'no';
      var originalFilenames = originalCapture &&
        retainedCfg.retained_filenames !== 'no';
      function policyLabel(capture, retain) {
        return !capture ? 'aggregates everywhere'
          : retain ? 'full detail everywhere'
          : 'full detail live, aggregates in extended history';
      }
      function reducingDetail() {
        return (originalCapture && !state.capture) ||
          (originalFilenames && !state.filenames);
      }
      function needsStep3b() {
        return reducingDetail() &&
          ((originalCapture && !state.capture) ||
           (retainedDataExists() &&
            (!retainedSnap || retainedStoredFullExists())));
      }
      var applyState = 'idle'; // aggregating|saving|restarting|polling|success|error
      var applyError = '';
      var applyRetry = 'restart'; // apply|restart
      var applyTimer = null;
      var applyClosed = false;
      var successRetained = null;
      var overlay = el('div', 'iol-dialog-overlay');
      var box = el('div', 'iol-dialog iol-retained-wizard');
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'iol-retained-wizard-title');
      box.setAttribute('aria-describedby', 'iol-retained-wizard-body');
      var title = el('div', 'iol-dialog-title',
        'Set up extended history');
      title.id = 'iol-retained-wizard-title';
      var progress = el('div', 'iol-retained-wizard-progress');
      var body = el('div', 'iol-retained-wizard-body');
      body.id = 'iol-retained-wizard-body';
      var row = el('div', 'iol-dialog-row');
      var cancelBtn = el('button', 'iol-dialog-cancel', 'Cancel');
      cancelBtn.type = 'button';
      var backBtn = el('button', 'iol-pager-btn', 'BACK');
      backBtn.type = 'button';
      var nextBtn = el('button', 'iol-pager-btn', 'NEXT');
      nextBtn.type = 'button';
      row.appendChild(cancelBtn);
      row.appendChild(backBtn);
      row.appendChild(nextBtn);
      box.appendChild(title);
      box.appendChild(progress);
      box.appendChild(body);
      box.appendChild(row);
      overlay.appendChild(box);
      var opener = document.activeElement;
      function captureVerb() {
        return retainedSnap && (retainedSnap.enabled ||
          retainedSnap.bytes > 0 || retainedSnap.segments > 0)
          ? 'resume' : 'begin';
      }
      function poolTotal() {
        var chosen = null;
        pools.forEach(function (pool) {
          if (state.pool !== 'auto' && pool.logical === state.pool)
            chosen = pool;
          if (state.pool === 'auto' && pool.selected) chosen = pool;
        });
        if (!chosen && pools.length) chosen = pools[0];
        return chosen ? (chosen.total_bytes || 0) : 0;
      }
      function depthLabel(h) {
        return fmtDepthDuration(h);
      }
      function capLabel(pct, isMax) {
        var total = poolTotal();
        var perDay = total ? total * pct / 100 : 0;
        var cap = perDay * state.depth / 24;
        if (isMax && total) cap = Math.max(cap, 50 * 1024 * 1024);
        return pct + '%/day' + (total
          ? ' (about ' + fmtBytes(perDay) + '/day, ' +
            fmtBytes(cap) + ' total for ' +
            fmtDepthDuration(state.depth) + ')'
          : '');
      }
      function retainedMatchesWizard(r) {
        if (!r || !r.enabled || !r.available) return false;
        function near(a, b) { return Math.abs((+a || 0) - b) < 1e-9; }
        return (+r.depth_hours || 0) === state.depth &&
          near(r.min_percent_per_day != null
            ? r.min_percent_per_day : r.min_percent,
            RETAINED_PCTS[state.minIdx]) &&
          near(r.max_percent_per_day != null
            ? r.max_percent_per_day : r.max_percent,
            RETAINED_PCTS[state.maxIdx]) &&
          near(r.pressure_percent,
            RETAINED_PRESSURE_PCTS[state.pressureIdx]) &&
          !!r.filenames === state.filenames &&
          (r.capture_filenames == null ||
           !!r.capture_filenames === state.capture) &&
          !r.aggregate_error &&
          (r.selected_pool || 'auto') === state.pool;
      }
      function setApplyError(message, retry) {
        if (applyClosed) return;
        applyState = 'error';
        applyError = message;
        applyRetry = retry || 'restart';
        renderStep();
      }
      function pollRetained(deadline) {
        if (applyClosed) return;
        fetch(STATE_URL, { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (snap) {
            if (applyClosed) return;
            var r = snap && snap.retained;
            if (retainedMatchesWizard(r)) {
              successRetained = r;
              retainedSnap = r;
              paintRetained();
              applyState = 'success';
              applyError = '';
              renderStep();
              return;
            }
            if (Date.now() >= deadline) {
              setApplyError('The daemon restarted, but extended ' +
                'history did not report enabled and available ' +
                'with these settings within 30 seconds. Check ' +
                'the selected pool, then retry the restart.',
                'restart');
              return;
            }
            applyTimer = setTimeout(function () {
              pollRetained(deadline);
            }, 1000);
          })
          .catch(function () {
            if (applyClosed) return;
            if (Date.now() >= deadline) {
              setApplyError('The daemon did not produce a state ' +
                'snapshot within 30 seconds after restart. ' +
                'Retry the restart, or close and check Daemon ' +
                'status in Settings.', 'restart');
              return;
            }
            applyTimer = setTimeout(function () {
              pollRetained(deadline);
            }, 1000);
          });
      }
      function restartDaemonForWizard() {
        if (applyClosed) return;
        applyState = 'restarting';
        applyError = '';
        renderStep();
        saveConfig(root, { action: 'restart_daemon' },
          function (ok, err) {
            if (applyClosed) return;
            if (!ok) {
              setApplyError('Settings were saved, but restarting ' +
                'the daemon failed: ' + err + '. Retry the ' +
                'restart to finish setup.', 'restart');
              return;
            }
            applyState = 'polling';
            renderStep();
            pollRetained(Date.now() + 30000);
          });
      }
      function applyWizard() {
        var needsAggregate = originalFilenames &&
          !state.filenames && retainedDataExists() &&
          (!retainedSnap || retainedStoredFullExists());
        if (needsAggregate && applyState !== 'aggregated') {
          step = 6;
          step3b = false;
          applyState = 'aggregating';
          applyError = '';
          successRetained = null;
          renderStep();
          aggregateExistingHistory(function (ok, err, stopped) {
            if (applyClosed) return;
            if (ok || stopped) {
              /* Stopped daemon: saving + restart aggregates
                 on startup before the first tick. */
              applyState = 'aggregated';
              applyWizard();
              return;
            }
            setApplyError('Aggregating existing history ' +
              'failed; originals are unchanged and the ' +
              'switch was not finalized: ' + err +
              '. Download/export the existing history or ' +
              'purge it, then retry applying.', 'apply');
          });
          return;
        }
        retainedCfg.retained_pool = state.pool;
        retainedCfg.retained_depth_hours = String(state.depth);
        retainedCfg.capture_filenames =
          state.capture ? 'yes' : 'no';
        retainedCfg.retained_filenames =
          state.capture && state.filenames ? 'yes' : 'no';
        if (!state.capture) clearFrozen();
        retainedCfg.retained_min_pct =
          String(RETAINED_PCTS[state.minIdx]);
        retainedCfg.retained_max_pct =
          String(RETAINED_PCTS[state.maxIdx]);
        retainedCfg.retained_pressure_pct =
          String(RETAINED_PRESSURE_PCTS[state.pressureIdx]);
        retainedCfg.retained_enabled = 'yes';
        retainedToggle.checked = true;
        captureFilesBox.checked = state.capture;
        retainedFiles.checked = state.capture && state.filenames;
        paintRetainedPoolOptions();
        retainedPoolSel.value = state.pool;
        paintRetained();
        step = 6;
        applyState = 'saving';
        applyError = '';
        successRetained = null;
        renderStep();
        saveRetained(function (ok, err) {
          if (applyClosed) return;
          if (!ok) {
            setApplyError('Saving extended-history settings ' +
              'failed: ' + err + '. Nothing was restarted. ' +
              'Retry applying to finish setup.', 'apply');
            return;
          }
          restartDaemonForWizard();
        }, true);
      }
      function radio(name, value, label, checked, onChange) {
        var lab = el('label', 'iol-retained-wizard-choice');
        var input = document.createElement('input');
        input.type = 'radio'; input.name = name; input.value = value;
        input.checked = !!checked;
        input.addEventListener('change', function () {
          if (input.checked) onChange(value);
        });
        lab.appendChild(input);
        lab.appendChild(document.createTextNode(' ' + label));
        return lab;
      }
      function slider(label, max, value, onInput) {
        var wrap = el('label', 'iol-retained-wizard-slider');
        wrap.appendChild(el('span', '', label));
        var input = document.createElement('input');
        input.type = 'range'; input.min = '0';
        input.max = String(max); input.step = '1';
        input.value = String(value);
        input.setAttribute('aria-label', label);
        var val = el('span', 'iol-retained-wizard-value');
        input.addEventListener('input', function () {
          onInput(+input.value, val);
        });
        wrap.appendChild(input);
        wrap.appendChild(val);
        onInput(value, val);
        return { wrap:wrap, input:input, val:val };
      }
      function renderStep() {
        progress.textContent = step3b
          ? 'Step 3.b of 7'
          : 'Step ' + (step + 1) + ' of 7';
        body.textContent = '';
        var applyBusy = step === 6 &&
          (applyState === 'aggregating' ||
           applyState === 'saving' || applyState === 'restarting' ||
           applyState === 'polling');
        backBtn.style.display = step === 6 &&
          applyState === 'success' ? 'none' : '';
        backBtn.disabled = step3b ? false
          : step === 0 ||
            (step === 6 && applyState !== 'error');
        cancelBtn.textContent = step === 6 ? 'CLOSE' : 'CANCEL';
        nextBtn.style.display = step === 6 &&
          applyState !== 'error' ? 'none' : '';
        nextBtn.disabled = applyBusy;
        nextBtn.textContent = step3b
          ? (existingHistoryDownloaded ||
             !(originalFilenames && retainedDataExists())
             ? 'CONTINUE' : 'CONTINUE WITHOUT DOWNLOAD')
          : step === 5 ? 'APPLY AND ENABLE'
          : step === 6
            ? (applyRetry === 'apply' ? 'RETRY APPLY'
               : 'RETRY RESTART')
            : 'NEXT';
        var q, p;
        if (step3b) {
          var canDownload = originalFilenames &&
            retainedDataExists() &&
            (!retainedSnap || retainedStoredFullExists());
          q = el('h4', '', 'Reduce filename detail?');
          p = el('p', '', canDownload
            ? aggregateSwitchBody(originalCapture && !state.capture)
            : 'Capture filenames will turn off. Live history ' +
              'will show [REDACTED], any frozen Pause snapshot ' +
              'will be cleared, and applying the wizard restarts ' +
              'the daemon to scrub RAM history. Existing ' +
              'extended history is already aggregate, so there ' +
              'is no full-detail history to download.');
          body.appendChild(q); body.appendChild(p);
          if (canDownload) {
            var downloadBtn = el('button', 'iol-pager-btn',
              'DOWNLOAD EXISTING HISTORY');
            downloadBtn.type = 'button';
            downloadBtn.addEventListener('click', function () {
              downloadExistingHistory(function () {
                existingHistoryDownloaded = true;
                if (step3b) renderStep();
              });
            });
            body.appendChild(downloadBtn);
          }
          if (existingHistoryDownloaded) {
            var downloadStatus = el('p',
              'iol-retained-wizard-example-note',
              'Existing history downloaded.');
            downloadStatus.setAttribute('role', 'status');
            body.appendChild(downloadStatus);
          }
          if (canDownload) {
            body.appendChild(el('p',
              'iol-retained-wizard-example-note',
              'The download opens the usual export dialog: ' +
              'raw segment files plus a manifest as .zip or ' +
              '.tar.gz, optionally password-protected (ZIP ' +
              'AES-256). Aggregation runs when you apply the ' +
              'wizard; if it fails, originals stay unchanged ' +
              'and the switch does not finalize.'));
          }
        } else if (step === 0) {
          q = el('h4', '', 'Which pool should hold historical data?');
          p = el('p', '', 'Extended history lives in a hidden ' +
            '.io-lens directory on a cache pool, never inside a ' +
            'user share, so Mover does not carry it to array disks. ' +
            'Auto prefers the pool named cache.');
          body.appendChild(q); body.appendChild(p);
          body.appendChild(radio('iol-wiz-pool', 'auto',
            'Auto (prefer cache)', state.pool === 'auto',
            function (v) { state.pool = v; }));
          pools.forEach(function (pool) {
            body.appendChild(radio('iol-wiz-pool', pool.logical,
              pool.logical + ' · ' + fmtBytes(pool.free_bytes || 0) +
                ' free of ' + fmtBytes(pool.total_bytes || 0),
              state.pool === pool.logical,
              function (v) { state.pool = v; }));
          });
          if (!pools.length) body.appendChild(el('p',
            'iol-retained-warning-callout',
            'No cache pool is available. Add or start a cache ' +
            'pool, then select a new pool to ' + captureVerb() +
            ' capturing ' +
            'historical data.'));
          if (state.pool !== 'auto' && !pools.some(function (pool) {
                return pool.logical === state.pool; })) {
            body.appendChild(el('p', 'iol-retained-warning-callout',
              'Selected pool “' + state.pool + '” is unavailable. ' +
              'Select a new pool to ' + captureVerb() +
              ' capturing historical data.'));
          }
        } else if (step === 1) {
          q = el('h4', '', 'How far back should history go?');
          p = el('p', '', 'Depth is how long extended-history samples are ' +
            'kept, subject to the size caps and Pressure Point. ' +
            'Longer depth scales the total size cap per day.');
          body.appendChild(q); body.appendChild(p);
          RETAINED_DEPTHS.forEach(function (h) {
            body.appendChild(radio('iol-wiz-depth', String(h),
              depthLabel(h), state.depth === h,
              function (v) { state.depth = parseInt(v, 10); }));
          });
        } else if (step === 2) {
          q = el('h4', '', 'Filename detail');
          p = el('p', '', 'Choose where file paths/names may ' +
            'appear. Share, client, user, source, and PID ' +
            'identity remain in every choice. Capture filenames ' +
            'governs the live view and 60-minute RAM history; ' +
            'Retain filenames governs extended history on the ' +
            'pool and requires live capture, because filenames ' +
            'discarded live cannot be retained later. ' +
            'Aggregates everywhere shows [REDACTED] for files ' +
            'live and stores filename-redacted aggregates.');
          body.appendChild(q); body.appendChild(p);
          var exampleCards = {};
          var filenameRadios = {};
          function policyKey() {
            return !state.capture ? 'aggregate'
              : state.filenames ? 'full' : 'live';
          }
          function paintExampleSelection() {
            ['full', 'live', 'aggregate'].forEach(function (key) {
              var selected = policyKey() === key;
              exampleCards[key].classList.toggle(
                'iol-retained-wizard-example-selected', selected);
              exampleCards[key].setAttribute('aria-pressed',
                selected ? 'true' : 'false');
              filenameRadios[key].checked = selected;
            });
          }
          function selectPolicy(key) {
            state.capture = key !== 'aggregate';
            state.filenames = key === 'full';
            paintExampleSelection();
          }
          [['full', 'Full detail everywhere'],
           ['live', 'Full detail live, aggregates in extended history'],
           ['aggregate', 'Aggregates everywhere']]
            .forEach(function (pair) {
              var choice = radio('iol-wiz-files', pair[0],
                pair[1], policyKey() === pair[0], function () {
                  selectPolicy(pair[0]);
                });
              filenameRadios[pair[0]] =
                choice.querySelector('input');
              body.appendChild(choice);
            });
          body.appendChild(el('p',
            'iol-retained-wizard-example-note',
            'Synthetic examples — the same 2-second window ' +
            'under each choice. Other record fields are ' +
            'omitted.'));
          var examples = el('div',
            'iol-retained-wizard-examples ' +
            'iol-retained-wizard-examples-3');
          function exampleCard(key, title, retain, record) {
            var card = el('section',
              'iol-retained-wizard-example');
            card.setAttribute('role', 'button');
            card.setAttribute('tabindex', '0');
            card.setAttribute('aria-label',
              'Select ' + title.toLowerCase());
            card.title = 'Select ' + title.toLowerCase();
            card.appendChild(el('h5', '', title));
            var pre = el('pre', '');
            pre.textContent = JSON.stringify(record, null, 2);
            card.appendChild(pre);
            card.addEventListener('click', function () {
              var selection = window.getSelection &&
                window.getSelection();
              if (selection && !selection.isCollapsed &&
                  selection.toString()) return;
              selectPolicy(key);
            });
            card.addEventListener('keydown', function (ev) {
              if (ev.key !== 'Enter' && ev.key !== ' ' &&
                  ev.key !== 'Spacebar') return;
              ev.preventDefault();
              selectPolicy(key);
            });
            exampleCards[key] = card;
            return card;
          }
          examples.appendChild(exampleCard('full',
            'Full detail everywhere', true, {
              time: '2026-01-15T20:30:00-08:00',
              window_sec: 2,
              reads: [{
                rel: 'media/Movies/Example Movie (2026).mkv',
                share: 'media',
                disks: ['disk2'],
                sources: ['SMB 192.0.2.25 (alex)'],
                reads: 184,
                writes: 0
              }],
              smb_open: [{
                share: 'media',
                rel: 'Movies/Example Movie (2026).mkv',
                client: '192.0.2.25',
                user: 'alex',
                access: 'R'
              }]
            }));
          examples.appendChild(exampleCard('live',
            'Full live, aggregate extended', false, {
              live_reads: [{
                rel: 'media/Movies/Example Movie (2026).mkv',
                disks: ['disk2'],
                sources: ['SMB 192.0.2.25 (alex)'],
                reads: 184
              }],
              extended_file_agg: [{
                disk: 'disk2', dir: 'read', share: 'media',
                source: 'SMB 192.0.2.25 (alex)',
                files: 1, events: 184
              }],
              extended_smb_agg: [{
                client: '192.0.2.25', user: 'alex',
                share: 'media', pid: 4242,
                access: 'R', count: 1
              }]
            }));
          examples.appendChild(exampleCard('aggregate',
            'Aggregates everywhere', false, {
              live_reads: [{
                rel: '[REDACTED]', share: 'media',
                disks: ['disk2'],
                sources: ['SMB 192.0.2.25 (alex)'],
                reads: 184, aggregate: true, files: 1
              }],
              live_smb_open: [{
                client: '192.0.2.25', user: 'alex',
                share: 'media', rel: '[REDACTED]',
                access: 'R', count: 1, pid: 4242
              }],
              time: '2026-01-15T20:30:00-08:00',
              window_sec: 2,
              file_agg: [{
                disk: 'disk2', dir: 'read', share: 'media',
                source: 'SMB 192.0.2.25 (alex)',
                files: 1, events: 184
              }],
              processes: [{
                comm: 'smbd', pid: 4242,
                block_read_mbs: 42.5
              }],
              smb_agg: [{
                client: '192.0.2.25', user: 'alex',
                share: 'media', pid: 4242,
                access: 'R', count: 1
              }]
            }));
          body.appendChild(examples);
          paintExampleSelection();
          if (!originalFilenames && retainedDataExists()) {
            body.appendChild(el('p',
              'iol-retained-warning-callout',
              'Existing aggregate history cannot recover ' +
              'filenames. Increasing detail gives full ' +
              'detail only for new records; older rows stay ' +
              'labelled aggregate in the explorer, search, ' +
              'sort, and export.'));
          }
        } else if (step === 3) {
          q = el('h4', '', 'How much pool space may history use?');
          p = el('p', '', 'Guaranteed minimum is defended under ' +
            'cache pressure. Opportunistic maximum is how far ' +
            'history may grow when space is plentiful. Both are ' +
            'percent of pool per day of depth; the gap between ' +
            'them is the yieldable buffer.');
          body.appendChild(q); body.appendChild(p);
          var minS, maxS;
          minS = slider('Guaranteed minimum',
            RETAINED_PCTS.length - 1, state.minIdx,
            function (i, val) {
              state.minIdx = i;
              if (state.minIdx > state.maxIdx) {
                state.maxIdx = state.minIdx;
                if (maxS) maxS.input.value = String(state.maxIdx);
              }
              val.textContent = capLabel(RETAINED_PCTS[i], false);
              if (maxS) maxS.val.textContent =
                capLabel(RETAINED_PCTS[state.maxIdx], true);
            });
          maxS = slider('Opportunistic maximum',
            RETAINED_PCTS.length - 1, state.maxIdx,
            function (i, val) {
              state.maxIdx = i;
              if (state.maxIdx < state.minIdx) {
                state.minIdx = state.maxIdx;
                minS.input.value = String(state.minIdx);
                minS.val.textContent =
                  capLabel(RETAINED_PCTS[state.minIdx], false);
              }
              val.textContent = capLabel(RETAINED_PCTS[i], true);
            });
          body.appendChild(minS.wrap);
          body.appendChild(maxS.wrap);
        } else if (step === 4) {
          q = el('h4', '', 'Pressure Point');
          p = el('p', '', RETAINED_PRESSURE_HELP);
          body.appendChild(q); body.appendChild(p);
          var pressureS = slider('Pressure Point',
            RETAINED_PRESSURE_PCTS.length - 1, state.pressureIdx,
            function (i, val) {
              state.pressureIdx = i;
              var pct = RETAINED_PRESSURE_PCTS[i];
              val.textContent = pct === 0
                ? '0% (pressure yielding off)'
                : pct + '% of pool' + (poolTotal()
                    ? ' (about ' +
                      fmtBytes(poolTotal() * pct / 100) + ' free)'
                    : '');
            });
          body.appendChild(pressureS.wrap);
        } else if (step === 5) {
          q = el('h4', '', 'Summary');
          body.appendChild(q);
          var total = poolTotal();
          var maxCap = total
            ? Math.max(total * RETAINED_PCTS[state.maxIdx] / 100 *
                state.depth / 24, 50 * 1024 * 1024)
            : 0;
          var est = retainedSnap && retainedSnap.estimate;
          var estText;
          if (est && est.avg_bytes_per_day > 0 && maxCap &&
              (est.observed_days || 0) >= 1) {
            estText = ' At recent activity (about ' +
              fmtBytes(est.avg_bytes_per_day) + '/day over last ' +
              fmtObservedDuration(est.observed_days) +
              ' observed), the maximum cap represents roughly ' +
              fmtNumMax2(maxCap / est.avg_bytes_per_day) + ' days.';
          } else if (est && (est.observed_days || 0) > 0) {
            estText = ' Estimate available once more usage has ' +
              'been observed (' +
              fmtObservedDuration(est.observed_days) +
              ' observed so far; a full 24 hours is needed).';
          } else {
            estText = ' Estimate available once more usage has ' +
              'been observed.';
          }
          var summary = el('dl', 'iol-retained-wizard-summary');
          [
            ['Pool', state.pool],
            ['Depth', depthLabel(state.depth)],
            ['Filename detail',
              policyLabel(state.capture, state.filenames) +
              (!originalFilenames && state.filenames &&
               retainedDataExists()
                ? '; full detail for new records, existing ' +
                  'aggregates stay aggregate'
                : '') +
              (reducingDetail() && retainedDataExists()
                ? '; existing full history aggregated in place'
                : '') +
              (originalCapture && !state.capture
                ? '; RAM and Pause detail scrubbed'
                : '')],
            ['Guaranteed minimum',
              capLabel(RETAINED_PCTS[state.minIdx], false)],
            ['Opportunistic maximum',
              capLabel(RETAINED_PCTS[state.maxIdx], true)],
            ['Pressure Point',
              RETAINED_PRESSURE_PCTS[state.pressureIdx] + '%'],
            ['Estimate', estText.replace(/^\s+/, '')],
            ['Apply / restart', 'Applying saves these settings, ' +
              'enables extended history, restarts the daemon, ' +
              'and verifies extended history is running.']
          ].forEach(function (row) {
            var item = el('div', 'iol-retained-wizard-summary-row');
            item.appendChild(el('dt',
              'iol-retained-wizard-summary-label', row[0]));
            item.appendChild(el('dd',
              'iol-retained-wizard-summary-value', row[1]));
            summary.appendChild(item);
          });
          body.appendChild(summary);
        } else {
          var statusText;
          if (applyState === 'success') {
            q = el('h4', '', 'Extended history is set up');
            statusText = 'The daemon restarted and extended ' +
              'history is enabled and available.';
          } else if (applyState === 'error') {
            q = el('h4', '', 'Setup needs attention');
            statusText = applyError;
          } else if (applyState === 'aggregating') {
            q = el('h4', '', 'Aggregating existing history');
            statusText = 'Rewriting existing segments to ' +
              'aggregates only. Originals stay untouched ' +
              'until every transformed segment is ready…';
          } else if (applyState === 'saving') {
            q = el('h4', '', 'Applying settings');
            statusText = 'Saving extended-history settings…';
          } else if (applyState === 'restarting') {
            q = el('h4', '', 'Restarting daemon');
            statusText = 'Settings saved. Restarting the ' +
              'I/O Lens daemon to apply them…';
          } else {
            q = el('h4', '', 'Verifying extended history');
            statusText = 'Daemon restarted. Waiting for extended ' +
              'history to report enabled and available…';
          }
          body.appendChild(q);
          var status = el('p',
            applyState === 'error'
              ? 'iol-retained-warning-callout'
              : applyState === 'success'
                ? 'iol-retained-wizard-success'
                : 'iol-retained-wizard-status', statusText);
          status.setAttribute('role',
            applyState === 'error' ? 'alert' : 'status');
          status.setAttribute('aria-live', 'polite');
          body.appendChild(status);
          if (applyState === 'success' && successRetained) {
            var done = el('dl', 'iol-retained-wizard-summary');
            [
              ['Pool', successRetained.pool || state.pool],
              ['Depth', depthLabel(state.depth)],
              ['Filename detail',
                policyLabel(state.capture, state.filenames)],
              ['Guaranteed minimum',
                capLabel(RETAINED_PCTS[state.minIdx], false) +
                (successRetained.min_cap_bytes
                  ? ' · cap ' +
                    fmtBytes(successRetained.min_cap_bytes)
                  : '')],
              ['Opportunistic maximum',
                capLabel(RETAINED_PCTS[state.maxIdx], true) +
                (successRetained.max_cap_bytes
                  ? ' · cap ' +
                    fmtBytes(successRetained.max_cap_bytes)
                  : '')],
              ['Pressure Point',
                RETAINED_PRESSURE_PCTS[state.pressureIdx] + '%']
            ].forEach(function (row) {
              var item = el('div',
                'iol-retained-wizard-summary-row');
              item.appendChild(el('dt',
                'iol-retained-wizard-summary-label', row[0]));
              item.appendChild(el('dd',
                'iol-retained-wizard-summary-value', row[1]));
              done.appendChild(item);
            });
            body.appendChild(done);
          }
        }
        var first = body.querySelector(
          'input:not([disabled]), button:not([disabled])');
        if (first) first.focus();
        else if (step === 6 && applyState !== 'error')
          cancelBtn.focus();
        else nextBtn.focus();
      }
      function close() {
        applyClosed = true;
        if (applyTimer) clearTimeout(applyTimer);
        document.removeEventListener('keydown', onKey, true);
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        if (opener && opener.focus) opener.focus();
      }
      function focusables() {
        return Array.prototype.slice.call(box.querySelectorAll(
          'input:not([disabled]), button:not([disabled]), ' +
          'select:not([disabled])'))
          .filter(function (n) { return n.offsetParent !== null; });
      }
      function onKey(ev) {
        /* Export dialog stacked above owns the keyboard. */
        if (root.querySelector('.iol-export-dialog')) return;
        if (ev.key === 'Escape') { ev.preventDefault(); close(); }
        if (ev.key === 'Tab') {
          var items = focusables();
          if (!items.length) return;
          var first = items[0], last = items[items.length - 1];
          if (ev.shiftKey && document.activeElement === first) {
            ev.preventDefault(); last.focus();
          } else if (!ev.shiftKey &&
              document.activeElement === last) {
            ev.preventDefault(); first.focus();
          }
        }
      }
      cancelBtn.addEventListener('click', close);
      backBtn.addEventListener('click', function () {
        if (step3b) { step3b = false; step = 2; renderStep(); return; }
        if (step === 6 && applyState === 'error') {
          applyState = 'idle';
          applyError = '';
        }
        if (step > 0) { step--; renderStep(); }
      });
      nextBtn.addEventListener('click', function () {
        if (step3b) {
          step3b = false; step = 3; renderStep(); return;
        }
        if (step === 2 && needsStep3b()) {
          step3b = true; renderStep(); return;
        }
        if (step < 5) { step++; renderStep(); return; }
        if (step === 5) { applyWizard(); return; }
        if (step === 6 && applyState === 'error') {
          if (applyRetry === 'apply') applyWizard();
          else restartDaemonForWizard();
        }
      });
      overlay.addEventListener('click', function (ev) {
        if (ev.target === overlay) close();
      });
      document.addEventListener('keydown', onKey, true);
      root.appendChild(overlay);
      renderStep();
    };
    paintRetained();
    /* Accumulated data (2026.12.22u): what the daemon retains,
       where it lives, and a purge that clears it without a
       restart. Paths are exact and click-to-copy. Verified
       against rc.io.lens + config.php: state/log/pidfile are
       RAM; config and the tiny aggregate estimate are the
       persistent files on flash. */
    var dataControl = settingRow('Accumulated data',
      'History and metadata live in daemon RAM plus the RAM ' +
      'state.json rewritten each collection interval. On ' +
      'flash: the config file and a tiny aggregate estimate ' +
      '(hourly would-be extended-history bytes, no filenames) ' +
      'used for the size estimate. Purge accumulated data ' +
      'clears RAM history/metadata/fid cache, Extended ' +
      'history segments, and the flash estimate; settings ' +
      'remain. Click a file to view it in the file viewer; ' +
      '⧉ copies its path.');
    var dataBox = el('div', 'iol-data');
    /* Purge control at the top of the section (2026.12.23m),
       above the per-file sections, with a rule separating it
       from State below. Confirm/CSRF behavior unchanged. */
    dataBox.appendChild(el('div', 'iol-data-note',
      'Purge accumulated data clears RAM history/metadata/fid ' +
      'cache, Extended history segments, and the flash ' +
      'estimate. Settings remain.'));
    purgeBtn = el('button', 'iol-purge-btn', 'Purge accumulated data');
    purgeBtn.type = 'button';
    purgeBtn.title = 'Clear RAM history/metadata/fid cache, ' +
      'Extended history segments, and the flash estimate ' +
      '(SIGUSR1 via config.php). No restart; collection ' +
      'continues; settings/config are untouched.';
    dataBox.appendChild(purgeBtn);
    dataBox.appendChild(el('hr', 'iol-data-rule'));
    /* Per-file sections (2026.12.22w): each file carries its
       own size and the stats relevant to it, instead of one
       cluttered summary line above a bare path list. */
    var DATA_FILES = [
      ['state', 'State',
       '/var/local/emhttp/plugins/io.lens/state.json',
       'RAM snapshot, rewritten each collection interval; ' +
       'history and metadata live inside it.'],
      ['config', 'Config',
       '/boot/config/plugins/io.lens/io.lens.cfg',
       'Flash — persistent settings only; no activity ' +
       'history.'],
      ['estimate', 'Estimate',
       '/boot/config/plugins/io.lens/estimate.json',
       'Flash — second persistent file. Tiny aggregate ' +
       'hourly would-be extended-history bytes for the size ' +
       'estimate; no filenames. Saved at most hourly and ' +
       'on clean daemon stop; purge deletes it.'],
      ['log', 'Log', '/var/log/io-lensd.log',
       'RAM daemon log.'],
      ['pidfile', 'Pidfile', '/var/run/io-lensd.pid',
       'RAM; holds the running daemon pid.'],
      ['retained', 'Extended history', '.io-lens/history',
       'Cache-pool extended history segment manifest.']
    ];
    dataSections = {};
    var retainedManifestSec = null;
    DATA_FILES.forEach(function (spec) {
      var sec = el('div', 'iol-data-file');
      sec.setAttribute('data-iol-file', spec[0]);
      sec.title = 'View ' + spec[1] + ' in the file viewer';
      var head = el('div', 'iol-data-file-head');
      head.appendChild(el('span', 'iol-data-file-name', spec[1]));
      var size = el('span', 'iol-data-file-size', '…');
      head.appendChild(size);
      sec.appendChild(head);
      var pathRow = el('div', 'iol-data-path-row');
      var b = el('button', 'iol-path-copy', spec[2]);
      b.type = 'button';
      b.title = 'View file: ' + spec[2];
      b.setAttribute('data-iol-path', spec[2]);
      b.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openFileViewer(spec[0], true);
      });
      pathRow.appendChild(b);
      var copyBtn = el('button', 'iol-copybtn', '⧉');
      copyBtn.type = 'button';
      copyBtn.title = 'Copy path: ' + spec[2];
      copyBtn.setAttribute('aria-label', 'Copy path ' + spec[2]);
      copyBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        copyText(root, spec[2]);
      });
      pathRow.appendChild(copyBtn);
      sec.appendChild(pathRow);
      var detail = el('div', 'iol-data-file-detail', spec[3]);
      sec.appendChild(detail);
      sec.addEventListener('click', function () {
        openFileViewer(spec[0], true);
      });
      dataBox.appendChild(sec);
      dataSections[spec[0]] = { size: size, detail: detail,
        note: spec[3] };
      if (spec[0] === 'retained') retainedManifestSec = sec;
    });
    /* One Extended history block in Accumulated data: manifest
       path/copy and description first, then the usage meter,
       summary, and purge button. The manifest entry above is
       the same block, not a separate section. */
    var retainedDataSec = retainedManifestSec;
    retainedDataSec.classList.add('iol-retained-data');
    var retainedDataSize = dataSections.retained.size;
    retainedDataSize.textContent = 'off';
    var retainedMeter = el('div', 'iol-retained-meter');
    var retainedMeterFill = el('div', 'iol-retained-meter-fill');
    var retainedMeterMin = el('div', 'iol-retained-meter-min');
    retainedMeter.appendChild(retainedMeterFill);
    retainedMeter.appendChild(retainedMeterMin);
    retainedDataSec.appendChild(retainedMeter);
    var retainedDataDetail = el('div', 'iol-data-file-detail',
      'Extended history is off; 60 minutes in RAM only.');
    retainedDataSec.appendChild(retainedDataDetail);
    var retainedDataActions = el('div',
      'iol-retained-data-actions');
    retainedPurgeBtn = el('button', 'iol-purge-btn',
      'PURGE EXTENDED HISTORY');
    retainedPurgeBtn.type = 'button';
    retainedPurgeBtn.title = 'Purge Extended history: delete ' +
      'only Extended history segments and buffered records ' +
      '(SIGUSR2 via config.php). RAM history, live metadata, ' +
      'fid cache, the flash estimate, and settings remain.';
    retainedPurgeBtn.setAttribute('aria-label',
      'Purge Extended history');
    retainedPurgeBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var r = retainedSnap || {};
      if (!window.confirm('Purge Extended history?\n\n' +
          'This deletes only Extended history: ' +
          fmtBytes(r.bytes || 0) + ' across ' + (r.segments || 0) +
          ' segments and any buffered records. RAM history, ' +
          'live metadata, fid cache, the flash estimate, and ' +
          'settings remain.')) return;
      saveConfig(root, { action:'purge_extended_history' },
        function (ok, err) {
        if (ok) {
          reloadAfterSuccessfulPurge('Extended history purged');
          return;
        }
        toast(root, 'Purge failed: ' + err, 4000);
      });
    });
    retainedDataActions.appendChild(retainedPurgeBtn);
    retainedAggregateBtn = el('button', 'iol-purge-btn',
      'AGGREGATE EXTENDED HISTORY');
    retainedAggregateBtn.type = 'button';
    retainedAggregateBtn.title = 'Aggregate stored Extended ' +
      'history in place after a download offer, even while ' +
      'Extended-history collection is off. File paths, ' +
      'filenames, and directories are removed; timestamps, ' +
      'disks, shares, sources, process/PID identity, ' +
      'metadata counts, and SMB client/user/share/PID/' +
      'access counts remain.';
    retainedAggregateBtn.setAttribute('aria-label',
      'Aggregate Extended history');
    retainedAggregateBtn.disabled = true;
    retainedAggregateBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (retainedAggregateBtn.disabled) return;
      confirmAggregateSwitch(function () {
        toast(root, 'Aggregating existing extended ' +
          'history in place…', 5000);
        aggregateExistingHistory(function (ok, err, stopped) {
          if (ok || stopped) {
            retainedFiles.checked = false;
            saveRetained(function (saved, saveErr) {
              toast(root, saved
                ? 'Stored history aggregated; Retain ' +
                  'filenames off'
                : 'History aggregated, but saving failed: ' +
                  saveErr, saved ? 4000 : 5000);
            }, true);
            return;
          }
          toast(root, 'Aggregation failed; originals ' +
            'unchanged: ' + err + '. Download/export or ' +
            'purge the history, then retry.', 7000);
        });
      }, null, false);
    });
    retainedDataActions.appendChild(retainedAggregateBtn);
    /* Sparse compaction of existing segments: dry-run first,
       apply only after confirm; daemon verifies each segment
       differentially, keeps a .pre-sparse.bak backup counted
       toward caps, and rebuilds indexes paced. */
    var migrateReportEl = el('div', 'iol-data-file-detail');
    migrateReportEl.setAttribute('role', 'status');
    function paintMigrateReport(report) {
      if (!report) {
        migrateReportEl.textContent =
          'Compaction: no dry-run report yet.';
        return;
      }
      migrateReportEl.textContent = 'Compaction ' +
        report.mode + ': ' + (report.records || 0) +
        ' records · ' + fmtBytes(report.before_bytes || 0) +
        ' → ' + fmtBytes(report.after_bytes || 0) + ' (' +
        (report.percent_saved || 0).toFixed(1) + '% saved)' +
        (report.backup_bytes
          ? ' · backups ' + fmtBytes(report.backup_bytes)
          : '') +
        (report.error ? ' · error: ' + report.error : '') +
        ' · ' + (report.finished_at || '');
    }
    function pollMigrateReport(tries) {
      postConfig({ action: 'migrate_sparse_report' })
        .then(function (out) {
          var report = out.res && out.res.report;
          paintMigrateReport(report);
          if (!report && tries > 0) {
            setTimeout(function () {
              pollMigrateReport(tries - 1);
            }, 2000);
          }
        })
        .catch(function () {});
    }
    function requestMigrate(mode) {
      var fields = { action: 'migrate_sparse', mode: mode };
      if (mode === 'apply') fields.confirm = 'migrate-sparse';
      postConfig(fields).then(function (out) {
        if (out.res && out.res.ok) {
          toast(root, 'Compaction ' + mode + ' requested…',
            4000);
          setTimeout(function () { pollMigrateReport(30); },
            3000);
        } else {
          toast(root, 'Compaction failed: ' +
            ((out.res && out.res.error) || out.status), 5000);
        }
      }).catch(function () {
        toast(root, 'Compaction failed: network error', 5000);
      });
    }
    var migrateDryBtn = el('button', 'iol-purge-btn',
      'COMPACT HISTORY (DRY RUN)');
    migrateDryBtn.type = 'button';
    migrateDryBtn.title = 'Dry-run sparse compaction of ' +
      'existing sealed segments: reports before/projected ' +
      'bytes and records, verifies semantics, writes nothing.';
    migrateDryBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      requestMigrate('dry-run');
    });
    retainedDataActions.appendChild(migrateDryBtn);
    var migrateApplyBtn = el('button', 'iol-purge-btn',
      'APPLY COMPACTION');
    migrateApplyBtn.type = 'button';
    migrateApplyBtn.title = 'Apply sparse compaction after ' +
      'a dry run. Each sealed segment is rewritten, verified, ' +
      'atomically replaced, backed up as .pre-sparse.bak ' +
      '(counted toward caps), and re-indexed paced.';
    migrateApplyBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (!window.confirm('Apply sparse compaction?\n\n' +
          'Run the dry run first and review its report. ' +
          'Sealed segments are rewritten sparse, verified ' +
          'against the originals, atomically replaced, and ' +
          'backed up (.pre-sparse.bak, counted toward caps) ' +
          'for rollback. The active segment is untouched.')) {
        return;
      }
      requestMigrate('apply');
    });
    retainedDataActions.appendChild(migrateApplyBtn);
    retainedDataSec.appendChild(retainedDataActions);
    retainedDataSec.appendChild(migrateReportEl);
    /* Idle, not page-build: the report is Settings
       bookkeeping, not worth competing with first paint. */
    whenIdle(function () { pollMigrateReport(0); });
    dataControl.parentNode.classList.add('iol-setting-data');
    dataControl.appendChild(dataBox);
    function paintDataFiles() {
      if (!dataSections) return;
      var f = dataFileStats || {};
      dataSections.config.size.textContent =
        f.config_bytes == null ? 'not created yet'
          : fmtBytes(f.config_bytes);
      if (dataSections.estimate) {
        dataSections.estimate.size.textContent =
          f.estimate_bytes == null ? 'not created yet'
            : fmtBytes(f.estimate_bytes);
      }
      dataSections.log.size.textContent =
        f.log_bytes == null ? 'not created yet'
          : fmtBytes(f.log_bytes);
      dataSections.pidfile.size.textContent =
        f.pid ? 'pid ' + f.pid : 'daemon not running';
    }
    function paintData(snap) {
      if (snap && snap.retained &&
          retainedExplorer.purgedAwaitingEmpty &&
          snap.retained.segments > 0) {
        /* Pre-purge snapshot poll: do not repaint old totals. */
        snap = JSON.parse(JSON.stringify(snap));
        snap.retained.bytes = 0;
        snap.retained.segments = 0;
        snap.retained.span_sec = 0;
        snap.retained.buffered_bytes = 0;
        snap.retained.buffered_records = 0;
        snap.retained.dropped_records = 0;
        snap.retained.dropped_bytes = 0;
      }
      if (snap && snap.retained) {
        retainedSnap = snap.retained;
        paintRetained();
        var r = retainedSnap;
        retainedDataSize.textContent = r.bytes > 0
          ? fmtBytes(r.bytes)
          : (r.enabled ? fmtBytes(0) : 'off');
        var max = r.max_cap_bytes || 1;
        retainedMeterFill.style.width =
          Math.min(100, 100 * (r.bytes || 0) / max) + '%';
        retainedMeterMin.style.left =
          Math.min(100, 100 * (r.min_cap_bytes || 0) / max) + '%';
        retainedDataDetail.textContent = !r.available
          ? 'Requires a cache pool.'
          : (r.path || '') + ' · actual ' + fmtBytes(r.bytes || 0) +
            ' · guaranteed ' + fmtBytes(r.min_cap_bytes || 0) +
            ' · maximum ' + fmtBytes(r.max_cap_bytes || 0) +
            ' · ' + (r.segments || 0) + ' segments' +
            (r.index_bytes ? ' · index ' +
              fmtBytes(r.index_bytes) + ' (' +
              (r.indexed_segments || 0) + ' indexed)' : '') +
            ' · span ' +
            ((r.span_sec || 0) / 3600).toFixed(1) + ' hours' +
            (r.buffered_bytes ? ' · buffered ' +
              fmtBytes(r.buffered_bytes) + ' in RAM' : '') +
            (r.last_flush ? ' · last flush ' +
              fmtTime(new Date(r.last_flush)) : '') +
            (r.last_sync ? ' · last fsync ' +
              fmtTime(new Date(r.last_sync)) : '') +
            (r.dropped_records ? ' · dropped ' + r.dropped_records +
              ' buffered records (' + fmtBytes(r.dropped_bytes || 0) +
              ')' : '') +
            (r.pressure ? ' · cache pressure' : '') +
            (r.paused ? ' · paused above floor' : '') +
            (r.bytes > 0
              ? ' · stored detail: ' +
                retainedStoredDetailText(r) +
                (!r.enabled
                  ? '; collection off, aggregate/purge ' +
                    'available here'
                  : '')
              : '') +
            (r.last_error ? ' · ' + r.last_error : '') +
            (snap.sampled_dropped ? ' · overflow ' +
              snap.sampled_dropped + ' refused events aggregated' : '');
        retainedPurgeBtn.disabled = updateInProgress ||
          daemonState === 'stopped' || !(r.bytes > 0);
        if (retainedAggregateBtn) {
          retainedAggregateBtn.disabled = updateInProgress ||
            daemonState === 'stopped' || !(r.bytes > 0) ||
            !retainedStoredFullExists();
        }
      }
      if (!dataSections) return;
      var sec = dataSections.state;
      var d = (snap && snap.data) || null;
      if (!d) {
        // Older daemon without data stats: derive what we can.
        var hist = arr(snap && snap.history);
        var span = hist.length > 1
          ? (new Date(hist[hist.length - 1].time) -
             new Date(hist[0].time)) / 1000 : 0;
        sec.size.textContent = 'size unknown';
        sec.detail.textContent = sec.note + ' History ' +
          hist.length + ' points · span ' + fmtSpan(span) +
          ' · metadata events ' +
          arr(snap && snap.metadata).length +
          ' (sizes need daemon 2026.12.22u+).';
        return;
      }
      sec.size.textContent = '~' + fmtBytes(d.state_bytes);
      sec.detail.textContent = sec.note + ' History ' +
        (d.history_points || 0) + ' points · span ' +
        fmtSpan(d.history_span_sec) + ' (~' +
        fmtBytes(d.history_bytes) + ') · metadata events ' +
        (d.metadata_count || 0) + ' · fid cache ' +
        (d.fid_cache_count || 0) + ' entries' +
        (snap && snap.ram_history
          ? ' · Snapshots RAM ring ' +
            fmtBytes(snap.ram_history.bytes || 0) + ' (' +
            (snap.ram_history.segments || 0) +
            ' segments' +
            (snap.ram_history.index_bytes ? ', index ' +
              fmtBytes(snap.ram_history.index_bytes) : '') +
            ', last hour, tmpfs)' : '') + '.';
    }
    var purging = false;
    purgeBtn.addEventListener('click', function () {
      if (purging || updateInProgress) return;
      if (!window.confirm(
          'Purge accumulated I/O Lens data?\n\n' +
          'Clears RAM history (graph), metadata events, and ' +
          'the fid path cache, plus Extended history segments ' +
          'and the flash estimate. No restart — collection ' +
          'continues and new history starts immediately. ' +
          'Settings/config are untouched.')) {
        return;
      }
      purging = true;
      purgeBtn.disabled = true;
      saveConfig(root, { action: 'purge_data' }, function (ok, err) {
        purging = false;
        if (!ok) {
          if (String(err).indexOf('update_in_progress') !== -1) {
            setUpdateInProgress(true);
            toast(root, 'Update in progress — purge refused', 4000);
          } else {
            paintDaemonState();
            toast(root, 'Purge failed: ' + err, 4000);
          }
          return;
        }
        reloadAfterSuccessfulPurge(
          'Purged — RAM, Extended history and estimate cleared');
      });
    });
    /* View refresh: directly after Daemon collection interval
       in the left Settings column (Jer). Shared localStorage
       rate governing all views; 0 = paused. */
    var refreshControl = settingRow('View refresh',
      'How often I/O Lens views refresh from the daemon ' +
      'snapshot: this page, the dashboard tile, and the Main ' +
      'tab summary. 0 = paused. View refresh only; the daemon ' +
      'keeps collecting at its own interval either way.');
    refreshControl.appendChild(refreshLabel);
    /* settingRow appended View refresh at the end of setForm;
       move its row up so it directly follows Daemon collection
       interval in the general/left column. */
    collectControl.parentNode.after(refreshControl.parentNode);
    /* Settings two columns (Jer): general settings and
       Accumulated data left; Extended history top-right with
       the file viewer below it, aligned with Accumulated data.
       Narrow screens stack in DOM order. Viewer reads our files
       via config.php action=get_file (enum -> fixed path, dual
       CSRF, 2 MiB cap, log tail). Contents render via
       textContent only — a hostile filename in state.json
       cannot inject markup. */
    var settingsLayout = el('div', 'iol-settings-layout');
    var viewer = el('div', 'iol-viewer');
    viewer.setAttribute('aria-label', 'I/O Lens file viewer');
    var viewerHead = el('div', 'iol-viewer-head');
    var viewerCloseBtn = el('button', 'iol-viewer-close', '‹');
    viewerCloseBtn.type = 'button';
    viewerCloseBtn.title = 'Close the file viewer (remembered; ' +
      'clicking an Accumulated-data file reopens it)';
    viewerCloseBtn.setAttribute('aria-label', 'Close file viewer');
    viewerHead.appendChild(viewerCloseBtn);
    viewerHead.appendChild(el('span', 'iol-viewer-title',
      'File viewer'));
    var viewerTabs = el('span', 'iol-viewer-tabs');
    viewerHead.appendChild(viewerTabs);
    viewer.appendChild(viewerHead);
    var viewerMeta = el('div', 'iol-viewer-meta', '…');
    viewer.appendChild(viewerMeta);
    var viewerBar = el('div', 'iol-viewer-bar');
    var viewerRefreshBtn = el('button', 'iol-viewer-btn', 'REFRESH');
    viewerRefreshBtn.type = 'button';
    viewerRefreshBtn.title = 'Re-read this file from disk';
    var viewerCopyBtn = el('button', 'iol-viewer-btn', 'COPY');
    viewerCopyBtn.type = 'button';
    viewerCopyBtn.title = 'Copy the displayed contents';
    var wrapLabel = el('label', 'iol-viewer-check');
    var wrapBox = document.createElement('input');
    wrapBox.type = 'checkbox'; wrapBox.disabled = true;
    wrapLabel.title = 'Wrap long lines. Remembered in plugin ' +
      'config across sessions, reboots and updates.';
    wrapLabel.appendChild(wrapBox);
    wrapLabel.appendChild(document.createTextNode(' Wrap'));
    var autoLabel = el('label', 'iol-viewer-check');
    autoLabel.title = 'Re-read every 5s while this tab is visible. ' +
      'Remembered in plugin config across sessions, reboots ' +
      'and updates.';
    var autoBox = document.createElement('input');
    autoBox.type = 'checkbox'; autoBox.disabled = true;
    autoLabel.appendChild(autoBox);
    autoLabel.appendChild(document.createTextNode(' Auto-refresh'));
    viewerBar.appendChild(viewerRefreshBtn);
    viewerBar.appendChild(viewerCopyBtn);
    viewerBar.appendChild(wrapLabel);
    viewerBar.appendChild(autoLabel);
    viewer.appendChild(viewerBar);
    var viewerTrunc = el('div', 'iol-viewer-trunc');
    viewerTrunc.style.display = 'none';
    viewer.appendChild(viewerTrunc);
    var viewerPre = el('pre', 'iol-viewer-pre', 'Loading…');
    viewerPre.setAttribute('data-iol-viewer-pre', '');
    viewer.appendChild(viewerPre);
    /* No reopen bar (2026.12.23n, Jer): the viewer exists only
       while a file is being viewed. It opens by clicking an
       Accumulated-data file/path and closes with the ‹ button;
       open/file are still persisted. */
    /* Larger Settings subsections collapse like section
       headers: whole-header native button, chevron,
       aria-expanded/controls, persisted in section_states
       under their own keys, default open. */
    function makeSettingsSubsection(control, id, title) {
      var row = control.parentNode;
      row.classList.add('iol-settings-subsection');
      var oldLabel = row.firstChild;
      var btn = el('button', 'iol-subsection-toggle');
      btn.type = 'button';
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-controls', id + '-body');
      btn.setAttribute('aria-label', 'Collapse ' + title);
      btn.appendChild(el('span', 'iol-subsection-title', title));
      if (id === 'iol-settings-extended') {
        retainedStateBadge = el('span',
          'iol-subsection-state-badge', 'OFF');
        retainedStateBadge.setAttribute('aria-hidden', 'true');
        btn.appendChild(retainedStateBadge);
      }
      var chevron = el('span', 'iol-section-chevron', '▾');
      chevron.setAttribute('aria-hidden', 'true');
      btn.appendChild(chevron);
      row.replaceChild(btn, oldLabel);
      control.id = id + '-body';
      control.classList.add('iol-subsection-body');
      sectionEls[id] = {
        btn: btn, chevron: chevron, prov: null, h: null,
        holder: control, title: title, popBtn: null,
        collapsible: true, subsection: true,
        stateText: id === 'iol-settings-extended' ? 'off' : ''
      };
      if (id === 'iol-settings-extended') {
        paintRetainedStateBadge();
      }
      btn.id = id;
      btn.addEventListener('click', function () {
        if (anchorScrollId === id) cancelAnchorScroll(true);
        sectionStates[id] =
          sectionStates[id] === 'closed' ? 'open' : 'closed';
        paintSection(id);
        saveSectionStates();
      });
      paintSection(id);
      return row;
    }
    var retainedRow = makeSettingsSubsection(retainedControl,
      'iol-settings-extended', 'Extended history');
    var dataRow = makeSettingsSubsection(dataControl,
      'iol-settings-data', 'Accumulated data');
    setForm.classList.add('iol-settings-general');
    /* DOM order is the narrow single-column order: general
       (including View refresh after Daemon collection
       interval), Extended history, Accumulated data, viewer.
       Wide grid areas place general/data left and Extended
       history/viewer right, with the viewer top on the
       Accumulated-data row. Collapsing either subsection
       only changes its own grid row height. */
    settingsLayout.appendChild(setForm);
    settingsLayout.appendChild(retainedRow);
    settingsLayout.appendChild(dataRow);
    settingsLayout.appendChild(viewer);
    settingsHolder.appendChild(settingsLayout);

    var viewerFile = 'state';
    var viewerOpen = true;
    var viewerPrefsLoaded = false;
    var viewerText = '';
    var viewerLoading = false;
    var viewerTabBtns = {};
    DATA_FILES.forEach(function (spec) {
      var tb = el('button', 'iol-viewer-tab', spec[1]);
      tb.type = 'button';
      tb.setAttribute('data-iol-viewer-tab', spec[0]);
      tb.setAttribute('aria-pressed', 'false');
      tb.setAttribute('aria-label', 'View ' + spec[1] + ' file');
      tb.addEventListener('click', function () {
        openFileViewer(spec[0], false);
      });
      viewerTabs.appendChild(tb);
      viewerTabBtns[spec[0]] = tb;
    });
    function paintViewerTabs() {
      Object.keys(viewerTabBtns).forEach(function (k) {
        viewerTabBtns[k].classList.toggle('iol-on', k === viewerFile);
        viewerTabBtns[k].setAttribute('aria-pressed',
          k === viewerFile ? 'true' : 'false');
      });
    }
    function loadViewerFile() {
      if (viewerLoading) return;
      viewerLoading = true;
      viewerRefreshBtn.disabled = true;
      var which = viewerFile;
      postConfig({ action: 'get_file', file: which })
        .then(function (out) {
          viewerLoading = false;
          viewerRefreshBtn.disabled = false;
          if (which !== viewerFile) { loadViewerFile(); return; }
          var res = out.res;
          if (!res || !res.ok) {
            viewerMeta.textContent = which + ' — failed to load';
            viewerText = '';
            viewerPre.textContent = 'Could not read file: ' +
              ((res && res.error) || ('HTTP ' + out.status)) +
              '. Reload the page if the session is stale.';
            viewerTrunc.style.display = 'none';
            return;
          }
          var spec = DATA_FILES.filter(function (s) {
            return s[0] === which;
          })[0];
          if (!res.exists) {
            viewerMeta.textContent = res.path + ' · not created yet';
            viewerText = '';
            viewerPre.textContent = '(file does not exist yet — ' +
              (which === 'config'
                ? 'created on first settings save'
                : 'created when the daemon runs') + ')';
            viewerTrunc.style.display = 'none';
            return;
          }
          var when = res.mtime
            ? new Date(res.mtime * 1000) : null;
          viewerMeta.textContent = res.path + ' · ' +
            fmtBytes(res.size) + (when
              ? ' · modified ' + fmtTime(when) : '');
          viewerMeta.title = spec ? spec[3] : '';
          var text = String(res.content || '');
          /* Pretty-print state.json when whole; truncated or
             unparseable content shows raw. */
          if (which === 'state' && !res.truncated) {
            try {
              text = JSON.stringify(JSON.parse(text), null, 2);
            } catch (e) { /* raw */ }
          }
          viewerText = text;
          viewerPre.textContent = text;
          if (res.truncated) {
            viewerTrunc.textContent = '⚠️ Truncated: showing ' +
              fmtBytes(res.shown_bytes) + ' of ' +
              fmtBytes(res.size) + (res.offset
                ? ' (tail, from byte ' + res.offset + ')'
                : ' (head)') + '.';
            viewerTrunc.style.display = '';
          } else {
            viewerTrunc.style.display = 'none';
          }
        })
        .catch(function () {
          viewerLoading = false;
          viewerRefreshBtn.disabled = false;
          viewerPre.textContent = 'Could not read file: network error.';
        });
    }
    function saveViewerFields(fields, revert) {
      saveConfig(root, fields, function (ok, err) {
        if (ok) { toast(root, 'Viewer preference saved'); return; }
        if (revert) revert();
        toast(root, 'Save failed: ' + err, 4000);
      });
    }
    function paintViewerOpen() {
      viewer.style.display = viewerOpen ? '' : 'none';
      settingsLayout.classList.toggle('iol-viewer-closed',
        !viewerOpen);
    }
    function setViewerOpen(open, save) {
      var prev = viewerOpen;
      viewerOpen = open;
      paintViewerOpen();
      if (open) loadViewerFile();
      if (save && viewerPrefsLoaded) {
        saveViewerFields(
          { viewer_open: open ? 'yes' : 'no' },
          function () { viewerOpen = prev; paintViewerOpen(); });
      }
    }
    viewerCloseBtn.addEventListener('click', function () {
      setViewerOpen(false, true);
    });
    function openFileViewer(which, scroll) {
      var prevFile = viewerFile;
      var wasOpen = viewerOpen;
      viewerFile = which;
      paintViewerTabs();
      if (!viewerOpen) {
        viewerOpen = true;
        paintViewerOpen();
      }
      loadViewerFile();
      if (viewerPrefsLoaded
          && (which !== prevFile || !wasOpen)) {
        var fields = { viewer_file: which };
        if (!wasOpen) fields.viewer_open = 'yes';
        saveViewerFields(fields, function () {
          viewerFile = prevFile;
          viewerOpen = wasOpen;
          paintViewerTabs();
          paintViewerOpen();
        });
      }
      if (scroll && viewer.scrollIntoView) {
        viewer.scrollIntoView({ behavior: 'smooth',
          block: 'nearest' });
      }
    }
    viewerRefreshBtn.addEventListener('click', loadViewerFile);
    viewerCopyBtn.addEventListener('click', function () {
      copyText(root, viewerText);
    });
    /* Wrap / Auto-refresh are server-side user preferences
       (config viewer_wrap / viewer_autorefresh, 2026.12.22z),
       initialized in loadConfig below; toggling saves
       immediately and reverts with a toast on failure. */
    function applyViewerPrefs() {
      viewerPre.classList.toggle('iol-wrap', wrapBox.checked);
    }
    function saveViewerPref(box, key) {
      box.disabled = true;
      var fields = {};
      fields[key] = box.checked ? 'yes' : 'no';
      saveConfig(root, fields, function (ok, err) {
        box.disabled = false;
        if (ok) { toast(root, 'Viewer preference saved'); return; }
        box.checked = !box.checked;
        applyViewerPrefs();
        toast(root, 'Save failed: ' + err, 4000);
      });
    }
    wrapBox.addEventListener('change', function () {
      applyViewerPrefs();
      saveViewerPref(wrapBox, 'viewer_wrap');
    });
    autoBox.addEventListener('change', function () {
      saveViewerPref(autoBox, 'viewer_autorefresh');
    });
    setInterval(function () {
      if (viewerOpen && autoBox.checked && !document.hidden) {
        loadViewerFile();
      }
    }, 5000);
    paintViewerTabs();
    /* Lazy initial viewer load: state.json can be ~1.4 MB
       and the viewer sits in Settings, often below the
       fold. Load once config prefs are known, the viewer
       is open, and it first scrolls into view (idle
       fallback without IntersectionObserver). Manual
       open/tab/refresh loads immediately as before. */
    var viewerVisible = typeof IntersectionObserver ===
      'undefined';
    var viewerInitialLoaded = false;
    function maybeInitialViewerLoad() {
      if (viewerInitialLoaded || !viewerPrefsLoaded ||
          !viewerOpen || !viewerVisible) return;
      viewerInitialLoaded = true;
      loadViewerFile();
    }
    if (typeof IntersectionObserver !== 'undefined') {
      new IntersectionObserver(function (entries) {
        if (entries.some(function (entry) {
              return entry.isIntersecting;
            })) {
          viewerVisible = true;
          maybeInitialViewerLoad();
        }
      }, { threshold: 0.01 }).observe(viewer);
    } else {
      whenIdle(maybeInitialViewerLoad);
    }

    updateNotice = el('div', 'iol-update-notice',
      '⏳ Update in progress — plugin install/remove is running; ' +
      'Start, Restart and Purge are disabled until it finishes.');
    updateNotice.style.display = 'none';
    setForm.appendChild(updateNotice);
    var restartNotice = el('div', 'iol-restart-notice');
    restartNotice.style.display = 'none';
    var restartText = el('span');
    var restartBtn = el('button', 'iol-restart-btn',
      'Restart daemon now');
    restartBtn.type = 'button';
    restartBtn.title = 'Restart the I/O Lens daemon so it picks up ' +
      'the configured collection interval. Collection pauses for ' +
      'a few seconds; nothing else is affected.';
    restartNotice.appendChild(restartText);
    restartNotice.appendChild(document.createTextNode(' '));
    restartNotice.appendChild(restartBtn);
    setForm.appendChild(restartNotice);
    var configuredInterval = null; // from config, once loaded
    var runningWindow = null;      // window_sec of latest snapshot
    var restarting = false;
    function nearestCollectStep(v) {
      var best = COLLECT_STEPS[0];
      COLLECT_STEPS.forEach(function (step) {
        if (Math.abs(step - v) < Math.abs(best - v)) best = step;
      });
      return best;
    }
    function updateRestartNotice() {
      if (restarting) {
        restartNotice.style.display = '';
        restartText.textContent = 'Restarting daemon… waiting for ' +
          'a snapshot at the new collection interval.';
        return;
      }
      if (configuredInterval === null || runningWindow === null ||
          nearestCollectStep(runningWindow) === configuredInterval) {
        restartNotice.style.display = 'none';
        return;
      }
      restartNotice.style.display = '';
      restartText.textContent = 'Daemon restart required to apply ' +
        configuredInterval + 's collection interval (currently ' +
        'running ' + Math.round(runningWindow) + 's).';
    }
    function syncCollectUI() {
      if (configuredInterval === null) return;
      collectSlider.value = String(
        COLLECT_STEPS.indexOf(configuredInterval));
      collectValue.textContent = configuredInterval + 's';
    }
    collectSlider.addEventListener('input', function () {
      collectValue.textContent =
        COLLECT_STEPS[+collectSlider.value] + 's';
    });
    collectSlider.addEventListener('change', function () {
      var sec = COLLECT_STEPS[+collectSlider.value];
      if (sec === configuredInterval) { syncCollectUI(); return; }
      collectSlider.disabled = true;
      saveConfig(root, { interval: String(sec) }, function (ok, err) {
        collectSlider.disabled = false;
        if (ok) {
          configuredInterval = sec;
          toast(root, 'Collection interval saved');
        } else {
          toast(root, 'Save failed: ' + err, 4000);
        }
        syncCollectUI();
        updateRestartNotice();
      });
    });
    restartBtn.addEventListener('click', function () {
      restartBtn.disabled = true;
      restarting = true;
      updateRestartNotice();
      saveConfig(root, { action: 'restart_daemon' },
        function (ok, err) {
          if (!ok) {
            restarting = false;
            restartBtn.disabled = false;
            updateRestartNotice();
            toast(root, 'Restart failed: ' + err, 4000);
            return;
          }
          toast(root, 'Daemon restarting…');
          /* Poll state directly (even if views are paused) until
             the snapshot window matches the configured interval. */
          var tries = 0;
          (function check() {
            fetch(STATE_URL, { cache: 'no-store' })
              .then(function (r) { return r.json(); })
              .then(function (snap) {
                if (snap && snap.window_sec) {
                  runningWindow = +snap.window_sec;
                }
              })
              .catch(function () { /* daemon mid-restart */ })
              .then(function () {
                if (runningWindow !== null &&
                    nearestCollectStep(runningWindow) ===
                      configuredInterval) {
                  restarting = false;
                  restartBtn.disabled = false;
                  updateRestartNotice();
                  toast(root, 'Daemon restarted');
                  return;
                }
                if (++tries < 20) { setTimeout(check, 1000); return; }
                restarting = false;
                restartBtn.disabled = false;
                updateRestartNotice();
                toast(root, 'Restart sent; new snapshot not seen yet',
                  4000);
              });
          })();
        });
    });
    // Settings section belongs near the top, right under the toolbar.
    // section() appended [h3, prov, holder] at the end; move all three
    // before the Disks heading (diskHolder's h3 is two siblings back).
    var disksH3 = diskHolder.previousSibling.previousSibling;
    [settingsHolder.previousSibling.previousSibling,
     settingsHolder.previousSibling, settingsHolder].forEach(function (n) {
      root.insertBefore(n, disksH3);
    });
    /* Overview above Settings: the widget is the first thing
       on the page, before configuration. */
    var settingsH3 = sectionEls['iol-settings'].h;
    [overviewHolder.previousSibling.previousSibling,
     overviewHolder.previousSibling, overviewHolder]
      .forEach(function (n) {
        root.insertBefore(n, settingsH3);
      });
    /* Snapshots immediately after Settings, above Disks. */
    [snapshotsHolder.previousSibling.previousSibling,
     snapshotsHolder.previousSibling, snapshotsHolder]
      .forEach(function (n) {
        root.insertBefore(n, disksH3);
      });
    /* Pause control just above Disks, near the data it freezes. */
    var pauseBar = el('div', 'iol-toolbar iol-pause-bar');
    pauseBar.appendChild(pauseBtn);
    var exportSnapBtn = el('button', 'iol-export-snap-btn',
      'EXPORT SNAPSHOT');
    exportSnapBtn.type = 'button';
    exportSnapBtn.title = 'Download every table as CSV files ' +
      'plus a manifest, as .zip or .tar.gz, optionally ' +
      'password-protected (ZIP AES-256).';
    exportSnapBtn.setAttribute('aria-label',
      'Export snapshot archive of all tables');
    exportSnapBtn.addEventListener('click', function () {
      openSnapshotExport(root, function () { return lastSnap; });
    });
    pauseBar.appendChild(exportSnapBtn);
    pauseBar.appendChild(status);
    if (popoutId) {
      /* Minimal popout chrome: pause/resume + snapshot status
         only. Pause is the shared view pause, so pausing a
         popout pauses every I/O Lens view, same as pausing
         the full page. */
      exportSnapBtn.style.display = 'none';
      pauseBar.classList.add('iol-popout-bar');
      /* No OPEN FULL PAGE link: the Overview footer already
         carries Full page + section links back to the full
         settings page, and a second link inches away is
         redundant chrome in a minimal window (Jer). */
      var pv = pluginVersion();
      if (pv) {
        var vSpan = el('span', 'iol-version', 'v' + pv);
        vSpan.title = 'I/O Lens version ' + pv;
        vSpan.style.marginLeft = 'auto';
        pauseBar.appendChild(vSpan);
      }
    }
    root.insertBefore(pauseBar, disksH3);

    function syncColorFields(read, write) {
      readField.picker.value = read; readField.hex.value = read;
      writeField.picker.value = write; writeField.hex.value = write;
    }
    function persistColors() {
      saveConfig(root, {
        color_preset: presetSel.value,
        color_read: colors.read,
        color_write: colors.write
      }, function (ok, err) {
        if (ok) toast(root, 'Colors saved');
        else toast(root, 'Color save failed: ' + err, 4000);
      });
    }
    /* Saved presets: dropdown value saved:<base64url(name)>;
       names render via textContent (option text), never HTML. */
    function savedKey(name) {
      return 'saved:' + btoa(unescape(encodeURIComponent(name)))
        .replace(/\+/g, '-').replace(/\//g, '_')
        .replace(/=+$/, '');
    }
    function sanitizePresetName(v) {
      var name = String(v || '').replace(/\s+/g, ' ').trim();
      if (!name || name.length > 40) return null;
      if (/[\u0000-\u001f\u007f"'\\=;#<>\[\]]/.test(name)) {
        return null;
      }
      return name;
    }
    function rebuildPresetOptions(selected) {
      presetSel.textContent = '';
      Object.keys(PRESETS).forEach(function (k) {
        if (k === 'custom') return;
        var o = el('option', '', PRESETS[k].label);
        o.value = k;
        presetSel.appendChild(o);
      });
      savedPresets.forEach(function (entry) {
        var o = el('option', '', entry.name);
        o.value = savedKey(entry.name);
        presetSel.appendChild(o);
      });
      var custom = el('option', '', PRESETS.custom.label);
      custom.value = 'custom';
      presetSel.appendChild(custom);
      presetSel.value = selected || 'custom';
      if (presetSel.selectedIndex < 0) presetSel.value = 'custom';
      paintDeletePreset();
    }
    function selectedSavedPreset() {
      var found = null;
      savedPresets.forEach(function (entry) {
        if (savedKey(entry.name) === presetSel.value) found = entry;
      });
      return found;
    }
    function paintDeletePreset() {
      deletePresetBtn.disabled = !selectedSavedPreset();
    }
    function persistPresets(list, presetValue, done) {
      saveConfig(root, {
        custom_presets: JSON.stringify(list),
        color_preset: presetValue,
        color_read: colors.read,
        color_write: colors.write
      }, done);
    }
    saveAsBtn.addEventListener('click', function () {
      saveAsForm.style.display = '';
      var current = selectedSavedPreset();
      saveAsInput.value = current ? current.name : '';
      saveAsInput.focus();
      saveAsInput.select();
    });
    function closeSaveAs() {
      saveAsForm.style.display = 'none';
      saveAsBtn.focus();
    }
    saveAsCancel.addEventListener('click', closeSaveAs);
    saveAsInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        saveAsConfirm.click();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        closeSaveAs();
      }
    });
    saveAsConfirm.addEventListener('click', function () {
      var name = sanitizePresetName(saveAsInput.value);
      if (!name) {
        toast(root, 'Preset name: 1-40 chars, no quotes or ' +
          'control characters', 4000);
        saveAsInput.focus();
        return;
      }
      var existing = -1;
      savedPresets.forEach(function (entry, i) {
        if (entry.name.toLowerCase() === name.toLowerCase()) {
          existing = i;
        }
      });
      if (existing >= 0 && !window.confirm(
          'Overwrite saved preset "' + savedPresets[existing].name +
          '" with the current colors?')) return;
      if (existing < 0 && savedPresets.length >= 12) {
        toast(root, 'Maximum 12 saved presets; delete one first',
          4000);
        return;
      }
      var list = savedPresets.slice();
      var entry = { name: name, read: colors.read,
                    write: colors.write };
      if (existing >= 0) list[existing] = entry;
      else list.push(entry);
      persistPresets(list, savedKey(name), function (ok, err) {
        if (!ok) {
          toast(root, 'Preset save failed: ' + err, 4000);
          return;
        }
        savedPresets = list;
        rebuildPresetOptions(savedKey(name));
        saveAsForm.style.display = 'none';
        toast(root, 'Preset "' + name + '" saved');
      });
    });
    deletePresetBtn.addEventListener('click', function () {
      var current = selectedSavedPreset();
      if (!current) return;
      if (!window.confirm('Delete saved preset "' + current.name +
          '"? Current colors stay as Custom.')) return;
      var list = savedPresets.filter(function (entry) {
        return entry !== current;
      });
      persistPresets(list, 'custom', function (ok, err) {
        if (!ok) {
          toast(root, 'Preset delete failed: ' + err, 4000);
          return;
        }
        savedPresets = list;
        rebuildPresetOptions('custom');
        toast(root, 'Preset "' + current.name + '" deleted');
      });
    });
    presetSel.addEventListener('change', function () {
      var p = PRESETS[presetSel.value] || selectedSavedPreset();
      colors.preset = presetSel.value;
      if (p && p.read) {
        applyColors(root, p.read, p.write);
        syncColorFields(colors.read, colors.write);
        if (lastSnap && !isPaused()) render(lastSnap);
      }
      paintDeletePreset();
      persistColors();
    });
    [['read', readField], ['write', writeField]].forEach(function (pair) {
      var which = pair[0], f = pair[1];
      function preview(v) {
        var hex = validHex(v);
        if (!hex) return;
        applyColors(root, which === 'read' ? hex : colors.read,
                    which === 'write' ? hex : colors.write);
        f.picker.value = hex; f.hex.value = hex;
        presetSel.value = 'custom';
        colors.preset = 'custom';
        paintDeletePreset();
        if (lastSnap && !isPaused()) render(lastSnap);
      }
      f.picker.addEventListener('input', function () { preview(f.picker.value); });
      f.picker.addEventListener('change', persistColors);
      f.hex.addEventListener('input', function () { preview(f.hex.value.trim()); });
      f.hex.addEventListener('change', function () {
        if (validHex(f.hex.value.trim())) persistColors();
        else { f.hex.value = colors[which]; toast(root, 'Use #rrggbb'); }
      });
    });

    /* All sections exist now: first anchor attempt. Config
       and the first snapshot re-arm the settle watcher as
       they land and change the layout above the target. */
    scheduleAnchorScroll(false);
    loadConfig(root, function (cfg, preset, read, write) {
      if (cfg) {
        setUpdateInProgress(!!cfg.update_in_progress);
        dataFileStats = cfg.data_files || null;
        paintDataFiles();
        mainLinksBox.checked = cfg.main_links === 'yes';
        mainLinksBox.disabled = false;
        timeZoneSelect.value = displayTimeZone;
        timeZoneSelect.disabled = false;
        mainSummaryBox.checked = cfg.main_summary !== 'no';
        ['capture_filenames','retained_enabled',
         'retained_depth_hours','retained_min_pct',
         'retained_max_pct','retained_pressure_pct',
         'retained_filenames','retained_pool'].forEach(function (k) {
          if (cfg[k] != null) retainedCfg[k] = String(cfg[k]);
        });
        if (retainedCfg.capture_filenames === 'no') {
          retainedCfg.retained_filenames = 'no';
          scrubFrozenForCaptureOff();
        }
        retainedCfgLoaded = true;
        paintRetained();
        mainSummaryBox.disabled = false;
        wrapBox.checked = cfg.viewer_wrap === 'yes';
        wrapBox.disabled = false;
        autoBox.checked = cfg.viewer_autorefresh === 'yes';
        autoBox.disabled = false;
        applyViewerPrefs();
        /* Restore viewer open/closed + last file (ab). Set
           loaded only after applying, so restore never saves. */
        if (['state', 'config', 'estimate', 'log', 'pidfile', 'retained']
            .indexOf(cfg.viewer_file) !== -1) {
          viewerFile = cfg.viewer_file;
          paintViewerTabs();
        }
        viewerOpen = cfg.viewer_open !== 'no';
        paintViewerOpen();
        viewerPrefsLoaded = true;
        maybeInitialViewerLoad();
        applyPersistedTableSorts(cfg.table_sorts);
        applyPersistedTableColumns(cfg.table_columns);
        applyPersistedPageSizes(cfg.page_sizes, root);
        if (pageSizeState.retained) {
          retainedPageSize.value = String(pageSizeState.retained);
        }
        var prevRetainedSort = retainedExplorer.sort;
        syncRetainedSort();
        if (retainedExplorer.queried &&
            (prevRetainedSort.col !== retainedExplorer.sort.col ||
             prevRetainedSort.dir !== retainedExplorer.sort.dir)) {
          runRetainedQuery(1, false);
        }
        applySectionStates(cfg.section_states);
        if (GRAPH_TYPES.some(function (pair) {
              return pair[0] === cfg.graph_type; })) {
          graphType = cfg.graph_type;
          graphTypeSel.value = graphType;
          retainedGraphTypeSel.value = graphType;
          drawRetainedGraph();
        }
        if (GRAPH_SPANS.some(function (pair) {
              return pair[0] === String(cfg.graph_span); })) {
          graphSpanMin = parseInt(cfg.graph_span, 10);
          graphSpanSel.value = String(graphSpanMin);
        }
        configuredInterval = nearestCollectStep(
          parseInt(cfg.interval, 10) || 2);
        collectSlider.disabled = false;
        syncCollectUI();
        updateRestartNotice();
        presetSel.disabled = false;
        saveAsBtn.disabled = false;
        savedPresets = Array.isArray(cfg.custom_presets)
          ? cfg.custom_presets.filter(function (entry) {
              return entry && sanitizePresetName(entry.name)
                && validHex(entry.read) && validHex(entry.write);
            }).slice(0, 12)
          : [];
        [readField, writeField].forEach(function (f) {
          f.picker.disabled = false; f.hex.disabled = false;
        });
      }
      rebuildPresetOptions(preset);
      syncColorFields(read, write);
      if (lastSnap && !isPaused()) render(lastSnap);
      /* Collapse states/viewer prefs just changed heights
         above any deep-link target: settle again. */
      scheduleAnchorScroll(false);
    });
    /* Re-check the update lock periodically so buttons disable
       if an install starts while this page is open (and
       re-enable when it finishes). Config GET only. */
    setInterval(function () {
      if (document.hidden) return;
      fetch(CONFIG_URL, { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (cfg) {
          if (cfg) {
            setUpdateInProgress(!!cfg.update_in_progress);
            dataFileStats = cfg.data_files || null;
            paintDataFiles();
          }
        })
        .catch(function () { /* keep last known lock state */ });
    }, 10000);
    mainLinksBox.addEventListener('change', function () {
      mainLinksBox.disabled = true;
      saveConfig(root, { main_links: mainLinksBox.checked ? 'yes' : 'no' },
        function (ok, err) {
          mainLinksBox.disabled = false;
          if (ok) toast(root, 'Saved — reload the Main tab to apply');
          else { mainLinksBox.checked = !mainLinksBox.checked;
                 toast(root, 'Save failed: ' + err, 4000); }
        });
    });
    timeZoneSelect.addEventListener('change', function () {
      var previous = displayTimeZone;
      var next = validDisplayTimeZone(timeZoneSelect.value);
      /* Preserve the absolute retained range across the
       * display change: read it in the old zone, rewrite the
       * inputs in the new zone. */
      var range = retainedRange();
      displayTimeZone = next;
      timeZoneSelect.value = next;
      if (range && range.valid) {
        retainedFrom.value = inputValueInZone(range.from);
        retainedTo.value = inputValueInZone(range.to);
      }
      if (lastSnap) render(lastSnap);
      renderRetainedRows();
      drawRetainedGraph();
      timeZoneSelect.disabled = true;
      saveConfig(root, { display_time_zone: next },
        function (ok, err) {
          timeZoneSelect.disabled = false;
          if (!ok) {
            displayTimeZone = previous;
            timeZoneSelect.value = previous;
            if (range && range.valid) {
              retainedFrom.value = inputValueInZone(range.from);
              retainedTo.value = inputValueInZone(range.to);
            }
            if (lastSnap) render(lastSnap);
            renderRetainedRows();
            drawRetainedGraph();
            toast(root, 'Display time zone save failed: ' + err,
              4000);
          } else {
            toast(root, 'Display time zone: ' +
              displayZoneName());
          }
        });
    });
    mainSummaryBox.addEventListener('change', function () {
      mainSummaryBox.disabled = true;
      saveConfig(root,
        { main_summary: mainSummaryBox.checked ? 'yes' : 'no' },
        function (ok, err) {
          mainSummaryBox.disabled = false;
          if (ok) toast(root, 'Saved — reload the Main tab to apply');
          else { mainSummaryBox.checked = !mainSummaryBox.checked;
                 toast(root, 'Save failed: ' + err, 4000); }
        });
    });

    var diskCards = {}, groups = {};

    /* ---- expanded disk graph (layout B: cards left, graph right) ----
       Cards fill two columns on the left row-major in disk order
       (Parity, Disk1 / Disk2, Disk3 / ...); the selected disk's
       large chart fills the
       remaining width and is always visible. Narrow screens stack
       the graph below the cards. Selection: ?disk= deep link wins,
       else busiest disk at first snapshot, then sticky — live polls
       never move the user's pick. Metric (IOPS default / MB/s)
       persists in localStorage. */
    var diskLayout = el('div', 'iol-disk-layout');
    var diskCardsBox = el('div', 'iol-disk-cards');
    var graphPanel = el('div', 'iol-disk-graph');
    var graphHead = el('div', 'iol-graph-head');
    var graphTitle = el('span', 'iol-graph-title', '—');
    var graphRange = el('span', 'iol-graph-range');
    var graphToggle = el('span', 'iol-graph-toggle');
    var metricBtns = {};
    ['iops', 'mbs'].forEach(function (m) {
      var b = el('button', 'iol-graph-metric',
        m === 'iops' ? 'IOPS' : 'MB/s');
      b.type = 'button';
      b.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-label', 'Graph metric ' +
        (m === 'iops' ? 'IOPS' : 'megabytes per second'));
      b.addEventListener('click', function () {
        graphMetric = m;
        try { localStorage.setItem('iolens.diskGraphMetric', m); }
        catch (e) { /* private mode: session-only choice */ }
        if (lastSnap) renderDiskGraph(lastSnap);
      });
      metricBtns[m] = b;
      graphToggle.appendChild(b);
    });
    /* Graph type (2026.12.23u, Jer): jagged lines, smoothed
       lines, stacked bars, stacked area. Persisted to flash
       config graph_type (validated server-side), restored on
       load like table sorts. */
    var graphTypeSel = el('select', 'iol-graph-type');
    graphTypeSel.title = 'Graph type';
    graphTypeSel.setAttribute('aria-label', 'Graph type');
    GRAPH_TYPES.forEach(function (pair) {
      var o = el('option', '', pair[1]);
      o.value = pair[0];
      graphTypeSel.appendChild(o);
    });
    graphTypeSel.value = graphType;
    graphTypeSel.addEventListener('change', function () {
      setGraphType(graphTypeSel.value, true);
    });
    /* Graph span (2026.12.24b, Jer): advertised 60-minute
       history, but the axis auto-picked the available span, so
       a fresh daemon showed only its few minutes with no way
       to ask for the full hour. Selector 1/5/10/30/60 min,
       persisted flash graph_span, default 60 (max available);
       label states actual available vs selected. */
    var GRAPH_SPANS = [['1', '1m'], ['5', '5m'], ['10', '10m'],
                       ['30', '30m'], ['60', '60m']];
    var graphSpanMin = 60;
    var graphSpanSel = el('select', 'iol-graph-type iol-graph-span');
    graphSpanSel.title = 'Graph time span (history clears on daemon restart)';
    graphSpanSel.setAttribute('aria-label', 'Graph time span');
    GRAPH_SPANS.forEach(function (pair) {
      var o = el('option', '', pair[1]);
      o.value = pair[0];
      graphSpanSel.appendChild(o);
    });
    graphSpanSel.value = String(graphSpanMin);
    graphSpanSel.addEventListener('change', function () {
      var prev = graphSpanMin;
      graphSpanMin = parseInt(graphSpanSel.value, 10);
      if (lastSnap) renderDiskGraph(lastSnap);
      saveConfig(root, { graph_span: String(graphSpanMin) },
        function (ok, err) {
          if (!ok) {
            graphSpanMin = prev;
            graphSpanSel.value = String(prev);
            if (lastSnap) renderDiskGraph(lastSnap);
            toast(root, 'Graph span save failed: ' + err, 4000);
          }
        });
    });
    graphHead.appendChild(graphTitle);
    graphHead.appendChild(graphRange);
    graphHead.appendChild(graphSpanSel);
    graphHead.appendChild(graphTypeSel);
    graphHead.appendChild(graphToggle);
    var diskGraphDomain = null;
    var graphLegend = el('div', 'iol-graph-legend');
    var graphBox = el('div', 'iol-graph-box');
    var graphTip = el('div', 'iol-graph-tip');
    graphTip.style.display = 'none';
    graphBox.appendChild(graphTip);
    var graphStats = el('div', 'iol-graph-stats');
    /* Hover file legend (2026.12.22t): files attributed to the
       selected disk at the hovered history point, right of the
       chart; below it on narrow screens. Defaults to latest. */
    var graphMain = el('div', 'iol-graph-main');
    var graphFiles = el('div', 'iol-graph-files');
    graphMain.appendChild(graphBox);
    graphMain.appendChild(graphFiles);
    graphPanel.appendChild(graphHead);
    var diskRangeMode = makeRangeSelectMode({
      label: 'Disks', surface: graphBox, box: graphBox,
      minSpan: 2,
      domain: function () { return diskGraphDomain; },
      timeAt: function (clientX) {
        var d = diskGraphDomain;
        if (!d) return null;
        var rect = graphBox.getBoundingClientRect();
        if (!rect.width) return null;
        var frac = ((clientX - rect.left) / rect.width -
          d.padLFrac) / Math.max(0.01, d.plotWFrac);
        frac = Math.max(0, Math.min(1, frac));
        return d.from + frac * (d.to - d.from);
      },
      xPct: function (t) {
        var d = diskGraphDomain;
        if (!d) return null;
        var frac = (t - d.from) / Math.max(1, d.to - d.from);
        return (d.padLFrac + frac * d.plotWFrac) * 100;
      },
      paint: function () {},
      apply: function (from, to) {
        applyExplicitRangeSelection(from, to);
      },
      cancel: function () {},
      clear: function () { clearSnapshotSelection(); },
      onExit: function () {
        flushDeferredSelectionRender();
      }
    });
    graphPanel.appendChild(diskRangeMode.toolbar);
    graphPanel.appendChild(graphLegend);
    graphPanel.appendChild(graphMain);
    graphPanel.appendChild(graphStats);
    diskLayout.appendChild(diskCardsBox);
    diskLayout.appendChild(graphPanel);
    diskHolder.appendChild(diskLayout);

    /* Multi-select (2026.12.23t): plain click = single disk,
       clicking the only selected disk again = every disk in the
       current (possibly filtered) set, ctrl/cmd+click toggles,
       shift+click selects the range from the anchor disk,
       ctrl+shift+click adds the range. Selection persists in
       localStorage; ?disk= deep link wins as single. */
    var selectedDisks = [];
    var anchorDisk = null;
    var diskOrder = [];
    if (wantDisk) selectedDisks = [wantDisk];
    else {
      try {
        var savedSel = JSON.parse(
          localStorage.getItem('iolens.diskGraphSelection') || '[]');
        if (Array.isArray(savedSel))
          selectedDisks = savedSel.filter(function (x) {
            return typeof x === 'string' && x; });
      } catch (e) { selectedDisks = []; }
    }
    anchorDisk = selectedDisks[0] || null;
    function persistSelection() {
      try { localStorage.setItem('iolens.diskGraphSelection',
        JSON.stringify(selectedDisks)); } catch (e) {}
    }
    function selectionTitle() {
      if (!selectedDisks.length) return '—';
      if (selectedDisks.length === 1) return selectedDisks[0];
      if (diskOrder.length > 1 &&
          selectedDisks.length === diskOrder.length &&
          diskOrder.every(function (d) {
            return selectedDisks.indexOf(d) >= 0;
          }))
        return 'All disks (' + selectedDisks.length + ')';
      var idx = selectedDisks.map(function (d) {
        return diskOrder.indexOf(d); });
      var contiguous = idx.every(function (v, i) {
        return v >= 0 && (i === 0 || v === idx[i - 1] + 1); });
      if (contiguous && selectedDisks.length > 2)
        return selectedDisks[0] + '–' +
          selectedDisks[selectedDisks.length - 1] + ' (' +
          selectedDisks.length + ' disks)';
      return selectedDisks.join(' + ');
    }
    /* Per-disk theme variants (2026.12.23u, Jer: gray-mixed
       attenuation was too hard to tell apart). The first disk
       keeps the user's read/write hues, contrast-adjusted for
       graph visibility when the theme requires it. Each further
       disk hue-rotates BOTH base colors by the same offset from
       a complementary spread (180, 90, 270, 45, ... degrees),
       preserving saturation and lightness, so the read/write
       relationship survives while disks land in clearly
       different hue families. Colorblind-safe keeps its blue /
       orange families (small hue nudges + lightness steps);
       near-gray bases (Monochrome, gray customs) step lightness
       instead, since hue rotation is invisible there. Every
       candidate, including the first disk, then passes through
       graphColor so dark navy / light white series remain visible
       against the theme background. Legend swatches, lines, fills,
       and hover dots share this function. */
    function diskColor(hex, i) {
      if (!i) return { color: graphColor(hex, root), opacity: 1 };
      var m = /^#([0-9a-f]{6})$/i.exec(hex || '');
      if (!m) return { color: hex, opacity: 1 };
      var n = parseInt(m[1], 16);
      var r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255,
          b = (n & 255) / 255;
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      var l = (mx + mn) / 2, d = mx - mn;
      var sat = d === 0 ? 0
        : d / (1 - Math.abs(2 * l - 1) || 1);
      var hue = 0;
      if (d) {
        if (mx === r) hue = 60 * (((g - b) / d) % 6);
        else if (mx === g) hue = 60 * ((b - r) / d + 2);
        else hue = 60 * ((r - g) / d + 4);
      }
      if (hue < 0) hue += 360;
      /* Lightness steps walk away from the nearest edge so
         near-white / near-black bases never clamp into
         duplicates (Monochrome read is 91% light). */
      function steppedLight(scale) {
        var steps = l > 0.72
          ? [0, -0.15, -0.3, -0.45, -0.58, -0.68, -0.76]
          : l < 0.28
            ? [0, 0.15, 0.3, 0.45, 0.58, 0.68, 0.76]
            : [0, -0.16, 0.13, -0.3, 0.25, -0.42, 0.36];
        var dl = i < steps.length ? steps[i]
          : steps[steps.length - 1] +
            (i - steps.length + 1) * (l > 0.5 ? -0.06 : 0.06);
        return Math.min(0.92, Math.max(0.12,
          l + dl * (scale || 1)));
      }
      if (sat < 0.12) {
        return { color: graphColor('hsl(' + Math.round(hue) + ' ' +
                   Math.round(sat * 100) + '% ' +
                   Math.round(steppedLight() * 100) + '%)', root),
                 opacity: 1 };
      }
      if (colors.preset === 'colorblind') {
        var nudges = [0, -14, 14, -26, 26, -36, 36];
        var nh = hue + (i < nudges.length ? nudges[i]
          : (i % 2 ? -14 : 14));
        return { color: graphColor('hsl(' + Math.round((nh + 360) % 360) +
                   ' ' + Math.round(Math.max(sat, 0.55) * 100) +
                   '% ' + Math.round(Math.min(0.52, steppedLight(0.4)) * 100) + '%)', root),
                 opacity: 1 };
      }
      var offsets = [0, 180, 90, 270, 45, 225, 135, 315,
                     22.5, 202.5, 112.5, 292.5];
      var off = i < offsets.length ? offsets[i]
        : (i * 137.508) % 360;
      var nl = Math.min(0.7, Math.max(0.4, l));
      return { color: graphColor('hsl(' +
                 Math.round((hue + off) % 360) + ' ' +
                 Math.round(Math.max(sat, 0.5) * 100) + '% ' +
                 Math.round(nl * 100) + '%)', root),
               opacity: 1 };
    }
    var graphMetric = 'iops';
    try {
      if (localStorage.getItem('iolens.diskGraphMetric') === 'mbs')
        graphMetric = 'mbs';
    } catch (e) { /* keep default */ }

    function paintSelection() {
      Object.keys(diskCards).forEach(function (k) {
        var on = selectedDisks.indexOf(k) >= 0;
        diskCards[k].classList.toggle('iol-selected', on);
        diskCards[k].setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    function selectDisk(name, ev) {
      var toggle = ev && (ev.ctrlKey || ev.metaKey);
      var range = ev && ev.shiftKey && anchorDisk &&
        diskOrder.indexOf(anchorDisk) >= 0 &&
        diskOrder.indexOf(name) >= 0;
      if (range) {
        var a = diskOrder.indexOf(anchorDisk);
        var b = diskOrder.indexOf(name);
        var slice = diskOrder.slice(Math.min(a, b), Math.max(a, b) + 1);
        if (toggle) {
          slice.forEach(function (d) {
            if (selectedDisks.indexOf(d) < 0) selectedDisks.push(d);
          });
          selectedDisks.sort(function (x, y) {
            return diskOrder.indexOf(x) - diskOrder.indexOf(y); });
        } else selectedDisks = slice;
      } else if (toggle) {
        var i = selectedDisks.indexOf(name);
        if (i >= 0) {
          /* Deselecting the last disk means "all disks", not an
             empty graph. diskOrder is the current filtered set
             under a selection, so this never escapes the filter. */
          if (selectedDisks.length > 1) selectedDisks.splice(i, 1);
          else selectedDisks = diskOrder.slice();
        } else {
          selectedDisks.push(name);
          selectedDisks.sort(function (x, y) {
            return diskOrder.indexOf(x) - diskOrder.indexOf(y); });
        }
        anchorDisk = name;
      } else {
        selectedDisks = selectedDisks.length === 1 &&
            selectedDisks[0] === name
          ? diskOrder.slice() : [name];
        anchorDisk = name;
      }
      if (!snapshotSelection) persistSelection();
      paintSelection();
      /* renderDisks repaints card sparklines in the new variant
         colors and then the graph (2026.12.23v). During a
         selection that is the filtered clone, never live. */
      if (lastDiskSnap) renderDisks(lastDiskSnap);
    }

    function niceMax(v) {
      if (!(v > 0)) return 1;
      var pow = Math.pow(10, Math.floor(Math.log10(v)));
      var n = v / pow;
      return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
    }
    function fmtAxis(v) {
      if (v >= 1000) return String(Math.round(v));
      if (v >= 10) return String(Math.round(v * 10) / 10).replace(/\.0$/, '');
      return String(Math.round(v * 100) / 100);
    }

    var hoverPoint = null; // {t, files} while hovering, else latest
    /* Y ceiling hysteresis (2026.12.23v, Jer video): the axis
       ceiling only ever steps UP for a given metric+selection,
       when a new peak exceeds it — never rescales down/up as
       peaks enter/leave, which made historical bars/lines
       change height every poll. A different selection/metric
       is a different graph and gets its own ceiling. */
    var graphYCeil = {};
    /* Session-stable graph span (2026.12.23x): chosen from the
       history age at first render, then held while the window
       scrolls — stepping the span up as a fresh daemon's ring
       grows (1->2->5 min) compressed every bar at each step,
       which also read as rebinning. Reload re-picks from the
       then-current age; a purge/restart (age collapses) or an
       interval change re-picks immediately. */
    var graphSpanSec = 0, graphSpanSpacing = 0;
    /* Legend files grouped by disk (2026.12.23v, Jer): one
       heading per selected disk in selection order, each row
       carrying a dot (and R/W badge) in the exact per-disk
       variant color its graph line / card sparkline uses, so a
       file can be matched to its line at a glance. Disks with
       no attributed file at the shown point get NO section
       (2026.12.23y, Jer): empty boxes pushed the graph's
       vertical boundaries around as hover/latest moved.
       Active-but-unattributed disks collapse into one compact
       combined note (writeback/parity flush); if nothing is
       attributed at all, that note (or a plain empty line) is
       the whole legend body. */
    function renderGraphFiles(point) {
      graphFiles.textContent = '';
      var head = el('div', 'iol-graph-files-head',
        selectionTitle() + ' files · ' +
        (point ? fmtTime(new Date(point.t)) : '—'));
      graphFiles.appendChild(head);
      var files = point ? arr(point.files) : [];
      var shown = 0, activeUnattributed = [];
      selectedDisks.forEach(function (disk, di) {
        /* Discrete headed section per disk (2026.12.23w): boxed
           group with its own heading, divider and spacing, so
           reads/writes can never read as one combined list.
           Files below a heading belong to that disk only. */
        var mine = files.filter(function (f) {
          return (f.disk || selectedDisks[0]) === disk; });
        var group = el('div', 'iol-graph-file-group');
        group.setAttribute('data-disk', disk);
        group.style.setProperty('--iol-group-color',
          diskColor(colors.read, di).color);
        var ghead = el('div', 'iol-graph-disk-head');
        [['read', colors.read], ['write', colors.write]]
          .forEach(function (pair) {
            var att = diskColor(pair[1], di);
            var dot = el('span', 'iol-graph-dot');
            dot.style.background = att.color;
            dot.style.opacity = String(att.opacity);
            dot.title = disk + ' ' + pair[0];
            dot.setAttribute('data-disk', disk);
            dot.setAttribute('data-dir', pair[0]);
            ghead.appendChild(dot);
          });
        ghead.appendChild(el('span', 'iol-graph-disk-name', disk));
        ghead.appendChild(el('span', 'iol-graph-disk-count',
          mine.length === 1 ? '1 file' : mine.length + ' files'));
        group.appendChild(ghead);
        if (!mine.length) {
          /* No section for an unattributed disk (2026.12.23y).
             Remember active ones for the one compact combined
             note below: empty-but-active (2026.12.22u, verified
             live) is writeback / parity read-modify-write flush
             of a finished copy (and metadata), not a mapping
             bug — worth one line total, not a box per disk. */
          var mb = point && point.perMB && point.perMB[disk];
          var mr = mb ? (+mb.r || 0) : 0;
          var mw = mb ? (+mb.w || 0) : 0;
          if (mr >= 0.1 || mw >= 0.1) {
            activeUnattributed.push(disk + ' (read ' + fmtMBs(mr) +
              ' · write ' + fmtMBs(mw) + ' MB/s)');
          }
          return;
        }
        shown++;
        mine.forEach(function (f) {
          var isWrite = f.dir === 'write';
          var att = diskColor(isWrite ? colors.write : colors.read, di);
          var row = el('div', 'iol-graph-file');
          row.setAttribute('data-disk', disk);
          row.setAttribute('data-dir', isWrite ? 'write' : 'read');
          var dot = el('span', 'iol-graph-dot iol-graph-file-dot');
          dot.style.background = att.color;
          dot.style.opacity = String(att.opacity);
          dot.title = disk + ' ' + (isWrite ? 'write' : 'read');
          var badge = el('span', 'iol-badge ' +
            (isWrite ? 'iol-badge-w' : 'iol-badge-r'),
            isWrite ? 'W' : 'R');
          badge.style.color = textColor(att.color, root);
          badge.style.background = 'color-mix(in srgb, ' +
            att.color + ' 18%, transparent)';
          var name = el('span', 'iol-graph-file-name', shortPath(f.rel));
          name.title = redactedTitle(f.rel);
          var meta = el('div', 'iol-graph-file-meta',
            (f.source || '—') +
            (f.aggregate && f.files ? ' · ' + f.files + ' files' : '') +
            ' · ' + (f.rate_mbs
              ? '~' + fmtMBs(f.rate_mbs) + ' MB/s (process)'
              : fmtAxis(f.evs || 0) + ' ev/s'));
          row.appendChild(dot); row.appendChild(badge);
          row.appendChild(name); row.appendChild(meta);
          group.appendChild(row);
        });
        graphFiles.appendChild(group);
      });
      if (activeUnattributed.length) {
        graphFiles.appendChild(el('div',
          'iol-graph-files-empty iol-unattributed',
          'Active with no attributed file: ' +
          activeUnattributed.join(', ') +
          (lastArrayText
            ? ' — ' + lastArrayText + ' (raw-sector array load).'
            : ' — likely writeback / parity flush or metadata.')));
      } else if (!shown) {
        graphFiles.appendChild(el('div', 'iol-graph-files-empty',
          'No attributed files at this point.'));
      }
    }
    function renderDiskGraph(snap) {
      /* Poll replaces the SVG node; doing that mid-drag
         fires pointercancel on iOS and kills the selection.
         Freeze the graph (cards/tables still update) while
         range-selecting. */
      if ((diskRangeMode.state.active || snapDrag ||
           selectionQueryBusy()) && diskGraphDomain) {
        diskRangeMode.paint();
        return;
      }
      var unit = graphMetric === 'iops' ? 'IOPS' : 'MB/s';
      Object.keys(metricBtns).forEach(function (m) {
        metricBtns[m].classList.toggle('iol-on', m === graphMetric);
        metricBtns[m].setAttribute('aria-pressed',
          m === graphMetric ? 'true' : 'false');
      });
      var selectionDomain = snap._selection_domain || null;
      graphSpanSel.disabled = !!selectionDomain;
      graphSpanSel.title = selectionDomain
        ? 'Graph domain follows the active selection; ' +
          'CLEAR / LIVE restores the live span'
        : 'Graph time span (history clears on daemon restart)';
      graphTitle.textContent = selectionTitle();
      graphLegend.textContent = '';
      if (snap._disk_rate_label) {
        graphLegend.appendChild(el('span',
          'iol-graph-rate-label', snap._disk_rate_label));
      }
      selectedDisks.forEach(function (disk, di) {
        /* Read/write keys grouped per disk (2026.12.23v) so the
           pair reads as one disk, matching the file legend. */
        var keyGroup = el('span', 'iol-graph-key-group');
        keyGroup.setAttribute('data-disk', disk);
        [['\u2191', colors.read, 'read'], ['\u2193', colors.write, 'write']]
          .forEach(function (pair) {
            var att = diskColor(pair[1], di);
            var label = selectedDisks.length > 1
              ? disk + ' ' + pair[0] + ' ' +
                (pair[0] === '\u2191' ? 'Read' : 'Write')
              : pair[0] + ' ' +
                (pair[0] === '\u2191' ? 'Read' : 'Write') + ' ' + unit;
            var s = el('span', 'iol-graph-key', '— ' + label);
            s.style.color = textColor(att.color, root);
            s.style.opacity = String(att.opacity);
            s.setAttribute('data-disk', disk);
            s.setAttribute('data-dir', pair[2]);
            keyGroup.appendChild(s);
          });
        graphLegend.appendChild(keyGroup);
      });
      var hist = arr(snap.history);
      var hasIOPS = hist.some(function (h) {
        return h.iops && selectedDisks.some(function (d) {
          return h.iops[d]; });
      });
      /* Aggregate across selected disks: r/w are the simultaneous
         sums (so avg and peak are of the combined series), while
         per-disk series are kept for the hue-shifted lines. */
      var pts = hist.map(function (h) {
        var src = graphMetric === 'iops' ? h.iops : h.disks;
        var pt = { t: new Date(h.time).getTime(), r: 0, w: 0,
                   mr: 0, mw: 0, files: [], per: {}, perMB: {} };
        selectedDisks.forEach(function (disk) {
          var d = src && src[disk];
          var md = h.disks && h.disks[disk];
          var r = d ? (d[0] || 0) : 0, w = d ? (d[1] || 0) : 0;
          pt.per[disk] = { r: r, w: w };
          pt.perMB[disk] = { r: md ? (md[0] || 0) : 0,
                             w: md ? (md[1] || 0) : 0 };
          pt.r += r; pt.w += w;
          pt.mr += md ? (md[0] || 0) : 0;
          pt.mw += md ? (md[1] || 0) : 0;
          ((h.files && h.files[disk]) || []).forEach(function (f) {
            var copy = {}; Object.keys(f).forEach(function (k) {
              copy[k] = f[k]; });
            copy.disk = disk;
            pt.files.push(copy);
          });
        });
        return pt;
      });
      // Drop leading points with no time (defensive; daemon always sets it).
      pts = pts.filter(function (p) { return isFinite(p.t); });
      /* Compact left margin: Y labels are short (<=4 chars), so
         the axis sits close to the labels and the plot gets the
         width. All series are clipped to the plot rect below:
         points kept from one bin before t0 (stable bins) used
         to draw left of the Y axis, over the labels. */
      var W = 640, H = 340, L = 40, R = 10, T = 10, B = 30;
      var iw = W - L - R, ih = H - T - B;
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      svg.setAttribute('class', 'iol-graph-svg');
      svg.setAttribute('role', 'img');
      svg.setAttribute('tabindex', '0');
      svg.setAttribute('aria-label', selectionTitle() + ' ' +
        unit + ' history graph. Use left and right arrow keys ' +
        'to inspect points, Home and End for the ends.');
      function svgEl(tag, attrs, text) {
        var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
        Object.keys(attrs || {}).forEach(function (k) {
          n.setAttribute(k, attrs[k]);
        });
        if (text !== undefined) n.textContent = text;
        svg.appendChild(n);
        return n;
      }
      var clipId = 'iol-plot-clip-' + Math.random().toString(36).slice(2, 8);
      var defs = svgEl('defs', {});
      var clip = document.createElementNS('http://www.w3.org/2000/svg', 'clipPath');
      clip.setAttribute('id', clipId);
      var clipRect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      clipRect.setAttribute('x', L); clipRect.setAttribute('y', T);
      clipRect.setAttribute('width', iw); clipRect.setAttribute('height', ih);
      clip.appendChild(clipRect); defs.appendChild(clip);
      var plotClip = 'url(#' + clipId + ')';
      var max = 0, sumR = 0, sumW = 0, peakR = 0, peakW = 0;
      pts.forEach(function (p) {
        max = Math.max(max, p.r, p.w);
        sumR += p.r; sumW += p.w;
        peakR = Math.max(peakR, p.r); peakW = Math.max(peakW, p.w);
      });
      var yMax = niceMax(max);
      var yKey = graphMetric + '|' + selectedDisks.join(',') +
        (selectionDomain
          ? '|sel:' + selectionDomain.from + '-' +
            selectionDomain.to + ':' +
            selectionDomain.correlationId : '');
      if (yMax > (graphYCeil[yKey] || 0)) graphYCeil[yKey] = yMax;
      yMax = graphYCeil[yKey] || yMax;
      for (var gi = 0; gi <= 4; gi++) {
        var gy = T + ih * gi / 4;
        svgEl('line', { x1: L, y1: gy, x2: W - R, y2: gy,
                        'class': 'iol-graph-grid' });
        svgEl('text', { x: L - 6, y: gy + 3, 'text-anchor': 'end',
                        'class': 'iol-graph-axis' },
              fmtAxis(yMax * (1 - gi / 4)));
      }
      /* Stable time axis (2026.12.23v, Jer video): span is
         quantized to a nice step (1/2/5/10/15/30/60... min) and
         the right edge is quantized up to the bar-bin boundary,
         so appending a point does not compress/shift history
         every poll — geometry only changes at a span/bin step.
         Bar bins are epoch-anchored with a fixed width chosen
         from the maximum ring (1800 points / ~140 bins = 13
         sample intervals), never rebinned as history grows;
         only the current partial bin changes between polls.
         Previously bins were pts.length/140 slices, so every
         append shifted every bin boundary and all historical
         bars changed height each poll. */
      /* window_sec is the daemon's measured elapsed float
         (e.g. 1.003, 0.997), not the nominal interval — using
         it raw made binMs jitter every poll, so epoch floor()
         boundaries shifted and closed bars rebinned despite
         the v/w anchoring (Jer video on w; preview used an
         exact 2 and missed it). Snap to the nominal interval
         step so bin width is a fixed absolute duration:
         floor(t / binMs) bins are then truly immutable once
         closed, only the current partial bin changes. */
      var rawSpacing = (+snap.window_sec > 0) ? +snap.window_sec
        : (pts.length > 1
            ? Math.max(1, (pts[pts.length - 1].t - pts[0].t) /
                1000 / (pts.length - 1)) : 2);
      var spacingSteps = [1, 2, 5, 10];
      var spacingSec = spacingSteps[spacingSteps.length - 1];
      for (var ssi = 0; ssi < spacingSteps.length; ssi++) {
        if (rawSpacing <= spacingSteps[ssi] * 1.5) {
          spacingSec = spacingSteps[ssi]; break;
        }
      }
      var firstT = pts.length ? pts[0].t : Date.now();
      var lastT = pts.length ? pts[pts.length - 1].t : Date.now();
      var actualSpanSec = Math.max(0, (lastT - firstT) / 1000);
      var spanSec = selectionDomain
        ? Math.max(1, selectionDomain.to -
            selectionDomain.from)
        : graphSpanMin * 60;
      /* Live bins keep the fixed epoch width. A selection
         bins its own domain into at most ~140 slots, never
         finer than the capture spacing, so an exact capture
         is one visible bin and a long range stays readable. */
      var binMs;
      if (selectionDomain) {
        var binSteps = [1, 2, 5, 10, 15, 30, 60, 120, 300,
          600, 900, 1800, 3600, 7200, 21600, 86400];
        var binSec = binSteps[binSteps.length - 1];
        for (var bsi = 0; bsi < binSteps.length; bsi++) {
          if (binSteps[bsi] >= Math.max(spacingSec,
              spanSec / 140)) {
            binSec = binSteps[bsi]; break;
          }
        }
        binMs = binSec * 1000;
      } else {
        binMs = Math.ceil(1800 / 140) * spacingSec * 1000;
      }
      /* Right edge (2026.12.24b, Jer video): quantizing t1 up
         to the next bar-bin boundary for every graph type left
         lines/smoothed/area ending up to one bin (26s at a 2s
         interval) short of "now" — the visible hang-left gap,
         larger than collection+refresh lag. Only stacked bars
         need the quantized edge (stable epoch bins, current
         partial bin at the right). Other types end the domain
         exactly at the latest history timestamp, so the data
         touches the now edge; remaining lag is just the
         collection interval plus view refresh. */
      var t1, t0;
      if (selectionDomain) {
        t0 = selectionDomain.from * 1000;
        t1 = selectionDomain.to * 1000;
        if (t1 <= t0) t1 = t0 + 1000;
      } else {
        t1 = graphType === 'bars'
          ? Math.ceil(lastT / binMs) * binMs : lastT;
        if (graphType === 'bars' && t1 <= lastT) t1 += binMs;
        t0 = t1 - spanSec * 1000;
      }
      diskGraphDomain = { from: t0 / 1000, to: t1 / 1000,
        padLFrac: L / W, plotWFrac: iw / W };
      if (diskRangeMode.state.active) diskRangeMode.paint();
      /* Scrolling window: points older than the held span fall
         off the left edge instead of compressing the axis.
         Bars keep whole bins only; other types keep one point
         before t0 so the clipped line reaches the Y axis. */
      if (selectionDomain) {
        pts = pts.filter(function (p) {
          return p.t >= t0 - 1000 && p.t <= t1 + 1000;
        });
      } else if (graphType === 'bars') {
        var keepFrom = Math.floor(t0 / binMs) * binMs - binMs;
        pts = pts.filter(function (p) {
          return Math.floor(p.t / binMs) * binMs >= keepFrom;
        });
      } else {
        var firstVisible = pts.findIndex(function (p) {
          return p.t >= t0; });
        if (firstVisible > 0) pts = pts.slice(firstVisible - 1);
        else if (firstVisible === -1 && pts.length > 1)
          pts = pts.slice(-1);
      }
      sumR = 0; sumW = 0; peakR = 0; peakW = 0;
      var statPts = 0;
      pts.forEach(function (p) {
        if (p.t < t0) return;
        statPts++;
        sumR += p.r; sumW += p.w;
        peakR = Math.max(peakR, p.r); peakW = Math.max(peakW, p.w);
      });
      var spanMin = spanSec / 60;
      var availMin = actualSpanSec / 60;
      if (selectionDomain) {
        graphRange.textContent =
          (selectionDomain.correlationId
            ? 'exact capture · '
            : selectionDomain.elementOnly
              ? 'filtered history · '
              : 'selected range · ') +
          fmtInstant(new Date(t0).toISOString()) + ' → ' +
          fmtInstant(new Date(t1).toISOString()) + ' · ' +
          fmtSpan(spanSec) + ' · ' + pts.length +
          (pts.length === 1 ? ' capture window' :
            ' capture windows') +
          (graphType === 'bars'
            ? ' · ' + fmtSpan(binMs / 1000) + ' bins' : '');
      } else {
        graphRange.textContent = pts.length < 2
          ? 'collecting history… (clears on daemon restart)'
          : (availMin < spanMin - 0.5
              ? (availMin < 1
                  ? Math.round(actualSpanSec) + 's'
                  : availMin.toFixed(1).replace(/\.0$/, '') + ' min') +
                ' available · ' + spanMin + ' min selected' +
                ' (history clears on daemon restart)'
              : 'last ' + spanMin +
                (spanMin === 1 ? ' minute' : ' minutes')) +
            (graphType === 'bars'
              ? ' · ' + Math.round(binMs / 1000) + 's bins' : '');
      }
      for (var xi = 0; xi <= 4; xi++) {
        var frac = xi / 4;
        var label;
        if (selectionDomain) {
          label = fmtClockAxis(new Date(t0 +
            (t1 - t0) * frac));
        } else {
          var minsAgo = spanMin * (1 - frac);
          label = xi === 4 ? 'now'
            : minsAgo >= 90 ? '-' + (minsAgo / 60).toFixed(1)
                .replace(/\.0$/, '') + 'h'
            : '-' + Math.round(minsAgo) + 'm';
        }
        svgEl('text', { x: L + iw * frac, y: H - 8,
          'text-anchor': xi === 0 ? 'start' : xi === 4 ? 'end' : 'middle',
          'class': 'iol-graph-axis' }, label);
      }
      function xOf(p) { return L + (p.t - t0) / (t1 - t0) * iw; }
      function yOf(v) { return T + ih - (v / yMax) * ih; }
      /* Series rendering by graph type. Stacked types stack the
         selected disks separately per direction (read stack and
         write stack), so direction stays readable and the stack
         top is the combined total the stats/hover report.
         Smoothed lines use monotone cubic interpolation
         (Fritsch-Carlson): the curve stays between neighbouring
         values, so it never overshoots below zero. */
      function smoothPath(xy) {
        var n = xy.length;
        if (n < 3) return 'M' + xy.map(function (q) {
          return q[0].toFixed(1) + ' ' + q[1].toFixed(1);
        }).join(' L');
        var dx = [], slope = [], m = [];
        for (var i = 0; i < n - 1; i++) {
          dx[i] = xy[i + 1][0] - xy[i][0] || 1;
          slope[i] = (xy[i + 1][1] - xy[i][1]) / dx[i];
        }
        m[0] = slope[0]; m[n - 1] = slope[n - 2];
        for (var j = 1; j < n - 1; j++)
          m[j] = slope[j - 1] * slope[j] <= 0 ? 0
            : (slope[j - 1] + slope[j]) / 2;
        for (var k = 0; k < n - 1; k++) {
          if (slope[k] === 0) { m[k] = 0; m[k + 1] = 0; continue; }
          var a = m[k] / slope[k], b = m[k + 1] / slope[k];
          var h = Math.hypot(a, b);
          if (h > 3) { m[k] = 3 * a / h * slope[k];
                       m[k + 1] = 3 * b / h * slope[k]; }
        }
        var d = 'M' + xy[0][0].toFixed(1) + ' ' +
          xy[0][1].toFixed(1);
        for (var q = 0; q < n - 1; q++) {
          var c1x = xy[q][0] + dx[q] / 3;
          var c1y = xy[q][1] + m[q] * dx[q] / 3;
          var c2x = xy[q + 1][0] - dx[q] / 3;
          var c2y = xy[q + 1][1] - m[q + 1] * dx[q] / 3;
          var base = T + ih;
          d += ' C' + c1x.toFixed(1) + ' ' +
            Math.min(base, c1y).toFixed(1) + ', ' +
            c2x.toFixed(1) + ' ' +
            Math.min(base, c2y).toFixed(1) + ', ' +
            xy[q + 1][0].toFixed(1) + ' ' +
            xy[q + 1][1].toFixed(1);
        }
        return d;
      }
      function cumOf(p, disk, dir) {
        var sum = 0;
        for (var i = 0; i < selectedDisks.length; i++) {
          sum += p.per[selectedDisks[i]][dir];
          if (selectedDisks[i] === disk) break;
        }
        return sum;
      }
      var barBins = [];
      if (pts.length >= 1 && graphType === 'bars') {
        /* Epoch-anchored fixed-width bins (see stable-axis note
           above): bin start = floor(t / binMs) * binMs, mean per
           disk/dir over the points in that bin. Closed bins
           never change on append; only the current partial bin
           (and a new bin at its boundary) moves. */
        var binMap = {}, binStarts = [];
        pts.forEach(function (p) {
          var bs = selectionDomain
            ? t0 + Math.max(0, Math.floor((p.t - t0) / binMs)) *
                binMs
            : Math.floor(p.t / binMs) * binMs;
          if (!binMap[bs]) { binMap[bs] = []; binStarts.push(bs); }
          binMap[bs].push(p);
        });
        binStarts.sort(function (a, b) { return a - b; });
        var slot = iw * binMs / (spanSec * 1000);
        var barW = Math.max(1, slot * 0.42);
        binStarts.forEach(function (bs) {
          var slice = binMap[bs];
          var bx = L + (bs - t0) / (spanSec * 1000) * iw;
          /* One geometry record per bin, shared by rendering and
             hover (2026.12.23w): hover previously snapped to the
             nearest raw point and plotted raw cumulative values,
             so dots sat between the side-by-side read/write bars
             and at heights the bin-mean segments never reached.
             Now the crosshair snaps to the bin-slot centre, each
             dot to its own bar centre, and dot height to the
             cumulative bin-mean segment top drawn here. */
          var bin = { start: bs, end: bs + binMs, slice: slice,
            centerX: bx + slot / 2,
            readX: bx + slot * 0.04 + barW / 2,
            writeX: bx + slot / 2 + slot * 0.04 + barW / 2,
            cum: {}, val: {}, totalR: 0, totalW: 0,
            rep: slice.reduce(function (a, p) {
              return Math.abs(p.t - (bs + binMs / 2)) <
                Math.abs(a.t - (bs + binMs / 2)) ? p : a;
            }) };
          selectedDisks.forEach(function (disk) {
            bin.cum[disk] = { r: 0, w: 0 };
            bin.val[disk] = { r: 0, w: 0 };
          });
          [['r', colors.read, 0], ['w', colors.write, 1]]
            .forEach(function (s) {
              var cum = 0;
              selectedDisks.forEach(function (disk, di) {
                var v = slice.reduce(function (acc, p) {
                  return acc + p.per[disk][s[0]];
                }, 0) / slice.length;
                if (v > 0) {
                  var att = diskColor(s[1], di);
                  svgEl('rect', {
                    x: (bx + s[2] * slot / 2 + slot * 0.04).toFixed(1),
                    y: yOf(cum + v).toFixed(1),
                    width: barW.toFixed(1),
                    height: Math.max(0.6,
                      yOf(cum) - yOf(cum + v)).toFixed(1),
                    fill: att.color, 'fill-opacity': 0.85,
                    'data-disk': disk, 'data-dir': s[0],
                    'data-bin': bs,
                    'clip-path': plotClip, 'class': 'iol-graph-bar' });
                }
                cum += v;
                bin.cum[disk][s[0]] = cum;
                bin.val[disk][s[0]] = v;
              });
              if (s[0] === 'r') bin.totalR = cum;
              else bin.totalW = cum;
            });
          barBins.push(bin);
        });
      } else if (pts.length >= 1 && graphType === 'area') {
        [['r', colors.read], ['w', colors.write]].forEach(function (s) {
          selectedDisks.forEach(function (disk, di) {
            var att = diskColor(s[1], di);
            var top = pts.map(function (p) {
              return xOf(p).toFixed(1) + ',' +
                yOf(cumOf(p, disk, s[0])).toFixed(1);
            });
            var bottom = pts.slice().reverse().map(function (p) {
              return xOf(p).toFixed(1) + ',' +
                yOf(cumOf(p, disk, s[0]) -
                    p.per[disk][s[0]]).toFixed(1);
            });
            svgEl('polygon', { fill: att.color,
              'fill-opacity': 0.45, stroke: att.color,
              'stroke-width': 1,
              'data-disk': disk, 'data-dir': s[0],
              'clip-path': plotClip, 'class': 'iol-graph-area',
              points: top.concat(bottom).join(' ') });
          });
        });
      } else if (pts.length >= 1) {
        selectedDisks.forEach(function (disk, di) {
          [['r', colors.read], ['w', colors.write]].forEach(function (s) {
            var att = diskColor(s[1], di);
            if (graphType === 'smooth') {
              svgEl('path', { fill: 'none', stroke: att.color,
                'stroke-opacity': att.opacity,
                'stroke-width': di === 0 ? 1.8 : 1.5,
                'data-disk': disk, 'data-dir': s[0],
                'clip-path': plotClip, 'class': 'iol-graph-line',
                d: smoothPath(pts.map(function (p) {
                  return [xOf(p), yOf(p.per[disk][s[0]])];
                })) });
            } else {
              svgEl('polyline', { fill: 'none', stroke: att.color,
                'stroke-opacity': att.opacity,
                'stroke-width': di === 0 ? 1.8 : 1.5,
                'data-disk': disk, 'data-dir': s[0],
                'clip-path': plotClip, 'class': 'iol-graph-line',
                points: pts.map(function (p) {
                  return xOf(p).toFixed(1) + ',' +
                    yOf(p.per[disk][s[0]]).toFixed(1);
                }).join(' ') });
            }
          });
        });
      }
      /* Dots are inspection-only: persistent point markers on a
         one/two-capture selection read as unexplained data
         floating beside the bar. Hover/tap/keyboard inspection
         below draws the dots; leaving hides them again. */
      // Hover: nearest point, crosshair + tooltip with clock + values.
      var hoverLine = svgEl('line', { y1: T, y2: T + ih,
        'class': 'iol-graph-hover', visibility: 'hidden' });
      var hoverDots = [];
      selectedDisks.forEach(function (disk, di) {
        [['r', colors.read], ['w', colors.write]].forEach(function (s) {
          var att = diskColor(s[1], di);
          hoverDots.push({ disk: disk, dir: s[0],
            node: svgEl('circle', { r: 3.5, fill: att.color,
              'fill-opacity': att.opacity, visibility: 'hidden',
              'data-disk': disk, 'data-dir': s[0],
              'clip-path': plotClip, 'class': 'iol-graph-hover-dot' }) });
        });
      });
      var overlay = svgEl('rect', { x: L, y: T, width: iw, height: ih,
        fill: 'transparent' });
      var inspectIndex = -1;
      function graphTipDirs(r, w) {
        var parts = [];
        if (+r > 0) parts.push('read ' + fmtAxis(r));
        if (+w > 0) parts.push('write ' + fmtAxis(w));
        if (!parts.length) return ' · No activity';
        return ' · ' + parts.join(' · ') + ' ' + unit +
          (selectedDisks.length > 1 ? ' (combined)' : '');
      }
      function inspectAt(clientX, clientY, forcedIndex) {
        if (!pts.length) return;
        var rect = svg.getBoundingClientRect();
        var vx = forcedIndex === undefined
          ? (clientX - rect.left) / rect.width * W : null;
        var best, snapX, tipText;
        if (graphType === 'bars' && barBins.length) {
          /* Snap to the nearest bin: crosshair on the slot
             centre, dots on their read/write bar centres at
             cumulative segment tops, tooltip reporting the bin
             means over the bin's time range. */
          var bin, bd = Infinity;
          if (forcedIndex !== undefined) {
            inspectIndex = Math.max(0, Math.min(barBins.length - 1,
              forcedIndex));
            bin = barBins[inspectIndex];
          } else {
            bin = barBins[0];
            barBins.forEach(function (b, bi) {
              var d = Math.abs(b.centerX - vx);
              if (d < bd) { bd = d; bin = b; inspectIndex = bi; }
            });
          }
          best = bin.rep;
          snapX = bin.centerX;
          hoverDots.forEach(function (hd) {
            hd.node.setAttribute('cx',
              hd.dir === 'r' ? bin.readX : bin.writeX);
            hd.node.setAttribute('cy',
              yOf(bin.cum[hd.disk][hd.dir]));
            hd.node.setAttribute('visibility',
              bin.val[hd.disk][hd.dir] > 0 ? 'visible' : 'hidden');
          });
          tipText = fmtTime(new Date(bin.start)) + '–' +
            fmtTime(new Date(bin.end)) +
            graphTipDirs(bin.totalR, bin.totalW);
        } else {
          /* Lines/smoothed/area: snap to the exact history
             point; dots on the point (cumulative for area). */
          var pd = Infinity;
          if (forcedIndex !== undefined) {
            inspectIndex = Math.max(0, Math.min(pts.length - 1,
              forcedIndex));
            best = pts[inspectIndex];
          } else {
            best = pts[0];
            pts.forEach(function (p, pi) {
              var d = Math.abs(xOf(p) - vx);
              if (d < pd) { pd = d; best = p; inspectIndex = pi; }
            });
          }
          snapX = xOf(best);
          hoverDots.forEach(function (hd) {
            hd.node.setAttribute('cx', snapX);
            hd.node.setAttribute('cy', yOf(
              graphType === 'area'
                ? cumOf(best, hd.disk, hd.dir)
                : best.per[hd.disk][hd.dir]));
            hd.node.setAttribute('visibility',
              best.per[hd.disk][hd.dir] > 0 ? 'visible' : 'hidden');
          });
          tipText = fmtTime(new Date(best.t)) +
            graphTipDirs(best.r, best.w);
        }
        hoverLine.setAttribute('x1', snapX);
        hoverLine.setAttribute('x2', snapX);
        hoverLine.setAttribute('visibility', 'visible');
        graphTip.textContent = tipText;
        graphTip.style.display = 'block';
        /* Tooltip anchored to the snapped position, not the
           raw mouse x, so it moves with the crosshair. */
        var boxRect = graphBox.getBoundingClientRect();
        var px = rect.left - boxRect.left + snapX / W * rect.width;
        var tipLeft = px + 12;
        if (tipLeft + graphTip.offsetWidth > boxRect.width - 4)
          tipLeft = px - graphTip.offsetWidth - 12;
        graphTip.style.left = Math.max(0, tipLeft) + 'px';
        graphTip.style.top = Math.max(0,
          (clientY || (boxRect.top + 40)) - boxRect.top - 30) + 'px';
        hoverPoint = best;
        renderGraphFiles(best);
      }
      overlay.addEventListener('mousemove', function (ev) {
        inspectAt(ev.clientX, ev.clientY);
      });
      overlay.addEventListener('pointerdown', function (ev) {
        if (ev.shiftKey) preventAccidentalTextSelection(ev);
        inspectAt(ev.clientX, ev.clientY);
      });
      overlay.addEventListener('pointermove', function (ev) {
        if (ev.pointerType !== 'mouse')
          inspectAt(ev.clientX, ev.clientY);
      });
      svg.addEventListener('keydown', function (ev) {
        var count = graphType === 'bars' && barBins.length
          ? barBins.length : pts.length;
        if (!count) return;
        var idx = inspectIndex < 0 ? count - 1 : inspectIndex;
        if (ev.key === 'ArrowLeft') idx--;
        else if (ev.key === 'ArrowRight') idx++;
        else if (ev.key === 'Home') idx = 0;
        else if (ev.key === 'End') idx = count - 1;
        else return;
        ev.preventDefault();
        inspectAt(null, null, idx);
      });
      function hideInspection() {
        hoverPoint = null;
        inspectIndex = -1;
        renderGraphFiles(pts.length ? pts[pts.length - 1] : null);
        hoverLine.setAttribute('visibility', 'hidden');
        hoverDots.forEach(function (hd) {
          hd.node.setAttribute('visibility', 'hidden'); });
        graphTip.style.display = 'none';
      }
      overlay.addEventListener('mouseleave', hideInspection);
      overlay.addEventListener('pointerleave', hideInspection);
      overlay.addEventListener('pointercancel', hideInspection);
      overlay.addEventListener('pointerup', function (ev) {
        if (ev.pointerType !== 'mouse') hideInspection();
      });
      svg.addEventListener('blur', hideInspection);
      // Swap svg in place (tooltip div stays as sibling on top).
      var old = graphBox.querySelector('svg');
      if (old) old.remove();
      graphBox.insertBefore(svg, graphTip);
      if (graphMetric === 'iops' && hist.length && !hasIOPS) {
        graphStats.textContent = 'This daemon predates IOPS history — ' +
          'update the plugin, or switch to MB/s.';
      } else if (pts.length) {
        graphStats.textContent =
          (selectedDisks.length > 1 ? 'Combined ' : '') +
          '\u2191 Read: avg ' + fmtAxis(sumR / Math.max(1, statPts)) + ' · peak ' +
          fmtAxis(peakR) + ' ' + unit + '   |   \u2193 Write: avg ' +
          fmtAxis(sumW / Math.max(1, statPts)) + ' · peak ' + fmtAxis(peakW) +
          ' ' + unit;
      } else {
        graphStats.textContent = 'No history yet.';
      }
      var legendPoint = null;
      if (selectionDomain && hoverPoint &&
          (hoverPoint.t < t0 - 1000 ||
           hoverPoint.t > t1 + 1000)) {
        hoverPoint = null;
      }
      if (hoverPoint && pts.length) {
        legendPoint = pts.reduce(function (a, b) {
          return Math.abs(b.t - hoverPoint.t) <
            Math.abs(a.t - hoverPoint.t) ? b : a;
        });
        hoverPoint = legendPoint;
      } else if (pts.length) {
        legendPoint = pts[pts.length - 1];
      }
      renderGraphFiles(legendPoint);
    }

    var lastDiskSnap = null;
    function renderDisks(snap) {
      lastDiskSnap = snap;
      var disks = arr(snap.disks).slice().sort(diskSort);
      diskOrder = disks.map(function (d) { return d.device; });
      var seen = {};
      disks.forEach(function (d) {
        seen[d.device] = true;
        var card = diskCards[d.device];
        if (!card) {
          card = el('div', 'iol-disk');
          card.title = 'Graph ' + d.device +
            ' (ctrl/cmd+click toggles, shift+click selects a range)';
          card.setAttribute('role', 'button');
          card.setAttribute('tabindex', '0');
          card.setAttribute('aria-pressed',
            selectedDisks.indexOf(d.device) >= 0 ? 'true' : 'false');
          (function (name) {
            card.addEventListener('mousedown', function (ev) {
              if (ev.shiftKey)
                preventAccidentalTextSelection(ev);
            });
            card.addEventListener('click', function (ev) {
              if (ev.shiftKey)
                preventAccidentalTextSelection(null);
              selectDisk(name, ev);
            });
            card.addEventListener('keydown', function (ev) {
              if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault(); selectDisk(name, ev);
              }
            });
          })(d.device);
          card.appendChild(el('div', 'iol-disk-name', d.device));
          card.appendChild(el('div', 'iol-disk-rates'));
          var util = el('div', 'iol-util'); util.appendChild(el('div'));
          card.appendChild(util);
          card.appendChild(el('div', 'iol-spark'));
          if (d.device === wantDisk) card.classList.add('iol-highlight');
          diskCards[d.device] = card;
          diskCardsBox.appendChild(card);
        }
        var rates = card.querySelector('.iol-disk-rates');
        rates.textContent = '';
        var selIdx = selectedDisks.indexOf(d.device);
        card.title = selectedDisks.length === 1 &&
            selectedDisks[0] === d.device && diskOrder.length > 1
          ? 'Click to graph all ' + diskOrder.length +
            ' disks in the current set'
          : 'Graph ' + d.device +
            ' (ctrl/cmd+click toggles, shift+click selects a range)';
        var r = el('span', 'iol-r', '▲ ' + fmtMBs(d.read_mbs));
        r.title = 'Read: data coming up off the disk';
        var w = el('span', 'iol-w', '▼ ' + fmtMBs(d.write_mbs));
        w.title = 'Write: data going down onto the disk';
        if (selIdx >= 0) {
          r.style.color = textColor(diskColor(colors.read, selIdx).color, root);
          w.style.color = textColor(diskColor(colors.write, selIdx).color, root);
        }
        rates.appendChild(r); rates.appendChild(w);
        rates.appendChild(el('span', 'iol-disk-unit', 'MB/s'));
        rates.appendChild(el('div', 'iol-disk-sub',
          Math.round((d.read_iops || 0) + (d.write_iops || 0)) + ' IOPS · ' +
          Math.round(d.util_pct || 0) + '% util'));
        if (d._filter_note) {
          rates.appendChild(el('div',
            'iol-disk-sub iol-disk-filter-note',
            d._filter_note));
          card.title += ' · ' + d.device + ': ' + d._filter_note;
        }
        var utilBar = card.querySelector('.iol-util > div');
        utilBar.style.width = Math.min(100, d.util_pct || 0) + '%';
        var tot = (d.read_mbs || 0) + (d.write_mbs || 0);
        var rPct = tot > 0 ? Math.round(100 * (d.read_mbs || 0) / tot) : 50;
        utilBar.style.background = 'linear-gradient(90deg, ' +
          (selIdx >= 0 ? diskColor(colors.read, selIdx).color
                       : colors.graphRead) + ' ' + rPct + '%, ' +
          (selIdx >= 0 ? diskColor(colors.write, selIdx).color
                       : colors.graphWrite) + ' ' + rPct + '%)';
        var spark = card.querySelector('.iol-spark');
        spark.textContent = '';
        spark.appendChild(sparkline(snap.history, d.device,
          selIdx >= 0 ? diskColor(colors.read, selIdx).color : null,
          selIdx >= 0 ? diskColor(colors.write, selIdx).color : null));
      });
      Object.keys(diskCards).forEach(function (k) {
        if (!seen[k]) { diskCards[k].remove(); delete diskCards[k]; }
      });
      // Two card columns, row-major: DOM order is disk order, so
      // Parity/Disk1 share the top row, Disk2/Disk3 the next, and
      // so on. Re-append only if the order actually drifted (a
      // disk appearing mid-session), so polls never disturb focus.
      var orderDrifted = diskCardsBox.children.length !== disks.length;
      if (!orderDrifted) {
        for (var i = 0; i < disks.length; i++) {
          if (diskCardsBox.children[i] !== diskCards[disks[i].device]) {
            orderDrifted = true; break;
          }
        }
      }
      if (orderDrifted) {
        disks.forEach(function (d) {
          diskCardsBox.appendChild(diskCards[d.device]);
        });
      }
      // Default selection: busiest disk (total MB/s, IOPS tie-break)
      // at first snapshot or if the selected disk vanished. A user
      // click (or ?disk=) is sticky across polls.
      selectedDisks = selectedDisks.filter(function (d) {
        return seen[d]; });
      if (!selectedDisks.length) {
        var busiest = null, bestScore = -1;
        disks.forEach(function (d) {
          var score = ((d.read_mbs || 0) + (d.write_mbs || 0)) * 100000 +
            (d.read_iops || 0) + (d.write_iops || 0);
          if (score > bestScore) { bestScore = score; busiest = d.device; }
        });
        if (busiest) selectedDisks = [busiest];
      }
      selectedDisks.sort(function (x, y) {
        return diskOrder.indexOf(x) - diskOrder.indexOf(y); });
      if (!anchorDisk || !seen[anchorDisk])
        anchorDisk = selectedDisks[0] || null;
      paintSelection();
      renderDiskGraph(snap);
    }

    function renderByDisk(snap) {
      var byDisk = {};
      arr(snap.reads).concat(arr(snap.writes)).concat(moverRows(snap))
        .forEach(function (row) {
        arr(row.disks).forEach(function (d) {
          (byDisk[d] = byDisk[d] || {})[fileRowKey(row)] = row;
        });
      });
      /* Every named disk is listed, activity or not (Jer
         2026-12-23): By disk is the jump target of the Main
         READS/WRITES links, so a disk with no attributed files
         must still be there to land on -- "0 files", expandable
         to the empty note -- instead of vanishing and reading
         as a broken link. Attributed disks missing from
         snap.disks (shouldn't happen) are kept too. */
      var nameSet = {};
      arr(snap.disks).forEach(function (d) {
        if (d && d.device) nameSet[d.device] = true;
      });
      Object.keys(byDisk).forEach(function (d) { nameSet[d] = true; });
      var names = Object.keys(nameSet).sort(function (a, b) {
        return diskSort({ device: a }, { device: b });
      });
      var seen = {};
      var totalRows = 0;
      names.forEach(function (name) {
        seen[name] = true;
        var g = groups[name];
        if (!g) {
          g = el('div', 'iol-group');
          var head = el('button', 'iol-group-head');
          head.type = 'button';
          head.setAttribute('aria-expanded',
            expanded[name] ? 'true' : 'false');
          head.addEventListener('click', function () {
            expanded[name] = !expanded[name];
            g.classList.toggle('iol-open', !!expanded[name]);
            head.setAttribute('aria-expanded',
              expanded[name] ? 'true' : 'false');
            head.textContent = headText(name, g._count || 0);
          });
          var body = el('div', 'iol-group-body');
          var table = makeTable('By disk — ' + name, fileColumns(
            wantDir === 'write' ? 'write' : 'read'),
            'bydisk-' + name);
          body.appendChild(table);
          g.appendChild(head); g.appendChild(body);
          g._head = head; g._table = table;
          if (name === wantDisk) g.classList.add('iol-highlight');
          groups[name] = g;
          byDiskHolder.appendChild(g);
        }
        var rows = Object.keys(byDisk[name] || {}).map(function (k) {
          return byDisk[name][k];
        }).sort(rowSort);
        g._count = rows.length;
        totalRows += rows.length;
        g.classList.toggle('iol-open', !!expanded[name]);
        g._head.setAttribute('aria-expanded',
          expanded[name] ? 'true' : 'false');
        g._head.setAttribute('aria-label',
          (expanded[name] ? 'Collapse ' : 'Expand ') + name +
          ', ' + rows.length + ' files');
        g._head.textContent = headText(name, rows.length);
        renderRows(g._table, rows, function (r) {
          return fileRowKey(r);
        },
          'No attributed files on this disk in the window.');
        if (name === wantDisk && !scrolled && !hashAnchorId()) {
          scrolled = true;
          setTimeout(function () {
            g.scrollIntoView({ block: 'center' });
          }, 50);
        }
      });
      Object.keys(groups).forEach(function (k) {
        if (!seen[k]) { groups[k].remove(); delete groups[k]; }
      });
      /* Keep group DOM order = disk order even if a disk appears
         mid-session; re-append only on drift so polls never
         disturb focus or scroll. */
      var groupEls = byDiskHolder.querySelectorAll(':scope > .iol-group');
      var orderDrifted = groupEls.length !== names.length;
      if (!orderDrifted) {
        for (var i = 0; i < names.length; i++) {
          if (groupEls[i] !== groups[names[i]]) {
            orderDrifted = true; break;
          }
        }
      }
      if (orderDrifted) {
        names.forEach(function (name) {
          byDiskHolder.appendChild(groups[name]);
        });
      }
      if (!names.length && !byDiskHolder.querySelector('.iol-empty')) {
        byDiskHolder.appendChild(el('div', 'iol-empty',
          'No disks reported in this window.'));
      } else if (names.length) {
        var e = byDiskHolder.querySelector(':scope > .iol-empty');
        if (e) e.remove();
      }
      return totalRows;
    }
    function headText(name, count) {
      return (expanded[name] ? '▾ ' : '▸ ') + name + ' — ' + count +
        ' file' + (count === 1 ? '' : 's');
    }

    var firstSnapshotAnchorDone = false;
    /* Diagnostics as its own section (Jer 2026-12-22): grouped
       rows/chips instead of one word-salad line. Every value is
       click-to-copy via [data-copy]. */
    var diagHelpSeq = 0;
    function diagHelp(elm, text) {
      if (!text) return null;
      elm.title = text;
      var help = el('span', 'iol-sr-only', text);
      help.id = 'iol-diag-help-' + (++diagHelpSeq);
      elm.setAttribute('aria-describedby', help.id);
      return help;
    }
    function diagGroup(title, helpText) {
      var g = el('div', 'iol-diag-group');
      var head = el('div', 'iol-diag-group-head', title);
      var help = diagHelp(head, helpText);
      g.appendChild(head);
      if (help) g.appendChild(help);
      var body = el('div', 'iol-diag-group-body');
      g.appendChild(body);
      g._body = body;
      return g;
    }
    /* Subsection inside a diagnostics box (Mounts under
       Plugin): its own head with help tooltip plus a chip body,
       without claiming a whole grid box. */
    function diagSubgroup(parent, title, helpText) {
      var sub = el('div', 'iol-diag-subgroup');
      var head = el('div', 'iol-diag-subgroup-head', title);
      var help = diagHelp(head, helpText);
      sub.appendChild(head);
      if (help) sub.appendChild(help);
      var body = el('div', 'iol-diag-group-body');
      sub.appendChild(body);
      parent.appendChild(sub);
      return body;
    }
    function diagRow(body, label, value, helpText) {
      var row = el('div', 'iol-diag-row');
      var lab = el('span', 'iol-diag-label', label);
      var help = diagHelp(lab, helpText);
      row.appendChild(lab);
      if (help) row.appendChild(help);
      var v = el('span', 'iol-diag-value', String(value));
      v.setAttribute('data-copy', label + ': ' + value);
      makeCopyable(v, 'Copy ' + label + ': ' + value);
      row.appendChild(v);
      body.appendChild(row);
    }
    function diagChip(body, text, helpText) {
      var c = el('span', 'iol-diag-chip', text);
      var help = diagHelp(c, helpText);
      c.setAttribute('data-copy', text);
      makeCopyable(c, 'Copy ' + text);
      body.appendChild(c);
      if (help) body.appendChild(help);
    }
    /* Diagnostics sparklines (last 60m of daemon history):
       FANOTIFY counters, events by mount, metadata counts.
       Respects the shared graph type (lines/smoothed/stacked
       bars/stacked area); tooltip shows only non-zero series
       at the inspected point. Older history points without
       diag fields read as zeroes. */
    /* Inspection state survives the per-tick diagnostics
       rebuild, so a stationary pointer (or keyboard focus)
       keeps its tooltip instead of blinking on every poll. */
    var diagGraphInspect = {};
    function diagGraph(title, history, series, helpText) {
      var wrap = el('div', 'iol-diag-graph');
      var pts = arr(history);
      /* No graph yet (collecting history, or no series such as
         metadata with no event types seen): hide the whole
         block. A graph title/legend with no graph under it is
         an orphan (Jer). The block appears once data draws. */
      if (pts.length < 2 || !series.length) {
        wrap.style.display = 'none';
        wrap.setAttribute('aria-hidden', 'true');
        return wrap;
      }
      var head = el('div', 'iol-diag-graph-head',
        title + ' · last 60m');
      var help = diagHelp(head, helpText);
      wrap.appendChild(head);
      if (help) wrap.appendChild(help);
      var legend = el('div', 'iol-diag-graph-legend');
      series.forEach(function (s) {
        var peak = 0;
        s.values.forEach(function (v) { peak = Math.max(peak, v); });
        var chip = el('span', 'iol-diag-graph-chip');
        var sw = el('span', 'iol-diag-graph-swatch');
        sw.style.background = s.color;
        if (s.opacity != null) sw.style.opacity = s.opacity;
        chip.appendChild(sw);
        chip.appendChild(document.createTextNode(
          s.label + ' · peak ' + peak));
        legend.appendChild(chip);
      });
      wrap.appendChild(legend);
      var stacked = graphType === 'bars' || graphType === 'area';
      /* Bars bin points (summed) so 1800 points stay legible;
         lines/area plot every point. */
      var bins = pts.map(function (p, i) { return i; });
      var binVals = series.map(function (s) { return s.values.slice(); });
      if (graphType === 'bars' && pts.length > 90) {
        var per = Math.ceil(pts.length / 90);
        bins = [];
        binVals = series.map(function () { return []; });
        for (var b = 0; b < pts.length; b += per) {
          bins.push(b);
          series.forEach(function (s, si) {
            var sum = 0;
            for (var j = b; j < Math.min(b + per, pts.length); j++)
              sum += s.values[j] || 0;
            binVals[si].push(sum);
          });
        }
      }
      var n = bins.length;
      var max = 1;
      for (var i = 0; i < n; i++) {
        if (stacked) {
          var tot = 0;
          binVals.forEach(function (v) { tot += v[i] || 0; });
          max = Math.max(max, tot);
        } else {
          binVals.forEach(function (v) {
            max = Math.max(max, v[i] || 0);
          });
        }
      }
      var W = 300, H = 64;
      var svg = document.createElementNS(
        'http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', H);
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('tabindex', '0');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', title +
        ' graph, last 60 minutes, ' + graphType +
        '. Arrow keys inspect points.');
      function X(i) { return n < 2 ? 1 : 1 + (i / (n - 1)) * (W - 2); }
      function Y(v) { return H - 2 - (v / max) * (H - 6); }
      var base = document.createElementNS(
        'http://www.w3.org/2000/svg', 'line');
      base.setAttribute('x1', 0); base.setAttribute('x2', W);
      base.setAttribute('y1', H - 2); base.setAttribute('y2', H - 2);
      base.setAttribute('class', 'iol-diag-graph-base');
      svg.appendChild(base);
      if (graphType === 'bars') {
        var bw = Math.max(1, (W - 2) / n - 0.5);
        for (var bi = 0; bi < n; bi++) {
          var y0 = H - 2;
          series.forEach(function (s, si) {
            var v = binVals[si][bi] || 0;
            if (!v) return;
            var h = Math.max(1, (v / max) * (H - 6));
            var r = document.createElementNS(
              'http://www.w3.org/2000/svg', 'rect');
            r.setAttribute('x', (X(bi) - bw / 2).toFixed(1));
            r.setAttribute('y', (y0 - h).toFixed(1));
            r.setAttribute('width', bw.toFixed(1));
            r.setAttribute('height', h.toFixed(1));
            r.setAttribute('fill', s.color);
            if (s.opacity != null)
              r.setAttribute('fill-opacity', s.opacity);
            svg.appendChild(r);
            y0 -= h;
          });
        }
      } else if (graphType === 'area') {
        var cum = binVals.map(function () { return 0; });
        series.forEach(function (s, si) {
          var top = [], bot = [];
          for (var ai = 0; ai < n; ai++) {
            bot.push(X(ai).toFixed(1) + ',' +
              Y(cum[ai]).toFixed(1));
            cum[ai] += binVals[si][ai] || 0;
            top.push(X(ai).toFixed(1) + ',' +
              Y(cum[ai]).toFixed(1));
          }
          var poly = document.createElementNS(
            'http://www.w3.org/2000/svg', 'polygon');
          poly.setAttribute('points',
            top.join(' ') + ' ' + bot.reverse().join(' '));
          poly.setAttribute('fill', s.color);
          poly.setAttribute('fill-opacity',
            s.opacity != null ? s.opacity * 0.55 : 0.55);
          poly.setAttribute('stroke', s.color);
          poly.setAttribute('stroke-width', '1');
          poly.setAttribute('vector-effect', 'non-scaling-stroke');
          svg.appendChild(poly);
        });
      } else {
        series.forEach(function (s, si) {
          var line = document.createElementNS(
            'http://www.w3.org/2000/svg', 'polyline');
          line.setAttribute('fill', 'none');
          line.setAttribute('stroke', s.color);
          if (s.opacity != null)
            line.setAttribute('stroke-opacity', s.opacity);
          line.setAttribute('stroke-width', '1.5');
          line.setAttribute('vector-effect', 'non-scaling-stroke');
          line.setAttribute('points', binVals[si].map(
            function (v, i) {
              return X(i).toFixed(1) + ',' + Y(v || 0).toFixed(1);
            }).join(' '));
          svg.appendChild(line);
        });
      }
      /* Floating tooltip overlay (Jer 2026-12-23): the old
         in-flow readout below the graph grew the bottom-settled
         graph block on hover, popping the graph up, and again
         as values changed under a stationary pointer. The tip
         is absolutely positioned inside a relative box around
         the svg, so showing/hiding/resizing it can never move
         the graph or the legend above it. */
      var box = el('div', 'iol-diag-graph-box');
      var cross = document.createElementNS(
        'http://www.w3.org/2000/svg', 'line');
      cross.setAttribute('y1', 0); cross.setAttribute('y2', H);
      cross.setAttribute('class', 'iol-diag-graph-cross');
      cross.style.display = 'none';
      svg.appendChild(cross);
      var tip = el('div', 'iol-diag-graph-tip');
      tip.id = 'iol-diag-tip-' +
        title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      tip.setAttribute('role', 'status');
      tip.style.display = 'none';
      svg.setAttribute('aria-describedby', tip.id);
      var inspect = -1;
      function hideTip(clearState) {
        tip.style.display = 'none';
        cross.style.display = 'none';
        if (clearState) delete diagGraphInspect[title];
      }
      function showTip(i, anchor) {
        if (i < 0 || i >= n) { hideTip(true); return; }
        inspect = i;
        anchor = anchor || {};
        diagGraphInspect[title] = { index: i,
          clientX: anchor.clientX, clientY: anchor.clientY,
          keyboard: !!anchor.keyboard };
        var when = pts[bins[i]] && pts[bins[i]].time
          ? fmtTime(new Date(pts[bins[i]].time)) : '';
        var lines = series.map(function (s, si) {
          return { label: s.label, v: binVals[si][i] || 0,
            color: s.color, opacity: s.opacity };
        }).filter(function (r) { return r.v > 0; });
        tip.textContent = '';
        tip.appendChild(el('div', 'iol-diag-graph-tip-head',
          when || title));
        if (lines.length) {
          lines.forEach(function (r) {
            var row = el('div', 'iol-diag-graph-tip-row');
            var dot = el('span', 'iol-diag-graph-tip-dot');
            dot.style.background = r.color;
            if (r.opacity != null) dot.style.opacity = r.opacity;
            row.appendChild(dot);
            row.appendChild(document.createTextNode(
              r.label + ' ' + r.v));
            tip.appendChild(row);
          });
        } else {
          tip.appendChild(el('div', 'iol-diag-graph-tip-row',
            'No activity'));
        }
        cross.setAttribute('x1', X(i).toFixed(1));
        cross.setAttribute('x2', X(i).toFixed(1));
        cross.style.display = '';
        tip.style.display = 'block';
        /* Anchor near the cursor/inspected point, clamped
           inside the box; keyboard inspection has no cursor,
           so it anchors deterministically at the point's x
           and the top of the graph. */
        var rect = box.getBoundingClientRect();
        var boxW = rect.width || 300, boxH = rect.height || H;
        var px = n < 2 ? 0 : (i / (n - 1)) * boxW;
        var tipW = tip.offsetWidth || 180;
        var tipH = tip.offsetHeight || 40;
        var left = px + 10;
        if (left + tipW > boxW - 4) left = px - tipW - 10;
        left = Math.max(4, Math.min(left,
          Math.max(4, boxW - tipW - 4)));
        var top = 4;
        if (!anchor.keyboard && anchor.clientY != null) {
          var py = anchor.clientY - rect.top;
          top = py - tipH - 10;
          if (top < 4) top = py + 14;
          top = Math.max(4, Math.min(top,
            Math.max(4, boxH - tipH - 4)));
        }
        tip.style.left = left.toFixed(0) + 'px';
        tip.style.top = top.toFixed(0) + 'px';
      }
      function pick(clientX, clientY) {
        var rect = svg.getBoundingClientRect();
        if (!rect.width) return;
        var frac = (clientX - rect.left) / rect.width;
        showTip(Math.max(0, Math.min(n - 1,
          Math.round(frac * (n - 1)))),
          { clientX: clientX, clientY: clientY });
      }
      svg.addEventListener('mousemove', function (e) {
        pick(e.clientX, e.clientY);
      });
      svg.addEventListener('mouseleave', function () {
        hideTip(true);
      });
      svg.addEventListener('touchstart', function (e) {
        if (e.touches && e.touches[0])
          pick(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      svg.addEventListener('touchmove', function (e) {
        if (e.touches && e.touches[0])
          pick(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      svg.addEventListener('blur', function () {
        var saved = diagGraphInspect[title];
        if (saved && saved.keyboard) hideTip(true);
      });
      svg.addEventListener('keydown', function (e) {
        var kb = { keyboard: true };
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          showTip(Math.max(0, Math.min(n - 1,
            (inspect < 0 ? n - 1 : inspect) +
            (e.key === 'ArrowRight' ? 1 : -1))), kb);
        } else if (e.key === 'Home') {
          e.preventDefault(); showTip(0, kb);
        } else if (e.key === 'End') {
          e.preventDefault(); showTip(n - 1, kb);
        } else if (e.key === 'Escape') hideTip(true);
      });
      box.appendChild(svg);
      box.appendChild(tip);
      wrap.appendChild(box);
      /* Restore inspection across the per-tick rebuild only
         if the pointer is still over this graph (or keyboard
         focus was lost to the rebuild), so the tooltip tracks
         changing data in place instead of vanishing/popping. */
      var savedInspect = diagGraphInspect[title];
      if (savedInspect) {
        inspect = Math.max(0, Math.min(n - 1, savedInspect.index));
        var restore = function () {
          if (!wrap.isConnected) return;
          if (savedInspect.keyboard) {
            if (document.activeElement === document.body ||
                document.activeElement === svg) {
              try { svg.focus({ preventScroll: true }); }
              catch (e) { svg.focus(); }
              showTip(inspect, { keyboard: true });
            } else delete diagGraphInspect[title];
          } else if (savedInspect.clientX != null &&
              document.elementFromPoint &&
              box.contains(document.elementFromPoint(
                savedInspect.clientX, savedInspect.clientY))) {
            showTip(inspect, { clientX: savedInspect.clientX,
              clientY: savedInspect.clientY });
          } else delete diagGraphInspect[title];
        };
        if (window.requestAnimationFrame)
          window.requestAnimationFrame(restore);
        else setTimeout(restore, 0);
      }
      return wrap;
    }
    function diagValues(history, pickFn) {
      return arr(history).map(function (h) {
        return pickFn(h.diag || {}) || 0;
      });
    }
    var DIAG_HELP = {
      fanotify: 'Fanotify is the Linux kernel mechanism I/O Lens ' +
        'uses to watch file activity on each mount. These counters ' +
        'show whether that watching is keeping up: anything above ' +
        'zero here means some activity may have been missed or ' +
        'filtered, so file attribution can be incomplete.',
      overflows: 'Times the kernel event queue filled up before ' +
        'I/O Lens could drain it this window. Overflowed events ' +
        'are lost, so some file activity in that window will not ' +
        'be attributed. Occasional small counts during bursts ' +
        'are survivable; steady overflows mean attribution is ' +
        'missing real activity.',
      dropped: 'Events the kernel reported with no user process ' +
        'attached (process id 0), usually activity from inside ' +
        'the kernel itself. They cannot be blamed on a program, ' +
        'so I/O Lens counts and discards them instead of ' +
        'inventing a source.',
      noise: 'Mount-root polling by Unraid itself (the web ' +
        'interface and the share filesystem checking that mounts ' +
        'are alive). I/O Lens filters this out of the file ' +
        'tables so it does not look like real file activity; ' +
        'the count is shown here so the filtering is visible.',
      events: 'Coalesced fanotify events seen on each mount this ' +
        'window. The kernel merges rapid repeat events, so this ' +
        'ranks where activity is happening rather than counting ' +
        'exact operations or bytes. The graph shows the same ' +
        'counts per window over the last 60 minutes.',
      metadata: 'Rename, create, and delete events captured this ' +
        'window, counted by type. These come from a separate ' +
        'kernel watch on the array and pool mounts. The graph ' +
        'shows counts by type per window over the last 60 ' +
        'minutes; a rename spike usually means files are being ' +
        'moved or reorganized.',
      metaMounts: 'Mounts where the rename/create/delete watch ' +
        'is active. Share mounts cannot carry this watch, so ' +
        'only array disks and pools appear here.',
      mounts: 'Every mount I/O Lens watches for file activity. ' +
        'watch=filesystem means the kernel watch covers the whole ' +
        'filesystem; watch=mount is the narrower fallback covering ' +
        'just that mount point, which can miss activity arriving ' +
        'through other paths. metadata= shows the separate ' +
        'rename/create/delete watch on array and pool mounts; ' +
        'metadata=n/a on the share layer (/mnt/user) is expected, ' +
        'because the share filesystem cannot carry that watch — ' +
        'renames are still caught on the underlying disks. A ' +
        'degraded note means a watch fell back or failed, so ' +
        'attribution for that mount may be partial; the note ' +
        'says what happened.'
    };
    function renderDiagnostics(snap) {
      diagHolder.textContent = '';
      diagHelpSeq = 0;
      var grid = el('div', 'iol-diag-grid');
      var plug = diagGroup('Plugin');
      diagRow(plug._body, 'Version',
        pluginVersion() ? 'v' + pluginVersion() : 'unknown');
      var diagFacts = snapshotFacts(snap);
      diagRow(plug._body, 'Snapshot time',
        fmtInstant(snap.time) + ' · UTC ' +
        fmtInstantUTC(snap.time));
      diagRow(plug._body, 'Correlation ID',
        diagFacts.correlation_id +
        (diagFacts.correlation_legacy ? ' (legacy)' : ''));
      diagRow(plug._body, 'Boot epoch / sequence',
        (diagFacts.boot_epoch || '—') + ' / ' +
        (diagFacts.sequence === null
          ? '—' : diagFacts.sequence));
      /* Mounts watched/degraded lives inside the Plugin box
         (Jer 2026-12-23): version on top, mounts subsection
         below, instead of a separate mostly-empty grid box. */
      var mountBody = diagSubgroup(plug,
        'Mounts (watched / degraded)', DIAG_HELP.mounts);
      var mountRows = arr(snap.mounts);
      if (mountRows.length) {
        mountRows.forEach(function (m) {
          diagChip(mountBody, m.path + ' [' + (m.class || '?') +
            ' -> ' + (m.logical || '?') + '] watch=' + m.watch +
            ' metadata=' + (m.metadata || 'n/a') +
            (m.degraded ? ' — ' + m.degraded : ''),
            DIAG_HELP.mounts);
        });
      } else {
        mountBody.appendChild(el('span', 'iol-diag-none',
          'No mounts watched. Array stopped? The daemon keeps ' +
          'checking and will pick mounts up when they appear.'));
      }
      grid.appendChild(plug);
      var fan = diagGroup('Fanotify', DIAG_HELP.fanotify);
      diagRow(fan._body, 'Overflows', snap.overflows || 0,
        DIAG_HELP.overflows);
      diagRow(fan._body, 'Dropped (kernel-context)',
        snap.dropped_pid0 || 0, DIAG_HELP.dropped);
      diagRow(fan._body, 'System noise (mount-root polling)',
        snap.system_noise || 0, DIAG_HELP.noise);
      if (snap.sampled_dropped) diagRow(fan._body,
        'Sampled out at aggregation cap', snap.sampled_dropped);
      if (snap.processes_truncated) diagRow(fan._body,
        'Process rows truncated', snap.processes_truncated);
      if (snap.smb_truncated) diagRow(fan._body,
        'SMB rows truncated', snap.smb_truncated);
      /* Graph is a direct flex child of the group (not the
         wrapping text body) so margin-top:auto settles it at
         the bottom of the box. */
      fan.appendChild(diagGraph('Fanotify counters',
        snap.history, [
          { label: 'Overflows', color: colors.graphWrite,
            values: diagValues(snap.history, function (d) {
              return d.overflows; }) },
          { label: 'Dropped',
            color: diskColor(colors.write, 2).color,
            opacity: diskColor(colors.write, 2).opacity,
            values: diagValues(snap.history, function (d) {
              return d.dropped_pid0; }) },
          { label: 'System noise', color: colors.graphRead,
            values: diagValues(snap.history, function (d) {
              return d.system_noise; }) }
        ], DIAG_HELP.fanotify));
      grid.appendChild(fan);
      var overflowRows = arr(snap.overflow);
      if (overflowRows.length) {
        var ov = diagGroup('Aggregation overflow (20k cap)');
        diagRow(ov._body, 'Refused events', snap.sampled_dropped || 0);
        overflowRows.slice(0, 50).forEach(function (o) {
          diagChip(ov._body, (o.disk || 'unknown') + ' · ' +
            (o.process || (o.pid ? 'pid ' + o.pid : 'other')) +
            (o.dir ? ' · ' + o.dir : '') + ' · ' + o.events +
            ' events (\u2191' + (o.reads || 0) + ' \u2193' +
            (o.writes || 0) + ' open ' + (o.opens || 0) + ') · ' +
            (o.distinct_lower_bound ? 'at least ' : '') +
            (o.distinct_refused || 0) + ' distinct refused');
        });
        if (overflowRows.length > 50) diagRow(ov._body,
          'Overflow groups shown', '50 of ' + overflowRows.length);
        grid.appendChild(ov);
      }
      var ev = snap.events_by_mount || {};
      var evKeys = Object.keys(ev).sort(naturalCmp);
      var evGroup = diagGroup('Events by mount (this window)',
        DIAG_HELP.events);
      if (evKeys.length) {
        evKeys.forEach(function (k) {
          diagChip(evGroup._body, k + ' = ' + ev[k], DIAG_HELP.events);
        });
      } else {
        evGroup._body.appendChild(el('span', 'iol-diag-none',
          'No events this window.'));
      }
      var mountKeys = {};
      arr(snap.history).forEach(function (h) {
        Object.keys((h.diag || {}).events || {}).forEach(
          function (k) { mountKeys[k] = true; });
      });
      evKeys.forEach(function (k) { mountKeys[k] = true; });
      evGroup.appendChild(diagGraph('Events by mount',
        snap.history,
        Object.keys(mountKeys).sort(naturalCmp).map(
          function (k, i) {
            var c = diskColor(colors.read, i);
            return { label: k, color: c.color, opacity: c.opacity,
              values: diagValues(snap.history, function (d) {
                return (d.events || {})[k]; }) };
          }), DIAG_HELP.events));
      grid.appendChild(evGroup);
      var meta = diagGroup('Metadata', DIAG_HELP.metadata);
      var mounts = arr(snap.metadata_mounts).slice().sort(naturalCmp);
      diagRow(meta._body, 'Mounts watched',
        mounts.length ? mounts.join(', ') : 'none',
        DIAG_HELP.metaMounts);
      var mc = snap.metadata_counts || {};
      var mcKeys = Object.keys(mc).sort(naturalCmp);
      diagRow(meta._body, 'Events this window',
        mcKeys.length
          ? mcKeys.map(function (k) { return k + ' = ' + mc[k]; })
              .join(', ')
          : 'none', DIAG_HELP.metadata);
      var typeKeys = {};
      arr(snap.history).forEach(function (h) {
        Object.keys((h.diag || {}).metadata || {}).forEach(
          function (k) { typeKeys[k] = true; });
      });
      mcKeys.forEach(function (k) { typeKeys[k] = true; });
      meta.appendChild(diagGraph('Metadata events',
        snap.history,
        Object.keys(typeKeys).sort(naturalCmp).map(
          function (k, i) {
            var c = diskColor(colors.write, i);
            return { label: k, color: c.color, opacity: c.opacity,
              values: diagValues(snap.history, function (d) {
                return (d.metadata || {})[k]; }) };
          }), DIAG_HELP.metadata));
      grid.appendChild(meta);
      var other = diagGroup('Non-array devices');
      var others = arr(snap.other_disks).slice().sort(function (a, b) {
        return naturalCmp(a.device, b.device);
      });
      arr(snap.disks).forEach(function (d) {
        arr(d.members).forEach(function (mem) {
          diagChip(other._body, d.device + ' member ' + mem.device +
            ' \u2191' + fmtMBs(mem.read_mbs) + ' \u2193' +
            fmtMBs(mem.write_mbs) + ' MB/s');
        });
      });
      if (others.length) {
        others.forEach(function (d) {
          diagChip(other._body, d.device + ' \u2191' +
            fmtMBs(d.read_mbs) + ' \u2193' + fmtMBs(d.write_mbs) +
            ' MB/s');
        });
      } else if (!other._body.children.length) {
        other._body.appendChild(el('span', 'iol-diag-none',
          'None reported.'));
      }
      grid.appendChild(other);
      diagHolder.appendChild(grid);
      diagHolder.appendChild(el('p', 'iol-diag-note',
        'Attribution: disk bytes with no file row above are ' +
        'parity / scrub / metadata / unattributed activity \u2014 the ' +
        'disk strip is the ground truth.'));
      return diagHolder.querySelectorAll(
        '.iol-diag-row, .iol-diag-chip').length;
    }
    function render(snap) {
      lastSnap = snap;
      /* Freeze poll visual updates while a cell menu /
         row picker is open: rerendering tables replaces
         its row and would dismiss it before a tap lands.
         Scroll/outside/action still close it; data catches
         up on the next poll after close. */
      if (document.body && document.body.classList &&
          document.body.classList.contains(
            'iol-cell-menu-open')) return;
      var snapFacts = stampLiveRows(snap);
      if (daemonState !== 'running') setDaemonState('running');
      if (snap.window_sec) {
        runningWindow = +snap.window_sec;
        updateRestartNotice();
      }
      var age = (Date.now() - new Date(snap.time).getTime()) / 1000;
      var stale = age > Math.max(10, (snap.window_sec || 2) * 4);
      status.textContent = 'Snapshot ' + fmtTime(snap.time) +
        ' · window ' + (+snap.window_sec || 0).toFixed(1) + 's · ' +
        Math.max(0, Math.round(age)) + 's old · correlation ' +
        compactCorrelation(snapFacts.correlation_id,
          snapFacts.correlation_legacy);
      status.title = 'Capture window: ' +
        fmtInstantUTC(snapFacts.window_start_utc) + ' → ' +
        fmtInstantUTC(snapFacts.window_end_utc) +
        '\nCorrelation ID: ' + snapFacts.correlation_id +
        (snapFacts.correlation_legacy
          ? ' (legacy fallback)' : '') +
        '\nDisplay time zone: ' + displayZoneName();
      status.classList.toggle('iol-warn', stale);
      if (stale) status.textContent += ' — stale, is the daemon running?';
      var arrayText = arrayOperationText(snap);
      if (arrayText) lastArrayText = arrayText;
      else if (!stale) lastArrayText = '';
      maybeFetchSnapExtended(snap);
      drawSnapGraph(snap);
      if (snapshotSelection) {
        /* Capture continues live. Explicit ranges/captures
         * keep their fixed absolute term until CLEAR / LIVE,
         * sliding left as the domain advances. Element-only
         * filters have no time term, so they re-query over
         * the sliding available domain on this poll cadence
         * (Pause freezes them). */
        paintData(snap);
        updateRetainedExplorerState(snap);
        maybeLiveRefreshElementSelection();
        return;
      }
      renderDisks(snap);
      if (retainedExplorer.graphColorKey !==
          colors.read + '|' + colors.write + '|' +
          colors.graphRead + '|' + colors.graphWrite + '|' +
          colors.preset) {
        drawRetainedGraph();
      }
      paintData(snap);
      updateRetainedExplorerState(snap);
      var mText = moverText(snap);
      if (mText) {
        lastMoverText = mText;
        lastMoverAt = new Date(snap.time);
        paintMover(mText, stale, lastMoverAt);
      } else if (stale && lastMoverText) {
        paintMover(lastMoverText, true, lastMoverAt);
      } else {
        lastMoverText = '';
        lastMoverAt = null;
        paintMover('', false, null);
      }
      renderRows(readsTable, arr(snap.reads).slice().sort(rowSort),
        function (r) { return fileRowKey(r, 'read'); },
        'No reads attributed in this window.');
      var liveWriteRows =
        moverRows(snap).concat(arr(snap.writes).slice().sort(rowSort)
          .filter(function (r) {
            return !moverRows(snap).some(function (m) {
              return fileRowKey(m, 'write') ===
                fileRowKey(r, 'write');
            });
          }));
      renderRows(writesTable, liveWriteRows,
        function (r) { return fileRowKey(r, 'write'); },
        'No writes attributed in this window.');
      var liveByDiskCount = renderByDisk(snap);
      var metaRows = arr(snap.metadata);
      setTableColumns(metaTable, metaColumns(metaRows.some(
        function (m) { return m.type === 'rename'; })));
      renderRows(metaTable, metaRows.slice().sort(
          function (a, b) {
            var d = (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0);
            if (d) return d;
            return naturalCmp(
              (a.type || '') + '|' + (a.old || a.path || a.new || ''),
              (b.type || '') + '|' + (b.old || b.path || b.new || ''));
          }),
        function (m) {
          return m.type + '|' + (m.old || '') + '|' + (m.new || '') +
            '|' + (m.path || '') + '|' + (m.disk || '') + '|' +
            (m.source || '') + '|' + (m.aggregate ? 'aggregate' : '');
        },
        'No renames, creates, or deletes captured yet.');
      var liveProcRows = arr(snap.processes).slice().sort(
          function (a, b) {
            var d = ((b.read_mbs || 0) + (b.write_mbs || 0)) -
                    ((a.read_mbs || 0) + (a.write_mbs || 0));
            if (d) return d;
            var c = naturalCmp(a.comm || '', b.comm || '');
            return c || ((a.pid || 0) - (b.pid || 0));
          });
      renderRows(procTable, liveProcRows,
        function (p) {
          return (p.comm || '') + '|pid' + p.pid + '|' +
            (p.aggregate ? 'aggregate' : '');
        },
        'No process byte activity in this window.');
      var liveSmbRows = arr(snap.smb_open).slice().sort(
          function (a, b) {
            var c = naturalCmp(a.rel || '', b.rel || '');
            if (c) return c;
            return ((a.pid || 0) - (b.pid || 0)) ||
              naturalCmp(a.access || '', b.access || '');
          });
      renderRows(smbTable, liveSmbRows,
        function (f) {
          return [f.rel || '', f.share || '', f.client || '',
            f.user || '', f.pid || 0, f.access || '',
            f.aggregate ? 'aggregate' : ''].join('|');
        },
        'No SMB files open.');
      renderDiagnostics(snap);
      updateSectionCounts({
        'iol-disks': arr(snap.disks).length,
        'iol-reads': arr(snap.reads).length,
        'iol-writes': liveWriteRows.length,
        'iol-by-disk': liveByDiskCount,
        'iol-metadata': metaRows.length,
        'iol-processes': liveProcRows.length,
        'iol-smb': liveSmbRows.length
      });
      if (!firstSnapshotAnchorDone) {
        firstSnapshotAnchorDone = true;
        /* Tables/graphs just filled in above any deep-link
           target: settle the anchor against the real layout.
           Later polls do not re-arm it. */
        scheduleAnchorScroll(false);
      }
    }

    viewPoller = poller(function (snap) {
        /* Paused deliveries are the shared frozen snapshot:
           render it (it may differ from what this view last
           fetched live). Live polls render as before. */
        render(snap);
      },
      function (err) {
        if (isPaused() && lastSnap) return;
        var detail = err && err.error === 'daemon_not_running'
          ? 'no snapshot file'
          : (err && err.detail) || (err && err.error) || '';
        setDaemonState('stopped', detail);
        if (lastMoverText) {
          paintMover(lastMoverText, true, lastMoverAt);
        } else {
          paintMover('', false, null);
        }
        status.textContent = '⚠️ Daemon not running / waiting for ' +
          'first snapshot' + (detail ? ' (' + detail + ')' : '') + '…';
        status.classList.add('iol-warn');
      }, refreshSec * 1000);
  }

  /* ================= dashboard tile (A2a) ================= */
  // Per-disk LED cells with bottom-up background fill: fill height =
  // the disk's absolute % share of current total I/O, split read
  // (bottom) / write (above) by ratio, in the configured colors.
  // Below: top-4 most active files (reads+writes combined), ranked
  // by coalesced events/s — measured activity, never invented MB/s.
  function initTile(root, opts) {
    if (!root) return; // tile dismissed / not in DOM: no-op, no throw
    root.classList.add('iolens', 'iolens-tile');
    root.textContent = '';
    var totalLine = el('div', 'iol-tile-total', 'Waiting for first snapshot…');
    var leds = el('div', 'iol-leds');
    var filesTable = el('table', 'iol-tile-files');
    var filesBody = el('tbody');
    filesTable.appendChild(filesBody);
    /* The 4-row height reserve lives on this wrapper, not the
       table: min-height on a table is distributed among its
       rows, so 2-3 files stretched to fill the space. Rows
       keep natural height and pack at the top; the empty
       reserve sits below them (Jer, 2026-12-22). */
    var filesWrap = el('div', 'iol-tile-files-wrap');
    /* Array-operation stripe sits where the active-file list
       would normally explain the load (Jer, 2027-01-01):
       parity/rebuild/clear/read-check is the answer, so it
       takes the top row of the file area, above any files. */
    var arrayStripe = el('div', 'iol-tile-array-stripe');
    arrayStripe.style.display = 'none';
    var arrayStripeHead = el('span', 'iol-tile-array-head', 'ARRAY');
    var arrayStripeBody = el('span', 'iol-tile-array-body');
    arrayStripe.appendChild(arrayStripeHead);
    arrayStripe.appendChild(arrayStripeBody);
    arrayStripe.title = 'Unraid array operation: raw-sector ' +
      'load from the md driver, so there are no files to attribute.';
    filesWrap.appendChild(arrayStripe);
    filesWrap.appendChild(filesTable);
    var foot = el('div', 'iol-tile-foot');
    var footNote = el('span', 'iol-tile-note',
      'Ranked by events/s (attributed)');
    var nav = el('span', 'iol-tile-nav');
    /* Single row at native dashboard link size (1.3rem in CSS);
       wraps naturally if the tile is too narrow. */
    [['Full page', ''], ['Reads', '#iol-reads'],
     ['Writes', '#iol-writes'], ['By disk', '#iol-by-disk'],
     ['Processes', '#iol-processes'], ['SMB', '#iol-smb'],
     ['Diagnostics', '#iol-diagnostics'],
     ['History', '#iol-history'],
     ['Support', '#iol-support']
    ].forEach(function (pair, i) {
      if (i) nav.appendChild(document.createTextNode(' · '));
      var a = el('a', '', pair[0]);
      a.href = FULL_URL + pair[1];
      if (opts && opts.overview &&
          /[?&]popout=overview(?:&|$)/.test(location.search)) {
        /* In the Overview pop-out, footer links tie back to
           the full page in a named window instead of turning
           the minimal widget window into the full page. */
        a.target = 'iolens-full-page';
        a.rel = 'opener';
      }
      nav.appendChild(a);
    });
    footNote.style.display = 'none';
    foot.appendChild(footNote);
    foot.appendChild(nav);
    var idleLine = el('div', 'iol-tile-idle');
    idleLine.style.display = 'none';
    var idleText = el('span');
    idleLine.title = 'Last disk activity above the idle ' +
      'threshold, and which disk it was on.';
    idleLine.appendChild(idleText);
    /* Collapsed daemon-down line, same footprint as idle: warning,
       short reason, Settings link. No empty LED/file box. */
    var errorLine = el('div', 'iol-tile-idle iol-tile-error');
    errorLine.style.display = 'none';
    var errorText = el('span');
    var errorLink = el('a', '', 'Settings');
    errorLink.href = FULL_URL + '#iol-settings';
    errorLine.appendChild(errorText);
    errorLine.appendChild(document.createTextNode(' · '));
    errorLine.appendChild(errorLink);
    root.appendChild(totalLine);
    root.appendChild(leds);
    root.appendChild(filesWrap);
    root.appendChild(foot);
    root.appendChild(idleLine);
    root.appendChild(errorLine);
    loadConfig(root, null);
    /* Shared view refresh (localStorage, set on the full page):
       governs this tile / Main summary too. Watch it once a second
       so pause/resume/rate changes reach an already-open dashboard;
       the poller interval is updated in place. Paused state is
       shown in the summary/total/idle lines, never a dead tile. */
    var refreshSec = storedRefreshSec();
    var summaryBase = '', totalBase = '', idleBase = '', errorBase = '';
    var totalError = false;
    var tilePoller = null;
    function paintPaused() {
      var paused = refreshSec === 0;
      root.classList.toggle('iol-paused', paused);
      var fz = paused ? loadFrozen() : null;
      var suffix = paused ? ' · paused' + (fz && fz.pausedAt
        ? ' at ' + fmtTime(new Date(fz.pausedAt)) : '') : '';
      var summaryEl = document.getElementById('iolens-tile-summary');
      if (summaryEl && summaryBase) {
        summaryEl.textContent = summaryBase + suffix;
      }
      if (totalBase) {
        totalLine.textContent = totalBase + (paused ? suffix
          : (totalError ? ' — retrying…' : ''));
      }
      if (idleBase) idleText.textContent = idleBase + suffix;
      if (errorBase) errorText.textContent = errorBase + suffix;
    }
    setInterval(function () {
      var sec = storedRefreshSec();
      if (sec === refreshSec) return;
      refreshSec = sec;
      if (tilePoller) tilePoller.setIntervalMs(sec * 1000);
      paintPaused();
    }, 1000);

    var cells = {}, fileRows = {}, lastActive = null;
    /* Many-disk tile (2026.12.24c): LED cells wrap instead of
       overflowing a dashboard column. Above 12 disks the strip
       collapses to the first 11 plus a +N aggregate cell; the
       button expands every disk (wrapped) and collapses again.
       Expanded state survives polls. */
    var ledsExpanded = false;
    var moreCell = el('button', 'iol-led iol-led-more');
    moreCell.type = 'button';
    moreCell.style.display = 'none';
    moreCell.addEventListener('click', function () {
      ledsExpanded = !ledsExpanded;
      if (lastTileSnap) renderDisks(lastTileSnap, lastTileTotal);
    });
    var lastTileSnap = null, lastTileTotal = 0;
    /* Idle collapse is bytes-based, not row-based: directory browsing
       generates file events at ~0 MB/s and must not keep the tile
       expanded/churning. Enter idle at <=0.1 MB/s total, leave only
       above 0.25 MB/s (hysteresis, so it doesn't flap at the edge). */
    var IDLE_ENTER_MBS = 0.1, IDLE_EXIT_MBS = 0.25, idleMode = false;
    /* Live summary in the native tile subtitle position (dashboard
       header row), so the folded tile still says what's happening.
       Absent on the Main tab, where initTile is reused. */
    var summary = document.getElementById('iolens-tile-summary');

    function cellFor(d) {
      var c = cells[d.device];
      if (c) return c;
      c = el('div', 'iol-led');
      c._fillR = el('div', 'iol-fill iol-fill-r');
      c._fillW = el('div', 'iol-fill iol-fill-w');
      var inner = el('div', 'iol-led-inner');
      c._name = el('div', 'iol-led-name', d.device);
      var lights = el('div', 'iol-lights');
      c._dotR = el('span', 'iol-dot iol-dot-r');
      c._dotW = el('span', 'iol-dot iol-dot-w');
      lights.appendChild(c._dotR); lights.appendChild(c._dotW);
      c._pct = el('div', 'iol-led-pct', '0%');
      c._sub = el('div', 'iol-led-sub');
      c._subR = el('span', 'iol-sub-r', '↑0');
      c._subW = el('span', 'iol-sub-w', '↓0');
      c._sub.appendChild(c._subR); c._sub.appendChild(c._subW);
      inner.appendChild(c._name); inner.appendChild(lights);
      inner.appendChild(c._pct); inner.appendChild(c._sub);
      c.appendChild(c._fillR); c.appendChild(c._fillW); c.appendChild(inner);
      cells[d.device] = c;
      return c;
    }
    function dotState(dot, v) {
      dot.classList.toggle('iol-on', v > 0.005);
      dot.classList.toggle('iol-dim', v > 0.005 && v < 10);
    }
    function renderDisks(snap, total) {
      lastTileSnap = snap; lastTileTotal = total;
      var disks = arr(snap.disks).slice().sort(diskSort);
      var seen = {};
      var collapsed = disks.length > 12 && !ledsExpanded;
      var visible = collapsed ? disks.slice(0, 11) : disks;
      var hidden = collapsed ? disks.slice(11) : [];
      visible.forEach(function (d, i) {
        seen[d.device] = true;
        var c = cellFor(d);
        c.style.display = '';
        if (leds.children[i] !== c) leds.insertBefore(c, leds.children[i] || null);
        var r = +d.read_mbs || 0, w = +d.write_mbs || 0;
        var rH = total > 0 ? 100 * r / total : 0;
        var wH = total > 0 ? 100 * w / total : 0;
        c._fillR.style.height = rH + '%';
        c._fillW.style.height = wH + '%';
        c._fillW.style.bottom = rH + '%';
        dotState(c._dotR, r); dotState(c._dotW, w);
        c._pct.textContent = (total > 0
          ? Math.round(100 * (r + w) / total) : 0) + '%';
        c._subR.textContent = '↑' + fmtCompact(r);
        c._subW.textContent = '↓' + fmtCompact(w);
        c.title = d.device + ': \u2191 read (up off the disk) ' +
          fmtMBs(r) + ' MB/s, \u2193 write (down onto the disk) ' +
          fmtMBs(w) + ' MB/s, ' + Math.round(d.util_pct || 0) + '% util';
      });
      disks.forEach(function (d) { seen[d.device] = true; });
      Object.keys(cells).forEach(function (k) {
        if (!seen[k]) { cells[k].remove(); delete cells[k]; }
        else if (collapsed && visible.every(function (d) {
          return d.device !== k; })) cells[k].style.display = 'none';
      });
      if (disks.length > 12) {
        var hr = hidden.reduce(function (a, d) {
          return a + (+d.read_mbs || 0); }, 0);
        var hw = hidden.reduce(function (a, d) {
          return a + (+d.write_mbs || 0); }, 0);
        moreCell.style.display = '';
        moreCell.textContent = ledsExpanded ? 'Show less'
          : '+' + hidden.length + ' more · ' +
            (total > 0 ? Math.round(100 * (hr + hw) / total) : 0) +
            '% · ↑' + fmtCompact(hr) + ' ↓' + fmtCompact(hw);
        moreCell.title = ledsExpanded
          ? 'Collapse the disk strip'
          : 'Show all ' + disks.length + ' disks (' +
            hidden.map(function (d) { return d.device; }).join(', ') +
            ')';
        moreCell.setAttribute('aria-expanded',
          ledsExpanded ? 'true' : 'false');
        moreCell.setAttribute('aria-label', moreCell.title);
        leds.appendChild(moreCell);
      } else {
        moreCell.style.display = 'none';
        if (moreCell.parentNode) moreCell.remove();
      }
      return disks;
    }
    function topFiles(snap) {
      var byKey = {};
      arr(snap.reads).concat(arr(snap.writes)).forEach(function (r) {
        var key = fileRowKey(r);
        var cur = byKey[key];
        if (!cur || (r.reads + r.writes) > (cur.reads + cur.writes)) {
          byKey[key] = r;
        }
      });
      var rows = Object.keys(byKey).map(function (k) { return byKey[k]; })
        .sort(rowSort);
      var mRows = moverRows(snap).filter(function (m) {
        return !byKey[fileRowKey(m, 'write')];
      });
      if (mRows.length) rows = rows.slice(0, 4 - mRows.length)
        .concat(mRows);
      return rows.slice(0, 4);
    }
    function renderFiles(snap) {
      var rows = topFiles(snap);
      var win = +snap.window_sec || 2;
      var seen = {};
      rows.forEach(function (r, i) {
        var rowKey = fileRowKey(r);
        seen[rowKey] = true;
        var tr = fileRows[rowKey];
        if (!tr) {
          tr = el('tr');
          tr._badge = el('span', 'iol-badge');
          var tdB = el('td'); tdB.appendChild(tr._badge);
          tr._name = el('td', 'iol-tile-name');
          tr._disk = el('td', 'iol-tile-disk');
          tr._src = el('td', 'iol-tile-src');
          tr._rate = el('td', 'iol-tile-rate');
          tr.appendChild(tdB); tr.appendChild(tr._name);
          tr.appendChild(tr._disk); tr.appendChild(tr._src);
          tr.appendChild(tr._rate);
          fileRows[rowKey] = tr;
        }
        if (filesBody.children[i] !== tr) {
          filesBody.insertBefore(tr, filesBody.children[i] || null);
        }
        // #1 by ev/s is bold only — same size/height as every row.
        tr.classList.toggle('iol-tile-top', i === 0);
        var isRead = !r.mover && (r.reads || 0) >= (r.writes || 0);
        tr._badge.textContent = isRead ? 'R' : 'W';
        tr._badge.className = 'iol-badge ' +
          (isRead ? 'iol-badge-r' : 'iol-badge-w');
        tr._name.textContent = (r.dir ? '📁 ' : '') + shortPath(r.rel);
        tr._name.title = redactedTitle(r.rel);
        tr._disk.textContent = arr(r.disks).join(', ') || '—';
        tr._src.textContent = arr(r.sources).join(', ') || '—';
        tr._src.title = tr._src.textContent;
        var evs = ((r.reads || 0) + (r.writes || 0)) / win;
        tr._rate.textContent = r.mover
          ? '~' + fmtMBs(r.moverRate || 0) + ' MB/s'
          : (evs >= 10 ? Math.round(evs) : evs.toFixed(1)) + ' ev/s';
        tr._rate.className = 'iol-tile-rate ' + (isRead ? 'iol-r' : 'iol-w');
      });
      Object.keys(fileRows).forEach(function (k) {
        if (!seen[k]) { fileRows[k].remove(); delete fileRows[k]; }
      });
      return rows.length;
    }
    function verPrefix() {
      return pluginVersion() ? 'v' + pluginVersion() + ' · ' : '';
    }
    function quietText(withVersion) {
      return (withVersion ? verPrefix() : '') + 'all disks quiet' + (lastActive
        ? ' · last activity ' + fmtTime(lastActive.time) +
          ' on ' + lastActive.device + ' (' + lastActive.dir +
          ')' : '');
    }
    function setIdle(idle, rowCount) {
      // Ranked-by note only means something with rows under it.
      footNote.style.display =
        (!idle && rowCount > 0) ? '' : 'none';
      leds.style.display = idle ? 'none' : '';
      filesWrap.style.display = idle ? 'none' : '';
      totalLine.style.display = idle ? 'none' : '';
      idleLine.style.display = idle ? '' : 'none';
      errorLine.style.display = 'none';
      if (idle) {
        idleBase = quietText(true);
        paintPaused();
      }
    }
    function setError(text) {
      footNote.style.display = 'none';
      leds.style.display = 'none';
      filesWrap.style.display = 'none';
      totalLine.style.display = 'none';
      idleLine.style.display = 'none';
      errorLine.style.display = '';
      errorBase = text;
      paintPaused();
    }
    tilePoller = poller(function (snap) {
      var disks = arr(snap.disks);
      var readTotal = 0, writeTotal = 0;
      disks.forEach(function (d) {
        readTotal += +d.read_mbs || 0;
        writeTotal += +d.write_mbs || 0;
      });
      var total = readTotal + writeTotal;
      var busiest = disks.slice().sort(function (a, b) {
        return ((+b.read_mbs || 0) + (+b.write_mbs || 0)) -
               ((+a.read_mbs || 0) + (+a.write_mbs || 0));
      })[0];
      if (total > IDLE_ENTER_MBS && busiest) {
        lastActive = {
          time: new Date(snap.time),
          device: busiest.device,
          dir: (busiest.read_mbs || 0) >= (busiest.write_mbs || 0)
            ? 'read' : 'write'
        };
      }
      idleMode = idleMode ? total <= IDLE_EXIT_MBS
                          : total <= IDLE_ENTER_MBS;
      var rowCount = 0;
      if (!idleMode) {
        rowCount = renderFiles(snap);
        renderDisks(snap, total);
      }
      totalError = false;
      errorBase = '';
      var arrayOp = arrayOperationText(snap);
      arrayStripe.style.display = arrayOp ? '' : 'none';
      if (arrayOp) {
        arrayStripeBody.textContent = arrayOp +
          ' — raw-sector array load, no files to attribute';
      }
      totalBase = verPrefix() + fmtMBs(total) + ' MB/s total · % = share ' +
        'of current I/O';
      // Subtitle is the tagline, never a copy of the status
      // line below it (which truncated in the subtitle slot).
      summaryBase = 'why are my disks active?';
      setIdle(idleMode, rowCount);
      paintPaused();
    }, function (err) {
      idleMode = false;
      totalError = true;
      var msg = err && err.error === 'daemon_not_running'
        ? '⚠️ Daemon not running — retrying…'
        : err && err.error === 'timeout'
          ? '⚠️ Daemon not responding (state request timed out) ' +
            '— retrying…'
          : '⚠️ Daemon unreachable — retrying…';
      summaryBase = 'why are my disks active?';
      totalBase = msg;
      setError(msg);
      leds.textContent = ''; cells = {};
      filesBody.textContent = ''; fileRows = {};
    }, refreshSec * 1000);
  }

  /* ================= Main tab summary ================= */
  function initMainSummary(root) {
    // Supported fallback for the Main tab: same compact summary as the
    // tile, with a link through to the full filtered page.
    initTile(root, { noSubtitle: true });
  }

  window.IOLens = {
    shortPath: shortPath,
    presets: PRESETS,
    refreshSteps: REFRESH_STEPS,
    storedRefreshSec: storedRefreshSec,
    initFull: initFull,
    initTile: initTile,
    initMainSummary: initMainSummary
  };
})();
