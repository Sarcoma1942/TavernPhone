// One phone call: ring, listen, answer, get interrupted.
(function () {
    'use strict';
    const { Splitter, isEcho, isNoise, Ear, join, wav, toBase64, fromBase64, forVoice } = window.Speech;
    const PLAY_RATE = 24000;

    // How long a call puts up with silence, in seconds, before doing something about it.
    const PATIENCE = Object.assign({ gathering: 90, model: 240, writing: 120, acted: 6, voice: 25, swap: 40 }, window.PATIENCE);

    // ---- Voice Bridge ------------------------------------------------------

    const Voice = {
        base() {
            const url = window.Settings.get().voice.trim().replace(/\/+$/, '');
            return url.endsWith('/v1') ? url : url + '/v1';
        },

        async voices() {
            const r = await window.Phone.http('GET', this.base() + '/tts/voices', '', '');
            return JSON.parse(new TextDecoder().decode(r)).voices || [];
        },

        async hear(pcm, names) {
            const mark = 'tavernphone' + Math.random().toString(16).slice(2);
            const enc = new TextEncoder();
            let head = '';
            for (const n of names) head += `--${mark}\r\nContent-Disposition: form-data; name="keyterm"\r\n\r\n${n}\r\n`;
            head += `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`;
            const a = enc.encode(head), b = wav(pcm), c = enc.encode(`\r\n--${mark}--\r\n`);
            const body = new Uint8Array(a.length + b.length + c.length);
            body.set(a); body.set(b, a.length); body.set(c, a.length + b.length);
            const r = await window.Phone.http('POST', this.base() + '/stt', 'multipart/form-data; boundary=' + mark, toBase64(body));
            return String(JSON.parse(new TextDecoder().decode(r)).text || '').trim();
        },

        /** @returns {Promise<Int16Array>} speech at 24 kHz, ready to play */
        async say(text, voice, speed) {
            const body = toBase64(new TextEncoder().encode(JSON.stringify({ text, voice_id: voice, speed })));
            const bytes = await window.Phone.http('POST', this.base() + '/tts', 'application/json', body);
            const audio = await new OfflineAudioContext(1, 1, PLAY_RATE).decodeAudioData(bytes.buffer);
            const f = audio.getChannelData(0);
            const pcm = new Int16Array(f.length);
            for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-1, Math.min(1, f[i])) * 32767;
            return pcm;
        },

        // Acted voices: each line comes with a direction, and arrives a phrase at a time.

        async ask(method, path, data) {
            const body = data ? toBase64(new TextEncoder().encode(JSON.stringify(data))) : '';
            const r = await window.Phone.http(method, this.base() + '/acted' + path, data ? 'application/json' : '', body);
            return JSON.parse(new TextDecoder().decode(r));
        },

        /** Older Voice Bridges can't do this, and a voice that isn't ready has a stand-in, so nothing here stops a call. */
        async prepare(voice) {
            const tooLong = new Promise((r) => setTimeout(r, PATIENCE.swap * 1000));
            await Promise.race([this.ask('POST', '/prepare', { voice_id: voice }).catch(() => {}), tooLong]);
        },

        /** A whole acted line. "backup" says why, if another voice had to say it. */
        async act(text, voice, direction) {
            const line = { voice_id: voice, text, direction };
            const begun = await this.ask('POST', '/start', line);
            if (!begun.job) return { pcm: this.pcm(begun.pcm), backup: begun.backup };
            const parts = [];
            for (;;) {
                const part = await this.ask('GET', `/part?job=${begun.job}&n=${parts.length}`);
                if (part.state === 'part') parts.push(this.pcm(part.pcm));
                else if (part.state === 'end') return { pcm: join(parts) };
                else if (part.state !== 'wait') throw new Error(part.error);
            }
        },

        /** Sound arrives as base64, 16-bit at 24 kHz. */
        pcm(b64) {
            const bytes = fromBase64(b64);
            return new Int16Array(bytes.buffer, 0, bytes.length >> 1);
        },
    };

    function ringTone() {
        const pcm = new Int16Array(PLAY_RATE * 3);
        for (let i = 0; i < pcm.length; i++) {
            const t = i / PLAY_RATE;
            const on = t < 0.4 || (t > 0.6 && t < 1.0);
            if (on) pcm[i] = 2600 * (Math.sin(2 * Math.PI * 400 * t) + Math.sin(2 * Math.PI * 450 * t));
        }
        return pcm;
    }

    let nextId = 1;
    let ring = null;

    // ---- the call ------------------------------------------------------------

    class Call {
        /** @param {{name:string, avatar:string, voice:string, forget:(boolean|string[]), onChange:Function, onEnd:Function}} o */
        constructor(o) {
            Object.assign(this, o);
            const s = window.Settings.get();
            this.speed = s.speed;
            this.ear = new Ear({ sensitivity: s.sensitivity, pauseMs: s.pauseMs, onlyMe: s.listen === 'me' });
            this.listen = s.listen;     // 'me', 'open' or 'hold'
            this.pressed = null;        // sound recorded while the talk button is held
            this.ignoring = false;
            this.hello = s.hello;
            this.think = s.thinkCalls;
            this.phase = 'ringing';
            this.caption = '';
            this.mine = '';
            this.muted = false;
            this.over = false;
            this.startedAt = 0;
            this.reply = null;       // the reply being written and spoken
            this.waiting = '';       // heard words not sent yet
            this.transcribing = 0;
            this.held = false;       // speech paused because the user may be interrupting
            this.waking = 0;         // seconds spent waiting for the model to load
            this.problem = '';
            this.standIn = '';       // why another voice is speaking for theirs
            this.acted = this.voice.startsWith('acted:');
            this.starting = Promise.resolve();
            this.forgetful = false;  // answering without the memory search
            this.slow = 0;           // times an acted voice kept us waiting too long
            this.early = null;       // words heard up to a short pause, being worked out
            this.hearing = false;
            this.stage = 'gathering';
            this.stageAt = 0;
            this.spokenLately = '';
        }

        set(change) {
            Object.assign(this, change);
            this.onChange(this);
        }

        async start() {
            this.onChange(this);
            this.watch = setInterval(() => this.checkWaiting(), 500);
            this.ringing = true;
            this.playRing();
            // Some voices need a different model on the laptop's graphics card, so swap while it rings.
            const ready = this.acted ? Voice.prepare(this.voice) : null;
            try {
                await Voice.voices();
                await window.Engine.ask('connect');
                await ready;
                if (this.over) return;       // hung up while waiting
                await window.Engine.ask('call', { on: true, hello: this.hello, acted: this.acted });
            } catch (e) {
                this.fail(e);
                return;
            }
            if (this.over) {
                window.Engine.ask('call', { on: false }).catch(() => {});
                return;
            }
            if (this.hello) this.ask('');
            else this.pickUp();
        }

        fail(e) {
            this.end(e.message || String(e));
        }

        playRing() {
            if (!this.ringing || this.over) return;
            this.ringId = nextId++;
            ring = ring || toBase64(new Uint8Array(ringTone().buffer));
            window.Phone.play(this.ringId, ring);
        }

        pickUp() {
            if (!this.ringing) return;
            this.waking = 0;
            this.ringing = false;
            window.Phone.flush();
            this.set({ phase: 'listening', startedAt: Date.now() });
        }

        // ---- the character's side ------------------------------------------

        ask(text) {
            const tag = 'r' + nextId++;
            this.reply = {
                tag, text: '', done: false, splitter: new Splitter(this.name, this.acted),
                // {text, direction, from, to, state: waiting|making|playing|said, clips: {id, pcm, state: ready|queued|playing|done}[],
                //  complete: no more clips to come}
                pieces: [],
                startedAt: Date.now(),
            };
            this.enter('gathering');
            if (!this.ringing) this.set({ phase: 'thinking', caption: '' });
            window.Engine.ask('send', { tag, text, think: this.think, forget: this.forget }).catch((e) => {
                if (this.reply?.tag !== tag) return;
                this.reply = null;
                this.trouble(e.message);
            });
        }

        // ---- waiting ---------------------------------------------------------

        enter(stage) {
            this.stage = stage;
            this.stageAt = Date.now();
        }

        waited() {
            return Math.floor((Date.now() - this.stageAt) / 1000);
        }

        /** Nothing may keep a call silent for good. */
        checkWaiting() {
            const r = this.reply;
            if (!r || this.over || this.held) return;
            const next = r.pieces.find((p) => p.state !== 'said');
            const playing = next?.clips.some((c) => c.state === 'queued' || c.state === 'playing');
            if (playing) {
                this.quietSince = 0;
                return;
            }
            if (next) {
                if (this.stage !== 'voice') this.enter('voice');
                this.quietSince ||= Date.now();
                const quiet = (Date.now() - this.quietSince) / 1000;
                if (next.job !== undefined && !next.backup && quiet > PATIENCE.acted) this.standInFor(r);
                else if (quiet > PATIENCE.voice) this.giveUp('No sound came back from Voice Bridge. Check its window on your laptop.');
                return;
            }
            this.quietSince = 0;
            if (r.done || Date.now() - (this.wakingAt || 0) < 3000 || !(this.waited() > PATIENCE[this.stage])) return;
            this.giveUp({
                gathering: 'SillyTavern got stuck gathering memories. Is Ollama running on your laptop? If it keeps happening, close this app fully and open it again.',
                model: 'The model hasn\'t answered. Something else may be using it on your PC.',
                writing: 'The model has been thinking for too long without saying anything.',
            }[this.stage]);
        }

        /** The acted voice is taking too long, so the rest of this reply goes to Kokoro. Twice, and it has the whole call. */
        standInFor(r) {
            this.slow++;
            this.quietSince = Date.now();
            this.dropJobs(r);
            this.starting = Promise.resolve();
            for (const p of r.pieces) {
                if (p.complete || p.backup) continue;
                p.backup = true;
                if (p.state === 'making') this.speakFor(r, p);
            }
            this.fetchVoices(r);
        }

        giveUp(message) {
            const r = this.reply;
            this.dropJobs(r);
            this.reply = null;
            this.quietSince = 0;
            this.ear.guarded = false;
            window.Phone.flush();
            window.Engine.ask('stop').catch(() => {});
            this.trouble(message);
            this.sendWaiting();
        }

        trouble(message) {
            if (this.over) return;
            if (this.ringing) return this.fail(new Error(message));
            this.set({ problem: message, phase: 'listening' });
        }

        /** Text and endings from SillyTavern. */
        engine(ev) {
            if (ev.ev === 'memories') return void (this.forgetful = !ev.ok);
            if (ev.ev === 'waking') {          // the model is loading, which has its own time limit
                this.enter('model');
                this.stageAt -= ev.seconds * 1000;
                this.wakingAt = Date.now();
                return void this.set({ waking: ev.seconds });
            }
            const r = this.reply;
            if (!r || ev.tag !== r.tag || this.over) return;
            if (ev.ev === 'stage') return this.enter(ev.stage);
            if (ev.ev === 'failed') {
                this.reply = null;
                this.trouble(ev.error);
                return;
            }
            if (ev.restart) {        // what we had was the model thinking, not the character talking
                window.Phone.flush();
                this.dropJobs(r);
                r.pieces = [];
                r.text = '';
                r.splitter = new Splitter(this.name, this.acted);
                this.ear.guarded = false;
                if (this.phase === 'speaking') this.set({ phase: 'thinking', caption: '' });
            }
            if (ev.ev === 'done') {
                // The finished text can be tidied up by SillyTavern, so find our place in it again.
                const given = r.text.slice(0, r.splitter.at);
                if (given && !ev.text.startsWith(given)) {
                    const last = r.pieces[r.pieces.length - 1];
                    const tail = last ? r.text.slice(last.from, last.to).trim() : '';
                    const at = tail ? ev.text.lastIndexOf(tail) : -1;
                    r.splitter.at = at >= 0 ? at + tail.length : Math.min(r.splitter.at, ev.text.length);
                }
                r.done = true;
            }
            r.text = ev.text;
            for (const p of r.splitter.take(ev.text, r.done)) {
                r.pieces.push({ state: 'waiting', clips: [], complete: false, ...p });
            }
            this.fetchVoices(r);
            this.checkFinished(r);
        }

        /** Makes speech a couple of pieces ahead and hands it over in order. */
        fetchVoices(r) {
            for (const p of r.pieces.filter((x) => x.state !== 'said').slice(0, 3)) {
                if (p.state !== 'waiting') continue;
                p.state = 'making';
                if (this.acted && (this.slow > 1 || r.pieces.some((x) => x.backup))) p.backup = true;
                this.speakFor(r, p);
            }
        }

        /** Gets the sound for one piece. A piece handed to the stand-in starts again here, and the first try is ignored. */
        speakFor(r, p) {
            const go = p.go = {};
            const current = () => p.go === go && this.wanted(r, p);
            const made = !this.acted ? Voice.say(p.text, this.voice, this.speed).then((pcm) => { if (current()) this.addClip(r, p, pcm); })
                : p.backup ? this.askStandIn(r, p, current, 'Their acted voice was too slow. The Voice Bridge window on your laptop may say why.') : this.act(r, p, current);
            made.catch((e) => {
                if (current()) this.set({ problem: e.message });
            }).then(() => {
                if (!current()) return;
                p.complete = true;
                this.handOver(r);
                this.settle(p);
                this.fetchVoices(r);
                this.checkFinished(r);
            });
        }

        wanted(r, p) {
            return this.reply === r && !this.over && r.pieces.includes(p);
        }

        line(p) {
            return { voice_id: this.voice, text: p.text, direction: p.direction, speed: this.speed };
        }

        /** One line from an acted voice, a phrase at a time. Kokoro says it if they can't. */
        async act(r, p, current) {
            p.job = '';
            // Lines are made in the order they are asked for, so ask in order.
            const turn = this.starting.then(() => (current() ? Voice.ask('POST', '/start', this.line(p)) : null));
            this.starting = turn.catch(() => {});
            const begun = await turn;
            if (!begun) return;
            if (!begun.job) {
                if (current()) this.useStandIn(r, p, begun, begun.backup);
                return;
            }
            p.job = begun.job;
            if (!current()) return void Voice.ask('POST', '/stop', { jobs: [begun.job] }).catch(() => {});
            let part = null;
            for (let n = 0; ;) {
                try {
                    part = await Voice.ask('GET', `/part?job=${begun.job}&n=${n}`);
                } catch (e) {
                    part = { state: 'failed', error: e.message };
                }
                if (!current()) return;
                if (part.state === 'part') {
                    n++;
                    if (this.standIn) this.set({ standIn: '' });
                    this.addClip(r, p, Voice.pcm(part.pcm));
                } else if (part.state !== 'wait') {
                    break;
                }
            }
            if (part.state === 'end' || p.clips.length) return;
            await this.askStandIn(r, p, current, part.error);
        }

        async askStandIn(r, p, current, why) {
            if (p.clips.length) return;      // they've already said some of it, so don't start it again
            const begun = await Voice.ask('POST', '/start', { ...this.line(p), backup: true });
            if (current()) this.useStandIn(r, p, begun, why || begun.backup);
        }

        useStandIn(r, p, begun, why) {
            this.set({ standIn: why });
            this.addClip(r, p, Voice.pcm(begun.pcm));
        }

        /** Tells the laptop not to bother with lines nobody will hear. */
        dropJobs(r) {
            const jobs = r.pieces.filter((p) => p.job && !p.complete).map((p) => p.job);
            if (jobs.length) Voice.ask('POST', '/stop', { jobs }).catch(() => {});
        }

        addClip(r, p, pcm) {
            p.clips.push({ id: nextId++, pcm, state: 'ready' });
            if (this.wanted(r, p)) this.handOver(r);
        }

        /** Gives the phone everything that can be played without skipping ahead. */
        handOver(r) {
            for (const p of r.pieces) {
                for (const clip of p.clips) {
                    if (clip.state !== 'ready') continue;
                    this.pickUp();
                    clip.state = 'queued';
                    window.Phone.play(clip.id, toBase64(new Uint8Array(clip.pcm.buffer, 0, clip.pcm.length * 2)));
                }
                if (!p.complete) return;
            }
        }

        settle(p) {
            if (p.complete && p.clips.every((c) => c.state === 'done')) p.state = 'said';
        }

        /** Playback news from the phone. */
        audio(ev) {
            if (this.over) return;
            if (ev.id === this.ringId) {
                if (ev.ev === 'playend') this.playRing();
                return;
            }
            const r = this.reply;
            const p = r?.pieces.find((x) => x.clips.some((c) => c.id === ev.id));
            if (!p) return;
            const clip = p.clips.find((c) => c.id === ev.id);
            if (ev.ev === 'playstart') {
                clip.state = 'playing';
                clip.began = Date.now();
                if (p.state === 'playing') return;      // carrying on with the same words
                p.state = 'playing';
                this.ear.guarded = true;
                this.spokenLately = (this.spokenLately + ' ' + p.text).slice(-600);
                this.set({ phase: 'speaking', caption: p.text, problem: '' });
                if (this.ear.talking || this.pressed) this.hold();   // you were already talking when the answer arrived
            } else {
                clip.state = 'done';
                this.settle(p);
                this.fetchVoices(r);
                this.checkFinished(r);
            }
        }

        checkFinished(r) {
            if (this.reply !== r || !r.done || r.pieces.some((p) => p.state !== 'said')) return;
            this.reply = null;
            this.quietAt = Date.now();
            this.ear.guarded = false;
            if (this.ringing) this.pickUp();
            this.set({ phase: 'listening' });
            this.sendWaiting();
        }

        // ---- your side -------------------------------------------------------

        mic(pcm) {
            if (this.over || this.ringing || this.muted) return;
            if (this.listen === 'hold') {
                this.pressed?.push(pcm);
                return;
            }
            if (this.lesson) {
                this.lesson.push(pcm);
                if (this.lesson.length * 20 >= 5000) this.taught();
                return;
            }
            const h = this.ear.hear(pcm);
            if (h.ignoring !== this.ignoring) this.set({ ignoring: h.ignoring });
            this.level = Math.max(0, Math.min(1, (h.db + 60) / 45));
            this.onLevel?.(this.level);
            const speaking = this.phase === 'speaking';
            if (h.started && speaking) window.Phone.duck(true);
            // About a third of a second of real talking (a little more in company): stop and listen.
            if (speaking && !this.held && h.voicedMs >= (this.ear.onlyMe ? 440 : 320)) this.hold();
            if (h.maybe) this.hearEarly(h.maybe);
            if (h.finished) {
                window.Phone.duck(false);
                this.heard(h.finished, h.spokeMs, h.asBefore ? this.early : null);
                this.early = null;
            }
        }

        /** Measures how loud you are, so that everyone quieter can be ignored. */
        teach() {
            this.ear.reset();
            window.Phone.duck(false);
            if (this.phase === 'speaking') this.hold();
            this.lesson = [];
            this.set({ muted: false, listen: 'me', problem: 'Talk normally for five seconds…' });
        }

        taught() {
            const level = this.ear.teach(join(this.lesson));
            this.lesson = null;
            this.ear.setOnlyMe(true);
            if (level !== null) this.onTaught?.(level);
            this.letGo();
            this.set({ problem: level === null ? 'Didn\'t hear you. Try that again, a bit louder.' : 'Got it. Anyone clearly quieter than you is ignored now.' });
        }

        /** 'me' = only the closest voice, 'open' = anyone, 'hold' = only while the button is held. */
        setListen(how) {
            this.ear.reset();
            this.ear.setOnlyMe(how === 'me');
            this.pressed = null;
            window.Phone.duck(false);
            this.letGo();
            this.set({ listen: how, ignoring: false });
        }

        press() {
            if (this.over || this.ringing || this.listen !== 'hold' || this.pressed) return;
            clearTimeout(this.releasing);
            this.pressed = [];
            this.set({ muted: false });
            if (this.phase === 'speaking') this.hold();
        }

        release() {
            const parts = this.pressed;
            if (!parts) return;
            this.releasing = setTimeout(() => {      // the last bit of sound is still on its way
                if (this.pressed !== parts) return;
                this.pressed = null;
                this.onChange(this);
                const ms = parts.length * 20;
                if (ms > 500) this.heard(join(parts), ms);
                else if (!this.transcribing) this.letGo();
            }, 200);
        }

        /** Another speaker or headset: you'll sound louder or quieter on it. */
        setLevel(mine, taught) {
            this.ear.mine = this.ear.learned = taught ?? mine ?? null;
            this.ear.taught = taught !== undefined;
        }

        hold() {
            this.held = true;
            this.heldAt = Date.now();
            window.Phone.pause();
            this.set({ phase: 'interrupted' });
        }

        letGo() {
            if (!this.held) return;
            this.held = false;
            const playing = this.reply?.pieces.flatMap((p) => p.clips).find((c) => c.state === 'playing');
            if (playing) playing.began += Date.now() - this.heldAt;
            window.Phone.resume();
            this.set({ phase: this.reply ? 'speaking' : 'listening' });
        }

        /** Starts working out the words at the first short pause, so that they're ready if it was the end. */
        hearEarly(pcm) {
            this.early = null;
            if (this.hearing) return;        // one at a time, or the real one would have to queue
            this.hearing = true;
            this.early = Voice.hear(pcm, [this.name]).catch(() => null).finally(() => { this.hearing = false; });
        }

        async heard(pcm, ms, early) {
            this.transcribing++;
            let text = '';
            try {
                text = (await early) ?? await Voice.hear(pcm, [this.name]);
            } catch (e) {
                this.set({ problem: e.message });
            }
            this.transcribing--;
            if (this.over) return;
            // The end of what they said can still come back through the microphone just after they stop.
            const mine = this.held || this.reply || Date.now() - ms - (this.quietAt || 0) < 3500;
            if (isNoise(text, ms) || (mine && isEcho(text, this.spokenLately))) {
                if (!this.ear.talking && !this.pressed && !this.transcribing && !this.waiting) this.letGo();
                else this.sendWaiting();
                return;
            }
            this.onLearned?.(this.ear.learn(pcm));
            this.waiting = (this.waiting + ' ' + text).trim();
            this.set({ mine: this.waiting, problem: '' });
            await this.sendWaiting();
        }

        /** Sends what was heard once you've really stopped, interrupting the character if needed. */
        async sendWaiting() {
            if (this.over || !this.waiting || this.ear.talking || this.pressed || this.transcribing || this.sending) return;
            this.sending = true;
            const text = this.waiting;
            this.waiting = '';
            try {
                if (this.reply) await this.interrupt();
            } catch (e) {
                this.set({ problem: e.message });
            }
            this.sending = false;
            if (this.over) return;
            this.set({ mine: text });
            this.ask(text);
        }

        /** Typed during the call. */
        type(text) {
            this.waiting = (this.waiting + ' ' + text).trim();
            this.sendWaiting();
        }

        async interrupt() {
            const r = this.reply;
            const now = this.held ? this.heldAt : Date.now();
            this.dropJobs(r);
            this.reply = null;
            this.held = false;
            this.ear.guarded = false;
            window.Phone.flush();
            window.Phone.duck(false);
            await window.Engine.ask('cut', { keep: this.saidSoFar(r, now) });
        }

        /** The part of the written reply that was heard, ending in a dash if cut mid-sentence. */
        saidSoFar(r, now) {
            let keep = '';
            for (const p of r.pieces) {
                const written = r.text.slice(p.from, p.to);
                if (p.state === 'said') {
                    keep = r.text.slice(0, p.to);
                } else if (p.state === 'playing') {
                    const lasts = (c) => (c.pcm.length / PLAY_RATE) * 1000;
                    const gone = (c) => (c.state === 'done' ? lasts(c) : c.state === 'playing' ? Math.min(lasts(c), Math.max(0, now - c.began)) : 0);
                    const add = (f) => p.clips.reduce((n, c) => n + f(c), 0);
                    // While the end is still being made, guess how long it will be.
                    const length = p.complete ? add(lasts) : Math.max(add(lasts) + 300, p.text.length * 70);
                    const share = add(gone) / length;
                    if (share > 0.92) return r.text.slice(0, p.to).trim();
                    const start = /^\s*(?:\[[^\]\n]*\]\s*)*/.exec(written)[0].length;       // directions take no time
                    const upTo = written.slice(0, start + Math.floor((written.length - start) * share)).replace(/\S*$/, '').replace(/\[[^\]\n]*$/, '').trimEnd();
                    if (/[\p{L}\p{N}]/u.test(forVoice(upTo))) return r.text.slice(0, p.from) + upTo.replace(/[,;:.\s-]+$/, '') + '—';
                    break;
                } else {
                    break;
                }
            }
            return keep.trim();
        }

        mute(on) {
            this.ear.reset();
            this.pressed = null;
            this.set({ muted: on, ignoring: false });
            if (on) {
                window.Phone.duck(false);
                this.letGo();
            }
        }

        async end(problem) {
            if (this.over) return;
            this.over = true;
            this.ringing = false;
            clearInterval(this.watch);
            window.Phone.flush();
            const r = this.reply;
            const now = Date.now();
            if (r) this.dropJobs(r);
            this.reply = null;
            this.onEnd(problem || '');
            try {
                if (r && r.pieces.some((p) => p.state !== 'said')) await window.Engine.ask('cut', { keep: this.saidSoFar(r, now) });
                await window.Engine.ask('call', { on: false });
            } catch { /* SillyTavern went away; nothing to tidy */ }
            this.onTidy?.();
        }
    }

    window.Call = Call;
    window.Voice = Voice;
    window.CallAudio = { fromBase64 };
})();
