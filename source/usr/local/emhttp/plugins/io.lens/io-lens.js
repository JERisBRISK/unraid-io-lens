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
 * them that way and never invents per-file MB/s.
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

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function fmtMBs(v) {
    v = +v || 0;
    if (v >= 100) return v.toFixed(0);
    if (v >= 10) return v.toFixed(1);
    if (v > 0) return v.toFixed(2);
    return '0';
  }
  function fmtTime(d) {
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function arr(v) { return Array.isArray(v) ? v : []; }

  /* ---------- copy helpers ---------- */
  var toastTimer = null;
  function toast(root, msg) {
    var t = root.querySelector('.iol-toast');
    if (!t) { t = el('div', 'iol-toast'); root.appendChild(t); }
    t.textContent = msg;
    t.classList.add('iol-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('iol-show'); }, 1400);
  }
  function copyText(root, text) {
    function done() { toast(root, 'Copied'); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); }
      catch (e) { toast(root, 'Copy failed'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  }
  // Event delegation: cell click copies the cell, row button copies the
  // record as TSV, table-corner button copies the whole table as TSV
  // with a provenance/timestamp header.
  function wireCopy(root, getSnapshot) {
    root.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-iol-copy]') : null;
      if (btn) {
        ev.preventDefault(); ev.stopPropagation();
        var kind = btn.getAttribute('data-iol-copy');
        if (kind === 'row') {
          var tr = btn.closest('tr');
          if (tr) copyText(root, rowTSV(tr));
        } else if (kind === 'table') {
          var table = btn.closest('table');
          if (table) copyText(root, tableTSV(table, getSnapshot()));
        }
        return;
      }
      var td = ev.target.closest ? ev.target.closest('td[data-copy]') : null;
      if (td && !window.getSelection().toString()) {
        copyText(root, td.getAttribute('data-copy'));
      }
    });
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
  function rowTSV(tr) { return rowCells(tr).join('\t'); }
  function tableTSV(table, snap) {
    var lines = [];
    var title = table.getAttribute('data-iol-title') || 'I/O Lens';
    var when = snap && snap.time ? new Date(snap.time) : new Date();
    lines.push('# I/O Lens — ' + title + ' — snapshot ' + when.toISOString() +
      (snap ? ' — window ' + (+snap.window_sec || 0).toFixed(1) + 's' : ''));
    var head = [];
    table.querySelectorAll('thead th').forEach(function (th) {
      if (!th.hasAttribute('data-nocopy')) head.push(th.textContent.trim());
    });
    lines.push(head.join('\t'));
    table.querySelectorAll('tbody tr').forEach(function (tr) {
      if (tr.hasAttribute('data-iol-empty')) return;
      lines.push(rowTSV(tr));
    });
    return lines.join('\n');
  }

  /* ---------- table rendering with keyed row reuse ---------- */
  // columns: [{label, num, value(row)->string, copy(row)->string}]
  function makeTable(title, columns) {
    var table = el('table', 'iol-table');
    table.setAttribute('data-iol-title', title);
    var thead = el('thead'), htr = el('tr');
    var corner = el('th'); corner.setAttribute('data-nocopy', '');
    var cb = el('button', 'iol-copybtn', '⧉');
    cb.type = 'button'; cb.title = 'Copy whole table (TSV)';
    cb.setAttribute('data-iol-copy', 'table');
    corner.appendChild(cb); htr.appendChild(corner);
    columns.forEach(function (c) {
      htr.appendChild(el('th', c.num ? 'iol-num' : '', c.label));
    });
    thead.appendChild(htr); table.appendChild(thead);
    table.appendChild(el('tbody'));
    table._iolColumns = columns;
    return table;
  }
  function renderRows(table, rows, keyOf, emptyText) {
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
        var c0 = el('td'); c0.setAttribute('data-nocopy', '');
        var b = el('button', 'iol-copybtn', '⧉');
        b.type = 'button'; b.title = 'Copy row (TSV)';
        b.setAttribute('data-iol-copy', 'row');
        c0.appendChild(b); tr.appendChild(c0);
        columns.forEach(function () { tr.appendChild(el('td')); });
      }
      columns.forEach(function (c, i) {
        var td = tr.children[i + 1];
        var v = c.value(row);
        if (td.textContent !== v) td.textContent = v;
        td.className = (c.num ? 'iol-num ' : '') + (c.cls || '');
        td.setAttribute('data-copy', c.copy ? c.copy(row) : v);
        if (c.title) td.title = c.title(row);
      });
      var ref = tbody.children[idx];
      if (ref !== tr) tbody.insertBefore(tr, ref || null);
    });
    Object.keys(existing).forEach(function (k) {
      if (!seen[k]) existing[k].remove();
    });
  }

  /* ---------- shared column sets ---------- */
  function fileColumns(dir) {
    return [
      { label: 'File (share-relative)', cls: 'iol-path',
        value: function (r) { return (r.dir ? '📁 ' : '') + r.rel; },
        copy: function (r) { return r.rel; } },
      { label: 'Disk(s)', value: function (r) { return arr(r.disks).join(', ') || '—'; } },
      { label: 'Source', value: function (r) { return arr(r.sources).join(', ') || '—'; } },
      { label: dir === 'read' ? 'Read events' : 'Write events', num: true,
        value: function (r) { return String(dir === 'read' ? r.reads : r.writes); } },
      { label: 'Other dir', num: true,
        value: function (r) { return String(dir === 'read' ? r.writes : r.reads); } },
      { label: 'Last seen', num: true,
        value: function (r) {
          return r.last_seen ? fmtTime(new Date(r.last_seen)) : '—';
        } }
    ];
  }
  var procColumns = [
    { label: 'Process', value: function (p) { return p.comm || ('pid ' + p.pid); } },
    { label: 'PID', num: true, value: function (p) { return String(p.pid); } },
    { label: 'Read MB/s', num: true, value: function (p) { return fmtMBs(p.read_mbs); } },
    { label: 'Write MB/s', num: true, value: function (p) { return fmtMBs(p.write_mbs); } },
    { label: 'Block R MB/s', num: true, value: function (p) { return fmtMBs(p.block_read_mbs); } },
    { label: 'Block W MB/s', num: true, value: function (p) { return fmtMBs(p.block_write_mbs); } }
  ];
  var smbColumns = [
    { label: 'Client', value: function (f) { return f.client || '—'; } },
    { label: 'User', value: function (f) { return f.user || '—'; } },
    { label: 'Share', value: function (f) { return f.share || '—'; } },
    { label: 'File (share-relative)', cls: 'iol-path',
      value: function (f) { return f.rel; } },
    { label: 'Access', value: function (f) { return f.access || '—'; } },
    { label: 'PID', num: true, value: function (f) { return String(f.pid); } }
  ];

  /* ---------- sparkline ---------- */
  function sparkline(history, diskName) {
    var W = 140, H = 30;
    var pts = arr(history).map(function (h) {
      var d = (h.disks || {})[diskName];
      return d ? [d[0] || 0, d[1] || 0] : [0, 0];
    });
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', W); svg.setAttribute('height', H);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    if (pts.length < 2) return svg;
    var max = 1;
    pts.forEach(function (p) { max = Math.max(max, p[0], p[1]); });
    [0, 1].forEach(function (series) {
      var line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', series === 0 ? '#2f9e44' : '#e8590c');
      line.setAttribute('stroke-width', '1.5');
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
  function poller(onSnapshot, onError) {
    var stopped = false, timer = null;
    function tick() {
      if (stopped) return;
      if (document.hidden) { timer = setTimeout(tick, POLL_MS); return; }
      fetch(STATE_URL, { cache: 'no-store' })
        .then(function (r) { return r.json().then(function (j) {
          return { ok: r.ok, body: j }; }); })
        .then(function (res) {
          if (stopped) return;
          if (res.ok && res.body && !res.body.error) onSnapshot(res.body);
          else onError(res.body || {});
        })
        .catch(function () { if (!stopped) onError({}); })
        .then(function () { if (!stopped) timer = setTimeout(tick, POLL_MS); });
    }
    tick();
    return { stop: function () { stopped = true; clearTimeout(timer); } };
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

  /* ================= full page ================= */
  function initFull(root) {
    root.classList.add('iolens');
    var params = new URLSearchParams(location.search);
    var wantDisk = params.get('disk') || '';
    var wantDir = params.get('dir') || '';
    var frozen = false, frozenAt = null, lastSnap = null, scrolled = false;
    var expanded = {};
    if (wantDisk) expanded[wantDisk] = true;

    root.textContent = '';
    var toolbar = el('div', 'iol-toolbar');
    var freezeBtn = el('button', '', '❄ Freeze');
    freezeBtn.type = 'button';
    var status = el('span', 'iol-status', 'Waiting for first snapshot…');
    var mainLinksLabel = el('label');
    var mainLinksBox = document.createElement('input');
    mainLinksBox.type = 'checkbox'; mainLinksBox.disabled = true;
    mainLinksLabel.appendChild(mainLinksBox);
    mainLinksLabel.appendChild(document.createTextNode(
      ' Main-page READS/WRITES links (opt-in)'));
    mainLinksLabel.title = 'Adds a small link icon beside READS/WRITES ' +
      'values on the Main page, jumping here filtered to that disk. ' +
      'Off by default; fail-silent if the Main page layout changes.';
    toolbar.appendChild(freezeBtn);
    toolbar.appendChild(status);
    toolbar.appendChild(mainLinksLabel);
    root.appendChild(toolbar);

    var banner = el('div', 'iol-frozen-banner');
    root.appendChild(banner);

    function section(title, prov) {
      root.appendChild(el('h3', '', title));
      if (prov) root.appendChild(el('p', 'iol-prov', prov));
      var holder = el('div');
      root.appendChild(holder);
      return holder;
    }
    var diskHolder = section('Disks',
      'Measured — /proc/diskstats deltas. Sparkline: read (green) / write ' +
      '(orange) MB/s over the daemon history ring.');
    var readsHolder = section('Heaviest reads',
      'Attributed — fanotify/smbstatus join, ranked by coalesced read ' +
      'events in the window (not bytes; see Processes for measured rates).');
    var writesHolder = section('Heaviest writes',
      'Attributed — fanotify/smbstatus join, ranked by coalesced write ' +
      'events in the window (not bytes; see Processes for measured rates).');
    var byDiskHolder = section('By disk',
      'Attributed — same rows grouped by the disk(s) they touched. ' +
      'A directory browse can touch every disk at once.');
    var procHolder = section('Processes',
      'Measured — /proc/<pid>/io deltas for processes seen touching files. ' +
      'Syscall bytes (Read/Write) vs block-device bytes (Block R/W).');
    var smbHolder = section('SMB open files',
      'Measured — smbstatus --json. The reliable client attribution when ' +
      'async SMB writes produce no fanotify accessor event.');
    var diag = el('div', 'iol-diag');
    root.appendChild(diag);

    var readsTable = makeTable('Heaviest reads', fileColumns('read'));
    var writesTable = makeTable('Heaviest writes', fileColumns('write'));
    var procTable = makeTable('Processes', procColumns);
    var smbTable = makeTable('SMB open files', smbColumns);
    readsHolder.appendChild(readsTable);
    writesHolder.appendChild(writesTable);
    procHolder.appendChild(procTable);
    smbHolder.appendChild(smbTable);

    wireCopy(root, function () { return lastSnap; });

    freezeBtn.addEventListener('click', function () {
      frozen = !frozen;
      root.classList.toggle('iol-frozen', frozen);
      freezeBtn.textContent = frozen ? '▶ Resume' : '❄ Freeze';
      if (frozen) {
        frozenAt = new Date();
        updateBanner();
      } else {
        status.textContent = 'Resuming…';
      }
    });
    function updateBanner() {
      if (!frozen) return;
      var behind = Math.round((Date.now() - frozenAt.getTime()) / 1000);
      banner.textContent = '❄ Frozen at ' + fmtTime(frozenAt) + ' — ' +
        behind + 's behind. Collection continues; only this view is paused. ' +
        'Copy actions copy exactly what is shown.';
    }
    setInterval(updateBanner, 1000);

    /* config toggle */
    fetch(CONFIG_URL, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (cfg) {
        mainLinksBox.checked = cfg && cfg.main_links === 'yes';
        mainLinksBox.disabled = false;
      })
      .catch(function () { /* preview / no config endpoint: stay disabled */ });
    mainLinksBox.addEventListener('change', function () {
      var body = new URLSearchParams();
      body.set('main_links', mainLinksBox.checked ? 'yes' : 'no');
      if (CFG.csrf) body.set('csrf_token', CFG.csrf);
      mainLinksBox.disabled = true;
      fetch(CONFIG_URL, { method: 'POST', body: body })
        .then(function (r) { return r.json(); })
        .then(function (res) {
          mainLinksBox.disabled = false;
          if (res && res.ok) toast(root, 'Saved — reload the Main page to apply');
          else { mainLinksBox.checked = !mainLinksBox.checked;
                 toast(root, 'Save failed'); }
        })
        .catch(function () {
          mainLinksBox.disabled = false;
          mainLinksBox.checked = !mainLinksBox.checked;
          toast(root, 'Save failed');
        });
    });

    var diskCards = {}, groups = {};

    function renderDisks(snap) {
      var disks = arr(snap.disks).slice().sort(diskSort);
      var seen = {};
      disks.forEach(function (d) {
        seen[d.device] = true;
        var card = diskCards[d.device];
        if (!card) {
          card = el('div', 'iol-disk');
          card.appendChild(el('div', 'iol-disk-name', d.device));
          card.appendChild(el('div', 'iol-disk-rates'));
          var util = el('div', 'iol-util'); util.appendChild(el('div'));
          card.appendChild(util);
          card.appendChild(el('div', 'iol-spark'));
          if (d.device === wantDisk) card.classList.add('iol-highlight');
          diskCards[d.device] = card;
          diskHolder.classList.add('iol-disks');
          diskHolder.appendChild(card);
        }
        var rates = card.querySelector('.iol-disk-rates');
        rates.textContent = '';
        var r = el('span', 'iol-r', '▼ ' + fmtMBs(d.read_mbs));
        var w = el('span', 'iol-w', ' ▲ ' + fmtMBs(d.write_mbs));
        rates.appendChild(r); rates.appendChild(w);
        rates.appendChild(document.createTextNode(' MB/s'));
        rates.appendChild(el('div', 'iol-disk-sub',
          Math.round((d.read_iops || 0) + (d.write_iops || 0)) + ' IOPS · ' +
          Math.round(d.util_pct || 0) + '% util'));
        card.querySelector('.iol-util > div').style.width =
          Math.min(100, d.util_pct || 0) + '%';
        var spark = card.querySelector('.iol-spark');
        spark.textContent = '';
        spark.appendChild(sparkline(snap.history, d.device));
      });
      Object.keys(diskCards).forEach(function (k) {
        if (!seen[k]) { diskCards[k].remove(); delete diskCards[k]; }
      });
    }

    function renderByDisk(snap) {
      var byDisk = {};
      arr(snap.reads).concat(arr(snap.writes)).forEach(function (row) {
        arr(row.disks).forEach(function (d) {
          (byDisk[d] = byDisk[d] || {})[row.rel] = row;
        });
      });
      var names = Object.keys(byDisk).sort(function (a, b) {
        return diskSort({ device: a }, { device: b });
      });
      var seen = {};
      names.forEach(function (name) {
        seen[name] = true;
        var g = groups[name];
        if (!g) {
          g = el('div', 'iol-group');
          var head = el('button', 'iol-group-head');
          head.type = 'button';
          head.addEventListener('click', function () {
            expanded[name] = !expanded[name];
            g.classList.toggle('iol-open', !!expanded[name]);
            head.textContent = headText(name, g._count || 0);
          });
          var body = el('div', 'iol-group-body');
          var table = makeTable('By disk — ' + name, fileColumns(
            wantDir === 'write' ? 'write' : 'read'));
          body.appendChild(table);
          g.appendChild(head); g.appendChild(body);
          g._head = head; g._table = table;
          if (name === wantDisk) g.classList.add('iol-highlight');
          groups[name] = g;
          byDiskHolder.appendChild(g);
        }
        var rows = Object.keys(byDisk[name]).map(function (k) {
          return byDisk[name][k];
        }).sort(function (a, b) {
          return (b.reads + b.writes) - (a.reads + a.writes);
        });
        g._count = rows.length;
        g.classList.toggle('iol-open', !!expanded[name]);
        g._head.textContent = headText(name, rows.length);
        renderRows(g._table, rows, function (r) { return r.rel; },
          'No attributed files on this disk in the window.');
        if (name === wantDisk && !scrolled) {
          scrolled = true;
          setTimeout(function () {
            g.scrollIntoView({ block: 'center' });
          }, 50);
        }
      });
      Object.keys(groups).forEach(function (k) {
        if (!seen[k]) { groups[k].remove(); delete groups[k]; }
      });
      if (!names.length && !byDiskHolder.querySelector('.iol-empty')) {
        byDiskHolder.appendChild(el('div', 'iol-empty',
          'No attributed file activity in this window.'));
      } else if (names.length) {
        var e = byDiskHolder.querySelector(':scope > .iol-empty');
        if (e) e.remove();
      }
    }
    function headText(name, count) {
      return (expanded[name] ? '▾ ' : '▸ ') + name + ' — ' + count +
        ' file' + (count === 1 ? '' : 's');
    }

    function render(snap) {
      lastSnap = snap;
      var age = (Date.now() - new Date(snap.time).getTime()) / 1000;
      var stale = age > Math.max(10, (snap.window_sec || 2) * 4);
      status.textContent = 'Snapshot ' + fmtTime(new Date(snap.time)) +
        ' · window ' + (+snap.window_sec || 0).toFixed(1) + 's · ' +
        Math.max(0, Math.round(age)) + 's old';
      status.classList.toggle('iol-warn', stale);
      if (stale) status.textContent += ' — stale, is the daemon running?';
      renderDisks(snap);
      renderRows(readsTable, arr(snap.reads),
        function (r) { return r.rel; }, 'No reads attributed in this window.');
      renderRows(writesTable, arr(snap.writes),
        function (r) { return r.rel; }, 'No writes attributed in this window.');
      renderByDisk(snap);
      renderRows(procTable, arr(snap.processes),
        function (p) { return 'pid' + p.pid; },
        'No process byte activity in this window.');
      renderRows(smbTable, arr(snap.smb_open),
        function (f) { return f.rel + '|' + f.pid + '|' + (f.access || ''); },
        'No SMB files open.');
      var ev = snap.events_by_mount || {};
      var evText = Object.keys(ev).sort().map(function (k) {
        return k + '=' + ev[k];
      }).join(' ');
      diag.textContent = 'Diagnostics: fanotify overflows ' +
        (snap.overflows || 0) + ' · dropped (kernel-context) ' +
        (snap.dropped_pid0 || 0) + ' · system noise (mount-root polling) ' +
        (snap.system_noise || 0) + (evText ? ' · events by mount: ' + evText : '') +
        '. Disk bytes with no file row above are parity/scrub/metadata/' +
        'unattributed activity — the disk strip is the ground truth.';
    }

    poller(function (snap) { if (!frozen) render(snap); },
      function (err) {
        if (frozen) return;
        status.textContent = 'Daemon not running / waiting for first ' +
          'snapshot' + (err && err.detail ? ' (' + err.detail + ')' : '') + '…';
        status.classList.add('iol-warn');
      });
  }

  /* ================= dashboard tile ================= */
  function initTile(root) {
    root.classList.add('iolens', 'iolens-tile');
    root.textContent = '';
    var body = el('div');
    body.appendChild(el('div', 'iol-empty', 'Waiting for first snapshot…'));
    root.appendChild(body);
    var link = el('a', '', 'Open I/O Lens →');
    link.href = FULL_URL;
    root.appendChild(link);
    poller(function (snap) {
      body.textContent = '';
      var disks = arr(snap.disks).slice().sort(function (a, b) {
        return (b.read_mbs + b.write_mbs) - (a.read_mbs + a.write_mbs);
      }).slice(0, 4);
      if (!disks.length) {
        body.appendChild(el('div', 'iol-empty', 'No disk data yet.'));
      }
      disks.forEach(function (d) {
        var row = el('div', 'iol-tile-row');
        row.appendChild(el('span', '', d.device));
        var rates = el('span');
        rates.appendChild(el('span', 'iol-r', '▼ ' + fmtMBs(d.read_mbs)));
        rates.appendChild(el('span', 'iol-w', ' ▲ ' + fmtMBs(d.write_mbs)));
        rates.appendChild(document.createTextNode(' MB/s'));
        row.appendChild(rates);
        body.appendChild(row);
      });
      function topFile(rows, label) {
        var r = arr(rows)[0];
        var div = el('div', 'iol-tile-file');
        div.textContent = label + ': ' + (r ? r.rel +
          (arr(r.sources).length ? ' (' + r.sources.join(', ') + ')' : '')
          : '—');
        body.appendChild(div);
      }
      topFile(snap.reads, 'Top read');
      topFile(snap.writes, 'Top write');
    }, function () {
      body.textContent = '';
      body.appendChild(el('div', 'iol-empty',
        'Daemon not running / waiting for first snapshot…'));
    });
  }

  /* ================= Main tab summary ================= */
  function initMainSummary(root) {
    // Supported fallback for the Main page: same compact summary as the
    // tile, with a link through to the full filtered page.
    initTile(root);
  }

  window.IOLens = {
    initFull: initFull,
    initTile: initTile,
    initMainSummary: initMainSummary
  };
})();
