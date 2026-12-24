/* Built-in color preset consistency: io-lens.js dropdown data
 * and config.php whitelist must agree exactly, including the
 * Christmas / UW / Seahawks / WWU / Evergreen variants. */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const js = fs.readFileSync(path.join(root,
  'source/usr/local/emhttp/plugins/io.lens/io-lens.js'), 'utf8');
const php = fs.readFileSync(path.join(root,
  'source/usr/local/emhttp/plugins/io.lens/config.php'), 'utf8');

const jsPresets = {};
for (const m of js.matchAll(
    /^\s*(?:'([^']+)'|([a-z]+)):\s*\{\s*label: '([^']+)',\s*read:\s*(null|'#[0-9a-f]{6}'),\s*write:\s*(null|'#[0-9a-f]{6}')/gm)) {
  jsPresets[m[1] || m[2]] = {
    label: m[3],
    read: m[4] === 'null' ? null : m[4].slice(1, -1),
    write: m[5] === 'null' ? null : m[5].slice(1, -1),
  };
}
const phpPresets = {};
for (const m of php.matchAll(
    /^\s*'([^']+)'\s*=> \[(null|'#[0-9a-f]{6}'), (null|'#[0-9a-f]{6}')\]/gm)) {
  phpPresets[m[1]] = [
    m[2] === 'null' ? null : m[2].slice(1, -1),
    m[3] === 'null' ? null : m[3].slice(1, -1),
  ];
}

assert.deepStrictEqual(Object.keys(jsPresets).sort(),
  Object.keys(phpPresets).sort(),
  'JS presets and PHP whitelist ids agree');
for (const [id, preset] of Object.entries(jsPresets)) {
  assert.deepStrictEqual([preset.read, preset.write], phpPresets[id],
    `${id} colors agree in JS and PHP`);
  assert.ok(preset.label.length > 0, `${id} has a label`);
}

const expected = {
  christmas: ['#159947', '#d62828'],
  'christmas-reversed': ['#d62828', '#159947'],
  uw: ['#4b2e83', '#b7a57a'],
  'uw-reversed': ['#b7a57a', '#4b2e83'],
  'seahawks-action-navy': ['#69be28', '#002244'],
  'seahawks-navy-action': ['#002244', '#69be28'],
  'seahawks-action-gray': ['#69be28', '#a5acaf'],
  'seahawks-gray-action': ['#a5acaf', '#69be28'],
  'seahawks-navy-gray': ['#002244', '#a5acaf'],
  'seahawks-gray-navy': ['#a5acaf', '#002244'],
  'wwu-light-blue': ['#5387bd', '#00285e'],
  'wwu-blue-light': ['#00285e', '#5387bd'],
  'wwu-gray-blue': ['#c2c4c6', '#00285e'],
  'wwu-blue-gray': ['#00285e', '#c2c4c6'],
  'wwu-white-blue': ['#ffffff', '#00285e'],
  'wwu-blue-white': ['#00285e', '#ffffff'],
  'wwu-light-gray': ['#5387bd', '#c2c4c6'],
  'wwu-gray-light': ['#c2c4c6', '#5387bd'],
  evergreen: ['#006838', '#ffffff'],
  'evergreen-reversed': ['#ffffff', '#006838'],
};
for (const [id, pair] of Object.entries(expected)) {
  assert.deepStrictEqual(
    [jsPresets[id].read, jsPresets[id].write], pair, id);
}
assert.match(jsPresets.uw.label, /University of Washington/);
assert.match(jsPresets['seahawks-action-navy'].label,
  /Action Green \/ College Navy/);
assert.match(jsPresets['wwu-light-blue'].label,
  /Western Washington University.*Viking Light Blue/);
assert.match(jsPresets.evergreen.label, /Evergreen State College/);

/* Exact official colors stay as fills/lines; small text uses
 * the existing contrast-derived --iol-*-text variables. */
assert.match(js, /--iol-read-text.*textColor\(colors\.read/);
assert.match(js, /--iol-write-text.*textColor\(colors\.write/);
assert.match(js, /contrast\(cand, bg\) >= 4\.5/);

console.log('color-presets: all ok');
