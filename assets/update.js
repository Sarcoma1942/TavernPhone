// Looks for a newer version among the app's GitHub releases and offers it. Android does the installing.
(function () {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const about = JSON.parse(window.Native.about());
    let busy = false;

    /** @returns {boolean} true when version a is newer than b, for versions like 1.10 */
    function newer(a, b) {
        const [x, y] = [a, b].map((v) => v.split('.').map(Number));
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
            if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
        }
        return false;
    }

    async function newest() {
        // "Latest" is always the normal app. An edition looks through the list for its own.
        const tag = window.EDITION?.tag || 'v';
        const data = await window.Phone.http('GET', `https://api.github.com/repos/${about.repo}/releases${window.EDITION ? '?per_page=100' : '/latest'}`, '', '');
        let best = null;
        for (const release of [JSON.parse(new TextDecoder().decode(data))].flat()) {
            const version = release.tag_name.startsWith(tag) && /^\d+(?:\.\d+)*$/.exec(release.tag_name.slice(tag.length))?.[0];
            const apk = release.assets?.find((a) => a.name.endsWith('.apk'));
            if (version && apk && newer(version, best?.version || about.version)) best = { version, url: apk.browser_download_url };
        }
        return best;
    }

    function offer(found) {
        for (const id of ['update', 'updateResult']) {
            const b = document.createElement('button');
            b.textContent = 'Update now';
            b.onclick = () => {
                busy = true;
                say('Downloading version ' + found.version + '… Android will ask you to confirm.');
                window.Native.update(found.url);
            };
            $(id).replaceChildren('Version ' + found.version + ' is ready.', b);
        }
    }

    function say(text) {
        $('update').textContent = text;
        $('updateResult').textContent = text;
    }

    window.Update = {
        newer,

        /** Looks quietly: only a newer version is worth mentioning. */
        async look() {
            if (busy) return;
            try {
                const found = await newest();
                if (found && !busy) offer(found);
            } catch { /* next time */ }
        },

        opened() {
            if (!busy && !$('update').textContent) $('updateResult').textContent = 'You have version ' + about.version + '.';
        },

        failed(text) {
            busy = false;
            say(text);
            if (text) return;
            this.opened();       // they said no, so offer it again
            this.look();
        },
    };

    $('checkUpdate').onclick = async () => {
        if (busy) return;
        $('updateResult').textContent = 'Checking…';
        try {
            const found = await newest();
            if (found) offer(found);
            else $('updateResult').textContent = 'You have the newest version, ' + about.version + '.';
        } catch {
            $('updateResult').textContent = 'Couldn\'t check GitHub for updates. Try again later.';
        }
    };
})();
