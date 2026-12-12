"""Run the OneSpace server:  python -m onespace_server [--host 127.0.0.1] [--port 8750] [--data ./data]"""
import argparse
import os

import uvicorn

from .app import create_app, setup_logging


def main():
    p = argparse.ArgumentParser(prog="onespace_server")
    p.add_argument("--host", default=os.environ.get("ONESPACE_HOST", "127.0.0.1"),
                   help="Use 0.0.0.0 only behind Tailscale/WireGuard or a TLS reverse proxy")
    p.add_argument("--port", type=int, default=int(os.environ.get("ONESPACE_PORT", "8750")))
    p.add_argument("--data", default=os.environ.get("ONESPACE_DATA", "./data"))
    p.add_argument("--lan-https", action="store_true",
                   help="Also listen on the local network over HTTPS (for phones on the same Wi-Fi). "
                        "This PC keeps using plain http://localhost.")
    p.add_argument("--lan-port", type=int, default=None, help="HTTPS port for --lan-https (default: --port + 1)")
    p.add_argument("--setup-port", type=int, default=None,
                   help="Plain-HTTP phone setup link for --lan-https; serves only the setup page (default: --port - 1)")
    a = p.parse_args()
    setup_logging()
    app = create_app(a.data)
    if not a.lan_https:
        print(f"OneSpace server: http://{'localhost' if a.host in ('127.0.0.1', '0.0.0.0') else a.host}:{a.port}  (data: {os.path.abspath(a.data)})")
        uvicorn.run(app, host=a.host, port=a.port, log_level="warning")
        return

    import asyncio

    from .lan_cert import ensure_cert, lan_ip
    cert, key = ensure_cert(a.data)
    lan_port = a.lan_port or a.port + 1
    setup_port = a.setup_port or a.port - 1
    os.environ["ONESPACE_LAN_PORT"] = str(lan_port)
    os.environ["ONESPACE_SETUP_PORT"] = str(setup_port)
    ip = lan_ip()
    print(f"OneSpace server  (data: {os.path.abspath(a.data)})")
    print(f"  This PC : http://localhost:{a.port}")
    print(f"  Phones  : https://{ip}:{lan_port}   (same Wi-Fi)")
    print(f"  New phone? Send it this link (e.g. on WhatsApp) and tap it:  http://{ip}:{setup_port}")
    local = uvicorn.Server(uvicorn.Config(app, host=a.host, port=a.port, log_level="warning"))
    lan = uvicorn.Server(uvicorn.Config(app, host="0.0.0.0", port=lan_port, log_level="warning",
                                        ssl_certfile=cert, ssl_keyfile=key))
    from .phone_setup import create_setup_app
    setup = uvicorn.Server(uvicorn.Config(create_setup_app(a.data, lan_port), host="0.0.0.0", port=setup_port,
                                          log_level="warning"))
    # Only one server may own signal handling; stopping any one stops all.
    lan.install_signal_handlers = setup.install_signal_handlers = lambda: None

    async def optional_setup():
        try:  # the setup link is a convenience: if its port is busy, OneSpace keeps running without it
            await setup.serve()
        except (Exception, SystemExit):
            print(f"  (Phone setup link unavailable: port {setup_port} is in use.)")

    moved = []

    async def watch_ip():
        # Home routers often hand the PC a new Wi-Fi address. The phone certificate and the phone links
        # are made for one address, so when it changes (and stays changed), restart to make new ones.
        seen = None
        while True:
            await asyncio.sleep(20)
            now = await asyncio.to_thread(lan_ip)
            if now == ip or now.startswith("127."):
                seen = None
            elif now == seen:
                print(f"  Wi-Fi address changed {ip} -> {now}; restarting for the new address.")
                moved.append(now)
                local.should_exit = lan.should_exit = setup.should_exit = True
                return
            else:
                seen = now

    async def both():
        tasks = {asyncio.create_task(local.serve()), asyncio.create_task(lan.serve())}
        extra = asyncio.create_task(optional_setup())
        watcher = asyncio.create_task(watch_ip())
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        local.should_exit = lan.should_exit = setup.should_exit = True
        watcher.cancel()
        await asyncio.gather(*tasks, extra, watcher, return_exceptions=True)

    asyncio.run(both())
    if moved:
        import subprocess
        import sys
        argv = sys.argv[1:]
        cmd = ([sys.executable, "-m", "onespace_server"] if sys.argv[0].endswith("__main__.py")
               else [sys.executable, sys.argv[0]]) + argv
        subprocess.Popen(cmd, cwd=os.getcwd(), stdout=sys.stdout, stderr=sys.stderr, stdin=subprocess.DEVNULL,
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)
                         | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))

if __name__ == "__main__":
    main()
