"""HTTPS for phones on the same Wi-Fi.

A small private certificate authority ("OneSpace Local CA") is created once per data folder. The phone
trusts that CA once (an iPhone profile is served at /iphone.mobileconfig). The server certificate is
signed by it and re-issued automatically when this PC's network address changes, so the phone never
needs to trust anything again.
"""
import datetime
import ipaddress
import os
import plistlib
import socket
import uuid

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID



def _rb(path):
    with open(path, "rb") as f:
        return f.read()

def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # no packet is sent; this only picks the outgoing interface
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


def _write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _load_or_make_ca(d):
    ca_cert_p, ca_key_p = os.path.join(d, "ca.pem"), os.path.join(d, "ca-key.pem")
    if os.path.exists(ca_cert_p) and os.path.exists(ca_key_p):
        cert = x509.load_pem_x509_certificate(_rb(ca_cert_p))
        if cert.not_valid_after_utc > _now() + datetime.timedelta(days=30):
            key = serialization.load_pem_private_key(_rb(ca_key_p), None)
            return cert, key, False
    key = ec.generate_private_key(ec.SECP256R1())
    host = socket.gethostname()
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"OneSpace Local CA ({host})"),
                      x509.NameAttribute(NameOID.ORGANIZATION_NAME, "OneSpace")])
    now = _now()
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, key_cert_sign=True, crl_sign=True,
                                         content_commitment=False, key_encipherment=False, data_encipherment=False,
                                         key_agreement=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            .sign(key, hashes.SHA256()))
    _write(ca_key_p, key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption()))
    _write(ca_cert_p, cert.public_bytes(serialization.Encoding.PEM))
    return cert, key, True


def ensure_cert(data_dir):
    """Return (cert_path, key_path) for a server certificate valid for localhost, this PC's name and LAN address."""
    ip = lan_ip()
    host = socket.gethostname()
    d = os.path.join(data_dir, "tls")
    os.makedirs(d, exist_ok=True)
    ca_cert, ca_key, new_ca = _load_or_make_ca(d)
    cert_p, key_p, ip_p = (os.path.join(d, n) for n in ("cert.pem", "key.pem", "ip.txt"))
    if not new_ca and os.path.exists(cert_p) and os.path.exists(key_p) and os.path.exists(ip_p) \
            and _rb(ip_p).decode().strip() == ip:
        cur = x509.load_pem_x509_certificate(_rb(cert_p))
        if cur.issuer == ca_cert.subject and cur.not_valid_after_utc > _now() + datetime.timedelta(days=14):
            return cert_p, key_p
    key = ec.generate_private_key(ec.SECP256R1())
    now = _now()
    sans = [x509.DNSName("localhost"), x509.DNSName(f"{host}.local".lower()),
            x509.IPAddress(ipaddress.ip_address("127.0.0.1")), x509.IPAddress(ipaddress.ip_address(ip))]
    cert = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"OneSpace ({host})")]))
            .issuer_name(ca_cert.subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=397))  # Apple's limit for server certificates
            .add_extension(x509.SubjectAlternativeName(sans), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256()))
    _write(key_p, key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                    serialization.NoEncryption()))
    # Full chain, so clients that don't have the CA cached can still build the path.
    _write(cert_p, cert.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM))
    with open(ip_p, "w") as f:
        f.write(ip)
    return cert_p, key_p


def ca_der(data_dir):
    p = os.path.join(data_dir, "tls", "ca.pem")
    if not os.path.exists(p):
        return None
    return x509.load_pem_x509_certificate(_rb(p)).public_bytes(serialization.Encoding.DER)


def lan_url(data_dir, port):
    """https://<this PC's Wi-Fi address>:<port>, or None when HTTPS for phones is off."""
    ipf = os.path.join(data_dir, "tls", "ip.txt")
    if not port or not os.path.exists(ipf):
        return None
    return f"https://{_rb(ipf).decode().strip()}:{port}"


def mobileconfig(data_dir, url=None):
    """An iOS configuration profile that installs the OneSpace Local CA as a trusted root and,
    given the phone address, puts a full-screen OneSpace app icon on the Home Screen."""
    der = ca_der(data_dir)
    if der is None:
        return None
    # Stable UUIDs derived from the certificate, so re-downloading replaces rather than duplicates the profile.
    ns = uuid.uuid5(uuid.NAMESPACE_URL, "onespace-local-ca:" + der.hex()[:64])
    inner = {
        "PayloadType": "com.apple.security.root",
        "PayloadVersion": 1,
        "PayloadIdentifier": f"app.onespace.local.ca.{ns}",
        "PayloadUUID": str(uuid.uuid5(ns, "cert")).upper(),
        "PayloadDisplayName": "OneSpace Local CA",
        "PayloadCertificateFileName": "onespace-ca.cer",
        "PayloadContent": der,
    }
    outer = {
        "PayloadType": "Configuration",
        "PayloadVersion": 1,
        "PayloadIdentifier": f"app.onespace.local.{ns}",
        "PayloadUUID": str(uuid.uuid5(ns, "profile")).upper(),
        "PayloadDisplayName": f"OneSpace on {socket.gethostname()}",
        "PayloadDescription": "Adds the OneSpace app to this iPhone's Home Screen and lets it open your own "
                              "OneSpace server securely over your home Wi-Fi. It only trusts certificates made by your own PC.",
        "PayloadOrganization": "OneSpace",
        "PayloadRemovalDisallowed": False,
        "PayloadContent": [inner] + ([_web_clip(ns, url)] if url else []),
    }
    return plistlib.dumps(outer)


def _web_clip(ns, url):
    # Same identifier every time: reinstalling after an address change replaces the icon, never adds a second one.
    clip = {
        "PayloadType": "com.apple.webClip.managed",
        "PayloadVersion": 1,
        "PayloadIdentifier": f"app.onespace.local.app.{ns}",
        "PayloadUUID": str(uuid.uuid5(ns, "webclip")).upper(),
        "PayloadDisplayName": "OneSpace app icon",
        "Label": "OneSpace",
        "URL": url + "/",
        "FullScreen": True,
        "IsRemovable": True,
        "Precomposed": True,
    }
    icon = os.path.join(os.path.dirname(__file__), "web", "apple-touch-icon.png")
    if os.path.exists(icon):
        clip["Icon"] = _rb(icon)
    return clip
