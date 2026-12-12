# OneSpace

> **MEMO — From the CEO's desk. To: All Staff. Re: Where your files live now.**

Team,

After careful review, leadership has concluded that paying a monthly fee to rent a folder is not, in fact, a "strategy." Effective immediately, we have our own cloud. It runs on one PC. It costs **₹0 / $0**. Please hold your applause; I know it's hard.

**OneSpace** is a private, end-to-end encrypted file sync system. Your files live on our own disk, encrypted. Even the server can't read them, which puts it one step ahead of most of you on discretion.

What you get:

- **Web app** (installs on your phone like a real app): browse, upload, preview, version history, trash, conflicts, devices, and a spreadsheet editor.
- **Offline mode.** Edits made without internet are queued, encrypted, and synced when you reconnect. Yes, even on the train. No, that is not an excuse to stop working.
- **Desktop agent.** Keeps real folders on your laptop in sync. Never deletes your local files, which is more restraint than I've seen in some departments.

The full rationale lives in [docs/SPEC.md](docs/SPEC.md), for those who read things.

---

## 1. Start the server

The fast way: **[download OneSpace-Setup.zip](https://github.com/harsha3358/onespace/releases/latest/download/OneSpace-Setup.zip)**, unzip it, and run **`Install OneSpace.cmd`**. It installs everything, puts an icon on the Desktop, and starts OneSpace at login. Even Marketing has done it.

The manual way, for engineers who distrust double-clicking:

```powershell
python serve.py
```

Open **http://localhost:8750** and create your account:

1. **Username** — what you type to sign in.
2. **Access code** — one code for every device. It also encrypts your files and never leaves your device as-is. Longer is safer. "1234" is a resignation letter.
3. **Recovery key** — shown **once**. Write it down. Keep it offline. Do not email it to yourself; we've talked about this.

Each device stays signed in until you sign it out. First-time setup only works on the server PC itself, so no one can hijack a fresh install. You're welcome.

### More than one person

Yes, your colleagues can have accounts too. Everyone gets their own username, code, files and devices. Nobody sees anyone else's files. HR loves this.

- On the server PC: **Create account** on the sign-in page.
- Anywhere else: an invite code is required. **Settings → Invite someone** gives a one-time code, valid for 2 days.
- Installs from before accounts existed keep their files under the username `main`.

All data lives in `onespace\data\`. Do not touch it. Do not "tidy it up."

## 2. Sync a folder from a computer

Requires Python 3.11+. Three commands. I believe in you.

```powershell
python -m onespace_client login --server http://localhost:8750 --user YOURNAME
```

```powershell
python -m onespace_client add "C:\Users\<you>\Documents" --cloud Documents
```

```powershell
python -m onespace_client run
```

Or double-click **`start-agent.bat`** after logging in once.

| Command | What it does |
|---|---|
| `status` | What's synced, waiting, in conflict or needs attention |
| `sync` | Sync once, now |
| `list` | List synced folders |
| `pause` / `resume <folder>` | Pause or resume a folder |
| `remove <folder>` | Stop syncing. **Deletes nothing.** Breathe. |
| `retry` | Retry items that needed attention |
| `logout` | Sign this computer out |
| `login --recovery` | Sign in with the recovery key |

Auto-start: `Win + R` → `shell:startup` → drop a shortcut to `start-agent.bat` in there.

**House rules the agent follows** (more than I can say for the break room):
- Never deletes local files. Things deleted elsewhere go to `%USERPROFILE%\.onespace\trash`.
- Two people edit the same file? Both versions are kept. Settle it in a meeting.
- Files still being written are skipped until they settle.
- Lock files, `.git`, `node_modules` and similar clutter are ignored.

## 3. Phones, and working "from anywhere"

**Same Wi-Fi:** OneSpace also serves HTTPS on port **8751** with a private certificate. Open **Devices → Connect a new device**, scan the QR code, and follow the page. Phones must trust the OneSpace certificate once, or Chrome refuses to install the app and shows a red ✖. Think of it as onboarding.

**Anywhere else:** use **Tailscale** (free, up to 100 devices). No router ports, no heroics.

1. Install Tailscale on the server PC and your phone, same account.
2. On the server PC, once:
   ```powershell
   tailscale serve --bg 8750
   ```
3. Open the `https://…ts.net` address it prints, sign in, and install the app. Real certificate, only your devices can reach it.
4. Other laptops: `python -m onespace_client login --server https://your-pc.tailnet-name.ts.net`

### "Why not just put it on Vercel?"

Because Vercel's free tier has no persistent disk and about 1 GB of storage. A sync server needs both. We would either pay or lose data, and I refuse to present either at the board meeting. Want it running 24/7 without a PC on? **Oracle Cloud Always Free** gives ~200 GB at no cost. Run `python serve.py --host 127.0.0.1` there and add Tailscale.

## 4. Backups (sync is not a backup — say it with me)

```powershell
python -m onespace_server.backup "D:\OneSpace-Backup" --data data
```

Or edit and run `backup.bat`. Backups are incremental. Every 6 hours, automatically:

```powershell
schtasks /Create /SC HOURLY /MO 6 /TN "OneSpace backup" /TR "\"C:\path\to\OneSpace\backup.bat\""
```

File contents in backups stay encrypted, so a cloud drive is a fine destination. File *names* are visible in the database copy, so maybe don't name things `salary-negotiation-final-v3.xlsx`.

**Restore:** stop the server, copy `onespace.db` and `blobs\` back into `onespace\data\`, start the server.

**Incident response:**
- **Forgot your code?** "Forgot code?" on sign-in, enter the recovery key, pick a new code. Nobody can reset it without that key, including me. Especially me.
- **Sign every device out?** On the server PC: `python -m onespace_server.reset_password --data data`
- **Lost a device?** Web app → Devices → Remove. Locked out on its next request.

## 5. How it works (the investor version)

- Files are cut into 4 MB pieces, each encrypted with **AES-256-GCM** on your device. The server stores only ciphertext.
- Uploads send only pieces the server lacks: interrupted uploads resume, duplicates are free, old versions are cheap.
- Every change gets a sequence number. Devices ask "what changed since #N?", so clock drift is irrelevant. Unlike your timesheets.
- A save that missed someone else's edit becomes a **conflict copy**, never a casualty.
- Deleted on one device, edited on another? The edit wins. Initiative is rewarded here.

## 6. Tests

```powershell
python -m unittest discover -s tests -v
```

35 tests: offline edits surviving restarts, conflicts, resumable uploads, no zombie files, edit-beats-delete, revision restore, device revocation, ciphertext-only storage, accounts, phone access, backup/restore. They all pass. Set the bar accordingly.

## Org chart

```
onespace/
├── serve.py, autostart.py, OneSpace.pyw, *.bat
├── onespace_server/   FastAPI server, SQLite, encrypted blob store, backup, phone setup
│   └── web/           the web app / PWA (no build step, no drama)
├── onespace_client/   desktop sync agent: crypto, keystore (Windows DPAPI), engine, CLI
├── installer/         Windows installer and setup-zip builder
├── tests/             the reason we sleep at night
└── docs/SPEC.md       the specification
```

That's all. Back to work.

— *The CEO*
