// Chat messages out loud, with a pretend SillyTavern and Voice Bridge. Needs nothing else running.
import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path';
const { chromium } = require('playwright');
const A = new URL('../assets/', import.meta.url).pathname;
http.createServer((q, s) => { const f = path.join(A, q.url === '/' ? 'index.html' : q.url); s.setHeader('content-type', { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(f)] || 'text/plain'); s.end(fs.readFileSync(f)); }).listen(9107);
const b = await chromium.launch(); const errs = []; let fails = 0;
const ok = (n, v, x = '') => { if (!v) fails++; console.log((v ? 'PASS ' : 'FAIL ') + n, v ? '' : x); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wav = (() => { const n = 4800, d = Buffer.alloc(44 + n * 2); d.write('RIFF', 0); d.writeUInt32LE(36 + n * 2, 4); d.write('WAVEfmt ', 8); d.writeUInt32LE(16, 16); d.writeUInt16LE(1, 20); d.writeUInt16LE(1, 22); d.writeUInt32LE(24000, 24); d.writeUInt32LE(48000, 28); d.writeUInt16LE(2, 32); d.writeUInt16LE(16, 34); d.write('data', 36); d.writeUInt32LE(n * 2, 40); return d; })();
async function open(saved, how = {}) {
  const c = await b.newContext({ viewport: { width: how.width || 412, height: 800 } }); const ui = await c.newPage(); ui.on('pageerror', (e) => errs.push(e.message));
  const v = ui.v = { said: [], asked: [], jobs: {}, lastTag: '' };
  await ui.exposeFunction('nodeHttp', async (m, u, t, body) => {
    const p = new URL(u); const d = body ? JSON.parse(Buffer.from(body, 'base64')) : {}; const json = (x) => ({ status: 200, body: Buffer.from(JSON.stringify(x)).toString('base64') });
    v.asked.push(p.pathname.replace('/v1', '')); if (u.includes('github')) return { status: 404, body: '' }; if (how.down) return { error: 'nothing is answering' };
    if (p.pathname.endsWith('/tts')) { v.said.push(d.text); await sleep(how.slow || 20); return { status: 200, body: wav.toString('base64') }; }
    if (p.pathname.endsWith('/prepare')) { await sleep(150); v.said.push('(ready)'); return json({ seconds: 1 }); }
    if (p.pathname.endsWith('/start')) { v.said.push((d.backup ? 'STAND-IN ' : '') + '[' + (d.direction || '') + '] ' + d.text); if (d.backup) return json({ pcm: wav.subarray(44).toString('base64'), backup: 'x' }); const job = 'j' + v.said.length; v.jobs[job] = true; return json({ job }); }
    if (p.pathname.endsWith('/part')) { await sleep(40); if (how.broken) return json({ state: 'failed', error: 'it is full.' }); if (how.stuck) return json({ state: 'wait' }); return json(Number(p.searchParams.get('n')) < 3 ? { state: 'part', pcm: wav.subarray(44).toString('base64') } : { state: 'end' }); }
    return json({});
  });
  await ui.exposeFunction('loadEngine', () => ui.evaluate(() => TP.engine({ ev: 'ready' })));
  await ui.exposeFunction('toEngine', (j) => { const { id, op, args } = JSON.parse(j); if (args?.tag) v.lastTag = args.tag; const r = { characters: { characters: [{ avatar: 'm.png', name: 'Maya', fav: false, last: 0 }] }, picture: { url: '' }, chats: { chats: [], current: '' }, open: { file: 'x', messages: how.messages || [{ user: false, text: '*waves happily* Hello there. *sits down* How was your day?' }, { user: true, text: 'Good' }] }, newChat: { file: 'y', messages: [{ user: false, text: 'A brand new hello.' }] } }[op] || {}; ui.evaluate((m) => TP.engine(m), { id, ok: r }); });
  await ui.addInitScript((s) => { window.PATIENCE = { voice: 1 }; if (!localStorage.settings) localStorage.settings = JSON.stringify({ tavern: 'http://x', voice: 'http://v', ...s }); }, saved);
  await ui.addInitScript(fs.readFileSync(new URL('./shim.js', import.meta.url), 'utf8'));
  await ui.goto('http://localhost:9107/'); await sleep(300);
  ui.enter = async () => { await ui.evaluate(() => document.querySelector('.icon.call').previousElementSibling.click()); await ui.click('#newChat'); await sleep(200); };
  ui.label = () => ui.textContent('#sayLast span'); ui.note = () => ui.textContent('#chatNote'); ui.played = () => ui.evaluate(() => __t.played.length);
  ui.send = async (t) => { await ui.fill('#box', t); await ui.press('#box', 'Enter'); await sleep(60); };
  ui.ev = (m) => ui.evaluate((x) => TP.engine(x), { tag: v.lastTag, ...m });
  return ui;
}
const acted = { voices: { 'm.png': 'acted:orc' } };

let ui = await open({}); await ui.enter();
ok('quiet unless asked', !ui.v.said.length && await ui.label() === 'Speak last message' && !await ui.isChecked('#sayAll'));
await ui.click('#sayLast'); await ui.waitForFunction(() => /Stop/.test(document.querySelector('#sayLast').textContent), null, { timeout: 3000, polling: 10 }).catch(() => {}); ok('speaks', ui.v.said.join() === 'A brand new hello.', ui.v.said.join()); ok('offers to stop', await ui.label() === 'Stop speaking', await ui.label());
await sleep(500); ok('and is ready again', await ui.label() === 'Speak last message'); ok('played once', await ui.played() === 1);
await ui.screenshot({ path: '/tmp/al1.png' });
ui.v.said.length = 0; await ui.send('hi'); await ui.ev({ ev: 'done', text: 'Not out loud.' }); await sleep(200); ok('switch off: silent reply', !ui.v.said.length);
await ui.click('#sayAll'); await sleep(200); ok('switching on doesn\'t repeat old ones', !ui.v.said.length);
await ui.send('and now'); await ui.ev({ ev: 'token', text: 'First sentence here. Second one is' }); await sleep(200); ok('starts while still writing', ui.v.said.join() === 'First sentence here.', ui.v.said.join());
await ui.ev({ ev: 'done', text: 'First sentence here. Second one is this. *smiles*' }); await sleep(700); ok('then the rest, once, without actions', ui.v.said.join('|') === 'First sentence here.|Second one is this.', ui.v.said.join('|')); ok('finished', await ui.label() === 'Speak last message');
ui.v.said.length = 0; await ui.click('#sayLast'); await sleep(200); ok('the button says that one', ui.v.said[0] === 'First sentence here.'); await ui.click('#sayLast'); const n = await ui.played(); await sleep(500); ok('stops', await ui.label() === 'Speak last message' && await ui.played() === n);
ui.v.said.length = 0; await ui.send('think'); await ui.ev({ ev: 'token', text: 'I should plan this. Then' }); await sleep(100); await ui.ev({ ev: 'token', text: '', thinking: true, restart: true }); await ui.ev({ ev: 'done', text: 'Real answer.' }); await sleep(500); ok('thinking is dropped', ui.v.said.at(-1) === 'Real answer.' && await ui.label() === 'Speak last message', ui.v.said.join('|'));
ui.v.said.length = 0; await ui.send('long'); await ui.ev({ ev: 'token', text: 'One is said now. Two is' }); await sleep(100); await ui.click('#send'); await ui.ev({ ev: 'done', text: 'One is said now. Two is' }); await sleep(300); ok('Stop silences it too', ui.v.said.length === 1 && await ui.label() === 'Speak last message', ui.v.said.join('|'));
await ui.send('x'); await ui.ev({ ev: 'failed', error: 'Broke.' }); ok('a failed reply', await ui.note() === 'Broke.' && await ui.label() === 'Speak last message');
ui.v.said.length = 0; await ui.send('y'); await ui.ev({ ev: 'token', text: 'Going on here. And' }); await sleep(60); await ui.click('#sayAll'); await ui.ev({ ev: 'done', text: 'Going on here. And on.' }); await sleep(300); ok('switching off stops at once', ui.v.said.length === 1 && await ui.label() === 'Speak last message');
await ui.click('#sayAll'); await ui.click('#chatMore'); ui.v.said.length = 0; await ui.click('#sheetItems button:has-text("Start a new chat")'); await sleep(300); ok('opening words of a new chat', ui.v.said.join() === 'A brand new hello.'); await ui.reload(); await sleep(300); ok('the switch is remembered', await ui.isChecked('#sayAll'));
await ui.enter(); await sleep(50); await ui.click('#chatBack'); await sleep(100); const m = await ui.played(); await sleep(400); ok('leaving the chat stops it', await ui.played() === m);

ui = await open(acted); await ui.enter(); await ui.evaluate(() => TP.on({ ev: 'back' })); ui.v.said.length = 0;
ui = await open({ ...acted, sayAll: true }); await ui.enter(); await sleep(900); ok('acted: gets the voice ready, then speaks', ui.v.said[0] === '(ready)' && ui.v.said.at(-1) === '[] A brand new hello.', ui.v.said.join('|')); ok('acted: phrase by phrase', await ui.played() === 3, await ui.played());
ui.v.said.length = 0; await ui.send('hey'); await ui.ev({ ev: 'done', text: '*Laughs loudly* Ha, you puny thing, get over here right now or else!' }); await sleep(400); ok('acted: the action becomes the direction', ui.v.said.includes('[Laughs loudly] Ha, you puny thing, get over here right now or else!'), ui.v.said.join('|'));
await ui.click('#sayLast'); await sleep(200); ok('acted: stopped', await ui.label() === 'Speak last message');
ui = await open({ ...acted, sayAll: true }, { broken: true }); await ui.enter(); await sleep(400); ok('acted: a stand-in, saying why', /STAND-IN/.test(ui.v.said.at(-1)) && /standing in: it is full/.test(await ui.note()), ui.v.said.join('|') + await ui.note());
ui = await open({ ...acted, sayAll: true }, { stuck: true }); await ui.enter(); await sleep(1900); ok('acted: too slow, stand-in, laptop told to stop', /STAND-IN/.test(ui.v.said.at(-1)) && ui.v.asked.includes('/acted/stop') && await ui.label() === 'Speak last message', ui.v.said.join('|'));

ui = await open({ sayAll: true }, { down: true }); await ui.enter(); ok('Voice Bridge off: says so', /Can't reach Voice Bridge/.test(await ui.note()) && await ui.label() === 'Speak last message', await ui.note());
ui = await open({ voice: '' }); await ui.enter(); await ui.click('#sayLast'); ok('no address: says so', /Add your Voice Bridge address/.test(await ui.note())); await ui.click('#sayAll'); ok('and stays off', !await ui.isChecked('#sayAll'));
ui = await open({}, { width: 340 }); await ui.enter(); await ui.send('z'); await ui.ev({ ev: 'done', text: '*nods*' }); await ui.click('#sayLast'); await sleep(100); ok('nothing to say', /nothing to say out loud/.test(await ui.note())); ok('fits a narrow phone', await ui.evaluate(() => document.querySelector('#aloud').scrollWidth <= innerWidth && document.querySelector('#aloud').offsetHeight < 56)); await ui.screenshot({ path: '/tmp/al2.png' });
console.log('errors:', errs); console.log(fails || errs.length ? 'FAILED' : 'ALL PASSED'); process.exit(fails || errs.length ? 1 : 0);
