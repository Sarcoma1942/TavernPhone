// Turning written replies into speech, and microphone sound into utterances. No page or phone code here.
(function (root) {
    'use strict';

    const RATE = 16000;

    /** What gets read out: no *actions*, thinking, markdown, emoji or "Name:" labels. */
    function forVoice(raw, name) {
        let t = String(raw || '').replace(/\r/g, '');
        t = t.replace(/<(think|thinking|reasoning)>[\s\S]*?(<\/\1>|$)/gi, ' ');
        t = t.replace(/<!--[\s\S]*?(-->|$)/g, ' ').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/<[^>\n]{1,80}>/g, ' ');
        t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
        t = t.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*[^*]*(\*|$)/g, ' ');
        t = t.replace(/\(\(?\s*ooc[^)]*\)?\)/gi, ' ').replace(/\[[^\]]*\]/g, ' ');
        if (name) t = t.replace(new RegExp('^\\s*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*:', 'gim'), ' ');
        t = t.replace(/^\s*[#>-]+\s+/gm, '').replace(/(^|\s)_([^_]+)_(?=\W|$)/g, '$1$2').replace(/[`~#|]/g, ' ');
        t = t.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, ' ').replace(/["“”«»]/g, ' ');
        return t.replace(/\s+/g, ' ').replace(/\s+([,.!?;:…])/g, '$1').trim();
    }

    // A direction for an acted voice, such as [teasing, trying not to laugh]. Never read out.
    const DIRECTION = /\[([^\]\n]{1,300})\](?!\()/g;
    const withoutDirections = (t) => String(t || '').replace(DIRECTION, ' ').replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+/gm, '').trim();

    const SHORT = /(?:^|\s)(?:mr|mrs|ms|dr|st|sr|jr|vs|etc|prof|no|e\.g|i\.e)\.$/i;

    /**
     * Cuts a growing reply into pieces to speak. Each piece remembers where it ends in the written
     * text, so an interrupted reply can be cut at what was really said, and the direction it is spoken with.
     */
    class Splitter {
        /** acted = longer pieces, because a voice acts a few sentences together much better than one at a time */
        constructor(name, acted = false) {
            this.name = name;
            this.least = acted ? [40, 140] : [2, 20];      // letters in the first piece, and in later ones
            this.acted = acted;
            this.at = 0;      // how far into the written text has been handed out
            this.count = 0;
            this.direction = '';
            this.last = null;
        }

        /** The finished text can be tidied up by SillyTavern, so find our place in it again. */
        moved(before, now) {
            const given = before.slice(0, this.at);
            if (!given || now.startsWith(given)) return;
            const tail = this.last ? before.slice(this.last.from, this.last.to).trim() : '';
            const at = tail ? now.lastIndexOf(tail) : -1;
            this.at = at >= 0 ? at + tail.length : Math.min(this.at, now.length);
        }

        /** @returns {{text: string, direction: string, from: number, to: number}[]} */
        take(full, final) {
            const out = [];
            const opened = /<(think|thinking|reasoning)>/i.exec(full);
            if (opened && this.at <= opened.index) {
                const close = /<\/(think|thinking|reasoning)>/i.exec(full);
                if (!close) {
                    if (!final) return out;
                    this.at = full.length;
                    return out;
                }
                this.at = close.index + close[0].length;
            }
            for (;;) {
                const end = this.nextEnd(full, final);
                if (end <= this.at) break;
                const written = full.slice(this.at, end);
                const found = [...written.matchAll(DIRECTION)];
                // One before the first word is for these words. A later one is for what comes next.
                const ahead = found.filter((d) => !/[\p{L}\p{N}]/u.test(forVoice(written.slice(0, d.index), this.name)));
                if (ahead.length) this.direction = ahead.map((d) => d[1].trim()).join(', ');
                const piece = { text: forVoice(written, this.name), direction: this.direction, from: this.at, to: end };
                if (found.length > ahead.length) this.direction = found[found.length - 1][1].trim();
                this.at = end;
                if (/[\p{L}\p{N}]/u.test(piece.text)) {
                    out.push(piece);
                    this.last = piece;
                    this.count++;
                }
            }
            return out;
        }

        nextEnd(full, final) {
            const rest = full.slice(this.at);
            if (!rest.trim()) return this.at;
            const least = this.least[this.count === 0 ? 0 : 1];
            const ends = /[.!?…]+["'”’)*]*(?=[\s[])|\n+/g;
            let m;
            while ((m = ends.exec(rest))) {
                const upTo = rest.slice(0, m.index + m[0].length);
                if ((upTo.match(/\*/g) || []).length % 2) continue;          // inside an *action*
                if (/\[[^\]\n]{0,250}$/.test(upTo)) continue;                 // inside a [direction]
                if (SHORT.test(upTo)) continue;                                // "Dr." isn't an ending
                const length = withoutDirections(upTo).length;
                const turning = length > 1 && /^\s*\[/.test(rest.slice(upTo.length));    // the next bit is said differently
                if (length < least && !turning) continue;                      // join tiny bits together
                return this.at + upTo.length;
            }
            if (final) return full.length;
            // A long opening sentence: start speaking at a comma rather than waiting for the end.
            const start = rest.lastIndexOf(']') + 1;
            if (!this.acted && this.count === 0 && rest.length - start > 90 && !rest.includes('*') && !rest.slice(start).includes('[')) {
                const comma = rest.slice(0, rest.length - 1).lastIndexOf(', ');
                if (comma - start > 35) return this.at + comma + 1;
            }
            return this.at;
        }
    }

    const words = (s) => String(s || '').toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];

    /** True when the "heard" words are the character's own voice coming back through the microphone. */
    function isEcho(heard, spoken) {
        const h = words(heard);
        if (h.length < 3) return false;
        const own = new Set(words(spoken));
        return h.filter((w) => own.has(w)).length / h.length >= 0.8;
    }

    // Whisper writes these when it is given noise.
    const NOTHING = /^(you|thank you|thanks( for watching)?|bye|\.+|\[.*\]|\(.*\))[.!]?$/i;
    const CREDITS = /^(thanks|thank you)( so much)? for (watching|listening)|^(subtitles|captions|transcribed) by\b|^please subscribe\b/i;
    const isNoise = (text, ms) => !/[\p{L}\p{N}]/u.test(text) || CREDITS.test(text.trim()) || (ms < 700 && NOTHING.test(text.trim()));

    const loudness = (pcm) => {
        let sum = 0;
        for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
        return 20 * Math.log10(Math.sqrt(sum / Math.max(1, pcm.length)) / 32768 + 1e-6);
    };

    /** How loud a stretch of talking was: its louder frames, so pauses don't count. */
    function levelOf(pcm) {
        const all = [];
        for (let i = 0; i + 320 <= pcm.length; i += 320) all.push(loudness(pcm.subarray(i, i + 320)));
        all.sort((a, b) => b - a);
        return all.length ? all[Math.floor(Math.min(all.length, 50) * 0.3)] : -96;
    }

    /**
     * Hears when someone starts and stops talking, from loudness compared with the room. With "onlyMe" it also
     * learns how loud you are, and ignores voices that are clearly quieter: you're closest to your microphone.
     */
    class Ear {
        /** sensitivity 0 to 100, pauseMs = silence that ends a turn */
        constructor({ sensitivity = 60, pauseMs = 700, onlyMe = false, mine = null } = {}) {
            this.sensitivity = sensitivity;
            this.closer = 10 + (sensitivity - 60) * 0.05;  // dB quieter than you usually are = someone further away
            this.taught = false;                           // your level was measured on purpose, so nothing overheard changes it
            this.mine = this.learned = mine;               // your usual loudness in dB, null until known
            this.setOnlyMe(onlyMe);
            this.pauseMs = pauseMs;
            this.maybeMs = 240;                            // a pause this long may turn out to be the end
            this.room = -60;
            this.guarded = false;                          // true while the character is speaking
            this.reset();
        }

        setOnlyMe(yes) {
            this.onlyMe = yes;
            const s = this.sensitivity - 60;               // steeper below the middle, so that 0 only hears loud, close speech
            this.margin = 12 - s * 0.15 + (yes ? 3 : 0);    // dB above the room
            this.lowest = Math.min(-22, -51 - s * (s < 0 ? 0.45 : 0.15) + (yes ? 6 : 0));      // never trigger below this
            this.startMs = yes ? 180 : 120;
        }

        /** Something you really said, to learn your loudness from. Louder counts more: the nearest voice is yours. */
        learn(pcm) {
            const level = levelOf(pcm);
            if (this.taught) return this.mine;
            if (this.mine === null) this.mine = level;
            else if (level > this.mine) this.mine += (level - this.mine) * 0.6;
            else if (level > this.mine - 6) this.mine += (level - this.mine) * 0.05;
            this.learned = this.mine;
            return this.mine;
        }

        /** You, talking on purpose for a few seconds. */
        teach(pcm) {
            const level = levelOf(pcm);
            if (level < this.room + 8) return null;        // that was silence
            this.mine = this.learned = level;
            this.taught = true;
            return level;
        }

        reset() {
            this.talking = false;
            this.voiced = 0;
            this.quiet = 0;
            this.recent = [];
            this.take = null;
            this.maybe = false;
            this.voicedTotal = 0;
            this.power = 0;
            this.peak = -200;
        }

        /**
         * @param {Int16Array} pcm one frame at 16 kHz
         * @returns {{db:number, started?:boolean, voicedMs:number, maybe?:Int16Array, finished?:Int16Array, asBefore?:boolean}}
         * maybe = everything said up to a pause that may be the end; asBefore = it was, and nothing was said after it
         */
        hear(pcm) {
            const ms = (pcm.length / RATE) * 1000;
            const db = loudness(pcm);
            // However noisy the room, your own usual loudness has to be enough.
            const enough = this.onlyMe && this.mine !== null ? this.mine - this.closer - 2 : -16;
            const line0 = Math.max(Math.min(this.room + this.margin, enough), this.lowest) + (this.guarded ? 5 : 0) - (this.talking ? 4 : 0);
            const usual = this.onlyMe && this.mine !== null ? this.mine - this.closer - (this.talking ? 3 : 0) : -200;
            // Distant voices have loud moments too, so distance is judged over about an eighth of a second.
            this.power += (10 ** (db / 10) - this.power) * Math.min(1, ms / 125);
            const smooth = 10 * Math.log10(this.power + 1e-12);
            // Once the loudest voice in a turn stops, the turn is over, whoever else goes on talking.
            this.peak = this.talking ? Math.max(this.peak, smooth) : -200;
            const near = this.onlyMe ? Math.max(usual, this.peak - 12) : -200;
            const loud = db > line0 && smooth > near;
            const far = !loud && !this.talking && db > line0;
            if (!loud && !far && !this.talking) this.room += (db - this.room) * (db < this.room ? 0.2 : 0.02);
            else if (loud || far) this.room += 0.004 * ms / 20;   // a room that got louder for good stops counting as talk

            // Heard but ignored. Let the bar down slowly, in case it's you talking more softly now.
            this.farMs = far ? (this.farMs || 0) + ms : Math.max(0, (this.farMs || 0) - ms / 4);
            if (far && !this.taught && this.mine > this.learned - 6) this.mine -= ms * (3 / 60000);

            const out = { db, voicedMs: 0, ignoring: this.farMs > 600 };
            if (!this.talking) {
                this.recent.push(pcm);
                while (this.recent.length * ms > 400) this.recent.shift();
                this.voiced = loud ? this.voiced + ms : Math.max(0, this.voiced - ms);
                if (this.voiced >= this.startMs) {
                    this.talking = true;
                    this.quiet = 0;
                    this.voicedTotal = this.voiced;
                    this.take = this.recent;
                    this.recent = [];
                    out.started = true;
                }
            } else {
                this.take.push(pcm);
                if (loud) {
                    this.quiet = 0;
                    this.voicedTotal += ms;
                } else {
                    this.quiet += ms;
                }
                if (loud) {
                    this.maybe = false;
                } else if (!this.maybe && this.quiet >= this.maybeMs && this.quiet < this.pauseMs) {
                    this.maybe = true;
                    out.maybe = join(this.take);
                }
                if (this.quiet >= this.pauseMs || this.take.length * ms > 30000) {
                    out.finished = join(this.take);
                    out.spokeMs = this.voicedTotal;
                    out.asBefore = this.maybe;
                    this.maybe = false;
                    this.talking = false;
                    this.voiced = 0;
                    this.take = null;
                }
            }
            out.voicedMs = this.talking ? this.voicedTotal : 0;
            return out;
        }
    }

    function join(parts) {
        const all = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of parts) {
            all.set(p, at);
            at += p.length;
        }
        return all;
    }

    function wav(pcm, rate = RATE) {
        const bytes = new Uint8Array(44 + pcm.length * 2);
        const v = new DataView(bytes.buffer);
        const put = (at, s) => { for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i); };
        put(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); put(8, 'WAVEfmt ');
        v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
        v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
        put(36, 'data'); v.setUint32(40, pcm.length * 2, true);
        bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2), 44);
        return bytes;
    }

    function toBase64(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
    }

    function fromBase64(b64) {
        const s = atob(b64);
        const bytes = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
        return bytes;
    }

    root.Speech = { RATE, forVoice, withoutDirections, Splitter, isEcho, isNoise, Ear, join, wav, toBase64, fromBase64 };
})(typeof window === 'undefined' ? globalThis : window);
