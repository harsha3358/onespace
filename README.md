# OneSpace

**Your files. Everywhere. Even offline.** A private, end-to-end encrypted file sync system
that you own completely and that costs **₹0 / $0** to run.

- **Server**: one Python process on your own PC. Your files are stored on your own disk, encrypted.
- **Web app** (also installable on your phone as an app): browse, upload, preview, download, version history, trash, conflicts, devices.
- **Works offline in the app too**: folders you visited and files you opened stay available; new folders, uploads, renames, moves, trash and spreadsheet edits made offline are queued on the device (encrypted) and synced in order as soon as the server is reachable again.
- **Desktop agent**: keeps real folders on your laptop (e.g. `Documents\Work`) in sync, works offline, catches up when you reconnect.

What changed from the original plan, and why, is in [docs/SPEC.md](docs/SPEC.md).

---

## 1. Start the server (this PC)

**Easiest:** open **`For You/1 - Laptop (Windows)`** and double-click **`Start OneSpace (Windows).cmd`**. It installs what's needed, starts the server minimized, and opens OneSpace in its own window. `For You/HOW TO USE.txt` walks through Windows, iPhone and Android setup.

Or double-click **`start-server.bat`**, or run:

```powershell
python serve.py
```

Then open **http://localhost:8750** in your browser and create your account:

1. **Username**: the name you type when you sign in.
2. **Access code**: one code you type on every device (laptop, phone, tablet) to sign in. It also encrypts your files, and it never leaves your device as-is. Longer is safer.
3. **Recovery key**: shown once. Write it down or download it, and keep it offline. It is the only way back in if you forget the access code.

Each device stays signed in until you sign it out, so you only type the code once per device.

First-time setup is only allowed from the server PC itself (localhost), so nobody else can take over a fresh install.

### More than one person

One OneSpace can hold several separate accounts. Each has its own username, access code, files and devices, and nobody can see anyone else's files.

- On the server PC, anyone can choose **Create account** on the sign-in page.
- From any other device, they need an invite code: sign in, open **Settings → Invite someone**, and give them the code (it works once, for 2 days). They choose **Create account**, enter the code, and pick their own username and access code.
- A OneSpace set up before accounts existed keeps all its files; its username is `main`.

Your encrypted files and database live in `onespace\data\`.

## 2. Sync a folder from a computer

On any computer that has Python 3.11+ and this folder:

```powershell
python -m onespace_client login --server http://localhost:8750 --user YOURNAME
```

```powershell
python -m onespace_client add "C:\Users\<you>\Documents" --cloud Documents
```

```powershell
python -m onespace_client run
```

Or double-click **`start-agent.bat`** after logging in once. Other commands:

| Command | What it does |
|---|---|
| `status` | Shows what's synced, waiting, in conflict or needing attention |
| `sync` | Runs one sync now |
| `list` | Lists synced folders |
| `pause <folder>` / `resume <folder>` | Pauses or resumes a folder |
| `remove <folder>` | Stops syncing. **Deletes nothing**, locally or in the cloud |
| `retry` | Retries items that needed attention |
| `logout` | Signs this computer out |
| `login --recovery` | Signs in with your recovery key instead of the access code |

To start syncing automatically at login: press `Win + R`, type `shell:startup`, and put a shortcut to `start-agent.bat` there (do the same with `start-server.bat` on the server PC).

**Safety rules the agent follows:** it never deletes your local files. If something is deleted on another device, the local copy goes to `%USERPROFILE%\.onespace\trash`. If two devices edit the same file, both versions are kept. Files that are still being written are skipped until they're stable. Office lock files, `.git`, `node_modules` and similar are ignored.

## 3. Use it from your phone or anywhere — free

**iPhone or Android on the same Wi-Fi (no extra software):** `start-server.bat` / the `For You` launcher also serve OneSpace over HTTPS at `https://<this PC's IP>:8751` using a private certificate made on this PC. Install `For You/2 - iPhone/OneSpace-iPhone.mobileconfig` on the iPhone once, then turn it on under Settings → General → About → Certificate Trust Settings. On Android install `For You/3 - Android/OneSpace-Android-certificate.crt` as a CA certificate (Settings → search "CA certificate"). Step-by-step: `For You/HOW TO USE.txt`.

**From anywhere:**

Browsers only allow encryption on secure (`https://`) pages, and you don't want to open ports on your router. The free, safe way is **Tailscale** (free for personal use, up to 100 devices):

1. Install Tailscale on the server PC and on your phone, and sign in to both with the same account.
2. On the server PC, run once:
   ```powershell
   tailscale serve --bg 8750
   ```
   It prints an address like `https://your-pc.tailnet-name.ts.net`, with a real HTTPS certificate, reachable only by your own devices.
3. Open that address on your phone, sign in, then use the browser's **Add to Home screen** to install OneSpace as an app.
4. Other laptops: `python -m onespace_client login --server https://your-pc.tailnet-name.ts.net`

### Why not Vercel?

Vercel's free tier runs short-lived functions without a disk, and Vercel Blob's free storage is small (around 1 GB) and billed beyond that. A sync server needs a database and storage that persist, so Vercel would cost money, or lose data, as soon as you have real files. Your own disk is free and has hundreds of GB. If you later want it running 24/7 without leaving a PC on, **Oracle Cloud "Always Free"** gives a small VM with ~200 GB of disk at no cost: run `python serve.py --host 127.0.0.1` there and add Tailscale the same way.

## 4. Backups (sync is not a backup)

```powershell
python -m onespace_server.backup "D:\OneSpace-Backup" --data data
```

Or edit and double-click `backup.bat`. Backups are incremental: file pieces never change, so only new ones are copied. To run it every 6 hours automatically:

```powershell
schtasks /Create /SC HOURLY /MO 6 /TN "OneSpace backup" /TR "\"C:\path\to\OneSpace\backup.bat\""
```

File contents in backups are encrypted, so a free cloud drive (e.g. a Google Drive for desktop folder) is a fine destination. File *names* are visible in the backed-up database, though.

**Restore:** stop the server, copy `onespace.db` and `blobs\` from the backup into `onespace\data\`, start the server.

**Forgot your access code?** On the sign-in screen choose "Forgot code?", enter the recovery key, and pick a new code. Nobody can reset the code without the recovery key, because the code is what encrypts your files.
**Sign every device out at once?** On the server PC: `python -m onespace_server.reset_password --data data`.
**Lost a device?** Web app → Devices → Remove. It's locked out on its next request.

## 5. How it works (short)

- Files are split into 4 MB pieces. Each piece is encrypted with AES-256-GCM on your device and named by a keyed fingerprint. The server stores only ciphertext and can't read your files.
- Uploads send only the pieces the server doesn't have yet. So interrupted uploads resume, duplicate files cost nothing, and old versions are cheap.
- Every change gets a server sequence number. Devices ask "what changed since #N?", so timestamps and clock drift don't matter.
- A save from a device that missed someone else's edit is never thrown away. It becomes a "conflict copy" next to the original, shown under **Conflicts**.
- If a file is deleted on one device but edited on another, the edit wins and the file comes back.

## 6. Tests

```powershell
python -m unittest discover -s tests -v
```

22 acceptance tests cover the release criteria from the spec: offline edits surviving restarts, conflict copies, resumable uploads, no resurrection of deleted files, edit-beats-delete, revision restore, device revocation, ciphertext-only storage, idempotency, rename detection, backup/restore and more.

## Project layout

```
onespace/
├── serve.py, start-server.bat, start-agent.bat, backup.bat
├── onespace_server/      FastAPI server, SQLite, encrypted blob store, backup, password reset
│   └── web/              the web app / PWA (no build step)
├── onespace_client/      desktop sync agent: crypto, keystore (Windows DPAPI), engine, CLI
├── tests/                acceptance tests
└── docs/SPEC.md          the optimized specification
```
