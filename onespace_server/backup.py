"""Incremental, consistent backup of a OneSpace data folder.

    python -m onespace_server.backup <destination> [--data ./data]

* SQLite is copied with the online backup API (safe while the server runs).
* Chunk blobs are immutable and already end-to-end encrypted, so only new files are copied.
* A manifest.json records the SHA-256 of the database snapshot for integrity checks.
* Every account is included: accounts.db plus accounts/<id>/ (each with its own database and blobs).
Restore: stop the server, copy onespace.db, blobs/, accounts.db and accounts/ from the backup into the data folder, start it.
"""
import argparse
import hashlib
import json
import shutil
import sqlite3
from datetime import datetime, timezone
from pathlib import Path


def backup(data: Path, dest: Path) -> dict:
    data, dest = Path(data), Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    snap = dest / "db" / f"onespace-{stamp}.db"
    snap.parent.mkdir(exist_ok=True)
    (data / "blobs").mkdir(exist_ok=True)
    src = sqlite3.connect(data / "onespace.db")
    out = sqlite3.connect(snap)
    with out:
        src.backup(out)
    src.close()
    out.close()
    copied = 0
    for blob in (data / "blobs").rglob("*"):
        if blob.is_file() and ".tmp" not in blob.name:
            target = dest / "blobs" / blob.relative_to(data / "blobs")
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(blob, target)
                copied += 1
    digest = hashlib.sha256(snap.read_bytes()).hexdigest()
    shutil.copy2(snap, dest / "onespace.db")
    manifest = {"created_at": stamp, "database": snap.name, "sha256": digest, "new_blobs": copied}
    if (data / "accounts.db").exists():
        src, out = sqlite3.connect(data / "accounts.db"), sqlite3.connect(dest / "accounts.db")
        with out:
            src.backup(out)
        src.close()
        out.close()
    accounts = {}
    for home in sorted((data / "accounts").glob("*")) if (data / "accounts").is_dir() else []:
        if (home / "onespace.db").exists():
            accounts[home.name] = backup(home, dest / "accounts" / home.name)["new_blobs"]
    if accounts:
        manifest["accounts"] = accounts
    (dest / "manifest.json").write_text(json.dumps(manifest, indent=2))
    # Keep the 28 most recent database snapshots (7 days at 6-hourly).
    for old in sorted((dest / "db").glob("onespace-*.db"))[:-28]:
        old.unlink()
    return manifest


def main():
    p = argparse.ArgumentParser(prog="onespace_server.backup")
    p.add_argument("destination")
    p.add_argument("--data", default="./data")
    a = p.parse_args()
    print(json.dumps(backup(Path(a.data), Path(a.destination)), indent=2))


if __name__ == "__main__":
    main()
