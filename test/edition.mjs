// The Orc & Maya edition, with a pretend SillyTavern and GitHub. Needs nothing else running.
import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const { chromium } = require('playwright');
const root = new URL('../', import.meta.url).pathname; const A = root + 'assets/';
let edition = root + 'editions/orc-and-maya/edition.js';
http.createServer((q, s) => { const f = q.url === '/edition.js' ? edition : path.join(A, q.url === '/' ? 'index.html' : q.url); s.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)] || 'text/plain'); s.end(fs.readFileSync(f)); }).listen(9106);
const b = await chromium.launch(); const errs = []; let fails = 0;
const ok = (n, v, x = '') => { if (!v) fails++; console.log((v ? 'PASS ' : 'FAIL ') + n, v ? '' : x); };
const rel = (tag, v = tag) => ({ tag_name: tag, assets: [{ name: 'a.apk', browser_download_url: 'https://github.com/someone/TavernPhone/releases/download/' + v + '/a.apk' }] });
async function open(names, { releases = [], saved = {} } = {}) {
  const c = await b.newContext({ viewport: { width: 412, height: 915 } }); const ui = await c.newPage(); ui.on('pageerror', (e) => errs.push(e.message));
  const asked = []; ui.asked = asked;
  await ui.exposeFunction('nodeHttp', async (m, u) => { asked.push(u); return { status: 200, body: Buffer.from(JSON.stringify(u.endsWith('/latest') ? releases[0] : releases)).toString('base64') }; });
  await ui.exposeFunction('loadEngine', () => ui.evaluate(() => TP.engine({ ev: 'ready' })));
  await ui.exposeFunction('toEngine', (j) => { const { id, op } = JSON.parse(j); const r = { characters: { characters: names.map((n, i) => ({ avatar: i + '-' + n + '.png', name: n, fav: false, last: 0 })) }, picture: { url: '' }, chats: { chats: [], current: '' }, open: { file: 'x', messages: [{ user: false, text: 'Hi' }] } }[op]; ui.evaluate((m) => TP.engine(m), { id, ok: r }); });
  await ui.addInitScript((s) => { window.__about = { version: '1.9', repo: 'someone/TavernPhone' }; if (!localStorage.settings) localStorage.settings = JSON.stringify({ tavern: 'http://x', ...s }); }, saved);
  await ui.addInitScript(fs.readFileSync(new URL('./shim.js', import.meta.url), 'utf8'));
  await ui.goto('http://localhost:9106/'); await ui.waitForTimeout(400); return ui;
}
const list = (ui) => ui.$$eval('#list b', (x) => x.map((y) => y.textContent).sort().join());
const wait = (ui) => ui.waitForTimeout(200);

let ui = await open(['Seraphina', 'Orc', 'Emma', 'Maya', 'Mayan priest'], { releases: [rel('v2.0'), rel('orc-and-maya-v1.10'), rel('orc-and-maya-v1.9')] });
ok('only those two', await list(ui) === 'Maya,Orc', await list(ui)); ok('asks nothing', await ui.textContent('#link') === '');
ok('its own name', await ui.textContent('#people h1') === 'Orc & Maya'); ok('closes SillyTavern after signing in', await ui.evaluate(() => __t.tavern === false));
ok('offered its own update, not the normal app\'s', /1\.10 is ready/.test(await ui.textContent('#update')), await ui.textContent('#update'));
await ui.click('#update button'); ok('downloads its own', /orc-and-maya-v1\.10/.test(await ui.evaluate(() => __t.update)));
await ui.screenshot({ path: '/tmp/ed1.png' });
await ui.click('#openSettings'); ok('no full SillyTavern in settings', await ui.isHidden('#showTavern')); await ui.click('#settingsBack');
await ui.evaluate(() => TP.on({ ev: 'back' })); await ui.click('.icon.call'); await wait(ui); ok('opens a chat', await ui.isVisible('#chat'));
await ui.click('#chatMore'); ok('nor in a chat', !/full SillyTavern/.test(await ui.textContent('#sheetItems')) && /Choose their voice/.test(await ui.textContent('#sheetItems')));

ui = await open(['Seraphina', 'Grishnak', 'Orc trader', 'Maya'], { releases: [rel('v2.0'), rel('orc-and-maya-v1.9')] });
ok('unsure: shows who it knows', await list(ui) === 'Maya', await list(ui)); ok('unsure: asks', /Which character is the Orc/.test(await ui.textContent('#link')));
ok('a newer normal app is not offered', await ui.textContent('#update') === '');
await ui.click('#link button'); ok('likely first, Maya left out', await ui.$$eval('#sheetItems button', (x) => x.map((y) => y.textContent).join()) === 'Orc trader,Grishnak,Seraphina'); await ui.screenshot({ path: '/tmp/ed2.png' });
await ui.click('#sheetItems button:has-text("Grishnak")'); await ui.click('#sheetItems button:has-text("No")'); await ui.click('#sheetItems button:has-text("Grishnak")'); await ui.click('#sheetItems button:has-text("Yes")'); await wait(ui);
ok('then both', await list(ui) === 'Grishnak,Maya', await list(ui)); await ui.reload(); await ui.waitForTimeout(400); ok('remembers', await list(ui) === 'Grishnak,Maya' && await ui.textContent('#link') === '');

ui = await open(['Maya', 'Maya', 'Ork'], { releases: [rel('v1.9')] }); ok('two Mayas: asks', /Which character is Maya/.test(await ui.textContent('#link')) && await list(ui) === 'Ork');
ui = await open(['Bob'], { releases: [] }); ok('neither, no releases: asks one at a time', /the Orc/.test(await ui.textContent('#link')));

edition = A + 'edition.js';
ui = await open(['Seraphina', 'Orc', 'Maya'], { releases: [rel('v1.10'), rel('orc-and-maya-v3.0')] });
ok('normal app: everyone', await list(ui) === 'Maya,Orc,Seraphina'); ok('normal app: its name', await ui.textContent('#people h1') === 'Tavern Phone');
ok('normal app: asks for latest', ui.asked[0].endsWith('/releases/latest') && /1\.10 is ready/.test(await ui.textContent('#update'))); await ui.click('#openSettings'); ok('normal app: full SillyTavern stays', await ui.isVisible('#showTavern'));
console.log('errors:', errs); console.log(fails || errs.length ? 'FAILED' : 'ALL PASSED'); process.exit(fails || errs.length ? 1 : 0);
