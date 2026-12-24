// An app with only these two people in it. `is` spots them by name; anything else is asked once.
window.EDITION = {
    name: 'Orc & Maya',
    tag: 'orc-and-maya-v',      // its releases on GitHub, kept apart from the normal app's
    people: [
        { id: 'orc', called: 'the Orc', is: /^(the )?or[ck]$/i, like: /\bor[ck]s?\b/i },
        { id: 'maya', called: 'Maya', is: /^maya$/i, like: /\bmaya\b/i },
    ],
};
