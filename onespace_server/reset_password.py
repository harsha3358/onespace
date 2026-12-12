"""Sign every device out. Requires access to the server machine.

    python -m onespace_server.reset_password [--data ./data]

Your access code also encrypts your files, so nobody (not even the server) can reset it.
If you forgot it, sign in with your recovery key ("Forgot code?") and choose a new one in Settings.
"""
import argparse
from pathlib import Path

from .db import Database, now


def main():
    p = argparse.ArgumentParser(prog="onespace_server.reset_password")
    p.add_argument("--data", default="./data")
    a = p.parse_args()
    db = Database(Path(a.data) / "onespace.db")
    with db.write() as c:
        n = c.execute("UPDATE devices SET revoked_at=? WHERE revoked_at IS NULL", (now(),)).rowcount
    print(f"Signed out {n} device(s). Sign in again with your access code or recovery key.")


if __name__ == "__main__":
    main()
