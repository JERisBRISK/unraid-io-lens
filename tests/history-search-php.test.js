/* History search grammar + retained_suggest PHP tests.
 *
 * Behavioural coverage with a real PHP binary when one is
 * available (PHP_BIN, php on PATH, or the dev-VM static
 * build at /tmp/iolens-php/php): the config.php retained
 * sections run in a harness with the directory/privacy
 * context stubbed to a synthetic corpus, sidecars are
 * built in the harness in the v2 chunk format with
 * packed token chunk v2 (token chunk v1 on request),
 * and paged queries must agree index-vs-scan exactly for
 * grammar queries across tables. Parser/evaluator units,
 * cursor export, suggest ranking/privacy/count exactness,
 * corrupt-token fallback, and bad_q shapes are pinned.
 * Without PHP, source assertions still run and the
 * behavioural half is reported skipped.
 *
 * Run: node tests/history-search-php.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const zlib = require('zlib');

const root = path.join(__dirname, '..');
const configPath = path.join(root,
  'source/usr/local/emhttp/plugins/io.lens/config.php');
const code = fs.readFileSync(configPath, 'utf8');

/* Source contract, with or without a PHP binary. */
for (const needle of [
  'function iolens_search_parse',
  'function iolens_search_match',
  'function iolens_retained_suggest',
  "'retained_suggest'",
  'IOLENS_SEARCH_GRAMMAR_VERSION',
  "'search-grammar-' . IOLENS_SEARCH_GRAMMAR_VERSION",
  'Regex search is not supported yet; use * and ?',
  'iolens_idx_token_shape',
  'iolens_idx_chunk_directory_valid',
  'iolens_suggest_prefix_segment',
  'iolens_suggest_substring_segment',
  'tokens_str',
  'IOLENS_SUGGEST_BUDGET_SEC = 0.240',
  'IOLENS_SUGGEST_COUNT_MAX_SEGMENTS = 16'
]) {
  assert.ok(code.includes(needle), 'missing: ' + needle);
}
assert.doesNotMatch(code, /preg_(match|replace|split)\(\s*\$/,
  'no preg_* on a user-supplied pattern');
console.log('ok search/suggest source contract');

function findPhp() {
  const candidates = [process.env.PHP_BIN, 'php',
    '/tmp/iolens-php/php'].filter(Boolean);
  for (const candidate of candidates) {
    const r = spawnSync(candidate, ['-v'],
      { encoding: 'utf8' });
    if (r.status === 0 && /PHP \d/.test(r.stdout || '')) {
      return candidate;
    }
  }
  return null;
}
const php = findPhp();
if (!php) {
  console.log('skip behavioural PHP tests: no PHP binary ' +
    '(set PHP_BIN)');
  console.log('history-search-php tests passed (source only)');
  process.exit(0);
}
const lint = spawnSync(php, ['-l', configPath],
  { encoding: 'utf8' });
assert.strictEqual(lint.status, 0,
  'php -l config.php: ' + lint.stdout + lint.stderr);
console.log('ok php -l config.php');

/* Harness: config.php up to the request dispatch, with the
 * retained directory/privacy context stubbed to the test
 * corpus, plus corpus/sidecar builders and mode dispatch. */
function removeFunction(src, name) {
  const i = src.indexOf('function ' + name + '(');
  assert.ok(i >= 0, 'function present: ' + name);
  let j = src.indexOf('{', i);
  let depth = 0;
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') {
      depth--;
      if (depth === 0) return src.slice(0, i) + src.slice(k + 1);
    }
  }
  throw new Error('unbalanced function ' + name);
}
let harness = code.slice(0,
  code.indexOf("if ($_SERVER['REQUEST_METHOD'] === 'GET')"));
harness = removeFunction(harness,
  'iolens_retained_aggregate_only');
harness = removeFunction(harness, 'iolens_retained_context');
harness += String.raw`
function iolens_retained_aggregate_only($source = 'extended') {
    return !empty($GLOBALS['diff_force_aggregate']);
}
function iolens_retained_context($source = 'extended') {
    $path = $GLOBALS['diff_dir'];
    $segments = [];
    $segmentBytes = 0; $indexBytes = 0; $indexed = 0;
    $names = scandir($path); sort($names, SORT_STRING);
    foreach ($names as $name) {
        if (!preg_match('/^segment-([0-9]{8}T[0-9]{6})\.[0-9]{3}\.jsonl$/', $name, $m)) continue;
        $full = $path . '/' . $name;
        $size = filesize($full); $mtime = filemtime($full);
        $start = DateTimeImmutable::createFromFormat('!Ymd\THis', $m[1], new DateTimeZone('UTC'));
        $idxSize = 0;
        if (is_file($full . '.idx')) { $idxSize = filesize($full . '.idx'); $indexBytes += $idxSize; $indexed++; }
        $segments[] = ['name' => $name, 'size' => $size,
                       'mtime' => $mtime,
                       'start' => $start->getTimestamp(),
                       'index_bytes' => $idxSize];
        $segmentBytes += $size;
    }
    $info = ['source' => $source, 'available' => true,
             'path' => $path, 'pool' => 'cache',
             'segments' => count($segments),
             'bytes' => $segmentBytes + $indexBytes,
             'segment_bytes' => $segmentBytes,
             'index_bytes' => $indexBytes,
             'indexed_segments' => $indexed,
             'oldest' => null, 'newest' => null,
             'span_sec' => null];
    return [true, $path, $segments, $info];
}

/* ---- synthetic corpus + sidecar builder (test only) ---- */
function harness_missing() {
    static $m = null;
    if ($m === null) $m = new stdClass();
    return $m;
}
function harness_pack_ids($ids, $width) {
    $raw = '';
    $code = $width === 1 ? 'C' : ($width === 2 ? 'v' : 'V');
    foreach ($ids as $id) $raw .= pack($code, $id);
    return base64_encode($raw);
}
function harness_narrow($ids) {
    $max = $ids ? max($ids) : 0;
    $width = $max < 256 ? 1 : ($max < 65536 ? 2 : 4);
    return harness_pack_ids($ids, $width);
}
function harness_dict_col($values) {
    $dict = [];
    foreach ($values as $v) {
        if (is_string($v)) $dict[$v] = true;
    }
    $dict = array_map('strval', array_keys($dict));
    sort($dict, SORT_STRING);
    $width = count($dict) <= 254 ? 1
        : (count($dict) <= 65534 ? 2 : 4);
    $sentinel = (1 << (8 * $width)) - 1;
    $pos = array_flip($dict);
    $ids = [];
    foreach ($values as $v) {
        $ids[] = is_string($v) ? $pos[$v] : $sentinel;
    }
    return ['d' => $dict,
            'v' => harness_pack_ids($ids, $width)];
}
function harness_encode_column($values) {
    $missing = harness_missing();
    $kinds = [];
    foreach ($values as $v) {
        if ($v === $missing || $v === null) continue;
        $kinds[is_string($v) ? 's' : (is_bool($v) ? 'b'
            : (is_int($v) ? 'i' : (is_float($v) ? 'f'
            : 'j')))] = true;
    }
    if (count($kinds) === 1 && isset($kinds['s'])) {
        $col = harness_dict_col(array_map(
            function ($v) use ($missing) {
                return $v === $missing ? null : $v;
            }, $values));
        /* harness_dict_col maps null to the missing
         * sentinel; explicit nulls need sentinel-1. */
        $width = count($col['d']) <= 254 ? 1
            : (count($col['d']) <= 65534 ? 2 : 4);
        $sentinel = (1 << (8 * $width)) - 1;
        $pos = array_flip($col['d']);
        $ids = [];
        foreach ($values as $v) {
            $ids[] = $v === $missing ? $sentinel
                : ($v === null ? $sentinel - 1 : $pos[$v]);
        }
        return ['t' => 's', 'd' => $col['d'],
                'v' => harness_pack_ids($ids, $width)];
    }
    if (count($kinds) === 1 && isset($kinds['b'])) {
        $raw = '';
        foreach ($values as $v) {
            $raw .= chr($v === $missing ? 2
                : ($v === null ? 3 : ($v ? 1 : 0)));
        }
        return ['t' => 'b', 'v' => base64_encode($raw)];
    }
    if (count($kinds) === 1 && isset($kinds['i'])) {
        $raw = '';
        foreach ($values as $v) {
            $raw .= pack('P', $v === $missing ? PHP_INT_MIN
                : ($v === null ? PHP_INT_MIN + 1 : $v));
        }
        return ['t' => 'i', 'v' => base64_encode($raw)];
    }
    if ($kinds && !isset($kinds['s']) && !isset($kinds['b'])
        && !isset($kinds['j'])) {
        $raw = '';
        foreach ($values as $v) {
            $raw .= pack('e', $v === $missing ? INF
                : ($v === null ? -INF : floatval($v)));
        }
        return ['t' => 'f', 'v' => base64_encode($raw)];
    }
    $encoded = [];
    foreach ($values as $v) {
        $encoded[] = ($v === $missing || $v === null)
            ? null : json_encode($v);
    }
    $col = harness_dict_col($encoded);
    $width = count($col['d']) <= 254 ? 1
        : (count($col['d']) <= 65534 ? 2 : 4);
    $sentinel = (1 << (8 * $width)) - 1;
    $pos = array_flip($col['d']);
    $ids = [];
    foreach ($values as $i => $v) {
        $ids[] = $v === $missing ? $sentinel
            : ($v === null ? $sentinel - 1
               : $pos[$encoded[$i]]);
    }
    return ['t' => 'j', 'd' => $col['d'],
            'v' => harness_pack_ids($ids, $width)];
}
function harness_encode_table($rows) {
    /* $rows: [[recordIndex, normalizedRow], ...] */
    $fields = [];
    foreach ($rows as $pair) {
        foreach (array_keys($pair[1]) as $field) {
            if (!in_array($field, $fields, true)) {
                $fields[] = $field;
            }
        }
    }
    $cols = [];
    $missing = harness_missing();
    foreach ($fields as $field) {
        $values = [];
        foreach ($rows as $pair) {
            $values[] = array_key_exists($field, $pair[1])
                ? $pair[1][$field] : $missing;
        }
        $cols[$field] = harness_encode_column($values);
    }
    $recIds = [];
    $rowIds = [];
    $perRecord = [];
    foreach ($rows as $pair) {
        $recIds[] = $pair[0];
        $rowIds[] = $perRecord[$pair[0]] ?? 0;
        $perRecord[$pair[0]] = ($perRecord[$pair[0]] ?? 0) + 1;
    }
    return ['n' => count($rows),
            'rec' => harness_narrow($recIds),
            'row' => harness_narrow($rowIds),
            'fields' => $fields, 'cols' => $cols];
}
function harness_token_chunk($records, $table, $aggregate,
                             $segmentName, $offsets) {
    /* Mirror the Go builder contract: raw normalized column
     * names, string leaves, whole-value/basename/part
     * tokens, sorted fields/tokens/values/entries. */
    $identity = ['share' => true, 'client' => true,
        'user' => true, 'comm' => true, 'process' => true,
        'disk' => true, 'device' => true, 'logical' => true,
        'disks' => true, 'sources' => true, 'source' => true,
        'type' => true, 'access' => true,
        'direction' => true, 'detail' => true];
    $pathLike = ['rel' => true, 'path' => true,
        'old' => true, 'new' => true, 'dir' => true];
    $entryMap = [];
    foreach ($records as $ri => $rec) {
        $rows = iolens_retained_rows($rec, $table, $aggregate);
        foreach ($rows as $row) {
            foreach ($row as $field => $raw) {
                if (!isset($identity[$field])
                    && !isset($pathLike[$field])) {
                    continue;
                }
                $leaves = [];
                $collect = function ($v) use (&$collect,
                                              &$leaves) {
                    if (is_string($v)) {
                        $leaves[] = $v;
                    } elseif (is_array($v)) {
                        foreach ($v as $item) $collect($item);
                    }
                };
                $collect($raw);
                foreach (array_unique($leaves) as $value) {
                    $value = trim($value);
                    if ($value === ''
                        || strcasecmp($value, '[REDACTED]') === 0
                        || strlen($value) > 400
                        || preg_match('/[\x00-\x1F\x7F]/',
                                      $value)) {
                        continue;
                    }
                    $tokens = [[strtolower($value),
                        isset($identity[$field]) ? 2 : 1]];
                    $parts = preg_split(
                        '/[^A-Za-z0-9]+/', $value);
                    foreach ($parts as $part) {
                        if (strlen($part) < 2) continue;
                        $tokens[] = [strtolower($part), 0];
                    }
                    $slash = strrpos($value, '/');
                    if ($slash !== false
                        && !isset($identity[$field])) {
                        $base = substr($value, $slash + 1);
                        if (strlen($base) >= 2) {
                            $tokens[] = [strtolower($base), 0];
                        }
                    }
                    $seen = [];
                    foreach ($tokens as $pair) {
                        list($token, $kind) = $pair;
                        if ($token === ''
                            || strlen($token) > 128) {
                            continue;
                        }
                        $key = $token . "\0" . $field . "\0"
                            . $value . "\0" . $kind;
                        if (isset($seen[$key])) continue;
                        $seen[$key] = true;
                        if (!isset($entryMap[$key])) {
                            $entryMap[$key] = [
                                'token' => $token,
                                'field' => $field,
                                'value' => $value,
                                'kind' => $kind,
                                'count' => 0, 'last' => $ri];
                        }
                        $entryMap[$key]['count']++;
                        $entryMap[$key]['last'] = $ri;
                    }
                }
            }
        }
    }
    $fields = [];
    $tokens = [];
    $values = [];
    foreach ($entryMap as $entry) {
        $fields[$entry['field']] = true;
        $tokens[$entry['token']] = true;
        $values[$entry['value']] = true;
    }
    $fields = array_map('strval', array_keys($fields));
    sort($fields, SORT_STRING);
    $tokens = array_map('strval', array_keys($tokens));
    sort($tokens, SORT_STRING);
    $values = array_map('strval', array_keys($values));
    sort($values, SORT_STRING);
    $fieldPos = array_flip($fields);
    $tokenPos = array_flip($tokens);
    $valuePos = array_flip($values);
    $list = array_values($entryMap);
    if (getenv('DIFF_TOKEN_VERSION') === '1') {
        /* Legacy token chunk v1: JSON arrays, entries
         * sorted by id tuple. */
        $entries = [];
        foreach ($list as $entry) {
            $entries[] = [$tokenPos[$entry['token']],
                          $fieldPos[$entry['field']],
                          $valuePos[$entry['value']],
                          $entry['kind'], $entry['count'],
                          $entry['last']];
        }
        usort($entries, function ($a, $b) {
            return $a <=> $b;
        });
        return ['v' => 1, 'fields' => $fields,
                'tokens' => $tokens, 'values' => $values,
                'entries' => $entries,
                'truncated' =>
                    getenv('DIFF_TOKEN_TRUNCATED') === '1'];
    }
    /* Token chunk v2: entries sorted tokenId, then count
     * desc, last desc, value length, value, field, kind;
     * packed narrow/u8 columns, last stored as last+1. */
    usort($list, function ($a, $b) use ($tokenPos) {
        $byToken = $tokenPos[$a['token']]
            <=> $tokenPos[$b['token']];
        if ($byToken !== 0) return $byToken;
        if ($a['count'] !== $b['count']) {
            return $b['count'] <=> $a['count'];
        }
        if ($a['last'] !== $b['last']) {
            return $b['last'] <=> $a['last'];
        }
        $byLength = strlen($a['value'])
            <=> strlen($b['value']);
        if ($byLength !== 0) return $byLength;
        $byValue = strcmp($a['value'], $b['value']);
        if ($byValue !== 0) return $byValue;
        $byField = strcmp($a['field'], $b['field']);
        if ($byField !== 0) return $byField;
        return $a['kind'] <=> $b['kind'];
    });
    $cols = ['token' => [], 'field' => [], 'value' => [],
             'kind' => [], 'count' => [], 'last' => []];
    foreach ($list as $entry) {
        $cols['token'][] = $tokenPos[$entry['token']];
        $cols['field'][] = $fieldPos[$entry['field']];
        $cols['value'][] = $valuePos[$entry['value']];
        $cols['kind'][] = $entry['kind'];
        $cols['count'][] = $entry['count'];
        $cols['last'][] = $entry['last'] + 1;
    }
    return ['v' => 2, 'fields' => $fields,
            'tokens' => implode("\n", $tokens),
            'values' => implode("\n", $values),
            'entries' => [
                'n' => count($list),
                'token' => harness_narrow($cols['token']),
                'field' => harness_pack_ids($cols['field'], 1),
                'value' => harness_narrow($cols['value']),
                'kind' => harness_pack_ids($cols['kind'], 1),
                'count' => harness_narrow($cols['count']),
                'last' => harness_narrow($cols['last']),
            ],
            'truncated' =>
                getenv('DIFF_TOKEN_TRUNCATED') === '1'];
}
function harness_record($seq, $epoch, $corr) {
    $iso = gmdate('Y-m-d\TH:i:s\Z', $epoch);
    $eventIso = gmdate('Y-m-d\TH:i:s\Z', $epoch - 30);
    return [
        'v' => 1, 'time' => $iso,
        'window_start' => gmdate('Y-m-d\TH:i:s\Z', $epoch - 2),
        'window_end' => $iso, 'window_sec' => 2.0,
        'sequence' => $seq, 'correlation_id' => $corr,
        'boot_epoch' => '2026-12-20T00:00:00Z',
        'aggregate_only' => false,
        'reads' => [
            ['rel' => 'media/Movies/Alpha Remux-1080p.mkv',
             'share' => 'media', 'disks' => ['disk1'],
             'sources' => ['SMB 192.0.2.25 (alex)'],
             'dir' => false, 'events' => 10, 'reads' => 10,
             'writes' => 0, 'files' => 1],
            ['rel' => 'media/Movies/Beta.mkv',
             'share' => 'media', 'disks' => ['disk1', 'cache'],
             'sources' => ['rsync'], 'dir' => false,
             'events' => 5, 'reads' => 5, 'writes' => 0,
             'files' => 1],
            ['rel' => 'backups/Photos/héllo.jpg',
             'share' => 'backups', 'disks' => ['disk2'],
             'sources' => ['SMB 192.0.2.50 (sam)'],
             'dir' => false, 'events' => 3, 'reads' => 3,
             'writes' => 0, 'files' => 1],
            ['rel' => 'sync/Downloads/desktop.ini',
             'share' => 'sync', 'disks' => ['disk1'],
             'sources' => ['SMB 192.0.2.25 (alex)'],
             'dir' => false, 'events' => 1, 'reads' => 1,
             'writes' => 0, 'files' => 1],
            ['rel' => 'sync/Downloads',
             'share' => 'sync', 'disks' => ['disk1'],
             'sources' => ['SMB 192.0.2.25 (alex)'],
             'dir' => true, 'events' => 1, 'reads' => 1,
             'writes' => 0, 'files' => 1],
            ['rel' => 'media/TV/Gamma Show S01E01.mkv',
             'share' => 'media', 'disks' => ['disk1'],
             'sources' => ['plex'], 'dir' => true,
             'events' => 2, 'reads' => 2, 'writes' => 0,
             'files' => 1],
        ],
        'writes' => [
            ['rel' => 'media/Movies/Alpha Remux-1080p.mkv.part',
             'share' => 'media', 'disks' => ['disk1'],
             'sources' => ['SMB 192.0.2.25 (alex)'],
             'dir' => false, 'events' => 7, 'reads' => 0,
             'writes' => 7, 'files' => 1],
            ['rel' => 'backups/Archive/alpha-backup.tar',
             'share' => 'backups', 'disks' => ['disk2'],
             'sources' => ['rsync'], 'dir' => false,
             'events' => 4, 'reads' => 0, 'writes' => 4,
             'files' => 1],
            ['rel' => 'docs/Notes/readme.txt',
             'share' => 'docs', 'disks' => ['cache'],
             'sources' => ['smbd (SMB client)'],
             'dir' => false, 'events' => 1, 'reads' => 0,
             'writes' => 1, 'files' => 1],
        ],
        'metadata' => [
            ['type' => 'rename',
             'old' => 'media/Movies/Old Alpha.mkv',
             'new' => 'media/Movies/Alpha Remux-1080p.mkv',
             'disk' => 'disk1', 'share' => 'media',
             'source' => 'SMB 192.0.2.25 (alex)', 'pid' => 42,
             'dir' => false, 'count' => 1, 'time' => $eventIso,
             'event_time_first' => $eventIso,
             'event_sequence' => $seq * 10,
             'capture_correlation_id' => $corr],
            ['type' => 'create',
             'path' => 'media/Movies/Beta.mkv',
             'disk' => 'disk1', 'share' => 'media',
             'source' => 'rsync', 'pid' => 43,
             'dir' => false, 'count' => 1, 'time' => $eventIso,
             'event_time_first' => $eventIso,
             'event_sequence' => $seq * 10 + 1,
             'capture_correlation_id' => $corr],
            ['type' => 'delete',
             'path' => 'backups/Photos/héllo.jpg',
             'disk' => 'disk2', 'share' => 'backups',
             'source' => 'SMB 192.0.2.50 (sam)', 'pid' => 44,
             'dir' => true, 'count' => 1, 'time' => $eventIso,
             'event_time_first' => $eventIso,
             'event_sequence' => $seq * 10 + 2,
             'capture_correlation_id' => $corr],
        ],
        'processes' => [
            ['comm' => 'smbd', 'pid' => 42, 'count' => 1,
             'read_mbs' => 1.5, 'write_mbs' => 0.5,
             'block_read_mbs' => 0.25,
             'block_write_mbs' => 0.125],
            ['comm' => 'rsync', 'pid' => 43, 'count' => 1,
             'read_mbs' => 2.5, 'write_mbs' => 1.5,
             'block_read_mbs' => 0.5,
             'block_write_mbs' => 0.25],
            ['comm' => 'Plex Media Server', 'pid' => 45,
             'count' => 1, 'read_mbs' => 0.5,
             'write_mbs' => 0.0, 'block_read_mbs' => 0.0,
             'block_write_mbs' => 0.0],
        ],
        'smb_open' => [
            ['client' => '192.0.2.25', 'user' => 'alex',
             'share' => 'media',
             'rel' => 'Movies/Alpha Remux-1080p.mkv',
             'access' => 'R', 'pid' => 42,
             'deleted' => false, 'count' => 2],
            ['client' => '192.0.2.50', 'user' => 'sam',
             'share' => 'backups', 'rel' => 'Photos/héllo.jpg',
             'access' => 'W', 'pid' => 44,
             'deleted' => false, 'count' => 1],
        ],
        'overflow' => [
            ['disk' => 'disk1', 'process' => 'smbd',
             'pid' => 42, 'dir' => 'media/Movies',
             'reads' => 100, 'writes' => 0, 'opens' => 9,
             'events' => 100, 'distinct_refused' => 3,
             'distinct_lower_bound' => true],
            ['disk' => 'disk2', 'process' => 'rsync',
             'pid' => 43, 'dir' => 'backups/Archive',
             'reads' => 0, 'writes' => 50, 'opens' => 4,
             'events' => 50, 'distinct_refused' => 1,
             'distinct_lower_bound' => false],
        ],
        'disks' => [
            ['device' => 'disk1', 'logical' => 'disk1',
             'read_mbs' => 10.5, 'write_mbs' => 1.5,
             'read_iops' => 100, 'write_iops' => 10,
             'util_pct' => 25.0],
            ['device' => 'cache', 'logical' => 'cache',
             'read_mbs' => 20.5, 'write_mbs' => 2.5,
             'read_iops' => 200, 'write_iops' => 20,
             'util_pct' => 35.0],
            ['device' => 'disk2', 'logical' => 'disk2',
             'read_mbs' => 5.5, 'write_mbs' => 3.5,
             'read_iops' => 50, 'write_iops' => 30,
             'util_pct' => 15.0],
        ],
    ];
}
function harness_build($dir, $version) {
    $base = strtotime('2026-12-23T00:00:00Z');
    $specs = [
        ['segment-20261223T000000.001.jsonl', [0, 120, 240]],
        ['segment-20261223T010000.001.jsonl', [3600, 3720]],
        ['segment-20261223T020000.001.jsonl', [7200, 7320]],
    ];
    $seq = 0;
    foreach ($specs as $si => $spec) {
        list($name, $offsetsSec) = $spec;
        $records = [];
        $lines = '';
        $offsets = [];
        $lens = [];
        foreach ($offsetsSec as $delta) {
            $seq++;
            $corr = '20261223T000000Z-ab12-'
                . sprintf('%010d', $seq);
            $rec = harness_record($seq, $base + $delta, $corr);
            $records[] = $rec;
            $line = json_encode($rec,
                JSON_UNESCAPED_SLASHES
                | JSON_UNESCAPED_UNICODE) . "\n";
            $offsets[] = strlen($lines);
            $lens[] = strlen($line);
            $lines .= $line;
        }
        $segPath = $dir . '/' . $name;
        file_put_contents($segPath, $lines);
        $mtime = $base + end($offsetsSec) + 60;
        touch($segPath, $mtime);
        if ($si === count($specs) - 1) continue; // active
        $n = count($records);
        $pack = function ($code, $values) {
            $raw = '';
            foreach ($values as $v) $raw .= pack($code, $v);
            return base64_encode($raw);
        };
        $times = [];
        foreach ($offsetsSec as $delta) $times[] = $base + $delta;
        $recChunk = [
            'n' => $n,
            'offset' => $pack('V', $offsets),
            'len' => $pack('V', $lens),
            'time_sec' => $pack('V', $times),
            'time_nanos' => $pack('V', array_fill(0, $n, 0)),
            'window_sec' => $pack('e', array_fill(0, $n, 2.0)),
            'sequence' => $pack('P', range($seq - $n + 1, $seq)),
            'aggregate' => $pack('C', array_fill(0, $n, 0)),
            'correlation' => harness_dict_col(array_map(
                function ($r) { return $r['correlation_id']; },
                $records)),
            'boot' => harness_dict_col(array_map(
                function ($r) { return $r['boot_epoch']; },
                $records)),
            'window_start' => harness_dict_col(array_map(
                function ($r) { return $r['window_start']; },
                $records)),
            'window_end' => harness_dict_col(array_map(
                function ($r) { return $r['window_end']; },
                $records)),
        ];
        $chunks = ['records' => $recChunk];
        $counts = ['native' => [], 'aggregate' => []];
        foreach (['native' => false, 'aggregate' => true]
                 as $set => $agg) {
            foreach (IOLENS_RETAINED_TABLES as $table) {
                $rows = [];
                foreach ($records as $ri => $rec) {
                    foreach (iolens_retained_rows($rec, $table,
                                 $agg) as $row) {
                        $rows[] = [$ri, $row];
                    }
                }
                $counts[$set][$table] = count($rows);
                $encoded = harness_encode_table($rows);
                $key = $set . '.' . $table;
                if ($set === 'aggregate'
                    && json_encode($encoded)
                        === json_encode(
                            $chunks['native.' . $table])) {
                    $chunks[$key] = ['same' => 'native.'
                                     . $table];
                } else {
                    $chunks[$key] = $encoded;
                }
                if ($version === 2) {
                    $tok = harness_token_chunk($records, $table,
                        $agg, $name, $offsets);
                    $tokKey = 'tokens.' . $set . '.' . $table;
                    if ($set === 'aggregate'
                        && json_encode($tok) === json_encode(
                            $chunks['tokens.native.' . $table])) {
                        $chunks[$tokKey] = [
                            'same' => 'tokens.native.' . $table];
                    } else {
                        $chunks[$tokKey] = $tok;
                    }
                }
            }
        }
        /* Chunk order: records, tables, tokens. */
        $ordered = ['records' => $chunks['records']];
        foreach (['native', 'aggregate'] as $set) {
            foreach (IOLENS_RETAINED_TABLES as $table) {
                $ordered[$set . '.' . $table] =
                    $chunks[$set . '.' . $table];
            }
        }
        if ($version === 2) {
            foreach (['native', 'aggregate'] as $set) {
                foreach (IOLENS_RETAINED_TABLES as $table) {
                    $ordered['tokens.' . $set . '.' . $table] =
                        $chunks['tokens.' . $set . '.' . $table];
                }
            }
        }
        $payload = '';
        $directory = [];
        foreach ($ordered as $key => $chunk) {
            if (isset($chunk['same'])) {
                $directory[$key] = $chunk;
                continue;
            }
            $raw = gzencode(json_encode($chunk), 6);
            $directory[$key] = [
                'o' => strlen($payload), 'l' => strlen($raw),
                'crc32b' => hash('crc32b', $raw)];
            $payload .= $raw;
        }
        $header = [
            'magic' => 'IOLENSIDX', 'version' => $version,
            'segment' => $name,
            'segment_size' => strlen($lines),
            'segment_mtime' => $mtime,
            'record_count' => $n,
            'payload_bytes' => strlen($payload),
            'payload_encoding' => 'gzip-chunks',
            'chunks' => $directory, 'counts' => $counts,
        ];
        file_put_contents($segPath . '.idx',
            json_encode($header) . "\n" . $payload);
    }
    return ['base' => $base];
}

$GLOBALS['diff_dir'] = getenv('DIFF_DIR');
$GLOBALS['diff_force_aggregate'] = getenv('DIFF_AGG') === '1';
$action = getenv('DIFF_ACTION');
if ($action === 'build') {
    echo json_encode(harness_build(getenv('DIFF_DIR'),
        intval(getenv('DIFF_IDX_VERSION') ?: '2')));
} elseif ($action === 'unit') {
    $cases = json_decode(
        file_get_contents(getenv('DIFF_CASES')), true);
    $out = [];
    foreach ($cases as $case) {
        $parsed = iolens_search_parse($case['q']);
        if (isset($parsed['error'])) {
            $out[] = ['error' => $parsed['error']['message'],
                      'position' =>
                          $parsed['error']['position']];
        } else {
            $out[] = ['match' => iolens_search_match(
                $parsed['ast'], $case['row'])];
        }
    }
    echo json_encode($out);
 } elseif ($action === 'batch') {
    /* Fork per request: query functions echo and exit, and
     * PHP startup dominates a process-per-query suite. The
     * child captures its output buffer in a shutdown
     * handler (exit runs it) into a per-case file. */
    $cases = json_decode(
        file_get_contents(getenv('DIFF_CASES')), true);
    $batchDir = getenv('DIFF_BATCH_DIR');
    foreach ($cases as $i => $case) {
        $pid = pcntl_fork();
        if ($pid === 0) {
            $GLOBALS['diff_force_aggregate'] =
                !empty($case['agg']);
            $_POST = $case['post'];
            $outFile = $batchDir . '/result-' . $i . '.json';
            ob_start();
            register_shutdown_function(
                function () use ($outFile) {
                    file_put_contents($outFile,
                        ob_get_clean());
                });
            if ($case['action'] === 'paged') {
                iolens_retained_query_paged();
            } elseif ($case['action'] === 'cursor') {
                iolens_retained_query();
            } elseif ($case['action'] === 'suggest') {
                iolens_retained_suggest();
            }
            exit(0);
        }
        pcntl_waitpid($pid, $status);
    }
    $results = [];
    foreach ($cases as $i => $case) {
        $results[] = json_decode(file_get_contents(
            $batchDir . '/result-' . $i . '.json'), true);
    }
    echo json_encode($results);
} else {
    $_POST = json_decode(getenv('DIFF_POST'), true);
    if ($action === 'paged') iolens_retained_query_paged();
    elseif ($action === 'cursor') iolens_retained_query();
    elseif ($action === 'suggest') iolens_retained_suggest();
    elseif ($action === 'series') iolens_retained_disk_series();
}
`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(),
  'iolens-search-test-'));
const harnessPath = path.join(tmp, 'harness.php');
fs.writeFileSync(harnessPath, harness);
const harnessLint = spawnSync(php, ['-l', harnessPath],
  { encoding: 'utf8' });
assert.strictEqual(harnessLint.status, 0,
  'php -l harness: ' + harnessLint.stdout +
  harnessLint.stderr);

function runPhp(action, dir, post, agg, extraEnv) {
  const env = Object.assign({}, process.env, {
    DIFF_DIR: dir, DIFF_AGG: agg ? '1' : '0',
    DIFF_ACTION: action,
    DIFF_POST: JSON.stringify(post || {})
  }, extraEnv || {});
  const r = spawnSync(php, [harnessPath],
    { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
  assert.strictEqual(r.status, 0,
    action + ' php exit: ' + r.stderr + r.stdout.slice(0, 500));
  try {
    return JSON.parse(r.stdout);
  } catch (e) {
    assert.fail(action + ' non-JSON output: ' +
      r.stdout.slice(0, 500) + r.stderr.slice(0, 500));
  }
}
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (['scanned_bytes', 'index_bytes',
           'indexed_segments', 'bytes'].includes(key)) {
        continue;
      }
      out[key] = canon(value[key]);
    }
    return out;
  }
  return value;
}
function setIndexes(dir, on) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (on && name.endsWith('.idx.off')) {
      fs.renameSync(full, full.slice(0, -4));
    } else if (!on && name.endsWith('.idx')) {
      fs.renameSync(full, full + '.off');
    }
  }
}

/* ---- parser / evaluator units ---- */
const unitRow = {
  rel: 'media/Movies/Alpha Remux-1080p.mkv',
  share: 'media', disks: ['disk1', 'cache'],
  sources: ['SMB 192.0.2.25 (alex)'],
  client: '', user: '', comm: 'smbd', process: 'smbd',
  type: 'rename', access: 'R', dir: false,
  correlation_id: '20261223T000000Z-ab12-0000000001',
  capture_correlation_id: '20261223T000000Z-ab12-0000000009',
  note: 'rock and roll ANDERSON literal*.mkv héllo.jpg 12:30'
};
const nfkRow = Object.assign({}, unitRow, {
  rel: 'nfk/Docs/notes.txt', share: 'nfk',
  note: 'smb open file under the nfk share' });
const nfkRootRow = Object.assign({}, unitRow, {
  rel: 'nfk', share: 'nfk', note: 'share root' });
const unitCases = [
  ['alpha remux', true], ['alpha beta', false],
  ['alpha AND remux', true], ['alpha OR beta', true],
  ['beta OR alpha AND remux', true],
  ['beta AND alpha OR gamma', false],
  ['NOT beta', true], ['-beta', true],
  ['-(beta OR gamma)', true], ['NOT NOT alpha', true],
  ['alpha -remux', false], ['alpha -beta', true],
  ['rock and roll', true], ['and', true],
  ['ANDERSON', true],
  ['"Alpha Remux"', true], ['"Remux Alpha"', false],
  ['file:*.mkv', true], ['file:alpha*', false],
  ['file:*alpha*', true], ['file:"Alpha Remux"', true],
  ['share:media', true], ['share:med', true],
  ['share:*.mkv', false],
  ['client:192.0.2.25', true], ['user:alex', true],
  ['client:192.0.2.50', false],
  ['process:smbd', true], ['source:alex', true],
  ['disk:disk1', true], ['disk:disk?', true],
  ['disk:disk2', false],
  ['type:rename', true], ['access:R', true],
  ['dir:false', true], ['dir:true', false],
  ['correlation:20261223', true],
  ['correlation:*0000000009', true],
  ['file:*remux-108?p.mkv', true],
  ['*remux*', true], ['alpha?remux', true],
  ['literal\\*.mkv', true], ['file:*literal\\*.mkv', false],
  /* Bare paths match literally: the haystack is built with
   unescaped slashes/Unicode (live bug: sync worked but
   sync/ did not). */
  ['media/Movies', true], ['media/', true],
  ['"media/Movies"', true],
  ['file:media/Movies', true],
  ['/mnt/media/file.mkv', false], ['12:30', true],
  ['héllo', true], ['file:héllo', false],
  ['(alpha OR beta) AND remux', true],
  ['alpha OR (beta AND remux)', true],
  /* Wildcard path semantics (Jer, Nfk* screenshot):
     unscoped wildcards are substring-anchored and
     case-insensitive over the haystack; scoped file:
     wildcards anchor to the whole File value, so
     file:nfk* reaches deeper paths and file:nfk/*
     requires at least the slash. Plain scoped terms
     stay substrings (file:nfk matches below the root,
     like share:med above); exact element filtering
     is separate (differential below). */
  ['Nfk*', true, nfkRow], ['nfk*', true, nfkRow],
  ['nfk/*', true, nfkRow], ['NFK/*', true, nfkRow],
  ['file:nfk*', true, nfkRow],
  ['file:Nfk*', true, nfkRow],
  ['file:nfk/*', true, nfkRow],
  ['file:nfk', true, nfkRow],
  ['share:nfk', true, nfkRow],
  ['Nfk*', true, nfkRootRow],
  ['nfk/*', false, nfkRootRow],
  ['file:nfk*', true, nfkRootRow],
  ['file:nfk/*', false, nfkRootRow]
];
const errorCases = [
  ['/alpha.*/', /Regex search is not supported yet/],
  ['file:/alpha/', /Regex search is not supported yet/],
  ['/media/', /Regex search is not supported yet/],
  ['file:/mnt/media/', /Regex search is not supported yet/],
  ['foo:bar', /Unknown search field "foo".*file, share/],
  ['alpha AND', /AND needs a term/],
  ['OR alpha', /Unexpected OR/],
  ['NOT', /NOT needs a term/],
  ['(alpha', /Missing closing parenthesis/],
  ['alpha)', /Unexpected closing parenthesis/],
  ['()', /Empty parenthesized group/],
  ['file:', /Missing value after file:/],
  ['*', /only wildcards/], ['file:*', /only wildcards/],
  ['"unterminated', /Unterminated quoted phrase/],
  ['alpha OR OR beta', /OR needs a term/],
  ['alpha /x/', /Regex search is not supported yet/, 6],
  ['(((((alpha)))))', /nesting is too deep/],
  [Array(17).fill('alpha').join(' '), /Too many/],
  ['a'.repeat(513), /too long/],
  ['-', /needs a term/]
];
const casesPath = path.join(tmp, 'cases.json');
fs.writeFileSync(casesPath, JSON.stringify(
  unitCases.concat(errorCases)
    .map(([q, , row]) => ({ q, row: row || unitRow }))));
const unitOut = runPhp('unit', tmp, null, false,
  { DIFF_CASES: casesPath });
unitCases.forEach(([q, want], i) => {
  assert.strictEqual(unitOut[i].match, want,
    'unit match q=' + q + ' got ' + JSON.stringify(unitOut[i]));
});
errorCases.forEach(([q, pattern, position], i) => {
  const got = unitOut[unitCases.length + i];
  assert.match(got.error || '', pattern,
    'unit error q=' + q + ' got ' + JSON.stringify(got));
  assert.strictEqual(typeof got.position, 'number',
    'parse error position for q=' + q);
  if (position !== undefined) {
    assert.strictEqual(got.position, position,
      'parse error byte position for q=' + q);
  }
});
console.log('ok parser/evaluator units (' +
  (unitCases.length + errorCases.length) + ' cases)');

/* ---- differential index vs scan ---- */
const corpus = path.join(tmp, 'corpus');
fs.mkdirSync(corpus);
const built = runPhp('build', corpus, null, false,
  { DIFF_IDX_VERSION: '2' });
const base = built.base;
const grammarQueries = [
  '', 'alpha', 'alpha remux', 'alpha OR beta',
  'alpha -remux', '-alpha', 'NOT alpha',
  'share:media', 'share:media client:192.0.2.25',
  'file:*.mkv', 'file:*alpha*',
  'process:smbd OR process:rsync',
  '(share:media OR share:backups) -file:beta*',
  '"Alpha Remux"', 'media/Movies', 'media/', 'sync',
  'sync/', 'sync/Downloads', '"sync/Downloads"',
  'file:sync/Downloads', 'héllo',
  'file:héllo', 'disk:disk1', 'correlation:20261223',
  'type:rename OR access:R', 'dir:true', 'dir:false',
  'user:alex', '*remux*', 'alpha?remux', 'null', 'rel',
  '{bad', 'source:SMB', 'share:media OR share:docs',
  '-share:media', 'NOT (share:media OR share:backups)'
];
let diffCount = 0;
const diffQueue = [];
function differential(post, agg, label) {
  diffQueue.push({ post, agg, label });
}
function runBatch(dir, requests) {
  const batchDir = fs.mkdtempSync(
    path.join(tmp, 'batch-'));
  const casesFile = path.join(batchDir, 'cases.json');
  fs.writeFileSync(casesFile, JSON.stringify(requests));
  return runPhp('batch', dir, null, false,
    { DIFF_CASES: casesFile, DIFF_BATCH_DIR: batchDir });
}
function flushDifferential() {
  if (!diffQueue.length) return;
  const requests = diffQueue.splice(0).map((d) => ({
    action: 'paged', post: d.post, agg: d.agg,
    label: d.label
  }));
  setIndexes(corpus, true);
  const indexed = runBatch(corpus, requests);
  setIndexes(corpus, false);
  const scanned = runBatch(corpus, requests);
  setIndexes(corpus, true);
  requests.forEach((request, i) => {
    assert.deepStrictEqual(canon(indexed[i]),
      canon(scanned[i]),
      'index vs scan: ' + request.label + ' ' +
      JSON.stringify(request.post));
    diffCount++;
  });
}
for (const table of ['reads', 'writes', 'metadata', 'smb']) {
  for (const q of grammarQueries) {
    differential({ table, limit: '25', page: '1',
      sort: 'time', dir: 'asc', count: '1', q },
      false, table + ' q');
  }
}
for (const table of ['processes', 'overflow', 'disks']) {
  for (const q of ['', 'alpha', 'process:smbd OR disk:disk1',
                   '-rsync', 'dir:media', 'share:media']) {
    differential({ table, limit: '25', page: '1',
      sort: 'time', dir: 'asc', count: '1', q },
      false, table + ' q');
  }
}
/* Range / disks / filters / correlation / aggregate detail. */
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'rel', dir: 'desc', count: '1',
  q: 'share:media -beta',
  from: String(base + 100), to: String(base + 4000) },
  false, 'range grammar');
differential({ table: 'metadata', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  q: 'type:rename OR file:beta*',
  from: String(base), to: String(base + 3700) },
  false, 'metadata lookahead grammar');
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  q: 'alpha OR beta', disks: 'disk1' },
  false, 'disk filter grammar');
differential({ table: 'writes', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  q: '-share:docs',
  filters: JSON.stringify([{ field: 'share',
    values: ['media'], op: 'AND' }]) },
  false, 'element filter grammar');
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1', q: 'alpha',
  correlation_id: '20261223T000000Z-ab12-000000000' },
  false, 'correlation filter grammar');
for (const q of ['share:media', '-share:media',
                 'file:*.mkv', 'alpha OR beta']) {
  differential({ table: 'reads', limit: '25', page: '1',
    sort: 'time', dir: 'asc', count: '1', q },
    true, 'aggregate grammar');
}
/* Numeric displayed-precision bucket + one-sided ranges:
   index and scan must agree exactly. */
differential({ table: 'processes', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  filters: JSON.stringify([{ field: 'read_mbs',
    values: [{ min: 1.45, max: 1.55, label: '1.5' }],
    op: 'AND' }]) },
  false, 'numeric bucket filter');
differential({ table: 'processes', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  filters: JSON.stringify([{ field: 'read_mbs',
    values: [{ min: 1.45, max: null, label: '≥1.45' }],
    op: 'AND' }]) },
  false, 'numeric >= filter');
differential({ table: 'processes', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  filters: JSON.stringify([{ field: 'read_mbs',
    values: [{ min: null, max: 1.55, label: '<1.55' }],
    op: 'AND' }]) },
  false, 'numeric < filter');
for (const q of ['Media*', 'media/*', 'file:Media*',
                 'file:media/*', 'file:media']) {
  differential({ table: 'reads', limit: '25', page: '1',
    sort: 'rel', dir: 'asc', count: '1', q },
    false, 'wildcard path case q=' + q);
}
/* Exact File element filter ANDed with a wildcard search
   excludes deeper paths (the screenshot); the explicit
   under-this-path prefix filter includes them. Index and
   scan must agree on both. */
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'rel', dir: 'asc', count: '1', q: 'Media*',
  filters: JSON.stringify([{ field: 'file',
    values: ['media'], op: 'AND' }]) },
  false, 'exact file filter constrains wildcard');
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'rel', dir: 'asc', count: '1', q: 'Media*',
  filters: JSON.stringify([{ field: 'file',
    values: [{ path_prefix: 'media',
      label: 'media/\u2026' }], op: 'AND' }]) },
  false, 'path-prefix file filter with wildcard');
differential({ table: 'smb', limit: '25', page: '1',
  sort: 'rel', dir: 'asc', count: '1', q: 'Media*',
  filters: JSON.stringify([{ field: 'file',
    values: [{ path_prefix: 'media',
      label: 'media/\u2026' }], op: 'AND' }]) },
  false, 'path-prefix SMB share-root filter');
differential({ table: 'reads', limit: '50000', page: '1',
  sort: 'rel', dir: 'asc', count: '1',
  q: 'share:media -beta' }, false, 'sorted export grammar');
flushDifferential();
console.log('ok index-vs-scan differential (' + diffCount +
  ' paged queries)');

/* ---- cursor/export scan + bad_q ---- */
const pagedAll = runPhp('paged', corpus,
  { table: 'reads', limit: '500', page: '1', sort: 'time',
    dir: 'asc', q: 'share:media -beta' }, false);
let cursor = null;
const cursorRows = [];
for (let guard = 0; guard < 20; guard++) {
  const post = { table: 'reads', limit: '10',
    q: 'share:media -beta' };
  if (cursor) post.cursor = cursor;
  const page = runPhp('cursor', corpus, post, false);
  assert.strictEqual(page.ok, true, 'cursor page ok');
  cursorRows.push(...page.rows);
  cursor = page.next_cursor;
  if (!cursor) break;
}
assert.deepStrictEqual(canon(cursorRows), canon(pagedAll.rows),
  'cursor walk equals paged rows');
const badQ = runPhp('paged', corpus,
  { table: 'reads', limit: '25', page: '1', sort: 'time',
    dir: 'asc', q: 'file:/alpha.*/' }, false);
assert.strictEqual(badQ.ok, false);
assert.strictEqual(badQ.error, 'bad_q');
assert.match(badQ.message, /Regex search is not supported yet/);
assert.strictEqual(typeof badQ.position, 'number');
const firstCursorPage = runPhp('cursor', corpus,
  { table: 'reads', limit: '10', q: 'share:media' }, false);
assert.ok(firstCursorPage.next_cursor, 'cursor issued');
const replayed = runPhp('cursor', corpus,
  { table: 'reads', limit: '10', q: 'beta',
    cursor: firstCursorPage.next_cursor }, false);
assert.strictEqual(replayed.error, 'bad_cursor',
  'cursor bound to q/grammar fingerprint');
console.log('ok cursor export + bad_q shape');

/* ---- retained_suggest ---- */
function suggest(post, agg, dir) {
  return runPhp('suggest', dir || corpus, post, agg);
}
const sealedRange = { from: String(base),
  to: String(base + 4000) };
let out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false);
assert.strictEqual(out.ok, true);
assert.strictEqual(out.complete, true,
  'sealed-only range complete: ' + JSON.stringify(out));
assert.strictEqual(out.indexed_segments, 2);
assert.strictEqual(out.skipped_segments, 0);
assert.ok(out.suggestions.length >= 2, 'mov suggestions');
assert.strictEqual(out.suggestions[0].field, 'file');
assert.strictEqual(out.suggestions[0].value,
  'media/Movies/Beta.mkv',
  'token-prefix, frequency, recency, then shorter');
assert.strictEqual(out.suggestions[0].count, 5,
  'exact identity count over sealed range');
assert.strictEqual(out.suggestions[0].kind, 'token');
assert.strictEqual(out.suggestions[0].matched_token,
  'movies');
assert.strictEqual(out.suggestions[0].insert,
  'file:media/Movies/Beta.mkv');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'file:mov', limit: '10' }, sealedRange), false);
assert.ok(out.suggestions.length > 0);
assert.ok(out.suggestions.every((s) => s.field === 'file'),
  'scoped prefix stays in field');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'share:med', limit: '10' }, sealedRange), false);
const shareSuggestion = out.suggestions.find(
  (s) => s.field === 'share' && s.value === 'media');
assert.ok(shareSuggestion, 'share value-prefix suggestion');
assert.strictEqual(shareSuggestion.count, 15,
  'share identity count exact under range');
assert.strictEqual(shareSuggestion.insert, 'share:media');
out = suggest(Object.assign({ table: 'reads',
  prefix: '192', field: 'client', limit: '10' },
  sealedRange), false);
assert.ok(out.suggestions.some(
  (s) => s.field === 'client' && s.value === '192.0.2.25'
    && s.count === 15),
  'client derived from SMB source label, exact count: ' +
  JSON.stringify(out.suggestions));
out = suggest(Object.assign({ table: 'reads',
  prefix: 'rsy', field: 'process', limit: '10' },
  sealedRange), false);
assert.ok(out.suggestions.some(
  (s) => s.field === 'process' && s.value === 'rsync'),
  'process scoped suggestion from sources');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'emux', limit: '10' }, sealedRange), false);
assert.ok(out.suggestions.some(
  (s) => s.value.includes('Alpha Remux')),
  'substring fallback suggestion');
out = suggest({ table: 'reads', prefix: 'mov',
  limit: '10', from: String(base),
  to: String(base + 8000) }, false);
assert.strictEqual(out.complete, true,
  'bounded active-tail scan completes coverage: ' +
  JSON.stringify(out));
assert.strictEqual(out.scanned_segments, 1);
assert.strictEqual(out.skipped_segments, 0);
assert.ok(out.suggestions[0].count > 5,
  'exact count includes active tail');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), true);
assert.ok(out.suggestions.every((s) => s.field !== 'file'),
  'aggregate detail never suggests files');
assert.ok(out.suggestions.every(
  (s) => !s.value.includes('[REDACTED]')),
  '[REDACTED] never suggested');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'med', limit: '10' }, sealedRange), true);
assert.ok(out.suggestions.some(
  (s) => s.field === 'share' && s.value === 'media'),
  'aggregate share suggestion remains');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'share:med', limit: '10', disks: 'cache' },
  sealedRange), false);
assert.strictEqual(out.complete, true);
assert.strictEqual(out.suggestions.find(
  (s) => s.field === 'share').count, 5,
  'exact count under disk filter');
out = suggest({ table: 'reads', prefix: 'mov',
  limit: '10', from: String(base + 100),
  to: String(base + 4000) }, false);
assert.strictEqual(out.complete, true,
  'range-edge segment still exact via columns');
assert.strictEqual(out.suggestions[0].count, 4,
  'exact count at range edge');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10',
  correlation_id: '20261223T000000Z-ab12-0000000004' },
  sealedRange), false);
assert.strictEqual(out.suggestions[0].count, 1,
  'exact count under correlation filter');
out = suggest(Object.assign({ table: 'reads',
  prefix: 'share:med', limit: '10',
  filters: JSON.stringify([{ field: 'share',
    values: ['backups'], op: 'AND' }]) }, sealedRange),
  false);
assert.ok(!out.suggestions.some(
  (s) => s.field === 'share' && s.value === 'media'),
  'suggestion excluded by element filters is dropped');
out = suggest({ table: 'metadata', prefix: 'ren',
  field: 'type', limit: '10', from: String(base),
  to: String(base + 3000) }, false);
assert.strictEqual(out.complete, true,
  'metadata range before lookahead reaches active tail');
assert.ok(out.suggestions.some(
  (s) => s.field === 'type' && s.value === 'rename'
    && s.count === 2),
  'metadata type suggestion exact event-range count');
out = suggest(Object.assign({ table: 'reads',
  kind: 'correlation',
  prefix: '20261223T000000Z-ab12-0000000004',
  limit: '10' }, sealedRange), false);
assert.strictEqual(out.complete, true);
assert.strictEqual(out.suggestions.length, 1);
assert.strictEqual(out.suggestions[0].kind, 'correlation');
assert.strictEqual(out.suggestions[0].field, 'correlation');
assert.ok(out.suggestions[0].capture_time,
  'correlation capture_time');
assert.strictEqual(out.suggestions[0].count, 6,
  'correlation exact selected-table row count');
assert.strictEqual(out.suggestions[0].insert,
  out.suggestions[0].value);
out = suggest({ table: 'reads', kind: 'correlation',
  prefix: '20261223', limit: '10', from: String(base),
  to: String(base + 8000) }, false);
assert.strictEqual(out.complete, true,
  'correlation active tail scanned: ' +
  JSON.stringify(out));
assert.strictEqual(out.scanned_segments, 1);
assert.ok(out.suggestions.length > 0);
assert.ok(out.suggestions.every((s) => 'count' in s),
  'correlation exact counts include tail');
/* Live regression: 1H RAM with only the active segment.
   Rows exist for sync/Downloads, so down must suggest. */
const corpusActive = path.join(tmp, 'corpus-active');
fs.mkdirSync(corpusActive);
fs.copyFileSync(path.join(corpus,
  'segment-20261223T020000.001.jsonl'),
  path.join(corpusActive,
    'segment-20261223T020000.001.jsonl'));
out = suggest({ table: 'reads', prefix: 'down',
  limit: '10', from: String(base + 7000),
  to: String(base + 8000) }, false, corpusActive);
assert.strictEqual(out.complete, true,
  'active-only suggest complete: ' + JSON.stringify(out));
assert.strictEqual(out.indexed_segments, 0);
assert.strictEqual(out.scanned_segments, 1);
assert.strictEqual(out.skipped_segments, 0);
assert.ok(out.suggestions.some((sug) =>
  sug.value === 'sync/Downloads/desktop.ini' &&
  sug.count === 2),
  'down suggests active-tail file with exact count: ' +
  JSON.stringify(out.suggestions));
assert.ok(out.suggestions.some((sug) =>
  sug.value === 'sync/Downloads'),
  'down suggests active-tail directory');
out = suggest({ table: 'reads', prefix: 'down',
  limit: '10', from: String(base + 7000),
  to: String(base + 8000) }, true, corpusActive);
assert.ok(out.suggestions.every(
  (sug) => sug.field !== 'file'),
  'aggregate active-tail scan never suggests files');
assert.ok(out.suggestions.every(
  (sug) => !sug.value.includes('Downloads')),
  'aggregate active-tail scan leaks no path');
/* Unindexed sealed segment: bounded scan fallback. */
const corpusUnindexed = path.join(tmp, 'corpus-unindexed');
fs.mkdirSync(corpusUnindexed);
for (const name of ['segment-20261223T000000.001.jsonl',
                    'segment-20261223T010000.001.jsonl']) {
  fs.copyFileSync(path.join(corpus, name),
    path.join(corpusUnindexed, name));
}
out = suggest(Object.assign({ table: 'reads',
  prefix: 'down', limit: '10' }, sealedRange), false,
  corpusUnindexed);
assert.strictEqual(out.complete, true,
  'unindexed sealed scan complete: ' +
  JSON.stringify(out));
assert.strictEqual(out.indexed_segments, 0);
assert.strictEqual(out.scanned_segments, 2);
assert.ok(out.suggestions.some((sug) =>
  sug.value === 'sync/Downloads/desktop.ini' &&
  sug.count === 5),
  'unindexed sealed exact count');
assert.strictEqual(suggest({ table: 'reads',
  prefix: 'foo:bar' }, false).error, 'bad_prefix');
assert.strictEqual(suggest({ table: 'reads',
  prefix: 'mov', limit: '21' }, false).error, 'bad_limit');
assert.strictEqual(suggest({ table: 'reads',
  prefix: 'mov', kind: 'fuzzy' }, false).error, 'bad_kind');
console.log('ok retained_suggest ranking/privacy/counts');

/* Corrupt token chunk: suggest skips the segment, exact
 * query still uses the table chunks. */
const seg1Idx = path.join(corpus,
  'segment-20261223T000000.001.jsonl.idx');
const originalIdx = fs.readFileSync(seg1Idx);
const headerEnd = originalIdx.indexOf(0x0a);
const header = JSON.parse(
  originalIdx.slice(0, headerEnd).toString('utf8'));
assert.strictEqual(header.version, 2);
assert.strictEqual(Object.keys(header.chunks).length, 29);
const tokenChunk = header.chunks['tokens.native.reads'];
const corrupted = Buffer.from(originalIdx);
corrupted[headerEnd + 1 + tokenChunk.o + 2] ^= 0xff;
fs.writeFileSync(seg1Idx, corrupted);
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false);
assert.strictEqual(out.complete, true,
  'corrupt token chunk falls back to bounded scan: ' +
  JSON.stringify(out));
assert.strictEqual(out.skipped_segments, 0);
assert.strictEqual(out.scanned_segments, 1);
assert.strictEqual(out.indexed_segments, 1);
assert.ok(out.suggestions.length > 0,
  'other segment still suggests');
differential({ table: 'reads', limit: '25', page: '1',
  sort: 'time', dir: 'asc', count: '1',
  q: 'share:media -beta' }, false,
  'corrupt token chunk exact query');
flushDifferential();
fs.writeFileSync(seg1Idx, originalIdx);
console.log('ok corrupt token chunk fallback');

/* Truncated token chunks: suggestions still answer,
 * complete=false and counts omitted. */
const corpusTrunc = path.join(tmp, 'corpus-trunc');
fs.mkdirSync(corpusTrunc);
runPhp('build', corpusTrunc, null, false,
  { DIFF_IDX_VERSION: '2', DIFF_TOKEN_TRUNCATED: '1' });
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false,
  corpusTrunc);
assert.strictEqual(out.complete, false,
  'truncated token chunk incomplete');
assert.ok(out.suggestions.length > 0);
assert.ok(out.suggestions.every((s) => !('count' in s)),
  'no counts from truncated token chunks');
console.log('ok truncated token chunk honesty');

/* v1 sidecars: exact query, no token suggestions. */
const corpusV1 = path.join(tmp, 'corpus-v1');
fs.mkdirSync(corpusV1);
runPhp('build', corpusV1, null, false,
  { DIFF_IDX_VERSION: '1' });
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false,
  corpusV1);
assert.strictEqual(out.complete, true,
  'v1 sidecar token absence falls back to scan: ' +
  JSON.stringify(out));
assert.strictEqual(out.indexed_segments, 0);
assert.strictEqual(out.scanned_segments, 2);
assert.ok(out.suggestions.length > 0);
const v1Indexed = runPhp('paged', corpusV1,
  { table: 'reads', limit: '25', page: '1', sort: 'time',
    dir: 'asc', count: '1', q: 'share:media -beta' }, false);
setIndexes(corpusV1, false);
const v1Scanned = runPhp('paged', corpusV1,
  { table: 'reads', limit: '25', page: '1', sort: 'time',
    dir: 'asc', count: '1', q: 'share:media -beta' }, false);
assert.deepStrictEqual(canon(v1Indexed), canon(v1Scanned),
  'v1 sidecar exact query');
console.log('ok v1 sidecar compatibility');

/* Token chunk v1 inside a v2 sidecar: normalized to the
 * packed form, suggestions and exact counts unchanged. */
const corpusTokV1 = path.join(tmp, 'corpus-token-v1');
fs.mkdirSync(corpusTokV1);
runPhp('build', corpusTokV1, null, false,
  { DIFF_IDX_VERSION: '2', DIFF_TOKEN_VERSION: '1' });
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false,
  corpusTokV1);
assert.strictEqual(out.complete, true,
  'v1 token chunk complete: ' + JSON.stringify(out));
assert.strictEqual(out.suggestions[0].value,
  'media/Movies/Beta.mkv');
assert.strictEqual(out.suggestions[0].count, 5);
out = suggest(Object.assign({ table: 'reads',
  prefix: 'emux', limit: '10' }, sealedRange), false,
  corpusTokV1);
assert.ok(out.suggestions.some(
  (s) => s.value.includes('Alpha Remux')),
  'v1 token chunk substring suggestion');
console.log('ok v1 token chunk compatibility');

/* Corrupt token chunk v2 shapes: unknown version loses
 * the segment; an undecodable packed column marks the
 * answer incomplete without losing other segments or
 * exact query. */
const crcTable = [];
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[i] = c >>> 0;
}
function crc32b(buf) {
  let c = 0xffffffff;
  for (const byte of buf) {
    c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  return ((c ^ 0xffffffff) >>> 0).toString(16)
    .padStart(8, '0');
}
function rewriteChunk(idxPath, key, mutate) {
  const original = fs.readFileSync(idxPath);
  const headerEnd = original.indexOf(0x0a);
  const hdr = JSON.parse(
    original.slice(0, headerEnd).toString('utf8'));
  const payload = original.slice(headerEnd + 1);
  const parts = [];
  let offset = 0;
  for (const [name, chunk] of Object.entries(hdr.chunks)) {
    if (chunk.same) continue;
    let raw = payload.slice(chunk.o, chunk.o + chunk.l);
    if (name === key) {
      const obj = JSON.parse(zlib.gunzipSync(raw)
        .toString('utf8'));
      mutate(obj);
      raw = zlib.gzipSync(JSON.stringify(obj));
    }
    hdr.chunks[name] = { o: offset, l: raw.length,
                         crc32b: crc32b(raw) };
    parts.push(raw);
    offset += raw.length;
  }
  hdr.payload_bytes = offset;
  fs.writeFileSync(idxPath, Buffer.concat([
    Buffer.from(JSON.stringify(hdr) + '\n'), ...parts]));
  return original;
}
rewriteChunk(seg1Idx, 'tokens.native.reads',
  (obj) => { obj.v = 3; });
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false);
assert.strictEqual(out.complete, true,
  'unknown token chunk version falls back to scan: ' +
  JSON.stringify(out));
assert.strictEqual(out.skipped_segments, 0);
assert.strictEqual(out.scanned_segments, 1);
assert.strictEqual(out.indexed_segments, 1);
assert.ok(out.suggestions[0].count > 0);
const exactAfterBadToken = runPhp('paged', corpus,
  { table: 'reads', limit: '25', page: '1', sort: 'time',
    dir: 'asc', count: '1', q: 'share:media -beta' }, false);
assert.strictEqual(exactAfterBadToken.ok, true,
  'exact query unaffected by bad token chunk');
fs.writeFileSync(seg1Idx, originalIdx);
rewriteChunk(seg1Idx, 'tokens.native.reads', (obj) => {
  obj.entries.value = obj.entries.value
    .replace(/[^=]/g, '!');
});
out = suggest(Object.assign({ table: 'reads',
  prefix: 'mov', limit: '10' }, sealedRange), false);
assert.strictEqual(out.complete, true,
  'undecodable packed column falls back to scan: ' +
  JSON.stringify(out));
assert.strictEqual(out.indexed_segments, 1);
assert.strictEqual(out.scanned_segments, 1);
assert.strictEqual(out.skipped_segments, 0);
assert.ok(out.suggestions.length > 0);
assert.ok(out.suggestions[0].count > 0,
  'exact counts after corrupt-column scan fallback');
fs.writeFileSync(seg1Idx, originalIdx);
console.log('ok corrupt token chunk v2 fallback');

/* Sparse records: absent disk = zero that capture. Series
 * denominator is total record window per bucket and zero
 * points are reconstructed; mixed sparse/legacy agree. */
{
  const corpusSparse = path.join(tmp, 'corpus-sparse');
  fs.mkdirSync(corpusSparse);
  for (const name of fs.readdirSync(corpus)) {
    if (!name.endsWith('.jsonl')) continue;
    const lines = fs.readFileSync(path.join(corpus, name),
      'utf8').trim().split('\n').map((line) => {
        const rec = JSON.parse(line);
        rec.disks = (rec.disks || []).filter(
          (d) => d.device === 'disk1');
        delete rec.processes;
        return JSON.stringify(rec);
      });
    fs.writeFileSync(path.join(corpusSparse, name),
      lines.join('\n') + '\n');
  }
  const series = runPhp('series', corpusSparse,
    { from: String(base), to: String(base + 4000),
      buckets: '60' }, false);
  assert.strictEqual(series.ok, true);
  const disk1 = series.series.find((x) => x.disk === 'disk1');
  assert.ok(disk1, 'sparse series keeps active disk');
  assert.strictEqual(series.series.length, 1,
    'absent disks create no series rows');
  assert.ok(disk1.points.length >= 2);
  assert.ok(disk1.samples >= 5,
    'samples count records, not present rows');
  const out = suggest(Object.assign({ table: 'reads',
    prefix: 'down', limit: '10' }, sealedRange), false,
    corpusSparse);
  assert.ok(out.suggestions.some(
    (sug) => sug.value === 'sync/Downloads/desktop.ini'),
    'sparse segment suggest still works');
  console.log('ok sparse series/suggest reconstruction');
}

/* Synthetic suggest benchmark: 46 sealed segments x
 * 1000 records / 4000 reads with 4000 unique paths per
 * segment, plus an active tail outside the range. Only
 * the chunks suggest reads are real (records + reads
 * token chunk); the rest are directory-valid dummies.
 * Coverage inside the 240 ms internal budget is the
 * assertion; wall time (incl. PHP startup) is logged. */
function benchPack(values, width) {
  const buf = Buffer.alloc(values.length * width);
  values.forEach((v, i) => {
    if (width === 1) buf.writeUInt8(v, i);
    else if (width === 2) buf.writeUInt16LE(v, i * 2);
    else buf.writeUInt32LE(v, i * 4);
  });
  return buf.toString('base64');
}
function benchStamp(epoch) {
  const d = new Date(epoch * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) + 'T' + p(d.getUTCHours()) +
    p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}
function benchTokenChunk(segIndex) {
  const fields = ['disks', 'rel', 'share', 'sources'];
  const paths = [];
  for (let i = 0; i < 4000; i++) {
    paths.push('media/Movies/Movie' +
      String(segIndex).padStart(2, '0') + 'x' +
      String(i).padStart(4, '0') + '.mkv');
  }
  const values = paths.concat(['disk1', 'media', 'plex'])
    .sort();
  const valuePos = new Map(values.map((v, i) => [v, i]));
  const valueLens = values.map((v) => v.length);
  const tokenSet = new Set(['media', 'movies', 'mkv',
    'disk1', 'plex']);
  const rawEntries = [];
  paths.forEach((value, i) => {
    const unique = 'movie' +
      String(segIndex).padStart(2, '0') + 'x' +
      String(i).padStart(4, '0');
    const tokens = [[value.toLowerCase(), 1],
      ['media', 0], ['movies', 0], [unique, 0],
      ['mkv', 0], [unique + '.mkv', 0]];
    for (const [token, kind] of tokens) {
      tokenSet.add(token);
      rawEntries.push([token, 1, valuePos.get(value), kind,
        1, Math.floor(i / 4)]);
    }
  });
  rawEntries.push(['media', 2, valuePos.get('media'), 2,
    4000, 999]);
  rawEntries.push(['disk1', 0, valuePos.get('disk1'), 2,
    4000, 999]);
  rawEntries.push(['plex', 3, valuePos.get('plex'), 2,
    4000, 999]);
  const tokens = [...tokenSet].sort();
  const tokenPos = new Map(tokens.map((t, i) => [t, i]));
  const entries = rawEntries.map((e) =>
    [tokenPos.get(e[0]), e[1], e[2], e[3], e[4], e[5]]);
  entries.sort((a, b) => a[0] - b[0] || b[4] - a[4] ||
    b[5] - a[5] || valueLens[a[2]] - valueLens[b[2]] ||
    a[2] - b[2] || a[1] - b[1] || a[3] - b[3]);
  const col = (idx) => entries.map((e) => e[idx]);
  return {
    v: 2, fields, tokens: tokens.join('\n'),
    values: values.join('\n'),
    entries: {
      n: entries.length,
      token: benchPack(col(0), 2),
      field: benchPack(col(1), 1),
      value: benchPack(col(2), 2),
      kind: benchPack(col(3), 1),
      count: benchPack(col(4), 2),
      last: benchPack(entries.map((e) => e[5] + 1), 2)
    },
    truncated: false
  };
}
function benchRecordsChunk(segIndex, segStart) {
  const n = 1000;
  const range = [...Array(n).keys()];
  const corr = range.map((i) => benchStamp(segStart) +
    'Z-ab12-' + String(segIndex * 1000 + i + 1)
      .padStart(10, '0'));
  const dictCol = (dict, ids, width) => ({
    d: dict, v: benchPack(ids, width) });
  const windowBuf = Buffer.alloc(n * 8);
  const seqBuf = Buffer.alloc(n * 8);
  range.forEach((i) => {
    windowBuf.writeDoubleLE(2.0, i * 8);
    seqBuf.writeBigUInt64LE(BigInt(i + 1), i * 8);
  });
  return {
    n,
    offset: benchPack(range.map((i) => i * 1024), 4),
    len: benchPack(range.map(() => 1024), 4),
    time_sec: benchPack(range.map((i) => segStart + i * 3), 4),
    time_nanos: benchPack(range.map(() => 0), 4),
    window_sec: windowBuf.toString('base64'),
    sequence: seqBuf.toString('base64'),
    aggregate: benchPack(range.map(() => 0), 1),
    correlation: dictCol(corr, range, 2),
    boot: dictCol(['2026-12-20T00:00:00Z'],
      range.map(() => 0), 1),
    window_start: dictCol(['2026-12-23T00:00:00Z'],
      range.map(() => 0), 1),
    window_end: dictCol(['2026-12-23T00:00:00Z'],
      range.map(() => 0), 1)
  };
}
const benchDir = path.join(tmp, 'corpus-bench');
fs.mkdirSync(benchDir);
{
  const tables = ['reads', 'writes', 'metadata', 'processes',
    'smb', 'overflow', 'disks'];
  const dummy = zlib.gzipSync('{}');
  const emptyToken = zlib.gzipSync(JSON.stringify({
    v: 2, fields: [], tokens: '', values: '',
    entries: { n: 0, token: '', field: '', value: '',
               kind: '', count: '', last: '' },
    truncated: false }));
  const counts = { native: {}, aggregate: {} };
  for (const table of tables) {
    counts.native[table] = table === 'reads' ? 4000 : 0;
    counts.aggregate[table] = counts.native[table];
  }
  for (let segIndex = 0; segIndex <= 46; segIndex++) {
    const segStart = base + segIndex * 3600;
    const name = 'segment-' + benchStamp(segStart) +
      '.001.jsonl';
    const segPath = path.join(benchDir, name);
    fs.writeFileSync(segPath, '');
    fs.truncateSync(segPath, 1048576);
    const mtime = segStart + 3599;
    fs.utimesSync(segPath, mtime, mtime);
    if (segIndex === 46) continue; // active tail
    const chunks = {};
    chunks.records = zlib.gzipSync(JSON.stringify(
      benchRecordsChunk(segIndex, segStart)));
    for (const table of tables) {
      chunks['native.' + table] = dummy;
      chunks['aggregate.' + table] =
        { same: 'native.' + table };
    }
    for (const table of tables) {
      chunks['tokens.native.' + table] =
        table === 'reads'
          ? zlib.gzipSync(JSON.stringify(
              benchTokenChunk(segIndex)))
          : emptyToken;
      chunks['tokens.aggregate.' + table] =
        { same: 'tokens.native.' + table };
    }
    const directory = {};
    const parts = [];
    let offset = 0;
    for (const [key, chunk] of Object.entries(chunks)) {
      if (chunk.same) {
        directory[key] = chunk;
        continue;
      }
      directory[key] = { o: offset, l: chunk.length,
                         crc32b: crc32b(chunk) };
      parts.push(chunk);
      offset += chunk.length;
    }
    const hdr = {
      magic: 'IOLENSIDX', version: 2, segment: name,
      segment_size: 1048576, segment_mtime: mtime,
      record_count: 1000, payload_bytes: offset,
      payload_encoding: 'gzip-chunks', chunks: directory,
      counts
    };
    fs.writeFileSync(segPath + '.idx', Buffer.concat([
      Buffer.from(JSON.stringify(hdr) + '\n'), ...parts]));
  }
}
const benchRange = { from: String(base),
  to: String(base + 46 * 3600 - 1) };
function benchSuggest(post, label) {
  const started = Date.now();
  const result = suggest(
    Object.assign({}, post, benchRange), false, benchDir);
  const ms = Date.now() - started;
  console.log('bench ' + label + ': ' + ms + 'ms wall, ' +
    'indexed=' + result.indexed_segments +
    ' skipped=' + result.skipped_segments +
    ' complete=' + result.complete +
    ' suggestions=' + result.suggestions.length);
  assert.ok(ms < 5000, label + ' wall time sane');
  return result;
}
out = benchSuggest({ table: 'reads', prefix: 'mov',
  limit: '10' }, 'prefix mov 46x4000 paths');
assert.strictEqual(out.indexed_segments, 46,
  'prefix covers all sealed segments in budget');
assert.strictEqual(out.skipped_segments, 0);
assert.strictEqual(out.complete, false,
  'entry cap truncation is honest');
assert.strictEqual(out.suggestions.length, 10);
assert.strictEqual(out.suggestions[0].value,
  'media/Movies/Movie45x0000.mkv');
assert.ok(out.suggestions.every((s) => !('count' in s)),
  'no counts when cap-truncated / many segments');
out = benchSuggest({ table: 'reads', prefix: 'zzzq',
  limit: '10' }, 'substring absent');
assert.strictEqual(out.indexed_segments, 46);
assert.strictEqual(out.suggestions.length, 0);
assert.strictEqual(out.complete, true,
  'absent substring over sealed range is complete');
out = benchSuggest({ table: 'reads', prefix: 'ovie',
  limit: '10' }, 'substring ovie');
assert.strictEqual(out.indexed_segments, 46);
assert.ok(out.suggestions.length > 0);
assert.strictEqual(out.complete, false,
  'substring token/entry caps are honest');
out = benchSuggest({ table: 'reads', kind: 'correlation',
  prefix: benchStamp(base + 45 * 3600) +
    'Z-ab12-0000045001',
  limit: '10' }, 'correlation one record');
assert.strictEqual(out.indexed_segments, 46,
  'correlation covers all sealed segments in budget');
assert.strictEqual(out.suggestions.length, 1);
assert.strictEqual(out.complete, false,
  'counts omitted over many segments');
assert.ok(!('count' in out.suggestions[0]));
console.log('ok synthetic suggest benchmark coverage');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('history-search-php tests passed');
