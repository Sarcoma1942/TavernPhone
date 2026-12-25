# Tavern Phone

An Android app for texting and calling your [SillyTavern](https://github.com/SillyTavern/SillyTavern) characters. Pick
someone, then type, speak a message, or ring them up. In a text chat they can say their messages out loud too. On a call you just talk, and if you talk over them they stop.

Your characters, lorebooks, personas, model settings and chats stay in SillyTavern. The app loads your SillyTavern in a
hidden page and puts a simple phone screen on top, so there's nothing to install in SillyTavern itself.

**[Download the newest version](../../releases/latest)** (Android 8 or later)

There is also **[Orc & Maya](../../releases?q=orc-and-maya)**, the same app with only those two characters in it. It installs beside the
normal one.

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

Voices whose ID starts with `acted:` follow directions, which the model writes in [brackets] before what it says. They are
optional, and use these too:

- `GET /v1/acted`: whether they are ready
- `POST /v1/acted/start`: starts a line, given `voice_id`, `text` and `direction`. Answers with a `job`, or with the sound
  of a stand-in voice
- `GET /v1/acted/part?job=…&n=0`: the next bit of sound, waiting until there is one
- `POST /v1/acted/stop`: forget lines that won't be heard
- `POST /v1/acted/try`, `/keep` and `/forget`: make up a voice from a description, save it, delete it

The `voice-bridge` folder here is one for Windows, using Whisper, Kokoro and Qwen3-TTS. Press **Code**, then **Download ZIP**,
and follow [its guide](voice-bridge/README.md). It keeps itself up to date.

To write your own, the top of `assets/call.js` shows exactly what is sent and expected.

## Good to know

- Tested with SillyTavern 1.19.0.
- No group chats yet.
- Start with a headset. On loudspeaker a character may hear themselves and stop.
- Your addresses and any password are kept on your phone only.

## Building

`build.sh` makes the APK without the Android SDK; the comments at the top say what it needs. Raise `versionCode` and
`versionName` in `AndroidManifest.xml`, put the signed APK in `release/`, and describe the changes in `release/notes.md`.
Pushing that to `main` publishes the release. The signing key is not in this repository.

`./build.sh orc-and-maya` makes the smaller app described in `editions/orc-and-maya/`. Put its APK in `release/` too, with the
same version number. It has its own package name and its own releases, so neither app is offered the other as an update.

- `assets/engine.js` runs inside the SillyTavern page and does what the phone screen asks.
- `assets/app.js`, `call.js`, `reader.js`, `speech.js`, `update.js` are the phone screen.
- `voice-bridge/` runs on a PC. After changing it, run `python voice-bridge-version.py "What changed"` and push to `main`;
  that is all it takes to release it.
- `java/` is the Android side: the two pages, microphone, speaker, keeping calls alive, installing updates.
