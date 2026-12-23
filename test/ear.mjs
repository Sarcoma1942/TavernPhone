// Background voices against the ear: you near the microphone, others further away. Needs espeak-ng and ffmpeg.
import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
(0, eval)(fs.readFileSync(new URL('../assets/speech.js', import.meta.url), 'utf8')); const { Ear } = globalThis.Speech;
const voice = (t, v, peak) => { const b = execFileSync('sh', ['-c', `espeak-ng -v ${v} --stdout "${t}" | ffmpeg -loglevel error -i - -ar 16000 -ac 1 -f s16le -`]); const a = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); let r = 0; for (const x of a) r += x * x; r = Math.sqrt(r / a.length); const g = 32768 * 10 ** (peak / 20) / r; return Float32Array.from(a, (x) => x * g); };
let fails = 0; const ok = (n, v, x = '') => { if (!v) fails++; console.log((v ? 'PASS ' : 'FAIL ') + n, x); };
/** you = [[second, dB]], chatter = dB of a second voice that never stops. Returns the turns heard, in seconds. */
function run(you, chatter, opts, secs = 30) {
  const n = secs * 16000, mix = new Float32Array(n);
  for (let i = 0; i < n; i++) mix[i] = (Math.random() - .5) * 60;
  if (chatter) { const o = voice('and then she said that the whole thing was completely ridiculous so we went home and had dinner instead of waiting around for them all evening', 'en-us+f3', chatter); for (let i = 0; i < n; i++) mix[i] += o[i % o.length]; }
  for (const [at, db] of you) { const v = voice('Tell me what you did today please', 'en-gb', db); for (let i = 0; i < v.length; i++) mix[at * 16000 + i] += v[i]; }
  const ear = new Ear({ sensitivity: 60, ...opts }), turns = []; if (opts.taught) ear.teach(Int16Array.from(voice('Hello there, how are you today, this is how I talk', 'en-gb', opts.taught))); let from = 0;
  for (let f = 0; f + 320 <= n; f += 320) { const h = ear.hear(Int16Array.from(mix.subarray(f, f + 320), (x) => Math.max(-32768, Math.min(32767, x)))); if (h.started) from = f / 16000; if (h.finished) { turns.push([+from.toFixed(1), +(f / 16000).toFixed(1)]); if (opts.learnAll !== false) ear.learn(h.finished); } }
  return turns;
}
const known = (() => { const e = new Ear(); return e.learn(Int16Array.from(voice('Hello there, how are you today', 'en-gb', -20))); })(); console.log('my learned level', known.toFixed(1));
const show = JSON.stringify; const near = (turns, starts) => turns.length === starts.length && turns.every((t, i) => Math.abs(t[0] - starts[i]) < 0.7 && t[1] - t[0] < 5);
let t = run([[3, -20], [12, -20], [22, -20]], -36, { onlyMe: false }); console.log('before (everyone):', show(t));
t = run([[3, -20], [12, -20], [22, -20]], 0, { onlyMe: true }); ok('quiet room, first call', near(t, [3, 12, 22]), show(t));
for (const c of [-45, -40, -36, -33]) { t = run([[3, -20], [12, -20], [22, -20]], c, { onlyMe: true, mine: known }); ok(`others at ${c}, me at -20`, near(t, [3, 12, 22]), show(t)); }
t = run([], -34, { onlyMe: true, mine: known }, 60); ok('only others, for a minute', t.length === 0, show(t));
t = run([[3, -26], [12, -25], [22, -26]], -40, { onlyMe: true, mine: known }); ok('me speaking more softly', near(t, [3, 12, 22]), show(t));
t = run([[8, -20], [18, -20], [26, -20]], -36, { onlyMe: true, mine: null }); ok('first ever call in company', t.length === 3 && t.every((x, i) => Math.abs(x[1] - [10.4, 20.4, 28.4][i]) < 1), show(t));
t = run([[8, -20], [18, -20]], -27, { onlyMe: true, mine: known }); console.log('someone right beside me (-27):', show(t));
for (const c of [-45, -36, -30]) for (const onlyMe of [true, false]) { t = run([], c, { onlyMe, mine: null, sensitivity: 0 }, 60); ok(`sensitivity 0, television at ${c}, ${onlyMe ? 'only me' : 'everyone'}`, t.length === 0, show(t)); }
t = run([[3, -17], [12, -17], [22, -17]], -34, { onlyMe: true, mine: null, sensitivity: 0 }); ok('sensitivity 0 still hears me close up', near(t, [3, 12, 22]), show(t));
t = run([[3, -20], [12, -20], [22, -20]], -32, { onlyMe: true, taught: -20 }); ok('taught my voice, television on', near(t, [3, 12, 22]), show(t));
t = run([[3, -17], [12, -17], [22, -17]], -25, { onlyMe: true, taught: -17, sensitivity: 10 }); ok('taught, television loud, sensitivity low', near(t, [3, 12, 22]), show(t));
t = run([[70, -20], [80, -20]], -33, { onlyMe: true, taught: -20 }, 90); ok('taught, a minute of television first', near(t, [70, 80]), show(t));
console.log(fails ? 'FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
