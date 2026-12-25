// Reads a chat message out loud, also while it is still being written. Calls have their own way of talking, in call.js.
(function () {
    'use strict';
    const { Splitter, toBase64 } = window.Speech;
    const Voice = window.Voice;
    const PATIENCE = Object.assign({ voice: 25 }, window.PATIENCE);     // seconds without any sound
    let nextId = 1000000;       // clear of the numbers calls use

    class Reader {
        /**
         * @param {{name:string, voice:string, speed:number, tag?:string, onChange:Function, onStandIn:Function, onEnd:Function}} o
         * onEnd gets the problem, if there was one, and whether anything was said
         */
        constructor(o) {
            Object.assign(this, o);
            this.acted = this.voice.startsWith('acted:');
            this.talking = false;
            this.over = false;
            this.spoke = false;
            this.done = false;       // the message is complete
            this.made = false;       // and so is the sound for it
            this.playing = new Set();
            this.standIn = '';       // why another voice has taken over
            this.begin();
            this.run();
        }

        begin() {
            this.splitter = new Splitter(this.name, this.acted);
            this.text = '';
            this.pieces = [];
            this.take = {};
        }

        /** The message so far. "restart" = what came before was the model thinking, not the character talking. */
        feed(text, done, restart) {
            if (this.over) return;
            if (restart) {
                this.begin();
                this.playing.clear();
                window.Phone.flush();
            }
            if (done) this.splitter.moved(this.text, text);
            this.text = text;
            this.done = done;
            for (const p of this.splitter.take(text, done)) this.pieces.push({ text: p.text, direction: p.direction || manner(text.slice(p.from, p.to)) });
            this.wake?.();
        }

        async run() {
            let problem = '';
            try {
                if (this.acted) await Voice.prepare(this.voice);
                while (!this.over) {
                    const p = this.pieces.shift();
                    if (p) await this.say(p);
                    else if (this.done) break;
                    else await new Promise((r) => { this.wake = r; });
                }
            } catch (e) {
                problem = e.message;
            }
            this.made = true;
            this.finish(problem);
        }

        async say(p) {
            const take = this.take;
            const current = () => !this.over && take === this.take;
            if (!this.acted) {
                let pcm;
                try {
                    pcm = await Voice.say(p.text, this.voice, this.speed);
                } catch (e) {
                    if (current()) throw e;
                    return;
                }
                if (current()) this.play(pcm);
                return;
            }
            let heard = Date.now();
            let any = false;
            const onPart = (pcm) => {
                heard = Date.now();
                if (!current()) return;
                any = true;
                this.play(pcm);
            };
            if (!this.standIn) {
                let why = 'Their acted voice was too slow.';
                try {
                    const said = await Voice.act(p.text, this.voice, p.direction, { onPart, going: () => current() && Date.now() - heard < PATIENCE.voice * 1000 });
                    if (said.backup) {
                        onPart(said.pcm);
                        if (current()) this.onStandIn(said.backup);
                    }
                } catch (e) {
                    why = e.message;
                }
                if (any || !current()) return;
                this.standIn = why;
            }
            const begun = await Voice.ask('POST', '/start', { voice_id: this.voice, text: p.text, speed: this.speed, backup: true });
            if (!current()) return;
            this.onStandIn(this.standIn);
            this.play(Voice.pcm(begun.pcm));
        }

        play(pcm) {
            if (!pcm.length) return;
            const id = nextId++;
            this.playing.add(id);
            this.spoke = true;
            window.Phone.play(id, toBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2)));
            if (this.talking) return;
            this.talking = true;
            this.onChange();
        }

        /** Playback news from the phone. */
        audio(ev) {
            if (ev.ev === 'playend' && this.playing.delete(ev.id)) this.finish('');
        }

        finish(problem) {
            if (this.over || !this.made || (this.playing.size && !problem)) return;
            this.over = true;
            this.onEnd(problem, this.spoke);
        }

        stop() {
            if (this.over) return;
            this.over = true;
            this.wake?.();
            window.Phone.flush();
        }
    }

    /** In a text chat nobody writes directions, but "*laughs softly*" before the words is as good as one. */
    function manner(written) {
        return /^\s*\*([^*\n]{3,200})\*/.exec(written)?.[1].trim() || '';
    }

    window.Reader = Reader;
})();
