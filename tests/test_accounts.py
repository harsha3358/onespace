"""Several accounts on one OneSpace: each has its own files, devices and code.

Run:  python -m unittest discover -s tests -v
"""
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from onespace_client.crypto import create_vault, login_auth, open_vault  # noqa: E402
from onespace_server.app import create_app  # noqa: E402
from onespace_server.db import Database, now  # noqa: E402

API = "/api/v1"


class Accounts(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="onespace-acct-"))
        self.http = TestClient(create_app(self.tmp))
        self.remote = TestClient(create_app(self.tmp), client=("192.168.1.50", 5000))

    def tearDown(self):
        self.http.close()
        self.remote.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def create(self, client, username, code, invite=None, expect=200):
        mk, vault, _, auth = create_vault(code, iterations=1000)
        body = {**auth, "vault": vault, "device_name": "dev", "platform": "web"}
        if username is not None:
            body["username"] = username
        if invite:
            body["invite"] = invite
        r = client.post(f"{API}/setup", json=body)
        self.assertEqual(r.status_code, expect, r.text)
        return r.json()

    def login(self, client, username, code, expect=200):
        params = client.get(f"{API}/auth/params", params={"username": username} if username else None).json()
        body, secret = login_auth(params, code=code)
        r = client.post(f"{API}/auth/login", json={**body, "username": username, "device_name": "dev2"})
        self.assertEqual(r.status_code, expect, r.text)
        if expect == 200:
            open_vault(r.json()["vault"], secret)  # the code really opens this account's keys
        return r.json()

    def h(self, token):
        return {"Authorization": f"Bearer {token}"}

    def test_two_accounts_are_separate(self):
        a = self.create(self.http, "alice", "alice-code")
        b = self.create(self.http, "bob", "bob-code")
        self.assertIn("~", b["token"])
        self.http.post(f"{API}/folders", json={"name": "Alice stuff"}, headers=self.h(a["token"]))
        self.http.post(f"{API}/folders", json={"name": "Bob stuff"}, headers=self.h(b["token"]))
        names = lambda t: [i["name"] for i in self.http.get(f"{API}/nodes/root/children", headers=self.h(t)).json()["items"]]
        self.assertEqual(names(a["token"]), ["Alice stuff"])
        self.assertEqual(names(b["token"]), ["Bob stuff"])
        self.assertEqual(len(self.http.get(f"{API}/devices", headers=self.h(b["token"])).json()["devices"]), 1)
        # Each code opens only its own account.
        self.assertEqual(self.login(self.http, "bob", "bob-code")["username"], "bob")
        self.login(self.http, "bob", "alice-code", expect=401)
        self.login(self.http, "nobody", "bob-code", expect=401)
        # Older apps that send no username reach the first account.
        self.assertEqual(self.login(self.http, None, "alice-code")["username"], "alice")
        # A forged token prefix gets nothing.
        fake = "000000000000~" + b["token"].split("~")[1]
        self.assertEqual(self.http.get(f"{API}/auth/me", headers=self.h(fake)).status_code, 401)
        self.assertEqual(self.http.get(f"{API}/auth/me", headers=self.h(b["token"])).json()["username"], "bob")

    def test_usernames(self):
        self.create(self.http, "alice", "alice-code")
        self.create(self.http, "ALICE", "x-code-1", expect=409)
        self.create(self.http, "a", "x-code-1", expect=400)
        self.create(self.http, None, "x-code-1", expect=409)  # old-style setup: already set up
        b = self.create(self.http, "bob", "bob-code")
        r = self.http.put(f"{API}/account/username", json={"username": "alice"}, headers=self.h(b["token"]))
        self.assertEqual(r.status_code, 409)
        r = self.http.put(f"{API}/account/username", json={"username": "Robert"}, headers=self.h(b["token"]))
        self.assertEqual(r.json()["username"], "robert")
        self.login(self.http, "robert", "bob-code")
        # Unknown names still get a salt, so the sign-in page does not reveal who has an account.
        self.assertEqual(self.http.get(f"{API}/auth/params", params={"username": "ghost"}).status_code, 200)

    def test_other_devices_need_an_invite(self):
        self.create(self.remote, "alice", "alice-code", expect=403)  # first account: laptop only
        a = self.create(self.http, "alice", "alice-code")
        self.assertTrue(self.remote.get(f"{API}/setup/status").json()["invite_needed"])
        self.assertFalse(self.http.get(f"{API}/setup/status").json()["invite_needed"])
        self.create(self.remote, "carol", "carol-code", expect=403)
        self.create(self.remote, "carol", "carol-code", invite="AAAA-BBBB", expect=403)
        code = self.http.post(f"{API}/account/invites", headers=self.h(a["token"])).json()["code"]
        self.create(self.remote, "alice", "carol-code", invite=code, expect=409)  # taken name keeps the invite
        c = self.create(self.remote, "carol", "carol-code", invite=code.lower().replace("-", ""))
        self.assertEqual(c["username"], "carol")
        self.create(self.remote, "dave", "dave-code", invite=code, expect=403)  # used up

    def test_existing_onespace_becomes_main(self):
        mk, vault, _, auth = create_vault("old-code", iterations=1000)
        old = self.tmp / "old"
        db = Database(old / "onespace.db")
        from onespace_server.app import hash_password
        import json
        with db.write() as c:
            c.execute("INSERT INTO owner(id,password_hash,recovery_hash,vault,created_at) VALUES(1,?,?,?,?)",
                      (hash_password(auth["code_auth"]), hash_password(auth["recovery_auth"]), json.dumps(vault), now()))
        with TestClient(create_app(old)) as http:
            self.assertEqual(self.login(http, None, "old-code")["username"], "main")
            self.login(http, "main", "old-code")


if __name__ == "__main__":
    unittest.main()
