#!/usr/bin/env node
/*
 * Capture the README/forum screenshots from the synthetic preview.
 *
 * Dependency-free: Node 22+ built-ins only (child_process and
 * the global WebSocket speaking Chrome DevTools Protocol
 * directly). Repo files are served to the page through CDP
 * Fetch interception on a synthetic origin, so capture needs
 * no local HTTP server (some Chromium builds block localhost
 * navigation) and no npm install or Playwright.
 *
 *   node scripts/capture-screenshots.mjs
 *   CHROMIUM_PATH=/path/to/chrome node scripts/capture-screenshots.mjs
 *   node scripts/capture-screenshots.mjs --out-dir /tmp/shots
 *
 * The preview scene is preview/index.html?action=1&disk=disk2
 * (invented filenames, TEST-NET 192.0.2.25, user alex,
 * media/sync/backups shares, extended history on a synthetic
 * cache pool). The clock is frozen and the timezone pinned so
 * repeated runs draw the same timestamps, ranges, and graphs.
 * Nothing here touches a real Unraid server or real data.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, constants, existsSync, readFileSync,
  mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, resolve, sep }
  from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXED_DATE_ISO = '2026-12-23T16:46:05.000Z';
const VIEWPORT = { width: 1440, height: 1000 };

function parseArgs(argv) {
  const opts = {
    outDir: join(repoRoot, 'docs', 'screenshots'),
    chromium: process.env.CHROMIUM_PATH || '',
    date: FIXED_DATE_ISO,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/capture-screenshots.mjs ' +
        '[--out-dir DIR] [--chromium PATH] [--date ISO]\n' +
        'Env: CHROMIUM_PATH overrides Chromium discovery.');
      process.exit(0);
    } else if (arg === '--out-dir') {
      opts.outDir = resolve(argv[++i] || '');
    } else if (arg === '--chromium') {
      opts.chromium = argv[++i] || '';
    } else if (arg === '--date') {
      opts.date = argv[++i] || '';
    } else {
      throw new Error(`unknown argument: ${arg} (try --help)`);
    }
  }
  if (!Number.isFinite(Date.parse(opts.date))) {
    throw new Error(`--date is not a valid date: ${opts.date}`);
  }
  return opts;
}

function findChromium(explicit) {
  const candidates = explicit ? [explicit] : [
    process.env.CHROMIUM_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_PATH,
    '/opt/meta-chromium/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  throw new Error(
    'No Chromium found. Set CHROMIUM_PATH=/path/to/chrome ' +
    `(tried: ${candidates.join(', ')})`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
};

/* Minimal CDP client over the global WebSocket (Node 22+). */
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolvePromise, reject) => {
      this.ws.addEventListener('open', resolvePromise,
        { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: ok, reject: fail } =
          this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          fail(new Error(
            `CDP error: ${JSON.stringify(msg.error)}`));
        } else {
          ok(msg.result || {});
        }
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) {
          fn(msg.params || {}, msg.sessionId);
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, []);
    }
    this.listeners.get(method).push(fn);
  }

  async send(method, params = {}, sessionId) {
    await this.ready;
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

function launchChromium(executable, userDataDir) {
  /* Some bundled Chromium builds refuse to start without a
     WebGL domain-policy file + SHA-256 switch pair. Passing an
     allow-all policy from a temp file is harmless on stock
     Chromium (unknown switches are ignored) and required on
     those builds. */
  const policy = 'hatch-webgl-all-origins-v1\n';
  const policyPath = join(userDataDir, 'webgl-policy.txt');
  writeFileSync(policyPath, policy);
  const policySha = createHash('sha256').update(policy)
    .digest('hex');
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-sandbox',
    '--hide-scrollbars',
    '--mute-audio',
    '--force-device-scale-factor=1',
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    `--hatch-webgl-allowed-domains-file=${policyPath}`,
    `--hatch-webgl-allowed-domains-sha256=${policySha}`,
    'about:blank',
  ];
  const child = spawn(executable, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolvePromise, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(
        'Chromium did not report a DevTools endpoint within ' +
        `30s. stderr so far:\n${stderr}`));
    }, 30000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = stderr.match(
        /DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolvePromise({ child, wsUrl: match[1] });
      }
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(
        `Chromium exited early (code ${code}).\n${stderr}`));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const chromium = findChromium(opts.chromium);
  mkdirSync(opts.outDir, { recursive: true });
  const userDataDir = mkdtempSync(
    join(tmpdir(), `iolens-shots-${randomUUID()}-`));
  let child = null;
  let cdp = null;
  try {
    const launched = await launchChromium(chromium, userDataDir);
    child = launched.child;
    cdp = new Cdp(launched.wsUrl);
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget',
      { url: 'about:blank' });
    const { sessionId } = await cdp.send(
      'Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) =>
      cdp.send(method, params, sessionId);

    const pageErrors = [];
    cdp.on('Runtime.exceptionThrown', (params, sid) => {
      if (sid !== sessionId) return;
      const detail = params.exceptionDetails || {};
      pageErrors.push(detail.text ||
        (detail.exception && detail.exception.description) ||
        'unknown page exception');
    });

    await send('Page.enable');
    await send('Runtime.enable');
    /* Serve repo files on a synthetic origin via CDP Fetch
       interception. This avoids localhost navigation (blocked
       in some bundled Chromium builds) while keeping relative
       CSS/JS/JSON URLs exactly as the preview expects. */
    cdp.on('Fetch.requestPaused', async (params, sid) => {
      if (sid !== sessionId) return;
      const requestId = params.requestId;
      try {
        const url = new URL(params.request.url);
        const rel = normalize(decodeURIComponent(url.pathname))
          .replace(/^[/\\]+/, '');
        const file = resolve(repoRoot, rel);
        if (url.hostname !== 'iolens.preview' ||
            (file !== repoRoot &&
             !file.startsWith(repoRoot + sep)) ||
            !existsSync(file) || !statSync(file).isFile()) {
          await send('Fetch.fulfillRequest', {
            requestId, responseCode: 404,
            responseHeaders: [{ name: 'Content-Type',
              value: 'text/plain; charset=utf-8' }],
            body: Buffer.from('not found').toString('base64'),
          });
          return;
        }
        await send('Fetch.fulfillRequest', {
          requestId, responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type',
              value: MIME[extname(file)] ||
                'application/octet-stream' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: readFileSync(file).toString('base64'),
        });
      } catch {
        try {
          await send('Fetch.failRequest', {
            requestId, errorReason: 'Failed',
          });
        } catch { /* page already gone */ }
      }
    });
    await send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    });
    await send('Emulation.setDeviceMetricsOverride', {
      width: VIEWPORT.width, height: VIEWPORT.height,
      deviceScaleFactor: 1, mobile: false,
    });
    try {
      await send('Emulation.setTimezoneOverride',
        { timezoneId: 'America/Los_Angeles' });
    } catch { /* older Chromium: timestamps still frozen */ }
    try {
      await send('Emulation.setLocaleOverride',
        { locale: 'en-US' });
    } catch { /* optional */ }

    const fixedMs = Date.parse(opts.date);
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (() => {
          const RealDate = Date;
          const FIXED = ${fixedMs};
          class FixedDate extends RealDate {
            constructor(...args) {
              super(...(args.length ? args : [FIXED]));
            }
            static now() { return FIXED; }
          }
          window.Date = FixedDate;
          try { localStorage.clear(); } catch (e) {}
          const style = document.createElement('style');
          style.textContent =
            '*{animation:none!important;transition:none!important;' +
            'caret-color:transparent!important}';
          document.addEventListener('DOMContentLoaded', () => {
            document.head.appendChild(style);
          });
        })();`,
    });

    const evaluate = async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error('page evaluate failed: ' +
          JSON.stringify(result.exceptionDetails));
      }
      return result.result ? result.result.value : undefined;
    };

    const waitFor = async (expression, description,
      timeoutMs = 30000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await evaluate(`!!(${expression})`)) return;
        if (Date.now() >= deadline) {
          let detail = '';
          try {
            detail = await evaluate(
              'location.href + "\n" +' +
              'document.body.innerText.slice(0, 1200)');
          } catch { /* keep the timeout error */ }
          throw new Error(
            `timed out waiting for ${description}` +
            (pageErrors.length
              ? `\npage errors: ${pageErrors.join('; ')}` : '') +
            (detail ? `\npage text:\n${detail}` : ''));
        }
        await sleep(200);
      }
    };

    const url = 'http://iolens.preview' +
      '/preview/index.html?action=1&disk=disk2&snapdelay=20000';
    await send('Page.navigate', { url });
    await waitFor(
      `document.querySelector('#iolens-tile') &&
       document.querySelector('#iolens-tile').textContent
         .includes('disk2')`,
      'dashboard tile to render');
    await waitFor(
      `document.querySelector('#iol-history-body') &&
       document.body.textContent.includes('History · RAM last hour')`,
      'extended-history state to render');
    await evaluate('document.fonts ? document.fonts.ready.then(() => true) : true');
    await sleep(600);

    /* Synthetic-data guard: refuse to write shots if anything
       that looks like a real identity or LAN address rendered. */
    const bodyText = await evaluate('document.body.innerText');
    for (const required of ['192.0.2.25', 'alex', 'media',
      'sync', 'backups', 'vpreview']) {
      if (!bodyText.includes(required)) {
        throw new Error(
          `synthetic scene is missing expected text: ${required}`);
      }
    }
    const forbidden = [
      /jeremy|anderson|erebor/i,
      /\b192\.168\.\d+\.\d+\b/,
      /\b10\.\d+\.\d+\.\d+\b/,
      /\b172\.(1[6-9]|2\d|3[01])\.\d+\.\d+\b/,
      /[\w.+-]+@[\w-]+\.[\w.]+/,
    ];
    for (const pattern of forbidden) {
      if (pattern.test(bodyText)) {
        throw new Error(
          `refusing to capture: page text matches ${pattern}`);
      }
    }

    const scrollTo = async (selector) => {
      const found = await evaluate(`(() => {
        const node = document.querySelector(
          ${JSON.stringify(selector)});
        if (!node) return false;
        node.scrollIntoView({ block: 'start' });
        window.scrollBy(0, -12);
        return true;
      })()`);
      if (!found) throw new Error(`selector not found: ${selector}`);
      await sleep(450);
    };

    const capture = async (name, rectExpression,
      { beyondViewport = true } = {}) => {
      const rect = await evaluate(rectExpression);
      if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
        throw new Error(`empty clip for ${name}: ` +
          JSON.stringify(rect));
      }
      const scale = Math.min(1,
        15000 / rect.width, 15000 / rect.height);
      const shot = await send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: beyondViewport,
        clip: {
          x: Math.max(0, rect.x), y: Math.max(0, rect.y),
          width: rect.width, height: rect.height, scale,
        },
      });
      const file = join(opts.outDir, name);
      writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(
        `${name}  ${Math.round(rect.width * scale)}x` +
        `${Math.round(rect.height * scale)}  -> ${file}`);
    };

    const elementRect = (selector) => `(() => {
      const node = document.querySelector(
        ${JSON.stringify(selector)});
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x + window.scrollX, y: r.y + window.scrollY,
        width: r.width, height: r.height };
    })()`;

    /* Section union: heading + provenance line + body share a
       data-iol-section id in the shipped UI. */
    const sectionRect = (id) => `(() => {
      const nodes = document.querySelectorAll(
        '[data-iol-section="${id}"]');
      if (!nodes.length) return null;
      let x = Infinity, y = Infinity, right = -Infinity,
        bottom = -Infinity;
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect();
        if (!r.width && !r.height) return;
        x = Math.min(x, r.x); y = Math.min(y, r.y);
        right = Math.max(right, r.right);
        bottom = Math.max(bottom, r.bottom);
      });
      return { x: x + window.scrollX - 6,
        y: y + window.scrollY - 6,
        width: right - x + 12, height: bottom - y + 12 };
    })()`;

    const unionRect = (selectors) => `(() => {
      let x = Infinity, y = Infinity, right = -Infinity,
        bottom = -Infinity;
      for (const selector of ${JSON.stringify(selectors)}) {
        const node = document.querySelector(selector);
        if (!node) return null;
        const r = node.getBoundingClientRect();
        x = Math.min(x, r.x); y = Math.min(y, r.y);
        right = Math.max(right, r.right);
        bottom = Math.max(bottom, r.bottom);
      }
      return { x: x + window.scrollX - 6,
        y: y + window.scrollY - 6,
        width: right - x + 12, height: bottom - y + 12 };
    })()`;

    /* 0. Snapshots loading: reserved full domain +
       placeholder while the Extended series is delayed
       (snapdelay), proving no RAM-only snap on load. */
    await scrollTo('#iol-snapshots');
    await waitFor(
      `document.querySelector('.iol-snap-graph') &&
       document.querySelector('.iol-snap-graph')
         .getAttribute('data-extended-state') === 'loading'`,
      'snapshots loading placeholder');
    await capture('snapshots-loading.png',
      sectionRect('iol-snapshots'));

    /* 1. Dashboard tile */
    await scrollTo('.preview-tile');
    await capture('dashboard-tile.png',
      elementRect('.preview-tile'));

    /* 2. Disks + graph */
    await scrollTo('#iol-disks');
    await waitFor(
      `document.querySelector('#iol-disks-body .iol-graph-svg')`,
      'disk graph SVG');
    await capture('disks-graph.png', sectionRect('iol-disks'));

    /* 3. By disk (disk2 expanded via ?disk=disk2) */
    await scrollTo('#iol-by-disk');
    await waitFor(
      `document.querySelector('#iol-by-disk-body')
         .textContent.includes('harbor-lights') ||
       document.querySelector('#iol-by-disk-body')
         .textContent.includes('Harbor')`,
      'by-disk rows');
    await capture('by-disk.png', sectionRect('iol-by-disk'));

    /* 4. SMB open files */
    await scrollTo('#iol-smb');
    await waitFor(
      `document.querySelector('#iol-smb-body')
         .textContent.includes('192.0.2.25')`,
      'SMB rows');
    await capture('smb-open-files.png', sectionRect('iol-smb'));

    /* 5. Diagnostics with last-60m graphs */
    await scrollTo('#iol-diagnostics');
    await waitFor(
      `document.querySelector('#iol-diagnostics-body')
         .textContent.includes('Fanotify counters') &&
       document.querySelector('#iol-diagnostics-body')
         .textContent.includes('Events by mount') &&
       document.querySelector('#iol-diagnostics-body')
         .textContent.includes('Metadata events')`,
      'diagnostics graphs');
    await capture('diagnostics.png',
      sectionRect('iol-diagnostics'));

    /* 5b. Snapshots timeline (after Settings, above Disks).
       Select Seahawks College Navy / Action Green first: the
       synthetic shot pins dark-theme graph contrast adjustment
       for RAM read (navy hue, visible lightness) while Extended
       History remains greytones. */
    await evaluate(`(() => {
      const sel = [...document.querySelectorAll('#iol-settings-body select')]
        .find((s) => [...s.options].some(
          (o) => o.value === 'seahawks-navy-action'));
      if (!sel) return false;
      sel.value = 'seahawks-navy-action';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(
      `[...document.querySelectorAll('#iol-settings-body select')]
         .some((s) => s.value === 'seahawks-navy-action')`,
      'Seahawks navy/action color preset selected');
    await sleep(1600); /* let the Colors saved toast clear */
    await scrollTo('#iol-snapshots');
    await waitFor(
      `document.querySelector('.iol-snap-graph') &&
       document.querySelector('.iol-snap-graph')
         .getAttribute('data-extended-state') === 'ready' &&
       document.querySelector('.iol-snap-graph')
         .getAttribute('data-axis') === 'broken'`,
      'snapshots broken-axis timeline', 60000);
    await sleep(350);
    await capture('snapshots.png', sectionRect('iol-snapshots'));
    await evaluate(`(() => {
      const sel = [...document.querySelectorAll('#iol-settings-body select')]
        .find((s) => [...s.options].some(
          (o) => o.value === 'purpleteal'));
      if (!sel) return false;
      sel.value = 'purpleteal';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(1600); /* let the Colors saved toast clear */

    /* 6. History explorer (default RAM 1H). Scrolling into view is
       what triggers the auto-query, like a real user. */
    await scrollTo('#iol-history');
    await waitFor(
      `document.querySelector('.iol-retained-status') &&
       /rows · \\d+ matching/.test(
         document.querySelector('.iol-retained-status')
           .textContent) &&
       document.querySelectorAll(
         '.iol-retained-table tbody tr').length >= 10`,
      'history query rows');
    await waitFor(
      `document.querySelector('.iol-retained-graph-status') &&
       document.querySelector('.iol-retained-graph-status')
         .textContent.includes('complete range')`,
      'history disk graph');
    await scrollTo('#iol-history');
    await capture('history.png',
      sectionRect('iol-history'));

    /* 6a. History search word-wheel: type a field-scoped
       multi-term query, let retained_suggest answer from the
       synthetic dictionary, highlight the first suggestion.
       Rows show field labels + exact counts; the footer is
       the complete=false (recent/unindexed) note. */
    const typed = await evaluate(`(() => {
      const input = document.querySelector(
        'input[aria-label="Search history"]');
      if (!input) return false;
      input.focus();
      input.value = 'share:media har';
      input.setSelectionRange(input.value.length,
        input.value.length);
      input.dispatchEvent(new Event('input',
        { bubbles: true }));
      return true;
    })()`);
    if (!typed) throw new Error('history search input not found');
    await waitFor(
      `document.querySelectorAll(
         '#iol-retained-suggest-search [role="option"]')
         .length >= 3 &&
       document.querySelector('.iol-retained-suggest-note')
         .textContent.includes('unindexed')`,
      'word-wheel suggestions with incomplete note');
    await evaluate(`(() => {
      const input = document.querySelector(
        'input[aria-label="Search history"]');
      input.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'ArrowDown', bubbles: true,
          cancelable: true }));
      return input.getAttribute('aria-expanded') === 'true';
    })()`);
    /* Let the 400ms search-query debounce land so the table
       behind the popup shows the filtered rows. */
    await sleep(900);
    await scrollTo('#iol-history');
    await sleep(350);
    await capture('history-search-suggestions.png', `(() => {
      const controls = document.querySelector(
        '.iol-retained-controls');
      const pop = document.querySelector(
        '.iol-retained-suggest');
      const app = document.querySelector('#iolens-app');
      if (!controls || !pop || !app) return null;
      const cr = controls.getBoundingClientRect();
      const pr = pop.getBoundingClientRect();
      const ar = app.getBoundingClientRect();
      return { x: ar.x + window.scrollX - 6,
        y: cr.y + window.scrollY - 6,
        width: ar.width + 12,
        height: pr.bottom - cr.y + 110 };
    })()`);
    await evaluate(`(() => {
      const input = document.querySelector(
        'input[aria-label="Search history"]');
      input.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', bubbles: true, cancelable: true }));
      input.value = '';
      input.dispatchEvent(new Event('input',
        { bubbles: true }));
      input.blur();
      return true;
    })()`);
    await waitFor(
      `document.querySelector('.iol-retained-status') &&
       /rows · \\d+ matching/.test(
         document.querySelector('.iol-retained-status')
           .textContent) &&
       document.querySelectorAll(
         '.iol-retained-table tbody tr').length >= 10`,
      'history rows restored after word-wheel scene');
    await sleep(500);

    /* 6b. Filter pivot flyover: Ctrl+Click a File cell in
       History, then Shift+Ctrl+Click its Source cell to AND a
       second dimension. Synthetic rows only. */
    const pivoted = await evaluate(`(() => {
      const file = document.querySelector(
        '.iol-retained-table td[data-filter-field="file"]');
      if (!file) return false;
      file.dispatchEvent(new MouseEvent('click',
        { bubbles: true, ctrlKey: true }));
      return true;
    })()`);
    if (!pivoted) throw new Error('filter pivot file cell not found');
    await waitFor(
      `document.querySelector('.iol-filter-flyover') &&
       document.querySelector('.iol-filter-flyover')
         .textContent.includes('File:')`,
      'filter flyover after File pivot');
    await sleep(900);
    const anded = await evaluate(`(() => {
      const cells = [...document.querySelectorAll(
        '.iol-retained-table td[data-filter-field]')];
      const source = cells.find((c) =>
        ['source','sources','client'].includes(
          c.getAttribute('data-filter-field')));
      if (!source) return false;
      source.dispatchEvent(new MouseEvent('click',
        { bubbles: true, ctrlKey: true, shiftKey: true }));
      return true;
    })()`);
    if (!anded) throw new Error('filter AND source cell not found');
    await waitFor(
      `document.querySelector('.iol-filter-flyover') &&
       document.querySelector('.iol-filter-flyover')
         .textContent.includes('AND')`,
      'filter flyover AND chip');
    await sleep(900);
    await scrollTo('#iol-history');
    await sleep(350);
    await capture('filters.png', `(() => {
      const app = document.querySelector('#iolens-app');
      const r = app.getBoundingClientRect();
      return { x: r.x + window.scrollX - 6,
        y: window.scrollY,
        width: r.width + 12, height: 900 };
    })()`);
    await evaluate(`(() => {
      const clear = document.querySelector(
        '.iol-filter-flyover-clear');
      if (clear) clear.click();
      return !!clear;
    })()`);
    await sleep(900);

    /* 7. Extended history settings subsection */
    await scrollTo('#iol-settings-extended');
    await waitFor(
      `document.querySelector('#iol-settings-extended-body')
         .textContent.includes('7 days') &&
       document.querySelector('#iol-settings-extended-body')
         .textContent.includes('Pressure Point')`,
      'extended-history settings');
    /* Show a seasonal built-in in the closed preset dropdown
       and its Preview swatches. */
    await evaluate(`(() => {
      const sel = [...document.querySelectorAll('#iol-settings-body select')]
        .find((s) => [...s.options].some((o) => o.value === 'christmas'));
      if (!sel) return false;
      sel.value = 'christmas';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(
      `[...document.querySelectorAll('#iol-settings-body select')]
         .some((s) => s.value === 'christmas')`,
      'Christmas color preset selected');
    await sleep(1600); /* let the Colors saved toast clear */
    await scrollTo('#iol-settings');
    await capture('extended-history-settings.png',
      sectionRect('iol-settings'));

    /* 8. Setup wizard, Step 3 (filename-detail choice).
       Open it from Settings, then NEXT through pool and
       depth. Nothing is applied. */
    const opened = await evaluate(`(() => {
      const btn = [...document.querySelectorAll(
        '#iol-settings-extended-body button')]
        .find((b) => b.textContent.trim() ===
          'SET UP EXTENDED HISTORY');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!opened) throw new Error('wizard open button not found');
    await waitFor(
      `document.querySelector('.iol-retained-wizard') &&
       document.querySelector('.iol-retained-wizard')
         .textContent.includes('Step 1 of 7')`,
      'wizard step 1');
    for (const step of [2, 3]) {
      const clicked = await evaluate(`(() => {
        const btn = [...document.querySelectorAll(
          '.iol-retained-wizard button')]
          .find((b) => b.textContent.trim() === 'NEXT' &&
            !b.disabled);
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) {
        throw new Error(`wizard NEXT not found before step ${step}`);
      }
      await waitFor(
        `document.querySelector('.iol-retained-wizard')
           .textContent.includes('Step ${step} of 7')`,
        `wizard step ${step}`);
    }
    await sleep(350);
    /* The dialog is fixed-position; CDP clips are page
       coordinates, so add the current scroll offset. */
    await capture('extended-history-wizard.png', `(() => {
      const node = document.querySelector('.iol-retained-wizard');
      if (!node) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x + window.scrollX - 6,
        y: r.y + window.scrollY - 6,
        width: r.width + 12, height: r.height + 12 };
    })()`);
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll(
        '.iol-retained-wizard button')]
        .find((b) => ['CANCEL', 'CLOSE'].includes(
          b.textContent.trim()));
      if (btn) btn.click();
      return !!btn;
    })()`);
    await waitFor(
      `!document.querySelector('.iol-retained-wizard')`,
      'wizard to close');

    /* 9. Full page (title bar + first viewport of the app;
       the whole app is several screens tall) */
    await evaluate(`(() => {
      const node = document.querySelector('#preview-full-title');
      node.scrollIntoView({ block: 'start' });
      window.scrollBy(0, -12);
      return true;
    })()`);
    await sleep(450);
    await capture('full-page.png', `(() => {
      const title = document.querySelector('#preview-full-title');
      const app = document.querySelector('#iolens-app');
      if (!title || !app) return null;
      const tr = title.getBoundingClientRect();
      const ar = app.getBoundingClientRect();
      return { x: Math.min(tr.x, ar.x) + window.scrollX - 6,
        y: tr.y + window.scrollY - 6,
        width: Math.max(tr.width, ar.width) + 12,
        height: 760 };
    })()`);

    /* 10. Phone-width tables + row-action cell picker:
       no per-cell chips; the row copy column is the one
       44px touch action opening a bottom-sheet picker. */
    await send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2,
      mobile: true,
    });
    await send('Emulation.setTouchEmulationEnabled', {
      enabled: true, maxTouchPoints: 5,
    });
    await sleep(700);
    for (const [section, name] of [
      ['iol-reads', 'mobile-table-reads.png'],
      ['iol-writes', 'mobile-table-writes.png'],
      ['iol-by-disk', 'mobile-table-by-disk.png'],
      ['iol-metadata', 'mobile-table-metadata.png'],
      ['iol-processes', 'mobile-table-processes.png'],
      ['iol-smb', 'mobile-table-smb.png'],
      ['iol-history', 'mobile-table-history.png'],
    ]) {
      await scrollTo('#' + section);
      await sleep(350);
      await capture(name, `(() => {
        return { x: window.scrollX, y: window.scrollY,
          width: window.innerWidth,
          height: window.innerHeight };
      })()`, { beyondViewport: false });
    }
    await scrollTo('#iol-history');
    await sleep(500);
    const picked = await evaluate(`(() => {
      const btn = document.querySelector(
        '.iol-retained-table [data-iol-copy="row"]');
      if (!btn) return false;
      btn.scrollIntoView({ block: 'center' });
      return true;
    })()`);
    if (!picked) throw new Error('mobile row action not found');
    await sleep(600); /* scroll-close must not eat the tap */
    await evaluate(`(() => {
      const btn = document.querySelector(
        '.iol-retained-table [data-iol-copy="row"]');
      if (btn) btn.click();
      return !!btn;
    })()`);
    await waitFor(
      `document.querySelector('.iol-cell-menu') &&
       document.querySelector('.iol-cell-menu').style.display !== 'none' &&
       document.querySelector('.iol-cell-menu')
         .textContent.includes('pick a cell')`,
      'mobile row cell picker');
    await sleep(50);
    await capture('mobile-pivot-menu.png', `(() => {
      return { x: window.scrollX, y: window.scrollY,
        width: window.innerWidth, height: window.innerHeight };
    })()`, { beyondViewport: false });

    /* 11. Phone touch range-select mode on Snapshots:
       SELECT RANGE, handles + APPLY/CANCEL/CLEAR visible. */
    await evaluate(`(() => {
      document.querySelector('.iol-cell-menu')
        .style.display = 'none';
      const btn = Array.from(document.querySelectorAll(
        '.iol-range-select-btn')).find((b) =>
        b.getAttribute('aria-label').includes('Snapshots'));
      if (btn) {
        btn.scrollIntoView({ block: 'center' });
        btn.click();
      }
      return !!btn;
    })()`);
    await sleep(500);
    await waitFor(
      `document.querySelector('.iol-snap-graph.iol-range-selecting')`,
      'touch range-select mode');
    await capture('mobile-range-select.png', `(() => {
      return { x: window.scrollX, y: window.scrollY,
        width: window.innerWidth, height: window.innerHeight };
    })()`, { beyondViewport: false });
    await send('Emulation.clearDeviceMetricsOverride', {});
    await send('Emulation.setTouchEmulationEnabled', {
      enabled: false,
    });

    if (pageErrors.length) {
      throw new Error('page exceptions during capture:\n' +
        pageErrors.join('\n'));
    }
    console.log('Done. Screenshots use synthetic preview data only.');
  } finally {
    if (cdp) cdp.close();
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        sleep(5000).then(() => {
          try { child.kill('SIGKILL'); } catch { /* gone */ }
        }),
      ]);
    }
    if (existsSync(userDataDir)) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
