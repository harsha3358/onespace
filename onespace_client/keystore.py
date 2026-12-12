"""Protect device secrets at rest. Windows: DPAPI (bound to the signed-in OS user).
Elsewhere: a file readable only by the owner (the Tauri client will use the OS keychain)."""
from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path


def _dpapi(data: bytes, protect: bool) -> bytes:
    import ctypes
    from ctypes import wintypes

    class BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    buf = ctypes.create_string_buffer(data, len(data))
    inp = BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    out = BLOB()
    fn = ctypes.windll.crypt32.CryptProtectData if protect else ctypes.windll.crypt32.CryptUnprotectData
    entropy = b"onespace-device-secrets"
    ebuf = ctypes.create_string_buffer(entropy, len(entropy))
    ent = BLOB(len(entropy), ctypes.cast(ebuf, ctypes.POINTER(ctypes.c_char)))
    if not fn(ctypes.byref(inp), None, ctypes.byref(ent), None, None, 0x1, ctypes.byref(out)):
        raise OSError("DPAPI call failed")
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        ctypes.windll.kernel32.LocalFree(out.pbData)


class KeyStore:
    def __init__(self, home: Path):
        self.path = Path(home) / "secrets.bin"
        self.use_dpapi = sys.platform == "win32" and os.environ.get("ONESPACE_PLAIN_KEYSTORE") != "1"

    def save(self, secrets: dict):
        raw = json.dumps({k: base64.b64encode(v).decode() if isinstance(v, bytes) else v
                          for k, v in secrets.items()}).encode()
        blob = b"DPAPI" + _dpapi(raw, True) if self.use_dpapi else b"PLAIN" + raw
        tmp = self.path.with_suffix(".tmp")
        tmp.write_bytes(blob)
        if not self.use_dpapi:
            os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def load(self) -> dict | None:
        if not self.path.exists():
            return None
        blob = self.path.read_bytes()
        raw = _dpapi(blob[5:], False) if blob[:5] == b"DPAPI" else blob[5:]
        d = json.loads(raw)
        if "master_key" in d:
            d["master_key"] = base64.b64decode(d["master_key"])
        return d

    def clear(self):
        if self.path.exists():
            self.path.unlink()
