"""OneSpace server: a modular monolith exposing the /api/v1 sync API and the web app."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import inspect
import json
import logging
import os
import re
import secrets
import sys
import threading
import time
import uuid
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .db import ROOT_ID, Database, bump, manifest_of, now

API = "/api/v1"
MAX_CHUNK_BLOB = 4 * 1024 * 1024 + 64  # 4 MiB plaintext + nonce + GCM tag
HEX64 = re.compile(r"^[0-9a-f]{64}$")
BAD_NAME = re.compile(r'[\x00-\x1f<>:"/\\|?*]')
RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
LOCAL_HOSTS = {"127.0.0.1", "::1", "localhost", "testclient"}

log = logging.getLogger("onespace")


# ----------------------------------------------------------------------------- errors
class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        self.status, self.code, self.message, self.extra = status, code, message, extra


def err_response(status: int, code: str, message: str, extra: dict | None = None) -> JSONResponse:
    body = {"error": {"code": code, "message": message, **(extra or {})}}
    return JSONResponse(body, status_code=status)


# ----------------------------------------------------------------------------- passwords
def hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    n, r, p = 2**15, 8, 1
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=n, r=r, p=p, maxmem=64 * 1024 * 1024, dklen=32)
    return f"scrypt${n}${r}${p}${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"


def verify_password(pw: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, dk = stored.split("$")
        got = hashlib.scrypt(
            pw.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p),
            maxmem=64 * 1024 * 1024, dklen=32,
        )
        return hmac.compare_digest(got, base64.b64decode(dk))
    except Exception:
        return False


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ----------------------------------------------------------------------------- accounts
AID = re.compile(r"^[0-9a-f]{12}$")
USERNAME = re.compile(r"^[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]$")
INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
DUMMY_HASH = hash_password("not-a-real-code")


def clean_username(name: str) -> str:
    name = (name or "").strip().lower()
    if not USERNAME.match(name):
        raise ApiError(400, "USERNAME_INVALID",
                       "Usernames are 3-32 letters or numbers (dots, dashes and underscores allowed inside).")
    return name


class Registry:
    """accounts.db: which accounts exist, their usernames, and invite codes. Files stay per account."""

    def __init__(self, path: Path, first: Database):
        self.path = path
        self.lock = threading.Lock()
        with self.conn() as c:
            c.executescript(
                "CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at TEXT NOT NULL);"
                "CREATE TABLE IF NOT EXISTS invites(code_hash TEXT PRIMARY KEY, created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_by TEXT);"
                "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);")
            row = c.execute("SELECT v FROM meta WHERE k='secret'").fetchone()
            if not row:
                c.execute("INSERT INTO meta VALUES('secret',?)", (secrets.token_hex(32),))
                row = c.execute("SELECT v FROM meta WHERE k='secret'").fetchone()
            self.secret = bytes.fromhex(row[0])
            # A OneSpace set up before accounts existed: its owner becomes the first account, "main".
            if not c.execute("SELECT 1 FROM accounts WHERE id=''").fetchone():
                with first.read() as f:
                    if f.execute("SELECT 1 FROM owner").fetchone():
                        c.execute("INSERT INTO accounts VALUES('',?,?)", ("main", now()))

    def conn(self):
        import sqlite3
        c = sqlite3.connect(self.path, timeout=30, isolation_level=None, check_same_thread=False)
        return _Closing(c)

    def exists(self, aid: str) -> bool:
        with self.conn() as c:
            return c.execute("SELECT 1 FROM accounts WHERE id=?", (aid,)).fetchone() is not None

    def count(self) -> int:
        with self.conn() as c:
            return c.execute("SELECT COUNT(*) FROM accounts").fetchone()[0]

    def username(self, aid: str) -> str | None:
        with self.conn() as c:
            r = c.execute("SELECT username FROM accounts WHERE id=?", (aid,)).fetchone()
        return r[0] if r else None

    def lookup(self, username: str) -> str | None:
        with self.conn() as c:
            r = c.execute("SELECT id FROM accounts WHERE username=?", (username.strip().lower(),)).fetchone()
        return r[0] if r else None

    def claim(self, aid: str, username: str, invite: str | None) -> bool:
        """Reserve the username (and use up the invite) in one step. False if the name is taken."""
        with self.lock, self.conn() as c:
            c.execute("BEGIN IMMEDIATE")
            try:
                if c.execute("SELECT 1 FROM accounts WHERE username=?", (username,)).fetchone():
                    c.execute("ROLLBACK")
                    return False
                if invite is not None:
                    n = c.execute("UPDATE invites SET used_by=? WHERE code_hash=? AND used_by IS NULL AND expires_at>?",
                                  (aid, self._ih(invite), now())).rowcount
                    if not n:
                        c.execute("ROLLBACK")
                        raise ApiError(403, "INVITE_REQUIRED", "That invite code was already used or has expired.")
                c.execute("INSERT INTO accounts VALUES(?,?,?)", (aid, username, now()))
                c.execute("COMMIT")
                return True
            except ApiError:
                raise
            except BaseException:
                c.execute("ROLLBACK")
                raise

    def release(self, aid: str):
        with self.lock, self.conn() as c:
            c.execute("DELETE FROM accounts WHERE id=?", (aid,))
            c.execute("UPDATE invites SET used_by=NULL WHERE used_by=?", (aid,))

    def rename(self, aid: str, username: str) -> bool:
        with self.lock, self.conn() as c:
            other = c.execute("SELECT id FROM accounts WHERE username=?", (username,)).fetchone()
            if other and other[0] != aid:
                return False
            c.execute("UPDATE accounts SET username=? WHERE id=?", (username, aid))
            return True

    def _ih(self, code: str) -> str:
        return hashlib.sha256(re.sub(r"[^A-Z0-9]", "", code.upper()).encode()).hexdigest()

    def invite_ok(self, code: str) -> bool:
        with self.conn() as c:
            return c.execute("SELECT 1 FROM invites WHERE code_hash=? AND used_by IS NULL AND expires_at>?",
                             (self._ih(code), now())).fetchone() is not None

    def new_invite(self, aid: str) -> tuple[str, str]:
        raw = "".join(secrets.choice(INVITE_ALPHABET) for _ in range(8))
        code = f"{raw[:4]}-{raw[4:]}"
        expires = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with self.lock, self.conn() as c:
            c.execute("DELETE FROM invites WHERE expires_at<=?", (now(),))
            c.execute("INSERT INTO invites VALUES(?,?,?,?,NULL)", (self._ih(code), aid, now(), expires))
        return code, expires


class _Closing:
    def __init__(self, c):
        self.c = c

    def __enter__(self):
        return self.c

    def __exit__(self, *exc):
        self.c.close()


# ----------------------------------------------------------------------------- models
# The access code never reaches the server. Each device stretches it (PBKDF2, salt from
# /auth/params) into an encryption half, which stays on the device, and an "auth" half,
# which is what these models carry. The recovery key yields its own auth half the same way.
class SetupIn(BaseModel):
    username: str | None = Field(default=None, max_length=40)
    invite: str | None = Field(default=None, max_length=40)
    code_auth: str = Field(min_length=32, max_length=256)
    recovery_auth: str = Field(min_length=32, max_length=256)
    vault: dict
    device_name: str = Field(min_length=1, max_length=80)
    platform: str = Field(default="unknown", max_length=20)


class LoginIn(BaseModel):
    username: str | None = Field(default=None, max_length=40)
    code_auth: str | None = Field(default=None, max_length=256)
    recovery_auth: str | None = Field(default=None, max_length=256)
    device_name: str = Field(min_length=1, max_length=80)
    platform: str = Field(default="unknown", max_length=20)


class CodeIn(BaseModel):
    code_auth: str = Field(min_length=32, max_length=256)
    vault: dict


class UsernameIn(BaseModel):
    username: str = Field(min_length=1, max_length=40)


class FolderIn(BaseModel):
    parent_id: str = ROOT_ID
    name: str


class PatchIn(BaseModel):
    name: str | None = None
    parent_id: str | None = None
    favorite: bool | None = None


class CommitIn(BaseModel):
    idempotency_key: str = Field(min_length=8, max_length=100)
    node_id: str | None = None
    parent_id: str = ROOT_ID
    name: str
    base_rev: str | None = None
    manifest: list[str] = Field(max_length=200_000)
    size: int = Field(ge=0)
    file_hash: str


class MissingIn(BaseModel):
    ids: list[str] = Field(max_length=10_000)


class ResolveIn(BaseModel):
    action: str = Field(pattern="^(keep_both|discard_copy)$")


# ----------------------------------------------------------------------------- helpers
def clean_name(name: str) -> str:
    name = (name or "").strip()
    if not name or name in (".", "..") or len(name) > 255 or BAD_NAME.search(name):
        raise ApiError(400, "NAME_INVALID", f"'{name}' is not a valid file or folder name")
    if name.split(".")[0].lower() in RESERVED or name.endswith("."):
        raise ApiError(400, "NAME_INVALID", f"'{name}' is reserved on some operating systems")
    return name


def split_ext(name: str) -> tuple[str, str]:
    i = name.rfind(".")
    return (name[:i], name[i:]) if i > 0 else (name, "")


def unique_name(c, parent_id: str, name: str, exclude_id: str | None = None) -> str:
    """Return `name`, or `name (2).ext`… if a live sibling already uses it (case-insensitive)."""
    taken = {
        r["n"]
        for r in c.execute(
            "SELECT lower(name) n FROM nodes WHERE parent_id=? AND deleted_at IS NULL AND id IS NOT ?",
            (parent_id, exclude_id),
        )
    }
    if name.lower() not in taken:
        return name
    stem, ext = split_ext(name)
    i = 2
    while f"{stem} ({i}){ext}".lower() in taken:
        i += 1
    return f"{stem} ({i}){ext}"


def get_node(c, node_id: str):
    row = c.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    if not row:
        raise ApiError(404, "FILE_NOT_FOUND", "No such file or folder")
    return row


def live_folder(c, folder_id: str):
    row = get_node(c, folder_id)
    if row["kind"] != "folder" or row["deleted_at"]:
        raise ApiError(404, "FILE_NOT_FOUND", "Destination folder does not exist")
    return row


def node_out(c, row) -> dict:
    d = {k: row[k] for k in row.keys()}
    d["favorite"] = bool(d["favorite"])
    if row["kind"] == "file" and row["rev_id"]:
        rev = c.execute("SELECT manifest,file_hash FROM revisions WHERE id=?", (row["rev_id"],)).fetchone()
        d["manifest"] = manifest_of(rev)
        d["file_hash"] = rev["file_hash"] if rev else None
    return d


def descendants(c, node_id: str, include_deleted: bool = False) -> list:
    out, stack = [], [node_id]
    while stack:
        pid = stack.pop()
        q = "SELECT * FROM nodes WHERE parent_id=?" + ("" if include_deleted else " AND deleted_at IS NULL")
        for r in c.execute(q, (pid,)):
            out.append(r)
            if r["kind"] == "folder":
                stack.append(r["id"])
    return out


def device_name(c, device_id: str | None) -> str:
    if not device_id:
        return "unknown device"
    r = c.execute("SELECT name FROM devices WHERE id=?", (device_id,)).fetchone()
    return r["name"] if r else "unknown device"


def restore_ancestors(c, node_id: str, device_id: str):
    row = get_node(c, node_id)
    parent = row["parent_id"]
    while parent and parent != ROOT_ID:
        p = get_node(c, parent)
        if p["deleted_at"]:
            name = unique_name(c, p["parent_id"], p["name"], p["id"])
            c.execute("UPDATE nodes SET deleted_at=NULL, name=?, updated_at=? WHERE id=?", (name, now(), p["id"]))
            bump(c, p["id"], "restore", device_id)
        parent = p["parent_id"]


def idem_get(c, device_id: str, key: str | None):
    if not key:
        return None
    r = c.execute("SELECT response FROM idempotency WHERE device_id=? AND key=?", (device_id, key)).fetchone()
    return json.loads(r["response"]) if r else None


def idem_put(c, device_id: str, key: str | None, response: dict):
    if key:
        c.execute(
            "INSERT OR REPLACE INTO idempotency(device_id,key,response,created_at) VALUES(?,?,?,?)",
            (device_id, key, json.dumps(response), now()),
        )


# ----------------------------------------------------------------------------- app factory
def create_app(data_dir: str | os.PathLike | None = None) -> FastAPI:
    data = Path(data_dir or os.environ.get("ONESPACE_DATA", "./data")).resolve()
    blobs = data / "blobs"
    blobs.mkdir(parents=True, exist_ok=True)
    db = Database(data / "onespace.db")  # the first account lives at the top of the data folder
    reg = Registry(data / "accounts.db", db)
    opened: dict[str, tuple[Database, Path]] = {"": (db, blobs)}
    allow_remote_setup = os.environ.get("ONESPACE_ALLOW_REMOTE_SETUP") == "1"
    failures: dict[str, deque] = defaultdict(deque)

    kwargs: dict = {}
    if "telemetry" in inspect.signature(FastAPI.__init__).parameters:
        kwargs["telemetry"] = {"tracing": False, "metrics": False, "logs": False}  # we log JSON lines ourselves
    app = FastAPI(title="OneSpace", version="1.1", docs_url=f"{API}/docs", openapi_url=f"{API}/openapi.json", **kwargs)
    app.state.db, app.state.data, app.state.blobs, app.state.registry = db, data, blobs, reg

    def blob_path(dev: dict, cid: str) -> Path:
        return dev["blobs"] / cid[:2] / cid

    # --------------------------------------------------------------- middleware & errors
    @app.middleware("http")
    async def request_context(request: Request, call_next):
        rid = request.headers.get("x-request-id") or uuid.uuid4().hex[:16]
        start = time.perf_counter()
        response = await call_next(request)
        response.headers["X-Request-ID"] = rid
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        if not request.url.path.startswith(API):
            # App files always revalidate (cheap 304 via ETag) so updates reach every browser at once.
            response.headers.setdefault("Cache-Control", "no-cache")
            response.headers["Content-Security-Policy"] = (
                "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; "
                "frame-src 'self' blob:; object-src 'self' blob:; style-src 'self' 'unsafe-inline'"
            )
        if request.url.path != f"{API}/sync/wait":
            log.info(json.dumps({
                "rid": rid, "method": request.method, "path": request.url.path,
                "status": response.status_code, "ms": round((time.perf_counter() - start) * 1000, 1),
            }))
        return response

    @app.exception_handler(ApiError)
    async def api_error(_: Request, e: ApiError):
        return err_response(e.status, e.code, e.message, e.extra)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, e: RequestValidationError):
        return err_response(422, "VALIDATION_FAILED", "Request is invalid", {"details": json.loads(json.dumps(e.errors(), default=str))})

    # --------------------------------------------------------------- accounts & auth
    # Each account has its own database and blob folder, so accounts never see each other's
    # files, devices or activity. Tokens carry the account id ("<id>~<secret>"); the first
    # account's tokens have no prefix, so devices signed in before accounts existed keep working.
    def account(aid: str) -> tuple[Database, Path]:
        if aid not in opened:
            if not AID.match(aid):
                raise ApiError(401, "AUTHENTICATION_FAILED", "Sign in required")
            home = data / "accounts" / aid
            (home / "blobs").mkdir(parents=True, exist_ok=True)
            opened[aid] = (Database(home / "onespace.db"), home / "blobs")
        return opened[aid]

    def current_device(request: Request) -> dict:
        auth = request.headers.get("authorization", "")
        if not auth.lower().startswith("bearer "):
            raise ApiError(401, "AUTHENTICATION_FAILED", "Sign in required")
        token = auth[7:].strip()
        aid = token.split("~", 1)[0] if "~" in token else ""
        if not reg.exists(aid):
            raise ApiError(401, "AUTHENTICATION_FAILED", "Sign in required")
        adb, ablobs = account(aid)
        th = token_hash(token)
        with adb.read() as c:
            row = c.execute("SELECT * FROM devices WHERE token_hash=?", (th,)).fetchone()
        if not row:
            raise ApiError(401, "AUTHENTICATION_FAILED", "Sign in required")
        if row["revoked_at"]:
            raise ApiError(401, "DEVICE_REVOKED", "This device has been removed from your OneSpace")
        last = row["last_seen_at"]
        if not last or last[:16] != now()[:16]:  # at most one write per minute
            with adb.write() as c:
                c.execute("UPDATE devices SET last_seen_at=? WHERE id=?", (now(), row["id"]))
        return {**dict(row), "account": aid, "db": adb, "blobs": ablobs}

    Dev = Depends(current_device)

    def register_device(aid: str, c, name: str, platform: str) -> dict:
        secret = secrets.token_urlsafe(32)
        token = f"{aid}~{secret}" if aid else secret
        did = str(uuid.uuid4())
        c.execute(
            "INSERT INTO devices(id,name,platform,token_hash,created_at,last_seen_at) VALUES(?,?,?,?,?,?)",
            (did, name.strip(), platform.lower(), token_hash(token), now(), now()),
        )
        return {"device_id": did, "token": token, "device_name": name.strip(), "username": reg.username(aid)}

    def rate_limit(ip: str):
        q = failures[ip]
        cutoff = time.time() - 300
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= 10:
            raise ApiError(429, "RATE_LIMITED", "Too many failed sign-in attempts. Try again in a few minutes.")

    def is_local(request: Request) -> bool:
        return (request.client.host if request.client else "") in LOCAL_HOSTS

    def find_account(username: str | None) -> str | None:
        """Account id for a username; no username means the first account (older apps send none)."""
        if username is None or not username.strip():
            return "" if reg.exists("") else None
        return reg.lookup(username)

    @app.get(f"{API}/healthz")
    def healthz():
        with db.read() as c:
            c.execute("SELECT 1").fetchone()
        return {"ok": True, "time": now()}

    @app.get(f"{API}/setup/status")
    def setup_status(request: Request):
        initialized = reg.exists("")
        return {"initialized": initialized, "accounts": reg.count(),
                "invite_needed": initialized and not (is_local(request) or allow_remote_setup)}

    @app.post(f"{API}/setup")
    def setup(body: SetupIn, request: Request):
        """Create an account. The first one must be made on the server machine; later ones
        need either the server machine or an invite code from someone who already has an account."""
        if len(json.dumps(body.vault)) > 8192:
            raise ApiError(400, "VALIDATION_FAILED", "Vault metadata too large")
        local = is_local(request) or allow_remote_setup
        first = not reg.exists("")
        if first and not local:
            raise ApiError(403, "PERMISSION_DENIED", "First-time setup must be done on the server machine (http://localhost)")
        if not first and body.username is None:
            raise ApiError(409, "ALREADY_INITIALIZED", "OneSpace is already set up")
        username = clean_username(body.username if body.username is not None else "main")
        ip = request.client.host if request.client else "?"
        if not first and not local:
            rate_limit(ip)
            if not body.invite or not reg.invite_ok(body.invite):
                failures[ip].append(time.time())
                raise ApiError(403, "INVITE_REQUIRED", "That invite code is not valid. Ask someone with an account to make a new one in Settings.")
        code_hash, rec_hash = hash_password(body.code_auth), hash_password(body.recovery_auth)
        aid = "" if first else secrets.token_hex(6)
        if not reg.claim(aid, username, None if local else body.invite):
            raise ApiError(409, "USERNAME_TAKEN", f"The username '{username}' is already taken. Choose another.")
        try:
            adb, _ = account(aid)
            with adb.write() as c:
                if c.execute("SELECT 1 FROM owner").fetchone():
                    raise ApiError(409, "ALREADY_INITIALIZED", "OneSpace is already set up")
                c.execute(
                    "INSERT INTO owner(id,password_hash,recovery_hash,vault,created_at) VALUES(1,?,?,?,?)",
                    (code_hash, rec_hash, json.dumps(body.vault), now()),
                )
                return {**register_device(aid, c, body.device_name, body.platform), "vault": body.vault}
        except BaseException:
            reg.release(aid)
            raise

    @app.get(f"{API}/auth/params")
    def auth_params(username: str | None = Query(default=None, max_length=40)):
        """Public: the salt each device needs to turn the access code into its two halves.
        Unknown usernames get a stable made-up salt, so this does not reveal who has an account."""
        aid = find_account(username)
        if aid is None and (username is None or not username.strip()):
            raise ApiError(409, "NOT_INITIALIZED", "OneSpace is not set up yet")
        if aid is None:
            fake = hmac.new(reg.secret, username.strip().lower().encode(), "sha256").digest()[:16]
            return {"salt": base64.b64encode(fake).decode(), "iterations": 600000}
        with account(aid)[0].read() as c:
            row = c.execute("SELECT vault FROM owner").fetchone()
        kdf = json.loads(row["vault"])["kdf"]
        return {"salt": kdf["salt"], "iterations": kdf["iterations"]}

    @app.post(f"{API}/auth/login")
    def login(body: LoginIn, request: Request):
        ip = request.client.host if request.client else "?"
        rate_limit(ip)
        aid = find_account(body.username)
        owner = None
        if aid is not None:
            with account(aid)[0].read() as c:
                owner = c.execute("SELECT * FROM owner").fetchone()
        ok = bool(owner) and (
            (body.code_auth and verify_password(body.code_auth, owner["password_hash"]))
            or (body.recovery_auth and owner["recovery_hash"] and verify_password(body.recovery_auth, owner["recovery_hash"]))
        )
        if not owner:
            verify_password("x", DUMMY_HASH)  # same work as a real check
        if not ok:
            failures[ip].append(time.time())
            raise ApiError(401, "AUTHENTICATION_FAILED", "That username or code is not correct")
        with account(aid)[0].write() as c:
            return {**register_device(aid, c, body.device_name, body.platform), "vault": json.loads(owner["vault"])}

    @app.post(f"{API}/auth/logout")
    def logout(dev=Dev):
        with dev["db"].write() as c:
            c.execute("UPDATE devices SET revoked_at=? WHERE id=?", (now(), dev["id"]))
        return {"ok": True}

    @app.get(f"{API}/auth/me")
    def me(dev=Dev):
        return {"device_id": dev["id"], "device_name": dev["name"], "platform": dev["platform"],
                "username": reg.username(dev["account"])}

    @app.get(f"{API}/vault")
    def get_vault(dev=Dev):
        with dev["db"].read() as c:
            return json.loads(c.execute("SELECT vault FROM owner").fetchone()["vault"])

    @app.put(f"{API}/auth/code")
    def change_code(body: CodeIn, dev=Dev):
        """Set a new access code: new auth hash plus the key envelope re-wrapped under it."""
        if len(json.dumps(body.vault)) > 8192:
            raise ApiError(400, "VALIDATION_FAILED", "Vault metadata too large")
        code_hash = hash_password(body.code_auth)
        with dev["db"].write() as c:
            c.execute("UPDATE owner SET password_hash=?, vault=?", (code_hash, json.dumps(body.vault)))
        return {"ok": True}

    @app.put(f"{API}/account/username")
    def rename_account(body: UsernameIn, dev=Dev):
        username = clean_username(body.username)
        if not reg.rename(dev["account"], username):
            raise ApiError(409, "USERNAME_TAKEN", f"The username '{username}' is already taken. Choose another.")
        return {"username": username}

    @app.post(f"{API}/account/invites")
    def make_invite(dev=Dev):
        """A one-time code that lets someone create their own account here from another device."""
        code, expires = reg.new_invite(dev["account"])
        return {"code": code, "expires_at": expires}

    # --------------------------------------------------------------- devices
    @app.get(f"{API}/devices")
    def list_devices(dev=Dev):
        with dev["db"].read() as c:
            rows = c.execute(
                "SELECT id,name,platform,created_at,last_seen_at,revoked_at FROM devices ORDER BY revoked_at IS NOT NULL, last_seen_at DESC"
            ).fetchall()
        return {"current": dev["id"], "devices": [dict(r) for r in rows]}

    @app.delete(f"{API}/devices/{{device_id}}")
    def revoke_device(device_id: str, dev=Dev):
        with dev["db"].write() as c:
            if not c.execute("SELECT 1 FROM devices WHERE id=?", (device_id,)).fetchone():
                raise ApiError(404, "FILE_NOT_FOUND", "No such device")
            c.execute("UPDATE devices SET revoked_at=COALESCE(revoked_at,?) WHERE id=?", (now(), device_id))
        return {"ok": True}

    # --------------------------------------------------------------- tree
    @app.get(f"{API}/nodes/{{node_id}}")
    def read_node(node_id: str, dev=Dev):
        with dev["db"].read() as c:
            return node_out(c, get_node(c, node_id))

    @app.get(f"{API}/nodes/{{node_id}}/children")
    def children(node_id: str, dev=Dev):
        with dev["db"].read() as c:
            live_folder(c, node_id)
            rows = c.execute(
                "SELECT * FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY kind DESC, lower(name)",
                (node_id,),
            ).fetchall()
            return {"items": [node_out(c, r) for r in rows]}

    @app.get(f"{API}/nodes/{{node_id}}/path")
    def node_path(node_id: str, dev=Dev):
        with dev["db"].read() as c:
            chain, cur = [], get_node(c, node_id)
            while cur:
                chain.append({"id": cur["id"], "name": cur["name"] or "My Files"})
                cur = get_node(c, cur["parent_id"]) if cur["parent_id"] else None
            return {"path": list(reversed(chain))}

    @app.post(f"{API}/folders")
    def create_folder(body: FolderIn, dev=Dev):
        """Create a folder, or return the existing live folder with that name (safe to repeat)."""
        name = clean_name(body.name)
        with dev["db"].write() as c:
            live_folder(c, body.parent_id)
            existing = c.execute(
                "SELECT * FROM nodes WHERE parent_id=? AND lower(name)=lower(?) AND kind='folder' AND deleted_at IS NULL",
                (body.parent_id, name),
            ).fetchone()
            if existing:
                return {**node_out(c, existing), "existed": True}
            fid, t = str(uuid.uuid4()), now()
            c.execute(
                "INSERT INTO nodes(id,parent_id,kind,name,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                (fid, body.parent_id, "folder", unique_name(c, body.parent_id, name), t, t),
            )
            bump(c, fid, "create", dev["id"])
            return node_out(c, get_node(c, fid))

    @app.patch(f"{API}/nodes/{{node_id}}")
    def patch_node(node_id: str, body: PatchIn, dev=Dev):
        if node_id == ROOT_ID:
            raise ApiError(400, "PERMISSION_DENIED", "The root folder cannot be changed")
        with dev["db"].write() as c:
            row = get_node(c, node_id)
            if row["deleted_at"]:
                raise ApiError(404, "FILE_NOT_FOUND", "This item is in the trash")
            parent = row["parent_id"]
            name = row["name"]
            ops = []
            if body.parent_id is not None and body.parent_id != parent:
                live_folder(c, body.parent_id)
                if row["kind"] == "folder":
                    anc = body.parent_id
                    while anc:
                        if anc == node_id:
                            raise ApiError(400, "VALIDATION_FAILED", "A folder cannot be moved inside itself")
                        anc = get_node(c, anc)["parent_id"]
                parent = body.parent_id
                ops.append("move")
            if body.name is not None and clean_name(body.name) != name:
                name = clean_name(body.name)
                ops.append("rename")
            if ops:
                name = unique_name(c, parent, name, node_id)
                c.execute("UPDATE nodes SET parent_id=?, name=?, updated_at=? WHERE id=?", (parent, name, now(), node_id))
            if body.favorite is not None and bool(row["favorite"]) != body.favorite:
                c.execute("UPDATE nodes SET favorite=? WHERE id=?", (int(body.favorite), node_id))
                ops.append("favorite")
            if ops:
                bump(c, node_id, ops[0], dev["id"])
            return node_out(c, get_node(c, node_id))

    @app.delete(f"{API}/nodes/{{node_id}}")
    def delete_node(node_id: str, base_rev: str | None = None, dev=Dev):
        if node_id == ROOT_ID:
            raise ApiError(400, "PERMISSION_DENIED", "The root folder cannot be deleted")
        with dev["db"].write() as c:
            row = get_node(c, node_id)
            if row["deleted_at"]:
                return {"ok": True, "already_deleted": True}
            if row["kind"] == "file" and base_rev and base_rev != row["rev_id"]:
                raise ApiError(409, "REVISION_CONFLICT", "This file was changed on another device; it was kept",
                               current_rev=row["rev_id"])
            t = now()
            targets = [row] + (descendants(c, node_id) if row["kind"] == "folder" else [])
            for r in targets:
                c.execute("UPDATE nodes SET deleted_at=?, updated_at=? WHERE id=?", (t, t, r["id"]))
                bump(c, r["id"], "delete", dev["id"])
        return {"ok": True}

    @app.post(f"{API}/nodes/{{node_id}}/restore")
    def restore_node(node_id: str, dev=Dev):
        with dev["db"].write() as c:
            row = get_node(c, node_id)
            if not row["deleted_at"]:
                return node_out(c, row)
            restore_ancestors(c, node_id, dev["id"])
            stamp = row["deleted_at"]
            targets = [row] + ([r for r in descendants(c, node_id, True) if r["deleted_at"] == stamp]
                               if row["kind"] == "folder" else [])
            for r in targets:
                name = unique_name(c, r["parent_id"], r["name"], r["id"]) if r["id"] == node_id else r["name"]
                c.execute("UPDATE nodes SET deleted_at=NULL, name=?, updated_at=? WHERE id=?", (name, now(), r["id"]))
                bump(c, r["id"], "restore", dev["id"])
            return node_out(c, get_node(c, node_id))

    # --------------------------------------------------------------- content
    @app.post(f"{API}/chunks/missing")
    def missing_chunks(body: MissingIn, dev=Dev):
        ids = list(dict.fromkeys(body.ids))
        with dev["db"].read() as c:
            have = set()
            for i in range(0, len(ids), 500):
                part = ids[i:i + 500]
                q = f"SELECT id FROM chunks WHERE id IN ({','.join('?' * len(part))})"
                have.update(r["id"] for r in c.execute(q, part))
        return {"missing": [i for i in ids if i not in have]}

    @app.put(f"{API}/chunks/{{chunk_id}}")
    async def put_chunk(chunk_id: str, request: Request, dev=Dev):
        if not HEX64.match(chunk_id):
            raise ApiError(400, "VALIDATION_FAILED", "Bad chunk id")
        declared = (request.headers.get("x-content-sha256") or "").lower()
        data = await request.body()
        if len(data) > MAX_CHUNK_BLOB or len(data) < 28:
            raise ApiError(413, "VALIDATION_FAILED", "Chunk has an invalid size")
        digest = hashlib.sha256(data).hexdigest()
        if digest != declared:
            raise ApiError(400, "CONTENT_INTEGRITY_FAILED", "Chunk was damaged in transit; retry")
        path = blob_path(dev, chunk_id)
        path.parent.mkdir(exist_ok=True)
        if not path.exists():
            tmp = path.with_suffix(f".tmp{secrets.token_hex(4)}")
            with open(tmp, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        with dev["db"].write() as c:
            c.execute(
                "INSERT OR IGNORE INTO chunks(id,size,sha256,created_at) VALUES(?,?,?,?)",
                (chunk_id, len(data), digest, now()),
            )
        return {"ok": True}

    @app.get(f"{API}/chunks/{{chunk_id}}")
    def get_chunk(chunk_id: str, dev=Dev):
        if not HEX64.match(chunk_id):
            raise ApiError(400, "VALIDATION_FAILED", "Bad chunk id")
        with dev["db"].read() as c:
            row = c.execute("SELECT sha256 FROM chunks WHERE id=?", (chunk_id,)).fetchone()
        path = blob_path(dev, chunk_id)
        if not row or not path.exists():
            raise ApiError(404, "FILE_NOT_FOUND", "Content not found")
        return FileResponse(path, media_type="application/octet-stream",
                            headers={"X-Content-SHA256": row["sha256"], "Cache-Control": "private, max-age=31536000, immutable"})

    @app.post(f"{API}/files/commit")
    def commit(body: CommitIn, dev=Dev):
        name = clean_name(body.name)
        if not all(HEX64.match(x) for x in body.manifest) or not HEX64.match(body.file_hash):
            raise ApiError(400, "VALIDATION_FAILED", "Bad manifest")
        with dev["db"].write() as c:
            cached = idem_get(c, dev["id"], body.idempotency_key)
            if cached:
                return cached
            uniq = list(dict.fromkeys(body.manifest))
            have = set()
            for i in range(0, len(uniq), 500):
                part = uniq[i:i + 500]
                have.update(r["id"] for r in c.execute(
                    f"SELECT id FROM chunks WHERE id IN ({','.join('?' * len(part))})", part))
            missing = [x for x in uniq if x not in have]
            if missing:
                raise ApiError(409, "UPLOAD_INCOMPLETE", "Some content has not been uploaded yet", missing=missing)

            t = now()

            def new_revision(node_id: str, parent_rev: str | None) -> str:
                rid = str(uuid.uuid4())
                c.execute(
                    "INSERT INTO revisions(id,node_id,parent_rev,manifest,size,file_hash,device_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,0)",
                    (rid, node_id, parent_rev, json.dumps(body.manifest), body.size, body.file_hash, dev["id"], t),
                )
                c.execute("UPDATE nodes SET rev_id=?, size=?, updated_at=? WHERE id=?", (rid, body.size, t, node_id))
                return rid

            def create_file(parent_id: str, fname: str, conflict_of: str | None = None) -> str:
                nid = str(uuid.uuid4())
                c.execute(
                    "INSERT INTO nodes(id,parent_id,kind,name,conflict_of,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
                    (nid, parent_id, "file", unique_name(c, parent_id, fname), conflict_of, t, t),
                )
                return nid

            node = c.execute("SELECT * FROM nodes WHERE id=?", (body.node_id,)).fetchone() if body.node_id else None
            if body.node_id and (not node or node["kind"] != "file"):
                raise ApiError(404, "FILE_NOT_FOUND", "File no longer exists; upload it as a new file")

            if node is None:
                live_folder(c, body.parent_id)
                nid = create_file(body.parent_id, name)
                rid = new_revision(nid, None)
                status = "created"
            elif node["deleted_at"]:
                # Edit beats delete: bring the file back with the new content.
                nid = node["id"]
                restore_ancestors(c, nid, dev["id"])
                c.execute("UPDATE nodes SET deleted_at=NULL, name=? WHERE id=?",
                          (unique_name(c, node["parent_id"], node["name"], nid), nid))
                rid = new_revision(nid, node["rev_id"])
                status = "restored"
            elif body.base_rev == node["rev_id"]:
                nid, rid, status = node["id"], new_revision(node["id"], node["rev_id"]), "updated"
            else:
                cur = c.execute("SELECT file_hash FROM revisions WHERE id=?", (node["rev_id"],)).fetchone()
                if cur and cur["file_hash"] == body.file_hash:
                    nid, rid, status = node["id"], node["rev_id"], "unchanged"
                else:
                    # Concurrent edit: never overwrite. Keep the incoming version as a sibling copy.
                    stem, ext = split_ext(node["name"])
                    who = re.sub(r'[\x00-\x1f<>:"/\\|?*]', "", device_name(c, dev["id"]))[:40] or "device"
                    cname = f"{stem} (conflict from {who} {t[:10]}){ext}"
                    nid = create_file(node["parent_id"], cname, conflict_of=node["id"])
                    rid = new_revision(nid, body.base_rev)
                    status = "conflict"
            if status != "unchanged":
                seq = bump(c, nid, "update" if status == "updated" else status, dev["id"])
                c.execute("UPDATE revisions SET seq=? WHERE id=?", (seq, rid))
            resp = {"status": status, "rev_id": rid, "node": node_out(c, get_node(c, nid))}
            if status == "conflict":
                resp["original"] = node_out(c, get_node(c, node["id"]))
            idem_put(c, dev["id"], body.idempotency_key, resp)
            return resp

    # --------------------------------------------------------------- revisions
    @app.get(f"{API}/nodes/{{node_id}}/revisions")
    def revisions(node_id: str, dev=Dev):
        with dev["db"].read() as c:
            node = get_node(c, node_id)
            rows = c.execute(
                "SELECT r.id,r.parent_rev,r.size,r.file_hash,r.manifest,r.created_at,r.seq,r.device_id,d.name device_name "
                "FROM revisions r LEFT JOIN devices d ON d.id=r.device_id WHERE node_id=? ORDER BY r.created_at DESC, r.seq DESC",
                (node_id,),
            ).fetchall()
            return {"current": node["rev_id"],
                    "revisions": [{**dict(r), "manifest": manifest_of(r)} for r in rows]}

    @app.post(f"{API}/nodes/{{node_id}}/revisions/{{rev_id}}/restore")
    def restore_revision(node_id: str, rev_id: str, dev=Dev):
        with dev["db"].write() as c:
            node = get_node(c, node_id)
            old = c.execute("SELECT * FROM revisions WHERE id=? AND node_id=?", (rev_id, node_id)).fetchone()
            if not old:
                raise ApiError(404, "FILE_NOT_FOUND", "No such version")
            if node["deleted_at"]:
                restore_ancestors(c, node_id, dev["id"])
                c.execute("UPDATE nodes SET deleted_at=NULL, name=? WHERE id=?",
                          (unique_name(c, node["parent_id"], node["name"], node_id), node_id))
            rid, t = str(uuid.uuid4()), now()
            c.execute(
                "INSERT INTO revisions(id,node_id,parent_rev,manifest,size,file_hash,device_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,0)",
                (rid, node_id, node["rev_id"], old["manifest"], old["size"], old["file_hash"], dev["id"], t),
            )
            c.execute("UPDATE nodes SET rev_id=?, size=?, updated_at=? WHERE id=?", (rid, old["size"], t, node_id))
            seq = bump(c, node_id, "update", dev["id"])
            c.execute("UPDATE revisions SET seq=? WHERE id=?", (seq, rid))
            return node_out(c, get_node(c, node_id))

    # --------------------------------------------------------------- views
    def listing(dev, sql: str, args=()) -> dict:
        with dev["db"].read() as c:
            return {"items": [node_out(c, r) for r in c.execute(sql, args).fetchall()]}

    @app.get(f"{API}/recent")
    def recent(dev=Dev):
        return listing(dev, "SELECT * FROM nodes WHERE kind='file' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 50")

    @app.get(f"{API}/favorites")
    def favorites(dev=Dev):
        return listing(dev, "SELECT * FROM nodes WHERE favorite=1 AND deleted_at IS NULL ORDER BY kind DESC, lower(name)")

    @app.get(f"{API}/search")
    def search(q: str = Query(min_length=1, max_length=100), dev=Dev):
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        return listing(dev,
            "SELECT * FROM nodes WHERE name LIKE ? ESCAPE '\\' AND deleted_at IS NULL AND id!='root' "
            "ORDER BY kind DESC, lower(name) LIMIT 200", (like,))

    @app.get(f"{API}/trash")
    def trash(dev=Dev):
        # Only top-level deleted items (a deleted folder shows once, not every file inside it).
        return listing(dev,
            "SELECT n.* FROM nodes n LEFT JOIN nodes p ON p.id=n.parent_id "
            "WHERE n.deleted_at IS NOT NULL AND (p.deleted_at IS NULL OR p.deleted_at != n.deleted_at) "
            "ORDER BY n.deleted_at DESC LIMIT 500")

    @app.get(f"{API}/conflicts")
    def conflicts(dev=Dev):
        return listing(dev, "SELECT * FROM nodes WHERE conflict_of IS NOT NULL AND deleted_at IS NULL ORDER BY updated_at DESC")

    @app.post(f"{API}/conflicts/{{node_id}}/resolve")
    def resolve_conflict(node_id: str, body: ResolveIn, dev=Dev):
        with dev["db"].write() as c:
            row = get_node(c, node_id)
            if not row["conflict_of"]:
                raise ApiError(400, "VALIDATION_FAILED", "This file is not a conflict copy")
            c.execute("UPDATE nodes SET conflict_of=NULL WHERE id=?", (node_id,))
            if body.action == "discard_copy":
                c.execute("UPDATE nodes SET deleted_at=?, updated_at=? WHERE id=?", (now(), now(), node_id))
                bump(c, node_id, "delete", dev["id"])
            else:
                bump(c, node_id, "resolve", dev["id"])
        return {"ok": True}

    @app.get(f"{API}/activity")
    def activity(limit: int = Query(100, ge=1, le=500), dev=Dev):
        with dev["db"].read() as c:
            rows = c.execute(
                "SELECT ch.seq, ch.op, ch.at, ch.node_id, n.name, n.kind, d.name device_name FROM changes ch "
                "LEFT JOIN nodes n ON n.id=ch.node_id LEFT JOIN devices d ON d.id=ch.device_id "
                "ORDER BY ch.seq DESC LIMIT ?", (limit,)).fetchall()
            return {"items": [dict(r) for r in rows]}

    @app.get(f"{API}/storage/usage")
    def usage(dev=Dev):
        with dev["db"].read() as c:
            stored = c.execute("SELECT COALESCE(SUM(size),0) s, COUNT(*) n FROM chunks").fetchone()
            live = c.execute(
                "SELECT COALESCE(SUM(size),0) s, COUNT(*) n FROM nodes WHERE kind='file' AND deleted_at IS NULL").fetchone()
            folders = c.execute("SELECT COUNT(*) n FROM nodes WHERE kind='folder' AND deleted_at IS NULL AND id!='root'").fetchone()
            trashed = c.execute("SELECT COALESCE(SUM(size),0) s, COUNT(*) n FROM nodes WHERE kind='file' AND deleted_at IS NOT NULL").fetchone()
            revs = c.execute("SELECT COUNT(*) n FROM revisions").fetchone()
            devices = c.execute("SELECT COUNT(*) n FROM devices WHERE revoked_at IS NULL").fetchone()
        try:
            import shutil
            disk = shutil.disk_usage(data)
            disk_info = {"total": disk.total, "free": disk.free}
        except OSError:
            disk_info = None
        return {
            "stored_bytes": stored["s"], "chunks": stored["n"],
            "files": live["n"], "file_bytes": live["s"], "folders": folders["n"],
            "trash_files": trashed["n"], "trash_bytes": trashed["s"],
            "revisions": revs["n"], "active_devices": devices["n"], "disk": disk_info,
        }

    @app.post(f"{API}/trash/purge")
    def purge(older_than_days: int = Query(30, ge=0, le=3650), dev=Dev):
        cutoff = (datetime.now(timezone.utc) - timedelta(days=older_than_days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        with dev["db"].write() as c:
            victims = [r["id"] for r in c.execute(
                "SELECT id FROM nodes WHERE deleted_at IS NOT NULL AND deleted_at <= ? AND id != 'root' ORDER BY kind", (cutoff,))]
            # Never purge a folder that still contains live items.
            victims = [v for v in victims if not c.execute(
                "SELECT 1 FROM nodes WHERE parent_id=? AND deleted_at IS NULL", (v,)).fetchone()]
            for v in victims:
                c.execute("DELETE FROM revisions WHERE node_id=?", (v,))
                c.execute("UPDATE nodes SET parent_id=NULL WHERE parent_id=?", (v,))
            for v in victims:
                c.execute("DELETE FROM nodes WHERE id=?", (v,))
            referenced = set()
            for r in c.execute("SELECT manifest FROM revisions"):
                referenced.update(json.loads(r["manifest"]))
            orphans = [r["id"] for r in c.execute("SELECT id FROM chunks") if r["id"] not in referenced]
            for o in orphans:
                c.execute("DELETE FROM chunks WHERE id=?", (o,))
        for o in orphans:
            try:
                blob_path(dev, o).unlink()
            except FileNotFoundError:
                pass
        return {"purged_items": len(victims), "freed_chunks": len(orphans)}

    # --------------------------------------------------------------- sync
    def max_seq(c) -> int:
        return c.execute("SELECT COALESCE(MAX(seq),0) m FROM changes").fetchone()["m"]

    @app.get(f"{API}/sync/changes")
    def sync_changes(cursor: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=2000), dev=Dev):
        with dev["db"].read() as c:
            rows = c.execute("SELECT * FROM nodes WHERE seq > ? ORDER BY seq LIMIT ?", (cursor, limit)).fetchall()
            items = [node_out(c, r) for r in rows]
            has_more = len(rows) == limit
            nxt = rows[-1]["seq"] if rows else cursor
            if not has_more:
                nxt = max(nxt, max_seq(c))
        return {"items": items, "cursor": nxt, "has_more": has_more}

    @app.get(f"{API}/sync/wait")
    async def sync_wait(cursor: int = Query(0, ge=0), timeout: float = Query(25, ge=0, le=55), dev=Dev):
        deadline = time.monotonic() + timeout
        while True:
            with dev["db"].read() as c:
                m = max_seq(c)
            if m > cursor or time.monotonic() >= deadline:
                return {"changed": m > cursor, "cursor": m}
            await asyncio.sleep(0.5)

    # --------------------------------------------------------------- web app
    web_dir = Path(__file__).parent / "web"

    @app.get("/sw.js")
    def service_worker():
        return FileResponse(web_dir / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})

    @app.get("/iphone.mobileconfig")
    def iphone_profile():
        from .lan_cert import lan_url, mobileconfig
        body = mobileconfig(data, lan_url(data, os.environ.get("ONESPACE_LAN_PORT")))
        if body is None:
            raise ApiError(404, "FILE_NOT_FOUND", "HTTPS for phones is off. Start the server with --lan-https.")
        return Response(body, media_type="application/x-apple-aspen-config",
                        headers={"Content-Disposition": 'attachment; filename="OneSpace-iPhone.mobileconfig"'})

    @app.get(f"{API}/lan")
    def lan_info():
        """Where phones on the same Wi-Fi can reach this server (null when HTTPS for phones is off)."""
        from .lan_cert import lan_url
        url = lan_url(data, os.environ.get("ONESPACE_LAN_PORT"))
        sp = os.environ.get("ONESPACE_SETUP_PORT")
        return {"url": url, "setup": f"http://{url.split('//')[1].rsplit(':', 1)[0]}:{sp}" if url and sp else None}

    def setup_link():
        url = lan_info()["setup"]
        return url

    @app.get("/connect/qr.svg")
    def connect_qr():
        from .qr import svg
        url = setup_link()
        if not url:
            raise ApiError(404, "FILE_NOT_FOUND", "Phone access is off. Start the server with --lan-https.")
        return Response(svg(url), media_type="image/svg+xml", headers={"Cache-Control": "no-store"})

    @app.get("/connect", response_class=HTMLResponse)
    def connect_page():
        """Shown on the laptop after install: scan the QR code with a phone to add the OneSpace app."""
        import html as _html
        url = setup_link()
        if url:
            e = _html.escape(url)
            body = (f"<img class='qr' src='/connect/qr.svg' alt='QR code for {e}'>"
                    f"<p class='link'>{e}</p>"
                    "<ol><li>Connect the phone to the <b>same Wi-Fi</b> as this laptop.</li>"
                    "<li>Open the <b>Camera</b> and point it at the code, then tap the link that pops up. "
                    "(Or send yourself the link above on WhatsApp and tap it.)</li>"
                    "<li>The page that opens installs the OneSpace app. <b>iPhone:</b> use Safari. "
                    "<b>Android:</b> use Chrome.</li></ol>")
        else:
            body = "<p>Phone access is off. Start OneSpace with the Start file to turn it on.</p>"
        page = ("<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>"
                "<meta name='viewport' content='width=device-width,initial-scale=1'><title>Connect your phone · OneSpace</title>"
                "<link rel='icon' href='/apple-touch-icon.png'><style>"
                "*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;"
                "font:17px/1.5 -apple-system,system-ui,'Segoe UI',Roboto,sans-serif;color:#0f172a;"
                "background:linear-gradient(160deg,#dbeafe,#ede9fe 55%,#fce7f3)}"
                "main{max-width:520px;width:100%;background:rgba(255,255,255,.72);border:1px solid rgba(255,255,255,.85);"
                "border-radius:24px;padding:30px 28px;box-shadow:0 10px 40px rgba(30,41,59,.12);text-align:center}"
                "h1{font-size:26px;margin:0 0 4px}.sub{color:#475569;margin:0 0 18px}"
                ".qr{width:260px;height:260px;border-radius:14px;background:#fff;padding:6px;box-shadow:0 2px 12px rgba(0,0,0,.08)}"
                ".link{font:600 18px ui-monospace,Consolas,monospace;margin:12px 0 4px;user-select:all}"
                "ol{text-align:left;padding-left:22px;margin:16px 0}li{margin:8px 0}"
                ".btn{display:inline-block;margin-top:8px;padding:13px 22px;border-radius:14px;background:#2563eb;color:#fff;"
                "font-weight:600;text-decoration:none}</style></head><body><main>"
                "<h1>OneSpace is ready</h1><p class='sub'>Scan this with your phone: it installs the OneSpace app the first time and opens it after that.</p>"
                f"{body}<a class='btn' href='/'>Open OneSpace on this laptop</a></main></body></html>")
        return HTMLResponse(page)

    @app.get("/onespace-ca.cer")
    def ca_certificate():
        from .lan_cert import ca_der
        body = ca_der(data)
        if body is None:
            raise ApiError(404, "FILE_NOT_FOUND", "HTTPS for phones is off. Start the server with --lan-https.")
        return Response(body, media_type="application/pkix-cert",
                        headers={"Content-Disposition": 'attachment; filename="onespace-ca.cer"'})

    @app.api_route(f"{API}/{{rest:path}}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    def api_not_found(rest: str):
        raise ApiError(404, "FILE_NOT_FOUND", "Unknown API endpoint")

    app.mount("/", StaticFiles(directory=web_dir, html=True), name="web")
    return app


def setup_logging():
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    log.addHandler(h)
    log.setLevel(logging.INFO)
