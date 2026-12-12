"""Starts the OneSpace server in the background, with no window. Windows runs this at login
(see "For You/1 - Laptop (Windows)/Auto-start ON.cmd"). Output goes to data/server.log.

It waits for the Wi-Fi to connect first: the phone certificate is made for this PC's Wi-Fi
address, and starting before the network is up would make one that phones reject.
"""
import os
import socket
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
LOG = os.path.join(DATA, "server.log")
PORT = int(os.environ.get("ONESPACE_PORT", "8750"))


def running() -> bool:
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=1):
            return True
    except OSError:
        return False


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # sends nothing; only picks the outgoing network
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def main() -> None:
    if running():
        return
    for _ in range(90):  # up to 3 minutes for Wi-Fi after login; start anyway after that
        if not lan_ip().startswith("127."):
            break
        time.sleep(2)
    os.makedirs(DATA, exist_ok=True)
    if os.path.exists(LOG) and os.path.getsize(LOG) > 5 * 1024 * 1024:  # keep the log small
        os.replace(LOG, LOG + ".old")
    python = os.path.join(os.path.dirname(sys.executable), "python.exe")
    if not os.path.exists(python):
        python = sys.executable
    with open(LOG, "a", encoding="utf-8") as log:
        log.write(f"\n--- OneSpace auto-start {time.strftime('%Y-%m-%d %H:%M:%S')} ---\n")
        log.flush()
        subprocess.Popen([python, "serve.py", "--port", str(PORT), "--lan-https"], cwd=ROOT,
                         stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
                         | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))


if __name__ == "__main__":
    main()
