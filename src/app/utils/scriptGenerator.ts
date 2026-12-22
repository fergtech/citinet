/**
 * Citinet Hub Setup Script Generator
 *
 * Generates a fully pre-configured, OS-specific setup script from wizard data.
 * The hub creator downloads one script, runs one command, and the script handles
 * everything: Docker install check, Tailscale auth, writing all config, launching
 * the stack, and reporting back once the hub is live.
 */

import citinetShRaw from '../../../scripts/hub-tools/citinet.sh?raw';
import citinetPs1Raw from '../../../scripts/hub-tools/citinet.ps1?raw';

// ─────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────

export interface HubSecrets {
  jwtSecret: string;
  dbPassword: string;
  storageAccessKey: string;
  storageSecretKey: string;
  /** Always generated (cheap — two random hex strings) even when enableComms
   *  is off, same as every other secret here; only written to .env/livekit.yaml
   *  when comms is actually enabled. Format matches livekit.yaml.example's own
   *  generation recipe (16 bytes for the key, 32 for the secret). */
  livekitApiKey: string;
  livekitApiSecret: string;
  /** Shared secret between citinet-api and citinet-admin (the internal-only Docker
   *  status/restart sidecar, never exposed to the network) -- so even another
   *  container on the same Docker network can't call it without this. */
  adminSidecarToken: string;
}

export interface HubScriptConfig {
  hubName: string;
  hubSlug: string;
  hubLocation: string;
  /** Geocoded coordinates from the wizard's LocationPicker, for distance-based
   *  hub discovery in the registry. Omitted if geocoding wasn't available. */
  hubLat?: number;
  hubLng?: number;
  hubDescription: string;
  visibility: 'local' | 'tailscale';
  tailscaleAuthKey?: string;
  adminUsername: string;
  adminPassword: string;
  secrets: HubSecrets;
  generatedAt: string;
  /** Custom directory for Docker bind mounts (Postgres, MinIO data).
   *  If omitted, Docker-managed named volumes are used instead. */
  dataDir?: string;
  /**
   * Which app screens are enabled on this hub.
   * Omit or null = all apps enabled. Array = only listed apps are shown.
   */
  enabledApps?: string[] | null;
  /**
   * Set when one of the wizard's Step 4 hub-purpose categories is chosen
   * (see data/hubCategories.ts) instead of a flat app grid. Editable later
   * via PATCH /api/hub-info, same as enabledApps.
   */
  hubFocus?: string;
  /**
   * Returned by the cert broker's `claim` call (see certBrokerService.ts) —
   * not client-generated like the other secrets, since the broker itself
   * verifies it later against a hash it stores. The hub proves ownership of
   * its slug with this on every cert issue/renewal request.
   */
  certSecret: string;
  /**
   * Local AI (Ollama) is never provisioned by default -- most hubs run on a
   * spare Pi/laptop, and silently trying to run a local LLM there would make
   * first-run setup slower or broken for the common case. An explicit,
   * informed opt-in during creation, not a checkbox buried in the app list.
   */
  enableAi?: boolean;
  /** Only meaningful when enableAi is true -- adds the NVIDIA GPU reservation
   *  to the ollama service. Left off (CPU-only) unless the creator says they
   *  have one, since requesting a GPU device that doesn't exist stops the
   *  container from starting at all rather than just running slower. */
  aiGpu?: boolean;
  /**
   * Calls & broadcasts (self-hosted LiveKit) are never provisioned by default,
   * same reasoning as enableAi: an extra service, plus newly exposed media
   * ports (7881/tcp, 50000-50100/udp UDP for RTP) that not every self-hoster
   * wants opened on their router. An explicit, informed opt-in during
   * creation, not silently added to every hub.
   */
  enableComms?: boolean;
  /**
   * Host ports this hub binds. Defaults are 9090/443/80/9001. Only one process
   * can hold a host port, so a second hub on a machine that already runs one
   * must set all four to unused values (e.g. 9091/8443/8080/9002). The setup
   * script's health check and printed URLs follow `api`.
   */
  ports?: { api?: number; https?: number; http?: number; storageConsole?: number };
  /**
   * Where the hub folder (compose, .env, Caddyfile, data) lives. Defaults to
   * ~/citinet-hub-<slug>. Setting it (e.g. to a folder on a USB drive) keeps the
   * whole hub self-contained in one movable directory.
   */
  hubDir?: string;
}

/** Host API port for this hub (what the setup script polls and prints). */
function apiPortOf(config: HubScriptConfig): number {
  return config.ports?.api ?? 9090;
}

/** Every hub's automatic HTTPS hostname — derived from its slug, never asked of the creator. */
export function hubHttpsHostname(hubSlug: string): string {
  return `${hubSlug}.hub.citinet.cloud`;
}

// ─────────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────────

/** Generates a cryptographically secure random hex string. */
export function generateSecret(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Generates all hub secrets at once. */
export function generateSecrets(): HubSecrets {
  return {
    jwtSecret: generateSecret(48),        // 96-char hex
    dbPassword: generateSecret(24),       // 48-char hex
    storageAccessKey: generateSecret(16), // 32-char hex
    storageSecretKey: generateSecret(32), // 64-char hex
    livekitApiKey: generateSecret(16),    // 32-char hex
    livekitApiSecret: generateSecret(32), // 64-char hex
    adminSidecarToken: generateSecret(32), // 64-char hex
  };
}

/** Detects the current OS from the browser user-agent. */
export function detectOS(): 'windows' | 'mac' | 'linux' {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('windows')) return 'windows';
  if (ua.includes('mac os') || ua.includes('macintosh')) return 'mac';
  return 'linux';
}

/** Converts a hub name to a URL-safe slug. */
export function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// ─────────────────────────────────────────────────────────
// .env content (fully filled — no "changeme" placeholders)
// ─────────────────────────────────────────────────────────

function generateEnvContent(config: HubScriptConfig): string {
  return [
    '# Citinet Hub -- ' + config.hubName,
    '# Generated: ' + config.generatedAt,
    '',
    '# Hub Identity',
    'HUB_NAME=' + config.hubName,
    'HUB_SLUG=' + config.hubSlug,
    'HUB_LOCATION=' + config.hubLocation,
    ...(config.hubLat !== undefined ? ['HUB_LAT=' + config.hubLat] : []),
    ...(config.hubLng !== undefined ? ['HUB_LNG=' + config.hubLng] : []),
    'HUB_DESCRIPTION=' + config.hubDescription,
    'HUB_VISIBILITY=' + config.visibility,
    'API_PORT=' + apiPortOf(config),
    // These four are the only host-published ports this stack ever binds
    // (everything else is either container-internal or already isolated per
    // hub, see container_name in the generated docker-compose.yml). They only
    // matter if this machine already runs another hub -- only one process can
    // hold a given port at a time. Change all four to something unused
    // (e.g. 8443/8080/9091) before first run to host a second hub alongside
    // one already here; leave as-is otherwise.
    '# Only matters when running a second hub on this same machine -- see comment above.',
    'HTTPS_PORT=' + (config.ports?.https ?? 443),
    'HTTP_PORT=' + (config.ports?.http ?? 80),
    'STORAGE_CONSOLE_PORT=' + (config.ports?.storageConsole ?? 9001),
    '',
    '# Admin Account (first-run setup)',
    'ADMIN_USERNAME=' + config.adminUsername,
    'ADMIN_PASSWORD=' + config.adminPassword,
    '',
    '# Database',
    'DB_PASSWORD=' + config.secrets.dbPassword,
    '',
    '# Storage (MinIO)',
    'STORAGE_ACCESS_KEY=' + config.secrets.storageAccessKey,
    'STORAGE_SECRET_KEY=' + config.secrets.storageSecretKey,
    'STORAGE_BUCKET=hub-files',
    '',
    '# Security',
    'JWT_SECRET=' + config.secrets.jwtSecret,
    '',
    '# Admin sidecar -- internal-only shared secret between citinet-api and',
    '# citinet-admin (Docker status/restart, never exposed to the network).',
    '# Treat like any other secret here; never share it.',
    'ADMIN_SIDECAR_TOKEN=' + config.secrets.adminSidecarToken,
    '',
    '# CORS — comma-separated allowed origins (citinet.cloud is the main web app)',
    'CORS_ORIGIN=https://citinet.cloud,http://localhost:3001',
    '',
    '# Tunnel URL -- auto-filled by setup script if using Tailscale',
    'TUNNEL_URL=',
    '',
    '# LAN IP -- auto-filled by setup script, used by the automatic HTTPS',
    '# bridge to point your hub\'s hostname at this machine for anyone on',
    '# your own network',
    'LAN_IP=',
    '',
    '# Automatic HTTPS -- issued for you, no Cloudflare/DNS/certs to manage.',
    '# HUB_CERT_SECRET proves this hub owns its hostname on every renewal --',
    '# treat it like any other secret in this file, never share it.',
    'HUB_CERT_SECRET=' + config.certSecret,
    'HUB_HTTPS_HOSTNAME=' + hubHttpsHostname(config.hubSlug),
    '',
    ...(config.enableComms ? [
      '# Calls & broadcasts (LiveKit) -- self-hosted WebRTC SFU. LIVEKIT_PUBLIC_URL',
      '# is the wss:// address browsers/mobile clients connect to for call/broadcast',
      '# signaling (no path -- the client SDK appends /rtc itself; Caddy routes that',
      '# to citinet-livekit, see the generated Caddyfile). LIVEKIT_API_KEY/SECRET must',
      '# match livekit.yaml\'s own keys entry exactly -- both files were generated',
      '# together from the same values, just leave them as written.',
      ...(config.visibility === 'tailscale' ? [
        '# Left blank: this hub\'s public address is a Tailscale Funnel forwarding',
        '# port 9090 only (see the setup script\'s Tailscale section) -- routing',
        '# LiveKit\'s signaling over that same Funnel needs its own `tailscale serve`',
        '# path rule, which isn\'t auto-configured yet. Comms will 503 gracefully',
        '# (LIVEKIT_PUBLIC_URL empty) until this is set manually.',
        'LIVEKIT_PUBLIC_URL=',
      ] : [
        'LIVEKIT_PUBLIC_URL=wss://' + hubHttpsHostname(config.hubSlug),
      ]),
      'LIVEKIT_API_KEY=' + config.secrets.livekitApiKey,
      'LIVEKIT_API_SECRET=' + config.secrets.livekitApiSecret,
      // Published straight to the host (WebRTC media can't go through a plain
      // HTTP reverse proxy the way /rtc signaling does), so — like
      // HTTPS_PORT/HTTP_PORT above — these only need to change if this
      // machine already runs another hub with comms enabled too.
      'LIVEKIT_PORT=7880',
      'LIVEKIT_RTC_TCP_PORT=7881',
      'LIVEKIT_UDP_PORT_START=50000',
      'LIVEKIT_UDP_PORT_END=50100',
      '',
    ] : []),
    '# Registry -- leave empty for local/private hubs',
    'REGISTRY_URL=',
    '',
    '# Data Directory — where database data is stored (postgres).',
    '# Change this to any local path and restart to relocate.',
    '#   Windows example:  DATA_DIR=D:\\citinet-hub\\data',
    '#   Linux example:    DATA_DIR=/mnt/external/citinet',
    '#   macOS example:    DATA_DIR=/Volumes/MyDrive/citinet',
    'DATA_DIR=' + (config.dataDir ?? './data'),
    '',
    '# Files Directory — where uploaded user files (MinIO) are stored.',
    '# Can be a different drive or even a remote network share (NFS/SMB).',
    '# Defaults to a subfolder of DATA_DIR if left as-is.',
    '#   Local example:   FILES_DIR=/mnt/external/citinet-files',
    '#   Network example: FILES_DIR=/mnt/nas/hub-files  (mount the share first)',
    'FILES_DIR=' + (config.dataDir ?? './data') + '/storage',
    '',
    '# Backup Directory — nightly database + file backups are written here, rotated',
    '# after BACKUP_RETENTION_DAYS. Defaults to a subfolder of DATA_DIR, which only',
    '# protects against accidental deletes/bad updates -- point this at a different',
    '# drive or external volume for real protection against this machine\'s disk failing.',
    'BACKUP_DIR=' + (config.dataDir ?? './data') + '/backups',
    'BACKUP_RETENTION_DAYS=7',
    '',
    '# Off-site backup (optional, opt-in) — protects against the whole machine',
    '# being lost/destroyed/stolen, which BACKUP_DIR above cannot: if it lives on',
    '# this same machine, a dead disk or a fire takes the live data AND every',
    '# backup with it. Uncomment and fill in RESTIC_REPOSITORY + RESTIC_PASSWORD',
    '# to enable citinet-backup-offsite, which pushes nightly encrypted,',
    '# incremental backups to any restic-supported remote you control (a',
    '# Backblaze B2 bucket, AWS S3, another server over SFTP, ...) — restic',
    '# encrypts client-side before upload, so the remote never sees plaintext.',
    '# See "Off-site backup" in docs/hub-setup.md for setup + restore steps.',
    '#',
    '# RESTIC_PASSWORD encrypts every backup — losing it makes them permanently',
    '# unreadable. Save it somewhere other than this machine (a password manager),',
    '# never just in this file.',
    '#',
    '# Example (Backblaze B2, native restic backend — cheap and simple):',
    '#   RESTIC_REPOSITORY=b2:your-bucket-name:' + config.hubSlug,
    '#   RESTIC_PASSWORD=choose-a-strong-passphrase',
    '#   B2_ACCOUNT_ID=your-b2-key-id',
    '#   B2_ACCOUNT_KEY=your-b2-application-key',
    '# Any other restic backend works too (s3:, sftp:, azure:, gs:, rest:) — set',
    '# RESTIC_REPOSITORY plus whatever credential variables that backend needs;',
    '# they pass straight through to the container.',
    '# RESTIC_REPOSITORY=',
    '# RESTIC_PASSWORD=',
    'OFFSITE_BACKUP_RETENTION_DAYS=30',
    '',
    '# Outage alert (optional) — a hub that is completely off, or whose Docker has',
    '# died, cannot report that itself. If you set this to a "ping URL" from a free',
    '# monitoring service (healthchecks.io, Uptime Kuma push monitor, ...), this hub',
    '# pings it once a minute while its core services are healthy; when the pings',
    '# stop, THAT service alerts you. Nothing here depends on Citinet.',
    '# HEALTHCHECK_PING_URL=',
    '',
    ...(config.enableAi ? [
      '# Ollama Directory — downloaded local AI models are stored here. These can be',
      '# several GB each, so point this at a drive with room if space is tight.',
      'OLLAMA_DIR=' + (config.dataDir ?? './data') + '/ollama',
      '',
    ] : []),
    '# Enabled Apps — comma-separated list of app IDs shown to members.',
    '# Leave empty to enable all apps. Set during hub creation wizard.',
    'ENABLED_APPS=' + (config.enabledApps ? config.enabledApps.join(',') : ''),
    '',
    '# Hub Focus — set when a hub-purpose category (HOA, Group, Neighborhood',
    '# Watch, ...) is chosen during creation. Lets the portal lead with the',
    '# apps that matter for that purpose instead of a flat app grid. Leave',
    '# empty for the default, general-purpose layout.',
    'HUB_FOCUS=' + (config.hubFocus ?? ''),
  ].join('\n');
}

// ─────────────────────────────────────────────────────────
// docker-compose.yml (production — published image, no local mounts)
//
// Note: every ${VAR} reference is a literal for docker-compose to read from
// the .env file at runtime. They appear as literal text in the output string
// because they use string concatenation, not TypeScript template interpolation.
// ─────────────────────────────────────────────────────────

function getComposeYaml(config: HubScriptConfig): string {
  // Build the YAML using string concatenation so ${VAR} references are
  // literal in the output and not interpreted by TypeScript.
  const v = (name: string) => '${' + name + '}';
  const vd = (name: string, def: string) => '${' + name + ':-' + def + '}';

  // Every container_name below is suffixed with ${HUB_SLUG} -- Docker enforces
  // container name uniqueness daemon-wide (unlike networks/volumes, which are
  // already isolated per Compose project/directory), so two hubs on the same
  // machine would otherwise fail to start with a "name already in use" error.
  // This is orthogonal to the plain service names (citinet-api, citinet-db, …)
  // used everywhere below for inter-container URLs/reverse_proxy targets --
  // those resolve via Compose's own per-project DNS regardless of
  // container_name, so they intentionally stay untouched.

  // DATA_DIR controls postgres. FILES_DIR controls MinIO so file storage can
  // live on a separate drive or remote network share independently. Both are
  // set in .env and can be changed at any time without regenerating.
  const dbVol      = vd('DATA_DIR', './data') + '/db';
  const storageVol = vd('FILES_DIR', './data/storage');
  const caddyVol   = vd('DATA_DIR', './data') + '/caddy';
  // Knowledge Vault content that has to live on disk rather than in object storage (.zim archives).
  const knowledgeVol = vd('DATA_DIR', './data') + '/knowledge';
  const ollamaVol  = vd('OLLAMA_DIR', './data/ollama');
  // Separate from DATA_DIR by default so it's at least a different directory than the
  // live DB volume -- operators who want real protection against a failed disk (not
  // just accidental deletes/bad migrations) can point BACKUP_DIR at a different drive
  // or mounted external volume without touching the compose file. Not chained through
  // DATA_DIR's own default: Compose's env interpolation doesn't reliably support
  // nested ${VAR:-${OTHER:-x}} the way full bash does.
  const backupVol  = vd('BACKUP_DIR', './data/backups');

  return [
    'services:',
    '',
    '  citinet-api:',
    '    image: ghcr.io/fergtech/citinet-api:latest',
    '    container_name: citinet-api-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    '    ports:',
    // Loopback-only: Caddy (443/80) is the only intended path in from the LAN --
    // this binding exists purely so the setup script can poll /health from the
    // same machine. Publishing it on 0.0.0.0 would let anyone on the LAN hit
    // the API in plaintext HTTP, bypassing TLS entirely (including
    // credentials sent to /api/auth/login).
    '      - "127.0.0.1:' + vd('API_PORT', '9090') + ':9090"',
    '    environment:',
    '      - NODE_ENV=production',
    '      - PORT=9090',
    '      - HUB_NAME=' + v('HUB_NAME'),
    '      - HUB_SLUG=' + v('HUB_SLUG'),
    '      - HUB_LOCATION=' + v('HUB_LOCATION'),
    '      - HUB_LAT=' + vd('HUB_LAT', ''),
    '      - HUB_LNG=' + vd('HUB_LNG', ''),
    '      - HUB_DESCRIPTION=' + v('HUB_DESCRIPTION'),
    '      - HUB_VISIBILITY=' + vd('HUB_VISIBILITY', 'local'),
    '      - ENABLED_APPS=' + vd('ENABLED_APPS', ''),
    '      - HUB_FOCUS=' + vd('HUB_FOCUS', ''),
    '      - DATABASE_URL=postgresql://citinet:' + v('DB_PASSWORD') + '@citinet-db:5432/citinet',
    '      - STORAGE_URL=http://citinet-storage:9000',
    '      - STORAGE_ACCESS_KEY=' + v('STORAGE_ACCESS_KEY'),
    '      - STORAGE_SECRET_KEY=' + v('STORAGE_SECRET_KEY'),
    '      - STORAGE_BUCKET=' + vd('STORAGE_BUCKET', 'hub-files'),
    '      - JWT_SECRET=' + v('JWT_SECRET'),
    '      - ADMIN_SIDECAR_TOKEN=' + v('ADMIN_SIDECAR_TOKEN'),
    // Optional external dead-man's-switch (see the .env comment above); empty = off.
    '      - HEALTHCHECK_PING_URL=' + vd('HEALTHCHECK_PING_URL', ''),
    '      - CORS_ORIGIN=' + vd('CORS_ORIGIN', '*'),
    '      - REGISTRY_URL=' + vd('REGISTRY_URL', ''),
    '      - TUNNEL_URL=' + vd('TUNNEL_URL', ''),
    '      - LAN_IP=' + vd('LAN_IP', ''),
    '      - HUB_CERT_SECRET=' + v('HUB_CERT_SECRET'),
    '      - HUB_HTTPS_HOSTNAME=' + v('HUB_HTTPS_HOSTNAME'),
    // Host port Caddy's plain-http side is published on (default 80) -- only so the admin
    // screen can show the right local-network address when it isn't 80.
    '      - HTTP_PORT=' + vd('HTTP_PORT', '80'),
    '      - ADMIN_USERNAME=' + v('ADMIN_USERNAME'),
    '      - ADMIN_PASSWORD=' + v('ADMIN_PASSWORD'),
    '      - KNOWLEDGE_DIR=/knowledge',
    ...(config.enableAi ? ['      - OLLAMA_URL=http://citinet-ollama:11434'] : []),
    ...(config.enableComms ? [
      // Internal URL is always the same Docker-network service address, so
      // (unlike PUBLIC_URL/API_KEY/SECRET) it's hardcoded here rather than
      // stored in .env -- same pattern as STORAGE_URL just above.
      '      - LIVEKIT_INTERNAL_URL=http://citinet-livekit:7880',
      '      - LIVEKIT_PUBLIC_URL=' + vd('LIVEKIT_PUBLIC_URL', ''),
      '      - LIVEKIT_API_KEY=' + v('LIVEKIT_API_KEY'),
      '      - LIVEKIT_API_SECRET=' + v('LIVEKIT_API_SECRET'),
    ] : []),
    '    volumes:',
    '      - ' + caddyVol + ':/app/caddy-data',
    '      - ' + knowledgeVol + ':/knowledge',
    '    depends_on:',
    '      citinet-db:',
    '        condition: service_healthy',
    '      citinet-storage:',
    '        condition: service_healthy',
    '    healthcheck:',
    '      test: ["CMD", "node", "-e", "fetch(\'http://localhost:9090/health\').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]',
    '      interval: 30s',
    '      timeout: 10s',
    '      retries: 3',
    '      start_period: 60s',
    '    networks:',
    '      - citinet-network',
    '',
    '  citinet-db:',
    '    image: postgres:16-alpine',
    '    container_name: citinet-db-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    '    environment:',
    '      - POSTGRES_DB=citinet',
    '      - POSTGRES_USER=citinet',
    '      - POSTGRES_PASSWORD=' + v('DB_PASSWORD'),
    '      - PGDATA=/var/lib/postgresql/data/pgdata',
    '    volumes:',
    '      - ' + dbVol + ':/var/lib/postgresql/data',
    '    healthcheck:',
    '      test: ["CMD-SHELL", "pg_isready -U citinet -d citinet"]',
    '      interval: 10s',
    '      timeout: 5s',
    '      retries: 5',
    '      start_period: 10s',
    '    networks:',
    '      - citinet-network',
    '',
    '  citinet-storage:',
    '    image: ghcr.io/fergtech/citinet-storage:RELEASE.2026-11-12T00-00-00Z',
    '    container_name: citinet-storage-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    '    command: server /data --console-address ":9001"',
    '    environment:',
    '      - MINIO_ROOT_USER=' + v('STORAGE_ACCESS_KEY'),
    '      - MINIO_ROOT_PASSWORD=' + v('STORAGE_SECRET_KEY'),
    '    volumes:',
    '      - ' + storageVol + ':/data',
    '    ports:',
    '      - "127.0.0.1:' + vd('STORAGE_CONSOLE_PORT', '9001') + ':9001"',
    '    healthcheck:',
    '      test: ["CMD", "curl", "-f", "http://localhost:9000/minio/health/live"]',
    '      interval: 30s',
    '      timeout: 20s',
    '      retries: 3',
    '      start_period: 20s',
    '    networks:',
    '      - citinet-network',
    '',
    '  citinet-backup:',
    '    image: postgres:16-alpine',
    '    container_name: citinet-backup-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    // env_file lets an operator enable off-site backup purely by editing .env --
    // whatever credential variables their chosen restic backend needs (B2_*,
    // AWS_*, ...) reach the container without this file needing to know every
    // possible backend's variable names in advance.
    '    env_file:',
    '      - .env',
    '    environment:',
    '      - PGPASSWORD=' + v('DB_PASSWORD'),
    '      - HUB_SLUG=' + v('HUB_SLUG'),
    '      - BACKUP_RETENTION_DAYS=' + vd('BACKUP_RETENTION_DAYS', '7'),
    '      - OFFSITE_BACKUP_RETENTION_DAYS=' + vd('OFFSITE_BACKUP_RETENTION_DAYS', '30'),
    '    volumes:',
    '      - ' + backupVol + ':/backups',
    '      - ' + storageVol + ':/storage:ro',
    '    depends_on:',
    '      citinet-db:',
    '        condition: service_healthy',
    '    entrypoint: ["/bin/sh", "-c"]',
    '    command:',
    '      - |',
    // $$ (not $) throughout -- these are the backup container's own runtime shell
    // variables, not compose-level substitutions; Compose collapses $$ -> $ when it
    // writes the container's actual command, verified against a real postgres
    // container before shipping this (pg_dump | gzip would silently report "ok" even
    // on a failed dump, since a pipeline's exit status is its last command's (gzip)
    // in plain /bin/sh -- no pipefail here -- so pg_dump is checked on its own first).
    '        apk add --no-cache tar gzip >/dev/null 2>&1 || true',
    // Off-site push is entirely opt-in: RESTIC_REPOSITORY/RESTIC_PASSWORD are
    // commented out in .env by default, so this whole block (including the apk
    // install) is skipped and the container behaves exactly as before for
    // anyone who hasn't configured it. restic is only installed, and `restic
    // init` only attempted once at startup (not every day), when both are set.
    '        OFFSITE=0',
    '        if [ -n "$$RESTIC_REPOSITORY" ] && [ -n "$$RESTIC_PASSWORD" ]; then',
    '          if apk add --no-cache restic >/dev/null 2>&1; then',
    '            OFFSITE=1',
    '            restic snapshots --host "$${HUB_SLUG:-hub}" >/dev/null 2>&1 || restic init >/dev/null 2>&1 || echo "[backup] restic init failed -- check RESTIC_REPOSITORY/credentials"',
    '          else',
    '            echo "[backup] could not install restic -- off-site backup disabled this run"',
    '          fi',
    '        fi',
    '        while true; do',
    '          ts=$$(date +%Y%m%d-%H%M%S)',
    '          echo "[backup] starting $$ts"',
    // depends_on is ignored when Docker restarts containers after a reboot, so this
    // can start before Postgres does. Without the wait the dump fails and isn't
    // retried for a day. Bounded (10 min) so a truly dead db still reports FAILED.
    '          n=0',
    '          until pg_isready -q -h citinet-db -U citinet || [ $$n -ge 120 ]; do n=$$((n+1)); sleep 5; done',
    '          if pg_dump -h citinet-db -U citinet citinet > /backups/db-$$ts.sql 2>/backups/db-$$ts.err; then',
    // Kept uncompressed at a fixed path (overwritten, not timestamped) so restic
    // can dedup it against yesterday's content -- the gzip'd copy below is great
    // for a same-machine restore but its compressed bytes look totally different
    // day to day even when the underlying data barely changed, which would
    // defeat restic's incremental chunking if fed the .gz instead.
    '            cp /backups/db-$$ts.sql /tmp/db-latest.sql',
    '            gzip -f /backups/db-$$ts.sql && rm -f /backups/db-$$ts.err && echo "[backup] db ok"',
    '          else',
    '            echo "[backup] db FAILED:"; cat /backups/db-$$ts.err',
    '          fi',
    '          if tar -czf /backups/storage-$$ts.tar.gz -C /storage . 2>/dev/null; then',
    '            echo "[backup] storage ok"',
    '          else',
    '            echo "[backup] storage FAILED"',
    '          fi',
    '          find /backups -name \'db-*.sql.gz\' -mtime +$$BACKUP_RETENTION_DAYS -delete',
    '          find /backups -name \'storage-*.tar.gz\' -mtime +$$BACKUP_RETENTION_DAYS -delete',
    '          if [ "$$OFFSITE" = "1" ]; then',
    // Snapshots /storage directly (not the .tar.gz) for the same incremental-dedup
    // reason as the DB dump above -- restic does its own chunking/compression/
    // encryption over the real files, so day-to-day pushes only move what changed.
    '            if [ -f /tmp/db-latest.sql ] && restic backup /tmp/db-latest.sql /storage --host "$${HUB_SLUG:-hub}" --tag citinet >/dev/null 2>&1; then',
    '              echo "[backup] off-site (restic) ok"',
    '              restic forget --host "$${HUB_SLUG:-hub}" --keep-daily $${OFFSITE_BACKUP_RETENTION_DAYS:-30} --prune >/dev/null 2>&1 || true',
    '            else',
    '              echo "[backup] off-site (restic) FAILED -- will retry tomorrow"',
    '            fi',
    '          fi',
    '          sleep 86400',
    '        done',
    '    networks:',
    '      - citinet-network',
    '',
    '  citinet-admin:',
    '    image: ghcr.io/fergtech/citinet-admin:latest',
    '    container_name: citinet-admin-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    // No `ports:` entry, deliberately -- this container is never reachable from
    // outside the Docker network at all, only from citinet-api over the internal
    // citinet-network bridge (by service name). Docker-status/restart access is
    // real power; the safety here is "unreachable except from one already-
    // authenticated caller", not the ADMIN_SIDECAR_TOKEN check alone.
    '    environment:',
    '      - HUB_SLUG=' + v('HUB_SLUG'),
    '      - ADMIN_SIDECAR_TOKEN=' + v('ADMIN_SIDECAR_TOKEN'),
    // Explicit, not left to the sidecar's own default -- matches every other
    // container_name in this file exactly (citinet-backup-${HUB_SLUG}, etc.).
    // A hub retrofitted from an older, unsuffixed-container-name layout (see
    // hub1) must override this to an empty string when wiring citinet-admin
    // in by hand -- see admin-sidecar/server.js's CONTAINER_SUFFIX comment
    // for why there is deliberately no automatic fallback between the two.
    '      - CONTAINER_SUFFIX=-' + v('HUB_SLUG'),
    '    volumes:',
    // Mounting the Docker socket is always effectively full daemon access
    // regardless of the bind mount's ro/rw flag -- ro only stops something
    // from replacing the socket file itself, not the API calls sent through
    // it. The real boundary is network isolation (no ports:) + the shared
    // token above + this service's own restart-only, service-name-allowlisted
    // routes (see admin-sidecar/server.js) -- not this mount flag.
    '      - /var/run/docker.sock:/var/run/docker.sock',
    '    networks:',
    '      - citinet-network',
    '',
    '  citinet-caddy:',
    '    image: caddy:2',
    '    container_name: citinet-caddy-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    '    ports:',
    '      - "' + vd('HTTPS_PORT', '443') + ':443"',
    '      - "' + vd('HTTP_PORT', '80') + ':80"',
    '    volumes:',
    '      - ./Caddyfile:/etc/caddy/Caddyfile:ro',
    '      - ' + caddyVol + ':/data/certs',
    '    depends_on:',
    '      citinet-api:',
    '        condition: service_healthy',
    '    networks:',
    '      - citinet-network',
    '',
    // Archive reader for Library content (.zim archives, e.g. Wikipedia). On by default: it is tiny and
    // idle until someone opens an archive. citinet-api writes /data/library.xml and proxies pages through
    // its own access checks, so this container publishes no ports. It waits for the API so library.xml
    // exists before it starts.
    '  citinet-kiwix:',
    '    image: ghcr.io/kiwix/kiwix-serve:latest',
    '    container_name: citinet-kiwix-' + v('HUB_SLUG'),
    '    restart: unless-stopped',
    '    command: ["--library", "--monitorLibrary", "/data/library.xml"]',
    '    volumes:',
    '      - ' + knowledgeVol + '/zim:/data:ro',
    '    depends_on:',
    '      citinet-api:',
    '        condition: service_healthy',
    '    networks:',
    '      - citinet-network',
    '',
    ...(config.enableAi ? [
      '  citinet-ollama:',
      '    image: ollama/ollama:latest',
      '    container_name: citinet-ollama-' + v('HUB_SLUG'),
      '    restart: unless-stopped',
      '    volumes:',
      '      - ' + ollamaVol + ':/root/.ollama',
      '    networks:',
      '      - citinet-network',
      // CPU-only unless the creator confirmed an NVIDIA GPU at setup time --
      // reserving a GPU device that doesn't exist stops the container from
      // starting at all, which would be a much worse default than "AI just
      // runs slower on CPU." Ollama works fine either way.
      ...(config.aiGpu ? [
        '    deploy:',
        '      resources:',
        '        reservations:',
        '          devices:',
        '            - driver: nvidia',
        '              count: all',
        '              capabilities: [gpu]',
      ] : []),
      '',
    ] : []),
    ...(config.enableComms ? [
      // LiveKit's server config isn't settable purely through env vars the way
      // citinet-api's is -- livekit.yaml (written alongside this file, see
      // getLivekitYamlContent) is the one deliberate exception. Its keys entry
      // must match LIVEKIT_API_KEY/LIVEKIT_API_SECRET above exactly -- both
      // were generated together from the same values.
      '  citinet-livekit:',
      '    image: livekit/livekit-server:latest',
      '    container_name: citinet-livekit-' + v('HUB_SLUG'),
      '    restart: unless-stopped',
      '    command: ["--config", "/etc/livekit.yaml"]',
      '    volumes:',
      '      - ./livekit.yaml:/etc/livekit.yaml:ro',
      '    ports:',
      '      - "' + vd('LIVEKIT_PORT', '7880') + ':7880"',
      '      - "' + vd('LIVEKIT_RTC_TCP_PORT', '7881') + ':7881"',
      // Media (RTP/RTCP) -- kept deliberately small (100 UDP ports) for a
      // single neighborhood hub's realistic concurrency, not LiveKit's own
      // much wider default range meant for larger multi-tenant deployments.
      // Host side only -- the container's own internal range (see
      // livekit.yaml's rtc.port_range_start/end) never needs to change since
      // each hub's citinet-livekit is its own isolated container; only the
      // host-published range needs to move to avoid colliding with another
      // hub's. If you do move it, keep the same 101-port span (Docker
      // requires both sides of a range mapping to be equal-sized).
      '      - "' + vd('LIVEKIT_UDP_PORT_START', '50000') + '-' + vd('LIVEKIT_UDP_PORT_END', '50100') + ':50000-50100/udp"',
      '    networks:',
      '      - citinet-network',
      '',
    ] : []),
    'networks:',
    '  citinet-network:',
    '    driver: bridge',
  ].join('\n');
}

/**
 * Caddyfile for the automatic HTTPS bridge. Caddy just loads a plain cert
 * file here -- it never talks to Cloudflare or does its own ACME. The
 * cert/key are fetched by citinet-api (see api/certAgent.js) from the
 * central cert broker and written to this same shared volume.
 */
function getCaddyfileContent(config: HubScriptConfig): string {
  return [
    '{',
    '    # Reachable only from other containers on the Docker network (not',
    '    # published to the host) -- lets citinet-api trigger a reload after',
    '    # fetching a freshly-issued cert, without Docker-socket access. Caddy',
    '    # checks the request\'s Origin header against this list regardless of',
    '    # enforce_origin -- citinet-api reaches this over the Docker network',
    '    # by service name, so that\'s the origin it has to be allowed to send.',
    '    admin 0.0.0.0:2019 {',
    '        origins citinet-caddy:2019',
    '    }',
    '}',
    '',
    hubHttpsHostname(config.hubSlug) + ' {',
    '    tls /data/certs/cert.pem /data/certs/key.pem',
    '',
    ...(config.enableComms ? [
      '    # LiveKit\'s client SDK appends /rtc itself to whatever server URL it\'s',
      '    # given (LIVEKIT_PUBLIC_URL, no path) -- matched here before the catch-all',
      '    # below so it goes to citinet-livekit instead of citinet-api. Caddy',
      '    # upgrades this to a WebSocket automatically, no special config needed.',
      '    reverse_proxy /rtc* citinet-livekit:7880',
      '',
    ] : []),
    '    reverse_proxy citinet-api:9090',
    '}',
    '',
    '# Plain-http "<slug>.local" front door for a home network with no internet. Absent unless the',
    '# hub admin turns it on (Hub admin -> Local network access), which makes citinet-api write',
    '# lan-access.caddy next to the certs. A glob with no match is only a warning, so this is',
    '# harmless while the setting is off.',
    'import /data/certs/lan-*.caddy',
    '',
  ].join('\n');
}

/**
 * livekit.yaml -- LiveKit server config for this hub's citinet-livekit
 * container, written alongside docker-compose.yml/Caddyfile only when
 * enableComms is set. Mirrors livekit.yaml.example's own structure; the
 * keys entry must stay identical to LIVEKIT_API_KEY/LIVEKIT_API_SECRET in
 * .env, since citinet-api uses those same two values to mint the tokens
 * this server verifies.
 */
function getLivekitYamlContent(config: HubScriptConfig): string {
  return [
    '# LiveKit server config for ' + config.hubName + ' -- generated ' + config.generatedAt,
    '# Keys below must match LIVEKIT_API_KEY/LIVEKIT_API_SECRET in .env exactly --',
    '# both were generated together from the same values by the setup wizard.',
    '',
    'port: 7880',
    '',
    'rtc:',
    '  tcp_port: 7881',
    '  port_range_start: 50000',
    '  port_range_end: 50100',
    // 'local' visibility gets a real, immediately-working public address
    // (the HTTPS bridge hostname, see LIVEKIT_PUBLIC_URL in .env), so LiveKit
    // needs to know its own public address to tell participants how to reach
    // it. 'tailscale' visibility ships with LIVEKIT_PUBLIC_URL deliberately
    // blank (comms needs a manual Tailscale Funnel path rule not yet
    // auto-configured -- see the comment above it in .env), so this stays
    // off until that's set up, same as livekit.yaml.example's own
    // local-testing-first default -- turning it on prematurely would have
    // LiveKit advertise a public address nothing points at yet, breaking
    // even same-network testing in the meantime.
    ...(config.visibility === 'tailscale' ? [] : ['  use_external_ip: true']),
    '',
    'keys:',
    '  ' + config.secrets.livekitApiKey + ': ' + config.secrets.livekitApiSecret,
    '',
  ].join('\n');
}

// ─────────────────────────────────────────────────────────
// Bash script (macOS + Linux)
//
// Uses array-join to avoid TypeScript template literal conflicts
// with bash ${VAR} syntax. All bash variable references that use
// braces are written as string concatenation: '${' + 'VAR' + '}'
// ─────────────────────────────────────────────────────────

function buildBashTailscaleSection(config: HubScriptConfig): string[] {
  const tsKey = config.tailscaleAuthKey ?? '';
  return [
    '',
    '# === Tailscale (public access) ===',
    'step "Setting up Tailscale"',
    'if ! command -v tailscale >/dev/null 2>&1; then',
    '  warn "Tailscale not found -- installing..."',
    '  if [ "$OS_TYPE" = "macos" ]; then',
    '    if command -v brew >/dev/null 2>&1; then',
    '      brew install tailscale',
    '    else',
    '      err "Homebrew not found. Install Tailscale from https://tailscale.com/download/macos then re-run."',
    '    fi',
    '  elif [ "$OS_TYPE" = "linux" ]; then',
    '    curl -fsSL https://tailscale.com/install.sh | sh',
    '  fi',
    '  ok "Tailscale installed"',
    'fi',
    '',
    '# Authenticate with auth key -- no browser login needed',
    'ok "Authenticating with Tailscale..."',
    'if [ "$OS_TYPE" = "linux" ]; then',
    '  sudo tailscale up --authkey="' + tsKey + '" --accept-routes --hostname="' + config.hubSlug + '"',
    'else',
    '  tailscale up --authkey="' + tsKey + '" --accept-routes --hostname="' + config.hubSlug + '"',
    'fi',
    'ok "Tailscale connected"',
    '',
    '# Capture the public URL from Tailscale status (available once authenticated)',
    'TSNAME=$(tailscale status --json 2>/dev/null \\',
    '  | grep -o \'"DNSName":"[^"]*"\' \\',
    '  | head -1 | cut -d\'"\' -f4 | sed \'s/\\.$//\' || echo "")',
    'TUNNEL_URL=""',
    'if [ -n "$TSNAME" ]; then',
    '  TUNNEL_URL="https://$TSNAME"',
    '  if [ "$OS_TYPE" = "macos" ]; then',
    '    sed -i \'\' "s|^TUNNEL_URL=.*|TUNNEL_URL=$TUNNEL_URL|" "$HUB_DIR/.env"',
    '  else',
    '    sed -i "s|^TUNNEL_URL=.*|TUNNEL_URL=$TUNNEL_URL|" "$HUB_DIR/.env"',
    '  fi',
    '  ok "Tunnel URL: $TUNNEL_URL"',
    'fi',
    '',
    '# Enable Funnel -- makes hub reachable worldwide at your Tailscale HTTPS URL',
    '# Run in background so the script continues (funnel keeps running after script exits)',
    'ok "Enabling Tailscale Funnel on port ' + apiPortOf(config) + '..."',
    'if [ "$OS_TYPE" = "linux" ]; then',
    '  sudo tailscale funnel ' + apiPortOf(config) + ' &',
    'else',
    '  tailscale funnel ' + apiPortOf(config) + ' &',
    'fi',
    'sleep 3  # give funnel a moment to initialize',
    'ok "Funnel active (background) -- hub will be publicly accessible"',
  ];
}

function generateBashScript(config: HubScriptConfig): string {
  const envContent = generateEnvContent(config);
  const composeYaml = getComposeYaml(config);
  const caddyfileContent = getCaddyfileContent(config);
  // Bash must never see CRLF, whatever line endings the repo checkout used.
  const citinetShContent = citinetShRaw.split(/\r?\n/).join('\n').replace(/\n+$/, '');
  const livekitYamlContent = getLivekitYamlContent(config);
  const isTailscale = config.visibility === 'tailscale';

  const tailscaleLines = isTailscale
    ? buildBashTailscaleSection(config)
    : ['', '# Access mode: local network only'];

  const lines = [
    '#!/usr/bin/env bash',
    '# ============================================================',
    '# Citinet Hub Setup -- ' + config.hubName,
    '# Generated: ' + config.generatedAt,
    '# Run: bash citinet-setup.sh',
    '# ============================================================',
    '',
    'set -euo pipefail',
    '',
    // Slug-suffixed (not a plain "$HOME/citinet-hub") so a second hub set up
    // on this same machine lands in its own directory instead of colliding
    // with one already there -- the slug is registry-unique by construction,
    // so this can never collide between two different hubs either.
    'HUB_DIR="' + (config.hubDir ?? '$HOME/citinet-hub-' + config.hubSlug) + '"',
    '',
    'ok()   { echo "  [ok] $1"; }',
    'warn() { echo "  [!!] $1"; }',
    'err()  { echo "  [ERROR] $1" >&2; exit 1; }',
    'step() { echo ""; echo "=== $1 ==="; }',
    '',
    'echo ""',
    'echo "  Citinet Hub Setup -- ' + config.hubName + '"',
    'echo "  This script will install dependencies, configure, and launch your hub."',
    'echo ""',
    '',
    '# === Detect OS ===',
    'step "Detecting system"',
    'OS_TYPE=""',
    'if [ "$(uname)" = "Darwin" ]; then',
    '  OS_TYPE="macos"',
    '  ok "macOS detected"',
    'elif [ "$(uname)" = "Linux" ]; then',
    '  OS_TYPE="linux"',
    '  ok "Linux detected"',
    'else',
    '  err "Unsupported OS: $(uname). This script supports macOS and Linux."',
    'fi',
    '',
    '# === Create hub directory ===',
    'step "Creating hub directory"',
    'mkdir -p "$HUB_DIR"',
    'ok "Directory: $HUB_DIR"',
    '',
    '# === Create data directories (bind-mount targets) ===',
    'DATA_DIR="' + (config.dataDir ?? '$HUB_DIR/data') + '"',
    'mkdir -p "$DATA_DIR/db" "$DATA_DIR/caddy" "$DATA_DIR/knowledge/zim"',
    'ok "DB + cache at: $DATA_DIR"',
    'FILES_DIR="$DATA_DIR/storage"',
    'mkdir -p "$FILES_DIR"',
    'ok "File storage at: $FILES_DIR"',
    'BACKUP_DIR="$DATA_DIR/backups"',
    'mkdir -p "$BACKUP_DIR"',
    'ok "Backups at: $BACKUP_DIR"',
    ...(config.enableAi ? [
      'OLLAMA_DIR="$DATA_DIR/ollama"',
      'mkdir -p "$OLLAMA_DIR"',
      'ok "AI models at: $OLLAMA_DIR"',
    ] : []),
    '',
    '# === Write .env (only on first install — never overwrite existing data) ===',
    'step "Writing configuration"',
    'if [ -f "$HUB_DIR/.env" ]; then',
    '  ok "Existing configuration found -- preserving secrets and data"',
    'else',
    "  cat > \"$HUB_DIR/.env\" << 'CITINET_ENV_END'",
    envContent,
    'CITINET_ENV_END',
    '  ok ".env written"',
    ...(config.enableComms ? [
      // Written in lockstep with .env, not on its own "always update" cycle
      // like docker-compose.yml/Caddyfile below -- its keys entry must stay
      // byte-identical to .env's LIVEKIT_API_KEY/SECRET, which only ever get
      // written this one time too. Re-running this script later must never
      // regenerate one without the other, or citinet-api's tokens stop
      // verifying against citinet-livekit until both are manually fixed.
      "  cat > \"$HUB_DIR/livekit.yaml\" << 'CITINET_LIVEKIT_END'",
      livekitYamlContent,
      'CITINET_LIVEKIT_END',
      '  ok "livekit.yaml written"',
    ] : []),
    'fi',
    '',
    '# === Write docker-compose.yml (always update -- no secrets, safe to overwrite) ===',
    "cat > \"$HUB_DIR/docker-compose.yml\" << 'CITINET_COMPOSE_END'",
    composeYaml,
    'CITINET_COMPOSE_END',
    'ok "docker-compose.yml written"',
    '',
    '# === Write Caddyfile (always update -- no secrets, safe to overwrite) ===',
    "cat > \"$HUB_DIR/Caddyfile\" << 'CITINET_CADDYFILE_END'",
    caddyfileContent,
    'CITINET_CADDYFILE_END',
    'ok "Caddyfile written"',
    '',
    '# === Write citinet.sh -- the everyday command for this hub (status, diagnose, update, ...) ===',
    "cat > \"$HUB_DIR/citinet.sh\" << 'CITINET_TOOLS_END'",
    citinetShContent,
    'CITINET_TOOLS_END',
    'chmod +x "$HUB_DIR/citinet.sh"',
    'ok "citinet.sh written -- run ./citinet.sh help any time"',
    '',
    '# === Detect LAN IP -- lets the automatic HTTPS bridge point your',
    '# hub hostname at this machine for anyone on your own network ===',
    'step "Detecting local network address"',
    'LAN_IP="$(ip route get 1.1.1.1 2>/dev/null | awk \'{print $7; exit}\')"',
    '[ -z "$LAN_IP" ] && LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || true)"',
    '[ -z "$LAN_IP" ] && LAN_IP="$(hostname -I 2>/dev/null | awk \'{print $1}\')"',
    'if [ -n "$LAN_IP" ]; then',
    '  sed -i.bak "s|^LAN_IP=.*|LAN_IP=$LAN_IP|" "$HUB_DIR/.env" && rm -f "$HUB_DIR/.env.bak"',
    '  ok "LAN IP: $LAN_IP"',
    'else',
    '  warn "Could not auto-detect LAN IP -- the automatic HTTPS bridge will retry on next restart"',
    'fi',
    '',
    '# === Check / install Docker ===',
    'step "Checking Docker"',
    'if command -v docker >/dev/null 2>&1; then',
    '  # Docker is installed — check if the daemon is actually responding',
    '  if docker info >/dev/null 2>&1; then',
    '    DOCKER_VER=$(docker --version | grep -oE \'[0-9]+\\.[0-9]+\\.[0-9]+\' | head -1)',
    '    ok "Docker $DOCKER_VER is running"',
    '  else',
    '    warn "Docker is installed but not running -- attempting to start it..."',
    '    if [ "$OS_TYPE" = "macos" ]; then',
    '      # Launch Docker Desktop app on macOS',
    '      open -a Docker 2>/dev/null || true',
    '      ok "Docker Desktop launched -- waiting up to 2 minutes for it to be ready..."',
    '      N=0',
    '      while [ $N -lt 40 ]; do',
    '        if docker info >/dev/null 2>&1; then break; fi',
    '        N=$((N + 1))',
    '        printf "  %ds elapsed...\\r" "$((N * 3))"',
    '        sleep 3',
    '      done',
    '      echo ""',
    '      if ! docker info >/dev/null 2>&1; then',
    '        err "Docker Desktop did not become ready in time. Make sure the whale icon in your menu bar has stopped animating, then re-run this script."',
    '      fi',
    '    elif [ "$OS_TYPE" = "linux" ]; then',
    '      sudo systemctl start docker 2>/dev/null || true',
    '      N=0',
    '      while [ $N -lt 10 ]; do',
    '        if docker info >/dev/null 2>&1; then break; fi',
    '        N=$((N + 1))',
    '        sleep 2',
    '      done',
    '      if ! docker info >/dev/null 2>&1; then',
    '        err "Docker daemon did not start. Run: sudo systemctl start docker -- then re-run this script."',
    '      fi',
    '    fi',
    '    DOCKER_VER=$(docker --version | grep -oE \'[0-9]+\\.[0-9]+\\.[0-9]+\' | head -1)',
    '    ok "Docker $DOCKER_VER is running"',
    '  fi',
    'else',
    '  # Docker is not installed at all',
    '  warn "Docker not found -- installing..."',
    '  if [ "$OS_TYPE" = "macos" ]; then',
    '    if command -v brew >/dev/null 2>&1; then',
    '      brew install --cask docker',
    '      ok "Docker Desktop installed via Homebrew"',
    '      open -a Docker 2>/dev/null || true',
    '      ok "Docker Desktop launched -- waiting up to 2 minutes for it to be ready..."',
    '      N=0',
    '      while [ $N -lt 40 ]; do',
    '        if docker info >/dev/null 2>&1; then break; fi',
    '        N=$((N + 1))',
    '        printf "  %ds elapsed...\\r" "$((N * 3))"',
    '        sleep 3',
    '      done',
    '      echo ""',
    '      if ! docker info >/dev/null 2>&1; then',
    '        echo "  -> Docker Desktop was installed but needs to start. Open it from Applications,"',
    '        echo "     wait for the whale icon in your menu bar to stop animating, then re-run this script."',
    '        exit 0',
    '      fi',
    '    else',
    '      err "Homebrew not found. Install Docker Desktop from https://www.docker.com/products/docker-desktop then re-run."',
    '    fi',
    '  elif [ "$OS_TYPE" = "linux" ]; then',
    '    curl -fsSL https://get.docker.com | sh',
    '    sudo usermod -aG docker "$USER"',
    '    sudo systemctl enable --now docker',
    '    ok "Docker installed via get.docker.com"',
    '    # Verify it started after install',
    '    if ! docker info >/dev/null 2>&1; then',
    '      warn "Docker was installed. You may need to log out and back in for group changes to take effect,"',
    '      warn "then re-run this script."',
    '      exit 0',
    '    fi',
    '  fi',
    'fi',
    '',
    '# === Configure firewall -- only touches it if one is actually active, so',
    '# hosts with no firewall (the common case) are left alone. Reads the real',
    '# ports from .env (not hardcoded 80/443) since those get changed when',
    '# hosting a second hub alongside one already running on this machine. ===',
    'step "Configuring firewall"',
    'HTTP_PORT=$(grep -m1 "^HTTP_PORT=" "$HUB_DIR/.env" 2>/dev/null | cut -d= -f2)',
    'HTTPS_PORT=$(grep -m1 "^HTTPS_PORT=" "$HUB_DIR/.env" 2>/dev/null | cut -d= -f2)',
    'HTTP_PORT="${HTTP_PORT:-80}"',
    'HTTPS_PORT="${HTTPS_PORT:-443}"',
    'if command -v ufw >/dev/null 2>&1 && sudo ufw status 2>/dev/null | grep -q "Status: active"; then',
    '  sudo ufw allow "${HTTP_PORT}/tcp" >/dev/null 2>&1 || true',
    '  sudo ufw allow "${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true',
    '  ok "ufw: allowed inbound ${HTTP_PORT}/tcp and ${HTTPS_PORT}/tcp"',
    'elif command -v firewall-cmd >/dev/null 2>&1 && sudo firewall-cmd --state 2>/dev/null | grep -q "running"; then',
    '  sudo firewall-cmd --permanent --add-port="${HTTP_PORT}/tcp" >/dev/null 2>&1 || true',
    '  sudo firewall-cmd --permanent --add-port="${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true',
    '  sudo firewall-cmd --reload >/dev/null 2>&1 || true',
    '  ok "firewalld: allowed inbound ${HTTP_PORT}/tcp and ${HTTPS_PORT}/tcp"',
    'else',
    '  ok "No active host firewall detected -- nothing to configure"',
    'fi',

    ...tailscaleLines,

    '',
    '# === Launch the hub ===',
    'step "Launching hub services"',
    'cd "$HUB_DIR"',
    '',
    '# Use docker compose v2 if available, fall back to docker-compose v1',
    'if docker compose version >/dev/null 2>&1; then',
    '  COMPOSE_CMD="docker compose"',
    'else',
    '  COMPOSE_CMD="docker-compose"',
    'fi',
    '',
    'if ! $COMPOSE_CMD up -d 2>compose_up.err; then',
    '  cat compose_up.err >&2',
    '  if grep -qi "address already in use\\|port is already allocated" compose_up.err; then',
    '    rm -f compose_up.err',
    '    err "Port 80 or 443 is already in use by another program on this machine (common culprits: another web server, VPN client, or a second Citinet hub). Free the port and re-run this script."',
    '  fi',
    '  rm -f compose_up.err',
    '  err "Failed to start hub services -- see the error above."',
    'fi',
    'rm -f compose_up.err',
    '',
    '# If TUNNEL_URL was resolved, force-recreate the API container so it picks it up',
    'if [ -n "${TUNNEL_URL:-}" ]; then',
    '  ok "Restarting API container with public tunnel URL..."',
    '  $COMPOSE_CMD up -d --no-deps --force-recreate citinet-api 2>/dev/null || true',
    'fi',
    'ok "Services starting..."',
    '',
    '# === Wait for hub to come online ===',
    'step "Waiting for hub to come online"',
    'MAX=40',
    'N=0',
    'while [ $N -lt $MAX ]; do',
    '  if curl -sf http://localhost:' + apiPortOf(config) + '/health >/dev/null 2>&1; then',
    '    break',
    '  fi',
    '  N=$((N + 1))',
    '  printf "  Attempt %d/%d...\\r" "$N" "$MAX"',
    '  sleep 3',
    'done',
    '',
    'if [ $N -ge $MAX ]; then',
    '  warn "Hub did not respond in time."',
    '  echo "  Check logs with: cd $HUB_DIR && $COMPOSE_CMD logs"',
    '  exit 1',
    'fi',
    '',
    'echo ""',
    'ok "Hub is online!"',
    '',
    '# Keep the hub reachable when the network address of this machine changes (Wi-Fi/Ethernet, DHCP, router reboot) --',
    '# nobody running a hub should have to think about this. Safe to skip: only a convenience.',
    '"$HUB_DIR/citinet.sh" auto-address >/dev/null 2>&1 && ok "Automatic address repair is on" || true',
    'echo ""',
    'echo "  ============================================"',
    'echo "  ' + config.hubName + ' is live!"',
    'echo "  ============================================"',
    'echo ""',
    'echo "  Local URL: http://localhost:' + apiPortOf(config) + '"',
    ...(isTailscale ? [
      'if [ -n "${TUNNEL_URL:-}" ]; then',
      '  echo "  Public URL: $TUNNEL_URL"',
      'fi',
    ] : []),
    'echo ""',
    'echo "  Return to the Citinet app -- your hub was detected automatically."',
    'echo "  Logs:  cd $HUB_DIR && $COMPOSE_CMD logs -f"',
    'echo "  Stop:  cd $HUB_DIR && $COMPOSE_CMD down"',
    'echo ""',
    'echo "  Data is stored at: $DATA_DIR"',
    'echo "  To move to a new drive: stop the hub, copy that folder to the new location,"',
    'echo "  then edit $HUB_DIR/.env (change DATA_DIR=) and start again."',
    'echo ""',
  ];

  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────
// PowerShell script (Windows)
//
// Uses string concatenation and array-join to avoid conflicts.
// PowerShell variables ($VAR) are safe since TypeScript only
// interpolates ${...}. The only special case is $_ which we
// handle by capturing to a named variable first.
// ─────────────────────────────────────────────────────────

function buildPsTailscaleSection(config: HubScriptConfig): string[] {
  const tsKey = config.tailscaleAuthKey ?? '';
  return [
    '',
    '# === Tailscale (public access) ===',
    'Step "Setting up Tailscale"',
    '$tailscaleInstalled = $null -ne (Get-Command tailscale -ErrorAction SilentlyContinue)',
    '',
    'if (-not $tailscaleInstalled) {',
    '  Warn "Tailscale not found -- downloading installer..."',
    '  $TsInstaller = "$env:TEMP\\tailscale-setup.msi"',
    '  try {',
    '    Invoke-WebRequest -Uri "https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi" -OutFile $TsInstaller -UseBasicParsing',
    '    Start-Process msiexec.exe -ArgumentList "/i", $TsInstaller, "/quiet", "/qn", "/norestart" -Wait -NoNewWindow',
    '    Remove-Item $TsInstaller -Force -ErrorAction SilentlyContinue',
    '    # Refresh PATH so tailscale command is available immediately',
    '    $env:PATH = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")',
    '    Ok "Tailscale installed"',
    '  } catch {',
    '    $errMsg = $_.Exception.Message',
    '    Err "Tailscale installation failed: $errMsg -- Install manually from https://tailscale.com/download/windows"',
    '  }',
    '}',
    '',
    '# Authenticate with auth key -- no browser login needed',
    'Ok "Authenticating with Tailscale..."',
    'tailscale up --authkey="' + tsKey + '" --accept-routes --hostname="' + config.hubSlug + '"',
    'Ok "Tailscale connected"',
    '',
    '# Enable Funnel -- makes hub reachable worldwide at your Tailscale HTTPS URL.',
    '# Run via Start-Process so it is non-blocking (funnel keeps running after script exits).',
    'Ok "Enabling Tailscale Funnel on port ' + apiPortOf(config) + '..."',
    '$FunnelProc = Start-Process -FilePath "tailscale" -ArgumentList "funnel", "' + apiPortOf(config) + '" -WindowStyle Hidden -PassThru',
    'Start-Sleep 3  # give the funnel a moment to set up',
    'if ($FunnelProc.HasExited) {',
    '  Warn "Funnel could not start. HTTPS certificates must be enabled first:"',
    '  Write-Host "    1. Go to https://login.tailscale.com/admin/dns"',
    '  Write-Host "    2. Enable HTTPS Certificates"',
    '  Write-Host "    3. After your hub is running, run: tailscale funnel ' + apiPortOf(config) + '"',
    '  Write-Host "    (Your hub is still reachable on your Tailscale network without Funnel)"',
    '} else {',
    '  Ok "Funnel active (background) -- hub will be publicly accessible"',
    '}',
    '',
    '# Capture the public URL and write it back to .env',
    '$TunnelUrl = ""',
    'try {',
    '  $TsStatus = tailscale status --json | ConvertFrom-Json',
    '  $TsHostname = $TsStatus.Self.DNSName.TrimEnd(".")',
    '  $TunnelUrl = "https://$TsHostname"',
    '  $EnvText = [System.IO.File]::ReadAllText("$HubDir\\.env")',
    '  $EnvText = $EnvText -replace "(?m)^TUNNEL_URL=.*$", "TUNNEL_URL=$TunnelUrl"',
    '  [System.IO.File]::WriteAllText("$HubDir\\.env", $EnvText, [System.Text.Encoding]::UTF8)',
    '  Ok "Tunnel URL: $TunnelUrl"',
    '} catch {',
    '  Warn "Could not determine Tailscale URL automatically. Check Tailscale admin console."',
    '}',
  ];
}

function generatePowerShellScript(config: HubScriptConfig): string {
  const envContent = generateEnvContent(config);
  const composeYaml = getComposeYaml(config);
  const caddyfileContent = getCaddyfileContent(config);
  const livekitYamlContent = getLivekitYamlContent(config);
  const isTailscale = config.visibility === 'tailscale';

  // Escape single quotes in content for PS array literal ('...' -> '..''...')
  const envLines = envContent
    .split('\n')
    .map(l => "    '" + l.replace(/'/g, "''") + "'")
    .join(',\n');

  // Base64-encode the compose YAML for safe embedding in PowerShell
  // (avoids heredoc issues with single quotes in YAML version string, etc.)
  const composeB64 = btoa(unescape(encodeURIComponent(composeYaml)));
  const caddyfileB64 = btoa(unescape(encodeURIComponent(caddyfileContent)));
  const citinetPs1B64 = btoa(unescape(encodeURIComponent(citinetPs1Raw.split(/\r?\n/).join('\r\n'))));
  const livekitYamlB64 = btoa(unescape(encodeURIComponent(livekitYamlContent)));

  const tailscaleLines = isTailscale
    ? buildPsTailscaleSection(config)
    : ['', '# Access mode: local network only'];

  const lines = [
    '# ============================================================',
    '# Citinet Hub Setup -- ' + config.hubName,
    '# Generated: ' + config.generatedAt,
    '# Run: powershell -ExecutionPolicy Bypass -File citinet-setup.ps1',
    '# ============================================================',
    '',
    '#Requires -Version 5.1',
    'Set-StrictMode -Version Latest',
    '$ErrorActionPreference = "Continue"  # "Stop" throws on native cmd stderr warnings (docker, tailscale)',
    '',
    // Slug-suffixed for the same reason as the bash script's HUB_DIR -- a
    // second hub on this machine gets its own directory automatically.
    '$HubDir = "' + (config.hubDir ?? '$env:USERPROFILE\\citinet-hub-' + config.hubSlug) + '"',
    '',
    'function Ok($msg)   { Write-Host "  [ok] $msg" -ForegroundColor Green }',
    'function Warn($msg) { Write-Host "  [!!] $msg" -ForegroundColor Yellow }',
    'function Step($msg) { Write-Host ""; Write-Host "=== $msg ===" -ForegroundColor Cyan }',
    'function Err($msg)  { Write-Host "  [ERROR] $msg" -ForegroundColor Red; exit 1 }',
    '',
    'Write-Host ""',
    'Write-Host "  Citinet Hub Setup -- ' + config.hubName + '"',
    'Write-Host "  This script installs dependencies, configures, and launches your hub."',
    'Write-Host ""',
    '',
    '# === Create hub directory ===',
    'Step "Creating hub directory"',
    'New-Item -ItemType Directory -Force -Path $HubDir | Out-Null',
    'Ok "Directory: $HubDir"',
    '',
    '# === Create data directories (bind-mount targets) ===',
    '$DataDir = "' + (config.dataDir ?? '$HubDir\\data') + '"',
    'New-Item -ItemType Directory -Force -Path "$DataDir\\db","$DataDir\\caddy","$DataDir\\knowledge\\zim" | Out-Null',
    'Ok "DB + cache at: $DataDir"',
    '$FilesDir = "$DataDir\\storage"',
    'New-Item -ItemType Directory -Force -Path $FilesDir | Out-Null',
    'Ok "File storage at: $FilesDir"',
    '$BackupDir = "$DataDir\\backups"',
    'New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null',
    'Ok "Backups at: $BackupDir"',
    ...(config.enableAi ? [
      '$OllamaDir = "$DataDir\\ollama"',
      'New-Item -ItemType Directory -Force -Path $OllamaDir | Out-Null',
      'Ok "AI models at: $OllamaDir"',
    ] : []),
    '',
    '# === Write .env (only on first install — never overwrite existing data) ===',
    'Step "Writing configuration"',
    'if (Test-Path "$HubDir\\.env") {',
    '  Ok "Existing configuration found -- preserving secrets and data"',
    '} else {',
    '  $EnvLines = @(',
    envLines,
    '  )',
    '  $EnvContent = $EnvLines -join "`n"',
    '  [System.IO.File]::WriteAllText("$HubDir\\.env", $EnvContent, [System.Text.Encoding]::UTF8)',
    '  Ok ".env written"',
    ...(config.enableComms ? [
      // Written in lockstep with .env, not on its own "always update" cycle
      // like docker-compose.yml/Caddyfile below -- see the matching bash
      // comment for why these two must never regenerate independently.
      '  $LivekitYamlB64 = "' + livekitYamlB64 + '"',
      '  $LivekitYamlBytes = [System.Convert]::FromBase64String($LivekitYamlB64)',
      '  $LivekitYamlContent = [System.Text.Encoding]::UTF8.GetString($LivekitYamlBytes)',
      '  [System.IO.File]::WriteAllText("$HubDir\\livekit.yaml", $LivekitYamlContent, [System.Text.Encoding]::UTF8)',
      '  Ok "livekit.yaml written"',
    ] : []),
    '}',
    '',
    '# === Write docker-compose.yml (always update -- no secrets, safe to overwrite) ===',
    '$ComposeB64 = "' + composeB64 + '"',
    '$ComposeBytes = [System.Convert]::FromBase64String($ComposeB64)',
    '$ComposeContent = [System.Text.Encoding]::UTF8.GetString($ComposeBytes)',
    '[System.IO.File]::WriteAllText("$HubDir\\docker-compose.yml", $ComposeContent, [System.Text.Encoding]::UTF8)',
    'Ok "docker-compose.yml written"',
    '',
    '# === Write Caddyfile (always update -- no secrets, safe to overwrite) ===',
    '$CaddyfileB64 = "' + caddyfileB64 + '"',
    '$CaddyfileBytes = [System.Convert]::FromBase64String($CaddyfileB64)',
    '$CaddyfileContent = [System.Text.Encoding]::UTF8.GetString($CaddyfileBytes)',
    '[System.IO.File]::WriteAllText("$HubDir\\Caddyfile", $CaddyfileContent, [System.Text.Encoding]::UTF8)',
    'Ok "Caddyfile written"',
    '',
    '# === Write citinet.ps1 -- the everyday command for this hub (status, diagnose, update, ...) ===',
    '$ToolsB64 = "' + citinetPs1B64 + '"',
    '[System.IO.File]::WriteAllText("$HubDir\\citinet.ps1", [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($ToolsB64)), [System.Text.Encoding]::UTF8)',
    'Ok "citinet.ps1 written -- run .\\citinet.ps1 help any time"',
    '',
    '# === Detect LAN IP -- lets the automatic HTTPS bridge point your',
    '# hub hostname at this machine for anyone on your own network ===',
    'Step "Detecting local network address"',
    'try {',
    '  $LanIp = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |',
    '    Where-Object { $_.InterfaceAlias -notmatch "Loopback|vEthernet|Tailscale|VPN" -and $_.IPAddress -notmatch "^169\\.254\\." } |',
    '    Select-Object -First 1 -ExpandProperty IPAddress',
    '  if ($LanIp) {',
    '    $EnvText = [System.IO.File]::ReadAllText("$HubDir\\.env")',
    '    $EnvText = $EnvText -replace "(?m)^LAN_IP=.*$", "LAN_IP=$LanIp"',
    '    [System.IO.File]::WriteAllText("$HubDir\\.env", $EnvText, [System.Text.Encoding]::UTF8)',
    '    Ok "LAN IP: $LanIp"',
    '  } else {',
    '    Warn "Could not auto-detect LAN IP -- the automatic HTTPS bridge will retry on next restart"',
    '  }',
    '} catch {',
    '  Warn "Could not auto-detect LAN IP -- the automatic HTTPS bridge will retry on next restart"',
    '}',
    '',
    '# === Check / install Docker ===',
    'Step "Checking Docker"',
    '$dockerInstalled = $null -ne (Get-Command docker -ErrorAction SilentlyContinue)',
    '',
    'if ($dockerInstalled) {',
    '  # Named-pipe check is instant and avoids docker-info hanging during startup.',
    '  # docker_engine = Windows containers; dockerDesktopLinuxEngine = WSL2/Linux containers.',
    '  $PipeReady = (Test-Path "\\\\.\\pipe\\docker_engine") -or (Test-Path "\\\\.\\pipe\\dockerDesktopLinuxEngine")',
    '  $dockerRunning = $false',
    '',
    '  if ($PipeReady) {',
    '    # Named pipe exists -- Docker daemon is accepting connections.',
    '    # Confirm CLI responds. If it fails, a stale Docker context is the usual cause.',
    '    # Use 2>$null (not 2>&1) -- stderr warnings with 2>&1 become NativeCommandErrors',
    '    # that throw under $ErrorActionPreference="Stop", even if docker info exits 0.',
    '    $null = docker info 2>$null',
    '    if ($LASTEXITCODE -eq 0) {',
    '      $dockerRunning = $true',
    '    } else {',
    '      Warn "Docker pipe is up but CLI did not respond -- resetting Docker context..."',
    '      docker context use default 2>$null | Out-Null',
    '      $null = docker info 2>$null',
    '      # Trust the pipe even if docker info still reports issues -- daemon is running.',
    '      $dockerRunning = $true',
    '      if ($LASTEXITCODE -eq 0) { Ok "Docker context reset -- CLI is now responding" }',
    '    }',
    '  }',
    '',
    '  if (-not $dockerRunning) {',
    '    Warn "Docker Desktop is installed but not running -- attempting to start it..."',
    '    $DockerDesktopPaths = @(',
    '      "$env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe",',
    '      "$env:LocalAppData\\Docker\\Docker Desktop.exe",',
    '      "$env:ProgramFiles(x86)\\Docker\\Docker\\Docker Desktop.exe"',
    '    )',
    '    $DockerDesktopExe = $DockerDesktopPaths | Where-Object { Test-Path $_ } | Select-Object -First 1',
    '',
    '    if ($DockerDesktopExe) {',
    '      Start-Process $DockerDesktopExe',
    '      Ok "Docker Desktop launched -- waiting up to 3 minutes for it to be ready..."',
    '      $WaitMax = 60',
    '      $Waited = 0',
    '      while ($Waited -lt $WaitMax) {',
    '        # Named-pipe: no subprocess hang risk, responds the moment Docker is ready.',
    '        if ((Test-Path "\\\\.\\pipe\\docker_engine") -or (Test-Path "\\\\.\\pipe\\dockerDesktopLinuxEngine")) {',
    '          $dockerRunning = $true; break',
    '        }',
    '        $Waited++',
    '        Write-Host ("  " + ($Waited * 3) + "s elapsed...") -NoNewline',
    '        Write-Host "`r" -NoNewline',
    '        Start-Sleep 3',
    '      }',
    '      Write-Host ""',
    '      if (-not $dockerRunning) {',
    '        Err "Docker Desktop did not become ready in time. Make sure the whale icon in your system tray has stopped animating, then re-run this script."',
    '      }',
    '      Ok "Docker Desktop is ready"',
    '    } else {',
    '      Err "Docker Desktop is not running and could not be found automatically. Open Docker Desktop from the Start menu, wait for the whale icon in your system tray to stop animating, then re-run this script."',
    '    }',
    '  }',
    '',
    '  # [regex]::Match avoids the $1 back-ref issue with Set-StrictMode -Version Latest',
    '  $dockerVer = [regex]::Match((docker --version 2>$null), "\\d+\\.\\d+\\.\\d+").Value',
    '  Ok "Docker $dockerVer is running"',
    '',
    '} else {',
    '  Warn "Docker not found -- downloading Docker Desktop installer..."',
    '  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    '  if (-not $isAdmin) {',
    '    Err "Docker installation requires Administrator. Right-click PowerShell and choose Run as Administrator, then re-run."',
    '  }',
    '  $InstallerPath = "$env:TEMP\\DockerDesktopInstaller.exe"',
    '  try {',
    '    Invoke-WebRequest -Uri "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe" -OutFile $InstallerPath -UseBasicParsing',
    '    Start-Process -FilePath $InstallerPath -ArgumentList "install", "--quiet", "--accept-license" -Wait -NoNewWindow',
    '    Remove-Item $InstallerPath -Force -ErrorAction SilentlyContinue',
    '    Ok "Docker Desktop installed"',
    '    Warn "Restart your computer, then re-run this script to continue."',
    '    Read-Host "Press Enter to exit"',
    '    exit 0',
    '  } catch {',
    '    $errMsg = $_.Exception.Message',
    '    Err "Docker Desktop installation failed: $errMsg -- Install manually from https://www.docker.com/products/docker-desktop then re-run."',
    '  }',
    '}',
    '',
    '# === Configure firewall (requires Administrator; skipped with guidance otherwise) ===',
    '# Reads the real ports from .env (not hardcoded 80/443) since those get',
    '# changed when hosting a second hub alongside one already running on this',
    '# machine -- and the rule names below are port-specific so re-running this',
    '# for a second hub does not delete the first hub\'s rule out from under it.',
    'Step "Configuring firewall"',
    '$EnvFileLines = Get-Content "$HubDir\\.env" -ErrorAction SilentlyContinue',
    '$HttpPortLine = $EnvFileLines | Where-Object { $_ -match "^HTTP_PORT=" } | Select-Object -First 1',
    '$HttpsPortLine = $EnvFileLines | Where-Object { $_ -match "^HTTPS_PORT=" } | Select-Object -First 1',
    '$HttpPort = if ($HttpPortLine) { ($HttpPortLine -split "=", 2)[1] } else { "80" }',
    '$HttpsPort = if ($HttpsPortLine) { ($HttpsPortLine -split "=", 2)[1] } else { "443" }',
    '$IsElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    'if ($IsElevated) {',
    '  Remove-NetFirewallRule -DisplayName "Citinet Hub HTTP $HttpPort" -ErrorAction SilentlyContinue',
    '  Remove-NetFirewallRule -DisplayName "Citinet Hub HTTPS $HttpsPort" -ErrorAction SilentlyContinue',
    '  New-NetFirewallRule -DisplayName "Citinet Hub HTTP $HttpPort" -Direction Inbound -Protocol TCP -LocalPort $HttpPort -Action Allow | Out-Null',
    '  New-NetFirewallRule -DisplayName "Citinet Hub HTTPS $HttpsPort" -Direction Inbound -Protocol TCP -LocalPort $HttpsPort -Action Allow | Out-Null',
    '  Ok "Windows Firewall allows inbound $HttpPort/tcp and $HttpsPort/tcp"',
    '} else {',
    '  Warn "Not running as Administrator -- could not open firewall ports $HttpPort/$HttpsPort automatically."',
    '  Warn "If guests on your network cannot connect, run this script as Administrator once, or manually allow inbound TCP $HttpPort and $HttpsPort in Windows Firewall."',
    '}',

    ...tailscaleLines,

    '',
    '# === Launch the hub ===',
    'Step "Launching hub services"',
    'Set-Location $HubDir',
    '',
    '# Use docker compose v2 if available, fall back to docker-compose v1',
    '$ComposeCmd = "docker-compose"',
    '$null = docker compose version 2>$null',
    'if ($LASTEXITCODE -eq 0) { $ComposeCmd = "docker compose" }',
    '',
    'Invoke-Expression "$ComposeCmd up -d"',
    'if ($LASTEXITCODE -ne 0) {',
    '  Err "Failed to start hub services (see error above). If it mentions port 80 or 443 already in use, another program on this machine (e.g. IIS/World Wide Web Publishing Service, Skype, a VPN client, or a second Citinet hub) is holding it -- free the port and re-run this script."',
    '}',
    '',
    ...(isTailscale ? [
      '# If TUNNEL_URL was resolved, force-recreate the API container so it picks it up',
      'if ($TunnelUrl) {',
      '  Ok "Restarting API container with public tunnel URL..."',
      '  Invoke-Expression "$ComposeCmd up -d --no-deps --force-recreate citinet-api" 2>$null | Out-Null',
      '}',
    ] : []),
    'Ok "Services starting..."',
    '',
    '# === Wait for hub to come online ===',
    'Step "Waiting for hub to come online"',
    '$MaxAttempts = 40',
    '$Attempt = 0',
    '$HubReady = $false',
    '',
    'while ($Attempt -lt $MaxAttempts) {',
    '  try {',
    '    $r = Invoke-WebRequest -Uri "http://localhost:' + apiPortOf(config) + '/health" -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop',
    '    if ($r.StatusCode -eq 200) { $HubReady = $true; break }',
    '  } catch {}',
    '  $Attempt++',
    '  Write-Host "  Attempt $Attempt/$MaxAttempts..." -NoNewline',
    '  Write-Host "`r" -NoNewline',
    '  Start-Sleep 3',
    '}',
    '',
    'if (-not $HubReady) {',
    '  Warn "Hub did not respond in time."',
    '  Write-Host "  Check logs with: cd $HubDir; $ComposeCmd logs"',
    '  exit 1',
    '}',
    '',
    'Write-Host ""',
    'Ok "Hub is online!"',
    '',
    '# Keep the hub reachable when the network address of this machine changes (Wi-Fi/Ethernet, DHCP, router reboot) --',
    '# nobody running a hub should have to think about this. Only a convenience, so never fatal.',
    'try { & powershell -NoProfile -ExecutionPolicy Bypass -File "$HubDir\\citinet.ps1" auto-address *> $null; Ok "Automatic address repair is on" } catch { }',
    'Write-Host ""',
    'Write-Host "  ============================================" -ForegroundColor Cyan',
    'Write-Host "  ' + config.hubName + ' is live!" -ForegroundColor Green',
    'Write-Host "  ============================================" -ForegroundColor Cyan',
    'Write-Host ""',
    'Write-Host "  Local URL: http://localhost:' + apiPortOf(config) + '"',
    ...(isTailscale ? [
      'if ($TunnelUrl) { Write-Host "  Public URL: $TunnelUrl" -ForegroundColor Green }',
    ] : []),
    'Write-Host ""',
    'Write-Host "  Return to the Citinet app -- your hub was detected automatically."',
    'Write-Host "  Logs: cd $HubDir; $ComposeCmd logs -f"',
    'Write-Host "  Stop: cd $HubDir; $ComposeCmd down"',
    'Write-Host ""',
    'Write-Host "  Data is stored at: $DataDir"',
    'Write-Host "  To move to a new drive: stop the hub, copy that folder to the new location,"',
    'Write-Host "  then edit $HubDir\\.env (change DATA_DIR=) and start again."',
    'Write-Host ""',
  ];

  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────

/** The setup script text for a config (pure -- no DOM), so tools can generate hubs outside the browser. */
export function generateSetupScript(config: HubScriptConfig, os: 'windows' | 'mac' | 'linux'): string {
  return os === 'windows' ? generatePowerShellScript(config) : generateBashScript(config);
}

/** Generates and triggers a browser download of the setup script. */
export function downloadSetupScript(
  config: HubScriptConfig,
  os: 'windows' | 'mac' | 'linux'
): void {
  const isWindows = os === 'windows';
  const content = generateSetupScript(config, os);
  const filename = isWindows ? 'citinet-setup.ps1' : 'citinet-setup.sh';

  // Windows PowerShell 5.1 (unlike pwsh/bash) reads a .ps1 file using the
  // system's ANSI codepage rather than UTF-8 unless the file starts with a
  // UTF-8 BOM -- without it, any literal non-ASCII character embedded in the
  // script (e.g. an em dash inside a here-string) gets misread the moment
  // PowerShell parses the file, producing mojibake in whatever it writes out.
  // Never add this to the bash script: a BOM before the #! shebang breaks it.
  const utf8Bom = '﻿';
  const blobParts = isWindows ? [utf8Bom, content] : [content];
  const blob = new Blob(blobParts, { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Returns the single command the user runs after downloading the script. */
export function getRunCommand(os: 'windows' | 'mac' | 'linux'): string {
  if (os === 'windows') return 'powershell -ExecutionPolicy Bypass -File citinet-setup.ps1';
  return 'bash citinet-setup.sh';
}

// Note: HubSecrets is already exported as an interface above.
