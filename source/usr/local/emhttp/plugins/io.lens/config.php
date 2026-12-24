<?php
/* I/O Lens config endpoint.
 * GET  -> merged config as JSON (defaults from default.cfg).
 * POST -> update whitelisted keys; CSRF token required, validated
 *         against /var/local/emhttp/var.ini. Fails closed.
 *         The token travels as iolens_csrf, NOT csrf_token: Unraid's
 *         local_prepend.php already validates csrf_token on every
 *         POST and then unsets it, so it never reaches this script
 *         (that bug made every save fail with bad_csrf_token).
 *         The JS sends both fields; prepend checks csrf_token, we
 *         check iolens_csrf, so the endpoint stays fail-closed even
 *         outside the Unraid webGui.
 * Config persists on flash: /boot/config/plugins/io.lens/io.lens.cfg
 * (written only on change, per DESIGN.md safety rules).
 *
 * POST action=start_daemon|stop_daemon|restart_daemon (same
 * CSRF checks) starts/stops/restarts our own daemon via its
 * fixed rc script path (start from the daemon-down banner;
 * stop from Settings behind a warning dialog, 2026.12.23p;
 * restart so a changed collection interval takes effect). No user input reaches the
 * command; these are the only execs in this endpoint and are
 * intended, CSRF-gated functionality (see docs/AUDIT.md).
 *
 * POST action=purge_data (2026.12.22u) sends SIGUSR1 to the
 * daemon, clearing all accumulated data (RAM history, live
 * metadata, fid cache, extended-history segments/batch, and
 * the aggregate estimate) without a restart.
 * POST action=purge_extended_history sends SIGUSR2, clearing
 * only extended-history segments, its RAM batch, and queued
 * retained metadata deltas; RAM history, live metadata, fid
 * cache, and the estimate remain. For both, the pid comes
 * from our fixed pidfile and is signalled only if numeric and
 * its argv[0] is exactly our daemon binary (same identity
 * check as rc stop); no user input reaches the signal.
 *
 * POST action=retained_query (feature/extended-history) streams
 * retained-history JSONL segments with an opaque cursor; see
 * iolens_retained_query() for the contract. Read-only, dual CSRF,
 * no path input: the directory comes only from state.json and is
 * strictly validated.
 *
 * POST action=get_file&file=state|config|log|pidfile
 * (2026.12.22x) returns one of our own four files for the
 * Settings file viewer, so users need no terminal to inspect
 * them. `file` is an enum mapped to a fixed path — no path
 * input exists, so no traversal. Read-only, capped at 2 MiB
 * (log returns its tail, others their head) with a truncated
 * flag. Same dual CSRF check; the update lock does NOT gate
 * it (reading during an update is harmless and useful).
 * Contents are what the UI already shows (state.json carries
 * the same filenames/client addresses as the tables), served
 * same-origin to the authenticated webGui session, and the
 * viewer renders via textContent only.
 *
 * Update lock (2026.12.22u): the .plg install/remove blocks
 * create /var/local/emhttp/plugins/io.lens/update.lock before
 * stopping/installing and remove it after daemon start (or
 * with the RAM dir on remove). While a fresh (<10 min) lock
 * exists, start/stop/restart/purge refuse with update_in_progress
 * and GET reports update_in_progress so the UI disables those
 * buttons. The rc script itself ignores the lock, so the
 * installer's own start step is never blocked; this endpoint
 * is the gate. A stale lock (crashed install) expires by age. */
header('Content-Type: application/json');
header('Cache-Control: no-store, no-cache, must-revalidate');

$pluginDir = '/usr/local/emhttp/plugins/io.lens';
$cfgDir = '/boot/config/plugins/io.lens';
$cfgFile = $cfgDir . '/io.lens.cfg';
$updateLock = '/var/local/emhttp/plugins/io.lens/update.lock';
$pidFile = '/var/run/io-lensd.pid';
$daemonBin = '/usr/local/emhttp/plugins/io.lens/io-lensd';

// Fresh update lock = plugin install/remove in progress. Age
// bound (10 min) so a crashed install cannot wedge the buttons.
function iolens_update_in_progress($updateLock) {
    $mtime = @filemtime($updateLock);
    return $mtime !== false && (time() - $mtime) < 600;
}
// Verified daemon pid from our pidfile, or null. Pidfile
// contents are never trusted: numeric only, and argv[0] must
// equal exactly our binary (a reused pid must never be
// signalled). Mirrors daemon_pid() in rc.io.lens.
function iolens_daemon_pid($pidFile, $daemonBin) {
    $raw = @file_get_contents($pidFile);
    if ($raw === false) return null;
    $pid = trim($raw);
    if ($pid === '' || !ctype_digit($pid)) return null;
    $cmdline = @file_get_contents('/proc/' . $pid . '/cmdline');
    if ($cmdline === false) return null;
    $argv0 = explode("\0", $cmdline)[0];
    return $argv0 === $daemonBin ? intval($pid) : null;
}

// Read/write color presets (read, write). The explicit hex values in
// config are authoritative; the preset name is UI selection state.
const IOLENS_PRESETS = [
    'classic'    => ['#4caf7d', '#e8a33d'],
    'colorblind' => ['#56b4e9', '#e69f00'],
    'unraid'     => ['#1abc9c', '#f15a29'],
    'purpleteal' => ['#2dd4bf', '#a78bfa'],
    'mono'       => ['#e8e8e8', '#8a8a8a'],
    'custom'     => [null, null],
];
function iolens_valid_hex($v) {
    // Strict #rrggbb only: anything else is rejected, so a color value
    // can never inject cfg lines or CSS.
    return is_string($v) && preg_match('/^#[0-9a-fA-F]{6}$/', $v)
        ? strtolower($v) : null;
}
// Saved custom color presets (2026.12.23n, Jer): named
// read/write sets the user saves from the Color preset line, shown
// in the preset dropdown. Stored in flash cfg as
// custom_presets_b64: base64url(JSON array of
// {name, read, write}), so a name can never break ini quoting
// or inject cfg lines. GET returns the decoded custom_presets
// array; POST accepts custom_presets as a JSON string and
// validates every entry. Selection state is
// color_preset = 'saved:<base64url(name)>'. Max 12 presets;
// a duplicate name (case-insensitive) overwrites.
const IOLENS_MAX_CUSTOM_PRESETS = 12;
function iolens_sanitize_preset_name($v) {
    if (!is_string($v)) return null;
    $name = preg_replace('/\s+/u', ' ', trim($v));
    if ($name === null || $name === '') return null;
    $len = function_exists('mb_strlen')
        ? mb_strlen($name, 'UTF-8') : strlen($name);
    if ($len < 1 || $len > 40) return null;
    // No control chars or ini/HTML-significant punctuation.
    if (preg_match('/[\x00-\x1F\x7F"\'\\=;#<>\[\]]/u', $name)) {
        return null;
    }
    return $name;
}
function iolens_b64url_encode($raw) {
    return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
}
function iolens_b64url_decode($v) {
    if (!is_string($v) || $v === ''
        || !preg_match('/^[A-Za-z0-9_-]+$/', $v)) return null;
    $pad = strlen($v) % 4;
    if ($pad) $v .= str_repeat('=', 4 - $pad);
    $raw = base64_decode(strtr($v, '-_', '+/'), true);
    return $raw === false ? null : $raw;
}
// Validate a decoded preset list; null on any invalid entry
// (POST rejects), so hand-edited cfg entries that fail are
// dropped by the normalize path below instead.
function iolens_validate_custom_presets($list) {
    if (!is_array($list)) return null;
    if (count($list) > IOLENS_MAX_CUSTOM_PRESETS) return null;
    $out = [];
    $seen = [];
    foreach ($list as $entry) {
        if (!is_array($entry)) return null;
        $name = iolens_sanitize_preset_name($entry['name'] ?? null);
        $read = iolens_valid_hex($entry['read'] ?? null);
        $write = iolens_valid_hex($entry['write'] ?? null);
        if ($name === null || $read === null || $write === null) {
            return null;
        }
        $key = function_exists('mb_strtolower')
            ? mb_strtolower($name, 'UTF-8') : strtolower($name);
        if (isset($seen[$key])) {
            $out[$seen[$key]] = ['name' => $name, 'read' => $read,
                                  'write' => $write];
        } else {
            $seen[$key] = count($out);
            $out[] = ['name' => $name, 'read' => $read,
                      'write' => $write];
        }
    }
    return $out;
}
// Hand-edited cfg: decode what we can, drop invalid entries,
// cap at the max. Never fails.
function iolens_normalize_custom_presets($cfg) {
    $list = $cfg['custom_presets'] ?? null;
    if (!is_array($list)) {
        $raw = iolens_b64url_decode($cfg['custom_presets_b64'] ?? '');
        $list = $raw === null ? [] : json_decode($raw, true);
        if (!is_array($list)) $list = [];
    }
    $clean = [];
    foreach (array_slice($list, 0, IOLENS_MAX_CUSTOM_PRESETS)
             as $entry) {
        if (!is_array($entry)) continue;
        $name = iolens_sanitize_preset_name($entry['name'] ?? null);
        $read = iolens_valid_hex($entry['read'] ?? null);
        $write = iolens_valid_hex($entry['write'] ?? null);
        if ($name === null || $read === null || $write === null) {
            continue;
        }
        $clean[] = ['name' => $name, 'read' => $read,
                    'write' => $write];
    }
    // Dedupe case-insensitively, last wins.
    $clean = iolens_validate_custom_presets($clean) ?? [];
    $cfg['custom_presets'] = $clean;
    $cfg['custom_presets_b64'] = $clean
        ? iolens_b64url_encode(json_encode($clean)) : '';
    return $cfg;
}
function iolens_saved_preset_name($preset, $customPresets) {
    if (!is_string($preset)
        || strpos($preset, 'saved:') !== 0) return null;
    $name = iolens_b64url_decode(substr($preset, 6));
    if ($name === null) return null;
    foreach ($customPresets as $entry) {
        if ($entry['name'] === $name) return $name;
    }
    return null;
}
function iolens_normalize_colors($cfg) {
    $cfg = iolens_normalize_custom_presets($cfg);
    $preset = $cfg['color_preset'] ?? 'classic';
    $defRead = $defWrite = null;
    if (isset(IOLENS_PRESETS[$preset])) {
        [$defRead, $defWrite] = IOLENS_PRESETS[$preset];
    } elseif (iolens_saved_preset_name(
            $preset, $cfg['custom_presets']) !== null) {
        foreach ($cfg['custom_presets'] as $entry) {
            if ('saved:' . iolens_b64url_encode($entry['name'])
                    === $preset) {
                $defRead = $entry['read'];
                $defWrite = $entry['write'];
            }
        }
    } else {
        // Unknown or deleted saved preset: keep the explicit
        // colors, fall back to unsaved Custom.
        $preset = 'custom';
    }
    $cfg['color_preset'] = $preset;
    $cfg['color_read'] = iolens_valid_hex($cfg['color_read'] ?? null)
        ?? $defRead ?? IOLENS_PRESETS['classic'][0];
    $cfg['color_write'] = iolens_valid_hex($cfg['color_write'] ?? null)
        ?? $defWrite ?? IOLENS_PRESETS['classic'][1];
    return $cfg;
}
// Table sort preferences (2026.12.23o, Jer): chosen sort
// column+direction per full-page table, persisted in flash so
// they survive sessions, reboots and updates. Stored as
// table_sorts="reads=file:asc;meta=count:desc;bydisk-disk3=events:desc".
// Strict whitelist: table ids are the five fixed tables plus
// bydisk-<diskname>; column ids are whitelisted per table kind;
// direction is asc|desc. Anything else is rejected on POST
// (bad_table_sorts) and dropped when normalizing a hand-edited
// cfg, so the value can never inject cfg lines.
const IOLENS_TABLE_SORT_COLUMNS = [
    'file' => ['file', 'disks', 'source', 'events', 'other',
               'last_seen'],
    'meta' => ['time_local', 'time_utc', 'type', 'file_old',
               'file_new', 'disk', 'source', 'count'],
    'proc' => ['process', 'pid', 'read_mbs', 'write_mbs',
               'block_read', 'block_write'],
    'smb'  => ['client', 'user', 'share', 'file', 'access',
               'pid'],
];
const IOLENS_MAX_TABLE_SORTS = 32;
function iolens_table_sort_kind($table) {
    if ($table === 'reads' || $table === 'writes'
        || preg_match('/^bydisk-[a-z0-9][a-z0-9_-]{0,31}$/',
                      $table)) {
        return 'file';
    }
    return in_array($table, ['meta', 'proc', 'smb'], true)
        ? $table : null;
}
// Parse + validate; null on any invalid entry (POST rejects).
// Empty string is valid (no saved sorts; UI defaults apply).
function iolens_validate_table_sorts($v) {
    if (!is_string($v)) return null;
    $v = trim($v);
    if ($v === '') return '';
    $entries = explode(';', $v);
    if (count($entries) > IOLENS_MAX_TABLE_SORTS) return null;
    $out = [];
    foreach ($entries as $entry) {
        if (!preg_match(
                '/^([a-z0-9][a-z0-9_-]*)=([a-z0-9_]+):(asc|desc)$/',
                trim($entry), $m)) {
            return null;
        }
        $kind = iolens_table_sort_kind($m[1]);
        // Back-compat (2026.12.23q): Metadata's single File
        // column split into file_old/file_new; migrate a saved
        // meta=file sort to file_new (the displayed name).
        $col = ($m[1] === 'meta' && $m[2] === 'file')
            ? 'file_new' : $m[2];
        if ($kind === null
            || !in_array($col,
                IOLENS_TABLE_SORT_COLUMNS[$kind], true)) {
            return null;
        }
        $out[$m[1]] = $m[1] . '=' . $col . ':' . $m[3];
    }
    ksort($out);
    return implode(';', $out);
}
// Hand-edited cfg: keep only valid entries, never fail.
function iolens_normalize_table_sorts($v) {
    if (!is_string($v) || trim($v) === '') return '';
    $kept = [];
    foreach (explode(';', $v) as $entry) {
        $clean = iolens_validate_table_sorts(trim($entry));
        if ($clean !== null && $clean !== '') {
            $kept[] = $clean;
            if (count($kept) >= IOLENS_MAX_TABLE_SORTS) break;
        }
    }
    // Re-validate the joined form for dedupe + canonical order.
    return iolens_validate_table_sorts(implode(';', $kept)) ?? '';
}
// Daemon collection interval: only these steps are accepted, so a
// hand-edited or hostile value can never reach the daemon flag.
const IOLENS_SECTION_IDS = ['iol-settings', 'iol-settings-extended',
    'iol-settings-data', 'iol-disks', 'iol-reads', 'iol-writes',
    'iol-by-disk', 'iol-metadata', 'iol-processes', 'iol-smb',
    'iol-retained', 'iol-diagnostics'];
function iolens_validate_section_states($v) {
    if (!is_string($v)) return null;
    $v = trim($v);
    if ($v === '') return '';
    $out = [];
    foreach (explode(';', $v) as $entry) {
        if (!preg_match('/^([a-z0-9-]+):(open|closed)$/', trim($entry), $m)
            || !in_array($m[1], IOLENS_SECTION_IDS, true)) return null;
        $out[$m[1]] = $m[1] . ':' . $m[2];
    }
    ksort($out);
    return implode(';', $out);
}
function iolens_normalize_section_states($v) {
    if (!is_string($v)) return '';
    $kept = [];
    foreach (explode(';', $v) as $entry) {
        $clean = iolens_validate_section_states(trim($entry));
        if ($clean !== null && $clean !== '') $kept[] = $clean;
    }
    return iolens_validate_section_states(implode(';', $kept)) ?? '';
}
// Page sizes per table kind, persisted in flash like table sorts.
// Stored as page_sizes="reads=25;bydisk=50;meta=10". By-disk tables
// share the single bydisk size. Strict whitelist of kinds and sizes.
const IOLENS_PAGE_SIZE_KINDS = ['reads', 'writes', 'bydisk', 'meta',
    'proc', 'smb'];
const IOLENS_PAGE_SIZES = [10, 25, 50, 100];
function iolens_validate_page_sizes($v) {
    if (!is_string($v)) return null;
    $v = trim($v);
    if ($v === '') return '';
    $out = [];
    foreach (explode(';', $v) as $entry) {
        if (!preg_match('/^([a-z]+)=([0-9]+)$/', trim($entry), $m)
            || !in_array($m[1], IOLENS_PAGE_SIZE_KINDS, true)
            || !in_array(intval($m[2]), IOLENS_PAGE_SIZES, true)
            || (string) intval($m[2]) !== $m[2]) {
            return null;
        }
        $out[$m[1]] = $m[1] . '=' . $m[2];
    }
    ksort($out);
    return implode(';', $out);
}
function iolens_normalize_page_sizes($v) {
    if (!is_string($v) || trim($v) === '') return '';
    $kept = [];
    foreach (explode(';', $v) as $entry) {
        $clean = iolens_validate_page_sizes(trim($entry));
        if ($clean !== null && $clean !== '') $kept[] = $clean;
    }
    return iolens_validate_page_sizes(implode(';', $kept)) ?? '';
}
const IOLENS_INTERVALS = [1, 2, 5, 10];
const IOLENS_RETAINED_DEPTHS = [1,2,4,8,12,24,72,168];
// Percent of pool per day of retained depth; total cap is
// pct/day * depth days. Legacy whole-set stops 0.25/0.5 migrate
// to the new 0.1%/day top stop.
const IOLENS_RETAINED_PCTS = ['0','0.0025','0.005','0.01','0.025','0.05','0.1'];
const IOLENS_RETAINED_PCTS_LEGACY = ['0.25'=>'0.1','0.5'=>'0.1'];
// Pressure Point: percent of pool total free space below which
// extended history yields. 0 disables pressure yielding.
const IOLENS_RETAINED_PRESSURE_PCTS = ['0','0.5','1','2','5','10'];
function iolens_normalize_retained_pressure($v) {
    $v = (string)($v ?? '2');
    return in_array($v, IOLENS_RETAINED_PRESSURE_PCTS, true) ? $v : '2';
}
function iolens_normalize_retained_pct($v, $def) {
    $v = (string)$v;
    if (isset(IOLENS_RETAINED_PCTS_LEGACY[$v]))
        return IOLENS_RETAINED_PCTS_LEGACY[$v];
    return in_array($v, IOLENS_RETAINED_PCTS, true) ? $v : $def;
}
function iolens_normalize_retained_pool($v) {
    $v = (string)($v ?? 'auto');
    return ($v === 'auto' || preg_match('/^[A-Za-z0-9_-]{1,64}$/', $v))
        ? $v : 'auto';
}
function iolens_normalize_retained($cfg) {
    $cfg['retained_enabled'] = (($cfg['retained_enabled'] ?? 'no') === 'yes') ? 'yes' : 'no';
    $cfg['retained_filenames'] = (($cfg['retained_filenames'] ?? 'yes') === 'no') ? 'no' : 'yes';
    $d = intval($cfg['retained_depth_hours'] ?? 24);
    $cfg['retained_depth_hours'] = in_array($d, IOLENS_RETAINED_DEPTHS, true) ? (string)$d : '24';
    foreach (['retained_min_pct'=>'0.005','retained_max_pct'=>'0.01'] as $k=>$def) {
        $cfg[$k] = iolens_normalize_retained_pct($cfg[$k] ?? $def, $def);
    }
    if (floatval($cfg['retained_min_pct']) > floatval($cfg['retained_max_pct']))
        $cfg['retained_min_pct'] = $cfg['retained_max_pct'];
    $cfg['retained_pressure_pct'] =
        iolens_normalize_retained_pressure($cfg['retained_pressure_pct'] ?? '2');
    $cfg['retained_pool'] =
        iolens_normalize_retained_pool($cfg['retained_pool'] ?? 'auto');
    return $cfg;
}
function iolens_normalize_interval($v) {
    $n = intval($v);
    $best = 2;
    foreach (IOLENS_INTERVALS as $step) {
        if (abs($step - $n) < abs($best - $n)) $best = $step;
    }
    return (string) $best;
}

/* Retained-history query (feature/extended-history).
 *
 * POST action=retained_query, dual CSRF as every POST here.
 * Params:
 *   table  reads|writes|metadata|processes|smb|overflow|disks
 *   from   optional unix seconds, inclusive (record time)
 *   to     optional unix seconds, inclusive (record time)
 *   cursor optional opaque cursor from a previous response;
 *          bound to table/from/to/disk/q, not to limit
 *   limit  optional 10|25|50|100|500, default 25 (500 export walk)
 *   disk   optional exact logical disk/device filter
 *   q      optional case-insensitive substring over the row JSON
 * Response: {ok, table, limit, from, to, disk, q, rows,
 *   next_cursor, scanned_records, scanned_bytes, truncated_scan,
 *   malformed_records, retained:{available,path,pool,segments,
 *   bytes,segment_bytes,oldest,newest,span_sec}}
 * Rows are chronological (segment, record, row order as stored),
 * flattened with time/time_unix/window_sec added. Metadata rows
 * keep their event time as event_time; duplicates are returned
 * exactly as stored. Filenames-off aggregates map onto the same
 * tables with aggregate=true. Scanning is streamed line by line
 * and strictly capped per request; truncated_scan=true with a
 * next_cursor means "call again to continue", never silent loss.
 * The retained directory is taken only from state.json
 * retained.path and must match the hidden pool directory shape;
 * no request input reaches a filesystem path. */
const IOLENS_RETAINED_TABLES = ['reads', 'writes', 'metadata',
    'processes', 'smb', 'overflow', 'disks'];
const IOLENS_RETAINED_SCAN_BYTES = 16777216;   // 16 MiB / request
const IOLENS_RETAINED_SCAN_RECORDS = 10000;    // records / request
const IOLENS_RETAINED_SCAN_SECONDS = 2.5;      // wall clock / request
const IOLENS_RETAINED_LINE_BYTES = 16777216;   // one JSONL record
function iolens_retained_error($status, $error) {
    http_response_code($status);
    echo json_encode(['ok' => false, 'error' => $error]);
    exit;
}
function iolens_retained_b64url_decode($v) {
    if (!is_string($v) || $v === '' || strlen($v) > 512
        || !preg_match('/^[A-Za-z0-9_-]+$/', $v)) return null;
    $b64 = strtr($v, '-_', '+/');
    $pad = strlen($b64) % 4;
    if ($pad === 1) return null;
    if ($pad) $b64 .= str_repeat('=', 4 - $pad);
    $raw = base64_decode($b64, true);
    return $raw === false ? null : $raw;
}
function iolens_retained_cursor_encode($segment, $offset, $row,
                                       $fingerprint) {
    return iolens_b64url_encode(json_encode([
        'v' => 1, 's' => $segment, 'o' => $offset,
        'r' => $row, 'f' => $fingerprint,
    ]));
}
function iolens_retained_cursor_decode($v, $fingerprint) {
    $raw = iolens_retained_b64url_decode($v);
    if ($raw === null) return null;
    $c = json_decode($raw, true);
    if (!is_array($c) || count($c) !== 5
        || ($c['v'] ?? null) !== 1
        || !is_string($c['s'] ?? null)
        || !preg_match('/^segment-[0-9]{8}T[0-9]{6}\.[0-9]{3}\.jsonl$/',
                       $c['s'])
        || !is_int($c['o'] ?? null) || $c['o'] < 0
        || !is_int($c['r'] ?? null) || $c['r'] < 0
        || $c['r'] > 200000
        || !is_string($c['f'] ?? null)
        || !hash_equals($fingerprint, $c['f'])) {
        return null;
    }
    return $c;
}
function iolens_retained_rows($rec, $table) {
    $list = function ($key) use ($rec) {
        return isset($rec[$key]) && is_array($rec[$key])
            ? array_values($rec[$key]) : [];
    };
    if ($table === 'reads' || $table === 'writes') {
        $rows = $list($table);
        if ($rows) return $rows;
        // Filenames-off: per-disk/direction aggregates.
        $dir = $table === 'reads' ? 'read' : 'write';
        $out = [];
        foreach ($list('file_agg') as $a) {
            if (is_array($a) && ($a['dir'] ?? '') === $dir) {
                $a['aggregate'] = true;
                $out[] = $a;
            }
        }
        return $out;
    }
    if ($table === 'metadata') {
        $rows = $list('metadata');
        if ($rows) return $rows;
        $out = [];
        foreach ($list('meta_agg') as $a) {
            if (is_array($a)) {
                $a['aggregate'] = true;
                $out[] = $a;
            }
        }
        return $out;
    }
    if ($table === 'smb') {
        $rows = $list('smb_open');
        if ($rows) return $rows;
        $agg = isset($rec['smb_agg']) && is_array($rec['smb_agg'])
            ? $rec['smb_agg'] : [];
        ksort($agg, SORT_STRING);
        $out = [];
        foreach ($agg as $access => $count) {
            $out[] = ['aggregate' => true,
                      'access' => (string) $access,
                      'count' => is_numeric($count)
                          ? intval($count) : 0];
        }
        return $out;
    }
    if ($table === 'processes') return $list('processes');
    if ($table === 'overflow') return $list('overflow');
    return $list('disks');
}
function iolens_retained_disk_match($row, $disk) {
    if ($disk === null) return true;
    if (!is_array($row)) return false;
    if (isset($row['disks']) && is_array($row['disks'])) {
        return in_array($disk, $row['disks'], true);
    }
    foreach (['disk', 'device'] as $key) {
        if (isset($row[$key]) && is_string($row[$key])) {
            return $row[$key] === $disk;
        }
    }
    return false;
}
function iolens_retained_query() {
    $deadline = microtime(true) + IOLENS_RETAINED_SCAN_SECONDS;
    $table = $_POST['table'] ?? '';
    if (!is_string($table)
        || !in_array($table, IOLENS_RETAINED_TABLES, true)) {
        iolens_retained_error(400, 'bad_table');
    }
    $limitRaw = $_POST['limit'] ?? '25';
    if (!is_string($limitRaw)
        || !in_array($limitRaw, ['10', '25', '50', '100', '500'], true)) {
        iolens_retained_error(400, 'bad_limit');
    }
    $limit = intval($limitRaw);
    $range = [];
    foreach (['from', 'to'] as $key) {
        $v = $_POST[$key] ?? '';
        if ($v === '' || $v === null) {
            $range[$key] = null;
            continue;
        }
        if (!is_string($v) || !preg_match('/^[0-9]{1,10}$/', $v)
            || intval($v) > 4102444800) {
            iolens_retained_error(400, 'bad_range');
        }
        $range[$key] = intval($v);
    }
    if ($range['from'] !== null && $range['to'] !== null
        && $range['from'] > $range['to']) {
        iolens_retained_error(400, 'bad_range');
    }
    $disk = $_POST['disk'] ?? '';
    if ($disk === '' || $disk === null) {
        $disk = null;
    } elseif (!is_string($disk)
        || !preg_match('/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/', $disk)
        || strpos($disk, '..') !== false) {
        iolens_retained_error(400, 'bad_disk');
    }
    $q = $_POST['q'] ?? '';
    if ($q === null) $q = '';
    if (!is_string($q) || strlen($q) > 200
        || preg_match('//u', $q) !== 1
        || preg_match('/[\x00-\x1F\x7F]/', $q)) {
        iolens_retained_error(400, 'bad_q');
    }
    $fingerprint = substr(hash('sha256', json_encode(
        [$table, $range['from'], $range['to'], $disk, $q])), 0, 16);
    $cursor = null;
    if (isset($_POST['cursor']) && $_POST['cursor'] !== ''
        && $_POST['cursor'] !== null) {
        $cursor = iolens_retained_cursor_decode(
            $_POST['cursor'], $fingerprint);
        if ($cursor === null) {
            iolens_retained_error(400, 'bad_cursor');
        }
    }

    // Retained directory: state.json only, strict shape, no
    // symlinked directory, realpath must be the validated path.
    $statePath = '/var/local/emhttp/plugins/io.lens/state.json';
    $stateSize = @filesize($statePath);
    $state = null;
    if ($stateSize !== false && $stateSize <= 4194304) {
        $state = json_decode(
            (string) @file_get_contents($statePath), true);
    }
    $ret = is_array($state) && isset($state['retained'])
        && is_array($state['retained']) ? $state['retained'] : [];
    $path = $ret['path'] ?? null;
    if (!is_string($path)
        || !preg_match('#^/mnt/[A-Za-z0-9_-]+/\.io-lens/history$#',
                       $path)) {
        $path = null;
    }
    $available = $path !== null && is_dir($path) && !is_link($path)
        && @realpath($path) === $path;
    $segments = [];
    $segmentBytes = 0;
    if ($available) {
        $names = @scandir($path);
        if (is_array($names)) {
            sort($names, SORT_STRING);
            foreach ($names as $name) {
                if (!preg_match(
                        '/^segment-([0-9]{8}T[0-9]{6})\.[0-9]{3}\.jsonl$/',
                        $name, $m)) {
                    continue;
                }
                $full = $path . '/' . $name;
                if (is_link($full) || !is_file($full)) continue;
                $size = @filesize($full);
                $mtime = @filemtime($full);
                if ($size === false) continue;
                $start = DateTimeImmutable::createFromFormat(
                    '!Ymd\THis', $m[1],
                    new DateTimeZone('UTC'));
                $segments[] = [
                    'name' => $name, 'size' => $size,
                    'mtime' => $mtime === false ? null : $mtime,
                    'start' => $start === false
                        ? null : $start->getTimestamp(),
                ];
                $segmentBytes += $size;
            }
        }
    }
    $oldest = isset($ret['oldest']) && is_string($ret['oldest'])
        ? $ret['oldest'] : null;
    $newest = isset($ret['newest']) && is_string($ret['newest'])
        ? $ret['newest'] : null;
    if ($oldest === null && $segments
        && $segments[0]['start'] !== null) {
        $oldest = gmdate('Y-m-d\TH:i:s\Z', $segments[0]['start']);
    }
    if ($newest === null && $segments) {
        $lastMtime = null;
        foreach ($segments as $seg) {
            if ($seg['mtime'] !== null
                && ($lastMtime === null
                    || $seg['mtime'] > $lastMtime)) {
                $lastMtime = $seg['mtime'];
            }
        }
        if ($lastMtime !== null) {
            $newest = gmdate('Y-m-d\TH:i:s\Z', $lastMtime);
        }
    }
    $pool = isset($ret['pool']) && is_string($ret['pool'])
        && preg_match('/^[A-Za-z0-9_-]{1,64}$/', $ret['pool'])
        ? $ret['pool'] : null;
    $retainedInfo = [
        'available' => $available,
        'path' => $path,
        'pool' => $pool,
        'segments' => count($segments),
        'bytes' => isset($ret['bytes']) && is_numeric($ret['bytes'])
            ? intval($ret['bytes']) : $segmentBytes,
        'segment_bytes' => $segmentBytes,
        'oldest' => $oldest,
        'newest' => $newest,
        'span_sec' => isset($ret['span_sec'])
            && is_numeric($ret['span_sec'])
            ? floatval($ret['span_sec']) : null,
    ];
    $respond = function ($rows, $nextCursor, $scannedRecords,
                         $scannedBytes, $truncated, $malformed)
            use ($table, $limit, $range, $disk, $q, $retainedInfo) {
        echo json_encode([
            'ok' => true, 'table' => $table, 'limit' => $limit,
            'from' => $range['from'], 'to' => $range['to'],
            'disk' => $disk, 'q' => $q, 'rows' => $rows,
            'next_cursor' => $nextCursor,
            'scanned_records' => $scannedRecords,
            'scanned_bytes' => $scannedBytes,
            'truncated_scan' => $truncated,
            'malformed_records' => $malformed,
            'retained' => $retainedInfo,
        ], JSON_INVALID_UTF8_SUBSTITUTE);
        exit;
    };
    if (!$available || !$segments) {
        if ($cursor !== null) {
            iolens_retained_error(409, 'cursor_expired');
        }
        $respond([], null, 0, 0, false, 0);
    }

    $startSeg = 0;
    $startOffset = 0;
    $startRow = 0;
    if ($cursor !== null) {
        $found = null;
        foreach ($segments as $i => $seg) {
            if ($seg['name'] === $cursor['s']) {
                $found = $i;
                break;
            }
        }
        if ($found === null) {
            iolens_retained_error(409, 'cursor_expired');
        }
        $startSeg = $found;
        $startOffset = $cursor['o'];
        $startRow = $cursor['r'];
        $segSize = $segments[$startSeg]['size'];
        if ($startOffset > $segSize
            || ($startOffset === $segSize && $startRow !== 0)) {
            iolens_retained_error(400, 'bad_cursor');
        }
        if ($startOffset > 0) {
            // Offset must be a line start.
            $fh = @fopen($path . '/' . $cursor['s'], 'rb');
            if ($fh === false) {
                iolens_retained_error(409, 'cursor_expired');
            }
            @fseek($fh, $startOffset - 1);
            $prev = fread($fh, 1);
            fclose($fh);
            if ($prev !== "\n") {
                iolens_retained_error(400, 'bad_cursor');
            }
        }
    }

    $rows = [];
    $scannedRecords = 0;
    $scannedBytes = 0;
    $malformed = 0;
    $truncated = false;
    $nextCursor = null;
    $done = false;
    $segCount = count($segments);
    for ($si = $startSeg; $si < $segCount && !$done; $si++) {
        $seg = $segments[$si];
        $offset = $si === $startSeg ? $startOffset : 0;
        if ($cursor === null && $range['from'] !== null
            && $seg['mtime'] !== null
            && $seg['mtime'] < $range['from']) {
            continue; // whole segment before the range
        }
        if ($range['to'] !== null && $seg['start'] !== null
            && $seg['start'] > $range['to']
            && !($si === $startSeg && $cursor !== null)) {
            break; // chronological: nothing later is in range
        }
        if ($offset >= $seg['size']) continue;
        $fh = @fopen($path . '/' . $seg['name'], 'rb');
        if ($fh === false) continue;
        if ($offset > 0) @fseek($fh, $offset);
        $firstRecord = $si === $startSeg && $cursor !== null;
        while (!$done) {
            $lineStart = ftell($fh);
            if ($lineStart === false) break;
            if ($scannedRecords >= IOLENS_RETAINED_SCAN_RECORDS
                || $scannedBytes >= IOLENS_RETAINED_SCAN_BYTES
                || microtime(true) >= $deadline) {
                $truncated = true;
                $nextCursor = iolens_retained_cursor_encode(
                    $seg['name'], $lineStart,
                    $firstRecord ? $startRow : 0, $fingerprint);
                $done = true;
                break;
            }
            $line = fgets($fh, IOLENS_RETAINED_LINE_BYTES + 2);
            if ($line === false) break; // segment EOF
            $scannedBytes += strlen($line);
            $hasNewline = substr($line, -1) === "\n";
            if (!$hasNewline
                && strlen($line) > IOLENS_RETAINED_LINE_BYTES) {
                // Oversized record: skip to its newline in
                // bounded chunks, count it, never decode it.
                while (!feof($fh)) {
                    $chunk = fgets($fh, 65537);
                    if ($chunk === false) break;
                    $scannedBytes += strlen($chunk);
                    if (substr($chunk, -1) === "\n") break;
                    if (microtime(true) >= $deadline) break;
                }
                $scannedRecords++;
                $malformed++;
                $firstRecord = false;
                continue;
            }
            if (trim($line) === '') {
                $scannedRecords++;
                $firstRecord = false;
                continue;
            }
            $rec = json_decode($line, true);
            if (!is_array($rec)) {
                if (!$hasNewline && $si === $segCount - 1
                    && ($seg['mtime'] === null
                        || time() - $seg['mtime'] < 120)) {
                    // Partial tail of the active segment: stop
                    // here and resume at this line once the
                    // flush completes it. Not a scan truncation.
                    $nextCursor = iolens_retained_cursor_encode(
                        $seg['name'], $lineStart,
                        $firstRecord ? $startRow : 0,
                        $fingerprint);
                    $done = true;
                    break;
                }
                $scannedRecords++;
                $malformed++;
                $firstRecord = false;
                continue;
            }
            $scannedRecords++;
            $recTime = isset($rec['time']) && is_string($rec['time'])
                ? strtotime($rec['time']) : false;
            if ($recTime === false) {
                $malformed++;
                $firstRecord = false;
                continue;
            }
            if ($range['to'] !== null && $recTime > $range['to']) {
                $done = true; // chronological range end
                break;
            }
            if ($range['from'] !== null
                && $recTime < $range['from']) {
                $firstRecord = false;
                continue;
            }
            $rawRows = iolens_retained_rows($rec, $table);
            $rowStart = $firstRecord ? $startRow : 0;
            if ($rowStart > count($rawRows)) {
                fclose($fh);
                iolens_retained_error(400, 'bad_cursor');
            }
            $window = isset($rec['window_sec'])
                && is_numeric($rec['window_sec'])
                ? floatval($rec['window_sec']) : null;
            $rawCount = count($rawRows);
            for ($ri = $rowStart; $ri < $rawCount; $ri++) {
                if (($ri & 1023) === 1023
                    && microtime(true) >= $deadline) {
                    $truncated = true;
                    $nextCursor = iolens_retained_cursor_encode(
                        $seg['name'], $lineStart, $ri,
                        $fingerprint);
                    $done = true;
                    break;
                }
                $row = $rawRows[$ri];
                if (!is_array($row)) continue;
                if (!iolens_retained_disk_match($row, $disk)) {
                    continue;
                }
                if ($table === 'metadata'
                    && isset($row['time'])) {
                    $row['event_time'] = $row['time'];
                }
                $row['time'] = $rec['time'];
                $row['record_time'] = $rec['time'];
                $row['time_unix'] = $recTime;
                $row['window_sec'] = $window;
                if ($q !== '') {
                    $hay = json_encode($row,
                        JSON_INVALID_UTF8_SUBSTITUTE);
                    if ($hay === false
                        || stripos($hay, $q) === false) {
                        continue;
                    }
                }
                $rows[] = $row;
                if (count($rows) >= $limit) {
                    if ($ri + 1 < $rawCount) {
                        $nextCursor =
                            iolens_retained_cursor_encode(
                                $seg['name'], $lineStart,
                                $ri + 1, $fingerprint);
                    } else {
                        $nextOffset = ftell($fh);
                        if ($nextOffset !== false
                            && ($nextOffset < $seg['size']
                                || $si + 1 < $segCount)) {
                            $nextCursor =
                                iolens_retained_cursor_encode(
                                    $seg['name'],
                                    $nextOffset === false
                                        ? $seg['size']
                                        : $nextOffset,
                                    0, $fingerprint);
                        }
                    }
                    $done = true;
                    break;
                }
            }
            $firstRecord = false;
        }
        fclose($fh);
    }
    $respond($rows, $nextCursor, $scannedRecords, $scannedBytes,
             $truncated, $malformed);
}

function iolens_read_cfg($pluginDir, $cfgFile) {
    $cfg = @parse_ini_file($pluginDir . '/default.cfg') ?: [];
    $user = @parse_ini_file($cfgFile);
    if (is_array($user)) $cfg = array_merge($cfg, $user);
    // Existing installs predate main_summary: default yes.
    $cfg['main_summary'] =
        (($cfg['main_summary'] ?? 'yes') === 'no') ? 'no' : 'yes';
    // File-viewer preferences (2026.12.22z): server-side so they
    // survive sessions, reboots and plugin updates. Existing
    // installs without the keys default no/no.
    $cfg['viewer_wrap'] =
        (($cfg['viewer_wrap'] ?? 'no') === 'yes') ? 'yes' : 'no';
    $cfg['viewer_autorefresh'] =
        (($cfg['viewer_autorefresh'] ?? 'no') === 'yes') ? 'yes' : 'no';
    // Viewer open/closed + last file (2026.12.23): existing
    // installs default open on state.
    $cfg['viewer_open'] =
        (($cfg['viewer_open'] ?? 'yes') === 'no') ? 'no' : 'yes';
    $viewerFile = $cfg['viewer_file'] ?? 'state';
    $cfg['viewer_file'] = in_array($viewerFile,
        ['state', 'config', 'estimate', 'log', 'pidfile', 'retained'], true)
        ? $viewerFile : 'state';
    $cfg['interval'] = iolens_normalize_interval($cfg['interval'] ?? 2);
    $cfg['table_sorts'] =
        iolens_normalize_table_sorts($cfg['table_sorts'] ?? '');
    $cfg['page_sizes'] =
        iolens_normalize_page_sizes($cfg['page_sizes'] ?? '');
    // Disk graph type (2026.12.23u): whitelist, default lines.
    $cfg['graph_type'] = in_array($cfg['graph_type'] ?? '',
        ['lines', 'smooth', 'bars', 'area'], true)
        ? $cfg['graph_type'] : 'lines';
    // Disk graph span minutes (2026.12.24b): whitelist, default 60.
    $cfg['graph_span'] = in_array((string) ($cfg['graph_span'] ?? ''),
        ['1', '5', '10', '30', '60'], true)
        ? (string) $cfg['graph_span'] : '60';
    $cfg['section_states'] =
        iolens_normalize_section_states($cfg['section_states'] ?? '');
    $cfg = iolens_normalize_retained($cfg);
    return iolens_normalize_colors($cfg);
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    $cfg = iolens_read_cfg($pluginDir, $cfgFile);
    // Read-only status for the UI; never persisted (the POST
    // writer only writes its whitelisted cfg keys).
    $cfg['update_in_progress'] =
        iolens_update_in_progress($updateLock);
    // Per-file accumulated-data readout (2026.12.22w): sizes
    // for the Settings file sections. Fixed paths only, stat
    // only; null when a file does not exist yet. Pid is the
    // identity-verified daemon pid, never raw pidfile text.
    $fileBytes = function ($path) {
        $size = @filesize($path);
        return $size === false ? null : $size;
    };
    $cfg['data_files'] = [
        'config_bytes' => $fileBytes($cfgFile),
        'estimate_bytes' => $fileBytes(
            '/boot/config/plugins/io.lens/estimate.json'),
        'log_bytes' => $fileBytes('/var/log/io-lensd.log'),
        'pid' => iolens_daemon_pid($pidFile, $daemonBin),
    ];
    echo json_encode($cfg);
    exit;
}
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'method_not_allowed']);
    exit;
}
$var = @parse_ini_file('/var/local/emhttp/var.ini');
$expected = $var['csrf_token'] ?? '';
$given = $_POST['iolens_csrf'] ?? '';
if (!is_string($given)) $given = '';
if ($expected === '' || !hash_equals($expected, $given)) {
    http_response_code(403);
    echo json_encode(['ok' => false, 'error' => 'bad_csrf_token']);
    exit;
}
if (isset($_POST['action'])) {
    if (!is_string($_POST['action'])
        || !in_array($_POST['action'],
            ['start_daemon', 'stop_daemon', 'restart_daemon',
             'purge_data', 'purge_extended_history',
             'retained_query',
             'get_file'], true)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_action']);
        exit;
    }
    if ($_POST['action'] === 'retained_query') {
        // Read-only like get_file: the update lock does not gate it.
        iolens_retained_query();
    }
    if ($_POST['action'] === 'get_file') {
        // File viewer (2026.12.22x): enum -> fixed path only.
        // No user input reaches a filesystem path.
        $files = [
            'state'   => '/var/local/emhttp/plugins/io.lens/state.json',
            'config'  => $cfgFile,
            'estimate' => '/boot/config/plugins/io.lens/estimate.json',
            'log'     => '/var/log/io-lensd.log',
            'pidfile' => $pidFile,
            'retained' => '',
        ];
        $which = $_POST['file'] ?? '';
        if (!is_string($which) || !isset($files[$which])) {
            http_response_code(400);
            echo json_encode(['ok' => false, 'error' => 'bad_file']);
            exit;
        }
        if ($which === 'retained') {
            $state = json_decode(@file_get_contents($files['state']), true);
            $path = $state['retained']['path'] ?? '';
            if (!is_string($path) || !preg_match('#^/mnt/[A-Za-z0-9_-]+/\.io-lens/history$#', $path)) {
                echo json_encode(['ok'=>true,'file'=>'retained','path'=>'',
                    'exists'=>false,'size'=>0,'mtime'=>null,
                    'content'=>"Extended history is off or no cache pool is available.\n",
                    'truncated'=>false,'shown_bytes'=>0,'offset'=>0]);
                exit;
            }
            $lines = ["Extended history manifest", "Path: $path", ""];
            $total = 0; $count = 0;
            foreach (glob($path . '/segment-*.jsonl') ?: [] as $seg) {
                $size = @filesize($seg); if ($size === false) continue;
                $total += $size; $count++;
                if ($count <= 200) $lines[] = basename($seg) . "\t" . $size . " bytes\t" . date('c', @filemtime($seg) ?: time());
            }
            $lines[] = ""; $lines[] = "$count segments, $total bytes total";
            $content = implode("\n", $lines) . "\n";
            echo json_encode(['ok'=>true,'file'=>'retained','path'=>$path,
                'exists'=>true,'size'=>$total,'mtime'=>@filemtime($path) ?: null,
                'content'=>$content,'truncated'=>$count>200,
                'shown_bytes'=>strlen($content),'offset'=>0]);
            exit;
        }
        $path = $files[$which];
        $size = @filesize($path);
        if ($size === false) {
            echo json_encode(['ok' => true, 'file' => $which,
                              'path' => $path, 'exists' => false,
                              'size' => null, 'mtime' => null,
                              'content' => '', 'truncated' => false,
                              'shown_bytes' => 0, 'offset' => 0]);
            exit;
        }
        // Cap the read: full state.json ring is ~1.4 MB, so
        // 2 MiB shows it whole; the log tail is what matters.
        $cap = 2 * 1024 * 1024;
        $offset = 0;
        if ($size > $cap && $which === 'log') {
            $offset = $size - $cap;
        }
        $fh = @fopen($path, 'rb');
        if ($fh === false) {
            http_response_code(500);
            echo json_encode(['ok' => false,
                              'error' => 'file_unreadable']);
            exit;
        }
        if ($offset > 0) @fseek($fh, $offset);
        $content = stream_get_contents($fh, $cap);
        fclose($fh);
        if ($content === false) $content = '';
        $mtime = @filemtime($path);
        echo json_encode([
            'ok' => true, 'file' => $which, 'path' => $path,
            'exists' => true, 'size' => $size,
            'mtime' => $mtime === false ? null : $mtime,
            'content' => $content,
            'truncated' => $size > strlen($content),
            'shown_bytes' => strlen($content),
            'offset' => $offset,
        ], JSON_INVALID_UTF8_SUBSTITUTE);
        exit;
    }
    // Update lock gate: no start/stop/restart/purge while the plugin
    // manager is mid-install/remove (fresh lock only).
    if (iolens_update_in_progress($updateLock)) {
        http_response_code(409);
        echo json_encode(['ok' => false,
                          'error' => 'update_in_progress']);
        exit;
    }
    if ($_POST['action'] === 'purge_data'
        || $_POST['action'] === 'purge_extended_history') {
        $pid = iolens_daemon_pid($pidFile, $daemonBin);
        if ($pid === null) {
            http_response_code(409);
            echo json_encode(['ok' => false,
                              'error' => 'daemon_not_running']);
            exit;
        }
        // SIGUSR1/SIGUSR2 are 10/12 on x86_64 Linux (Unraid's
        // only arch); prefer named constants when posix loaded.
        $extendedOnly =
            $_POST['action'] === 'purge_extended_history';
        $sig = $extendedOnly
            ? (defined('SIGUSR2') ? SIGUSR2 : 12)
            : (defined('SIGUSR1') ? SIGUSR1 : 10);
        $sent = function_exists('posix_kill')
            ? @posix_kill($pid, $sig)
            : false;
        if (!$sent && !function_exists('posix_kill')) {
            // Fixed command, verified numeric pid only.
            $out = []; $rc = 1;
            exec('/bin/kill -' . ($extendedOnly ? 'USR2' : 'USR1')
                 . ' ' . $pid . ' 2>&1', $out, $rc);
            $sent = ($rc === 0);
        }
        if (!$sent) {
            http_response_code(500);
            echo json_encode(['ok' => false,
                              'error' => 'purge_failed']);
            exit;
        }
        echo json_encode(['ok' => true,
                          'detail' => $extendedOnly
                              ? 'extended history purge signalled'
                              : 'purge signalled']);
        exit;
    }
    // Whitelist: action -> fixed rc argument. No user input reaches
    // the command beyond this lookup.
    $actions = ['start_daemon' => 'start',
                'stop_daemon' => 'stop',
                'restart_daemon' => 'restart'];
    $verb = $actions[$_POST['action']];
    $out = [];
    $rc = 1;
    exec('/etc/rc.d/rc.io.lens ' . $verb . ' 2>&1', $out, $rc);
    if ($rc !== 0) {
        http_response_code(500);
        echo json_encode(['ok' => false,
                          'error' => $verb . '_failed',
                          'detail' => trim(implode(' ', $out))]);
        exit;
    }
    echo json_encode(['ok' => true,
                      'detail' => trim(implode(' ', $out))]);
    exit;
}
$cfg = iolens_read_cfg($pluginDir, $cfgFile);
if (isset($_POST['main_links'])) {
    $cfg['main_links'] = $_POST['main_links'] === 'yes' ? 'yes' : 'no';
}
if (isset($_POST['enabled'])) {
    $cfg['enabled'] = $_POST['enabled'] === 'yes' ? 'yes' : 'no';
}
if (isset($_POST['main_summary'])) {
    $cfg['main_summary'] = $_POST['main_summary'] === 'no' ? 'no' : 'yes';
}
foreach (['viewer_wrap', 'viewer_autorefresh'] as $k) {
    if (isset($_POST[$k])) {
        $cfg[$k] = $_POST[$k] === 'yes' ? 'yes' : 'no';
    }
}
if (isset($_POST['viewer_open'])) {
    $cfg['viewer_open'] = $_POST['viewer_open'] === 'no' ? 'no' : 'yes';
}
if (isset($_POST['viewer_file'])) {
    if (!is_string($_POST['viewer_file'])
        || !in_array($_POST['viewer_file'],
            ['state', 'config', 'estimate', 'log', 'pidfile', 'retained'], true)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_viewer_file']);
        exit;
    }
    $cfg['viewer_file'] = $_POST['viewer_file'];
}
if (isset($_POST['table_sorts'])) {
    $sorts = iolens_validate_table_sorts($_POST['table_sorts']);
    if ($sorts === null) {
        http_response_code(400);
        echo json_encode(['ok' => false,
                          'error' => 'bad_table_sorts']);
        exit;
    }
    $cfg['table_sorts'] = $sorts;
}
if (isset($_POST['page_sizes'])) {
    $sizes = iolens_validate_page_sizes($_POST['page_sizes']);
    if ($sizes === null) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_page_sizes']);
        exit;
    }
    $cfg['page_sizes'] = $sizes;
}
if (isset($_POST['graph_type'])) {
    if (!is_string($_POST['graph_type'])
        || !in_array($_POST['graph_type'],
            ['lines', 'smooth', 'bars', 'area'], true)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_graph_type']);
        exit;
    }
    $cfg['graph_type'] = $_POST['graph_type'];
}
if (isset($_POST['graph_span'])) {
    if (!is_string($_POST['graph_span'])
        || !in_array($_POST['graph_span'],
            ['1', '5', '10', '30', '60'], true)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_graph_span']);
        exit;
    }
    $cfg['graph_span'] = $_POST['graph_span'];
}
if (isset($_POST['section_states'])) {
    $states = iolens_validate_section_states($_POST['section_states']);
    if ($states === null) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_section_states']);
        exit;
    }
    $cfg['section_states'] = $states;
}
if (isset($_POST['interval'])) {
    $n = intval($_POST['interval']);
    if (!in_array($n, IOLENS_INTERVALS, true)
        || (string) $n !== trim((string) $_POST['interval'])) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_interval']);
        exit;
    }
    $cfg['interval'] = (string) $n;
}
foreach (['retained_enabled','retained_filenames'] as $k) {
    if (isset($_POST[$k])) $cfg[$k] = $_POST[$k] === 'yes' ? 'yes' : 'no';
}
if (isset($_POST['retained_depth_hours'])) {
    $n = intval($_POST['retained_depth_hours']);
    if (!in_array($n, IOLENS_RETAINED_DEPTHS, true) || (string)$n !== trim((string)$_POST['retained_depth_hours'])) {
        http_response_code(400); echo json_encode(['ok'=>false,'error'=>'bad_retained_depth']); exit;
    }
    $cfg['retained_depth_hours'] = (string)$n;
}
foreach (['retained_min_pct','retained_max_pct'] as $k) {
    if (isset($_POST[$k])) {
        if (!is_string($_POST[$k]) || (!in_array($_POST[$k], IOLENS_RETAINED_PCTS, true)
            && !isset(IOLENS_RETAINED_PCTS_LEGACY[$_POST[$k]]))) {
            http_response_code(400); echo json_encode(['ok'=>false,'error'=>'bad_'.$k]); exit;
        }
        $cfg[$k] = iolens_normalize_retained_pct($_POST[$k], $k === 'retained_min_pct' ? '0.005' : '0.01');
    }
}
if (isset($_POST['retained_pressure_pct'])) {
    if (!is_string($_POST['retained_pressure_pct'])
        || !in_array($_POST['retained_pressure_pct'],
                     IOLENS_RETAINED_PRESSURE_PCTS, true)) {
        http_response_code(400);
        echo json_encode(['ok'=>false,'error'=>'bad_retained_pressure_pct']);
        exit;
    }
    $cfg['retained_pressure_pct'] = $_POST['retained_pressure_pct'];
}
if (isset($_POST['retained_pool'])) {
    if (!is_string($_POST['retained_pool'])
        || ($_POST['retained_pool'] !== 'auto'
            && !preg_match('/^[A-Za-z0-9_-]{1,64}$/',
                           $_POST['retained_pool']))) {
        http_response_code(400);
        echo json_encode(['ok'=>false,'error'=>'bad_retained_pool']);
        exit;
    }
    $cfg['retained_pool'] = $_POST['retained_pool'];
}
$cfg = iolens_normalize_retained($cfg);
if (isset($_POST['top'])) {
    $n = intval($_POST['top']);
    $cfg['top'] = (string) max(1, min(100, $n));
}
if (isset($_POST['custom_presets'])) {
    $decoded = is_string($_POST['custom_presets'])
        ? json_decode($_POST['custom_presets'], true) : null;
    $validated = iolens_validate_custom_presets($decoded);
    if ($validated === null) {
        http_response_code(400);
        echo json_encode(['ok' => false,
                          'error' => 'bad_custom_presets']);
        exit;
    }
    $cfg['custom_presets'] = $validated;
    $cfg = iolens_normalize_custom_presets($cfg);
}
if (isset($_POST['color_preset'])) {
    $preset = $_POST['color_preset'];
    if (!is_string($preset)
        || (!isset(IOLENS_PRESETS[$preset])
            && iolens_saved_preset_name(
                $preset, $cfg['custom_presets']) === null)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_color_preset']);
        exit;
    }
    $cfg['color_preset'] = $preset;
}
foreach (['color_read', 'color_write'] as $k) {
    if (isset($_POST[$k])) {
        $hex = iolens_valid_hex($_POST[$k]);
        if ($hex === null) {
            http_response_code(400);
            echo json_encode(['ok' => false, 'error' => 'bad_' . $k]);
            exit;
        }
        $cfg[$k] = $hex;
    }
}
if (!is_dir($cfgDir) && !@mkdir($cfgDir, 0755, true)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'cfg_dir_unavailable']);
    exit;
}
// Normalize every value we write, including ones read back from an
// existing cfg file, so a hand-edited cfg can never inject extra
// lines/keys into the file we produce.
$cfg['enabled'] = (($cfg['enabled'] ?? 'yes') === 'no') ? 'no' : 'yes';
$cfg['main_links'] = (($cfg['main_links'] ?? 'no') === 'yes') ? 'yes' : 'no';
$cfg['main_summary'] =
    (($cfg['main_summary'] ?? 'yes') === 'no') ? 'no' : 'yes';
$cfg['viewer_wrap'] =
    (($cfg['viewer_wrap'] ?? 'no') === 'yes') ? 'yes' : 'no';
$cfg['viewer_autorefresh'] =
    (($cfg['viewer_autorefresh'] ?? 'no') === 'yes') ? 'yes' : 'no';
$cfg['viewer_open'] =
    (($cfg['viewer_open'] ?? 'yes') === 'no') ? 'no' : 'yes';
$viewerFile = $cfg['viewer_file'] ?? 'state';
$cfg['viewer_file'] = in_array($viewerFile,
    ['state', 'config', 'estimate', 'log', 'pidfile', 'retained'], true)
    ? $viewerFile : 'state';
$cfg['interval'] = iolens_normalize_interval($cfg['interval'] ?? 2);
$cfg['top'] = (string) max(1, min(100, intval($cfg['top'] ?? 15)));
$cfg['table_sorts'] =
    iolens_normalize_table_sorts($cfg['table_sorts'] ?? '');
$cfg['page_sizes'] =
    iolens_normalize_page_sizes($cfg['page_sizes'] ?? '');
$cfg['graph_type'] = in_array($cfg['graph_type'] ?? '',
    ['lines', 'smooth', 'bars', 'area'], true)
    ? $cfg['graph_type'] : 'lines';
$cfg['graph_span'] = in_array((string) ($cfg['graph_span'] ?? ''),
    ['1', '5', '10', '30', '60'], true)
    ? (string) $cfg['graph_span'] : '60';
$cfg['section_states'] =
    iolens_normalize_section_states($cfg['section_states'] ?? '');
$cfg = iolens_normalize_colors($cfg);
$out = "# I/O Lens configuration. Written by config.php on change.\n";
foreach (['enabled', 'interval', 'top', 'main_links', 'main_summary',
          'viewer_wrap', 'viewer_autorefresh', 'viewer_open',
          'viewer_file',
          'color_preset', 'color_read', 'color_write',
          'custom_presets_b64', 'table_sorts', 'page_sizes', 'graph_type',
          'graph_span',
          'section_states', 'retained_enabled', 'retained_depth_hours',
          'retained_min_pct', 'retained_max_pct', 'retained_pressure_pct',
          'retained_filenames', 'retained_pool'] as $k) {
    $out .= $k . '="' . $cfg[$k] . "\"\n";
}
$tmp = $cfgFile . '.tmp';
if (@file_put_contents($tmp, $out) === false || !@rename($tmp, $cfgFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'cfg_write_failed']);
    exit;
}
echo json_encode(['ok' => true, 'cfg' => $cfg]);
