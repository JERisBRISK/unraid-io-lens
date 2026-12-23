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
 * POST action=start_daemon|restart_daemon (same CSRF checks)
 * starts/restarts our own daemon via its fixed rc script path
 * (start from the daemon-down banner; restart so a changed
 * collection interval takes effect). No user input reaches the
 * command; these are the only execs in this endpoint and are
 * intended, CSRF-gated functionality (see docs/AUDIT.md). */
header('Content-Type: application/json');
header('Cache-Control: no-store, no-cache, must-revalidate');

$pluginDir = '/usr/local/emhttp/plugins/io.lens';
$cfgDir = '/boot/config/plugins/io.lens';
$cfgFile = $cfgDir . '/io.lens.cfg';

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
function iolens_normalize_colors($cfg) {
    $preset = $cfg['color_preset'] ?? 'classic';
    if (!isset(IOLENS_PRESETS[$preset])) $preset = 'classic';
    [$defRead, $defWrite] = IOLENS_PRESETS[$preset];
    $cfg['color_preset'] = $preset;
    $cfg['color_read'] = iolens_valid_hex($cfg['color_read'] ?? null)
        ?? $defRead ?? IOLENS_PRESETS['classic'][0];
    $cfg['color_write'] = iolens_valid_hex($cfg['color_write'] ?? null)
        ?? $defWrite ?? IOLENS_PRESETS['classic'][1];
    return $cfg;
}
// Daemon collection interval: only these steps are accepted, so a
// hand-edited or hostile value can never reach the daemon flag.
const IOLENS_INTERVALS = [1, 2, 5, 10];
function iolens_normalize_interval($v) {
    $n = intval($v);
    $best = 2;
    foreach (IOLENS_INTERVALS as $step) {
        if (abs($step - $n) < abs($best - $n)) $best = $step;
    }
    return (string) $best;
}
function iolens_read_cfg($pluginDir, $cfgFile) {
    $cfg = @parse_ini_file($pluginDir . '/default.cfg') ?: [];
    $user = @parse_ini_file($cfgFile);
    if (is_array($user)) $cfg = array_merge($cfg, $user);
    // Existing installs predate main_summary: default yes.
    $cfg['main_summary'] =
        (($cfg['main_summary'] ?? 'yes') === 'no') ? 'no' : 'yes';
    $cfg['interval'] = iolens_normalize_interval($cfg['interval'] ?? 2);
    return iolens_normalize_colors($cfg);
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    echo json_encode(iolens_read_cfg($pluginDir, $cfgFile));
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
    // Whitelist: action -> fixed rc argument. No user input reaches
    // the command beyond this lookup.
    $actions = ['start_daemon' => 'start',
                'restart_daemon' => 'restart'];
    if (!is_string($_POST['action'])
        || !isset($actions[$_POST['action']])) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_action']);
        exit;
    }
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
if (isset($_POST['top'])) {
    $n = intval($_POST['top']);
    $cfg['top'] = (string) max(1, min(100, $n));
}
if (isset($_POST['color_preset'])) {
    if (!is_string($_POST['color_preset'])
        || !isset(IOLENS_PRESETS[$_POST['color_preset']])) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'error' => 'bad_color_preset']);
        exit;
    }
    $cfg['color_preset'] = $_POST['color_preset'];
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
$cfg['interval'] = iolens_normalize_interval($cfg['interval'] ?? 2);
$cfg['top'] = (string) max(1, min(100, intval($cfg['top'] ?? 15)));
$cfg = iolens_normalize_colors($cfg);
$out = "# I/O Lens configuration. Written by config.php on change.\n";
foreach (['enabled', 'interval', 'top', 'main_links', 'main_summary',
          'color_preset', 'color_read', 'color_write'] as $k) {
    $out .= $k . '="' . $cfg[$k] . "\"\n";
}
$tmp = $cfgFile . '.tmp';
if (@file_put_contents($tmp, $out) === false || !@rename($tmp, $cfgFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'cfg_write_failed']);
    exit;
}
echo json_encode(['ok' => true, 'cfg' => $cfg]);
