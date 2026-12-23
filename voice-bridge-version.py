"""
Marks the voice-bridge folder as a new version, which is what makes Voice Bridge update itself once this is on main.

  python voice-bridge-version.py "What changed, in a sentence."
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

FOLDER = Path(__file__).resolve().parent / "voice-bridge"
FILE = FOLDER / "version.json"

if len(sys.argv) != 2:
    sys.exit(__doc__)
old = json.loads(FILE.read_text(encoding="utf-8")) if FILE.exists() else {"version": 3}
# Only what git would publish, so that nothing private can be listed.
names = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "."], cwd=FOLDER,
                       capture_output=True, text=True, check=True).stdout.split("\0")
files = {n: hashlib.sha256((FOLDER / n).read_bytes()).hexdigest() for n in sorted(filter(None, names)) if n != FILE.name}
new = {"version": old["version"] + 1, "notes": sys.argv[1], "files": files}
FILE.write_text(json.dumps(new, indent=2) + "\n", encoding="utf-8")
print(f"Voice Bridge {new['version']}: {len(files)} files")
