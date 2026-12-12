"""OneSpace desktop agent command line.

    python -m onespace_client setup   --server http://localhost:8750      # first device ever
    python -m onespace_client login   --server http://my-server:8750 --user NAME  # every other device
    python -m onespace_client add     "C:\\Users\\me\\Documents\\Work" --cloud Documents/Work
    python -m onespace_client run                                         # keep syncing
    python -m onespace_client status | sync | list | pause | resume | remove | retry | logout
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import platform
import socket
import sys
import time
from pathlib import Path

from .api import Api, ApiError, Offline
from .crypto import Keys, create_vault, login_auth, open_vault
from .engine import Engine
from .keystore import KeyStore


def home_dir(arg: str | None) -> Path:
    home = Path(arg or os.environ.get("ONESPACE_HOME") or Path.home() / ".onespace")
    home.mkdir(parents=True, exist_ok=True)
    return home


def plat() -> str:
    return {"win32": "windows", "darwin": "macos"}.get(sys.platform, sys.platform)


def ask_new_secret(label: str, minimum: int) -> str:
    while True:
        a = getpass.getpass(f"{label} (min {minimum} characters): ")
        if len(a) < minimum:
            print("  too short")
            continue
        if a != getpass.getpass("Repeat it: "):
            print("  they do not match")
            continue
        return a


def load_engine(home: Path, **kw) -> Engine:
    secrets = KeyStore(home).load()
    if not secrets:
        raise SystemExit("This device is not signed in. Run:  python -m onespace_client login --server URL")
    api = Api(secrets["server"], secrets["token"])
    return Engine(home, api, Keys.from_master(secrets["master_key"]), **kw)


def cmd_setup(a):
    home = home_dir(a.home)
    api = Api(a.server)
    if api.get("/setup/status")["initialized"]:
        raise SystemExit("This server is already set up. Use 'login' instead.")
    print("Create your OneSpace. Choose one access code: you will use it to sign in on every device.")
    code = ask_new_secret("Access code", 6)
    print("\nCreating encryption keys (a few seconds)...")
    mk, vault, recovery, auth = create_vault(code)
    r = api.post("/setup", {**auth, "vault": vault, "device_name": a.name or socket.gethostname(), "platform": plat()})
    KeyStore(home).save({"server": a.server, "token": r["token"], "device_id": r["device_id"], "master_key": mk})
    print("\n" + "=" * 64)
    print("  RECOVERY KEY - write it down and store it offline.")
    print("  It is the ONLY way back in if you forget your access code.\n")
    print("  " + recovery)
    print("=" * 64)
    print(f"\nThis device is signed in as '{r['device_name']}'. Next: add a folder with  python -m onespace_client add <folder>")


def cmd_login(a):
    home = home_dir(a.home)
    api = Api(a.server)
    if not api.get("/setup/status")["initialized"]:
        raise SystemExit("This server is not set up yet. Run 'setup' first.")
    params = api.get("/auth/params", **({"username": a.user} if a.user else {}))
    for attempt in range(3):
        if a.recovery:
            body, secret = login_auth(params, recovery_key=getpass.getpass("Recovery key: "))
        else:
            body, secret = login_auth(params, code=getpass.getpass("Access code: "))
        try:
            r = api.post("/auth/login", {**body, "username": a.user, "device_name": a.name or socket.gethostname(), "platform": plat()})
            break
        except ApiError as e:
            if e.code != "AUTHENTICATION_FAILED" or attempt == 2:
                raise
            print("  That username or code is not correct." if a.user else "  That code is not correct.")
    mk = open_vault(r["vault"], secret, recovery=a.recovery)
    KeyStore(home).save({"server": a.server, "token": r["token"], "device_id": r["device_id"], "master_key": mk})
    print(f"Signed in as '{r['device_name']}'.")
    if a.recovery:
        print("Signed in with the recovery key. Set a new access code in the web app (Settings).")


def cmd_logout(a):
    home = home_dir(a.home)
    ks = KeyStore(home)
    s = ks.load()
    if s:
        try:
            Api(s["server"], s["token"]).post("/auth/logout")
        except (Offline, ApiError):
            pass
    ks.clear()
    print("Signed out. Synced folders on this computer were left untouched.")


def cmd_add(a):
    eng = load_engine(home_dir(a.home))
    cloud = a.cloud or Path(a.folder).resolve().name
    m = eng.add_mapping(a.folder, cloud)
    print(f"Syncing {m.local_path}  <->  {m.cloud_label}   (id {m.id})")
    print("First sync running...")
    eng.sync_once()
    print_status(eng)


def cmd_remove(a):
    eng = load_engine(home_dir(a.home))
    m = eng.remove_mapping(a.folder)
    print(f"Stopped syncing {m.local_path}. Nothing was deleted on this computer or in the cloud.")


def cmd_pause(a, paused=True):
    eng = load_engine(home_dir(a.home))
    m = eng.set_paused(a.folder, paused)
    print(f"{m.local_path}: {m.status}")


def cmd_list(a):
    eng = load_engine(home_dir(a.home))
    for m in eng.mappings():
        print(f"[{m.id}] {m.local_path}  <->  {m.cloud_label}   ({m.status})")
    if not eng.mappings():
        print("No synced folders yet. Add one with:  python -m onespace_client add <folder>")


def print_status(eng: Engine):
    s = eng.status()
    state = {True: "online", False: "OFFLINE - changes are saved and will sync later", None: "not synced yet"}[s["online"]]
    print(f"Server: {state}.  Last full sync: {s['last_sync'] or 'never'}")
    for f in s["folders"]:
        flag = "paused" if f["status"] == "paused" else ("ERROR: " + f["error"] if f["error"] else
               ("up to date" if not f["pending"] and not f["failed"] else f"{f['pending']} change(s) waiting"))
        print(f"  [{f['id']}] {f['local_path']} <-> {f['cloud']}: {f['synced_files']} files, {flag}")
        for c in f["conflicts"]:
            print(f"      conflict copy: {c}  (open both versions, keep what you want, delete the other)")
        for x in f["failed"]:
            print(f"      needs attention: {x['rel']}: {x['last_error']}")


def cmd_status(a):
    print_status(load_engine(home_dir(a.home)))


def cmd_sync(a):
    eng = load_engine(home_dir(a.home))
    online = eng.sync_once()
    if not online:
        print("Server unreachable: local changes are queued and will be sent when it is back.")
    print_status(eng)


def cmd_retry(a):
    eng = load_engine(home_dir(a.home))
    eng.retry_failed()
    eng.sync_once()
    print_status(eng)


def cmd_run(a):
    eng = load_engine(home_dir(a.home), log=lambda msg: print(time.strftime("%H:%M:%S"), msg, flush=True))
    print(f"OneSpace agent running. Scanning every {a.interval}s; Ctrl+C to stop.", flush=True)
    was_online = None
    while True:
        try:
            online = eng.sync_once()
        except ApiError as e:
            if e.code in ("DEVICE_REVOKED", "AUTHENTICATION_FAILED"):
                raise SystemExit("This device was signed out (revoked). Local files are untouched. Run 'login' again.")
            print(f"server error: {e}; retrying", flush=True)
            online = False
        if online != was_online:
            print(time.strftime("%H:%M:%S"), "online" if online else "offline - working locally, will sync later", flush=True)
            was_online = online
        if online:
            eng.wait_for_changes(a.interval)
        else:
            time.sleep(a.interval)


def main(argv=None):
    p = argparse.ArgumentParser(prog="onespace_client", description="OneSpace desktop sync agent")
    p.add_argument("--home", help="settings folder (default ~/.onespace or $ONESPACE_HOME)")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup", help="first-time setup of a new OneSpace server")
    s.add_argument("--server", default="http://localhost:8750")
    s.add_argument("--name", help="name for this device")
    s.set_defaults(fn=cmd_setup)
    s = sub.add_parser("login", help="sign this device in")
    s.add_argument("--server", default="http://localhost:8750")
    s.add_argument("--name")
    s.add_argument("--recovery", action="store_true", help="sign in with the recovery key instead of the access code")
    s.add_argument("--user", help="your OneSpace username (leave out for the first account)")
    s.set_defaults(fn=cmd_login)
    sub.add_parser("logout", help="sign out this device").set_defaults(fn=cmd_logout)
    s = sub.add_parser("add", help="sync an existing folder")
    s.add_argument("folder")
    s.add_argument("--cloud", help="cloud location, e.g. Documents/Work (default: folder name)")
    s.set_defaults(fn=cmd_add)
    for name, fn, h in (("remove", cmd_remove, "stop syncing a folder (deletes nothing)"),
                        ("pause", lambda a: cmd_pause(a, True), "pause a folder"),
                        ("resume", lambda a: cmd_pause(a, False), "resume a folder")):
        s = sub.add_parser(name, help=h)
        s.add_argument("folder", help="folder path or id from 'list'")
        s.set_defaults(fn=fn)
    sub.add_parser("list", help="list synced folders").set_defaults(fn=cmd_list)
    sub.add_parser("status", help="show sync status").set_defaults(fn=cmd_status)
    sub.add_parser("sync", help="sync once now").set_defaults(fn=cmd_sync)
    sub.add_parser("retry", help="retry items that need attention").set_defaults(fn=cmd_retry)
    s = sub.add_parser("run", help="keep syncing in the foreground")
    s.add_argument("--interval", type=float, default=5)
    s.set_defaults(fn=cmd_run)
    a = p.parse_args(argv)
    try:
        a.fn(a)
    except Offline as e:
        raise SystemExit(f"Cannot reach the server ({e}).")
    except ApiError as e:
        raise SystemExit(f"Server said: {e.message} ({e.code})")
    except ValueError as e:
        raise SystemExit(str(e))
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
