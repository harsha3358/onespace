"""Builds "OneSpace Setup" (3 folders: Windows, iPhone, Android) and its zip, next to the onespace folder.
Run: python installer/build.py   - never includes your data, test files or personal details."""
import os, re, shutil, sys
HERE = os.path.dirname(os.path.abspath(__file__)); APP = os.path.dirname(HERE)
OUT = os.path.join(os.path.dirname(APP), "OneSpace Setup")
WIN, IOS, AND = (os.path.join(OUT, n) for n in ("1 - Windows (install on laptop)", "2 - iPhone", "3 - Android"))
KEEP = ["onespace_server", "onespace_client", "autostart.py", "OneSpace.pyw", "serve.py", "requirements.txt", "onespace.ico", "README.md", "docs"]
def crlf(src, dst):
    t = open(src, encoding="utf-8").read().replace("\r\n", "\n").replace("\n", "\r\n")
    open(dst, "w", encoding="utf-8", newline="").write(t)
if os.path.exists(OUT):  # empty it (the folder itself may be open in Explorer)
    for n in os.listdir(OUT):
        q = os.path.join(OUT, n)  # folders that are open stay; their files are removed or overwritten
        shutil.rmtree(q, ignore_errors=True) if os.path.isdir(q) else os.remove(q)
dst = os.path.join(WIN, "OneSpace")
ign = shutil.ignore_patterns("__pycache__", "*.pyc", "data", "*.log", "*.pem", "*.crt", "*.mobileconfig")
for k in KEEP:
    s = os.path.join(APP, k)
    if os.path.isdir(s): shutil.copytree(s, os.path.join(dst, k), ignore=ign, dirs_exist_ok=True)
    elif os.path.exists(s): shutil.copy2(s, dst if os.path.isdir(dst) else (os.makedirs(dst) or dst))
os.makedirs(os.path.join(dst, "installer"))
crlf(os.path.join(HERE, "install.ps1"), os.path.join(dst, "installer", "install.ps1"))
for f in os.listdir(os.path.join(HERE, "app")): crlf(os.path.join(HERE, "app", f), os.path.join(dst, f))
crlf(os.path.join(HERE, "Install OneSpace.cmd"), os.path.join(WIN, "Install OneSpace.cmd"))
for d, f in ((WIN, "windows.txt"), (IOS, "iphone.txt"), (AND, "android.txt")):
    os.makedirs(d, exist_ok=True); crlf(os.path.join(HERE, "phone", f), os.path.join(d, "READ ME.txt"))
# privacy check: nothing personal may ship
bad = re.compile(r"192\.168\.\d+\.\d+|harsh|@gmail\.com|TEST-ACCOUNT", re.I)
for root, _, files in os.walk(OUT):
    for f in files:
        p = os.path.join(root, f)
        try: t = open(p, encoding="utf-8").read()
        except (UnicodeDecodeError, OSError): continue
        for m in bad.finditer(t): print("PERSONAL?", os.path.relpath(p, OUT), m.group(0)); sys.exit(1)
z = shutil.make_archive(OUT, "zip", os.path.dirname(OUT), os.path.basename(OUT))
print("built", OUT, "and", z)
