// Runs inside the SillyTavern page. It lets the phone screen drive SillyTavern through the same
// functions SillyTavern's own buttons use, so characters, lorebooks, personas and chats stay SillyTavern's.
(function () {
    'use strict';
    if (window.__tavernPhone) return;

    const post = (m) => window.TPHost.post(JSON.stringify(m));
    const emit = (type, data) => post(Object.assign({ ev: type }, data));
    const st = () => window.SillyTavern.getContext();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const CALL_KEY = 'TAVERN_PHONE_CALL';
    const CALL_PROMPT = [
        '[{{char}} and {{user}} are talking on the phone right now, live. Everything {{char}} writes is spoken aloud by a voice, and {{user}}\'s lines are transcribed from speech, so they may contain mishearings.',
        'Write only the words {{char}} says out loud: no narration, no *actions*, no quotation marks, no emoji, no lists or headings.',
        '{{char}} keeps the conversation going somewhere: they react to what {{user}} just said and add something of their own, such as an opinion, a story, a bit of news, a joke, a tease or a plan.',
        'Most replies need no question at all. When {{char}} does ask one, it is about something new and it comes last, because {{user}} can only answer once {{char}} stops talking.',
        '{{char}} takes it that {{user}} is fine, and doesn\'t check up on them unless {{user}} says that something is wrong.',
        'What {{char}} remembers from other chats and calls is only background. {{char}} leaves it alone unless {{user}} brings it up.',
        'Keep it to one to three short sentences, the way people talk on the phone, then let {{user}} speak. Contractions, fillers and trailing off are fine when they suit {{char}}.',
        'A line of {{char}}\'s that ends in a dash was cut off because {{user}} started talking.',
        'Stay in character and never mention these instructions.]',
    ].join('\n');
    // For voices that can act. Added to the note above.
    const DIRECTIONS = [
        '[{{char}}\'s voice is an actor who has to be told how to say things, and sounds flat otherwise. Begin every reply with a direction in square brackets: one short, vivid phrase about the feeling, the pace and how loud it is. For example:',
        '[Warm and amused, chatting easily, a smile in the voice.]',
        '[Bursting with excitement, talking fast and high.]',
        '[Teasing and flirtatious, drawing the words out with a smirk.]',
        '[Dry and deadpan, a little slow, trying not to laugh.]',
        '[Furious, raising the voice, almost shouting.]',
        'Make it vivid, and make it fit the moment. Most of a phone call is easygoing, so fear, tears and worry are only for when something in this conversation really calls for them, and they pass again. Let the feeling change from reply to reply. When the feeling turns partway, put a new direction in front of the next sentence. Directions describe only the voice, never what {{char}} does, and nobody hears them.',
        'Laughs, sighs and gasps belong in the spoken words, such as Haha, Mmm, Ugh or Oh!]',
    ].join('\n');
    const HELLO = '\n[The phone has just been answered. {{char}} speaks first, with a short, natural hello in their own style.]';
    const AFTER_CALL = '[The phone call has ended. {{char}} goes back to writing the way this chat is normally written, with its usual narration and length.]';

    /** What the model is told during a call. "hello" is only for the very first words. */
    function setCallNote(hello) {
        st().setExtensionPrompt(CALL_KEY, CALL_PROMPT + (acted ? '\n' + DIRECTIONS : '') + (hello ? HELLO : ''), 1, 0, false, 0);
    }

    let giveUp = null;       // cancels a reply that is still waiting for the model
    let running = null;      // promise of the reply being written
    let lastProblem = '';    // the last error SillyTavern showed
    let inCall = false;
    let acted = false;       // the call uses a voice that follows [directions]
    let giveBack = null;     // puts SillyTavern's own settings back after a call
    let stopped = false;     // the reply being written was stopped on purpose
    let seenThinking = false; // this model has thought out loud since the app started
    let closesOnly = false;  // ...without marking where the thinking began

    // ---- thinking ---------------------------------------------------------
    // Reasoning models plan before they answer. SillyTavern only spots that when its tags are set up just
    // right, and with "Start Reply With: <think>" the opening tag is in the prompt, not in the reply.

    const NAMES = '[\\w-]*think(?:ing)?|reasoning|thoughts?';
    const OPEN = new RegExp(`<(?:${NAMES})>|\\[THINK\\]`, 'i');
    const CLOSE = new RegExp(`</(?:${NAMES})>|\\[/THINK\\]`, 'i');
    const HALF_TAG = /(?:<\/?[\w-]{0,24}|\[\/?[A-Z]{0,5})$/;
    const escaped = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    /** Untagged planning, such as "Okay, Sam wants me to…". Characters talk to you, not about you. */
    function soundsLikePlanning(text, guess) {
        const user = escaped(st().name1 || 'user');
        const who = `(?:the user|${user})`;
        const start = text.trimStart().slice(0, 300);
        // A story can say "Now Sam is…", so in writing only the unmistakable openings count.
        if (guess === 'text') return new RegExp(`^(?:ok|okay|alright|hmm+)\\b[\\s,.!…—-]*(?:so\\b[\\s,]*)?${who} (?:wants|asked|is asking|has asked)\\b`, 'i').test(start);
        return new RegExp(`^(?:ok|okay|alright|all right|right|hmm+|well|so|first|now|let's see|let me see)\\b[\\s,.!…—-]*(?:(?:so|well|now|here|then)\\b[\\s,]*)?${who}(?:'s| (?:wants|is|has|just|asked|asks|said|says|seems|wanted|needs|would like))\\b`, 'i').test(start)
            || new RegExp(`^${who} (?:wants|asked|is asking|has asked|would like|needs) (?:me|for me|to|a|an)\\b`, 'i').test(start)
            || /^[^"“*]{0,200}\b(?:the user (?:wants|is|has|asked|said|just|seems)|I (?:need to|should|must|have to) (?:respond|reply|write|craft|portray|stay in character|simulate|roleplay))\b/i.test(start);
    }

    /**
     * Separates what the character says from what the model was thinking.
     * @param {{final?: boolean, open?: boolean, guess?: 'call' | 'text'}} how open = the reply starts inside its thinking,
     *     guess = also catch thinking that has no tags
     */
    function split(raw, { final = true, open = false, guess = '' } = {}) {
        let rest = String(raw || '');
        const own = st().powerUserSettings?.reasoning || {};
        if (own.prefix?.trim() && own.suffix?.trim()) rest = rest.replace(own.prefix.trim(), '<think>').replace(own.suffix.trim(), '</think>');
        if (open && !OPEN.test(rest.slice(0, 40))) rest = '<think>' + rest;
        let answer = '';
        let thinking = '';
        let unfinished = false;
        for (;;) {
            const from = OPEN.exec(rest);
            const to = CLOSE.exec(rest);
            if (to && (!from || to.index < from.index)) {      // closed without being opened: all of it was thinking
                thinking += answer + rest.slice(0, to.index);
                answer = '';
                rest = rest.slice(to.index + to[0].length);
            } else if (from) {
                answer += rest.slice(0, from.index);
                rest = rest.slice(from.index + from[0].length);
                const end = CLOSE.exec(rest);
                thinking += rest.slice(0, end ? end.index : rest.length);
                rest = end ? rest.slice(end.index + end[0].length) : '';
                unfinished = !end;
            } else {
                answer += rest;
                break;
            }
        }
        if (!final) answer = answer.replace(HALF_TAG, '');
        if (guess && !thinking && answer) {
            if (soundsLikePlanning(answer, guess)) {
                thinking = answer;
                answer = '';
                unfinished = true;
            } else if (!final && /^\s*(?:ok|okay|alright|all|right|hmm+|well|so|first|now|let's|let)\b/i.test(answer) && answer.trim().split(/\s+/).length < 8) {
                answer = '';      // could go either way, so wait for a few more words
            }
        }
        return { answer: thinking ? answer.trimStart() : answer, thinking: thinking.trim(), unfinished };
    }

    /** Changes a SillyTavern setting for a while. If SillyTavern saves meanwhile, it saves the real value. */
    function lend(settings, key, value) {
        const real = settings[key];
        settings[key] = value;
        Object.defineProperty(settings, 'toJSON', { configurable: true, enumerable: false, value() { return { ...this, [key]: real }; } });
        return () => {
            settings[key] = real;
            delete settings.toJSON;
        };
    }

    /** Sets up one reply to be written with or without thinking. Returns what undoes it. */
    function prepare(think) {
        const c = st();
        const power = c.powerUserSettings;
        const startWith = String(power.user_prompt_bias || '');
        const opened = OPEN.exec(startWith);
        if (think) return { open: !!opened && !CLOSE.test(startWith), undo() {} };
        const undos = [];
        if (opened) undos.push(lend(power, 'user_prompt_bias', startWith.slice(0, opened.index)));
        const thinks = opened || seenThinking || power.reasoning?.auto_parse || c.chat.some((m) => m.extra?.reasoning);
        if (thinks && c.mainApi !== 'openai') {
            // Hand the model a finished, empty thought, so the next thing it writes is the answer.
            const tag = opened?.[0] || OPEN.exec(power.reasoning?.prefix || '')?.[0] || '<think>';
            const empty = `${tag}\n\n${tag[0]}/${tag.slice(1)}\n\n`;
            const add = (data, dryRun) => {
                if (!dryRun && typeof data?.prompt === 'string') data.prompt += (/\s$/.test(data.prompt) ? '' : '\n') + empty;
            };
            c.eventSource.on(c.eventTypes.GENERATE_AFTER_DATA, add);
            undos.push(() => c.eventSource.removeListener(c.eventTypes.GENERATE_AFTER_DATA, add));
        }
        return { open: false, undo: () => undos.forEach((f) => f()) };
    }

    /** Takes thinking out of the finished message and files it where SillyTavern keeps it. */
    async function tidy(index, how) {
        const c = st();
        const m = c.chat[index];
        const filed = String(m.extra?.reasoning || '');
        let found = split(m.mes, { ...how, open: how.open && !filed && !!String(m.mes).trim() });
        // With mismatched tags SillyTavern can file the answer away along with the thinking.
        if (!found.answer.trim() && filed) {
            found = split(filed, { open: true });
            if (!found.thinking) found.thinking = filed;
        }
        if (found.thinking || filed) seenThinking = true;
        if (found.answer.trim() && found.answer !== m.mes) {
            m.extra = Object.assign(m.extra || {}, { reasoning: found.thinking || filed });
            const swipe = m.swipe_info?.[m.swipe_id];
            if (swipe) swipe.extra = Object.assign(swipe.extra || {}, { reasoning: m.extra.reasoning });
            await setMessageText(index, found.answer);
            c.updateReasoningUI?.(index);
        }
        return found.answer;
    }

    /**
     * On a call, a reply that asks one question and then another leaves no room to answer, so it ends at the first.
     * "What? No way! When was that?" is fine: a question of a word or two is only a reaction.
     */
    function askOnce(text, final) {
        const ends = /[.!?…]+["'”’)*]*(?=[\s[]|$)|\n+/g;
        let from = 0;
        let m;
        while ((m = ends.exec(text))) {
            const to = m.index + m[0].length;
            const words = text.slice(from, to).replace(/\[[^\]\n]*\]/g, ' ').match(/[\p{L}\p{N}'’]+/gu) || [];
            from = to;
            if (!m[0].includes('?') || words.length < 4) continue;
            const rest = text.slice(to).replace(/\[[^\]\n]*(\]|$)/g, ' ');
            // Until the reply is finished there may be another question coming, so hold back what follows this one.
            return !final || rest.includes('?') ? text.slice(0, to) : text;
        }
        return text;
    }

    // ---- directions ----------------------------------------------------------
    // They stay in the messages during a call, because the model keeps writing what it sees itself write.
    // Afterwards they are taken out, so the chat reads normally.

    const DIRECTED = 'tavern_phone_directed';
    const plain = (t) => String(t).replace(/\[[^\]\n]{1,300}\](?!\()/g, ' ').replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+/gm, '').trim();

    async function markDirected(index) {
        const m = st().chat[index];
        if (!inCall || !acted || plain(m.mes) === String(m.mes).trim()) return;
        m.extra = Object.assign(m.extra || {}, { [DIRECTED]: true });
        await st().saveChat();
    }

    async function clearDirections() {
        const c = st();
        let changed = false;
        c.chat.forEach((m, i) => {
            if (!m.extra?.[DIRECTED]) return;
            delete m.extra[DIRECTED];
            m.mes = plain(m.mes) || m.mes;
            if (Array.isArray(m.swipes) && m.swipe_id !== undefined) m.swipes[m.swipe_id] = m.mes;
            const swipe = m.swipe_info?.[m.swipe_id];
            if (swipe?.extra) delete swipe.extra[DIRECTED];
            c.updateMessageBlock(i, m);
            changed = true;
        });
        if (changed) await c.saveChat();
    }

    // ---- memories ------------------------------------------------------------
    // SillyTavern's Vector Storage looks up older messages before every reply, and waits for as long as that takes.
    // A character that answers without them is better than one that never answers.

    const LOOKUP = Object.assign({ hello: 6, call: 1, text: 20 }, window.TPLOOKUP);      // seconds
    let forget = false;      // memories to leave out: true for all of them, or the names of the chats they came from
    let misses = 0;          // slow searches in a row. After two, a call goes on with the memories it has
    let ringing = false;     // the character is about to answer the phone, so there is a moment to look things up
    let looking = false;
    let release = null;      // lets the indexing that was held back during a call go ahead
    let held = null;

    function limitMemories() {
        const search = window.vectors_rearrangeChat;
        if (typeof search !== 'function' || search.limited) return;
        const limited = async (chat, size, abort, type) => {
            if (type === 'quiet') return search(chat, size, abort, type);
            const without = () => emit('memories', { ok: false });
            if (forget && (looking || misses > 1)) st().setExtensionPrompt('4_vectors_data_bank', '', 0, 0);   // an older search's
            if (looking) return without();         // the last search is still going, and another would only queue behind it
            // What an earlier search in this call found is still in the prompt, even if it came too late at the time.
            if (inCall && misses > 1) return emit('memories', { ok: true });
            looking = true;
            const limit = !inCall ? LOOKUP.text : ringing ? LOOKUP.hello : LOOKUP.call;
            const began = Date.now();
            const copy = chat.slice();             // a late answer must not change a prompt that is already on its way
            let late = false;
            const done = Promise.resolve(search(copy, size, abort, type)).catch(() => {}).finally(() => { looking = false; });
            await Promise.race([done, sleep(limit * 1000).then(() => { late = looking; })]);
            misses = late || Date.now() - began >= LOOKUP.call * 1000 ? misses + 1 : 0;
            if (late) return without();
            chat.splice(0, chat.length, ...copy);
            emit('memories', { ok: true });
        };
        limited.limited = true;
        window.vectors_rearrangeChat = limited;

        // Adding new messages to the index keeps the search busy, so on a call that waits until you hang up.
        if (window.fetch.limited) return;
        const send = window.fetch;
        window.fetch = async function (address, ...rest) {
            if (held && String(address) === '/api/vector/insert') await held;
            if (String(address) === '/api/vector/query-multi' && forget) return searchWithout(send, address, rest[0]);
            return send.call(this, address, ...rest);
        };
        window.fetch.limited = true;
    }

    /** The files where the CharMemory extension keeps what a character remembers, shared by all of their chats. */
    function memoryFiles(avatar) {
        const { character_attachments: files, charMemory: own } = st().extensionSettings;
        const names = [own?.fileName, own?.characterFileNames?.[avatar]];
        return (files?.[avatar] || []).filter((f) => /memories\.md$/i.test(f.name || '') || names.includes(f.name));
    }

    const MEMORY = /<memory\b([^>]*)>([\s\S]*?)<\/memory>/gi;
    const unescape = (x) => x.replace(/&quot;/g, '"').replace(/&#0?39;/g, '\'').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

    async function readFile(file) {
        const r = await fetch(file.url, { headers: st().getRequestHeaders(), cache: 'no-store' });
        if (!r.ok) throw new Error('SillyTavern couldn\'t open their memories. Close this app fully, open it again and try once more.');
        return r.text();
    }

    /** Deletes the memories that came from one chat, and keeps the rest. */
    async function dropMemories(avatar, chat) {
        const { saveSettings } = await import(new URL('script.js', document.baseURI).href);
        const { uploadFileAttachment, deleteFileFromServer } = await import(new URL('scripts/chats.js', document.baseURI).href);
        const { getStringHash } = await import(new URL('scripts/utils.js', document.baseURI).href);
        for (const file of memoryFiles(avatar)) {
            const text = await readFile(file);
            const left = text.replace(MEMORY, (all, about) => (unescape(/chat="([^"]*)"/.exec(about)?.[1] || '') === chat ? '' : all)).replace(/\n{3,}/g, '\n\n').trim();
            if (left === text.trim()) continue;
            const files = st().extensionSettings.character_attachments;
            if (left) {
                const data = toBase64(left);
                // A new name, as CharMemory does it, because browsers hold on to what they read from the old one.
                const url = await uploadFileAttachment(`${Date.now()}_${getStringHash(file.name)}.txt`, data);
                if (!url) throw new Error('SillyTavern couldn\'t save their other memories, so nothing was deleted.');
                files[avatar] = files[avatar].map((f) => (f === file ? { ...f, url, size: left.length, created: Date.now() } : f));
                await saveSettings();
                // SillyTavern open on another device still looks at the old file. It has to find the other memories there.
                await uploadFileAttachment(file.url.split('/').pop(), data);
            } else {
                files[avatar] = files[avatar].filter((f) => f !== file);
                await saveSettings();
                await deleteFileFromServer(file.url, true);
            }
            await fetch('/api/vector/purge', {
                method: 'POST', headers: st().getRequestHeaders(), body: JSON.stringify({ collectionId: 'file_' + getStringHash(file.url) }),
            }).catch(() => {});
        }
    }

    function toBase64(text) {
        let s = '';
        for (const b of new TextEncoder().encode(text)) s += String.fromCharCode(b);
        return btoa(s);
    }

    /** The memories in one of those files: which chat each came from, when it was saved and its lines. */
    async function readMemories(file) {
        return [...(await readFile(file)).matchAll(MEMORY)].map(([, about, body]) => ({
            chat: unescape(/chat="([^"]*)"/.exec(about)?.[1] || ''),
            date: unescape(/date="([^"]*)"/.exec(about)?.[1] || ''),
            lines: body.split('\n').map((x) => x.trim()).filter(Boolean),
        }));
    }

    /** A Data Bank search that leaves out the memories the person switched off: all of them, or those from some chats. */
    async function searchWithout(send, address, request) {
        const c = st();
        const { getStringHash } = await import(new URL('scripts/utils.js', document.baseURI).href);
        const files = new Map(memoryFiles(c.characters[c.characterId]?.avatar).map((f) => ['file_' + getStringHash(f.url), f]));
        const search = JSON.parse(request.body);
        const answer = (found) => new Response(JSON.stringify(found), { headers: { 'Content-Type': 'application/json' } });
        const some = Array.isArray(forget) ? forget : null;
        const wanted = search.topK;
        if (some) search.topK = Math.min(100, wanted * 5);         // the best ones may be among those left out
        else search.collectionIds = search.collectionIds.filter((id) => !files.has(id));
        if (!search.collectionIds.length) return answer({});
        const r = await send.call(window, address, { ...request, body: JSON.stringify(search) });
        if (!some || !r.ok) return r;
        const found = await r.json();
        for (const id of Object.keys(found)) {
            let items = found[id].metadata.map((m, i) => ({ m, hash: found[id].hashes[i] }));
            if (files.has(id)) {
                const kept = (await readMemories(files.get(id))).filter((b) => !some.includes(b.chat)).flatMap((b) => b.lines);
                // A search result can hold memories from several chats, or start halfway through one.
                const only = (text) => text.split('\n').filter((x) => x.trim() && kept.some((k) => k.includes(x.trim()))).join('\n');
                items = items.map(({ m, hash }) => ({ m: { ...m, text: only(String(m.text || '')) }, hash })).filter((x) => x.m.text);
            }
            items = items.slice(0, wanted);
            if (items.length) found[id] = { ...found[id], metadata: items.map((x) => x.m), hashes: items.map((x) => x.hash) };
            else delete found[id];
        }
        return answer(found);
    }

    // ---- helpers ----------------------------------------------------------

    function setBox(text) {
        const box = document.getElementById('send_textarea');
        box.value = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function hookToasts() {
        const t = window.toastr;
        if (!t || t.__tp) return;
        t.__tp = true;
        for (const kind of ['error', 'warning']) {
            const original = t[kind];
            t[kind] = function (message, title) {
                const div = document.createElement('div');
                div.innerHTML = String(message || title || '');
                const text = div.textContent.trim();
                if (kind === 'error') lastProblem = text;
                emit('toast', { kind, text });
                return original.apply(this, arguments);
            };
        }
    }

    const connected = () => st().onlineStatus !== 'no_connection';

    const LONGEST_WAIT = 10 * 60e3;
    let connecting = null;

    /**
     * Gets SillyTavern connected to its model. Asking a model behind llama-swap whether it is there can
     * load it first, or wait for ComfyUI to finish, so this can rightly take minutes.
     */
    function ensureConnected() {
        if (connected()) return Promise.resolve();
        if (!connecting) {
            const began = Date.now();
            const tick = setInterval(() => emit('waking', { seconds: Math.round((Date.now() - began) / 1000) }), 1000);
            connecting = connectNow(began).finally(() => {
                clearInterval(tick);
                connecting = null;
            });
        }
        return connecting;
    }

    async function connectNow(began) {
        const c = st();
        const button = document.getElementById({
            openai: 'api_button_openai',
            textgenerationwebui: 'api_button_textgenerationwebui',
            kobold: 'api_button',
            novel: 'api_button_novel',
        }[c.mainApi]);
        if (!button) throw new Error('SillyTavern isn\'t set to your own model. Choose it under API Connections in the full SillyTavern.');
        // Ask first and wait for the answer. That also says what is wrong, which the Connect button doesn't.
        if (c.mainApi === 'textgenerationwebui') await knock(began);
        button.click();
        for (let i = 0; i < 240 && !connected(); i++) await sleep(250);
        if (!connected()) throw new Error('SillyTavern couldn\'t connect to its model. Try Connect under API Connections in the full SillyTavern.');
    }

    async function knock(began) {
        const c = st();
        const server = c.getTextGenServer();
        if (!server) throw new Error('SillyTavern has no model address saved. Add it under API Connections in the full SillyTavern.');
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), LONGEST_WAIT);
        let status = 0;
        try {
            for (let tries = 0; tries < 4; tries++) {
                if (tries) await sleep(3000);
                if (connected()) return;
                const r = await fetch('/api/backends/text-completions/status', {
                    method: 'POST',
                    headers: c.getRequestHeaders(),
                    body: JSON.stringify({ api_server: server, api_type: c.textCompletionSettings.type }),
                    signal: stop.signal,
                });
                if (r.ok) return;
                status = r.status;
            }
        } catch (e) {
            if (stop.signal.aborted) throw new Error(`The model at ${server} still hadn't loaded after ${Math.round((Date.now() - began) / 60e3)} minutes. Is ComfyUI busy?`);
            throw new Error('Lost touch with SillyTavern while waiting for the model.');
        } finally {
            clearTimeout(timer);
        }
        // SillyTavern's server says 400 when the address answered with an error and 500 when nothing answered.
        if (status === 400) throw new Error(`${server} answered, but the model there wouldn't load. Check llama-swap on your PC.`);
        if (status === 500) throw new Error(`Nothing is answering at ${server}. Check that llama-swap, and anything in front of it, is running on your PC.`);
        throw new Error(`SillyTavern gave error ${status} when asked about the model at ${server}.`);
    }

    function findCharacter(avatar) {
        const i = st().characters.findIndex((c) => c.avatar === avatar);
        if (i < 0) throw new Error('That character isn\'t in SillyTavern any more.');
        return i;
    }

    function streamingFlag() {
        const c = st();
        if (c.mainApi === 'openai') return [c.chatCompletionSettings, 'stream_openai'];
        if (c.mainApi === 'textgenerationwebui') return [c.textCompletionSettings, 'streaming'];
        return null;
    }

    function readChat(limit) {
        const c = st();
        const from = Math.max(0, c.chat.length - (limit || 80));
        const messages = [];
        for (let i = from; i < c.chat.length; i++) {
            const m = c.chat[i];
            if (m.is_system) continue;
            const text = c.substituteParams(String(m.mes || ''));
            messages.push({ i, user: !!m.is_user, name: m.name, text: m.is_user ? text : split(text).answer });
        }
        return { messages, name: c.name2, user: c.name1, more: from > 0, file: c.getCurrentChatId() };
    }

    async function stopNow() {
        if (!running) return;
        stopped = true;
        giveUp?.();
        const current = running;
        st().stopGeneration();
        await Promise.race([current.catch(() => {}), sleep(4000)]);
    }

    async function setMessageText(index, text) {
        const c = st();
        const m = c.chat[index];
        m.mes = text;
        if (Array.isArray(m.swipes) && m.swipe_id !== undefined) m.swipes[m.swipe_id] = text;
        c.updateMessageBlock(index, m);
        await c.saveChat();
    }

    /** Runs one SillyTavern generation, forwarding the character's words, but not their thinking, as they are written. */
    function write(tag, start, { isRedo = false, think = true } = {}) {
        const c = st();
        const { eventSource, eventTypes } = c;
        const before = c.chat.length;
        const guess = inCall ? 'call' : 'text';
        let how = { open: false, guess };
        let sent = '';
        let written = false;
        // Says what a silent wait is for. SillyTavern looks things up first (memories, lorebooks), then asks the model.
        const stage = (name) => emit('stage', { tag, stage: name });
        const onAsked = (_, dryRun) => {
            if (dryRun) return;
            ringing = false;
            stage('model');
        };
        const onToken = (raw) => {
            if (!written) stage('writing');
            written = true;
            const now = split(raw, { ...how, final: false });
            if (how.unsure && !now.thinking) now.answer = '';
            if (inCall) now.answer = askOnce(now.answer, false);
            if (now.thinking && !OPEN.test(String(raw)) && CLOSE.test(String(raw)) && !how.open) closesOnly = true;
            // It turned out to be thinking after some of it was already passed on.
            const restart = !!sent && !now.answer.startsWith(sent.trimEnd());
            sent = now.answer;
            emit('token', { tag, text: now.answer, thinking: !now.answer.trim() && (!!now.thinking || !!how.unsure), restart });
        };
        const settle = async () => {
            // A stopped or streaming reply can still be settling when generate() returns.
            for (let i = 0; i < 40 && document.body.dataset.generating === 'true'; i++) await sleep(100);
        };
        const gotReply = () => {
            const now = st().chat;
            const last = now[now.length - 1];
            return last && !last.is_user && !last.is_system && now.length > before - (isRedo ? 1 : 0);
        };
        limitMemories();
        lastProblem = '';
        stopped = false;
        eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, onToken);
        eventSource.on(eventTypes.GENERATE_AFTER_DATA, onAsked);
        running = (async () => {
            let failure = null;
            let started = false;
            let answer = '';
            const attempt = async (thinking, go) => {
                const ready = prepare(thinking);
                // Some models never mark where their thinking starts, only where it ends. What comes first could then be
                // a draft, and speaking it would mean saying one thing and then starting again with another.
                how = { open: ready.open, guess, unsure: inCall && !ready.open && (thinking || closesOnly) };
                try {
                    await go();
                    await settle();
                } finally {
                    ready.undo();
                }
                answer = gotReply() ? await tidy(st().chat.length - 1, how) : '';
                const once = inCall ? askOnce(answer, true) : answer;
                if (once !== answer) await setMessageText(st().chat.length - 1, answer = once);
            };
            try {
                await Promise.race([ensureConnected(), new Promise((_, no) => { giveUp = () => no(new Error('Stopped.')); })]);
                giveUp = null;
                started = true;
                stage('gathering');
                await attempt(think, start);
                // Nothing but thinking came out, usually because it used up the response length. Ask for just the answer.
                if (!stopped && gotReply() && !answer.trim() && seenOnlyThoughts()) {
                    seenThinking = true;
                    if (sent) emit('token', { tag, text: '', thinking: true, restart: true });
                    sent = '';
                    await attempt(false, () => st().generate('regenerate'));
                    // Twice the same: in a text it may simply be how the character writes.
                    if (guess === 'text' && !answer.trim() && gotReply()) answer = split(st().chat[st().chat.length - 1].mes).answer;
                }
            } catch (e) {
                failure = e;
                await settle();
            }
            eventSource.removeListener(eventTypes.STREAM_TOKEN_RECEIVED, onToken);
            eventSource.removeListener(eventTypes.GENERATE_AFTER_DATA, onAsked);
            // CharMemory saves something new every so many replies. While its memories are off, it never gets that far.
            const counter = st().chatMetadata?.charMemory;
            if (forget === true && counter) counter.messagesSinceExtraction = 0;
            const got = started && gotReply();
            const onlyThoughts = got && !answer.trim() && seenOnlyThoughts();
            if (onlyThoughts) {
                await st().deleteLastMessage();
                await st().saveChat();
            }
            else if (got) await markDirected(st().chat.length - 1);
            const wasStopped = stopped;
            running = null;
            giveUp = null;
            if (got && !onlyThoughts) emit('done', { tag, index: st().chat.length - 1, text: st().substituteParams(answer) });
            else if (onlyThoughts) emit('failed', { tag, error: wasStopped ? 'Stopped while they were still thinking.' : 'The model only wrote its thinking, not an answer. Try again, or raise Response Length in the full SillyTavern.' });
            else emit('failed', { tag, unsent: !started, error: lastProblem || failure?.message || 'No reply came back from the model.' });
        })();
        return running;
    }

    /** The last message holds thinking but nothing the character says. */
    function seenOnlyThoughts() {
        const m = st().chat[st().chat.length - 1];
        return !!(String(m?.mes || '').replace(/^\.\.\.$/, '').trim() || m?.extra?.reasoning);
    }

    // ---- what the phone screen can ask for ---------------------------------

    const ops = {
        async status() {
            const c = st();
            return { online: connected(), api: c.mainApi, user: c.name1 };
        },

        async connect() {
            await ensureConnected();
            return {};
        },

        async characters({ refresh }) {
            const c = st();
            if (refresh && !running) await c.getCharacters();
            return {
                characters: st().characters.map((x) => ({
                    avatar: x.avatar,
                    name: x.name,
                    fav: x.fav === true || x.fav === 'true',
                    last: Number(x.date_last_chat) || 0,
                })),
            };
        },

        async picture({ avatar }) {
            const r = await fetch(st().getThumbnailUrl('avatar', avatar));
            if (!r.ok) throw new Error('No picture');
            const blob = await r.blob();
            return await new Promise((resolve, reject) => {
                const f = new FileReader();
                f.onload = () => resolve({ url: f.result });
                f.onerror = () => reject(new Error('No picture'));
                f.readAsDataURL(blob);
            });
        },

        /** Everything said to one character, newest first. "current" is the chat SillyTavern would open. */
        async chats({ avatar }) {
            const c = st();
            const who = c.characters[findCharacter(avatar)];
            const r = await fetch('/api/characters/chats', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ avatar_url: avatar }) });
            if (!r.ok) throw new Error('SillyTavern couldn\'t list the chats.');
            const found = await r.json();
            const time = (t) => {
                const m = t && c.timestampToMoment(t);
                return m?.isValid?.() ? m.valueOf() : 0;
            };
            const chats = found.error ? [] : Object.values(found).map((x) => {
                const file = String(x.file_name).replace(/\.jsonl$/, '');
                const stamp = /^(.*?) ?- ?(\d{4}-\d{1,2}-\d{1,2} ?@.*)$/.exec(file);
                const plain = stamp && stamp[1] === who.name;      // named by SillyTavern, not by you
                return {
                    file,
                    title: plain ? '' : file,
                    started: plain ? time(stamp[2]) : 0,
                    last: time(x.last_mes),
                    count: x.chat_items || 0,
                    text: split(x.mes).answer.replace(/{{char}}/gi, () => who.name).replace(/{{user}}/gi, () => c.name1).replace(/\s+/g, ' ').trim().slice(0, 160),
                };
            });
            chats.sort((a, b) => b.last - a.last);
            return { chats, current: who.chat };
        },

        /** Opens a character on one of their chats, or on their current one. */
        async open({ avatar, file }) {
            await stopNow();
            const c = st();
            const id = findCharacter(avatar);
            const already = !c.groupId && String(c.characterId) === String(id);
            // The chat may have moved on from another device, so take the card's current chat from the server.
            await c.getOneCharacter(avatar);
            if (already) {
                await c.reloadCurrentChat();
            } else {
                for (let i = 0; i < 20; i++) {
                    await c.selectCharacterById(findCharacter(avatar), { switchMenu: false });
                    if (String(st().characterId) === String(id)) break;
                    await sleep(250); // still saving the previous chat
                }
            }
            if (String(st().characterId) !== String(id)) throw new Error('SillyTavern is busy. Try again in a moment.');
            if (file && st().getCurrentChatId() !== file) {
                const { chats } = await ops.chats({ avatar });
                if (!chats.some((x) => x.file === file)) throw new Error('That chat isn\'t in SillyTavern any more.');
                await st().openCharacterChat(file);
            }
            if (!inCall) await clearDirections();      // left behind if the phone died during a call
            return readChat();
        },

        async read({ limit }) {
            return readChat(limit);
        },

        async send({ tag, text, think, forget: without }) {
            await stopNow();
            forget = without || false;
            if (inCall && text) setCallNote(false);        // you've said something, so the hello is over
            write(tag, async () => {
                setBox(text || '');
                await st().generate('normal');
            }, { think });
            return {};
        },

        async again({ tag, think, forget: without }) {
            await stopNow();
            forget = without || false;
            write(tag, () => st().generate('regenerate'), { isRedo: true, think });
            return {};
        },

        async stop() {
            await stopNow();
            return {};
        },

        /** After an interruption: keep only what was actually said out loud. */
        async cut({ keep }) {
            await stopNow();
            const c = st();
            const index = c.chat.length - 1;
            const m = c.chat[index];
            if (!m || m.is_user || m.is_system) return {};
            const said = String(keep || '').trim();
            if (said) await setMessageText(index, said);
            else {
                await c.deleteLastMessage();
                await st().saveChat();
            }
            return {};
        },

        async rename({ avatar, title }) {
            await stopNow();
            const old = st().getCurrentChatId();
            const name = String(title || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
            if (!name) throw new Error('Type a name first.');
            if (name === old) return readChat();
            const { chats } = await ops.chats({ avatar });
            if (chats.some((x) => x.file.toLowerCase() === name.toLowerCase())) throw new Error('Another chat already has that name.');
            await Promise.race([st().renameChat(old, name), sleep(15000)]);
            if (st().getCurrentChatId() === old) throw new Error('SillyTavern couldn\'t rename the chat.');
            return readChat();
        },

        async newChat({ avatar }) {
            await stopNow();
            if (String(st().characterId) !== String(findCharacter(avatar))) {
                // Opening someone you've never talked to already starts a chat, and so does opening one that was deleted.
                const { chats, current } = await ops.chats({ avatar });
                const opened = await ops.open({ avatar });
                if (!chats.some((x) => x.file === current)) return opened;
            }
            await st().executeSlashCommandsWithOptions('/newchat');
            await sleep(300);
            return readChat();
        },

        /** The chats a character has memories from, newest first. */
        async memories({ avatar }) {
            const from = new Map();
            for (const file of memoryFiles(avatar)) {
                for (const b of await readMemories(file)) {
                    const one = from.get(b.chat) || { chat: b.chat, count: 0, last: 0 };
                    one.count += b.lines.filter((x) => /^(\[.*?\]\s*)?-\s/.test(x)).length;
                    one.last = Math.max(one.last, Date.parse(b.date.replace(' ', 'T')) || 0);
                    from.set(b.chat, one);
                }
            }
            return { from: [...from.values()].sort((a, b) => b.last - a.last) };
        },

        /** Deletes one chat for good, and the memories saved from it if asked. */
        async remove({ avatar, file, memories }) {
            await stopNow();
            const c = st();
            const id = findCharacter(avatar);
            const { closeCurrentChat, deleteCharacterChatByName } = await import(new URL('script.js', document.baseURI).href);
            // SillyTavern would save an open chat again, so close it first.
            if (String(c.characterId) === String(id) && c.getCurrentChatId() === file) await closeCurrentChat();
            if (memories) await dropMemories(avatar, file);
            await deleteCharacterChatByName(findCharacter(avatar), file);
            const { chats } = await ops.chats({ avatar });
            if (chats.some((x) => x.file === file)) throw new Error('SillyTavern couldn\'t delete that chat.');
            return {};
        },

        async call({ on, hello, acted: directed }) {
            const c = st();
            const flag = streamingFlag();
            if (on) {
                // Streaming lets replies be spoken while they are still being written.
                // Auto-continue would make a short answer longer by having them carry on talking.
                const longer = c.powerUserSettings.auto_continue;
                if (!inCall) {
                    const back = [flag && lend(flag[0], flag[1], true), longer?.enabled && lend(longer, 'enabled', false)].filter(Boolean);
                    giveBack = () => back.forEach((f) => f());
                }
                inCall = true;
                misses = 0;
                ringing = !!hello;
                acted = !!directed;
                held ||= new Promise((go) => { release = go; });
                setCallNote(!!hello);
                return {};
            }
            if (!inCall) return {};
            inCall = false;
            await stopNow();
            giveBack?.();
            giveBack = null;
            await clearDirections();
            held = null;
            release?.();
            // For one reply, remind the model that the call is over so it drops the phone style.
            c.setExtensionPrompt(CALL_KEY, AFTER_CALL, 1, 0, false, 0);
            const clear = () => {
                c.eventSource.removeListener(c.eventTypes.MESSAGE_RECEIVED, clear);
                c.eventSource.removeListener(c.eventTypes.CHAT_CHANGED, clear);
                if (!inCall) c.setExtensionPrompt(CALL_KEY, '', 1, 0);
            };
            c.eventSource.on(c.eventTypes.MESSAGE_RECEIVED, clear);
            c.eventSource.on(c.eventTypes.CHAT_CHANGED, clear);
            return {};
        },
    };

    // Requests are handled one at a time, apart from the ones that only look.
    let line = Promise.resolve();
    const LOOK = { status: 1, connect: 1, picture: 1, read: 1, chats: 1, memories: 1 };

    window.__tavernPhone = {
        ask(request) {
            const { id, op, args } = request;
            const go = async () => {
                try {
                    if (!ops[op]) throw new Error('Unknown request ' + op);
                    post({ id, ok: await ops[op](args || {}) });
                } catch (e) {
                    post({ id, error: String(e?.message || e) });
                }
            };
            if (LOOK[op]) go();
            else line = line.then(go);
        },
    };

    // ---- start-up ----------------------------------------------------------

    (async () => {
        for (let i = 0; ; i++) {
            if (window.SillyTavern?.getContext && window.toastr) break;
            if (i === 60 && !document.getElementById('send_textarea')) emit('notready', { url: location.pathname });
            await sleep(250);
        }
        hookToasts();
        const c = st();
        c.eventSource.on(c.eventTypes.APP_READY, () => {
            emit('ready', { user: st().name1 });
            ensureConnected().catch(() => {}); // get the model link up before it's needed
        });
    })();
})();
