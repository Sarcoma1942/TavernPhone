"""
Voice Bridge: a local stand-in for xAI's voice API, so Tavern Phone (and the
TavernVoice SillyTavern extension) can make phone-style calls with local models.

  Speech to text  -> faster-whisper on this PC (GPU if it works, CPU otherwise)
  Text to speech  -> your Kokoro-FastAPI server
  Acted voices    -> Qwen3-TTS, if "Set up acted voices.bat" has been run. Kokoro
                     steps in whenever they aren't available.

In TavernVoice set "xAI API base URL" to this server's address + /v1
and type anything as the xAI API key.

Settings come from environment variables (the .bat file sets them):
  BRIDGE_PORT      port to listen on                 (default 8881)
  KOKORO_URL       Kokoro-FastAPI address            (default http://localhost:8880)
  DEFAULT_VOICE    Kokoro voice for unknown voice IDs (default af_heart)
  WHISPER_MODEL    tiny.en, base.en, small.en, distil-small.en, medium.en,
                   distil-large-v3, large-v3-turbo ... (default small.en)
  WHISPER_DEVICE   auto, cuda or cpu                  (default auto)
  WHISPER_BEAM     beam size, 1 = fastest             (default 1)
  ACTED_VOICES     0 = don't start the acted voices   (default 1)
  ACTED_PIN        0 = quicker, but a voice may drift (default 1)
  BACKUP_WOMAN     Kokoro voices that step in         (default bf_emma)
  BACKUP_MAN                                          (default bm_george)
"""

import atexit
import base64
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import wave
from pathlib import Path
from urllib.parse import urlencode

PORT = int(os.environ.get("BRIDGE_PORT", "8881"))
KOKORO_URL = os.environ.get("KOKORO_URL", "http://localhost:8880").rstrip("/")
DEFAULT_VOICE = os.environ.get("DEFAULT_VOICE", "af_heart")
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small.en")
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "auto").lower()
WHISPER_BEAM = int(os.environ.get("WHISPER_BEAM", "1"))
ACTED = os.environ.get("ACTED_VOICES", "1") != "0"
ACTED_PORT = int(os.environ.get("ACTED_PORT", "8882"))
BACKUP = {"female": os.environ.get("BACKUP_WOMAN", "bf_emma"), "male": os.environ.get("BACKUP_MAN", "bm_george")}
HERE = Path(__file__).resolve().parent


# --------------------------------------------------------------------------
# CUDA libraries on Windows: pip's nvidia-cublas-cu12 / nvidia-cudnn-cu12 put
# their DLLs under site-packages/nvidia/*/bin, which Windows doesn't search.
# --------------------------------------------------------------------------
def add_cuda_dll_dirs():
    if os.name != "nt":
        return
    for base in map(Path, sys.path):
        nv = base / "nvidia"
        if not nv.is_dir():
            continue
        for bin_dir in nv.glob("*/bin"):
            try:
                os.add_dll_directory(str(bin_dir))
            except OSError:
                pass
            os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")


def silent_wav(seconds=1.0, rate=16000):
    import numpy as np
    return np.zeros(int(seconds * rate), dtype=np.float32)


def wav_to_array(data):
    """TavernVoice sends 16-bit WAV. Decode it here so faster-whisper never needs
    PyAV (whose newer versions break faster-whisper's own decoder)."""
    import numpy as np
    with wave.open(io.BytesIO(data), "rb") as w:
        ch, width, rate = w.getnchannels(), w.getsampwidth(), w.getframerate()
        frames = w.readframes(w.getnframes())
    if width != 2:
        raise ValueError(f"unsupported WAV sample width {width}")
    a = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        a = a.reshape(-1, ch).mean(axis=1)
    if rate != 16000 and len(a):
        n = int(len(a) * 16000 / rate)
        a = np.interp(np.linspace(0, len(a) - 1, n), np.arange(len(a)), a).astype(np.float32)
    return a


def load_whisper(device):
    add_cuda_dll_dirs()
    from faster_whisper import WhisperModel
    compute = "int8_float16" if device == "cuda" else "int8"
    return WhisperModel(WHISPER_MODEL, device=device, compute_type=compute)


def gpu_check():
    """Run in a child process: a missing CUDA DLL can kill the whole process."""
    model = load_whisper("cuda")
    segments, _ = model.transcribe(silent_wav(), beam_size=1, language="en")
    list(segments)
    print("GPU OK")


def pick_device():
    if WHISPER_DEVICE in ("cuda", "cpu"):
        return WHISPER_DEVICE
    print(f"Checking whether Whisper can use the GPU (first run downloads the '{WHISPER_MODEL}' model)...")
    try:
        r = subprocess.run([sys.executable, __file__, "--gpu-check"], capture_output=True, text=True, timeout=900)
        if r.returncode == 0 and "GPU OK" in r.stdout:
            return "cuda"
        tail = (r.stderr or r.stdout).strip().splitlines()[-3:]
        print("GPU not usable, falling back to CPU. Reason:", " | ".join(tail))
    except Exception as e:  # noqa: BLE001
        print("GPU check failed, falling back to CPU:", e)
    return "cpu"


# --------------------------------------------------------------------------
# Text clean-up: TavernVoice writes Grok speech tags; Kokoro would read them out.
# --------------------------------------------------------------------------
PAUSE_TAGS = re.compile(r"\[(?:pause|long-pause|breath|inhale|exhale)\]", re.I)
SQUARE_TAGS = re.compile(r"\[[^\]]{0,40}\]")
ANGLE_TAGS = re.compile(r"</?[a-zA-Z][a-zA-Z-]{0,30}\s*/?>")


def clean_for_kokoro(text):
    t = PAUSE_TAGS.sub(" ... ", text or "")
    t = SQUARE_TAGS.sub(" ", t)
    t = ANGLE_TAGS.sub(" ", t)
    t = re.sub(r"\*[^*]{0,200}\*", " ", t)  # *actions* aren't spoken
    t = t.replace("*", " ")
    t = re.sub(r"\s+", " ", t).strip()
    t = re.sub(r"\.\s*\.\.\.", "...", t)
    t = re.sub(r"\s+([,.!?;:])", r"\1", t)
    return t


# --------------------------------------------------------------------------
# Kokoro voices
# --------------------------------------------------------------------------
ACCENTS = {"a": "US", "b": "UK", "e": "Spanish", "f": "French", "h": "Hindi",
           "i": "Italian", "j": "Japanese", "p": "Portuguese", "z": "Chinese"}
LANGS = {"a": "en", "b": "en", "e": "es", "f": "fr", "h": "hi", "i": "it",
         "j": "ja", "p": "pt", "z": "zh"}


def describe_voice(vid):
    m = re.match(r"^([a-z])([fm])_(.+)$", vid)
    if not m:
        return {"voice_id": vid, "name": vid}
    acc, sex, nm = m.groups()
    gender = "female" if sex == "f" else "male"
    return {
        "voice_id": vid,
        "name": f"{nm.replace('_', ' ').title()} ({ACCENTS.get(acc, acc)} {gender})",
        "gender": gender,
        "language": LANGS.get(acc, "en"),
    }


class KokoroVoices:
    def __init__(self, client):
        self.client = client
        self.ids = []
        self.fetched = 0.0

    def get(self):
        if not self.ids or time.time() - self.fetched > 300:
            r = self.client.get(f"{KOKORO_URL}/v1/audio/voices", timeout=10)
            r.raise_for_status()
            data = r.json()
            raw = data.get("voices", data) if isinstance(data, dict) else data
            self.ids = sorted(v if isinstance(v, str) else (v.get("id") or v.get("name")) for v in raw)
            self.fetched = time.time()
        return self.ids

    def resolve(self, vid):
        vid = (vid or "").strip()
        try:
            known = set(self.get())
        except Exception:  # noqa: BLE001  Kokoro unreachable: let the speech call report it
            return vid or DEFAULT_VOICE
        parts = [p.split("(")[0].strip() for p in re.split(r"[+,]", vid) if p.strip()]
        if parts and all(p in known for p in parts):
            return vid
        return DEFAULT_VOICE


# --------------------------------------------------------------------------
# Acted voices: a separate program (acted/acted_voices.py) with its own Python,
# because it needs different libraries. Their voice IDs start with "acted:".
# --------------------------------------------------------------------------
MALE = re.compile(r"\b(man|male|boy|gentleman|he|his|guy|bloke|father|king|lord)\b", re.I)


class ActedVoices:
    PREFIX = "acted:"

    def __init__(self, client):
        self.client = client
        self.url = f"http://127.0.0.1:{ACTED_PORT}"
        self.program = None
        self.began = time.time()
        self.known = []

    def installed(self):
        return ACTED and (HERE / "acted" / "files" / "ready.txt").is_file()

    def launch(self):
        python = HERE / "acted" / "files" / "venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        # It stops by itself when this program does, however that happens.
        self.program = subprocess.Popen([str(python), str(HERE / "acted" / "acted_voices.py"), "--with-bridge", str(os.getpid())],
                                        stdin=subprocess.DEVNULL, cwd=str(HERE / "acted"),
                                        env={**os.environ, "ACTED_PORT": str(ACTED_PORT)})
        atexit.register(self.program.kill)

    def ask(self, path, data=None, timeout=30):
        if data is None:
            r = self.client.get(self.url + path, timeout=timeout)
        else:
            r = self.client.post(self.url + path, json=data, timeout=timeout)
        answer = r.json()
        if r.status_code != 200:
            raise RuntimeError(answer.get("error", "Acted voices had a problem."))
        return answer

    def status(self):
        if not self.installed():
            return {"installed": False, "state": "off", "message": "Run \"Set up acted voices\" in the Voice Bridge folder on your laptop first."}
        try:
            return {"installed": True, **self.ask("/status", timeout=4)}
        except Exception:  # noqa: BLE001
            gone = self.program is not None and self.program.poll() is not None
            message = "Acted voices are still loading."
            if gone:
                message = "Acted voices stopped. Restart Voice Bridge."
            elif time.time() - self.began > 300:
                message = "Acted voices have frozen. Restart Voice Bridge, and if it happens again look at log.txt in its acted folder."
            return {"installed": True, "state": "failed" if gone else "loading", "message": message}

    def voices(self):
        if self.installed():
            try:
                self.known = self.ask("/voices", timeout=5)["voices"]
            except Exception:  # noqa: BLE001  still starting: read what's on the disk
                self.known = []
                for f in sorted((HERE / "acted" / "voices").glob("*/voice.json")):
                    try:
                        self.known.append({"id": f.parent.name, **json.loads(f.read_text(encoding="utf-8"))})
                    except (OSError, ValueError):
                        pass
        return self.known

    def describe(self):
        return [{"voice_id": self.PREFIX + v["id"], "name": f"{v['name']} (acted)", "acted": True, "who": v["who"], "monster": v.get("monster", 0),
                 "gender": self.gender(v["who"]), "language": "en"} for v in self.voices()]

    @staticmethod
    def gender(who):
        return "male" if MALE.search(who) else "female"

    def backup(self, voice_id):
        """The Kokoro voice that speaks when this one can't."""
        for v in self.known or self.voices():
            if self.PREFIX + v["id"] == voice_id:
                return BACKUP[self.gender(v["who"])]
        return BACKUP["female"]


# --------------------------------------------------------------------------
# The web app
# --------------------------------------------------------------------------
def build_app(device):
    import httpx
    from fastapi import Body, FastAPI, File, Form, Request, UploadFile
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse, PlainTextResponse, Response

    print(f"Loading Whisper '{WHISPER_MODEL}' on {device.upper()}...")
    model = load_whisper(device)
    list(model.transcribe(silent_wav(0.5), beam_size=1, language="en")[0])  # warm-up
    stt_lock = threading.Lock()
    http = httpx.Client()
    voices = KokoroVoices(http)
    acted = ActedVoices(http)
    if acted.installed():
        print("Loading the acted voices. This window says when they're ready, usually within a minute or two. Kokoro speaks until then.")
        acted.launch()

    app = FastAPI(title="Voice Bridge")
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    @app.middleware("http")
    async def private_network(request: Request, call_next):
        resp = await call_next(request)
        resp.headers["Access-Control-Allow-Private-Network"] = "true"
        return resp

    @app.get("/")
    def home():
        return PlainTextResponse(f"Voice Bridge {version()} is running. Whisper: {WHISPER_MODEL} on {device}. Kokoro: {KOKORO_URL}. "
                                 f"Acted voices: {acted.status()['state']}")

    @app.get("/v1/tts/voices")
    def tts_voices():
        theirs = acted.describe()
        try:
            return {"voices": theirs + [describe_voice(v) for v in voices.get()]}
        except Exception as e:  # noqa: BLE001
            if theirs:
                return {"voices": theirs}
            return JSONResponse({"error": f"Can't reach Kokoro at {KOKORO_URL}: {e}"}, status_code=502)

    @app.get("/v1/custom-voices")
    def custom_voices():
        return {"voices": []}

    @app.post("/v1/realtime/client_secrets")
    def client_secrets():
        # No live streaming here: TavernVoice falls back to standard transcription.
        return JSONResponse({"error": "streaming transcription not available on Voice Bridge"}, status_code=404)

    def kokoro(text, voice, speed, kind="mp3"):
        """Returns the sound, or raises with something worth reading."""
        text = clean_for_kokoro(text)
        if not re.search(r"\w", text):
            text = "..."
        payload = {"model": "kokoro", "input": text, "voice": voices.resolve(voice), "response_format": kind, "stream": False}
        if speed:
            payload["speed"] = float(speed)
        try:
            r = http.post(f"{KOKORO_URL}/v1/audio/speech", json=payload, timeout=60)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"Can't reach Kokoro at {KOKORO_URL}: {e}") from e
        if r.status_code != 200:
            raise RuntimeError(f"Kokoro error {r.status_code}: {r.text[:300]}")
        return r.content

    def start_acting(body):
        return acted.ask("/start", {"voice": body["voice_id"][len(acted.PREFIX):], "text": clean_for_kokoro(body.get("text", "")),
                                    "direction": body.get("direction") or ""}, timeout=6)["job"]

    @app.post("/v1/tts")
    def tts(body: dict = Body(...)):
        voice, text = str(body.get("voice_id") or ""), body.get("text", "")
        if voice.startswith(acted.PREFIX):
            try:
                job, n, sound = start_acting(body), 0, b""
                while True:
                    part = acted.ask(f"/part?job={job}&n={n}", timeout=40)
                    if part["state"] == "part":
                        sound += base64.b64decode(part["pcm"])
                        n += 1
                    elif part["state"] == "end":
                        return Response(as_wav(sound), media_type="audio/wav")
                    elif part["state"] == "failed":
                        break
            except Exception:  # noqa: BLE001  Kokoro steps in
                pass
            voice = acted.backup(voice)
        try:
            return Response(kokoro(text, voice, body.get("speed")), media_type="audio/mpeg")
        except Exception as e:  # noqa: BLE001
            return JSONResponse({"error": str(e)}, status_code=502)

    # Acted lines a phrase at a time, so they can start playing while the rest is still being made.
    @app.post("/v1/acted/start")
    def acted_start(body: dict = Body(...)):
        why = "They couldn't act that line."
        if not body.get("backup"):      # backup = that voice just let you down, so go straight to Kokoro
            try:
                return {"job": start_acting(body)}
            except Exception as e:  # noqa: BLE001
                why = acted.status()["message"] or str(e)
        try:
            return {"pcm": base64.b64encode(kokoro(body.get("text", ""), acted.backup(body["voice_id"]), body.get("speed"), "pcm")).decode(),
                    "backup": why}
        except Exception as e:  # noqa: BLE001
            return JSONResponse({"error": str(e)}, status_code=502)

    def passed_on(path, data=None, timeout=30):
        try:
            return acted.ask(path, data, timeout)
        except Exception as e:  # noqa: BLE001
            busy = acted.status()
            return JSONResponse({"error": busy["message"] or str(e)}, status_code=503)

    @app.get("/v1/acted")
    def acted_status():
        return acted.status()

    @app.get("/v1/acted/part")
    def acted_part(job: str, n: int = 0):
        return passed_on(f"/part?{urlencode({'job': job, 'n': n})}", timeout=40)

    @app.post("/v1/acted/stop")
    def acted_stop(body: dict = Body(...)):
        return passed_on("/stop", {"jobs": body.get("jobs") or []})

    @app.post("/v1/acted/try")
    def acted_try(body: dict = Body(...)):
        return passed_on("/try", {"who": body.get("who") or "", "clip": body.get("clip") or "", "monster": body.get("monster") or 0},
                         timeout=100)

    @app.post("/v1/acted/prepare")
    def acted_prepare(body: dict = Body(...)):
        return passed_on("/prepare", {"voice": str(body.get("voice_id") or "").removeprefix(acted.PREFIX)}, timeout=70)

    @app.post("/v1/acted/monster")
    def acted_monster(body: dict = Body(...)):
        return passed_on("/monster", {"monster": body.get("monster") or 0, "draft": body.get("draft") or "",
                                      "voice": str(body.get("voice_id") or "").removeprefix(acted.PREFIX)})

    @app.post("/v1/acted/keep")
    def acted_keep(body: dict = Body(...)):
        kept = passed_on("/keep", {"draft": body.get("draft") or "", "name": body.get("name") or ""})
        return {"voice_id": acted.PREFIX + kept["voice_id"]} if isinstance(kept, dict) else kept

    @app.post("/v1/acted/forget")
    def acted_forget(body: dict = Body(...)):
        return passed_on("/forget", {"voice": str(body.get("voice_id") or "").removeprefix(acted.PREFIX)})

    @app.post("/v1/stt")
    def stt(file: UploadFile = File(...), language: str = Form(""), keyterm: list[str] = Form(default=[])):
        raw = file.file.read()
        try:
            audio = wav_to_array(raw)
        except Exception:  # noqa: BLE001  not a plain WAV: let faster-whisper try
            audio = io.BytesIO(raw)
        lang = "en" if WHISPER_MODEL.endswith(".en") else (language or None)
        names = [k for k in keyterm if k][:20]
        prompt = ("Names: " + ", ".join(names) + ".") if names else None
        t0 = time.time()
        with stt_lock:
            segments, info = model.transcribe(audio, beam_size=WHISPER_BEAM, language=lang,
                                              initial_prompt=prompt, vad_filter=False,
                                              condition_on_previous_text=False)
            text = " ".join(s.text.strip() for s in segments).strip()
        # Whisper sometimes "hears" the prompt or stock phrases in near-silence.
        if prompt and text.strip().rstrip(".") == prompt.rstrip("."):
            text = ""
        print(f"  {time.strftime('%H:%M:%S')} heard ({time.time() - t0:.2f}s): {text}")
        return {"text": text, "language": info.language, "duration": round(info.duration, 2), "words": []}

    return app


def as_wav(pcm, rate=24000):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return out.getvalue()


def version():
    try:
        return json.loads((HERE / "version.json").read_text(encoding="utf-8"))["version"]
    except (OSError, ValueError, KeyError):
        return ""


def tailscale_url():
    exe = shutil.which("tailscale") or r"C:\Program Files\Tailscale\tailscale.exe"
    try:
        out = subprocess.run([exe, "status", "--json"], capture_output=True, text=True, timeout=10).stdout
        name = json.loads(out)["Self"]["DNSName"].rstrip(".")
        return f"https://{name}:8443/v1"
    except Exception:  # noqa: BLE001
        return None


def main():
    if "--gpu-check" in sys.argv:
        gpu_check()
        return
    import uvicorn
    device = pick_device()
    app = build_app(device)
    url = tailscale_url()
    print()
    print("=" * 64)
    print(f" Voice Bridge {version()} is ready")
    print(f"  Whisper: {WHISPER_MODEL} on {device.upper()}   Kokoro: {KOKORO_URL}")
    if url:
        print(f"  In TavernVoice set xAI API base URL to:  {url}")
    print(f"  (on this PC it is also at http://localhost:{PORT}/v1)")
    if not (HERE / "acted" / "files" / "ready.txt").is_file():
        print("  Want acted voices? Close this and run \"Set up acted voices.bat\" once.")
    print("  Leave this window open while you're on a call.")
    print("=" * 64)
    print()
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")


if __name__ == "__main__":
    main()
