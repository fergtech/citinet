# Security Model — Citinet Hub

> Last updated: 2026-12-05. Describes what is implemented, checked against the code
> (`api/`, `admin-sidecar/`, `src/app/utils/crypto.ts`), not against commit messages.
> Sections carry the date they were last reviewed. Anything marked **open** is a known gap.

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Email
**alerts@citinet.io**. Include what you found, how to reproduce it, and which
hub version or image tag you saw it on. 

---

## The shape of the system

- **The portal** (`citinet.cloud`, this repo's `src/`) is static UI hosted on Vercel. It
  holds no hub data. The hub also bundles and serves its own copy of the UI, and once you
  sign in the portal hands you off to your hub's own HTTPS address, so no single shared
  origin holds every hub's session and encryption keys (see "Hub-origin handoff").
- **A hub** is a set of Docker containers on a machine its community controls. The hub
  admin controls the API server, the database and the storage, but never the JavaScript
  members run if they use the portal's copy. That separation is what makes client-side
  encryption meaningful.
- **Central services are minimal:** the public hub registry, and a cert broker that issues
  `<slug>.hub.citinet.cloud` certificates. A hub proves ownership of its own slug with a
  per-hub secret (`HUB_CERT_SECRET`). The hub never holds DNS or domain credentials.

---

## What is protected

### End-to-end encryption (client-side ECDH P-256 + AES-GCM)
**Files:** `src/app/utils/crypto.ts`, `api/server.js`

| Data | Protection |
|---|---|
| Direct messages | ECDH P-256 per-conversation key, encrypted in the browser before sending |
| Notes | AES-GCM in the browser; the server stores `{"_citinet_enc":1,"ct":"..."}` |
| File content | AES-GCM in the browser before upload; storage receives ciphertext only |
| Private keys | Never leave the browser (IndexedDB) except inside an encrypted backup |
| Key backup | Wrapped with Argon2id under a separate app-generated recovery phrase; the server never sees the plaintext key |

Even with full database or storage access, a hub admin cannot read encrypted content
without a member's key.

**Fail-closed on insecure pages.** Browsers only expose `crypto.subtle` on secure origins.
If a hub is opened over plain `http` (see "Optional plain-http local access"), the app
refuses to save private notes, messages or files rather than quietly storing them
unencrypted (`assertEncryptionAvailable()` throws `InsecureConnectionError`), and shows an
explanatory placeholder for content it can't decrypt there.

### Recovery phrase, separate from the login password
Login and encryption are independent secrets. `generateRecoveryPhrase()` produces a
7-word, ~56-bit phrase at signup, shown once, used only to wrap the key backup. Guessing a
login password (for example by brute-forcing a bcrypt hash obtained through DB access) grants
login only, not access to encrypted content. Accounts created before this change migrate on
first login: the app silently tries the old password-derived unwrap, then re-wraps under a
fresh recovery phrase and displays it.

### Hub-origin handoff
After sign-in, the portal moves the session to the hub's own HTTPS UI so the shared
`citinet.cloud` origin doesn't accumulate every hub's session and keys. The session and E2E key
material cross origins in the URL **fragment** (never sent to a server, never in a `Referer`),
are read once by the hub-origin app and stripped from the address bar immediately
(`src/app/utils/hubHandoff.ts`). If the hub has no public HTTPS address, the portal falls
back to same-origin hosting. Consequence to know about: the portal's own code is trusted at
the moment of handoff, so a compromised portal deployment could capture handoffs. This is an
inherent property of having a central entry point.

### Account export and portable accounts
- **Export** (`api/accountExport.js`, `src/app/utils/accountExport.ts`) builds a zip of the
  requesting member's own data, decrypted on the device.
- **Portable account package** (`.citinet-account`) bundles data and encryption keys for
  moving to another hub. It is encrypted with a key from **Argon2id** (64 MiB, t=3, p=1) over
  a secret you choose, then AES-256-GCM (`src/app/utils/portableContainer.ts`). Anyone who
  has the file and the secret has your account's keys, so treat both like a password manager export.

### File storage
- Object keys are `{userId}/{uuid}`; original filenames never appear in the storage layer.
  The filename-to-key mapping exists only in Postgres (`hub_files.file_name`). All upload
  routes use random UUID keys, and no user-supplied name is used as a path segment.
- **Intentional sharing only.** A file appears in the hub-wide Files library only if it has
  `shared_to_library = true`, which only an explicit share gesture sets. Photos attached to
  a post or reply don't leak into the library.
- **Upload blocklist:** `BLOCKED_UPLOAD_EXTENSIONS` rejects classic executables and scripts
  (`.exe`, `.bat`, `.sh`, `.ps1`, `.cmd`, `.msi`, `.dmg`, `.scr`, `.com`, `.vbs`, `.js`,
  `.jar`, `.jse`, `.wsf`) in both multer instances and the streaming `/api/files` path.
- **Serve-time content-type enforcement:** `getSafeInlineContentType()` allows only
  `image/*`, `video/*`, `audio/*` and `application/pdf` to be served inline. Everything else is
  forced to `application/octet-stream` with `attachment`, on every file-serving route. This
  closes the stored-XSS path where an uploaded HTML or SVG file could render in the hub's origin.
- **Header safety:** `sanitizeFilename()` (basename + character whitelist) is applied wherever a
  stored name is placed in a response header.

### Authentication and sessions
- bcrypt (`bcryptjs`, cost 10).
- Password strength, not just length: minimum 10, common-password blocklist, trivial-pattern
  rejection, enforced identically on register and change-password (`passwordStrengthError()`
  in `server.js`, mirrored client-side in `passwordStrength.ts`).
- Usernames limited to `^[a-zA-Z0-9_-]{2,30}$` (they flow into email subject lines, so an
  open charset was a header-injection surface).
- Rate limits: `authLimiter` (10 requests / 15 min on login and register), `apiLimiter` (300 /
  min), `aiLimiter` (20 / min).
- Sessions live in Postgres (`hub_sessions`) with a 30-day sliding expiry, purged server-side
  every 6 hours. `POST /api/auth/logout` deletes the token server-side.
- Bearer-token auth with no cookies, so cross-site form submissions can't carry credentials.
- **Join approval:** new accounts are `pending` until a hub admin approves them; every
  protected route rejects pending accounts with 403 (the founding admin is auto-approved).
  This is the mitigation for "a stranger on the Wi-Fi gets instant access".

### Authorization
A route-by-route audit (2026-08-05) found and fixed two gaps: `GET /api/mod-log` lacked a
role check, and `PATCH`/`DELETE /api/initiatives/:id` lacked an ownership check. Comms
(2026-09-08) got its own review (below). **Routes added since those reviews have not had a
full audit.** The `api/server.js` file now has over 215 route definitions, plus
`comms.js`, `accountExport.js` and `hubTools.js`. A fresh pass is on the backlog.

### Comms (calls and broadcasts) — reviewed 2026-09-08
- Every REST route requires `authenticate`. Minted LiveKit tokens are scoped to one room.
- WebSocket signaling validates the token against `hub_sessions` before upgrading.
- **Gap found and fixed:** any member could mint a join token for any live room by name,
  including a broadcast in a private space. `POST /api/comms/token` now re-checks space
  membership on every join of a space-scoped room, and `GET /api/comms/live` hides
  space-scoped rooms from the hub-wide list.
- Exposed media ports (`7881/tcp`, `50000-50100/udp`) are inherent to self-hosting WebRTC.
  LiveKit's own admin API shares the signaling port, so a leaked `LIVEKIT_API_KEY`/`SECRET`
  would let someone manage rooms directly. Keep that secret like any other credential.

### Network exposure
- `citinet-api` binds to `127.0.0.1` only for wizard-created hubs. `citinet-caddy` is the
  only intended entry point from another device, so there is no plain-HTTP path to
  `/api/auth/login` from the LAN.
- Postgres and storage are bound to loopback or the internal Docker network only.
- **hub1 (the maintainer's own hub) is a deliberate exception.** Its hand-edited config also
  binds port 9090 on its LAN and Tailscale addresses in plain HTTP for mobile discovery and
  mesh access. That is not what `scriptGenerator.ts` produces for new hubs.

### Optional plain-http local access (off by default)
An admin can enable `http://<slug>.local` for networks with no internet
(`api/caddyConfig.js`). It covers only the `.local` name, never the HTTPS hostname. Over
plain HTTP, anyone on the network can read traffic and the browser disables encryption, so
private notes, messages and files are switched off on that page (see "Fail-closed" above).
The admin UI states this. Feed posts and logins on that page are not protected in transit.

### Hub-hosted apps — admin-only by design
An admin can upload a built web app (a zip) that the hub serves at `/apps/<slug>/`
(`api/hubApps.js`). Upload is admin-only because **served apps share the hub's origin**, so
a member-uploaded app could read the hub UI's `localStorage` (session and E2E keys). Zip
limits apply (100 MB archive, 5,000 files, 50 MB per file, 250 MB total) and responses
carry `X-Content-Type-Options: nosniff`. Opening uploads to members is gated on serving
apps from their own origin. A malicious or compromised **admin** can still publish a script
that runs in members' sessions on that origin. Only install apps you trust.

### Library / Knowledge Vault
Imported HTML can run script, and the hub origin holds the session and keys, so every HTML
response from the vault is served with `Content-Security-Policy: sandbox` (opaque origin, no
storage access). PDFs, EPUBs and images are inert and served with `nosniff`. Vault content
lives in its own tables and under a separate storage prefix, so it can't appear in Files.
Viewer URLs are capability links (a signed grant in the path), because iframes and PDF
viewers can't send an `Authorization` header. A grant is an HMAC bound to one source, valid
for **30 minutes**, and signed with a random secret generated at API start, so all links die
on restart and viewers simply request a fresh one. Grants aren't tied to a user, so anyone who
is handed a live URL can read that source until it expires. Imports are admin-only.

### Outside (external feeds)
`api/externalFeeds.js` fetches RSS, Google News, Bluesky, Reddit and Threads on the hub's
behalf, so it is an SSRF surface. It refuses private, loopback, link-local (including the
cloud metadata range) and tailnet addresses, pins the resolved address for the connection
(no DNS-rebinding window), and re-validates on every redirect, with a redirect cap. Feeds
are opt-in per member.

### Stack admin and update watchdog (`citinet-admin`)
`admin-sidecar/` mounts the Docker socket, so it can control every container on the host.
The mitigations are layered:
- It publishes **no ports**; the only path to it is `citinet-api`, over the internal network.
- `citinet-api` first checks that the caller is a hub admin, and then presents a shared
  secret (`x-admin-token`) that the sidecar checks.
- Restart is limited to a hardcoded allowlist: `citinet-backup` and `citinet-livekit`.
  `citinet-db`, `citinet-storage`, `citinet-caddy`, `citinet-api` and the sidecar itself are
  excluded because a bad remote restart of those is far more disruptive.
- **Update watchdog:** every 6 hours it compares each running Citinet image with what its
  registry tag now points to and raises a warning. It **never updates on its own**. An
  admin must click "Update now". Only `citinet-api` can be swapped from the UI. The swap
  pulls, parks the old container, starts the new one with the same config, waits for it
  to be healthy, and restores the old one on any failure.
- Net effect: a hub admin's *web* session can now read container state and recent log lines
  and restart those two services, which previously needed shell access to the machine. The
  update path also means a compromised **image registry or publisher account** could ship code
  to hubs that click Update. Only anonymous-access GHCR images are checked (Citinet's own).

### Backups
`citinet-backup` takes nightly database and file backups. If the opt-in off-site push is set
up, the copy is encrypted client-side by restic (AES-256, keyed by `RESTIC_PASSWORD`) before
it leaves the machine, so the remote provider never sees plaintext. Local backups contain
the same data as the live database, including session tokens. Store them accordingly.
A restore drill and failure alerts are built into the sidecar (see `docs/hub-setup.md`).

### Infrastructure hardening
- `helmet()` security headers on the API. CSP is left off deliberately because the SPA and
  hub-hosted content need their own policies; CORP/COEP are relaxed so avatars and banners
  can load cross-origin.
- All SQL uses parameterized queries. React escapes rendered output by default.
- `javascript:` and `data:` URLs are rejected in featured-item `image_url` (`isSafeMediaUrl()`).
- **CORS is a wildcard on purpose.** `Access-Control-Allow-Origin: *` is safe here because
  auth is bearer-token-only with no cookies: a hostile site can't attach a victim's session
  automatically. Don't restrict it without also reconsidering the auth model. (The old
  `CORS_ORIGIN` environment variable is not read by the code.)
- `trust proxy` is enabled for correct client IPs behind Caddy/Tailscale.

---

## What is NOT protected

### Metadata visible to someone with database access

| Data | Status |
|---|---|
| Usernames, emails, display names | Plaintext in `hub_users` |
| Feed posts, polls, events, mod log | Plaintext. Public community content by design |
| File names | Plaintext in `hub_files.file_name`, though storage keys are random |
| Conversation metadata | Who messages whom and when. Content is encrypted, existence is not |
| Timestamps and sizes | Visible in the DB and storage |

### Session tokens in the database
A hub admin with DB access can read a valid session token and act as that member (post,
delete files, send messages). They still can't decrypt E2E content, because keys never reach
the server. The sliding expiry and logout narrow the window but don't remove it. Binding
sessions to user-agent or IP would raise the bar and isn't implemented.

### What Docker or machine access gives a hub admin

| Container | Access |
|---|---|
| `citinet-db` | All plaintext data, session tokens, and ciphertext for messages, notes and files |
| `citinet-storage` | Random-named encrypted blobs, unreadable without a member's key |
| `citinet-api` | Source code (public); cannot intercept E2E data from the server side |
| `citinet-backup` | The same data as the DB and storage, as a point-in-time copy (restic-encrypted if off-site) |
| `citinet-admin` | Full Docker daemon control via `docker.sock`, the same as anyone with Docker access already has |

### Plain HTTP where the admin enables it
See "Optional plain-http local access". Also true of hub1's own LAN/Tailscale port.

---

## Dependencies

**`api/` was patched on 2026-12-05.** The audit had found 12 production advisories,
including 1 critical (`proxy-addr`) and 8 high. Updating `express` (and its `body-parser`,
`qs` and `proxy-addr`), `nodemailer` (9 → 10), `node-forge`, `ws`, `undici` and
`fast-xml-parser` cleared every critical and high advisory except the `minio` chain below.
The "0 vulnerabilities" claim from 2026-08-05 had gone stale before this.

| Package | Production advisories |
|---|---|
| `api/` | 4 left, all inside `minio`'s nested dependencies (3 high, 1 moderate); see below |
| `admin-sidecar/` | 0 (patched 2026-12-05: `express` chain and gRPC updated; `uuid` pinned to `^11.1.1` through an `overrides` entry, since `dockerode` 4 still pulls the affected 10.x and the fix otherwise needs a `dockerode` major bump) |
| Portal (root) | 5 left, down from 44 (patched 2026-12-05: TipTap 3.27 → 3.35, `react-router`, `axios`, `lodash`, `prosemirror-view` and others); see below |

**Left unpatched in `api/` on purpose.**
- `decode-uri-component` (high, via `minio` → `query-string`): the only fixed release is
  ESM-only, and the API runs on Node 20 and loads `query-string` with `require()`, so forcing
  it would break storage access. `npm audit`'s suggested fix, downgrading `minio`, doesn't
  address it. The affected input is URL text from the hub's own storage service, not from users.
- `stream-json` (moderate, via `minio`): used only for bucket-notification streams, which
  the hub doesn't use.
  These clear when `minio` moves off those packages or the API image moves to Node 22+.

**Left unpatched in the portal on purpose** (each needs a breaking upgrade that couldn't be
verified safely):
- `maplibre-gl` (critical, XSS in `DOM.sanitize()` via popup HTML): we pin 4.7.1 because 6.x
  silently fails to load our vector source style. The Atlas never uses MapLibre popups or
  `setHTML`, so the vulnerable path isn't reached. Moving to 5.24.1 or later is a map migration
  that needs a visual check.
- `@vercel/og` / `satori` (moderate): the fix is `@vercel/og` 1.0.3, which failed to render the
  share card in a local test ("Dynamic require of fs") where 0.6.8 works. The card is served as
  a PNG, not as SVG.
- `epubjs` / `@xmldom/xmldom`: npm's suggested fix is 0.4.2, but epubjs's `latest` tag is still
  0.3.93. The advisory is about XML *serialization*, and the Library reader only parses EPUBs
  that an admin imported.

---|---|
| `api/` | 12 (1 critical via `proxy-addr`, 8 high including `node-forge`, `nodemailer`, `ws`, `undici`, `body-parser`, `minio`) |
| `admin-sidecar/` | 5 (2 high, 3 moderate; `dockerode`, `body-parser`, gRPC) |
| Portal (root) | 44 (mostly the TipTap editor tree, `react-router`, `epubjs`; 1 critical on `maplibre-gl`) |

Most of the `api/` and sidecar findings have a fix available. These haven't yet been
triaged for actual exploitability. The `maplibre-gl` finding is on a version we pin to 4.7.1
because newer 6.x releases fail to load our vector source style, so it needs a proper
migration. All of this is on the backlog below.

---

## Accepted trade-offs

| Issue | Reason |
|---|---|
| Auth token in `localStorage` | Standard SPA pattern. The upload and vault hardening above is what makes it acceptable |
| Conversation existence visible in DB | Unavoidable without zero-knowledge architecture |
| File sizes and timestamps visible | Metadata leakage is a known limitation of E2E systems |
| Username enumeration on register | Minor UX versus security trade-off |
| Hub admin sees the member list | Inherent to joining someone's community hub |
| Public files are enumerable by URL | Public files are public by design |
| CORS wildcard | Safe under the bearer-token-only model |
| Central cert broker and registry | The "front door" is the one deliberately centralized piece; hubs hold only a per-slug secret |

---

## Open backlog

1. **Dependencies:** revisit the portal's `maplibre-gl`, `@vercel/og` and `epubjs` findings
   and the `minio` chain in `api/` (after a Node 22 move).
2. **Authorization audit** of routes added since 2026-08-05 (hub apps, vault, external
   feeds, export/import, stack admin, ops settings, spaces, projects).
3. **Input length limits** on posts, pins, titles and descriptions (storage exhaustion).
4. **Encrypt file names** client-side before DB storage (the last plaintext metadata gap).
5. **Session binding** to user-agent or IP.
6. **hub1's plain-HTTP LAN/Tailscale port:** decide whether to document it as an accepted
   trade-off or close it once HTTPS discovery covers the same use.
7. **Remove the dead `CORS_ORIGIN`** pass-through from `docker-compose.yml`.
8. **Member-uploaded hub apps** need per-app origins before they can be allowed.

**Note:** none of the code fixes described here take effect on a running hub until its Docker
image is rebuilt and pulled, and the container recreated. Hub Management → System shows when a
newer image is available.
