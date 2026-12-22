<?php
/* I/O Lens state endpoint: serves the daemon's snapshot JSON.
 * Read-only. Served through emhttp auth like every plugin page.
 * Returns a clean JSON error (never HTML) when the daemon has not
 * written a snapshot yet, so the pages can show a waiting state. */
header('Content-Type: application/json');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('Pragma: no-cache');

$stateFile = '/var/local/emhttp/plugins/io.lens/state.json';
if (!is_readable($stateFile)) {
    http_response_code(503);
    echo json_encode([
        'error' => 'daemon_not_running',
        'detail' => 'no snapshot yet',
    ]);
    exit;
}
$data = @file_get_contents($stateFile);
if ($data === false || json_decode($data) === null) {
    http_response_code(503);
    echo json_encode([
        'error' => 'snapshot_unavailable',
        'detail' => 'snapshot unreadable or partial',
    ]);
    exit;
}
echo $data;
