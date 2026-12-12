"""Release acceptance tests: two (or three) devices syncing through one in-process server.

Run:  python -m unittest discover -s tests -v
"""
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path

import httpx
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from onespace_client.api import Api, ApiError, Offline  # noqa: E402
from onespace_client.crypto import Keys, create_vault, login_auth, open_vault  # noqa: E402
from onespace_client.engine import Engine  # noqa: E402
from onespace_server.app import create_app  # noqa: E402
from onespace_server.backup import backup  # noqa: E402

CODE = "482915"


class DeadHttp:
    """Stands in for the network cable being unplugged."""

    def request(self, *a, **k):
        raise httpx.ConnectError("network is down")


class World:
    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="onespace-test-"))
        self.app = create_app(self.tmp / "server")
        self.http = TestClient(self.app)
        mk, vault, self.recovery, auth = create_vault(CODE, iterations=1000)
        r = self.http.post("/api/v1/setup", json={**auth, "vault": vault, "device_name": "laptop", "platform": "windows"})
        assert r.status_code == 200, r.text
        self.first_token = r.json()["token"]
        self.mk = mk
        self.devices = {}

    def device(self, name: str, cloud="Docs") -> Engine:
        if not self.devices:
            token, mk = self.first_token, self.mk
        else:
            mk, token = self.login(name)
        api = Api(token=token, http=self.http)
        folder = self.tmp / name / "folder"
        folder.mkdir(parents=True)
        eng = Engine(self.tmp / name / "home", api, Keys.from_master(mk), stable_seconds=0, log=lambda *_: None)
        eng.add_mapping(str(folder), cloud)
        eng.folder = folder
        eng.token = token
        self.devices[name] = eng
        return eng

    def login(self, name, code=CODE, recovery=None):
        params = self.http.get("/api/v1/auth/params").json()
        body, secret = login_auth(params, code=code, recovery_key=recovery)
        r = self.http.post("/api/v1/auth/login", json={**body, "device_name": name, "platform": "windows"})
        assert r.status_code == 200, r.text
        return open_vault(r.json()["vault"], secret, recovery=bool(recovery)), r.json()["token"]

    def sync(self, *engines):
        for _ in range(2):
            for e in engines:
                assert e.sync_once()

    def close(self):
        self.http.close()
        shutil.rmtree(self.tmp, ignore_errors=True)


def write(path: Path, text: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    t = time.time() - 10  # look "stable", and guarantee a new mtime per write
    write.counter = getattr(write, "counter", 0) + 1
    os.utime(path, (t + write.counter * 0.01, t + write.counter * 0.01))


class Acceptance(unittest.TestCase):
    def setUp(self):
        self.w = World()

    def tearDown(self):
        for e in self.w.devices.values():
            e.db.close()
        self.w.close()

    def test_basic_two_way_sync_with_folders(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "Reports" / "q1.txt", "quarter one")
        write(a.folder / "notes.md", "# hi")
        self.w.sync(a, b)
        self.assertEqual((b.folder / "Reports" / "q1.txt").read_text(), "quarter one")
        write(b.folder / "Reports" / "q1.txt", "quarter one, edited on phone")
        self.w.sync(b, a)
        self.assertEqual((a.folder / "Reports" / "q1.txt").read_text(), "quarter one, edited on phone")

    def test_offline_edit_survives_restart(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "doc.txt", "v1")
        self.w.sync(a, b)
        real = a.api.http
        a.api.http = DeadHttp()
        write(a.folder / "doc.txt", "v2 written offline")
        self.assertFalse(a.sync_once())
        self.assertEqual(a.status()["folders"][0]["pending"], 1)
        # "crash": throw the engine away and start a new one on the same state folder
        a.db.close()
        a2 = Engine(a.home, Api(token=a.token, http=real), a.keys, stable_seconds=0, log=lambda *_: None)
        self.assertEqual(a2.status()["folders"][0]["pending"], 1)
        self.w.devices["laptop"] = a2
        self.w.sync(a2, b)
        self.assertEqual((b.folder / "doc.txt").read_text(), "v2 written offline")
        self.assertEqual(a2.status()["folders"][0]["pending"], 0)

    def test_concurrent_edit_creates_conflict_copy(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "plan.txt", "base")
        self.w.sync(a, b)
        write(a.folder / "plan.txt", "laptop version")
        write(b.folder / "plan.txt", "phone version!")
        self.assertTrue(a.sync_once())
        self.assertTrue(b.sync_once())
        self.w.sync(a, b)
        for dev in (a, b):
            names = sorted(p.name for p in dev.folder.iterdir())
            self.assertEqual(len(names), 2, names)
            contents = sorted(p.read_text() for p in dev.folder.iterdir())
            self.assertEqual(contents, ["laptop version", "phone version!"])
        self.assertEqual((a.folder / "plan.txt").read_text(), "laptop version")
        conflicts = a.api.get("/conflicts")["items"]
        self.assertEqual(len(conflicts), 1)
        self.assertIn("conflict from phone", conflicts[0]["name"])

    def test_upload_resumes_only_missing_chunks(self):
        a = self.w.device("laptop")
        import onespace_client.crypto as c
        old = c.CHUNK_SIZE
        c.CHUNK_SIZE = 1024
        try:
            data = os.urandom(10 * 1024)
            (a.folder / "big.bin").write_bytes(data)
            os.utime(a.folder / "big.bin", (time.time() - 10, time.time() - 10))
            uploads, failed = [], []
            real_put = a.api.put_chunk

            def flaky_put(cid, blob):
                uploads.append(cid)
                if len(uploads) == 4 and not failed:
                    failed.append(cid)
                    raise Offline("connection dropped mid-upload")
                return real_put(cid, blob)

            a.api.put_chunk = flaky_put
            self.assertFalse(a.sync_once())
            self.assertEqual(len(uploads), 4)
            a.db.execute("UPDATE queue SET next_at=0")
            uploads.clear()
            self.assertTrue(a.sync_once())
            self.assertEqual(len(uploads), 7, "only the 7 chunks the server lacked are re-sent")
            b = self.w.device("phone")
            self.w.sync(b)
            self.assertEqual((b.folder / "big.bin").read_bytes(), data)
        finally:
            c.CHUNK_SIZE = old

    def test_stale_device_does_not_resurrect(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "old.txt", "remove me")
        self.w.sync(a, b)
        (a.folder / "old.txt").unlink()
        self.w.sync(a)
        self.w.sync(b, a)  # b was offline the whole time and still has an untouched copy
        self.assertFalse((b.folder / "old.txt").exists())
        self.assertFalse((a.folder / "old.txt").exists())
        trashed = list((b.home / "trash").rglob("old.txt"))
        self.assertEqual(len(trashed), 1, "remote delete moves the local copy to the device's trash")
        self.assertEqual([n["name"] for n in a.api.get("/trash")["items"]], ["old.txt"])

    def test_edit_beats_delete(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "essay.txt", "draft")
        self.w.sync(a, b)
        (a.folder / "essay.txt").unlink()
        self.w.sync(a)
        write(b.folder / "essay.txt", "draft + an important new paragraph")  # b edited while offline
        self.w.sync(b, a)
        self.assertEqual((a.folder / "essay.txt").read_text(), "draft + an important new paragraph")
        self.assertEqual((b.folder / "essay.txt").read_text(), "draft + an important new paragraph")

    def test_revision_restore(self):
        a = self.w.device("laptop")
        f = a.folder / "cv.txt"
        write(f, "version 1")
        self.w.sync(a)
        write(f, "version 2")
        self.w.sync(a)
        node = a.api.get("/search", q="cv.txt")["items"][0]
        revs = a.api.get(f"/nodes/{node['id']}/revisions")["revisions"]
        self.assertEqual(len(revs), 2)
        a.api.post(f"/nodes/{node['id']}/revisions/{revs[-1]['id']}/restore")
        self.w.sync(a)
        self.assertEqual(f.read_text(), "version 1")

    def test_device_revocation(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        phone_id = b.api.get("/auth/me")["device_id"]
        a.api.delete(f"/devices/{phone_id}")
        with self.assertRaises(ApiError) as ctx:
            b.sync_once()
        self.assertEqual(ctx.exception.code, "DEVICE_REVOKED")

    def test_server_stores_only_ciphertext(self):
        a = self.w.device("laptop")
        secret = "my bank PIN is 4242 " * 50
        write(a.folder / "secret.txt", secret)
        self.w.sync(a)
        blobs = list((self.w.tmp / "server" / "blobs").rglob("*"))
        raw = b"".join(p.read_bytes() for p in blobs if p.is_file())
        self.assertTrue(raw)
        self.assertNotIn(b"4242", raw)
        db = (self.w.tmp / "server" / "onespace.db").read_bytes()
        self.assertNotIn(b"bank PIN", db)

    def test_idempotent_commit(self):
        a = self.w.device("laptop")
        keys = a.keys
        data = b"hello"
        cid = keys.chunk_id(data)
        a.api.put_chunk(cid, keys.encrypt_chunk(cid, data))
        body = {"idempotency_key": "same-key-123", "parent_id": "root", "name": "x.txt", "manifest": [cid],
                "size": 5, "file_hash": keys.file_hash([cid])}
        r1 = a.api.post("/files/commit", body)
        r2 = a.api.post("/files/commit", body)
        self.assertEqual(r1, r2)
        self.assertEqual(len([n for n in a.api.get("/nodes/root/children")["items"] if n["name"].startswith("x")]), 1)

    def test_rename_detected_without_reupload(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "photo.jpg", "pretend jpeg")
        self.w.sync(a, b)
        before = a.api.get("/search", q="photo")["items"][0]
        (a.folder / "photo.jpg").rename(a.folder / "holiday.jpg")
        calls = []
        real = a.api.put_chunk
        a.api.put_chunk = lambda *x: calls.append(x) or real(*x)
        self.w.sync(a, b)
        after = a.api.get("/search", q="holiday")["items"][0]
        self.assertEqual(before["id"], after["id"], "same file identity after rename")
        self.assertEqual(calls, [])
        self.assertTrue((b.folder / "holiday.jpg").exists())
        self.assertFalse((b.folder / "photo.jpg").exists())

    def test_remote_folder_rename_and_move(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "School" / "math.txt", "x")
        self.w.sync(a, b)
        folder = a.api.get("/search", q="School")["items"][0]
        a.api.patch(f"/nodes/{folder['id']}", {"name": "University"})
        self.w.sync(a, b)
        for dev in (a, b):
            self.assertEqual((dev.folder / "University" / "math.txt").read_text(), "x")
            self.assertFalse((dev.folder / "School").exists())

    def test_remove_mapping_keeps_files(self):
        a = self.w.device("laptop")
        write(a.folder / "keep.txt", "keep")
        self.w.sync(a)
        a.remove_mapping(str(a.folder))
        self.assertTrue((a.folder / "keep.txt").exists())
        self.assertEqual(len(a.api.get("/search", q="keep")["items"]), 1)

    def test_same_file_on_both_devices_is_not_duplicated(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "same.txt", "identical")
        write(b.folder / "same.txt", "identical")
        self.w.sync(a, b)
        self.assertEqual(sorted(p.name for p in b.folder.iterdir()), ["same.txt"])

    def test_different_files_same_name_both_kept(self):
        a, b = self.w.device("laptop"), self.w.device("phone")
        write(a.folder / "todo.txt", "from laptop")
        write(b.folder / "todo.txt", "from phone")
        self.w.sync(a, b)
        self.w.sync(a, b)
        for dev in (a, b):
            self.assertEqual(sorted(p.read_text() for p in dev.folder.iterdir()), ["from laptop", "from phone"])

    def test_ignored_and_invalid_names(self):
        a = self.w.device("laptop")
        write(a.folder / "~$report.docx", "office lock file")
        write(a.folder / "ok.txt", "fine")
        self.w.sync(a)
        names = [n["name"] for n in a.api.get("/search", q=".")["items"]]
        self.assertIn("ok.txt", names)
        self.assertNotIn("~$report.docx", names)

    def test_missing_root_is_not_mass_delete(self):
        a = self.w.device("laptop")
        write(a.folder / "a.txt", "1")
        self.w.sync(a)
        moved = a.folder.with_name("unplugged")
        a.folder.rename(moved)
        self.w.sync(a)
        self.assertEqual(len(a.api.get("/search", q="a.txt")["items"]), 1)
        self.assertEqual(a.status()["folders"][0]["error"], "Folder not found on this device")

    def test_same_code_on_every_device_and_recovery(self):
        # One code signs in a laptop and a phone, and both get the same file key.
        self.assertEqual(self.w.login("phone")[0], self.w.mk)
        self.assertEqual(self.w.login("tablet")[0], self.w.mk)
        # The code itself never reaches the server.
        params = self.w.http.get("/api/v1/auth/params").json()
        body, _ = login_auth(params, code=CODE)
        self.assertNotIn(CODE, json.dumps(body))
        # Forgot the code: the recovery key signs in and a new code can be set.
        mk, token = self.w.login("new phone", recovery=self.w.recovery)
        self.assertEqual(mk, self.w.mk)
        from onespace_client.crypto import new_code
        vault, auth = new_code(self.w.http.get("/api/v1/vault", headers={"Authorization": f"Bearer {token}"}).json(), mk, "777001")
        r = self.w.http.put("/api/v1/auth/code", json={"code_auth": auth, "vault": vault}, headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.w.login("again", code="777001")[0], self.w.mk)
        bad = login_auth(params, code=CODE)[0]  # old code (old salt) no longer works
        r = self.w.http.post("/api/v1/auth/login", json={**bad, "device_name": "x"})
        self.assertEqual(r.status_code, 401)

    def test_login_rate_limit_and_auth(self):
        for _ in range(10):
            self.w.http.post("/api/v1/auth/login", json={"code_auth": "0" * 64, "device_name": "x"})
        good = login_auth(self.w.http.get("/api/v1/auth/params").json(), code=CODE)[0]
        r = self.w.http.post("/api/v1/auth/login", json={**good, "device_name": "x"})
        self.assertEqual(r.status_code, 429)
        r = self.w.http.get("/api/v1/nodes/root/children")
        self.assertEqual(r.json()["error"]["code"], "AUTHENTICATION_FAILED")

    def test_backup_and_restore(self):
        a = self.w.device("laptop")
        write(a.folder / "precious.txt", "do not lose")
        self.w.sync(a)
        dest = self.w.tmp / "backup"
        manifest = backup(self.w.tmp / "server", dest)
        self.assertGreater(manifest["new_blobs"], 0)
        restored = self.w.tmp / "restored"
        restored.mkdir()
        shutil.copy2(dest / "onespace.db", restored / "onespace.db")
        shutil.copytree(dest / "blobs", restored / "blobs")
        http2 = TestClient(create_app(restored))
        try:
            api2 = Api(token=a.token, http=http2)
            c = Engine(self.w.tmp / "fresh-home", api2, a.keys, stable_seconds=0, log=lambda *_: None)
            out = self.w.tmp / "fresh-folder"
            out.mkdir()
            c.add_mapping(str(out), "Docs")
            c.sync_once()
            self.assertEqual((out / "precious.txt").read_text(), "do not lose")
            c.db.close()
        finally:
            http2.close()

    def test_trash_purge_collects_garbage(self):
        a = self.w.device("laptop")
        write(a.folder / "tmp.txt", "bye")
        self.w.sync(a)
        (a.folder / "tmp.txt").unlink()
        self.w.sync(a)
        r = a.api.post("/trash/purge", older_than_days=0)
        self.assertEqual(r["purged_items"], 1)
        self.assertEqual(r["freed_chunks"], 1)
        self.assertEqual(a.api.get("/trash")["items"], [])

    def test_web_app_served(self):
        r = self.w.http.get("/")
        self.assertEqual(r.status_code, 200)
        self.assertIn("OneSpace", r.text)
        self.assertIn("Content-Security-Policy", r.headers)


if __name__ == "__main__":
    unittest.main()
