"""The OneSpace sync engine (reference implementation).

Cycle:  pull remote changes -> reconcile into local folders -> scan local folders -> push queue -> pull again.

Safety rules this file must never break:
  * A local file is never deleted: remote deletes move it into <home>/trash.
  * A locally modified file is never overwritten by a download.
  * A queued operation is removed only after the server acknowledged it.
  * A missing/unmounted sync root is never interpreted as "the user deleted everything".
"""
from __future__ import annotations

import fnmatch
import json
import os
import random
import shutil
import sqlite3
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from .api import Api, ApiError, Offline
from .crypto import IntegrityError, Keys, hash_file, iter_chunks

ROOT = "root"
PRIORITY = {"mkdir": 0, "move": 1, "upload": 2, "delete": 3}
DEFAULT_IGNORE = [
    "~$*", ".~lock.*", "*.tmp", "*.temp", "*.swp", "*.part", "*.crdownload", "Thumbs.db", "desktop.ini",
    ".DS_Store", ".onespace-tmp-*", "$RECYCLE.BIN", "System Volume Information", ".git", "node_modules",
    "__pycache__",
]

SCHEMA = """
CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS mappings(
  id INTEGER PRIMARY KEY, local_path TEXT UNIQUE NOT NULL, cloud_folder_id TEXT NOT NULL,
  cloud_label TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT, last_error TEXT);
CREATE TABLE IF NOT EXISTS entries(
  mapping_id INTEGER NOT NULL, rel TEXT NOT NULL, kind TEXT NOT NULL, node_id TEXT, rev_id TEXT,
  file_hash TEXT, size INTEGER, mtime_ns INTEGER, PRIMARY KEY (mapping_id, rel));
CREATE INDEX IF NOT EXISTS entries_node ON entries(node_id);
CREATE TABLE IF NOT EXISTS queue(
  id INTEGER PRIMARY KEY AUTOINCREMENT, mapping_id INTEGER NOT NULL, op TEXT NOT NULL, rel TEXT NOT NULL,
  dest TEXT, idem TEXT NOT NULL, prio INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_at REAL NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending', last_error TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS remote(
  id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT, name TEXT, rev_id TEXT, file_hash TEXT, size INTEGER,
  manifest TEXT, deleted INTEGER NOT NULL DEFAULT 0, conflict_of TEXT);
CREATE INDEX IF NOT EXISTS remote_parent ON remote(parent_id);
"""


class Defer(Exception):
    """Prerequisite not ready yet (e.g. parent folder still queued). Try again next cycle."""


class Changed(Exception):
    """The file changed while we were reading it. Try again once it is stable."""


@dataclass
class Mapping:
    id: int
    local_path: str
    cloud_folder_id: str
    cloud_label: str
    status: str


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _depth(rel: str) -> int:
    return rel.count("/")


def _parent_rel(rel: str) -> str:
    return rel.rsplit("/", 1)[0] if "/" in rel else ""


def _base(rel: str) -> str:
    return rel.rsplit("/", 1)[-1]


def _join_rel(parent: str, name: str) -> str:
    return f"{parent}/{name}" if parent else name


class Engine:
    def __init__(self, home: Path, api: Api, keys: Keys, stable_seconds: float = 2.0, log=print):
        self.home = Path(home)
        self.home.mkdir(parents=True, exist_ok=True)
        self.api, self.keys, self.stable_seconds, self.log = api, keys, stable_seconds, log
        self.db = sqlite3.connect(self.home / "state.db", isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript(SCHEMA)
        self.db.execute("INSERT OR IGNORE INTO remote(id,parent_id,kind,name) VALUES('root',NULL,'folder','')")

    # ------------------------------------------------------------------ small state helpers
    def kv(self, key: str, default=None):
        r = self.db.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
        return json.loads(r["value"]) if r else default

    def set_kv(self, key: str, value):
        self.db.execute("INSERT OR REPLACE INTO kv(key,value) VALUES(?,?)", (key, json.dumps(value)))

    @property
    def ignore_patterns(self) -> list[str]:
        return self.kv("ignore", DEFAULT_IGNORE)

    def ignored(self, name: str) -> bool:
        return any(fnmatch.fnmatch(name.lower(), p.lower()) for p in self.ignore_patterns)

    def mappings(self, include_paused: bool = True) -> list[Mapping]:
        q = "SELECT id,local_path,cloud_folder_id,cloud_label,status FROM mappings"
        if not include_paused:
            q += " WHERE status='active'"
        return [Mapping(**dict(r)) for r in self.db.execute(q + " ORDER BY id")]

    def _abs(self, m: Mapping, rel: str) -> str:
        return os.path.join(m.local_path, *rel.split("/")) if rel else m.local_path

    def _entries(self, m: Mapping) -> dict:
        return {r["rel"]: dict(r) for r in self.db.execute("SELECT * FROM entries WHERE mapping_id=?", (m.id,))}

    def _entry(self, m: Mapping, rel: str):
        r = self.db.execute("SELECT * FROM entries WHERE mapping_id=? AND rel=?", (m.id, rel)).fetchone()
        return dict(r) if r else None

    def _put_entry(self, m: Mapping, rel: str, kind: str, node: dict, path: str | None = None):
        size = mtime = 0
        if kind == "file" and path:
            st = os.stat(path)
            size, mtime = st.st_size, st.st_mtime_ns
        self.db.execute(
            "INSERT OR REPLACE INTO entries(mapping_id,rel,kind,node_id,rev_id,file_hash,size,mtime_ns) VALUES(?,?,?,?,?,?,?,?)",
            (m.id, rel, kind, node["id"], node.get("rev_id"), node.get("file_hash"), size, mtime),
        )

    def _drop_entries(self, m: Mapping, rel: str):
        self.db.execute("DELETE FROM entries WHERE mapping_id=? AND (rel=? OR rel LIKE ? ESCAPE '\\')",
                        (m.id, rel, self._like_prefix(rel)))

    @staticmethod
    def _like_prefix(rel: str) -> str:
        return rel.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "/%"

    def _rename_entries(self, m: Mapping, old: str, new: str):
        rows = self.db.execute("SELECT rel FROM entries WHERE mapping_id=? AND (rel=? OR rel LIKE ? ESCAPE '\\')",
                               (m.id, old, self._like_prefix(old))).fetchall()
        for r in rows:
            self.db.execute("UPDATE entries SET rel=? WHERE mapping_id=? AND rel=?",
                            (new + r["rel"][len(old):], m.id, r["rel"]))

    def _locally_modified(self, m: Mapping, e: dict) -> bool:
        try:
            st = os.stat(self._abs(m, e["rel"]))
        except FileNotFoundError:
            return False
        return (st.st_size, st.st_mtime_ns) != (e["size"], e["mtime_ns"])

    def _pending_rels(self, m: Mapping) -> set[str]:
        out = set()
        for r in self.db.execute("SELECT rel,dest FROM queue WHERE mapping_id=?", (m.id,)):
            out.add(r["rel"])
            if r["dest"]:
                out.add(r["dest"])
        return out

    def enqueue(self, m: Mapping, op: str, rel: str, dest: str | None = None):
        if self.db.execute("SELECT 1 FROM queue WHERE mapping_id=? AND op=? AND rel=? AND dest IS ?",
                           (m.id, op, rel, dest)).fetchone():
            return
        self.db.execute(
            "INSERT INTO queue(mapping_id,op,rel,dest,idem,prio,created_at) VALUES(?,?,?,?,?,?,?)",
            (m.id, op, rel, dest, str(uuid.uuid4()), PRIORITY[op], _now()),
        )

    # ------------------------------------------------------------------ remote mirror
    def _mirror(self, n: dict):
        self.db.execute(
            "INSERT OR REPLACE INTO remote(id,parent_id,kind,name,rev_id,file_hash,size,manifest,deleted,conflict_of) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (n["id"], n.get("parent_id"), n["kind"], n["name"], n.get("rev_id"), n.get("file_hash"), n.get("size", 0),
             json.dumps(n.get("manifest") or []), 1 if n.get("deleted_at") else 0, n.get("conflict_of")),
        )

    def remote_tree(self, m: Mapping) -> dict[str, dict]:
        """rel path -> live remote node, for everything under the mapping's cloud folder."""
        kids: dict[str, list] = {}
        for r in self.db.execute("SELECT * FROM remote WHERE deleted=0"):
            kids.setdefault(r["parent_id"], []).append(dict(r))
        out, stack = {}, [(m.cloud_folder_id, "")]
        while stack:
            pid, prel = stack.pop()
            for n in kids.get(pid, []):
                rel = _join_rel(prel, n["name"])
                n["manifest"] = json.loads(n["manifest"] or "[]")
                out[rel] = n
                if n["kind"] == "folder":
                    stack.append((n["id"], rel))
        return out

    def pull(self):
        cursor = self.kv("cursor", 0)
        while True:
            r = self.api.get("/sync/changes", cursor=cursor, limit=500)
            self.db.execute("BEGIN")
            try:
                for n in r["items"]:
                    self._mirror(n)
                self.set_kv("cursor", r["cursor"])
                self.db.execute("COMMIT")
            except BaseException:
                self.db.execute("ROLLBACK")
                raise
            cursor = r["cursor"]
            if not r["has_more"]:
                return

    # ------------------------------------------------------------------ download (remote -> local)
    def _download(self, m: Mapping, rel: str, node: dict):
        path = self._abs(m, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        manifest = node.get("manifest") or []
        if isinstance(manifest, str):
            manifest = json.loads(manifest)
        if self.keys.file_hash(manifest) != node.get("file_hash"):
            raise IntegrityError(f"manifest of {rel} does not match its hash")
        tmp = os.path.join(os.path.dirname(path), f".onespace-tmp-{uuid.uuid4().hex[:8]}")
        try:
            with open(tmp, "wb") as f:
                for cid in manifest:
                    f.write(self.keys.decrypt_chunk(cid, self.api.get_chunk(cid)))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.remove(tmp)
        self._put_entry(m, rel, "file", node, path)

    def _to_local_trash(self, m: Mapping, rel: str):
        src = self._abs(m, rel)
        dst = os.path.join(self.home, "trash", f"{m.id}", datetime.now().strftime("%Y%m%d-%H%M%S"), *rel.split("/"))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(src, dst)
        self.log(f"  removed remotely, moved to local trash: {rel}")

    # ------------------------------------------------------------------ reconcile remote state into folder
    def reconcile(self, m: Mapping):
        if not os.path.isdir(m.local_path):
            return
        # 1) remote renames / moves (repeat because a folder move rewrites many entries)
        for _ in range(50):
            tree = self.remote_tree(m)
            where = {n["id"]: rel for rel, n in tree.items()}
            pending = self._pending_rels(m)
            moved = False
            for e in sorted(self._entries(m).values(), key=lambda e: _depth(e["rel"])):
                new = where.get(e["node_id"])
                if not new or new == e["rel"] or e["rel"] in pending or new in pending:
                    continue
                src, dst = self._abs(m, e["rel"]), self._abs(m, new)
                same = os.path.normcase(src) == os.path.normcase(dst)
                if not os.path.exists(src) or (os.path.exists(dst) and not same):
                    continue
                if e["kind"] == "file" and self._locally_modified(m, e):
                    continue
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                os.rename(src, dst)
                self._rename_entries(m, e["rel"], new)
                self.log(f"  moved: {e['rel']} -> {new}")
                moved = True
                break
            if not moved:
                break

        tree = self.remote_tree(m)
        where = {n["id"]: rel for rel, n in tree.items()}
        entries = self._entries(m)
        tracked_nodes = {e["node_id"] for e in entries.values()}
        pending = self._pending_rels(m)

        # 2) new folders / new files / updated files
        for rel, node in sorted(tree.items(), key=lambda kv: _depth(kv[0])):
            if rel in pending:
                continue
            e = entries.get(rel)
            path = self._abs(m, rel)
            try:
                if node["kind"] == "folder":
                    if e is None and node["id"] not in tracked_nodes and not os.path.isfile(path):
                        os.makedirs(path, exist_ok=True)
                        self._put_entry(m, rel, "folder", node)
                    continue
                if e is None:
                    if node["id"] in tracked_nodes or os.path.exists(path):
                        continue  # untracked local file at that path: the scanner will upload it
                    self._download(m, rel, node)
                    self.log(f"  downloaded: {rel}")
                elif e["node_id"] == node["id"] and e["rev_id"] != node["rev_id"]:
                    if e["file_hash"] == node["file_hash"]:
                        self.db.execute("UPDATE entries SET rev_id=? WHERE mapping_id=? AND rel=?", (node["rev_id"], m.id, rel))
                    elif not self._locally_modified(m, e):
                        self._download(m, rel, node)
                        self.log(f"  updated: {rel}")
            except (OSError, IntegrityError, ApiError) as err:
                self.log(f"  will retry {rel}: {err}")

        # 3) remote deletions (deepest first). Files go to local trash, never hard-deleted.
        for e in sorted(self._entries(m).values(), key=lambda e: _depth(e["rel"]), reverse=True):
            if e["node_id"] in where or e["rel"] in pending or any(p.startswith(e["rel"] + "/") for p in pending):
                continue
            path = self._abs(m, e["rel"])
            try:
                if e["kind"] == "file":
                    if os.path.exists(path):
                        if self._locally_modified(m, e):
                            continue  # edited here: the scanner re-uploads it and the server restores it
                        self._to_local_trash(m, e["rel"])
                elif os.path.isdir(path):
                    try:
                        os.rmdir(path)
                    except OSError:
                        pass  # still holds untracked files: keep it, the scanner will sync them back
                self.db.execute("DELETE FROM entries WHERE mapping_id=? AND rel=?", (m.id, e["rel"]))
            except OSError as err:
                self.log(f"  will retry removing {e['rel']}: {err}")

    # ------------------------------------------------------------------ scan local folder
    def _walk(self, root: str) -> dict[str, tuple[str, int, int]]:
        found = {}
        for dirpath, dirnames, filenames in os.walk(root):
            rel_dir = os.path.relpath(dirpath, root).replace(os.sep, "/")
            rel_dir = "" if rel_dir == "." else rel_dir
            dirnames[:] = [d for d in dirnames
                           if not self.ignored(d) and not os.path.islink(os.path.join(dirpath, d))]
            for d in dirnames:
                found[_join_rel(rel_dir, d)] = ("folder", 0, 0)
            for f in filenames:
                p = os.path.join(dirpath, f)
                if self.ignored(f) or os.path.islink(p):
                    continue
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                found[_join_rel(rel_dir, f)] = ("file", st.st_size, st.st_mtime_ns)
        return found

    def scan(self, m: Mapping):
        if not os.path.isdir(m.local_path):
            self.db.execute("UPDATE mappings SET last_error=? WHERE id=?", ("Folder not found on this device", m.id))
            return
        self.db.execute("UPDATE mappings SET last_error=NULL WHERE id=?", (m.id,))
        local = self._walk(m.local_path)
        entries = self._entries(m)
        pending = self._pending_rels(m)
        now = time.time()
        new_files: dict[str, str] = {}

        for rel, (kind, size, mtime) in sorted(local.items(), key=lambda kv: _depth(kv[0])):
            if rel in pending:
                continue
            e = entries.get(rel)
            if kind == "folder":
                if e is None:
                    self.enqueue(m, "mkdir", rel)
                continue
            if e and e["kind"] == "file" and (e["size"], e["mtime_ns"]) == (size, mtime):
                continue
            if now - mtime / 1e9 < self.stable_seconds:
                continue  # still being written; look again next cycle
            try:
                _, fh, _ = hash_file(self.keys, self._abs(m, rel))
            except OSError:
                continue  # locked by another program
            if e and e["file_hash"] == fh:
                self.db.execute("UPDATE entries SET size=?, mtime_ns=? WHERE mapping_id=? AND rel=?", (size, mtime, m.id, rel))
            elif e:
                self.enqueue(m, "upload", rel)
            else:
                new_files[rel] = fh

        missing = [e for rel, e in entries.items() if rel not in local and rel not in pending]
        # Renames/moves: a vanished file whose exact content reappeared elsewhere.
        by_hash: dict[str, list[str]] = {}
        for rel, fh in new_files.items():
            by_hash.setdefault(fh, []).append(rel)
        handled = set()
        for e in missing:
            if e["kind"] == "file" and by_hash.get(e["file_hash"]):
                dest = by_hash[e["file_hash"]].pop(0)
                self.enqueue(m, "move", e["rel"], dest)
                handled.add(e["rel"])
                new_files.pop(dest, None)

        tree = None
        tracked = {e["node_id"] for e in entries.values()}
        for rel, fh in new_files.items():
            tree = tree if tree is not None else self.remote_tree(m)
            node = tree.get(rel)
            if node and node["kind"] == "file" and node["file_hash"] == fh and node["id"] not in tracked:
                self._put_entry(m, rel, "file", node, self._abs(m, rel))  # identical file already in the cloud
            else:
                self.enqueue(m, "upload", rel)

        gone = {e["rel"] for e in missing if e["rel"] not in handled}
        for rel in sorted(gone):
            parent = _parent_rel(rel)
            covered = False
            while parent:
                if parent in gone:
                    covered = True
                    break
                parent = _parent_rel(parent)
            if not covered:
                self.enqueue(m, "delete", rel)

    # ------------------------------------------------------------------ push queue
    def _parent_node(self, m: Mapping, rel: str) -> str:
        prel = _parent_rel(rel)
        if not prel:
            return m.cloud_folder_id
        e = self._entry(m, prel)
        if not e or e["kind"] != "folder":
            raise Defer(f"parent folder of {rel} not synced yet")
        return e["node_id"]

    def _rename_local_to(self, m: Mapping, rel: str, server_name: str) -> str:
        """Server adjusted a name (e.g. 'a (2).txt'). Mirror that locally. Returns the new rel."""
        if server_name == _base(rel):
            return rel
        new = _join_rel(_parent_rel(rel), server_name)
        dst = self._abs(m, new)
        if os.path.exists(dst) and os.path.normcase(dst) != os.path.normcase(self._abs(m, rel)):
            return rel
        os.rename(self._abs(m, rel), dst)
        self._rename_entries(m, rel, new)
        return new

    def _op_mkdir(self, m: Mapping, op):
        path = self._abs(m, op["rel"])
        if not os.path.isdir(path):
            return
        node = self.api.post("/folders", {"parent_id": self._parent_node(m, op["rel"]), "name": _base(op["rel"])})
        self._mirror(node)
        rel = self._rename_local_to(m, op["rel"], node["name"])
        self._put_entry(m, rel, "folder", node)

    def _op_upload(self, m: Mapping, op):
        rel = op["rel"]
        path = self._abs(m, rel)
        if not os.path.isfile(path):
            return
        st = os.stat(path)
        ids, fh, size = hash_file(self.keys, path)
        e = self._entry(m, rel)
        if e and e["file_hash"] == fh:
            self.db.execute("UPDATE entries SET size=?, mtime_ns=? WHERE mapping_id=? AND rel=?", (st.st_size, st.st_mtime_ns, m.id, rel))
            return
        missing = set(self.api.post("/chunks/missing", {"ids": list(dict.fromkeys(ids))})["missing"])
        if missing:
            for data in iter_chunks(path):
                cid = self.keys.chunk_id(data)
                if cid in missing:
                    self.api.put_chunk(cid, self.keys.encrypt_chunk(cid, data))
                    missing.discard(cid)
            if missing:
                raise Changed(f"{rel} changed during upload")
        st2 = os.stat(path)
        if (st2.st_size, st2.st_mtime_ns) != (st.st_size, st.st_mtime_ns):
            raise Changed(f"{rel} changed during upload")
        body = {
            "idempotency_key": op["idem"], "node_id": e["node_id"] if e else None,
            "parent_id": self._parent_node(m, rel), "name": _base(rel), "base_rev": e["rev_id"] if e else None,
            "manifest": ids, "size": size, "file_hash": fh,
        }
        try:
            r = self.api.post("/files/commit", body)
        except ApiError as err:
            if err.code == "FILE_NOT_FOUND" and e:  # purged from server trash: upload as a new file
                self.db.execute("DELETE FROM entries WHERE mapping_id=? AND rel=?", (m.id, rel))
                self.db.execute("UPDATE queue SET idem=? WHERE id=?", (str(uuid.uuid4()), op["id"]))
                raise Changed("re-uploading as new file") from err
            raise
        node = r["node"]
        self._mirror(node)
        if r["status"] == "conflict":
            original = r["original"]
            self._mirror(original)
            crel = self._rename_local_to(m, rel, node["name"])
            self._put_entry(m, crel, "file", node, self._abs(m, crel))
            if crel != rel:
                self._download(m, rel, original)
            self.log(f"  CONFLICT: {rel} was also changed elsewhere. Your version was kept as '{node['name']}'")
            return
        rel = self._rename_local_to(m, rel, node["name"])
        self._put_entry(m, rel, "file", node, self._abs(m, rel))
        if node.get("file_hash") != fh:  # idempotent replay of an older attempt: force a re-check
            self.db.execute("UPDATE entries SET mtime_ns=0 WHERE mapping_id=? AND rel=?", (m.id, rel))
        verb = {"created": "uploaded", "updated": "uploaded change", "restored": "restored (edited after delete)"}.get(r["status"], r["status"])
        self.log(f"  {verb}: {rel}")

    def _op_move(self, m: Mapping, op):
        e = self._entry(m, op["rel"])
        dest = op["dest"]
        if not e or not os.path.exists(self._abs(m, dest)):
            return
        try:
            node = self.api.patch(f"/nodes/{e['node_id']}", {"name": _base(dest), "parent_id": self._parent_node(m, dest)})
        except ApiError as err:
            if err.code == "FILE_NOT_FOUND":  # it was deleted remotely: forget it; scanner uploads dest as new
                self.db.execute("DELETE FROM entries WHERE mapping_id=? AND rel=?", (m.id, op["rel"]))
                return
            raise
        self._mirror(node)
        self._rename_entries(m, op["rel"], dest)
        dest = self._rename_local_to(m, dest, node["name"])
        self._put_entry(m, dest, e["kind"], {**node, "rev_id": e["rev_id"], "file_hash": e["file_hash"]},
                        self._abs(m, dest) if e["kind"] == "file" else None)
        self.log(f"  moved: {op['rel']} -> {dest}")

    def _op_delete(self, m: Mapping, op):
        rel = op["rel"]
        e = self._entry(m, rel)
        if not e or os.path.exists(self._abs(m, rel)):
            return
        try:
            self.api.delete(f"/nodes/{e['node_id']}", base_rev=e["rev_id"] if e["kind"] == "file" else None)
        except ApiError as err:
            if err.code == "REVISION_CONFLICT":  # edited elsewhere after we last saw it: the edit wins
                node = self.api.get(f"/nodes/{e['node_id']}")
                self._mirror(node)
                self._download(m, rel, node)
                self.log(f"  kept {rel}: it was changed on another device after you deleted it")
                return
            if err.code != "FILE_NOT_FOUND":
                raise
        self._drop_entries(m, rel)
        self.log(f"  deleted: {rel}")

    def push(self, m: Mapping):
        ops = self.db.execute(
            "SELECT * FROM queue WHERE mapping_id=? AND state='pending' AND next_at<=? ORDER BY prio, id",
            (m.id, time.time())).fetchall()
        for op in ops:
            handler = getattr(self, f"_op_{op['op']}")
            try:
                handler(m, dict(op))
            except Offline:
                raise
            except Defer:
                continue
            except ApiError as err:
                if err.retryable:
                    self._backoff(op, str(err))
                else:
                    self.db.execute("UPDATE queue SET state='failed', last_error=? WHERE id=?", (err.message, op["id"]))
                    self.log(f"  needs attention: {op['rel']}: {err.message}")
                continue
            except (OSError, Changed, IntegrityError) as err:
                self._backoff(op, str(err))
                continue
            self.db.execute("DELETE FROM queue WHERE id=?", (op["id"],))

    def _backoff(self, op, msg: str):
        attempts = op["attempts"] + 1
        delay = min(300, 2 ** attempts) * (0.5 + random.random())
        self.db.execute("UPDATE queue SET attempts=?, next_at=?, last_error=? WHERE id=?",
                        (attempts, time.time() + delay, msg[:300], op["id"]))

    # ------------------------------------------------------------------ public operations
    def sync_once(self) -> bool:
        """One full cycle. Returns True if the server was reachable."""
        online = True
        try:
            self.pull()
        except Offline:
            online = False
        for m in self.mappings(include_paused=False):
            if online:
                self.reconcile(m)
            self.scan(m)
            if online:
                try:
                    self.push(m)
                except Offline:
                    online = False
        if online:
            try:
                self.pull()
                for m in self.mappings(include_paused=False):
                    self.reconcile(m)
                self.set_kv("last_sync", _now())
            except Offline:
                online = False
        self.set_kv("online", online)
        return online

    def ensure_cloud_path(self, cloud_path: str) -> str:
        parent = ROOT
        for part in [p for p in cloud_path.replace("\\", "/").split("/") if p]:
            node = self.api.post("/folders", {"parent_id": parent, "name": part})
            self._mirror(node)
            parent = node["id"]
        return parent

    def add_mapping(self, local_path: str, cloud_path: str) -> Mapping:
        local = os.path.abspath(local_path)
        if not os.path.isdir(local):
            raise ValueError(f"{local} is not a folder")
        home = os.path.abspath(self.home)
        for other in self.mappings():
            a, b = os.path.normcase(local), os.path.normcase(other.local_path)
            if a == b or a.startswith(b + os.sep) or b.startswith(a + os.sep):
                raise ValueError(f"{local} overlaps an existing synced folder: {other.local_path}")
        if os.path.normcase(home).startswith(os.path.normcase(local) + os.sep) or os.path.normcase(local).startswith(os.path.normcase(home)):
            raise ValueError("Cannot sync the OneSpace settings folder itself")
        folder_id = self.ensure_cloud_path(cloud_path)
        cur = self.db.execute(
            "INSERT INTO mappings(local_path,cloud_folder_id,cloud_label,status,created_at) VALUES(?,?,?,?,?)",
            (local, folder_id, "/" + cloud_path.strip("/\\").replace("\\", "/"), "active", _now()))
        return self._mapping(cur.lastrowid)

    def _mapping(self, mid: int) -> Mapping:
        r = self.db.execute("SELECT id,local_path,cloud_folder_id,cloud_label,status FROM mappings WHERE id=?", (mid,)).fetchone()
        if not r:
            raise ValueError(f"No synced folder with id {mid}")
        return Mapping(**dict(r))

    def find_mapping(self, ref: str) -> Mapping:
        if str(ref).isdigit():
            return self._mapping(int(ref))
        p = os.path.normcase(os.path.abspath(ref))
        for m in self.mappings():
            if os.path.normcase(m.local_path) == p:
                return m
        raise ValueError(f"{ref} is not a synced folder")

    def remove_mapping(self, ref: str) -> Mapping:
        """Stop syncing a folder. Local files and cloud files are both left untouched."""
        m = self.find_mapping(ref)
        for t in ("queue", "entries"):
            self.db.execute(f"DELETE FROM {t} WHERE mapping_id=?", (m.id,))
        self.db.execute("DELETE FROM mappings WHERE id=?", (m.id,))
        return m

    def set_paused(self, ref: str, paused: bool) -> Mapping:
        m = self.find_mapping(ref)
        self.db.execute("UPDATE mappings SET status=? WHERE id=?", ("paused" if paused else "active", m.id))
        return self._mapping(m.id)

    def retry_failed(self):
        self.db.execute("UPDATE queue SET state='pending', attempts=0, next_at=0 WHERE state='failed'")

    def status(self) -> dict:
        out = {"online": self.kv("online"), "last_sync": self.kv("last_sync"), "folders": []}
        for m in self.mappings():
            q = self.db.execute(
                "SELECT state, COUNT(*) n FROM queue WHERE mapping_id=? GROUP BY state", (m.id,)).fetchall()
            counts = {r["state"]: r["n"] for r in q}
            failed = [dict(r) for r in self.db.execute(
                "SELECT op, rel, last_error FROM queue WHERE mapping_id=? AND state='failed'", (m.id,))]
            waiting = [dict(r) for r in self.db.execute(
                "SELECT op, rel, attempts, last_error FROM queue WHERE mapping_id=? AND state='pending' ORDER BY prio,id LIMIT 20", (m.id,))]
            conflicts = [rel for rel, n in self.remote_tree(m).items() if n.get("conflict_of")]
            err = self.db.execute("SELECT last_error FROM mappings WHERE id=?", (m.id,)).fetchone()["last_error"]
            files = self.db.execute("SELECT COUNT(*) n FROM entries WHERE mapping_id=? AND kind='file'", (m.id,)).fetchone()["n"]
            out["folders"].append({
                "id": m.id, "local_path": m.local_path, "cloud": m.cloud_label, "status": m.status, "error": err,
                "synced_files": files, "pending": counts.get("pending", 0), "failed": failed,
                "waiting": waiting, "conflicts": conflicts,
            })
        return out

    def wait_for_changes(self, timeout: float):
        """Long-poll the server; returns early when another device changes something."""
        try:
            self.api.get("/sync/wait", cursor=self.kv("cursor", 0), timeout=timeout)
        except Offline:
            time.sleep(min(timeout, 10))
