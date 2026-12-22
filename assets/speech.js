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

    const SHORT = /(?:^|\s)(?:mr|mrs|ms|dr|st|sr|jr|vs|etc|prof|no|e\.g|i\.e)\.$/i;

    /**
     * Cuts a growing reply into pieces to speak. Each piece remembers where it ends in the written
     * text, so an interrupted reply can be cut at what was really said.
     */
    class Splitter {
        constructor(name) {
            this.name = name;
            this.at = 0;      // how far into the written text has been handed out
            this.count = 0;
        }

        /** @returns {{text: string, from: number, to: number}[]} */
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
                const piece = { text: forVoice(full.slice(this.at, end), this.name), from: this.at, to: end };
                this.at = end;
                if (/[\p{L}\p{N}]/u.test(piece.text)) {
                    out.push(piece);
                    this.count++;
                }
            }
            return out;
        }

        nextEnd(full, final) {
            const rest = full.slice(this.at);
            if (!rest.trim()) return this.at;
            const least = this.count === 0 ? 2 : 20;
            const ends = /[.!?…]+["'”’)*]*(?=\s)|\n+/g;
            let m;
            while ((m = ends.exec(rest))) {
                const upTo = rest.slice(0, m.index + m[0].length);
                if ((upTo.match(/\*/g) || []).length % 2) continue;          // inside an *action*
                if (SHORT.test(upTo)) continue;                                // "Dr." isn't an ending
                if (upTo.trim().length < least) continue;                      // join tiny bits together
                return this.at + upTo.length;
            }
            if (final) return full.length;
            // A long opening sentence: start speaking at a comma rather than waiting for the end.
            if (this.count === 0 && rest.length > 90 && !rest.includes('*')) {
                const comma = rest.slice(0, rest.length - 1).lastIndexOf(', ');
                if (comma > 35) return this.at + comma + 1;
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
    const isNoise = (text, ms) => !/[\p{L}\p{N}]/u.test(text) || (ms < 700 && NOTHING.test(text.trim()));

    /** Hears when someone starts and stops talking, from loudness compared with the room. */
    class Ear {
        /** sensitivity 0 to 100, pauseMs = silence that ends a turn */
        constructor({ sensitivity = 60, pauseMs = 700 } = {}) {
            this.margin = 21 - sensitivity * 0.15;       // dB above the room: 21 (deaf) to 6 (twitchy)
            this.lowest = -42 - sensitivity * 0.15;      // never trigger below this
            this.pauseMs = pauseMs;
            this.room = -60;
            this.guarded = false;                          // true while the character is speaking
            this.reset();
        }

        reset() {
            this.talking = false;
            this.voiced = 0;
            this.quiet = 0;
            this.recent = [];
            this.take = null;
            this.voicedTotal = 0;
        }

        /**
         * @param {Int16Array} pcm one frame at 16 kHz
         * @returns {{db:number, started?:boolean, voicedMs:number, finished?:Int16Array}}
         */
        hear(pcm) {
            const ms = (pcm.length / RATE) * 1000;
            let sum = 0;
            for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
            const db = 20 * Math.log10(Math.sqrt(sum / Math.max(1, pcm.length)) / 32768 + 1e-6);
            const line = Math.max(this.room + this.margin, this.lowest) + (this.guarded ? 5 : 0) - (this.talking ? 4 : 0);
            const loud = db > line;
            if (!loud && !this.talking) this.room += (db - this.room) * (db < this.room ? 0.2 : 0.02);
            else if (loud) this.room += 0.004 * ms / 20;   // a room that got louder for good stops counting as talk

            const out = { db, voicedMs: 0 };
            if (!this.talking) {
                this.recent.push(pcm);
                while (this.recent.length * ms > 400) this.recent.shift();
                this.voiced = loud ? this.voiced + ms : Math.max(0, this.voiced - ms);
                if (this.voiced >= 120) {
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
                if (this.quiet >= this.pauseMs || this.take.length * ms > 30000) {
                    out.finished = join(this.take);
                    out.spokeMs = this.voicedTotal;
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

    root.Speech = { RATE, forVoice, Splitter, isEcho, isNoise, Ear, wav, toBase64, fromBase64 };
})(typeof window === 'undefined' ? globalThis : window);
