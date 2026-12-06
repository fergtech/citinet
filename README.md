# Citinet

**A self-hosted digital commons for hyperlocal communities. Owned by citizens, not corporations.**

Citinet gives a neighborhood, town or group its own digital home base: a feed, messages, files, notes, a shared map, a marketplace and more. It runs on a small computer your community controls, so the data stays on your hardware and the community sets the rules. No platform can monetize, moderate or shut it down for you.

This repository holds the two halves of Citinet that run on the web:

- **The web portal** (`src/`): a React app where people create a hub, find one to join, and use it. It is hosted on Vercel and is the only centralized piece. It never holds hub data.
- **The hub** (`api/`, `admin-sidecar/`, `scripts/`): the Node.js API and the Docker stack that a community runs on its own machine.

> **Status:** early and actively developed, run in production on a real hub. Expect rough edges and fast change. Bug reports and ideas are welcome (see [Contributing](#contributing)).
>
> To see where this is headed, read [docs/vision.md](./docs/vision.md).

---

## How it works

**Community members** open the portal in any browser, pick a hub from the directory (or paste its address), make an account and start using it. No app install is needed. There is also a [mobile app](https://github.com/fergtech/citinet-mobile) (React Native / Expo).

**Hub operators** use the portal's **Create Hub** wizard. It produces a one-shot setup script for Windows, macOS or Linux. The script installs Docker if needed, writes the config and starts the hub. Every hub gets a browser-trusted HTTPS address (`<slug>.hub.citinet.cloud`) automatically, and that address also works for people on the same Wi-Fi with no router setup. Tailscale is supported for reaching a hub from outside the LAN.

```
 Browser ──► citinet.cloud (portal, static UI only)
    │
    └──────► https://<slug>.hub.citinet.cloud ──► YOUR machine: Caddy ► API ► Postgres + file storage
```

Notes, messages and files are **end-to-end encrypted in the browser**. The hub stores ciphertext, so even the hub's operator can't read private content. See [Security](#security).

---

## Features

| Area | What it does |
|---|---|
| **Dashboard** | One card per feature with recent activity, a featured carousel, unread badges, and an intent search bar ("upload a file", "new listing"…) |
| **Feed** | Discussions with replies, reply-to-reply, @mentions, media, polls and events. Infinite scroll, and writes made offline sync later |
| **Messages** | DMs and group chats, attachments, full-history search, inline call history, 1:1 calls and broadcasts (LiveKit, opt-in) |
| **Notes** | Rich-text editor with autosave, pinning and search. Each note can stay private or be shared with the hub, the web or a blog |
| **Files** | Upload, download, public/private, shared library (S3-compatible storage) |
| **Atlas** | Community map with pins and categories, place search, optional "you are here", nearby place layers (MapLibre GL + OpenFreeMap / OpenStreetMap) |
| **Exchange** | Vendor profiles, listings, saved items synced to your account |
| **Library** | Offline reference library from any drive, with a built-in reader for `.zim` archives such as Wikipedia (Kiwix) |
| **Outside** | Optional per-member feeds from RSS, Google News, Bluesky, Reddit and Threads. Off by default |
| **Projects** | Community projects (formerly "Initiatives") |
| **Spaces** | Sub-communities inside a hub |
| **Toolkit / Discover** | Curated open-source tool directory |
| **Network map** | Live member presence |
| **Governance** | Roles (admin / moderator / member), join approval, moderation log, community polls |
| **Neighbors & profiles** | Member list and search, profiles with banner, avatar, headline, bio and links |
| **AI assistant** | Local model via Ollama, opt-in, nothing leaves your network |
| **Hub apps** | Install third-party apps through an [open contract](./docs/hub-apps.md), or upload a built web app and have the hub host it |
| **Hub Management** | Hub identity, members, featured content, email, backups, update banner, and a **System** tab with container health and restart |
| **Your data is yours** | Per-account data export (zip, decrypted on your device), and a portable account package that moves your account, data and keys to another hub |
| **Everyday polish** | Per-account navigation customization (drag to reorder or pin), dark mode, installable PWA |

---

## Run a hub

### What you need

- Any always-on computer: desktop, laptop, mini PC or Raspberry Pi 4/5 (2 GB RAM and 5 GB disk minimum)
- Windows, macOS or Linux
- Docker Desktop, or Docker Engine with Compose v2 (the setup script can install it)
- Optional: a Tailscale account for access away from home

### Quick start

1. Open the Citinet web portal and click **Create Hub**.
2. Complete the 7-step wizard: identity, access, admin account, apps, AI, calls, download.
3. Download the setup script for your OS and run it.

The full walkthrough, with troubleshooting, backups and day-to-day commands, is in the **[Hub Operator Setup Guide](./docs/hub-setup.md)**.

### The hub stack

Each hub is a Docker Compose project. Container names are suffixed with the hub's slug (for example `citinet-api-riverside`), so several unrelated hubs can share one machine. See [Running multiple hubs on one machine](./docs/hub-setup.md#running-multiple-hubs-on-one-machine).

| Container | Role |
|---|---|
| `citinet-api` | Node.js / Express API: auth, posts, messages, files, atlas, library and more. Bound to `127.0.0.1` |
| `citinet-db` | PostgreSQL 16: all structured data |
| `citinet-storage` | S3-compatible object storage for files and media (a community MinIO fork, see [docs/storage-image.md](./docs/storage-image.md)) |
| `citinet-caddy` | HTTPS termination and reverse proxy. The only intended way in from another device |
| `citinet-backup` | Nightly database and file backups, with optional encrypted off-site push (restic) |
| `citinet-admin` | Internal-only Docker status / restart API behind Hub Management's System tab. It publishes no ports |
| `citinet-kiwix` | Reader for `.zim` archives in the Library |
| `citinet-ollama` | Local AI assistant, only if enabled |
| `citinet-livekit` | WebRTC server for calls and broadcasts, only if enabled |

Images are published to `ghcr.io/fergtech/` for `amd64` and `arm64` (Raspberry Pi).

> The `docker-compose.yml` at the repo root is a development reference. Real hubs use the compose file and `.env` the wizard generates for them.

### Where your data lives

Hub data sits in four bind-mounted paths, each settable in the hub's `.env` and each allowed to point at a different drive (internal, USB, NAS):

```env
DATA_DIR=./data            # Postgres + Caddy's HTTPS certs
FILES_DIR=./data/storage   # uploaded files
BACKUP_DIR=./data/backups  # nightly backups
OLLAMA_DIR=./data/ollama   # AI model cache, if enabled
```

To move data, stop the hub, copy the folder, update the variable and start it again. To move a whole hub to another machine, see [docs/moving-a-hub.md](./docs/moving-a-hub.md). Backups on the same machine don't survive losing the machine, so consider the opt-in [off-site backup](./docs/hub-setup.md#off-site-backup-optional-protects-against-losing-the-machine-itself).

### Reaching your hub

```
That machine only:         http://localhost:9090
Any device, LAN or not:    https://<hub-slug>.hub.citinet.cloud
Via Tailscale (optional):  https://<machine>.<tailnet>.ts.net
```

How the automatic certificate works is in [docs/hub-https-bridge.md](./docs/hub-https-bridge.md). For a Wi-Fi network people can join with no internet, see the [Wireless Reach Standard](./docs/hub-wireless-reach-standard.md).

### Everyday operations

Hub owners get a `citinet` helper (Mac / Linux `citinet.sh`, Windows `citinet.ps1`) for status, diagnosis, fixes, updates and rollback. The same commands appear as quick actions in Hub Management → System. See [Everyday Commands](./docs/hub-setup.md#everyday-commands--the-citinet-helper).

---

## For developers

### Tech stack

**Web portal** (`src/`): React 18, TypeScript, Vite, Tailwind CSS 4, React Router 7, Motion, Radix UI / shadcn-style components, MapLibre GL (Atlas), React-Leaflet (Network map), LiveKit client, TipTap (editor), dnd-kit.

**Hub API** (`api/`): Node.js and Express, PostgreSQL (`pg`), S3-compatible storage, bcrypt, multer, `livekit-server-sdk`.

**Sidecar** (`admin-sidecar/`): the small container behind the System tab. It does Docker status, restarts, the update watchdog, backup health checks and alerts.

### Run the portal locally

```bash
npm install
npm run dev        # http://localhost:5173
```

`npm run build` produces the static site in `dist/`. Copy `.env.example` for the variables a hub reads, and set `VITE_DEV_HUB_URL` (see the last lines of that file) to pre-fill a hub on `/join` during development.

To work against a real API, create a hub with the wizard (or `tools/new-hub/generate.mjs`) and point the portal at it. Note that `localhost:3001` and a hub's HTTPS address are separate sessions, so sign in on the one you're testing.

### Repository map

| Path | What's there |
|---|---|
| `src/app/App.tsx` | Routing: portal mode (`/`, `/join`, `/create`) vs. hub mode (everything else) |
| `src/app/components/` | Screens and UI: `Dashboard`, `Feed`, `MessagesScreen`, `NotesScreen`, `AtlasScreen`, `FilesScreen`, `LibraryScreen`, `HubManagementScreen`, `NodeCreationWizard`… |
| `src/app/services/` | API clients (`hubService.ts` is the main one), registry, preferences, offline write queue |
| `src/app/utils/crypto.ts` | Client-side E2E encryption and key backup |
| `src/app/utils/scriptGenerator.ts` | Generates the compose file, `.env` and setup scripts for new hubs |
| `api/server.js` | The hub API (200+ routes). Feature modules sit beside it: `comms.js`, `externalFeeds.js`, `knowledgeVault.js`, `hubApps.js`, `accountExport.js` |
| `api/registry.js`, `api/share-*.js` | Vercel serverless functions: the public hub registry and social share cards |
| `admin-sidecar/` | The `citinet-admin` container |
| `scripts/` | Setup, install and hub-tool scripts (`hub-tools/citinet.*` is the owner helper) |
| `tools/new-hub/` | Generate or pack a hub from the CLI |
| `edge/apps-worker/` | Cloudflare Worker for serving hub-hosted apps |
| `registry/packs.json` | Library content pack catalog |
| `docs/` | Operator guides, design notes and the vision |

### Build and publish the images

GitHub Actions builds multi-arch (`amd64` + `arm64`) images on pushes to `master`:

- `.github/workflows/build-api.yml` builds `citinet-api` when `api/`, `src/` or `public/` changes. The image bundles the built portal so a hub can serve it itself.
- `.github/workflows/build-admin.yml` builds `citinet-admin`.
- `.github/workflows/mirror-storage.yml` keeps our own copy of the storage image.

To build by hand: `docker build -t ghcr.io/fergtech/citinet-api:latest ./api`.

### Hub API

The API is plain REST with Bearer-token auth. A small sample:

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| GET | `/health` | none | Readiness probe |
| GET | `/api/info` | none | Hub identity (name, location, slug) |
| GET | `/api/status` | none | Uptime, user count, online now |
| POST | `/api/auth/register` | none | Create an account (the first user becomes admin) |
| POST | `/api/auth/login` | none | Sign in and get a token |
| GET / POST | `/api/posts` | user | List or create posts |
| GET / POST | `/api/atlas/pins` | user | List or place map pins |
| GET / POST | `/api/files` | user | List or upload files |
| GET / POST | `/api/conversations` | user | List or create conversations |
| GET / POST | `/api/notes` | user | List or create notes |
| GET / PATCH | `/api/me/preferences` | user | Per-account preferences (navigation, saved items) |
| POST | `/api/comms/call/ring` | user | Start a 1:1 call |
| PATCH | `/api/hub-info` | admin | Update hub name, location and description |

This is a sample, not the full surface. Search `api/server.js` and the module files for the complete list.

---

## Security

| Aspect | Status |
|---|---|
| Passwords | bcrypt-hashed; length and common-password checks; rate-limited login |
| Sessions | Random 32-byte tokens, 30-day sliding expiry |
| Transit | Browser-trusted HTTPS on every hub, issued and renewed automatically |
| Messages, notes, files | End-to-end encrypted in the browser (ECDH P-256 + AES-GCM). The server stores ciphertext only |
| Key backup | Wrapped with Argon2id under a separate recovery phrase, not the login password |
| Database and storage | Bound to loopback only |
| Join approval | New accounts wait for an admin to approve them |

[SECURITY.md](./SECURITY.md) documents the threat model, what is and isn't protected, and the open hardening backlog. If you find a vulnerability, please don't post it in a public issue. Email **alerts@citinet.io** instead.

---

## Contributing

Issues are welcome: there are templates for [bugs, feature requests and help questions](https://github.com/fergtech/citinet/issues/new/choose). If you're planning a larger change, please open an issue first so we can talk it through. See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup and conventions. The [vision doc](./docs/vision.md) explains the principles that guide decisions, in particular that only the entry point (creating a hub, getting started) is centralized, and everything downstream stays in the community's hands.

## Related repositories

- [citinet-mobile](https://github.com/fergtech/citinet-mobile): the React Native / Expo app
- [citinet-registry](https://github.com/fergtech/citinet-registry): the public hub registry
- [citinet-info](https://github.com/fergtech/citinet-info): the informational site
- [citinet-docs](https://github.com/fergtech/citinet-docs): admin, user and architecture documentation ([citinet-docs.vercel.app](https://citinet-docs.vercel.app))

## License

Released under the [MIT License](./LICENSE). Third-party licenses and credits are in [ATTRIBUTIONS.md](./ATTRIBUTIONS.md).
