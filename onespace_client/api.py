"""Thin HTTP client for the OneSpace API."""
from __future__ import annotations

import hashlib

import httpx

API = "/api/v1"


class Offline(Exception):
    """The server could not be reached. Work continues locally; the queue is kept."""


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, data: dict | None = None):
        super().__init__(f"{code}: {message}")
        self.status, self.code, self.message, self.data = status, code, message, data or {}

    @property
    def retryable(self) -> bool:
        return self.status >= 500 or self.status == 429 or self.code in ("UPLOAD_INCOMPLETE", "CONTENT_INTEGRITY_FAILED")


class Api:
    def __init__(self, server: str | None = None, token: str | None = None, http: httpx.Client | None = None):
        self.http = http or httpx.Client(base_url=server.rstrip("/"), timeout=httpx.Timeout(60, connect=10))
        self.token = token

    def _req(self, method: str, path: str, **kw):
        headers = kw.pop("headers", {}) or {}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        try:
            r = self.http.request(method, API + path, headers=headers, **kw)
        except (httpx.TransportError, OSError) as e:
            raise Offline(str(e)) from e
        if r.status_code >= 400:
            try:
                err = r.json()["error"]
            except Exception:
                err = {"code": "HTTP_ERROR", "message": r.text[:200]}
            raise ApiError(r.status_code, err.get("code", "HTTP_ERROR"), err.get("message", ""), err)
        return r

    def get(self, path, **params):
        return self._req("GET", path, params=params).json()

    def post(self, path, body=None, **params):
        return self._req("POST", path, json=body or {}, params=params).json()

    def patch(self, path, body):
        return self._req("PATCH", path, json=body).json()

    def delete(self, path, **params):
        return self._req("DELETE", path, params={k: v for k, v in params.items() if v is not None}).json()

    def put_chunk(self, cid: str, blob: bytes):
        return self._req("PUT", f"/chunks/{cid}", content=blob,
                         headers={"X-Content-SHA256": hashlib.sha256(blob).hexdigest(),
                                  "Content-Type": "application/octet-stream"}).json()

    def get_chunk(self, cid: str) -> bytes:
        r = self._req("GET", f"/chunks/{cid}")
        data = r.content
        declared = r.headers.get("x-content-sha256")
        if declared and hashlib.sha256(data).hexdigest() != declared:
            raise ApiError(502, "CONTENT_INTEGRITY_FAILED", "Downloaded content was damaged; retrying")
        return data
