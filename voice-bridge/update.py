"""
Gets a newer Voice Bridge from GitHub, if there is one. Start Voice Bridge.bat runs this before anything else.

version.json lists the files and their fingerprints. A new version is only put in place once every file has arrived
complete, and the files it replaces are kept in "previous". Your settings, voices and downloads are never touched.
Without internet, or if anything goes wrong, Voice Bridge simply starts as it is.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
FROM = os.environ.get("UPDATE_FROM", "https://raw.githubusercontent.com/Sarcoma1942/TavernPhone/main/voice-bridge/")
MINE = {"settings.bat", "make_room.json", "Start Voice Bridge.bat"}      # never replaced
MY_FOLDERS = {"venv", "previous", "incoming", "acted/files", "acted/voices"}


class NotYet(Exception):
    """Nothing is broken, but this isn't the moment to update."""


def fetch(name, wait=8):
    with urllib.request.urlopen(FROM + urllib.parse.quote(name), timeout=wait) as r:
        return r.read()


def allowed(name):
    p = PurePosixPath(name)
    if p.is_absolute() or ".." in p.parts or "\\" in name or ":" in name or name in MINE:
        return False
    return not any(name == f or name.startswith(f + "/") for f in MY_FOLDERS)


def newer():
    """The newer version's details, or None."""
    here = json.loads((HERE / "version.json").read_text(encoding="utf-8"))
    there = json.loads(fetch("version.json", 5))
    return there if int(there["version"]) > int(here["version"]) else None


def install(new):
    incoming, previous = HERE / "incoming", HERE / "previous"
    shutil.rmtree(incoming, ignore_errors=True)
    changed = []
    for name, fingerprint in new["files"].items():
        if not allowed(name):
            continue
        old = HERE / name
        if old.is_file() and hashlib.sha256(old.read_bytes()).hexdigest() == fingerprint:
            continue
        data = fetch(name, 30)
        if hashlib.sha256(data).hexdigest() != fingerprint:
            raise NotYet("GitHub is still handing out the new files. It will try again next time")
        if name.endswith(".py"):
            compile(data, name, "exec")
        (incoming / name).parent.mkdir(parents=True, exist_ok=True)
        (incoming / name).write_bytes(data)
        changed.append(name)

    shutil.rmtree(previous, ignore_errors=True)
    done = []
    try:
        for name in changed + ["version.json"]:
            if (HERE / name).is_file():
                (previous / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(HERE / name, previous / name)
            done.append(name)
            if name == "version.json":
                # Last, so that a half-finished update is noticed and done again.
                if "requirements.txt" in changed:
                    print("  Getting the libraries it needs...", flush=True)
                    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "-r", str(HERE / "requirements.txt")], check=True)
                (HERE / name).write_text(json.dumps(new, indent=2), encoding="utf-8")
            else:
                (HERE / name).parent.mkdir(parents=True, exist_ok=True)
                os.replace(incoming / name, HERE / name)
    except Exception:
        for name in done:
            if (previous / name).is_file():
                shutil.copy2(previous / name, HERE / name)
        raise
    finally:
        shutil.rmtree(incoming, ignore_errors=True)
    return changed


def main():
    try:
        new = newer()
        if not new:
            return
        print(f"\n  Updating Voice Bridge to version {new['version']}...", flush=True)
        changed = install(new)
        print(f"  Updated. {new.get('notes', '')}\n")
        if "acted/requirements.txt" in changed and (HERE / "acted" / "files" / "ready.txt").is_file():
            print("  Acted voices need new libraries: close this window and run \"Set up acted voices.bat\" once.\n")
    except NotYet as e:
        print(f"  {e}.")
    except Exception as e:  # noqa: BLE001
        print(f"  Couldn't update ({e}). Starting the version you have.")


if __name__ == "__main__":
    main()
