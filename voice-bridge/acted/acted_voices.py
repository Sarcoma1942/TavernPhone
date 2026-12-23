"""
Acted voices for Voice Bridge: Qwen3-TTS speaks each line the way a direction says, and Chatterbox's
voice converter pins it to one voice, so a character is always the same person.

Voice Bridge starts this and passes requests on. It only listens on this PC. Everything on the graphics
card happens on one thread, in the order asked.

  GET  /status                          {state: loading | ready | failed, message}
  GET  /voices                          the voices that have been made
  POST /start   {voice, text, direction}   -> {job}
  GET  /part?job=J&n=0                  {state: part | wait | end | failed, pcm}   (waits for the next bit)
  POST /stop    {jobs: [J, ...]}        you interrupted: don't bother finishing these
  POST /try     {who}                   makes up a voice from a description -> {draft, pcm}
  POST /keep    {draft, name}           saves it -> {voice_id}
  POST /forget  {voice}                 deletes a voice
  POST /prepare {voice}                 gets the right model onto the graphics card before a call -> {seconds}

A voice with "words" in its voice.json is a copy: another Qwen model performs like the clip in its sample.wav,
snarls and all, and needs to know what the clip says. Both models don't fit on an 8 GB card, so they take turns.

Sound is 16-bit mono at 24 kHz, sent as base64.
"""

import base64
import contextlib
import faulthandler
import gc
import json
import logging
import os
import queue
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import warnings
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

warnings.filterwarnings("ignore")

HERE = Path(__file__).resolve().parent
MODELS = HERE / "files" / "models"
VOICES = HERE / "voices"
PORT = int(os.environ.get("ACTED_PORT", "8882"))
PIN = os.environ.get("ACTED_PIN", "1") != "0"      # 0 = leave out the voice converter
RATE = 24000
FRAMES = 12.5       # Qwen makes this many steps of sound a second

STYLE = ("Talking privately to one person, close to the microphone. Natural, spontaneous and very expressive, "
         "with big changes of pitch and pace, never like a narrator. ")
SAMPLE = ("So, I was thinking we could take the train down to the coast on Saturday. We could get some chips, walk along "
          "the front, and be home before it gets dark. What do you think?")
SAMPLE_FEELING = "Relaxed and friendly, speaking clearly at an easy pace"
# Played after the sample, to show what they can do. The sample itself has to stay calm: every line is pinned to it.
SHOW_OFF = "Oh my goodness, you're actually here! Haha! I can't believe it. Come here, let me look at you."
SHOW_OFF_FEELING = "Thrilled and laughing with delight, talking fast and high"
# Monsters get their own audition. A creature chatting about chips sounds like a narrator doing a voice.
MONSTER_STYLE = ("This is a real monster, not a person putting on a voice. Raw, guttural and growling from deep in the chest and "
                 "throat, snarling and spitting the words out, with grunts and heavy breaths. Never like a narrator or an actor reading. ")
MONSTER_SAMPLE = ("Oi! You there. What are you looking at? I have been waiting all day for a proper fight, and all I get is you. "
                  "Come on then. Let's see what you've got.")
MONSTER_SAMPLE_FEELING = "Growling low, rough and threatening, loud and full of contempt"
MONSTER_SHOW_OFF = "Ha ha ha! Now that is more like it! Come here, you little runt. I am going to smash you to bits!"
MONSTER_SHOW_OFF_FEELING = "Roaring with savage glee, bellowing at the top of the lungs"
COPIER = MODELS / "qwen-copier"
NO_COPIER = "This voice needs the copying model. See \"Copying a performance\" in the README."
IDLE = 600          # seconds without a line before the described voices get the graphics card back
UNDIRECTED = "With strong, genuine feeling that fits the words, lively and full of changes"


def b64(pcm):
    return base64.b64encode(pcm).decode()


def to_pcm(sound):
    import numpy as np
    return (np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes()


def write_wav(path, pcm):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)


@contextlib.contextmanager
def quiet():
    """The models print progress bars for every line."""
    with open(os.devnull, "w") as nowhere, contextlib.redirect_stdout(nowhere), contextlib.redirect_stderr(nowhere):
        yield


STEP = {"now": "starting", "since": time.time()}


def step(now):
    """Loading takes a while, so say how far it has got."""
    STEP["now"] = now
    print(f"  Acted voices: {now}... ({time.time() - STEP['since']:.0f}s)", file=sys.__stdout__, flush=True)     # even while the models are kept quiet


class Phrases:
    """
    Cuts sound at its pauses while it is still being made, so the first words can be pinned and played
    without waiting for the whole line.
    """

    STEP = RATE // 50       # 20 ms
    GAP = 5                 # quiet steps that count as a pause

    def __init__(self, sizes=(1.0, 1.4, 2.0), longest=(9.0,)):
        import numpy as np
        self.np = np
        self.held = np.zeros(0, dtype=np.float32)
        self.sizes, self.lengths = sizes, longest       # seconds in the first phrase, the second, and the rest
        self.peak = 0.0
        self.count = 0

    def add(self, sound):
        self.held = self.np.concatenate([self.held, self.np.asarray(sound, dtype=self.np.float32).flatten()])
        out = []
        while (at := self._pause()) is not None:
            out.append(self.held[:at])
            self.held = self.held[at:]
            self.count += 1
        return out

    def rest(self):
        left, self.held = self.held, self.held[:0]
        return left

    def _pause(self):
        np = self.np
        least = self.sizes[min(self.count, len(self.sizes) - 1)]
        steps = len(self.held) // self.STEP
        if steps * 0.02 < least + self.GAP * 0.02:
            return None
        loud = np.sqrt((self.held[:steps * self.STEP].reshape(steps, self.STEP) ** 2).mean(axis=1))
        self.peak = max(self.peak * 0.9, float(loud.max()))
        still = loud < max(self.peak * 0.05, 0.0012)
        run = 0
        for i in range(steps):
            run = run + 1 if still[i] else 0
            # Enough sound first, and enough of a pause to cut in the middle of.
            if run >= self.GAP and (i - run / 2) * 0.02 >= least:
                return int(i + 1 - run // 2) * self.STEP
        longest = self.lengths[min(self.count, len(self.lengths) - 1)]
        if steps * 0.02 > longest:        # no pause at all: the quietest moment of the last part
            tail = int(longest / 2 / 0.02)
            return int(steps - tail + np.argmin(loud[-tail:])) * self.STEP
        return None


class Models:
    """The two voice models. Only ever touched by the worker thread."""

    def __init__(self):
        step("starting the graphics card")
        import torch
        self.torch = torch
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        if self.device == "cpu":
            raise RuntimeError("the graphics card isn't available")
        self.known = {}         # voice -> what the converter needs to know about it
        self.prompts = {}       # copied voice -> what Qwen needs to know about it
        self.copying = False    # which of the two Qwen models is on the graphics card
        step("reading Qwen from the disk")
        with quiet():
            self.qwen = self.load_qwen()
            self.slim(self.qwen)
        self.converter = None
        if PIN:
            step("reading the voice converter")
            with quiet():
                self.converter = self.load_converter()
        torch.cuda.empty_cache()

    def load_qwen(self, copying=False):
        from faster_qwen3_tts import FasterQwen3TTS
        return FasterQwen3TTS.from_pretrained(str(COPIER if copying else MODELS / "qwen"), max_seq_len=1024)

    def set_for(self, voice):
        """Whether the model this voice needs is the one on the graphics card. No voice = one made from a description."""
        copy = bool(voice and voice["words"])
        return self.qwen is not None and self.copying == copy and (not copy or voice["id"] in self.prompts)

    def switch(self, voice):
        """Swaps the two Qwen models over."""
        copy = bool(voice and voice["words"])
        if copy and not COPIER.is_dir():
            raise RuntimeError(NO_COPIER)
        self.qwen = None
        self.prompts = {}
        if self.converter:      # copied voices don't need it, and the graphics card is tight
            self.converter.s3gen.to("cpu" if copy else self.device)
        gc.collect()
        self.torch.cuda.empty_cache()
        with quiet():
            qwen = self.load_qwen(copy)
            if copy:
                self.prompts[voice["id"]] = self.study(qwen, voice)
            self.slim(qwen)
        self.qwen, self.copying = qwen, copy
        gc.collect()
        self.torch.cuda.empty_cache()
        # The first line is always slow, so get it out of the way.
        warm = "Right, let me warm up my voice."
        for _ in self.copy(voice, "", warm) if copy else self.speak("A calm woman", "relaxed", warm, 7):
            pass

    def study(self, qwen, voice):
        with self.torch.inference_mode():
            return qwen.model.create_voice_clone_prompt(ref_audio=str(VOICES / voice["id"] / "sample.wav"), ref_text=voice["words"])

    def load_converter(self):
        from chatterbox.models.s3gen import S3Gen
        from chatterbox.vc import ChatterboxVC
        from safetensors.torch import load_file
        s3gen = S3Gen(meanflow=True)
        s3gen.load_state_dict(load_file(MODELS / "s3gen_meanflow.safetensors"), strict=True)
        return ChatterboxVC(s3gen.to(self.device).eval(), self.device)

    def slim(self, qwen):
        """Gives back graphics memory that only copying a voice, or looking up words, would need."""
        inner = qwen.model.model
        words = inner.talker.get_text_embeddings().to("cpu")
        words.register_forward_pre_hook(lambda _, args: tuple(a.to("cpu") for a in args))
        words.register_forward_hook(lambda _, __, out: out.to(self.device))
        tokenizer = inner.speech_tokenizer.model
        if getattr(tokenizer, "encoder", None) is not None:
            tokenizer.encoder = None
        if getattr(inner, "speaker_encoder", None) is not None:
            inner.speaker_encoder = None

    def speak(self, who, direction, text, seed, style=STYLE):
        """Yields sound as it is made."""
        instruct = f"{who.strip().rstrip('.')}. {style}{direction.strip().rstrip('.')}."
        self.torch.manual_seed(seed)
        return self.stream(self.qwen.generate_voice_design_streaming(text=text, language="English", instruct=instruct,
                                                                     max_new_tokens=self.longest(text), chunk_size=6))

    def copy(self, voice, direction, text):
        """The same for a copied voice, which already knows how it sounds and acts."""
        self.torch.manual_seed(voice["seed"])
        return self.stream(self.qwen.generate_voice_clone_streaming(
            text=text, language="English", voice_clone_prompt=self.prompts[voice["id"]], ref_text=voice["words"],
            instruct=direction.strip() or None, max_new_tokens=self.longest(text), chunk_size=6))

    @staticmethod
    def longest(text):
        return int(FRAMES * min(45, 5 + len(text.split()) * 0.9))       # it can ramble on, so give it an end

    @staticmethod
    def stream(made):
        try:
            while True:
                with quiet():
                    bit = next(made, None)
                if bit is None:
                    return
                yield bit[0]
        finally:
            made.close()

    def pin(self, sound, voice, before=None, sample=None):
        """
        The same words and acting in this voice. "before" is what was said just before it, so that the
        converter hears a whole line and not a fragment, which would flatten the acting.
        """
        if self.converter is None or len(sound) < RATE * 0.12 or abs(sound).max() < 0.004:
            return sound
        torch = self.torch
        import librosa
        import numpy as np
        if voice not in self.known:
            with quiet(), torch.inference_mode():
                self.converter.set_target_voice(str(sample or VOICES / voice / "sample.wav"))
            self.known[voice] = self.converter.ref_dict
        with quiet(), torch.inference_mode():
            s3gen = self.converter.s3gen
            whole = sound if before is None or not len(before) else np.concatenate([before, sound])
            low = librosa.resample(whole, orig_sr=RATE, target_sr=16000)
            tokens, _ = s3gen.tokenizer(torch.from_numpy(low).float().to(self.device)[None])
            made, _ = s3gen.inference(speech_tokens=tokens, ref_dict=self.known[voice])
            made = made.squeeze(0).detach().cpu().numpy()[len(whole) - len(sound):][:len(sound)]
            return self.converter.watermarker.apply_watermark(made, sample_rate=RATE)

    def tidy_up(self):
        self.torch.cuda.empty_cache()


def free_gb():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                             capture_output=True, stdin=subprocess.DEVNULL, text=True, timeout=10).stdout
        return round(float(out.split()[0]) / 1024, 1)
    except Exception:  # noqa: BLE001
        return None


class Job:
    def __init__(self, voice, text, direction):
        self.id = uuid.uuid4().hex[:12]
        self.voice, self.text, self.direction = voice, text, direction
        self.parts = []
        self.state = "making"       # then end or failed
        self.error = ""
        self.stopped = False
        self.asked = time.time()    # when someone last wanted a part
        self.changed = threading.Condition()

    def add(self, pcm):
        with self.changed:
            self.parts.append(pcm)
            self.changed.notify_all()

    def finish(self, state, error=""):
        with self.changed:
            self.state, self.error = state, error
            self.changed.notify_all()

    def part(self, n, wait=20):
        self.asked = time.time()
        with self.changed:
            self.changed.wait_for(lambda: len(self.parts) > n or self.state != "making", timeout=wait)
            self.asked = time.time()
            if len(self.parts) > n:
                return {"state": "part", "pcm": b64(self.parts[n])}
            if self.state == "making":
                return {"state": "wait"}
            return {"state": self.state, "error": self.error}


class Studio:
    def __init__(self, models=Models):
        self.make_models = models
        self.models = None
        self.state, self.message = "loading", "Acted voices are still loading."
        self.jobs = {}
        self.drafts = {}
        self.queue = queue.Queue()
        self.bad = 0
        self.busy = None            # when the line being made last got somewhere
        VOICES.mkdir(exist_ok=True)
        threading.Thread(target=self.work, daemon=True, name="studio").start()

    # ---- the worker ------------------------------------------------------

    def count(self):
        """Shows in the window that loading is still going."""
        while self.state == "loading":
            time.sleep(20)
            if self.state == "loading":
                print("  " + self.status()["message"], file=sys.__stdout__, flush=True)

    def work(self):
        threading.Thread(target=self.count, daemon=True).start()
        try:
            began = time.time()
            # If it ever freezes, this writes down where, so it can be fixed.
            log = open(HERE / "log.txt", "w", encoding="utf-8")
            faulthandler.dump_traceback_later(240, file=log)
            self.models = self.make_models()
            step("warming up")
            for sound in self.models.speak("A calm woman", "relaxed", "Right, let me warm up my voice.", 7):
                pass
            for voice in self.voices():
                self.models.pin(sound, voice["id"])
                break
            faulthandler.cancel_dump_traceback_later()
            left = free_gb()
            self.state, self.message = "ready", ""
            print(f"\n  *** Acted voices are ready *** ({time.time() - began:.0f}s"
                  + (f", {left} GB of graphics memory left)" if left is not None else ")"), flush=True)
            if left is not None and left < 0.5:
                print("  That's tight, and may make them slow. \"Make room on the graphics card.bat\" can help.", flush=True)
        except Exception as e:  # noqa: BLE001
            self.fail(e)
            return
        try:
            self.add_ready_made()
        except (OSError, ValueError, KeyError) as e:
            print(f"  The ready-made voices couldn't be added: {e}", flush=True)
        while True:
            try:
                task = self.queue.get(timeout=IDLE)
            except queue.Empty:
                if self.models.set_for(None):
                    continue
                task = self.get_set         # nobody has used the copied voice for a while
            self.busy = time.time()
            try:
                task()
                self.bad = 0
            except Exception as e:  # noqa: BLE001
                self.bad += 1
                print(f"  An acted line didn't work: {self.plain(e)}", flush=True)
                self.models.tidy_up()
            finally:
                self.busy = None
            if self.bad >= 3:
                self.fail(RuntimeError("three lines in a row went wrong, so Kokoro is taking over until you restart"))
                return

    def status(self):
        took = time.time() - STEP["since"]
        if self.state != "loading":
            return {"state": self.state, "message": self.message, "clips": getattr(self.models, "converter", True) is not None}
        if took > 300:
            return {"state": "loading", "message": f"Acted voices got stuck while {STEP['now']}. Restart Voice Bridge. If it happens "
                                                   "again, log.txt in the acted folder shows where."}
        return {"state": "loading", "message": f"Acted voices are still loading: {STEP['now']}, {took:.0f} seconds so far."}

    def fail(self, e):
        self.state, self.message = "failed", f"Acted voices aren't working: {self.plain(e)}"
        print("  " + self.message + "\n  Kokoro will speak instead.", flush=True)
        for job in list(self.jobs.values()):
            if job.state == "making":
                job.finish("failed", self.message)

    @staticmethod
    def plain(e):
        if "out of memory" in str(e).lower():
            return "the graphics card is full (try \"Make room on the graphics card.bat\")"
        return str(e) or type(e).__name__

    def get_set(self, voice=None):
        if self.models.set_for(voice):
            return
        began = time.time()
        print(f"  {time.strftime('%H:%M:%S')} Swapping models for {voice['name'] if voice else 'the described voices'}...", flush=True)
        self.models.switch(voice)
        left = free_gb()
        self.busy = time.time()
        print(f"  Swapped in {time.time() - began:.1f}s" + (f", {left} GB of graphics memory left" if left is not None else ""), flush=True)

    def prepare(self, vid):
        """Waits until this voice could speak straight away."""
        self.need_ready()
        voice = self.voice(vid)
        began, done, result = time.time(), threading.Event(), {}

        def make():
            try:
                self.get_set(voice)
            except Exception as e:
                result["error"] = self.plain(e)
                raise
            finally:
                done.set()

        self.queue.put(make)
        if not done.wait(60) or result:
            raise RuntimeError(result.get("error", "The laptop is busy. Try again in a moment."))
        return {"seconds": round(time.time() - began, 1)}

    def run(self, job):
        """Speaks one line, a phrase at a time."""
        import numpy as np
        if job.stopped or time.time() - job.asked > 60:
            return job.finish("failed", "stopped")
        try:
            voice = self.voice(job.voice)
            self.get_set(voice)
            began, first, length = time.time(), None, 0.0
            # A copied voice doesn't go through the converter, so it can be cut anywhere and start sooner.
            phrases = Phrases((0.7, 1.0, 1.5), (1.2, 1.6, 2.5)) if voice["words"] else Phrases()
            before = None

            def give(sound):
                nonlocal first, length, before
                if not len(sound):
                    return
                if not voice["words"]:      # a copied voice is already the same every time
                    sound = self.models.pin(sound, voice["id"], before)
                job.add(to_pcm(creature(sound, voice["monster"])))
                before = (sound if before is None else np.concatenate([before, sound]))[-4 * RATE:]
                self.busy = time.time()
                first = first or time.time() - began
                length += len(sound) / RATE

            if voice["words"]:
                made = self.models.copy(voice, job.direction if voice["directed"] else "", job.text)
            else:
                made = self.models.speak(voice["who"], job.direction or UNDIRECTED, job.text, voice["seed"],
                                         MONSTER_STYLE if voice["monster"] else STYLE)
            for sound in made:
                if job.stopped or time.time() - job.asked > 30:
                    return job.finish("failed", "stopped")
                for phrase in phrases.add(sound):
                    give(phrase)
            give(phrases.rest())
            if not job.parts:
                raise RuntimeError("it came back silent")
            job.finish("end")
            print(f"  {time.strftime('%H:%M:%S')} {voice['name']} [{job.direction or 'no direction'}] first sound {first:.2f}s, "
                  f"{length:.1f}s of speech in {time.time() - began:.2f}s", flush=True)
        except Exception as e:
            job.finish("failed", self.plain(e))
            raise

    # ---- lines -------------------------------------------------------------

    def start(self, voice, text, direction):
        self.need_ready()
        if self.voice(voice)["words"] and not COPIER.is_dir():
            raise RuntimeError(NO_COPIER)
        for old in [j for j in self.jobs.values() if time.time() - j.asked > 180]:
            self.jobs.pop(old.id, None)
        job = Job(voice, text, direction)
        self.jobs[job.id] = job
        self.queue.put(lambda: self.run(job))
        return {"job": job.id}

    def part(self, job, n):
        j = self.jobs.get(job)
        return j.part(n) if j else {"state": "failed", "error": "That line is gone."}

    def stop(self, jobs):
        for j in jobs:
            if j in self.jobs:
                self.jobs[j].stopped = True
        return {}

    def need_ready(self):
        if self.state != "ready":
            raise RuntimeError(self.status()["message"])
        busy = self.busy
        if busy and time.time() - busy > 20:
            print(f"  Acted voices have been stuck on one line for {time.time() - busy:.0f}s, so Kokoro is speaking.", flush=True)
            raise RuntimeError("Acted voices have got stuck. The graphics card may be full. Try restarting Voice Bridge.")

    # ---- voices --------------------------------------------------------------

    def voices(self):
        found = []
        for f in VOICES.glob("*/voice.json"):
            with contextlib.suppress(OSError, ValueError, KeyError):
                v = json.loads(f.read_text(encoding="utf-8"))
                found.append({"id": f.parent.name, "name": v["name"], "who": v["who"], "seed": int(v.get("seed", 7)),
                              "monster": level(v.get("monster")), "words": str(v.get("words") or ""),
                              "directed": v.get("directed") is True})
        return sorted(found, key=lambda v: v["name"].lower())

    def voice(self, vid):
        for v in self.voices():
            if v["id"] == vid:
                return v
        raise KeyError("That acted voice isn't on the laptop any more.")

    def audition(self, who, clip="", monster=0):
        """
        Makes up a voice. Asking again with the same description gives someone else who fits it.
        With a clip (base64, 16-bit mono at 24 kHz) the result is given the voice in the clip.
        """
        self.need_ready()
        who = re.sub(r"\s+", " ", who).strip()[:600]
        if len(who) < 8:
            raise ValueError("Describe the voice first.")
        clip = base64.b64decode(clip or "")
        clip = clip[:len(clip) // 2 * 2]
        if clip and not 3 * RATE * 2 <= len(clip) <= 30 * RATE * 2:
            raise ValueError("The clip needs between 3 and 30 seconds of talking.")
        if clip and getattr(self.models, "converter", True) is None:
            raise ValueError("Copying a clip needs ACTED_PIN=1 in settings.bat.")
        monster = level(monster)
        done, result = threading.Event(), {}
        draft = uuid.uuid4().hex[:8]
        seed = random.randrange(1, 2 ** 31)

        def make():
            try:
                import numpy as np
                sound, lively = self.perform(who, seed, monster)
                sample = HERE / "files" / "draft.wav"
                write_wav(sample, clip or to_pcm(sound))
                lively = self.models.pin(lively, draft, sample=sample)
                result["sample"] = clip or to_pcm(sound)
                if clip:
                    sound = self.models.pin(sound, draft, sample=sample)
                self.models.known.pop(draft, None)
                result["clean"] = np.concatenate([lively, np.zeros(RATE // 2, dtype=np.float32), sound])
            except Exception as e:
                result["error"] = self.plain(e)
                raise
            finally:
                done.set()

        self.queue.put(make)
        if not done.wait(90) or "clean" not in result:
            raise RuntimeError(result.get("error", "The laptop is busy. Try again in a moment."))
        while len(self.drafts) > 12:
            self.drafts.pop(next(iter(self.drafts)))
        self.drafts[draft] = {"who": who, "seed": seed, "sample": result["sample"], "clean": result["clean"], "monster": monster}
        return {"draft": draft, "pcm": b64(to_pcm(creature(result["clean"], monster)))}

    def perform(self, who, seed, monster):
        """A calm line to hold the voice to, and a lively one to show it off."""
        import numpy as np
        self.get_set()
        lines = ((MONSTER_SAMPLE_FEELING, MONSTER_SAMPLE), (MONSTER_SHOW_OFF_FEELING, MONSTER_SHOW_OFF)) if monster else (
            (SAMPLE_FEELING, SAMPLE), (SHOW_OFF_FEELING, SHOW_OFF))
        style = MONSTER_STYLE if monster else STYLE
        return [np.concatenate(list(self.models.speak(who, feeling, text, seed, style))) for feeling, text in lines]

    def monster(self, much, draft="", vid=""):
        """How much of a monster a voice is, from 0 to 3. A voice being made can be heard again straight away."""
        much = level(much)
        if draft:
            if draft not in self.drafts:
                raise KeyError("That voice is gone. Make another one.")
            d = self.drafts[draft]
            d["monster"] = much
            return {"pcm": b64(to_pcm(creature(d["clean"], much)))}
        self.voice(vid)
        file = VOICES / vid / "voice.json"
        about = json.loads(file.read_text(encoding="utf-8"))
        file.write_text(json.dumps({**about, "monster": much}, indent=2), encoding="utf-8")
        return {}

    def add_ready_made(self):
        """The voices that come with Voice Bridge, made here once. One you delete stays away."""
        done = HERE / "files" / "ready-made.txt"
        had = done.read_text(encoding="utf-8").split() if done.is_file() else []
        for v in json.loads((HERE / "ready-made.json").read_text(encoding="utf-8")):
            if v["id"] not in had:
                self.queue.put(lambda v=v: self.make_ready(v, done))

    def make_ready(self, v, done):
        print(f"  Making the voice \"{v['name']}\" (only this once)...", flush=True)
        sound, _ = self.perform(v["who"], v["seed"], v["monster"])
        add_voice(v["id"], v["name"], v["who"], v["seed"], to_pcm(sound), v["monster"])
        with open(done, "a", encoding="utf-8") as f:
            f.write(v["id"] + "\n")

    def keep(self, draft, name):
        if draft not in self.drafts:
            raise KeyError("That voice is gone. Make another one.")
        d = self.drafts[draft]
        name = re.sub(r"\s+", " ", str(name)).strip()[:60] or "New voice"
        vid = (re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:30] or "voice") + "-" + draft[:4]
        add_voice(vid, name, d["who"], d["seed"], d["sample"], d["monster"])
        return {"voice_id": vid}

    def forget(self, vid):
        self.voice(vid)         # only ever a folder that really is one of the voices
        shutil.rmtree(VOICES / vid)
        if self.models:
            self.models.known.pop(vid, None)
        return {}


def level(much):
    """0 = a person, up to 3 = a huge monster."""
    try:
        return max(0, min(3, int(much or 0)))
    except (TypeError, ValueError):
        return 0


def creature(sound, much):
    if not much:
        return sound
    import creature as effect
    return effect.creature(sound, much, RATE)


def add_voice(vid, name, who, seed, pcm, monster=0, **more):
    folder = VOICES / vid
    folder.mkdir(parents=True, exist_ok=True)
    write_wav(folder / "sample.wav", pcm)
    (folder / "voice.json").write_text(json.dumps({"name": name, "who": who, "seed": seed, "monster": monster, **more}, indent=2), encoding="utf-8")


def serve(studio, port=PORT):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def answer(self, make):
            try:
                code, data = 200, make()
            except Exception as e:  # noqa: BLE001
                code, data = 503, {"error": str(e.args[0]) if e.args else type(e).__name__}
            body = json.dumps(data).encode()
            with contextlib.suppress(OSError):
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        def do_GET(self):
            at = urlparse(self.path)
            q = {k: v[0] for k, v in parse_qs(at.query).items()}
            self.answer({
                "/status": studio.status,
                "/voices": lambda: {"voices": studio.voices()},
                "/part": lambda: studio.part(q.get("job", ""), int(q.get("n", 0))),
            }.get(at.path, lambda: {"error": "nothing here"}))

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))

            def make():
                d = json.loads(raw or b"{}")
                return {
                    "/start": lambda: studio.start(d["voice"], str(d["text"])[:1500], str(d.get("direction") or "")[:300]),
                    "/stop": lambda: studio.stop(d.get("jobs") or []),
                    "/try": lambda: studio.audition(str(d.get("who") or ""), str(d.get("clip") or ""), d.get("monster")),
                    "/monster": lambda: studio.monster(d.get("monster"), str(d.get("draft") or ""), str(d.get("voice") or "")),
                    "/keep": lambda: studio.keep(d["draft"], d.get("name") or ""),
                    "/forget": lambda: studio.forget(d["voice"]),
                    "/prepare": lambda: studio.prepare(d["voice"]),
                }[self.path]()
            self.answer(make)

        def log_message(self, *a):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    return server


# ---- setting up ------------------------------------------------------------------

def fetch(trial):
    """Gets the models, from the voice trial's folder if they are there."""
    from huggingface_hub import hf_hub_download, snapshot_download
    MODELS.mkdir(parents=True, exist_ok=True)
    needed = ["config.json", "model.safetensors", "speech_tokenizer/model.safetensors", "speech_tokenizer/config.json"]
    qwen = MODELS / "qwen"
    have = lambda d: all((d / n).is_file() for n in needed)  # noqa: E731
    if not have(qwen):
        repo = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
        old = trial / "files" / "hf" / "hub" / ("models--" + repo.replace("/", "--")) / "snapshots"
        old = next((d for d in old.glob("*") if have(d)), None) if old.is_dir() else None
        if old:
            print("  Copying Qwen from the voice trial...")
            shutil.copytree(old, qwen, dirs_exist_ok=True)
        else:
            print("  Downloading Qwen (about 5 GB)...")
            snapshot_download(repo, local_dir=qwen)
    name = "s3gen_meanflow.safetensors"
    if not (MODELS / name).is_file():
        old = trial / "files" / "chatterbox-turbo" / name
        if old.is_file():
            print("  Copying the voice converter from the voice trial...")
            shutil.copyfile(old, MODELS / (name + ".part"))
            (MODELS / (name + ".part")).replace(MODELS / name)
        else:
            print("  Downloading the voice converter (about 1 GB)...")
            hf_hub_download("ResembleAI/chatterbox-turbo", name, local_dir=MODELS)
    # The woman from the trial, so there's someone to start with.
    sample = trial / "results3" / "anchor.wav"
    if sample.is_file() and not (VOICES / "trial").exists():
        with wave.open(str(sample), "rb") as w:
            pcm = w.readframes(w.getnframes())
        add_voice("trial", "Trial voice", "A British woman in her late twenties with a warm, slightly husky voice and a soft "
                  "southern English accent", 7, pcm)
        print("  Added the woman from the trial as \"Trial voice\".")
    print("  Done.")


def copy_performance(name, folder, who):
    """
    Adds a voice that performs like the clips in a folder. clips.json there says what is said in each one, word
    for word: {"first.mp3": "Wake up! It's time to go!"}. They are used in that order.
    """
    import librosa
    import numpy as np
    from huggingface_hub import snapshot_download
    words = json.loads((folder / "clips.json").read_text(encoding="utf-8"))
    if not all(w.strip() for w in words.values()):
        raise SystemExit("  clips.json has to say what is said in every clip.")
    parts = []
    for file in words:
        x, _ = librosa.load(folder / file, sr=RATE, mono=True)
        x, _ = librosa.effects.trim(x, top_db=32)
        parts += [x * 0.9 / abs(x).max(), np.zeros(int(RATE * 0.35), dtype=np.float32)]
    parts[-1] = np.zeros(RATE // 2, dtype=np.float32)       # ends quietly, or its last sound leaks into every line
    sound = np.concatenate(parts)
    if not 3 <= len(sound) / RATE <= 30:
        raise SystemExit("  The clips need to add up to between 3 and 30 seconds.")
    if not (COPIER / "speech_tokenizer" / "model.safetensors").is_file():
        print("  Downloading the copying model (about 5 GB)...")
        snapshot_download("Qwen/Qwen3-TTS-12Hz-1.7B-Base", local_dir=COPIER)
    vid = (re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:30] or "voice") + "-copy"
    add_voice(vid, name, who, 7, to_pcm(sound), words=" ".join(w.strip() for w in words.values()))
    print(f"  Added \"{name}\", from {len(sound) / RATE:.0f} seconds of clips.")


def stop_with(pid):
    """
    Waits for Voice Bridge to close, however that happens, then stops too. (Waiting on a pipe from it
    instead can freeze other parts of this program on Windows.)
    """
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32")
        k.OpenProcess.argtypes, k.OpenProcess.restype = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE
        k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        bridge = k.OpenProcess(0x00100000, False, pid)      # only allowed to wait for it
        if not bridge:
            return
        k.WaitForSingleObject(bridge, 0xFFFFFFFF)
    else:
        while os.getppid() == pid:
            time.sleep(1)
    os._exit(0)


def main():
    logging.disable(logging.WARNING)
    if "--fetch" in sys.argv:
        fetch(Path(sys.argv[sys.argv.index("--fetch") + 1]))
        return
    if "--copy" in sys.argv:
        name, folder, who = sys.argv[sys.argv.index("--copy") + 1:][:3]
        copy_performance(name, Path(folder), who)
        return
    if "--with-bridge" in sys.argv:
        pid = int(sys.argv[sys.argv.index("--with-bridge") + 1])
        threading.Thread(target=stop_with, args=(pid,), daemon=True).start()
    serve(Studio()).serve_forever()


if __name__ == "__main__":
    main()
