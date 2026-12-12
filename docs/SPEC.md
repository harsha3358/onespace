# OneSpace — Optimized Specification (v1.1)

*Save anywhere. Work offline. Synchronize everywhere. Never lose a change.*

This document revises the original OneSpace PRD v1.0. The product promise, scope and
non-goals are unchanged. What changed is **how** it is built: fewer moving parts, a sync
protocol that is correct by construction, and a build order that proves the risky part
(sync) before spending effort on five client platforms.

Everything in this document is implemented in this repository unless marked *(later)*.

---

## 1. What changed and why

| # | Original v1.0 | Optimized v1.1 | Why it is better |
|---|---|---|---|
| 1 | Upload sessions with parts (`/uploads`, `/uploads/{id}/parts`, `/complete`, 7 endpoints) | **Content-addressed encrypted chunks.** A file = ordered list of chunk IDs. Client asks *"which of these chunks are you missing?"*, uploads only those, then commits. | Resumable uploads for free (a restarted upload re-sends only missing chunks). Deduplication for free. Revisions cost almost nothing (a new revision only stores changed chunks). Restoring an old revision is a metadata write. 3 endpoints instead of 7. |
| 2 | Separate `files`, `folders`, `sync_operations`, `sync_checkpoints` tables on the server | **One node tree** (files and folders) + **one append-only change log** with a server sequence number. | Rename/move is one row update. The change log *is* the sync cursor, the activity feed and the audit trail. Device checkpoints live on the device (server stays stateless about clients). |
| 3 | Conflict detection described, but who creates the conflict copy is unspecified | **The server materializes conflicts atomically.** A commit whose `base_rev` is stale is never rejected and never overwrites: the server stores it as a sibling "conflict copy" node and flags it. | A buggy or crashing client cannot lose data. Every client (desktop, web, future mobile) gets identical behaviour without reimplementing conflict logic. |
| 4 | Filesystem notifications drive sync | **Scan-and-reconcile is authoritative; watcher events are only hints.** | Watchers miss events (sleep, overflow, edits while the app was closed, network drives). A periodic scan against a local snapshot catches everything. v1 ships polling-only; OS watchers *(later)* just trigger an early scan. |
| 5 | "Durable queue" | Durable queue **plus** stable-write detection (a file must be unchanged for 2 s before upload) and rename detection by content hash. | Avoids uploading half-written files from Office/Photoshop. Renames don't re-upload content. |
| 6 | Deletes propagate as tombstones | Tombstones + **edit beats delete** + **local deletes never hard-delete**: a remote delete moves the local file into the device's local trash. | Satisfies "never lose a change" even in the worst race (delete on laptop, edit on phone while offline). |
| 7 | Password + short-lived access + rotating refresh credentials + passkeys | **Per-device bearer tokens** (256-bit random, stored hashed, revocable). One *access code*, the same on every device, plus a *recovery key* (printed once). The code is stretched on the device into two independent halves: one wraps the file key and never leaves the device, the other is the only thing the server sees (stored as a scrypt hash). | One thing to remember. Revocation is instant (next request). Each device keeps its key in a non-extractable browser key store / OS key store, so the code is typed once per device. A forgotten code is recoverable with the recovery key; a leaked server database only allows offline guessing, so longer codes are safer. |
| 8 | PostgreSQL + MinIO + Next.js + WebSockets + ONLYOFFICE on day one | **SQLite (WAL) + disk blob store + static PWA + long-poll.** Interfaces stay swappable. | A single-owner server needs one process and one folder to back up. Postgres/S3 become a config change *(later)* when needed. Long-poll works through every proxy and needs no extra dependency. |
| 9 | Document editor integration (ONLYOFFICE/Collabora) in Phase 4 | **Edit with the apps you already have.** Synced folders are normal folders, so Word, Excel, VS Code, Photos edit them natively, offline. The web app previews; it does not edit Office files. | Removes the hardest, least reliable integration and the E2EE/editor contradiction in §8.5 of v1.0 entirely. |
| 10 | Tauri/Rust desktop first, mobile after | **Phase 0 ships a reference sync client (Python)** that exercises the full protocol, with an acceptance test suite. The Tauri/Rust client *(later)* is a port of a proven protocol, verified by the same tests. Mobile starts as the installable PWA. | De-risks the one part that can destroy data before investing in UI across 5 platforms. |
| 11 | Backups described abstractly | Chunks are immutable, so **incremental backup = copy new chunk files + an online SQLite snapshot**. One command. | Simple enough to actually run every 6 hours. |

---

## 2. Architecture

```
 ┌───────────────┐   ┌───────────────┐   ┌──────────────┐
 │ Desktop agent │   │  Web / PWA    │   │ Mobile (PWA) │   clients encrypt/decrypt;
 │ folder sync   │   │ browse, up/dl │   │              │   server never sees plaintext
 └──────┬────────┘   └──────┬────────┘   └──────┬───────┘
        │  HTTPS, Bearer device token           │
        └───────────────┬───────────────────────┘
                 ┌──────▼──────────────────────────┐
                 │ OneSpace server (FastAPI, 1 proc)│
                 │  auth · nodes · revisions ·      │
                 │  chunks · change log · trash     │
                 ├───────────────┬──────────────────┤
                 │ SQLite (WAL)  │ blobs/ab/abcd…   │  ← back up this one folder
                 └───────────────┴──────────────────┘
```

Modular monolith, single process. Server modules: `auth`, `tree` (nodes, revisions,
conflicts, trash), `chunks`, `sync` (change log, long-poll), `admin` (devices, usage, backup).

## 3. Data model (server)

| Table | Purpose |
|---|---|
| `owner` | scrypt hashes of the code's and recovery key's auth halves, key envelopes |
| `devices` | id, name, platform, token hash, created, last_seen, revoked_at |
| `nodes` | id, parent_id, kind (file/folder), name, current rev, size, favorite, conflict_of, deleted_at, seq |
| `revisions` | id, node_id, parent_rev, manifest (chunk IDs), size, file_hash, device_id, created_at, seq |
| `chunks` | id (keyed HMAC of plaintext), size, sha256 of stored ciphertext |
| `changes` | **seq** (monotonic), node_id, op, device_id, at — the change log |
| `idempotency` | (device_id, key) → stored response |

Rules: UUIDs for node/revision/device IDs; all timestamps UTC; every mutation is one
transaction that bumps `seq` and appends to `changes`; device clocks are never used for ordering.

## 4. Encryption

```
access code ──PBKDF2-SHA256 (600k, 64 B)─┬─► bytes 0-31  wrap key ──AES-GCM unwrap──┐
                                          └─► bytes 32-63 auth (sent; server stores scrypt) │
recovery key (random, shown once) ─────────► RK ─────────────────AES-GCM unwrap──┤
                                                                  ▼
                                                     master key MK (256-bit, random)
                                     ┌──────────────────┴──────────────────┐
                        K_enc = HMAC(MK,"onespace/enc")        K_mac = HMAC(MK,"onespace/mac")
                                     │                                      │
      chunk blob = nonce ‖ AES-256-GCM(K_enc, chunk, aad=chunk_id)   chunk_id = HMAC(K_mac, chunk)
```

- The server stores only wrapped copies of MK. It cannot decrypt content.
- `chunk_id` is a keyed HMAC, so dedup works within the vault but chunk IDs reveal nothing to the server.
- Integrity is checked three times: server checks SHA-256 of uploaded ciphertext; client checks the GCM tag; client recomputes `chunk_id` from the plaintext.
- Chosen primitives are all available in browser WebCrypto, so the web app is a full E2EE client.
- **Known trade-off (v1):** file and folder *names* and sizes are visible to your own server. Name encryption *(later)* is a contained change to the `nodes.name` column.
- Desktop stores MK with Windows DPAPI (per-user OS protection); other OSes use a 0600 key file until the Tauri client uses the OS keychain.

## 5. Sync protocol

**Push (client → server)**

1. Split file into 4 MiB chunks, compute `chunk_id`s, encrypt.
2. `POST /chunks/missing {ids}` → upload only the missing ones with `PUT /chunks/{id}`.
3. `POST /files/commit {node_id|null, parent_id, name, base_rev, manifest, size, file_hash, idempotency_key}`.
   Server, in one transaction:
   - `node_id` null → create file (name collision → auto-suffix `name (2).ext`).
   - `base_rev == current` → new revision. Normal case.
   - `base_rev != current` → **conflict**: create sibling `name (conflict from <device> <date>).ext`, flag `conflict_of`. Returns `status: "conflict"`.
   - node is in trash → **restore it** with the new revision (edit beats delete). Returns `status: "restored"`.
   - any manifest chunk missing → `409 UPLOAD_INCOMPLETE` with the missing list.
4. Repeating a request with the same `idempotency_key` returns the original response.

**Pull (server → client)**: `GET /sync/changes?cursor=N` returns the latest state of every
node changed after `N` (cursor = server `seq`, paginated). `GET /sync/wait?cursor=N` long-polls
until something changes. The client stores its cursor only after applying the page.

**Delete**: `DELETE /nodes/{id}?base_rev=R`. If R is stale (someone edited after you last saw
it) the delete is refused with `REVISION_CONFLICT` and the client re-downloads instead.

**Client loop** (desktop agent, every few seconds or when long-poll fires):

```
scan local folders → diff against local snapshot DB → enqueue ops (durable, before any network)
push queue (backoff with jitter on failure; op removed only after server ack)
pull change log → apply remote changes atomically (temp file + rename), skipping paths with pending local ops
```

## 6. API (`/api/v1`, Bearer device token, JSON errors `{error:{code,message}}`, `X-Request-ID` on every response)

| Area | Endpoints |
|---|---|
| Setup / auth | `GET /setup/status` · `POST /setup` · `POST /auth/login` · `POST /auth/logout` · `GET /auth/me` |
| Access | `GET /auth/params` (salt) · `POST /auth/login` (returns key envelopes) · `PUT /auth/code` (change code) · `GET /vault` |
| Devices | `GET /devices` · `DELETE /devices/{id}` |
| Tree | `GET /nodes/{id}` · `GET /nodes/{id}/children` · `POST /folders` · `PATCH /nodes/{id}` (rename/move/favourite) · `DELETE /nodes/{id}` · `POST /nodes/{id}/restore` · `GET /nodes/{id}/path` |
| Content | `POST /chunks/missing` · `PUT /chunks/{id}` · `GET /chunks/{id}` · `POST /files/commit` |
| Revisions | `GET /nodes/{id}/revisions` · `POST /nodes/{id}/revisions/{rev}/restore` |
| Views | `GET /search?q=` · `GET /recent` · `GET /favorites` · `GET /trash` · `GET /conflicts` · `POST /conflicts/{id}/resolve` · `GET /activity` · `GET /storage/usage` |
| Sync | `GET /sync/changes` · `GET /sync/wait` |
| Ops | `GET /healthz` · `POST /trash/purge` |

Error codes: `AUTHENTICATION_FAILED, DEVICE_REVOKED, RATE_LIMITED, REVISION_CONFLICT, UPLOAD_INCOMPLETE,
CONTENT_INTEGRITY_FAILED, NAME_INVALID, FILE_NOT_FOUND, VALIDATION_FAILED, ALREADY_INITIALIZED`.

## 7. Clients

| Client | v1 status | Responsibilities |
|---|---|---|
| Desktop agent (`onespace_client`) | **Built** (Python reference) | Map local folders ↔ cloud folders, scan/reconcile, durable queue, E2EE, local trash, pause/resume, ignore patterns, CLI |
| Web / PWA (`/`) | **Built** | Login + vault unlock, browse, upload (drag & drop, folders; same name = new version), download, preview (images, PDF, text, audio, video), folders, rename/move, favourites, recent, search, trash, version history, conflicts, devices, activity, storage |
| Tauri desktop | *later* | GUI + tray around a Rust port of the agent, OS watchers, keychain |
| Native mobile | *later* | Background sync, offline pinning beyond PWA limits |

## 8. Backup & recovery

- `python -m onespace_server.backup <dest>`: online SQLite snapshot + copy of new chunk files + a manifest with SHA-256 of the DB snapshot. Chunks are immutable, so repeat runs are incremental. Schedule it every 6 h (Task Scheduler / cron) to an independent disk; the content is already encrypted.
- Restore = stop server, copy `onespace.db` and `blobs/` back, start.
- Lost device → revoke it in *Devices*. Forgotten access code → sign in with the recovery key and set a new code. `python -m onespace_server.reset_password` on the server signs every device out.
- Trash retention: 30 days, then `POST /trash/purge` (unreferenced chunks are garbage-collected).

## 9. Acceptance criteria → tests

Every v1.0 release criterion that applies to v1.1 has an automated test in `tests/test_acceptance.py`:

| v1.0 criterion | Test |
|---|---|
| Offline modifications survive restarts / pending ops survive crashes | `test_offline_edit_survives_restart` |
| Sync resumes after reconnection | `test_offline_edit_survives_restart` |
| Concurrent edits never silently destroy changes | `test_concurrent_edit_creates_conflict_copy` |
| Interrupted transfers resume | `test_upload_resumes_only_missing_chunks` |
| Deleted files not resurrected by stale devices | `test_stale_device_does_not_resurrect` |
| Edit beats delete | `test_edit_beats_delete` |
| Revision restoration | `test_revision_restore` |
| Device revocation effective | `test_device_revocation` |
| Server cannot read content | `test_server_stores_only_ciphertext` |
| Idempotent writes | `test_idempotent_commit` |
| Rename does not re-upload | `test_rename_detected_without_reupload` |
| Removing a folder mapping never deletes local files | `test_remove_mapping_keeps_files` |
| Backup restore | `test_backup_and_restore` |

## 10. Roadmap (re-ordered)

| Phase | Deliverable | Exit criteria |
|---|---|---|
| **0 (done here)** | Server, reference agent, web PWA, acceptance suite | All acceptance tests green; two agents + web stay consistent |
| 1 | Run it for real for 2–4 weeks on your own files behind Tailscale/WireGuard + TLS | Zero data-loss incidents; measure sync latency |
| 2 | Tauri desktop (Rust port of agent, tray, OS watchers, keychain) | Same acceptance suite passes against Rust agent |
| 3 | Name encryption, passkey login, OS-level offline pinning in PWA | — |
| 4 | Native mobile background sync; Postgres/S3 backends if storage outgrows one disk | — |

## 11. Deployment (single owner, zero cost)

| Need | Free choice | Why |
|---|---|---|
| Server + storage | Your own PC (or Oracle Cloud Always Free VM later) | Persistent disk of hundreds of GB at no cost. Serverless hosts (Vercel etc.) have no persistent disk and charge for blob storage. |
| Remote access + HTTPS | Tailscale (free personal plan) + `tailscale serve` | No open router ports; real HTTPS certificate, which browsers require for WebCrypto. |
| Off-site backup | `backup` command to a USB disk or a free cloud-drive folder | File contents are already encrypted. |


- Run the server on a home machine or small VPS. Put it behind **Tailscale/WireGuard** (no public ports), or a reverse proxy with TLS (Caddy). Never expose it over plain HTTP outside localhost.
- Data lives in one folder (`ONESPACE_DATA`, default `./data`).
- Health: `GET /api/v1/healthz`. Logs are structured JSON lines with request IDs.
