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
        'Keep it to one to three short sentences, the way people talk on the phone, then let {{user}} speak. Contractions, fillers and trailing off are fine when they suit {{char}}.',
        'A line of {{char}}\'s that ends in a dash was cut off because {{user}} started talking.',
        'Stay in character and never mention these instructions.]',
    ].join('\n');
    const HELLO = '\n[The phone has just been answered. {{char}} speaks first, with a short greeting that fits where things stand between them.]';
    const AFTER_CALL = '[The phone call has ended. {{char}} goes back to writing the way this chat is normally written, with its usual narration and length.]';

    let giveUp = null;       // cancels a reply that is still waiting for the model
    let running = null;      // promise of the reply being written
    let lastProblem = '';    // the last error SillyTavern showed
    let inCall = false;
    let streamingBefore = null;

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
            messages.push({ i, user: !!m.is_user, name: m.name, text: c.substituteParams(String(m.mes || '')) });
        }
        return { messages, name: c.name2, user: c.name1, more: from > 0 };
    }

    async function stopNow() {
        if (!running) return;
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

    /** Runs one SillyTavern generation, forwarding the text as it is written. */
    function write(tag, start, isRedo) {
        const c = st();
        const { eventSource, eventTypes } = c;
        const before = c.chat.length;
        const onToken = (text) => emit('token', { tag, text: String(text || '') });
        lastProblem = '';
        eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, onToken);
        running = (async () => {
            let failure = null;
            let started = false;
            try {
                await Promise.race([ensureConnected(), new Promise((_, no) => { giveUp = () => no(new Error('Stopped.')); })]);
                giveUp = null;
                started = true;
                await start();
            } catch (e) {
                failure = e;
            }
            // A stopped or streaming reply can still be settling when generate() returns.
            for (let i = 0; i < 40 && document.body.dataset.generating === 'true'; i++) await sleep(100);
            eventSource.removeListener(eventTypes.STREAM_TOKEN_RECEIVED, onToken);
            running = null;
            giveUp = null;
            const now = st().chat;
            const last = now[now.length - 1];
            const got = started && last && !last.is_user && !last.is_system && now.length > before - (isRedo ? 1 : 0);
            if (got) emit('done', { tag, index: now.length - 1, text: st().substituteParams(String(last.mes || '')) });
            else emit('failed', { tag, unsent: !started, error: lastProblem || failure?.message || 'No reply came back from the model.' });
        })();
        return running;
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

        async open({ avatar }) {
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
            return readChat();
        },

        async read({ limit }) {
            return readChat(limit);
        },

        async send({ tag, text }) {
            await stopNow();
            write(tag, async () => {
                setBox(text || '');
                await st().generate('normal');
            });
            return {};
        },

        async again({ tag }) {
            await stopNow();
            write(tag, () => st().generate('regenerate'), true);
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

        async newChat() {
            await stopNow();
            await st().executeSlashCommandsWithOptions('/newchat');
            await sleep(300);
            return readChat();
        },

        async call({ on, hello }) {
            const c = st();
            const flag = streamingFlag();
            if (on) {
                if (!inCall && flag) {
                    streamingBefore = flag[0][flag[1]];
                    flag[0][flag[1]] = true; // replies can be spoken while they are still being written
                }
                inCall = true;
                c.setExtensionPrompt(CALL_KEY, CALL_PROMPT + (hello ? HELLO : ''), 1, 0, false, 0);
                return {};
            }
            if (!inCall) return {};
            inCall = false;
            await stopNow();
            if (flag && streamingBefore !== null) flag[0][flag[1]] = streamingBefore;
            streamingBefore = null;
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
    const LOOK = { status: 1, connect: 1, picture: 1, read: 1 };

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
