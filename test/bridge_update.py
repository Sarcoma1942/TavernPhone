"""Voice Bridge updating itself from a pretend GitHub: a good update, a broken one, and a stale one."""
import functools
import http.server
import json
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

SRC = Path(__file__).resolve().parent.parent / "voice-bridge"
top = Path(tempfile.mkdtemp())
web, home = top / "web", top / "home"
shutil.copytree(SRC, web, ignore=shutil.ignore_patterns("venv", "files", "voices", "settings.bat", "__pycache__"))
shutil.copytree(web, home)
(home / "settings.bat").write_text("mine")
(home / "acted" / "voices" / "ann").mkdir(parents=True)
(home / "acted" / "voices" / "ann" / "voice.json").write_text("ann")
fails = 0


def ok(name, good, extra=""):
    global fails
    fails += not good
    print("PASS" if good else "FAIL", name, "" if good else extra)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(web)))
threading.Thread(target=server.serve_forever, daemon=True).start()


def publish(version, change, lie=False, extra=None):
    for name, text in change.items():
        (web / name).parent.mkdir(parents=True, exist_ok=True)
        (web / name).write_text(text)
    v = json.loads((web / "version.json").read_text())
    v["version"] = version
    for name in change:
        v["files"][name] = "0" * 64 if lie else hashlib.sha256((web / name).read_bytes()).hexdigest()
    v["files"].update(extra or {})
    (web / "version.json").write_text(json.dumps(v))


def update(address=None):
    env = {**os.environ, "UPDATE_FROM": address or f"http://127.0.0.1:{server.server_port}/"}
    r = subprocess.run([sys.executable, str(home / "update.py")], capture_output=True, text=True, env=env, timeout=60)
    return r.returncode, r.stdout + r.stderr


read = lambda n: (home / n).read_text()  # noqa: E731
version = lambda: json.loads(read("version.json"))["version"]  # noqa: E731
start = version()
code, said = update()
ok("nothing new, says nothing", code == 0 and not said.strip(), said)
evil = {"../out.txt": "1" * 64, "settings.bat": "1" * 64, "acted/voices/ann/voice.json": "1" * 64, "Start Voice Bridge.bat": "1" * 64}
publish(start + 1, {"make_room.py": "print('new')\n", "acted/extra.py": "x = 1\n"}, extra=evil)
code, said = update()
ok("updates", version() == start + 1 and "new" in read("make_room.py") and read("acted/extra.py") == "x = 1\n", said)
ok("keeps my settings and voices", read("settings.bat") == "mine" and read("acted/voices/ann/voice.json") == "ann" and not (top / "out.txt").exists())
ok("keeps the old files", (home / "previous" / "make_room.py").read_bytes() == (SRC / "make_room.py").read_bytes())
publish(start + 2, {"make_room.py": "print('newer')\n"}, lie=True)
code, said = update()
ok("waits when a file doesn't match", code == 0 and version() == start + 1 and "newer" not in read("make_room.py") and "next time" in said, said)
publish(start + 2, {"make_room.py": "def broken(:\n"})
code, said = update()
ok("refuses broken code", code == 0 and version() == start + 1 and "broken" not in read("make_room.py"), said)
publish(start + 2, {"make_room.py": "print('newer')\n", "requirements.txt": "no-such-library-at-all==99\n"})
code, said = update()
ok("goes back if the libraries fail", code == 0 and version() == start + 1 and "newer" not in read("make_room.py"), said)
code, said = update("http://127.0.0.1:9/")
ok("carries on without internet", code == 0 and "Starting the version you have" in said, said)
shutil.rmtree(top)
print("FAILED" if fails else "ALL PASSED")
sys.exit(bool(fails))
