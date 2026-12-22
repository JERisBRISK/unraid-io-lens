<?php
/* I/O Lens config endpoint.
 * GET  -> merged config as JSON (defaults from default.cfg).
 * POST -> update whitelisted keys; CSRF token required, validated
 *         against /var/local/emhttp/var.ini. Fails closed.
 * Config persists on flash: /boot/config/plugins/io.lens/io.lens.cfg
 * (written only on change, per DESIGN.md safety rules). */
header('Content-Type: application/json');
header('Cache-Control: no-store, no-cache, must-revalidate');

$pluginDir = '/usr/local/emhttp/plugins/io.lens';
$cfgDir = '/boot/config/plugins/io.lens';
$cfgFile = $cfgDir . '/io.lens.cfg';

function iolens_read_cfg($pluginDir, $cfgFile) {
    $cfg = @parse_ini_file($pluginDir . '/default.cfg') ?: [];
    $user = @parse_ini_file($cfgFile);
    if (is_array($user)) $cfg = array_merge($cfg, $user);
    return $cfg;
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
$given = $_POST['csrf_token'] ?? '';
if (!is_string($given)) $given = '';
if ($expected === '' || !hash_equals($expected, $given)) {
    http_response_code(403);
    echo json_encode(['ok' => false, 'error' => 'bad_csrf_token']);
    exit;
}
$cfg = iolens_read_cfg($pluginDir, $cfgFile);
if (isset($_POST['main_links'])) {
    $cfg['main_links'] = $_POST['main_links'] === 'yes' ? 'yes' : 'no';
}
if (isset($_POST['enabled'])) {
    $cfg['enabled'] = $_POST['enabled'] === 'yes' ? 'yes' : 'no';
}
if (isset($_POST['interval'])) {
    $n = intval($_POST['interval']);
    $cfg['interval'] = (string) max(1, min(10, $n));
}
if (isset($_POST['top'])) {
    $n = intval($_POST['top']);
    $cfg['top'] = (string) max(1, min(100, $n));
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
$cfg['interval'] = (string) max(1, min(10, intval($cfg['interval'] ?? 2)));
$cfg['top'] = (string) max(1, min(100, intval($cfg['top'] ?? 15)));
$out = "# I/O Lens configuration. Written by config.php on change.\n";
foreach (['enabled', 'interval', 'top', 'main_links'] as $k) {
    $out .= $k . '="' . $cfg[$k] . "\"\n";
}
$tmp = $cfgFile . '.tmp';
if (@file_put_contents($tmp, $out) === false || !@rename($tmp, $cfgFile)) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'cfg_write_failed']);
    exit;
}
echo json_encode(['ok' => true, 'cfg' => $cfg]);
