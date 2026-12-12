"""Opens OneSpace in its own app window (no browser tabs, no console window).

Starts the OneSpace server first if it is not running. The Desktop shortcut points here.
"""
import os
import shutil
import socket
import subprocess
import sys
import time
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("ONESPACE_PORT", "8750"))
PAGE = f"http://localhost:{PORT}/"


def up() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=1):
            return True
    except OSError:
        return False


def browser() -> str | None:
    pf = [os.environ.get(k, "") for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
    for rel in (r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe",
                r"BraveSoftware\Brave-Browser\Application\brave.exe"):
        for base in pf:
            p = os.path.join(base, rel)
            if base and os.path.exists(p):
                return p
    return shutil.which("msedge") or shutil.which("chrome")


def main() -> None:
    if not up():
        sys.path.insert(0, ROOT)
        os.chdir(ROOT)
        import autostart
        autostart.main()
        for _ in range(90):
            if up():
                break
            time.sleep(1)
    exe = browser()
    if exe:
        subprocess.Popen([exe, f"--app={PAGE}", "--window-size=1280,860"],
                         creationflags=getattr(subprocess, "DETACHED_PROCESS", 0))
    else:
        webbrowser.open(PAGE)


if __name__ == "__main__":
    main()
