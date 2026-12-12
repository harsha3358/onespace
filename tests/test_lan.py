"""iPhone / LAN HTTPS pieces: private CA, leaf re-issue, the .mobileconfig and /api/v1/lan.

Run:  python -m unittest discover -s tests -v
"""
import os
import plistlib
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cryptography import x509
from cryptography.x509.oid import ExtendedKeyUsageOID
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from onespace_server import lan_cert  # noqa: E402
from onespace_server.app import create_app  # noqa: E402


def leaf(d):
    pem = (Path(d) / "tls" / "cert.pem").read_bytes()
    return x509.load_pem_x509_certificates(pem)


class LanCertTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="os-lan-")

    def tearDown(self):
        shutil.rmtree(self.d, ignore_errors=True)

    def test_leaf_is_signed_by_ca_and_names_lan_ip(self):
        with mock.patch.object(lan_cert, "lan_ip", return_value="10.1.2.3"):
            lan_cert.ensure_cert(self.d)
        chain = leaf(self.d)
        self.assertEqual(len(chain), 2, "cert.pem must carry leaf + CA so clients can build the chain")
        cert, ca = chain
        self.assertEqual(cert.issuer, ca.subject)
        ca.public_key().verify(cert.signature, cert.tbs_certificate_bytes,
                               __import__("cryptography.hazmat.primitives.asymmetric.ec", fromlist=["ECDSA"]).ECDSA(cert.signature_hash_algorithm))
        ips = [str(i) for i in cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.IPAddress)]
        self.assertIn("10.1.2.3", ips)
        self.assertIn("127.0.0.1", ips)
        eku = cert.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
        self.assertIn(ExtendedKeyUsageOID.SERVER_AUTH, eku)
        days = (cert.not_valid_after_utc - cert.not_valid_before_utc).days
        self.assertLessEqual(days, 398, "Apple rejects TLS leaf certificates valid for more than 398 days")
        self.assertTrue(ca.extensions.get_extension_for_class(x509.BasicConstraints).value.ca)

    def test_same_ip_reuses_cert_new_ip_reissues_but_keeps_ca(self):
        with mock.patch.object(lan_cert, "lan_ip", return_value="10.1.2.3"):
            lan_cert.ensure_cert(self.d)
            first_leaf, first_ca = leaf(self.d)
            lan_cert.ensure_cert(self.d)
            self.assertEqual(leaf(self.d)[0].serial_number, first_leaf.serial_number)
        with mock.patch.object(lan_cert, "lan_ip", return_value="10.9.9.9"):
            lan_cert.ensure_cert(self.d)
        new_leaf, new_ca = leaf(self.d)
        self.assertNotEqual(new_leaf.serial_number, first_leaf.serial_number)
        self.assertEqual(new_ca.fingerprint(new_ca.signature_hash_algorithm), first_ca.fingerprint(first_ca.signature_hash_algorithm),
                         "an IP change must not force the phone to reinstall the profile")
        self.assertEqual((Path(self.d) / "tls" / "ip.txt").read_text().strip(), "10.9.9.9")

    def test_mobileconfig_is_a_stable_root_profile(self):
        self.assertIsNone(lan_cert.mobileconfig(self.d))
        lan_cert.ensure_cert(self.d)
        a = lan_cert.mobileconfig(self.d)
        b = lan_cert.mobileconfig(self.d)
        self.assertEqual(a, b, "re-downloading must replace, not duplicate, the profile on the phone")
        p = plistlib.loads(a)
        self.assertEqual(p["PayloadType"], "Configuration")
        payload = p["PayloadContent"][0]
        self.assertEqual(payload["PayloadType"], "com.apple.security.root")
        self.assertEqual(bytes(payload["PayloadContent"]), lan_cert.ca_der(self.d))
        self.assertEqual(len(p["PayloadContent"]), 1, "no app icon without an address")

    def test_mobileconfig_adds_home_screen_app(self):
        lan_cert.ensure_cert(self.d)
        one = plistlib.loads(lan_cert.mobileconfig(self.d, "https://10.0.0.5:8751"))
        two = plistlib.loads(lan_cert.mobileconfig(self.d, "https://10.0.0.9:8751"))
        clip = [x for x in one["PayloadContent"] if x["PayloadType"] == "com.apple.webClip.managed"][0]
        self.assertEqual(clip["URL"], "https://10.0.0.5:8751/")
        self.assertEqual(clip["Label"], "OneSpace")
        self.assertTrue(clip["FullScreen"])
        self.assertTrue(bytes(clip["Icon"]).startswith(bytes([0x89]) + b"PNG"))
        clip2 = [x for x in two["PayloadContent"] if x["PayloadType"] == "com.apple.webClip.managed"][0]
        # A new address must replace the same icon and the same profile, not add another.
        self.assertEqual(clip["PayloadIdentifier"], clip2["PayloadIdentifier"])
        self.assertEqual(clip["PayloadUUID"], clip2["PayloadUUID"])
        self.assertEqual(one["PayloadIdentifier"], two["PayloadIdentifier"])
        ids = [x["PayloadUUID"] for x in one["PayloadContent"]] + [one["PayloadUUID"]]
        self.assertEqual(len(ids), len(set(ids)), "payload UUIDs must be unique")


class LanEndpointTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="os-lan-")
        self.c = TestClient(create_app(self.d))

    def tearDown(self):
        self.c.close()
        shutil.rmtree(self.d, ignore_errors=True)

    def test_profile_404_until_https_is_on(self):
        r = self.c.get("/iphone.mobileconfig")
        self.assertEqual(r.status_code, 404)
        self.assertEqual(r.json()["error"]["code"], "FILE_NOT_FOUND")
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("ONESPACE_LAN_PORT", None)
            self.assertEqual(self.c.get("/api/v1/lan").json(), {"url": None, "setup": None})

    def test_profile_and_lan_url_when_on(self):
        with mock.patch.object(lan_cert, "lan_ip", return_value="10.1.2.3"):
            lan_cert.ensure_cert(self.d)
        r = self.c.get("/iphone.mobileconfig")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "application/x-apple-aspen-config")
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertEqual(self.c.get("/onespace-ca.cer").content, lan_cert.ca_der(self.d))
        with mock.patch.dict(os.environ, {"ONESPACE_LAN_PORT": "8751", "ONESPACE_SETUP_PORT": "8749"}):
            self.assertEqual(self.c.get("/api/v1/lan").json(),
                             {"url": "https://10.1.2.3:8751", "setup": "http://10.1.2.3:8749"})
            prof = plistlib.loads(self.c.get("/iphone.mobileconfig").content)
            urls = [x.get("URL") for x in prof["PayloadContent"]]
            self.assertIn("https://10.1.2.3:8751/", urls, "the served profile adds the app icon too")


IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36"


class PhoneSetupLinkTests(unittest.TestCase):
    """The http:// link you send a phone (e.g. on WhatsApp): one tap gets the right installer."""

    def setUp(self):
        from onespace_server.phone_setup import create_setup_app
        self.d = tempfile.mkdtemp(prefix="os-lan-")
        with mock.patch.object(lan_cert, "lan_ip", return_value="10.1.2.3"):
            lan_cert.ensure_cert(self.d)
        self.c = TestClient(create_setup_app(self.d, 8751))

    def tearDown(self):
        self.c.close()
        shutil.rmtree(self.d, ignore_errors=True)

    def test_iphone_gets_one_tap_profile_with_app_icon(self):
        page = self.c.get("/", headers={"User-Agent": IPHONE})
        self.assertEqual(page.status_code, 200)
        self.assertIn("/OneSpace.mobileconfig", page.text)
        self.assertNotIn("OneSpace-certificate.crt", page.text)
        self.assertIn("default-src 'none'", page.headers["content-security-policy"])
        r = self.c.get("/OneSpace.mobileconfig")
        self.assertEqual(r.headers["content-type"], "application/x-apple-aspen-config")
        types = {x["PayloadType"]: x for x in plistlib.loads(r.content)["PayloadContent"]}
        self.assertEqual(types["com.apple.webClip.managed"]["URL"], "https://10.1.2.3:8751/")
        self.assertIn("com.apple.security.root", types)

    def test_android_gets_certificate_then_app(self):
        page = self.c.get("/", headers={"User-Agent": ANDROID}).text
        self.assertIn("/OneSpace-certificate.crt", page)
        self.assertIn("https://10.1.2.3:8751/", page)
        self.assertNotIn(".mobileconfig", page)
        r = self.c.get("/OneSpace-certificate.crt")
        self.assertEqual(r.content, lan_cert.ca_der(self.d))
        self.assertEqual(x509.load_der_x509_certificate(r.content).extensions.get_extension_for_class(
            x509.BasicConstraints).value.ca, True)

    def test_serves_nothing_else(self):
        for path in ("/api/v1/nodes/root", "/data/tls/ca.key", "/../data/tls/ca.key", "/index.html"):
            r = self.c.get(path, follow_redirects=False)
            self.assertEqual(r.status_code, 303, path)
            self.assertEqual(r.headers["location"], "/")
        self.assertEqual(self.c.post("/api/v1/auth/login", json={}, follow_redirects=False).status_code, 303)
        page = self.c.get("/").text  # a desktop browser sees both phones' instructions
        self.assertIn(".mobileconfig", page)
        self.assertIn(".crt", page)
        self.assertNotIn("PRIVATE KEY", page)


if __name__ == "__main__":
    unittest.main()
