// The update offer, with pretend GitHub answers. Needs nothing else running.
import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const { chromium } = require('playwright');
const A = new URL('../assets/', import.meta.url).pathname;
http.createServer((q, s) => { const f = path.join(A, q.url === '/' ? 'index.html' : q.url); s.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)]); s.end(fs.readFileSync(f)); }).listen(9105);
const b = await chromium.launch(); const ui = await (await b.newContext({ viewport: { width: 412, height: 915 } })).newPage(); const errs = [];
ui.on('pageerror', (e) => errs.push(e.message));
let tag = 'v1.3', status = 200, asked = '';
await ui.exposeFunction('nodeHttp', async (m, u) => { asked = u; return { status, body: Buffer.from(JSON.stringify({ tag_name: tag, assets: [{ name: 'TavernPhone.apk', browser_download_url: 'https://github.com/someone/TavernPhone/releases/download/' + tag + '/TavernPhone.apk' }] })).toString('base64') }; });
await ui.exposeFunction('loadEngine', () => {}); await ui.exposeFunction('toEngine', () => {});
await ui.addInitScript(fs.readFileSync(new URL('./shim.js', import.meta.url), 'utf8'));
let fails = 0; const ok = (n, v, x = '') => { if (!v) fails++; console.log((v ? 'PASS ' : 'FAIL ') + n, x); };
const text = (id) => ui.textContent(id); const wait = () => ui.waitForTimeout(300);
await ui.goto('http://localhost:9105/'); await wait();
ok('asks the right place', asked === 'https://api.github.com/repos/someone/TavernPhone/releases/latest', asked);
ok('offers a newer version', /1\.3 is ready/.test(await text('#update'))); await ui.screenshot({ path: '/tmp/update1.png' });
await ui.click('#update button'); ok('hands it to Android', (await ui.evaluate(() => __t.update)) === 'https://github.com/someone/TavernPhone/releases/download/v1.3/TavernPhone.apk'); ok('says so', /Downloading/.test(await text('#update')));
await ui.evaluate(() => TP.on({ ev: 'updatefailed', text: '' })); await wait(); ok('offers again after no', /1\.3 is ready/.test(await text('#update')));
await ui.evaluate(() => TP.on({ ev: 'updatefailed', text: 'It broke.' })); ok('shows a failure', (await text('#update')) === 'It broke.');
for (const [t, s, want] of [['v1.2', 200, /newest version, 1\.2/], ['v1.1', 200, /newest/], ['v1.10', 200, /1\.10 is ready/], ['x', 404, /Couldn't check/], ['build-9', 200, /newest/]]) {
  tag = t; status = s; await ui.reload(); await wait(); if (!want.source.includes('ready')) ok('quiet for ' + t, (await text('#update')) === '');
  await ui.click('#openSettings'); await ui.click('#checkUpdate'); await wait(); ok('check with ' + t, want.test(await text('#updateResult')), await text('#updateResult'));
}
await ui.screenshot({ path: '/tmp/update2.png', fullPage: true });
console.log('errors:', errs); console.log(fails || errs.length ? 'FAILED' : 'ALL PASSED'); await b.close(); process.exit(fails || errs.length ? 1 : 0);
