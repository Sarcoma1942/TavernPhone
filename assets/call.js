// One phone call: ring, listen, answer, get interrupted.
(function () {
    'use strict';
    const { Splitter, isEcho, isNoise, Ear, join, wav, toBase64, fromBase64, forVoice } = window.Speech;
    const PLAY_RATE = 24000;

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
        /** @param {{name:string, avatar:string, voice:string, onChange:Function, onEnd:Function}} o */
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
            this.spokenLately = '';
        }

        set(change) {
            Object.assign(this, change);
            this.onChange(this);
        }

        async start() {
            this.onChange(this);
            this.ringing = true;
            this.playRing();
            try {
                await Voice.voices();
                await window.Engine.ask('connect');
                if (this.over) return;       // hung up while waiting
                await window.Engine.ask('call', { on: true, hello: this.hello });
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
                tag, text: '', done: false, splitter: new Splitter(this.name),
                pieces: [],       // {id, text, from, to, state: waiting|ready|queued|playing|said}
                startedAt: Date.now(),
            };
            if (!this.ringing) this.set({ phase: 'thinking', caption: '' });
            window.Engine.ask('send', { tag, text, think: this.think }).catch((e) => {
                if (this.reply?.tag !== tag) return;
                this.reply = null;
                this.trouble(e.message);
            });
        }

        trouble(message) {
            if (this.over) return;
            if (this.ringing) return this.fail(new Error(message));
            this.set({ problem: message, phase: 'listening' });
        }

        /** Text and endings from SillyTavern. */
        engine(ev) {
            if (ev.ev === 'waking') return void this.set({ waking: ev.seconds });
            const r = this.reply;
            if (!r || ev.tag !== r.tag || this.over) return;
            if (ev.ev === 'failed') {
                this.reply = null;
                this.trouble(ev.error);
                return;
            }
            if (ev.restart) {        // what we had was the model thinking, not the character talking
                window.Phone.flush();
                r.pieces = [];
                r.text = '';
                r.splitter = new Splitter(this.name);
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
                const piece = { id: nextId++, state: 'waiting', ...p };
                r.pieces.push(piece);
            }
            this.fetchVoices(r);
            this.checkFinished(r);
        }

        /** Makes speech a couple of pieces ahead and hands it over in order. */
        fetchVoices(r) {
            for (const p of r.pieces.filter((x) => x.state !== 'said').slice(0, 3)) {
                if (p.state !== 'waiting') continue;
                p.state = 'making';
                Voice.say(p.text, this.voice, this.speed).then((pcm) => {
                    p.pcm = pcm;
                    p.state = 'ready';
                }, (e) => {
                    p.state = 'said';
                    this.set({ problem: e.message });
                }).then(() => {
                    if (this.reply !== r || this.over || !r.pieces.includes(p)) return;
                    this.handOver(r);
                    this.fetchVoices(r);
                    this.checkFinished(r);
                });
            }
        }

        handOver(r) {
            for (const p of r.pieces) {
                if (p.state === 'waiting' || p.state === 'making') return;
                if (p.state !== 'ready') continue;
                this.pickUp();
                p.state = 'queued';
                window.Phone.play(p.id, toBase64(new Uint8Array(p.pcm.buffer)));
            }
        }

        /** Playback news from the phone. */
        audio(ev) {
            if (this.over) return;
            if (ev.id === this.ringId) {
                if (ev.ev === 'playend') this.playRing();
                return;
            }
            const r = this.reply;
            const p = r?.pieces.find((x) => x.id === ev.id);
            if (!p) return;
            if (ev.ev === 'playstart') {
                p.state = 'playing';
                p.began = Date.now();
                this.ear.guarded = true;
                this.spokenLately = (this.spokenLately + ' ' + p.text).slice(-600);
                this.set({ phase: 'speaking', caption: p.text, problem: '' });
                if (this.ear.talking || this.pressed) this.hold();   // you were already talking when the answer arrived
            } else {
                p.state = 'said';
                this.fetchVoices(r);
                this.checkFinished(r);
            }
        }

        checkFinished(r) {
            if (this.reply !== r || !r.done || r.pieces.some((p) => p.state !== 'said')) return;
            this.reply = null;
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
            const h = this.ear.hear(pcm);
            if (h.ignoring !== this.ignoring) this.set({ ignoring: h.ignoring });
            this.level = Math.max(0, Math.min(1, (h.db + 60) / 45));
            this.onLevel?.(this.level);
            const speaking = this.phase === 'speaking';
            if (h.started && speaking) window.Phone.duck(true);
            // About a third of a second of real talking (a little more in company): stop and listen.
            if (speaking && !this.held && h.voicedMs >= (this.ear.onlyMe ? 440 : 320)) this.hold();
            if (h.finished) {
                window.Phone.duck(false);
                this.heard(h.finished, h.spokeMs);
            }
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
        setLevel(mine) {
            this.ear.mine = this.ear.learned = mine ?? null;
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
            const playing = this.reply?.pieces.find((p) => p.state === 'playing');
            if (playing) playing.began += Date.now() - this.heldAt;
            window.Phone.resume();
            this.set({ phase: this.reply ? 'speaking' : 'listening' });
        }

        async heard(pcm, ms) {
            this.transcribing++;
            let text = '';
            try {
                text = await Voice.hear(pcm, [this.name]);
            } catch (e) {
                this.set({ problem: e.message });
            }
            this.transcribing--;
            if (this.over) return;
            const mine = this.held || this.reply;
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
                    const length = (p.pcm.length / PLAY_RATE) * 1000;
                    const share = Math.min(1, Math.max(0, (now - p.began) / length));
                    if (share > 0.92) return r.text.slice(0, p.to).trim();
                    const upTo = written.slice(0, Math.floor(written.length * share)).replace(/\S*$/, '').trimEnd();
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
            window.Phone.flush();
            const r = this.reply;
            const now = Date.now();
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
