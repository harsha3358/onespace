"""End-to-end encryption for OneSpace. Every primitive here also exists in browser WebCrypto,
so the web app (web/app.js) implements byte-for-byte the same scheme."""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
from dataclasses import dataclass

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

CHUNK_SIZE = 4 * 1024 * 1024
VAULT_AAD = b"onespace-vault-v1"
DEFAULT_ITERATIONS = 600_000


class IntegrityError(Exception):
    pass


def _b64(b: bytes) -> str:
    return base64.b64encode(b).decode()


def _unb64(s: str) -> bytes:
    return base64.b64decode(s)


def _hmac(key: bytes, msg: bytes) -> bytes:
    return hmac.new(key, msg, hashlib.sha256).digest()


def code_halves(code: str, salt: bytes, iterations: int) -> tuple[bytes, str]:
    """Stretch the access code into (wrap_key, auth). wrap_key never leaves the device;
    only `auth` is sent to the server, which stores a slow hash of it."""
    dk = hashlib.pbkdf2_hmac("sha256", code.encode(), salt, iterations, 64)
    return dk[:32], dk[32:].hex()


def recovery_auth(rk: bytes) -> str:
    return _hmac(rk, b"onespace/recovery-auth").hex()


def _wrap(key: bytes, mk: bytes) -> dict:
    nonce = os.urandom(12)
    return {"nonce": _b64(nonce), "ct": _b64(AESGCM(key).encrypt(nonce, mk, VAULT_AAD))}


def _unwrap(key: bytes, env: dict) -> bytes:
    return AESGCM(key).decrypt(_unb64(env["nonce"]), _unb64(env["ct"]), VAULT_AAD)


def format_recovery_key(raw: bytes) -> str:
    s = base64.b32encode(raw).decode().rstrip("=")
    return "-".join(s[i:i + 4] for i in range(0, len(s), 4))


def parse_recovery_key(text: str) -> bytes:
    s = "".join(ch for ch in text.upper() if ch.isalnum())
    return base64.b32decode(s + "=" * (-len(s) % 8))


def create_vault(code: str, iterations: int = DEFAULT_ITERATIONS) -> tuple[bytes, dict, str, dict]:
    """Return (master_key, vault_for_server, recovery_key_to_show_once, setup_auth)."""
    mk, salt, rk = os.urandom(32), os.urandom(16), os.urandom(32)
    wrap_key, auth = code_halves(code, salt, iterations)
    vault = {
        "version": 2,
        "kdf": {"alg": "PBKDF2-SHA256", "iterations": iterations, "salt": _b64(salt)},
        "code_envelope": _wrap(wrap_key, mk),
        "recovery_envelope": _wrap(rk, mk),
    }
    return mk, vault, format_recovery_key(rk), {"code_auth": auth, "recovery_auth": recovery_auth(rk)}


def login_auth(params: dict, code: str | None = None, recovery_key: str | None = None) -> tuple[dict, bytes]:
    """What to send to /auth/login, plus the secret that later opens the vault."""
    if recovery_key:
        rk = parse_recovery_key(recovery_key)
        return {"recovery_auth": recovery_auth(rk)}, rk
    wrap_key, auth = code_halves(code or "", _unb64(params["salt"]), params["iterations"])
    return {"code_auth": auth}, wrap_key


def open_vault(vault: dict, secret: bytes, recovery: bool = False) -> bytes:
    try:
        return _unwrap(secret, vault["recovery_envelope" if recovery else "code_envelope"])
    except Exception as e:
        raise ValueError("Wrong access code or recovery key") from e


def new_code(vault: dict, mk: bytes, code: str) -> tuple[dict, str]:
    """Re-wrap the master key under a new access code. Returns (vault, code_auth)."""
    salt = os.urandom(16)
    it = vault["kdf"]["iterations"]
    wrap_key, auth = code_halves(code, salt, it)
    return {**vault, "kdf": {"alg": "PBKDF2-SHA256", "iterations": it, "salt": _b64(salt)},
            "code_envelope": _wrap(wrap_key, mk)}, auth


@dataclass
class Keys:
    enc: bytes
    mac: bytes

    @classmethod
    def from_master(cls, mk: bytes) -> "Keys":
        return cls(enc=_hmac(mk, b"onespace/enc"), mac=_hmac(mk, b"onespace/mac"))

    def chunk_id(self, plaintext: bytes) -> str:
        return _hmac(self.mac, plaintext).hex()

    def file_hash(self, chunk_ids: list[str]) -> str:
        return _hmac(self.mac, b"file\n" + "\n".join(chunk_ids).encode()).hex()

    def encrypt_chunk(self, chunk_id: str, plaintext: bytes) -> bytes:
        nonce = os.urandom(12)
        return nonce + AESGCM(self.enc).encrypt(nonce, plaintext, chunk_id.encode())

    def decrypt_chunk(self, chunk_id: str, blob: bytes) -> bytes:
        try:
            pt = AESGCM(self.enc).decrypt(blob[:12], blob[12:], chunk_id.encode())
        except Exception as e:
            raise IntegrityError(f"chunk {chunk_id[:12]} failed authentication") from e
        if not hmac.compare_digest(self.chunk_id(pt), chunk_id):
            raise IntegrityError(f"chunk {chunk_id[:12]} content mismatch")
        return pt


def iter_chunks(path: str):
    with open(path, "rb") as f:
        while True:
            data = f.read(CHUNK_SIZE)
            if not data:
                return
            yield data


def hash_file(keys: Keys, path: str) -> tuple[list[str], str, int]:
    ids, size = [], 0
    for data in iter_chunks(path):
        ids.append(keys.chunk_id(data))
        size += len(data)
    return ids, keys.file_hash(ids), size
