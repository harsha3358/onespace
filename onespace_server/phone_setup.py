"""The phone setup link:  http://<this PC>:<port>/

A tiny plain-HTTP page for phones on the same Wi-Fi. Send the link in WhatsApp, tap it, and the phone
gets the right one-tap installer: the iPhone profile (certificate + OneSpace Home Screen app) or, on
Android, the certificate and then the app. Plain HTTP so the very first tap shows no certificate
warning. It serves ONLY public setup files (the CA certificate, never its key) and never your files;
everything else redirects to the setup page. OneSpace itself stays on HTTPS.
"""
import html
import inspect
import os
import secrets
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response

from .lan_cert import ca_der, lan_url, mobileconfig

WEB = os.path.join(os.path.dirname(os.path.abspath(__file__)), "web")
HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}

CSS = """
*{box-sizing:border-box}body{margin:0;font:17px/1.5 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;color:#0f172a;
background:linear-gradient(160deg,#dbeafe,#ede9fe 55%,#fce7f3);min-height:100vh;padding:28px 18px}
main{max-width:460px;margin:0 auto;background:rgba(255,255,255,.72);border:1px solid rgba(255,255,255,.8);
border-radius:22px;padding:26px 22px;box-shadow:0 10px 40px rgba(30,41,59,.12)}
.top{display:flex;align-items:center;gap:14px;margin-bottom:8px}.top img{width:56px;height:56px;border-radius:13px}
h1{font-size:24px;margin:0}p{margin:8px 0}.sub{color:#475569;font-size:15px}
.btn{display:block;text-align:center;text-decoration:none;font-weight:600;font-size:18px;padding:15px;border-radius:14px;
margin:16px 0 6px;background:#2563eb;color:#fff}.btn.alt{background:#fff;color:#1d4ed8;border:1px solid #bfdbfe}
ol{padding-left:22px;margin:10px 0}li{margin:9px 0}b{font-weight:650}h2{font-size:17px;margin:22px 0 4px}
.note{font-size:14px;color:#64748b;margin-top:18px}
.warn{background:#fef3c7;border:1px solid #fde68a;border-radius:12px;padding:10px 12px;font-size:15px}
#ready,.ok #steps,.ok #checking{display:none}.ok #ready{display:block}#steps{display:none}.no #steps{display:block}
.no #checking{display:none}.big{font-size:20px;padding:18px}
"""


def _csp(app_origin, nonce):
    # The page checks whether this phone already trusts OneSpace by loading the app's icon from the HTTPS address.
    return (f"default-src 'none'; style-src 'unsafe-inline'; img-src 'self' {app_origin}; script-src 'nonce-{nonce}'; "
            "form-action 'none'; frame-ancestors 'none'")


def _probe(app_origin, nonce):
    """Set up already? Then the phone can load the app's icon over HTTPS: show Open. If not, show the steps."""
    return (f"<script nonce='{nonce}'>(function(){{var b=document.body,i=new Image(),done=false;"
            "function set(c){if(!done){done=true;b.className=c;}}"
            "i.onload=function(){set('ok')};i.onerror=function(){set('no')};"
            "setTimeout(function(){set('no')},4000);"
            f"i.src='{app_origin}/icon-192.png?probe='+Date.now();}})();</script>")


def _open_link(url, ua):
    """Android: an intent link, so an installed OneSpace app opens instead of a Chrome tab (Chrome is the fallback)."""
    u = urlsplit(url)
    if "Android" in ua:
        fb = html.escape(url + "/", quote=True).replace(";", "%3B")
        return f"intent://{u.netloc}/#Intent;scheme=https;S.browser_fallback_url={fb};end"
    return url + "/"


def _ready(url, ua):
    link = html.escape(_open_link(url, ua), quote=True)
    if any(k in ua for k in ("iPhone", "iPad", "iPod")):
        tip = ("<p class='sub'>The <b>OneSpace</b> icon is on your Home Screen &mdash; tap it to open the app. "
               "(Can&rsquo;t find it? Swipe down on the Home Screen and search OneSpace.)</p>")
    else:
        tip = ("<p class='sub'>Opens the OneSpace app. Not installed yet? It opens in Chrome and offers "
               "<b>Install</b> &mdash; tap it and the app icon goes on your home screen.</p>")
    return (f"<div id='ready'><p class='sub'>This phone is set up.</p>"
            f"<a class='btn big' href='{link}'>Open OneSpace</a>{tip}</div>")



def _page(title, body, tail=""):
    return ("<!DOCTYPE html><html lang='en'><head><meta charset='utf-8'>"
            "<meta name='viewport' content='width=device-width,initial-scale=1'>"
            f"<title>{title}</title><meta property='og:title' content='{title}'>"
            "<meta property='og:description' content='Tap to add the OneSpace app to this phone.'>"
            f"<style>{CSS}</style></head><body><main><div class='top'><img src='/icon.png' alt=''>"
            f"<h1>{title}</h1></div>{body}</main>{tail}</body></html>")


def _iphone():
    return ("<p class='sub'>One-time setup, about a minute.</p>"
            "<a class='btn' href='/OneSpace.mobileconfig'>Install OneSpace</a>"
            "<ol><li>Tap <b>Install OneSpace</b> above, then <b>Allow</b>.</li>"
            "<li>Open <b>Settings</b> &rarr; <b>Profile Downloaded</b> (at the top) &rarr; <b>Install</b>. "
            "The OneSpace app appears on your Home Screen.</li>"
            "<li>Settings &rarr; General &rarr; About &rarr; <b>Certificate Trust Settings</b> &rarr; turn ON "
            "<b>OneSpace Local CA</b>.</li>"
            "<li>Tap the <b>OneSpace</b> icon and sign in with your code.</li></ol>"
            "<p class='note'>Opened inside WhatsApp? Tap the Safari/compass icon or &ldquo;Open in Safari&rdquo; first "
            "&mdash; only Safari can install it.</p>")


def _android(url):
    app = html.escape(url + "/")
    return ("<p class='sub'>One-time setup, about two minutes. Use Chrome. "
            "(Opened from the camera or WhatsApp? Tap &#8942; &rarr; <b>Open in Chrome</b> first.)</p>"
            "<a class='btn' href='/OneSpace-certificate.crt'>1 &middot; Download certificate</a>"
            "<p class='sub'>If Chrome asks, tap <b>Download</b> / <b>Keep</b>.</p>"
            "<p class='warn'><b>&ldquo;Can&rsquo;t open file&rdquo;? That&rsquo;s normal.</b> Android never opens "
            "certificates from Downloads &mdash; don&rsquo;t tap the file, do step 2.</p>"
            "<h2>2 &middot; Install it from Settings</h2>"
            "<ol><li>Open <b>Settings</b> and search <b>CA certificate</b>. Tap it.<br>"
            "<span class='sub'>Not found? <b>Samsung:</b> Security and privacy &rarr; More security settings &rarr; "
            "Install from device storage &rarr; CA certificate. <b>Pixel / others:</b> Security &amp; privacy &rarr; "
            "More security &rarr; Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate.</span></li>"
            "<li>Tap <b>Install anyway</b>, unlock if asked, and pick <b>OneSpace-certificate</b> from "
            "<b>Downloads</b> (tap &#9776; to see Downloads).</li>"
            "<li>You should see &ldquo;CA certificate installed&rdquo;.</li></ol>"
            f"<a class='btn alt' href='{app}'>3 &middot; Open OneSpace</a>"
            "<p class='sub'>Tap <b>Install</b> when OneSpace offers it (or Chrome &#8942; &rarr; <b>Add to Home screen</b> "
            "&rarr; Install) &mdash; the app icon goes on your home screen.</p>"
            "<p class='note'>Still says &ldquo;not private&rdquo;? Close Chrome fully (swipe it away from recent apps) "
            "and tap step 3 again.</p>")


def create_setup_app(data_dir, lan_port):
    kwargs = {}
    if "telemetry" in inspect.signature(FastAPI.__init__).parameters:
        kwargs["telemetry"] = {"tracing": False, "metrics": False, "logs": False}
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, **kwargs)

    def url():
        return lan_url(data_dir, lan_port)

    @app.middleware("http")
    async def headers(request: Request, call_next):
        resp = await call_next(request)
        for k, v in HEADERS.items():
            resp.headers.setdefault(k, v)
        resp.headers.setdefault("Content-Security-Policy", _csp("", "none"))
        return resp

    @app.get("/", response_class=HTMLResponse)
    def setup(request: Request):
        ua = request.headers.get("user-agent", "")
        app_url = url()
        if not app_url:
            return HTMLResponse(_page("OneSpace", "<p>OneSpace is starting. Try again in a moment.</p>"), status_code=503,
                                headers={"Content-Security-Policy": _csp("", "x")})
        if any(k in ua for k in ("iPhone", "iPad", "iPod")):
            steps = _iphone()
        elif "Android" in ua:
            steps = _android(app_url)
        else:
            steps = ("<p class='sub'>Open this link on your phone (same Wi-Fi as this PC).</p><h2>iPhone</h2>" + _iphone()
                     + "<h2>Android</h2>" + _android(app_url))
        nonce = secrets.token_urlsafe(16)
        body = (_ready(app_url, ua) + "<p id='checking' class='sub'>Checking this phone&hellip;</p>"
                + f"<div id='steps'>{steps}</div>"
                + "<noscript><style>#steps{display:block!important}#checking{display:none}</style></noscript>")
        return HTMLResponse(_page("OneSpace", body, _probe(app_url, nonce)),
                            headers={"Content-Security-Policy": _csp(app_url, nonce)})

    @app.get("/OneSpace.mobileconfig")
    def profile():
        return Response(mobileconfig(data_dir, url()), media_type="application/x-apple-aspen-config",
                        headers={"Content-Disposition": 'attachment; filename="OneSpace.mobileconfig"'})

    @app.get("/OneSpace-certificate.crt")
    def cert():
        return Response(ca_der(data_dir), media_type="application/x-x509-ca-cert",
                        headers={"Content-Disposition": 'attachment; filename="OneSpace-certificate.crt"'})

    @app.get("/icon.png")
    def icon():
        with open(os.path.join(WEB, "apple-touch-icon.png"), "rb") as f:
            return Response(f.read(), media_type="image/png")

    @app.api_route("/{rest:path}", methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])
    def anything_else(rest: str):
        return RedirectResponse("/", status_code=303)

    return app
