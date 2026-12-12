"""SQLite persistence for the OneSpace server (WAL mode, single writer lock)."""
from __future__ import annotations

import json
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

ROOT_ID = "root"

SCHEMA = """
CREATE TABLE IF NOT EXISTS owner(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  vault TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS devices(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS nodes(
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES nodes(id),
  kind TEXT NOT NULL CHECK (kind IN ('file','folder')),
  name TEXT NOT NULL,
  rev_id TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  favorite INTEGER NOT NULL DEFAULT 0,
  conflict_of TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  seq INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS nodes_parent ON nodes(parent_id, deleted_at);
CREATE INDEX IF NOT EXISTS nodes_seq ON nodes(seq);
CREATE TABLE IF NOT EXISTS revisions(
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  parent_rev TEXT,
  manifest TEXT NOT NULL,
  size INTEGER NOT NULL,
  file_hash TEXT NOT NULL,
  device_id TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_node ON revisions(node_id);
CREATE TABLE IF NOT EXISTS chunks(
  id TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS changes(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  op TEXT NOT NULL,
  device_id TEXT,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS idempotency(
  device_id TEXT NOT NULL,
  key TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (device_id, key)
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Database:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._write_lock = threading.Lock()
        with self.connect() as c:
            c.execute("PRAGMA journal_mode=WAL")
            c.executescript(SCHEMA)
            cols = {r[1] for r in c.execute("PRAGMA table_info(owner)")}
            if "recovery_hash" not in cols:
                c.execute("ALTER TABLE owner ADD COLUMN recovery_hash TEXT")
            if not c.execute("SELECT 1 FROM nodes WHERE id=?", (ROOT_ID,)).fetchone():
                t = now()
                c.execute(
                    "INSERT INTO nodes(id,parent_id,kind,name,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,0)",
                    (ROOT_ID, None, "folder", "", t, t),
                )

    def connect(self) -> sqlite3.Connection:
        c = sqlite3.connect(self.path, timeout=30, isolation_level=None, check_same_thread=False)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("PRAGMA busy_timeout=30000")
        return c

    @contextmanager
    def read(self):
        c = self.connect()
        try:
            yield c
        finally:
            c.close()

    @contextmanager
    def write(self):
        """One serialized write transaction. Everything inside commits atomically or not at all."""
        with self._write_lock:
            c = self.connect()
            try:
                c.execute("BEGIN IMMEDIATE")
                yield c
                c.execute("COMMIT")
            except BaseException:
                c.execute("ROLLBACK")
                raise
            finally:
                c.close()


def bump(c: sqlite3.Connection, node_id: str, op: str, device_id: str | None) -> int:
    """Append to the change log and stamp the node with the new sequence number."""
    cur = c.execute(
        "INSERT INTO changes(node_id,op,device_id,at) VALUES(?,?,?,?)", (node_id, op, device_id, now())
    )
    seq = cur.lastrowid
    c.execute("UPDATE nodes SET seq=? WHERE id=?", (seq, node_id))
    return seq


def manifest_of(row) -> list[str]:
    return json.loads(row["manifest"]) if row and row["manifest"] else []
