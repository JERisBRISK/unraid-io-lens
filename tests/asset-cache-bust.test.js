/* Asset cache-busting: same-version builds must not reuse a
 * previous build's io-lens.js/css URL. Regression for
 * 2026-12-28, when iOS Safari kept serving pre-touch-pivot JS
 * because ?v=<version> repeated across feature builds and the
 * package normalizes file mtimes. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pluginDir = path.join(root,
  'source/usr/local/emhttp/plugins/io.lens');
const pages = ['IOLens.page', 'IOLensDashboard.page',
  'IOLensMain.page'];

for (const name of pages) {
  const page = fs.readFileSync(path.join(pluginDir, name), 'utf8');
  assert.match(page, /asset-version\.txt/,
    `${name} reads the per-build asset stamp`);
  assert.match(page, /hash_file\('sha256'/,
    `${name} falls back to a runtime content hash`);
  assert.match(page, /preg_match\('\/\^\[A-Za-z0-9\._-\]\{1,128\}\$\/'/,
    `${name} validates the stamp before putting it in a URL`);
  assert.match(page,
    /io-lens\.css<\?= \$iolCssV \?>/,
    `${name} cache-busts CSS per build/content`);
  assert.match(page,
    /io-lens\.js<\?= \$iolJsV \?>/,
    `${name} cache-busts JS per build/content`);
  assert.doesNotMatch(page,
    /\?v=' \. rawurlencode\(\$iolVersion\)/,
    `${name} must not cache-bust by version alone`);
  assert.doesNotMatch(page, /io-lens\.(?:js|css)"/,
    `${name} has no un-busted asset URL`);
}

/* Buttons page is inline-only: it must not load external
 * assets at all, so there is nothing to cache-bust there. */
const buttons = fs.readFileSync(
  path.join(pluginDir, 'IOLensButtons.page'), 'utf8');
assert.doesNotMatch(buttons,
  /(?:src|href)="[^"]*io-lens\.(?:js|css)/,
  'Buttons page stays inline-only');

const build = fs.readFileSync(
  path.join(root, 'scripts/build-package.sh'), 'utf8');
assert.match(build, /asset-version\.txt/,
  'build stamps asset-version.txt into the package');
assert.match(build, /date -u \+%Y%m%d%H%M%S/,
  'stamp includes build time (unique per build)');
assert.match(build, /\$\$.*\$RANDOM|\$RANDOM.*\$\$/,
  'stamp includes PID/random (unique within a second)');
assert.match(build, /sha256sum "\$IOLENS_PLUGIN_DIR\/io-lens\.js"/,
  'stamp includes the JS content hash');
assert.match(build, /sha256sum "\$IOLENS_PLUGIN_DIR\/io-lens\.css"/,
  'stamp includes the CSS content hash');

console.log('asset-cache-bust: all ok');
