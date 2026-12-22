// Stands in for the Android side: same methods, same messages.
(() => {
  const S = window.Speech_ = {}; const on = (m) => window.TP.on(m);
  let queue = [], cur = null, paused = false, timer = 0, left = 0, began = 0, mic = 0; const speech = [];
  const T = window.__t = { played: [], flushes: 0, pauses: 0, resumes: 0, ducks: 0, speak(b64) { const s = atob(b64); const a = new Int16Array(s.length / 2); for (let i = 0; i < a.length; i++) a[i] = (s.charCodeAt(2*i) | s.charCodeAt(2*i+1) << 8); speech.push(...Array.from({ length: Math.ceil(a.length / 320) }, (_, i) => { const f = new Int16Array(320); f.set(a.subarray(i*320, i*320+320)); return f; })); } };
  const next = () => { if (cur || paused || !queue.length) return; cur = queue.shift(); left = cur.ms; began = Date.now(); T.played.push(cur.id); on({ ev: 'playstart', id: cur.id }); timer = setTimeout(done, left); };
  const done = () => { const id = cur.id; cur = null; on({ ev: 'playend', id }); next(); };
  window.Native = {
    http: (id, method, url, type, body) => window.nodeHttp(method, url, type, body).then(r => on({ ev: 'http', id, ...r })),
    engine: (j) => window.toEngine(j), load: (u) => window.loadEngine(u), showTavern: (b) => { T.tavern = b; },
    play(id, b64) { queue.push({ id, ms: atob(b64).length / 2 / 24 }); setTimeout(next, 0); },
    pause() { T.pauses++; paused = true; if (cur) { clearTimeout(timer); left -= Date.now() - began; } },
    resume() { T.resumes++; paused = false; if (cur) { began = Date.now(); timer = setTimeout(done, left); } else next(); },
    flush() { T.flushes++; clearTimeout(timer); queue = []; cur = null; paused = false; },
    duck: () => { T.ducks++; }, askMic: () => setTimeout(() => on({ ev: 'micallowed', ok: true }), 5),
    startAudio(n) { on({ ev: 'routes', current: 2, routes: [{ id: 2, name: 'Speaker' }, { id: 1, name: 'Phone' }] });
      let tick = performance.now(); mic = setInterval(() => { while (tick + 40 < performance.now()) { tick += 40; const f = new Int16Array(640); for (let k = 0; k < 2; k++) { const s = speech.shift(); if (s) f.set(s, k*320); else for (let i = 0; i < 320; i++) f[k*320+i] = (Math.random() - .5) * 40; } on({ ev: 'mic', pcm: window.Speech.toBase64(new Uint8Array(f.buffer)) }); } }, 20); },
    stopAudio() { clearInterval(mic); speech.length = 0; this.flush(); }, setRoute(id) { on({ ev: 'routes', current: id, routes: [{ id: 2, name: 'Speaker' }, { id: 1, name: 'Phone' }] }); },
    about: () => JSON.stringify(window.__about || { version: '1.2', repo: 'someone/TavernPhone' }), update(u) { T.update = u; },
    leave() { T.left = true; }, uiReady() {}, setAuth() {},
  };
})();
