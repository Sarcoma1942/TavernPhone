"""
Moves things off the laptop's graphics card to make room for acted voices, and back again.
Nothing is changed until you pick a number.
"""

import json
import re
import shutil
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
NOTES = HERE / "make_room.json"         # what was there before, so it can be put back
OLLAMA = "http://127.0.0.1:11434"
CPU_NAME = "kokoro-cpu"
SMALL = "qwen3-embedding:0.6b"          # a memory search model that is quick enough on the processor


def run(*args, timeout=900, show=False):
    r = subprocess.run(args, text=True, timeout=timeout, encoding="utf-8", errors="replace",
                       **({} if show else {"capture_output": True}))
    if r.returncode:
        raise RuntimeError(((r.stderr or r.stdout or "") if not show else "see above").strip()[-400:] or f"{args[0]} stopped")
    return "" if show else r.stdout


def notes(**change):
    try:
        n = json.loads(NOTES.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        n = {}
    if change:
        n.update(change)
        NOTES.write_text(json.dumps(n, indent=2), encoding="utf-8")
    return n


def free():
    try:
        total, left = run("nvidia-smi", "--query-gpu=memory.total,memory.free", "--format=csv,noheader,nounits").split("\n")[0].split(",")
        return f"{float(left) / 1024:.1f} GB free of {float(total) / 1024:.1f} GB"
    except Exception:  # noqa: BLE001
        return "couldn't ask"


# ---- SillyTavern's memory search (Ollama) ------------------------------------------

def embedding_models():
    with urllib.request.urlopen(f"{OLLAMA}/api/tags", timeout=10) as r:
        return [m["name"] for m in json.load(r)["models"] if "embed" in m["name"].lower()]


def on_processor(model):
    body = json.dumps({"model": model}).encode()
    req = urllib.request.Request(f"{OLLAMA}/api/show", body, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return bool(re.search(r"^num_gpu\s+0\s*$", json.load(r).get("parameters") or "", re.M))


def set_search(model, processor):
    """Same model under the same name, so SillyTavern finds its saved memories where it left them."""
    recipe = f"FROM {model}\n" + ("PARAMETER num_gpu 0\n" if processor else "PARAMETER num_gpu 999\n")
    with tempfile.TemporaryDirectory() as d:
        f = Path(d) / "Modelfile"
        f.write_text(recipe, encoding="utf-8")
        run("ollama", "create", model, "-f", str(f))
    subprocess.run(["ollama", "stop", model], capture_output=True, timeout=60)
    if on_processor(model) != processor:
        raise RuntimeError(f"Ollama didn't take the new setting for {model}")


def time_search(model):
    """Seconds for a lookup like SillyTavern's, which searches with the last two messages."""
    text = ("I went past the old house today, and there was somebody else's car in the drive. I don't know why it bothered me "
            "so much. We used to sit on that wall every summer, do you remember, and your brother would bring the radio out. ")
    waits = []
    for n in range(3):                  # the first one includes loading the model
        body = json.dumps({"model": model, "input": [f"{n}. " + text * 4]}).encode()
        req = urllib.request.Request(f"{OLLAMA}/api/embed", body, {"Content-Type": "application/json"})
        began = time.time()
        with urllib.request.urlopen(req, timeout=300) as r:
            r.read()
        waits.append(time.time() - began)
    return min(waits[1:])


def report_speed(model):
    print(f"  Timing {model}...")
    took = time_search(model)
    print(f"  A lookup takes about {took:.1f}s, which is added to every reply.")
    if took > 1.5 and model != SMALL:
        print("  That's slow enough to hold up a call. Number 3 gets a much quicker one.")


def small_search():
    print(f"  Getting {SMALL} (about 640 MB)...")
    run("ollama", "pull", SMALL, show=True, timeout=3600)
    if not on_processor(SMALL):
        set_search(SMALL, True)
    report_speed(SMALL)
    print(f"""
  Now tell SillyTavern to use it:
    1. In SillyTavern open Extensions, then Vector Storage.
    2. Change the Ollama model to  {SMALL}
    3. Open a chat you care about and press Vectorize All. Each chat needs that once.
  The old index stays where it is, so you can switch back by putting the old name in again.""")


# ---- Kokoro (Docker) ---------------------------------------------------------------

def kokoro_container():
    """The running container that answers on port 8880."""
    for cid in run("docker", "ps", "-q").split():
        c = json.loads(run("docker", "inspect", cid))[0]
        for inside, outside in (c["NetworkSettings"].get("Ports") or {}).items():
            if any(o.get("HostPort") == "8880" for o in outside or []):
                return {"name": c["Name"].lstrip("/"), "image": c["Config"]["Image"], "inside": inside.split("/")[0]}
    return None


def answers(seconds=180):
    end = time.time() + seconds
    while time.time() < end:
        try:
            urllib.request.urlopen("http://127.0.0.1:8880/v1/audio/voices", timeout=5).read()
            return True
        except Exception:  # noqa: BLE001
            time.sleep(3)
    return False


def kokoro_to_processor():
    now = kokoro_container()
    if not now:
        print("  Can't find Kokoro in Docker on port 8880. Is it running?")
        return
    if "kokoro-fastapi-gpu" not in now["image"]:
        print(f"  Kokoro is running from {now['image']}, which isn't the graphics card version I know. Leaving it alone.")
        return
    image = now["image"].replace("kokoro-fastapi-gpu", "kokoro-fastapi-cpu").split("@")[0]
    print(f"  Downloading {image} (the current one keeps running)...")
    run("docker", "pull", image, show=True, timeout=3600)
    if CPU_NAME in run("docker", "ps", "-a", "--format", "{{.Names}}").split():
        run("docker", "rm", "-f", CPU_NAME)
    policy = json.loads(run("docker", "inspect", now["name"]))[0]["HostConfig"]["RestartPolicy"]["Name"] or "no"
    notes(kokoro=now["name"], kokoro_policy=policy)
    print("  Swapping them over...")
    # Otherwise both would start with Docker and fight over the port.
    run("docker", "update", "--restart", "no", now["name"])
    run("docker", "stop", now["name"])
    try:
        run("docker", "run", "-d", "--name", CPU_NAME, "--restart", "unless-stopped", "-p", f"8880:{now['inside']}", image)
        if not answers():
            raise RuntimeError("it didn't start answering")
    except Exception as e:  # noqa: BLE001
        print(f"  That didn't work ({e}). Putting the old one back.")
        kokoro_back()
        return
    print("  Done. Kokoro now runs on the processor, at the same address, with the same voices.")


def kokoro_back():
    old = notes().get("kokoro")
    if not old:
        print("  Kokoro hasn't been moved, so there's nothing to put back.")
        return
    if CPU_NAME in run("docker", "ps", "-a", "--format", "{{.Names}}").split():
        run("docker", "rm", "-f", CPU_NAME)
    run("docker", "update", "--restart", notes().get("kokoro_policy") or "no", old)
    run("docker", "start", old)
    print("  Kokoro is back on the graphics card." if answers() else "  Started the old Kokoro, but it isn't answering yet.")


# ---- the menu ------------------------------------------------------------------------

def move_search(processor):
    if not shutil.which("ollama"):
        print("  Can't find Ollama on this PC.")
        return
    models = embedding_models()
    if not models:
        print("  Ollama has no memory search model.")
    for m in models:
        if m == SMALL and not processor:
            continue
        if on_processor(m) == processor:
            print(f"  {m} is already there.")
            continue
        set_search(m, processor)
        print(f"  {m} now runs on the {'processor' if processor else 'graphics card'}. It takes effect the next time it's used.")
        if processor:
            report_speed(m)


def main():
    choices = {
        "1": lambda: move_search(True), "2": kokoro_to_processor,
        "3": small_search, "4": lambda: move_search(False), "5": kokoro_back,
    }
    while True:
        print(f"""
  Graphics memory: {free()}

  Make room:
    1  Run SillyTavern's memory search on the processor (frees about 5 GB)
    2  Run Kokoro on the processor too (anything else that uses it may answer a little slower)
    3  Get a smaller, much quicker memory search for the processor
  Put back:
    4  Memory search on the graphics card
    5  Kokoro on the graphics card
""")
        pick = input("  Type a number and press Enter (or just Enter to finish): ").strip()
        if not pick:
            return
        if pick in choices:
            print()
            try:
                choices[pick]()
            except Exception as e:  # noqa: BLE001
                print(f"  That didn't work: {e}")


if __name__ == "__main__":
    main()
