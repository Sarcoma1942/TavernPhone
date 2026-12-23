# Voice Bridge: phone calls with your SillyTavern characters

Voice Bridge gives **Tavern Phone** its ears and voices, using your own laptop instead of a paid service.

You talk on your phone, Whisper writes down what you said, SillyTavern sends it to your model, and the reply is spoken line by line. Start talking and the character stops to listen.

There are two kinds of voice:

- **Kokoro** voices: quick, light, and always the same tone.
- **Acted** voices: you describe someone, and your model tells them how to say each line. Your phone app hides those directions. If acted voices are busy starting, or go wrong, Kokoro says the line instead.

## Start it

1. Put this folder somewhere outside OneDrive, such as `C:\Tools\VoiceBridge`. You need Python 3.11 to 3.13, an NVIDIA graphics card for acted voices, and [Tailscale](https://tailscale.com) to reach it from your phone.
2. Make sure [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) is running.
3. Double-click **Start Voice Bridge.bat** and leave the window open while you're on calls.
   - The first run downloads about 1.5 GB and takes a few minutes.
   - The box in the window shows the address to put in Tavern Phone's settings.

## Add acted voices (once)

1. Close Voice Bridge.
2. Double-click **Set up acted voices.bat**. It needs about 12 GB of disk space.
3. Double-click **Make room on the graphics card.bat**. Pick **1**, **2** and **3**.
   - **1** runs SillyTavern's memory search on the processor, and times it. The big model you have now can be slow there, and SillyTavern waits for it before every reply.
   - **2** runs Kokoro on the processor. Anything else that uses Kokoro may answer a little slower.
   - **3** gets a small memory search model that is much quicker on the processor, and shows how to switch SillyTavern to it. Use this if 1 turned out slow.
   - **4** and **5** put things back.
4. Start Voice Bridge. The window counts up while it loads the acted voices, and says **Acted voices are ready** after a minute or two. Kokoro speaks until then.

Then in Tavern Phone (1.6 or later), open a character, tap the three dots, **Choose their voice**, and **Make up a voice that can act**.

To copy a voice, choose **Copy a voice from a sound clip** instead (Tavern Phone 1.8 or later). Pick a clip with one person talking for 5 to 10 seconds, without music, and describe how they talk. The clip gives the voice its sound; the description gives it its accent and manner. Only copy voices you have permission to use.

### Copying a performance

The app copies how someone *sounds*. To copy how they *perform* as well, snarls and all, use a second model on your laptop:

1. Put a few short clips in a folder, 5 to 25 seconds altogether, with a `clips.json` that says exactly what is said in each: `{"wake-up.mp3": "Wake up! It's time to go!"}`
2. Close Voice Bridge, open a Command Prompt in its folder, and run
   `acted\files\venv\Scripts\python.exe acted\acted_voices.py --copy "Orc" "C:\path\to\clips" "A huge, brutish man"`
   The first time downloads about 5 GB.

This model takes turns with the usual one, because both don't fit on an 8 GB graphics card. The phone rings a few seconds longer while they swap. The voice sticks to the way the clips perform. To have it follow your model's directions as well, put `"directed": true` in its `voice.json`.

For orcs, trolls and the like, slide **Monster** up. It makes a voice deeper, with a bigger throat and a growl. Three orcs come ready made, and are finished on your laptop the first time the acted voices load.

Your voices are kept in `acted\voices`. Copy that folder somewhere if you want a backup.

## Settings

Right-click **settings.bat** and choose Edit. It appears the first time you start Voice Bridge. Every setting is explained in `defaults.bat`.

| Setting | What it does |
|---|---|
| `ACTED_VOICES=0` | Leaves acted voices off, for example while you play a game |
| `ACTED_PIN=0` | Skips the step that keeps a voice the same person. A bit quicker and about 1 GB lighter |
| `BACKUP_WOMAN`, `BACKUP_MAN` | The Kokoro voices that step in |
| `WHISPER_MODEL` | `distil-large-v3` hears more accurately, but needs about 1.5 GB more graphics memory |
| `WHISPER_DEVICE=cpu` | Frees a little more graphics memory. Hearing you takes longer |

## Updates

Each time it starts, Voice Bridge looks here on GitHub for a newer version and installs it. Your settings, voices and downloads are left alone, and the files it replaced are kept in `previous`. To stop that, put `set AUTO_UPDATE=0` in `settings.bat`.

## If something goes wrong

- **Another voice is standing in**: Tavern Phone shows why. If the graphics card is full, use **Make room on the graphics card.bat** or close games and browser windows.
- **"Can't reach Kokoro"**: Kokoro isn't running, or isn't on `http://localhost:8880`. Change `KOKORO_URL` in `settings.bat`.
- **The address doesn't work from your phone**: in a Command Prompt run `tailscale serve --bg --https=8443 http://127.0.0.1:8881`, then `tailscale serve status` to see the address.
- **"GPU not usable, falling back to CPU"**: Whisper still works, just slower.

The TavernVoice extension for SillyTavern works with this address too. Type anything as its API key, and set Transcription to Standard and Expressiveness to None.
