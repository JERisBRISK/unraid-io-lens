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
 * bounded time buckets for the explorer graph. Both read-only,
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
 *   q      optional case-insensitive substring over the row JSON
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
function iolens_retained_decorate_row($row, $table, $rec,
                                      $segment, $offset) {
    if (!is_array($row)) return $row;
    $rawRowTime = $row['time'] ?? null;
    $capture = iolens_parse_instant($rec['time'] ?? null);
    $window = iolens_retained_record_window($rec);
    $windowEnd = iolens_parse_instant($rec['window_end'] ?? null);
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
    $row['correlation_id'] = $correlation;
    $row['correlation_legacy'] = $legacy;
    $row['sequence'] = isset($rec['sequence'])
        && is_numeric($rec['sequence'])
        ? intval($rec['sequence']) : null;
    $boot = iolens_normalize_instant_utc($rec['boot_epoch'] ?? null);
    $row['boot_epoch'] = $boot;
    $row['capture_time'] = $capture === null ? null : $capture['utc'];
    $row['capture_time_utc'] = $row['capture_time'];
    $row['window_start_utc'] = $windowStart === null
        ? null : $windowStart['utc'];
    $row['window_end_utc'] = $windowEnd === null
        ? null : $windowEnd['utc'];
    $row['window_sec'] = $window;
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
 * the normalized/decorated row, with identity semantics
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
        $out[] = ['field' => $f['field'], 'op' => $op,
                  'values' => array_values(array_unique($values))];
    }
    return $out;
}
function iolens_retained_filter_match($row, $filters) {
    $result = null;
    foreach ($filters as $f) {
        $field = $f['field'];
        $anyValue = false;
        foreach ($f['values'] as $value) {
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

/* Rows for one table from one record. Mixed aggregate/full
 * datasets (privacy switch in either direction) return both
 * kinds, each labelled aggregate=true/false, so columns union
 * cleanly and aggregate rows are never mistaken for full rows.
 * With $forceAggregate (capture off or retained filenames
 * off) full rows are
 * collapsed to the same aggregates the daemon writes. */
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
    $out = [];
    foreach ($list('disks') as $row) {
        if (!is_array($row)) continue;
        /* Disk rates carry no filename detail, so they are
         * never aggregate rows even in aggregate records. */
        $row['aggregate'] = false;
        $out[] = $row;
    }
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
            ? intval($ret['bytes']) : $segmentBytes,
        'segment_bytes' => $segmentBytes,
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
                    'bytes' => $seg['size']];
        }, $segments),
        'note' => 'Raw extended-history JSONL segments. ' .
            'Filename records can contain filenames, share ' .
            'names, usernames, and client IPs.',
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
        $correlation, $q, $segment, $offset, $forceAggregate,
        &$counts, $filters = []) {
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
            if ($correlation !== null || $q !== '' || $filters) {
                $probe = iolens_retained_decorate_row(
                    $row, $table, $rec, $segment, $offset);
                if (!iolens_retained_correlation_match(
                        $probe, $correlation)
                    || !iolens_retained_filter_match(
                        $probe, $filters)) {
                    continue;
                }
                if ($q !== '') {
                    $hay = json_encode($probe,
                        JSON_INVALID_UTF8_SUBSTITUTE);
                    if ($hay === false
                        || stripos($hay, $q) === false) {
                        continue;
                    }
                }
            }
            $counts[$table]++;
        }
    }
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
    $q = $_POST['q'] ?? '';
    if ($q === null) $q = '';
    if (!is_string($q) || strlen($q) > 200
        || preg_match('//u', $q) !== 1
        || preg_match('/[\x00-\x1F\x7F]/', $q)) {
        iolens_retained_error(400, 'bad_q');
    }
    $source = iolens_retained_source_param();
    /* A single selected disk fingerprints as the bare name, so
     * cursors issued before multi-disk support stay valid. */
    $fingerprint = substr(hash('sha256', json_encode(
        [$table, $range['from'], $range['to'],
         $diskList === null || count($diskList) === 1
             ? $disk : $diskList, $q, $correlation, $source,
         $filters])), 0, 16);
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
    $q = $_POST['q'] ?? '';
    if ($q === null) $q = '';
    if (!is_string($q) || strlen($q) > 200
        || preg_match('//u', $q) !== 1
        || preg_match('/[\x00-\x1F\x7F]/', $q)) {
        iolens_retained_error(400, 'bad_q');
    }
    $source = iolens_retained_source_param();
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);
    $forceAggregate = iolens_retained_aggregate_only($source);
    $tableCounts = array_fill_keys(IOLENS_RETAINED_TABLES, 0);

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
    /* Always scan the metadata lookahead so dropdown counts
       match selecting Metadata; non-metadata rows are range-
       checked below, so the lookahead never inflates them. */
    $scanEnd = iolens_retained_scan_end('metadata', $range);
    $segCount = count($segments);
    if ($available) {
        for ($si = 0; $si < $segCount && !$done; $si++) {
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
            $fh = @fopen($path . '/' . $seg['name'], 'rb');
            if ($fh === false) {
                $ioError = true;
                continue;
            }
            while (!$done) {
                if ($scannedRecords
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
                    $scannedRecords++;
                    $malformed++;
                    continue;
                }
                if (trim($line) === '') {
                    $scannedRecords++;
                    continue;
                }
                $scannedRecords++;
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
                iolens_retained_count_other_tables(
                    $rec, $table, $range, $recTime, $window,
                    $disks, $correlation, $q, $seg['name'],
                    $lineStart, $forceAggregate, $tableCounts,
                    $filters);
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
                    $probe = iolens_retained_decorate_row(
                        $row, $table, $rec, $seg['name'],
                        $lineStart);
                    if (!iolens_retained_correlation_match(
                            $probe, $correlation)
                        || !iolens_retained_filter_match(
                            $probe, $filters)) {
                        continue;
                    }
                    if ($q !== '') {
                        $hay = json_encode($probe,
                            JSON_INVALID_UTF8_SUBSTITUTE);
                        if ($hay === false
                            || stripos($hay, $q) === false) {
                            continue;
                        }
                    }
                    $matchIdx = $total;
                    $total++;
                    if (!empty($row['aggregate'])) {
                        $detailAggregate++;
                    } else {
                        $detailFull++;
                    }
                    $seq++;
                    if ($chronAsc) {
                        if ($matchIdx >= $offset
                            && $matchIdx < $offset + $limit) {
                            $locators[] = [null, $seq, $si,
                                $lineStart, $ri, $recTime, $window];
                        }
                    } elseif ($chronDesc) {
                        if (!$sortTruncated) {
                            $locators[] = [null, $seq, $si,
                                $lineStart, $ri, $recTime, $window];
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
                            $locators[] = [
                                iolens_retained_sort_value(
                                    $probe, $sort, $recTime, $window),
                                $seq, $si, $lineStart, $ri,
                                $recTime, $window];
                        }
                    }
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
            usort($locators, function ($a, $b) use ($dir) {
                $d = iolens_retained_sort_cmp($a, $b);
                if ($a[0] === null || $b[0] === null) return $d;
                if ($d === 0) return $a[1] <=> $b[1];
                return $dir === 'desc' ? -$d : $d;
            });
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
         * cover the scanned prefix (lower bounds). */
        'table_counts' => array_merge($tableCounts,
            [$table => $total]),
        'table_counts_complete' => !$truncated && !$ioError,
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
 * optional 60|120|240|360 (default 240).
 * Response: {ok, from, to, disk, disks, bucket_sec, buckets,
 *   complete,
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
    $span = max(1, $to - $from);
    $bucketSec = max(1, (int) ceil($span / $wantBuckets));
    // Inclusive end can add one final bucket (24h / 240 = 360s
    // buckets, the sample exactly at `to` lands in bucket 240).
    $bucketCount = intdiv($to - $from, $bucketSec) + 1;
    $source = iolens_retained_source_param();
    list($available, $path, $segments, $retainedInfo) =
        iolens_retained_context($source);

    $agg = []; // disk -> bucket -> [rW, wW, win, rPeak, wPeak, n]
    $scannedRecords = 0;
    $scannedBytes = 0;
    $recordsInRange = 0;
    $malformed = 0;
    $truncated = false;
    $disksTruncated = false;
    $ioError = false;
    $scannedThrough = null;
    $done = false;
    $segCount = count($segments);
    if ($available) {
        for ($si = 0; $si < $segCount && !$done; $si++) {
            $seg = $segments[$si];
            if ($seg['mtime'] !== null && $seg['mtime'] < $from) {
                continue; // whole segment before the range
            }
            if ($seg['start'] !== null && $seg['start'] > $to) {
                break; // chronological: nothing later is in range
            }
            if ($seg['size'] <= 0) continue;
            $fh = @fopen($path . '/' . $seg['name'], 'rb');
            if ($fh === false) {
                $ioError = true;
                continue;
            }
            while (!$done) {
                if ($scannedRecords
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
                    $scannedRecords++;
                    $malformed++;
                    continue;
                }
                if (trim($line) === '') {
                    $scannedRecords++;
                    continue;
                }
                $scannedRecords++;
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
        foreach ($buckets as $bucket => $a) {
            $win = $a[2] > 0 ? $a[2] : 1.0;
            $points[] = [
                $from + $bucket * $bucketSec,
                round($a[0] / $win, 4),
                round($a[1] / $win, 4),
                round($a[3], 4),
                round($a[4], 4),
                $a[5],
            ];
            $readTotal += $a[0];
            $writeTotal += $a[1];
            $samples += $a[5];
        }
        $series[] = [
            'disk' => $name,
            'points' => $points,
            'read_total_mb' => round($readTotal, 3),
            'write_total_mb' => round($writeTotal, 3),
            'samples' => $samples,
        ];
    }
    echo json_encode([
        'ok' => true,
        'from' => $from, 'to' => $to,
        'disk' => $disk, 'disks' => $diskList,
        'bucket_sec' => $bucketSec, 'buckets' => $bucketCount,
        'complete' => !$truncated && !$disksTruncated && !$ioError,
        'truncated_scan' => $truncated,
        'disks_truncated' => $disksTruncated,
        'scanned_records' => $scannedRecords,
        'scanned_bytes' => $scannedBytes,
        'records_in_range' => $recordsInRange,
        'malformed_records' => $malformed,
        'scanned_through' => $scannedThrough,
        'series' => $series,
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
