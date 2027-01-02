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
 * POST action=aggregate_extended_history sends SIGWINCH,
 * rewriting existing segments + RAM batch to aggregates only
 * (the filenames privacy switch) in the daemon main loop.
 * POST action=retained_download streams the existing segments
 * as a tar stream (manifest + JSONL) that the browser fetches
 * and repackages through the usual export dialog (.zip /
 * .tar.gz / ZIP AES password) before that switch finalizes;
 * it is not itself the user-facing download. Read-only, dual
 * CSRF, same validated directory as the query.
 *
 * POST action=retained_query (feature/extended-history) streams
 * retained-history JSONL segments with an opaque cursor; see
 * iolens_retained_query() for the contract. POST
 * action=retained_disk_series aggregates the same segments into
 * bounded time buckets for the explorer graph. POST
 * action=retained_suggest is the History word-wheel over
 * sealed segments' token dictionaries (never a JSONL scan).
 * All read-only,
 * dual CSRF, no path input: the directory comes only from
 * state.json and is strictly validated.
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
    'christmas' => ['#159947', '#d62828'],
    'christmas-reversed' => ['#d62828', '#159947'],
    'uw' => ['#4b2e83', '#b7a57a'],
    'uw-reversed' => ['#b7a57a', '#4b2e83'],
    'seahawks-action-navy' => ['#69be28', '#002244'],
    'seahawks-navy-action' => ['#002244', '#69be28'],
    'seahawks-action-gray' => ['#69be28', '#a5acaf'],
    'seahawks-gray-action' => ['#a5acaf', '#69be28'],
    'seahawks-navy-gray' => ['#002244', '#a5acaf'],
    'seahawks-gray-navy' => ['#a5acaf', '#002244'],
    'wwu-light-blue' => ['#5387bd', '#00285e'],
    'wwu-blue-light' => ['#00285e', '#5387bd'],
    'wwu-gray-blue' => ['#c2c4c6', '#00285e'],
    'wwu-blue-gray' => ['#00285e', '#c2c4c6'],
    'wwu-white-blue' => ['#ffffff', '#00285e'],
    'wwu-blue-white' => ['#00285e', '#ffffff'],
    'wwu-light-gray' => ['#5387bd', '#c2c4c6'],
    'wwu-gray-light' => ['#c2c4c6', '#5387bd'],
    'evergreen' => ['#006838', '#ffffff'],
    'evergreen-reversed' => ['#ffffff', '#006838'],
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
    'file' => ['time', 'correlation_id', 'file', 'share',
               'disks', 'source', 'windows', 'events',
               'other', 'last_seen'],
    'meta' => ['time', 'correlation_id', 'event_sequence',
               'type', 'file_old', 'file_new', 'disk',
               'source', 'pid', 'count',
               'time_local', 'time_utc'],
    'proc' => ['time', 'correlation_id', 'process', 'pid',
               'read_mbs', 'write_mbs',
               'block_read', 'block_write'],
    'smb'  => ['time', 'correlation_id', 'client', 'user',
               'share', 'file', 'access', 'count', 'pid'],
    /* Retained explorer columns are the normalized schema
     * (time_local/time_utc, detail, unified disks/sources);
     * legacy ids stay whitelisted here only so saved sorts
     * migrate in iolens_validate_table_sorts below instead of
     * being dropped as invalid. */
    'retained' => ['time', 'capture_time', 'correlation_id',
               'event_sequence', 'time_local', 'time_utc',
               'event_time_local', 'event_time_utc',
               'window_sec', 'detail', 'disks',
               'share', 'sources', 'client', 'user', 'process',
               'comm', 'type', 'access', 'pid', 'file', 'rel',
               'path', 'old', 'new', 'dir', 'directory',
               'direction', 'files', 'reads', 'writes', 'opens',
               'events', 'count', 'distinct_refused',
               'distinct_lower_bound', 'read_mbs', 'write_mbs',
               'block_read_mbs', 'block_write_mbs', 'read_iops',
               'write_iops', 'iops', 'util', 'util_pct',
               'last_seen', 'deleted', 'total_mbs', 'rate_mbs',
               'time', 'record_time', 'time_unix', 'event_time',
               'disk', 'device', 'logical', 'pool', 'source',
               'aggregate', 'other'],
];
const IOLENS_MAX_TABLE_SORTS = 64;
function iolens_table_sort_kind($table) {
    if ($table === 'reads' || $table === 'writes'
        || preg_match('/^bydisk-[a-z0-9][a-z0-9_-]{0,31}$/',
                      $table)) {
        return 'file';
    }
    if (preg_match(
            '/^retained-(reads|writes|metadata|processes|smb|overflow|disks)$/',
            $table)) {
        return 'retained';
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
        if ($m[1] === 'meta'
            && in_array($col, ['time_local', 'time_utc'], true)) {
            $col = 'time';
        }
        /* Retained explorer schema normalization: the old
         * Time/Record Time/Time Unix trio is now the
         * Time (Local)/(UTC) pair, Disk/Disks and Source/Sources
         * are unified, and Aggregate is the mixed-only Detail
         * column. Migrate saved sorts to the displayed column
         * instead of dropping the user's preference. */
        if (strpos($m[1], 'retained-') === 0) {
            $legacySortCols = [
                'time_local' => 'time',
                'time_utc' => 'time',
                'capture_time' => 'time',
                'record_time' => 'time',
                'time_unix' => 'time',
                'event_time' => 'time',
                'event_time_local' => 'time',
                'event_time_utc' => 'time',
                'disk' => 'disks', 'device' => 'disks',
                'logical' => 'disks', 'pool' => 'disks',
                'source' => 'sources',
                'aggregate' => 'detail',
            ];
            if (isset($legacySortCols[$col])) {
                $col = $legacySortCols[$col];
            }
        }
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
// Table column order/widths, persisted in flash like sorts.
// Stored as table_columns="reads=correlation_id,time@384,disks@288;
// retained-reads=correlation_id,time@384,rel@520". By-disk tables
// share the single bydisk layout. Widths are CSS pixels, bounded
// 48..1600. Duplicate display-time spellings (time_utc,
// capture_time) are deliberately not layout columns: one stored
// UTC instant renders as the single Time column, with provenance
// in its tooltip/export fields.
const IOLENS_TABLE_LAYOUT_COLUMNS = [
    'file' => ['correlation_id', 'time', 'disks', 'share',
               'source', 'file', 'windows', 'events', 'other',
               'last_seen'],
    'meta' => ['correlation_id', 'time', 'event_sequence',
               'type', 'disk', 'source', 'pid', 'file_old',
               'file_new', 'count'],
    'proc' => ['correlation_id', 'time', 'process', 'pid',
               'read_mbs', 'write_mbs', 'block_read',
               'block_write'],
    'smb' => ['correlation_id', 'time', 'client', 'user',
              'share', 'access', 'file', 'count', 'pid'],
    'retained' => ['correlation_id', 'time', 'event_sequence',
               'detail', 'disks', 'share', 'sources', 'client',
               'user', 'process', 'comm', 'type', 'access',
               'pid', 'old', 'new', 'path', 'rel', 'file',
               'dir', 'directory', 'direction', 'files',
               'reads', 'writes', 'opens', 'events', 'count',
               'distinct_refused', 'distinct_lower_bound',
               'read_mbs', 'write_mbs', 'block_read_mbs',
               'block_write_mbs', 'read_iops', 'write_iops',
               'iops', 'util', 'util_pct', 'rate_mbs',
               'last_seen', 'deleted'],
];
function iolens_table_layout_kind($table) {
    if ($table === 'reads' || $table === 'writes'
        || $table === 'bydisk') {
        return 'file';
    }
    if (preg_match(
            '/^retained-(reads|writes|metadata|processes|smb|overflow|disks)$/',
            $table)) {
        return 'retained';
    }
    return in_array($table, ['meta', 'proc', 'smb'], true)
        ? $table : null;
}
function iolens_validate_table_columns($v) {
    if (!is_string($v)) return null;
    $v = trim($v);
    if ($v === '') return '';
    $entries = explode(';', $v);
    if (count($entries) > 16) return null;
    $out = [];
    foreach ($entries as $entry) {
        if (!preg_match('/^([a-z0-9][a-z0-9_-]*)=(.+)$/',
                        trim($entry), $m)) {
            return null;
        }
        $kind = iolens_table_layout_kind($m[1]);
        if ($kind === null) return null;
        $cols = explode(',', $m[2]);
        if (count($cols) > 24) return null;
        $seen = [];
        $clean = [];
        foreach ($cols as $col) {
            if (!preg_match('/^([a-z][a-z0-9_]*)(?:@([0-9]+))?$/',
                            trim($col), $cm)
                || isset($seen[$cm[1]])
                || !in_array($cm[1],
                    IOLENS_TABLE_LAYOUT_COLUMNS[$kind], true)) {
                return null;
            }
            $seen[$cm[1]] = true;
            if (isset($cm[2]) && $cm[2] !== '') {
                $w = intval($cm[2]);
                if ($w < 48 || $w > 1600
                    || (string) $w !== $cm[2]) {
                    return null;
                }
                $clean[] = $cm[1] . '@' . $w;
            } else {
                $clean[] = $cm[1];
            }
        }
        $out[$m[1]] = $m[1] . '=' . implode(',', $clean);
    }
    ksort($out);
    return implode(';', $out);
}
function iolens_normalize_table_columns($v) {
    if (!is_string($v) || trim($v) === '') return '';
    $kept = [];
    foreach (explode(';', $v) as $entry) {
        $clean = iolens_validate_table_columns(trim($entry));
        if ($clean !== null && $clean !== '') {
            $kept[] = $clean;
            if (count($kept) >= 16) break;
        }
    }
    return iolens_validate_table_columns(
        implode(';', $kept)) ?? '';
}
// Daemon collection interval: only these steps are accepted, so a
// hand-edited or hostile value can never reach the daemon flag.
const IOLENS_SECTION_IDS = ['iol-settings', 'iol-settings-extended',
    'iol-settings-data', 'iol-snapshots', 'iol-disks', 'iol-reads', 'iol-writes',
    'iol-by-disk', 'iol-metadata', 'iol-processes', 'iol-smb',
    'iol-history', 'iol-diagnostics'];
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
    'proc', 'smb', 'retained'];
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
/* Contextual filename policy normalization/migration.
 * capture_filenames governs live history, retained_filenames
 * governs extended history: no/no aggregates everywhere,
 * yes/no full live with aggregate extended, yes/yes full
 * everywhere. Missing capture defaults to yes and preserves
 * retained_filenames (upgrade changes neither behavior).
 * Only exact "no" turns either policy off. Capture off with
 * retain on is invalid and normalizes retain to no; it never
 * silently turns live capture on. */
function iolens_normalize_filename_policy($cfg) {
    $cfg['capture_filenames'] =
        (($cfg['capture_filenames'] ?? 'yes') === 'no') ? 'no' : 'yes';
    $cfg['retained_filenames'] =
        (($cfg['retained_filenames'] ?? 'yes') === 'no') ? 'no' : 'yes';
    if ($cfg['capture_filenames'] === 'no') {
        $cfg['retained_filenames'] = 'no';
    }
    return $cfg;
}
/* Display time zone: presentation only. Stored instants stay
 * UTC; the browser transforms the one Time column into this
 * zone. Values: "UTC" (default), "local" (browser zone), or
 * an IANA name. Anything else normalizes to UTC. */
function iolens_normalize_display_time_zone($v) {
    if ($v === 'local' || $v === 'UTC') return $v;
    if (is_string($v)
        && in_array($v, DateTimeZone::listIdentifiers(), true)) {
        return $v;
    }
    return 'UTC';
}
function iolens_normalize_retained($cfg) {
    $cfg['retained_enabled'] = (($cfg['retained_enabled'] ?? 'no') === 'yes') ? 'yes' : 'no';
    $cfg = iolens_normalize_filename_policy($cfg);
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

/* Timestamp correlation helpers.
 *
 * Stored instants are one UTC RFC3339Nano string per
 * snapshot/record/event. Legacy segments/state may carry a
 * local offset; parsing here converts to UTC while
 * preserving nanoseconds (PHP DateTime only keeps
 * microseconds, so the fraction is handled as text).
 * Ranges are unix-second bounds from the UI: `from` is
 * inclusive, `to` covers its whole second, so an event at
 * 12:00:55.9 belongs to a range ending 12:00:55. Sorting
 * and range checks compare the full instant, never the
 * displayed zone. */
function iolens_format_instant_utc($sec, $nanos) {
    $base = gmdate('Y-m-d\TH:i:s', $sec);
    if ($nanos <= 0) return $base . 'Z';
    $frac = rtrim(sprintf('%09d', $nanos), '0');
    return $base . '.' . $frac . 'Z';
}
function iolens_parse_instant($v) {
    if (!is_string($v)) return null;
    if (!preg_match('/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})'
        . '(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/', $v, $m)) {
        return null;
    }
    $year = intval($m[1]); $month = intval($m[2]);
    $day = intval($m[3]); $hour = intval($m[4]);
    $min = intval($m[5]); $secOfMin = intval($m[6]);
    if (!checkdate($month, $day, $year) || $hour > 23
        || $min > 59 || $secOfMin > 60) {
        return null;
    }
    $nanos = isset($m[7]) && $m[7] !== ''
        ? intval(str_pad($m[7], 9, '0')) : 0;
    $offset = 0;
    if ($m[8] !== 'Z') {
        $oh = intval(substr($m[8], 1, 2));
        $om = intval(substr($m[8], 4, 2));
        if ($oh > 14 || $om > 59) return null;
        $offset = ($oh * 3600 + $om * 60)
            * ($m[8][0] === '-' ? -1 : 1);
    }
    $sec = gmmktime($hour, $min, $secOfMin, $month, $day, $year)
        - $offset;
    if ($sec === false) return null;
    return ['sec' => $sec, 'nanos' => $nanos,
        'utc' => iolens_format_instant_utc($sec, $nanos),
        'sort' => gmdate('Y-m-d\TH:i:s', $sec) . '.'
            . sprintf('%09d', $nanos) . 'Z'];
}
function iolens_normalize_instant_utc($v) {
    $p = iolens_parse_instant($v);
    return $p === null ? null : $p['utc'];
}
function iolens_instant_add_seconds($instant, $deltaSec) {
    if ($instant === null) return null;
    $totalNanos = intval(round($deltaSec * 1000000000));
    $sec = $instant['sec'] + intdiv($totalNanos, 1000000000);
    $nanos = $instant['nanos'] + ($totalNanos % 1000000000);
    if ($nanos >= 1000000000) { $sec++; $nanos -= 1000000000; }
    if ($nanos < 0) { $sec--; $nanos += 1000000000; }
    return ['sec' => $sec, 'nanos' => $nanos,
        'utc' => iolens_format_instant_utc($sec, $nanos),
        'sort' => gmdate('Y-m-d\TH:i:s', $sec) . '.'
            . sprintf('%09d', $nanos) . 'Z'];
}
function iolens_instant_in_range($instant, $range) {
    if ($instant === null) return false;
    if ($range['from'] !== null
        && $instant['sec'] < $range['from']) return false;
    if ($range['to'] !== null
        && $instant['sec'] > $range['to']) return false;
    return true;
}
function iolens_valid_correlation_id($v) {
    return is_string($v) && $v !== '' && strlen($v) <= 128
        && preg_match('/^[A-Za-z0-9][A-Za-z0-9._:-]*$/', $v);
}
/* Legacy records predate correlation IDs: derive a stable
 * fallback from segment + record instant + byte offset and
 * label it legacy, never pretending it was stored. */
function iolens_legacy_correlation_id($segment, $offset, $capture) {
    $stem = is_string($segment)
        ? preg_replace('/\.jsonl$/', '', $segment) : 'segment';
    $stamp = $capture === null ? 'unknown-time'
        : preg_replace('/[^0-9A-Za-z]/', '', $capture['utc']);
    return 'legacy-' . $stem . '-' . $stamp . '-'
        . sprintf('%012d', max(0, intval($offset)));
}

/* Retained-history query (feature/extended-history).
 *
 * POST action=retained_query, dual CSRF as every POST here.
 * Params:
 *   table  reads|writes|metadata|processes|smb|overflow|disks
 *   from   optional unix seconds, inclusive (record time)
 *   to     optional unix seconds, inclusive (record time)
 *   cursor optional opaque cursor from a previous response;
 *          bound to table/from/to/disks/q, not to limit
 *   limit  optional 10|25|50|100|500, default 25 (500 export walk)
 *   disks  optional comma list of exact logical disk/device
 *          filters (at most 64, deduplicated); a row matches
 *          when any of its disks is in the list
 *   disk   legacy single-disk form of disks; when both are
 *          sent the validated union applies
 *   q      optional search grammar (see iolens_search_parse):
 *          juxtaposition AND, uppercase AND/OR/NOT, -term,
 *          parentheses, "quoted phrases", field: scopes, and
 *          * ? wildcards; a bare term is the original
 *          case-insensitive substring over the row JSON
 * Response: {ok, table, limit, from, to, disk, disks, q, rows,
 *   next_cursor, scanned_records, scanned_bytes, truncated_scan,
 *   malformed_records, retained:{available,path,pool,segments,
 *   bytes,segment_bytes,oldest,newest,span_sec}}
 * Rows are chronological (segment, record, row order as stored),
 * flattened with the record instant as time (one ISO instant;
 * the explorer renders it as Time (Local) + Time (UTC), never
 * Record Time/Time Unix duplicates) and window_sec added.
 * Metadata rows keep their event time as event_time. Every row
 * is normalized to one schema per table (see
 * iolens_retained_normalize_row): aggregate/detail, unified
 * disks[] and sources[], share identity, and direction, for
 * full, aggregate, and legacy stored shapes alike.
 * Filenames-off aggregates map onto the same tables with
 * aggregate=true. Scanning is streamed line by line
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
const IOLENS_RETAINED_SERIES_SCAN_BYTES = 1073741824; // 1 GiB
const IOLENS_RETAINED_SERIES_SCAN_RECORDS = 400000;
const IOLENS_RETAINED_SERIES_SCAN_SECONDS = 12.0;
const IOLENS_RETAINED_SERIES_MAX_DISKS = 64;
const IOLENS_RETAINED_SORT_MAX_LOCATORS = 250000;
function iolens_retained_error($status, $error, $extra = []) {
    http_response_code($status);
    echo json_encode(array_merge(
        ['ok' => false, 'error' => $error], $extra));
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
/* True when config says aggregate for extended history:
 * capture off OR retained filenames off (after policy
 * normalization, capture off already forces retain off).
 * Query/export then enforce aggregates even if a segment
 * still holds filename records (transform pending/failed,
 * config edited while the daemon was stopped), so the
 * privacy switch cannot leak through the explorer while it
 * is being finalized. Missing capture defaults to yes and
 * preserves retained_filenames. */
function iolens_retained_aggregate_only($source = 'extended') {
    static $cached = [];
    if (isset($cached[$source])) return $cached[$source];
    global $pluginDir, $cfgFile;
    $cfg = @parse_ini_file($pluginDir . '/default.cfg') ?: [];
    $user = @parse_ini_file($cfgFile);
    if (is_array($user)) $cfg = array_merge($cfg, $user);
    $cfg = iolens_normalize_filename_policy($cfg);
    /* RAM follows live capture policy only; Extended History
       also follows the retain policy. */
    $cached[$source] = $cfg['capture_filenames'] === 'no'
        || ($source !== 'ram'
            && $cfg['retained_filenames'] === 'no');
    return $cached[$source];
}
/* Normalized retained-row schema (explorer columns).
 *
 * Stored shapes differ by era and filename policy: full joined
 * rows carry disks[]/sources[]/share, file aggregates carry a
 * singular disk + source string, metadata carries disk/source,
 * SMB aggregates may be legacy access-count maps with no
 * identity at all, and aggregate joined rows overload dir as
 * the direction string while full rows use it as the boolean
 * directory flag. The explorer must not union those spellings
 * into duplicate Disk+Disks / Source+Sources / Dir+Direction
 * columns, so every row leaving iolens_retained_rows is
 * rewritten to one schema:
 *   aggregate  bool, plus detail 'aggregate'|'full' (the
 *              explorer shows Detail only for mixed datasets)
 *   disks      string[] unified from disks/disk/device/logical
 *   share      string ('' when unknown or redacted; derived
 *              from a legacy share/... path when the stored
 *              row predates the share field)
 *   sources    string[] unified from sources/source (reads,
 *              writes, metadata; SMB client/user and overflow
 *              process keep their own identity columns)
 *   direction  'read'|'write' on reads/writes rows; dir is
 *              then only the boolean directory flag (overflow
 *              keeps dir as its parent-directory path)
 * Internal/record-level keys (members, pids, truncation
 * counters) never reach the explorer. Unknown identity stays
 * empty: normalization never invents a share or source. */
function iolens_retained_string_list($values) {
    $out = [];
    $seen = [];
    foreach ($values as $v) {
        if (is_array($v)) {
            foreach (iolens_retained_string_list($v) as $item) {
                if (!isset($seen[$item])) {
                    $seen[$item] = true;
                    $out[] = $item;
                }
            }
            continue;
        }
        if (!is_string($v)) continue;
        $v = trim($v);
        if ($v === '' || $v === '[REDACTED]') continue;
        if (!isset($seen[$v])) {
            $seen[$v] = true;
            $out[] = $v;
        }
    }
    return $out;
}
function iolens_retained_normalize_row($row, $table) {
    if (!is_array($row)) return $row;
    $aggregate = !empty($row['aggregate']);
    $row['aggregate'] = $aggregate;
    $row['detail'] = $aggregate ? 'aggregate' : 'full';
    foreach (['members', 'pids', 'aggregate_only', 'v',
              'system_noise', 'overflows', 'sampled_dropped',
              'reads_truncated', 'writes_truncated',
              'processes_truncated', 'smb_truncated',
              'metadata_truncated', 'metadata_seq_from',
              'metadata_seq_to'] as $internal) {
        unset($row[$internal]);
    }
    foreach (array_keys($row) as $key) {
        if (is_string($key) && $key !== ''
            && $key[0] === '_') {
            unset($row[$key]);
        }
    }
    /* One disk identity: disks[] (DiskRate device, metadata /
     * overflow / aggregate disk, legacy logical/pool). */
    $row['disks'] = iolens_retained_string_list([
        $row['disks'] ?? null, $row['disk'] ?? null,
        $row['device'] ?? null, $row['logical'] ?? null,
        $row['pool'] ?? null,
    ]);
    unset($row['disk'], $row['logical'], $row['pool']);
    if ($table !== 'disks') unset($row['device']);
    /* Share identity, with legacy derivation from the stored
     * share/... path form (reads/writes rel, metadata
     * path/old/new). SMB rel is share-relative, so it is never
     * used to derive a share. */
    $share = $row['share'] ?? null;
    if (!is_string($share) || $share === '[REDACTED]') {
        $share = '';
    }
    if ($share === ''
        && in_array($table, ['reads', 'writes', 'metadata'],
                    true)) {
        foreach (['rel', 'path', 'new', 'old'] as $pathKey) {
            $path = $row[$pathKey] ?? null;
            if (!is_string($path) || $path === '[REDACTED]') {
                continue;
            }
            $slash = strpos($path, '/');
            if ($slash !== false && $slash > 0) {
                $share = substr($path, 0, $slash);
                break;
            }
        }
    }
    if (in_array($table,
                 ['reads', 'writes', 'metadata', 'smb'], true)) {
        $row['share'] = $share;
    } else {
        unset($row['share']);
    }
    /* One source identity where the table has one. */
    if (in_array($table, ['reads', 'writes', 'metadata'],
                 true)) {
        $row['sources'] = iolens_retained_string_list([
            $row['sources'] ?? null, $row['source'] ?? null,
        ]);
    } else {
        unset($row['sources']);
    }
    unset($row['source']);
    /* Direction vs directory flag: aggregate joined rows and
     * file aggregates spell direction as dir='read'|'write';
     * full rows use dir as a boolean. Overflow dir is a path
     * and is left alone. */
    if ($table === 'reads' || $table === 'writes') {
        $direction = $table === 'reads' ? 'read' : 'write';
        $storedDir = $row['direction'] ?? null;
        if ($storedDir === 'read' || $storedDir === 'write') {
            $direction = $storedDir;
        } elseif (isset($row['dir'])
                  && ($row['dir'] === 'read'
                      || $row['dir'] === 'write')) {
            $direction = $row['dir'];
        }
        $row['direction'] = $direction;
        $row['dir'] = isset($row['dir'])
            && is_bool($row['dir']) && $row['dir'];
        $row['reads'] = intval($row['reads'] ?? 0);
        $row['writes'] = intval($row['writes'] ?? 0);
        $row['events'] = intval($row['events'] ?? 0);
        if ($row['events'] <= 0) {
            $row['events'] = $table === 'reads'
                ? $row['reads'] : $row['writes'];
        }
        $files = intval($row['files'] ?? 0);
        $row['files'] = $files > 0 ? $files : 1;
        if (isset($row['last_seen'])
            && (!is_string($row['last_seen'])
                || $row['last_seen'] === ''
                || strpos($row['last_seen'], '0001-') === 0)) {
            unset($row['last_seen']);
        }
    } elseif ($table === 'metadata') {
        $row['dir'] = !empty($row['dir']);
        $count = intval($row['count'] ?? 0);
        $row['count'] = $count > 0 ? $count : 1;
        unset($row['direction']);
    } elseif ($table === 'smb') {
        foreach (['client', 'user', 'access'] as $key) {
            $v = $row[$key] ?? null;
            $row[$key] = is_string($v) && $v !== '[REDACTED]'
                ? $v : '';
        }
        $row['deleted'] = !empty($row['deleted']);
        $count = intval($row['count'] ?? 0);
        $row['count'] = $count > 0 ? $count : 1;
        unset($row['direction']);
    } elseif ($table === 'processes') {
        if (!is_string($row['comm'] ?? null)
            || $row['comm'] === '') {
            $row['comm'] = is_string($row['process'] ?? null)
                ? $row['process'] : '';
        }
        unset($row['process']);
        $count = intval($row['count'] ?? 0);
        $row['count'] = $count > 0 ? $count : 1;
        unset($row['direction'], $row['disks']);
    } elseif ($table === 'overflow') {
        if (!is_string($row['process'] ?? null)
            || $row['process'] === '') {
            $row['process'] = is_string($row['comm'] ?? null)
                ? $row['comm'] : '';
        }
        unset($row['comm']);
        foreach (['reads', 'writes', 'opens', 'events',
                  'distinct_refused'] as $key) {
            $row[$key] = intval($row[$key] ?? 0);
        }
        $row['distinct_lower_bound'] =
            !empty($row['distinct_lower_bound']);
        unset($row['direction']);
    } elseif ($table === 'disks') {
        unset($row['direction']);
    }
    if (isset($row['pid'])) {
        $row['pid'] = intval($row['pid']);
    }
    return $row;
}
function iolens_retained_normalize_rows($rows, $table) {
    $out = [];
    foreach ($rows as $row) {
        $out[] = iolens_retained_normalize_row($row, $table);
    }
    return $out;
}
/* Decorate one retained row with its timestamp/correlation
 * facts. The record supplies the capture window and
 * correlation ID (rows inherit them; they are not repeated
 * per row in the segment). Metadata rows keep event receipt
 * distinct from the capture window that drained them.
 * Legacy records derive a labelled legacy correlation ID
 * from segment + instant + offset. */
/* Sparse records omit boot_epoch/sequence when the
 * correlation ID encodes them: 26-char boot stamp
 * YYYYMMDDTHHMMSS.nnnnnnnnnZ + '-' + 8 hex + '-' +
 * 12-digit sequence (48 chars). */
function iolens_correlation_facts($correlation) {
    if (!is_string($correlation)
        || !preg_match(
            '/^(\d{8}T\d{6}\.\d{9}Z)-[0-9a-fA-F]{8}-(\d{12})$/',
            $correlation, $m)) {
        return [null, null];
    }
    $boot = iolens_parse_instant($m[1]);
    return [$boot === null ? null : $boot['utc'],
            intval($m[2])];
}
function iolens_retained_decorate_row($row, $table, $rec,
                                      $segment, $offset) {
    if (!is_array($row)) return $row;
    $rawRowTime = $row['time'] ?? null;
    /* Record-level facts are identical for every row in one
     * record, and a scan decorates rows record by record, so
     * a one-entry cache keyed by segment+offset+instant+
     * sequence avoids re-parsing the same four instants for
     * every row (the dominant decorate cost on long ranges). */
    static $factsKey = null;
    static $facts = null;
    $key = $segment . '|' . $offset . '|'
        . (is_string($rec['time'] ?? null) ? $rec['time'] : '')
        . '|' . (is_numeric($rec['sequence'] ?? null)
            ? $rec['sequence'] : '');
    if ($key !== $factsKey) {
        $capture = iolens_parse_instant($rec['time'] ?? null);
        $window = iolens_retained_record_window($rec);
        $windowEnd = iolens_parse_instant(
            $rec['window_end'] ?? null);
        if ($windowEnd === null) $windowEnd = $capture;
        $windowStart = iolens_parse_instant(
            $rec['window_start'] ?? null);
        if ($windowStart === null && $windowEnd !== null
            && $window !== null) {
            $windowStart = iolens_instant_add_seconds(
                $windowEnd, -$window);
        }
        $correlation = $rec['correlation_id'] ?? null;
        $legacy = !iolens_valid_correlation_id($correlation);
        if ($legacy) {
            $correlation = iolens_legacy_correlation_id(
                $segment, $offset, $capture);
        }
        list($corrBoot, $corrSeq) =
            iolens_correlation_facts($correlation);
        $facts = [
            'correlation_id' => $correlation,
            'correlation_legacy' => $legacy,
            'sequence' => isset($rec['sequence'])
                && is_numeric($rec['sequence'])
                ? intval($rec['sequence']) : $corrSeq,
            'boot_epoch' => iolens_normalize_instant_utc(
                $rec['boot_epoch'] ?? null) ?? $corrBoot,
            'capture_time' => $capture === null
                ? null : $capture['utc'],
            'window_start_utc' => $windowStart === null
                ? null : $windowStart['utc'],
            'window_end_utc' => $windowEnd === null
                ? null : $windowEnd['utc'],
            'window_sec' => $window,
        ];
        $factsKey = $key;
    }
    $correlation = $facts['correlation_id'];
    $row['correlation_id'] = $correlation;
    $row['correlation_legacy'] = $facts['correlation_legacy'];
    $row['sequence'] = $facts['sequence'];
    $row['boot_epoch'] = $facts['boot_epoch'];
    $row['capture_time'] = $facts['capture_time'];
    $row['capture_time_utc'] = $row['capture_time'];
    $row['window_start_utc'] = $facts['window_start_utc'];
    $row['window_end_utc'] = $facts['window_end_utc'];
    $row['window_sec'] = $facts['window_sec'];
    /* Compat: row.time remains the capture instant. The
     * displayed/exported primary instant is time_utc. */
    $row['time'] = $row['capture_time'];
    if (isset($row['last_seen'])) {
        $seen = iolens_normalize_instant_utc($row['last_seen']);
        if ($seen === null) unset($row['last_seen']);
        else $row['last_seen'] = $seen;
    }
    if ($table === 'metadata') {
        $eventRaw = $row['event_time'] ?? ($row['event_time_last']
            ?? $rawRowTime);
        /* Full rows arrive with event receipt in time, which
         * the capture assignment above overwrote; callers
         * pass it through event_time. Aggregate rows carry
         * event_time_first/last when stored. */
        $event = iolens_parse_instant($eventRaw);
        $eventFirst = iolens_parse_instant(
            $row['event_time_first'] ?? null);
        $row['event_time'] = $event === null ? null : $event['utc'];
        $row['event_time_utc'] = $row['event_time'];
        $row['event_time_first'] = $eventFirst === null
            ? $row['event_time'] : $eventFirst['utc'];
        $row['event_sequence'] = isset($row['event_sequence'])
            && is_numeric($row['event_sequence'])
            ? intval($row['event_sequence']) : null;
        $row['event_sequence_last'] =
            isset($row['event_sequence_last'])
            && is_numeric($row['event_sequence_last'])
            ? intval($row['event_sequence_last']) : null;
        $captureCorr = $row['capture_correlation_id'] ?? null;
        $row['capture_correlation_id'] =
            iolens_valid_correlation_id($captureCorr)
            ? $captureCorr : $correlation;
        unset($row['event_time_last']);
        if ($event !== null) {
            $row['time_utc'] = $event['utc'];
            $row['time_kind'] = 'event';
        } else {
            $row['time_utc'] = $row['capture_time'];
            $row['time_kind'] = 'capture_window';
        }
    } else {
        $row['time_utc'] = $row['capture_time'];
        $row['time_kind'] = 'capture_window';
    }
    return $row;
}
function iolens_retained_correlation_match($row, $filter) {
    if ($filter === null || $filter === '') return true;
    foreach (['correlation_id', 'capture_correlation_id'] as $key) {
        $v = $row[$key] ?? null;
        if (is_string($v) && ($v === $filter
            || strpos($v, $filter) === 0)) {
            return true;
        }
    }
    return false;
}
function iolens_retained_correlation_param() {
    $v = $_POST['correlation_id'] ?? '';
    if ($v === null || $v === '') return null;
    if (!is_string($v) || strlen($v) > 128
        || !preg_match('/^[A-Za-z0-9][A-Za-z0-9._:-]*$/', $v)) {
        iolens_retained_error(400, 'bad_correlation_id');
    }
    return $v;
}

/* Exact element filters (Ctrl/Cmd+Click a cell): POST
 * filters = JSON array of {field, value} or
 * {field, values:[...], op}, at most 12 terms, whitelisted
 * fields, bounded values. Values within a dimension always
 * OR together. Shift+Ctrl+Click ANDs a dimension;
 * Alt+Ctrl+Click ORs across dimensions. The expression
 * evaluates strictly left-to-right, matching the
 * parenthesized flyover chips: (((A) AND (B)) OR (C)).
 * Matching is exact on
 * the normalized/decorated row (except an explicit
 * {path_prefix,label} value from a path pivot's
 * under-this-path action, which matches that path and
 * everything below it), with identity semantics
 * across tables (client/user also match SMB source strings,
 * process also matches source identity, share also matches
 * the share/ path prefix, file matches rel/path/old/new).
 * Tables with no such identity simply have no matching
 * rows, which the dropdown counts then show honestly. */
const IOLENS_RETAINED_FILTER_FIELDS = [
    'client', 'user', 'share', 'access', 'file', 'disk',
    'source', 'process', 'pid', 'type', 'detail', 'direction',
    'deleted', 'dir', 'event_sequence', 'count', 'events',
    'reads', 'writes', 'files', 'read_mbs', 'write_mbs',
    'block_read_mbs', 'block_write_mbs', 'read_iops',
    'write_iops', 'util_pct', 'distinct_refused', 'opens'];
function iolens_retained_filters_param() {
    $raw = $_POST['filters'] ?? '';
    if ($raw === null || $raw === '') return [];
    if (!is_string($raw) || strlen($raw) > 8192) {
        iolens_retained_error(400, 'bad_filters');
    }
    $decoded = json_decode($raw, true);
    if (!is_array($decoded) || count($decoded) > 12) {
        iolens_retained_error(400, 'bad_filters');
    }
    $out = [];
    foreach ($decoded as $f) {
        $values = null;
        if (is_array($f) && isset($f['values'])
                && is_array($f['values'])) {
            $values = array_values($f['values']);
        } elseif (is_array($f) && isset($f['value'])) {
            $values = [$f['value']];
        }
        if (!is_array($f)
            || !in_array($f['field'] ?? '',
                IOLENS_RETAINED_FILTER_FIELDS, true)
            || $values === null || !$values
            || count($values) > 12) {
            iolens_retained_error(400, 'bad_filters');
        }
        foreach ($values as $value) {
            /* Numeric bucket/range value {min,max,label}:
               displayed-precision pivot (0.05 => 0.045–<0.055)
               or one-sided >=min / <max. Bounds finite,
               at least one present, min<max when both. */
            if (is_array($value)
                    && array_key_exists('path_prefix', $value)) {
                /* Path pivot, under-this-path form:
                   {path_prefix:"nfk",label:"nfk/…"} matches
                   File nfk and nfk/... (never nfk2/...).
                   Exact string pivots stay exact, so an
                   exact File:nfk element filter ANDed with
                   search Nfk* honestly excludes deeper
                   paths; the UI warns about that pairing
                   and offers this form in the pivot menu. */
                $prefix = $value['path_prefix'];
                $label = $value['label'] ?? '';
                if (!in_array($f['field'], ['file', 'share'],
                        true)
                    || !is_string($prefix) || $prefix === ''
                    || strlen($prefix) > 512
                    || preg_match('//u', $prefix) !== 1
                    || preg_match('/[\x00-\x1F\x7F]/', $prefix)
                    || !is_string($label)
                    || strlen($label) > 560
                    || preg_match('/[\x00-\x1F\x7F]/', $label)) {
                    iolens_retained_error(400, 'bad_filters');
                }
                continue;
            }
            if (is_array($value)) {
                $min = $value['min'] ?? null;
                $max = $value['max'] ?? null;
                $label = $value['label'] ?? '';
                if (($min !== null && !is_numeric($min))
                    || ($max !== null && !is_numeric($max))
                    || ($min === null && $max === null)
                    || ($min !== null && $max !== null
                        && floatval($min) >= floatval($max))
                    || !is_string($label) || strlen($label) > 64
                    || preg_match('/[\x00-\x1F\x7F]/', $label)) {
                    iolens_retained_error(400, 'bad_filters');
                }
                continue;
            }
            if (!is_string($value) || $value === ''
                || strlen($value) > 512
                || preg_match('//u', $value) !== 1
                || preg_match('/[\x00-\x1F\x7F]/', $value)) {
                iolens_retained_error(400, 'bad_filters');
            }
        }
        $op = strtoupper(is_string($f['op'] ?? null)
            ? $f['op'] : 'AND');
        if ($op !== 'AND' && $op !== 'OR') {
            iolens_retained_error(400, 'bad_filters');
        }
        $seen = [];
        $unique = [];
        foreach ($values as $value) {
            $key = json_encode($value);
            if (!isset($seen[$key])) {
                $seen[$key] = true;
                $unique[] = $value;
            }
        }
        $out[] = ['field' => $f['field'], 'op' => $op,
                  'values' => $unique];
    }
    return $out;
}
function iolens_retained_filter_match($row, $filters) {
    $result = null;
    foreach ($filters as $f) {
        $field = $f['field'];
        $anyValue = false;
        foreach ($f['values'] as $value) {
        if (is_array($value)
                && array_key_exists('path_prefix', $value)) {
            $prefix = rtrim((string) $value['path_prefix'],
                '/');
            $candidates = [];
            if ($field === 'share'
                    && is_string($row['share'] ?? null)) {
                $candidates[] = $row['share'];
            }
            foreach (['rel', 'path', 'old', 'new'] as $k) {
                if (is_string($row[$k] ?? null)) {
                    $candidates[] = $row[$k];
                }
            }
            $match = false;
            foreach ($candidates as $candidate) {
                if ($candidate === $prefix
                    || strpos($candidate, $prefix . '/')
                        === 0) {
                    $match = true; break;
                }
            }
            if ($match) { $anyValue = true; break; }
            continue;
        }
        if (is_array($value)) {
            $actual = $row[$field] ?? null;
            $match = is_numeric($actual)
                && (($value['min'] ?? null) === null
                    || floatval($actual)
                        >= floatval($value['min']))
                && (($value['max'] ?? null) === null
                    || floatval($actual)
                        < floatval($value['max']));
            if ($match) { $anyValue = true; break; }
            continue;
        }
        $values = array_map('trim', explode(',', $value));
        $match = false;
        $str = function ($key) use ($row) {
            return isset($row[$key]) && is_string($row[$key])
                ? $row[$key] : null;
        };
        $sources = isset($row['sources'])
            && is_array($row['sources']) ? $row['sources'] : [];
        if ($str('source') !== null) $sources[] = $str('source');
        switch ($field) {
        case 'disk':
            $disks = isset($row['disks']) && is_array($row['disks'])
                ? $row['disks'] : [];
            foreach (['disk', 'device'] as $k) {
                if ($str($k) !== null) $disks[] = $str($k);
            }
            $match = (bool) array_intersect($values, $disks);
            break;
        case 'source':
            $match = (bool) array_intersect($values, $sources);
            break;
        case 'process':
            $candidates = $sources;
            foreach (['comm', 'process'] as $k) {
                if ($str($k) !== null) $candidates[] = $str($k);
            }
            $match = in_array($value, $candidates, true);
            break;
        case 'client':
            $match = $str('client') === $value;
            if (!$match) {
                foreach ($sources as $src) {
                    if (strpos($src, 'SMB ' . $value) === 0) {
                        $match = true; break;
                    }
                }
            }
            break;
        case 'user':
            $match = $str('user') === $value;
            if (!$match) {
                foreach ($sources as $src) {
                    if (substr($src, -strlen('(' . $value . ')'))
                            === '(' . $value . ')') {
                        $match = true; break;
                    }
                }
            }
            break;
        case 'share':
            $match = $str('share') === $value;
            if (!$match) {
                foreach (['rel', 'path', 'old', 'new'] as $k) {
                    $v = $str($k);
                    if ($v !== null
                        && strpos($v, $value . '/') === 0) {
                        $match = true; break;
                    }
                }
            }
            break;
        case 'file':
            foreach (['rel', 'path', 'old', 'new'] as $k) {
                if ($str($k) === $value) { $match = true; break; }
            }
            break;
        case 'detail':
            $match = (($row['detail'] ?? null) === $value)
                || (!empty($row['aggregate'])
                    && $value === 'aggregate')
                || (empty($row['aggregate'])
                    && $value === 'full');
            break;
        case 'deleted':
        case 'dir':
            $want = $value === 'true' || $value === '1';
            $match = isset($row[$field])
                && (bool) $row[$field] === $want;
            break;
        case 'event_sequence':
            $first = $row['event_sequence'] ?? null;
            $last = $row['event_sequence_last'] ?? $first;
            $match = is_numeric($first)
                && intval($value) >= intval($first)
                && intval($value) <= intval($last);
            break;
        default:
            if (isset($row[$field])) {
                $actual = $row[$field];
                if (is_bool($actual)) {
                    $match = ($actual ? 'true' : 'false') === $value;
                } elseif (is_numeric($actual)
                        && is_numeric($value)) {
                    $match = abs(floatval($actual)
                        - floatval($value)) < 0.000001;
                } else {
                    $match = (string) $actual === $value;
                }
            }
        }
        if ($match) { $anyValue = true; break; }
        }
        /* Left-to-right, no operator precedence. */
        if ($result === null) {
            $result = $anyValue;
        } elseif (($f['op'] ?? 'AND') === 'OR') {
            $result = $result || $anyValue;
        } else {
            $result = $result && $anyValue;
        }
    }
    return $result === null ? true : $result;
}


/* History search grammar (feature/history-index, v1).
 *
 * q is a small boolean grammar over decorated rows:
 *   query  := or
 *   or     := and (OR and)*
 *   and    := unary ((AND)? unary)*   ; juxtaposition = AND
 *   unary  := NOT unary | -atom | atom
 *   atom   := '(' or ')' | phrase | scoped | term
 *   phrase := '"' ... '"'             ; exact substring
 *   scoped := field ':' (phrase | term)
 *   term   := bareword, optional * ? wildcards
 * AND/OR/NOT are operators only uppercase; lowercase are
 * literal terms. A bare term or phrase is a case-insensitive
 * (ASCII, stripos) substring of the decorated row JSON
 * haystack (slashes and Unicode unescaped, so a bare path
 * like sync/Downloads matches the path it names). A scoped term
 * matches that field's identity values (see
 * iolens_search_field_values): plain/phrase scoped terms are
 * substrings of a value, scoped wildcards are anchored to
 * the whole value, unscoped wildcards are substring-anchored
 * over the haystack. \*, \? and \\ escape the literal
 * characters; any other backslash is literal. Caps: q at
 * most 512 bytes, at most 16 atoms, nesting (parentheses
 * and NOT/-) at most 4. Parse failures are bad_q with a
 * byte position and message, never a silent empty result.
 * Regex terms (/pattern/ as a whole atom, scoped or not)
 * are deferred to v2 (daemon RE2; PHP preg is a backtracking
 * engine and never runs a user pattern here): they parse-
 * error with that explanation. A bare path containing
 * slashes is not regex unless the whole atom is /.../ and
 * matches path values literally, quoted or not. */
const IOLENS_SEARCH_GRAMMAR_VERSION = 1;
const IOLENS_SEARCH_FIELDS = ['file', 'share', 'client',
    'user', 'process', 'disk', 'type', 'access', 'source',
    'dir', 'correlation'];
const IOLENS_SEARCH_FIELD_LABELS = [
    'file' => 'File', 'share' => 'Share',
    'client' => 'Client', 'user' => 'User',
    'process' => 'Process', 'disk' => 'Disk',
    'type' => 'Type', 'access' => 'Access',
    'source' => 'Source', 'dir' => 'Dir',
    'correlation' => 'Correlation'];
const IOLENS_SEARCH_MAX_BYTES = 512;
const IOLENS_SEARCH_MAX_TERMS = 16;
const IOLENS_SEARCH_MAX_NESTING = 4;
function iolens_search_parse_fail(&$st, $pos, $message) {
    if ($st['error'] === null) {
        $st['error'] = ['position' => $pos,
                        'message' => $message];
    }
    return null;
}
function iolens_search_skip_ws(&$st) {
    while ($st['pos'] < $st['len']) {
        $c = $st['q'][$st['pos']];
        if ($c !== ' ' && $c !== "\t") break;
        $st['pos']++;
    }
}
/* Uppercase operator at the cursor, or null. The word must
 * be delimited by whitespace, a parenthesis, or the end, so
 * ANDERSON and ANDrew stay literal terms. */
function iolens_search_operator_at($st) {
    foreach (['AND', 'OR', 'NOT'] as $op) {
        $n = strlen($op);
        if (substr($st['q'], $st['pos'], $n) !== $op) {
            continue;
        }
        $next = $st['pos'] + $n;
        if ($next >= $st['len']) return $op;
        $c = $st['q'][$next];
        if ($c === ' ' || $c === "\t" || $c === '('
            || $c === ')') {
            return $op;
        }
    }
    return null;
}
function iolens_search_make_atom(&$st, $field, $raw, $pos,
                                 $phrase) {
    $st['terms']++;
    if ($st['terms'] > IOLENS_SEARCH_MAX_TERMS) {
        return iolens_search_parse_fail($st, $pos,
            'Too many search terms (at most '
            . IOLENS_SEARCH_MAX_TERMS . ').');
    }
    if (!$phrase && strlen($raw) >= 2 && $raw[0] === '/'
        && substr($raw, -1) === '/') {
        return iolens_search_parse_fail($st, $pos,
            'Regex search is not supported yet; use * and ? '
            . 'wildcards instead, or quote the value to '
            . 'search it literally.');
    }
    $parts = [];
    $value = '';
    $wildcard = false;
    $literal = '';
    $flush = function () use (&$parts, &$literal) {
        if ($literal !== '') {
            $parts[] = ['lit', $literal];
            $literal = '';
        }
    };
    if ($phrase) {
        $value = $raw;
        if ($value === '') {
            return iolens_search_parse_fail($st, $pos,
                'Empty quoted phrase.');
        }
        $parts = [['lit', $value]];
    } else {
        $n = strlen($raw);
        for ($i = 0; $i < $n; $i++) {
            $c = $raw[$i];
            if ($c === '\\' && $i + 1 < $n
                && in_array($raw[$i + 1], ['*', '?', '\\'],
                            true)) {
                $literal .= $raw[$i + 1];
                $value .= $raw[$i + 1];
                $i++;
            } elseif ($c === '*' || $c === '?') {
                $flush();
                $parts[] = [$c === '*' ? 'star' : 'quest'];
                $value .= $c;
                $wildcard = true;
            } else {
                $literal .= $c;
                $value .= $c;
            }
        }
        $flush();
        if ($value === '') {
            return iolens_search_parse_fail($st, $pos,
                'Empty search term.');
        }
        if ($wildcard) {
            $hasLiteral = false;
            foreach ($parts as $part) {
                if ($part[0] === 'lit') $hasLiteral = true;
            }
            if (!$hasLiteral) {
                return iolens_search_parse_fail($st, $pos,
                    'A term that is only wildcards is not a '
                    . 'search; add literal text.');
            }
        }
    }
    $atom = ['op' => 'atom', 'field' => $field,
             'value' => $value, 'parts' => $parts,
             'wildcard' => $wildcard, 'phrase' => $phrase,
             'pos' => $pos, 'candidate_run' => null];
    if ($field === null && $wildcard) {
        /* Indexed candidate generation for an unscoped
         * wildcard uses one literal run as a substring
         * candidate filter (every haystack match contains
         * it), then verifies the full pattern exactly. Pick
         * the longest run that cannot match JSON syntax or
         * a key name; with none, the atom is exotic and
         * indexed segments scan instead. */
        $best = null;
        foreach ($parts as $part) {
            if ($part[0] !== 'lit') continue;
            $run = $part[1];
            if (preg_match('/[{}[\]:,"\\\\]/', $run)
                || preg_match('/[^\x00-\x7F]/', $run)) {
                continue;
            }
            $keyHit = false;
            foreach (iolens_idx_decorate_keys() as $key) {
                if (stripos($key, $run) !== false) {
                    $keyHit = true;
                    break;
                }
            }
            if ($keyHit) continue;
            if ($best === null
                || strlen($run) > strlen($best)) {
                $best = $run;
            }
        }
        $atom['candidate_run'] = $best;
    }
    return $atom;
}
function iolens_search_parse_phrase(&$st, $field) {
    $start = $st['pos'];
    $st['pos']++; // opening quote
    $value = '';
    while ($st['pos'] < $st['len']) {
        $c = $st['q'][$st['pos']];
        if ($c === '"') {
            $st['pos']++;
            if ($st['pos'] < $st['len']) {
                $next = $st['q'][$st['pos']];
                if ($next !== ' ' && $next !== "\t"
                    && $next !== '(' && $next !== ')') {
                    return iolens_search_parse_fail($st,
                        $st['pos'],
                        'Expected whitespace after the '
                        . 'quoted phrase.');
                }
            }
            return iolens_search_make_atom($st, $field,
                $value, $start, true);
        }
        if ($c === '\\' && $st['pos'] + 1 < $st['len']
            && in_array($st['q'][$st['pos'] + 1],
                        ['"', '\\', '*', '?'], true)) {
            $value .= $st['q'][$st['pos'] + 1];
            $st['pos'] += 2;
            continue;
        }
        $value .= $c;
        $st['pos']++;
    }
    return iolens_search_parse_fail($st, $start,
        'Unterminated quoted phrase.');
}
function iolens_search_parse_term(&$st, $field, $pos) {
    $start = $st['pos'];
    while ($st['pos'] < $st['len']) {
        $c = $st['q'][$st['pos']];
        if ($c === ' ' || $c === "\t" || $c === '('
            || $c === ')') {
            break;
        }
        $st['pos']++;
    }
    $raw = substr($st['q'], $start, $st['pos'] - $start);
    if ($raw === '') {
        return iolens_search_parse_fail($st, $pos,
            $field === null ? 'Expected a search term.'
                : 'Missing value after ' . $field . ':');
    }
    return iolens_search_make_atom($st, $field, $raw,
        $pos, false);
}
function iolens_search_parse_atom(&$st, $depth) {
    iolens_search_skip_ws($st);
    $pos = $st['pos'];
    if ($pos >= $st['len']) {
        return iolens_search_parse_fail($st, $pos,
            'Expected a search term.');
    }
    $c = $st['q'][$pos];
    if ($c === '(') {
        if ($depth >= IOLENS_SEARCH_MAX_NESTING) {
            return iolens_search_parse_fail($st, $pos,
                'Search nesting is too deep (at most '
                . IOLENS_SEARCH_MAX_NESTING . ').');
        }
        $st['pos']++;
        iolens_search_skip_ws($st);
        if ($st['pos'] < $st['len']
            && $st['q'][$st['pos']] === ')') {
            return iolens_search_parse_fail($st, $pos,
                'Empty parenthesized group.');
        }
        $inner = iolens_search_parse_or($st, $depth + 1);
        if ($inner === null) return null;
        iolens_search_skip_ws($st);
        if ($st['pos'] >= $st['len']
            || $st['q'][$st['pos']] !== ')') {
            return iolens_search_parse_fail($st, $pos,
                'Missing closing parenthesis.');
        }
        $st['pos']++;
        return $inner;
    }
    if ($c === ')') {
        return iolens_search_parse_fail($st, $pos,
            'Unexpected closing parenthesis.');
    }
    if ($c === '"') {
        return iolens_search_parse_phrase($st, null);
    }
    $rest = substr($st['q'], $pos);
    if (preg_match('/\A([A-Za-z_][A-Za-z0-9_]*):/', $rest,
                   $m)) {
        $field = strtolower($m[1]);
        if (!in_array($field, IOLENS_SEARCH_FIELDS, true)) {
            return iolens_search_parse_fail($st, $pos,
                'Unknown search field "' . $m[1]
                . '". Valid fields: '
                . implode(', ', IOLENS_SEARCH_FIELDS) . '.');
        }
        $st['pos'] += strlen($m[0]);
        if ($st['pos'] < $st['len']
            && $st['q'][$st['pos']] === '"') {
            return iolens_search_parse_phrase($st, $field);
        }
        return iolens_search_parse_term($st, $field, $pos);
    }
    return iolens_search_parse_term($st, null, $pos);
}
function iolens_search_parse_unary(&$st, $depth) {
    iolens_search_skip_ws($st);
    $pos = $st['pos'];
    $op = iolens_search_operator_at($st);
    if ($op === 'NOT') {
        if ($depth >= IOLENS_SEARCH_MAX_NESTING) {
            return iolens_search_parse_fail($st, $pos,
                'Search nesting is too deep (at most '
                . IOLENS_SEARCH_MAX_NESTING . ').');
        }
        $st['pos'] += 3;
        iolens_search_skip_ws($st);
        $next = iolens_search_operator_at($st);
        if ($st['pos'] >= $st['len']
            || $st['q'][$st['pos']] === ')'
            || $next === 'AND' || $next === 'OR') {
            return iolens_search_parse_fail($st, $pos,
                'NOT needs a term after it.');
        }
        $child = iolens_search_parse_unary($st, $depth + 1);
        if ($child === null) return null;
        return ['op' => 'not', 'child' => $child];
    }
    if ($pos < $st['len'] && $st['q'][$pos] === '-') {
        $nextPos = $pos + 1;
        if ($nextPos >= $st['len']
            || $st['q'][$nextPos] === ' '
            || $st['q'][$nextPos] === "\t"
            || $st['q'][$nextPos] === ')') {
            return iolens_search_parse_fail($st, $pos,
                '"-" needs a term after it; quote it to '
                . 'search a literal hyphen.');
        }
        if ($depth >= IOLENS_SEARCH_MAX_NESTING) {
            return iolens_search_parse_fail($st, $pos,
                'Search nesting is too deep (at most '
                . IOLENS_SEARCH_MAX_NESTING . ').');
        }
        $st['pos']++;
        $child = iolens_search_parse_unary($st, $depth + 1);
        if ($child === null) return null;
        return ['op' => 'not', 'child' => $child];
    }
    if ($op === 'AND' || $op === 'OR') {
        return iolens_search_parse_fail($st, $pos,
            'Unexpected ' . $op . '; it needs a term '
            . 'before it.');
    }
    return iolens_search_parse_atom($st, $depth);
}
function iolens_search_parse_and(&$st, $depth) {
    $first = iolens_search_parse_unary($st, $depth);
    if ($first === null) return null;
    $children = [$first];
    while (true) {
        iolens_search_skip_ws($st);
        if ($st['pos'] >= $st['len']
            || $st['q'][$st['pos']] === ')') {
            break;
        }
        $op = iolens_search_operator_at($st);
        if ($op === 'OR') break;
        if ($op === 'AND') {
            $opPos = $st['pos'];
            $st['pos'] += 3;
            iolens_search_skip_ws($st);
            $next = iolens_search_operator_at($st);
            if ($st['pos'] >= $st['len']
                || $st['q'][$st['pos']] === ')'
                || $next === 'AND' || $next === 'OR') {
                return iolens_search_parse_fail($st, $opPos,
                    'AND needs a term after it.');
            }
        }
        $child = iolens_search_parse_unary($st, $depth);
        if ($child === null) return null;
        $children[] = $child;
    }
    if (count($children) === 1) return $children[0];
    return ['op' => 'and', 'children' => $children];
}
function iolens_search_parse_or(&$st, $depth) {
    $first = iolens_search_parse_and($st, $depth);
    if ($first === null) return null;
    $children = [$first];
    while (true) {
        iolens_search_skip_ws($st);
        if (iolens_search_operator_at($st) !== 'OR') break;
        $opPos = $st['pos'];
        $st['pos'] += 2;
        iolens_search_skip_ws($st);
        $next = iolens_search_operator_at($st);
        if ($st['pos'] >= $st['len']
            || $st['q'][$st['pos']] === ')'
            || $next === 'AND' || $next === 'OR') {
            return iolens_search_parse_fail($st, $opPos,
                'OR needs a term after it.');
        }
        $child = iolens_search_parse_and($st, $depth);
        if ($child === null) return null;
        $children[] = $child;
    }
    if (count($children) === 1) return $children[0];
    return ['op' => 'or', 'children' => $children];
}
/* Parse q. Returns ['ast' => node|null] for a valid query
 * (null ast = empty/whitespace q, no search), or
 * ['error' => ['position' => byte offset, 'message' => …]]. */
function iolens_search_parse($q) {
    if (strlen($q) > IOLENS_SEARCH_MAX_BYTES) {
        return ['error' => [
            'position' => IOLENS_SEARCH_MAX_BYTES,
            'message' => 'Search is too long (at most '
                . IOLENS_SEARCH_MAX_BYTES . ' bytes).']];
    }
    $st = ['q' => $q, 'len' => strlen($q), 'pos' => 0,
           'terms' => 0, 'error' => null];
    iolens_search_skip_ws($st);
    if ($st['pos'] >= $st['len']) return ['ast' => null];
    $ast = iolens_search_parse_or($st, 0);
    if ($st['error'] !== null) return ['error' => $st['error']];
    iolens_search_skip_ws($st);
    if ($st['pos'] < $st['len']) {
        $message = $q[$st['pos']] === ')'
            ? 'Unexpected closing parenthesis.'
            : 'Unexpected text after the search.';
        return ['error' => ['position' => $st['pos'],
                            'message' => $message]];
    }
    return ['ast' => $ast];
}
/* q request param shared by the cursor and paged queries.
 * Returns [q, ast]; invalid q is bad_q with position and
 * message so the UI can underline the problem. */
function iolens_retained_search_param() {
    $q = $_POST['q'] ?? '';
    if ($q === null) $q = '';
    if (!is_string($q) || preg_match('//u', $q) !== 1
        || preg_match('/[\x00-\x08\x0B-\x1F\x7F]/', $q)) {
        iolens_retained_error(400, 'bad_q', [
            'position' => 0,
            'message' => 'Search contains invalid '
                . 'characters.']);
    }
    $parsed = iolens_search_parse($q);
    if (isset($parsed['error'])) {
        iolens_retained_error(400, 'bad_q',
            $parsed['error']);
    }
    return [$q, $parsed['ast']];
}
/* Split a string into UTF-8 characters (invalid bytes are
 * single-byte characters) for ? wildcard matching: ? is one
 * character, not one byte. Case folding is ASCII-only,
 * matching stripos. */
function iolens_search_chars($s) {
    $chars = [];
    $n = strlen($s);
    for ($i = 0; $i < $n;) {
        $b = ord($s[$i]);
        $width = 1;
        if ($b >= 0xC2 && $b <= 0xDF) $width = 2;
        elseif ($b >= 0xE0 && $b <= 0xEF) $width = 3;
        elseif ($b >= 0xF0 && $b <= 0xF4) $width = 4;
        if ($width > 1) {
            if ($i + $width > $n) {
                $width = 1;
            } else {
                for ($j = 1; $j < $width; $j++) {
                    $cb = ord($s[$i + $j]);
                    if ($cb < 0x80 || $cb > 0xBF) {
                        $width = 1;
                        break;
                    }
                }
            }
        }
        $chars[] = substr($s, $i, $width);
        $i += $width;
    }
    return $chars;
}
function iolens_search_fold_char($c) {
    return strlen($c) === 1 && $c >= 'A' && $c <= 'Z'
        ? strtolower($c) : $c;
}
/* Wildcard match of atom parts against one value. Anchored
 * matches the whole value (scoped terms); substring-
 * anchored matches any substring (unscoped terms). Greedy
 * star backtracking, linear-ish, no regex engine. */
function iolens_search_wildcard_match($parts, $value,
                                      $anchored) {
    $pattern = [];
    if (!$anchored) $pattern[] = ['star'];
    foreach ($parts as $part) {
        if ($part[0] === 'lit') {
            foreach (iolens_search_chars($part[1]) as $c) {
                $pattern[] = ['char',
                    iolens_search_fold_char($c)];
            }
        } else {
            $pattern[] = $part;
        }
    }
    if (!$anchored) $pattern[] = ['star'];
    $chars = [];
    foreach (iolens_search_chars($value) as $c) {
        $chars[] = iolens_search_fold_char($c);
    }
    $p = 0;
    $v = 0;
    $starP = -1;
    $starV = 0;
    $pn = count($pattern);
    $vn = count($chars);
    while ($v < $vn) {
        if ($p < $pn && $pattern[$p][0] === 'quest') {
            $p++;
            $v++;
        } elseif ($p < $pn && $pattern[$p][0] === 'char'
                  && $pattern[$p][1] === $chars[$v]) {
            $p++;
            $v++;
        } elseif ($p < $pn && $pattern[$p][0] === 'star') {
            $starP = $p;
            $starV = $v;
            $p++;
        } elseif ($starP >= 0) {
            $p = $starP + 1;
            $starV++;
            $v = $starV;
        } else {
            return false;
        }
    }
    while ($p < $pn && $pattern[$p][0] === 'star') $p++;
    return $p === $pn;
}
function iolens_search_scalar_form($v) {
    if (is_string($v)) return $v;
    if (is_bool($v)) return $v ? 'true' : 'false';
    if (is_int($v) || is_float($v)) {
        $form = json_encode($v);
        return $form === false ? null : $form;
    }
    return null;
}
/* Parse an SMB source label "SMB <client> (<user>)" (either
 * part may be absent) into [client|null, user|null]. */
function iolens_search_smb_parse($source) {
    if (!is_string($source)
        || strpos($source, 'SMB ') !== 0) {
        return [null, null];
    }
    $rest = substr($source, 4);
    if (preg_match('/\A\(([^()]*)\)\z/', $rest, $m)) {
        return [null, $m[1] === '' ? null : $m[1]];
    }
    if (preg_match('/\A(.+) \(([^()]*)\)\z/', $rest, $m)) {
        return [$m[1], $m[2] === '' ? null : $m[2]];
    }
    return [$rest === '' ? null : $rest, null];
}
/* Identity values for one search field on a decorated row,
 * mirroring iolens_retained_filter_match semantics: file is
 * rel/path/old/new; share is the share plus the first path
 * component; client/user are direct plus the SMB source
 * parse; process is comm/process/sources; source is
 * sources/source; disk is disks/disk/device/logical/pool;
 * type/access/dir are their scalar string forms (dir bool
 * is true/false, overflow dir is its path); correlation is
 * correlation_id/capture_correlation_id. Empty values are
 * dropped; [REDACTED] stays a value here (it is what the
 * row shows) but is never suggested. */
function iolens_search_field_values($row, $field) {
    $values = [];
    $add = function ($v) use (&$values) {
        if (is_string($v) && $v !== ''
            && !in_array($v, $values, true)) {
            $values[] = $v;
        }
    };
    $str = function ($key) use ($row) {
        return isset($row[$key]) && is_string($row[$key])
            ? $row[$key] : null;
    };
    $sources = [];
    if (isset($row['sources']) && is_array($row['sources'])) {
        foreach ($row['sources'] as $s) {
            if (is_string($s)) $sources[] = $s;
        }
    }
    if ($str('source') !== null) $sources[] = $str('source');
    switch ($field) {
    case 'file':
        foreach (['rel', 'path', 'old', 'new'] as $k) {
            $add($str($k));
        }
        break;
    case 'share':
        $add($str('share'));
        foreach (['rel', 'path', 'old', 'new'] as $k) {
            $path = $str($k);
            if ($path === null) continue;
            $slash = strpos($path, '/');
            if ($slash !== false && $slash > 0) {
                $add(substr($path, 0, $slash));
            }
        }
        break;
    case 'client':
    case 'user':
        $add($str($field));
        foreach ($sources as $source) {
            list($client, $user) =
                iolens_search_smb_parse($source);
            $add($field === 'client' ? $client : $user);
        }
        break;
    case 'process':
        $add($str('comm'));
        $add($str('process'));
        foreach ($sources as $source) $add($source);
        break;
    case 'source':
        foreach ($sources as $source) $add($source);
        break;
    case 'disk':
        if (isset($row['disks']) && is_array($row['disks'])) {
            foreach ($row['disks'] as $d) $add($d);
        }
        foreach (['disk', 'device', 'logical', 'pool']
                 as $k) {
            $add($str($k));
        }
        break;
    case 'type':
    case 'access':
    case 'dir':
        if (array_key_exists($field, $row)) {
            $add(iolens_search_scalar_form($row[$field]));
        }
        break;
    case 'correlation':
        $add($str('correlation_id'));
        $add($str('capture_correlation_id'));
        break;
    }
    return $values;
}
function iolens_search_atom_match($atom, $row, &$hay) {
    if ($atom['field'] !== null) {
        foreach (iolens_search_field_values($row,
                     $atom['field']) as $value) {
            if ($atom['wildcard']) {
                if (iolens_search_wildcard_match(
                        $atom['parts'], $value, true)) {
                    return true;
                }
            } elseif (stripos($value, $atom['value'])
                      !== false) {
                return true;
            }
        }
        return false;
    }
    if ($hay === null) {
        $hay = json_encode($row,
            JSON_INVALID_UTF8_SUBSTITUTE
            | JSON_UNESCAPED_SLASHES
            | JSON_UNESCAPED_UNICODE);
        if ($hay === false) $hay = '';
    }
    if ($atom['wildcard']) {
        return iolens_search_wildcard_match(
            $atom['parts'], $hay, false);
    }
    return stripos($hay, $atom['value']) !== false;
}
function iolens_search_eval($node, $row, &$hay) {
    switch ($node['op']) {
    case 'atom':
        return iolens_search_atom_match($node, $row, $hay);
    case 'not':
        return !iolens_search_eval($node['child'], $row,
                                   $hay);
    case 'and':
        foreach ($node['children'] as $child) {
            if (!iolens_search_eval($child, $row, $hay)) {
                return false;
            }
        }
        return true;
    case 'or':
        foreach ($node['children'] as $child) {
            if (iolens_search_eval($child, $row, $hay)) {
                return true;
            }
        }
        return false;
    }
    return false;
}
/* Exact verification: evaluate the parsed query against
 * the decorated row. Index paths only generate candidates;
 * this decides every returned/counted row. */
function iolens_search_match($ast, $row) {
    if ($ast === null) return true;
    $hay = null;
    return iolens_search_eval($ast, $row, $hay);
}
function iolens_search_is_legacy_single($ast) {
    return $ast !== null && $ast['op'] === 'atom'
        && $ast['field'] === null && !$ast['wildcard'];
}
/* Unscoped atoms of an AST, for exotic/candidate checks. */
function iolens_search_unscoped_atoms($node, &$out) {
    if ($node === null) return;
    if ($node['op'] === 'atom') {
        if ($node['field'] === null) $out[] = $node;
    } elseif ($node['op'] === 'not') {
        iolens_search_unscoped_atoms($node['child'], $out);
    } else {
        foreach ($node['children'] as $child) {
            iolens_search_unscoped_atoms($child, $out);
        }
    }
}

/* Rows for one table from one record. Mixed aggregate/full
 * datasets (privacy switch in either direction) return both
 * kinds, each labelled aggregate=true/false, so columns union
 * cleanly and aggregate rows are never mistaken for full rows.
 * With $forceAggregate (capture off or retained filenames
 * off) full rows are
 * collapsed to the same aggregates the daemon writes. */
/* Sparse disk roster: disk_roster on segment-first/roster-
 * change/refresh records replaces the running roster; absent
 * roster disks reconstruct as zero rows in roster order so
 * scan counts/order match the index builder and legacy
 * zero-filled records. */
function iolens_retained_update_roster($rec) {
    if (isset($rec['disk_roster'])
        && is_array($rec['disk_roster'])) {
        $roster = [];
        foreach ($rec['disk_roster'] as $name) {
            if (is_string($name) && $name !== ''
                && strlen($name) <= 64) {
                $roster[] = $name;
            }
        }
        if ($roster) $GLOBALS['iolens_disk_roster'] = $roster;
    }
    return $GLOBALS['iolens_disk_roster'] ?? [];
}
function iolens_retained_rows($rec, $table, $forceAggregate = null) {
    if ($forceAggregate === null) {
        $forceAggregate = iolens_retained_aggregate_only();
    }
    $recordAggregate = !empty($rec['aggregate_only'])
        || $forceAggregate;
    $list = function ($key) use ($rec) {
        return isset($rec[$key]) && is_array($rec[$key])
            ? array_values($rec[$key]) : [];
    };
    $str = function ($row, $key) {
        return is_array($row) && is_string($row[$key] ?? null)
            ? $row[$key] : '';
    };
    if ($table === 'reads' || $table === 'writes') {
        $dir = $table === 'reads' ? 'read' : 'write';
        $agg = [];
        $addAgg = function ($disk, $share, $source, $files, $events)
            use (&$agg, $dir, $table) {
            if ($share === '[REDACTED]') $share = '';
            $key = $disk . "\0" . $share . "\0" . $source;
            if (!isset($agg[$key])) {
                $agg[$key] = ['aggregate' => true,
                    'rel' => '[REDACTED]', 'share' => $share,
                    'disk' => $disk,
                    'disks' => $disk === '' ? [] : [$disk],
                    'dir' => $dir, 'direction' => $dir,
                    'sources' => $source === '' ? [] : [$source],
                    'files' => 0, 'events' => 0,
                    'reads' => 0, 'writes' => 0];
            }
            $agg[$key]['files'] += intval($files);
            $agg[$key]['events'] += intval($events);
            $agg[$key][$table] += intval($events);
        };
        $hasFileAgg = false;
        foreach ($list('file_agg') as $a) {
            if (!is_array($a)) continue;
            $aggDir = $a['dir'] ?? null;
            if ($aggDir !== 'read' && $aggDir !== 'write') {
                $aggDir = $a['direction'] ?? null;
            }
            if ($aggDir !== $dir) continue;
            $hasFileAgg = true;
            $aggSources = iolens_retained_string_list([
                $a['sources'] ?? null, $a['source'] ?? null]);
            $addAgg($str($a, 'disk'), $str($a, 'share'),
                implode(', ', $aggSources), $a['files'] ?? 0,
                $a['events'] ?? 0);
        }
        $out = [];
        foreach ($list($table) as $row) {
            if (!is_array($row)) continue;
            $rowAggregate = !empty($row['aggregate'])
                || $str($row, 'rel') === '[REDACTED]';
            /* Legacy records can carry both file_agg and the
             * aggregate joined rows it was derived from; the
             * aggregate list is authoritative, so emitting both
             * would double-count the same activity. */
            if ($hasFileAgg && $rowAggregate) continue;
            if (!$forceAggregate) {
                $row['aggregate'] = $rowAggregate;
                $out[] = $row;
                continue;
            }
            $events = intval($row[$table] ?? 0);
            $files = ($rowAggregate
                && intval($row['files'] ?? 0) > 0)
                ? intval($row['files']) : 1;
            $sources = iolens_retained_string_list([
                $row['sources'] ?? null, $row['source'] ?? null]);
            $share = $str($row, 'share');
            if ($share === '') {
                $normalized = iolens_retained_normalize_row(
                    $row, $table);
                $share = $normalized['share'];
            }
            $disks = iolens_retained_string_list([
                $row['disks'] ?? null, $row['disk'] ?? null,
                $row['device'] ?? null]);
            if (!$disks) $disks = [''];
            foreach ($disks as $disk) {
                $addAgg($disk, $share,
                    implode(', ', $sources), $files, $events);
            }
        }
        foreach ($agg as $a) $out[] = $a;
        return iolens_retained_normalize_rows($out, $table);
    }
    if ($table === 'metadata') {
        $agg = [];
        $addAgg = function ($disk, $type, $share, $source, $pid,
                            $isDir, $count, $facts = [])
            use (&$agg) {
            if ($share === '[REDACTED]') $share = '';
            $pid = intval($pid);
            $isDir = !empty($isDir);
            $key = $disk . "\0" . $type . "\0" . $share . "\0"
                . $source . "\0" . $pid . "\0"
                . ($isDir ? 'dir' : 'file');
            if (!isset($agg[$key])) {
                $row = ['aggregate' => true, 'disk' => $disk,
                    'type' => $type, 'share' => $share,
                    'source' => $source,
                    'pid' => $pid, 'dir' => $isDir, 'count' => 0];
                if ($type === 'rename') {
                    $row['old'] = '[REDACTED]';
                    $row['new'] = '[REDACTED]';
                } else {
                    $row['path'] = '[REDACTED]';
                }
                $agg[$key] = $row;
            }
            $count = intval($count);
            $agg[$key]['count'] += $count > 0 ? $count : 1;
            /* Event receipt/sequence/capture facts survive
             * aggregation: first is the earliest, last the
             * latest, sequences span the group. */
            foreach (['event_time_first', 'event_time_last'] as $tk) {
                $instant = iolens_parse_instant($facts[$tk] ?? null);
                if ($instant === null) continue;
                $existing = iolens_parse_instant(
                    $agg[$key][$tk] ?? null);
                if ($existing === null
                    || ($tk === 'event_time_first'
                        && $instant['sort'] < $existing['sort'])
                    || ($tk === 'event_time_last'
                        && $instant['sort'] > $existing['sort'])) {
                    $agg[$key][$tk] = $instant['utc'];
                }
            }
            $seqFirst = intval($facts['event_sequence'] ?? 0);
            if ($seqFirst > 0
                && (empty($agg[$key]['event_sequence'])
                    || $seqFirst < $agg[$key]['event_sequence'])) {
                $agg[$key]['event_sequence'] = $seqFirst;
            }
            $seqLast = intval($facts['event_sequence_last'] ?? 0);
            if ($seqLast > intval(
                    $agg[$key]['event_sequence_last'] ?? 0)) {
                $agg[$key]['event_sequence_last'] = $seqLast;
            }
            if (iolens_valid_correlation_id(
                    $facts['capture_correlation_id'] ?? null)) {
                $agg[$key]['capture_correlation_id'] =
                    $facts['capture_correlation_id'];
            }
        };
        $hasMetaAgg = false;
        foreach ($list('meta_agg') as $a) {
            if (!is_array($a)) continue;
            $hasMetaAgg = true;
            $aggSources = iolens_retained_string_list([
                $a['sources'] ?? null, $a['source'] ?? null]);
            $aggDisks = iolens_retained_string_list([
                $a['disks'] ?? null, $a['disk'] ?? null]);
            $aggShare = $str($a, 'share');
            if ($aggShare === '') {
                $normalized = iolens_retained_normalize_row(
                    $a, $table);
                $aggShare = $normalized['share'];
            }
            $addAgg($aggDisks ? $aggDisks[0] : '',
                $str($a, 'type'), $aggShare,
                implode(', ', $aggSources), $a['pid'] ?? 0,
                $a['dir'] ?? false, $a['count'] ?? 0, $a);
        }
        $out = [];
        foreach ($list('metadata') as $row) {
            if (!is_array($row)) continue;
            $rowAggregate = !empty($row['aggregate'])
                || $str($row, 'path') === '[REDACTED]'
                || $str($row, 'old') === '[REDACTED]'
                || $str($row, 'new') === '[REDACTED]';
            if ($hasMetaAgg && $rowAggregate) continue;
            if (!$forceAggregate) {
                $row['aggregate'] = $rowAggregate;
                $out[] = $row;
                continue;
            }
            $sources = iolens_retained_string_list([
                $row['sources'] ?? null, $row['source'] ?? null]);
            $disks = iolens_retained_string_list([
                $row['disks'] ?? null, $row['disk'] ?? null]);
            $share = $str($row, 'share');
            if ($share === '') {
                $normalized = iolens_retained_normalize_row(
                    $row, $table);
                $share = $normalized['share'];
            }
            $addAgg($disks ? $disks[0] : '',
                $str($row, 'type'), $share,
                implode(', ', $sources), $row['pid'] ?? 0,
                $row['dir'] ?? false, $row['count'] ?? 0, [
                    'event_time_first' =>
                        $row['event_time_first']
                        ?? ($row['time'] ?? null),
                    'event_time_last' => $row['time'] ?? null,
                    'event_sequence' =>
                        $row['event_sequence'] ?? null,
                    'event_sequence_last' =>
                        $row['event_sequence_last'] ?? null,
                    'capture_correlation_id' =>
                        $row['capture_correlation_id'] ?? null,
                ]);
        }
        foreach ($agg as $a) $out[] = $a;
        return iolens_retained_normalize_rows($out, $table);
    }
    if ($table === 'smb') {
        $agg = [];
        $addAgg = function ($client, $user, $share, $pid, $access,
                            $deleted, $count) use (&$agg) {
            if ($client === '[REDACTED]') $client = '';
            if ($user === '[REDACTED]') $user = '';
            if ($share === '[REDACTED]') $share = '';
            $pid = intval($pid);
            $deleted = !empty($deleted);
            $key = $client . "\0" . $user . "\0" . $share . "\0"
                . $pid . "\0" . $access . "\0"
                . ($deleted ? 'deleted' : 'open');
            if (!isset($agg[$key])) {
                $agg[$key] = ['aggregate' => true,
                    'client' => $client, 'user' => $user,
                    'share' => $share, 'rel' => '[REDACTED]',
                    'access' => $access, 'pid' => $pid,
                    'deleted' => $deleted, 'count' => 0];
            }
            $count = intval($count);
            $agg[$key]['count'] += $count > 0 ? $count : 1;
        };
        $stored = isset($rec['smb_agg']) && is_array($rec['smb_agg'])
            ? $rec['smb_agg'] : [];
        foreach ($stored as $k => $v) {
            if (is_array($v)) {
                /* Current identity-row array. */
                $addAgg($str($v, 'client'), $str($v, 'user'),
                    $str($v, 'share'), $v['pid'] ?? 0,
                    $str($v, 'access'), $v['deleted'] ?? false,
                    $v['count'] ?? 0);
            } else {
                /* Legacy access-count map {"R":2}: identity
                 * was not stored and cannot be recovered. */
                $addAgg('', '', '', 0, (string) $k, false, $v);
            }
        }
        $hasSMBAgg = !empty($stored);
        $out = [];
        foreach ($list('smb_open') as $row) {
            if (!is_array($row)) continue;
            $rowAggregate = !empty($row['aggregate'])
                || $str($row, 'rel') === '[REDACTED]';
            if ($hasSMBAgg && $rowAggregate) continue;
            if (!$forceAggregate) {
                $row['aggregate'] = $rowAggregate;
                $out[] = $row;
                continue;
            }
            $count = ($rowAggregate
                && intval($row['count'] ?? 0) > 0)
                ? intval($row['count']) : 1;
            $addAgg($str($row, 'client'), $str($row, 'user'),
                $str($row, 'share'), $row['pid'] ?? 0,
                $str($row, 'access'), $row['deleted'] ?? false,
                $count);
        }
        foreach ($agg as $a) $out[] = $a;
        return iolens_retained_normalize_rows($out, $table);
    }
    if ($table === 'processes') {
        if (!$forceAggregate) {
            $out = [];
            foreach ($list('processes') as $row) {
                if (!is_array($row)) continue;
                $row['aggregate'] = $recordAggregate
                    || !empty($row['aggregate']);
                $out[] = $row;
            }
            return iolens_retained_normalize_rows($out, $table);
        }
        $byProc = [];
        foreach ($list('processes') as $row) {
            if (!is_array($row)) continue;
            $comm = $str($row, 'comm');
            $pid = intval($row['pid'] ?? 0);
            $key = $comm . "\0" . $pid;
            if (!isset($byProc[$key])) {
                $byProc[$key] = ['comm' => $comm, 'pid' => $pid,
                    'count' => 0,
                    'read_mbs' => 0.0, 'write_mbs' => 0.0,
                    'block_read_mbs' => 0.0,
                    'block_write_mbs' => 0.0,
                    'aggregate' => true];
            }
            $count = intval($row['count'] ?? 0);
            $byProc[$key]['count'] += $count > 0 ? $count : 1;
            foreach (['read_mbs', 'write_mbs', 'block_read_mbs',
                      'block_write_mbs'] as $k) {
                $byProc[$key][$k] += floatval($row[$k] ?? 0);
            }
        }
        return iolens_retained_normalize_rows(
            array_values($byProc), $table);
    }
    if ($table === 'overflow') {
        if (!$forceAggregate) {
            $out = [];
            foreach ($list('overflow') as $row) {
                if (!is_array($row)) continue;
                $row['aggregate'] = $recordAggregate
                    || !empty($row['aggregate']);
                if ($row['aggregate']) {
                    $row['dir'] = '[REDACTED]';
                }
                $out[] = $row;
            }
            return iolens_retained_normalize_rows($out, $table);
        }
        $merged = [];
        foreach ($list('overflow') as $row) {
            if (!is_array($row)) continue;
            $proc = $str($row, 'process');
            if (strpos($proc, 'smbd[') === 0) {
                $proc = 'smbd (SMB client)';
            }
            $disk = $str($row, 'disk');
            $pid = intval($row['pid'] ?? 0);
            $key = $disk . "\0" . $proc . "\0" . $pid;
            if (!isset($merged[$key])) {
                $merged[$key] = ['disk' => $disk,
                    'process' => $proc, 'pid' => $pid,
                    'dir' => '[REDACTED]',
                    'reads' => 0, 'writes' => 0, 'opens' => 0,
                    'events' => 0, 'distinct_refused' => 0,
                    'aggregate' => true];
            }
            foreach (['reads', 'writes', 'opens', 'events',
                      'distinct_refused'] as $k) {
                $merged[$key][$k] += intval($row[$k] ?? 0);
            }
            if (!empty($row['distinct_lower_bound'])) {
                $merged[$key]['distinct_lower_bound'] = true;
            }
        }
        return iolens_retained_normalize_rows(
            array_values($merged), $table);
    }
    $present = [];
    foreach ($list('disks') as $row) {
        if (!is_array($row)) continue;
        $row['aggregate'] = false;
        $name = $str($row, 'device');
        if ($name === '') $name = $str($row, 'logical');
        if ($name !== '' && !isset($present[$name])) {
            $present[$name] = $row;
        } else {
            $present[] = $row;
        }
    }
    $roster = iolens_retained_update_roster($rec);
    $out = [];
    foreach ($roster as $name) {
        if (isset($present[$name])) {
            $out[] = $present[$name];
            unset($present[$name]);
        } else {
            $out[] = ['device' => $name, 'read_mbs' => 0.0,
                'write_mbs' => 0.0, 'read_iops' => 0.0,
                'write_iops' => 0.0, 'util_pct' => 0.0,
                'aggregate' => false];
        }
    }
    foreach ($present as $row) $out[] = $row;
    return iolens_retained_normalize_rows($out, $table);
}

function iolens_retained_disk_match($row, $disks) {
    if ($disks === null) return true;
    if (!is_array($row)) return false;
    if (isset($row['disks']) && is_array($row['disks'])) {
        foreach ($row['disks'] as $name) {
            if (is_string($name) && isset($disks[$name])) {
                return true;
            }
        }
        return false;
    }
    foreach (['disk', 'device'] as $key) {
        if (isset($row[$key]) && is_string($row[$key])) {
            return isset($disks[$row[$key]]);
        }
    }
    return false;
}

function iolens_retained_range_params($required) {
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
    if (($required && ($range['from'] === null
            || $range['to'] === null))
        || ($range['from'] !== null && $range['to'] !== null
            && $range['from'] > $range['to'])) {
        iolens_retained_error(400, 'bad_range');
    }
    return $range;
}
/* Disk filter params: `disks` comma list and/or legacy single
 * `disk`. Returns null for no filter (all disks), else a set
 * (name => true) of at most 64 validated, deduplicated names.
 * Every name is shape-checked exactly like the old single-disk
 * param; empty list entries, overlong input, and a list past
 * the cap are bad_disk, never silently trimmed. */
const IOLENS_RETAINED_MAX_DISK_FILTER = 64;
function iolens_retained_disks_param() {
    $names = [];
    foreach (['disks', 'disk'] as $key) {
        $raw = $_POST[$key] ?? '';
        if ($raw === '' || $raw === null) continue;
        if (!is_string($raw) || strlen($raw) > 4223) {
            iolens_retained_error(400, 'bad_disk');
        }
        foreach (explode(',', $raw) as $name) {
            if (!preg_match(
                    '/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/', $name)
                || strpos($name, '..') !== false) {
                iolens_retained_error(400, 'bad_disk');
            }
            $names[$name] = true;
            if (count($names)
                    > IOLENS_RETAINED_MAX_DISK_FILTER) {
                iolens_retained_error(400, 'bad_disk');
            }
        }
    }
    return $names ? $names : null;
}
/* Response echo for the disk filter: `disks` is the sorted
 * list (null = all disks); legacy `disk` carries the name only
 * when exactly one disk is selected, else null. */
function iolens_retained_disks_echo($disks) {
    if ($disks === null) return [null, null];
    $list = array_keys($disks);
    sort($list, SORT_NATURAL | SORT_STRING);
    return [count($list) === 1 ? $list[0] : null, $list];
}
/* Retained directory context shared by the cursor query and the
 * disk-series aggregate: state.json only, strict path shape, no
 * symlinked directory, realpath must be the validated path, and
 * segment names are shape-checked non-symlink files. No request
 * input reaches a filesystem path. */
function iolens_retained_source_param() {
    $v = $_POST['source'] ?? 'extended';
    if ($v !== 'extended' && $v !== 'ram') {
        iolens_retained_error(400, 'bad_source');
    }
    return $v;
}
/* One query path serves extended history (cache pool) and
 * the RAM last-hour ring (tmpfs, Snapshots selection). The
 * RAM path is a fixed literal; no request input reaches it. */
function iolens_retained_context($source = 'extended') {
    $statePath = '/var/local/emhttp/plugins/io.lens/state.json';
    $stateSize = @filesize($statePath);
    $state = null;
    if ($stateSize !== false && $stateSize <= 4194304) {
        $state = json_decode(
            (string) @file_get_contents($statePath), true);
    }
    if ($source === 'ram') {
        $ret = is_array($state) && isset($state['ram_history'])
            && is_array($state['ram_history'])
            ? $state['ram_history'] : [];
        $path = '/var/local/emhttp/plugins/io.lens/ram-history';
    } else {
        $ret = is_array($state) && isset($state['retained'])
            && is_array($state['retained']) ? $state['retained'] : [];
        $path = $ret['path'] ?? null;
        if (!is_string($path)
            || !preg_match('#^/mnt/[A-Za-z0-9_-]+/\.io-lens/history$#',
                           $path)) {
            $path = null;
        }
    }
    $available = $path !== null && is_dir($path) && !is_link($path)
        && @realpath($path) === $path;
    $segments = [];
    $segmentBytes = 0;
    $indexBytes = 0;
    $indexedSegments = 0;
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
                /* Index sidecar beside the segment: counted
                 * for the Accumulated readout/manifest, never
                 * listed as a segment itself. A symlinked or
                 * non-file sidecar counts as absent here and
                 * is ignored by the query. */
                $idxFull = $full . '.idx';
                $idxSize = !is_link($idxFull) && is_file($idxFull)
                    ? @filesize($idxFull) : false;
                $segments[] = [
                    'name' => $name, 'size' => $size,
                    'mtime' => $mtime === false ? null : $mtime,
                    'start' => $start === false
                        ? null : $start->getTimestamp(),
                    'index_bytes' => $idxSize === false
                        ? 0 : $idxSize,
                ];
                $segmentBytes += $size;
                if ($idxSize !== false) {
                    $indexBytes += $idxSize;
                    $indexedSegments++;
                }
            }
        }
    }
    $oldest = iolens_normalize_instant_utc($ret['oldest'] ?? null);
    $newest = iolens_normalize_instant_utc($ret['newest'] ?? null);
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
        'source' => $source,
        'available' => $available,
        'path' => $path,
        'pool' => $pool,
        'segments' => count($segments),
        'bytes' => isset($ret['bytes']) && is_numeric($ret['bytes'])
            ? intval($ret['bytes']) : $segmentBytes + $indexBytes,
        'segment_bytes' => $segmentBytes,
        'index_bytes' => $indexBytes,
        'indexed_segments' => $indexedSegments,
        'oldest' => $oldest,
        'newest' => $newest,
        'span_sec' => isset($ret['span_sec'])
            && is_numeric($ret['span_sec'])
            ? floatval($ret['span_sec']) : null,
    ];
    return [$available, $path, $segments, $retainedInfo];
}

/* Existing-history download: stream manifest + segment JSONL
 * as a tar archive. Same validated directory/segments as the
 * query; no request input reaches a path. Segment sizes are
 * snapshotted for Content-Length; a segment that shrinks
 * mid-download is zero-padded to its declared size so the tar
 * stays valid. */
function iolens_tar_header($name, $size, $mtime) {
    $header = str_pad($name, 100, "\0")
        . str_pad(sprintf('%07o', 0600), 8, "\0")
        . str_pad(sprintf('%07o', 0), 8, "\0")
        . str_pad(sprintf('%07o', 0), 8, "\0")
        . str_pad(sprintf('%011o', $size), 12, "\0")
        . str_pad(sprintf('%011o', $mtime), 12, "\0")
        . str_repeat(' ', 8)
        . '0'
        . str_pad('', 100, "\0")
        . "ustar\0" . '00'
        . str_pad('', 32, "\0") . str_pad('', 32, "\0")
        . str_pad('', 8, "\0") . str_pad('', 8, "\0")
        . str_pad('', 155, "\0") . str_pad('', 12, "\0");
    $sum = 0;
    for ($i = 0; $i < 512; $i++) $sum += ord($header[$i]);
    return substr_replace($header,
        sprintf('%06o', $sum) . "\0 ", 148, 8);
}
function iolens_tar_write($name, $size, $mtime, $writer) {
    echo iolens_tar_header($name, $size, $mtime);
    $written = $writer();
    $pad = (512 - ($size % 512)) % 512;
    if ($written < $size) echo str_repeat("\0", $size - $written);
    if ($pad) echo str_repeat("\0", $pad);
}
function iolens_retained_download() {
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context();
    if (!$available || !$segments) {
        iolens_retained_error(409, 'no_extended_history');
    }
    if (count($segments) > 20000) {
        iolens_retained_error(409, 'too_many_segments');
    }
    $manifest = json_encode([
        'exported_at' => gmdate('Y-m-d\TH:i:s\Z'),
        'pool' => $retainedInfo['pool'],
        'segments' => array_map(function ($seg) {
            return ['name' => $seg['name'],
                    'bytes' => $seg['size'],
                    'index_bytes' => $seg['index_bytes'] ?? 0];
        }, $segments),
        'note' => 'Raw extended-history JSONL segments. ' .
            'Filename records can contain filenames, share ' .
            'names, usernames, and client IPs. Index ' .
            'sidecars (.jsonl.idx) are excluded; index_bytes ' .
            'lists their size per segment.',
    ], JSON_PRETTY_PRINT) . "\n";
    $total = 1024;
    foreach (array_merge([strlen($manifest)],
            array_column($segments, 'size')) as $size) {
        $total += 512 + $size + ((512 - ($size % 512)) % 512);
    }
    /* Internal tar stream for the browser export dialog to
       repackage; deliberately no Content-Disposition, so this
       is not a bare .tar download. */
    header('Content-Type: application/x-tar');
    header('Content-Length: ' . $total);
    iolens_tar_write('manifest.json', strlen($manifest), time(),
        function () use ($manifest) {
            echo $manifest;
            return strlen($manifest);
        });
    foreach ($segments as $seg) {
        iolens_tar_write('history/' . $seg['name'], $seg['size'],
            $seg['mtime'] ?? time(),
            function () use ($path, $seg) {
                $fh = @fopen($path . '/' . $seg['name'], 'rb');
                if ($fh === false) return 0;
                $remaining = $seg['size'];
                $written = 0;
                while ($remaining > 0 && !feof($fh)) {
                    $chunk = fread($fh, min(65536, $remaining));
                    if ($chunk === false || $chunk === '') break;
                    echo $chunk;
                    $written += strlen($chunk);
                    $remaining -= strlen($chunk);
                }
                fclose($fh);
                return $written;
            });
    }
    echo str_repeat("\0", 1024);
    exit;
}

/* Metadata range semantics: a rename/create/delete belongs to
 * the range containing its event time, not merely the tick
 * record that drained it. Watcher conversion or a busy daemon
 * can drain an event into the next record (or, during a long
 * aggregate rewrite, a much later one), while the disk-rate
 * spike it caused is already visible in the earlier record.
 * Full metadata rows therefore match by event_time; aggregate
 * rows carry no event time and match by record-window overlap.
 * Scans look ahead up to an hour past `to` for metadata only.
 * scanned_records counts every segment line examined,
 * including the active segment prefix before `from` and this
 * lookahead; records_in_range counts record timestamps inside
 * [from,to], so a 44-second slice of a 76-minute segment does
 * not read as 2,276 in-range records. */
const IOLENS_RETAINED_METADATA_LOOKAHEAD_SEC = 3600;
function iolens_retained_record_window($rec) {
    return isset($rec['window_sec'])
        && is_numeric($rec['window_sec'])
        ? floatval($rec['window_sec']) : null;
}
function iolens_retained_metadata_row_in_range($row, $range,
                                               $recTime, $window) {
    $eventLast = iolens_parse_instant(
        $row['event_time_last'] ?? ($row['event_time']
            ?? ($row['time'] ?? null)));
    $eventFirst = iolens_parse_instant(
        $row['event_time_first'] ?? null);
    if ($eventLast !== null) {
        $first = $eventFirst === null ? $eventLast : $eventFirst;
        return ($range['from'] === null
                || $eventLast['sec'] >= $range['from'])
            && ($range['to'] === null
                || $first['sec'] <= $range['to']);
    }
    $windowStart = $recTime - ($window === null ? 0 : $window);
    return ($range['from'] === null
            || $recTime >= $range['from'])
        && ($range['to'] === null
            || $windowStart <= $range['to'] + 1);
}
function iolens_retained_scan_end($table, $range) {
    if ($range['to'] === null) return null;
    return $table === 'metadata'
        ? $range['to'] + IOLENS_RETAINED_METADATA_LOOKAHEAD_SEC
        : $range['to'];
}
function iolens_retained_record_in_range($range, $recTime) {
    /* $recTime is capture-window end epoch seconds; the
     * range covers the whole `to` second. */
    return ($range['from'] === null || $recTime >= $range['from'])
        && ($range['to'] === null || $recTime <= $range['to']);
}

/* Per-table counts for the History table dropdown, computed
 * in the same bounded paged scan as the selected table (no
 * extra pass over the segments): every other table's rows in
 * this record that match range/disk/search/correlation.
 * Metadata matches by event time with the same lookahead as
 * selecting it; other tables only count records inside the
 * range. Counts cover the scanned prefix when the scan cap
 * truncates, flagged table_counts_complete=false. */
function iolens_retained_count_other_tables(
        $rec, $selected, $range, $recTime, $window, $disks,
        $correlation, $searchAst, $segment, $offset,
        $forceAggregate,
        &$counts, $filters = []) {
    iolens_retained_update_roster($rec);
    $inRange = iolens_retained_record_in_range($range, $recTime);
    foreach (IOLENS_RETAINED_TABLES as $table) {
        if ($table === $selected) continue;
        if ($table !== 'metadata' && !$inRange) continue;
        $rows = iolens_retained_rows($rec, $table,
            $forceAggregate);
        foreach ($rows as $row) {
            if (!is_array($row)) continue;
            if ($table === 'metadata'
                && !iolens_retained_metadata_row_in_range(
                    $row, $range, $recTime, $window)) {
                continue;
            }
            if (!iolens_retained_disk_match($row, $disks)) {
                continue;
            }
            if ($correlation !== null || $searchAst !== null
                || $filters) {
                $probe = iolens_retained_decorate_row(
                    $row, $table, $rec, $segment, $offset);
                if (!iolens_retained_correlation_match(
                        $probe, $correlation)
                    || !iolens_retained_filter_match(
                        $probe, $filters)) {
                    continue;
                }
                if (!iolens_search_match($searchAst, $probe)) {
                    continue;
                }
            }
            $counts[$table]++;
        }
    }
}

/* History index sidecars (feature/history-index).
 *
 * A sealed segment may carry a disposable columnar sidecar,
 * <segment>.jsonl.idx, written by the daemon: first line a
 * JSON header {magic,version,segment,segment_size,
 * segment_mtime,record_count,payload_bytes,
 * payload_encoding=gzip-chunks,
 * chunks{records|native.<table>|aggregate.<table>|
 * tokens.native.<table>|tokens.aggregate.<table>:
 * {o,l,crc32b}|{same}} (v1 has no token chunks, 15 total;
 * v2 adds them, 29 total; an aggregate chunk identical to
 * native aliases it as {"same":"native.<table>"} or
 * {"same":"tokens.native.<table>"}), then one gzip(JSON)
 * chunk per directory entry. Payload:
 *   records: {n, offset u64, len u32, time_sec i64,
 *     time_nanos i32, window_sec f64, sequence u64,
 *     aggregate u8, correlation/boot/window_start/
 *     window_end dictionary columns {d,v}} with packed
 *     little-endian base64 columns. window_sec NaN and
 *     sequence 2^64-1 mean missing/non-numeric, exactly the
 *     values iolens_retained_decorate_row would derive.
 *   sets: {native, aggregate} x seven tables. Native rows
 *     are iolens_retained_rows($rec,$table,false), aggregate
 *     rows the same with true; an aggregate table identical
 *     to native is {"same":"native"}. A table is {n, rec
 *     u32, row u32, fields, cols:{field:{t,v[,d]}}} where
 *     rec/row locate the row in the JSONL (record index,
 *     row index within that record's retained rows, in
 *     order), fields is the ordered union of normalized row
 *     keys, and each column is dictionary-encoded strings
 *     (t=s, sorted d, u32 ids), dictionary-encoded JSON
 *     text for array/object/mixed values (t=j), packed narrow i64
 *     (t=i8/i16/i32/i), packed f64 (t=f), or packed bytes (t=b).
 *     Sentinels distinguish missing from explicit null:
 *     s/j ids 0xFFFFFFFF/0xFFFFFFFE, i int64 min/min+1,
 *     f +Inf/-Inf, b 2/3 (0=false, 1=true).
 *   tokens.<set>.<table> (sidecar v2): token chunk v2
 *     {v:2, fields, tokens/values (newline-joined sorted
 *     strings; values never contain control/newline),
 *     entries {n, token/field/value/kind/count/last packed
 *     base64 columns: token/value/count/last narrow
 *     unsigned, field/kind u8, last stored as lastRecIdx+1},
 *     truncated} for the word-wheel, entries sorted by
 *     tokenId then count desc, last desc, value length,
 *     value, field, kind; kindCode 0 token / 1 value /
 *     2 identity. Token chunk v1 (JSON string/entry arrays)
 *     is still read and normalized to the same packed form.
 *
 * The JSONL stays authoritative. Any header/CRC/shape/
 * bounds mismatch, symlink, or unknown version makes the
 * query ignore the sidecar and scan that segment exactly
 * as before; the last (active) segment always scans.
 * Indexed segments do not consume the scan caps, but
 * scanned_records/records_in_range simulate the scan's
 * counting (segment pruning, metadata lookahead, first
 * record past the scan end) so totals stay comparable.
 * Search candidates come from dictionaries/columns (scoped
 * atoms exact, unscoped atoms a substring superset, boolean
 * set algebra over them) and every candidate is verified
 * by evaluating the parsed grammar against the exact
 * decorated row; exotic unscoped atoms (JSON punctuation,
 * backslash, non-ASCII, a substring of a row/
 * decorate key, or a wildcard with no usable literal run)
 * scan the segment. A corrupt token chunk loses only
 * suggestions for that segment, never exact query. Cursor
 * export stays scan-served. */
const IOLENS_IDX_MAX_BYTES = 33554432;      // one sidecar
const IOLENS_IDX_MAX_RECORDS = 1000000;     // per segment
const IOLENS_IDX_MAX_TABLE_ROWS = 1000000;  // per table/set
const IOLENS_IDX_MAX_TOTAL_ROWS = 2000000;  // both sets
function iolens_idx_missing() {
    static $missing = null;
    if ($missing === null) $missing = new stdClass();
    return $missing;
}
function iolens_idx_is_list($v) {
    if (!is_array($v)) return false;
    $i = 0;
    foreach (array_keys($v) as $k) {
        if ($k !== $i++) return false;
    }
    return true;
}
function iolens_idx_keys_exact($v, $keys) {
    if (!is_array($v) || count($v) !== count($keys)) {
        return false;
    }
    foreach ($keys as $k) {
        if (!array_key_exists($k, $v)) return false;
    }
    return true;
}
function iolens_idx_b64_raw($v, $bytes) {
    if (!is_string($v)) return null;
    if ($bytes === 0) return $v === '' ? '' : null;
    if (strlen($v) % 4 !== 0
        || !preg_match('#^[A-Za-z0-9+/]*={0,2}$#', $v)) {
        return null;
    }
    $raw = base64_decode($v, true);
    if ($raw === false || strlen($raw) !== $bytes) return null;
    return $raw;
}
function iolens_idx_unpack($v, $n, $code, $size) {
    $raw = iolens_idx_b64_raw($v, $n * $size);
    if ($raw === null) return null;
    if ($n === 0) return [];
    $u = unpack($code . '*', $raw);
    if ($u === false || count($u) !== $n) return null;
    return array_values($u);
}
/* Narrow unsigned column: width 1/2/4 bytes inferred from
 * the packed length. Dictionary ids reserve the top two
 * values of the width as null/missing sentinels. */
function iolens_idx_narrow_raw($v, $n) {
    if (!is_string($v)) return null;
    if ($n === 0) return $v === '' ? '' : null;
    foreach ([1, 2, 4] as $width) {
        $raw = iolens_idx_b64_raw($v, $n * $width);
        if ($raw !== null) return $raw;
    }
    return null;
}
function iolens_idx_unpack_narrow($v, $n) {
    $raw = iolens_idx_narrow_raw($v, $n);
    if ($raw === null) return null;
    if ($n === 0) return [[], 4];
    $width = intdiv(strlen($raw), $n);
    $code = $width === 1 ? 'C' : ($width === 2 ? 'v' : 'V');
    $u = unpack($code . '*', $raw);
    if ($u === false || count($u) !== $n) return null;
    return [array_values($u), $width];
}
/* Dictionary of strings; at most one entry per row/record
 * it encodes. The builder emits sorted unique dictionaries;
 * the reader does not depend on order or uniqueness for
 * exactness (ids map to entries either way), and json_decode
 * already rejected invalid UTF-8, so shape-checking stays
 * O(entries) with no per-entry regex. */
function iolens_idx_dict_shape($d, $n) {
    if (!iolens_idx_is_list($d) || count($d) > $n) return false;
    foreach ($d as $s) {
        if (!is_string($s) || strlen($s) > 1048576) {
            return false;
        }
    }
    return true;
}
function iolens_idx_column_shape($col, $n) {
    if (!is_array($col) || !is_string($col['t'] ?? null)) {
        return false;
    }
    $t = $col['t'];
    if ($t === 's' || $t === 'j') {
        if (!iolens_idx_keys_exact($col, ['t', 'd', 'v'])
            || !iolens_idx_dict_shape($col['d'], $n)
            || iolens_idx_narrow_raw($col['v'], $n) === null) {
            return false;
        }
        /* 'j' entries are JSON-decoded (and thereby
         * validated) when the column is actually read. */
        return true;
    }
    if ($t === 'f') {
        return iolens_idx_keys_exact($col, ['t', 'v'])
            && iolens_idx_b64_raw($col['v'], $n * 8) !== null;
    }
    if (in_array($t, ['i', 'i8', 'i16', 'i32'], true)) {
        $width = $t === 'i' ? 8 : intval(substr($t, 1)) / 8;
        return iolens_idx_keys_exact($col, ['t', 'v'])
            && iolens_idx_b64_raw($col['v'], $n * $width) !== null;
    }
    if ($t === 'b') {
        return iolens_idx_keys_exact($col, ['t', 'v'])
            && iolens_idx_b64_raw($col['v'], $n) !== null;
    }
    return false;
}
function iolens_idx_table_shape($tbl, $allowSame, &$totalRows) {
    if (iolens_idx_keys_exact($tbl, ['same'])) {
        return $allowSame && $tbl['same'] === 'native';
    }
    if (!iolens_idx_keys_exact(
            $tbl, ['n', 'rec', 'row', 'fields', 'cols'])) {
        return false;
    }
    $n = $tbl['n'];
    if (!is_int($n) || $n < 0
        || $n > IOLENS_IDX_MAX_TABLE_ROWS) {
        return false;
    }
    $totalRows += $n;
    if ($totalRows > IOLENS_IDX_MAX_TOTAL_ROWS) return false;
    $fields = $tbl['fields'];
    if (!iolens_idx_is_list($fields) || count($fields) > 128
        || !is_array($tbl['cols'])
        || count($tbl['cols']) !== count($fields)
        || iolens_idx_narrow_raw($tbl['rec'], $n) === null
        || iolens_idx_narrow_raw($tbl['row'], $n) === null) {
        return false;
    }
    $seen = [];
    foreach ($fields as $field) {
        if (!is_string($field) || strlen($field) > 256
            || preg_match('//u', $field) !== 1
            || isset($seen['k' . $field])
            || !array_key_exists($field, $tbl['cols'])
            || !iolens_idx_column_shape($tbl['cols'][$field], $n)) {
            return false;
        }
        $seen['k' . $field] = true;
    }
    return true;
}
function iolens_idx_record_dict($col, $n) {
    if (!iolens_idx_keys_exact($col, ['d', 'v'])
        || !iolens_idx_dict_shape($col['d'], $n)) {
        return null;
    }
    $unpacked = iolens_idx_unpack_narrow($col['v'], $n);
    if ($unpacked === null) return null;
    list($ids, $width) = $unpacked;
    $sentinel = (1 << (8 * $width)) - 1;
    $count = count($col['d']);
    foreach ($ids as $id) {
        if ($id < $sentinel - 1 && $id >= $count) return null;
    }
    return ['d' => $col['d'], 'v' => $ids,
            'sentinel' => $sentinel];
}
function iolens_idx_dict_value($dictCol, $i) {
    $id = $dictCol['v'][$i];
    return $id >= $dictCol['sentinel'] - 1
        ? null : $dictCol['d'][$id];
}
/* Token dictionary chunk (sidecar v2, word-wheel).
 * Current builder format (token chunk v2):
 * {"v":2,"fields":[...],"tokens":"newline-joined sorted
 * folded tokens","values":"newline-joined sorted values",
 * "entries":{"n":N,"token":b64 narrow,"field":b64 u8,
 * "value":b64 narrow,"kind":b64 u8,"count":b64 narrow,
 * "last":b64 narrow lastRecIdx+1},"truncated":bool}
 * Entries are sorted by tokenId, then count desc, last
 * desc, value length, value, field, kind, so the head of
 * each token's posting range is its best-ranked entries.
 * kindCode 0 token / 1 value / 2 identity. Fields are
 * normalized column names; tokens are case-folded by the
 * builder; values containing control/newline are excluded
 * by the builder (the newline join depends on it); count
 * is the value's occurrence count in the segment.
 * Token chunk v1 ({"v":1,...,"tokens":[...],"values":[...],
 * "entries":[[tokenId,fieldId,valueId,kindCode,count,
 * lastRecIdx]]}) is still accepted and normalized into
 * the same packed internal form. A corrupt token chunk
 * never invalidates exact query: the loader returns it as
 * null and retained_suggest skips that segment. */
const IOLENS_IDX_MAX_TOKEN_ENTRIES = 4000000;
/* Decoded length of a base64 string, or null when the
 * length/padding shape is impossible. Alphabet validity
 * is enforced by strict base64_decode when a column is
 * actually decoded; a column that is never decoded (no
 * matching token, or the unused last column) cannot
 * affect suggestions either way. */
function iolens_idx_b64_decoded_len($v) {
    if (!is_string($v)) return null;
    $len = strlen($v);
    if ($len === 0) return 0;
    if ($len % 4 !== 0) return null;
    $pad = 0;
    if ($v[$len - 1] === '=') {
        $pad = $len >= 2 && $v[$len - 2] === '=' ? 2 : 1;
    }
    return intdiv($len, 4) * 3 - $pad;
}
function iolens_idx_token_fields_valid($fields) {
    $isList = function_exists('array_is_list')
        ? is_array($fields) && array_is_list($fields)
        : iolens_idx_is_list($fields);
    if (!$isList || count($fields) > 64) return false;
    $seen = [];
    foreach ($fields as $field) {
        if (!is_string($field) || $field === ''
            || strlen($field) > 64 || isset($seen[$field])) {
            return false;
        }
        $seen[$field] = true;
    }
    return true;
}
/* Pack one integer column (v1 normalization only). */
function iolens_idx_pack_column($values, $width) {
    $code = $width === 1 ? 'C' : ($width === 2 ? 'v' : 'V');
    $raw = '';
    foreach (array_chunk($values, 8192) as $chunk) {
        $raw .= pack($code . '*', ...$chunk);
    }
    return $raw;
}
/* Validate one token chunk and normalize $tok in place to
 * the packed internal form retained_suggest consumes:
 * {v, fields, tokens_str, values_str, token_count,
 * value_count, entries_n, cols (base64), widths,
 * truncated[, _raw decoded columns]}. Gzip's CRC
 * verifies the decompressed payload and the builder
 * contract is sorted tokens/values and
 * tokenId-sorted entries, so v2 validation stays O(1)/
 * C-scan (counts, join shape, column widths) instead of
 * exploding/unpacking/sorting whole dictionaries inside
 * the suggest budget; every id/count actually used is
 * bounds-checked at use and marks the answer incomplete
 * when out of range. v1 chunks keep their full C-speed
 * column/sorted validation before conversion. */
function iolens_idx_token_shape(&$tok, $recordCount) {
    if (!iolens_idx_keys_exact($tok,
            ['v', 'fields', 'tokens', 'values', 'entries',
             'truncated'])
        || !is_bool($tok['truncated'])
        || !iolens_idx_token_fields_valid($tok['fields'])) {
        return false;
    }
    if ($tok['v'] === 2) {
        foreach (['tokens', 'values'] as $key) {
            if (!is_string($tok[$key])
                || strlen($tok[$key]) > 67108864) {
                return false;
            }
        }
        $counts = [];
        foreach (['tokens' => 'token_count',
                  'values' => 'value_count'] as $key => $out) {
            $s = $tok[$key];
            $counts[$out] = $s === ''
                ? 0 : substr_count($s, "\n") + 1;
            if ($counts[$out] > 1000000
                || ($s !== '' && ($s[0] === "\n"
                    || substr($s, -1) === "\n"))) {
                return false;
            }
        }
        $entries = $tok['entries'];
        if (!iolens_idx_keys_exact($entries,
                ['n', 'token', 'field', 'value', 'kind',
                 'count', 'last'])
            || !is_int($entries['n']) || $entries['n'] < 0
            || $entries['n'] > IOLENS_IDX_MAX_TOKEN_ENTRIES
            || ($entries['n'] > 0
                && ($counts['token_count'] === 0
                    || $counts['value_count'] === 0
                    || !$tok['fields']))) {
            return false;
        }
        $n = $entries['n'];
        $cols = [];
        $widths = [];
        foreach (['token' => false, 'field' => true,
                  'value' => false, 'kind' => true,
                  'count' => false, 'last' => false]
                 as $key => $isU8) {
            $decoded = iolens_idx_b64_decoded_len(
                $entries[$key]);
            if ($decoded === null) return false;
            if ($n === 0) {
                if ($decoded !== 0) return false;
                $widths[$key] = 1;
            } elseif ($isU8) {
                if ($decoded !== $n) return false;
                $widths[$key] = 1;
            } elseif ($decoded % $n !== 0
                      || !in_array(intdiv($decoded, $n),
                                   [1, 2, 4], true)) {
                return false;
            } else {
                $widths[$key] = intdiv($decoded, $n);
            }
            $cols[$key] = $entries[$key];
        }
        $tok = [
            'v' => 2, 'fields' => $tok['fields'],
            'tokens_str' => $tok['tokens'],
            'values_str' => $tok['values'],
            'token_count' => $counts['token_count'],
            'value_count' => $counts['value_count'],
            'entries_n' => $n, 'cols' => $cols,
            'widths' => $widths,
            'truncated' => $tok['truncated'],
        ];
        return true;
    }
    if ($tok['v'] !== 1) return false;
    $isList = function ($v) {
        return function_exists('array_is_list')
            ? is_array($v) && array_is_list($v)
            : iolens_idx_is_list($v);
    };
    if (!$isList($tok['tokens'])
        || count($tok['tokens']) > 1000000
        || !$isList($tok['values'])
        || count($tok['values']) > 1000000
        || !$isList($tok['entries'])
        || count($tok['entries'])
            > IOLENS_IDX_MAX_TOKEN_ENTRIES) {
        return false;
    }
    foreach (['tokens', 'values'] as $key) {
        if (count(array_filter($tok[$key], 'is_string'))
                !== count($tok[$key])
            || ($tok[$key]
                && max(array_map('strlen', $tok[$key]))
                    > 65536)) {
            return false;
        }
    }
    $entries = $tok['entries'];
    $entryCounts = array_map('count',
        array_filter($entries, 'is_array'));
    if (count($entryCounts) !== count($entries)
        || ($entryCounts
            && (min($entryCounts) !== 6
                || max($entryCounts) !== 6))) {
        return false;
    }
    $bounds = [
        [0, count($tok['tokens']) - 1],
        [0, count($tok['fields']) - 1],
        [0, count($tok['values']) - 1],
        [0, 2], [0, 10000000],
        [-1, max(1, $recordCount) - 1],
    ];
    $columns = [];
    foreach ($bounds as $column => $bound) {
        $values = array_column($entries, $column);
        if (count($values) !== count($entries)) return false;
        if ($values
            && (min($values) < $bound[0]
                || max($values) > $bound[1])) {
            return false;
        }
        $columns[] = $values;
    }
    /* The packed reader binary-searches the token
     * dictionary and entry token column; an unsorted v1
     * chunk (never builder output) loses suggestions for
     * its segment instead of falling back to a full scan
     * inside the suggest budget. */
    $sortedTokens = $tok['tokens'];
    sort($sortedTokens, SORT_STRING);
    $sortedIds = $columns[0];
    sort($sortedIds, SORT_NUMERIC);
    if ($sortedTokens !== $tok['tokens']
        || $sortedIds !== $columns[0]) {
        return false;
    }
    $joined = [];
    foreach (['tokens', 'values'] as $key) {
        $s = implode("\n", $tok[$key]);
        if (substr_count($s, "\n")
                !== max(0, count($tok[$key]) - 1)
            || ($tok[$key] && ($s === '' || $s[0] === "\n"
                || substr($s, -1) === "\n"))) {
            return false;
        }
        $joined[$key] = $s;
    }
    $cols = [];
    $widths = [];
    $raw = [];
    foreach (['token' => 0, 'field' => 1, 'value' => 2,
              'kind' => 3, 'count' => 4] as $key => $column) {
        $values = array_map('intval', $columns[$column]);
        $max = $values ? max($values) : 0;
        $width = ($key === 'field' || $key === 'kind'
                  || $max < 256) ? 1
            : ($max < 65536 ? 2 : 4);
        $widths[$key] = $width;
        $raw[$key] = iolens_idx_pack_column($values, $width);
        $cols[$key] = base64_encode($raw[$key]);
    }
    /* last is validated above and unused by suggestions
     * (segment recency ranks); do not pack it. */
    $widths['last'] = 1;
    $cols['last'] = '';
    $tok = [
        'v' => 1, 'fields' => $tok['fields'],
        'tokens_str' => $joined['tokens'],
        'values_str' => $joined['values'],
        'token_count' => count($tok['tokens']),
        'value_count' => count($tok['values']),
        'entries_n' => count($entries), 'cols' => $cols,
        'widths' => $widths, '_raw' => $raw,
        '_win_start' => 0, '_win_count' => count($entries),
        '_win_offset' => ['field' => 0, 'value' => 0,
                          'kind' => 0, 'count' => 0],
        'truncated' => $tok['truncated'],
    ];
    return true;
}
/* Chunk directory shape for sidecar v1 (records + native/
 * aggregate tables, 15 chunks) and v2 (plus tokens.native/
 * aggregate tables, 29 chunks). Aggregate chunks may alias
 * their native chunk ({"same":"native.<table>"} /
 * {"same":"tokens.native.<table>"}); every other chunk is
 * {o,l,crc32b} inside the payload. The whole directory is
 * validated even for chunks this request does not read, so
 * a malformed directory scans the segment; a corrupt token
 * chunk payload, by contrast, only loses suggestions. */
function iolens_idx_chunk_directory_valid($header) {
    $version = $header['version'];
    if ($version !== 1 && $version !== 2) return false;
    $expected = ['records' => null];
    foreach (IOLENS_RETAINED_TABLES as $table) {
        $expected['native.' . $table] = null;
        $expected['aggregate.' . $table] =
            'native.' . $table;
        if ($version === 2) {
            $expected['tokens.native.' . $table] = null;
            $expected['tokens.aggregate.' . $table] =
                'tokens.native.' . $table;
        }
    }
    $chunks = $header['chunks'];
    if (!is_array($chunks)
        || count($chunks) !== count($expected)) {
        return false;
    }
    foreach ($expected as $key => $alias) {
        if (!array_key_exists($key, $chunks)) return false;
        $chunk = $chunks[$key];
        if (!is_array($chunk)) return false;
        if (iolens_idx_keys_exact($chunk, ['same'])) {
            if ($alias === null || $chunk['same'] !== $alias) {
                return false;
            }
            continue;
        }
        if (!iolens_idx_keys_exact($chunk,
                ['o', 'l', 'crc32b'])
            || !is_int($chunk['o']) || !is_int($chunk['l'])
            || $chunk['o'] < 0 || $chunk['l'] <= 0
            || $chunk['o'] + $chunk['l']
                > $header['payload_bytes']
            || !is_string($chunk['crc32b'])
            || !preg_match('/^[0-9a-f]{8}$/',
                           $chunk['crc32b'])) {
            return false;
        }
    }
    return true;
}
/* Load and validate one sidecar. $setName is the detail set
 * the query will read (native|aggregate); $tables are the
 * tables it will evaluate, whose locators are decoded and
 * bounds-checked here. $tokenTables optionally loads those
 * tables' token chunks for retained_suggest; a missing
 * (sidecar v1) or corrupt token chunk comes back null in
 * ['tokens'] without invalidating the exact-query index.
 * $tables === null is the suggest aggregation fast path:
 * token chunks only, no record/table decode (records and
 * tables come back null/empty; exact counts reload).
 * $lightRecords (with $tables === []) is the correlation
 * suggest fast path over many segments: records chunk
 * only, decoding just time/correlation (offset only when
 * a legacy correlation id must be derived); tables come
 * back empty and exact counts reload the full index.
 * Both suggest fast paths skip the chunk-directory CRC:
 * suggestions are advisory, gzip's own CRC still verifies
 * the decompressed payload, and the exact-count reload
 * (when it runs) verifies directory CRCs as usual. The
 * CRC scan of every large token chunk would otherwise
 * cost a measurable slice of the suggest budget.
 * Returns the prepared index, or null to scan the segment. */
function iolens_idx_load($path, $seg, $setName, $tables,
                         $tokenTables = [],
                         $lightRecords = false) {
    if ($path === null || !is_int($seg['mtime'] ?? null)) {
        return null;
    }
    $idxPath = $path . '/' . $seg['name'] . '.idx';
    if (is_link($idxPath) || !is_file($idxPath)) return null;
    $idxSize = @filesize($idxPath);
    if ($idxSize === false || $idxSize <= 0
        || $idxSize > IOLENS_IDX_MAX_BYTES
        || $idxSize > $seg['size'] * 2 + 65536) {
        return null;
    }
    /* Chunked payload: header line, then one gzip(JSON)
     * chunk per record directory / set-table. Read and
     * decompress only the chunks this query evaluates; a
     * sort click needs records + one table, not both sets
     * of all seven. Any mismatch scans the segment. */
    if (!function_exists('gzdecode')) return null;
    $fh = @fopen($idxPath, 'rb');
    if ($fh === false) return null;
    $headerLine = fgets($fh, 16385);
    if (!is_string($headerLine)
        || substr($headerLine, -1) !== "\n") {
        fclose($fh);
        return null;
    }
    $header = json_decode(trim($headerLine), true);
    $payloadStart = strlen($headerLine);
    if (!iolens_idx_keys_exact($header,
            ['magic', 'version', 'segment', 'segment_size',
             'segment_mtime', 'record_count', 'payload_bytes',
             'payload_encoding', 'chunks', 'counts'])
        || $header['magic'] !== 'IOLENSIDX'
        || ($header['version'] !== 1
            && $header['version'] !== 2)
        || $header['segment'] !== $seg['name']
        || $header['segment_size'] !== $seg['size']
        || $header['segment_mtime'] !== $seg['mtime']
        || !is_int($header['record_count'])
        || $header['record_count'] < 0
        || $header['record_count'] > IOLENS_IDX_MAX_RECORDS
        || !is_int($header['payload_bytes'])
        || $header['payload_bytes'] <= 0
        || $payloadStart + $header['payload_bytes'] !== $idxSize
        || $header['payload_encoding'] !== 'gzip-chunks'
        || !iolens_idx_chunk_directory_valid($header)
        || !is_array($header['counts'])
        || !iolens_idx_keys_exact($header['counts'],
                                  ['native', 'aggregate'])) {
        fclose($fh);
        return null;
    }
    $readChunk = function ($key) use ($fh, $header,
                                      $payloadStart, $tables,
                                      $lightRecords) {
        $chunk = $header['chunks'][$key] ?? null;
        if (!is_array($chunk)) return null;
        if (iolens_idx_keys_exact($chunk, ['same'])) {
            return ['same' => $chunk['same']];
        }
        if (!iolens_idx_keys_exact($chunk, ['o', 'l', 'crc32b'])
            || !is_int($chunk['o']) || !is_int($chunk['l'])
            || $chunk['o'] < 0 || $chunk['l'] <= 0
            || $chunk['o'] + $chunk['l']
                > $header['payload_bytes']
            || !is_string($chunk['crc32b'])
            || !preg_match('/^[0-9a-f]{8}$/', $chunk['crc32b'])
            || fseek($fh, $payloadStart + $chunk['o']) !== 0) {
            return null;
        }
        $raw = fread($fh, $chunk['l']);
        if (!is_string($raw) || strlen($raw) !== $chunk['l']
            || ($tables !== null && !$lightRecords
                && !hash_equals($chunk['crc32b'],
                                hash('crc32b', $raw)))) {
            return null;
        }
        $json = @gzdecode($raw, 67108864);
        if (!is_string($json) || $json === '') return null;
        $decoded = json_decode($json, true);
        return is_array($decoded) ? $decoded : null;
    };
    $tokenOnly = $tables === null;
    $rec = $tokenOnly ? [] : $readChunk('records');
    $loadedTables = [];
    $totalRows = 0;
    if (!$tokenOnly && $rec !== null) {
        foreach ($tables as $table) {
            $tbl = $readChunk($setName . '.' . $table);
            if ($tbl !== null
                && iolens_idx_keys_exact($tbl, ['same'])) {
                if ($setName !== 'aggregate'
                    || $tbl['same'] !== 'native.' . $table) {
                    $tbl = null;
                } else {
                    $tbl = $readChunk('native.' . $table);
                }
            }
            if ($tbl === null
                || !iolens_idx_table_shape($tbl, false,
                                           $totalRows)) {
                $loadedTables = null;
                break;
            }
            $loadedTables[$table] = $tbl;
        }
    }
    $loadedTokens = [];
    foreach ($tokenTables as $table) {
        $tok = null;
        if ($header['version'] === 2) {
            $tok = $readChunk('tokens.' . $setName . '.'
                              . $table);
            if ($tok !== null
                && iolens_idx_keys_exact($tok, ['same'])) {
                if ($setName !== 'aggregate'
                    || $tok['same']
                        !== 'tokens.native.' . $table) {
                    $tok = null;
                } else {
                    $tok = $readChunk('tokens.native.'
                                      . $table);
                }
            }
            if ($tok !== null
                && !iolens_idx_token_shape($tok,
                        $header['record_count'])) {
                $tok = null;
            }
        }
        $loadedTokens[$table] = $tok;
    }
    fclose($fh);
    if ($loadedTables === null) return null;
    if ($tokenOnly) {
        return [
            'segment' => $seg['name'],
            'version' => $header['version'],
            'tokens' => $loadedTokens,
            'counts' => $header['counts'],
            'records' => null,
            'tables' => [],
        ];
    }
    if ($rec === null) return null;
    if (!iolens_idx_keys_exact($rec,
            ['n', 'offset', 'len', 'time_sec', 'time_nanos',
             'window_sec', 'sequence', 'aggregate',
             'correlation', 'boot', 'window_start',
             'window_end'])
        || $rec['n'] !== $header['record_count']) {
        return null;
    }
    $n = $rec['n'];
    if ($n === 0 && $seg['size'] > 0) return null;
    if ($lightRecords) {
        /* Correlation suggestions need only record times
         * and correlation ids; the table chunk (the
         * expensive decode) and the unused record columns
         * are skipped. Columns used are bounds-checked
         * exactly as the full load checks them. */
        $timeSecRaw = iolens_idx_unpack(
            $rec['time_sec'], $n, 'V', 4);
        $timeNanosRaw = iolens_idx_unpack(
            $rec['time_nanos'], $n, 'V', 4);
        $corrCol = iolens_idx_record_dict(
            $rec['correlation'], $n);
        if ($timeSecRaw === null || $timeNanosRaw === null
            || $corrCol === null) {
            return null;
        }
        $dictValid = [];
        $needOffset = false;
        foreach ($corrCol['d'] as $id => $value) {
            $dictValid[$id] =
                iolens_valid_correlation_id($value);
            if (!$dictValid[$id]) $needOffset = true;
        }
        $offset = null;
        if ($needOffset) {
            $offset = iolens_idx_unpack(
                $rec['offset'], $n, 'V', 4);
            if ($offset === null) return null;
        }
        $timeSec = [];
        $timeNanos = [];
        $correlation = [];
        $correlationLegacy = [];
        $sentinel = $corrCol['sentinel'];
        for ($i = 0; $i < $n; $i++) {
            $sec = $timeSecRaw[$i];
            if ($sec >= 2147483648) $sec -= 4294967296;
            $nanos = $timeNanosRaw[$i];
            if ($nanos >= 2147483648) $nanos -= 4294967296;
            if ($sec < -2208988800 || $sec > 4102444800
                || $nanos < 0 || $nanos > 999999999) {
                return null;
            }
            $timeSec[] = $sec;
            $timeNanos[] = $nanos;
            $id = $corrCol['v'][$i];
            $legacy = $id >= $sentinel - 1
                || !$dictValid[$id];
            $correlationLegacy[] = $legacy;
            if (!$legacy) {
                $correlation[] = $corrCol['d'][$id];
            } else {
                if ($offset === null) {
                    $offset = iolens_idx_unpack(
                        $rec['offset'], $n, 'V', 4);
                    if ($offset === null) return null;
                }
                if ($offset[$i] > $seg['size']) return null;
                $correlation[] =
                    iolens_legacy_correlation_id(
                        $seg['name'], $offset[$i],
                        ['utc' => iolens_format_instant_utc(
                            $sec, $nanos)]);
            }
        }
        return [
            'segment' => $seg['name'],
            'version' => $header['version'],
            'tokens' => $loadedTokens,
            'counts' => $header['counts'],
            'records' => [
                'n' => $n, 'offset' => $offset,
                'time_sec' => $timeSec,
                'time_nanos' => $timeNanos,
                'correlation' => $correlation,
                'correlation_legacy' => $correlationLegacy,
            ],
            'tables' => [],
        ];
    }
    $offset = iolens_idx_unpack($rec['offset'], $n, 'V', 4);
    $len = iolens_idx_unpack($rec['len'], $n, 'V', 4);
    $timeSecRaw = iolens_idx_unpack($rec['time_sec'], $n, 'V', 4);
    $timeNanosRaw = iolens_idx_unpack(
        $rec['time_nanos'], $n, 'V', 4);
    $windowRaw = iolens_idx_unpack(
        $rec['window_sec'], $n, 'e', 8);
    $sequenceRaw = iolens_idx_unpack(
        $rec['sequence'], $n, 'P', 8);
    $aggregateRaw = iolens_idx_unpack(
        $rec['aggregate'], $n, 'C', 1);
    if ($offset === null || $len === null
        || $timeSecRaw === null
        || $timeNanosRaw === null || $windowRaw === null
        || $sequenceRaw === null || $aggregateRaw === null) {
        return null;
    }
    $dictCols = [];
    foreach (['correlation', 'boot', 'window_start',
              'window_end'] as $key) {
        $dictCols[$key] = iolens_idx_record_dict($rec[$key], $n);
        if ($dictCols[$key] === null) return null;
    }
    $timeSec = [];
    foreach ($timeSecRaw as $sec) {
        $timeSec[] = $sec >= 2147483648
            ? $sec - 4294967296 : $sec;
    }
    $timeNanos = [];
    $window = [];
    $sequence = [];
    $aggregate = [];
    $correlation = [];
    $correlationLegacy = [];
    for ($i = 0; $i < $n; $i++) {
        /* Record lines tile the segment exactly: no hidden
         * blank/malformed lines, locators are line starts. */
        $expect = $i === 0 ? 0 : $offset[$i - 1] + $len[$i - 1];
        if ($offset[$i] !== $expect || $len[$i] <= 0
            || $len[$i] > IOLENS_RETAINED_LINE_BYTES
            || $offset[$i] + $len[$i] > $seg['size']
            || ($i === $n - 1
                && $offset[$i] + $len[$i] !== $seg['size'])) {
            return null;
        }
        $nanos = $timeNanosRaw[$i];
        if ($nanos >= 2147483648) $nanos -= 4294967296;
        if ($timeSec[$i] < -2208988800
            || $timeSec[$i] > 4102444800
            || $nanos < 0 || $nanos > 999999999) {
            return null;
        }
        $timeNanos[] = $nanos;
        $w = $windowRaw[$i];
        if (is_nan($w)) {
            $window[] = null;
        } elseif (is_finite($w)) {
            $window[] = $w;
        } else {
            return null;
        }
        $seq = $sequenceRaw[$i];
        if ($seq === -1) {
            $sequence[] = null;
        } elseif ($seq >= 0) {
            $sequence[] = $seq;
        } else {
            return null;
        }
        if ($aggregateRaw[$i] !== 0 && $aggregateRaw[$i] !== 1) {
            return null;
        }
        $aggregate[] = $aggregateRaw[$i] === 1;
        $rawCorrelation = iolens_idx_dict_value(
            $dictCols['correlation'], $i);
        $legacy = !iolens_valid_correlation_id($rawCorrelation);
        $correlationLegacy[] = $legacy;
        $correlation[] = $legacy
            ? iolens_legacy_correlation_id($seg['name'],
                $offset[$i],
                ['utc' => iolens_format_instant_utc(
                    $timeSec[$i], $nanos)])
            : $rawCorrelation;
    }
    $prepared = [];
    foreach ($tables as $table) {
        $tbl = $loadedTables[$table];
        /* Normalization always emits aggregate/detail on
         * rows; an empty table may carry no fields at all. */
        if ($tbl['n'] > 0
            && (!in_array('aggregate', $tbl['fields'], true)
                || !in_array('detail', $tbl['fields'], true))) {
            return null;
        }
        $recUnpacked = iolens_idx_unpack_narrow(
            $tbl['rec'], $tbl['n']);
        $rowUnpacked = iolens_idx_unpack_narrow(
            $tbl['row'], $tbl['n']);
        if ($recUnpacked === null || $rowUnpacked === null) {
            return null;
        }
        $recIdx = $recUnpacked[0];
        $rowIdx = $rowUnpacked[0];
        $prevRec = -1;
        $expectRow = 0;
        for ($i = 0; $i < $tbl['n']; $i++) {
            if ($recIdx[$i] >= $n) return null;
            if ($recIdx[$i] !== $prevRec) {
                if ($recIdx[$i] < $prevRec
                    || $rowIdx[$i] !== 0) {
                    return null;
                }
                $prevRec = $recIdx[$i];
                $expectRow = 1;
            } else {
                if ($rowIdx[$i] !== $expectRow) return null;
                $expectRow++;
            }
        }
        $prepared[$table] = [
            'n' => $tbl['n'], 'rec' => $recIdx, 'row' => $rowIdx,
            'fields' => $tbl['fields'], 'cols' => $tbl['cols'],
            'decoded' => [], 'ids' => [],
        ];
    }
    $counts = [];
    foreach (['native', 'aggregate'] as $set) {
        if (!is_array($header['counts'][$set])
            || count($header['counts'][$set])
                !== count(IOLENS_RETAINED_TABLES)) {
            return null;
        }
        foreach (IOLENS_RETAINED_TABLES as $t) {
            $c = $header['counts'][$set][$t] ?? null;
            if (!is_int($c) || $c < 0
                || $c > IOLENS_IDX_MAX_TABLE_ROWS) {
                return null;
            }
            $counts[$set][$t] = $c;
        }
    }
    return [
        'segment' => $seg['name'],
        'version' => $header['version'],
        'tokens' => $loadedTokens,
        'counts' => $counts,
        'records' => [
            'n' => $n, 'offset' => $offset, 'len' => $len,
            'time_sec' => $timeSec, 'time_nanos' => $timeNanos,
            'window' => $window, 'sequence' => $sequence,
            'aggregate' => $aggregate,
            'correlation' => $correlation,
            'correlation_legacy' => $correlationLegacy,
            'correlation_raw' => $dictCols['correlation'],
            'boot' => $dictCols['boot'],
            'window_start' => $dictCols['window_start'],
            'window_end' => $dictCols['window_end'],
        ],
        'tables' => $prepared,
    ];
}
/* Decode one column to a value array (missing sentinel
 * object, explicit null, or the value). Returns null when
 * the field is absent from the table, false when the
 * column is shape-invalid (caller scans the segment). */
function iolens_idx_column(&$tbl, $field) {
    if (array_key_exists($field, $tbl['decoded'])) {
        return $tbl['decoded'][$field];
    }
    if (!array_key_exists($field, $tbl['cols'])) return null;
    $col = $tbl['cols'][$field];
    $n = $tbl['n'];
    $missing = iolens_idx_missing();
    $values = [];
    if ($col['t'] === 's' || $col['t'] === 'j') {
        $unpacked = iolens_idx_unpack_narrow($col['v'], $n);
        if ($unpacked === null) return false;
        list($ids, $idWidth) = $unpacked;
        $idSentinel = (1 << (8 * $idWidth)) - 1;
        $dict = $col['d'];
        if ($col['t'] === 'j') {
            $decodedDict = [];
            foreach ($dict as $entry) {
                $decodedDict[] = json_decode($entry, true);
                if (json_last_error() !== JSON_ERROR_NONE) {
                    return false;
                }
            }
            $dict = $decodedDict;
        }
        $count = count($dict);
        foreach ($ids as $id) {
            if ($id === $idSentinel) {
                $values[] = $missing;
            } elseif ($id === $idSentinel - 1) {
                $values[] = null;
            } elseif ($id < $count) {
                $values[] = $dict[$id];
            } else {
                return false;
            }
        }
        $tbl['ids'][$field] = $ids;
    } elseif (in_array($col['t'], ['i', 'i8', 'i16', 'i32'],
                       true)) {
        $width = $col['t'] === 'i'
            ? 8 : intval(substr($col['t'], 1)) / 8;
        $raw = iolens_idx_b64_raw($col['v'], $n * $width);
        if ($raw === null) return false;
        $missingVal = $width === 8
            ? PHP_INT_MIN : -(1 << (8 * $width - 1));
        for ($i = 0; $i < $n; $i++) {
            $v = 0;
            for ($b = $width - 1; $b >= 0; $b--) {
                $v = ($v << 8) | ord($raw[$i * $width + $b]);
            }
            if ($width < 8 && $v >= (1 << (8 * $width - 1))) {
                $v -= 1 << (8 * $width);
            }
            if ($v === $missingVal) {
                $values[] = $missing;
            } elseif ($v === $missingVal + 1) {
                $values[] = null;
            } else {
                $values[] = $v;
            }
        }
    } elseif ($col['t'] === 'f') {
        $floats = iolens_idx_unpack($col['v'], $n, 'e', 8);
        if ($floats === null) return false;
        foreach ($floats as $v) {
            if ($v === INF) {
                $values[] = $missing;
            } elseif ($v === -INF) {
                $values[] = null;
            } elseif (is_nan($v)) {
                return false;
            } else {
                $values[] = $v;
            }
        }
    } else { // b
        $bytes = iolens_idx_unpack($col['v'], $n, 'C', 1);
        if ($bytes === null) return false;
        foreach ($bytes as $v) {
            if ($v === 0) {
                $values[] = false;
            } elseif ($v === 1) {
                $values[] = true;
            } elseif ($v === 2) {
                $values[] = $missing;
            } elseif ($v === 3) {
                $values[] = null;
            } else {
                return false;
            }
        }
    }
    $tbl['decoded'][$field] = $values;
    return $values;
}
function iolens_idx_prepare_columns(&$idx, $table, $fields) {
    foreach ($fields as $field) {
        if (iolens_idx_column($idx['tables'][$table], $field)
                === false) {
            return false;
        }
    }
    return true;
}
/* Reconstruct one normalized row from decoded columns.
 * $fields limits the keys (minimal rows for sort/disk/
 * metadata checks); missing values omit the key, explicit
 * nulls keep it, exactly as the scan's row. */
function iolens_idx_row($tbl, $i, $fields = null) {
    if ($fields === null) $fields = $tbl['fields'];
    $missing = iolens_idx_missing();
    $row = [];
    foreach ($fields as $field) {
        if (!array_key_exists($field, $tbl['decoded'])) continue;
        $v = $tbl['decoded'][$field][$i];
        if ($v !== $missing) $row[$field] = $v;
    }
    return $row;
}
/* The record array iolens_retained_decorate_row consumes,
 * rebuilt from the record directory. */
function iolens_idx_record_rec($idx, $ri) {
    $records = $idx['records'];
    $rec = ['time' => iolens_format_instant_utc(
                $records['time_sec'][$ri],
                $records['time_nanos'][$ri]),
            'aggregate_only' => $records['aggregate'][$ri]];
    if ($records['window'][$ri] !== null) {
        $rec['window_sec'] = $records['window'][$ri];
    }
    if ($records['sequence'][$ri] !== null) {
        $rec['sequence'] = $records['sequence'][$ri];
    }
    foreach (['correlation_id' => 'correlation_raw',
              'boot_epoch' => 'boot',
              'window_start' => 'window_start',
              'window_end' => 'window_end'] as $key => $col) {
        $v = iolens_idx_dict_value($records[$col], $ri);
        if ($v !== null) $rec[$key] = $v;
    }
    return $rec;
}
/* Decorated record facts, mirroring decorate_row, for
 * search candidate generation. */
function iolens_idx_record_facts($idx, $ri) {
    $records = $idx['records'];
    $capture = ['sec' => $records['time_sec'][$ri],
                'nanos' => $records['time_nanos'][$ri],
                'utc' => iolens_format_instant_utc(
                    $records['time_sec'][$ri],
                    $records['time_nanos'][$ri])];
    $window = $records['window'][$ri];
    $windowEnd = iolens_parse_instant(iolens_idx_dict_value(
        $records['window_end'], $ri));
    if ($windowEnd === null) $windowEnd = $capture;
    $windowStart = iolens_parse_instant(iolens_idx_dict_value(
        $records['window_start'], $ri));
    if ($windowStart === null && $window !== null) {
        $windowStart = iolens_instant_add_seconds(
            $windowEnd, -$window);
    }
    return [
        'correlation_id' => $records['correlation'][$ri],
        'correlation_legacy' =>
            $records['correlation_legacy'][$ri],
        'sequence' => $records['sequence'][$ri],
        'boot_epoch' => iolens_normalize_instant_utc(
            iolens_idx_dict_value($records['boot'], $ri)),
        'capture_time' => $capture['utc'],
        'window_start_utc' => $windowStart === null
            ? null : $windowStart['utc'],
        'window_end_utc' => $windowEnd['utc'],
        'window_sec' => $window,
    ];
}
function iolens_idx_decorate_keys() {
    return ['correlation_id', 'correlation_legacy', 'sequence',
        'boot_epoch', 'capture_time', 'capture_time_utc',
        'window_start_utc', 'window_end_utc', 'window_sec',
        'time', 'time_utc', 'time_kind', 'event_time',
        'event_time_utc', 'event_time_first', 'event_sequence',
        'event_sequence_last', 'capture_correlation_id'];
}
/* Exotic search: an unscoped atom could match JSON syntax,
 * an escaped form the candidate scan cannot bound, or a
 * key name itself. Those segments scan, exactly as today.
 * Scoped atoms are dictionary-exact and never exotic; an
 * unscoped wildcard is exotic only when it has no literal
 * run usable as a substring candidate filter. Accepts a
 * parsed AST (null = no search) or a bare substring. */
function iolens_idx_search_exotic_text($text) {
    if (preg_match('/[{}[\]:,"\\\\]/', $text)
        || preg_match('/[^\x00-\x7F]/', $text)) {
        return true;
    }
    foreach (iolens_idx_decorate_keys() as $key) {
        if (stripos($key, $text) !== false) return true;
    }
    return false;
}
function iolens_idx_search_exotic_static($ast) {
    if ($ast === null) return false;
    if (is_string($ast)) {
        return iolens_idx_search_exotic_text($ast);
    }
    $atoms = [];
    iolens_search_unscoped_atoms($ast, $atoms);
    foreach ($atoms as $atom) {
        if ($atom['wildcard']) {
            if ($atom['candidate_run'] === null) return true;
        } elseif (iolens_idx_search_exotic_text(
                       $atom['value'])) {
            return true;
        }
    }
    return false;
}
function iolens_idx_search_exotic_fields($idx, $tables, $ast) {
    $texts = [];
    if (is_string($ast)) {
        $texts = [$ast];
    } elseif ($ast !== null) {
        $atoms = [];
        iolens_search_unscoped_atoms($ast, $atoms);
        foreach ($atoms as $atom) {
            $texts[] = $atom['wildcard']
                ? $atom['candidate_run'] : $atom['value'];
        }
    }
    foreach ($texts as $text) {
        if ($text === null) return true;
        foreach ($tables as $table) {
            foreach ($idx['tables'][$table]['fields']
                     as $field) {
                if (stripos($field, $text) !== false) {
                    return true;
                }
            }
        }
    }
    return false;
}
/* Candidate rows for search q: a superset of the rows whose
 * decorated JSON haystack contains q. Dictionary values are
 * checked raw and in their JSON-encoded form (escapes,
 * \uXXXX), instant fields also in normalized UTC form,
 * numeric/bool/null columns in their JSON literal form,
 * and decorated record facts per record. Every candidate
 * is verified against the fetched exact haystack. */
function iolens_idx_search_record_hits($idx, $q) {
    $recordHit = [];
    /* Normalized instant forms use only [0-9T:.-Z]; a query
     * with any other character cannot match them, so skip
     * the per-record instant parsing entirely then. */
    $instantPossible = preg_match('/^[0-9Tt:.\-Zz]+$/', $q) === 1;
    $records = $idx['records'];
    for ($ri = 0; $ri < $records['n']; $ri++) {
        $forms = [$records['correlation'][$ri],
            $records['correlation_legacy'][$ri]
                ? 'true' : 'false',
            $records['sequence'][$ri] === null
                ? 'null' : (string) $records['sequence'][$ri],
            $records['window'][$ri] === null
                ? 'null' : json_encode($records['window'][$ri])];
        if ($instantPossible) {
            $facts = iolens_idx_record_facts($idx, $ri);
            $forms[] = $facts['boot_epoch'] ?? 'null';
            $forms[] = $facts['capture_time'];
            $forms[] = $facts['window_start_utc'] ?? 'null';
            $forms[] = $facts['window_end_utc'];
        }
        foreach ($forms as $form) {
            if (is_string($form)
                && stripos($form, $q) !== false) {
                $recordHit[$ri] = true;
                break;
            }
        }
    }
    return $recordHit;
}
function iolens_idx_search_candidates($idx, $table, $q,
                                      $recordHit = null) {
    $tbl = $idx['tables'][$table];
    $candidates = [];
    if (stripos('null', $q) !== false) {
        /* Decorated nulls (event/sequence/boot/...) can
         * appear on any row; verify them all. */
        for ($i = 0; $i < $tbl['n']; $i++) $candidates[$i] = true;
        return $candidates;
    }
    $floatForms = [];
    $formHits = [];
    /* Numeric JSON forms use only [0-9.eE+-]; bool forms are
     * true/false. Gate whole column kinds on the query
     * charset instead of scanning every value. */
    $numericPossible = preg_match('/^[0-9.eE+\-]+$/', $q) === 1;
    $boolPossible = stripos('true', $q) !== false
        || stripos('false', $q) !== false;
    $instantFields = ['last_seen' => true, 'event_time' => true,
        'event_time_first' => true, 'event_time_last' => true,
        'time' => true, 'boot_epoch' => true,
        'window_start_utc' => true, 'window_end_utc' => true,
        'capture_time' => true, 'capture_time_utc' => true,
        'time_utc' => true, 'event_time_utc' => true];
    foreach ($tbl['fields'] as $field) {
        $col = $tbl['cols'][$field];
        $values = $tbl['decoded'][$field] ?? null;
        if ($col['t'] === 's' || $col['t'] === 'j') {
            $hitIds = [];
            foreach ($col['d'] as $id => $entry) {
                $hit = stripos($entry, $q) !== false;
                if (!$hit && $col['t'] === 'j') {
                    $encoded = json_encode(
                        json_decode($entry, true),
                        JSON_INVALID_UTF8_SUBSTITUTE
                        | JSON_UNESCAPED_SLASHES
                        | JSON_UNESCAPED_UNICODE);
                    $hit = $encoded !== false
                        && stripos($encoded, $q) !== false;
                }
                if (!$hit && $col['t'] === 's'
                    && preg_match('/["\\\\\/\x00-\x1F\x7F-\xFF]/',
                                  $entry)) {
                    $encoded = json_encode($entry,
                        JSON_INVALID_UTF8_SUBSTITUTE
                        | JSON_UNESCAPED_SLASHES
                        | JSON_UNESCAPED_UNICODE);
                    $hit = $encoded !== false
                        && stripos($encoded, $q) !== false;
                }
                if (!$hit && $col['t'] === 's'
                    && isset($instantFields[$field])
                    && preg_match('/^[0-9Tt:.\-Zz]+$/', $q)) {
                    $instant = iolens_parse_instant($entry);
                    $hit = $instant !== null
                        && stripos($instant['utc'], $q) !== false;
                }
                if ($hit) $hitIds[$id] = true;
            }
            if ($hitIds) {
                $ids = $tbl['ids'][$field] ?? null;
                if ($ids === null) {
                    $unpacked = iolens_idx_unpack_narrow(
                        $col['v'], $tbl['n']);
                    $ids = $unpacked === null ? [] : $unpacked[0];
                }
                foreach ($ids as $i => $id) {
                    if (isset($hitIds[$id])) {
                        $candidates[$i] = true;
                    }
                }
            }
            continue;
        }
        if ($col['t'] === 'b' ? !$boolPossible
                : !$numericPossible) {
            continue;
        }
        if ($values === null) {
            $values = iolens_idx_column($tbl, $field);
            if (!is_array($values)) continue;
        }
        $missing = iolens_idx_missing();
        foreach ($values as $i => $v) {
            if ($v === $missing || $v === null) continue;
            if ($col['t'] === 'b') {
                $form = $v ? 'true' : 'false';
            } elseif ($col['t'] !== 'f') {
                $form = (string) $v;
            } else {
                $form = $floatForms[pack('e', $v)] ?? null;
                if ($form === null) {
                    $form = json_encode($v);
                    if ($form === false) continue;
                    $floatForms[pack('e', $v)] = $form;
                }
            }
            $hit = $formHits[$form] ?? null;
            if ($hit === null) {
                $hit = stripos($form, $q) !== false;
                $formHits[$form] = $hit;
            }
            if ($hit) $candidates[$i] = true;
        }
    }
    /* Decorated record facts apply to every row in a record;
     * time_kind is a decorated constant per table kind. */
    if (($table !== 'metadata'
            && stripos('capture_window', $q) !== false)
        || ($table === 'metadata'
            && stripos('event', $q) !== false)) {
        for ($i = 0; $i < $tbl['n']; $i++) $candidates[$i] = true;
        return $candidates;
    }
    if ($recordHit === null) {
        $recordHit = iolens_idx_search_record_hits($idx, $q);
    }
    if ($recordHit) {
        foreach ($tbl['rec'] as $i => $ri) {
            if (isset($recordHit[$ri])) $candidates[$i] = true;
        }
    }
    return $candidates;
}
/* Scoped-atom candidate generation from dictionaries.
 * A scope reads identity values from a few columns with a
 * transform per column, mirroring
 * iolens_search_field_values on the reconstructed row:
 * value = the string itself, list = string elements,
 * first = first path component, smb_client/smb_user = the
 * SMB source parse, scalar = scalar string form,
 * correlation_capture = a valid capture correlation id
 * (an invalid one is replaced by the record id when
 * decorating, so it never matches). Dictionary entries are
 * tested once, then rows are mapped through dictionary
 * ids, so a scoped atom's candidate set is exact, not a
 * superset: NOT over it is a true complement. */
function iolens_search_scope_sources($field) {
    switch ($field) {
    case 'file':
        return [['rel', 'value'], ['path', 'value'],
                ['old', 'value'], ['new', 'value']];
    case 'share':
        return [['share', 'value'], ['rel', 'first'],
                ['path', 'first'], ['old', 'first'],
                ['new', 'first']];
    case 'client':
        return [['client', 'value'],
                ['sources', 'smb_client'],
                ['source', 'smb_client']];
    case 'user':
        return [['user', 'value'],
                ['sources', 'smb_user'],
                ['source', 'smb_user']];
    case 'process':
        return [['comm', 'value'], ['process', 'value'],
                ['sources', 'list'], ['source', 'list']];
    case 'source':
        return [['sources', 'list'], ['source', 'list']];
    case 'disk':
        return [['disks', 'list'], ['disk', 'value'],
                ['device', 'value'], ['logical', 'value'],
                ['pool', 'value']];
    case 'type':
        return [['type', 'scalar']];
    case 'access':
        return [['access', 'scalar']];
    case 'dir':
        return [['dir', 'scalar']];
    case 'correlation':
        return [['capture_correlation_id',
                 'correlation_capture']];
    }
    return [];
}
function iolens_idx_scope_transform($transform, $entry) {
    $values = [];
    $add = function ($v) use (&$values) {
        if (is_string($v) && $v !== ''
            && !in_array($v, $values, true)) {
            $values[] = $v;
        }
    };
    switch ($transform) {
    case 'value':
        $add($entry);
        break;
    case 'scalar':
        $add(iolens_search_scalar_form($entry));
        break;
    case 'list':
        if (is_array($entry)) {
            foreach ($entry as $item) $add($item);
        } else {
            $add($entry);
        }
        break;
    case 'first':
        if (is_string($entry)) {
            $slash = strpos($entry, '/');
            if ($slash !== false && $slash > 0) {
                $add(substr($entry, 0, $slash));
            }
        }
        break;
    case 'smb_client':
    case 'smb_user':
        $items = is_array($entry) ? $entry : [$entry];
        foreach ($items as $item) {
            if (!is_string($item)) continue;
            list($client, $user) =
                iolens_search_smb_parse($item);
            $add($transform === 'smb_client'
                ? $client : $user);
        }
        break;
    case 'correlation_capture':
        if (iolens_valid_correlation_id($entry)) {
            $add($entry);
        }
        break;
    }
    return $values;
}
function iolens_idx_atom_value_match($atom, $value) {
    if ($atom['wildcard']) {
        return iolens_search_wildcard_match(
            $atom['parts'], $value, true);
    }
    return stripos($value, $atom['value']) !== false;
}
function iolens_idx_column_ids($tbl, $field) {
    if (isset($tbl['ids'][$field])) return $tbl['ids'][$field];
    $col = $tbl['cols'][$field] ?? null;
    if ($col === null
        || ($col['t'] !== 's' && $col['t'] !== 'j')) {
        return null;
    }
    $unpacked = iolens_idx_unpack_narrow($col['v'], $tbl['n']);
    return $unpacked === null ? null : $unpacked[0];
}
/* Exact row set for a scoped atom in one indexed table. */
function iolens_idx_scoped_candidates($idx, $table, $atom) {
    $tbl = $idx['tables'][$table];
    $candidates = [];
    if ($atom['field'] === 'correlation') {
        $records = $idx['records'];
        $hitRecords = [];
        for ($ri = 0; $ri < $records['n']; $ri++) {
            if (iolens_idx_atom_value_match($atom,
                    $records['correlation'][$ri])) {
                $hitRecords[$ri] = true;
            }
        }
        if ($hitRecords) {
            foreach ($tbl['rec'] as $i => $ri) {
                if (isset($hitRecords[$ri])) {
                    $candidates[$i] = true;
                }
            }
        }
    }
    foreach (iolens_search_scope_sources($atom['field'])
             as $source) {
        list($column, $transform) = $source;
        $col = $tbl['cols'][$column] ?? null;
        if ($col === null) continue;
        if ($col['t'] === 's' || $col['t'] === 'j') {
            $hitIds = [];
            foreach ($col['d'] as $id => $entry) {
                $decoded = $col['t'] === 'j'
                    ? json_decode($entry, true) : $entry;
                foreach (iolens_idx_scope_transform(
                             $transform, $decoded) as $v) {
                    if (iolens_idx_atom_value_match($atom, $v)) {
                        $hitIds[$id] = true;
                        break;
                    }
                }
            }
            if (!$hitIds) continue;
            $ids = iolens_idx_column_ids($tbl, $column);
            if ($ids === null) continue;
            foreach ($ids as $i => $id) {
                if (isset($hitIds[$id])) {
                    $candidates[$i] = true;
                }
            }
        } elseif ($transform === 'scalar') {
            $values = $tbl['decoded'][$column] ?? null;
            if ($values === null) {
                $values = iolens_idx_column($tbl, $column);
            }
            if (!is_array($values)) continue;
            $missing = iolens_idx_missing();
            foreach ($values as $i => $v) {
                if ($v === $missing || $v === null) continue;
                $form = iolens_search_scalar_form($v);
                if ($form !== null
                    && iolens_idx_atom_value_match($atom,
                                                   $form)) {
                    $candidates[$i] = true;
                }
            }
        }
        /* A non-string column for a string identity scope
         * carries no identity values on the reconstructed
         * row either, so it contributes nothing exact. */
    }
    return $candidates;
}
/* Candidate set for a parsed query in one indexed table:
 * [set|null, exact]. A null set means "every row" (verify
 * all): NOT over a superset, OR with an unbounded child,
 * or an exotic unscoped atom that slipped past the scan
 * fallback. AND intersects known sets (alpha -remux keeps
 * alpha's candidates and verifies the NOT exactly), OR
 * unions them, NOT complements an exact child (scoped
 * atoms are exact) and is otherwise unbounded, so a pure
 * NOT over an unscoped term column-evaluates every row in
 * range. Unscoped plain/phrase atoms use the substring
 * candidate superset; unscoped wildcards use their literal
 * candidate run the same way. Every candidate row is then
 * verified with iolens_search_match, so totals and counts
 * stay exact whatever the set algebra produced. */
function iolens_idx_search_candidates_ast($idx, $table,
                                          $node,
                                          &$recordHits) {
    $tbl = $idx['tables'][$table];
    if ($node['op'] === 'atom') {
        if ($node['field'] !== null) {
            return [iolens_idx_scoped_candidates($idx, $table,
                                                 $node),
                    true];
        }
        $text = $node['wildcard']
            ? $node['candidate_run'] : $node['value'];
        if ($text === null) return [null, false];
        if (!array_key_exists($text, $recordHits)) {
            $recordHits[$text] =
                iolens_idx_search_record_hits($idx, $text);
        }
        return [iolens_idx_search_candidates($idx, $table,
                    $text, $recordHits[$text]), false];
    }
    if ($node['op'] === 'not') {
        list($set, $exact) = iolens_idx_search_candidates_ast(
            $idx, $table, $node['child'], $recordHits);
        if ($set === null || !$exact) return [null, false];
        $complement = [];
        for ($i = 0; $i < $tbl['n']; $i++) {
            if (!isset($set[$i])) $complement[$i] = true;
        }
        return [$complement, true];
    }
    if ($node['op'] === 'and') {
        $result = null;
        $exact = true;
        foreach ($node['children'] as $child) {
            list($set, $childExact) =
                iolens_idx_search_candidates_ast($idx, $table,
                    $child, $recordHits);
            if ($set === null) {
                $exact = false;
                continue;
            }
            if (!$childExact) $exact = false;
            if ($result === null) {
                $result = $set;
            } else {
                foreach (array_keys($result) as $i) {
                    if (!isset($set[$i])) unset($result[$i]);
                }
            }
            if ($result !== null && !$result) {
                return [[], $exact];
            }
        }
        return [$result, $result === null ? false : $exact];
    }
    /* or */
    $result = [];
    $exact = true;
    foreach ($node['children'] as $child) {
        list($set, $childExact) =
            iolens_idx_search_candidates_ast($idx, $table,
                $child, $recordHits);
        if ($set === null) return [null, false];
        if (!$childExact) $exact = false;
        foreach ($set as $i => $on) $result[$i] = true;
    }
    return [$result, $exact];
}
/* Identity map for exact suggestion counts in one indexed
 * table: value => dictionary postings / direct rows /
 * records carrying that exact identity value for a field.
 * Built once per segment+field from dictionaries (unique
 * values), so counting many suggestions is lookups plus
 * row-id mapping, never a dictionary scan per suggestion.
 * Returns null when a column is shape-invalid. */
function iolens_idx_identity_map($idx, $table, $field) {
    $tbl = $idx['tables'][$table];
    $map = ['dict' => [], 'rows' => [], 'records' => []];
    if ($field === 'correlation') {
        $records = $idx['records'];
        for ($ri = 0; $ri < $records['n']; $ri++) {
            $map['records'][$records['correlation'][$ri]][$ri]
                = true;
        }
    }
    foreach (iolens_search_scope_sources($field) as $source) {
        list($column, $transform) = $source;
        $col = $tbl['cols'][$column] ?? null;
        if ($col === null) continue;
        if ($col['t'] === 's' || $col['t'] === 'j') {
            foreach ($col['d'] as $id => $entry) {
                $decoded = $col['t'] === 'j'
                    ? json_decode($entry, true) : $entry;
                if ($col['t'] === 'j'
                    && json_last_error() !== JSON_ERROR_NONE) {
                    return null;
                }
                foreach (iolens_idx_scope_transform(
                             $transform, $decoded) as $v) {
                    $map['dict'][$v][] = [$column, $id];
                }
            }
        } elseif ($transform === 'scalar') {
            $values = $tbl['decoded'][$column] ?? null;
            if ($values === null) {
                $values = iolens_idx_column($tbl, $column);
            }
            if (!is_array($values)) return null;
            $missing = iolens_idx_missing();
            foreach ($values as $i => $v) {
                if ($v === $missing || $v === null) continue;
                $form = iolens_search_scalar_form($v);
                if ($form !== null) {
                    $map['rows'][$form][$i] = true;
                }
            }
        }
    }
    return $map;
}
/* Rows carrying one exact identity value, from an identity
 * map. $columnRows caches column dictionary-id => row list
 * and $recordRows record-index => row list across calls
 * for one segment. Null when a column id is out of range
 * (corrupt sidecar; the caller drops exact counts). */
function iolens_idx_identity_rows($idx, $table, $map, $value,
                                  &$columnRows,
                                  &$recordRows) {
    $tbl = $idx['tables'][$table];
    $rows = $map['rows'][$value] ?? [];
    if (isset($map['records'][$value])) {
        if ($recordRows === null) {
            $recordRows = [];
            foreach ($tbl['rec'] as $i => $ri) {
                $recordRows[$ri][] = $i;
            }
        }
        foreach (array_keys($map['records'][$value]) as $ri) {
            foreach ($recordRows[$ri] ?? [] as $i) {
                $rows[$i] = true;
            }
        }
    }
    foreach ($map['dict'][$value] ?? [] as $posting) {
        list($column, $id) = $posting;
        if (!isset($columnRows[$column])) {
            $ids = iolens_idx_column_ids($tbl, $column);
            if ($ids === null) return null;
            $dictCount = count($tbl['cols'][$column]['d']);
            $raw = $tbl['n'] === 0 ? ''
                : base64_decode($tbl['cols'][$column]['v']);
            $width = $tbl['n'] === 0 ? 4
                : intdiv(strlen($raw), $tbl['n']);
            $sentinel = (1 << (8 * $width)) - 1;
            $byId = [];
            foreach ($ids as $i => $rowId) {
                if ($rowId < $dictCount) {
                    $byId[$rowId][] = $i;
                } elseif ($rowId < $sentinel - 1) {
                    return null; // id outside the dictionary
                }
            }
            $columnRows[$column] = $byId;
        }
        foreach ($columnRows[$column][$id] ?? [] as $i) {
            $rows[$i] = true;
        }
    }
    return $rows;
}
function iolens_idx_eval_paged($idx, $fh, $seg, $si, $ctx,
                               &$st) {
    $table = $ctx['table'];
    $range = $ctx['range'];
    $searchAst = $ctx['searchAst'];
    $legacySingle = iolens_search_is_legacy_single($searchAst);
    $fullRow = $searchAst !== null || $ctx['filters']
        || $ctx['correlation'] !== null;
    $neededTables = $ctx['wantCounts']
        ? IOLENS_RETAINED_TABLES : [$table];
    $minimalFields = [];
    foreach ($neededTables as $t) {
        $tbl = $idx['tables'][$t];
        if ($fullRow) {
            $fields = $tbl['fields'];
        } else {
            $fields = ['aggregate', 'detail'];
            if ($ctx['disks'] !== null) {
                $fields[] = 'disks';
                $fields[] = 'device';
            }
            if ($t === 'metadata') {
                $fields = array_merge($fields,
                    ['event_time_last', 'event_time', 'time',
                     'event_time_first']);
            }
            if ($t === $table && !$ctx['chron']) {
                $sortField = $ctx['sort'];
                if (in_array($sortField,
                        ['disk', 'device', 'logical', 'pool'],
                        true)) {
                    $sortField = 'disks';
                } elseif ($sortField === 'source') {
                    $sortField = 'sources';
                } elseif ($sortField === 'aggregate') {
                    $sortField = 'aggregate';
                }
                $fields[] = $sortField;
            }
            $fields = array_values(array_unique($fields));
        }
        $minimalFields[$t] = $fields;
        if ($legacySingle && $t !== $table
            && !$ctx['filters']
            && $ctx['correlation'] === null
            && $ctx['disks'] === null
            && $range['from'] === null
            && $range['to'] === null
            && stripos('null', $searchAst['value'])
                === false) {
            /* Legacy single-term search dropdown counts
             * come from candidates; candidate generation
             * decodes only the numeric columns it reads,
             * ids for the rest. Grammar queries verify
             * every other-table candidate row exactly. */
            continue;
        }
        if (!iolens_idx_prepare_columns($idx, $t, $fields)) {
            return false;
        }
    }
    $candidates = [];
    if ($searchAst !== null) {
        $recordHits = [];
        foreach ($neededTables as $t) {
            list($set, $exact) =
                iolens_idx_search_candidates_ast($idx, $t,
                    $searchAst, $recordHits);
            $candidates[$t] = $set;
        }
    }
    /* Simulate the scan's record counting: segment pruning
     * already happened in the caller; here every record is
     * counted, the first past the scan end stops the whole
     * query, records before `from` are counted but not
     * evaluated, and the metadata lookahead records are
     * evaluated for counts/metadata only. */
    $records = $idx['records'];
    $active = [];
    $inRange = [];
    for ($ri = 0; $ri < $records['n']; $ri++) {
        $st['scannedRecords']++;
        $recTime = $records['time_sec'][$ri];
        if ($ctx['scanEnd'] !== null
            && $recTime > $ctx['scanEnd']) {
            $st['done'] = true;
            break;
        }
        if ($range['from'] !== null
            && $recTime < $range['from']) {
            continue;
        }
        $active[$ri] = true;
        $in = iolens_retained_record_in_range($range, $recTime);
        $inRange[$ri] = $in;
        if ($in) $st['recordsInRange']++;
    }
    $evalTable = function ($t, $onMatch)
            use ($idx, $fh, $seg, $ctx, $range, $searchAst,
                 $fullRow,
                 $minimalFields, $candidates, $active, $inRange,
                 $records, &$st) {
        $tbl = $idx['tables'][$t];
        $cacheOffset = null;
        $cacheRec = null;
        for ($i = 0; $i < $tbl['n']; $i++) {
            $ri = $tbl['rec'][$i];
            if (!isset($active[$ri])) continue;
            if ($t !== 'metadata' && !$inRange[$ri]) continue;
            if ($searchAst !== null
                && $candidates[$t] !== null
                && !isset($candidates[$t][$i])) {
                continue;
            }
            $recTime = $records['time_sec'][$ri];
            $window = $records['window'][$ri];
            $row = iolens_idx_row($tbl, $i,
                $fullRow ? null : $minimalFields[$t]);
            if ($t === 'metadata'
                && !iolens_retained_metadata_row_in_range(
                    $row, $range, $recTime, $window)) {
                continue;
            }
            if (!iolens_retained_disk_match(
                    $row, $ctx['disks'])) {
                continue;
            }
            if ($searchAst !== null) {
                /* Verify every predicate on the reconstructed
                 * exact row: columns carry every normalized
                 * field, decoration adds the record facts.
                 * (Differential tests pin this probe to the
                 * scan's fetched-row probe.) */
                $probe = iolens_retained_decorate_row($row, $t,
                    iolens_idx_record_rec($idx, $ri),
                    $seg['name'], $records['offset'][$ri]);
                if (!iolens_retained_disk_match(
                        $row, $ctx['disks'])
                    || !iolens_retained_correlation_match(
                        $probe, $ctx['correlation'])
                    || !iolens_retained_filter_match(
                        $probe, $ctx['filters'])) {
                    continue;
                }
                if (!iolens_search_match($searchAst, $probe)) {
                    continue;
                }
                $onMatch($i, $ri, $row, $probe);
                continue;
            }
            if ($ctx['filters']
                || $ctx['correlation'] !== null) {
                $probe = iolens_retained_decorate_row($row, $t,
                    iolens_idx_record_rec($idx, $ri),
                    $seg['name'], $records['offset'][$ri]);
                if (!iolens_retained_correlation_match(
                        $probe, $ctx['correlation'])
                    || !iolens_retained_filter_match(
                        $probe, $ctx['filters'])) {
                    continue;
                }
                $onMatch($i, $ri, $row, $probe);
                continue;
            }
            $onMatch($i, $ri, $row, null);
        }
    };
    $simple = $searchAst === null && !$ctx['filters']
        && $ctx['correlation'] === null
        && $ctx['disks'] === null;
    if ($ctx['wantCounts']) {
        foreach (IOLENS_RETAINED_TABLES as $t) {
            if ($t === $table) continue;
            if ($legacySingle && !$ctx['filters']
                && $ctx['correlation'] === null
                && $ctx['disks'] === null
                && $range['from'] === null
                && $range['to'] === null
                && stripos('null', $searchAst['value'])
                    === false) {
                /* Candidate generation is exact for a
                 * non-exotic legacy single term (every
                 * candidate source is a real haystack
                 * token; exotic terms scan), so dropdown
                 * counts need no per-row verify. Grammar
                 * queries verify candidate rows exactly.
                 * Selected-table rows still verify. */
                $st['tableCounts'][$t] +=
                    count($candidates[$t]);
                continue;
            }
            if ($simple && $t !== 'metadata') {
                /* Count from locators: rows in active,
                 * in-range records. No row reconstruction. */
                $tblC = $idx['tables'][$t];
                $allIn = true;
                foreach ($active as $ri => $on) {
                    if (!$inRange[$ri]) { $allIn = false; break; }
                }
                if ($allIn && count($active) === $records['n']) {
                    $st['tableCounts'][$t] += $tblC['n'];
                } else {
                    foreach ($tblC['rec'] as $ri) {
                        if (isset($active[$ri])
                            && $inRange[$ri]) {
                            $st['tableCounts'][$t]++;
                        }
                    }
                }
                continue;
            }
            $evalTable($t, function () use ($t, &$st) {
                $st['tableCounts'][$t]++;
            });
        }
    }
    if ($simple && !$ctx['chron'] && !$ctx['needProbe']
        && $table !== 'metadata') {
        /* Fast selected-table path: sort values straight
         * from the decoded sort column, aggregate flag from
         * its column, locators from rec/row arrays. */
        $tbl = $idx['tables'][$table];
        $sortField = $ctx['sort'];
        if (in_array($sortField,
                ['disk', 'device', 'logical', 'pool'], true)) {
            $sortField = 'disks';
        } elseif ($sortField === 'source') {
            $sortField = 'sources';
        }
        $aggCol = $tbl['decoded']['aggregate'] ?? null;
        $sortCol = ($sortField === 'aggregate'
                || $sortField === 'detail')
            ? null : ($tbl['decoded'][$sortField] ?? null);
        $missing = iolens_idx_missing();
        $instantCache = [];
        $emit = $ctx['emit'];
        for ($i = 0; $i < $tbl['n']; $i++) {
            $ri = $tbl['rec'][$i];
            if (!isset($active[$ri]) || !$inRange[$ri]) {
                continue;
            }
            $aggregate = $aggCol !== null
                && $aggCol[$i] !== $missing
                && !empty($aggCol[$i]);
            if ($sortField === 'aggregate'
                || $sortField === 'detail') {
                $sortValue = $aggregate ? 1 : 0;
            } elseif ($sortCol === null) {
                $sortValue = null;
            } else {
                $v = $sortCol[$i];
                if ($v === $missing || $v === null
                    || $v === '') {
                    $sortValue = null;
                } elseif (is_array($v)) {
                    $parts = [];
                    foreach ($v as $item) {
                        if (is_scalar($item)) {
                            $parts[] = (string) $item;
                        }
                    }
                    $joined = implode(', ', $parts);
                    $sortValue = $joined === '' ? null : $joined;
                } elseif (is_bool($v)) {
                    $sortValue = $v ? 1 : 0;
                } elseif (is_int($v) || is_float($v)) {
                    $sortValue = is_finite((float) $v)
                        ? $v : null;
                } elseif (is_string($v) && in_array($sortField,
                        ['last_seen', 'boot_epoch',
                         'window_start_utc', 'window_end_utc',
                         'event_time_first'], true)) {
                    if (!array_key_exists($v, $instantCache)) {
                        $instant = iolens_parse_instant($v);
                        $instantCache[$v] = $instant === null
                            ? $v : $instant['sort'];
                    }
                    $sortValue = $instantCache[$v];
                } else {
                    $sortValue = is_string($v) ? $v : null;
                }
            }
            $emit($sortValue, $si, $records['offset'][$ri],
                  $tbl['row'][$i], $records['time_sec'][$ri],
                  $records['window'][$ri], $aggregate);
        }
        return true;
    }
    $tbl = $idx['tables'][$table];
    $evalTable($table,
        function ($i, $ri, $row, $probe)
                use ($idx, $seg, $si, $ctx, $table, $tbl,
                     $records) {
            $recTime = $records['time_sec'][$ri];
            $window = $records['window'][$ri];
            $sortValue = null;
            if (!$ctx['chron']) {
                if ($probe !== null) {
                    $sortValue = iolens_retained_sort_value(
                        $probe, $ctx['sort'], $recTime, $window);
                } elseif ($ctx['needProbe']) {
                    /* Decorated sort key: decorate the
                     * minimal row (record facts + metadata
                     * event fields carry the sort value). */
                    $decorated = iolens_retained_decorate_row(
                        $row, $table,
                        iolens_idx_record_rec($idx, $ri),
                        $seg['name'], $records['offset'][$ri]);
                    $sortValue = iolens_retained_sort_value(
                        $decorated, $ctx['sort'], $recTime,
                        $window);
                } else {
                    $sortValue = iolens_retained_sort_value(
                        $row, $ctx['sort'], $recTime, $window);
                }
            }
            $emit = $ctx['emit'];
            $emit($sortValue, $si, $records['offset'][$ri],
                  $tbl['row'][$i], $recTime, $window,
                  !empty($row['aggregate']));
        });
    return true;
}
/* Evaluate one indexed segment for the disk series, from
 * the native disks columns. Same counting simulation as
 * the paged query, with the series scan end at `to`.
 * Returns false (no state mutated) to scan instead.
 * $ctx: from, to, disks, bucketSec, bucketCount.
 * $st (by ref): scannedRecords, recordsInRange, done,
 * scannedThrough, agg, disksTruncated. */
function iolens_idx_eval_series($idx, $ctx, &$st) {
    if (!iolens_idx_prepare_columns($idx, 'disks',
            ['device', 'read_mbs', 'write_mbs'])) {
        return false;
    }
    $tbl = $idx['tables']['disks'];
    $records = $idx['records'];
    $missing = iolens_idx_missing();
    $value = function ($field, $i) use ($tbl, $missing) {
        if (!array_key_exists($field, $tbl['decoded'])) {
            return null;
        }
        $v = $tbl['decoded'][$field][$i];
        return $v === $missing ? null : $v;
    };
    $p = 0;
    for ($ri = 0; $ri < $records['n']; $ri++) {
        $st['scannedRecords']++;
        $recTime = $records['time_sec'][$ri];
        if ($recTime > $ctx['to']) {
            $st['done'] = true;
            break;
        }
        $rowStart = $p;
        while ($p < $tbl['n'] && $tbl['rec'][$p] === $ri) $p++;
        if ($recTime < $ctx['from']) continue;
        $st['recordsInRange']++;
        $st['scannedThrough'] = $recTime;
        $window = $records['window'][$ri];
        if ($window === null) $window = 1.0;
        if (!is_finite($window) || $window <= 0) $window = 1.0;
        if ($window > 3600) $window = 3600.0;
        $bucket = intdiv($recTime - $ctx['from'],
                         $ctx['bucketSec']);
        if ($bucket < 0) $bucket = 0;
        if ($bucket >= $ctx['bucketCount']) {
            $bucket = $ctx['bucketCount'] - 1;
        }
        /* Sparse records omit zero disks; absent means zero
         * for that capture, so the bucket denominator is the
         * total record window, not only windows where this
         * disk happened to be present. */
        $st['bucketWindows'][$bucket] =
            ($st['bucketWindows'][$bucket] ?? 0.0) + $window;
        $st['bucketSamples'][$bucket] =
            ($st['bucketSamples'][$bucket] ?? 0) + 1;
        for ($i = $rowStart; $i < $p; $i++) {
            $name = $value('device', $i);
            if (!is_string($name)
                || !preg_match(
                    '/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/', $name)
                || strpos($name, '..') !== false) {
                continue;
            }
            if ($ctx['disks'] !== null
                && !isset($ctx['disks'][$name])) {
                continue;
            }
            $readRaw = $value('read_mbs', $i);
            $writeRaw = $value('write_mbs', $i);
            $read = is_numeric($readRaw)
                ? floatval($readRaw) : 0.0;
            $write = is_numeric($writeRaw)
                ? floatval($writeRaw) : 0.0;
            if (!is_finite($read) || $read < 0
                || $read > 10000000
                || !is_finite($write) || $write < 0
                || $write > 10000000) {
                continue;
            }
            if (!isset($st['agg'][$name])) {
                if (count($st['agg'])
                        >= IOLENS_RETAINED_SERIES_MAX_DISKS) {
                    $st['disksTruncated'] = true;
                    continue;
                }
                $st['agg'][$name] = [];
            }
            if (!isset($st['agg'][$name][$bucket])) {
                $st['agg'][$name][$bucket] =
                    [0.0, 0.0, 0.0, 0.0, 0.0, 0];
            }
            $a = &$st['agg'][$name][$bucket];
            $a[0] += $read * $window;
            $a[1] += $write * $window;
            $a[2] += $window;
            if ($read > $a[3]) $a[3] = $read;
            if ($write > $a[4]) $a[4] = $write;
            $a[5]++;
            unset($a);
        }
    }
    return true;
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
    $range = iolens_retained_range_params(false);
    $disks = iolens_retained_disks_param();
    list($disk, $diskList) = iolens_retained_disks_echo($disks);
    $correlation = iolens_retained_correlation_param();
    $filters = iolens_retained_filters_param();
    list($q, $searchAst) = iolens_retained_search_param();
    $source = iolens_retained_source_param();
    /* A single selected disk fingerprints as the bare name.
     * The search grammar version is part of the fingerprint,
     * so a cursor issued under older q semantics can never
     * be replayed under the grammar. */
    $fingerprint = substr(hash('sha256', json_encode(
        [$table, $range['from'], $range['to'],
         $diskList === null || count($diskList) === 1
             ? $disk : $diskList, $q, $correlation, $source,
         $filters,
         'search-grammar-' . IOLENS_SEARCH_GRAMMAR_VERSION])),
        0, 16);
    $cursor = null;
    if (isset($_POST['cursor']) && $_POST['cursor'] !== ''
        && $_POST['cursor'] !== null) {
        $cursor = iolens_retained_cursor_decode(
            $_POST['cursor'], $fingerprint);
        if ($cursor === null) {
            iolens_retained_error(400, 'bad_cursor');
        }
    }

    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);
    $forceAggregate = iolens_retained_aggregate_only($source);
    $respond = function ($rows, $nextCursor, $scannedRecords,
                         $scannedBytes, $truncated, $malformed,
                         $recordsInRange = 0)
            use ($table, $limit, $range, $disk, $diskList, $q,
                 $correlation, $retainedInfo) {
        echo json_encode([
            'ok' => true, 'table' => $table, 'limit' => $limit,
            'from' => $range['from'], 'to' => $range['to'],
            'disk' => $disk, 'disks' => $diskList,
            'correlation_id' => $correlation,
            'q' => $q, 'rows' => $rows,
            'next_cursor' => $nextCursor,
            'scanned_records' => $scannedRecords,
            'records_in_range' => $recordsInRange,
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
    $recordsInRange = 0;
    $scannedBytes = 0;
    $malformed = 0;
    $truncated = false;
    $nextCursor = null;
    $done = false;
    $scanEnd = iolens_retained_scan_end($table, $range);
    $segCount = count($segments);
    for ($si = $startSeg; $si < $segCount && !$done; $si++) {
        $seg = $segments[$si];
        $offset = $si === $startSeg ? $startOffset : 0;
        if ($cursor === null && $range['from'] !== null
            && $seg['mtime'] !== null
            && $seg['mtime'] < $range['from']) {
            continue; // whole segment before the range
        }
        if ($scanEnd !== null && $seg['start'] !== null
            && $seg['start'] > $scanEnd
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
            if ($scanEnd !== null && $recTime > $scanEnd) {
                $done = true; // chronological scan end
                break;
            }
            if ($range['from'] !== null
                && $recTime < $range['from']) {
                $firstRecord = false;
                continue;
            }
            if (iolens_retained_record_in_range($range, $recTime)) {
                $recordsInRange++;
            }
            $rawRows = iolens_retained_rows($rec, $table,
                    $forceAggregate);
            $rowStart = $firstRecord ? $startRow : 0;
            if ($rowStart > count($rawRows)) {
                fclose($fh);
                iolens_retained_error(400, 'bad_cursor');
            }
            $window = iolens_retained_record_window($rec);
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
                if ($table === 'metadata'
                    && !iolens_retained_metadata_row_in_range(
                        $row, $range, $recTime, $window)) {
                    continue;
                }
                if (!iolens_retained_disk_match($row, $disks)) {
                    continue;
                }
                $row = iolens_retained_decorate_row(
                    $row, $table, $rec, $seg['name'], $lineStart);
                if (!iolens_retained_correlation_match(
                        $row, $correlation)
                    || !iolens_retained_filter_match(
                        $row, $filters)) {
                    continue;
                }
                if (!iolens_search_match($searchAst, $row)) {
                    continue;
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
             $truncated, $malformed, $recordsInRange);
}



/* Extended-history paged query: sort + count + page jump across
 * the full matching range, bounded.
 *
 * POST action=retained_query with page (1..1000000), sort (column
 * key), dir (asc|desc), count=1, limit (10|25|50|100|500, or
 * 50000 for a one-shot sorted export), plus the same table/from/
 * to/disks/disk/q params as the cursor query. Response adds page,
 * total_rows, total_pages, sort, dir, complete, sort_truncated,
 * and detail {aggregate, full} counts across the matching range
 * to the cursor-query shape (next_cursor is always null). Sort
 * keys are the normalized explorer column ids (time_local,
 * time_utc, disks, sources, detail, ...); legacy spellings
 * (time, record_time, time_unix, disk, source, aggregate) sort
 * by the same normalized values.
 *
 * Semantics: one streamed scan of the matching range under the
 * series caps (400,000 records / 1 GiB / 12s). Chronological
 * sorts keep only the requested page window of row locators
 * (segment, line offset, row index), so page jumps to any depth
 * stay memory-bounded. Other sorts collect locators for every
 * matching row up to IOLENS_RETAINED_SORT_MAX_LOCATORS, sort by
 * the column (nulls last, chronological tie-break), then fetch
 * only the requested page's rows by locator. Past the locator
 * cap the response is sort_truncated with exact total_rows /
 * total_pages (when the scan completed) and no rows, so the UI
 * can say "narrow the range" instead of silently sorting a
 * prefix. A scan-cap hit returns complete=false and totals for
 * the scanned prefix only, labelled as such by the UI. */
function iolens_retained_sort_value($row, $key, $recTime, $window) {
    /* Display-column ids and legacy spellings sort by the
     * same instant: `time` is the primary displayed instant
     * (metadata event receipt, capture window otherwise),
     * `capture_time` is always the record capture window.
     * Instant sort keys are normalized UTC strings with
     * nanosecond fractions, so ordering is exact. */
    if (!is_array($row)) return null;
    if (in_array($key, ['capture_time', 'time_local', 'time_utc',
                        'record_time', 'time_unix'], true)) {
        $capture = iolens_parse_instant(
            $row['capture_time'] ?? ($row['time'] ?? null));
        return $capture === null ? $recTime : $capture['sort'];
    }
    if (in_array($key, ['time', 'event_time', 'event_time_local',
                        'event_time_utc'], true)) {
        $primary = iolens_parse_instant(
            $row['time_utc'] ?? ($row['event_time']
                ?? ($row['time'] ?? null)));
        return $primary === null ? null : $primary['sort'];
    }
    if ($key === 'window_sec') return $window;
    if (in_array($key, ['disk', 'device', 'logical', 'pool'],
                 true)) {
        $key = 'disks';
    } elseif ($key === 'source') {
        $key = 'sources';
    } elseif ($key === 'aggregate' || $key === 'detail') {
        return !empty($row['aggregate']) ? 1 : 0;
    }
    if (!array_key_exists($key, $row)) return null;
    $v = $row[$key];
    if (is_array($v)) {
        $parts = [];
        foreach ($v as $item) {
            if (is_scalar($item)) $parts[] = (string) $item;
        }
        $joined = implode(', ', $parts);
        return $joined === '' ? null : $joined;
    }
    if (is_bool($v)) return $v ? 1 : 0;
    if (is_int($v) || is_float($v)) {
        return is_finite((float) $v) ? $v : null;
    }
    if (is_string($v)) {
        if ($v === '') return null; // unknown identity last
        if (in_array($key, ['last_seen', 'boot_epoch',
                            'window_start_utc',
                            'window_end_utc',
                            'event_time_first'], true)) {
            $instant = iolens_parse_instant($v);
            return $instant === null ? $v : $instant['sort'];
        }
        return $v;
    }
    return null;
}
function iolens_retained_sort_cmp($a, $b) {
    // $a/$b: [sortValue, seq, segIdx, offset, rowIdx, recTime, win]
    $av = $a[0];
    $bv = $b[0];
    if ($av === null || $bv === null) {
        if ($av === $bv) return $a[1] <=> $b[1];
        return $av === null ? 1 : -1; // nulls last either way
    }
    if ((is_int($av) || is_float($av))
        && (is_int($bv) || is_float($bv))) {
        $d = $av <=> $bv;
    } elseif (is_numeric($av) && is_numeric($bv)) {
        $d = floatval($av) <=> floatval($bv);
    } else {
        $d = strnatcasecmp((string) $av, (string) $bv);
    }
    return $d;
}
function iolens_retained_query_paged() {
    $deadline = microtime(true)
        + IOLENS_RETAINED_SERIES_SCAN_SECONDS;
    $table = $_POST['table'] ?? '';
    if (!is_string($table)
        || !in_array($table, IOLENS_RETAINED_TABLES, true)) {
        iolens_retained_error(400, 'bad_table');
    }
    $limitRaw = $_POST['limit'] ?? '25';
    if (!is_string($limitRaw)
        || !in_array($limitRaw,
            ['10', '25', '50', '100', '500', '50000'], true)) {
        iolens_retained_error(400, 'bad_limit');
    }
    $limit = intval($limitRaw);
    $pageRaw = $_POST['page'] ?? '1';
    if (!is_string($pageRaw)
        || !preg_match('/^[0-9]{1,7}$/', $pageRaw)
        || intval($pageRaw) < 1 || intval($pageRaw) > 1000000) {
        iolens_retained_error(400, 'bad_page');
    }
    $page = intval($pageRaw);
    $sort = $_POST['sort'] ?? 'time';
    if (!is_string($sort)
        || !preg_match('/^[a-z][a-z0-9_]{0,31}$/', $sort)) {
        iolens_retained_error(400, 'bad_sort');
    }
    $dir = $_POST['dir'] ?? 'asc';
    if (!is_string($dir) || !in_array($dir, ['asc', 'desc'], true)) {
        iolens_retained_error(400, 'bad_sort');
    }
    $range = iolens_retained_range_params(false);
    $disks = iolens_retained_disks_param();
    list($disk, $diskList) = iolens_retained_disks_echo($disks);
    $correlation = iolens_retained_correlation_param();
    $filters = iolens_retained_filters_param();
    list($q, $searchAst) = iolens_retained_search_param();
    $source = iolens_retained_source_param();
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);
    $forceAggregate = iolens_retained_aggregate_only($source);
    /* Dropdown counts for the other tables cost a full
     * normalize of every other table's rows in every record
     * (~30% of a long-range sort scan). They do not depend on
     * sort or page, so the UI asks for them (count=1) only
     * when range/table/filters change; sort and page clicks
     * reuse the counts already on screen. */
    $wantCounts = ($_POST['count'] ?? '') === '1';
    $tableCounts = array_fill_keys(IOLENS_RETAINED_TABLES, 0);
    /* The decorated probe is only needed when something
     * matches against decorated fields (correlation, element
     * filters, search haystack) or the sort key itself is a
     * decorated field. Otherwise the normalized row carries
     * every sort value. */
    $needProbe = $correlation !== null || $filters
        || $searchAst !== null
        || in_array($sort, ['correlation_id', 'capture_time',
            'capture_time_utc', 'time', 'time_local', 'time_utc',
            'record_time', 'time_unix', 'event_time',
            'event_time_local', 'event_time_utc', 'boot_epoch',
            'sequence', 'window_start_utc', 'window_end_utc'],
            true);

    $offset = ($page - 1) * $limit;
    /* Capture-time order is segment order. Primary `time`
     * order is too, except metadata, where event receipt can
     * drain into a later record and must really sort. */
    $chronSort = in_array($sort,
        ['capture_time', 'time_local', 'time_utc', 'record_time',
         'time_unix'], true)
        || ($sort === 'time' && $table !== 'metadata');
    $chronAsc = $chronSort && $dir === 'asc';
    $chronDesc = $chronSort && $dir === 'desc';
    // Chronological-desc keeps a ring of the last offset+limit
    // locators; cap it like the sorted locator collection.
    $ringCap = $offset + $limit;
    $locators = [];
    $sortTruncated = false;
    if ($chronDesc && $ringCap > IOLENS_RETAINED_SORT_MAX_LOCATORS) {
        $sortTruncated = true;
    }
    $total = 0;
    $detailAggregate = 0;
    $detailFull = 0;
    $seq = 0;
    $scannedRecords = 0;
    $recordsInRange = 0;
    $scannedBytes = 0;
    $malformed = 0;
    $truncated = false;
    $ioError = false;
    $done = false;
    /* Scan-cap accounting counts only scanned segments;
     * indexed segments simulate scanned_records without
     * consuming the record/byte/time caps. */
    $capRecords = 0;
    /* One match sink for scanned and indexed segments, in
     * segment order: exact totals/detail counts past the
     * locator cap, chronological seq tie-break, page window
     * for chronological-asc, ring for chronological-desc. */
    $emitMatch = function ($sortValue, $segIdx, $lineStart,
                           $rowIdx, $recTime, $window,
                           $aggregate)
            use (&$total, &$detailAggregate, &$detailFull,
                 &$seq, &$locators, &$sortTruncated,
                 $chronAsc, $chronDesc, $ringCap, $offset,
                 $limit) {
        $matchIdx = $total;
        $total++;
        if ($aggregate) {
            $detailAggregate++;
        } else {
            $detailFull++;
        }
        $seq++;
        if ($chronAsc) {
            if ($matchIdx >= $offset
                && $matchIdx < $offset + $limit) {
                $locators[] = [null, $seq, $segIdx, $lineStart,
                    $rowIdx, $recTime, $window];
            }
        } elseif ($chronDesc) {
            if (!$sortTruncated) {
                $locators[] = [null, $seq, $segIdx, $lineStart,
                    $rowIdx, $recTime, $window];
                if (count($locators) > $ringCap) {
                    array_shift($locators);
                }
            }
        } elseif (!$sortTruncated) {
            if (count($locators)
                    >= IOLENS_RETAINED_SORT_MAX_LOCATORS) {
                $sortTruncated = true;
                $locators = [];
            } else {
                $locators[] = [$sortValue, $seq, $segIdx,
                    $lineStart, $rowIdx, $recTime, $window];
            }
        }
    };
    /* Always scan the metadata lookahead so dropdown counts
       match selecting Metadata; non-metadata rows are range-
       checked below, so the lookahead never inflates them. */
    $scanEnd = iolens_retained_scan_end('metadata', $range);
    $segCount = count($segments);
    if ($available) {
        for ($si = 0; $si < $segCount && !$done; $si++) {
            if (microtime(true) >= $deadline) {
                /* Indexed evaluation is bounded by the same
                 * wall clock as scanning: exact until the
                 * deadline, then complete=false. */
                $truncated = true;
                break;
            }
            $seg = $segments[$si];
            if ($range['from'] !== null && $seg['mtime'] !== null
                && $seg['mtime'] < $range['from']) {
                continue;
            }
            if ($scanEnd !== null && $seg['start'] !== null
                && $seg['start'] > $scanEnd) {
                break;
            }
            if ($seg['size'] <= 0) continue;
            /* Sealed segments with a valid sidecar evaluate
             * from columns and do not consume the scan caps;
             * the last (active) segment, exotic searches, and
             * any sidecar mismatch scan exactly as before.
             * scanned_bytes therefore counts only JSONL bytes
             * actually scanned. */
            if ($si < $segCount - 1
                && !iolens_idx_search_exotic_static(
                       $searchAst)) {
                $headerCounts = $wantCounts
                    && $searchAst === null
                    && !$filters && $correlation === null
                    && $disks === null
                    && $range['from'] === null
                    && $range['to'] === null;
                $idxTables = $wantCounts && !$headerCounts
                    ? IOLENS_RETAINED_TABLES : [$table];
                $idx = iolens_idx_load($path, $seg,
                    $forceAggregate ? 'aggregate' : 'native',
                    $idxTables);
                if ($idx !== null && $searchAst !== null
                    && iolens_idx_search_exotic_fields(
                        $idx, $idxTables, $searchAst)) {
                    $idx = null;
                }
                if ($idx !== null) {
                    $idxFh = @fopen(
                        $path . '/' . $seg['name'], 'rb');
                    if ($idxFh === false) {
                        $ioError = true;
                        continue;
                    }
                    $idxState = [
                        'scannedRecords' => $scannedRecords,
                        'recordsInRange' => $recordsInRange,
                        'tableCounts' => $tableCounts,
                        'ioError' => $ioError,
                        'done' => $done,
                    ];
                    $handled = iolens_idx_eval_paged($idx,
                        $idxFh, $seg, $si, [
                            'table' => $table, 'range' => $range,
                            'disks' => $disks,
                            'correlation' => $correlation,
                            'filters' => $filters,
                            'searchAst' => $searchAst,
                            'sort' => $sort,
                            'chron' => $chronAsc || $chronDesc,
                            'needProbe' => $needProbe,
                            'wantCounts' => $wantCounts
                                && !$headerCounts,
                            'scanEnd' => $scanEnd,
                            'forceAggregate' => $forceAggregate,
                            'emit' => $emitMatch,
                        ], $idxState);
                    fclose($idxFh);
                    if ($handled) {
                        if ($headerCounts) {
                            $setName = $forceAggregate
                                ? 'aggregate' : 'native';
                            foreach (IOLENS_RETAINED_TABLES
                                     as $t) {
                                if ($t !== $table) {
                                    $tableCounts[$t] +=
                                        $idx['counts'][$setName][$t];
                                }
                            }
                        }
                        $scannedRecords =
                            $idxState['scannedRecords'];
                        $recordsInRange =
                            $idxState['recordsInRange'];
                        if (!$headerCounts) {
                            $tableCounts =
                                $idxState['tableCounts'];
                        }
                        $ioError = $idxState['ioError'];
                        $done = $idxState['done'];
                        continue;
                    }
                }
            }
            $fh = @fopen($path . '/' . $seg['name'], 'rb');
            if ($fh === false) {
                $ioError = true;
                continue;
            }
            while (!$done) {
                if ($capRecords
                        >= IOLENS_RETAINED_SERIES_SCAN_RECORDS
                    || $scannedBytes
                        >= IOLENS_RETAINED_SERIES_SCAN_BYTES
                    || microtime(true) >= $deadline) {
                    $truncated = true;
                    $done = true;
                    break;
                }
                $lineStart = ftell($fh);
                if ($lineStart === false) break;
                $line = fgets($fh, IOLENS_RETAINED_LINE_BYTES + 2);
                if ($line === false) break;
                $scannedBytes += strlen($line);
                $hasNewline = substr($line, -1) === "\n";
                if (!$hasNewline
                    && strlen($line) > IOLENS_RETAINED_LINE_BYTES) {
                    while (!feof($fh)) {
                        $chunk = fgets($fh, 65537);
                        if ($chunk === false) break;
                        $scannedBytes += strlen($chunk);
                        if (substr($chunk, -1) === "\n") break;
                        if (microtime(true) >= $deadline) break;
                    }
                    $scannedRecords++; $capRecords++;
                    $malformed++;
                    continue;
                }
                if (trim($line) === '') {
                    $scannedRecords++; $capRecords++;
                    continue;
                }
                $scannedRecords++; $capRecords++;
                $recTime = false;
                if (preg_match(
                        '/^\{"v":[0-9]+,"time":"([^"]{1,64})"/',
                        substr($line, 0, 160), $m)) {
                    $recTime = strtotime($m[1]);
                }
                if ($recTime !== false && $scanEnd !== null
                    && $recTime > $scanEnd) {
                    $done = true;
                    break;
                }
                if ($recTime !== false && $range['from'] !== null
                    && $recTime < $range['from']) {
                    continue;
                }
                $rec = json_decode($line, true);
                if (!is_array($rec)) {
                    if (!$hasNewline && $si === $segCount - 1
                        && ($seg['mtime'] === null
                            || time() - $seg['mtime'] < 120)) {
                        $done = true; // partial active tail
                        break;
                    }
                    $malformed++;
                    continue;
                }
                if ($recTime === false) {
                    $recTime = isset($rec['time'])
                        && is_string($rec['time'])
                        ? strtotime($rec['time']) : false;
                }
                if ($recTime === false) {
                    $malformed++;
                    continue;
                }
                if ($scanEnd !== null && $recTime > $scanEnd) {
                    $done = true;
                    break;
                }
                if ($range['from'] !== null
                    && $recTime < $range['from']) {
                    continue;
                }
                if (iolens_retained_record_in_range(
                        $range, $recTime)) {
                    $recordsInRange++;
                }
                $window = iolens_retained_record_window($rec);
                if ($wantCounts) {
                    iolens_retained_count_other_tables(
                        $rec, $table, $range, $recTime, $window,
                        $disks, $correlation, $searchAst,
                        $seg['name'],
                        $lineStart, $forceAggregate, $tableCounts,
                        $filters);
                }
                if ($table !== 'metadata'
                    && !iolens_retained_record_in_range(
                        $range, $recTime)) {
                    continue;
                }
                $rawRows = iolens_retained_rows($rec, $table,
                    $forceAggregate);
                foreach ($rawRows as $ri => $row) {
                    if (!is_array($row)) continue;
                    if ($table === 'metadata'
                        && !iolens_retained_metadata_row_in_range(
                            $row, $range, $recTime, $window)) {
                        continue;
                    }
                    if (!iolens_retained_disk_match($row, $disks)) {
                        continue;
                    }
                    $probe = $needProbe
                        ? iolens_retained_decorate_row(
                            $row, $table, $rec, $seg['name'],
                            $lineStart)
                        : $row;
                    if ($needProbe
                        && (!iolens_retained_correlation_match(
                                $probe, $correlation)
                            || !iolens_retained_filter_match(
                                $probe, $filters))) {
                        continue;
                    }
                    if (!iolens_search_match($searchAst,
                                             $probe)) {
                        continue;
                    }
                    $sortValue = null;
                    if (!$chronAsc && !$chronDesc
                        && !$sortTruncated
                        && count($locators)
                            < IOLENS_RETAINED_SORT_MAX_LOCATORS) {
                        $sortValue = iolens_retained_sort_value(
                            $probe, $sort, $recTime, $window);
                    }
                    $emitMatch($sortValue, $si, $lineStart, $ri,
                        $recTime, $window,
                        !empty($row['aggregate']));
                }
            }
            fclose($fh);
        }
    }

    $totalPages = max(1, (int) ceil($total / $limit));
    $pageLocators = [];
    if (!$sortTruncated) {
        if ($chronAsc) {
            $pageLocators = $locators;
        } elseif ($chronDesc) {
            $rev = array_reverse($locators);
            $pageLocators = array_slice($rev, $offset, $limit);
        } else {
            // Value order follows dir; nulls stay last and equal
            // values keep chronological (seq) order either way.
            // Homogeneous keys sort in C via array_multisort
            // (numeric keys numerically, string keys natural
            // case-insensitive = strnatcasecmp); mixed-type
            // keys keep the exact PHP comparator.
            $nullLocators = [];
            $keys = [];
            $seqs = [];
            $valued = [];
            $allNumeric = true;
            $allString = true;
            foreach ($locators as $loc) {
                if ($loc[0] === null) {
                    $nullLocators[] = $loc;
                    continue;
                }
                if (!is_numeric($loc[0])) $allNumeric = false;
                if (!is_string($loc[0]) || is_numeric($loc[0])) {
                    $allString = false;
                }
                $keys[] = $loc[0];
                $seqs[] = $loc[1];
                $valued[] = $loc;
            }
            if ($allNumeric || $allString) {
                if ($allNumeric) {
                    $keys = array_map('floatval', $keys);
                    array_multisort($keys,
                        $dir === 'desc' ? SORT_DESC : SORT_ASC,
                        SORT_NUMERIC, $seqs, SORT_ASC,
                        SORT_NUMERIC, $valued);
                } else {
                    array_multisort($keys,
                        $dir === 'desc' ? SORT_DESC : SORT_ASC,
                        SORT_NATURAL | SORT_FLAG_CASE, $seqs,
                        SORT_ASC, SORT_NUMERIC, $valued);
                }
                $locators = array_merge($valued, $nullLocators);
            } else {
                usort($locators, function ($a, $b) use ($dir) {
                    $d = iolens_retained_sort_cmp($a, $b);
                    if ($a[0] === null || $b[0] === null) {
                        return $d;
                    }
                    if ($d === 0) return $a[1] <=> $b[1];
                    return $dir === 'desc' ? -$d : $d;
                });
            }
            $pageLocators = array_slice($locators, $offset, $limit);
        }
    }

    // Fetch only the requested page's rows by locator, caching the
    // last decoded record (several rows can share one line).
    $rows = [];
    $handles = [];
    $cacheKey = null;
    $cacheRec = null;
    foreach ($pageLocators as $loc) {
        $seg = $segments[$loc[2]] ?? null;
        if ($seg === null) {
            iolens_retained_error(409, 'page_expired');
        }
        $key = $loc[2] . ':' . $loc[3];
        if ($key !== $cacheKey) {
            if (!isset($handles[$loc[2]])) {
                $fh = @fopen($path . '/' . $seg['name'], 'rb');
                if ($fh === false) {
                    iolens_retained_error(409, 'page_expired');
                }
                $handles[$loc[2]] = $fh;
            }
            $fh = $handles[$loc[2]];
            if (@fseek($fh, $loc[3]) !== 0) {
                iolens_retained_error(409, 'page_expired');
            }
            $line = fgets($fh, IOLENS_RETAINED_LINE_BYTES + 2);
            $cacheRec = $line === false
                ? null : json_decode($line, true);
            $cacheKey = $key;
            if (!is_array($cacheRec)) {
                iolens_retained_error(409, 'page_expired');
            }
        }
        $rawRows = iolens_retained_rows($cacheRec, $table,
            $forceAggregate);
        $row = $rawRows[$loc[4]] ?? null;
        if (!is_array($row)) {
            iolens_retained_error(409, 'page_expired');
        }
        $row = iolens_retained_decorate_row(
            $row, $table, $cacheRec, $seg['name'], $loc[3]);
        $rows[] = $row;
    }
    foreach ($handles as $fh) fclose($fh);

    echo json_encode([
        'ok' => true, 'table' => $table, 'limit' => $limit,
        'page' => $page, 'total_rows' => $total,
        'total_pages' => $totalPages,
        'sort' => $sort, 'dir' => $dir,
        'complete' => !$truncated && !$ioError,
        'sort_truncated' => $sortTruncated,
        /* Detail mix across the full matching range (not just
         * this page): the explorer shows a Detail column only
         * when both kinds are present, and an aggregate badge
         * instead of a column when every matching row is an
         * aggregate. Counts cover the scanned prefix when
         * complete=false, like total_rows. */
        'detail' => ['aggregate' => $detailAggregate,
                     'full' => $detailFull],
        /* Dropdown counts for every table under the same
         * range/disk/search/correlation/source, from this
         * same bounded scan; complete=false means the counts
         * cover the scanned prefix (lower bounds). Null when
         * count=1 was not requested (sort/page clicks reuse
         * the counts already on screen). */
        'table_counts' => $wantCounts
            ? array_merge($tableCounts, [$table => $total])
            : null,
        'table_counts_complete' => $wantCounts
            ? !$truncated && !$ioError : null,
        'from' => $range['from'], 'to' => $range['to'],
        'disk' => $disk, 'disks' => $diskList,
        'correlation_id' => $correlation,
        'filters' => $filters,
        'q' => $q, 'rows' => $rows,
        'next_cursor' => null,
        'scanned_records' => $scannedRecords,
        'records_in_range' => $recordsInRange,
        'scanned_bytes' => $scannedBytes,
        'truncated_scan' => $truncated,
        'malformed_records' => $malformed,
        'retained' => $retainedInfo,
    ], JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

/* Extended-history disk activity aggregate for the explorer graph.
 *
 * POST action=retained_disk_series, dual CSRF as every POST here.
 * Params: from/to required unix seconds (inclusive, max 31 days),
 * disks optional comma list of exact logical disk/device filters
 * (legacy single `disk` also accepted; union applies), buckets
 * optional 60|120|240|360 (default 240), deferrable/revalidate
 * optional 0|1 (stale-while-revalidate, see cache comment).
 * Response: {ok, from, to, disk, disks, bucket_sec, buckets,
 *   complete, cached, stale, deferred, retry_after_sec?,
 *   requested_from/to (stale/deferred), boundary_partial,
 *   summary_segments, indexed_segments, scanned_segments,
 *   truncated_scan, disks_truncated, scanned_records,
 *   scanned_bytes, records_in_range, malformed_records,
 *   scanned_through, series:[{disk, points:[[bucket_start,
 *   read_avg_mbs, write_avg_mbs, read_peak_mbs, write_peak_mbs,
 *   samples], ...], read_total_mb, write_total_mb, samples}],
 *   retained:{...same as retained_query...}}
 * Averages are window-second weighted over the samples in each
 * bucket. The scan streams segment lines (never loads a range)
 * under record/byte/time caps sized for a full 7-day depth at a
 * 2s interval; hitting a cap returns complete=false with the
 * buckets scanned so far, never silent partial data. Read-only;
 * directory/segment validation is iolens_retained_context(). */
/* Series response cache, stale-while-revalidate (reload
 * fan burst): aggregating a multi-day range costs seconds
 * of PHP CPU even indexed (every segment's disks chunk
 * decoded and evaluated), and the Snapshots fetch window
 * rolls one bucket every ~16 minutes at 4-day depth, so
 * an exact-key cache alone still paid that compute on
 * the first page after every roll (audible fan burst).
 *
 * Three layers, cheapest first:
 *  1. Exact cache: a complete response for a range ending
 *     in the past is deterministic -- appends to the
 *     active segment carry later timestamps -- so it
 *     caches in plugin-owned tmpfs keyed by the
 *     parameters plus a segment fingerprint (sealed
 *     name/size/mtime; the active segment by name only,
 *     since its growth does not change a past range).
 *     The sidecar index size is deliberately NOT in the
 *     fingerprint: index backfill rewrites .idx files
 *     without changing a single disk rate, and including
 *     it used to invalidate every entry while backfill
 *     ran. Purge/prune/compaction/aggregate rewrite or
 *     remove sealed segments, change the fingerprint,
 *     and miss. Fresh TTL is 6 hours (the fingerprint,
 *     not the clock, is what makes an entry correct).
 *  2. Stale cache (stale-while-revalidate): the newest
 *     complete response per source/path/buckets/disks/
 *     correlation is kept as a "latest" entry. A
 *     deferrable request (Snapshots background fetch,
 *     History auto-query graph -- the first-page
 *     requests) whose exact key misses but whose window
 *     is within a small shift of the latest entry is
 *     served that entry immediately, marked
 *     cached+stale with complete=false and the cached
 *     from/to preserved (never relabelled as the
 *     requested range); the JS schedules one delayed
 *     revalidation (revalidate=1) off the first-page
 *     path. A deferrable multi-hour request NEVER
 *     computes synchronously while a usable stale entry
 *     exists. Stale entries are rejected after a purge
 *     (no cached segment name survives in the current
 *     segment set), on a span/shift change beyond a
 *     bucket-roll-sized step, and past a 7-day age cap.
 *  3. Deferred cold response: a deferrable multi-hour
 *     request with no exact or stale entry and without
 *     full minute-summary coverage (below) returns
 *     {deferred:true, series:[]} immediately instead of
 *     aggregating; the JS keeps its placeholder and
 *     retries once, delayed and single-flight, with
 *     revalidate=1. Manual queries are not deferrable
 *     and compute as before.
 *
 * Minute summaries: the daemon writes one NDJSON file
 * per sealed segment to the fixed tmpfs directory
 * /var/local/emhttp/plugins/io.lens/minute-summaries/
 * <segment>.json -- line 1 a header {version:1, dir,
 * segment, size, mtime_unix}, line 2 the minutes object
 * {"<unixMinute>":{window_sec, samples, disks:{dev:
 * [readWeighted, writeWeighted, window, readPeak,
 * writePeak, n]}}}. A summary is used only when the
 * header matches the validated segment exactly (dir,
 * segment name, size, mtime); aggregation folds whole
 * minutes into buckets (avg = weighted / total minute
 * window in the bucket, peak = max, samples = sum),
 * which is exact for minutes fully inside the range.
 * A boundary minute only partly inside the range is
 * excluded and labelled boundary_partial (complete=
 * false) rather than silently rounded. Any summary
 * mismatch/malformation falls back per segment to the
 * existing indexed evaluation, then the JSONL scan.
 * When every sealed segment in range has a valid
 * summary header, even a cold deferrable request
 * computes synchronously: folding minutes is tens of
 * milliseconds, not seconds.
 *
 * A global compute flock (multi-hour ranges) plus the
 * per-key stampede flock keep simultaneous reloads/
 * tabs/revalidations from aggregating in parallel:
 * a request that cannot take the compute lock serves
 * stale or deferred instead of joining the burst.
 * Disk rates only, no filenames; bounded count/size/
 * TTL; every cache step fails soft to the computation
 * the request would have done anyway. */
const IOLENS_SERIES_CACHE_TTL = 21600;      // 6h exact-fresh
const IOLENS_SERIES_STALE_TTL = 604800;     // 7d stale cap
const IOLENS_SERIES_CACHE_MAX_BYTES = 4194304;
const IOLENS_SERIES_EXPENSIVE_SEC = 21600;  // 6h span
const IOLENS_SERIES_RETRY_AFTER = 30;       // stale revalidate
const IOLENS_SERIES_DEFER_RETRY_AFTER = 8;  // cold retry
const IOLENS_MINUTE_SUMMARY_MAX_BYTES = 33554432;
const IOLENS_MINUTE_SUMMARY_MAX_MINUTES = 100000;
function iolens_series_cache_dir() {
    return '/var/local/emhttp/plugins/io.lens/series-cache';
}
function iolens_minute_summary_dir() {
    return '/var/local/emhttp/plugins/io.lens/minute-summaries';
}
function iolens_series_cache_ensure_dir() {
    $dir = iolens_series_cache_dir();
    if (!is_dir($dir)) {
        if (!is_dir(dirname($dir))) return null;
        @mkdir($dir, 0700);
        if (!is_dir($dir)) return null;
    }
    return $dir;
}
function iolens_series_correlation_key() {
    $corr = $_POST['correlation_id'] ?? '';
    return is_string($corr) && strlen($corr) <= 128
        ? $corr : '';
}
function iolens_series_cache_file($source, $path, $segments,
                                  $from, $to, $wantBuckets,
                                  $diskList) {
    if (!$path || !$segments || $to > time()) return null;
    $fp = [];
    $n = count($segments);
    foreach ($segments as $i => $seg) {
        if ($i < $n - 1) {
            /* Sealed segment identity only. Index size is
             * excluded on purpose (see header comment):
             * backfill must not invalidate the cache. */
            $fp[] = $seg['name'] . ':' . $seg['size'] . ':'
                . ($seg['mtime'] ?? '');
        } else {
            $fp[] = $seg['name'] . '|active';
        }
    }
    $key = hash('sha256', json_encode(
        ['series-v2', $source, $path, $from, $to,
         $wantBuckets, $diskList,
         iolens_series_correlation_key(), $fp]));
    $dir = iolens_series_cache_ensure_dir();
    return $dir === null ? null
        : $dir . '/' . $key . '.json';
}
/* Latest-entry file for stale-while-revalidate: keyed
 * by source/path/buckets/disks/correlation only -- the
 * window is allowed to roll, which is the whole point. */
function iolens_series_latest_file($source, $path,
                                   $wantBuckets, $diskList) {
    if (!$path) return null;
    $key = hash('sha256', json_encode(
        ['series-latest-v1', $source, $path, $wantBuckets,
         $diskList, iolens_series_correlation_key()]));
    $dir = iolens_series_cache_ensure_dir();
    return $dir === null ? null
        : $dir . '/latest-' . $key . '.json';
}
function iolens_series_cache_read($file, $maxAge) {
    if ($file === null) return null;
    $size = @filesize($file);
    $mtime = @filemtime($file);
    if ($size === false || $size <= 0
        || $size > IOLENS_SERIES_CACHE_MAX_BYTES
        || $mtime === false || time() - $mtime > $maxAge) {
        return null;
    }
    $raw = @file_get_contents($file);
    $res = $raw === false ? null : json_decode($raw, true);
    if (!is_array($res) || empty($res['ok'])
        || !isset($res['series'])
        || !is_array($res['series'])
        || !empty($res['truncated_scan'])
        || !empty($res['disks_truncated'])
        || (empty($res['complete'])
            && empty($res['boundary_partial']))) {
        return null;
    }
    return $res;
}
function iolens_series_cache_serve($res, $retainedInfo,
                                   $stale, $retryAfter) {
    /* Retained totals move with appends; always serve the
     * current context, only the aggregation is cached. */
    unset($res['_cache_meta']);
    $res['retained'] = $retainedInfo;
    $res['cached'] = true;
    $res['stale'] = $stale;
    $res['deferred'] = false;
    if ($stale) {
        /* Exact for its own cached from/to (preserved in
         * the response), not complete for the requested
         * window: say so, never relabel. */
        $res['complete'] = false;
        $res['retry_after_sec'] = $retryAfter;
    }
    echo json_encode($res, JSON_INVALID_UTF8_SUBSTITUTE);
    return true;
}
function iolens_series_cache_hit($file, $retainedInfo) {
    $res = iolens_series_cache_read(
        $file, IOLENS_SERIES_CACHE_TTL);
    if ($res === null) return false;
    return iolens_series_cache_serve(
        $res, $retainedInfo, false, 0);
}
/* Serve the latest entry stale when it is the same
 * source/path/buckets/disks/correlation (the file key),
 * a bucket-roll-sized step from the requested window,
 * and at least one of its segments still exists (a
 * purge therefore never resurrects old rates). */
function iolens_series_stale_hit($latestFile, $segments,
                                 $from, $to, $bucketSec,
                                 $retainedInfo) {
    $res = iolens_series_cache_read(
        $latestFile, IOLENS_SERIES_STALE_TTL);
    if ($res === null || !$segments
        || !isset($res['from'], $res['to'])
        || !is_int($res['from']) || !is_int($res['to'])) {
        return false;
    }
    $meta = $res['_cache_meta'] ?? null;
    if (!is_array($meta)
        || !isset($meta['segments'])
        || !is_array($meta['segments'])
        || !$meta['segments']) {
        return false;
    }
    $span = max(1, $to - $from);
    $cachedSpan = max(1, $res['to'] - $res['from']);
    $shiftCap = max(2 * $bucketSec, (int) ($span * 0.05));
    if (abs($span - $cachedSpan)
            > max($bucketSec, (int) ($cachedSpan * 0.10))
        || abs($from - $res['from']) > $shiftCap
        || abs($to - $res['to']) > $shiftCap) {
        return false;
    }
    $current = [];
    foreach ($segments as $seg) $current[$seg['name']] = true;
    $survives = false;
    foreach ($meta['segments'] as $name) {
        if (is_string($name) && isset($current[$name])) {
            $survives = true;
            break;
        }
    }
    if (!$survives) return false;
    $res['requested_from'] = $from;
    $res['requested_to'] = $to;
    return iolens_series_cache_serve(
        $res, $retainedInfo, true,
        IOLENS_SERIES_RETRY_AFTER);
}
function iolens_series_deferred($from, $to, $disk, $diskList,
                                $bucketSec, $bucketCount,
                                $retainedInfo) {
    echo json_encode([
        'ok' => true,
        'from' => $from, 'to' => $to,
        'requested_from' => $from, 'requested_to' => $to,
        'disk' => $disk, 'disks' => $diskList,
        'bucket_sec' => $bucketSec, 'buckets' => $bucketCount,
        'complete' => false,
        'truncated_scan' => false,
        'disks_truncated' => false,
        'boundary_partial' => false,
        'scanned_records' => 0, 'scanned_bytes' => 0,
        'records_in_range' => 0, 'malformed_records' => 0,
        'scanned_through' => null,
        'series' => [],
        'retained' => $retainedInfo,
        'cached' => false, 'stale' => false,
        'deferred' => true,
        'retry_after_sec' => IOLENS_SERIES_DEFER_RETRY_AFTER,
    ], JSON_INVALID_UTF8_SUBSTITUTE);
    return true;
}
/* Minute-summary header validation. The summary file
 * name derives only from the shape-checked segment
 * name; the header must match the validated segment
 * (dir/segment/size/mtime) exactly or the summary is
 * ignored and the segment falls back to index/scan. */
function iolens_minute_summary_header($path, $seg) {
    if (!preg_match(
            '/^segment-[0-9]{8}T[0-9]{6}\.[0-9]{3}\.jsonl$/',
            $seg['name'])
        || ($seg['mtime'] ?? null) === null) {
        return null;
    }
    $file = iolens_minute_summary_dir() . '/'
        . $seg['name'] . '.json';
    if (is_link($file) || !is_file($file)) return null;
    $size = @filesize($file);
    if ($size === false || $size <= 0
        || $size > IOLENS_MINUTE_SUMMARY_MAX_BYTES) {
        return null;
    }
    $fh = @fopen($file, 'rb');
    if ($fh === false) return null;
    $line = fgets($fh, 65537);
    fclose($fh);
    if ($line === false || strlen($line) > 65536) return null;
    $head = json_decode(trim($line), true);
    if (!is_array($head)
        || ($head['version'] ?? null) !== 1
        || ($head['dir'] ?? null) !== $path
        || ($head['segment'] ?? null) !== $seg['name']
        || ($head['size'] ?? null) !== $seg['size']
        || ($head['mtime_unix'] ?? null) !== $seg['mtime']) {
        return null;
    }
    return $file;
}
/* True when every sealed segment overlapping the range
 * has a valid summary header, so computing is folding
 * minutes (cheap) rather than decoding segment indexes
 * or scanning JSONL (seconds). Header-only reads. */
function iolens_series_summary_covered($path, $segments,
                                       $from, $to) {
    $n = count($segments);
    $sealed = 0;
    for ($i = 0; $i < $n; $i++) {
        $seg = $segments[$i];
        if ($seg['mtime'] !== null && $seg['mtime'] < $from) {
            continue;
        }
        if ($seg['start'] !== null && $seg['start'] > $to) {
            break;
        }
        if ($seg['size'] <= 0 || $i >= $n - 1) continue;
        $sealed++;
        if (iolens_minute_summary_header($path, $seg)
                === null) {
            return false;
        }
    }
    return $sealed > 0;
}
/* Fold one sealed segment's minute summary into the
 * series state. Returns false (state untouched) on any
 * mismatch/malformation so the caller falls back to the
 * indexed evaluation / scan for this segment. Whole
 * minutes only: a minute partly outside [from,to] is
 * excluded and flags boundaryPartial when it held
 * samples, instead of rounding its rates into range. */
function iolens_minute_summary_eval($path, $seg, $ctx, &$st) {
    $file = iolens_minute_summary_header($path, $seg);
    if ($file === null) return false;
    $raw = @file_get_contents($file);
    if ($raw === false
        || strlen($raw) > IOLENS_MINUTE_SUMMARY_MAX_BYTES) {
        return false;
    }
    $nl = strpos($raw, "\n");
    if ($nl === false) return false;
    $minutes = json_decode(trim(substr($raw, $nl + 1)), true);
    if (!is_array($minutes)) return false;
    /* Line 2 is the minutes object itself; tolerate a
     * {"minutes":{...}} wrapper from the same format. */
    if (isset($minutes['minutes'])
        && is_array($minutes['minutes'])
        && count($minutes) === 1) {
        $minutes = $minutes['minutes'];
    }
    if (count($minutes)
            > IOLENS_MINUTE_SUMMARY_MAX_MINUTES) {
        return false;
    }
    /* Validate and fold into a scratch state first: a
     * malformed minute deep in the file must not leave
     * half-folded aggregates behind for the fallback. */
    $agg = $st['agg'];
    $bucketWindows = $st['bucketWindows'];
    $bucketSamples = $st['bucketSamples'];
    $recordsInRange = $st['recordsInRange'];
    $scannedRecords = $st['scannedRecords'];
    $scannedThrough = $st['scannedThrough'];
    $disksTruncated = $st['disksTruncated'];
    $boundaryPartial = $st['boundaryPartial'];
    $done = $st['done'];
    $validNames = []; // disk name shape cache (per segment)
    foreach ($minutes as $minuteKey => $minute) {
        /* json_decode already int-casts numeric keys. */
        $m = is_int($minuteKey) ? $minuteKey
            : filter_var($minuteKey, FILTER_VALIDATE_INT);
        if ($m === false || $m % 60 !== 0
            || !is_array($minute)
            || !isset($minute['window_sec'],
                      $minute['samples'], $minute['disks'])
            || !is_numeric($minute['window_sec'])
            || !is_int($minute['samples'])
            || $minute['samples'] < 0
            || !is_array($minute['disks'])) {
            return false;
        }
        $window = floatval($minute['window_sec']);
        if (!is_finite($window) || $window < 0
            || ($minute['samples'] > 0 && $window <= 0)
            || $window > 3600.0 * max(1, $minute['samples'])) {
            return false;
        }
        if ($m > $ctx['to']) {
            $done = true; // chronological: nothing later fits
            continue;
        }
        if ($m + 60 <= $ctx['from']) continue;
        if ($m < $ctx['from'] || $m + 59 > $ctx['to']) {
            if ($minute['samples'] > 0) {
                $boundaryPartial = true;
            }
            continue;
        }
        $scannedRecords += $minute['samples'];
        $recordsInRange += $minute['samples'];
        $through = min($ctx['to'], $m + 59);
        if ($scannedThrough === null
            || $through > $scannedThrough) {
            $scannedThrough = $through;
        }
        if ($minute['samples'] === 0) continue;
        $bucket = intdiv($m - $ctx['from'], $ctx['bucketSec']);
        if ($bucket < 0) $bucket = 0;
        if ($bucket >= $ctx['bucketCount']) {
            $bucket = $ctx['bucketCount'] - 1;
        }
        $bucketWindows[$bucket] =
            ($bucketWindows[$bucket] ?? 0.0) + $window;
        $bucketSamples[$bucket] =
            ($bucketSamples[$bucket] ?? 0)
            + $minute['samples'];
        foreach ($minute['disks'] as $name => $tuple) {
            if (!is_string($name)) return false;
            if (!isset($validNames[$name])) {
                if (!preg_match(
                        '/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/',
                        $name)
                    || strpos($name, '..') !== false) {
                    return false;
                }
                $validNames[$name] = true;
            }
            if ($ctx['disks'] !== null
                && !isset($ctx['disks'][$name])) {
                continue;
            }
            if (!is_array($tuple) || count($tuple) !== 6) {
                return false;
            }
            foreach ($tuple as $v) {
                if (!is_numeric($v) || !is_finite(floatval($v))
                    || floatval($v) < 0) {
                    return false;
                }
            }
            list($rW, $wW, $dWin, $rPeak, $wPeak, $n) =
                array_map('floatval', array_values($tuple));
            if ($rPeak > 10000000 || $wPeak > 10000000
                || $dWin > 3600.0 * max(1, $minute['samples'])
                || $n > $minute['samples'] * 64) {
                return false;
            }
            if (!isset($agg[$name])) {
                if (count($agg)
                        >= IOLENS_RETAINED_SERIES_MAX_DISKS) {
                    $disksTruncated = true;
                    continue;
                }
                $agg[$name] = [];
            }
            if (!isset($agg[$name][$bucket])) {
                $agg[$name][$bucket] =
                    [0.0, 0.0, 0.0, 0.0, 0.0, 0];
            }
            $a = &$agg[$name][$bucket];
            $a[0] += $rW;
            $a[1] += $wW;
            $a[2] += $dWin;
            if ($rPeak > $a[3]) $a[3] = $rPeak;
            if ($wPeak > $a[4]) $a[4] = $wPeak;
            $a[5] += (int) $n;
            unset($a);
        }
    }
    $st['agg'] = $agg;
    $st['bucketWindows'] = $bucketWindows;
    $st['bucketSamples'] = $bucketSamples;
    $st['recordsInRange'] = $recordsInRange;
    $st['scannedRecords'] = $scannedRecords;
    $st['scannedThrough'] = $scannedThrough;
    $st['disksTruncated'] = $disksTruncated;
    $st['boundaryPartial'] = $boundaryPartial;
    $st['done'] = $done;
    return true;
}
function iolens_retained_disk_series() {
    $deadline = microtime(true)
        + IOLENS_RETAINED_SERIES_SCAN_SECONDS;
    $range = iolens_retained_range_params(true);
    $from = $range['from'];
    $to = $range['to'];
    if ($to - $from > 31 * 86400) {
        iolens_retained_error(400, 'bad_range');
    }
    $disks = iolens_retained_disks_param();
    list($disk, $diskList) = iolens_retained_disks_echo($disks);
    $bucketsRaw = $_POST['buckets'] ?? '240';
    if (!is_string($bucketsRaw)
        || !in_array($bucketsRaw, ['60', '120', '240', '360'], true)) {
        iolens_retained_error(400, 'bad_buckets');
    }
    $wantBuckets = intval($bucketsRaw);
    /* deferrable=1 marks a first-page background fetch
     * (Snapshots, History auto-query graph): serve stale
     * or deferred instead of a synchronous multi-hour
     * aggregation. revalidate=1 is the JS delayed retry
     * that is allowed to compute and refresh the cache.
     * Manual queries send neither and compute as before. */
    foreach (['deferrable', 'revalidate'] as $flag) {
        $v = $_POST[$flag] ?? '0';
        if (!is_string($v) || !in_array($v, ['0', '1'], true)) {
            iolens_retained_error(400, 'bad_' . $flag);
        }
    }
    $deferrable = ($_POST['deferrable'] ?? '0') === '1';
    $revalidate = ($_POST['revalidate'] ?? '0') === '1';
    $span = max(1, $to - $from);
    $bucketSec = max(1, (int) ceil($span / $wantBuckets));
    // Inclusive end can add one final bucket (24h / 240 = 360s
    // buckets, the sample exactly at `to` lands in bucket 240).
    $bucketCount = intdiv($to - $from, $bucketSec) + 1;
    $source = iolens_retained_source_param();
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);
    $cacheFile = $available
        ? iolens_series_cache_file($source, $path, $segments,
              $from, $to, $wantBuckets, $diskList)
        : null;
    $latestFile = $available && $segments
        ? iolens_series_latest_file($source, $path,
              $wantBuckets, $diskList)
        : null;
    if ($cacheFile !== null
        && iolens_series_cache_hit($cacheFile,
            $retainedInfo)) {
        exit;
    }
    $expensive = $span >= IOLENS_SERIES_EXPENSIVE_SEC;
    if ($deferrable && !$revalidate && $expensive
        && $available && $segments) {
        /* First page, bucket roll or cold: stale wins
         * over any synchronous aggregation; with no
         * stale entry, only full minute-summary coverage
         * (cheap minute folding) may compute inline,
         * otherwise defer to the JS delayed retry. */
        if (iolens_series_stale_hit($latestFile, $segments,
                $from, $to, $bucketSec, $retainedInfo)) {
            exit;
        }
        if (!iolens_series_summary_covered($path, $segments,
                $from, $to)) {
            iolens_series_deferred($from, $to, $disk,
                $diskList, $bucketSec, $bucketCount,
                $retainedInfo);
            exit;
        }
    }
    /* Global compute lock for multi-hour ranges: at most
     * one PHP worker aggregates a long series at a time,
     * whatever the buckets/disks. A request that loses
     * the race serves stale/deferred (JS retries) rather
     * than joining a parallel fan burst; if the cache
     * dir is unavailable the lock is skipped and the
     * computation proceeds as it always has. */
    $computeLock = null;
    if ($expensive && $available && $segments) {
        $cacheDir = iolens_series_cache_ensure_dir();
        if ($cacheDir !== null) {
            $lockFh = @fopen(
                $cacheDir . '/compute.lock', 'c');
            if ($lockFh !== false) {
                if (flock($lockFh, LOCK_EX | LOCK_NB)) {
                    $computeLock = $lockFh;
                    /* Another worker may have just filled
                     * the exact entry while we raced. */
                    if ($cacheFile !== null
                        && iolens_series_cache_hit($cacheFile,
                            $retainedInfo)) {
                        fclose($computeLock);
                        exit;
                    }
                } else {
                    fclose($lockFh);
                    if (iolens_series_stale_hit($latestFile,
                            $segments, $from, $to,
                            $bucketSec, $retainedInfo)) {
                        exit;
                    }
                    iolens_series_deferred($from, $to, $disk,
                        $diskList, $bucketSec, $bucketCount,
                        $retainedInfo);
                    exit;
                }
            }
        }
    }
    $cacheLock = null;
    if ($cacheFile !== null) {
        /* Per-key stampede lock: simultaneous identical
         * requests wait for the one computing request,
         * then hit its cache entry. Bounded wait; on
         * timeout compute anyway (the global lock above
         * still serializes multi-hour work). */
        $lockFh = @fopen($cacheFile . '.lock', 'c');
        if ($lockFh !== false) {
            $waitUntil = microtime(true) + 10;
            while (!flock($lockFh, LOCK_EX | LOCK_NB)) {
                if (iolens_series_cache_hit($cacheFile,
                        $retainedInfo)) {
                    fclose($lockFh);
                    if ($computeLock !== null) {
                        fclose($computeLock);
                    }
                    exit;
                }
                if (microtime(true) >= $waitUntil) break;
                usleep(100000);
            }
            if (iolens_series_cache_hit($cacheFile,
                    $retainedInfo)) {
                fclose($lockFh);
                if ($computeLock !== null) {
                    fclose($computeLock);
                }
                exit;
            }
            $cacheLock = $lockFh;
            /* Waiting must not eat the scan deadline. */
            $deadline = microtime(true)
                + IOLENS_RETAINED_SERIES_SCAN_SECONDS;
        }
    }

    $agg = []; // disk -> bucket -> [rW, wW, win, rPeak, wPeak, n]
    $bucketWindows = []; // bucket -> total record window (sparse zero reconstruction)
    $bucketSamples = []; // bucket -> records in range
    $scannedRecords = 0;
    $scannedBytes = 0;
    $recordsInRange = 0;
    $malformed = 0;
    $truncated = false;
    $disksTruncated = false;
    $ioError = false;
    $boundaryPartial = false;
    $summarySegments = 0;
    $indexedSegmentsUsed = 0;
    $scannedSegmentsUsed = 0;
    $scannedThrough = null;
    $done = false;
    $capRecords = 0; // scanned segments only, as in paged
    $segCount = count($segments);
    if ($available) {
        for ($si = 0; $si < $segCount && !$done; $si++) {
            if (microtime(true) >= $deadline) {
                $truncated = true;
                break;
            }
            $seg = $segments[$si];
            if ($seg['mtime'] !== null && $seg['mtime'] < $from) {
                continue; // whole segment before the range
            }
            if ($seg['start'] !== null && $seg['start'] > $to) {
                break; // chronological: nothing later is in range
            }
            if ($seg['size'] <= 0) continue;
            /* Sealed segments prefer the daemon minute
             * summary (fold whole minutes; cheapest),
             * then a valid sidecar's native disks
             * columns; neither consumes the scan caps.
             * The last (active) segment and any summary/
             * sidecar mismatch scan the JSONL. */
            if ($si < $segCount - 1) {
                $sumState = [
                    'scannedRecords' => $scannedRecords,
                    'recordsInRange' => $recordsInRange,
                    'done' => $done,
                    'scannedThrough' => $scannedThrough,
                    'agg' => $agg,
                    'bucketWindows' => $bucketWindows,
                    'bucketSamples' => $bucketSamples,
                    'disksTruncated' => $disksTruncated,
                    'boundaryPartial' => $boundaryPartial,
                ];
                if (iolens_minute_summary_eval($path, $seg, [
                        'from' => $from, 'to' => $to,
                        'disks' => $disks,
                        'bucketSec' => $bucketSec,
                        'bucketCount' => $bucketCount,
                    ], $sumState)) {
                    $scannedRecords =
                        $sumState['scannedRecords'];
                    $recordsInRange =
                        $sumState['recordsInRange'];
                    $done = $sumState['done'];
                    $scannedThrough =
                        $sumState['scannedThrough'];
                    $agg = $sumState['agg'];
                    $bucketWindows =
                        $sumState['bucketWindows'];
                    $bucketSamples =
                        $sumState['bucketSamples'];
                    $disksTruncated =
                        $sumState['disksTruncated'];
                    $boundaryPartial =
                        $sumState['boundaryPartial'];
                    $summarySegments++;
                    continue;
                }
                $idx = iolens_idx_load($path, $seg, 'native',
                                       ['disks']);
                if ($idx !== null) {
                    $idxFh = @fopen(
                        $path . '/' . $seg['name'], 'rb');
                    if ($idxFh === false) {
                        $ioError = true;
                        continue;
                    }
                    fclose($idxFh);
                    $idxState = [
                        'scannedRecords' => $scannedRecords,
                        'recordsInRange' => $recordsInRange,
                        'done' => $done,
                        'scannedThrough' => $scannedThrough,
                        'agg' => $agg,
                        'bucketWindows' => $bucketWindows,
                        'bucketSamples' => $bucketSamples,
                        'disksTruncated' => $disksTruncated,
                    ];
                    $seriesHandled = iolens_idx_eval_series(
                        $idx, [
                            'from' => $from, 'to' => $to,
                            'disks' => $disks,
                            'bucketSec' => $bucketSec,
                            'bucketCount' => $bucketCount,
                        ], $idxState);
                    if ($seriesHandled) {
                        $scannedRecords =
                            $idxState['scannedRecords'];
                        $recordsInRange =
                            $idxState['recordsInRange'];
                        $done = $idxState['done'];
                        $scannedThrough =
                            $idxState['scannedThrough'];
                        $agg = $idxState['agg'];
                        $bucketWindows =
                            $idxState['bucketWindows'];
                        $bucketSamples =
                            $idxState['bucketSamples'];
                        $disksTruncated =
                            $idxState['disksTruncated'];
                        $indexedSegmentsUsed++;
                        continue;
                    }
                }
            }
            $scannedSegmentsUsed++;
            $fh = @fopen($path . '/' . $seg['name'], 'rb');
            if ($fh === false) {
                $ioError = true;
                continue;
            }
            while (!$done) {
                if ($capRecords
                        >= IOLENS_RETAINED_SERIES_SCAN_RECORDS
                    || $scannedBytes
                        >= IOLENS_RETAINED_SERIES_SCAN_BYTES
                    || microtime(true) >= $deadline) {
                    $truncated = true;
                    $done = true;
                    break;
                }
                $line = fgets($fh, IOLENS_RETAINED_LINE_BYTES + 2);
                if ($line === false) break; // segment EOF
                $scannedBytes += strlen($line);
                $hasNewline = substr($line, -1) === "\n";
                if (!$hasNewline
                    && strlen($line) > IOLENS_RETAINED_LINE_BYTES) {
                    while (!feof($fh)) {
                        $chunk = fgets($fh, 65537);
                        if ($chunk === false) break;
                        $scannedBytes += strlen($chunk);
                        if (substr($chunk, -1) === "\n") break;
                        if (microtime(true) >= $deadline) break;
                    }
                    $scannedRecords++; $capRecords++;
                    $malformed++;
                    continue;
                }
                if (trim($line) === '') {
                    $scannedRecords++; $capRecords++;
                    continue;
                }
                $scannedRecords++; $capRecords++;
                $recTime = false;
                if (preg_match(
                        '/^\{"v":[0-9]+,"time":"([^"]{1,64})"/',
                        substr($line, 0, 160), $m)) {
                    $recTime = strtotime($m[1]);
                }
                if ($recTime !== false && $recTime > $to) {
                    $done = true; // chronological range end
                    break;
                }
                if ($recTime !== false && $recTime < $from) {
                    continue;
                }
                $rec = json_decode($line, true);
                if (!is_array($rec)) {
                    if (!$hasNewline && $si === $segCount - 1
                        && ($seg['mtime'] === null
                            || time() - $seg['mtime'] < 120)) {
                        // Partial tail of the active segment: the
                        // flush has not completed it yet. Complete
                        // as of this scan, like retained_query.
                        $done = true;
                        break;
                    }
                    $malformed++;
                    continue;
                }
                if ($recTime === false) {
                    $recTime = isset($rec['time'])
                        && is_string($rec['time'])
                        ? strtotime($rec['time']) : false;
                }
                if ($recTime === false) {
                    $malformed++;
                    continue;
                }
                if ($recTime > $to) {
                    $done = true;
                    break;
                }
                if ($recTime < $from) continue;
                $recordsInRange++;
                $scannedThrough = $recTime;
                $window = isset($rec['window_sec'])
                    && is_numeric($rec['window_sec'])
                    ? floatval($rec['window_sec']) : 1.0;
                if (!is_finite($window) || $window <= 0) {
                    $window = 1.0;
                }
                if ($window > 3600) $window = 3600.0;
                $bucket = intdiv($recTime - $from, $bucketSec);
                if ($bucket < 0) $bucket = 0;
                if ($bucket >= $bucketCount) {
                    $bucket = $bucketCount - 1;
                }
                $bucketWindows[$bucket] =
                    ($bucketWindows[$bucket] ?? 0.0) + $window;
                $bucketSamples[$bucket] =
                    ($bucketSamples[$bucket] ?? 0) + 1;
                $diskRows = isset($rec['disks'])
                    && is_array($rec['disks'])
                    ? $rec['disks'] : [];
                foreach ($diskRows as $row) {
                    if (!is_array($row)) continue;
                    $name = $row['device'] ?? null;
                    if (!is_string($name)
                        || !preg_match(
                            '/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/',
                            $name)
                        || strpos($name, '..') !== false) {
                        continue;
                    }
                    if ($disks !== null && !isset($disks[$name])) continue;
                    $read = isset($row['read_mbs'])
                        && is_numeric($row['read_mbs'])
                        ? floatval($row['read_mbs']) : 0.0;
                    $write = isset($row['write_mbs'])
                        && is_numeric($row['write_mbs'])
                        ? floatval($row['write_mbs']) : 0.0;
                    if (!is_finite($read) || $read < 0
                        || $read > 10000000
                        || !is_finite($write) || $write < 0
                        || $write > 10000000) {
                        continue;
                    }
                    if (!isset($agg[$name])) {
                        if (count($agg)
                                >= IOLENS_RETAINED_SERIES_MAX_DISKS) {
                            $disksTruncated = true;
                            continue;
                        }
                        $agg[$name] = [];
                    }
                    if (!isset($agg[$name][$bucket])) {
                        $agg[$name][$bucket] =
                            [0.0, 0.0, 0.0, 0.0, 0.0, 0];
                    }
                    $a = &$agg[$name][$bucket];
                    $a[0] += $read * $window;
                    $a[1] += $write * $window;
                    $a[2] += $window;
                    if ($read > $a[3]) $a[3] = $read;
                    if ($write > $a[4]) $a[4] = $write;
                    $a[5]++;
                    unset($a);
                }
            }
            fclose($fh);
        }
    }

    $names = array_keys($agg);
    sort($names, SORT_NATURAL | SORT_STRING);
    $series = [];
    foreach ($names as $name) {
        $buckets = $agg[$name];
        ksort($buckets, SORT_NUMERIC);
        $points = [];
        $readTotal = 0.0;
        $writeTotal = 0.0;
        $samples = 0;
        $recordBuckets = array_keys($bucketWindows);
        sort($recordBuckets, SORT_NUMERIC);
        foreach ($recordBuckets as $bucket) {
            $a = $buckets[$bucket]
                ?? [0.0, 0.0, 0.0, 0.0, 0.0, 0];
            $win = $bucketWindows[$bucket] > 0
                ? $bucketWindows[$bucket] : 1.0;
            $points[] = [
                $from + $bucket * $bucketSec,
                round($a[0] / $win, 4),
                round($a[1] / $win, 4),
                round($a[3], 4),
                round($a[4], 4),
                $bucketSamples[$bucket] ?? $a[5],
            ];
            $readTotal += $a[0];
            $writeTotal += $a[1];
            $samples += $bucketSamples[$bucket] ?? $a[5];
        }
        $series[] = [
            'disk' => $name,
            'points' => $points,
            'read_total_mb' => round($readTotal, 3),
            'write_total_mb' => round($writeTotal, 3),
            'samples' => $samples,
        ];
    }
    $response = [
        'ok' => true,
        'source' => $source,
        'from' => $from, 'to' => $to,
        'disk' => $disk, 'disks' => $diskList,
        'bucket_sec' => $bucketSec, 'buckets' => $bucketCount,
        'requested_buckets' => $wantBuckets,
        /* boundary_partial: minute summaries excluded a
         * partly-in-range boundary minute; exact for the
         * whole minutes covered, labelled not complete. */
        'complete' => !$truncated && !$disksTruncated
            && !$ioError && !$boundaryPartial,
        'truncated_scan' => $truncated,
        'disks_truncated' => $disksTruncated,
        'boundary_partial' => $boundaryPartial,
        'summary_segments' => $summarySegments,
        'indexed_segments' => $indexedSegmentsUsed,
        'scanned_segments' => $scannedSegmentsUsed,
        'scanned_records' => $scannedRecords,
        'scanned_bytes' => $scannedBytes,
        'records_in_range' => $recordsInRange,
        'malformed_records' => $malformed,
        'scanned_through' => $scannedThrough,
        'series' => $series,
        'retained' => $retainedInfo,
        'cached' => false, 'stale' => false,
        'deferred' => false,
    ];
    /* Cache exact + latest when the aggregation covered
     * the range (complete, or boundary_partial only --
     * still deterministic for this exact window). */
    if ($cacheFile !== null && !$truncated
        && !$disksTruncated && !$ioError) {
        $stored = $response;
        $stored['_cache_meta'] = [
            'cached_at' => time(),
            'segments' => array_column($segments, 'name'),
        ];
        $encoded = json_encode($stored,
            JSON_INVALID_UTF8_SUBSTITUTE);
        if (is_string($encoded)
            && strlen($encoded)
                <= IOLENS_SERIES_CACHE_MAX_BYTES) {
            foreach ([$cacheFile, $latestFile] as $target) {
                if ($target === null) continue;
                $tmpFile = $target . '.tmp' . getmypid();
                if (@file_put_contents($tmpFile, $encoded)
                        !== false) {
                    @chmod($tmpFile, 0600);
                    @rename($tmpFile, $target);
                }
                @unlink($tmpFile);
            }
            /* Bound the cache: newest 12 exact entries,
             * newest 8 latest entries, stale per-key lock
             * files pruned after a day (never the global
             * compute lock or a lock this request holds:
             * unlinking a held lock file would let a new
             * opener lock a fresh inode in parallel). */
            $dir = dirname($cacheFile);
            $byAge = function ($a, $b) {
                return (@filemtime($b) ?: 0)
                    - (@filemtime($a) ?: 0);
            };
            $exact = array_filter(
                glob($dir . '/*.json') ?: [],
                function ($f) {
                    return preg_match(
                        '/\/[0-9a-f]{64}\.json$/', $f) === 1;
                });
            usort($exact, $byAge);
            foreach (array_slice($exact, 12) as $old) {
                @unlink($old);
            }
            $latest = glob($dir . '/latest-*.json') ?: [];
            usort($latest, $byAge);
            foreach (array_slice($latest, 8) as $old) {
                @unlink($old);
            }
            foreach (glob($dir . '/*.lock') ?: []
                    as $oldLock) {
                if (basename($oldLock) === 'compute.lock'
                    || $oldLock === $cacheFile . '.lock') {
                    continue;
                }
                $lm = @filemtime($oldLock);
                if ($lm !== false
                    && time() - $lm > 86400) {
                    @unlink($oldLock);
                }
            }
        }
    }
    if ($cacheLock !== null) fclose($cacheLock);
    if ($computeLock !== null) fclose($computeLock);
    echo json_encode($response, JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
}

/* Retained-history word-wheel suggestions.
 *
 * POST action=retained_suggest, dual CSRF as every POST
 * here, read-only. Params mirror retained_query (table,
 * source, from, to, disks/disk, filters, correlation_id)
 * plus prefix (the current term being typed, at most 64
 * bytes, optionally field:-scoped or -negated), limit
 * (1..20, default 10), and kind=search|correlation
 * (default search). Selected table only.
 *
 * Suggestions come from sealed segments' token
 * dictionaries (search) or record correlation dictionaries
 * (correlation), plus a bounded newest-first JSONL scan of
 * the active tail and then unindexed sealed segments, in
 * the same detail set retained_query would read, so
 * aggregate/privacy mode never suggests a filename and
 * [REDACTED] is never suggested. The scan is capped by
 * bytes/records/rows/time inside the 250 ms hard budget;
 * truncated token chunks, entry caps, and any segment not
 * indexed or fully scanned yield complete=false.
 * Ranking: token-prefix, then value-prefix, then
 * substring; then frequency, recency, shorter value,
 * field priority.
 *
 * Coverage within the budget comes from the packed token
 * chunk: the token dictionary is searched as one
 * newline-joined string (strpos for the first prefix
 * token / any substring token, both C scans), entry
 * postings are located by binary search over the packed
 * token column and scanned contiguously, and only capped
 * head entries of each token's builder-ranked posting
 * range are processed (caps adapt down as segment count
 * grows so the candidate pool stays bounded). Substring
 * fallback scans the token dictionary first and only
 * matching tokens' posting ranges, never all entries.
 * A count is included only when it is exact for the
 * requested range/filters/detail: complete index coverage
 * (no cap truncation), a segment count small enough to
 * reload, and an exact indexed-column count of rows
 * carrying the suggested identity value under every
 * predicate; otherwise counts are omitted, never
 * approximated, and the exact-count table reload is not
 * attempted at all when coverage is already incomplete
 * or the segment count is large. Suggestions whose
 * identity value occurs only outside the predicates are
 * dropped only when that exact count pass completes. */
const IOLENS_SUGGEST_BUDGET_SEC = 0.240; // + response margin
const IOLENS_SUGGEST_MAX_PREFIX = 64;
const IOLENS_SUGGEST_MAX_CANDIDATES = 10000;
/* Accepted entries per segment (adapted down by segment
 * count in iolens_retained_suggest) and per token. The
 * builder ranks each token's postings count/recency/
 * length first, so a capped head keeps the best entries;
 * hitting a cap marks the answer incomplete. */
const IOLENS_SUGGEST_SEGMENT_ENTRIES = 512;
const IOLENS_SUGGEST_TOKEN_ENTRIES = 256;
const IOLENS_SUGGEST_SUBSTRING_TOKENS = 128;
/* Exact counts reload records+table per segment; beyond
 * this many segments that reload cannot fit the budget,
 * so counts are omitted and complete=false. */
const IOLENS_SUGGEST_COUNT_MAX_SEGMENTS = 16;
function iolens_suggest_insert($field, $value, $negated) {
    $bare = preg_match('/\A[^\s()"]+\z/', $value) === 1
        && strpos($value, '*') === false
        && strpos($value, '?') === false
        && strpos($value, '\\') === false
        && !(strlen($value) >= 2 && $value[0] === '/'
             && substr($value, -1) === '/');
    $term = $bare ? $value
        : '"' . str_replace(
              ['\\', '"', '*', '?'],
              ['\\\\', '\\"', '\\*', '\\?'], $value) . '"';
    return ($negated ? '-' : '') . $field . ':' . $term;
}
function iolens_suggest_field_priority($field) {
    static $priority = ['file' => 0, 'share' => 1,
        'process' => 2, 'client' => 3, 'user' => 4,
        'source' => 5, 'disk' => 6, 'correlation' => 7,
        'type' => 8, 'access' => 9, 'dir' => 10];
    return $priority[$field] ?? 99;
}
/* Map one token entry to suggestion identities. Token
 * chunk fields are normalized column names (rel/path/
 * old/new, share, client, comm, sources, disks, ...);
 * suggestions speak search scopes, so rel/path/old/new
 * suggest as file (plus the derived share), comm as
 * process, disks/device/logical as disk, and an SMB
 * source label also suggests its client and user (and,
 * when the user explicitly scoped process:, the source
 * as a process identity). direction/detail have no search
 * scope and are not suggested. */
function iolens_suggest_expansions($rawField, $value, $scope) {
    switch ($rawField) {
    case 'rel':
    case 'path':
    case 'old':
    case 'new':
        $out = [['file', $value]];
        $slash = strpos($value, '/');
        if ($slash !== false && $slash > 0) {
            $out[] = ['share', substr($value, 0, $slash)];
        }
        return $out;
    case 'share':
    case 'client':
    case 'user':
    case 'type':
    case 'access':
    case 'dir':
        return [[$rawField, $value]];
    case 'comm':
    case 'process':
        return [['process', $value]];
    case 'disk':
    case 'device':
    case 'logical':
    case 'disks':
        return [['disk', $value]];
    case 'sources':
    case 'source':
        $out = [['source', $value]];
        list($client, $user) = iolens_search_smb_parse($value);
        if ($client !== null) $out[] = ['client', $client];
        if ($user !== null) $out[] = ['user', $user];
        if ($scope === 'process') {
            $out[] = ['process', $value];
        }
        return $out;
    }
    return [];
}
/* Whether a raw field can expand to the requested scope
 * at all, checked before the value is even looked up so
 * scope-filtered postings cost almost nothing. */
function iolens_suggest_field_can_expand($rawField, $scope,
                                         $forceAggregate) {
    static $map = [
        'rel' => ['file', 'share'],
        'path' => ['file', 'share'],
        'old' => ['file', 'share'],
        'new' => ['file', 'share'],
        'share' => ['share'], 'client' => ['client'],
        'user' => ['user'], 'type' => ['type'],
        'access' => ['access'], 'dir' => ['dir'],
        'comm' => ['process'], 'process' => ['process'],
        'disk' => ['disk'], 'device' => ['disk'],
        'logical' => ['disk'], 'disks' => ['disk'],
        'sources' => ['source', 'client', 'user', 'process'],
        'source' => ['source', 'client', 'user', 'process'],
    ];
    $fields = $map[$rawField] ?? null;
    if ($fields === null) return false;
    if ($scope !== null) {
        if (!in_array($scope, $fields, true)) return false;
        return !($forceAggregate && $scope === 'file');
    }
    if ($forceAggregate) {
        foreach ($fields as $field) {
            if ($field !== 'file') return true;
        }
        return false;
    }
    return true;
}
/* Fold one token entry into the candidate pool. Callers
 * guarantee the token/needle relation for the mode: in
 * prefix mode the token starts with the needle (or the
 * needle is empty), in substring mode the token contains
 * it. Returns true when at least one identity was added
 * or updated. */
function iolens_suggest_process_entry(&$state, $segName,
                                      $segRecency,
                                      $rawField, $rawValue,
                                      $token, $kind, $count,
                                      $needle, $scope,
                                      $forceAggregate, $mode) {
    if ($rawValue === '' || strlen($rawValue) > 400
        || strpos($rawValue, '[REDACTED]') !== false
        || preg_match('/[\x00-\x1F\x7F]/', $rawValue)) {
        return false;
    }
    $needleLen = strlen($needle);
    $tokenPrefix = $mode === 'prefix' && $needle !== '';
    if ($mode === 'substring' && $needle !== '') {
        $tokenPrefix = strncasecmp($token, $needle,
                                   $needleLen) === 0;
    }
    $accepted = false;
    $expansions = iolens_suggest_expansions($rawField,
                                            $rawValue,
                                            $scope);
    foreach ($expansions as $expansion) {
        list($field, $value) = $expansion;
        if ($scope !== null && $field !== $scope) continue;
        if ($forceAggregate && $field === 'file') continue;
        if ($value === '' || strlen($value) > 400) continue;
        /* A token only speaks for a derived identity when
         * it is part of that identity's value (the movies
         * token in a rel path does not make share media a
         * mov suggestion). Derived values are substrings
         * of the raw value, so the raw redaction/control
         * checks above already cover them. */
        $tokenInValue = stripos($value, $token) !== false;
        if ($needle === '') {
            $quality = 1;
        } elseif ($tokenInValue && $tokenPrefix) {
            $quality = $kind === 0 ? 0 : 1;
        } elseif (stripos($value, $needle) === 0) {
            $quality = 1;
        } elseif ($tokenInValue
                  || stripos($value, $needle) !== false) {
            /* Token contains the needle in both modes
             * (prefix implies substring). */
            $quality = 2;
        } else {
            continue;
        }
        if ($mode === 'prefix' && $quality > 1) continue;
        if ($mode === 'substring' && $quality !== 2) {
            continue;
        }
        $key = $field . "\0" . $value;
        if (!isset($state['agg'][$key])) {
            if (count($state['agg'])
                    >= IOLENS_SUGGEST_MAX_CANDIDATES) {
                $state['capped'] = true;
                return $accepted;
            }
            $state['agg'][$key] = [
                'value' => $value, 'field' => $field,
                'quality' => $quality, 'kindCode' => $kind,
                'matched_token' => $kind === 0 ? $token : null,
                'freq' => 0, 'recency' => 0,
                'segName' => null, 'segCount' => 0,
                'len' => strlen($value),
                'fieldPriority' =>
                    iolens_suggest_field_priority($field),
            ];
            if ($quality < 2) $state['prefixCandidates']++;
        }
        $agg = &$state['agg'][$key];
        $kindPriority = [2 => 0, 1 => 1, 0 => 2];
        if ($quality < $agg['quality']
            || ($quality === $agg['quality']
                && $kindPriority[$kind]
                    < $kindPriority[$agg['kindCode']])) {
            if ($agg['quality'] === 2 && $quality < 2) {
                $state['prefixCandidates']++;
            }
            $agg['quality'] = $quality;
            $agg['kindCode'] = $kind;
            $agg['matched_token'] = $kind === 0 ? $token : null;
        }
        /* Entry count is the raw value's segment occurrence
         * count, repeated per token posting: keep the
         * per-segment max so multi-token values are not
         * inflated. Segments are processed sequentially
         * (prefix then substring per segment), so only the
         * current segment's contribution needs tracking.
         * Derived identities rank by it too; the exact
         * count pass recounts from columns. */
        if ($agg['segName'] !== $segName) {
            $agg['segName'] = $segName;
            $agg['segCount'] = $count;
            $agg['freq'] += $count;
        } elseif ($count > $agg['segCount']) {
            $agg['freq'] += $count - $agg['segCount'];
            $agg['segCount'] = $count;
        }
        if ($segRecency > $agg['recency']) {
            $agg['recency'] = $segRecency;
        }
        unset($agg);
        $accepted = true;
    }
    return $accepted;
}
function iolens_suggest_packed_int_at($raw, $width, $o) {
    if ($width === 1) return ord($raw[$o]);
    if ($width === 2) {
        return ord($raw[$o]) | (ord($raw[$o + 1]) << 8);
    }
    return ord($raw[$o]) | (ord($raw[$o + 1]) << 8)
        | (ord($raw[$o + 2]) << 16)
        | (ord($raw[$o + 3]) << 24);
}
function iolens_suggest_packed_int($raw, $width, $i) {
    return iolens_suggest_packed_int_at($raw, $width,
                                        $i * $width);
}
/* First entry index whose tokenId is >= $tokenId, by
 * binary search over the packed token column. */
function iolens_suggest_token_lower_bound($raw, $width, $n,
                                          $tokenId) {
    $lo = 0;
    $hi = $n;
    if ($width === 2) {
        while ($lo < $hi) {
            $mid = ($lo + $hi) >> 1;
            $o = $mid << 1;
            if ((ord($raw[$o]) | (ord($raw[$o + 1]) << 8))
                    < $tokenId) {
                $lo = $mid + 1;
            } else {
                $hi = $mid;
            }
        }
        return $lo;
    }
    while ($lo < $hi) {
        $mid = ($lo + $hi) >> 1;
        if (iolens_suggest_packed_int($raw, $width, $mid)
                < $tokenId) {
            $lo = $mid + 1;
        } else {
            $hi = $mid;
        }
    }
    return $lo;
}
/* Decode the packed token column (binary search needs
 * random access over all of it). The other columns are
 * decoded in windows covering only the entry range
 * actually processed: decoding whole columns for a
 * capped head of postings would eat the budget on large
 * segments. Both are cached on the chunk so prefix and
 * substring phases share them. Return false on a
 * corrupt column. */
function iolens_suggest_columns(&$tok) {
    if (isset($tok['_raw']['token'])) return true;
    $decoded = base64_decode($tok['cols']['token'], true);
    if ($decoded === false
        || strlen($decoded)
            !== $tok['entries_n'] * $tok['widths']['token']) {
        return false;
    }
    $tok['_raw']['token'] = $decoded;
    return true;
}
/* Strict-decode every packed column up front so a corrupt
 * token chunk falls back to the bounded segment scan
 * instead of poisoning the answer as incomplete. */
function iolens_suggest_token_columns_valid($tok) {
    foreach (['token', 'field', 'value', 'kind', 'count',
              'last'] as $key) {
        if (!isset($tok['cols'][$key], $tok['widths'][$key])) {
            return false;
        }
        $rawBytes = $tok['entries_n'] * $tok['widths'][$key];
        $encoded = $tok['cols'][$key];
        if (!is_string($encoded)
            || strlen($encoded)
                !== intdiv($rawBytes + 2, 3) * 4
            || preg_match('/^[A-Za-z0-9+\/=]*$/', $encoded)
                !== 1) {
            return false;
        }
    }
    return true;
}
function iolens_suggest_column_window(&$tok, $start, $size) {
    if (isset($tok['_win_start'])
        && $start >= $tok['_win_start']
        && $start < $tok['_win_start'] + $tok['_win_count']) {
        return true;
    }
    $count = min($size, $tok['entries_n'] - $start);
    if ($count <= 0) return false;
    foreach (['field', 'value', 'kind', 'count'] as $key) {
        $width = $tok['widths'][$key];
        $byteStart = $start * $width;
        $byteEnd = ($start + $count) * $width;
        /* Base64 blocks are 3 raw bytes per 4 chars; decode
         * the block-aligned slice covering the window. */
        $b64Start = intdiv($byteStart, 3) * 4;
        $b64End = intdiv($byteEnd + 2, 3) * 4;
        $slice = substr($tok['cols'][$key], $b64Start,
                        $b64End - $b64Start);
        $decoded = base64_decode($slice, true);
        if ($decoded === false
            || strlen($decoded)
                < $byteEnd - intdiv($byteStart, 3) * 3) {
            return false;
        }
        $tok['_raw'][$key] = $decoded;
        $tok['_win_offset'][$key] =
            $byteStart - intdiv($byteStart, 3) * 3;
    }
    $tok['_win_start'] = $start;
    $tok['_win_count'] = $count;
    return true;
}
/* Process packed entry $i, whose token is $token. Bounds
 * are checked here; an out-of-range id/count marks the
 * state corrupt (answer incomplete) and is skipped. */
function iolens_suggest_process_packed_entry(
        &$state, $segName, $segRecency, &$tok, $i, $token,
        $needle, $scope, $forceAggregate, $mode,
        $windowSize) {
    if (!iolens_suggest_column_window($tok, $i,
                                      $windowSize)) {
        $state['corrupt'] = true;
        return false;
    }
    $raw = $tok['_raw'];
    $local = $i - $tok['_win_start'];
    $fieldId = ord($raw['field'][
        $local + $tok['_win_offset']['field']]);
    if ($fieldId >= count($tok['fields'])) {
        $state['corrupt'] = true;
        return false;
    }
    $rawField = $tok['fields'][$fieldId];
    if (!iolens_suggest_field_can_expand($rawField, $scope,
                                         $forceAggregate)) {
        return false;
    }
    $kind = ord($raw['kind'][
        $local + $tok['_win_offset']['kind']]);
    $valueId = iolens_suggest_packed_int_at(
        $raw['value'], $tok['widths']['value'],
        $local * $tok['widths']['value']
            + $tok['_win_offset']['value']);
    $count = iolens_suggest_packed_int_at(
        $raw['count'], $tok['widths']['count'],
        $local * $tok['widths']['count']
            + $tok['_win_offset']['count']);
    if ($kind > 2 || $valueId >= $tok['value_count']
        || $count > 10000000) {
        $state['corrupt'] = true;
        return false;
    }
    if (!isset($tok['_values'])) {
        $tok['_values'] = $tok['values_str'] === ''
            ? [] : explode("\n", $tok['values_str']);
    }
    return iolens_suggest_process_entry($state, $segName,
        $segRecency, $rawField, $tok['_values'][$valueId],
        $token, $kind, $count, $needle, $scope,
        $forceAggregate, $mode);
}
/* One dictionary line starting at $pos; $nextPos is the
 * following line's start (or the string length). */
function iolens_suggest_token_line($str, $pos, &$nextPos) {
    $nl = strpos($str, "\n", $pos);
    if ($nl === false) {
        $nextPos = strlen($str);
        return substr($str, $pos);
    }
    $nextPos = $nl + 1;
    return substr($str, $pos, $nl - $pos);
}
/* Prefix phase for one segment. Matching tokens are a
 * contiguous dictionary range (sorted builder contract)
 * and their postings a contiguous entry range, so this
 * is one strpos, one binary search, and a capped linear
 * scan. Returns false only when the deadline or the
 * candidate cap stops the whole suggest; entry-cap
 * truncation and corrupt entries are recorded in the
 * state and the next segment still runs. */
function iolens_suggest_prefix_segment(&$state, &$segData,
                                       $needle, $scope,
                                       $forceAggregate) {
    $tok = &$segData['token'];
    if ($tok['entries_n'] === 0 || $tok['token_count'] === 0) {
        return true;
    }
    $tokensStr = $tok['tokens_str'];
    $needleLen = strlen($needle);
    if ($needle === '') {
        $firstPos = 0;
        $firstId = 0;
    } else {
        $folded = strtolower($needle);
        if (strncmp($tokensStr, $folded, $needleLen) === 0) {
            $firstPos = 0;
        } else {
            $hit = strpos($tokensStr, "\n" . $folded);
            if ($hit === false) return true;
            $firstPos = $hit + 1;
        }
        $firstId = substr_count($tokensStr, "\n", 0,
                                $firstPos);
    }
    if (!iolens_suggest_columns($tok)) {
        $state['corrupt'] = true;
        return true;
    }
    $segName = $segData['seg']['name'];
    $segRecency = $segData['seg']['mtime']
        ?? ($segData['seg']['start'] ?? 0);
    $tokenRaw = $tok['_raw']['token'];
    $tokenWidth = $tok['widths']['token'];
    $n = $tok['entries_n'];
    $i = iolens_suggest_token_lower_bound($tokenRaw,
        $tokenWidth, $n, $firstId);
    $cursorId = $firstId;
    $cursorNext = 0;
    $cursorToken = iolens_suggest_token_line($tokensStr,
        $firstPos, $cursorNext);
    $processed = 0;
    $accepted = 0;
    $currentTokenId = -1;
    $tokenProcessed = 0;
    $tokenAccepted = 0;
    while ($i < $n) {
        $tokenId = iolens_suggest_packed_int($tokenRaw,
                                             $tokenWidth, $i);
        if ($tokenId < $cursorId) {
            $state['corrupt'] = true;
            return true;
        }
        $advanced = 0;
        while ($cursorId < $tokenId) {
            if ($cursorNext >= strlen($tokensStr)) {
                $state['corrupt'] = true;
                return true;
            }
            $cursorToken = iolens_suggest_token_line(
                $tokensStr, $cursorNext, $cursorNext);
            $cursorId++;
            if ($needle !== ''
                && strncasecmp($cursorToken, $needle,
                               $needleLen) !== 0) {
                /* Sorted dictionary: the matching token
                 * range has ended. */
                return microtime(true) < $state['deadline'];
            }
            if ((++$advanced & 1023) === 0
                && microtime(true) >= $state['deadline']) {
                return false;
            }
        }
        if ($tokenId !== $currentTokenId) {
            $currentTokenId = $tokenId;
            $tokenProcessed = 0;
            $tokenAccepted = 0;
        }
        if ($accepted >= $state['entryCap']
            || $processed >= $state['processedCap']) {
            $state['truncatedByCap'] = true;
            return true;
        }
        if ($tokenAccepted >= $state['tokenEntryCap']
            || $tokenProcessed
                >= $state['tokenProcessedCap']) {
            /* Head of this token's ranked postings is in;
             * jump to the next token instead of scanning
             * the rest of its range. */
            $state['truncatedByCap'] = true;
            $i = iolens_suggest_token_lower_bound($tokenRaw,
                $tokenWidth, $n, $tokenId + 1);
            $currentTokenId = -1;
            continue;
        }
        $processed++;
        $tokenProcessed++;
        if (iolens_suggest_process_packed_entry($state,
                $segName, $segRecency, $tok, $i, $cursorToken,
                $needle, $scope, $forceAggregate, 'prefix',
                $state['processedCap'])) {
            $accepted++;
            $tokenAccepted++;
        }
        if ($state['capped']) return false;
        if ($state['corrupt']) return true;
        if (($processed & 255) === 0
            && microtime(true) >= $state['deadline']) {
            return false;
        }
        $i++;
    }
    return microtime(true) < $state['deadline'];
}
/* Substring fallback for one segment: scan the token
 * dictionary string for the folded needle (one C scan
 * when absent), then process only matching tokens'
 * posting ranges, capped per segment/token and in
 * matching-token count. Same return contract as the
 * prefix phase. */
function iolens_suggest_substring_segment(&$state, &$segData,
                                          $needle, $scope,
                                          $forceAggregate) {
    $tok = &$segData['token'];
    if ($needle === '' || $tok['entries_n'] === 0
        || $tok['token_count'] === 0) {
        return true;
    }
    $tokensStr = $tok['tokens_str'];
    $folded = strtolower($needle);
    if (strpos($tokensStr, $folded) === false) return true;
    if (!iolens_suggest_columns($tok)) {
        $state['corrupt'] = true;
        return true;
    }
    $segName = $segData['seg']['name'];
    $segRecency = $segData['seg']['mtime']
        ?? ($segData['seg']['start'] ?? 0);
    $tokenRaw = $tok['_raw']['token'];
    $tokenWidth = $tok['widths']['token'];
    $n = $tok['entries_n'];
    $len = strlen($tokensStr);
    $pos = 0;
    $tokenId = 0;
    $matchingTokens = 0;
    $processed = 0;
    $accepted = 0;
    while ($pos < $len) {
        $hit = strpos($tokensStr, $folded, $pos);
        if ($hit === false) break;
        if ($matchingTokens
                >= IOLENS_SUGGEST_SUBSTRING_TOKENS) {
            $state['truncatedByCap'] = true;
            break;
        }
        /* $pos is a line start; newlines before the hit
         * are the tokens skipped to reach its token. */
        $tokenId += substr_count($tokensStr, "\n", $pos,
                                 $hit - $pos);
        $nl = strpos($tokensStr, "\n", $hit);
        $lineEnd = $nl === false ? $len : $nl;
        $lineStart = $hit === 0 ? 0
            : strrpos($tokensStr, "\n", $hit - $len);
        $lineStart = $lineStart === false ? 0 : $lineStart + 1;
        $token = substr($tokensStr, $lineStart,
                        $lineEnd - $lineStart);
        $matchingTokens++;
        $i = iolens_suggest_token_lower_bound($tokenRaw,
            $tokenWidth, $n, $tokenId);
        $tokenProcessed = 0;
        $tokenAccepted = 0;
        while ($i < $n) {
            $entryTokenId = iolens_suggest_packed_int(
                $tokenRaw, $tokenWidth, $i);
            if ($entryTokenId !== $tokenId) {
                if ($entryTokenId < $tokenId) {
                    $state['corrupt'] = true;
                    return true;
                }
                break;
            }
            if ($accepted >= $state['substringEntryCap']
                || $processed >= $state['processedCap']) {
                $state['truncatedByCap'] = true;
                return true;
            }
            if ($tokenAccepted
                    >= $state['substringTokenCap']
                || $tokenProcessed
                    >= $state['tokenProcessedCap']) {
                $state['truncatedByCap'] = true;
                break;
            }
            $processed++;
            $tokenProcessed++;
            if (iolens_suggest_process_packed_entry($state,
                    $segName, $segRecency, $tok, $i, $token,
                    $needle, $scope, $forceAggregate,
                    'substring', 1024)) {
                $accepted++;
                $tokenAccepted++;
            }
            if ($state['capped']) return false;
            if ($state['corrupt']) return true;
            if (($processed & 255) === 0
                && microtime(true) >= $state['deadline']) {
                return false;
            }
            $i++;
        }
        if ($nl === false) break;
        $pos = $nl + 1;
        $tokenId++;
    }
    return microtime(true) < $state['deadline'];
}
function iolens_suggest_compare($a, $b, $correlation) {
    if ($correlation && $a['recency'] !== $b['recency']) {
        return $b['recency'] <=> $a['recency'];
    }
    return iolens_suggest_rank($a, $b);
}
/* The top $poolCap candidates in rank order. Sorting
 * every candidate with a PHP comparator costs more than
 * a segment load once thousands accumulate; candidates
 * arrive newest-first, so a bounded top set with a
 * tracked worst element rarely rescans. */
function iolens_suggest_pool($agg, $poolCap, $correlation) {
    $top = [];
    $worst = -1;
    foreach ($agg as $item) {
        if (count($top) < $poolCap) {
            $top[] = $item;
            if ($worst < 0
                || iolens_suggest_compare(
                       $item, $top[$worst],
                       $correlation) > 0) {
                $worst = count($top) - 1;
            }
            continue;
        }
        if (iolens_suggest_compare($item, $top[$worst],
                                   $correlation) < 0) {
            $top[$worst] = $item;
            $worst = 0;
            for ($j = 1; $j < count($top); $j++) {
                if (iolens_suggest_compare(
                        $top[$j], $top[$worst],
                        $correlation) > 0) {
                    $worst = $j;
                }
            }
        }
    }
    usort($top, function ($a, $b) use ($correlation) {
        return iolens_suggest_compare($a, $b, $correlation);
    });
    return $top;
}
function iolens_suggest_rank($a, $b) {
    if ($a['quality'] !== $b['quality']) {
        return $a['quality'] <=> $b['quality'];
    }
    if ($a['freq'] !== $b['freq']) {
        return $b['freq'] <=> $a['freq'];
    }
    if ($a['recency'] !== $b['recency']) {
        return $b['recency'] <=> $a['recency'];
    }
    if ($a['len'] !== $b['len']) {
        return $a['len'] <=> $b['len'];
    }
    if ($a['fieldPriority'] !== $b['fieldPriority']) {
        return $a['fieldPriority'] <=> $b['fieldPriority'];
    }
    return strcasecmp($a['value'], $b['value']);
}
/* Exact predicate count of one identity row set in one
 * indexed segment. Columns the count needs must already be
 * prepared on $idx. Returns null when the deadline aborts
 * the count (the caller then omits every count). */
function iolens_suggest_count_rows($idx, $seg, $table,
                                   $rowSet, $range, $scanEnd,
                                   $disks, $correlation,
                                   $filters, $deadline) {
    $tbl = $idx['tables'][$table];
    $records = $idx['records'];
    $needRow = $table === 'metadata' || $disks !== null
        || $filters || $correlation !== null;
    $fullRow = $filters || $correlation !== null;
    $count = 0;
    $seen = 0;
    foreach (array_keys($rowSet) as $i) {
        if ((++$seen & 511) === 0
            && microtime(true) >= $deadline) {
            return null;
        }
        $ri = $tbl['rec'][$i];
        $recTime = $records['time_sec'][$ri];
        if ($table === 'metadata') {
            if ($range['from'] !== null
                && $recTime < $range['from']) {
                continue;
            }
            if ($scanEnd !== null && $recTime > $scanEnd) {
                continue;
            }
        } elseif (!iolens_retained_record_in_range($range,
                                                   $recTime)) {
            continue;
        }
        if (!$needRow) {
            $count++;
            continue;
        }
        $row = iolens_idx_row($tbl, $i,
            $fullRow ? null : array_keys($tbl['decoded']));
        if ($table === 'metadata'
            && !iolens_retained_metadata_row_in_range($row,
                    $range, $recTime,
                    $records['window'][$ri])) {
            continue;
        }
        if (!iolens_retained_disk_match($row, $disks)) {
            continue;
        }
        if ($fullRow) {
            $probe = iolens_retained_decorate_row($row,
                $table, iolens_idx_record_rec($idx, $ri),
                $seg['name'], $records['offset'][$ri]);
            if (!iolens_retained_correlation_match($probe,
                        $correlation)
                || !iolens_retained_filter_match($probe,
                        $filters)) {
                continue;
            }
        }
        $count++;
    }
    return $count;
}
/* Bounded JSONL scan for suggestions from segments with no
 * usable token index: the active tail first (the RAM ring is
 * often only that one segment, so skipping it made the
 * word-wheel empty while rows were on screen), then the
 * newest unindexed sealed segments while budget remains.
 * The scan is capped by bytes, records, rows, distinct
 * identities, and a sub-deadline inside the suggest budget;
 * newest records are read first, so a capped scan still
 * surfaces recent values. Anything not fully covered marks
 * the answer incomplete and exact counts are omitted.
 * Privacy mirrors the indexed path: rows come from
 * iolens_retained_rows in the same detail set the query
 * would read, [REDACTED] and control values are never
 * suggested, and nothing is cached to disk. */
const IOLENS_SUGGEST_SCAN_MAX_BYTES = 4194304;
const IOLENS_SUGGEST_SCAN_MAX_RECORDS = 8192;
const IOLENS_SUGGEST_SCAN_MAX_ROWS = 200000;
const IOLENS_SUGGEST_SCAN_BUDGET_SEC = 0.120;
function iolens_suggest_fold($s) {
    return function_exists('mb_strtolower')
        ? mb_strtolower($s, 'UTF-8') : strtolower($s);
}
function iolens_suggest_value_tokens($field, $value) {
    $wholeKind = ($field === 'file' || $field === 'dir')
        ? 1 : 2;
    $out = [[iolens_suggest_fold($value), $wholeKind]];
    $seen = [$out[0][0] . "\0" . $wholeKind => true];
    $add = function ($token, $kind) use (&$out, &$seen) {
        if ($token === '') return;
        $key = $token . "\0" . $kind;
        if (isset($seen[$key])) return;
        $seen[$key] = true;
        $out[] = [$token, $kind];
    };
    $slash = strrpos($value, '/');
    if ($slash !== false && $slash + 1 < strlen($value)) {
        $add(iolens_suggest_fold(substr($value, $slash + 1)), 0);
    }
    $spaced = preg_replace(
        '/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/',
        ' ', $value);
    $parts = preg_split('/[^\p{L}\p{N}]+/u',
        $spaced === null ? $value : $spaced);
    if (is_array($parts)) {
        foreach ($parts as $part) {
            if ($part !== '') {
                $add(iolens_suggest_fold($part), 0);
            }
        }
    }
    return $out;
}
/* [quality, kindCode, matchedToken] or null, mirroring the
 * indexed token ranking: token-prefix, then value/identity
 * prefix, then substring. */
function iolens_suggest_scan_quality($field, $value, $needle) {
    $wholeKind = ($field === 'file' || $field === 'dir')
        ? 1 : 2;
    if ($needle === '') return [1, $wholeKind, null];
    /* Every quality (token-prefix, value-prefix, substring)
     * implies the needle occurs in the value, so skip the
     * tokenization for the overwhelmingly common miss. */
    if (stripos($value, $needle) === false
        && strpos(iolens_suggest_fold($value),
                  iolens_suggest_fold($needle)) === false) {
        return null;
    }
    $foldedNeedle = iolens_suggest_fold($needle);
    $needleLen = strlen($foldedNeedle);
    $best = null;
    $kindPriority = [2 => 0, 1 => 1, 0 => 2];
    foreach (iolens_suggest_value_tokens($field, $value)
             as $tokenKind) {
        list($token, $kind) = $tokenKind;
        if (strncmp($token, $foldedNeedle, $needleLen) !== 0) {
            continue;
        }
        $quality = $kind === 0 ? 0 : 1;
        $candidate = [$quality, $kind,
                      $kind === 0 ? $token : null];
        if ($best === null
            || $quality < $best[0]
            || ($quality === $best[0]
                && $kindPriority[$kind]
                    < $kindPriority[$best[1]])) {
            $best = $candidate;
        }
    }
    if ($best !== null) return $best;
    if (stripos($value, $needle) !== false) {
        return [2, $wholeKind, null];
    }
    return null;
}
function iolens_suggest_scan_add(&$state, $segName, $field,
                                 $value, $quality, $kind,
                                 $matched, $recency, $count,
                                 $captureTime = null) {
    $key = $field . "\0" . $value;
    if (!isset($state['agg'][$key])) {
        if (count($state['agg'])
                >= IOLENS_SUGGEST_MAX_CANDIDATES) {
            $state['capped'] = true;
            return false;
        }
        $state['agg'][$key] = [
            'value' => $value, 'field' => $field,
            'quality' => $quality, 'kindCode' => $kind,
            'matched_token' => $matched,
            'freq' => 0, 'recency' => 0,
            'segName' => null, 'segCount' => 0,
            'len' => strlen($value),
            'fieldPriority' =>
                iolens_suggest_field_priority($field),
            'capture_time' => null,
        ];
        if ($quality < 2) $state['prefixCandidates']++;
    }
    $agg = &$state['agg'][$key];
    $kindPriority = [2 => 0, 1 => 1, 0 => 2];
    if ($quality < $agg['quality']
        || ($quality === $agg['quality']
            && $kindPriority[$kind]
                < $kindPriority[$agg['kindCode']])) {
        if ($agg['quality'] === 2 && $quality < 2) {
            $state['prefixCandidates']++;
        }
        $agg['quality'] = $quality;
        $agg['kindCode'] = $kind;
        $agg['matched_token'] = $matched;
    }
    $agg['freq'] += $count;
    if ($recency >= $agg['recency']) {
        $agg['recency'] = $recency;
        if ($captureTime !== null) {
            $agg['capture_time'] = $captureTime;
        }
    }
    unset($agg);
    return true;
}
/* Scan one segment's newest records within the shared scan
 * budget ($budget = ['bytes'=>remaining, 'deadline'=>float]).
 * Returns true only when every record that could fall in
 * range was examined, so exact counts may include it. */
function iolens_suggest_scan_segment(&$state, $path, $seg,
                                     $ctx, &$budget) {
    if ($budget['bytes'] <= 0
        || microtime(true) >= $budget['deadline']) {
        return false;
    }
    $full = $path . '/' . $seg['name'];
    if (is_link($full) || !is_file($full)) return false;
    $size = $seg['size'];
    $readBytes = min($size, $budget['bytes']);
    $start = $size - $readBytes;
    $fh = @fopen($full, 'rb');
    if ($fh === false) return false;
    if ($start > 0 && fseek($fh, $start) !== 0) {
        fclose($fh);
        return false;
    }
    $data = '';
    while (strlen($data) < $readBytes && !feof($fh)) {
        $chunk = fread($fh,
            min(262144, $readBytes - strlen($data)));
        if ($chunk === false || $chunk === '') break;
        $data .= $chunk;
    }
    fclose($fh);
    $budget['bytes'] -= strlen($data);
    $complete = strlen($data) === $readBytes;
    $truncatedHead = $start > 0;
    if ($truncatedHead) {
        $nl = strpos($data, "\n");
        if ($nl === false) return false;
        $start += $nl + 1;
        $data = substr($data, $nl + 1);
    }
    if ($data === '') return $complete && !$truncatedHead;
    $endsWithNewline = substr($data, -1) === "\n";
    $lines = explode("\n", $data);
    if ($endsWithNewline) {
        array_pop($lines);
    } else {
        /* Partial final line: the daemon may be mid-append.
         * Suggestions from complete records still count;
         * exactness does not. */
        array_pop($lines);
        $complete = false;
    }
    $offsets = [];
    $offset = $start;
    foreach ($lines as $line) {
        $offsets[] = $offset;
        $offset += strlen($line) + 1;
    }
    if (count($lines) > IOLENS_SUGGEST_SCAN_MAX_RECORDS) {
        $lines = array_slice($lines,
            -IOLENS_SUGGEST_SCAN_MAX_RECORDS);
        $offsets = array_slice($offsets,
            -IOLENS_SUGGEST_SCAN_MAX_RECORDS);
        $truncatedHead = true;
    }
    /* Roster may sit on the oldest scanned record while we
     * process newest-first: find the last roster in the
     * scanned window first. */
    foreach ($lines as $rosterLine) {
        if (strpos($rosterLine, '"disk_roster"') !== false) {
            $rosterRec = json_decode(trim($rosterLine), true);
            if (is_array($rosterRec)) {
                iolens_retained_update_roster($rosterRec);
            }
        }
    }
    $table = $ctx['table'];
    $fields = $ctx['scope'] !== null ? [$ctx['scope']]
        : ['file', 'share', 'process', 'client', 'user',
           'source', 'disk', 'type', 'access', 'dir'];
    $rowsSeen = 0;
    $qualityCache = [];
    $oldestScanned = null;
    $examined = 0;
    for ($li = count($lines) - 1; $li >= 0; $li--) {
        if (($examined & 15) === 15
            && microtime(true) >= $budget['deadline']) {
            $complete = false;
            break;
        }
        $examined++;
        $line = trim($lines[$li]);
        if ($line === '') {
            $complete = false;
            continue;
        }
        $rec = json_decode($line, true);
        if (!is_array($rec)) {
            $complete = false;
            continue;
        }
        $capture = iolens_parse_instant($rec['time'] ?? null);
        if ($capture === null) {
            $complete = false;
            continue;
        }
        $recTime = $capture['sec'];
        if ($oldestScanned === null
            || $recTime < $oldestScanned) {
            $oldestScanned = $recTime;
        }
        if ($table === 'metadata') {
            if ($ctx['range']['from'] !== null
                && $recTime < $ctx['range']['from']) {
                continue;
            }
            if ($ctx['scanEnd'] !== null
                && $recTime > $ctx['scanEnd']) {
                continue;
            }
        } elseif (!iolens_retained_record_in_range(
                      $ctx['range'], $recTime)) {
            continue;
        }
        $rows = iolens_retained_rows($rec, $table,
                                     $ctx['forceAggregate']);
        $window = iolens_retained_record_window($rec);
        $matchingRows = [];
        foreach ($rows as $row) {
            if (!is_array($row)) continue;
            if (++$rowsSeen > IOLENS_SUGGEST_SCAN_MAX_ROWS) {
                $complete = false;
                break 2;
            }
            if ($table === 'metadata'
                && !iolens_retained_metadata_row_in_range(
                    $row, $ctx['range'], $recTime, $window)) {
                continue;
            }
            if (!iolens_retained_disk_match($row,
                                            $ctx['disks'])) {
                continue;
            }
            if ($ctx['filters']
                || $ctx['correlation'] !== null
                || $ctx['scope'] === 'correlation') {
                $row = iolens_retained_decorate_row($row,
                    $table, $rec, $seg['name'], $offsets[$li]);
                if (!iolens_retained_correlation_match(
                        $row, $ctx['correlation'])
                    || !iolens_retained_filter_match(
                        $row, $ctx['filters'])) {
                    continue;
                }
            }
            $matchingRows[] = $row;
        }
        if ($ctx['kind'] === 'correlation') {
            $value = $rec['correlation_id'] ?? null;
            if (!iolens_valid_correlation_id($value)) {
                $value = iolens_legacy_correlation_id(
                    $seg['name'], $offsets[$li], $capture);
            }
            if (is_string($value) && $value !== ''
                && ($ctx['needle'] === ''
                    || strncasecmp($value, $ctx['needle'],
                                   strlen($ctx['needle']))
                        === 0)) {
                $count = count($matchingRows);
                iolens_suggest_scan_add($state, $seg['name'],
                    'correlation', $value, 0, 2, null,
                    $recTime, $count, $capture['utc']);
                $key = 'correlation' . "\0" . $value;
                if (isset($state['scanCounts'][$key])
                    || count($state['scanCounts'])
                        < IOLENS_SUGGEST_MAX_CANDIDATES) {
                    $state['scanCounts'][$key] =
                        ($state['scanCounts'][$key] ?? 0)
                        + $count;
                } else {
                    $state['scanExact'] = false;
                }
            }
            continue;
        }
        foreach ($matchingRows as $row) {
            $seenInRow = [];
            foreach ($fields as $field) {
                if ($ctx['forceAggregate']
                    && $field === 'file') {
                    continue;
                }
                foreach (iolens_search_field_values($row, $field)
                         as $value) {
                    if ($value === '' || strlen($value) > 400
                        || strpos($value, '[REDACTED]')
                            !== false
                        || preg_match('/[\x00-\x1F\x7F]/',
                                      $value)) {
                        continue;
                    }
                    $key = $field . "\0" . $value;
                    if (isset($seenInRow[$key])) continue;
                    if (!array_key_exists($key, $qualityCache)) {
                        $qualityCache[$key] =
                            iolens_suggest_scan_quality(
                                $field, $value, $ctx['needle']);
                    }
                    $quality = $qualityCache[$key];
                    if ($quality === null) continue;
                    $seenInRow[$key] = true;
                    iolens_suggest_scan_add($state,
                        $seg['name'], $field, $value,
                        $quality[0], $quality[1], $quality[2],
                        $recTime, 1);
                    if (isset($state['scanCounts'][$key])
                        || count($state['scanCounts'])
                            < IOLENS_SUGGEST_MAX_CANDIDATES) {
                        $state['scanCounts'][$key] =
                            ($state['scanCounts'][$key] ?? 0)
                            + 1;
                    } else {
                        $state['scanExact'] = false;
                    }
                }
            }
        }
        if ($state['capped']) {
            $complete = false;
            break;
        }
    }
    if ($examined < count($lines)) $complete = false;
    if ($truncatedHead) {
        /* Older records were not read. They cannot be in
         * range when the oldest examined record already
         * precedes the range start (metadata events precede
         * their draining record too). */
        if ($ctx['range']['from'] === null
            || $oldestScanned === null
            || $oldestScanned > $ctx['range']['from']) {
            $complete = false;
        }
    }
    if (!$complete) $state['scanExact'] = false;
    return $complete;
}
function iolens_retained_suggest() {
    $deadline = microtime(true)
        + IOLENS_SUGGEST_BUDGET_SEC;
    $table = $_POST['table'] ?? '';
    if (!is_string($table)
        || !in_array($table, IOLENS_RETAINED_TABLES, true)) {
        iolens_retained_error(400, 'bad_table');
    }
    $kind = $_POST['kind'] ?? 'search';
    if ($kind !== 'search' && $kind !== 'correlation') {
        iolens_retained_error(400, 'bad_kind');
    }
    $limitRaw = $_POST['limit'] ?? '10';
    if (!is_string($limitRaw)
        || !preg_match('/^[0-9]{1,2}$/', $limitRaw)
        || intval($limitRaw) < 1
        || intval($limitRaw) > 20) {
        iolens_retained_error(400, 'bad_limit');
    }
    $limit = intval($limitRaw);
    $range = iolens_retained_range_params(false);
    $disks = iolens_retained_disks_param();
    list($disk, $diskList) = iolens_retained_disks_echo($disks);
    $correlation = iolens_retained_correlation_param();
    $filters = iolens_retained_filters_param();
    $source = iolens_retained_source_param();
    $prefix = $_POST['prefix'] ?? '';
    if ($prefix === null) $prefix = '';
    if (!is_string($prefix)
        || strlen($prefix) > IOLENS_SUGGEST_MAX_PREFIX
        || preg_match('//u', $prefix) !== 1
        || preg_match('/[\x00-\x1F\x7F]/', $prefix)) {
        iolens_retained_error(400, 'bad_prefix', [
            'message' => 'Prefix must be at most '
                . IOLENS_SUGGEST_MAX_PREFIX
                . ' bytes with no control characters.']);
    }
    $negated = false;
    $needle = $prefix;
    $scope = null;
    /* The UI strips a typed field: scope (and leading -)
     * out of prefix and sends the scope as field; direct
     * callers may instead include field: in prefix. Both
     * forms scope the suggestions. */
    $fieldParam = $_POST['field'] ?? '';
    if ($fieldParam !== '' && $fieldParam !== null) {
        if (!is_string($fieldParam)
            || !in_array(strtolower($fieldParam),
                         IOLENS_SEARCH_FIELDS, true)) {
            iolens_retained_error(400, 'bad_prefix', [
                'message' => 'Unknown search field. Valid '
                    . 'fields: '
                    . implode(', ', IOLENS_SEARCH_FIELDS)
                    . '.']);
        }
        $scope = strtolower($fieldParam);
    }
    if ($kind === 'search') {
        if (strlen($needle) > 1 && $needle[0] === '-') {
            $negated = true;
            $needle = substr($needle, 1);
        }
        if (preg_match('/\A([A-Za-z_][A-Za-z0-9_]*):(.*)\z/s',
                       $needle, $m)) {
            $prefixScope = strtolower($m[1]);
            if ($scope !== null && $scope !== $prefixScope) {
                iolens_retained_error(400, 'bad_prefix', [
                    'message' => 'Conflicting search fields '
                        . 'in prefix and field.']);
            }
            $scope = $prefixScope;
            if (!in_array($scope, IOLENS_SEARCH_FIELDS,
                          true)) {
                iolens_retained_error(400, 'bad_prefix', [
                    'message' => 'Unknown search field "'
                        . $m[1] . '". Valid fields: '
                        . implode(', ',
                            IOLENS_SEARCH_FIELDS) . '.']);
            }
            $needle = $m[2];
        }
        if ($needle !== '' && $needle[0] === '"') {
            $needle = substr($needle, 1);
            $needle = str_replace(
                ['\\"', '\\\\', '\\*', '\\?'],
                ['"', '\\', '*', '?'], $needle);
        }
    } else {
        if (strpos($needle, 'correlation:') === 0) {
            $needle = substr($needle, 12);
        }
        if (!preg_match('/\A[A-Za-z0-9._:-]*\z/', $needle)) {
            iolens_retained_error(400, 'bad_prefix', [
                'message' => 'Correlation prefix may '
                    . 'contain letters, digits, dot, '
                    . 'underscore, colon, and hyphen.']);
        }
    }
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);
    $forceAggregate = iolens_retained_aggregate_only($source);
    $setName = $forceAggregate ? 'aggregate' : 'native';
    $scanEnd = iolens_retained_scan_end($table, $range);
    $complete = $available;
    $indexedSegments = 0;
    $scannedSegments = 0;
    $coveredSegments = 0;
    $skippedSegments = 0;
    $segmentData = [];
    $poolCap = min(60, max($limit * 3, $limit));
    $state = ['agg' => [], 'capped' => false,
              'corrupt' => false, 'truncatedByCap' => false,
              'prefixCandidates' => 0,
              'deadline' => $deadline,
              'entryCap' => IOLENS_SUGGEST_SEGMENT_ENTRIES,
              'tokenEntryCap' => IOLENS_SUGGEST_TOKEN_ENTRIES,
              'processedCap' => 2048,
              'tokenProcessedCap' => 1024,
              'substringEntryCap' => 128,
              'substringTokenCap' => 64,
              'scanCounts' => [], 'scanExact' => true];
    if ($available) {
        $relevant = [];
        $segCount = count($segments);
        for ($si = 0; $si < $segCount; $si++) {
            $seg = $segments[$si];
            if ($seg['size'] <= 0) continue;
            if ($range['from'] !== null
                && $seg['mtime'] !== null
                && $seg['mtime'] < $range['from']) {
                continue;
            }
            if ($scanEnd !== null && $seg['start'] !== null
                && $seg['start'] > $scanEnd) {
                break;
            }
            $relevant[] = $si;
        }
        /* Newest first: when the budget runs out, the
         * suggestions in hand are the recent ones. The
         * active tail is scanned first within a bounded
         * sub-budget: the RAM ring is often only that one
         * segment, and skipping it left the word-wheel
         * empty while matching rows were on screen. */
        $sealed = [];
        $active = null;
        foreach ($relevant as $si) {
            if ($si === $segCount - 1) {
                $active = $si;
            } else {
                $sealed[] = $si;
            }
        }
        $sealed = array_reverse($sealed);
        $sealedCount = count($sealed);
        $scanCtx = ['table' => $table, 'kind' => $kind,
            'needle' => $needle, 'scope' => $scope,
            'forceAggregate' => $forceAggregate,
            'range' => $range, 'scanEnd' => $scanEnd,
            'disks' => $disks, 'correlation' => $correlation,
            'filters' => $filters];
        $scanBudget = [
            'bytes' => IOLENS_SUGGEST_SCAN_MAX_BYTES,
            'deadline' => min(
                $deadline - ($sealedCount ? 0.060 : 0.020),
                microtime(true)
                    + IOLENS_SUGGEST_SCAN_BUDGET_SEC)];
        $unindexed = [];
        if ($active !== null) {
            $scanComplete = iolens_suggest_scan_segment(
                $state, $path, $segments[$active], $scanCtx,
                $scanBudget);
            $scannedSegments++;
            if ($scanComplete) {
                $coveredSegments++;
            } else {
                $skippedSegments++;
                $complete = false;
            }
        }
        /* Adapt the per-segment accepted-entry cap down as
         * segment count grows: the pool only ever shows
         * $poolCap candidates, and an unbounded candidate
         * set would eat the budget in aggregation/sorting
         * long before coverage improved. Processed caps
         * are looser so scope-filtered postings do not
         * starve a segment, but still bounded. */
        $entryCap = max(48, min(
            IOLENS_SUGGEST_SEGMENT_ENTRIES,
            intdiv(4096, max(1, $sealedCount))));
        $state['entryCap'] = $entryCap;
        $state['tokenEntryCap'] = min(
            IOLENS_SUGGEST_TOKEN_ENTRIES, $entryCap);
        $state['processedCap'] = min(2048,
            max(512, $entryCap * 4));
        $state['tokenProcessedCap'] = min(1024,
            max(256, $state['tokenEntryCap'] * 4));
        $state['substringEntryCap'] = max(32,
            min(64, $entryCap));
        $state['substringTokenCap'] = min(64,
            $state['substringEntryCap']);
        /* Correlation over many segments reads records
         * only (no table decode, frequency per record);
         * exact counts are then omitted below. */
        $lightCorrelation = $kind === 'correlation'
            && $sealedCount
                > IOLENS_SUGGEST_COUNT_MAX_SEGMENTS;
        $segCost = 0.0;
        foreach ($sealed as $pos => $si) {
            /* Hard budget: do not start a segment whose
             * expected cost (the previous segment's, with
             * the response margin absorbing a small
             * overrun) would finish past the deadline. */
            if (microtime(true) + $segCost * 0.85
                    >= $deadline) {
                $complete = false;
                $skippedSegments += count($sealed) - $pos;
                break;
            }
            $segStart = microtime(true);
            $seg = $segments[$si];
            if ($kind === 'search') {
                $idx = iolens_idx_load($path, $seg, $setName,
                                       null, [$table]);
            } elseif ($lightCorrelation) {
                $idx = iolens_idx_load($path, $seg, $setName,
                                       [], [], true);
            } else {
                $idx = iolens_idx_load($path, $seg, $setName,
                                       [$table], []);
            }
            $token = $idx === null ? null
                : ($idx['tokens'][$table] ?? null);
            if ($idx === null
                || ($kind === 'search' && ($token === null
                    || !iolens_suggest_token_columns_valid(
                        $token)))) {
                /* Defer: a bounded scan below may still
                 * cover the newest unindexed segments. */
                $unindexed[] = $si;
                $segCost = microtime(true) - $segStart;
                continue;
            }
            if ($kind === 'search' && $token['truncated']) {
                $complete = false;
            }
            $indexedSegments++;
            $coveredSegments++;
            /* Token chunks are not retained past their
             * segment (substring runs in-segment); the
             * count pass needs only the segment, plus the
             * already-loaded table for small correlation
             * ranges. */
            $segData = ['seg' => $seg,
                        'idx' => $kind === 'correlation'
                            && !$lightCorrelation ? $idx : null,
                        'token' => $token];
            $segmentData[] = ['seg' => $seg,
                              'idx' => $segData['idx']];
            if ($kind === 'search') {
                $ok = iolens_suggest_prefix_segment($state,
                    $segData, $needle, $scope,
                    $forceAggregate);
                /* Substring fallback only while prefix
                 * candidates do not already fill the pool:
                 * substring quality can never outrank a
                 * prefix match, so once the pool is full of
                 * prefix candidates older segments need no
                 * substring scan. Running it per segment
                 * avoids retaining every token chunk. */
                if ($ok && $needle !== ''
                    && $state['prefixCandidates'] < $poolCap
                    && microtime(true) < $deadline) {
                    $ok = iolens_suggest_substring_segment(
                        $state, $segData, $needle, $scope,
                        $forceAggregate);
                }
                if (!$ok) {
                    $complete = false;
                    $skippedSegments +=
                        count($sealed) - $pos - 1;
                    break;
                }
            } else {
                $records = $idx['records'];
                $rowsPerRecord = isset($idx['tables'][$table])
                    ? array_count_values(
                        $idx['tables'][$table]['rec'])
                    : null;
                $needleLen = strlen($needle);
                $stop = false;
                for ($ri = 0; $ri < $records['n']; $ri++) {
                    if (($ri & 1023) === 1023
                        && microtime(true) >= $deadline) {
                        $stop = true;
                        break;
                    }
                    $recTime = $records['time_sec'][$ri];
                    if ($range['from'] !== null
                        && $recTime < $range['from']) {
                        continue;
                    }
                    if ($scanEnd !== null
                        && $recTime > $scanEnd) {
                        continue;
                    }
                    $value = $records['correlation'][$ri];
                    if ($needle !== ''
                        && strncasecmp($value, $needle,
                                       $needleLen) !== 0) {
                        continue;
                    }
                    $key = 'correlation' . "\0" . $value;
                    if (!isset($state['agg'][$key])) {
                        if (count($state['agg'])
                                >= IOLENS_SUGGEST_MAX_CANDIDATES) {
                            $state['capped'] = true;
                            $stop = true;
                            break;
                        }
                        $state['agg'][$key] = [
                            'value' => $value,
                            'field' => 'correlation',
                            'quality' => 0, 'kindCode' => 2,
                            'matched_token' => null,
                            'freq' => 0, 'recency' => 0,
                            'segName' => null, 'segCount' => 0,
                            'len' => strlen($value),
                            'fieldPriority' =>
                                iolens_suggest_field_priority(
                                    'correlation'),
                            'capture_time' => null,
                        ];
                    }
                    $agg = &$state['agg'][$key];
                    $agg['freq'] += $rowsPerRecord === null
                        ? 1 : ($rowsPerRecord[$ri] ?? 0);
                    if ($recTime >= $agg['recency']) {
                        $agg['recency'] = $recTime;
                        $agg['capture_time'] =
                            iolens_format_instant_utc($recTime,
                                $records['time_nanos'][$ri]);
                    }
                    unset($agg);
                }
                if ($stop) {
                    $complete = false;
                    $skippedSegments +=
                        count($sealed) - $pos - 1;
                    break;
                }
            }
            $segCost = microtime(true) - $segStart;
        }
        /* Bounded scan of the newest unindexed sealed
         * segments while scan budget remains and the pool
         * is not already full of prefix candidates. A fully
         * scanned segment counts as covered for exact
         * counts; anything else stays skipped/incomplete. */
        foreach ($unindexed as $ui => $si) {
            if ($scanBudget['bytes'] <= 0
                || microtime(true) >= $scanBudget['deadline']
                || ($state['prefixCandidates'] >= $poolCap
                    && count($unindexed) > 2)) {
                $skippedSegments += count($unindexed) - $ui;
                $complete = false;
                break;
            }
            $scanComplete = iolens_suggest_scan_segment(
                $state, $path, $segments[$si], $scanCtx,
                $scanBudget);
            $scannedSegments++;
            if ($scanComplete) {
                $coveredSegments++;
            } else {
                $skippedSegments += count($unindexed) - $ui;
                $complete = false;
                break;
            }
        }
        if ($state['capped'] || $state['corrupt']
            || $state['truncatedByCap']
            || !$state['scanExact']) {
            $complete = false;
        }
    }
    $pool = iolens_suggest_pool($state['agg'], $poolCap,
                                $kind === 'correlation');
    /* Exact counts / eligibility from indexed columns.
     * Only attempted when coverage is already complete
     * and the segment count is small enough for the
     * records+table reload to fit the budget; when
     * coverage is incomplete the reload would only waste
     * budget on counts that must be omitted anyway, and
     * eligibility filtering runs only when this pass
     * actually completes. */
    $counts = [];
    $countsValid = false;
    if ($pool && $complete && $state['scanExact']
        && $coveredSegments
            <= IOLENS_SUGGEST_COUNT_MAX_SEGMENTS
        && microtime(true) < $deadline - 0.010) {
        $counts = [];
        foreach ($pool as $item) {
            $counts[] = $state['scanCounts']
                [$item['field'] . "\0" . $item['value']] ?? 0;
        }
        $countsValid = true;
        $countCost = 0.0;
        foreach ($segmentData as $segData) {
            if (microtime(true) + $countCost >= $deadline) {
                $countsValid = false;
                break;
            }
            $countStart = microtime(true);
            $idx = $segData['idx'];
            if ($idx === null
                || !isset($idx['tables'][$table])) {
                /* Aggregation loaded token chunks / light
                 * records only; exact counts reload
                 * records+table. */
                $idx = iolens_idx_load($path,
                    $segData['seg'], $setName, [$table], []);
                if ($idx === null) {
                    $countsValid = false;
                    break;
                }
            }
            $tbl = $idx['tables'][$table];
            if ($filters || $correlation !== null) {
                $prepare = $tbl['fields'];
            } else {
                $prepare = [];
                if ($table === 'metadata') {
                    $prepare = ['event_time_last',
                        'event_time', 'time',
                        'event_time_first'];
                }
                if ($disks !== null) {
                    $prepare[] = 'disks';
                    $prepare[] = 'device';
                }
            }
            if (!iolens_idx_prepare_columns($idx, $table,
                                            $prepare)) {
                $countsValid = false;
                break;
            }
            $segData['idx'] = $idx;
            $identityMaps = [];
            $columnRows = [];
            $recordRows = null;
            foreach ($pool as $pi => $item) {
                if (microtime(true) >= $deadline) {
                    $countsValid = false;
                    break;
                }
                $field = $item['field'];
                if (!array_key_exists($field, $identityMaps)) {
                    $identityMaps[$field] =
                        iolens_idx_identity_map($idx, $table,
                                                $field);
                }
                $map = $identityMaps[$field];
                if ($map === null) {
                    $countsValid = false;
                    break;
                }
                $rowSet = iolens_idx_identity_rows($idx,
                    $table, $map, $item['value'],
                    $columnRows, $recordRows);
                if ($rowSet === null) {
                    $countsValid = false;
                    break;
                }
                $n = iolens_suggest_count_rows($idx,
                    $segData['seg'], $table, $rowSet, $range,
                    $scanEnd, $disks, $correlation, $filters,
                    $deadline);
                if ($n === null) {
                    $countsValid = false;
                    break;
                }
                $counts[$pi] += $n;
            }
            $countCost = microtime(true) - $countStart;
            if (!$countsValid) break;
        }
        if ($countsValid) {
            $kept = [];
            $keptCounts = [];
            foreach ($pool as $pi => $item) {
                if ($counts[$pi] > 0) {
                    $kept[] = $item;
                    $keptCounts[] = $counts[$pi];
                }
            }
            $pool = $kept;
            $counts = $keptCounts;
        } else {
            $complete = false;
        }
    } elseif ($pool && $complete) {
        /* Coverage complete but the exact count pass was
         * skipped (segment count / budget): counts and
         * eligibility filtering are omitted, so the
         * answer is incomplete by definition. When
         * coverage was already incomplete, counts are
         * simply omitted with no reload attempted. */
        $complete = false;
    }
    $pool = array_slice($pool, 0, $limit);
    $kindNames = [0 => 'token', 1 => 'value',
                  2 => 'identity'];
    $suggestions = [];
    foreach ($pool as $pi => $item) {
        $suggestion = [
            'value' => $item['value'],
            'field' => $item['field'],
            'label' => IOLENS_SEARCH_FIELD_LABELS[
                $item['field']],
            'kind' => $kind === 'correlation'
                ? 'correlation'
                : $kindNames[$item['kindCode']],
            'insert' => $kind === 'correlation'
                ? $item['value']
                : iolens_suggest_insert($item['field'],
                      $item['value'], $negated),
        ];
        if ($item['matched_token'] !== null) {
            $suggestion['matched_token'] =
                $item['matched_token'];
        }
        if ($kind === 'correlation'
            && ($item['capture_time'] ?? null) !== null) {
            $suggestion['capture_time'] =
                $item['capture_time'];
        }
        if ($complete && $countsValid
            && isset($counts[$pi])) {
            $suggestion['count'] = $counts[$pi];
        }
        $suggestions[] = $suggestion;
    }
    echo json_encode([
        'ok' => true, 'table' => $table, 'source' => $source,
        'kind' => $kind, 'prefix' => $prefix,
        'limit' => $limit,
        'from' => $range['from'], 'to' => $range['to'],
        'disk' => $disk, 'disks' => $diskList,
        'correlation_id' => $correlation,
        'suggestions' => $suggestions,
        'complete' => $complete,
        'indexed_segments' => $indexedSegments,
        'scanned_segments' => $scannedSegments,
        'skipped_segments' => $skippedSegments,
        'retained' => $retainedInfo,
    ], JSON_INVALID_UTF8_SUBSTITUTE);
    exit;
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
    $cfg['display_time_zone'] =
        iolens_normalize_display_time_zone(
            $cfg['display_time_zone'] ?? 'UTC');
    $cfg['table_sorts'] =
        iolens_normalize_table_sorts($cfg['table_sorts'] ?? '');
    $cfg['page_sizes'] =
        iolens_normalize_page_sizes($cfg['page_sizes'] ?? '');
    $cfg['table_columns'] =
        iolens_normalize_table_columns(
            $cfg['table_columns'] ?? '');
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
             'aggregate_extended_history', 'retained_download',
             'retained_query', 'retained_disk_series',
             'retained_suggest', 'migrate_sparse',
             'migrate_sparse_report',
             'get_file'], true)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_action']);
        exit;
    }
    if ($_POST['action'] === 'retained_download') {
        // Read-only tar stream; update lock does not gate it.
        iolens_retained_download();
    }
    if ($_POST['action'] === 'retained_query') {
        // Read-only like get_file: the update lock does not gate it.
        // page/sort/count params select the bounded full-range
        // sort+count+page query; cursor params keep the original
        // chronological cursor walk (export-by-range).
        if (isset($_POST['page']) || isset($_POST['sort'])
            || isset($_POST['count'])) {
            iolens_retained_query_paged();
        }
        iolens_retained_query();
    }
    if ($_POST['action'] === 'retained_disk_series') {
        // Read-only aggregate for the explorer graph; same gate.
        iolens_retained_disk_series();
    }
    if ($_POST['action'] === 'retained_suggest') {
        // Read-only word-wheel; same gate, never scans JSONL.
        iolens_retained_suggest();
    }
    if ($_POST['action'] === 'migrate_sparse_report') {
        // Read-only: daemon-written migration report (fixed path).
        $reportPath = '/var/local/emhttp/plugins/io.lens/'
            . 'migrate-sparse-report.json';
        $raw = @file_get_contents($reportPath);
        $report = $raw === false ? null
            : json_decode(substr($raw, 0, 1048576), true);
        echo json_encode(['ok' => true,
            'report' => is_array($report) ? $report : null]);
        exit;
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
            $total = 0; $count = 0; $indexTotal = 0; $indexed = 0;
            foreach (glob($path . '/segment-*.jsonl') ?: [] as $seg) {
                $size = @filesize($seg); if ($size === false) continue;
                $total += $size; $count++;
                $idx = $seg . '.idx';
                $idxSize = !is_link($idx) && is_file($idx)
                    ? @filesize($idx) : false;
                if ($idxSize !== false) {
                    $indexTotal += $idxSize; $indexed++;
                }
                if ($count <= 200) $lines[] = basename($seg) . "\t" . $size . " bytes"
                    . ($idxSize === false ? '' : "\tindex " . $idxSize . " bytes")
                    . "\t" . date('c', @filemtime($seg) ?: time());
            }
            $lines[] = ""; $lines[] = "$count segments, $total bytes total"
                . ($indexed ? ", $indexTotal index bytes in $indexed sidecars" : '');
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
    if ($_POST['action'] === 'migrate_sparse') {
        /* Gated sparse compaction: mode is whitelisted, apply
         * needs the exact confirm string, and the request is
         * written atomically to the daemon's fixed RAM path.
         * The daemon dry-runs/verifies/applies off-tick and
         * writes migrate-sparse-report.json. */
        $mode = $_POST['mode'] ?? '';
        if ($mode !== 'dry-run' && $mode !== 'apply') {
            http_response_code(400);
            echo json_encode(['ok' => false,
                              'error' => 'bad_mode']);
            exit;
        }
        if ($mode === 'apply'
            && ($_POST['confirm'] ?? '') !== 'migrate-sparse') {
            http_response_code(400);
            echo json_encode(['ok' => false,
                              'error' => 'confirm_required']);
            exit;
        }
        if (iolens_daemon_pid($pidFile, $daemonBin) === null) {
            http_response_code(409);
            echo json_encode(['ok' => false,
                              'error' => 'daemon_not_running']);
            exit;
        }
        $dir = '/var/local/emhttp/plugins/io.lens';
        $tmp = $dir . '/migrate-sparse.request.tmp';
        $req = $mode === 'apply'
            ? ['mode' => 'apply', 'confirm' => 'migrate-sparse']
            : ['mode' => 'dry-run'];
        if (@file_put_contents($tmp, json_encode($req)) === false
            || !@rename($tmp,
                $dir . '/migrate-sparse.request')) {
            @unlink($tmp);
            http_response_code(500);
            echo json_encode(['ok' => false,
                              'error' => 'request_failed']);
            exit;
        }
        echo json_encode(['ok' => true, 'mode' => $mode,
            'detail' => 'sparse migration ' . $mode
                . ' requested']);
        exit;
    }
    if ($_POST['action'] === 'purge_data'
        || $_POST['action'] === 'purge_extended_history'
        || $_POST['action'] === 'aggregate_extended_history') {
        $pid = iolens_daemon_pid($pidFile, $daemonBin);
        if ($pid === null) {
            http_response_code(409);
            echo json_encode(['ok' => false,
                              'error' => 'daemon_not_running']);
            exit;
        }
        // SIGUSR1/SIGUSR2/SIGWINCH are 10/12/28 on x86_64
        // Linux (Unraid's only arch); prefer named constants
        // when posix is loaded.
        $extendedOnly =
            $_POST['action'] === 'purge_extended_history';
        $aggregate =
            $_POST['action'] === 'aggregate_extended_history';
        $sig = $aggregate
            ? (defined('SIGWINCH') ? SIGWINCH : 28)
            : ($extendedOnly
                ? (defined('SIGUSR2') ? SIGUSR2 : 12)
                : (defined('SIGUSR1') ? SIGUSR1 : 10));
        $sent = function_exists('posix_kill')
            ? @posix_kill($pid, $sig)
            : false;
        if (!$sent && !function_exists('posix_kill')) {
            // Fixed command, verified numeric pid only.
            $out = []; $rc = 1;
            exec('/bin/kill -' . ($aggregate ? 'WINCH'
                 : ($extendedOnly ? 'USR2' : 'USR1'))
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
                          'detail' => $aggregate
                              ? 'extended history aggregate signalled'
                              : ($extendedOnly
                                  ? 'extended history purge signalled'
                                  : 'purge signalled')]);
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
if (isset($_POST['display_time_zone'])) {
    $tz = $_POST['display_time_zone'];
    if (!is_string($tz)
        || iolens_normalize_display_time_zone($tz) !== $tz) {
        http_response_code(400);
        echo json_encode(['ok' => false,
                          'error' => 'bad_display_time_zone']);
        exit;
    }
    $cfg['display_time_zone'] = $tz;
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
if (isset($_POST['table_columns'])) {
    $columns = iolens_validate_table_columns(
        $_POST['table_columns']);
    if ($columns === null) {
        http_response_code(400);
        echo json_encode(['ok' => false,
                          'error' => 'bad_table_columns']);
        exit;
    }
    $cfg['table_columns'] = $columns;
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
foreach (['retained_enabled','capture_filenames','retained_filenames'] as $k) {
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
$cfg['display_time_zone'] =
    iolens_normalize_display_time_zone(
        $cfg['display_time_zone'] ?? 'UTC');
$cfg['top'] = (string) max(1, min(100, intval($cfg['top'] ?? 15)));
$cfg['table_sorts'] =
    iolens_normalize_table_sorts($cfg['table_sorts'] ?? '');
$cfg['page_sizes'] =
    iolens_normalize_page_sizes($cfg['page_sizes'] ?? '');
$cfg['table_columns'] =
    iolens_normalize_table_columns($cfg['table_columns'] ?? '');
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
          'display_time_zone',
          'viewer_wrap', 'viewer_autorefresh', 'viewer_open',
          'viewer_file',
          'color_preset', 'color_read', 'color_write',
          'custom_presets_b64', 'table_sorts', 'page_sizes',
          'table_columns', 'graph_type',
          'graph_span',
          'section_states', 'retained_enabled', 'retained_depth_hours',
          'retained_min_pct', 'retained_max_pct', 'retained_pressure_pct',
          'capture_filenames', 'retained_filenames', 'retained_pool'] as $k) {
    $out .= $k . '="' . $cfg[$k] . "\"\n";
}
$tmp = $cfgFile . '.tmp';
if (@file_put_contents($tmp, $out) === false || !@rename($tmp, $cfgFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'cfg_write_failed']);
    exit;
}
echo json_encode(['ok' => true, 'cfg' => $cfg]);
