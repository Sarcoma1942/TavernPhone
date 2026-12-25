// The phone screens: character list, chat, call and settings.
(function () {
    'use strict';
    const { toBase64, fromBase64, Ear, isNoise } = window.Speech;
    const $ = (id) => document.getElementById(id);
    const native = window.Native;
    const edition = window.EDITION;    // set in an app that only has some of the characters

    // ---- settings -------------------------------------------------------------

    const DEFAULTS = {
        tavern: '', voice: '', user: '', pass: '', defaultVoice: 'af_heart', speed: 1,
        sensitivity: 60, pauseMs: 700, hello: true, thinkCalls: false, thinkTexts: true, listen: 'me', heard: {}, taught: {}, voices: {}, voiceList: [], forget: {}, leaveOut: {}, cast: {}, sayAll: false,
    };
    const Settings = window.Settings = {
        value: Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem('settings') || '{}')),
        get() { return this.value; },
        save(change) {
            Object.assign(this.value, change);
            localStorage.setItem('settings', JSON.stringify(this.value));
        },
    };

    // ---- the phone itself (Android side) ---------------------------------------

    const requests = new Map();
    let requestId = 1;

    window.Phone = {
        /** Requests go through Android so browser cross-site rules don't get in the way. */
        http(method, url, type, body) {
            return new Promise((resolve, reject) => {
                const id = requestId++;
                requests.set(id, { resolve, reject });
                native.http(id, method, url, type, body);
            });
        },
        play: (id, pcm) => native.play(id, pcm),
        pause: () => native.pause(),
        resume: () => native.resume(),
        flush: () => native.flush(),
        duck: (on) => native.duck(on),
    };

    const Engine = window.Engine = {
        ready: false,
        ask(op, args) {
            return new Promise((resolve, reject) => {
                if (!this.ready) return reject(new Error('SillyTavern isn\'t connected yet.'));
                const id = 'e' + requestId++;
                requests.set(id, { resolve, reject });
                native.engine(JSON.stringify({ id, op, args }));
            });
        },
        /** SillyTavern reloaded or went away: nothing still waiting will be answered. */
        drop(why) {
            this.ready = false;
            for (const [id, r] of requests) {
                if (String(id).startsWith('e')) {
                    requests.delete(id);
                    r.reject(new Error(why));
                }
            }
        },
    };

    function settle(id, ok, error) {
        const r = requests.get(id);
        if (!r) return;
        requests.delete(id);
        if (error) r.reject(new Error(error));
        else r.resolve(ok);
    }

    // ---- moving between screens --------------------------------------------------

    let screen = 'people';
    function show(name) {
        screen = name;
        for (const s of ['people', 'chats', 'chat', 'calling', 'settings']) $(s).hidden = s !== name;
        if ($('sheet').open) $('sheet').close();
    }

    function sheet(title, items) {
        $('sheetTitle').textContent = title;
        $('sheetItems').replaceChildren(...items.map((item) => {
            const b = document.createElement('button');
            b.textContent = item.label;
            b.classList.toggle('on', !!item.on);
            b.classList.toggle('bad', !!item.bad);
            b.onclick = () => { $('sheet').close(); item.go(); };
            return b;
        }));
        $('sheet').showModal();
    }
    $('sheet').onclick = (e) => { if (e.target === $('sheet')) $('sheet').close(); };

    // ---- link to SillyTavern -------------------------------------------------------

    let slowTimer = 0;

    function linkNote(text, bad, buttonText, go) {
        const p = $('link');
        p.textContent = text;
        p.classList.toggle('bad', !!bad);
        if (buttonText) {
            const b = document.createElement('button');
            b.textContent = buttonText;
            b.onclick = go;
            p.append(b);
        }
    }

    function connect() {
        const s = Settings.get();
        Engine.drop('SillyTavern is reconnecting.');
        clearTimeout(slowTimer);
        if (!s.tavern) {
            linkNote('Tell the app where your SillyTavern lives to get started.', false, 'Open settings', openSettings);
            return;
        }
        linkNote('Connecting to SillyTavern…');
        native.load(s.tavern, s.user, s.pass);
        slowTimer = setTimeout(() => {
            if (!Engine.ready) linkNote('SillyTavern is taking a while. Is Tailscale on?', true, 'Try again', connect);
        }, 25000);
    }

    let pageProblem = '';
    function engineSays(m) {
        if (m.id) return settle(m.id, m.ok, m.error);
        switch (m.ev) {
            case 'ready':
                clearTimeout(slowTimer);
                Engine.ready = true;
                linkNote('');
                if (edition) native.showTavern(false);   // it was only open for signing in
                loadPeople(false);
                if (person && screen === 'chat') openChat(person, chatFile);
                if (person && screen === 'chats') loadChats();
                break;
            case 'loading':
                pageProblem = '';
                Engine.drop('SillyTavern is reloading.');
                break;
            case 'pageerror':
                clearTimeout(slowTimer);
                pageProblem = m.text;
                Engine.drop(m.text);
                call?.fail(new Error('Lost the connection to SillyTavern.'));
                linkNote('Can\'t reach SillyTavern: ' + m.text, true, 'Try again', connect);
                break;
            case 'notready':
                linkNote('SillyTavern needs you to sign in or press something first.', true, 'Show SillyTavern', () => native.showTavern(true));
                break;
            case 'waking': case 'memories': case 'stage': case 'token': case 'done': case 'failed':
                if (call) call.engine(m);
                else chatSays(m);
                break;
            case 'toast':
                if (!call && m.kind === 'error' && screen === 'chat') note(m.text);
                break;
        }
    }

    // ---- character list ---------------------------------------------------------------

    let people = [];
    const faces = new Map();

    async function face(img, avatar) {
        img.dataset.avatar = avatar;
        const known = faces.get(avatar);
        if (known) { img.src = known; return; }
        img.removeAttribute('src');
        try {
            const { url } = await Engine.ask('picture', { avatar });
            if (!url.startsWith('data:image/')) return;
            faces.set(avatar, url);
            if (img.dataset.avatar === avatar) img.src = url;
        } catch { /* a blank circle is fine */ }
    }

    const watcher = new IntersectionObserver((seen) => {
        for (const e of seen) {
            if (!e.isIntersecting) continue;
            watcher.unobserve(e.target);
            face(e.target, e.target.dataset.avatar);
        }
    });

    function ago(ms, first = 'Last chat') {
        if (!ms) return 'No chats yet';
        const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 864e5);
        if (days <= 0) return first + ' today, ' + new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        if (days === 1) return first + ' yesterday';
        return first + ' ' + new Date(ms).toLocaleDateString([], { day: 'numeric', month: 'short', year: days > 300 ? 'numeric' : undefined });
    }

    async function loadPeople(refresh) {
        try {
            people = onlyCast((await Engine.ask('characters', { refresh })).characters);
            people.sort((a, b) => (b.fav - a.fav) || (b.last - a.last) || a.name.localeCompare(b.name));
            drawPeople();
        } catch (e) {
            if (Engine.ready) linkNote(e.message, true, 'Try again', () => loadPeople(true));
        }
    }

    /** In an edition, only its own people. Someone it can't be sure of by name is asked about once. */
    function onlyCast(all) {
        if (!edition) return all;
        const cast = { ...Settings.get().cast };
        const found = [];
        const missing = [];
        for (const who of edition.people) {
            const named = all.filter((p) => who.is.test(p.name.trim()));
            const p = all.find((x) => x.avatar === cast[who.id]) || (named.length === 1 && named[0]);
            if (p) {
                cast[who.id] = p.avatar;
                found.push(p);
            } else missing.push(who);
        }
        Settings.save({ cast });
        const who = missing[0];
        if (who && all.length) linkNote('Which character is ' + who.called + '?', false, 'Choose', () => chooseCast(who, all.filter((p) => !found.includes(p))));
        else linkNote('');
        return found;
    }

    function chooseCast(who, from) {
        const likely = (p) => who.like.test(p.name);
        const sorted = [...from].sort((a, b) => (likely(b) - likely(a)) || a.name.localeCompare(b.name));
        sheet('Which one is ' + who.called + '?', sorted.map((p) => ({
            label: p.name,
            go: () => sheet(`Is ${p.name} ${who.called}? The app remembers this.`, [
                { label: 'Yes', go() { Settings.save({ cast: { ...Settings.get().cast, [who.id]: p.avatar } }); loadPeople(false); } },
                { label: 'No, go back', go: () => chooseCast(who, from) },
            ]),
        })));
    }

    function drawPeople() {
        const q = $('find').value.trim().toLowerCase();
        $('find').hidden = people.length < 8 && !q;
        $('list').replaceChildren(...people.filter((p) => p.name.toLowerCase().includes(q)).map((p) => {
            const li = document.createElement('li');
            const open = document.createElement('button');
            open.className = 'person';
            const img = document.createElement('img');
            img.className = 'face';
            img.alt = '';
            img.dataset.avatar = p.avatar;
            const text = document.createElement('span');
            const name = document.createElement('b');
            name.textContent = (p.fav ? '★ ' : '') + p.name;
            const when = document.createElement('small');
            when.textContent = ago(p.last);
            text.append(name, when);
            open.append(img, text);
            open.onclick = () => openChats(p);
            const ring = document.createElement('button');
            ring.className = 'icon call';
            ring.setAttribute('aria-label', 'Call ' + p.name + ' in the chat you used last');
            ring.innerHTML = '<svg><use href="#i-call"/></svg>';
            ring.onclick = () => startCall(p);
            li.append(open, ring);
            watcher.observe(img);
            return li;
        }));
        if (Engine.ready && !people.length && !$('link').textContent) linkNote('SillyTavern doesn\'t have any characters yet.');
    }
    $('find').oninput = drawPeople;

    // ---- one person's chats --------------------------------------------------------------

    let person = null;
    let chatFile = '';    // which of their chats is open

    function chatsNote(text) {
        $('chatsNote').textContent = text || '';
        $('chatsNote').hidden = !text;
    }

    function openChats(p) {
        stopReading();
        if (person !== p) $('chatList').replaceChildren();
        person = p;
        $('chatsName').textContent = p.name;
        face($('chatsFace'), p.avatar);
        $('memories').checked = !Settings.get().forget[p.avatar];
        drawMemories();
        show('chats');
        loadChats();
    }

    async function loadChats() {
        const p = person;
        if (!$('chatList').children.length) chatsNote('Getting your chats…');
        try {
            const { chats, current } = await Engine.ask('chats', { avatar: p.avatar });
            if (person !== p) return;
            $('chatList').replaceChildren(...chats.map((c) => chatRow(p, c, c.file === current)));
            chatsNote(chats.length ? '' : 'No chats with them yet.');
        } catch (e) {
            if (person === p) chatsNote(e.message);
        }
    }

    function chatRow(p, c, current) {
        const li = document.createElement('li');
        const open = document.createElement('button');
        open.className = 'past';
        const title = document.createElement('b');
        title.textContent = c.title || (c.started ? ago(c.started, 'Started') : c.file);
        const text = document.createElement('span');
        text.textContent = c.text.replace(/\*/g, '');
        const when = document.createElement('small');
        when.textContent = [current && 'Last used', c.last && ago(c.last, 'Last message'), c.count + (c.count === 1 ? ' message' : ' messages')].filter(Boolean).join(' · ');
        open.append(title, text, when);
        open.onclick = () => openChat(p, c.file);
        const ring = document.createElement('button');
        ring.className = 'icon call';
        ring.setAttribute('aria-label', 'Call in this chat');
        ring.innerHTML = '<svg><use href="#i-call"/></svg>';
        ring.onclick = () => startCall(p, c.file);
        const more = document.createElement('button');
        more.className = 'icon';
        more.setAttribute('aria-label', 'Delete this chat');
        more.innerHTML = '<svg><use href="#i-bin"/></svg>';
        more.onclick = () => deleteChat(p, c.file, title.textContent);
        li.append(open, more, ring);
        return li;
    }

    async function newChat(p) {
        if (!Engine.ready) return (screen === 'chat' ? note : chatsNote)('Still connecting to SillyTavern.');
        setWriting(null);
        enterChat(p, true);
        note('Starting a new chat…');
        try {
            const c = await Engine.ask('newChat', { avatar: p.avatar });
            if (person !== p || screen !== 'chat') return;
            drawChat(c);
            note('');
            if (Settings.get().sayAll) sayLast(false);     // their opening words
        } catch (e) {
            if (person === p) note(e.message);
        }
    }

    $('memories').onchange = () => {
        const forget = { ...Settings.get().forget };
        if ($('memories').checked) delete forget[person.avatar];
        else forget[person.avatar] = true;
        Settings.save({ forget });
        drawMemories();
    };

    function drawMemories() {
        const out = (Settings.get().leaveOut[person.avatar] || []).length;
        $('chooseMemories').hidden = !$('memories').checked;
        $('chooseMemories').textContent = out ? `Choose chats to remember (${out} left out)` : 'Choose chats to remember';
    }

    /** What a character's texts and calls leave out: everything, or what came from some chats. */
    function leftOut(p) {
        const { forget, leaveOut } = Settings.get();
        return !!forget[p.avatar] || (leaveOut[p.avatar]?.length ? leaveOut[p.avatar] : false);
    }

    /** A chat's name for a list, also when it has been deleted or renamed since. */
    function chatTitle(p, file, chats) {
        const c = chats.find((x) => x.file === file);
        if (c) return c.title || (c.started ? ago(c.started, 'Started') : c.file);
        const day = file.startsWith(p.name + ' - ') && /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(file);
        return day ? ago(+new Date(day[1], day[2] - 1, day[3], 12), 'Older chat from').replace(/ today.*/, ' today') : file || 'Unknown chat';
    }

    $('chooseMemories').onclick = async () => {
        const p = person;
        chatsNote('Looking at their memories…');
        try {
            const { from } = await Engine.ask('memories', { avatar: p.avatar });
            const { chats } = await Engine.ask('chats', { avatar: p.avatar });
            if (person !== p || screen !== 'chats') return;
            chatsNote('');
            if (!from.length) return chatsNote('Nothing has been saved to their memories yet.');
            sheet('Which chats can they remember?', []);
            const form = document.createElement('form');
            const out = new Set(Settings.get().leaveOut[p.avatar] || []);
            for (const m of from) {
                const row = document.createElement('label');
                row.className = 'tick';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.checked = !out.has(m.chat);
                box.onchange = () => {
                    if (box.checked) out.delete(m.chat);
                    else out.add(m.chat);
                    Settings.save({ leaveOut: { ...Settings.get().leaveOut, [p.avatar]: [...out] } });
                    drawMemories();
                };
                const words = document.createElement('span');
                words.textContent = chatTitle(p, m.chat, chats);
                const small = document.createElement('small');
                small.textContent = m.count + (m.count === 1 ? ' memory' : ' memories');
                words.append(small);
                row.append(box, words);
                form.append(row);
            }
            const done = document.createElement('button');
            done.className = 'wide';
            done.textContent = 'Done';
            form.append(done);
            form.onsubmit = (e) => { e.preventDefault(); $('sheet').close(); };
            $('sheetItems').append(form);
        } catch (e) {
            if (person === p) chatsNote(e.message);
        }
    };

    /** Asks first: a deleted chat can't be brought back. */
    async function deleteChat(p, file, title) {
        if (writing) return note('Wait for the reply first.');
        if (!Engine.ready) return (screen === 'chat' ? note : chatsNote)('Still connecting to SillyTavern.');
        const from = screen;
        let count = 0;
        let unknown = false;
        try {
            count = (await Engine.ask('memories', { avatar: p.avatar })).from.find((m) => m.chat === file)?.count || 0;
        } catch {
            unknown = true;
        }
        if (person !== p || screen !== from) return;
        const remove = async (memories) => {
            if (screen === 'chat') openChats(p);
            chatsNote('Deleting…');
            try {
                await Engine.ask('remove', { avatar: p.avatar, file, memories });
                if (memories) {
                    const { leaveOut } = Settings.get();
                    Settings.save({ leaveOut: { ...leaveOut, [p.avatar]: (leaveOut[p.avatar] || []).filter((x) => x !== file) } });
                }
                if (person !== p) return;
                drawMemories();
                chatsNote('');
                loadChats();
            } catch (e) {
                if (person === p) chatsNote(e.message);
            }
        };
        const theirs = count === 1 ? 'the memory' : `the ${count} memories`;
        sheet(`Delete this chat? (${title}) You can't get it back.`
            + (count ? ` ${p.name} saved ${count === 1 ? '1 memory' : count + ' memories'} from it.` : '')
            + (unknown ? ' Their memories couldn\'t be checked, so any from this chat will stay.' : ''), [
            ...(count ? [
                { label: `Delete the chat and ${theirs}`, bad: true, go: () => remove(true) },
                { label: `Delete the chat, keep ${theirs}`, bad: true, go: () => remove(false) },
            ] : [{ label: 'Delete it', bad: true, go: () => remove(false) }]),
            { label: 'Cancel', go() {} },
        ]);
    }
    $('newChat').onclick = () => newChat(person);
    $('chatsBack').onclick = leaveChats;
    function leaveChats() {
        person = null;
        show('people');
        if (Engine.ready) loadPeople(true);
    }

    // ---- chat ---------------------------------------------------------------------------

    let writing = null;   // {tag, el, started}

    /** Shows *actions* in italics. Everything is added as text, never as HTML. */
    function fill(el, text) {
        el.written = text;
        el.replaceChildren(...text.trim().split(/(\*[^*\n]+\*)/).filter(Boolean).map((part) => {
            if (!/^\*[^*\n]+\*$/.test(part)) return document.createTextNode(part.replace(/\*\*/g, ''));
            const em = document.createElement('em');
            em.textContent = part.slice(1, -1);
            return em;
        }));
    }

    function bubble(text, mine) {
        const el = document.createElement('div');
        el.className = 'msg' + (mine ? ' me' : '');
        fill(el, text);
        $('messages').append(el);
        return el;
    }

    const toEnd = () => { $('messages').scrollTop = $('messages').scrollHeight; };

    function note(text) {
        $('chatNote').textContent = text || '';
        $('chatNote').hidden = !text;
    }

    function drawChat(c) {
        chatFile = c.file;
        $('messages').replaceChildren();
        for (const m of c.messages) bubble(m.text, m.user);
        toEnd();
    }

    function enterChat(p, empty) {
        person = p;
        stopReading();
        setWriting(null);
        getVoiceReady();
        $('chatName').textContent = p.name;
        face($('chatFace'), p.avatar);
        if (empty) {
            chatFile = '';
            $('messages').replaceChildren();
        }
        show('chat');
    }

    /** @returns {Promise<boolean>} whether the chat is open. Without a file it's the one used last. */
    async function openChat(p, file) {
        const same = person?.avatar === p.avatar && screen === 'chat' && (!file || file === chatFile);
        enterChat(p, !same);
        note('Opening chat…');
        try {
            const c = await Engine.ask('open', { avatar: p.avatar, file });
            if (person !== p || screen !== 'chat') return false;
            drawChat(c);
            note('');
            return true;
        } catch (e) {
            if (person === p) note(e.message);
            return false;
        }
    }

    function setWriting(w) {
        writing = w;
        $('send').innerHTML = `<svg><use href="#i-${w ? 'stop' : 'send'}"/></svg>`;
        $('send').setAttribute('aria-label', w ? 'Stop' : 'Send');
    }

    function expectReply(op, args, sent) {
        const w = { sent, tag: 't' + requestId++, el: bubble('', false) };
        w.el.classList.add('busy');
        setWriting(w);
        stopReading();
        if (Settings.get().sayAll) read(w.tag);
        toEnd();
        setTimeout(() => { if (writing === w && !w.got && $('chatNote').hidden) note('Waking up the model. The first reply can take a minute.'); }, 8000);
        Engine.ask(op, { ...args, tag: w.tag, think: Settings.get().thinkTexts, forget: leftOut(person) }).catch((e) => chatSays({ ev: 'failed', tag: w.tag, unsent: true, error: e.message }));
    }

    const minutes = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

    function chatSays(m) {
        const w = writing;
        if (m.ev === 'memories') {
            if (w && !m.ok) note('The memory search is slow, so they\'re answering without it.');
            return;
        }
        if (m.ev === 'waking') {
            if (w && m.seconds > 3) note('Waking up the model… ' + minutes(m.seconds));
            return;
        }
        if (!w || m.tag !== w.tag || m.ev === 'stage') return;
        const atEnd = $('messages').scrollHeight - $('messages').scrollTop - $('messages').clientHeight < 80;
        if (m.ev === 'failed') {
            w.el.remove();
            setWriting(null);
            if (reader?.tag === w.tag) stopReading();
            note(m.error);
            if (m.unsent && w.sent) {      // it never reached the chat, so hand the words back
                w.sent.el.remove();
                if (!$('box').value) { $('box').value = w.sent.text; grow(); }
            }
            return;
        }
        if (!w.got) { w.got = true; note(''); }
        if (!m.thinking !== !w.thinking) { w.thinking = m.thinking; note(m.thinking ? 'Thinking…' : ''); }
        fill(w.el, m.text);
        if (reader?.tag === w.tag) reader.feed(m.text, m.ev === 'done', m.restart);
        if (m.ev === 'done') {
            w.el.classList.remove('busy');
            setWriting(null);
        }
        if (atEnd) toEnd();
    }

    function sendMessage(text) {
        if (!text || writing) return;
        if (!Engine.ready) return note('Still connecting to SillyTavern.');
        note('');
        const el = bubble(text, true);
        expectReply('send', { text }, { text, el });
    }

    $('composer').onsubmit = (e) => {
        e.preventDefault();
        if (writing) {
            stopReading();
            return void Engine.ask('stop').catch(() => {});
        }
        const text = $('box').value.trim();
        if (!text || !Engine.ready) return sendMessage(text);
        $('box').value = '';
        grow();
        sendMessage(text);
    };
    const grow = () => { $('box').style.height = 'auto'; $('box').style.height = $('box').scrollHeight + 'px'; };
    $('box').oninput = grow;
    $('box').onkeydown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); }
    };
    new ResizeObserver(toEnd).observe($('messages'));

    function leaveChat() {
        stopTalking();
        if (writing) Engine.ask('stop').catch(() => {});
        setWriting(null);
        openChats(person);
    }
    $('chatBack').onclick = leaveChat;
    $('chatCall').onclick = () => startCall(person);

    $('chatMore').onclick = () => {
        const p = person;
        sheet(p.name, [
            { label: 'Try the last reply again', go() {
                const all = [...document.querySelectorAll('.msg')];
                if (writing || all.length < 2) return;
                if (!all[all.length - 1].classList.contains('me')) all[all.length - 1].remove();
                note('');
                expectReply('again', {});
            } },
            { label: 'Choose their voice', go: () => chooseVoice(p) },
            { label: 'Name this chat', go: () => nameChat(p) },
            { label: 'Start a new chat', go: () => newChat(p) },
            { label: 'Delete this chat', go: () => deleteChat(p, chatFile, chatTitle(p, chatFile, [])) },
            ...(edition ? [] : [{ label: 'Open in the full SillyTavern', go: () => native.showTavern(true) }]),
        ]);
    };

    function nameChat(p) {
        if (writing) return note('Wait for the reply first.');
        sheet('Name this chat', []);
        const form = document.createElement('form');
        const box = document.createElement('input');
        box.placeholder = 'Such as Trip to the coast';
        box.maxLength = 80;
        box.enterKeyHint = 'done';
        const save = document.createElement('button');
        save.className = 'wide';
        save.textContent = 'Save';
        form.append(box, save);
        form.onsubmit = async (e) => {
            e.preventDefault();
            const title = box.value.trim();
            if (!title) return;
            $('sheet').close();
            note('Saving the name…');
            try {
                const c = await Engine.ask('rename', { avatar: p.avatar, title });
                if (person !== p || screen !== 'chat') return;
                drawChat(c);
                note('');
            } catch (err) {
                note(err.message);
            }
        };
        $('sheetItems').append(form);
        box.focus();
    }

    // ---- messages out loud ------------------------------------------------------------------

    let reader = null;

    function drawReading() {
        $('sayLast').classList.toggle('on', !!reader);
        $('sayLast').querySelector('span').textContent = !reader ? 'Speak last message' : reader.talking ? 'Stop speaking' : 'Getting ready…';
    }

    function stopReading() {
        reader?.stop();
        reader = null;
        drawReading();
    }

    /** Starts speaking for the person whose chat is open. With a tag, it follows that reply as it is written. */
    function read(tag, asked) {
        const p = person;
        stopReading();
        const mine = new window.Reader({
            name: p.name, voice: voiceOf(p), speed: Settings.get().speed, tag,
            onChange: drawReading,
            onStandIn: (why) => note('Another voice is standing in: ' + why),
            onEnd: (problem, spoke) => {
                if (reader !== mine) return;
                reader = null;
                drawReading();
                if (problem) note(voiceTrouble(new Error(problem)));
                else if (!spoke && asked) note('There\'s nothing to say out loud in that message.');
            },
        });
        reader = mine;
        drawReading();
    }

    function sayLast(asked) {
        if (writing) {
            read(writing.tag, asked);
            return reader.feed(writing.el.written, false);
        }
        const last = [...document.querySelectorAll('.msg:not(.me)')].pop();
        if (!last) return void (asked && note('They haven\'t said anything yet.'));
        read('', asked);
        reader.feed(last.written, true);
    }

    /** Some voices need a different model on the laptop's graphics card, so start swapping before there's something to say. */
    function getVoiceReady() {
        const s = Settings.get();
        if (s.sayAll && s.voice && voiceOf(person).startsWith('acted:')) window.Voice.prepare(voiceOf(person));
    }

    $('sayLast').onclick = () => {
        if (reader) return stopReading();
        if (!Settings.get().voice) return note(voiceTrouble());
        note('');
        sayLast(true);
    };
    $('sayAll').checked = Settings.get().sayAll;
    $('sayAll').onchange = () => {
        const on = $('sayAll').checked;
        if (on && !Settings.get().voice) {
            $('sayAll').checked = false;
            return note(voiceTrouble());
        }
        Settings.save({ sayAll: on });
        if (!on) stopReading();
        else if (writing) sayLast(false);
        else getVoiceReady();
    };

    // ---- voices ----------------------------------------------------------------------------

    async function voiceList() {
        try {
            Settings.save({ voiceList: await window.Voice.voices() });
        } catch (e) {
            if (!Settings.get().voiceList.length) throw e;
        }
        return Settings.get().voiceList;
    }

    const voiceOf = (p) => Settings.get().voices[p.avatar] || Settings.get().defaultVoice;

    async function sample(voice, text, monster) {
        stopReading();
        let pcm;
        if (voice.startsWith('acted:')) {
            const said = await (monster
                ? window.Voice.act('Ha! Look what we have here. You\'ve got some nerve ringing me. Go on then, spit it out!', voice, 'Snarling with savage amusement, loud and rough.')
                : window.Voice.act('Oh my goodness, is that really you? Haha! I can\'t believe it. Come here, tell me everything!', voice,
                    'Thrilled and laughing with delight, talking fast and high.'));
            pcm = said.pcm;
            if (said.backup) note('That was a stand-in, not their real voice: ' + said.backup);
        } else {
            pcm = await window.Voice.say(text, voice, Settings.get().speed);
        }
        native.flush();
        native.play(-1, toBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2)));
    }

    const giveVoice = (p, id) => Settings.save({ voices: { ...Settings.get().voices, [p.avatar]: id } });

    async function chooseVoice(p) {
        stopReading();
        note('Getting voices…');
        try {
            const list = await voiceList();
            note('');
            const made = list.filter((v) => v.acted);
            sheet('Voice for ' + p.name, [
                { label: '＋ Make up a voice that can act', go: () => makeVoice(p, made.find((v) => v.voice_id === voiceOf(p))?.who) },
                { label: '＋ Copy a voice from a sound clip', go: () => makeVoice(p, '', true) },
                ...made.filter((v) => v.voice_id === voiceOf(p) && 'monster' in v).map((v) => ({ label: 'Monster effect: ' + MONSTER[v.monster], go: () => setMonster(v) })),
                ...list.map((v) => ({
                    label: v.name, on: v.voice_id === voiceOf(p),
                    go() {
                        giveVoice(p, v.voice_id);
                        note(p.name + ' now sounds like ' + v.name + '.');
                        sample(v.voice_id, 'Hi, it\'s ' + p.name + '. Is this voice alright?', v.monster > 0).catch((e) => note(e.message));
                    },
                })),
                ...(made.length ? [{ label: 'Delete a made-up voice…', go: () => deleteVoice(made) }] : []),
            ]);
        } catch (e) {
            note(voiceTrouble(e));
        }
    }

    function deleteVoice(made) {
        sheet('Delete which voice?', made.map((v) => ({
            label: v.name,
            go: () => sheet('Delete ' + v.name + ' for good?', [
                { label: 'Delete', async go() {
                    try {
                        await window.Voice.ask('POST', '/forget', { voice_id: v.voice_id });
                        const voices = Object.fromEntries(Object.entries(Settings.get().voices).filter(([, id]) => id !== v.voice_id));
                        const s = Settings.get();
                        Settings.save({ voices, defaultVoice: s.defaultVoice === v.voice_id ? 'af_heart' : s.defaultVoice });
                        note(v.name + ' is gone.');
                        await voiceList();
                    } catch (e) {
                        note(e.message);
                    }
                } },
                { label: 'Keep it', go() {} },
            ]),
        })));
    }

    // ---- sound clips ----------------------------------------------------------

    const CLIP_RATE = 24000;

    /** Any sound or video file, as one channel at the rate the voices use. */
    async function openClip(file) {
        if (file.size > 40e6) throw new Error('That file is very big. Choose a shorter clip.');
        let sound;
        try {
            sound = await new OfflineAudioContext(1, 1, CLIP_RATE).decodeAudioData(await file.arrayBuffer());
        } catch {
            throw new Error('This phone can\'t read the sound in that file. An MP3, M4A or WAV should work.');
        }
        const all = new Float32Array(sound.length);
        for (let c = 0; c < sound.numberOfChannels; c++) sound.getChannelData(c).forEach((x, i) => { all[i] += x / sound.numberOfChannels; });
        const loudest = all.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
        if (loudest < 0.005) throw new Error('That clip is silent.');
        if (all.length < 3 * CLIP_RATE) throw new Error('That clip is too short. It needs at least 3 seconds of talking.');
        return all.map((x) => x * 0.9 / loudest);
    }

    /** When something can first be heard, in seconds. */
    const firstSound = (sound) => Math.max(0, sound.findIndex((x) => Math.abs(x) > 0.05) / CLIP_RATE - 0.1);

    /** Ten seconds from there, which is all the copying uses, with long silences taken out. */
    function cutClip(sound, from) {
        const step = CLIP_RATE / 50, most = 10 * CLIP_RATE;
        const out = new Int16Array(most);
        let n = 0, quiet = 0;
        for (let i = Math.round(from * CLIP_RATE); i + step <= sound.length && n + step <= most; i += step) {
            const part = sound.subarray(i, i + step);
            quiet = part.some((x) => Math.abs(x) > 0.02) ? 0 : quiet + 1;
            if (quiet > 20) continue;
            for (const x of part) out[n++] = x * 32767;
        }
        return out.slice(0, n);
    }

    const MONSTER = ['not at all', 'a bit', 'very', 'huge'];

    /** Makes a voice they already have more or less of a monster. */
    function setMonster(v) {
        sheet('How much of a monster is ' + v.name + '?', MONSTER.map((label, much) => ({
            label: label.charAt(0).toUpperCase() + label.slice(1), on: much === v.monster,
            async go() {
                note('Changing them…');
                try {
                    await window.Voice.ask('POST', '/monster', { voice_id: v.voice_id, monster: much });
                    await voiceList();
                    await sample(v.voice_id, '', much > 0);
                    note('');
                } catch (e) {
                    note(e.message);
                }
            },
        })));
    }

    /** Describe a voice, listen, try again until it's right, then keep it for this character. */
    async function makeVoice(p, who, copy = false) {
        note('Checking the voice maker…');
        let state;
        try {
            state = await window.Voice.ask('GET', '');
        } catch (e) {
            return note(/404|not found/i.test(e.message) ? 'Your laptop needs the newer Voice Bridge for this.' : voiceTrouble(e));
        }
        if (state.state !== 'ready') return note(state.message);
        if (copy && !state.clips) return note('clips' in state ? 'Copying a clip needs ACTED_PIN=1 in settings.bat on your laptop.' : 'Close Voice Bridge on your laptop and start it again, so it can update itself for this.');
        note('');
        sheet('A voice for ' + p.name, []);
        const form = document.createElement('form');
        form.innerHTML = (copy ? `<input class="file" type="file" accept="audio/*,video/*" hidden>
            <button type="button" class="wide pick">Choose a sound clip</button>
            <p class="soft picked">One person talking for 5 to 10 seconds, with no music. A voice you're allowed to use, please.</p>
            <div class="bit" hidden>
              <label>Start at <output></output><input type="range" min="0" step="0.5"></label>
              <button type="button" class="wide plain play">Play this bit</button>
            </div>` : '') + `<label>What do they sound like?
              <textarea rows="4" maxlength="600" placeholder="A woman in her fifties with a low, smoky voice and a soft Irish accent"></textarea></label>
            <p class="soft">Age, accent and the sound of the voice. Leave out moods, because those change from line to line.</p>
            <label class="monster">Monster: <output></output><input type="range" min="0" max="3" step="1" value="0"></label>
            <button type="button" class="wide hear">Hear them</button>
            <div class="found" hidden>
              <label>Name for this voice <input maxlength="60" enterkeyhint="done"></label>
              <button type="submit" class="wide">Use this voice</button>
            </div>
            <p class="soft said" role="status"></p>`;
        const find = (q) => form.querySelector(q);
        const box = find('textarea'), hear = find('.hear'), found = find('.found'), name = find('.found input'), said = find('.said');
        const monster = find('.monster input');
        find('.monster').hidden = !('clips' in state);         // an older Voice Bridge doesn't have it
        monster.oninput = () => { find('.monster output').textContent = MONSTER[monster.value]; };
        monster.oninput();
        monster.onchange = async () => {
            if (!draft || hear.disabled) return;
            busy(true, 'Changing them…');
            try {
                const got = await window.Voice.ask('POST', '/monster', { draft, monster: Number(monster.value) });
                native.flush();
                native.play(-1, got.pcm);
                busy(false, '');
            } catch (e) {
                busy(false, e.message);
            }
        };
        box.value = who || '';
        name.value = p.name;
        let draft = '';
        let clip = null;        // () => the part of the sound clip to copy
        if (copy) {
            box.placeholder = 'A huge male orc with a very deep, rough, growling voice and a broad cockney accent, talking loudly';
            find('.soft:not(.picked)').textContent = 'The clip gives the sound of the voice. This gives the accent and the way they talk, so describe the person in the clip.';
            const bit = find('.bit'), at = find('.bit input');
            find('.pick').onclick = () => find('.file').click();
            find('.file').onchange = async (e) => {
                const file = e.target.files[0];
                e.target.value = '';
                if (!file) return;
                clip = null;
                bit.hidden = true;
                find('.picked').textContent = 'Opening ' + file.name + '…';
                try {
                    const sound = await openClip(file);
                    const long = sound.length / CLIP_RATE;
                    at.max = Math.max(0, Math.floor((long - 5) * 2) / 2);
                    at.value = Math.min(at.max, Math.floor(firstSound(sound) * 2) / 2);
                    at.oninput = () => { find('.bit output').textContent = Number(at.value) + ' s'; hear.textContent = 'Hear them'; };
                    at.oninput();
                    at.parentElement.hidden = Number(at.max) === 0;
                    clip = () => toBase64(new Uint8Array(cutClip(sound, Number(at.value)).buffer));
                    find('.picked').textContent = file.name + ' (' + Math.round(long) + ' seconds)' + (long > 10 ? '. Up to 10 seconds of it are used.' : '');
                    bit.hidden = false;
                } catch (err) {
                    find('.picked').textContent = err.message;
                }
            };
            find('.play').onclick = () => { native.flush(); native.play(-1, clip()); };
        }
        box.oninput = () => { hear.textContent = 'Hear them'; };
        const busy = (on, text) => {
            for (const b of form.querySelectorAll('button, .monster input')) b.disabled = on;
            said.textContent = text;
        };
        hear.onclick = async () => {
            const description = box.value.trim();
            if (copy && !clip) return void (said.textContent = 'Choose a sound clip first.');
            if (description.length < 8) return void (said.textContent = 'Describe them first.');
            busy(true, copy ? 'Copying the voice…' : 'Finding someone who sounds like that…');
            try {
                const got = await window.Voice.ask('POST', '/try', { who: description, clip: clip?.(), monster: Number(monster.value) });
                if (!form.isConnected || !$('sheet').open) return;
                draft = got.draft;
                native.flush();
                native.play(-1, got.pcm);
                found.hidden = false;
                hear.classList.add('plain');
                hear.textContent = copy ? 'Try another take' : 'Try someone else';
                busy(false, '');
            } catch (e) {
                busy(false, e.message);
            }
        };
        form.onsubmit = async (e) => {
            e.preventDefault();
            if (!draft || hear.disabled) return;
            busy(true, 'Saving…');
            try {
                const kept = await window.Voice.ask('POST', '/keep', { draft, name: name.value.trim() || p.name });
                giveVoice(p, kept.voice_id);
                await voiceList().catch(() => {});
                if (form.isConnected) $('sheet').close();
                note(p.name + ' has their new voice. Give them a ring!');
            } catch (err) {
                busy(false, err.message);
            }
        };
        $('sheetItems').append(form);
    }

    const voiceTrouble = (e) => (Settings.get().voice
        ? 'Can\'t reach Voice Bridge on your laptop: ' + e.message
        : 'Add your Voice Bridge address in Settings to use the mic and calls.');

    // ---- speaking a message ------------------------------------------------------------------

    let talking = null;   // Ear while recording one message
    let afterMic = null;  // what to do once Android has allowed the microphone

    function withMic(go) {
        if (!Settings.get().voice) return note(voiceTrouble());
        afterMic = go;
        native.askMic();
    }

    function stopTalking() {
        if (!talking) return;
        clearTimeout(talking.timer);
        talking = null;
        native.stopAudio();
        $('talk').classList.remove('on');
    }

    $('talk').onclick = () => {
        if (talking) { stopTalking(); note(''); return; }
        stopReading();
        withMic(() => {
            const s = Settings.get();
            talking = new Ear({ sensitivity: s.sensitivity, pauseMs: Math.max(1100, s.pauseMs) });
            talking.timer = setTimeout(() => { if (talking && !talking.talking) { stopTalking(); note('Didn\'t hear anything.'); } }, 9000);
            native.startAudio('');
            $('talk').classList.add('on');
            note('Listening…');
        });
    };

    async function spokenMessage(pcm, ms) {
        stopTalking();
        note('Writing that down…');
        try {
            const text = await window.Voice.hear(pcm, person ? [person.name] : []);
            note('');
            if (isNoise(text, ms)) return note('Didn\'t catch that. Try again?');
            if (writing) { $('box').value = text; grow(); } else sendMessage(text);
        } catch (e) {
            note(voiceTrouble(e));
        }
    }

    // ---- calls ----------------------------------------------------------------------------------

    let call = null;
    let clock = 0;

    async function startCall(p, file) {
        if (call || !p) return;
        if ((screen !== 'chat' || person !== p) && !await openChat(p, file)) return;
        if (person !== p || !Engine.ready) return;
        stopTalking();
        stopReading();
        withMic(() => {
            if (call) return;
            if (writing) setWriting(null);
            face($('callFace'), p.avatar);
            $('callName').textContent = p.name;
            $('callType').hidden = true;
            $('callKeys').classList.remove('on');
            show('calling');
            native.startAudio(p.name);
            call = new window.Call({
                name: p.name, avatar: p.avatar, voice: voiceOf(p), forget: leftOut(p),
                onChange: drawCall,
                onLearned: (mine) => Settings.save({ heard: { ...Settings.get().heard, [routeNow]: Math.round(mine) } }),
                onTaught: (mine) => Settings.save({ taught: { ...Settings.get().taught, [routeNow]: Math.round(mine) } }),
                onEnd: (problem) => {
                    native.stopAudio();
                    clearInterval(clock);
                    call = null;
                    show('chat');
                    note(problem ? 'Call ended: ' + problem : '');
                },
                onTidy: async () => {
                    if (call || writing || person !== p) return;
                    try { drawChat(await Engine.ask('read')); } catch { /* shown next time */ }
                },
            });
            call.onLevel = (v) => { if (call?.phase !== 'speaking') $('halo').style.setProperty('--level', v.toFixed(2)); };
            call.setLevel(Settings.get().heard[routeNow], Settings.get().taught[routeNow]);
            $('callMic').textContent = '';
            clock = setInterval(() => call && drawCall(call), 1000);
            call.start();
        });
    }

    /** A normal pause is just thinking. After a few seconds, say what is taking so long. */
    function waitingFor(c) {
        const secs = c.waited();
        if (secs < 4) return 'Thinking';
        return { gathering: 'Looking up memories… ', model: 'Waiting for the model… ', writing: 'Thinking… ', voice: 'Finding their voice… ' }[c.stage] + minutes(secs);
    }

    function drawCall(c) {
        const secs = c.startedAt ? Math.floor((Date.now() - c.startedAt) / 1000) : 0;
        const time = c.startedAt ? Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') : '';
        const state = {
            ringing: c.waking > 3 ? 'Waking up their model… ' + minutes(c.waking) : 'Ringing…', listening: 'Listening', thinking: waitingFor(c), speaking: 'Talking', interrupted: 'Listening',
        }[c.phase];
        $('callState').textContent = c.muted && c.phase !== 'speaking' && !c.ringing ? time + '  Muted' : (time ? time + '  ' : '') + state;
        $('callMine').textContent = c.mine ? 'You: ' + c.mine : '';
        $('callCaption').textContent = c.caption;
        $('callProblem').textContent = c.problem || (c.standIn ? 'Another voice is standing in: ' + c.standIn.charAt(0).toLowerCase() + c.standIn.slice(1) : '') || (c.forgetful ? 'The memory search on your laptop is slow, so they\'re answering from recent messages only.' : '') || (c.ignoring && c.phase === 'listening' ? 'Ignoring a quieter voice. Speak up if that\'s you.' : '');
        $('listenName').textContent = { me: 'Only me', open: 'Everyone', hold: 'Hold' }[c.listen];
        $('holdTalk').hidden = c.listen !== 'hold';
        $('holdTalk').classList.toggle('on', !!c.pressed);
        $('holdTalk').textContent = c.pressed ? 'Listening…' : 'Hold to talk';
        $('callMute').classList.toggle('on', c.muted);
        if (c.phase === 'speaking') $('halo').style.setProperty('--level', '0.5');
        else if (c.phase !== 'listening') $('halo').style.setProperty('--level', '0');
    }

    $('hangUp').onclick = () => call?.end();
    $('callMute').onclick = () => call?.mute(!call.muted);
    $('callListen').onclick = () => {
        const pick = (how) => () => { Settings.save({ listen: how }); call?.setListen(how); };
        sheet('Listen to', [
            { label: 'Only me: ignores people further away', on: call?.listen === 'me', go: pick('me') },
            { label: 'Everyone nearby', on: call?.listen === 'open', go: pick('open') },
            { label: 'Only me, and learn my voice now (talk for five seconds)', go() { Settings.save({ listen: 'me' }); call?.teach(); } },
            { label: 'Me, while I hold a button', on: call?.listen === 'hold', go: pick('hold') },
        ]);
    };
    $('holdTalk').onpointerdown = (e) => { $('holdTalk').setPointerCapture(e.pointerId); call?.press(); };
    $('holdTalk').onpointerup = $('holdTalk').onpointercancel = () => call?.release();
    $('holdTalk').oncontextmenu = (e) => e.preventDefault();
    $('callKeys').onclick = () => {
        const f = $('callType');
        f.hidden = !f.hidden;
        $('callKeys').classList.toggle('on', !f.hidden);
        if (!f.hidden) $('callBox').focus();
    };
    $('callType').onsubmit = (e) => {
        e.preventDefault();
        const text = $('callBox').value.trim();
        if (text && call && !call.ringing) { $('callBox').value = ''; call.type(text); }
    };

    let routes = [];
    let routeNow = '';
    function drawRoute(ev) {
        routes = ev.routes;
        const name = routes.find((r) => r.id === ev.current)?.name || 'Sound';
        $('routeName').textContent = name;
        if (name !== routeNow) {
            routeNow = name;
            call?.setLevel(Settings.get().heard[name], Settings.get().taught[name]);
        }
        $('callRoute').dataset.current = ev.current;
    }
    $('callRoute').onclick = () => {
        const now = Number($('callRoute').dataset.current);
        if (routes.length < 2) return;
        if (routes.length === 2) return native.setRoute(routes.find((r) => r.id !== now).id);
        sheet('Play the call through', routes.map((r) => ({ label: r.name, on: r.id === now, go: () => native.setRoute(r.id) })));
    };

    // ---- settings screen ----------------------------------------------------------------------------

    let cameFrom = 'people';

    function openSettings() {
        const s = Settings.get();
        cameFrom = 'people';
        $('sStavern').value = s.tavern;
        $('sVoice').value = s.voice;
        $('sUser').value = s.user;
        $('sPass').value = s.pass;
        $('sSpeed').value = s.speed;
        $('sSens').value = s.sensitivity;
        $('sPause').value = s.pauseMs;
        $('sHello').checked = s.hello;
        $('sThinkCalls').checked = s.thinkCalls;
        $('sThinkTexts').checked = s.thinkTexts;
        $('sListen').value = s.listen;
        $('checkResult').textContent = '';
        window.Update.opened();
        drawVoiceChoices();
        drawNumbers();
        show('settings');
    }

    function drawVoiceChoices() {
        const s = Settings.get();
        const list = s.voiceList.length ? s.voiceList : [{ voice_id: s.defaultVoice, name: s.defaultVoice }];
        $('sDefault').replaceChildren(...list.map((v) => new Option(v.name, v.voice_id, false, v.voice_id === s.defaultVoice)));
    }

    function drawNumbers() {
        $('oSpeed').textContent = Number($('sSpeed').value).toFixed(2) + '×';
        $('oSens').textContent = $('sSens').value;
        $('oPause').textContent = (Number($('sPause').value) / 1000).toFixed(1) + ' s';
    }

    const address = (v) => {
        const t = v.trim().replace(/\/+$/, '');
        return !t || /^https?:\/\//i.test(t) ? t : (/^[\d.]+(:\d+)?$/.test(t) ? 'http://' : 'https://') + t;
    };

    /** @returns {boolean} true when SillyTavern has to be loaded again */
    function keepSettings() {
        const old = { ...Settings.get() };
        Settings.save({
            tavern: address($('sStavern').value), voice: address($('sVoice').value),
            user: $('sUser').value, pass: $('sPass').value,
            speed: Number($('sSpeed').value), sensitivity: Number($('sSens').value),
            pauseMs: Number($('sPause').value), hello: $('sHello').checked,
            thinkCalls: $('sThinkCalls').checked, thinkTexts: $('sThinkTexts').checked, listen: $('sListen').value,
            defaultVoice: $('sDefault').value || old.defaultVoice,
        });
        const s = Settings.get();
        return s.tavern !== old.tavern || s.user !== old.user || s.pass !== old.pass;
    }

    for (const id of ['sSpeed', 'sSens', 'sPause']) $(id).oninput = drawNumbers;
    $('openSettings').onclick = openSettings;
    $('settingsBack').onclick = leaveSettings;
    function leaveSettings() {
        const reload = keepSettings();
        show(cameFrom);
        if (reload || !Engine.ready) connect();
    }

    $('check').onclick = async () => {
        const reload = keepSettings();
        const s = Settings.get();
        $('sStavern').value = s.tavern;
        $('sVoice').value = s.voice;
        const say = (t) => { $('checkResult').textContent = t; };
        let tavern = 'SillyTavern: add its address first.';
        if (s.tavern) {
            say('Checking SillyTavern…');
            if (reload || !Engine.ready) connect();
            for (let i = 0; i < 120 && !Engine.ready && !pageProblem; i++) await new Promise((r) => setTimeout(r, 250));
            tavern = Engine.ready ? 'SillyTavern: connected ✓' : 'SillyTavern: ' + (pageProblem || 'no answer. Is Tailscale on?');
        }
        let voice = 'Voice Bridge: add its address to use calls.';
        if (s.voice) {
            say(tavern + '\nChecking Voice Bridge…');
            try {
                const list = await window.Voice.voices();
                Settings.save({ voiceList: list });
                drawVoiceChoices();
                voice = `Voice Bridge: connected ✓ (${list.length} voices)`;
            } catch (e) {
                voice = 'Voice Bridge: ' + e.message;
            }
        }
        if (!Engine.ready) return say(tavern + '\n' + voice);
        say(tavern + '\n' + voice + '\nModel: checking. This can take a few minutes if it has to load…');
        let model = 'Model: connected ✓';
        try { await Engine.ask('connect'); } catch (e) { model = 'Model: ' + e.message; }
        say(tavern + '\n' + voice + '\n' + model);
    };
    $('sDefault').onchange = () => {
        keepSettings();
        sample($('sDefault').value, 'Hello! This is how I sound.').catch(() => {});
    };
    $('showTavern').onclick = () => { if (keepSettings()) connect(); native.showTavern(true); };

    // ---- messages from Android -------------------------------------------------------------------------

    let awaySince = 0;
    window.TP = {
        engine: (m) => engineSays(m),

        on(m) {
            switch (m.ev) {
                case 'http':
                    if (m.error) return settle(m.id, null, m.error);
                    if (m.status >= 400) {
                        let why = '';
                        try { why = JSON.parse(new TextDecoder().decode(fromBase64(m.body))).error; } catch { /* not JSON */ }
                        return settle(m.id, null, why || 'it answered with error ' + m.status);
                    }
                    return settle(m.id, fromBase64(m.body));
                case 'mic': {
                    const all = new Int16Array(fromBase64(m.pcm).buffer);
                    for (let i = 0; i + 320 <= all.length; i += 320) {
                        const frame = all.subarray(i, i + 320);
                        if (call) call.mic(frame);
                        else if (talking) {
                            const h = talking.hear(frame);
                            if (h.finished) spokenMessage(h.finished, h.spokeMs);
                        }
                    }
                    return;
                }
                case 'micallowed': {
                    const go = afterMic;
                    afterMic = null;
                    if (m.ok) go?.();
                    else note('Android isn\'t letting the app use the microphone. You can allow it in the app\'s settings.');
                    return;
                }
                case 'audiofailed':
                    if (call) call.fail(new Error(m.text));
                    else { stopTalking(); note(m.text); }
                    return;
                case 'playstart': case 'playend': return call ? call.audio(m) : reader?.audio(m);
                case 'routes': return drawRoute(m);
                case 'micused':
                    $('callMic').textContent = !m.phone ? 'Microphone: ' + m.name
                        : m.headset ? 'Using the phone\'s microphone, not your headset\'s' : '';
                    return;
                case 'updatefailed': return window.Update.failed(m.text);
                case 'hangup': return void call?.end();
                case 'back':
                    if ($('sheet').open) $('sheet').close();
                    else if (call) native.leave();
                    else if (screen === 'chat') leaveChat();
                    else if (screen === 'chats') leaveChats();
                    else if (screen === 'settings') leaveSettings();
                    else native.leave();
                    return;
                case 'tavernhidden':
                    if (person && screen === 'chat' && Engine.ready) openChat(person);
                    else if (person && screen === 'chats' && Engine.ready) loadChats();
                    else if (Engine.ready) loadPeople(true);
                    return;
                case 'away': awaySince = Date.now(); return;
                case 'here': {
                    const gone = awaySince ? Date.now() - awaySince : 0;
                    awaySince = 0;
                    if (call || writing || gone < 5 * 60e3) return;
                    window.Update.look();
                    connect();   // pick up anything changed on the PC in the meantime
                }
            }
        },
    };

    if (edition) {
        document.title = document.querySelector('#people h1').textContent = edition.name;
        $('showTavern').hidden = true;
    }
    show('people');
    connect();
    window.Update.look();
    native.uiReady();
})();
