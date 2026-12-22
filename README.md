# Tavern Phone

An Android app for texting and calling your [SillyTavern](https://github.com/SillyTavern/SillyTavern) characters. Pick
someone, then type, speak a message, or ring them up. On a call you just talk, and if you talk over them they stop.

Your characters, lorebooks, personas, model settings and chats stay in SillyTavern. The app loads your SillyTavern in a
hidden page and puts a simple phone screen on top, so there's nothing to install in SillyTavern itself.

**[Download the newest version](../../releases/latest)** (Android 8 or later)

## Setting up

1. Install the APK. Android asks you to allow installing from outside the Play Store.
2. In Settings, type the address you use to open SillyTavern on your phone. [Tailscale](https://tailscale.com) is an easy
   way to reach it from anywhere. SillyTavern may need your phone's address on its whitelist.
3. For the microphone and calls, add the address of a speech server (below). Texting works without one.
4. Tap **Save and check**.

New versions are offered inside the app.

### The speech server

Calls need something on your network that answers these, with an address ending in `/v1`:

- `POST /v1/stt`: speech to text
- `POST /v1/tts`: text to speech
- `GET /v1/tts/voices`: the list of voices

A small bridge in front of Whisper and Kokoro does the job. The top of `assets/call.js` shows exactly what is sent and expected.

## Good to know

- Tested with SillyTavern 1.19.0.
- No group chats yet, and older chats are opened through **Open the full SillyTavern** in Settings.
- Start with a headset. On loudspeaker a character may hear themselves and stop.
- Your addresses and any password are kept on your phone only.

## Building

`build.sh` makes the APK without the Android SDK; the comments at the top say what it needs. Raise `versionCode` and
`versionName` in `AndroidManifest.xml`, put the signed APK in `release/`, and describe the changes in `release/notes.md`.
Pushing that to `main` publishes the release. The signing key is not in this repository.

- `assets/engine.js` runs inside the SillyTavern page and does what the phone screen asks.
- `assets/app.js`, `call.js`, `speech.js`, `update.js` are the phone screen.
- `java/` is the Android side: the two pages, microphone, speaker, keeping calls alive, installing updates.
