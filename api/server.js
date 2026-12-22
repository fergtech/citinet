/**
 * Citinet Hub API — Mission 1 + Governance (Tier 1)
 *
 * Endpoints:
 *   GET    /health                        — readiness probe
 *   GET    /api/health/detailed           — detailed readiness probe
 *   GET    /api/info                      — hub identity (public)
 *   GET    /api/status                    — live stats (public)
 *   POST   /api/auth/register             — create account
 *   POST   /api/auth/login                — authenticate
 *   GET    /api/members                   — member list (auth required)
 *   GET    /api/conversations             — stub (auth required)
 *   GET    /api/files                     — list files (auth required)
 *   POST   /api/files                     — upload file (auth required)
 *   GET    /api/files/:filename           — download file (auth required)
 *   DELETE /api/files/:filename           — delete file (auth required)
 *   POST   /api/files/bulk-delete         — delete several files at once (auth required)
 *   PATCH  /api/files/:filename           — update visibility and/or folder_id (auth required)
 *   GET    /api/folders                   — list folders for a parent scope (auth required)
 *   POST   /api/folders                   — create folder (auth required)
 *   PATCH  /api/folders/:id               — share/unshare a folder you own (auth required)
 *   GET    /api/posts                     — list posts (auth required)
 *   POST   /api/posts                     — create post (auth required)
 *   PATCH  /api/posts/:id                 — update post (auth required)
 *   DELETE /api/posts/:id                 — delete post (auth required)
 *   GET    /api/posts/:id/replies         — list replies (auth required)
 *   POST   /api/posts/:id/replies         — create reply (auth required)
 */

const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const multer = require('multer');
const { execFile } = require('child_process');
const busboy = require('busboy');
const { PassThrough } = require('stream');
const Minio = require('minio');
const { sendEmail, resolveConfig: resolveEmailConfig, RESERVED_EMAIL_PATTERN } = require('./mailer');
const { createAccountExportRouter } = require('./accountExport');
const { createStackHealth } = require('./stackHealth');
const { createOpsSettings } = require('./opsSettings');
const { createHubToolsRouter } = require('./hubTools');
const { createHubApps } = require('./hubApps');
const { createKnowledgeVault } = require('./knowledgeVault');
const { createKnowledgePacks } = require('./knowledgePacks');
const { createExternalFeeds } = require('./externalFeeds');
const { startCertAgent } = require('./certAgent');
const { createLanAccessRouter, startLanAccessWatch } = require('./caddyConfig');
const { startRegistryHeartbeat } = require('./registryHeartbeat');
const { startBlogSync } = require('./blogSyncHeartbeat');
const { pushToUser, initCommsDb, createCommsRouter, registerCallEventHistoryRoute, attachCommsSignaling, livekitConfigured } = require('./comms');
// open-graph-scraper is ESM-only (v6+) — imported dynamically inside the route

const app = express();
const PORT = parseInt(process.env.PORT || '9090', 10);
const START_TIME = Date.now();
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://citinet-ollama:11434';
// citinet-admin is never published to the host (no `ports:` in
// docker-compose.yml) -- this internal service-name URL is the only path to
// it, and ADMIN_SIDECAR_TOKEN is a second layer so even another compromised
// container on the same Docker network can't call it without this app's own
// copy of the shared secret.
const ADMIN_SIDECAR_URL = process.env.ADMIN_SIDECAR_URL || 'http://citinet-admin:7070';
const ADMIN_SIDECAR_TOKEN = process.env.ADMIN_SIDECAR_TOKEN || '';

// In-memory cache for public file metadata (avoids DB hit on every Range request)
const publicFileCache = new Map(); // fileName → { row, cachedAt }
const PUBLIC_FILE_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const STORAGE_BUCKET = process.env.STORAGE_BUCKET || 'hub-files';

// Short-lived download tokens — lets authenticated users get a plain URL they
// can open in a new tab for native browser streaming (no JS arrayBuffer needed).
// token → { userId, fileName, fileKey, expiresAt }
const downloadTokens = new Map();
setInterval(
  () => {
    const now = Date.now();
    for (const [t, d] of downloadTokens) {
      if (d.expiresAt < now) downloadTokens.delete(t);
    }
  },
  10 * 60 * 1000,
);

// ── Storage client (MinIO) ────────────────────────────────

let minioClient = null;

if (process.env.STORAGE_URL && process.env.STORAGE_ACCESS_KEY) {
  try {
    const storageUrl = new URL(process.env.STORAGE_URL);
    minioClient = new Minio.Client({
      endPoint: storageUrl.hostname,
      port: parseInt(storageUrl.port || '9000', 10),
      useSSL: storageUrl.protocol === 'https:',
      accessKey: process.env.STORAGE_ACCESS_KEY,
      secretKey: process.env.STORAGE_SECRET_KEY || '',
    });
  } catch (err) {
    console.warn('Storage client init failed:', err.message);
  }
}

// Shared across registration and password-change so one path can't be used
// to downgrade an account below the other's policy. Mirrors
// src/app/utils/passwordStrength.ts -- client-side is UX, this is the actual
// boundary, since a scripted registration bypasses the frontend entirely.
const MIN_PASSWORD_LENGTH = 10;

const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890',
  'qwerty123', 'qwertyuiop', 'letmein123', 'iloveyou123', 'admin1234', 'welcome123',
  'sunshine123', 'football123', 'baseball123', 'dragon1234', 'monkey1234', 'trustno1',
  'abc123456', 'password!', 'p@ssword', 'p@ssw0rd', 'changeme123', 'temppassword',
]);

function isTrivialPasswordPattern(password) {
  const lower = password.toLowerCase();
  if (/^(.)\1+$/.test(password)) return true;
  const isSequential = (s, step) =>
    [...s].every((ch, i) => i === 0 || s.charCodeAt(i) === s.charCodeAt(i - 1) + step);
  return isSequential(lower, 1) || isSequential(lower, -1);
}

/** Returns an error string if the password fails the strength policy, or null if it passes. */
function passwordStrengthError(password) {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  }
  if (COMMON_PASSWORDS.has(password.toLowerCase())) {
    return 'That password is too common -- please choose something less guessable';
  }
  if (isTrivialPasswordPattern(password)) {
    return 'Avoid repeated or sequential characters';
  }
  return null;
}

// Blocked at upload time regardless of declared MIME type — classic
// executable/script delivery extensions with no legitimate use on this platform.
const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  '.exe', '.bat', '.sh', '.ps1', '.cmd', '.msi', '.dmg',
  '.scr', '.com', '.vbs', '.js', '.jar', '.jse', '.wsf',
]);

function hasBlockedExtension(filename) {
  return BLOCKED_UPLOAD_EXTENSIONS.has(path.extname(String(filename || '')).toLowerCase());
}

function multerFileFilter(req, file, cb) {
  if (hasBlockedExtension(file.originalname)) {
    return cb(new Error('File type not allowed'));
  }
  cb(null, true);
}

// ── File-serving safety (defense-in-depth against stored XSS via uploads) ──
// Only content types a browser cannot execute as script/markup are ever served
// with an inline (render-in-browser) disposition. Everything else — including
// a spoofed or attacker-declared MIME type — is forced to a plain octet-stream
// download, so an uploaded HTML/SVG/XML file can never run script in the hub's
// own origin, whether the request is authenticated or hits a public route.
const INLINE_SAFE_MIME_PREFIXES = ['image/', 'video/', 'audio/'];
const INLINE_SAFE_MIME_EXACT = new Set(['application/pdf']);
const INLINE_UNSAFE_MIME_EXACT = new Set(['image/svg+xml', 'image/svg']);

function getSafeInlineContentType(rawMimeType) {
  const mt = (rawMimeType || '').toLowerCase().split(';')[0].trim();
  const isSafe =
    !INLINE_UNSAFE_MIME_EXACT.has(mt) &&
    (INLINE_SAFE_MIME_EXACT.has(mt) ||
      INLINE_SAFE_MIME_PREFIXES.some((prefix) => mt.startsWith(prefix)));
  return isSafe
    ? { contentType: rawMimeType || 'application/octet-stream', disposition: 'inline' }
    : { contentType: 'application/octet-stream', disposition: 'attachment' };
}

// Strips path components and anything unsafe inside a quoted
// Content-Disposition filename="..." parameter.
function sanitizeFilename(name) {
  const base = path.basename(String(name || 'file'));
  return base.replace(/[^\w.\- ]/g, '_') || 'file';
}

// Rejects javascript:/data:/etc. URIs — only http(s) is a valid image_url.
function isSafeMediaUrl(url) {
  if (!url) return true; // empty/absent means "no image", not a value to validate
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB
  fileFilter: multerFileFilter,
});

const uploadBg = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // 4 MB cap for background images
  fileFilter: multerFileFilter,
});

// ── HEIC/HEIF conversion (server-side, applies to every upload path) ──────
// iPhones default to saving photos as HEIC/HEIF, which no browser can decode
// — a mobile-app upload (React Native/Expo, no client-side conversion) or a
// direct API call would otherwise land in storage as an image every viewer
// on the web sees as a broken link. Converting here, once, for every upload
// path covers all clients (web and mobile alike) regardless of what — if
// anything — the client itself already did.
//
// This shells out to Alpine's `heif-convert` CLI (apk package
// `libheif-tools`, installed in api/Dockerfile) rather than using the
// `sharp`/libvips npm package. sharp's prebuilt binaries bundle libheif
// *without* an HEVC decoder (patent licensing) — real iPhone photos are
// HEVC-encoded, so sharp fails on every one of them with "Support for this
// compression format has not been built in", even though it correctly
// reports HEIC as a supported format. Alpine's own libheif package links
// against libde265/x265 and decodes real device photos fine. Building sharp
// from source against that system libvips isn't a viable alternative either
// — sharp 0.34.x requires libvips >= 8.17.3, and Alpine's repos currently
// only ship 8.15.3.
const HEIC_EXTENSIONS = new Set(['.heic', '.heif']);
const HEIC_MIME_TYPES = new Set(['image/heic', 'image/heif']);

function isHeicUpload(file) {
  if (!file) return false;
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  return HEIC_EXTENSIONS.has(ext) || HEIC_MIME_TYPES.has(String(file.mimetype || '').toLowerCase());
}

/**
 * Decodes a HEIC/HEIF buffer to JPEG via the `heif-convert` CLI. heif-convert
 * only operates on real files (no stdin/stdout support), so this round-trips
 * through a pair of uniquely-named temp files, cleaned up in `finally`
 * regardless of outcome. Throws on failure — callers decide the fallback.
 */
async function decodeHeicBufferToJpeg(buffer) {
  const base = path.join(os.tmpdir(), crypto.randomUUID());
  const inputPath = `${base}.heic`;
  const outputPath = `${base}.jpg`;
  try {
    await fs.promises.writeFile(inputPath, buffer);
    await new Promise((resolve, reject) => {
      execFile('heif-convert', ['-q', '90', inputPath, outputPath], { timeout: 20_000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr?.toString().trim() || err.message));
        resolve();
      });
    });
    return await fs.promises.readFile(outputPath);
  } finally {
    await fs.promises.unlink(inputPath).catch(() => {});
    await fs.promises.unlink(outputPath).catch(() => {});
  }
}

/**
 * Converts a multer in-memory HEIC/HEIF file to JPEG, returning a new file
 * object with updated buffer/size/mimetype/originalname. Non-HEIC files
 * pass through untouched. On conversion failure, logs the real decoder
 * error and returns the original file rather than failing the upload.
 */
async function convertHeicUpload(file) {
  if (!isHeicUpload(file)) return file;
  try {
    const jpegBuffer = await decodeHeicBufferToJpeg(file.buffer);
    return {
      ...file,
      buffer: jpegBuffer,
      size: jpegBuffer.length,
      mimetype: 'image/jpeg',
      originalname: file.originalname.replace(/\.(heic|heif)$/i, '') + '.jpg',
    };
  } catch (err) {
    console.error(`HEIC Conversion Error Details: failed to convert "${file.originalname}" (${file.mimetype}, ${file.size} bytes) — ${err.message}`);
    return file;
  }
}

/**
 * Resizes an image buffer to a small preview JPEG via ImageMagick's `convert`
 * CLI (Alpine package `imagemagick`) — same shell-out-via-temp-files pattern
 * as decodeHeicBufferToJpeg above, and for the same reason: sharp's prebuilt
 * binary/libvips version story doesn't work out on this base image (see the
 * comment in api/Dockerfile), so image processing here goes through a system
 * CLI tool instead of an npm image library. `[0]` takes just the first frame
 * of any multi-frame input; `480x480>` means "shrink to fit, never enlarge."
 * Throws on failure — callers decide the fallback (serve the original).
 */
async function resizeImageBufferToThumbnail(buffer) {
  const base = path.join(os.tmpdir(), crypto.randomUUID());
  const inputPath = `${base}-in`;
  const outputPath = `${base}-out.jpg`;
  try {
    await fs.promises.writeFile(inputPath, buffer);
    await new Promise((resolve, reject) => {
      execFile(
        'magick',
        [`${inputPath}[0]`, '-auto-orient', '-resize', '480x480>', '-quality', '72', outputPath],
        { timeout: 20_000 },
        (err, stdout, stderr) => {
          if (err) return reject(new Error(stderr?.toString().trim() || err.message));
          resolve();
        },
      );
    });
    return await fs.promises.readFile(outputPath);
  } finally {
    await fs.promises.unlink(inputPath).catch(() => {});
    await fs.promises.unlink(outputPath).catch(() => {});
  }
}

/**
 * Returns the MinIO key of a cached thumbnail for `fileKey`, generating and
 * caching it on first call. Thumbnails are derived deterministically
 * (`${fileKey}-thumb.jpg`) rather than tracked in a new DB column, so this
 * needs no migration and self-heals every already-uploaded file the first
 * time it's viewed after this ships — no separate backfill job. Only ever
 * called for plaintext (non-encrypted) images; a private file's bytes are
 * ciphertext and can't be thumbnailed server-side (see hub_files privacy
 * design — this must not be called for those).
 */
async function getOrCreateThumbnailKey(fileKey) {
  const thumbKey = `${fileKey}-thumb.jpg`;
  try {
    await minioClient.statObject(STORAGE_BUCKET, thumbKey);
    return thumbKey; // already cached
  } catch {
    // not cached yet — fall through and generate it
  }
  const chunks = [];
  const stream = await minioClient.getObject(STORAGE_BUCKET, fileKey);
  for await (const chunk of stream) chunks.push(chunk);
  const thumbBuffer = await resizeImageBufferToThumbnail(Buffer.concat(chunks));
  await minioClient.putObject(STORAGE_BUCKET, thumbKey, thumbBuffer, thumbBuffer.length, {
    'Content-Type': 'image/jpeg',
  });
  return thumbKey;
}

// ── Middleware ────────────────────────────────────────────

app.use(express.json());

// Trust first proxy hop — required when running behind Tailscale/Funnel or any reverse proxy.
// Without this, express-rate-limit throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every request.
app.set('trust proxy', 1);

// ── Security headers (helmet) ─────────────────────────────
app.use(
  helmet({
    contentSecurityPolicy: false, // SPA manages its own CSP
    crossOriginEmbedderPolicy: false, // needed for MinIO media blobs
    crossOriginResourcePolicy: false, // allow cross-origin <img> loads (avatars/banners from hub to citinet.cloud)
  }),
);

// ── CORS ──────────────────────────────────────────────────
// The hub API uses Bearer tokens for auth — no cookies — so wildcard CORS is
// safe for all routes. Any legitimate citinet client must be able to reach this
// hub regardless of what headers Tailscale Funnel or other proxies strip.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, DELETE, PATCH, OPTIONS',
  );
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Rate limiting ─────────────────────────────────────────
// Strict limit on auth endpoints to prevent brute force
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 attempts per window per IP
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many attempts. Please wait 15 minutes and try again.',
  },
  skip: (req) => {
    const ip = req.ip ?? '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  },
});

// General API limit — generous, just prevents hammering
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 300, // 300 req/min per IP — covers normal usage
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path.startsWith('/api/public/'), // public file serving exempt
  message: { error: 'Too many requests. Please slow down.' },
});
app.use('/api/', apiLimiter);

const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'AI rate limit reached. Please wait a moment.' },
});

// ── Database ──────────────────────────────────────────────

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function initDb() {
  const client = await pool.connect();
  try {
    // Trigram matching for search -- lets member/name lookup tolerate typos,
    // partial words, and word-order/spacing differences (e.g. "tom anderson"
    // finding username "tomanderson") without a separate search service.
    await client.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_users (
        id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        username      VARCHAR(50) UNIQUE NOT NULL,
        email         VARCHAR(255),
        password_hash VARCHAR(255) NOT NULL,
        is_admin      BOOLEAN     DEFAULT FALSE,
        status        VARCHAR(20) NOT NULL DEFAULT 'approved',
        created_at    TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Join-approval column (migration for existing installs) — existing users
    // are grandfathered in as 'approved' so this never locks out a running hub.
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'approved'`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_sessions (
        token      VARCHAR(64) PRIMARY KEY,
        user_id    UUID REFERENCES hub_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '30 days'
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_files (
        id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        file_name   VARCHAR(500) NOT NULL,
        file_key    VARCHAR(1000) NOT NULL UNIQUE,
        mime_type   VARCHAR(200),
        size_bytes  BIGINT       DEFAULT 0,
        owner_id    UUID REFERENCES hub_users(id) ON DELETE CASCADE,
        is_public   BOOLEAN      DEFAULT FALSE,
        uploaded_at TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_conversations (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        kind       VARCHAR(10) NOT NULL DEFAULT 'dm',
        name       VARCHAR(255),
        created_by UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_conversation_members (
        conversation_id UUID REFERENCES hub_conversations(id) ON DELETE CASCADE,
        user_id         UUID REFERENCES hub_users(id) ON DELETE CASCADE,
        joined_at       TIMESTAMPTZ DEFAULT NOW(),
        last_read_at    TIMESTAMPTZ,
        PRIMARY KEY (conversation_id, user_id)
      )
    `);
    await client.query(`
      ALTER TABLE hub_conversation_members ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMPTZ
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_messages (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID REFERENCES hub_conversations(id) ON DELETE CASCADE,
        sender_id       UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        body            TEXT NOT NULL DEFAULT '',
        created_at      TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_message_attachments (
        message_id UUID REFERENCES hub_messages(id) ON DELETE CASCADE,
        file_id    UUID REFERENCES hub_files(id) ON DELETE CASCADE,
        PRIMARY KEY (message_id, file_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_message_reactions (
        message_id UUID REFERENCES hub_messages(id) ON DELETE CASCADE,
        user_id    UUID REFERENCES hub_users(id) ON DELETE CASCADE,
        emoji      TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (message_id, user_id, emoji)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_posts (
        id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        category      VARCHAR(20)  NOT NULL DEFAULT 'DISCUSSION',
        title         VARCHAR(500) NOT NULL,
        body          TEXT         NOT NULL DEFAULT '',
        author_id     UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        media_file_id UUID REFERENCES hub_files(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ  DEFAULT NOW(),
        updated_at    TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_post_replies (
        id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id   UUID REFERENCES hub_posts(id) ON DELETE CASCADE,
        author_id UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        body      TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_event_rsvps (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id    UUID        NOT NULL REFERENCES hub_posts(id) ON DELETE CASCADE,
        user_id    UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(post_id, user_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_post_likes (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id    UUID        NOT NULL REFERENCES hub_posts(id) ON DELETE CASCADE,
        user_id    UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(post_id, user_id)
      )
    `);
    // Unique per-viewer post impressions — same shape as hub_post_likes right
    // above (one row per post+user, UNIQUE constraint doubling as the
    // dedup), deliberately not a bare counter: this is what lets
    // POST /api/posts/:id/view answer "has this person already been
    // counted" instead of just incrementing blindly, and — like
    // hub_post_likes already could, if a "liked by" list ever gets built —
    // it can back a future "seen by <names>" list the same way Instagram's
    // view count does, since the per-viewer rows (not just a total) are
    // what a name list needs.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_post_views (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id    UUID        NOT NULL REFERENCES hub_posts(id) ON DELETE CASCADE,
        user_id    UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(post_id, user_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_post_embeddings (
        post_id     UUID PRIMARY KEY REFERENCES hub_posts(id) ON DELETE CASCADE,
        embedding   JSONB NOT NULL,
        embedded_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_ai_conversations (
        id         UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id    UUID         REFERENCES hub_users(id) ON DELETE CASCADE,
        title      VARCHAR(200) NOT NULL DEFAULT 'New conversation',
        created_at TIMESTAMPTZ  DEFAULT NOW(),
        updated_at TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_ai_messages (
        id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID        REFERENCES hub_ai_conversations(id) ON DELETE CASCADE,
        role            VARCHAR(20) NOT NULL,
        content         TEXT        NOT NULL DEFAULT '',
        created_at      TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_atlas_pins (
        id          UUID             PRIMARY KEY DEFAULT gen_random_uuid(),
        author_id   UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        latitude    DOUBLE PRECISION NOT NULL,
        longitude   DOUBLE PRECISION NOT NULL,
        title       VARCHAR(200)     NOT NULL,
        description TEXT,
        category    VARCHAR(20)      NOT NULL DEFAULT 'poi',
        created_at  TIMESTAMPTZ      DEFAULT NOW()
      )
    `);
    await client.query(
      `ALTER TABLE hub_atlas_pins ADD COLUMN IF NOT EXISTS image_file_name TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_atlas_pins ADD COLUMN IF NOT EXISTS event_post_id UUID REFERENCES hub_posts(id) ON DELETE SET NULL`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_atlas_pin_attachments (
        pin_id  UUID REFERENCES hub_atlas_pins(id) ON DELETE CASCADE,
        file_id UUID REFERENCES hub_files(id) ON DELETE CASCADE,
        PRIMARY KEY (pin_id, file_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_atlas_pin_replies (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        pin_id            UUID REFERENCES hub_atlas_pins(id) ON DELETE CASCADE,
        author_id         UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        body              TEXT NOT NULL,
        reply_to_reply_id UUID REFERENCES hub_atlas_pin_replies(id) ON DELETE SET NULL,
        reply_to_user_id  UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at        TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_config (
        key   VARCHAR(100) PRIMARY KEY,
        value TEXT         NOT NULL DEFAULT ''
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_featured (
        id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        type           VARCHAR(10)  NOT NULL DEFAULT 'post',
        ref_id         UUID         REFERENCES hub_posts(id) ON DELETE CASCADE,
        title          VARCHAR(200) NOT NULL,
        caption        TEXT,
        category_label VARCHAR(50),
        image_url      TEXT,
        display_order  INT          NOT NULL DEFAULT 0,
        created_by     UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_vendors (
        id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id   UUID         NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        name            VARCHAR(100) NOT NULL,
        description     TEXT,
        category        TEXT         DEFAULT 'General',
        logo_file_name  TEXT,
        banner_mode     TEXT,
        banner_image_file_name TEXT,
        banner_color    TEXT,
        banner_gradient_from TEXT,
        banner_gradient_to TEXT,
        contact_email   TEXT,
        contact_phone   TEXT,
        website         TEXT,
        hours           TEXT,
        created_at      TIMESTAMPTZ  DEFAULT NOW(),
        updated_at      TIMESTAMPTZ  DEFAULT NOW(),
        UNIQUE(owner_user_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_listings (
        id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
        vendor_id       UUID          NOT NULL REFERENCES hub_vendors(id) ON DELETE CASCADE,
        title           VARCHAR(200)  NOT NULL,
        description     TEXT,
        price           DECIMAL(10,2),
        price_type      TEXT          DEFAULT 'fixed',
        category        TEXT          DEFAULT 'Other',
        image_file_name TEXT,
        condition       TEXT,
        is_active       BOOLEAN       DEFAULT TRUE,
        created_at      TIMESTAMPTZ   DEFAULT NOW(),
        updated_at      TIMESTAMPTZ   DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_user_preferences (
        user_id  UUID         REFERENCES hub_users(id) ON DELETE CASCADE,
        key      VARCHAR(100) NOT NULL,
        value    TEXT,
        PRIMARY KEY (user_id, key)
      )
    `);
    // Migrations — add columns that may not exist on older schemas
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS avatar_url             TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS display_name           TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS location               TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS location_visible       BOOLEAN NOT NULL DEFAULT true`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS bio                    TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS tags                   TEXT[]`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS updated_at             TIMESTAMPTZ DEFAULT NOW()`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS profile_headline       TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS banner_mode            TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS banner_color           TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS banner_gradient_from   TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS banner_gradient_to     TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS banner_image_file_name TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS website                TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS last_seen_at          TIMESTAMPTZ`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_users_last_seen ON hub_users(last_seen_at)`,
    );
    // Trigram indexes for fuzzy/partial name search (see GET /api/search)
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_users_username_trgm ON hub_users USING GIN (username gin_trgm_ops)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_users_display_name_trgm ON hub_users USING GIN (display_name gin_trgm_ops)`,
    );
    // Governance — role system
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member'`,
    );
    await client.query(
      `UPDATE hub_users SET role = 'admin' WHERE is_admin = TRUE AND role = 'member'`,
    );
    // Governance — moderation log
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_mod_log (
        id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        actor_id    UUID        REFERENCES hub_users(id) ON DELETE SET NULL,
        action_type VARCHAR(50) NOT NULL,
        target_type VARCHAR(20),
        target_id   TEXT,
        target_name TEXT,
        reason      TEXT,
        meta        JSONB,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_mod_log_created ON hub_mod_log(created_at DESC)`,
    );
    // Governance — feature requests (must come before hub_polls which references it)
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_requests (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        author_id       UUID REFERENCES hub_users(id) ON DELETE SET NULL,
        problem         TEXT NOT NULL,
        who_it_helps    TEXT,
        expected_outcome TEXT,
        data_involved   TEXT NOT NULL DEFAULT 'none',
        scope           TEXT NOT NULL DEFAULT 'hub_only',
        priority        TEXT NOT NULL DEFAULT 'nice_to_have',
        status          TEXT NOT NULL DEFAULT 'submitted',
        admin_note      TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    // Governance — polls
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_polls (
        id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        question   TEXT        NOT NULL,
        options    JSONB       NOT NULL DEFAULT '[]',
        created_by UUID        REFERENCES hub_users(id) ON DELETE SET NULL,
        closes_at  TIMESTAMPTZ,
        closed     BOOLEAN     NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Only created on a genuinely fresh DB — once the migration below renames this to
    // hub_post_poll_votes, this guard stops it from being silently recreated (empty,
    // and colliding with the rename target) on every subsequent boot.
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.tables
          WHERE table_name IN ('hub_poll_votes', 'hub_post_poll_votes')
        ) THEN
          CREATE TABLE hub_poll_votes (
            id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
            poll_id      UUID        NOT NULL REFERENCES hub_polls(id) ON DELETE CASCADE,
            voter_id     UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
            option_index INT         NOT NULL,
            created_at   TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(poll_id, voter_id)
          );
        END IF;
      END $$
    `);
    // Governance linkage migrations
    await client.query(
      `ALTER TABLE hub_polls    ADD COLUMN IF NOT EXISTS request_id  UUID REFERENCES hub_requests(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE hub_polls    ADD COLUMN IF NOT EXISTS quorum_pct  INT  NOT NULL DEFAULT 0`,
    );
    await client.query(
      `ALTER TABLE hub_polls    ADD COLUMN IF NOT EXISTS pass_pct    INT  NOT NULL DEFAULT 50`,
    );
    await client.query(
      `ALTER TABLE hub_requests ADD COLUMN IF NOT EXISTS poll_id     UUID REFERENCES hub_polls(id)    ON DELETE SET NULL`,
    );

    // ── Polls → Posts migration ──────────────────────────────────────────
    // Polls become hub_posts rows (category='POLL') plus a 1:1 extension table,
    // the same pattern hub_post_embeddings already uses for post-only data.
    // Everything below is written to be safe to re-run on every boot.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_post_polls (
        post_id     UUID PRIMARY KEY REFERENCES hub_posts(id) ON DELETE CASCADE,
        options     JSONB NOT NULL DEFAULT '[]',
        closes_at   TIMESTAMPTZ,
        closed      BOOLEAN NOT NULL DEFAULT FALSE,
        request_id  UUID REFERENCES hub_requests(id) ON DELETE SET NULL,
        quorum_pct  INT NOT NULL DEFAULT 0,
        pass_pct    INT NOT NULL DEFAULT 50
      )
    `);
    // Membership-vote linkage: set when a poll was auto-created because the hub's
    // join_approval_mode is 'member_vote' -- see checkPollThreshold(), which approves
    // or rejects this user once the poll's quorum/pass thresholds are met.
    await client.query(
      `ALTER TABLE hub_post_polls ADD COLUMN IF NOT EXISTS pending_user_id UUID REFERENCES hub_users(id) ON DELETE CASCADE`,
    );
    // The copy below writes hub_posts.visibility, but that column is otherwise only added
    // much later in this routine. On a brand-new database (a newly created hub) the INSERT
    // therefore ran before the column existed and the whole init failed — leaving every
    // table after this point uncreated. Existing hubs never noticed because the column had
    // been added on an earlier boot. Adding it here too is idempotent.
    await client.query(
      `ALTER TABLE hub_posts ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'inherit'`,
    );
    // ID-preserving data copy — reuses hub_polls.id as the new hub_posts.id so every
    // inbound reference (hub_requests.poll_id, vote rows, old share links) keeps
    // resolving to the same UUID. ON CONFLICT DO NOTHING makes this safe to re-run.
    await client.query(`
      INSERT INTO hub_posts (id, category, title, body, author_id, created_at, updated_at, visibility)
      SELECT id, 'POLL', LEFT(question, 500),
             CASE WHEN LENGTH(question) > 500 THEN question ELSE '' END,
             created_by, created_at, created_at, 'hub'
      FROM hub_polls
      ON CONFLICT (id) DO NOTHING
    `);
    await client.query(`
      INSERT INTO hub_post_polls (post_id, options, closes_at, closed, request_id, quorum_pct, pass_pct)
      SELECT id, options, closes_at, closed, request_id, quorum_pct, pass_pct
      FROM hub_polls
      ON CONFLICT (post_id) DO NOTHING
    `);
    // Votes table: rename + repoint at hub_posts, matching this codebase's hub_post_*
    // naming for everything keyed off a post. IF EXISTS makes the rename a no-op once done.
    await client.query(`ALTER TABLE IF EXISTS hub_poll_votes RENAME TO hub_post_poll_votes`);
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='hub_post_poll_votes' AND column_name='poll_id') THEN
          ALTER TABLE hub_post_poll_votes RENAME COLUMN poll_id TO post_id;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name='hub_poll_votes_poll_id_fkey') THEN
          ALTER TABLE hub_post_poll_votes DROP CONSTRAINT hub_poll_votes_poll_id_fkey;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name='hub_poll_votes_poll_id_voter_id_key') THEN
          ALTER TABLE hub_post_poll_votes DROP CONSTRAINT hub_poll_votes_poll_id_voter_id_key;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name='hub_post_poll_votes_post_id_fkey') THEN
          ALTER TABLE hub_post_poll_votes ADD CONSTRAINT hub_post_poll_votes_post_id_fkey FOREIGN KEY (post_id) REFERENCES hub_posts(id) ON DELETE CASCADE;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_name='hub_post_poll_votes_post_id_voter_id_key') THEN
          ALTER TABLE hub_post_poll_votes ADD CONSTRAINT hub_post_poll_votes_post_id_voter_id_key UNIQUE (post_id, voter_id);
        END IF;
      END $$
    `);
    // hub_requests.poll_id: same column/values, FK target retargeted from hub_polls to hub_posts.
    // Must run after the data copy above so existing non-null values validate against the new target.
    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.constraint_column_usage
          WHERE constraint_name = 'hub_requests_poll_id_fkey' AND table_name = 'hub_polls'
        ) THEN
          ALTER TABLE hub_requests DROP CONSTRAINT hub_requests_poll_id_fkey;
          ALTER TABLE hub_requests ADD CONSTRAINT hub_requests_poll_id_fkey FOREIGN KEY (poll_id) REFERENCES hub_posts(id) ON DELETE SET NULL;
        END IF;
      END $$
    `);
    // One-time cleanup: createMembershipVotePoll() used to run its two inserts
    // (the post, then its hub_post_polls row) outside a transaction -- a
    // failure between them left an orphaned system-authored (author_id NULL)
    // POLL post with no poll data ever attachable, permanently rendering
    // "This poll's data is unavailable." in the feed. Now fixed at the source
    // (see createMembershipVotePoll's own transaction); this just sweeps up
    // any orphans that already exist. Safe to re-run: matches nothing once
    // cleaned up. Scoped to author_id IS NULL so it can only ever touch this
    // bug's own system-authored posts, never a real user's poll.
    await client.query(`
      DELETE FROM hub_posts p
      WHERE p.category = 'POLL' AND p.author_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM hub_post_polls pp WHERE pp.post_id = p.id)
    `);
    // Post title becomes optional — POLL still requires it (the question) via JS validation;
    // other categories no longer need a synthetic "first line of body" title.
    await client.query(`ALTER TABLE hub_posts ALTER COLUMN title DROP NOT NULL`);
    await client.query(
      `ALTER TABLE hub_requests ADD COLUMN IF NOT EXISTS type           TEXT NOT NULL DEFAULT 'feature'`,
    );
    await client.query(
      `ALTER TABLE hub_requests ADD COLUMN IF NOT EXISTS screen_context TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS logo_file_name TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS banner_mode TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS banner_image_file_name TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS banner_color TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS banner_gradient_from TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS banner_gradient_to TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS web_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(
      `ALTER TABLE hub_vendors ADD COLUMN IF NOT EXISTS slug TEXT`,
    );
    // Backfill slugs for existing vendors (idempotent)
    {
      const { rows: noSlug } = await client.query(
        `SELECT id, name FROM hub_vendors WHERE slug IS NULL`,
      );
      for (const v of noSlug) {
        const base =
          (v.name || 'vendor')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 50) || 'vendor';
        let slug = base,
          n = 1;
        for (;;) {
          const { rows } = await client.query(
            `SELECT 1 FROM hub_vendors WHERE slug = $1 AND id != $2`,
            [slug, v.id],
          );
          if (!rows.length) break;
          slug = `${base}-${n++}`;
        }
        await client.query(`UPDATE hub_vendors SET slug = $1 WHERE id = $2`, [
          slug,
          v.id,
        ]);
      }
    }
    await client.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS hub_vendors_slug_idx ON hub_vendors(slug)`,
    );
    await client.query(
      `ALTER TABLE hub_post_replies ADD COLUMN IF NOT EXISTS reply_to_reply_id UUID REFERENCES hub_post_replies(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE hub_post_replies ADD COLUMN IF NOT EXISTS reply_to_user_id  UUID REFERENCES hub_users(id)       ON DELETE SET NULL`,
    );
    // Notifications table
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_notifications (
        id         SERIAL       PRIMARY KEY,
        user_id    UUID         NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        type       VARCHAR(50)  NOT NULL,
        actor_id   UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        ref_id     TEXT,
        read       BOOLEAN      DEFAULT false,
        created_at TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_notifications_user_unread
      ON hub_notifications(user_id, read) WHERE read = false
    `);
    // Email delivery marker (see sendNotificationDigests). When the column is first
    // added, everything that already exists is stamped as handled so deploying this
    // doesn't email people their whole backlog of old unread notifications.
    const { rowCount: hadEmailedAt } = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'hub_notifications' AND column_name = 'emailed_at'`,
    );
    if (!hadEmailedAt) {
      await client.query(`ALTER TABLE hub_notifications ADD COLUMN emailed_at TIMESTAMPTZ`);
      await client.query(`UPDATE hub_notifications SET emailed_at = NOW()`);
    }
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_notifications_unemailed
      ON hub_notifications(created_at) WHERE emailed_at IS NULL AND read = false
    `);
    // Spaces
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_spaces (
        id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        slug             VARCHAR(100) NOT NULL UNIQUE,
        name             VARCHAR(200) NOT NULL,
        description      TEXT,
        visibility       VARCHAR(20)  NOT NULL DEFAULT 'public',
        banner_file_name TEXT,
        created_by       UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at       TIMESTAMPTZ  DEFAULT NOW(),
        updated_at       TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_space_members (
        space_id  UUID        REFERENCES hub_spaces(id)  ON DELETE CASCADE,
        user_id   UUID        REFERENCES hub_users(id)   ON DELETE CASCADE,
        role      VARCHAR(20) NOT NULL DEFAULT 'member',
        status    VARCHAR(20) NOT NULL DEFAULT 'active',
        joined_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (space_id, user_id)
      )
    `);
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS space_id           UUID    REFERENCES hub_spaces(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS shared_to_feed     BOOLEAN DEFAULT FALSE`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS event_date         TIMESTAMPTZ`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS event_location     VARCHAR(300)`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS event_lat          DOUBLE PRECISION`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS event_lng          DOUBLE PRECISION`,
    );
    // Superseded by hub_post_views below (one row per post+viewer, same
    // shape as hub_post_likes/hub_event_rsvps) — a bare counter can't answer
    // "has this specific person already viewed it," which per-user
    // deduplication and any future "seen by" list both need. Left as a
    // no-op migration (column already exists on any DB that ran the earlier
    // version of this file) rather than an ALTER...DROP — an unused column
    // costs nothing, and nothing reads hub_posts.view_count anymore.
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS view_count         INTEGER NOT NULL DEFAULT 0`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_posts_space_id ON hub_posts(space_id)`,
    );
    await client.query(
      `ALTER TABLE hub_files  ADD COLUMN IF NOT EXISTS space_id           UUID    REFERENCES hub_spaces(id) ON DELETE SET NULL`,
    );
    // Folders are a lightweight organizational layer over hub_files, not a
    // separate storage location — a file's folder_id is nullable (root
    // dashboard) and a folder's parent_folder_id is nullable (root of the
    // folder tree), so one level of drill-down works today with deeper
    // nesting free for later. space_id mirrors hub_files' own scoping column
    // (null = the hub-wide root Files dashboard) so a future per-space file
    // library can reuse the same table without a schema change. Unlike
    // hub_files (which is shared-by-default with a private opt-out), a
    // folder is a personal organizational tool first — is_public defaults
    // false so a folder you create is invisible to every other member until
    // you deliberately share it hub-wide; there's no third "web" tier here
    // since "anyone with a link" doesn't map to organizing files the way it
    // does to sharing one. Only the creator can rename/delete/share their
    // own folder — a file inside a shared folder still enforces its own
    // is_public/web_public flag independently, so sharing a folder never
    // exposes a private file placed in it.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_folders (
        id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        name             VARCHAR(200) NOT NULL,
        color            VARCHAR(20)  NOT NULL DEFAULT 'amber',
        parent_folder_id UUID         REFERENCES hub_folders(id) ON DELETE CASCADE,
        space_id         UUID         REFERENCES hub_spaces(id)  ON DELETE CASCADE,
        owner_id         UUID         REFERENCES hub_users(id)   ON DELETE SET NULL,
        is_public        BOOLEAN      NOT NULL DEFAULT FALSE,
        created_at       TIMESTAMPTZ  DEFAULT NOW(),
        updated_at       TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `ALTER TABLE hub_folders ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_folders_parent ON hub_folders(parent_folder_id)`,
    );
    await client.query(
      `ALTER TABLE hub_files ADD COLUMN IF NOT EXISTS folder_id UUID REFERENCES hub_folders(id) ON DELETE SET NULL`,
    );
    // Unlike space_id, no FK: an initiative may be an externally-proxied one
    // with a non-UUID id, same reasoning as every other initiative_id column
    // in this file. Files tagged here are deliberately NOT excluded from the
    // general file list (unlike space_id ones) — resources uploaded to a
    // project are shared hub-wide by nature, not scoped away.
    await client.query(
      `ALTER TABLE hub_files ADD COLUMN IF NOT EXISTS initiative_id TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS banner_mode        TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS banner_color       TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS banner_gradient_from TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS banner_gradient_to   TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS banner_image_file_name TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS web_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    // Optional interest-group tag (civic/hobby/outdoors/parents/sports) — spaces
    // stay free-form/user-created either way, this just powers the Discover
    // filter chips; existing spaces are simply uncategorized until an admin
    // tags them via space settings.
    await client.query(
      `ALTER TABLE hub_spaces ADD COLUMN IF NOT EXISTS category TEXT`,
    );
    // Session expiry column (migration for existing installs)
    await client.query(
      `ALTER TABLE hub_sessions ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '30 days'`,
    );
    // Initiatives are proxied to an external app — no local table for the initiative
    // itself. These tables extend it locally (keyed by the external id as TEXT, no
    // FK — format unverified) for everything the proxy has no support for at all:
    // resources, open roles, banner, task assignee/due-date, persisted updates +
    // threaded comments, and a system activity log. Same pattern as hub_post_polls.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_meta (
        initiative_id           TEXT         PRIMARY KEY,
        space_id                UUID         REFERENCES hub_spaces(id) ON DELETE SET NULL,
        banner_mode             TEXT,
        banner_color            TEXT,
        banner_gradient_from    TEXT,
        banner_gradient_to      TEXT,
        banner_image_file_name  TEXT,
        created_by              UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at              TIMESTAMPTZ  DEFAULT NOW(),
        updated_at              TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_meta_space ON hub_initiative_meta(space_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_task_meta (
        task_id          TEXT         PRIMARY KEY,
        initiative_id    TEXT         NOT NULL,
        assignee_user_id UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        assignee_name    TEXT,
        due_date         DATE,
        updated_at       TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_task_meta_initiative ON hub_initiative_task_meta(initiative_id)`,
    );
    // Manual overlay flag — "blocked" can't be inferred from checklist completion
    // the way not-started/in-progress/done can, so it stays a deliberate toggle.
    await client.query(
      `ALTER TABLE hub_initiative_task_meta ADD COLUMN IF NOT EXISTS blocked BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    // Per-task checklist — drives the task's status automatically (not-started/
    // in-progress/done) the same way task completion drives initiative status.
    // Tasks with no checklist keep today's simple manual status cycle instead.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_task_checklist (
        id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id        TEXT         NOT NULL,
        initiative_id  TEXT         NOT NULL,
        text           TEXT         NOT NULL,
        done           BOOLEAN      NOT NULL DEFAULT FALSE,
        created_by     UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at     TIMESTAMPTZ  DEFAULT NOW(),
        updated_at     TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_task_checklist_task ON hub_initiative_task_checklist(task_id)`,
    );
    // Per-task progress notes + threaded replies — a task-scoped discussion,
    // distinct from the initiative-level Updates feed.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_task_notes (
        id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        task_id        TEXT         NOT NULL,
        initiative_id  TEXT         NOT NULL,
        author_id      UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        author_name    TEXT,
        content        TEXT         NOT NULL,
        created_at     TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_task_notes_task ON hub_initiative_task_notes(task_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_task_note_replies (
        id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        note_id     UUID         NOT NULL REFERENCES hub_initiative_task_notes(id) ON DELETE CASCADE,
        author_id   UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        author_name TEXT,
        content     TEXT         NOT NULL,
        created_at  TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_task_note_replies_note ON hub_initiative_task_note_replies(note_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_resources (
        id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        initiative_id       TEXT         NOT NULL,
        item                TEXT         NOT NULL,
        qty                 TEXT,
        provided            BOOLEAN      NOT NULL DEFAULT FALSE,
        provided_by_user_id UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        provided_by_name    TEXT,
        created_by          UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at          TIMESTAMPTZ  DEFAULT NOW(),
        updated_at          TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_resources_initiative ON hub_initiative_resources(initiative_id)`,
    );
    // Resources widened beyond material pledges to also cover shared files
    // (stored in hub_files, same as everything else in the hub's file system)
    // and plain links (Drive, a website, etc.) — 'provided/provided_by' only
    // means anything for kind='material'; file/link rows are simply present
    // the moment they're added, no pledge-then-fulfill step.
    await client.query(
      `ALTER TABLE hub_initiative_resources ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'material'`,
    );
    await client.query(
      `ALTER TABLE hub_initiative_resources ADD COLUMN IF NOT EXISTS file_id UUID REFERENCES hub_files(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE hub_initiative_resources ADD COLUMN IF NOT EXISTS url TEXT`,
    );
    // Distinguishes "this file exists only because of this resource" (uploaded
    // directly here — deleting the resource should delete the file) from "this
    // resource merely references a file the owner already had" (attached from
    // existing hub files — deleting the resource must NOT touch their file).
    await client.query(
      `ALTER TABLE hub_initiative_resources ADD COLUMN IF NOT EXISTS owns_file BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_roles (
        id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        initiative_id     TEXT         NOT NULL,
        role              TEXT         NOT NULL,
        skill             TEXT,
        filled            BOOLEAN      NOT NULL DEFAULT FALSE,
        filled_by_user_id UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        filled_by_name    TEXT,
        created_by        UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at        TIMESTAMPTZ  DEFAULT NOW(),
        updated_at        TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_roles_initiative ON hub_initiative_roles(initiative_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_updates (
        id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        initiative_id TEXT         NOT NULL,
        author_id     UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        author_name   TEXT,
        content       TEXT         NOT NULL,
        created_at    TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_updates_initiative ON hub_initiative_updates(initiative_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_update_comments (
        id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        update_id   UUID         NOT NULL REFERENCES hub_initiative_updates(id) ON DELETE CASCADE,
        author_id   UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        author_name TEXT,
        content     TEXT         NOT NULL,
        created_at  TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_update_comments_update ON hub_initiative_update_comments(update_id)`,
    );
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_activity (
        id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        initiative_id TEXT         NOT NULL,
        kind          TEXT         NOT NULL CHECK (kind IN ('task','resource','team','update','member')),
        text          TEXT         NOT NULL,
        actor_id      UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        actor_name    TEXT,
        created_at    TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_activity_initiative ON hub_initiative_activity(initiative_id, created_at DESC)`,
    );
    // Gives "Leave" real, reload-surviving semantics despite the external service
    // having no leave endpoint — suppress membership in the merge layer rather than
    // pretending to mutate data the proxy doesn't expose a mutation for.
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_leaves (
        initiative_id TEXT        NOT NULL,
        user_id       UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        left_at       TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (initiative_id, user_id)
      )
    `);
    // Fallback for when no external Initiatives provider is configured at all
    // (getProvider('initiatives') === null) — rather than hard-503ing every core
    // route, initiatives work fully locally in that mode. If a provider is later
    // configured, the external-proxy code path takes over unchanged; these rows
    // simply stop being read (not migrated — a deliberate, documented limitation).
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiatives_local (
        id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
        title       TEXT         NOT NULL,
        category    TEXT,
        status      TEXT         NOT NULL DEFAULT 'planning', -- vestigial: actual status is derived from task completion, see deriveInitiativeStatus()
        goal        TEXT,
        description TEXT,
        color       TEXT         NOT NULL DEFAULT 'purple',
        created_by  UUID         REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at  TIMESTAMPTZ  DEFAULT NOW(),
        updated_at  TIMESTAMPTZ  DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_local_members (
        initiative_id UUID        REFERENCES hub_initiatives_local(id) ON DELETE CASCADE,
        user_id       UUID        REFERENCES hub_users(id) ON DELETE CASCADE,
        role          TEXT        NOT NULL DEFAULT 'Member',
        joined_at     TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (initiative_id, user_id)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_initiative_local_tasks (
        id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        initiative_id UUID        REFERENCES hub_initiatives_local(id) ON DELETE CASCADE,
        title         TEXT        NOT NULL,
        status        TEXT        NOT NULL DEFAULT 'todo',
        created_by    UUID        REFERENCES hub_users(id) ON DELETE SET NULL,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(
      `ALTER TABLE hub_initiative_local_tasks ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES hub_users(id) ON DELETE SET NULL`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_initiative_local_tasks_initiative ON hub_initiative_local_tasks(initiative_id)`,
    );
    // Notes
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_notes (
        id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id    UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        title       TEXT        NOT NULL DEFAULT '',
        body_rich   JSONB,
        body_plain  TEXT        NOT NULL DEFAULT '',
        is_pinned   BOOLEAN     NOT NULL DEFAULT FALSE,
        is_archived BOOLEAN     NOT NULL DEFAULT FALSE,
        color       TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_notes_owner ON hub_notes(owner_id, is_archived)`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    // Note web-public sharing — anyone with link, no auth required
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS is_web_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS is_blog_published BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS web_body_plain TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS web_body_rich JSONB`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS forked_from_note_id TEXT`,
    );
    await client.query(
      `ALTER TABLE hub_notes ADD COLUMN IF NOT EXISTS forked_from_username TEXT`,
    );
    // File visibility — web_public allows anyone-with-link access (no auth required)
    await client.query(
      `ALTER TABLE hub_files ADD COLUMN IF NOT EXISTS web_public BOOLEAN NOT NULL DEFAULT FALSE`,
    );
    // is_public alone only controls whether a file's bytes are fetchable by
    // other hub members (needed so e.g. a post's photo still renders inline
    // in the feed via the unauthenticated file route) — it does NOT mean the
    // file should show up in the browsable hub-wide Files library. That's a
    // separate, explicit opt-in (shared_to_library), set only at the actual
    // "share to hub" gestures (the Files-screen visibility toggle, adding a
    // file as a project resource). Attaching a photo to a post/reply is not
    // one of those gestures, so it must never flip this on.
    // Nullable (no default) so the one-time backfill below can tell "never
    // classified" apart from an explicit false, and only ever runs once.
    await client.query(
      `ALTER TABLE hub_files ADD COLUMN IF NOT EXISTS shared_to_library BOOLEAN`,
    );
    await client.query(`
      UPDATE hub_files SET shared_to_library = (
        is_public = true
        AND file_name NOT LIKE 'bg-%'
        AND space_id IS NULL
        AND id NOT IN (SELECT media_file_id FROM hub_posts WHERE media_file_id IS NOT NULL)
      )
      WHERE shared_to_library IS NULL
    `);
    // GET /api/files' WHERE clause (owner_id = $1 OR (is_public AND
    // shared_to_library)) had no supporting index at all until now — every
    // call (including the Storage screen's listFiles(), which has no other
    // filtering of its own) was a full sequential scan of hub_files, which
    // only gets worse as the table grows (every post/reply image attachment
    // is a row here too, not just explicit Files uploads).
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_files_owner_id ON hub_files(owner_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_files_public_library ON hub_files(is_public, shared_to_library) WHERE is_public = true AND shared_to_library = true`,
    );
    // GET /api/posts computes reply_count via a correlated subquery against
    // hub_post_replies per row (once per post in the page) — post_id had no
    // supporting index at all (only the table's own PRIMARY KEY on id), so
    // every one of those subqueries was a full sequential scan that gets
    // slower as replies accumulate hub-wide, not just for the post in hand.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_post_replies_post_id ON hub_post_replies(post_id)`,
    );
    // E2E Encryption — key registry
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_user_keys (
        user_id     UUID PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
        public_key  TEXT NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_key_backups (
        user_id           UUID PRIMARY KEY REFERENCES hub_users(id) ON DELETE CASCADE,
        encrypted_payload TEXT NOT NULL,
        salt              TEXT NOT NULL,
        iv                TEXT NOT NULL,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Trust & safety — member-submitted reports on content/members, reviewed
    // by mods/admins via GET/PATCH /api/reports
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_reports (
        id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
        reporter_id  UUID        REFERENCES hub_users(id) ON DELETE SET NULL,
        target_type  VARCHAR(20) NOT NULL,
        target_id    TEXT        NOT NULL,
        reason       VARCHAR(30) NOT NULL,
        details      TEXT,
        status       VARCHAR(20) NOT NULL DEFAULT 'open',
        reviewed_by  UUID        REFERENCES hub_users(id) ON DELETE SET NULL,
        reviewed_at  TIMESTAMPTZ,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_hub_reports_status ON hub_reports(status, created_at DESC)`,
    );
    // Trust & safety — one-directional block rows; a block is enforced as
    // mutual (neither side sees or can message the other) by checking both
    // directions at read time — see blockedPairClause().
    await client.query(`
      CREATE TABLE IF NOT EXISTS hub_blocks (
        blocker_id UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        blocked_id UUID        NOT NULL REFERENCES hub_users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (blocker_id, blocked_id)
      )
    `);
    // Profile + post visibility
    await client.query(
      `ALTER TABLE hub_users ADD COLUMN IF NOT EXISTS profile_visibility TEXT NOT NULL DEFAULT 'hub'`,
    );
    await client.query(
      `ALTER TABLE hub_posts  ADD COLUMN IF NOT EXISTS visibility        TEXT NOT NULL DEFAULT 'inherit'`,
    );
    // Stable hub identity — generated once, never changes even if hub is renamed
    await client.query(`
      INSERT INTO hub_config (key, value)
      SELECT 'hub_node_id', gen_random_uuid()::text
      WHERE NOT EXISTS (SELECT 1 FROM hub_config WHERE key = 'hub_node_id')
    `);

    // ── Full-text search indexes ──────────────────────────────
    // Expression-based GIN indexes (no maintained column, no triggers — always
    // fresh). Weight tiers follow ts_rank_cd's native A/B/C/D via a custom
    // weight vector passed at query time ('{0.25,0.5,0.75,1.0}' = D,C,B,A),
    // giving Title/Name:Tag:Description:Body = 100:75:50:25.
    //
    // array_to_string() is STABLE (not IMMUTABLE) in Postgres's own catalog —
    // confirmed via pg_proc.provolatile — so it can't be used directly in an
    // index expression. This thin wrapper re-declares it IMMUTABLE, which is
    // safe here since joining a text[] with a fixed separator has no actual
    // session/locale dependency for our use (tags are plain ASCII-ish words).
    await client.query(`
      CREATE OR REPLACE FUNCTION immutable_array_to_string(text[], text) RETURNS text AS $body$
        SELECT array_to_string($1, $2);
      $body$ LANGUAGE sql IMMUTABLE
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_posts_fts ON hub_posts USING GIN ((
        setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(body,  '')), 'D')
      ))
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_users_fts ON hub_users USING GIN ((
        setweight(to_tsvector('english', coalesce(username,'') || ' ' || coalesce(display_name,'')), 'A') ||
        setweight(to_tsvector('english', immutable_array_to_string(coalesce(tags, ARRAY[]::text[]), ' ')), 'B') ||
        setweight(to_tsvector('english', coalesce(profile_headline,'') || ' ' || coalesce(bio,'')), 'C') ||
        setweight(to_tsvector('english', coalesce(location,'')), 'D')
      ))
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_spaces_fts ON hub_spaces USING GIN ((
        setweight(to_tsvector('english', coalesce(name, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(description, '')), 'C')
      ))
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_hub_requests_fts ON hub_requests USING GIN ((
        setweight(to_tsvector('english', coalesce(problem, '')), 'A') ||
        setweight(to_tsvector('english', coalesce(who_it_helps, '') || ' ' || coalesce(expected_outcome, '')), 'C')
      ))
    `);
  } finally {
    client.release();
  }
}

async function ensureBucket() {
  if (!minioClient) return;
  try {
    const exists = await minioClient.bucketExists(STORAGE_BUCKET);
    if (!exists) {
      await minioClient.makeBucket(STORAGE_BUCKET, 'us-east-1');
      console.log(`Created storage bucket: ${STORAGE_BUCKET}`);
    }
  } catch (err) {
    console.warn(
      'Bucket setup failed (will retry on first upload):',
      err.message,
    );
  }
}

// ── Auth helpers ──────────────────────────────────────────

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : header;
  if (!token) return res.status(401).json({ error: 'Authorization required' });

  try {
    const result = await pool.query(
      `SELECT u.id, u.username, u.is_admin, u.role, u.status
       FROM hub_sessions s
       JOIN hub_users u ON s.user_id = u.id
       WHERE s.token = $1 AND s.expires_at > NOW()`,
      [token],
    );
    if (!result.rows[0])
      return res.status(401).json({ error: 'Invalid or expired token' });
    if (result.rows[0].status !== 'approved') {
      return res.status(403).json({
        error:
          result.rows[0].status === 'rejected'
            ? 'Your access request was declined by the hub admin.'
            : 'Your account is awaiting admin approval.',
        accountStatus: result.rows[0].status,
      });
    }
    req.user = result.rows[0];
    // Fire-and-forget: presence heartbeat + slide the session window so active
    // members never see a login prompt — session only expires after 30 days idle.
    pool
      .query('UPDATE hub_users SET last_seen_at = NOW() WHERE id = $1', [
        req.user.id,
      ])
      .catch(() => {});
    pool
      .query(
        `UPDATE hub_sessions SET expires_at = NOW() + INTERVAL '30 days' WHERE token = $1`,
        [token],
      )
      .catch(() => {});
    next();
  } catch {
    res.status(500).json({ error: 'Auth check failed' });
  }
}

// ── Governance helpers ────────────────────────────────────

/** True for admins AND moderators — used for content moderation gates */
function isMod(user) {
  return (
    user.role === 'admin' || user.role === 'moderator' || user.is_admin === true
  );
}

// ── Trust & safety helpers ─────────────────────────────────
const REPORT_TARGET_TYPES = ['post', 'reply', 'message', 'listing', 'member'];
const REPORT_REASONS = ['spam', 'harassment', 'inappropriate', 'scam', 'other'];

/**
 * SQL fragment: true when a block exists between $viewerParam and
 * authorColumn, in EITHER direction — a block always hides/mutes both ways,
 * not just for the person who clicked "block". Interpolates a query param
 * index, not user input, so this is safe to inline directly.
 */
function blockedPairClause(authorColumn, viewerParam) {
  return `NOT EXISTS (
    SELECT 1 FROM hub_blocks b
    WHERE (b.blocker_id = $${viewerParam} AND b.blocked_id = ${authorColumn})
       OR (b.blocker_id = ${authorColumn} AND b.blocked_id = $${viewerParam})
  )`;
}

/**
 * WHERE-clause for "may this viewer read this post": private posts only for
 * their author, space posts only for active members unless shared to the feed,
 * and nothing across a block. Same rules as /api/search. Anything that reads
 * posts on a member's behalf without naming one feed or space needs this.
 */
function postVisibleClause(alias, viewerParam) {
  return `(${alias}.visibility != 'private' OR ${alias}.author_id = $${viewerParam})
    AND (${alias}.space_id IS NULL OR ${alias}.shared_to_feed = TRUE
         OR EXISTS (SELECT 1 FROM hub_space_members sm
                     WHERE sm.space_id = ${alias}.space_id AND sm.user_id = $${viewerParam} AND sm.status = 'active'))
    AND ${blockedPairClause(`${alias}.author_id`, viewerParam)}`;
}

/** True if a block exists between the two users, in either direction. */
async function isBlockedPair(userIdA, userIdB) {
  const { rows } = await pool.query(
    `SELECT 1 FROM hub_blocks
     WHERE (blocker_id = $1 AND blocked_id = $2)
        OR (blocker_id = $2 AND blocked_id = $1)
     LIMIT 1`,
    [userIdA, userIdB],
  );
  return rows.length > 0;
}

// ── Unified search scoring ─────────────────────────────────
// Blends text relevance (from ts_rank_cd) with engagement/recency/authority
// signals into one 0-1 score. Any weight budget a row type has no signal for
// (e.g. members have no v1 engagement metric) folds back into text relevance
// rather than penalizing that type structurally.
const SEARCH_WEIGHTS = { text: 0.60, engagement: 0.20, recency: 0.15, authority: 0.05 };

function saturatingScore(x, k) { return x / (x + k); } // 0→0, k→0.5, →1 asymptotically

function recencyScore(dateStr, halfLifeDays) {
  const ageDays = Math.max(0, (Date.now() - new Date(dateStr).getTime()) / 86400000);
  return Math.exp(-Math.LN2 * ageDays / halfLifeDays);
}

function blendSearchScore({ textRank, engagementRaw, dateStr, halfLifeDays, isAuthority }) {
  const text = Math.max(0, Math.min(1, textRank));
  let used = SEARCH_WEIGHTS.text;
  let sum = SEARCH_WEIGHTS.text * text;
  if (engagementRaw != null) {
    sum += SEARCH_WEIGHTS.engagement * saturatingScore(engagementRaw, 10);
    used += SEARCH_WEIGHTS.engagement;
  }
  if (dateStr != null) {
    sum += SEARCH_WEIGHTS.recency * recencyScore(dateStr, halfLifeDays);
    used += SEARCH_WEIGHTS.recency;
  }
  sum += SEARCH_WEIGHTS.authority * (isAuthority ? 1 : 0);
  used += SEARCH_WEIGHTS.authority;
  return sum + (1 - used) * text; // unused budget folds back into text relevance
}

/** Write an immutable mod-log entry. Fire-and-forget safe. */
async function logMod(
  actorId,
  actionType,
  targetType,
  targetId,
  targetName,
  reason,
  meta,
) {
  return pool
    .query(
      `INSERT INTO hub_mod_log (actor_id, action_type, target_type, target_id, target_name, reason, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        actorId ?? null,
        actionType,
        targetType ?? null,
        targetId ? String(targetId) : null,
        targetName ?? null,
        reason ?? null,
        meta ? JSON.stringify(meta) : null,
      ],
    )
    .catch((err) => console.error('logMod error:', err));
}

/** Subject/body copy for each notification type — kept in one place so adding a
 * new notification type means adding one case here, not hunting for every email
 * touchpoint. Returns { subject: null } for unmapped types so callers skip silently. */
function emailCopyForNotification(type, actorName, hubName) {
  switch (type) {
    case 'message':
      return { subject: `New message from ${actorName}`, line: `${actorName} sent you a message on ${hubName}.` };
    case 'reply':
      return { subject: `${actorName} replied to your post`, line: `${actorName} replied to your post on ${hubName}.` };
    case 'message_reaction':
      return { subject: `${actorName} reacted to your message`, line: `${actorName} reacted to your message on ${hubName}.` };
    case 'like':
      return { subject: `${actorName} liked your post`, line: `${actorName} liked your post on ${hubName}.` };
    case 'pin_reply':
      return { subject: `${actorName} commented on your pin`, line: `${actorName} commented on your Atlas pin on ${hubName}.` };
    case 'note_reply':
      return { subject: `${actorName} replied to your note`, line: `${actorName} replied to your note on a project on ${hubName}.` };
    case 'update_comment':
      return { subject: `${actorName} commented on your update`, line: `${actorName} commented on your project update on ${hubName}.` };
    case 'space_invite':
      return { subject: `${actorName} invited you to a Space`, line: `${actorName} invited you to join a Space on ${hubName}.` };
    case 'initiative_invite':
      return { subject: `${actorName} invited you to a project`, line: `${actorName} invited you to join a community project on ${hubName}.` };
    case 'account_approved':
      return { subject: `You're in — welcome to ${hubName}`, line: `Your account on ${hubName} has been approved. You can log in now.` };
    case 'join_request':
      return { subject: `${actorName} wants to join ${hubName}`, line: `${actorName} requested access to ${hubName}. Approve or decline it from Hub Management → Members.` };
    default:
      return { subject: null, line: null };
  }
}

// Notification types where waiting makes no sense: the person isn't looking at
// the app (new account) or it's an admin action item. Everything else is held
// back and only emailed if it's still unread after EMAIL_NOTIFY_DELAY_MIN.
const EMAIL_IMMEDIATE_TYPES = new Set(['account_approved', 'join_request']);
const EMAIL_NOTIFY_DELAY_MIN = 10;
const EMAIL_NOTIFY_MAX_AGE_HOURS = 24; // never email something older than this
const EMAIL_DIGEST_MAX_ITEMS = 10;

const escHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Builds and sends one email covering one or more notification lines. */
async function sendNotificationEmail(to, items) {
  const hubName = process.env.HUB_NAME || 'your hub';
  const tunnelUrl = (process.env.TUNNEL_URL || '').replace(/\/$/, '');
  const footer = 'You can turn off email notifications in Account Settings.';
  const shown = items.slice(0, EMAIL_DIGEST_MAX_ITEMS);
  const more = items.length - shown.length;
  const subject = items.length === 1
    ? items[0].subject
    : `${items.length} new notifications on ${hubName}`;
  const lines = shown.map((i) => i.line);
  if (more > 0) lines.push(`…and ${more} more.`);
  return sendEmail({
    to,
    subject: `[${hubName}] ${subject}`,
    text: `${lines.join('\n')}${tunnelUrl ? `\n\n${tunnelUrl}` : ''}\n\n${footer}`,
    html: `${lines.map((l) => `<p>${escHtml(l)}</p>`).join('')}${tunnelUrl ? `<p><a href="${escHtml(tunnelUrl)}">Open ${escHtml(hubName)}</a></p>` : ''}<p style="color:#888;font-size:12px">${footer}</p>`,
  });
}

/** Records an in-app notification. Urgent types (EMAIL_IMMEDIATE_TYPES) are also
 * emailed right away; the rest are picked up by sendNotificationDigests if the
 * recipient hasn't read them in time. Email goes only to recipients with an
 * address on file who haven't opted out (hub_user_preferences key
 * 'email_notifications', default on). Fire-and-forget safe — never throws. */
async function notifyUser(userId, type, actorId, refId) {
  let notifId = null;
  try {
    const ins = await pool.query(
      `INSERT INTO hub_notifications (user_id, type, actor_id, ref_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, type, actorId, refId],
    );
    notifId = ins.rows[0]?.id ?? null;
    pushToUser(userId, { type: 'notification', notification_type: type, ref_id: refId });
  } catch (err) {
    console.error('Notification insert failed:', err.message);
  }

  if (!EMAIL_IMMEDIATE_TYPES.has(type) || notifId === null) return;
  try {
    const { rows } = await pool.query(
      `SELECT u.email,
              COALESCE(p.value, 'true') AS email_notifications,
              a.username AS actor_username
       FROM hub_users u
       LEFT JOIN hub_user_preferences p ON p.user_id = u.id AND p.key = 'email_notifications'
       LEFT JOIN hub_users a ON a.id = $2
       WHERE u.id = $1`,
      [userId, actorId],
    );
    const recipient = rows[0];
    if (!recipient?.email || recipient.email_notifications !== 'true') return;
    const { subject, line } = emailCopyForNotification(
      type, recipient.actor_username || 'Someone', process.env.HUB_NAME || 'your hub',
    );
    if (!subject) return;
    const r = await sendNotificationEmail(recipient.email, [{ subject, line }]);
    if (r.sent) await pool.query(`UPDATE hub_notifications SET emailed_at = NOW() WHERE id = $1`, [notifId]);
  } catch (err) {
    console.error('Notification email failed:', err.message);
  }
}

let digestRunning = false;
let digestBackoffUntil = 0;

/** "In case you miss it" email: once a minute, bundles each person's still-unread,
 * not-yet-emailed notifications older than EMAIL_NOTIFY_DELAY_MIN into ONE email.
 * Reading something in-app (which flips read=true) before then means no email,
 * so active users aren't spammed. Rows are claimed (emailed_at set) before
 * sending so overlapping runs can't double-send, and released on failure. */
async function sendNotificationDigests() {
  if (digestRunning || Date.now() < digestBackoffUntil) return;
  digestRunning = true;
  try {
    if (!(await resolveEmailConfig())) return; // no relay configured — leave rows untouched
    const { rows } = await pool.query(
      `UPDATE hub_notifications n SET emailed_at = NOW()
         FROM hub_users u
         LEFT JOIN hub_user_preferences p ON p.user_id = u.id AND p.key = 'email_notifications'
        WHERE n.user_id = u.id
          AND n.emailed_at IS NULL AND n.read = false
          AND n.created_at < NOW() - make_interval(mins => $1)
          AND n.created_at > NOW() - make_interval(hours => $2)
          AND COALESCE(u.email, '') <> ''
          AND u.email !~* $3
          AND COALESCE(p.value, 'true') = 'true'
        RETURNING n.id, n.user_id, n.type, n.actor_id, u.email`,
      [EMAIL_NOTIFY_DELAY_MIN, EMAIL_NOTIFY_MAX_AGE_HOURS, RESERVED_EMAIL_PATTERN],
    );
    if (!rows.length) return;

    const actorIds = [...new Set(rows.map((r) => r.actor_id).filter(Boolean))];
    const names = new Map();
    if (actorIds.length) {
      const a = await pool.query(`SELECT id, username FROM hub_users WHERE id = ANY($1::uuid[])`, [actorIds]);
      a.rows.forEach((r) => names.set(r.id, r.username));
    }

    const byUser = new Map();
    for (const r of rows) {
      if (!byUser.has(r.user_id)) byUser.set(r.user_id, { email: r.email, ids: [], items: [] });
      const g = byUser.get(r.user_id);
      g.ids.push(r.id);
      const copy = emailCopyForNotification(
        r.type, names.get(r.actor_id) || 'Someone', process.env.HUB_NAME || 'your hub',
      );
      if (copy.subject) g.items.push(copy);
    }

    for (const g of byUser.values()) {
      if (!g.items.length) continue;
      const r = await sendNotificationEmail(g.email, g.items);
      if (!r.sent) {
        await pool.query(`UPDATE hub_notifications SET emailed_at = NULL WHERE id = ANY($1::int[])`, [g.ids]);
        digestBackoffUntil = Date.now() + 10 * 60 * 1000; // relay is failing — don't hammer it
        console.error('Notification digest failed:', r.error || 'send failed');
        break;
      }
    }
  } catch (err) {
    console.error('Notification digest error:', err.message);
  } finally {
    digestRunning = false;
  }
}

// ── Helpers ───────────────────────────────────────────────

function getLanIp() {
  // Prefer explicit env var — required when running in Docker (container only sees bridge IP)
  if (process.env.LAN_IP) return process.env.LAN_IP;
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return null;
}

function uptimeStr() {
  const secs = Math.floor((Date.now() - START_TIME) / 1000);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

// ── Public routes ─────────────────────────────────────────

// Root — browser landing. If a portal URL is configured (the hosted React app),
// redirect there with this hub's URL pre-filled so the join flow auto-connects.
// Otherwise return a minimal HTML page that identifies this as a Citinet hub API.
app.get('/', (req, res) => {
  // If the portal is bundled into this image, serve it directly.
  const indexPath = path.join(__dirname, 'dist', 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }

  // Fallback: no bundled portal — redirect to PORTAL_URL if configured,
  // otherwise show the plain hub info page.
  const portalUrl = process.env.PORTAL_URL || '';
  const tunnelUrl =
    process.env.TUNNEL_URL || `${req.protocol}://${req.get('host')}`;
  const hubName = process.env.HUB_NAME || 'Citinet Hub';

  if (portalUrl) {
    const joinUrl = `${portalUrl.replace(/\/$/, '')}/join?url=${encodeURIComponent(tunnelUrl)}`;
    return res.redirect(302, joinUrl);
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${hubName}</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:80px auto;padding:0 24px;color:#1e293b}
h1{font-size:1.5rem;font-weight:700}p{color:#475569;line-height:1.6}
code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:.9em}
a{color:#7c3aed}</style></head>
<body>
<h1>${hubName}</h1>
<p>This is a <strong>Citinet community hub</strong> API. To join this hub, open the Citinet app and enter this URL:</p>
<p><code>${tunnelUrl}</code></p>
<p>Don't have the app? Ask the hub admin for the join link.</p>
</body></html>`);
});

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', version: '0.2.0' });
});

app.get('/api/health/detailed', async (_req, res) => {
  const services = {};

  try {
    await pool.query('SELECT 1');
    services.postgres = 'ok';
  } catch (err) {
    services.postgres = 'unreachable';
  }

  try {
    await minioClient.listBuckets();
    services.minio = 'ok';
  } catch (err) {
    services.minio = 'unreachable';
  }

  const allOk = Object.values(services).every((s) => s === 'ok');

  res.status(allOk ? 200 : 503).json({
    status: allOk ? 'ok' : 'degraded',
    services,
  });
});

app.get('/api/info', async (_req, res) => {
  // Read overrides from hub_config DB (set by admin via PATCH /api/hub-info).
  // Falls back to env vars baked in at startup. Retries briefly first --
  // under heavy startup load (e.g. every container on the host restarting
  // at once) the pg pool's first connection can transiently fail even though
  // Postgres itself is already healthy; without a retry here that one bad
  // request silently ships stale env-var placeholders anywhere its result
  // gets used, notably the registry heartbeat's one-shot startup call.
  // A 2026-08-10 full-host reboot hit exactly this (see incident notes) and
  // a 900ms budget (3x/300ms) was enough to fix it then; a 2026-09-08 repeat
  // reboot still won the race against that budget, so this also retries an
  // empty-but-not-erroring result (hub_config always has at least
  // hub_node_id — zero rows this early means the query beat DB readiness,
  // not a genuinely empty config) and widens the total budget to ~4s.
  let cfg = {};
  const CFG_RETRY_ATTEMPTS = 8;
  for (let attempt = 0; attempt < CFG_RETRY_ATTEMPTS; attempt++) {
    const isLastAttempt = attempt === CFG_RETRY_ATTEMPTS - 1;
    try {
      const r = await pool.query('SELECT key, value FROM hub_config');
      if (r.rows.length > 0 || isLastAttempt) {
        for (const row of r.rows) cfg[row.key] = row.value;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    } catch {
      if (!isLastAttempt) await new Promise((resolve) => setTimeout(resolve, 500));
      /* db may not be ready yet — use env fallback after final attempt */
    }
  }

  const name = cfg.hub_name || process.env.HUB_NAME || '';
  const location = cfg.hub_location || process.env.HUB_LOCATION || '';
  const description = cfg.hub_description || process.env.HUB_DESCRIPTION || '';
  const hubFocus = cfg.hub_focus || process.env.HUB_FOCUS || '';
  const joinApprovalMode = cfg.join_approval_mode === 'member_vote' ? 'member_vote' : 'admin';
  const latRaw = cfg.hub_lat ?? process.env.HUB_LAT;
  const lngRaw = cfg.hub_lng ?? process.env.HUB_LNG;
  const lat = latRaw !== undefined && latRaw !== null && latRaw !== '' ? parseFloat(latRaw) : null;
  const lng = lngRaw !== undefined && lngRaw !== null && lngRaw !== '' ? parseFloat(lngRaw) : null;
  let memberCount = 0;
  try {
    const r = await pool.query(`SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved'`);
    memberCount = parseInt(r.rows[0].c, 10);
  } catch {
    /* db may not be ready yet */
  }
  let enabledApps = null;
  if (cfg.enabled_apps) {
    try {
      enabledApps = JSON.parse(cfg.enabled_apps);
    } catch {}
  } else if (process.env.ENABLED_APPS) {
    // Fallback: parse comma-separated list written by setup script into .env
    enabledApps = process.env.ENABLED_APPS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (enabledApps.length === 0) enabledApps = null;
  }

  res.json({
    node_id: cfg.hub_node_id || process.env.HUB_SLUG || '',
    node_name: name,
    name: name,
    hub_name: name,
    hub_slug: process.env.HUB_SLUG || '',
    member_count: memberCount,
    location: location,
    hub_location: location,
    description: description,
    hub_description: description,
    lat: lat,
    lng: lng,
    hub_focus: hubFocus,
    join_approval_mode: joinApprovalMode,
    hub_visibility: process.env.HUB_VISIBILITY || 'local',
    tunnel_url: process.env.TUNNEL_URL || '',
    lan_ip: getLanIp(),
    api_port: PORT,
    enabled_apps: enabledApps,
    // Hub identity icon — defaults reproduce today's hardcoded look (white Hexagon
    // on a blue→purple gradient) so unconfigured hubs render exactly as before.
    hub_icon_mode: cfg.hub_icon_mode || 'preset',
    hub_icon_symbol: cfg.hub_icon_symbol || 'hexagon',
    hub_icon_bg_mode: cfg.hub_icon_bg_mode || 'gradient',
    hub_icon_gradient_from: cfg.hub_icon_gradient_from || '#2563eb',
    hub_icon_gradient_to: cfg.hub_icon_gradient_to || '#9333ea',
    hub_icon_solid_color: cfg.hub_icon_solid_color || '',
    hub_icon_image_file_name: cfg.hub_icon_image_file_name || '',
  });
});

// Update hub identity fields (name, location, description) — admin only.
// Persists to hub_config table so changes survive container restarts.
app.patch('/api/hub-info', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const {
    name, location, description, lat, lng, hub_focus, join_approval_mode, enabled_apps,
    hub_icon_mode, hub_icon_symbol, hub_icon_bg_mode,
    hub_icon_gradient_from, hub_icon_gradient_to,
    hub_icon_solid_color, hub_icon_image_file_name,
  } = req.body || {};
  const updates = [];
  if (name !== undefined) updates.push(['hub_name', String(name).trim()]);
  if (location !== undefined)
    updates.push(['hub_location', String(location).trim()]);
  if (description !== undefined)
    updates.push(['hub_description', String(description).trim()]);
  if (lat !== undefined) updates.push(['hub_lat', lat === null ? null : String(lat)]);
  if (lng !== undefined) updates.push(['hub_lng', lng === null ? null : String(lng)]);
  if (hub_focus !== undefined)
    updates.push(['hub_focus', hub_focus === null ? null : String(hub_focus).trim()]);
  if (join_approval_mode !== undefined)
    updates.push(['join_approval_mode', join_approval_mode === 'member_vote' ? 'member_vote' : 'admin']);
  if (enabled_apps !== undefined) {
    // null = clear (all apps enabled); array = store as JSON
    updates.push([
      'enabled_apps',
      enabled_apps === null ? null : JSON.stringify(enabled_apps),
    ]);
  }
  if (hub_icon_mode !== undefined) updates.push(['hub_icon_mode', hub_icon_mode]);
  if (hub_icon_symbol !== undefined) updates.push(['hub_icon_symbol', hub_icon_symbol]);
  if (hub_icon_bg_mode !== undefined) updates.push(['hub_icon_bg_mode', hub_icon_bg_mode]);
  if (hub_icon_gradient_from !== undefined) updates.push(['hub_icon_gradient_from', hub_icon_gradient_from]);
  if (hub_icon_gradient_to !== undefined) updates.push(['hub_icon_gradient_to', hub_icon_gradient_to]);
  if (hub_icon_solid_color !== undefined) updates.push(['hub_icon_solid_color', hub_icon_solid_color]);
  if (hub_icon_image_file_name !== undefined) updates.push(['hub_icon_image_file_name', hub_icon_image_file_name]);
  if (updates.length === 0)
    return res.status(400).json({ error: 'No fields provided' });
  try {
    for (const [key, value] of updates) {
      if (value === null) {
        await pool.query('DELETE FROM hub_config WHERE key = $1', [key]);
      } else {
        await pool.query(
          `INSERT INTO hub_config (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, value],
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/status', async (_req, res) => {
  let userCount = 0;
  let onlineNow = 0;
  try {
    const r = await pool.query(`SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved'`);
    userCount = parseInt(r.rows[0].c, 10);
    const o = await pool.query(
      `SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved' AND last_seen_at > NOW() - INTERVAL '5 minutes'`,
    );
    onlineNow = parseInt(o.rows[0].c, 10);
  } catch {
    /* db not ready yet */
  }

  res.json({
    online: true,
    uptime: uptimeStr(),
    user_count: userCount,
    online_now: onlineNow,
    node_name: process.env.HUB_NAME || '',
  });
});

// ── Auth routes ───────────────────────────────────────────

app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { username, password, email, displayName, tags } = req.body || {};
  if (!username || !password) {
    return res
      .status(400)
      .json({ error: 'username and password are required' });
  }
  // Letters/digits/underscore/hyphen only. Not just hygiene -- usernames flow
  // unsanitized into email subject lines (emailCopyForNotification), so an
  // unrestricted charset is a header-injection surface via a crafted username.
  if (!/^[a-zA-Z0-9_-]{2,30}$/.test(username.trim())) {
    return res
      .status(400)
      .json({ error: 'Username must be 2-30 characters: letters, numbers, underscore, or hyphen only' });
  }
  const pwError = passwordStrengthError(password);
  if (pwError) {
    return res.status(400).json({ error: pwError });
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    const countRes = await pool.query('SELECT COUNT(*) AS c FROM hub_users');
    const isFirst = parseInt(countRes.rows[0].c, 10) === 0;

    // The hub's founding admin is auto-approved (no one else exists to approve
    // them yet); everyone after that needs the admin to approve their account.
    const status = isFirst ? 'approved' : 'pending';

    // Collected on the signup form (Step 1) — stored at creation so a
    // member_vote poll (created below, before onboarding finishes) has
    // something better to show voters than a bare username.
    const cleanDisplayName = typeof displayName === 'string' ? displayName.trim().slice(0, 50) : '';
    const cleanTags = Array.isArray(tags)
      ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 40)).slice(0, 10)
      : [];

    const result = await pool.query(
      `INSERT INTO hub_users (username, email, password_hash, is_admin, role, status, display_name, tags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, username, email, is_admin, role, avatar_url, status, display_name, tags`,
      [
        username.trim().toLowerCase(),
        email || '',
        hash,
        isFirst,
        isFirst ? 'admin' : 'member',
        status,
        cleanDisplayName || null,
        cleanTags,
      ],
    );

    const user = result.rows[0];
    const token = generateToken();
    await pool.query(
      `INSERT INTO hub_sessions (token, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
      [token, user.id],
    );

    if (status === 'pending') {
      // Fire-and-forget both branches — never block the registration response.
      pool
        .query(`SELECT value FROM hub_config WHERE key = 'join_approval_mode'`)
        .then(({ rows }) => {
          if (rows[0]?.value === 'member_vote') {
            // Collective decision: open a member-voted poll instead of routing
            // this to admins alone. See createMembershipVotePoll/checkPollThreshold.
            createMembershipVotePoll(user.id, user.username, user.display_name, user.tags);
          } else {
            // Default: let every admin know a new account is waiting on them.
            pool
              .query(`SELECT id FROM hub_users WHERE is_admin = true`)
              .then(({ rows: admins }) => {
                for (const admin of admins) {
                  notifyUser(admin.id, 'join_request', user.id, user.id).catch(() => {});
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }

    res.json({
      token,
      userId: user.id,
      username: user.username,
      email: user.email || null,
      isAdmin: user.is_admin,
      role: user.role,
      status: user.status,
      avatar_url: user.avatar_url || null,
      display_name: user.display_name || null,
      location: user.location || null,
      bio: user.bio || null,
      tags: user.tags || [],
    });
  } catch (err) {
    if (err.code === '23505') {
      return res
        .status(409)
        .json({ error: 'Username already taken. Try logging in instead.' });
    }
    console.error('Register error:', err);
    res.status(500).json({ error: 'Registration failed' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res
      .status(400)
      .json({ error: 'username and password are required' });
  }

  try {
    const result = await pool.query(
      'SELECT * FROM hub_users WHERE username = $1',
      [username.trim().toLowerCase()],
    );
    const user = result.rows[0];

    if (!user)
      return res.status(401).json({ error: 'Invalid username or password' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid)
      return res.status(401).json({ error: 'Invalid username or password' });

    const token = generateToken();
    await pool.query(
      `INSERT INTO hub_sessions (token, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
      [token, user.id],
    );

    res.json({
      token,
      userId: user.id,
      username: user.username,
      email: user.email || null,
      isAdmin: user.is_admin,
      role: user.role ?? (user.is_admin ? 'admin' : 'member'),
      status: user.status,
      avatar_url: user.avatar_url || null,
      display_name: user.display_name || null,
      location: user.location || null,
      bio: user.bio || null,
      tags: user.tags || [],
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Lightweight status check for a pending/rejected account — deliberately does
// NOT go through authenticate() (which blocks non-approved users outright),
// so a pending user's client can poll whether they've been approved yet
// without needing to re-enter credentials.
app.get('/api/auth/session-status', async (req, res) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : header;
  if (!token) return res.status(401).json({ error: 'Authorization required' });
  try {
    const { rows } = await pool.query(
      `SELECT u.status FROM hub_sessions s
       JOIN hub_users u ON s.user_id = u.id
       WHERE s.token = $1 AND s.expires_at > NOW()`,
      [token],
    );
    if (!rows[0])
      return res.status(401).json({ error: 'Invalid or expired token' });
    res.json({ status: rows[0].status });
  } catch (err) {
    console.error('Session status error:', err);
    res.status(500).json({ error: 'Status check failed' });
  }
});

// ── Join approval (admin) ─────────────────────────────────

// List accounts waiting on admin approval
app.get('/api/admin/pending-users', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    const { rows } = await pool.query(
      `SELECT id AS user_id, username, email, created_at
       FROM hub_users WHERE status = 'pending' ORDER BY created_at ASC`,
    );
    res.json({ pending: rows });
  } catch (err) {
    console.error('List pending users error:', err);
    res.status(500).json({ error: 'Failed to load pending users' });
  }
});

// Approve a pending account
app.post('/api/admin/pending-users/:id/approve', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    const { rows } = await pool.query(
      `UPDATE hub_users SET status = 'approved' WHERE id = $1 AND status = 'pending'
       RETURNING id, username`,
      [req.params.id],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Pending user not found' });
    logMod(req.user.id, 'approve_member', 'user', rows[0].id, rows[0].username, null, null);
    notifyUser(rows[0].id, 'account_approved', req.user.id, null).catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    console.error('Approve user error:', err);
    res.status(500).json({ error: 'Failed to approve user' });
  }
});

// Reject a pending account — the account can no longer log in, but the row
// is kept (not deleted) so the username stays reserved and there's an audit trail.
app.post('/api/admin/pending-users/:id/reject', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    const { rows } = await pool.query(
      `UPDATE hub_users SET status = 'rejected' WHERE id = $1 AND status = 'pending'
       RETURNING id, username`,
      [req.params.id],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Pending user not found' });
    logMod(req.user.id, 'reject_member', 'user', rows[0].id, rows[0].username, null, null);
    // No notifyUser here — a rejected account can't authenticate to see it anyway.
    res.json({ ok: true });
  } catch (err) {
    console.error('Reject user error:', err);
    res.status(500).json({ error: 'Failed to reject user' });
  }
});

// Logout — invalidates the session token server-side
app.post('/api/auth/logout', authenticate, async (req, res) => {
  const token = (req.headers.authorization || '').replace(/^Bearer /i, '');
  try {
    await pool.query('DELETE FROM hub_sessions WHERE token = $1', [token]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Logout error:', err);
    res.status(500).json({ error: 'Logout failed' });
  }
});

// Change password
app.post('/api/auth/change-password', authenticate, async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!current_password || !new_password) {
    return res
      .status(400)
      .json({ error: 'current_password and new_password are required' });
  }
  const newPwError = passwordStrengthError(new_password);
  if (newPwError) {
    return res.status(400).json({ error: newPwError });
  }
  try {
    const result = await pool.query(
      'SELECT password_hash FROM hub_users WHERE id = $1',
      [req.user.id],
    );
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });

    const valid = await bcrypt.compare(current_password, user.password_hash);
    if (!valid)
      return res.status(401).json({ error: 'Current password is incorrect' });

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query('UPDATE hub_users SET password_hash = $1 WHERE id = $2', [
      newHash,
      req.user.id,
    ]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Change password error:', err);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

// Upload avatar
app.post(
  '/api/auth/avatar',
  authenticate,
  upload.single('avatar'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    req.file = await convertHeicUpload(req.file);
    const ext = (req.file.originalname.split('.').pop() || 'jpg').toLowerCase();
    const avatarKey = `avatars/${req.user.id}.${ext}`;

    try {
      await minioClient.putObject(
        STORAGE_BUCKET,
        avatarKey,
        req.file.buffer,
        req.file.size,
        { 'Content-Type': req.file.mimetype },
      );

      // Store relative key so it works even if tunnel URL changes
      await pool.query('UPDATE hub_users SET avatar_url = $1 WHERE id = $2', [
        avatarKey,
        req.user.id,
      ]);
      res.json({ avatar_key: avatarKey });
    } catch (err) {
      console.error('Avatar upload error:', err);
      res.status(500).json({ error: 'Avatar upload failed' });
    }
  },
);

// Serve avatar (no auth — avatars are visible to hub members)
app.get('/api/auth/avatar/:userId', async (req, res) => {
  if (!minioClient)
    return res.status(503).json({ error: 'Storage not available' });

  try {
    const result = await pool.query(
      'SELECT avatar_url FROM hub_users WHERE id = $1',
      [req.params.userId],
    );
    const user = result.rows[0];
    if (!user || !user.avatar_url)
      return res.status(404).json({ error: 'No avatar' });

    // Seeded/demo users store an external image URL rather than a MinIO key;
    // passing that to getObject throws "Object name contains unsupported
    // characters" on every request, so send the client to it directly.
    if (/^https?:\/\//i.test(user.avatar_url)) {
      return res.redirect(302, user.avatar_url);
    }

    const ext = (user.avatar_url.split('.').pop() || 'jpg').toLowerCase();
    const mimeMap = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      avif: 'image/avif',
    };
    const contentType = mimeMap[ext] || 'image/jpeg';
    const stream = await minioClient.getObject(STORAGE_BUCKET, user.avatar_url);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    stream.pipe(res);
  } catch (err) {
    console.error('Avatar serve error:', err);
    res.status(500).json({ error: 'Failed to load avatar' });
  }
});

// Upload profile banner image
app.post(
  '/api/auth/profile-banner',
  authenticate,
  upload.single('banner'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    req.file = await convertHeicUpload(req.file);
    const ext = (req.file.originalname.split('.').pop() || 'jpg').toLowerCase();
    const bannerKey = `profile_banners/${req.user.id}.${ext}`;

    try {
      await minioClient.putObject(
        STORAGE_BUCKET,
        bannerKey,
        req.file.buffer,
        req.file.size,
        { 'Content-Type': req.file.mimetype },
      );
      await pool.query(
        `UPDATE hub_users SET banner_image_file_name = $1, banner_mode = 'image', updated_at = NOW() WHERE id = $2`,
        [bannerKey, req.user.id],
      );
      res.json({ banner_key: bannerKey });
    } catch (err) {
      console.error('Profile banner upload error:', err);
      res.status(500).json({ error: 'Banner upload failed' });
    }
  },
);

// Serve profile banner (no auth — visible to hub members)
app.get('/api/auth/profile-banner/:userId', async (req, res) => {
  if (!minioClient)
    return res.status(503).json({ error: 'Storage not available' });
  try {
    const result = await pool.query(
      'SELECT banner_image_file_name FROM hub_users WHERE id = $1',
      [req.params.userId],
    );
    const user = result.rows[0];
    if (!user?.banner_image_file_name)
      return res.status(404).json({ error: 'No banner' });
    const ext = (
      user.banner_image_file_name.split('.').pop() || 'jpg'
    ).toLowerCase();
    const mimeMap = {
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      gif: 'image/gif',
      webp: 'image/webp',
      avif: 'image/avif',
    };
    const contentType = mimeMap[ext] || 'image/jpeg';
    const stream = await minioClient.getObject(
      STORAGE_BUCKET,
      user.banner_image_file_name,
    );
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    stream.pipe(res);
  } catch (err) {
    console.error('Profile banner serve error:', err);
    res.status(500).json({ error: 'Failed to load banner' });
  }
});

// Update own profile (display name, location, bio, tags, headline, banner, website)
app.patch('/api/auth/profile', authenticate, async (req, res) => {
  const {
    display_name,
    location,
    bio,
    tags,
    profile_headline,
    banner_mode,
    banner_color,
    banner_gradient_from,
    banner_gradient_to,
    website,
    profile_visibility,
    location_visible,
    email,
  } = req.body || {};
  const VALID_VISIBILITY = ['public', 'hub', 'private'];
  const fields = [];
  const values = [];
  let idx = 1;

  // The address used for email notifications and the System-tab test email.
  // An empty string clears it ('' is also what signup stores when none is given).
  if (email !== undefined) {
    const e = String(email || '').trim();
    if (e && (e.length > 255 || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e)))
      return res.status(400).json({ error: 'Enter a valid email address' });
    fields.push(`email = $${idx++}`);
    values.push(e);
  }

  if (display_name !== undefined) {
    fields.push(`display_name = $${idx++}`);
    values.push(display_name || null);
  }
  if (location !== undefined) {
    fields.push(`location = $${idx++}`);
    values.push(location || null);
  }
  if (bio !== undefined) {
    fields.push(`bio = $${idx++}`);
    values.push(bio || null);
  }
  if (tags !== undefined) {
    fields.push(`tags = $${idx++}`);
    values.push(Array.isArray(tags) ? tags : []);
  }
  if (profile_headline !== undefined) {
    fields.push(`profile_headline = $${idx++}`);
    values.push(profile_headline || null);
  }
  if (banner_mode !== undefined) {
    fields.push(`banner_mode = $${idx++}`);
    values.push(banner_mode || null);
  }
  if (banner_color !== undefined) {
    fields.push(`banner_color = $${idx++}`);
    values.push(banner_color || null);
  }
  if (banner_gradient_from !== undefined) {
    fields.push(`banner_gradient_from = $${idx++}`);
    values.push(banner_gradient_from || null);
  }
  if (banner_gradient_to !== undefined) {
    fields.push(`banner_gradient_to = $${idx++}`);
    values.push(banner_gradient_to || null);
  }
  if (website !== undefined) {
    fields.push(`website = $${idx++}`);
    values.push(website || null);
  }
  if (profile_visibility !== undefined) {
    if (!VALID_VISIBILITY.includes(profile_visibility))
      return res.status(400).json({ error: 'Invalid profile_visibility' });
    fields.push(`profile_visibility = $${idx++}`);
    values.push(profile_visibility);
  }
  if (location_visible !== undefined) {
    if (typeof location_visible !== 'boolean')
      return res.status(400).json({ error: 'location_visible must be a boolean' });
    fields.push(`location_visible = $${idx++}`);
    values.push(location_visible);
  }

  if (fields.length === 0)
    return res.status(400).json({ error: 'No fields to update' });

  fields.push(`updated_at = NOW()`);
  values.push(req.user.id);

  try {
    const result = await pool.query(
      `UPDATE hub_users SET ${fields.join(', ')} WHERE id = $${idx}
       RETURNING id AS user_id, username, email, display_name, location, location_visible, bio, tags, avatar_url, is_admin, created_at, updated_at,
                 profile_headline, banner_mode, banner_color, banner_gradient_from, banner_gradient_to, banner_image_file_name, website, profile_visibility`,
      values,
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Profile update error:', err);
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

// ── Authenticated routes ──────────────────────────────────

app.get('/api/members', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id AS user_id, username, display_name,
              CASE WHEN location_visible THEN location ELSE NULL END AS location, location_visible, bio, tags,
              is_admin, created_at, avatar_url, last_seen_at,
              profile_headline, banner_mode, banner_color, banner_gradient_from, banner_gradient_to, banner_image_file_name, website, profile_visibility
       FROM hub_users WHERE status = 'approved' AND ${blockedPairClause('id', 1)} ORDER BY created_at`,
      [req.user.id],
    );
    res.json({ members: result.rows });
  } catch (err) {
    console.error('Members error:', err);
    res.status(500).json({ error: 'Failed to list members' });
  }
});

// Get a single member's public profile. Mods/admins can look up any account
// (pending or rejected included) for moderation purposes; everyone else only
// resolves approved members, matching /api/members and /api/search.
app.get('/api/members/:id', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      isMod(req.user)
        ? `SELECT id AS user_id, username, display_name,
                  CASE WHEN location_visible OR id = $2 THEN location ELSE NULL END AS location, location_visible, bio, tags,
                  avatar_url, is_admin, created_at, status, last_seen_at,
                  profile_headline, banner_mode, banner_color, banner_gradient_from, banner_gradient_to, banner_image_file_name, website, profile_visibility
           FROM hub_users WHERE id = $1`
        : `SELECT id AS user_id, username, display_name,
                  CASE WHEN location_visible OR id = $2 THEN location ELSE NULL END AS location, location_visible, bio, tags,
                  avatar_url, is_admin, created_at, status, last_seen_at,
                  profile_headline, banner_mode, banner_color, banner_gradient_from, banner_gradient_to, banner_image_file_name, website, profile_visibility
           FROM hub_users WHERE id = $1 AND status = 'approved'`,
      [req.params.id, req.user.id],
    );
    if (!result.rows[0])
      return res.status(404).json({ error: 'Member not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Member profile error:', err);
    res.status(500).json({ error: 'Failed to load member profile' });
  }
});

// Toggle admin status for a member (admin only)
app.patch('/api/members/:id/admin', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const targetId = req.params.id;
  const { is_admin } = req.body;
  if (typeof is_admin !== 'boolean')
    return res.status(400).json({ error: 'is_admin must be a boolean' });
  // Prevent the last admin from demoting themselves
  if (!is_admin && targetId === req.user.id) {
    const { rows } = await pool.query(
      'SELECT COUNT(*) AS c FROM hub_users WHERE is_admin = true',
    );
    if (parseInt(rows[0].c, 10) <= 1) {
      return res.status(400).json({ error: 'Cannot remove the last admin' });
    }
  }
  try {
    const result = await pool.query(
      'UPDATE hub_users SET is_admin = $1 WHERE id = $2 RETURNING id, username, is_admin',
      [is_admin, targetId],
    );
    if (!result.rows[0])
      return res.status(404).json({ error: 'Member not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Toggle admin error:', err);
    res.status(500).json({ error: 'Failed to update member' });
  }
});

// Set member role (admin only)
app.patch('/api/members/:id/role', authenticate, async (req, res) => {
  if (req.user.role !== 'admin' && !req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const targetId = req.params.id;
  const { role } = req.body;
  const VALID_ROLES = ['member', 'moderator', 'admin'];
  if (!VALID_ROLES.includes(role))
    return res
      .status(400)
      .json({ error: `role must be one of: ${VALID_ROLES.join(', ')}` });
  if (role !== 'admin' && targetId === req.user.id) {
    const { rows } = await pool.query(
      `SELECT COUNT(*) AS c FROM hub_users WHERE role = 'admin' OR is_admin = TRUE`,
    );
    if (parseInt(rows[0].c, 10) <= 1)
      return res.status(400).json({ error: 'Cannot demote the last admin' });
  }
  try {
    const { rows: target } = await pool.query(
      'SELECT username, role FROM hub_users WHERE id = $1',
      [targetId],
    );
    if (!target[0]) return res.status(404).json({ error: 'Member not found' });
    const prevRole = target[0].role;
    const { rows } = await pool.query(
      `UPDATE hub_users SET role = $1, is_admin = ($1 = 'admin'), updated_at = NOW() WHERE id = $2
       RETURNING id, username, role, is_admin`,
      [role, targetId],
    );
    const action =
      role === 'moderator'
        ? 'promote_moderator'
        : prevRole === 'moderator'
          ? 'demote_moderator'
          : role === 'admin'
            ? 'promote_admin'
            : 'demote_admin';
    logMod(req.user.id, action, 'user', targetId, target[0].username, null, {
      from: prevRole,
      to: role,
    });
    res.json(rows[0]);
  } catch (err) {
    console.error('Set role error:', err);
    res.status(500).json({ error: 'Failed to update role' });
  }
});

// Remove a member (admin only, cannot remove yourself)
app.delete('/api/members/:id', authenticate, async (req, res) => {
  if (!req.user.is_admin && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Admin access required' });
  if (req.params.id === req.user.id)
    return res.status(400).json({ error: 'Cannot remove yourself' });
  try {
    const { rows } = await pool.query(
      'SELECT username FROM hub_users WHERE id = $1',
      [req.params.id],
    );
    await pool.query('DELETE FROM hub_users WHERE id = $1', [req.params.id]);
    logMod(
      req.user.id,
      'remove_member',
      'user',
      req.params.id,
      rows[0]?.username ?? null,
      null,
      null,
    );
    res.sendStatus(204);
  } catch (err) {
    console.error('Remove member error:', err);
    res.status(500).json({ error: 'Failed to remove member' });
  }
});

// Delete own account (requires password confirmation)
app.delete('/api/auth/account', authenticate, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'password is required' });
  try {
    // Verify password first
    const result = await pool.query(
      'SELECT password_hash FROM hub_users WHERE id = $1',
      [req.user.id],
    );
    const user = result.rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Incorrect password' });

    // 1. Delete files from MinIO storage before removing DB records
    if (minioClient) {
      const files = await pool.query(
        'SELECT file_key FROM hub_files WHERE owner_id = $1',
        [req.user.id],
      );
      for (const file of files.rows) {
        await minioClient
          .removeObject(STORAGE_BUCKET, file.file_key)
          .catch(() => {});
      }
    }

    // 2. Delete content owned by the user
    await pool.query('DELETE FROM hub_atlas_pins WHERE author_id = $1', [
      req.user.id,
    ]);
    await pool.query('DELETE FROM hub_post_replies WHERE author_id = $1', [
      req.user.id,
    ]);

    // Delete posts (and their associated media files via DB cascade if set up,
    // but also clean up MinIO for post media files explicitly)
    if (minioClient) {
      const postFiles = await pool.query(
        `SELECT f.file_key FROM hub_files f
         JOIN hub_posts p ON p.media_file_id = f.id
         WHERE p.author_id = $1`,
        [req.user.id],
      );
      for (const file of postFiles.rows) {
        await minioClient
          .removeObject(STORAGE_BUCKET, file.file_key)
          .catch(() => {});
      }
    }
    await pool.query('DELETE FROM hub_posts WHERE author_id = $1', [
      req.user.id,
    ]);

    // 3. Delete the user — CASCADE handles sessions, hub_files rows, conversation_members
    await pool.query('DELETE FROM hub_users WHERE id = $1', [req.user.id]);

    res.sendStatus(204);
  } catch (err) {
    console.error('Delete account error:', err);
    res.status(500).json({ error: 'Failed to delete account' });
  }
});

// ── Conversation routes ───────────────────────────────────

// In-memory typing-indicator state — deliberately not persisted (it's only ever
// meaningful for a few seconds), keyed by conversation then user, cheap to poll.
// Map<conversationId, Map<userId, timestampMs>>
const typingState = new Map();
const TYPING_TTL_MS = 6000;

function pruneTyping(conversationId) {
  const convoTyping = typingState.get(conversationId);
  if (!convoTyping) return convoTyping;
  const cutoff = Date.now() - TYPING_TTL_MS;
  for (const [uid, ts] of convoTyping) {
    if (ts < cutoff) convoTyping.delete(uid);
  }
  return convoTyping;
}

// List conversations the current user is a member of
app.get('/api/conversations', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         c.id AS conversation_id,
         c.kind,
         c.name,
         c.created_by,
         c.created_at,
         c.updated_at,
         (
           SELECT json_agg(json_build_object('user_id', u.id, 'username', u.username, 'last_read_at', cm.last_read_at)
                           ORDER BY cm.joined_at)
           FROM hub_conversation_members cm
           JOIN hub_users u ON cm.user_id = u.id
           WHERE cm.conversation_id = c.id
         ) AS members,
         (
           SELECT json_build_object(
             'message_id',      m.id,
             'conversation_id', m.conversation_id,
             'sender_id',       m.sender_id,
             'sender_username', su.username,
             'body',            m.body,
             'created_at',      m.created_at
           )
           FROM hub_messages m
           LEFT JOIN hub_users su ON m.sender_id = su.id
           WHERE m.conversation_id = c.id
           ORDER BY m.created_at DESC
           LIMIT 1
         ) AS last_message
       FROM hub_conversations c
       JOIN hub_conversation_members me ON c.id = me.conversation_id AND me.user_id = $1
       WHERE c.kind != 'dm' OR EXISTS (SELECT 1 FROM hub_messages m WHERE m.conversation_id = c.id)
       ORDER BY c.updated_at DESC`,
      [req.user.id],
    );
    res.json({ conversations: result.rows });
  } catch (err) {
    console.error('List conversations error:', err);
    res.status(500).json({ error: 'Failed to list conversations' });
  }
});

// Create a DM or group conversation
app.post('/api/conversations', authenticate, async (req, res) => {
  const { kind, peer_user_id, participant_ids, name } = req.body || {};

  if (kind !== 'dm' && kind !== 'group') {
    return res.status(400).json({ error: 'kind must be dm or group' });
  }

  try {
    if (kind === 'dm') {
      if (!peer_user_id)
        return res.status(400).json({ error: 'peer_user_id required for DM' });

      if (await isBlockedPair(req.user.id, peer_user_id))
        return res.status(403).json({ error: "You can't message this user." });

      // Return existing DM if one already exists between these two users
      const existing = await pool.query(
        `SELECT c.id FROM hub_conversations c
         JOIN hub_conversation_members m1 ON c.id = m1.conversation_id AND m1.user_id = $1
         JOIN hub_conversation_members m2 ON c.id = m2.conversation_id AND m2.user_id = $2
         WHERE c.kind = 'dm'
         LIMIT 1`,
        [req.user.id, peer_user_id],
      );

      if (existing.rows[0]) {
        // Fetch and return the full existing conversation
        const full = await pool.query(
          `SELECT c.id AS conversation_id, c.kind, c.name, c.created_by, c.created_at, c.updated_at,
                  json_agg(json_build_object('user_id', u.id, 'username', u.username)) AS members
           FROM hub_conversations c
           JOIN hub_conversation_members cm ON c.id = cm.conversation_id
           JOIN hub_users u ON cm.user_id = u.id
           WHERE c.id = $1
           GROUP BY c.id`,
          [existing.rows[0].id],
        );
        return res.json(full.rows[0]);
      }

      // Verify peer exists
      const peer = await pool.query('SELECT id FROM hub_users WHERE id = $1', [
        peer_user_id,
      ]);
      if (!peer.rows[0])
        return res.status(404).json({ error: 'User not found' });

      const conv = await pool.query(
        `INSERT INTO hub_conversations (kind, created_by) VALUES ('dm', $1) RETURNING *`,
        [req.user.id],
      );
      await pool.query(
        `INSERT INTO hub_conversation_members (conversation_id, user_id) VALUES ($1,$2),($1,$3)`,
        [conv.rows[0].id, req.user.id, peer_user_id],
      );

      const full = await pool.query(
        `SELECT c.id AS conversation_id, c.kind, c.name, c.created_by, c.created_at, c.updated_at,
                json_agg(json_build_object('user_id', u.id, 'username', u.username)) AS members
         FROM hub_conversations c
         JOIN hub_conversation_members cm ON c.id = cm.conversation_id
         JOIN hub_users u ON cm.user_id = u.id
         WHERE c.id = $1
         GROUP BY c.id`,
        [conv.rows[0].id],
      );
      return res.json(full.rows[0]);
    }

    // Group conversation
    const allIds = [...new Set([req.user.id, ...(participant_ids || [])])];
    if (allIds.length < 2)
      return res.status(400).json({ error: 'Groups need at least 2 members' });

    const conv = await pool.query(
      `INSERT INTO hub_conversations (kind, name, created_by) VALUES ('group', $1, $2) RETURNING *`,
      [name || null, req.user.id],
    );

    const values = allIds.map((id, i) => `($1, $${i + 2})`).join(', ');
    await pool.query(
      `INSERT INTO hub_conversation_members (conversation_id, user_id) VALUES ${values}`,
      [conv.rows[0].id, ...allIds],
    );

    const full = await pool.query(
      `SELECT c.id AS conversation_id, c.kind, c.name, c.created_by, c.created_at, c.updated_at,
              json_agg(json_build_object('user_id', u.id, 'username', u.username)) AS members
       FROM hub_conversations c
       JOIN hub_conversation_members cm ON c.id = cm.conversation_id
       JOIN hub_users u ON cm.user_id = u.id
       WHERE c.id = $1
       GROUP BY c.id`,
      [conv.rows[0].id],
    );
    return res.json(full.rows[0]);
  } catch (err) {
    console.error('Create conversation error:', err);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// Get messages for a conversation (newest-first, paginated by cursor)
app.get('/api/conversations/:id/messages', authenticate, async (req, res) => {
  const { id } = req.params;
  const limit = Math.min(parseInt(req.query.limit) || 50, 100);
  const before = req.query.before; // message ID to paginate before

  try {
    // Must be a member
    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [id, req.user.id],
    );
    if (!member.rows[0])
      return res
        .status(403)
        .json({ error: 'Not a member of this conversation' });

    // Fire-and-forget read receipt: fetching a conversation's messages (on open,
    // and on every poll while it stays open) is treated as "read up to now".
    // `?peek=1` opts out — used by the account data export, which reads every
    // conversation in bulk and must not mark them all read as a side effect.
    if (req.query.peek !== '1') {
      pool
        .query(
          `UPDATE hub_conversation_members SET last_read_at = NOW() WHERE conversation_id = $1 AND user_id = $2`,
          [id, req.user.id],
        )
        .catch(() => {});
    }

    const ATTACH_AGG = `
      COALESCE(
        JSON_AGG(JSON_BUILD_OBJECT(
          'file_id', hf.id, 'file_name', hf.file_name,
          'mime_type', hf.mime_type, 'size', hf.size_bytes
        )) FILTER (WHERE hf.id IS NOT NULL),
        '[]'
      ) AS attachments`;

    // Correlated subquery (not part of the attachments GROUP BY) so it can't be
    // fanned out by the attachments JOIN — it aggregates independently per message.
    const reactionsAgg = (userIdx) => `
      COALESCE((
        SELECT JSON_AGG(JSON_BUILD_OBJECT('emoji', t.emoji, 'count', t.cnt, 'reacted_by_me', t.mine) ORDER BY t.first_at)
        FROM (
          SELECT mr.emoji, COUNT(*)::int AS cnt, BOOL_OR(mr.user_id = $${userIdx}) AS mine, MIN(mr.created_at) AS first_at
          FROM hub_message_reactions mr
          WHERE mr.message_id = m.id
          GROUP BY mr.emoji
        ) t
      ), '[]') AS reactions`;

    let rows;
    if (before) {
      const { rows: r } = await pool.query(
        `SELECT m.id AS message_id, m.conversation_id, m.sender_id,
                u.username AS sender_username, m.body, m.created_at, ${ATTACH_AGG}, ${reactionsAgg(4)}
         FROM hub_messages m
         LEFT JOIN hub_users u ON m.sender_id = u.id
         LEFT JOIN hub_message_attachments hma ON hma.message_id = m.id
         LEFT JOIN hub_files hf ON hf.id = hma.file_id
         WHERE m.conversation_id = $1
           AND m.created_at < (SELECT created_at FROM hub_messages WHERE id = $2)
         GROUP BY m.id, u.username
         ORDER BY m.created_at DESC
         LIMIT $3`,
        [id, before, limit, req.user.id],
      );
      rows = r;
    } else {
      const { rows: r } = await pool.query(
        `SELECT m.id AS message_id, m.conversation_id, m.sender_id,
                u.username AS sender_username, m.body, m.created_at, ${ATTACH_AGG}, ${reactionsAgg(3)}
         FROM hub_messages m
         LEFT JOIN hub_users u ON m.sender_id = u.id
         LEFT JOIN hub_message_attachments hma ON hma.message_id = m.id
         LEFT JOIN hub_files hf ON hf.id = hma.file_id
         WHERE m.conversation_id = $1
         GROUP BY m.id, u.username
         ORDER BY m.created_at DESC
         LIMIT $2`,
        [id, limit, req.user.id],
      );
      rows = r;
    }

    // Return in chronological order (UI renders oldest→newest)
    res.json({ messages: rows.reverse() });
  } catch (err) {
    console.error('Get messages error:', err);
    res.status(500).json({ error: 'Failed to load messages' });
  }
});

// All files ever shared in a conversation — powers the "shared media" gallery.
app.get('/api/conversations/:id/media', authenticate, async (req, res) => {
  const { id } = req.params;
  try {
    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [id, req.user.id],
    );
    if (!member.rows[0])
      return res.status(403).json({ error: 'Not a member of this conversation' });

    const { rows } = await pool.query(
      `SELECT hf.id AS file_id, hf.file_name, hf.mime_type, hf.size_bytes AS size,
              m.id AS message_id, m.created_at, m.sender_id, u.username AS sender_username
       FROM hub_message_attachments hma
       JOIN hub_files hf ON hf.id = hma.file_id
       JOIN hub_messages m ON m.id = hma.message_id
       LEFT JOIN hub_users u ON u.id = m.sender_id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at DESC
       LIMIT 500`,
      [id],
    );
    res.json({ media: rows });
  } catch (err) {
    console.error('Conversation media error:', err);
    res.status(500).json({ error: 'Failed to load shared media' });
  }
});

// Send a message
app.post('/api/conversations/:id/messages', authenticate, async (req, res) => {
  const { id } = req.params;
  const { body, attachment_ids } = req.body || {};

  try {
    // Must be a member
    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [id, req.user.id],
    );
    if (!member.rows[0])
      return res
        .status(403)
        .json({ error: 'Not a member of this conversation' });

    // A block placed after this DM was created should still stop new
    // messages both ways — group conversations aren't gated here since
    // "block" has no single well-defined meaning with 3+ participants.
    const dmPeer = await pool.query(
      `SELECT cm.user_id FROM hub_conversation_members cm
       JOIN hub_conversations c ON c.id = cm.conversation_id
       WHERE cm.conversation_id = $1 AND c.kind = 'dm' AND cm.user_id != $2`,
      [id, req.user.id],
    );
    if (dmPeer.rows[0] && (await isBlockedPair(req.user.id, dmPeer.rows[0].user_id)))
      return res.status(403).json({ error: "You can't message this user." });

    // Sending a message implies typing has stopped — don't leave the indicator
    // showing for the remainder of its TTL.
    typingState.get(id)?.delete(req.user.id);

    // Insert message
    const msgResult = await pool.query(
      `INSERT INTO hub_messages (conversation_id, sender_id, body)
       VALUES ($1, $2, $3)
       RETURNING id AS message_id, conversation_id, sender_id, body, created_at`,
      [id, req.user.id, body || ''],
    );
    const msg = msgResult.rows[0];

    // Link any file attachments
    const attachments = [];
    if (Array.isArray(attachment_ids) && attachment_ids.length > 0) {
      for (const fileId of attachment_ids) {
        await pool
          .query(
            `INSERT INTO hub_message_attachments (message_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
            [msg.message_id, fileId],
          )
          .catch(() => {}); // ignore unknown file IDs

        const fileRow = await pool.query(
          `SELECT id AS file_id, file_name, mime_type, size_bytes AS size FROM hub_files WHERE id = $1`,
          [fileId],
        );
        if (fileRow.rows[0]) attachments.push(fileRow.rows[0]);
      }
    }

    // Bump conversation updated_at so it floats to top of list
    await pool.query(
      `UPDATE hub_conversations SET updated_at = NOW() WHERE id = $1`,
      [id],
    );

    // Notify all other conversation members
    const recipients = await pool.query(
      `SELECT user_id FROM hub_conversation_members WHERE conversation_id = $1 AND user_id != $2`,
      [id, req.user.id],
    );
    for (const row of recipients.rows) {
      notifyUser(row.user_id, 'message', req.user.id, id).catch(() => {});
    }

    res.json({
      message_id: msg.message_id,
      conversation_id: id,
      sender_id: req.user.id,
      sender_username: req.user.username,
      body: msg.body,
      attachments: attachments.length > 0 ? attachments : undefined,
      created_at: msg.created_at,
    });
  } catch (err) {
    console.error('Send message error:', err);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// Toggle a reaction (add if not present, remove if it is) — one user can have
// multiple different emoji on the same message, but only one of each.
app.post('/api/messages/:id/reactions', authenticate, async (req, res) => {
  const { id } = req.params;
  const { emoji } = req.body || {};
  if (!emoji || typeof emoji !== 'string' || [...emoji].length > 4)
    return res.status(400).json({ error: 'A single emoji is required' });

  try {
    const msg = await pool.query(
      `SELECT conversation_id, sender_id FROM hub_messages WHERE id = $1`,
      [id],
    );
    if (!msg.rows[0]) return res.status(404).json({ error: 'Message not found' });

    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [msg.rows[0].conversation_id, req.user.id],
    );
    if (!member.rows[0])
      return res.status(403).json({ error: 'Not a member of this conversation' });

    const existing = await pool.query(
      `SELECT 1 FROM hub_message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
      [id, req.user.id, emoji],
    );
    let reacted;
    if (existing.rows[0]) {
      await pool.query(
        `DELETE FROM hub_message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
        [id, req.user.id, emoji],
      );
      reacted = false;
    } else {
      await pool.query(
        `INSERT INTO hub_message_reactions (message_id, user_id, emoji) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [id, req.user.id, emoji],
      );
      reacted = true;
      // Notify on a fresh reaction only (not on un-reacting, never for
      // reacting to your own message) — same "skip if it's you, skip on
      // remove" shape as toggleLike. ref_id is the conversation id, same as
      // a plain 'message' notification, but a distinct type keeps it a
      // separate row/group in the notifications list rather than merging
      // with actual messages from that same conversation.
      const senderId = msg.rows[0].sender_id;
      if (senderId && senderId !== req.user.id) {
        notifyUser(senderId, 'message_reaction', req.user.id, msg.rows[0].conversation_id).catch(() => {});
      }
    }

    const { rows } = await pool.query(
      `SELECT emoji, COUNT(*)::int AS count, BOOL_OR(user_id = $2) AS reacted_by_me
       FROM hub_message_reactions WHERE message_id = $1
       GROUP BY emoji ORDER BY MIN(created_at)`,
      [id, req.user.id],
    );
    res.json({ message_id: id, reacted, reactions: rows });
  } catch (err) {
    console.error('Toggle reaction error:', err);
    res.status(500).json({ error: 'Failed to toggle reaction' });
  }
});

// Signal "I am typing" in a conversation — ephemeral, expires after a few
// seconds unless the client renews it (called on a throttle while the user types).
app.post('/api/conversations/:id/typing', authenticate, async (req, res) => {
  const { id } = req.params;
  try {
    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [id, req.user.id],
    );
    if (!member.rows[0])
      return res.status(403).json({ error: 'Not a member of this conversation' });

    if (!typingState.has(id)) typingState.set(id, new Map());
    typingState.get(id).set(req.user.id, Date.now());
    res.json({ ok: true });
  } catch (err) {
    console.error('Typing signal error:', err);
    res.status(500).json({ error: 'Failed to send typing signal' });
  }
});

// Who's currently typing in this conversation, excluding me
app.get('/api/conversations/:id/typing', authenticate, async (req, res) => {
  const { id } = req.params;
  try {
    const member = await pool.query(
      `SELECT 1 FROM hub_conversation_members WHERE conversation_id = $1 AND user_id = $2`,
      [id, req.user.id],
    );
    if (!member.rows[0])
      return res.status(403).json({ error: 'Not a member of this conversation' });

    const convoTyping = pruneTyping(id);
    const typing_user_ids = convoTyping
      ? [...convoTyping.keys()].filter(uid => uid !== req.user.id)
      : [];
    res.json({ typing_user_ids });
  } catch (err) {
    console.error('Get typing state error:', err);
    res.status(500).json({ error: 'Failed to load typing state' });
  }
});

// ── File routes ───────────────────────────────────────────

// List files — own files + public files from others
// Excludes system-managed files (hub backgrounds, etc.) from all listings
app.get('/api/files', authenticate, async (req, res) => {
  // Unbounded unless a caller opts in via ?limit= — FilesScreen still needs
  // the complete list in one shot (it does its own client-side folder
  // filtering over the full set, with no folder_id-aware server query to
  // page against yet), so this can't default to a page size the way
  // /api/posts does without breaking folder browsing. Callers that only
  // ever show a handful either way (Dashboard's activity feed) opt in
  // explicitly instead.
  const hasLimit = req.query.limit !== undefined;
  const lim = hasLimit ? Math.min(parseInt(req.query.limit, 10) || 60, 100) : null;
  const off = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  try {
    const params = [req.user.id];
    let limitClause = '';
    if (hasLimit) {
      params.push(lim, off);
      limitClause = ` LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }
    const result = await pool.query(
      // is_public is reported here as "actually shared to the hub library"
      // (is_public AND shared_to_library), not the raw column — a file can be
      // is_public=true for an unrelated reason (e.g. a post attachment, kept
      // fetchable so it renders inline in the feed) without the owner having
      // ever taken the "share with hub" action. Reporting the raw column here
      // would show the owner a "Hub Shared" badge on a file nobody else can
      // actually browse to, and would fight the visibility toggle below.
      `SELECT id AS file_id, file_name, file_key, mime_type, size_bytes,
              owner_id, (is_public AND COALESCE(shared_to_library, false)) AS is_public,
              web_public, folder_id, uploaded_at
       FROM hub_files
       WHERE (owner_id = $1 OR (is_public = true AND shared_to_library = true))
         AND file_name NOT LIKE 'bg-%'
         AND space_id IS NULL
       ORDER BY uploaded_at DESC${limitClause}`,
      params,
    );
    res.json({
      files: result.rows,
      // Cheap heuristic (a full page came back), not an extra COUNT query —
      // matches /api/posts' own hasMore convention. Always false when the
      // caller didn't ask for a page (the full set was returned).
      hasMore: hasLimit ? result.rows.length === lim : false,
    });
  } catch (err) {
    console.error('List files error:', err);
    res.status(500).json({ error: 'Failed to list files' });
  }
});

// Upload one or more files — streams directly to MinIO, no memory buffer, no
// size cap. is_public is passed as a query param (?is_public=true) so it is
// available before the file stream starts (FormData field ordering is not
// guaranteed). A request may carry several `file` parts (multi-file upload);
// each is uploaded independently and, once every part has been handled,
// a single response is sent covering all of them. A request with exactly one
// part still gets the original single-object response shape — other callers
// (the mobile app, avatar/message-attachment uploads elsewhere in this file)
// depend on that — while 2+ parts get `{ files: [...], failures?: [...] }`.
app.post('/api/files', authenticate, (req, res) => {
  if (!minioClient)
    return res.status(503).json({ error: 'Storage not available' });

  const isPublic = req.query.is_public === 'true';
  const folderId = req.query.folder_id && req.query.folder_id !== 'null' ? req.query.folder_id : null;

  // Disable socket/response timeouts for large uploads
  req.socket.setTimeout(0);
  res.setTimeout(0);

  const bb = busboy({ headers: req.headers });
  const filePromises = [];
  let fileHandled = false;

  bb.on('file', (fieldName, fileStream, info) => {
    fileHandled = true;
    let filename = info.filename || 'upload';
    let mimeType = info.mimeType || 'application/octet-stream';

    // React Native's own FormData polyfill (Libraries/Network/FormData.js,
    // encodeFilename()) percent-encodes the filename per RFC 2183 before
    // sending it, so a name with a space or other special character from
    // the mobile app arrives here still percent-encoded (e.g.
    // "415%20Halyard%20Ct%204.m4a"). busboy correctly does NOT decode a
    // plain `filename=` parameter (only `filename*=` is percent-encoded by
    // spec), so left as-is this got stored verbatim — permanently
    // mismatching every other route below, which look the file up by this
    // exact stored name after Express's own (single) decode of the URL. A
    // browser's FormData does not do this, so only accept the decode when
    // re-encoding it recovers the exact original string — that both rules
    // out a decode failure (a literal '%' not followed by two hex digits)
    // and avoids "fixing" a name a browser sent raw that merely looks
    // percent-encoded. Fixed 2026-09-16.
    try {
      const decoded = decodeURIComponent(filename);
      if (encodeURIComponent(decoded) === filename) filename = decoded;
    } catch {
      // not percent-encoded — keep as-is
    }

    if (hasBlockedExtension(filename)) {
      fileStream.resume(); // drain so busboy can finish and release the request
      filePromises.push(Promise.resolve({ error: 'File type not allowed', file_name: filename }));
      return;
    }

    const fileKey = `${req.user.id}/${crypto.randomUUID()}`;

    const putToStorage = (body, size) =>
      minioClient
        .putObject(STORAGE_BUCKET, fileKey, body, size, {
          'Content-Type': mimeType,
        })
        .then(() => minioClient.statObject(STORAGE_BUCKET, fileKey))
        .then(async (stat) => {
          const result = await pool.query(
            `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public, web_public, folder_id, shared_to_library)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6)
             ON CONFLICT (file_key) DO UPDATE
               SET size_bytes        = EXCLUDED.size_bytes,
                   mime_type         = EXCLUDED.mime_type,
                   is_public         = EXCLUDED.is_public,
                   web_public        = EXCLUDED.web_public,
                   folder_id         = EXCLUDED.folder_id,
                   shared_to_library = EXCLUDED.shared_to_library,
                   uploaded_at       = NOW()
             RETURNING id AS file_id, file_name, size_bytes, mime_type, is_public, web_public, folder_id, uploaded_at`,
            [
              filename,
              fileKey,
              mimeType,
              stat.size,
              req.user.id,
              isPublic,
              false,
              folderId,
            ],
          );
          return result.rows[0];
        })
        .catch((err) => {
          console.error('Upload error:', err);
          return { error: 'Upload failed', file_name: filename };
        });

    // iPhone photos often arrive as HEIC/HEIF — no browser can render that
    // natively. Buffer the (typically few-MB) file fully and re-encode to
    // JPEG via sharp before it's stored, so every client — this streaming
    // upload UI, the mobile app, or any future API caller — gets a globally
    // viewable file regardless of what it already converted client-side.
    // Bypasses the chunked/streaming path below entirely: a camera photo is
    // nowhere near the scale that path exists for.
    const heicExt = path.extname(filename).toLowerCase();
    const isHeic = heicExt === '.heic' || heicExt === '.heif' ||
      ['image/heic', 'image/heif'].includes(mimeType.toLowerCase());

    if (isHeic) {
      const heicChunks = [];
      filePromises.push(new Promise((resolve) => {
        fileStream.on('data', (chunk) => heicChunks.push(chunk));
        fileStream.on('end', async () => {
          const heicBuffer = Buffer.concat(heicChunks);
          try {
            const jpegBuffer = await decodeHeicBufferToJpeg(heicBuffer);
            filename = filename.replace(/\.(heic|heif)$/i, '') + '.jpg';
            mimeType = 'image/jpeg';
            resolve(await putToStorage(jpegBuffer, jpegBuffer.length));
          } catch (err) {
            console.error(`HEIC Conversion Error Details: failed to convert "${filename}" (${mimeType}, ${heicBuffer.length} bytes) — ${err.message}`);
            resolve({ error: 'Could not process this HEIC/HEIF image', file_name: filename });
          }
        });
      }));
      return;
    }

    // minio-js's unknown-size uploadStream/multipart path fails on small
    // files ("You must specify at least one part" — completes with zero
    // parts). Buffer up to this threshold and PUT with a known size, which
    // avoids that path entirely. Larger files fall back to streaming
    // directly into MinIO (the proven path for big uploads).
    const SMALL_FILE_THRESHOLD = 16 * 1024 * 1024; // 16 MB
    const chunks = [];
    let buffered = 0;
    let pass = null;

    filePromises.push(new Promise((resolve) => {
      fileStream.on('data', (chunk) => {
        if (pass) {
          pass.write(chunk);
          return;
        }
        chunks.push(chunk);
        buffered += chunk.length;
        if (buffered > SMALL_FILE_THRESHOLD) {
          pass = new PassThrough();
          for (const c of chunks) pass.write(c);
          chunks.length = 0;
          putToStorage(pass, undefined).then(resolve);
        }
      });

      fileStream.on('end', () => {
        if (pass) {
          pass.end();
        } else {
          putToStorage(Buffer.concat(chunks), buffered).then(resolve);
        }
      });
    }));
  });

  bb.on('finish', async () => {
    if (!fileHandled) {
      if (!res.headersSent) res.status(400).json({ error: 'No file provided' });
      return;
    }
    const results = await Promise.all(filePromises);
    if (res.headersSent) return;
    const successes = results.filter((r) => !r.error);
    const failures = results.filter((r) => r.error);
    if (results.length === 1) {
      // Single-part request: keep the original single-object response shape.
      if (successes.length === 1) return res.json(successes[0]);
      return res.status(500).json({ error: failures[0].error });
    }
    if (successes.length === 0) {
      return res.status(500).json({ error: failures[0]?.error || 'Upload failed', failures });
    }
    res.json({ files: successes, failures: failures.length ? failures : undefined });
  });

  bb.on('error', (err) => {
    console.error('Busboy error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Upload failed' });
  });

  req.pipe(bb);
});

// A file is viewable by: its owner, anyone when it's is_public, OR any member
// of a conversation where a message carries it as an attachment. That last
// clause is what actually makes a DM/group attachment work for the
// *recipient* — file_name = $1 and req.user.id = $2 are already bound by
// every caller below, so this only ever needs those same two params.
// Without it, a message attachment (uploaded is_public: false, same as any
// other private file) 404s for everyone except whoever sent it — the file
// existed and was correctly linked via hub_message_attachments, but neither
// this route nor the token route below had any notion of "shared via a
// conversation" to check against. Fixed 2026-09-18.
const FILE_ACCESS_CONDITION = `(
  hub_files.owner_id = $2
  OR hub_files.is_public = true
  OR EXISTS (
    SELECT 1
    FROM hub_message_attachments hma
    JOIN hub_messages hm ON hm.id = hma.message_id
    JOIN hub_conversation_members hcm ON hcm.conversation_id = hm.conversation_id
    WHERE hma.file_id = hub_files.id AND hcm.user_id = $2
  )
)`;

// Download file
app.get('/api/files/:filename', authenticate, async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;

  try {
    const result = await pool.query(
      `SELECT * FROM hub_files
       WHERE file_name = $1 AND ${FILE_ACCESS_CONDITION}
       LIMIT 1`,
      [fileName, req.user.id],
    );

    if (!result.rows[0])
      return res.status(404).json({ error: 'File not found' });
    const file = result.rows[0];

    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    // A private file's bytes are client-side ciphertext (see hub_files
    // privacy design) — the server can't generate a meaningful thumbnail
    // from that, so ?thumb=1 is a silent no-op for those and the original
    // streams exactly as it does today. Only plaintext (public) images
    // qualify.
    let fileKey = file.file_key;
    let mimeType = file.mime_type;
    let sizeBytes = file.size_bytes;
    const wantsThumb = req.query.thumb === '1' && file.is_public && String(file.mime_type || '').startsWith('image/');
    if (wantsThumb) {
      try {
        fileKey = await getOrCreateThumbnailKey(file.file_key);
        mimeType = 'image/jpeg';
        sizeBytes = (await minioClient.statObject(STORAGE_BUCKET, fileKey)).size;
      } catch (err) {
        console.error('Thumbnail generation failed, serving original:', err);
        fileKey = file.file_key;
        mimeType = file.mime_type;
        sizeBytes = file.size_bytes;
      }
    }

    const { contentType, disposition } = getSafeInlineContentType(mimeType);
    const totalSize = sizeBytes ? parseInt(sizeBytes, 10) : null;

    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${sanitizeFilename(file.file_name)}"`,
    );
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const rangeHeader = req.headers['range'];
    if (rangeHeader && totalSize) {
      const [unit, rangeStr] = rangeHeader.split('=');
      if (unit !== 'bytes' || !rangeStr) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const [startStr, endStr] = rangeStr.split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : totalSize - 1;
      if (isNaN(start) || isNaN(end) || start > end || end >= totalSize) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', chunkSize);
      const stream = await minioClient.getPartialObject(
        STORAGE_BUCKET,
        fileKey,
        start,
        chunkSize,
      );
      stream.pipe(res);
    } else {
      if (totalSize) res.setHeader('Content-Length', totalSize);
      const stream = await minioClient.getObject(STORAGE_BUCKET, fileKey);
      stream.pipe(res);
    }
  } catch (err) {
    console.error('Download error:', err);
    res.status(500).json({ error: 'Download failed' });
  }
});

// Issue a short-lived download token for a file the caller has access to.
// The token can be embedded in a plain URL so the browser can download natively
// (no JS arrayBuffer, no memory limit, browser shows its own download progress).
app.post('/api/files/:filename/token', authenticate, async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;
  try {
    const result = await pool.query(
      `SELECT file_key FROM hub_files
       WHERE file_name = $1 AND ${FILE_ACCESS_CONDITION} LIMIT 1`,
      [fileName, req.user.id],
    );
    if (!result.rows[0])
      return res.status(404).json({ error: 'File not found' });

    const token = crypto.randomBytes(32).toString('hex');
    downloadTokens.set(token, {
      userId: req.user.id,
      fileName,
      fileKey: result.rows[0].file_key,
      expiresAt: Date.now() + 60 * 60 * 1000, // 1 hour — multi-use within window so Range/seeking works
    });
    res.json({ token, expires_in: 3600 });
  } catch (err) {
    console.error('Token issue error:', err);
    res.status(500).json({ error: 'Failed to generate download token' });
  }
});

// Stream a file using a short-lived token — no Authorization header required.
// Used by the frontend to trigger native browser downloads for any file size.
app.get('/api/files/:filename/download', async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;
  const rawToken = req.query.token;

  if (!rawToken) return res.status(401).json({ error: 'Token required' });

  const tokenData = downloadTokens.get(rawToken);
  if (
    !tokenData ||
    tokenData.fileName !== fileName ||
    tokenData.expiresAt < Date.now()
  ) {
    downloadTokens.delete(rawToken);
    return res.status(401).json({ error: 'Invalid or expired download token' });
  }
  // Token stays valid until TTL — allows multiple Range requests (video seeking, resumable downloads)

  try {
    const result = await pool.query(
      `SELECT * FROM hub_files WHERE file_name = $1 AND ${FILE_ACCESS_CONDITION} LIMIT 1`,
      [fileName, tokenData.userId],
    );
    if (!result.rows[0])
      return res.status(404).json({ error: 'File not found' });
    const file = result.rows[0];
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    const mimeType = file.mime_type || 'application/octet-stream';
    const totalSize = file.size_bytes ? parseInt(file.size_bytes, 10) : null;

    res.setHeader('Content-Type', mimeType);
    // "attachment" forces the browser to download rather than display
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${sanitizeFilename(file.file_name)}"`,
    );
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, no-store');
    res.socket.setTimeout(0);

    const rangeHeader = req.headers['range'];
    if (rangeHeader && totalSize) {
      const [unit, rangeStr] = rangeHeader.split('=');
      if (unit !== 'bytes' || !rangeStr) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const [startStr, endStr] = rangeStr.split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : totalSize - 1;
      if (isNaN(start) || isNaN(end) || start > end || end >= totalSize) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', chunkSize);
      const stream = await minioClient.getPartialObject(
        STORAGE_BUCKET,
        file.file_key,
        start,
        chunkSize,
      );
      stream.pipe(res);
    } else {
      if (totalSize) res.setHeader('Content-Length', totalSize);
      const stream = await minioClient.getObject(STORAGE_BUCKET, file.file_key);
      stream.pipe(res);
    }
  } catch (err) {
    console.error('Token download error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Download failed' });
  }
});

// Delete file
app.delete('/api/files/:filename', authenticate, async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;

  try {
    const result = await pool.query(
      `DELETE FROM hub_files WHERE file_name = $1 AND owner_id = $2 RETURNING file_key`,
      [fileName, req.user.id],
    );

    if (!result.rows[0])
      return res.status(404).json({ error: 'File not found' });

    if (minioClient) {
      // The DB row above is already gone regardless of what happens here —
      // deliberately, so a storage-layer hiccup can never leave a file stuck
      // undeletable in the UI. But that means a failure here orphans the
      // actual bytes in MinIO with nothing left to point at them, so it must
      // be logged (not swallowed) or that orphan is invisible forever. Seen
      // in practice as a transient EACCES/"permission denied" on the
      // Windows-bind-mounted storage volume (H:\citinet-hub\data\storage) —
      // minio-js retries once automatically and usually clears it, but a
      // repeat here is a real leak worth investigating on the host.
      await minioClient
        .removeObject(STORAGE_BUCKET, result.rows[0].file_key)
        .catch(err => console.error(`MinIO removeObject failed for ${fileName} (${result.rows[0].file_key}):`, err));
    }
    publicFileCache.delete(fileName);
    res.sendStatus(204);
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// Bulk delete — the mass-upload counterpart. A DELETE request can't reliably
// carry a JSON body through every proxy/client, so this takes the filename
// list as a POST body instead. Same ownership rule and MinIO-then-cache
// cleanup as the single-file route above, just looped, with the same
// per-item success/failure split the batch upload route already returns.
app.post('/api/files/bulk-delete', authenticate, async (req, res) => {
  const fileNames = Array.isArray(req.body?.file_names) ? req.body.file_names : null;
  if (!fileNames || !fileNames.length)
    return res.status(400).json({ error: 'file_names must be a non-empty array' });

  try {
    const results = await Promise.all(fileNames.map(async (fileName) => {
      try {
        const result = await pool.query(
          `DELETE FROM hub_files WHERE file_name = $1 AND owner_id = $2 RETURNING file_key`,
          [fileName, req.user.id],
        );
        if (!result.rows[0]) return { error: 'File not found', file_name: fileName };

        if (minioClient) {
          // See the single-file DELETE route's comment above — same
          // orphan-if-swallowed risk, same fix.
          await minioClient
            .removeObject(STORAGE_BUCKET, result.rows[0].file_key)
            .catch(err => console.error(`MinIO removeObject failed for ${fileName} (${result.rows[0].file_key}):`, err));
        }
        publicFileCache.delete(fileName);
        return { file_name: fileName };
      } catch (err) {
        console.error('Bulk delete item error:', err);
        return { error: 'Delete failed', file_name: fileName };
      }
    }));

    const successes = results.filter((r) => !r.error).map((r) => r.file_name);
    const failures = results.filter((r) => r.error);
    res.json({ deleted: successes, failures: failures.length ? failures : undefined });
  } catch (err) {
    console.error('Bulk delete error:', err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// Update a file — visibility and/or folder placement, independently or together.
// visibility (three tiers): private | hub | web
//   private: is_public=false, web_public=false  (owner only)
//   hub:     is_public=true,  web_public=false  (hub members, auth required)
//   web:     is_public=true,  web_public=true   (anyone with the link, no auth)
// This is THE explicit "share with hub" gesture, so it's also the one place
// (besides an intentional resource/project attach) allowed to flip
// shared_to_library — the flag that actually gates hub-wide visibility in the
// Files library, independent of is_public (see GET /api/files above).
// folder_id: the folder to move this file into, or null to move it to the
// root of the Files dashboard. Keyed by file_name (not id) like every other
// file route in this file — a UUID-keyed route would collide with this same
// path pattern, and the frontend already addresses files by name everywhere.
app.patch('/api/files/:filename', authenticate, async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;
  const { visibility, folder_id } = req.body;

  if (visibility === undefined && folder_id === undefined) {
    return res.status(400).json({ error: 'Nothing to update' });
  }
  if (visibility !== undefined && !['private', 'hub', 'web'].includes(visibility)) {
    return res
      .status(400)
      .json({ error: 'visibility must be private, hub, or web' });
  }

  const sets = [];
  const values = [];
  let i = 1;
  if (visibility !== undefined) {
    sets.push(`is_public = $${i++}`, `web_public = $${i++}`, `shared_to_library = $${i++}`);
    values.push(visibility !== 'private', visibility === 'web', visibility !== 'private');
  }
  if (folder_id !== undefined) {
    sets.push(`folder_id = $${i++}`);
    values.push(folder_id || null);
  }
  values.push(fileName, req.user.id);

  try {
    const result = await pool.query(
      `UPDATE hub_files SET ${sets.join(', ')}
       WHERE file_name = $${i++} AND owner_id = $${i++}
       RETURNING id, folder_id, is_public, web_public`,
      values,
    );

    if (!result.rows[0])
      return res.status(404).json({ error: 'File not found' });
    publicFileCache.delete(fileName);
    res.json({ success: true, ...result.rows[0] });
  } catch (err) {
    console.error('Patch error:', err);
    res.status(500).json({ error: 'Update failed' });
  }
});

// ── Folder routes ────────────────────────────────────────
// GET   /api/folders?parent_id=<uuid>  — child folders of that parent visible
//                                         to the caller (own + hub-shared),
//                                         or of the dashboard root when omitted
// POST  /api/folders                   — create a folder (optionally nested,
//                                         private by default)
// PATCH /api/folders/:id               — share/unshare a folder you own
app.get('/api/folders', authenticate, async (req, res) => {
  try {
    const parentId = req.query.parent_id && req.query.parent_id !== 'null' ? req.query.parent_id : null;
    const result = await pool.query(
      `SELECT f.id, f.name, f.color, f.parent_folder_id, f.owner_id, f.is_public, f.created_at, f.updated_at,
              (SELECT COUNT(*) FROM hub_files hf
               WHERE hf.folder_id = f.id AND (hf.owner_id = $2 OR hf.is_public = true)) AS file_count
       FROM hub_folders f
       WHERE f.space_id IS NULL AND f.parent_folder_id IS NOT DISTINCT FROM $1
         AND (f.owner_id = $2 OR f.is_public = true)
       ORDER BY f.name ASC`,
      [parentId, req.user.id],
    );
    res.json({ folders: result.rows.map(r => ({ ...r, file_count: Number(r.file_count) })) });
  } catch (err) {
    console.error('List folders error:', err);
    res.status(500).json({ error: 'Failed to list folders' });
  }
});

app.post('/api/folders', authenticate, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 200);
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    const color = String(req.body?.color || 'amber').slice(0, 20);
    const parentFolderId = req.body?.parent_folder_id || null;
    const isPublic = req.body?.is_public === true;

    if (parentFolderId) {
      const parentCheck = await pool.query(`SELECT id FROM hub_folders WHERE id = $1`, [parentFolderId]);
      if (!parentCheck.rows[0]) return res.status(400).json({ error: 'Parent folder not found' });
    }

    const result = await pool.query(
      `INSERT INTO hub_folders (name, color, parent_folder_id, owner_id, is_public)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, color, parent_folder_id, owner_id, is_public, created_at, updated_at`,
      [name, color, parentFolderId, req.user.id, isPublic],
    );
    res.json({ ...result.rows[0], file_count: 0 });
  } catch (err) {
    console.error('Create folder error:', err);
    res.status(500).json({ error: 'Failed to create folder' });
  }
});

// Owner-only: currently just the private/hub-shared toggle. Renaming/color
// aren't exposed yet — no client needs them — but this is the route to
// extend if that changes.
app.patch('/api/folders/:id', authenticate, async (req, res) => {
  try {
    if (req.body?.is_public === undefined) {
      return res.status(400).json({ error: 'Nothing to update' });
    }
    const isPublic = req.body.is_public === true;
    const result = await pool.query(
      `UPDATE hub_folders SET is_public = $1, updated_at = NOW()
       WHERE id = $2 AND owner_id = $3
       RETURNING id, name, color, parent_folder_id, owner_id, is_public, created_at, updated_at`,
      [isPublic, req.params.id, req.user.id],
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Folder not found' });
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Update folder error:', err);
    res.status(500).json({ error: 'Failed to update folder' });
  }
});

// ── Comms (calls, broadcasts, rooms) ──────────────────────
app.use('/api/comms', createCommsRouter({ pool, authenticate, express }));
registerCallEventHistoryRoute(app, pool, authenticate);
app.use('/api/me/export', createAccountExportRouter({ pool, authenticate, express }));
const stackHealth = createStackHealth({ pool, authenticate, express, sidecarUrl: ADMIN_SIDECAR_URL, sidecarToken: ADMIN_SIDECAR_TOKEN, announceRestart: require('./registryHeartbeat').announceRestart });
app.use('/api/internal', stackHealth.internal);
app.use('/api/admin/stack', stackHealth.admin);
const opsSettings = createOpsSettings({ pool, authenticate, express, sidecarToken: ADMIN_SIDECAR_TOKEN });
app.use('/api/admin/ops', opsSettings.admin);
// Opt-in plain-http local-network access (<slug>.local) -- see caddyConfig.js
app.use('/api/admin/lan-access', createLanAccessRouter({ authenticate, express }));
app.use('/api/internal', opsSettings.internal);
app.use('/api/tools', createHubToolsRouter({ express }));
// Hub-hosted static apps (admin upload, public serve). Must stay above the SPA fallback.
const hubApps = createHubApps({ pool, authenticate, express, getMinio: () => minioClient, bucket: STORAGE_BUCKET });
app.use('/api/admin/hub-apps', hubApps.admin);
app.use('/api/hub-apps', hubApps.member);
app.use('/apps', hubApps.serve);
// Knowledge Vault: portable offline reference content (own tables + knowledge/ MinIO prefix, never Files).
const knowledgeVault = createKnowledgeVault({ pool, authenticate, express, getMinio: () => minioClient, bucket: STORAGE_BUCKET });
// One-click content packs (download Kiwix archives directly). Mounted first: more specific path.
const knowledgePacks = createKnowledgePacks({ pool, authenticate, express, vault: knowledgeVault });
app.use('/api/admin/knowledge/packs', knowledgePacks.admin);
app.use('/api/admin/knowledge', knowledgeVault.admin);
app.use('/api/knowledge/f', knowledgeVault.serve); // capability URLs, no auth header (must precede member)
app.use('/api/knowledge/k', knowledgeVault.archive); // same, for archive (.zim) pages via the kiwix proxy
app.use('/api/knowledge', knowledgeVault.member);
const externalFeeds = createExternalFeeds({ pool, authenticate, express, ollamaUrl: OLLAMA_URL });
app.use('/api/external', externalFeeds.member);
app.use('/api/admin/external-sources', externalFeeds.admin);

// ── Notifications ─────────────────────────────────────────

const FEATURE_TYPES = { feed: ['reply', 'like'], messages: ['message', 'message_reaction'], hub_management: ['join_request'] };

// Get unread counts grouped by feature
app.get('/api/notifications/counts', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT type, COUNT(*) AS count FROM hub_notifications
       WHERE user_id = $1 AND read = false
       GROUP BY type`,
      [req.user.id],
    );
    const counts = Object.fromEntries(Object.keys(FEATURE_TYPES).map((k) => [k, 0]));
    for (const row of result.rows) {
      for (const [feature, types] of Object.entries(FEATURE_TYPES)) {
        if (types.includes(row.type)) counts[feature] += parseInt(row.count, 10);
      }
    }
    res.json(counts);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch notification counts' });
  }
});

// List individual unread notifications (used for deep-linking on badge tap)
//
// post_category/pin_category: the referenced content's own category, e.g.
// 'EVENT' or 'DISCUSSION' for a post, so the client can say "replied to your
// event" instead of a generic "your post" — one conditional LEFT JOIN per
// content type ref_id can point at, not a per-row fetch (this list is
// unbounded per client — see docs/list-virtualization-sop.md's own warning
// against exactly that shape of bug). The join's ON clause guards by n.type
// so it only ever matches the table ref_id actually refers to for that row;
// every other row gets NULL here, same as an unmatched LEFT JOIN always does.
app.get('/api/notifications/unread', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT n.id, n.type, n.actor_id, n.ref_id, n.created_at,
              u.username AS actor_username,
              p.category AS post_category,
              pin.category AS pin_category
       FROM hub_notifications n
       LEFT JOIN hub_users u ON u.id = n.actor_id
       LEFT JOIN hub_posts p ON n.type IN ('reply', 'like') AND p.id::text = n.ref_id
       LEFT JOIN hub_atlas_pins pin ON n.type = 'pin_reply' AND pin.id::text = n.ref_id
       WHERE n.user_id = $1 AND n.read = false
       ORDER BY n.created_at DESC
       LIMIT 50`,
      [req.user.id],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

// Mark all notifications for a feature as read
app.post('/api/notifications/mark-read', authenticate, async (req, res) => {
  const { feature } = req.body || {};
  const types = FEATURE_TYPES[feature];
  if (!types) return res.status(400).json({ error: 'Invalid feature' });
  try {
    await pool.query(
      `UPDATE hub_notifications SET read = true
       WHERE user_id = $1 AND type = ANY($2::text[]) AND read = false`,
      [req.user.id, types],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notifications read' });
  }
});

// Mark exactly one notification read, by its own primary key. Neither of
// the two routes above can target a single row in every case: mark-read is
// scoped to FEATURE_TYPES (which only covers 'reply'/'message'/'join_request'
// — 'space_invite', 'initiative_invite', 'account_approved' aren't wired
// into any feature bucket), and mark-read-by-ref requires a truthy ref_id
// ('account_approved' always inserts ref_id NULL). Added for the mobile
// notifications screen, which needs to dismiss any single notification
// uniformly regardless of type. Scoped to user_id so one user can never
// mark another's notification read.
app.post('/api/notifications/:id/read', authenticate, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      `UPDATE hub_notifications SET read = true WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Notification not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark notification read' });
  }
});

// Mark notifications for a specific conversation, post, or initiative as
// read — optionally scoped to one `type`. Several distinct notification
// types can share the same ref_id (a conversation id carries both 'message'
// and 'message_reaction'; an initiative id carries 'note_reply',
// 'update_comment', and 'initiative_invite') and are meant to be tracked
// independently — e.g. opening a conversation to read new messages
// shouldn't silently also dismiss an unrelated reaction notification for
// that same conversation nobody has looked at yet. Omitting `type` keeps
// the old "clear everything for this ref_id" behavior for callers that
// genuinely want that (there are none left server-side, but nothing forces
// every caller to pass it).
app.post(
  '/api/notifications/mark-read-by-ref',
  authenticate,
  async (req, res) => {
    const { ref_id, type } = req.body || {};
    if (!ref_id) return res.status(400).json({ error: 'ref_id required' });
    try {
      await pool.query(
        type
          ? `UPDATE hub_notifications SET read = true
             WHERE user_id = $1 AND ref_id = $2 AND type = $3 AND read = false`
          : `UPDATE hub_notifications SET read = true
             WHERE user_id = $1 AND ref_id = $2 AND read = false`,
        type ? [req.user.id, String(ref_id), String(type)] : [req.user.id, String(ref_id)],
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: 'Failed to mark notification read' });
    }
  },
);

// ── Open Graph metadata proxy ─────────────────────────────
// Fetches OG tags server-side so the editor can show link preview cards
// without running into CORS or mixed-content issues from the browser.
app.get('/api/public/og', async (req, res) => {
  const { url } = req.query;
  if (!url || typeof url !== 'string') {
    return res.status(400).json({ error: 'url parameter required' });
  }
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return res.status(400).json({ error: 'Only http/https URLs supported' });
    }
  } catch {
    return res.status(400).json({ error: 'Invalid URL' });
  }
  try {
    const { default: ogs } = await import('open-graph-scraper');
    const { result } = await ogs({ url, timeout: 5000 });
    if (!result.success)
      return res.status(404).json({ error: 'Could not fetch metadata' });
    res.json({
      url: result.ogUrl || url,
      title: result.ogTitle || result.twitterTitle || '',
      description: result.ogDescription || result.twitterDescription || '',
      image: result.ogImage?.[0]?.url || result.twitterImage?.[0]?.url || null,
      site_name: result.ogSiteName || '',
      type: result.ogType || 'website',
    });
  } catch (err) {
    console.error('OG fetch error:', err);
    res.status(500).json({ error: 'Failed to fetch metadata' });
  }
});

// ── Public file serving (for post images) ────────────────

// Serves files marked is_public=true without auth — needed so <img> tags work in the feed.
// Supports HTTP Range requests so browsers can stream video without downloading the whole file.
app.get('/api/public/files/:filename', async (req, res) => {
  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;
  try {
    let file;
    const cached = publicFileCache.get(fileName);
    if (cached && Date.now() - cached.cachedAt < PUBLIC_FILE_CACHE_TTL) {
      file = cached.row;
    } else {
      const result = await pool.query(
        `SELECT * FROM hub_files WHERE file_name = $1 AND (is_public = true OR web_public = true) LIMIT 1`,
        [fileName],
      );
      if (!result.rows[0])
        return res.status(404).json({ error: 'File not found' });
      file = result.rows[0];
      publicFileCache.set(fileName, { row: file, cachedAt: Date.now() });
    }
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    // This route only ever serves plaintext content (is_public/web_public
    // rows are never client-side encrypted, see hub_files privacy design),
    // so a thumbnail request needs no encryption check, just a mime check.
    let fileKey = file.file_key;
    let mimeType = file.mime_type;
    let sizeBytes = file.size_bytes;
    const wantsThumb = req.query.thumb === '1' && String(file.mime_type || '').startsWith('image/');
    if (wantsThumb) {
      try {
        fileKey = await getOrCreateThumbnailKey(file.file_key);
        mimeType = 'image/jpeg';
        sizeBytes = (await minioClient.statObject(STORAGE_BUCKET, fileKey)).size;
      } catch (err) {
        console.error('Thumbnail generation failed, serving original:', err);
        fileKey = file.file_key;
        mimeType = file.mime_type;
        sizeBytes = file.size_bytes;
      }
    }

    const { contentType, disposition } = getSafeInlineContentType(mimeType);
    const totalSize = sizeBytes ? parseInt(sizeBytes, 10) : null;

    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${sanitizeFilename(file.file_name)}"`,
    );
    res.setHeader('Accept-Ranges', 'bytes');
    // A year, not a day — file_key is a random UUID minted fresh per upload
    // (never reused for different content; a post's media never gets edited
    // in place, only replaced with a new file), so this really is the
    // `immutable` case, not just "usually doesn't change." Public feed
    // images/videos are the main beneficiary — see hub-media.tsx's own note
    // on why this route (not the token/download one) is what post media
    // should be fetched through in the first place.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    // A video player fetches a non-faststart MP4 in (at least) two bites: a
    // Range request for the tail to read the moov atom (duration/codec —
    // which is why a stuck player still shows a correct duration), then
    // separate Range requests for the actual frame data as it buffers. If
    // the connection sits idle between those, Node's default socket timeout
    // can cut it before the second fetch ever happens, leaving playback
    // stuck at a known duration but zero decoded frames. The token/download
    // route already disables this for exactly this reason; this route
    // needs the same treatment now that post media (video included) is
    // served through it.
    res.socket.setTimeout(0);

    const rangeHeader = req.headers['range'];
    if (rangeHeader && totalSize) {
      const [unit, rangeStr] = rangeHeader.split('=');
      if (unit !== 'bytes' || !rangeStr) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const [startStr, endStr] = rangeStr.split('-');
      const start = parseInt(startStr, 10);
      const end = endStr ? parseInt(endStr, 10) : totalSize - 1;
      if (isNaN(start) || isNaN(end) || start > end || end >= totalSize) {
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', chunkSize);
      const stream = await minioClient.getPartialObject(
        STORAGE_BUCKET,
        fileKey,
        start,
        chunkSize,
      );
      stream.pipe(res);
    } else {
      if (totalSize) res.setHeader('Content-Length', totalSize);
      const stream = await minioClient.getObject(STORAGE_BUCKET, fileKey);
      stream.pipe(res);
    }
  } catch (err) {
    console.error('Public file error:', err);
    res.status(500).json({ error: 'Failed to load file' });
  }
});

// GET /api/spaces/:slug/files/:filename — serve a space-scoped file (auth + membership required)
// Accepts token via Authorization header OR ?token= query param (needed for <img>/<video> src tags)
app.get('/api/spaces/:slug/files/:filename', async (req, res) => {
  const rawToken =
    (req.headers.authorization || '').replace(/^Bearer /i, '').trim() ||
    (req.query.token || '').trim();
  if (!rawToken)
    return res.status(401).json({ error: 'Authorization required' });

  const { rows: authRows } = await pool.query(
    `SELECT u.id FROM hub_sessions s JOIN hub_users u ON s.user_id = u.id
     WHERE s.token = $1 AND s.expires_at > NOW()`,
    [rawToken],
  );
  if (!authRows[0])
    return res.status(401).json({ error: 'Invalid or expired token' });
  const userId = authRows[0].id;

  // req.params.filename is already URL-decoded by Express's router before
  // handlers ever see it — decoding it again here corrupts any name
  // containing a literal '%' or a real space/etc. (a %XX sequence gets
  // unescaped a second time). That double-decode is what made an upload
  // whose name needed percent-encoding at the multipart layer (e.g. one
  // with a space, as produced by React Native's FormData) permanently
  // 404 on every route keyed by file_name, including delete — the row's
  // stored name never matched the re-decoded lookup value. Fixed 2026-09-16.
  const fileName = req.params.filename;
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rows: memRows } = await pool.query(
      `SELECT status FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
      [spaceRows[0].id, userId],
    );
    if (!memRows[0] || memRows[0].status !== 'active')
      return res.status(403).json({ error: 'Members only' });

    const { rows } = await pool.query(
      `SELECT * FROM hub_files WHERE file_name = $1 AND space_id = $2 LIMIT 1`,
      [fileName, spaceRows[0].id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'File not found' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });
    const file = rows[0];
    const { contentType, disposition } = getSafeInlineContentType(file.mime_type);
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${sanitizeFilename(file.file_name)}"`,
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (file.size_bytes) res.setHeader('Content-Length', file.size_bytes);
    const stream = await minioClient.getObject(STORAGE_BUCKET, file.file_key);
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/:slug/banner — serve space banner image
app.get('/api/spaces/:slug/banner', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, banner_image_file_name FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!rows[0]?.banner_image_file_name)
      return res.status(404).json({ error: 'No banner' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });
    const fileKey = `space-banners/${rows[0].id}/${rows[0].banner_image_file_name}`;
    const stream = await minioClient.getObject(STORAGE_BUCKET, fileKey);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Post routes ───────────────────────────────────────────

const POST_CATEGORIES = [
  'DISCUSSION',
  'ANNOUNCEMENT',
  'PROJECT',
  'REQUEST',
  'EVENT',
  'POLL',
];

// Attaches a nested `poll` object to POLL-category rows from a posts query that
// joined hub_post_polls (aliased poll_options/poll_closes_at/poll_closed/
// poll_request_id/poll_quorum_pct/poll_pass_pct/poll_request_problem). Batch-
// fetches votes for just the POLL rows in the result set — same computation the
// old GET /api/polls did per-row (computePollOutcome, defined further down but
// hoisted), just attached to posts now instead of a separate array.
function stripPollColumns(row) {
  const { poll_options, poll_closes_at, poll_closed, poll_request_id, poll_quorum_pct, poll_pass_pct, poll_request_problem, ...rest } = row;
  return rest;
}
async function attachPollData(rows, userId) {
  const pollRows = rows.filter((r) => r.poll_options != null);
  if (pollRows.length === 0) return rows.map((r) => stripPollColumns(r));

  const pollIds = pollRows.map((r) => r.id);
  const [{ rows: allVotes }, { rows: members }] = await Promise.all([
    pool.query(`SELECT post_id, option_index, voter_id FROM hub_post_poll_votes WHERE post_id = ANY($1)`, [pollIds]),
    pool.query(`SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved'`),
  ]);
  const memberCount = parseInt(members[0].c, 10);

  return rows.map((r) => {
    if (r.poll_options == null) return stripPollColumns(r);
    const votes = allVotes.filter((v) => v.post_id === r.id);
    const vote_counts = Array.from(
      { length: r.poll_options.length },
      (_, i) => votes.filter((v) => v.option_index === i).length,
    );
    const myVote = votes.find((v) => v.voter_id === userId);
    const isClosed = r.poll_closed || (r.poll_closes_at && new Date(r.poll_closes_at) < new Date());
    const passed = isClosed
      ? computePollOutcome(vote_counts, votes.length, memberCount, r.poll_quorum_pct, r.poll_pass_pct)
      : null;
    const clean = stripPollColumns(r);
    clean.poll = {
      options: r.poll_options,
      closes_at: r.poll_closes_at,
      closed: r.poll_closed,
      request_id: r.poll_request_id,
      request_problem: r.poll_request_problem,
      quorum_pct: r.poll_quorum_pct,
      pass_pct: r.poll_pass_pct,
      vote_counts,
      total_votes: votes.length,
      member_count: memberCount,
      my_vote: myVote != null ? myVote.option_index : null,
      passed,
    };
    return clean;
  });
}

// List posts — chronological, newest first, optional category filter
app.get('/api/posts', authenticate, async (req, res) => {
  // 20 by default now (was 50) — this is a page size for infinite scroll,
  // not "fetch the whole feed" anymore; a caller wanting a bigger one-shot
  // batch (Home's dashboard preview, Discover) can still ask via ?limit=.
  const lim = Math.min(parseInt(req.query.limit) || 20, 100);
  const cat = (req.query.category || '').toUpperCase();

  try {
    const params = [];
    const where =
      cat && POST_CATEGORIES.includes(cat)
        ? (params.push(cat), `WHERE p.category = $${params.length}`)
        : '';

    // Main feed: posts with no space_id, OR space posts shared to feed
    const spaceClause = `(p.space_id IS NULL OR p.shared_to_feed = TRUE)`;
    // Private posts are only visible to their author
    const visClause = `(p.visibility != 'private' OR p.author_id = $${params.length + 1})`;
    params.push(req.user.id);
    const myUserIdParam = params.length;
    const blockClause = blockedPairClause('p.author_id', myUserIdParam);

    // Sorted unseen-first, newest-first within each group — EXISTS against
    // hub_post_views (the same per-viewer table view_count already counts)
    // is the authoritative "has this user seen this post" signal; a client-
    // side approximation can't know about a post it hasn't paginated into
    // yet, which was exactly the gap this replaces (see the "does this make
    // logical sense" conversation this came out of — unseen-first only
    // worked within whatever page was already fetched, not the whole hub).
    // Your own posts count as already seen: "unread first" is about what
    // other people posted that you haven't opened, so your own never jump
    // the queue ahead of them (they stay in the feed, newest-first, with
    // the seen group). The same expression drives the cursor below, so
    // paging stays consistent with the ordering.
    const myViewedExpr = `(p.author_id = $${myUserIdParam} OR EXISTS(SELECT 1 FROM hub_post_views v WHERE v.post_id = p.id AND v.user_id = $${myUserIdParam}))`;

    // Popularity ranking, per post type, applied inside the unseen/seen
    // groups of the default ("unread first") order. Metrics are compared
    // strictly in priority order (most first, ties fall through to the next):
    //   EVENT  : going (RSVPs), likes, comments
    //   POLL   : votes, likes, comments
    //   others : likes, comments, views
    // A "fresh" band (posted in the last 7 days) sorts ahead of older posts
    // so a brand-new post isn't buried under old posts that have simply had
    // longer to collect likes. Deterministic and explainable: no hidden
    // weights, no decay formula. ?order=newest ignores all of this.
    const likesE = `(SELECT COUNT(*) FROM hub_post_likes l2 WHERE l2.post_id = p.id)`;
    const repliesE = `(SELECT COUNT(*) FROM hub_post_replies r2 WHERE r2.post_id = p.id)`;
    const viewsE = `(SELECT COUNT(*) FROM hub_post_views v2 WHERE v2.post_id = p.id)`;
    const rsvpsE = `(SELECT COUNT(*) FROM hub_event_rsvps e2 WHERE e2.post_id = p.id)`;
    const votesE = `(SELECT COUNT(*) FROM hub_post_poll_votes pv2 WHERE pv2.post_id = p.id)`;
    const freshExpr = `(CASE WHEN p.created_at > NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END)`;
    const m1Expr = `(CASE p.category WHEN 'EVENT' THEN ${rsvpsE} WHEN 'POLL' THEN ${votesE} ELSE ${likesE} END)::int`;
    const m2Expr = `(CASE WHEN p.category IN ('EVENT','POLL') THEN ${likesE} ELSE ${repliesE} END)::int`;
    const m3Expr = `(CASE WHEN p.category IN ('EVENT','POLL') THEN ${repliesE} ELSE ${viewsE} END)::int`;

    // Keyset ("seek") pagination, not OFFSET — a client passes back the key
    // values of the last post it already has and gets whatever comes after it
    // in the same ORDER BY. Stays correct under concurrent inserts and doesn't
    // slow down paging deep into a hub's history. The client sends the values
    // the post had when it was fetched (rank_* fields on each post), so the
    // position is stable even if that post's counts have since moved.
    // "After" for each key in ORDER BY order is: this key beyond the cursor's,
    // OR all earlier keys equal and this one beyond. id is the final
    // tiebreaker (bulk-imported/same-millisecond posts).
    // ?order=newest skips unread-first and popularity: plain created_at DESC, id DESC.
    const newestFirst = req.query.order === 'newest';
    let cursorClause = '';
    if (newestFirst && req.query.before_created_at && req.query.before_id) {
      params.push(req.query.before_created_at, req.query.before_id);
      const createdAtParam = params.length - 1;
      const idParam = params.length;
      cursorClause = ` AND (p.created_at < $${createdAtParam} OR (p.created_at = $${createdAtParam} AND p.id < $${idParam}))`;
    } else if (req.query.before_viewed !== undefined && req.query.before_created_at && req.query.before_id) {
      const int = (v) => Math.max(0, parseInt(v, 10) || 0);
      const keys = [
        { expr: myViewedExpr, val: req.query.before_viewed === 'true', cmp: '>' },   // unseen (false) first
        { expr: freshExpr,    val: int(req.query.before_fresh), cmp: '<' },
        { expr: m1Expr,       val: int(req.query.before_m1),    cmp: '<' },
        { expr: m2Expr,       val: int(req.query.before_m2),    cmp: '<' },
        { expr: m3Expr,       val: int(req.query.before_m3),    cmp: '<' },
        { expr: 'p.created_at', val: req.query.before_created_at, cmp: '<' },
        { expr: 'p.id',         val: req.query.before_id,         cmp: '<' },
      ];
      const ps = keys.map(k => { params.push(k.val); return `$${params.length}`; });
      const branches = keys.map((k, i) => {
        const eq = keys.slice(0, i).map((e, j) => `${e.expr} = ${ps[j]}`);
        return `(${[...eq, `${k.expr} ${k.cmp} ${ps[i]}`].join(' AND ')})`;
      });
      cursorClause = ` AND (${branches.join(' OR ')})`;
    }

    const combinedWhere = where
      ? `${where} AND ${spaceClause} AND ${visClause} AND ${blockClause}${cursorClause}`
      : `WHERE ${spaceClause} AND ${visClause} AND ${blockClause}${cursorClause}`;

    const { rows } = await pool.query(
      `SELECT p.id, p.category, p.title, p.body, p.created_at, p.updated_at,
              p.space_id, p.shared_to_feed, p.event_date, p.event_location, p.event_lat, p.event_lng, p.visibility,
              u.id AS author_id, u.username AS author_username,
              f.file_name AS media_file_name,
              s.name AS space_name, s.slug AS space_slug,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
              (SELECT COUNT(*) FROM hub_event_rsvps er WHERE er.post_id = p.id)::int AS rsvp_count,
              EXISTS(SELECT 1 FROM hub_event_rsvps er WHERE er.post_id = p.id AND er.user_id = $${myUserIdParam}) AS my_rsvp,
              (SELECT COUNT(*) FROM hub_post_likes l WHERE l.post_id = p.id)::int AS like_count,
              EXISTS(SELECT 1 FROM hub_post_likes l WHERE l.post_id = p.id AND l.user_id = $${myUserIdParam}) AS my_liked,
              (SELECT COUNT(*) FROM hub_post_views v WHERE v.post_id = p.id)::int AS view_count,
              ${myViewedExpr} AS my_viewed,
              ${freshExpr} AS rank_fresh, ${m1Expr} AS rank_m1, ${m2Expr} AS rank_m2, ${m3Expr} AS rank_m3,
              pp.options AS poll_options, pp.closes_at AS poll_closes_at, pp.closed AS poll_closed,
              pp.request_id AS poll_request_id, pp.quorum_pct AS poll_quorum_pct, pp.pass_pct AS poll_pass_pct,
              rq.problem AS poll_request_problem
       FROM hub_posts p
       LEFT JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       LEFT JOIN hub_spaces s ON s.id = p.space_id
       LEFT JOIN hub_post_polls pp ON pp.post_id = p.id
       LEFT JOIN hub_requests rq ON rq.id = pp.request_id
       ${combinedWhere}
       ORDER BY ${newestFirst ? '' : `${myViewedExpr} ASC, ${freshExpr} DESC, ${m1Expr} DESC, ${m2Expr} DESC, ${m3Expr} DESC, `}p.created_at DESC, p.id DESC
       LIMIT $${params.length + 1}`,
      [...params, lim],
    );
    res.json({
      posts: await attachPollData(rows, req.user.id),
      // A cheap heuristic (a full page came back), not an extra COUNT query —
      // matches the limit the client asked for, so the client stops paging
      // one request early rather than firing a guaranteed-empty last page.
      hasMore: rows.length === lim,
    });
  } catch (err) {
    console.error('List posts error:', err);
    res.status(500).json({ error: 'Failed to list posts' });
  }
});

// Per-category post counts for the Feed's filter pills — the whole feed the
// caller can see (same space/visibility/block rules as GET /api/posts), not
// just whatever page the client has loaded. Registered before /api/posts/:id.
app.get('/api/posts/counts', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.category, COUNT(*)::int AS n
         FROM hub_posts p
        WHERE (p.space_id IS NULL OR p.shared_to_feed = TRUE)
          AND (p.visibility != 'private' OR p.author_id = $1)
          AND ${blockedPairClause('p.author_id', 1)}
        GROUP BY p.category`,
      [req.user.id],
    );
    const counts = {};
    let total = 0;
    for (const r of rows) { counts[r.category] = r.n; total += r.n; }
    res.json({ counts, total });
  } catch (err) {
    console.error('Post counts error:', err);
    res.status(500).json({ error: 'Failed to count posts' });
  }
});

// ── Unified search ──────────────────────────────────────────
// Real relevance-ranked search across everything this hub's own Postgres
// holds (posts, members, local spaces, and — mod-only — requests). Initiatives,
// other hubs, and toolkit resources are proxied/external/static data with no
// local table to index; they stay client-side filtered on the frontend.
const SEARCH_FTS_WEIGHT_VEC = "'{0.25,0.5,0.75,1.0}'::float4[]"; // D,C,B,A -> A:B:C:D = 100:75:50:25

app.get('/api/search', authenticate, async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);

  if (q.length < 2) {
    return res.json({ query: q, results: { posts: [], members: [], spaces: [], requests: [] } });
  }

  try {
    const canSeeRequests = isMod(req.user);

    // Full-text search AND-matches every word in the query against the document's
    // lexemes, so "tom anderson" (two lexemes) never matches a username stored as
    // one word, "tomanderson" (one lexeme) -- and vice versa. People search this by
    // name far more than any other field, so members also get a pg_trgm similarity
    // fallback against the whitespace-normalized name -- it closes that gap and, as
    // a bonus, tolerates typos and partial/prefix words too (e.g. "ander" while
    // still typing "anderson"), not just the spacing difference.
    const normalizedNameNeedle = q.toLowerCase().replace(/\s+/g, '');
    // strict_word_similarity (word-boundary-aware) separates real fuzzy matches from
    // coincidental substrings far better than plain word_similarity -- tuned against
    // this hub's live data: true matches (exact/typo/partial-word) score 0.2-1.0,
    // while the closest unrelated-name coincidence tops out at 0.174. 0.18 sits
    // just above that, on real observed data rather than a guessed default.
    const NAME_SIMILARITY_THRESHOLD = 0.18;

    const postsSql = `
      SELECT p.id, p.category, p.title, p.body, p.created_at, p.updated_at,
             p.space_id, p.shared_to_feed, p.event_date, p.event_location, p.event_lat, p.event_lng, p.visibility,
             u.id AS author_id, u.username AS author_username, u.role AS author_role, u.is_admin AS author_is_admin,
             f.file_name AS media_file_name,
             s.name AS space_name, s.slug AS space_slug,
             (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
             (SELECT COUNT(*) FROM hub_post_likes l WHERE l.post_id = p.id)::int AS like_count,
             EXISTS(SELECT 1 FROM hub_post_likes l WHERE l.post_id = p.id AND l.user_id = $2) AS my_liked,
             pp.options AS poll_options, pp.closes_at AS poll_closes_at, pp.closed AS poll_closed,
             pp.request_id AS poll_request_id, pp.quorum_pct AS poll_quorum_pct, pp.pass_pct AS poll_pass_pct,
             rq.problem AS poll_request_problem,
             ts_rank_cd(${SEARCH_FTS_WEIGHT_VEC},
               setweight(to_tsvector('english', coalesce(p.title,'')), 'A') ||
               setweight(to_tsvector('english', coalesce(p.body,'')),  'D'),
               websearch_to_tsquery('english', $1), 32) AS text_rank
      FROM hub_posts p
      LEFT JOIN hub_users u ON p.author_id = u.id
      LEFT JOIN hub_files f ON p.media_file_id = f.id
      LEFT JOIN hub_spaces s ON s.id = p.space_id
      LEFT JOIN hub_post_polls pp ON pp.post_id = p.id
      LEFT JOIN hub_requests rq ON rq.id = pp.request_id
      WHERE (
              setweight(to_tsvector('english', coalesce(p.title,'')), 'A') ||
              setweight(to_tsvector('english', coalesce(p.body,'')),  'D')
            ) @@ websearch_to_tsquery('english', $1)
        AND (p.visibility != 'private' OR p.author_id = $2)
        AND (
              p.space_id IS NULL
              OR p.shared_to_feed = TRUE
              OR EXISTS (SELECT 1 FROM hub_space_members sm
                         WHERE sm.space_id = p.space_id AND sm.user_id = $2 AND sm.status = 'active')
            )
      LIMIT 200`;

    const membersSql = `
      SELECT id AS user_id, username, display_name,
             CASE WHEN location_visible THEN location ELSE NULL END AS location, location_visible, bio, tags, is_admin, role, created_at,
             avatar_url, profile_headline, banner_mode, banner_color, banner_gradient_from,
             banner_gradient_to, banner_image_file_name, website, profile_visibility, last_seen_at,
             GREATEST(
               ts_rank_cd(${SEARCH_FTS_WEIGHT_VEC},
                 setweight(to_tsvector('english', coalesce(username,'') || ' ' || coalesce(display_name,'')), 'A') ||
                 setweight(to_tsvector('english', immutable_array_to_string(coalesce(tags, ARRAY[]::text[]), ' ')), 'B') ||
                 setweight(to_tsvector('english', coalesce(profile_headline,'') || ' ' || coalesce(bio,'')), 'C') ||
                 setweight(to_tsvector('english', coalesce(CASE WHEN location_visible THEN location ELSE NULL END,'')), 'D'),
                 websearch_to_tsquery('english', $1), 32),
               strict_word_similarity($2, replace(lower(coalesce(username,'') || coalesce(display_name,'')), ' ', ''))
             ) AS text_rank
      FROM hub_users
      WHERE status = 'approved'
        AND (
              (
                setweight(to_tsvector('english', coalesce(username,'') || ' ' || coalesce(display_name,'')), 'A') ||
                setweight(to_tsvector('english', immutable_array_to_string(coalesce(tags, ARRAY[]::text[]), ' ')), 'B') ||
                setweight(to_tsvector('english', coalesce(profile_headline,'') || ' ' || coalesce(bio,'')), 'C') ||
                setweight(to_tsvector('english', coalesce(CASE WHEN location_visible THEN location ELSE NULL END,'')), 'D')
              ) @@ websearch_to_tsquery('english', $1)
              OR strict_word_similarity($2, replace(lower(coalesce(username,'') || coalesce(display_name,'')), ' ', '')) > $3
            )
      LIMIT 200`;

    const spacesSql = `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to,
             s.banner_image_file_name, s.web_public,
             COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
             sm2.role AS my_role, sm2.status AS my_status,
             ts_rank_cd(${SEARCH_FTS_WEIGHT_VEC},
               setweight(to_tsvector('english', coalesce(s.name,'')), 'A') ||
               setweight(to_tsvector('english', coalesce(s.description,'')), 'C'),
               websearch_to_tsquery('english', $1), 32) AS text_rank
      FROM hub_spaces s
      LEFT JOIN hub_space_members sm  ON sm.space_id = s.id
      LEFT JOIN hub_space_members sm2 ON sm2.space_id = s.id AND sm2.user_id = $2
      WHERE (
              setweight(to_tsvector('english', coalesce(s.name,'')), 'A') ||
              setweight(to_tsvector('english', coalesce(s.description,'')), 'C')
            ) @@ websearch_to_tsquery('english', $1)
      GROUP BY s.id, sm2.role, sm2.status
      LIMIT 200`;

    const requestsSql = `
      SELECT r.id, r.author_id, r.problem, r.who_it_helps, r.expected_outcome, r.data_involved,
             r.scope, r.priority, r.type, r.screen_context, r.status, r.admin_note,
             r.poll_id, r.created_at, r.updated_at, u.username AS author_username,
             ts_rank_cd(${SEARCH_FTS_WEIGHT_VEC},
               setweight(to_tsvector('english', coalesce(r.problem,'')), 'A') ||
               setweight(to_tsvector('english', coalesce(r.who_it_helps,'') || ' ' || coalesce(r.expected_outcome,'')), 'C'),
               websearch_to_tsquery('english', $1), 32) AS text_rank
      FROM hub_requests r
      LEFT JOIN hub_users u ON r.author_id = u.id
      WHERE (
              setweight(to_tsvector('english', coalesce(r.problem,'')), 'A') ||
              setweight(to_tsvector('english', coalesce(r.who_it_helps,'') || ' ' || coalesce(r.expected_outcome,'')), 'C')
            ) @@ websearch_to_tsquery('english', $1)
      LIMIT 200`;

    const [postsR, membersR, spacesR, requestsR] = await Promise.all([
      pool.query(postsSql, [q, req.user.id]),
      pool.query(membersSql, [q, normalizedNameNeedle, NAME_SIMILARITY_THRESHOLD]),
      pool.query(spacesSql, [q, req.user.id]),
      canSeeRequests ? pool.query(requestsSql, [q]) : Promise.resolve({ rows: [] }),
    ]);

    const scoredPosts = postsR.rows
      .map((r) => ({
        ...r,
        score: blendSearchScore({
          textRank: r.text_rank,
          engagementRaw: (r.like_count || 0) + (r.reply_count || 0) * 1.5,
          dateStr: r.created_at,
          halfLifeDays: 14,
          isAuthority: r.author_role === 'admin' || r.author_role === 'moderator' || r.author_is_admin === true,
        }),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    const postsWithPolls = await attachPollData(scoredPosts, req.user.id);
    // attachPollData strips poll_* columns but preserves the rest, including `score`.

    const scoredMembers = membersR.rows
      .map((r) => ({
        ...r,
        score: blendSearchScore({
          textRank: r.text_rank,
          engagementRaw: null,
          dateStr: r.last_seen_at,
          halfLifeDays: 30,
          isAuthority: r.role === 'admin' || r.role === 'moderator' || r.is_admin === true,
        }),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ text_rank, ...rest }) => rest);

    const scoredSpaces = spacesR.rows
      .map((r) => ({
        ...r,
        member_count: parseInt(r.member_count, 10) || 0,
        score: blendSearchScore({
          textRank: r.text_rank,
          engagementRaw: parseInt(r.member_count, 10) || 0,
          dateStr: null,
          halfLifeDays: null,
          isAuthority: false,
        }),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ text_rank, ...rest }) => rest);

    const scoredRequests = requestsR.rows
      .map((r) => ({
        ...r,
        score: blendSearchScore({
          textRank: r.text_rank,
          engagementRaw: null,
          dateStr: null,
          halfLifeDays: null,
          isAuthority: false,
        }),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ text_rank, ...rest }) => rest);

    res.json({
      query: q,
      results: {
        posts: postsWithPolls.map(({ text_rank, ...rest }) => rest),
        members: scoredMembers,
        spaces: scoredSpaces,
        requests: scoredRequests,
      },
    });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// Create a post (with optional image upload)
app.post(
  '/api/posts',
  authenticate,
  upload.single('media'),
  async (req, res) => {
    const { category, title, body, event_date, event_location, event_lat, event_lng, visibility, options, closes_at, request_id, quorum_pct, pass_pct, space_slug } =
      req.body || {};
    const cat = (category || '').toUpperCase();
    const VALID_VIS = ['inherit', 'hub', 'private'];
    // POLL is always hub-wide (governance content), never inherit/private — matches
    // the old hub_polls system, which had no visibility concept at all.
    const vis = cat === 'POLL' ? 'hub' : (VALID_VIS.includes(visibility) ? visibility : 'inherit');

    // Title is only mandatory for POLL (it's the question) — other categories just
    // need a non-empty title OR body, never both empty.
    if (cat === 'POLL' && !title?.trim())
      return res.status(400).json({ error: 'A poll needs a question' });
    if (cat !== 'POLL' && !title?.trim() && !body?.trim())
      return res.status(400).json({ error: 'Add a title or some text' });
    if (!POST_CATEGORIES.includes(cat)) {
      return res.status(400).json({
        error: `category must be one of: ${POST_CATEGORIES.join(', ')}`,
      });
    }
    if (cat === 'EVENT' && !event_date) {
      return res
        .status(400)
        .json({ error: 'event_date is required for EVENT posts' });
    }

    // Optional space scope — lets the space composer reuse this same
    // full-featured endpoint (poll/event/media all included) instead of the
    // separate, plainer /api/spaces/:slug/posts route. Only for genuinely
    // local spaces: a Society+-proxied space's slug is never sent here (the
    // client keeps using spacesService.createPost, which already knows how
    // to proxyToApp for those) — isSPSlug is still checked defensively.
    let spaceId = null;
    if (space_slug) {
      if (isSPSlug(space_slug))
        return res.status(400).json({ error: 'This space only supports posting through its own composer' });
      try {
        const { rows: spaceRows } = await pool.query(`SELECT id FROM hub_spaces WHERE slug = $1`, [space_slug]);
        if (!spaceRows[0]) return res.status(404).json({ error: 'Space not found' });
        spaceId = spaceRows[0].id;
        const { rows: memRows } = await pool.query(
          `SELECT status FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
          [spaceId, req.user.id],
        );
        if (!memRows[0] || memRows[0].status !== 'active')
          return res.status(403).json({ error: 'Join this space to post' });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }

    let pollOptions = null;
    if (cat === 'POLL') {
      try {
        pollOptions = typeof options === 'string' ? JSON.parse(options) : options;
      } catch {
        return res.status(400).json({ error: 'options must be valid JSON' });
      }
      // A poll linked to a governance request can auto-approve it on close — real
      // moderation power, so only mods can create one. A plain poll (no request_id)
      // is informal and open to any member, same as any other post category.
      if (request_id && !isMod(req.user))
        return res.status(403).json({ error: 'Only moderators can create a poll linked to a governance request' });
      if (!Array.isArray(pollOptions) || pollOptions.length < 2 || pollOptions.length > 5)
        return res.status(400).json({ error: 'options must be an array of 2–5 strings' });
      if (pollOptions.some((o) => typeof o !== 'string' || !o.trim()))
        return res.status(400).json({ error: 'All options must be non-empty strings' });
    }

    try {
      let mediaFileId = null;

      if (req.file) {
        req.file = await convertHeicUpload(req.file);
        const fileKey = `${req.user.id}/${crypto.randomUUID()}`;
        if (minioClient) {
          await minioClient.putObject(
            STORAGE_BUCKET,
            fileKey,
            req.file.buffer,
            req.file.size,
            { 'Content-Type': req.file.mimetype },
          );
        }
        const fileResult = await pool.query(
          // is_public=true only so the image renders inline in the feed via
          // the unauthenticated file route — shared_to_library stays false so
          // attaching a photo to a post never surfaces it in the hub-wide
          // Files library the way an explicit "share to hub" action would.
          // space_id mirrors the post's own space_id (null for a plain hub
          // post) — SpacesScreen's own file lookup (GET /api/spaces/:slug/
          // files/:filename) filters on hub_files.space_id, so a space post's
          // media has to carry it too or that lookup 404s even though the
          // file is otherwise perfectly public.
          `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public, shared_to_library, space_id)
         VALUES ($1, $2, $3, $4, $5, true, false, $6)
         ON CONFLICT (file_key) DO UPDATE SET uploaded_at = NOW(), is_public = true
         RETURNING id`,
          [
            req.file.originalname,
            fileKey,
            req.file.mimetype,
            req.file.size,
            req.user.id,
            spaceId,
          ],
        );
        mediaFileId = fileResult.rows[0].id;
      }

      const eventDateVal =
        cat === 'EVENT' && event_date ? new Date(event_date) : null;
      const eventLocVal =
        cat === 'EVENT' && event_location?.trim()
          ? event_location.trim()
          : null;
      const eventLatVal =
        cat === 'EVENT' && event_lat != null && event_lat !== '' && !isNaN(Number(event_lat))
          ? Number(event_lat)
          : null;
      const eventLngVal =
        cat === 'EVENT' && event_lng != null && event_lng !== '' && !isNaN(Number(event_lng))
          ? Number(event_lng)
          : null;

      const result = await pool.query(
        `INSERT INTO hub_posts (category, title, body, author_id, media_file_id, event_date, event_location, event_lat, event_lng, visibility, space_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, category, title, body, created_at, updated_at, event_date, event_location, event_lat, event_lng, visibility, space_id`,
        [
          cat,
          title?.trim() || null,
          body?.trim() || '',
          req.user.id,
          mediaFileId,
          eventDateVal,
          eventLocVal,
          eventLatVal,
          eventLngVal,
          vis,
          spaceId,
        ],
      );
      const post = result.rows[0];

      // Ensure post-attached media is always publicly readable
      if (mediaFileId) {
        pool
          .query('UPDATE hub_files SET is_public = true WHERE id = $1', [
            mediaFileId,
          ])
          .catch(() => {});
      }

      let pollFields = null;
      if (cat === 'POLL') {
        const qPct = typeof quorum_pct === 'number' || (typeof quorum_pct === 'string' && quorum_pct !== '')
          ? Math.min(100, Math.max(0, Number(quorum_pct))) : 0;
        const pPct = typeof pass_pct === 'number' || (typeof pass_pct === 'string' && pass_pct !== '')
          ? Math.min(100, Math.max(1, Number(pass_pct))) : 50;
        const { rows: pollRows } = await pool.query(
          `INSERT INTO hub_post_polls (post_id, options, closes_at, request_id, quorum_pct, pass_pct)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING options, closes_at, closed, request_id, quorum_pct, pass_pct`,
          [post.id, JSON.stringify(pollOptions.map((o) => o.trim())), closes_at || null, request_id || null, qPct, pPct],
        );
        pollFields = pollRows[0];
        if (request_id) {
          await pool.query(`UPDATE hub_requests SET poll_id = $1 WHERE id = $2`, [post.id, request_id]);
        }
        logMod(
          req.user.id,
          'create_poll',
          'poll',
          post.id,
          post.title,
          null,
          { request_id: request_id || null, quorum_pct: qPct, pass_pct: pPct },
        );
      }

      res.json({
        ...post,
        author_id: req.user.id,
        author_username: req.user.username,
        media_file_name: req.file?.originalname || null,
        reply_count: 0,
        view_count: 0,
        ...(pollFields ? {
          poll: {
            options: pollFields.options,
            closes_at: pollFields.closes_at,
            closed: pollFields.closed,
            request_id: pollFields.request_id,
            quorum_pct: pollFields.quorum_pct,
            pass_pct: pollFields.pass_pct,
            vote_counts: pollFields.options.map(() => 0),
            total_votes: 0,
            member_count: 0,
            my_vote: null,
            passed: null,
          },
        } : {}),
      });
      // Non-blocking: embed new post for RAG
      embedPost(post.id, post.title || '', post.body, post.category).catch(() => {});
    } catch (err) {
      console.error('Create post error:', err);
      res.status(500).json({ error: 'Failed to create post' });
    }
  },
);

// Update a post (author or admin)
app.patch(
  '/api/posts/:id',
  authenticate,
  upload.single('media'),
  async (req, res) => {
    const {
      title,
      body,
      event_date,
      event_location,
      event_lat,
      event_lng,
      remove_media,
      visibility,
    } = req.body || {};
    try {
      const { rows } = await pool.query(
        'SELECT id, author_id, category, title, body, media_file_id FROM hub_posts WHERE id = $1',
        [req.params.id],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Post not found' });
      if (rows[0].author_id !== req.user.id && !req.user.is_admin) {
        return res.status(403).json({ error: 'Not authorised' });
      }
      const existing = rows[0];

      // Title is only mandatory for POLL (it's the question). Other categories just
      // need a non-empty title OR body after the edit, never both empty.
      const updatingContent = title !== undefined || body !== undefined;
      if (updatingContent) {
        const nextTitle = title !== undefined ? title : existing.title;
        const nextBody = body !== undefined ? body : existing.body;
        if (existing.category === 'POLL' && !nextTitle?.trim())
          return res.status(400).json({ error: 'A poll needs a question' });
        if (existing.category !== 'POLL' && !nextTitle?.trim() && !nextBody?.trim())
          return res.status(400).json({ error: 'Add a title or some text' });
      }

      // Media: keep existing unless removing or replacing
      let mediaFileId = existing.media_file_id;
      if (remove_media === 'true') mediaFileId = null;
      if (req.file) {
        req.file = await convertHeicUpload(req.file);
        const fileKey = `${req.user.id}/${crypto.randomUUID()}`;
        if (minioClient) {
          await minioClient.putObject(
            STORAGE_BUCKET,
            fileKey,
            req.file.buffer,
            req.file.size,
            { 'Content-Type': req.file.mimetype },
          );
        }
        const fileResult = await pool.query(
          // See the create-post handler above — shared_to_library stays false
          // for post attachments regardless of is_public.
          `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public, shared_to_library)
         VALUES ($1, $2, $3, $4, $5, true, false)
         ON CONFLICT (file_key) DO UPDATE SET uploaded_at = NOW(), is_public = true
         RETURNING id`,
          [
            req.file.originalname,
            fileKey,
            req.file.mimetype,
            req.file.size,
            req.user.id,
          ],
        );
        mediaFileId = fileResult.rows[0].id;
      }

      // Build SET clause from only the fields that were actually sent
      const VALID_VIS = ['inherit', 'hub', 'private'];
      const params = [];
      const sets = ['updated_at = NOW()'];
      if (title !== undefined) {
        params.push(title.trim());
        sets.push(`title = $${params.length}`);
      }
      if (body !== undefined) {
        params.push(body?.trim() || '');
        sets.push(`body = $${params.length}`);
      }
      // Always sync media_file_id so remove/replace is honoured
      params.push(mediaFileId);
      sets.push(`media_file_id = $${params.length}`);
      if (existing.category === 'EVENT') {
        params.push(event_date ? new Date(event_date) : null);
        sets.push(`event_date = $${params.length}`);
        params.push(event_location?.trim() || null);
        sets.push(`event_location = $${params.length}`);
        // Unlike event_date/event_location above, coordinates are only touched
        // when the client actually sends them — none of the current edit UIs
        // (Feed.tsx, PostDetailModal.tsx) capture/resend lat/lng yet, and
        // unconditionally overwriting on every edit would silently wipe
        // coordinates set at creation time.
        if (event_lat !== undefined) {
          params.push(event_lat !== '' && !isNaN(Number(event_lat)) ? Number(event_lat) : null);
          sets.push(`event_lat = $${params.length}`);
        }
        if (event_lng !== undefined) {
          params.push(event_lng !== '' && !isNaN(Number(event_lng)) ? Number(event_lng) : null);
          sets.push(`event_lng = $${params.length}`);
        }
      }
      if (visibility && VALID_VIS.includes(visibility)) {
        params.push(visibility);
        sets.push(`visibility = $${params.length}`);
      }
      params.push(req.params.id);

      const result = await pool.query(
        `UPDATE hub_posts SET ${sets.join(', ')} WHERE id = $${params.length}
       RETURNING id, author_id, category, title, body, media_file_id, event_date, event_location, event_lat, event_lng, created_at, updated_at, visibility,
                 (SELECT COUNT(*) FROM hub_post_views v WHERE v.post_id = hub_posts.id)::int AS view_count`,
        params,
      );
      if (!result.rows[0])
        return res.status(404).json({ error: 'Post not found' });
      const postData = result.rows[0];
      const [userResult, fileResult] = await Promise.all([
        pool.query('SELECT username FROM hub_users WHERE id = $1', [
          postData.author_id,
        ]),
        postData.media_file_id
          ? pool.query('SELECT file_name FROM hub_files WHERE id = $1', [
              postData.media_file_id,
            ])
          : Promise.resolve({ rows: [] }),
      ]);
      // Ensure post-attached media is always publicly readable
      if (postData.media_file_id) {
        pool
          .query('UPDATE hub_files SET is_public = true WHERE id = $1', [
            postData.media_file_id,
          ])
          .catch(() => {});
      }
      res.json({
        ...postData,
        author_username: userResult.rows[0]?.username || 'Unknown',
        media_file_name: fileResult.rows[0]?.file_name || null,
        reply_count: 0,
      });
      embedPost(
        postData.id,
        postData.title,
        postData.body,
        postData.category,
      ).catch(() => {});
    } catch (err) {
      console.error('Update post error:', err);
      res.status(500).json({ error: 'Failed to update post' });
    }
  },
);

// Delete a post (author, admin, or moderator)
app.delete('/api/posts/:id', authenticate, async (req, res) => {
  const canMod = isMod(req.user);
  try {
    const { rows: post } = await pool.query(
      `SELECT p.id, p.title, p.author_id, u.username AS author_username
       FROM hub_posts p LEFT JOIN hub_users u ON p.author_id = u.id WHERE p.id = $1`,
      [req.params.id],
    );
    if (!post[0]) return res.status(404).json({ error: 'Post not found' });
    if (post[0].author_id !== req.user.id && !canMod)
      return res.status(403).json({ error: 'Not authorised' });
    await pool.query('DELETE FROM hub_posts WHERE id = $1', [req.params.id]);
    if (post[0].author_id !== req.user.id) {
      logMod(
        req.user.id,
        'delete_post',
        'post',
        req.params.id,
        post[0].title ?? null,
        null,
        { author: post[0].author_username },
      );
    }
    res.sendStatus(204);
  } catch (err) {
    console.error('Delete post error:', err);
    res.status(500).json({ error: 'Delete failed' });
  }
});

// GET /api/events/upcoming — future EVENT posts sorted by event_date asc
app.get('/api/events/upcoming', authenticate, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 5, 200);
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.category, p.title, p.body, p.event_date, p.event_location, p.event_lat, p.event_lng,
              p.created_at, p.updated_at,
              u.id AS author_id, u.username AS author_username,
              f.file_name AS media_file_name,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
              (SELECT COUNT(*) FROM hub_event_rsvps er WHERE er.post_id = p.id)::int AS rsvp_count,
              EXISTS(SELECT 1 FROM hub_event_rsvps er WHERE er.post_id = p.id AND er.user_id = $2) AS my_rsvp,
              (SELECT COUNT(*) FROM hub_post_views v WHERE v.post_id = p.id)::int AS view_count
       FROM hub_posts p
       LEFT JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       WHERE p.category = 'EVENT' AND p.event_date >= NOW() - INTERVAL '2 hours'
       ORDER BY p.event_date ASC
       LIMIT $1`,
      [limit, req.user.id],
    );
    res.json({ events: rows });
  } catch (err) {
    console.error('Upcoming events error:', err);
    res.status(500).json({ error: 'Failed to fetch events' });
  }
});

// List replies for a post
app.get('/api/posts/:id/replies', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.post_id, r.body, r.created_at,
              u.id   AS author_id,       u.username  AS author_username,
              r.reply_to_reply_id,       r.reply_to_user_id,
              ru.username AS reply_to_username
       FROM hub_post_replies r
       LEFT JOIN hub_users u  ON r.author_id        = u.id
       LEFT JOIN hub_users ru ON r.reply_to_user_id = ru.id
       WHERE r.post_id = $1 AND ${blockedPairClause('r.author_id', 2)}
       ORDER BY r.created_at ASC`,
      [req.params.id, req.user.id],
    );
    res.json({ replies: rows });
  } catch (err) {
    console.error('List replies error:', err);
    res.status(500).json({ error: 'Failed to load replies' });
  }
});

// Post a reply
app.post('/api/posts/:id/replies', authenticate, async (req, res) => {
  const { body, reply_to_reply_id, reply_to_user_id } = req.body || {};
  if (!body?.trim())
    return res.status(400).json({ error: 'Reply cannot be empty' });

  try {
    const post = await pool.query(
      'SELECT id, author_id FROM hub_posts WHERE id = $1',
      [req.params.id],
    );
    if (!post.rows[0]) return res.status(404).json({ error: 'Post not found' });

    const result = await pool.query(
      `INSERT INTO hub_post_replies (post_id, author_id, body, reply_to_reply_id, reply_to_user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, post_id, body, created_at, reply_to_reply_id, reply_to_user_id`,
      [
        req.params.id,
        req.user.id,
        body.trim(),
        reply_to_reply_id || null,
        reply_to_user_id || null,
      ],
    );

    await pool.query(`UPDATE hub_posts SET updated_at = NOW() WHERE id = $1`, [
      req.params.id,
    ]);

    // Notify post author (skip if replying to own post)
    const postAuthorId = post.rows[0].author_id;
    const notifiedUsers = new Set();
    if (postAuthorId && postAuthorId !== req.user.id) {
      notifiedUsers.add(postAuthorId);
      notifyUser(postAuthorId, 'reply', req.user.id, req.params.id).catch(() => {});
    }
    // Also notify the person being directly replied to (if different from post author)
    if (
      reply_to_user_id &&
      reply_to_user_id !== req.user.id &&
      !notifiedUsers.has(reply_to_user_id)
    ) {
      notifyUser(reply_to_user_id, 'reply', req.user.id, req.params.id).catch(() => {});
    }

    // Fetch reply_to_username to include in response
    let reply_to_username = null;
    if (reply_to_user_id) {
      const u = await pool.query(
        'SELECT username FROM hub_users WHERE id = $1',
        [reply_to_user_id],
      );
      reply_to_username = u.rows[0]?.username ?? null;
    }

    res.json({
      ...result.rows[0],
      author_id: req.user.id,
      author_username: req.user.username,
      reply_to_username,
    });
  } catch (err) {
    console.error('Post reply error:', err);
    res.status(500).json({ error: 'Failed to post reply' });
  }
});

// Get a single post by ID
app.get('/api/posts/:id', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.category, p.title, p.body, p.created_at, p.updated_at,
              p.event_date, p.event_location, p.event_lat, p.event_lng, p.visibility,
              u.id AS author_id, u.username AS author_username,
              f.file_name AS media_file_name,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
              (SELECT COUNT(*) FROM hub_event_rsvps er WHERE er.post_id = p.id)::int AS rsvp_count,
              EXISTS(SELECT 1 FROM hub_event_rsvps er WHERE er.post_id = p.id AND er.user_id = $2) AS my_rsvp,
              (SELECT COUNT(*) FROM hub_post_likes l WHERE l.post_id = p.id)::int AS like_count,
              EXISTS(SELECT 1 FROM hub_post_likes l WHERE l.post_id = p.id AND l.user_id = $2) AS my_liked,
              (SELECT COUNT(*) FROM hub_post_views v WHERE v.post_id = p.id)::int AS view_count,
              pp.options AS poll_options, pp.closes_at AS poll_closes_at, pp.closed AS poll_closed,
              pp.request_id AS poll_request_id, pp.quorum_pct AS poll_quorum_pct, pp.pass_pct AS poll_pass_pct,
              rq.problem AS poll_request_problem
       FROM hub_posts p
       LEFT JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       LEFT JOIN hub_post_polls pp ON pp.post_id = p.id
       LEFT JOIN hub_requests rq ON rq.id = pp.request_id
       WHERE p.id = $1`,
      [req.params.id, req.user.id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Post not found' });
    const [withPoll] = await attachPollData(rows, req.user.id);
    res.json(withPoll);
  } catch (err) {
    console.error('Get post error:', err);
    res.status(500).json({ error: 'Failed to get post' });
  }
});

// Toggle the caller's like on a post
app.post('/api/posts/:id/like', authenticate, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(
      `SELECT id FROM hub_post_likes WHERE post_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    let liked;
    if (existing[0]) {
      await pool.query(`DELETE FROM hub_post_likes WHERE id = $1`, [existing[0].id]);
      liked = false;
    } else {
      await pool.query(
        `INSERT INTO hub_post_likes (post_id, user_id) VALUES ($1, $2) ON CONFLICT (post_id, user_id) DO NOTHING`,
        [req.params.id, req.user.id],
      );
      liked = true;
      // Notify on a fresh like only (not on unlike, and never for liking
      // your own post) — same "skip if it's you" guard toggleLike's sibling
      // handlers (reply, etc.) already use.
      const post = await pool.query(`SELECT author_id FROM hub_posts WHERE id = $1`, [req.params.id]);
      const postAuthorId = post.rows[0]?.author_id;
      if (postAuthorId && postAuthorId !== req.user.id) {
        notifyUser(postAuthorId, 'like', req.user.id, req.params.id).catch(() => {});
      }
    }
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM hub_post_likes WHERE post_id = $1`,
      [req.params.id],
    );
    res.json({ liked, count: countRows[0].count });
  } catch (err) {
    console.error('Toggle like error:', err);
    res.status(500).json({ error: 'Failed to update like' });
  }
});

// Record a view/impression on a post — a real per-viewer row (hub_post_views,
// same shape as hub_post_likes), not a blind increment, so a given user only
// ever gets counted once per post no matter how many times they revisit it
// (across app relaunches/devices, unlike the client's own one-per-session
// dedupe in lib/ui/post-consumption.tsx). Same two-step
// mutate-then-recount shape as toggleLike above.
app.post('/api/posts/:id/view', authenticate, async (req, res) => {
  try {
    await pool.query(
      `INSERT INTO hub_post_views (post_id, user_id) VALUES ($1, $2) ON CONFLICT (post_id, user_id) DO NOTHING`,
      [req.params.id, req.user.id],
    );
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM hub_post_views WHERE post_id = $1`,
      [req.params.id],
    );
    res.json({ count: countRows[0].count });
  } catch (err) {
    console.error('Record post view error:', err);
    res.status(500).json({ error: 'Failed to record view' });
  }
});

// Toggle the caller's RSVP ("going") for an event post
app.post('/api/posts/:id/rsvp', authenticate, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(
      `SELECT id FROM hub_event_rsvps WHERE post_id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    let going;
    if (existing[0]) {
      await pool.query(`DELETE FROM hub_event_rsvps WHERE id = $1`, [existing[0].id]);
      going = false;
    } else {
      await pool.query(
        `INSERT INTO hub_event_rsvps (post_id, user_id) VALUES ($1, $2) ON CONFLICT (post_id, user_id) DO NOTHING`,
        [req.params.id, req.user.id],
      );
      going = true;
    }
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*)::int AS count FROM hub_event_rsvps WHERE post_id = $1`,
      [req.params.id],
    );
    res.json({ going, count: countRows[0].count });
  } catch (err) {
    console.error('Toggle RSVP error:', err);
    res.status(500).json({ error: 'Failed to update RSVP' });
  }
});

// List attendees for an event post
app.get('/api/posts/:id/rsvp', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id AS user_id, u.username, u.display_name, er.created_at
       FROM hub_event_rsvps er
       JOIN hub_users u ON er.user_id = u.id
       WHERE er.post_id = $1
       ORDER BY er.created_at ASC`,
      [req.params.id],
    );
    res.json({
      attendees: rows,
      count: rows.length,
      going: rows.some(r => r.user_id === req.user.id),
    });
  } catch (err) {
    console.error('List RSVPs error:', err);
    res.status(500).json({ error: 'Failed to load attendees' });
  }
});

// ── Featured routes ────────────────────────────────────────

// List featured items (auth required)
app.get('/api/featured', authenticate, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT fi.id, fi.type, fi.ref_id, fi.title, fi.caption, fi.category_label,
              fi.image_url, fi.display_order, fi.created_at,
              f.file_name AS media_file_name,
              p.author_id AS author_id,
              u.username  AS author_username
       FROM hub_featured fi
       LEFT JOIN hub_posts p ON fi.ref_id = p.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       LEFT JOIN hub_users u ON p.author_id = u.id
       ORDER BY fi.display_order ASC, fi.created_at ASC`,
    );
    // Rewrite localhost image URLs to the hub's public tunnel URL so featured
    // card images work on devices other than the hub machine itself.
    const tunnelUrl = (process.env.TUNNEL_URL || '').replace(/\/$/, '');
    const localhostRe = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/;
    const items = rows.map((row) => {
      if (tunnelUrl && row.image_url && localhostRe.test(row.image_url)) {
        return {
          ...row,
          image_url: row.image_url.replace(localhostRe, tunnelUrl),
        };
      }
      return row;
    });
    res.json({ items });
  } catch (err) {
    console.error('List featured error:', err);
    res.status(500).json({ error: 'Failed to list featured items' });
  }
});

// Pin a post or add a custom card (admin or moderator)
app.post('/api/featured', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  const {
    type = 'post',
    ref_id,
    title,
    caption,
    category_label,
    image_url,
  } = req.body || {};

  if (image_url && !isSafeMediaUrl(image_url)) {
    return res.status(400).json({ error: 'image_url must be an http or https URL' });
  }

  try {
    const countResult = await pool.query('SELECT COUNT(*) FROM hub_featured');
    if (parseInt(countResult.rows[0].count, 10) >= 5) {
      return res
        .status(400)
        .json({ error: 'Maximum of 5 featured items allowed' });
    }

    let resolvedTitle = title?.trim();
    let resolvedCaption = caption?.trim() || null;
    let resolvedLabel = category_label?.trim() || null;

    if (type === 'post') {
      if (!ref_id)
        return res.status(400).json({ error: 'ref_id required for post type' });
      if (!resolvedTitle) {
        const post = await pool.query(
          'SELECT title, body, category FROM hub_posts WHERE id = $1',
          [ref_id],
        );
        if (!post.rows[0])
          return res.status(404).json({ error: 'Post not found' });
        resolvedTitle = post.rows[0].title;
        resolvedCaption =
          resolvedCaption ?? (post.rows[0].body?.slice(0, 160) || null);
        resolvedLabel = resolvedLabel ?? post.rows[0].category;
      }
    } else if (type === 'custom') {
      if (!resolvedTitle)
        return res
          .status(400)
          .json({ error: 'title is required for custom type' });
    } else {
      return res.status(400).json({ error: 'type must be post or custom' });
    }

    const orderResult = await pool.query(
      'SELECT COALESCE(MAX(display_order), -1) + 1 AS next FROM hub_featured',
    );
    const displayOrder = orderResult.rows[0].next;

    const { rows } = await pool.query(
      `INSERT INTO hub_featured
         (type, ref_id, title, caption, category_label, image_url, display_order, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, type, ref_id, title, caption, category_label, image_url, display_order, created_at`,
      [
        type,
        ref_id || null,
        resolvedTitle,
        resolvedCaption,
        resolvedLabel,
        image_url || null,
        displayOrder,
        req.user.id,
      ],
    );
    logMod(
      req.user.id,
      'pin_featured',
      'featured',
      rows[0].id,
      resolvedTitle,
      null,
      { type },
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Create featured error:', err);
    res.status(500).json({ error: 'Failed to create featured item' });
  }
});

// Remove a featured item (admin or moderator)
app.delete('/api/featured/:id', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  try {
    const { rows } = await pool.query(
      'DELETE FROM hub_featured WHERE id = $1 RETURNING id, title',
      [req.params.id],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Featured item not found' });
    logMod(
      req.user.id,
      'remove_featured',
      'featured',
      req.params.id,
      rows[0].title ?? null,
      null,
      null,
    );
    res.sendStatus(204);
  } catch (err) {
    console.error('Delete featured error:', err);
    res.status(500).json({ error: 'Failed to delete featured item' });
  }
});

app.patch('/api/featured/reorder', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) {
    return res.status(400).json({ error: 'ids must be an array of strings' });
  }
  try {
    await Promise.all(
      ids.map((id, index) =>
        pool.query('UPDATE hub_featured SET display_order = $1 WHERE id = $2', [
          index,
          id,
        ]),
      ),
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('Reorder featured error:', err);
    res.status(500).json({ error: 'Failed to reorder' });
  }
});

// Edit a featured item's text/label/image (admin or moderator)
app.patch('/api/featured/:id', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  const { title, caption, category_label, image_url } = req.body || {};
  if (image_url && !isSafeMediaUrl(image_url)) {
    return res.status(400).json({ error: 'image_url must be an http or https URL' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE hub_featured
       SET title          = COALESCE(NULLIF($1, ''), title),
           caption        = $2,
           category_label = $3,
           image_url      = $4
       WHERE id = $5
       RETURNING id, type, ref_id, title, caption, category_label, image_url, display_order, created_at`,
      [
        title?.trim() || null,
        caption?.trim() || null,
        category_label?.trim() || null,
        image_url?.trim() || null,
        req.params.id,
      ],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Featured item not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Update featured error:', err);
    res.status(500).json({ error: 'Failed to update featured item' });
  }
});

// ── Feature requests routes ────────────────────────────────

// Submit a request (any authenticated user)
app.post('/api/requests', authenticate, async (req, res) => {
  const {
    problem,
    who_it_helps,
    expected_outcome,
    data_involved,
    scope,
    priority,
    type,
    screen_context,
  } = req.body || {};
  if (!problem?.trim())
    return res.status(400).json({ error: 'problem is required' });

  const VALID_DATA = ['none', 'public', 'private'];
  const VALID_SCOPE = ['hub_only', 'all_hubs'];
  const VALID_PRIORITY = ['nice_to_have', 'important', 'urgent'];
  const VALID_TYPE = ['feature', 'help', 'bug'];

  if (data_involved && !VALID_DATA.includes(data_involved))
    return res.status(400).json({
      error: `data_involved must be one of: ${VALID_DATA.join(', ')}`,
    });
  if (scope && !VALID_SCOPE.includes(scope))
    return res
      .status(400)
      .json({ error: `scope must be one of: ${VALID_SCOPE.join(', ')}` });
  if (priority && !VALID_PRIORITY.includes(priority))
    return res
      .status(400)
      .json({ error: `priority must be one of: ${VALID_PRIORITY.join(', ')}` });
  if (type && !VALID_TYPE.includes(type))
    return res
      .status(400)
      .json({ error: `type must be one of: ${VALID_TYPE.join(', ')}` });

  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_requests (author_id, problem, who_it_helps, expected_outcome, data_involved, scope, priority, type, screen_context)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, author_id, problem, who_it_helps, expected_outcome, data_involved, scope, priority, type, screen_context, status, admin_note, created_at, updated_at,
                 (SELECT username FROM hub_users WHERE id = $1) AS author_username`,
      [
        req.user.id,
        problem.trim(),
        who_it_helps?.trim() || null,
        expected_outcome?.trim() || null,
        data_involved || 'none',
        scope || 'hub_only',
        priority || 'nice_to_have',
        type || 'feature',
        screen_context?.trim() || null,
      ],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Submit request error:', err);
    res.status(500).json({ error: 'Failed to submit request' });
  }
});

// List all requests (admin only)
app.get('/api/requests', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.author_id, r.problem, r.who_it_helps, r.expected_outcome,
              r.data_involved, r.scope, r.priority, r.type, r.screen_context,
              r.status, r.admin_note,
              r.poll_id, r.created_at, r.updated_at, u.username AS author_username,
              pu.title AS poll_question, pp.closed AS poll_closed,
              pp.quorum_pct, pp.pass_pct
       FROM hub_requests r
       LEFT JOIN hub_users u  ON r.author_id = u.id
       LEFT JOIN hub_posts pu ON r.poll_id   = pu.id
       LEFT JOIN hub_post_polls pp ON pp.post_id = pu.id
       ORDER BY
         CASE r.priority WHEN 'urgent' THEN 0 WHEN 'important' THEN 1 ELSE 2 END,
         r.created_at DESC`,
    );
    res.json({ requests: rows });
  } catch (err) {
    console.error('List requests error:', err);
    res.status(500).json({ error: 'Failed to list requests' });
  }
});

// Update request status (admin or moderator)
app.patch('/api/requests/:id', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res
      .status(403)
      .json({ error: 'Admin or moderator access required' });
  const { status, admin_note } = req.body || {};
  const VALID_STATUS = [
    'submitted',
    'needs_clarification',
    'under_review',
    'approved',
    'building',
    'shipped',
    'declined',
  ];
  if (status && !VALID_STATUS.includes(status))
    return res
      .status(400)
      .json({ error: `status must be one of: ${VALID_STATUS.join(', ')}` });
  try {
    const { rows } = await pool.query(
      `UPDATE hub_requests
       SET status = COALESCE($1, status),
           admin_note = COALESCE($2, admin_note),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [
        status || null,
        admin_note !== undefined ? admin_note : null,
        req.params.id,
      ],
    );
    if (rows.length === 0)
      return res.status(404).json({ error: 'Request not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Update request error:', err);
    res.status(500).json({ error: 'Failed to update request' });
  }
});

// ── Trust & safety: reports + blocks ──────────────────────

// Report a post, reply, message, listing, or member. Any authenticated
// member can file one; only visible to mods/admins via GET /api/reports.
app.post('/api/reports', authenticate, async (req, res) => {
  const { target_type, target_id, reason, details } = req.body || {};
  if (!REPORT_TARGET_TYPES.includes(target_type))
    return res.status(400).json({ error: 'Invalid target_type' });
  if (!target_id) return res.status(400).json({ error: 'target_id required' });
  if (!REPORT_REASONS.includes(reason))
    return res.status(400).json({ error: 'Invalid reason' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_reports (reporter_id, target_type, target_id, reason, details)
       VALUES ($1,$2,$3,$4,$5) RETURNING id, target_type, target_id, reason, status, created_at`,
      [req.user.id, target_type, String(target_id), reason, details ? String(details).slice(0, 2000) : null],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Create report error:', err);
    res.status(500).json({ error: 'Failed to submit report' });
  }
});

// List reports (moderator/admin only) — defaults to open reports.
app.get('/api/reports', authenticate, async (req, res) => {
  if (!isMod(req.user)) return res.status(403).json({ error: 'Moderator access required' });
  const status = (req.query.status || 'open').toString();
  const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 100);
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.target_type, r.target_id, r.reason, r.details, r.status, r.created_at,
              r.reviewed_at, ru.id AS reporter_id, ru.username AS reporter_username,
              rev.username AS reviewed_by_username
       FROM hub_reports r
       LEFT JOIN hub_users ru ON r.reporter_id = ru.id
       LEFT JOIN hub_users rev ON r.reviewed_by = rev.id
       WHERE ($1 = 'all' OR r.status = $1)
       ORDER BY r.created_at DESC
       LIMIT $2`,
      [status, limit],
    );
    res.json({ reports: rows });
  } catch (err) {
    console.error('List reports error:', err);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// Mark a report reviewed or dismissed (moderator/admin only).
app.patch('/api/reports/:id', authenticate, async (req, res) => {
  if (!isMod(req.user)) return res.status(403).json({ error: 'Moderator access required' });
  const { status } = req.body || {};
  if (!['reviewed', 'dismissed'].includes(status))
    return res.status(400).json({ error: 'status must be reviewed or dismissed' });
  try {
    const { rows } = await pool.query(
      `UPDATE hub_reports SET status = $2, reviewed_by = $3, reviewed_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.id, status, req.user.id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Report not found' });
    logMod(req.user.id, 'resolve_report', rows[0].target_type, rows[0].target_id, null, status);
    res.json(rows[0]);
  } catch (err) {
    console.error('Resolve report error:', err);
    res.status(500).json({ error: 'Failed to update report' });
  }
});

// Members I've blocked — GET /api/blocks rather than nesting under
// /api/members so it can't collide with GET /api/members/:id's wildcard.
app.get('/api/blocks', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id AS user_id, u.username, u.display_name, u.avatar_url
       FROM hub_blocks b
       JOIN hub_users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1
       ORDER BY b.created_at DESC`,
      [req.user.id],
    );
    res.json({ members: rows });
  } catch (err) {
    console.error('List blocked members error:', err);
    res.status(500).json({ error: 'Failed to load blocked members' });
  }
});

app.post('/api/members/:id/block', authenticate, async (req, res) => {
  if (req.params.id === req.user.id)
    return res.status(400).json({ error: "You can't block yourself" });
  try {
    const target = await pool.query('SELECT id FROM hub_users WHERE id = $1', [req.params.id]);
    if (!target.rows[0]) return res.status(404).json({ error: 'User not found' });
    await pool.query(
      `INSERT INTO hub_blocks (blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [req.user.id, req.params.id],
    );
    res.status(204).end();
  } catch (err) {
    console.error('Block member error:', err);
    res.status(500).json({ error: 'Failed to block that member' });
  }
});

app.delete('/api/members/:id/block', authenticate, async (req, res) => {
  try {
    await pool.query(`DELETE FROM hub_blocks WHERE blocker_id = $1 AND blocked_id = $2`, [
      req.user.id,
      req.params.id,
    ]);
    res.status(204).end();
  } catch (err) {
    console.error('Unblock member error:', err);
    res.status(500).json({ error: 'Failed to unblock that member' });
  }
});

// ── Moderation log routes ─────────────────────────────────

// List mod log (all authenticated members — public governance record)
app.get('/api/mod-log', authenticate, async (req, res) => {
  if (!isMod(req.user))
    return res.status(403).json({ error: 'Moderator access required' });
  const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 100);
  const offset = parseInt(req.query.offset ?? '0', 10);
  try {
    const { rows } = await pool.query(
      `SELECT l.id, l.action_type, l.target_type, l.target_id, l.target_name,
              l.reason, l.meta, l.created_at,
              u.id AS actor_id, u.username AS actor_username, u.avatar_url AS actor_avatar_url
       FROM hub_mod_log l
       LEFT JOIN hub_users u ON l.actor_id = u.id
       ORDER BY l.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    const { rows: total } = await pool.query(
      'SELECT COUNT(*) AS c FROM hub_mod_log',
    );
    res.json({ entries: rows, total: parseInt(total[0].c, 10) });
  } catch (err) {
    console.error('Mod log error:', err);
    res.status(500).json({ error: 'Failed to load mod log' });
  }
});

// Member-visible subset of the mod log: vote (poll) actions only. Unlike
// /api/mod-log, this has no isMod gate -- the whole point is that any member
// can see what was voted on and decided, without exposing bans/removals/role
// changes to the general membership.
const DECISION_ACTION_TYPES = ['create_poll', 'close_poll', 'edit_poll', 'reopen_poll'];
app.get('/api/decisions', authenticate, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit ?? '50', 10), 100);
  const offset = parseInt(req.query.offset ?? '0', 10);
  try {
    const { rows } = await pool.query(
      `SELECT l.id, l.action_type, l.target_type, l.target_id, l.target_name,
              l.reason, l.meta, l.created_at,
              u.id AS actor_id, u.username AS actor_username, u.avatar_url AS actor_avatar_url
       FROM hub_mod_log l
       LEFT JOIN hub_users u ON l.actor_id = u.id
       WHERE l.action_type = ANY($1)
       ORDER BY l.created_at DESC
       LIMIT $2 OFFSET $3`,
      [DECISION_ACTION_TYPES, limit, offset],
    );
    const { rows: total } = await pool.query(
      'SELECT COUNT(*) AS c FROM hub_mod_log WHERE action_type = ANY($1)',
      [DECISION_ACTION_TYPES],
    );
    res.json({ entries: rows, total: parseInt(total[0].c, 10) });
  } catch (err) {
    console.error('Decisions log error:', err);
    res.status(500).json({ error: 'Failed to load decisions' });
  }
});

// ── Poll actions on posts (category='POLL') ───────────────────────
// Polls are hub_posts rows (title = question) plus a 1:1 hub_post_polls
// extension table and hub_post_poll_votes — see the migration above.

// Helper: create the "approve this new member?" poll for hubs with
// join_approval_mode = 'member_vote'. author_id is left NULL (system-authored,
// same pattern as null-actor mod-log entries) since no single person decided
// to open this vote -- registering did. Fire-and-forget safe; a failure here
// just means the pending account falls back to needing manual admin approval.
async function createMembershipVotePoll(userId, username, displayName, tags) {
  // The post and its poll extension row are two dependent inserts -- without a
  // transaction, a failure between them (dropped connection, pool hiccup, a
  // restart mid-request) used to leave a permanently orphaned hub_posts row
  // (category='POLL', no matching hub_post_polls row), which the feed can
  // never render as anything but "This poll's data is unavailable." since
  // there's no poll data to attach and no way to create it after the fact.
  // BEGIN/COMMIT/ROLLBACK ensures a failed second insert undoes the first
  // instead of leaving a dead post behind.
  const client = await pool.connect();
  try {
    const shownName = displayName && displayName !== username ? `${displayName} (@${username})` : `@${username}`;
    const tagsLine = Array.isArray(tags) && tags.length > 0
      ? `Says they're interested in: ${tags.join(', ')}.`
      : "Didn't list any interests yet.";
    const body = `${shownName} just signed up and wants to join. ${tagsLine} If you know who this is, say so in the replies — that's usually enough for people to decide.`;
    await client.query('BEGIN');
    const { rows: postRows } = await client.query(
      `INSERT INTO hub_posts (category, title, body, author_id, visibility)
       VALUES ('POLL', $1, $2, NULL, 'hub')
       RETURNING id, title`,
      [`Approve ${shownName} to join?`, body],
    );
    const post = postRows[0];
    await client.query(
      `INSERT INTO hub_post_polls (post_id, options, quorum_pct, pass_pct, pending_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [post.id, JSON.stringify(['Approve', 'Reject']), 10, 50, userId],
    );
    await client.query('COMMIT');
    logMod(null, 'create_poll', 'poll', post.id, post.title, 'Opened automatically: join_approval_mode is member_vote', { pending_user_id: userId });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('createMembershipVotePoll error:', err);
  } finally {
    client.release();
  }
}

// Helper: compute outcome of a closed poll (null = no quorum, true = passed, false = failed)
function computePollOutcome(
  vote_counts,
  total_votes,
  member_count,
  quorum_pct,
  pass_pct,
) {
  if (quorum_pct > 0 && member_count > 0) {
    const needed = Math.ceil((member_count * quorum_pct) / 100);
    if (total_votes < needed) return null; // quorum not met
  }
  if (total_votes === 0) return null;
  const maxVotes = Math.max(...vote_counts);
  const leadingPct = Math.round((maxVotes / total_votes) * 100);
  return leadingPct >= pass_pct;
}

// Helper: after a vote, check thresholds and auto-close + advance request if passed
async function checkPollThreshold(postId) {
  try {
    const { rows: polls } = await pool.query(
      `SELECT p.id, p.title AS question, pp.options, pp.quorum_pct, pp.pass_pct, pp.request_id, pp.pending_user_id, pp.closed
       FROM hub_posts p JOIN hub_post_polls pp ON pp.post_id = p.id WHERE p.id = $1`,
      [postId],
    );
    const poll = polls[0];
    if (!poll || poll.closed) return;

    const { rows: votes } = await pool.query(
      `SELECT option_index FROM hub_post_poll_votes WHERE post_id = $1`,
      [postId],
    );
    const { rows: members } = await pool.query(
      `SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved'`,
    );
    const memberCount = parseInt(members[0].c, 10);
    const totalVotes = votes.length;
    const voteCounts = Array.from(
      { length: poll.options.length },
      (_, i) => votes.filter((v) => v.option_index === i).length,
    );

    // Only auto-close if quorum is set AND met, or if pass_pct is 100 (unanimous required)
    if (poll.quorum_pct === 0) return; // no auto-close without a quorum target
    const needed = Math.ceil((memberCount * poll.quorum_pct) / 100);
    if (totalVotes < needed) return; // quorum not yet met

    const outcome = computePollOutcome(
      voteCounts,
      totalVotes,
      memberCount,
      poll.quorum_pct,
      poll.pass_pct,
    );
    if (outcome === null) return;

    // Close the poll
    await pool.query(`UPDATE hub_post_polls SET closed = TRUE WHERE post_id = $1`, [
      postId,
    ]);
    logMod(
      null,
      'close_poll',
      'poll',
      postId,
      poll.question,
      'Auto-closed: quorum reached',
      { outcome, total_votes: totalVotes, member_count: memberCount },
    );

    // Advance linked request if passed
    if (poll.request_id && outcome === true) {
      await pool.query(
        `UPDATE hub_requests SET status = 'approved', updated_at = NOW() WHERE id = $1 AND status NOT IN ('shipped','declined','approved')`,
        [poll.request_id],
      );
      logMod(
        null,
        'approve_request',
        'request',
        poll.request_id,
        null,
        'Auto-approved: linked poll passed',
        { poll_id: postId },
      );
    }

    // Advance a linked membership vote, either way -- unlike requests, a failed
    // membership poll has a real, final outcome (rejected), not just "left alone".
    if (poll.pending_user_id) {
      const nextStatus = outcome === true ? 'approved' : 'rejected';
      const { rows: updated } = await pool.query(
        `UPDATE hub_users SET status = $1 WHERE id = $2 AND status = 'pending' RETURNING id, username`,
        [nextStatus, poll.pending_user_id],
      );
      if (updated[0]) {
        logMod(
          null,
          nextStatus === 'approved' ? 'approve_member' : 'reject_member',
          'user',
          updated[0].id,
          updated[0].username,
          nextStatus === 'approved' ? 'Auto-approved: member vote passed' : 'Auto-rejected: member vote did not pass',
          { poll_id: postId },
        );
        if (nextStatus === 'approved') {
          notifyUser(updated[0].id, 'account_approved', null, null).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.error('checkPollThreshold error:', err);
  }
}

// Vote on a poll post (any member, one vote per poll — upsert to allow changing)
app.post('/api/posts/:id/vote', authenticate, async (req, res) => {
  const { option_index } = req.body || {};
  if (typeof option_index !== 'number' || option_index < 0)
    return res
      .status(400)
      .json({ error: 'option_index must be a non-negative integer' });
  try {
    const { rows: poll } = await pool.query(
      `SELECT p.id, pp.options, pp.closed, pp.closes_at, pp.quorum_pct
       FROM hub_posts p JOIN hub_post_polls pp ON pp.post_id = p.id
       WHERE p.id = $1 AND p.category = 'POLL'`,
      [req.params.id],
    );
    if (!poll[0]) return res.status(404).json({ error: 'Poll not found' });
    if (
      poll[0].closed ||
      (poll[0].closes_at && new Date(poll[0].closes_at) < new Date())
    )
      return res.status(400).json({ error: 'Poll is closed' });
    if (option_index >= poll[0].options.length)
      return res.status(400).json({ error: 'Invalid option_index' });
    await pool.query(
      `INSERT INTO hub_post_poll_votes (post_id, voter_id, option_index)
       VALUES ($1, $2, $3)
       ON CONFLICT (post_id, voter_id) DO UPDATE SET option_index = $3, created_at = NOW()`,
      [req.params.id, req.user.id, option_index],
    );
    // Fire-and-forget threshold check
    if (poll[0].quorum_pct > 0) checkPollThreshold(req.params.id);
    res.json({ ok: true, option_index });
  } catch (err) {
    console.error('Vote error:', err);
    res.status(500).json({ error: 'Failed to record vote' });
  }
});

// Close a poll post manually (author or moderator/admin)
app.patch('/api/posts/:id/close', authenticate, async (req, res) => {
  try {
    const { rows: check } = await pool.query(
      `SELECT p.author_id, p.title AS question, pp.request_id, pp.quorum_pct, pp.pass_pct
       FROM hub_posts p JOIN hub_post_polls pp ON pp.post_id = p.id
       WHERE p.id = $1 AND p.category = 'POLL'`,
      [req.params.id],
    );
    if (!check[0]) return res.status(404).json({ error: 'Poll not found' });
    if (check[0].author_id !== req.user.id && !isMod(req.user))
      return res.status(403).json({ error: 'Not authorised' });
    const poll = check[0];

    await pool.query(`UPDATE hub_post_polls SET closed = TRUE WHERE post_id = $1`, [req.params.id]);

    // Compute outcome and advance linked request if passed
    const { rows: votes } = await pool.query(
      `SELECT option_index FROM hub_post_poll_votes WHERE post_id = $1`,
      [req.params.id],
    );
    const { rows: members } = await pool.query(
      `SELECT COUNT(*) AS c FROM hub_users WHERE status = 'approved'`,
    );
    const memberCount = parseInt(members[0].c, 10);
    const totalVotes = votes.length;
    const optionCountRes = await pool.query(
      `SELECT options FROM hub_post_polls WHERE post_id = $1`,
      [req.params.id],
    );
    const optionCount = (optionCountRes.rows[0]?.options ?? []).length;
    const fullCounts = Array.from(
      { length: optionCount },
      (_, i) => votes.filter((v) => v.option_index === i).length,
    );
    const outcome = computePollOutcome(
      fullCounts,
      totalVotes,
      memberCount,
      poll.quorum_pct,
      poll.pass_pct,
    );

    logMod(
      req.user.id,
      'close_poll',
      'poll',
      req.params.id,
      poll.question,
      null,
      { outcome, total_votes: totalVotes },
    );

    if (poll.request_id && outcome === true) {
      await pool.query(
        `UPDATE hub_requests SET status = 'approved', updated_at = NOW() WHERE id = $1 AND status NOT IN ('shipped','declined','approved')`,
        [poll.request_id],
      );
      logMod(
        req.user.id,
        'approve_request',
        'request',
        poll.request_id,
        null,
        'Poll passed',
        { poll_id: req.params.id },
      );
    }

    res.json({ ok: true, passed: outcome });
  } catch (err) {
    console.error('Close poll error:', err);
    res.status(500).json({ error: 'Failed to close poll' });
  }
});

// Edit a poll post's content (author or moderator/admin). Changing the options
// invalidates existing votes — their option_index no longer means what it used
// to — so votes are cleared when options actually change; question/date/
// threshold-only edits leave votes intact.
app.patch('/api/posts/:id/poll', authenticate, async (req, res) => {
  const { question, options, closes_at, quorum_pct, pass_pct } = req.body || {};

  try {
    const { rows: existingRows } = await pool.query(
      `SELECT p.author_id, p.title AS question, pp.options, pp.closes_at, pp.quorum_pct, pp.pass_pct
       FROM hub_posts p JOIN hub_post_polls pp ON pp.post_id = p.id
       WHERE p.id = $1 AND p.category = 'POLL'`,
      [req.params.id],
    );
    const existing = existingRows[0];
    if (!existing) return res.status(404).json({ error: 'Poll not found' });
    if (existing.author_id !== req.user.id && !isMod(req.user))
      return res.status(403).json({ error: 'Not authorised' });

    const nextQuestion = question !== undefined ? question : existing.question;
    if (!nextQuestion?.trim())
      return res.status(400).json({ error: 'question is required' });

    let nextOptions = existing.options;
    let optionsChanged = false;
    if (options !== undefined) {
      if (!Array.isArray(options) || options.length < 2 || options.length > 5)
        return res
          .status(400)
          .json({ error: 'options must be an array of 2–5 strings' });
      if (options.some((o) => typeof o !== 'string' || !o.trim()))
        return res
          .status(400)
          .json({ error: 'All options must be non-empty strings' });
      nextOptions = options.map((o) => o.trim());
      optionsChanged = JSON.stringify(nextOptions) !== JSON.stringify(existing.options);
    }

    const nextQuorum =
      typeof quorum_pct === 'number' ? Math.min(100, Math.max(0, quorum_pct)) : existing.quorum_pct;
    const nextPass =
      typeof pass_pct === 'number' ? Math.min(100, Math.max(1, pass_pct)) : existing.pass_pct;
    const nextClosesAt = closes_at !== undefined ? closes_at || null : existing.closes_at;

    await pool.query(`UPDATE hub_posts SET title = $1, updated_at = NOW() WHERE id = $2`, [
      nextQuestion.trim(),
      req.params.id,
    ]);
    const { rows } = await pool.query(
      `UPDATE hub_post_polls
       SET options = $1, closes_at = $2, quorum_pct = $3, pass_pct = $4
       WHERE post_id = $5
       RETURNING post_id, options, closes_at, closed, request_id, quorum_pct, pass_pct`,
      [JSON.stringify(nextOptions), nextClosesAt, nextQuorum, nextPass, req.params.id],
    );

    if (optionsChanged) {
      await pool.query(`DELETE FROM hub_post_poll_votes WHERE post_id = $1`, [req.params.id]);
    }

    logMod(
      req.user.id,
      'edit_poll',
      'poll',
      req.params.id,
      nextQuestion.trim(),
      optionsChanged ? 'Options changed — votes reset' : null,
      { quorum_pct: nextQuorum, pass_pct: nextPass },
    );

    res.json({ id: req.params.id, title: nextQuestion.trim(), ...rows[0] });
  } catch (err) {
    console.error('Edit poll error:', err);
    res.status(500).json({ error: 'Failed to edit poll' });
  }
});

// Reopen a closed poll post (author or moderator/admin) — undoes both explicit
// closure and an expired closes_at deadline. Without a new closes_at, the poll
// reopens with no deadline (open until manually closed again) so it doesn't
// immediately re-close itself against the stale date. If a linked feature
// request was auto-approved because this poll passed, revert it to "under
// review" so the request's status stays consistent with the poll being open again.
app.patch('/api/posts/:id/reopen', authenticate, async (req, res) => {
  const { closes_at } = req.body || {};

  try {
    const { rows: check } = await pool.query(
      `SELECT p.author_id, p.title AS question, pp.request_id
       FROM hub_posts p JOIN hub_post_polls pp ON pp.post_id = p.id
       WHERE p.id = $1 AND p.category = 'POLL'`,
      [req.params.id],
    );
    if (!check[0]) return res.status(404).json({ error: 'Poll not found' });
    if (check[0].author_id !== req.user.id && !isMod(req.user))
      return res.status(403).json({ error: 'Not authorised' });
    const poll = check[0];

    await pool.query(
      `UPDATE hub_post_polls SET closed = FALSE, closes_at = $1 WHERE post_id = $2`,
      [closes_at || null, req.params.id],
    );

    if (poll.request_id) {
      const { rows: reverted } = await pool.query(
        `UPDATE hub_requests SET status = 'under_review', updated_at = NOW()
         WHERE id = $1 AND status = 'approved'
         RETURNING id`,
        [poll.request_id],
      );
      if (reverted[0]) {
        logMod(req.user.id, 'reopen_request', 'request', poll.request_id, null, 'Poll reopened', {
          poll_id: req.params.id,
        });
      }
    }

    logMod(req.user.id, 'reopen_poll', 'poll', req.params.id, poll.question, null, {});
    res.json({ ok: true });
  } catch (err) {
    console.error('Reopen poll error:', err);
    res.status(500).json({ error: 'Failed to reopen poll' });
  }
});

// ── Key registry routes ───────────────────────────────────
// Server stores public keys only — private keys never leave the client.

// Register / update own public key
app.post('/api/keys', authenticate, async (req, res) => {
  const { publicKeyJwk } = req.body || {};
  if (!publicKeyJwk || typeof publicKeyJwk !== 'string') {
    return res.status(400).json({ error: 'publicKeyJwk required' });
  }
  try {
    await pool.query(
      `INSERT INTO hub_user_keys (user_id, public_key, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id) DO UPDATE SET public_key = EXCLUDED.public_key, updated_at = NOW()`,
      [req.user.id, publicKeyJwk],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// NOTE: /api/keys/backup MUST come before /api/keys/:userId to avoid the wildcard swallowing it.

// Store own encrypted key backup (server never sees plaintext keys)
app.post('/api/keys/backup', authenticate, async (req, res) => {
  const { encrypted_payload, salt, iv } = req.body || {};
  if (!encrypted_payload || !salt || !iv) {
    return res
      .status(400)
      .json({ error: 'encrypted_payload, salt, and iv are required' });
  }
  try {
    await pool.query(
      `INSERT INTO hub_key_backups (user_id, encrypted_payload, salt, iv, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (user_id) DO UPDATE SET encrypted_payload = EXCLUDED.encrypted_payload, salt = EXCLUDED.salt, iv = EXCLUDED.iv, updated_at = NOW()`,
      [req.user.id, encrypted_payload, salt, iv],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Retrieve own encrypted key backup (for cross-device recovery)
app.get('/api/keys/backup', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT encrypted_payload, salt, iv FROM hub_key_backups WHERE user_id = $1',
      [req.user.id],
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'No backup found' });
    res.json(r.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get any user's public key (for encrypting to them)
app.get('/api/keys/:userId', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT public_key FROM hub_user_keys WHERE user_id = $1',
      [req.params.userId],
    );
    if (!r.rows[0])
      return res.status(404).json({ error: 'No key registered for this user' });
    res.json({ publicKeyJwk: r.rows[0].public_key });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Notes routes (private, owner-only) ────────────────────

app.get('/api/notes', authenticate, async (req, res) => {
  try {
    const archived = req.query.archived === 'true';
    const { rows } = await pool.query(
      `SELECT id, owner_id, title, body_rich, body_plain, is_pinned, is_archived, is_public, is_web_public, color, created_at, updated_at
       FROM hub_notes
       WHERE owner_id = $1 AND is_archived = $2
       ORDER BY is_pinned DESC, updated_at DESC`,
      [req.user.id, archived],
    );
    res.json({ notes: rows });
  } catch (err) {
    console.error('List notes error:', err);
    res.status(500).json({ error: 'Failed to load notes' });
  }
});

app.get('/api/notes/:id', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, owner_id, title, body_rich, body_plain, is_pinned, is_archived, is_public, is_web_public, color, created_at, updated_at
       FROM hub_notes WHERE id = $1`,
      [req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Note not found' });
    // Owner can always read; others can only read public, non-archived notes
    const note = rows[0];
    if (
      note.owner_id !== req.user.id &&
      (!note.is_public || note.is_archived)
    ) {
      return res.status(404).json({ error: 'Note not found' });
    }
    res.json(note);
  } catch (err) {
    console.error('Get note error:', err);
    res.status(500).json({ error: 'Failed to get note' });
  }
});

app.post('/api/notes', authenticate, async (req, res) => {
  try {
    const {
      title = '',
      body_rich = null,
      body_plain = '',
      color = null,
    } = req.body;
    const { rows } = await pool.query(
      `INSERT INTO hub_notes (owner_id, title, body_rich, body_plain, color)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, owner_id, title, body_rich, body_plain, is_pinned, is_archived, is_public, color, created_at, updated_at`,
      [
        req.user.id,
        title,
        body_rich ? JSON.stringify(body_rich) : null,
        body_plain,
        color,
      ],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Create note error:', err);
    res.status(500).json({ error: 'Failed to create note' });
  }
});

app.patch('/api/notes/:id', authenticate, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(
      `SELECT id FROM hub_notes WHERE id = $1 AND owner_id = $2`,
      [req.params.id, req.user.id],
    );
    if (!existing[0]) return res.status(404).json({ error: 'Note not found' });

    const isAdminOrMod = req.user.is_admin || req.user.role === 'moderator';

    // is_web_public is an unlisted, link-only share (never surfaced in any
    // public listing — see GET /api/public/notes, which filters on
    // is_blog_published) so any member may enable it on their own note.
    // Only is_blog_published makes a note publicly discoverable and stays
    // admin/mod-gated.
    if (req.body.is_blog_published === true && !isAdminOrMod) {
      return res.status(403).json({
        error: 'Only admins and moderators can publish notes to the blog',
      });
    }

    const allowed = [
      'title',
      'body_rich',
      'body_plain',
      'is_pinned',
      'is_archived',
      'is_public',
      'is_web_public',
      'is_blog_published',
      'web_body_plain',
      'web_body_rich',
      'color',
    ];
    const updates = [];
    const values = [];
    let i = 1;
    for (const key of allowed) {
      if (key in req.body) {
        updates.push(`${key} = $${i++}`);
        values.push(
          (key === 'body_rich' || key === 'web_body_rich') && req.body[key]
            ? JSON.stringify(req.body[key])
            : req.body[key],
        );
      }
    }
    if (!updates.length)
      return res.status(400).json({ error: 'Nothing to update' });
    updates.push(`updated_at = NOW()`);
    values.push(req.params.id);

    const { rows } = await pool.query(
      `UPDATE hub_notes SET ${updates.join(', ')} WHERE id = $${i}
       RETURNING id, owner_id, title, body_rich, body_plain, is_pinned, is_archived,
                 is_public, is_web_public, is_blog_published, web_body_plain, web_body_rich,
                 color, created_at, updated_at`,
      values,
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Update note error:', err);
    res.status(500).json({ error: 'Failed to update note' });
  }
});

// Public notes for a user's profile — returns non-archived public notes (auth required, any member)
app.get('/api/members/:userId/public-notes', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, owner_id, title, body_plain, body_rich, is_pinned, is_archived, is_public, color, created_at, updated_at
       FROM hub_notes
       WHERE owner_id = $1 AND is_public = TRUE AND is_archived = FALSE
       ORDER BY is_pinned DESC, updated_at DESC`,
      [req.params.userId],
    );
    res.json({ notes: rows });
  } catch (err) {
    console.error('Public notes error:', err);
    res.status(500).json({ error: 'Failed to load public notes' });
  }
});

app.delete('/api/notes/:id', authenticate, async (req, res) => {
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM hub_notes WHERE id = $1 AND owner_id = $2`,
      [req.params.id, req.user.id],
    );
    if (!rowCount) return res.status(404).json({ error: 'Note not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Delete note error:', err);
    res.status(500).json({ error: 'Failed to delete note' });
  }
});

// Fork a note — copies a public note into the current user's notes
app.post('/api/notes/:id/fork', authenticate, async (req, res) => {
  try {
    const {
      rows: [source],
    } = await pool.query(
      `SELECT n.*, u.username AS owner_username
         FROM hub_notes n JOIN hub_users u ON n.owner_id = u.id
        WHERE n.id = $1`,
      [req.params.id],
    );
    if (!source) return res.status(404).json({ error: 'Note not found' });
    if (source.owner_id === req.user.id)
      return res.status(400).json({ error: 'Cannot fork your own note' });
    if (!source.is_public || source.is_archived)
      return res.status(403).json({ error: 'Note is not public' });

    const {
      rows: [fork],
    } = await pool.query(
      `INSERT INTO hub_notes
         (owner_id, title, body_rich, body_plain, color, forked_from_note_id, forked_from_username)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        req.user.id,
        source.title,
        source.body_rich,
        source.body_plain,
        source.color,
        source.id,
        source.owner_username,
      ],
    );
    res.status(201).json(fork);
  } catch (err) {
    console.error('Fork note error:', err);
    res.status(500).json({ error: 'Failed to fork note' });
  }
});

// Public vendor profile — no auth required, only if web_public = true
app.get('/api/public/vendors/:slug', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM hub_vendors WHERE slug = $1 AND web_public = TRUE`,
      [req.params.slug],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Vendor not found or not public' });
    const vendor = rows[0];
    const { rows: listings } = await pool.query(
      `SELECT * FROM hub_listings WHERE vendor_id = $1 AND is_active = TRUE ORDER BY created_at DESC`,
      [vendor.id],
    );
    res.json({ vendor, listings });
  } catch (err) {
    console.error('Public vendor error:', err);
    res.status(500).json({ error: 'Failed to load vendor' });
  }
});

// Public notes feed — no auth required, returns all web_public notes for blog use
app.get('/api/public/notes', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 50);
    const { rows } = await pool.query(
      `SELECT n.id, n.title, n.web_body_plain, n.color, n.created_at, n.updated_at,
              u.username AS author
       FROM hub_notes n
       JOIN hub_users u ON n.owner_id = u.id
       WHERE n.is_blog_published = TRUE AND n.is_archived = FALSE
       ORDER BY n.updated_at DESC
       LIMIT $1`,
      [limit],
    );
    res.json({ notes: rows });
  } catch (err) {
    console.error('Public notes feed error:', err);
    res.status(500).json({ error: 'Failed to load notes feed' });
  }
});

// Public note share — no auth required, only if is_web_public = true
app.get('/api/public/notes/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT n.id, n.owner_id, u.username AS author, n.title,
              n.web_body_plain, n.web_body_rich, n.color, n.created_at, n.updated_at
       FROM hub_notes n
       JOIN hub_users u ON n.owner_id = u.id
       WHERE n.id = $1 AND n.is_web_public = TRUE AND n.is_archived = FALSE`,
      [req.params.id],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Note not found or not public' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Public note error:', err);
    res.status(500).json({ error: 'Failed to load note' });
  }
});

// Public profile — no auth, only if profile_visibility = 'public'
app.get('/api/public/profile/:username', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id AS user_id, username, display_name,
              CASE WHEN location_visible THEN location ELSE NULL END AS location, location_visible, bio, tags,
              avatar_url, created_at, profile_headline,
              banner_mode, banner_color, banner_gradient_from, banner_gradient_to, banner_image_file_name,
              website, role
       FROM hub_users
       WHERE username = $1 AND profile_visibility = 'public' AND status = 'approved'`,
      [req.params.username],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Profile not found or not public' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Public profile error:', err);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// Public profile posts — no auth, only posts where visibility = 'inherit' on a public profile
app.get('/api/public/profile/:username/posts', async (req, res) => {
  try {
    const lim = Math.min(parseInt(req.query.limit) || 30, 50);
    const { rows } = await pool.query(
      `SELECT p.id, p.category, p.title, p.body, p.created_at, p.event_date, p.event_location,
              u.username AS author_username, u.id AS author_id,
              f.file_name AS media_file_name,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count
       FROM hub_posts p
       JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       WHERE u.username = $1
         AND u.profile_visibility = 'public'
         AND p.visibility = 'inherit'
         AND (p.space_id IS NULL OR p.shared_to_feed = TRUE)
       ORDER BY p.created_at DESC
       LIMIT $2`,
      [req.params.username, lim],
    );
    res.json({ posts: rows });
  } catch (err) {
    console.error('Public profile posts error:', err);
    res.status(500).json({ error: 'Failed to load posts' });
  }
});

// Public profile notes — no auth, only web-public notes from public profiles
app.get('/api/public/profile/:username/notes', async (req, res) => {
  try {
    const lim = Math.min(parseInt(req.query.limit) || 5, 10);
    const { rows } = await pool.query(
      `SELECT n.id, n.title, n.web_body_plain, n.color, n.is_pinned, n.created_at, n.updated_at
       FROM hub_notes n
       JOIN hub_users u ON n.owner_id = u.id
       WHERE u.username = $1
         AND u.profile_visibility = 'public'
         AND n.is_web_public = TRUE
         AND n.is_archived = FALSE
       ORDER BY n.is_pinned DESC, n.updated_at DESC
       LIMIT $2`,
      [req.params.username, lim],
    );
    res.json({ notes: rows });
  } catch (err) {
    console.error('Public profile notes error:', err);
    res.status(500).json({ error: 'Failed to load notes' });
  }
});

// Public profile pins — no auth, all pins from public profiles
app.get('/api/public/profile/:username/pins', async (req, res) => {
  try {
    const lim = Math.min(parseInt(req.query.limit) || 5, 10);
    const { rows } = await pool.query(
      `SELECT p.id, p.latitude, p.longitude, p.title, p.description, p.category, p.created_at
       FROM hub_atlas_pins p
       JOIN hub_users u ON p.author_id = u.id
       WHERE u.username = $1
         AND u.profile_visibility = 'public'
       ORDER BY p.created_at DESC
       LIMIT $2`,
      [req.params.username, lim],
    );
    res.json({ pins: rows });
  } catch (err) {
    console.error('Public profile pins error:', err);
    res.status(500).json({ error: 'Failed to load pins' });
  }
});

// Public single post — no auth. Public either because the author's whole
// profile is public (default-visibility posts only — 'hub'/'private' stay
// gated even then), or because the post lives in a web_public space, which
// already exposes every post in it unfiltered via GET /api/public/spaces/:slug
// — this just makes the same post individually linkable/shareable.
app.get('/api/public/posts/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.category, p.title, p.body, p.created_at, p.updated_at,
              p.event_date, p.event_location,
              u.username AS author_username, u.id AS author_id,
              u.display_name, u.avatar_url,
              f.file_name AS media_file_name,
              s.slug AS space_slug, s.name AS space_name,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
              (SELECT COUNT(*) FROM hub_event_rsvps er WHERE er.post_id = p.id)::int AS rsvp_count,
              pp.options AS poll_options, pp.closes_at AS poll_closes_at, pp.closed AS poll_closed,
              pp.request_id AS poll_request_id, pp.quorum_pct AS poll_quorum_pct, pp.pass_pct AS poll_pass_pct
       FROM hub_posts p
       JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_files f ON p.media_file_id = f.id
       LEFT JOIN hub_spaces s ON s.id = p.space_id
       LEFT JOIN hub_post_polls pp ON pp.post_id = p.id
       WHERE p.id = $1
         AND (
           s.web_public = TRUE
           OR (p.visibility = 'inherit' AND u.profile_visibility = 'public' AND (p.space_id IS NULL OR p.shared_to_feed = TRUE))
         )`,
      [req.params.id],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Post not found or not public' });
    const [withPoll] = await attachPollData(rows, null);
    res.json(withPoll);
  } catch (err) {
    console.error('Public post error:', err);
    res.status(500).json({ error: 'Failed to load post' });
  }
});

// Public space share — no auth required, only if web_public = true (or SP society)
app.get('/api/public/spaces/:slug', async (req, res) => {
  try {
    // SP proxy spaces: societies are inherently public — no web_public flag needed
    const sp = await getSpacesProvider();
    if (sp && isSPSlug(req.params.slug)) {
      const [spaceResult, postsResult] = await Promise.all([
        proxyToApp(
          sp,
          `/societies/${req.params.slug}`,
          'GET',
          undefined,
          null,
        ).catch(() => ({ status: 502, data: null })),
        proxyToApp(
          sp,
          `/societies/${req.params.slug}/posts`,
          'GET',
          undefined,
          null,
        ).catch(() => ({ status: 200, data: [] })),
      ]);
      if (spaceResult.status !== 200)
        return res.status(404).json({ error: 'Space not found' });
      return res.json({
        space: spaceResult.data,
        posts: postsResult.status === 200 ? postsResult.data : [],
      });
    }

    const { rows: spaceRows } = await pool.query(
      `SELECT id, slug, name, description, visibility, banner_mode, banner_color,
              banner_gradient_from, banner_gradient_to, banner_image_file_name,
              web_public, created_at, updated_at,
              (SELECT COUNT(*) FROM hub_space_members WHERE space_id = hub_spaces.id AND status = 'active') AS member_count
       FROM hub_spaces WHERE slug = $1 AND web_public = TRUE`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found or not public' });
    const space = spaceRows[0];
    const { rows: posts } = await pool.query(
      `SELECT p.id, p.title, p.body, p.category, p.created_at,
              hf.file_name AS media_file_name,
              u.username AS author_username,
              (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id) AS reply_count
       FROM hub_posts p
       JOIN hub_users u ON u.id = p.author_id
       LEFT JOIN hub_files hf ON hf.id = p.media_file_id
       WHERE p.space_id = $1
       ORDER BY p.created_at DESC LIMIT 50`,
      [space.id],
    );
    res.json({ space, posts });
  } catch (err) {
    console.error('Public space error:', err);
    res.status(500).json({ error: 'Failed to load space' });
  }
});

// Public space file — no auth, only if space is web_public
app.get('/api/public/spaces/:slug/files/:filename', async (req, res) => {
  try {
    // req.params.filename is already URL-decoded by Express — see the note
    // on the other file routes' identical fix (2026-09-16).
    const fileName = req.params.filename;
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1 AND web_public = TRUE`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found or not public' });
    const { rows } = await pool.query(
      `SELECT file_key, file_name, mime_type, size_bytes FROM hub_files WHERE file_name = $1 AND space_id = $2 LIMIT 1`,
      [fileName, spaceRows[0].id],
    );
    if (!rows[0]) return res.status(404).json({ error: 'File not found' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });
    const { contentType, disposition } = getSafeInlineContentType(rows[0].mime_type);
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${sanitizeFilename(rows[0].file_name)}"`,
    );
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (rows[0].size_bytes) res.setHeader('Content-Length', rows[0].size_bytes);
    const stream = await minioClient.getObject(
      STORAGE_BUCKET,
      rows[0].file_key,
    );
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Atlas pin routes ───────────────────────────────────────

const ATLAS_CATEGORIES = ['meetup', 'safety', 'avoid', 'infrastructure', 'poi', 'aid', 'green', 'event'];

const PIN_ATTACH_AGG = `
  COALESCE(
    JSON_AGG(JSON_BUILD_OBJECT(
      'file_id', hf.id, 'file_name', hf.file_name,
      'mime_type', hf.mime_type, 'size', hf.size_bytes
    )) FILTER (WHERE hf.id IS NOT NULL),
    '[]'
  ) AS attachments
`;

// Replaces a pin's linked attachments with exactly `fileIds` (ignoring any
// unknown/foreign file ids rather than failing the whole request).
async function setPinAttachments(pinId, fileIds) {
  await pool.query('DELETE FROM hub_atlas_pin_attachments WHERE pin_id = $1', [pinId]);
  for (const fileId of fileIds) {
    await pool
      .query(
        `INSERT INTO hub_atlas_pin_attachments (pin_id, file_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [pinId, fileId],
      )
      .catch(() => {});
  }
}

// List all pins
app.get('/api/atlas/pins', authenticate, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.id, p.latitude, p.longitude, p.title, p.description, p.category,
              p.image_file_name, p.event_post_id, p.created_at,
              (SELECT COUNT(*) FROM hub_atlas_pin_replies r WHERE r.pin_id = p.id)::int AS reply_count,
              u.id AS author_id, u.username AS author_username, ${PIN_ATTACH_AGG}
       FROM hub_atlas_pins p
       LEFT JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_atlas_pin_attachments hpa ON hpa.pin_id = p.id
       LEFT JOIN hub_files hf ON hf.id = hpa.file_id
       GROUP BY p.id, u.id, u.username
       ORDER BY p.created_at DESC`,
    );
    res.json({ pins: rows });
  } catch (err) {
    console.error('List atlas pins error:', err);
    res.status(500).json({ error: 'Failed to list pins' });
  }
});

// Create a pin
app.post('/api/atlas/pins', authenticate, async (req, res) => {
  const { latitude, longitude, title, description, category, image_file_name, attachment_ids, event_post_id } = req.body || {};

  if (!title?.trim())
    return res.status(400).json({ error: 'Title is required' });
  if (typeof latitude !== 'number' || typeof longitude !== 'number') {
    return res
      .status(400)
      .json({ error: 'latitude and longitude must be numbers' });
  }
  if (!ATLAS_CATEGORIES.includes(category)) {
    return res.status(400).json({
      error: `category must be one of: ${ATLAS_CATEGORIES.join(', ')}`,
    });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_atlas_pins (author_id, latitude, longitude, title, description, category, image_file_name, event_post_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, latitude, longitude, title, description, category, image_file_name, event_post_id, created_at`,
      [
        req.user.id,
        latitude,
        longitude,
        title.trim(),
        description?.trim() || null,
        category,
        image_file_name || null,
        event_post_id || null,
      ],
    );

    let attachments = [];
    if (Array.isArray(attachment_ids) && attachment_ids.length > 0) {
      await setPinAttachments(rows[0].id, attachment_ids);
      const { rows: fileRows } = await pool.query(
        `SELECT id AS file_id, file_name, mime_type, size_bytes AS size FROM hub_files WHERE id = ANY($1)`,
        [attachment_ids],
      );
      attachments = fileRows;
    }

    res.json({ ...rows[0], author_id: req.user.id, author_username: req.user.username, attachments });
  } catch (err) {
    console.error('Create atlas pin error:', err);
    res.status(500).json({ error: 'Failed to create pin' });
  }
});

// Edit a pin (author only — moderators/admins can delete a pin but not rewrite its content)
app.patch('/api/atlas/pins/:id', authenticate, async (req, res) => {
  const { title, description, category, image_file_name, attachment_ids } = req.body || {};

  if (!title?.trim())
    return res.status(400).json({ error: 'Title is required' });
  if (!ATLAS_CATEGORIES.includes(category)) {
    return res.status(400).json({
      error: `category must be one of: ${ATLAS_CATEGORIES.join(', ')}`,
    });
  }

  try {
    const { rows: updated } = await pool.query(
      `UPDATE hub_atlas_pins
       SET title = $1, description = $2, category = $3, image_file_name = $4
       WHERE id = $5 AND author_id = $6
       RETURNING id`,
      [
        title.trim(),
        description?.trim() || null,
        category,
        image_file_name || null,
        req.params.id,
        req.user.id,
      ],
    );
    if (!updated[0])
      return res.status(404).json({ error: 'Pin not found or not authorized' });

    if (Array.isArray(attachment_ids))
      await setPinAttachments(updated[0].id, attachment_ids);

    const { rows } = await pool.query(
      `SELECT p.id, p.latitude, p.longitude, p.title, p.description, p.category,
              p.image_file_name, p.event_post_id, p.created_at, u.id AS author_id, u.username AS author_username, ${PIN_ATTACH_AGG}
       FROM hub_atlas_pins p
       LEFT JOIN hub_users u ON p.author_id = u.id
       LEFT JOIN hub_atlas_pin_attachments hpa ON hpa.pin_id = p.id
       LEFT JOIN hub_files hf ON hf.id = hpa.file_id
       WHERE p.id = $1
       GROUP BY p.id, u.id, u.username`,
      [updated[0].id],
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Update atlas pin error:', err);
    res.status(500).json({ error: 'Failed to update pin' });
  }
});

// Delete a pin (author or admin)
app.delete('/api/atlas/pins/:id', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `DELETE FROM hub_atlas_pins WHERE id = $1 AND (author_id = $2 OR $3 = true) RETURNING id`,
      [req.params.id, req.user.id, req.user.is_admin],
    );
    if (!rows[0])
      return res.status(404).json({ error: 'Pin not found or not authorized' });
    res.sendStatus(204);
  } catch (err) {
    console.error('Delete atlas pin error:', err);
    res.status(500).json({ error: 'Failed to delete pin' });
  }
});

// List comments (with threading) for a pin — same shape/behavior as a post's
// hub_post_replies (see GET /api/posts/:id/replies), just scoped to a pin.
app.get('/api/atlas/pins/:id/replies', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.id, r.pin_id, r.body, r.created_at,
              u.id   AS author_id,       u.username  AS author_username,
              r.reply_to_reply_id,       r.reply_to_user_id,
              ru.username AS reply_to_username
       FROM hub_atlas_pin_replies r
       LEFT JOIN hub_users u  ON r.author_id        = u.id
       LEFT JOIN hub_users ru ON r.reply_to_user_id = ru.id
       WHERE r.pin_id = $1 AND ${blockedPairClause('r.author_id', 2)}
       ORDER BY r.created_at ASC`,
      [req.params.id, req.user.id],
    );
    res.json({ replies: rows });
  } catch (err) {
    console.error('List pin replies error:', err);
    res.status(500).json({ error: 'Failed to load comments' });
  }
});

// Post a comment (or a threaded reply to one) on a pin
app.post('/api/atlas/pins/:id/replies', authenticate, async (req, res) => {
  const { body, reply_to_reply_id, reply_to_user_id } = req.body || {};
  if (!body?.trim())
    return res.status(400).json({ error: 'Comment cannot be empty' });

  try {
    const pin = await pool.query('SELECT id, author_id FROM hub_atlas_pins WHERE id = $1', [req.params.id]);
    if (!pin.rows[0]) return res.status(404).json({ error: 'Pin not found' });

    const result = await pool.query(
      `INSERT INTO hub_atlas_pin_replies (pin_id, author_id, body, reply_to_reply_id, reply_to_user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, pin_id, body, created_at, reply_to_reply_id, reply_to_user_id`,
      [
        req.params.id,
        req.user.id,
        body.trim(),
        reply_to_reply_id || null,
        reply_to_user_id || null,
      ],
    );

    // Notify pin author (skip if commenting on your own pin) and, same as
    // post replies, whoever's specifically being replied to if different.
    const pinAuthorId = pin.rows[0].author_id;
    const notifiedUsers = new Set();
    if (pinAuthorId && pinAuthorId !== req.user.id) {
      notifiedUsers.add(pinAuthorId);
      notifyUser(pinAuthorId, 'pin_reply', req.user.id, req.params.id).catch(() => {});
    }
    if (reply_to_user_id && reply_to_user_id !== req.user.id && !notifiedUsers.has(reply_to_user_id)) {
      notifyUser(reply_to_user_id, 'pin_reply', req.user.id, req.params.id).catch(() => {});
    }

    let reply_to_username = null;
    if (reply_to_user_id) {
      const u = await pool.query('SELECT username FROM hub_users WHERE id = $1', [reply_to_user_id]);
      reply_to_username = u.rows[0]?.username ?? null;
    }

    res.json({
      ...result.rows[0],
      author_id: req.user.id,
      author_username: req.user.username,
      reply_to_username,
    });
  } catch (err) {
    console.error('Post pin reply error:', err);
    res.status(500).json({ error: 'Failed to post comment' });
  }
});

// ── Marketplace / Vendor routes ────────────────────────────────────────────

// All active listings (joined with vendor name)
app.get('/api/marketplace/listings', authenticate, async (req, res) => {
  const { category } = req.query;
  try {
    const params = [req.user.id];
    let query = `
      SELECT l.*, v.name AS vendor_name, v.logo_file_name AS vendor_logo_file_name
      FROM hub_listings l
      JOIN hub_vendors v ON l.vendor_id = v.id
      WHERE l.is_active = TRUE AND ${blockedPairClause('v.owner_user_id', 1)}
    `;
    if (category && category !== 'All') {
      params.push(category.toString().toUpperCase());
      query += ` AND UPPER(l.category) = $${params.length}`;
    }
    query += ' ORDER BY l.created_at DESC';
    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Get listings error:', err);
    res.status(500).json({ error: 'Failed to fetch listings' });
  }
});

// All vendors
app.get('/api/vendors', authenticate, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT v.*, COUNT(l.id)::int AS listing_count
      FROM hub_vendors v
      LEFT JOIN hub_listings l ON l.vendor_id = v.id AND l.is_active = TRUE
      GROUP BY v.id
      ORDER BY v.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch vendors' });
  }
});

// My vendor page — MUST be before /api/vendors/:id
app.get('/api/vendors/me', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM hub_vendors WHERE owner_user_id = $1',
      [req.user.id],
    );
    if (result.rows.length === 0)
      return res.status(404).json({ error: 'No vendor page' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch vendor' });
  }
});

// Single vendor + their listings
app.get('/api/vendors/:id', authenticate, async (req, res) => {
  try {
    const vendorResult = await pool.query(
      'SELECT * FROM hub_vendors WHERE id = $1',
      [req.params.id],
    );
    if (vendorResult.rows.length === 0)
      return res.status(404).json({ error: 'Vendor not found' });
    const listingsResult = await pool.query(
      'SELECT * FROM hub_listings WHERE vendor_id = $1 AND is_active = TRUE ORDER BY created_at DESC',
      [req.params.id],
    );
    res.json({ vendor: vendorResult.rows[0], listings: listingsResult.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch vendor' });
  }
});

// Create vendor page (one per user)
app.post('/api/vendors', authenticate, async (req, res) => {
  const {
    name,
    description,
    category,
    logo_file_name,
    banner_mode,
    banner_image_file_name,
    banner_color,
    banner_gradient_from,
    banner_gradient_to,
    contact_email,
    contact_phone,
    website,
    hours,
  } = req.body;
  if (!name?.trim())
    return res.status(400).json({ error: 'Vendor name is required' });

  const normalizedBannerMode = ['image', 'solid', 'gradient'].includes(
    banner_mode,
  )
    ? banner_mode
    : null;

  try {
    const slug = await generateVendorSlug(name.trim());
    const result = await pool.query(
      `
      INSERT INTO hub_vendors (
        owner_user_id, name, description, category,
        logo_file_name, banner_mode, banner_image_file_name, banner_color, banner_gradient_from, banner_gradient_to,
        contact_email, contact_phone, website, hours, slug
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *
    `,
      [
        req.user.id,
        name.trim(),
        description || null,
        category || 'General',
        logo_file_name || null,
        normalizedBannerMode,
        banner_image_file_name || null,
        banner_color || null,
        banner_gradient_from || null,
        banner_gradient_to || null,
        contact_email || null,
        contact_phone || null,
        website || null,
        hours || null,
        slug,
      ],
    );
    if (logo_file_name) {
      await pool.query(
        `UPDATE hub_files SET is_public = true
         WHERE owner_id = $1 AND file_name = $2`,
        [req.user.id, logo_file_name],
      );
    }
    if (banner_image_file_name) {
      await pool.query(
        `UPDATE hub_files SET is_public = true
         WHERE owner_id = $1 AND file_name = $2`,
        [req.user.id, banner_image_file_name],
      );
    }
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505')
      return res.status(409).json({ error: 'You already have a vendor page' });
    console.error('Create vendor error:', err);
    res.status(500).json({ error: 'Failed to create vendor page' });
  }
});

// ── Vendor slug generator ──────────────────────────────────
async function generateVendorSlug(name, excludeId = null) {
  const base =
    (name || 'vendor')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50) || 'vendor';
  let slug = base,
    n = 1;
  for (;;) {
    const q = excludeId
      ? `SELECT 1 FROM hub_vendors WHERE slug = $1 AND id != $2`
      : `SELECT 1 FROM hub_vendors WHERE slug = $1`;
    const { rows } = await pool.query(
      q,
      excludeId ? [slug, excludeId] : [slug],
    );
    if (!rows.length) return slug;
    slug = `${base}-${n++}`;
  }
}

// Update my vendor page
app.patch('/api/vendors/me', authenticate, async (req, res) => {
  const {
    name,
    description,
    category,
    logo_file_name,
    banner_mode,
    banner_image_file_name,
    banner_color,
    banner_gradient_from,
    banner_gradient_to,
    contact_email,
    contact_phone,
    website,
    hours,
    web_public,
  } = req.body;

  const normalizedBannerMode = ['image', 'solid', 'gradient'].includes(
    banner_mode,
  )
    ? banner_mode
    : null;

  try {
    const result = await pool.query(
      `
      UPDATE hub_vendors
      SET name          = COALESCE($1, name),
          description   = COALESCE($2, description),
          category      = COALESCE($3, category),
          logo_file_name = COALESCE($4, logo_file_name),
          banner_mode = COALESCE($5, banner_mode),
          banner_image_file_name = COALESCE($6, banner_image_file_name),
          banner_color = COALESCE($7, banner_color),
          banner_gradient_from = COALESCE($8, banner_gradient_from),
          banner_gradient_to = COALESCE($9, banner_gradient_to),
          contact_email = COALESCE($10, contact_email),
          contact_phone = COALESCE($11, contact_phone),
          website       = COALESCE($12, website),
          hours         = COALESCE($13, hours),
          web_public    = COALESCE($15, web_public),
          updated_at    = NOW()
      WHERE owner_user_id = $14
      RETURNING *
    `,
      [
        name || null,
        description || null,
        category || null,
        logo_file_name || null,
        normalizedBannerMode,
        banner_image_file_name || null,
        banner_color || null,
        banner_gradient_from || null,
        banner_gradient_to || null,
        contact_email || null,
        contact_phone || null,
        website || null,
        hours || null,
        req.user.id,
        web_public != null ? !!web_public : null,
      ],
    );
    if (result.rows.length === 0)
      return res.status(404).json({ error: 'Vendor page not found' });
    if (logo_file_name) {
      await pool.query(
        `UPDATE hub_files SET is_public = true
         WHERE owner_id = $1 AND file_name = $2`,
        [req.user.id, logo_file_name],
      );
    }
    if (banner_image_file_name) {
      await pool.query(
        `UPDATE hub_files SET is_public = true
         WHERE owner_id = $1 AND file_name = $2`,
        [req.user.id, banner_image_file_name],
      );
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update vendor page' });
  }
});

// Create a listing (user must have vendor page)
app.post('/api/marketplace/listings', authenticate, async (req, res) => {
  const {
    title,
    description,
    price,
    price_type,
    category,
    image_file_name,
    condition,
  } = req.body;
  if (!title?.trim())
    return res.status(400).json({ error: 'Title is required' });
  try {
    const vendorResult = await pool.query(
      'SELECT id FROM hub_vendors WHERE owner_user_id = $1',
      [req.user.id],
    );
    if (vendorResult.rows.length === 0) {
      return res
        .status(403)
        .json({ error: 'You need a vendor page to create listings' });
    }
    const vendorId = vendorResult.rows[0].id;
    const result = await pool.query(
      `
      INSERT INTO hub_listings (vendor_id, title, description, price, price_type, category, image_file_name, condition)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *
    `,
      [
        vendorId,
        title.trim(),
        description || null,
        price != null ? parseFloat(price) : null,
        price_type || 'fixed',
        category || 'Other',
        image_file_name || null,
        condition || null,
      ],
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('Create listing error:', err);
    res.status(500).json({ error: 'Failed to create listing' });
  }
});

// Update a listing (owner only)
app.patch('/api/marketplace/listings/:id', authenticate, async (req, res) => {
  const {
    title,
    description,
    price,
    price_type,
    category,
    image_file_name,
    condition,
    is_active,
  } = req.body;
  try {
    const check = await pool.query(
      `
      SELECT l.id FROM hub_listings l
      JOIN hub_vendors v ON l.vendor_id = v.id
      WHERE l.id = $1 AND v.owner_user_id = $2
    `,
      [req.params.id, req.user.id],
    );
    if (check.rows.length === 0)
      return res.status(403).json({ error: 'Not authorized' });
    const result = await pool.query(
      `
      UPDATE hub_listings
      SET title           = COALESCE($1, title),
          description     = COALESCE($2, description),
          price           = COALESCE($3::decimal, price),
          price_type      = COALESCE($4, price_type),
          category        = COALESCE($5, category),
          image_file_name = COALESCE($6, image_file_name),
          condition       = COALESCE($7, condition),
          is_active       = COALESCE($8, is_active),
          updated_at      = NOW()
      WHERE id = $9
      RETURNING *
    `,
      [
        title || null,
        description || null,
        price != null ? parseFloat(price) : null,
        price_type || null,
        category || null,
        image_file_name || null,
        condition || null,
        is_active != null ? is_active : null,
        req.params.id,
      ],
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update listing' });
  }
});

// Delete a listing (owner only)
app.delete('/api/marketplace/listings/:id', authenticate, async (req, res) => {
  try {
    const check = await pool.query(
      `
      SELECT l.id FROM hub_listings l
      JOIN hub_vendors v ON l.vendor_id = v.id
      WHERE l.id = $1 AND v.owner_user_id = $2
    `,
      [req.params.id, req.user.id],
    );
    if (check.rows.length === 0)
      return res.status(403).json({ error: 'Not authorized' });
    await pool.query('DELETE FROM hub_listings WHERE id = $1', [req.params.id]);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete listing' });
  }
});

// ── Marketplace banner config ────────────────────────────

const BANNER_CONFIG_KEYS = [
  'marketplace_banner_image',
  'marketplace_banner_position',
  'marketplace_banner_title',
  'marketplace_banner_subtitle',
];

app.get('/api/marketplace-config', authenticate, async (_req, res) => {
  try {
    const result = await pool.query(
      'SELECT key, value FROM hub_config WHERE key = ANY($1)',
      [BANNER_CONFIG_KEYS],
    );
    const config = {};
    result.rows.forEach((r) => {
      config[r.key] = r.value;
    });
    res.json(config);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/marketplace-config', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const entries = Object.entries(req.body || {}).filter(([k]) =>
    BANNER_CONFIG_KEYS.includes(k),
  );
  if (entries.length === 0)
    return res.status(400).json({ error: 'No valid fields provided' });
  try {
    for (const [key, value] of entries) {
      if (value === null || value === '') {
        await pool.query('DELETE FROM hub_config WHERE key = $1', [key]);
      } else {
        await pool.query(
          `INSERT INTO hub_config (key, value) VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [key, String(value)],
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── User Preferences ─────────────────────────────────────

const PREF_KEYS = [
  'background_type',
  'background_value',
  'background_brightness',
  'email_notifications',
  // Desktop nav customization (HubLayout's "Customize navigation" panel) —
  // account-level so it follows the user across sessions/browsers/devices
  // instead of living only in one browser's localStorage.
  'nav_pinned',
  'nav_layout',
  // Saved/bookmarked items (Atlas pins, Exchange listings, Exchange vendors,
  // feed posts) — previously localStorage-only (citinet-saved-atlas-pins /
  // saved_listings / saved_vendors), so a bookmark never followed the
  // account across devices/browsers and looked "unsaved" after clearing
  // site data. Each value is a JSON-stringified array of ids, same encoding
  // as nav_pinned. saved_posts (the Feed's Bookmark button) was added later,
  // following the exact same pattern.
  'saved_atlas_pins',
  'saved_listings',
  'saved_vendors',
  'saved_posts',
  // Outside (external feeds) -- per-member opt-out, topics (comma list; unset =
  // fall back to profile tags) and muted source ids (comma list).
  'external_enabled',
  'external_topics',
  'external_muted_sources',
  // Feed order: 'newest' = plain newest-first; absent = unread posts first, then newest.
  'feed_order',
];

app.get('/api/me/preferences', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT key, value FROM hub_user_preferences WHERE user_id = $1`,
      [req.user.id],
    );
    const prefs = {};
    for (const row of result.rows) prefs[row.key] = row.value;
    res.json(prefs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/me/preferences', authenticate, async (req, res) => {
  try {
    const entries = Object.entries(req.body || {}).filter(([k]) =>
      PREF_KEYS.includes(k),
    );
    for (const [key, val] of entries) {
      if (val === null || val === '') {
        await pool.query(
          `DELETE FROM hub_user_preferences WHERE user_id = $1 AND key = $2`,
          [req.user.id, key],
        );
      } else {
        await pool.query(
          `INSERT INTO hub_user_preferences (user_id, key, value)
           VALUES ($1, $2, $3)
           ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value`,
          [req.user.id, key, String(val)],
        );
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(
  '/api/me/preferences/background-image',
  authenticate,
  uploadBg.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    if (!minioClient)
      return res.status(503).json({ error: 'Storage not available' });

    req.file = await convertHeicUpload(req.file);
    const ext = (req.file.originalname.split('.').pop() || 'jpg').toLowerCase();
    const fileName = `bg-${req.user.id}-${Date.now()}.${ext}`;

    try {
      // Remove any previous background image for this user
      const old = await pool.query(
        `SELECT file_key FROM hub_files WHERE owner_id = $1 AND file_name LIKE 'bg-' || $2 || '-%'`,
        [req.user.id, req.user.id],
      );
      for (const row of old.rows) {
        await minioClient
          .removeObject(STORAGE_BUCKET, row.file_key)
          .catch(() => {});
      }
      await pool.query(
        `DELETE FROM hub_files WHERE owner_id = $1 AND file_name LIKE 'bg-' || $2 || '-%'`,
        [req.user.id, req.user.id],
      );

      await minioClient.putObject(
        STORAGE_BUCKET,
        fileName,
        req.file.buffer,
        req.file.size,
        {
          'Content-Type': req.file.mimetype,
        },
      );
      await pool.query(
        `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public)
       VALUES ($1, $2, $3, $4, $5, true)`,
        [fileName, fileName, req.file.mimetype, req.file.size, req.user.id],
      );
      res.json({ name: fileName });
    } catch (err) {
      console.error('BG image upload error:', err);
      res.status(500).json({ error: 'Upload failed' });
    }
  },
);

// ── Hub App config (DB-backed, admin-managed) ────────────
// Stores installed app configs in hub_app_configs table.
// Falls back to env vars if the table row is absent.

async function ensureAppConfigTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hub_app_configs (
      capability  TEXT PRIMARY KEY,
      app_url     TEXT NOT NULL,
      app_key     TEXT NOT NULL,
      app_name    TEXT,
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

async function getAppConfig(capability) {
  try {
    const r = await pool.query(
      `SELECT * FROM hub_app_configs WHERE capability = $1`,
      [capability],
    );
    if (r.rows.length)
      return {
        url: r.rows[0].app_url,
        key: r.rows[0].app_key,
        name: r.rows[0].app_name,
      };
  } catch {}
  // Fallback to env vars
  const envUrl = process.env[`${capability.toUpperCase()}_APP_URL`];
  const envKey = process.env[`${capability.toUpperCase()}_APP_KEY`];
  if (envUrl && envKey) return { url: envUrl, key: envKey };
  return null;
}

// GET /api/admin/apps/debug — dump raw DB rows + probe each app (temporary diagnostic)
app.get('/api/admin/apps/debug', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    await ensureAppConfigTable();
    const r = await pool.query(
      `SELECT capability, app_url, app_name, updated_at FROM hub_app_configs ORDER BY capability`,
    );
    const probes = [];
    for (const row of r.rows) {
      try {
        const infoRes = await fetch(`${row.app_url}/api/hub-app/info`, {
          headers: { 'x-hub-api-key': row.app_key },
          signal: AbortSignal.timeout(5000),
        });
        const info = infoRes.ok
          ? await infoRes.json()
          : { error: infoRes.status };
        probes.push({ appUrl: row.app_url, infoResponse: info });
      } catch (err) {
        probes.push({
          appUrl: row.app_url,
          infoResponse: { error: err.message },
        });
      }
      break; // only probe first distinct URL
    }
    res.json({ dbRows: r.rows, probes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/apps — list installed app configs (admin only)
app.get('/api/admin/apps', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    await ensureAppConfigTable();
    const r = await pool.query(
      `SELECT capability, app_url, app_name, updated_at FROM hub_app_configs ORDER BY capability`,
    );
    const result = r.rows.map((row) => ({
      capability: row.capability,
      appUrl: row.app_url,
      appName: row.app_name,
      source: 'db',
      updatedAt: row.updated_at,
    }));
    // Surface env-var-only initiatives config if not in DB
    if (!result.find((a) => a.capability === 'initiatives')) {
      const envUrl = process.env.INITIATIVES_APP_URL;
      result.push({
        capability: 'initiatives',
        appUrl: envUrl ?? null,
        appName: null,
        source: envUrl ? 'env' : null,
      });
    }
    res.json({ apps: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/apps/:capability — install or update an app (admin only)
app.put('/api/admin/apps/:capability', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const { capability } = req.params;
  const { appUrl, appKey } = req.body;
  if (!appUrl || !appKey)
    return res.status(400).json({ error: 'appUrl and appKey are required' });

  try {
    await ensureAppConfigTable();

    // Verify the app responds before saving
    let appName = null;
    try {
      const testRes = await fetch(`${appUrl}/api/hub-app/info`, {
        headers: { 'x-hub-api-key': appKey },
        signal: AbortSignal.timeout(8000),
      });
      if (testRes.ok) {
        const info = await testRes.json();
        appName = info.name ?? null;
        // Store every capability the app advertises — one row per capability, same URL+key
        const appCapabilities = Array.isArray(info.capabilities)
          ? info.capabilities
          : [];
        const capsToStore = Array.from(
          new Set([capability, ...appCapabilities]),
        );
        for (const cap of capsToStore) {
          await pool.query(
            `INSERT INTO hub_app_configs (capability, app_url, app_key, app_name, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (capability) DO UPDATE
             SET app_url = EXCLUDED.app_url, app_key = EXCLUDED.app_key, app_name = EXCLUDED.app_name, updated_at = NOW()`,
            [cap, appUrl, appKey, appName],
          );
          APP_PROVIDERS[cap] = { url: appUrl, key: appKey };
        }
        return res.json({
          capability,
          appUrl,
          appName,
          capabilities: capsToStore,
          installed: true,
        });
      } else if (testRes.status === 401) {
        return res
          .status(502)
          .json({ error: 'Invalid API key — check HUB_APP_KEY matches' });
      } else if (testRes.status === 404) {
        return res.status(502).json({
          error:
            'App URL reached but hub-app contract not found — is this the right URL?',
        });
      } else {
        return res.status(502).json({
          error: `App responded with ${testRes.status} — check the URL`,
        });
      }
    } catch (err) {
      const msg =
        err?.name === 'TimeoutError'
          ? 'Connection timed out — is the app running and reachable?'
          : 'Could not reach the app — check the URL and try again';
      return res.status(502).json({ error: msg });
    }

    // (capability rows and APP_PROVIDERS already handled inside the info-probe block above)
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/apps/:capability — uninstall an app (admin only)
// Removes all capabilities sharing the same app URL (one disconnect = full disconnect)
app.delete('/api/admin/apps/:capability', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const { capability } = req.params;
  try {
    await ensureAppConfigTable();
    const existing = await pool.query(
      `SELECT app_url FROM hub_app_configs WHERE capability = $1`,
      [capability],
    );
    if (existing.rows.length) {
      const sameUrl = existing.rows[0].app_url;
      const deleted = await pool.query(
        `DELETE FROM hub_app_configs WHERE app_url = $1 RETURNING capability`,
        [sameUrl],
      );
      for (const row of deleted.rows)
        APP_PROVIDERS[row.capability] = { url: null, key: null };
    } else {
      APP_PROVIDERS[capability] = { url: null, key: null };
    }
    res.json({ uninstalled: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Hub App integration ───────────────────────────────────
// Any app that implements the /api/hub-app/ contract and accepts
// x-hub-api-key can be installed as a capability provider.

const APP_PROVIDERS = {
  initiatives: {
    url: process.env.INITIATIVES_APP_URL,
    key: process.env.INITIATIVES_APP_KEY,
  },
  spaces: {
    url: process.env.SPACES_APP_URL,
    key: process.env.SPACES_APP_KEY,
  },
};

async function getProvider(capability) {
  // In-memory cache (hot-reloaded by admin routes)
  const cached = APP_PROVIDERS[capability];
  if (cached?.url && cached?.key) return cached;
  // Try DB / env fallback
  const config = await getAppConfig(capability);
  if (config) {
    APP_PROVIDERS[capability] = { url: config.url, key: config.key };
    return APP_PROVIDERS[capability];
  }
  return null;
}

async function getSpacesProvider() {
  return getProvider('societies');
}

// Society Plus society IDs are cuid format: 'c' + 20+ lowercase alphanumeric chars
function isSPSlug(slug) {
  return /^c[a-z0-9]{20,}$/.test(slug);
}

async function proxyToApp(
  provider,
  path,
  method = 'GET',
  body,
  actingUsername,
) {
  const url = `${provider.url}/api/hub-app${path}`;
  const headers = {
    'x-hub-api-key': provider.key,
    'Content-Type': 'application/json',
  };
  if (actingUsername)
    headers['x-hub-user-email'] = `${actingUsername}@hub.citinet`;
  const opts = { method, headers };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  const data = await res.json();
  return { status: res.status, data };
}

// Ensure/create a Society+ user for the current Citinet user
async function ensureAppUser(provider, username) {
  const email = `${username}@hub.citinet`;
  await proxyToApp(provider, '/users/ensure', 'POST', {
    email,
    name: username,
  });
}

// GET /api/spaces/app-info  — metadata about the societies/spaces app
app.get('/api/spaces/app-info', async (req, res) => {
  const p = (await getProvider('societies')) || (await getProvider('spaces'));
  if (!p) return res.json(null);
  try {
    const { status, data } = await proxyToApp(p, '/info');
    if (data && !data.websiteUrl) {
      try {
        data.websiteUrl = new URL(p.url).origin;
      } catch {}
    }
    res.status(status).json(data);
  } catch {
    res.json(null);
  }
});

// GET /api/initiatives/app-info  — metadata about the installed initiatives app
app.get('/api/initiatives/app-info', async (req, res) => {
  const p = await getProvider('initiatives');
  if (!p) return res.json(null); // no app configured — hub-agnostic mode
  try {
    const { status, data } = await proxyToApp(p, '/info');
    if (data && !data.websiteUrl) {
      try {
        data.websiteUrl = new URL(p.url).origin;
      } catch {}
    }
    res.status(status).json(data);
  } catch {
    res.json(null); // fail silently — UI degrades gracefully
  }
});

// ── Local-only fallback mode ──
// Used for every core initiative route whenever getProvider('initiatives') is
// null, instead of hard-503ing. Shapes hub_initiatives_local rows into the same
// object shape the external proxy would return, so the rest of the pipeline
// (enrichInitiatives, the frontend) never needs to know which mode produced it.
// Not a migration path: if a provider is configured later, these rows simply
// stop being read — a deliberate, documented limitation.
function shapeLocalInitiative(row, members, tasks, viewerId) {
  return {
    id: row.id,
    title: row.title,
    category: row.category || '',
    status: row.status,
    goal: row.goal || '',
    description: row.description || '',
    progress: 0,
    color: row.color,
    createdBy: row.created_by_username || 'Unknown',
    createdAt: row.created_at,
    tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, created_by: t.created_by })),
    members: members.map((m) => ({ id: m.user_id, name: m.member_username, role: m.role, joinedAt: m.joined_at })),
    updates: [],
    viewerIsMember: members.some((m) => m.user_id === viewerId),
    viewerIsCreator: row.created_by === viewerId,
  };
}

async function loadLocalInitiatives(req) {
  const { rows } = await pool.query(
    `SELECT il.*, u.username AS created_by_username
     FROM hub_initiatives_local il
     LEFT JOIN hub_users u ON u.id = il.created_by
     ORDER BY il.created_at DESC`,
  );
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [{ rows: memberRows }, { rows: taskRows }] = await Promise.all([
    pool.query(
      `SELECT m.initiative_id, m.user_id, m.role, m.joined_at, u.username AS member_username
       FROM hub_initiative_local_members m JOIN hub_users u ON u.id = m.user_id
       WHERE m.initiative_id = ANY($1)`,
      [ids],
    ),
    pool.query(
      `SELECT * FROM hub_initiative_local_tasks WHERE initiative_id = ANY($1) ORDER BY created_at ASC`,
      [ids],
    ),
  ]);
  return rows.map((row) =>
    shapeLocalInitiative(
      row,
      memberRows.filter((m) => m.initiative_id === row.id),
      taskRows.filter((t) => t.initiative_id === row.id),
      req.user.id,
    ),
  );
}

async function loadLocalInitiative(id, req) {
  const { rows } = await pool.query(
    `SELECT il.*, u.username AS created_by_username
     FROM hub_initiatives_local il LEFT JOIN hub_users u ON u.id = il.created_by
     WHERE il.id = $1`,
    [id],
  );
  if (!rows[0]) return null;
  const [{ rows: memberRows }, { rows: taskRows }] = await Promise.all([
    pool.query(
      `SELECT m.initiative_id, m.user_id, m.role, m.joined_at, u.username AS member_username
       FROM hub_initiative_local_members m JOIN hub_users u ON u.id = m.user_id
       WHERE m.initiative_id = $1`,
      [id],
    ),
    pool.query(`SELECT * FROM hub_initiative_local_tasks WHERE initiative_id = $1 ORDER BY created_at ASC`, [id]),
  ]);
  return shapeLocalInitiative(rows[0], memberRows, taskRows, req.user.id);
}

// Status is derived from task completion, not a manually-set field: no tasks
// or none done yet = planning, some done = active, all done = completed.
// Applied uniformly to local and external-mode items alike since both carry
// a `tasks` array by the time they reach here.
function deriveInitiativeStatus(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (list.length === 0) return 'planning';
  const done = list.filter((t) => t.status === 'done').length;
  if (done === 0) return 'planning';
  if (done === list.length) return 'completed';
  return 'active';
}

// Enriches raw initiative rows (from either the external proxy or the local
// fallback above) with local extension data (banner, linked space, open-role
// count), a server-computed viewerIsMember flag — the merge layer that
// replaces the client's fragile, reload-losing joinedIds state — and a
// task-derived status. Local-mode items arrive with viewerIsMember already
// set (real membership, not email-matching) and that value is preserved
// rather than recomputed.
async function enrichInitiatives(list, req) {
  if (list.length === 0) return list;
  const ids = list.map((i) => i.id).filter(Boolean);
  const [{ rows: metaRows }, { rows: leaveRows }] = await Promise.all([
    pool.query(
      `SELECT m.*, s.slug AS space_slug, s.name AS space_name,
              COALESCE(r.open_roles, 0)::int AS open_roles_count
       FROM hub_initiative_meta m
       LEFT JOIN hub_spaces s ON s.id = m.space_id
       LEFT JOIN (
         SELECT initiative_id, COUNT(*) FILTER (WHERE NOT filled) AS open_roles
         FROM hub_initiative_roles GROUP BY initiative_id
       ) r ON r.initiative_id = m.initiative_id
       WHERE m.initiative_id = ANY($1)`,
      [ids],
    ),
    pool.query(
      `SELECT initiative_id FROM hub_initiative_leaves WHERE user_id = $1 AND initiative_id = ANY($2)`,
      [req.user.id, ids],
    ),
  ]);
  const metaById = Object.fromEntries(metaRows.map((r) => [r.initiative_id, r]));
  const left = new Set(leaveRows.map((r) => r.initiative_id));
  const viewerEmail = `${req.user.username}@hub.citinet`;
  return list.map((i) => {
    const meta = metaById[i.id] || {};
    const isMember =
      i.viewerIsMember !== undefined
        ? i.viewerIsMember
        : !left.has(i.id) &&
          (i.creatorEmail === viewerEmail ||
            (Array.isArray(i.members) && i.members.some((m) => m.email === viewerEmail)));
    const isCreator = i.viewerIsCreator !== undefined ? i.viewerIsCreator : i.creatorEmail === viewerEmail;
    return { ...i, ...meta, viewerIsMember: isMember, viewerIsCreator: isCreator, status: deriveInitiativeStatus(i.tasks) };
  });
}

// GET /api/initiatives
app.get('/api/initiatives', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  try {
    if (!p) {
      const list = await loadLocalInitiatives(req);
      const enriched = await enrichInitiatives(list, req);
      return res.json({ initiatives: enriched });
    }
    const { status, data } = await proxyToApp(p, '/initiatives');
    const list = Array.isArray(data) ? data : data?.initiatives ?? [];
    const enriched = await enrichInitiatives(list, req);
    res
      .status(status)
      .json(Array.isArray(data) ? enriched : { ...data, initiatives: enriched });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/initiatives
app.post('/api/initiatives', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  const { space_id, ...rest } = req.body || {}; // space_id is local-only, never proxied
  try {
    if (!p) {
      const { title, category, goal, description, color } = rest;
      if (!title?.trim()) return res.status(400).json({ error: 'Title is required' });
      const { rows } = await pool.query(
        `INSERT INTO hub_initiatives_local (title, category, goal, description, color, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [title.trim(), category || null, goal || null, description || null, color || 'purple', req.user.id],
      );
      const newId = rows[0].id;
      // Auto-join the creator — real local membership, not a proxy round-trip.
      await pool.query(
        `INSERT INTO hub_initiative_local_members (initiative_id, user_id, role) VALUES ($1, $2, 'Project lead')
         ON CONFLICT DO NOTHING`,
        [newId, req.user.id],
      );
      await pool.query(
        `INSERT INTO hub_initiative_meta (initiative_id, space_id, created_by) VALUES ($1, $2, $3)
         ON CONFLICT (initiative_id) DO NOTHING`,
        [newId, space_id || null, req.user.id],
      );
      const created = await loadLocalInitiative(newId, req);
      return res.status(201).json(created);
    }
    await ensureAppUser(p, req.user.username);
    const body = {
      ...rest,
      creatorEmail: `${req.user.username}@hub.citinet`,
      creatorName: req.user.username,
    };
    const { status, data } = await proxyToApp(p, '/initiatives', 'POST', body);
    const newId = data?.id ?? data?.initiative?.id; // exact response shape unverified
    if (status >= 200 && status < 300 && newId) {
      // Auto-join the creator — the whole point of this fix is that they should
      // never have to separately click "Join" on their own just-created project.
      // Must never fail the create response: the initiative already exists by now.
      try {
        await proxyToApp(p, `/initiatives/${newId}/join`, 'POST', {}, req.user.username);
      } catch (joinErr) {
        console.warn(`[initiatives] auto-join failed for ${newId}:`, joinErr.message);
      }
      await pool.query(
        `INSERT INTO hub_initiative_meta (initiative_id, space_id, created_by)
         VALUES ($1, $2, $3) ON CONFLICT (initiative_id) DO NOTHING`,
        [newId, space_id || null, req.user.id],
      );
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/initiatives/:id
app.get('/api/initiatives/:id', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  try {
    if (!p) {
      const item = await loadLocalInitiative(req.params.id, req);
      if (!item) return res.status(404).json({ error: 'Not found' });
      const [enriched] = await enrichInitiatives([item], req);
      return res.json(enriched);
    }
    const { status, data } = await proxyToApp(
      p,
      `/initiatives/${req.params.id}`,
    );
    if (status >= 200 && status < 300 && data) {
      const [enriched] = await enrichInitiatives([data], req);
      return res.status(status).json(enriched);
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// PATCH /api/initiatives/:id
app.patch('/api/initiatives/:id', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  try {
    await assertInitiativeCreator(req.params.id, req);
    if (!p) {
      // status is intentionally not settable here — it's derived from task
      // completion in enrichInitiatives, not a manually-edited field.
      const { title, category, goal, description, color } = req.body || {};
      await pool.query(
        `UPDATE hub_initiatives_local SET
           title = COALESCE($1, title), category = COALESCE($2, category),
           goal = COALESCE($3, goal), description = COALESCE($4, description), color = COALESCE($5, color),
           updated_at = NOW()
         WHERE id = $6`,
        [title, category, goal, description, color, req.params.id],
      );
      const updated = await loadLocalInitiative(req.params.id, req);
      if (!updated) return res.status(404).json({ error: 'Not found' });
      return res.json(updated);
    }
    const { status, data } = await proxyToApp(
      p,
      `/initiatives/${req.params.id}`,
      'PATCH',
      req.body,
      req.user.username,
    );
    res.status(status).json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// DELETE /api/initiatives/:id
app.delete('/api/initiatives/:id', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  const id = req.params.id;
  try {
    await assertInitiativeCreator(id, req);
    if (!p) {
      await pool.query(`DELETE FROM hub_initiatives_local WHERE id = $1`, [id]); // members/tasks cascade
    } else {
      const { status, data } = await proxyToApp(
        p,
        `/initiatives/${id}`,
        'DELETE',
        undefined,
        req.user.username,
      );
      if (!(status >= 200 && status < 300)) return res.status(status).json(data);
    }
    await Promise.all([
      pool.query(`DELETE FROM hub_initiative_meta WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_resources WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_roles WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_updates WHERE initiative_id = $1`, [id]), // comments cascade
      pool.query(`DELETE FROM hub_initiative_activity WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_task_meta WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_task_checklist WHERE initiative_id = $1`, [id]),
      pool.query(`DELETE FROM hub_initiative_task_notes WHERE initiative_id = $1`, [id]), // replies cascade
      pool.query(`DELETE FROM hub_initiative_leaves WHERE initiative_id = $1`, [id]),
    ]);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/initiatives/:id/goals
app.post('/api/initiatives/:id/goals', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  const { assignee_user_id, due_date, ...proxyBody } = req.body || {};
  try {
    await assertInitiativeCreator(req.params.id, req);
    if (!p) {
      if (!proxyBody.title?.trim()) return res.status(400).json({ error: 'Task title is required' });
      const { rows } = await pool.query(
        `INSERT INTO hub_initiative_local_tasks (initiative_id, title, created_by) VALUES ($1, $2, $3) RETURNING id, title, status, created_by`,
        [req.params.id, proxyBody.title.trim(), req.user.id],
      );
      const taskId = rows[0].id;
      if (assignee_user_id || due_date) {
        await pool.query(
          `INSERT INTO hub_initiative_task_meta (task_id, initiative_id, assignee_user_id, due_date)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (task_id) DO UPDATE SET assignee_user_id = $3, due_date = $4, updated_at = NOW()`,
          [taskId, req.params.id, assignee_user_id || null, due_date || null],
        );
      }
      await pool.query(
        `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
         VALUES ($1, 'task', $2, $3, $4)`,
        [req.params.id, `added a new task: "${proxyBody.title.trim()}"`, req.user.id, req.user.username],
      );
      return res.status(201).json(rows[0]);
    }
    const { status, data } = await proxyToApp(
      p,
      `/initiatives/${req.params.id}/goals`,
      'POST',
      proxyBody,
      req.user.username,
    );
    const taskId = data?.id ?? data?.goal?.id; // response shape unverified
    if (status >= 200 && status < 300 && taskId) {
      if (assignee_user_id || due_date) {
        await pool.query(
          `INSERT INTO hub_initiative_task_meta (task_id, initiative_id, assignee_user_id, due_date)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (task_id) DO UPDATE SET assignee_user_id = $3, due_date = $4, updated_at = NOW()`,
          [taskId, req.params.id, assignee_user_id || null, due_date || null],
        );
      }
      await pool.query(
        `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
         VALUES ($1, 'task', $2, $3, $4)`,
        [req.params.id, `added a new task: "${proxyBody.title || ''}"`, req.user.id, req.user.username],
      );
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// PATCH /api/initiatives/goals/:goalId
// The external API has no "get goal" endpoint, so the parent initiative id isn't
// derivable from goalId alone. _initiativeId/_title are accepted here purely to
// log activity locally when a task is completed — a narrow, documented workaround
// for that gap, stripped before proxying so the external service never sees them.
// Local-mode doesn't need the workaround: the initiative_id/title come straight
// off the real local row.
app.patch('/api/initiatives/goals/:goalId', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  const { _initiativeId, _title, ...proxyBody } = req.body || {};
  try {
    if (!p) {
      const { rows: taskRows } = await pool.query(
        `SELECT created_by FROM hub_initiative_local_tasks WHERE id = $1`,
        [req.params.goalId],
      );
      if (!taskRows[0]) return res.status(404).json({ error: 'Task not found' });
      const { rows: metaRows } = await pool.query(
        `SELECT assignee_user_id FROM hub_initiative_task_meta WHERE task_id = $1`,
        [req.params.goalId],
      );
      const owns = taskRows[0].created_by === req.user.id || metaRows[0]?.assignee_user_id === req.user.id;
      if (!owns) return res.status(403).json({ error: 'Only the task creator or assignee can update its status' });
      if (proxyBody.status) {
        const { rows: checklistRows } = await pool.query(
          `SELECT COUNT(*)::int AS total FROM hub_initiative_task_checklist WHERE task_id = $1`,
          [req.params.goalId],
        );
        if (checklistRows[0].total > 0) {
          return res.status(409).json({ error: 'This task has a checklist — its status follows checklist completion' });
        }
      }
      const { rows } = await pool.query(
        `UPDATE hub_initiative_local_tasks SET status = COALESCE($1, status) WHERE id = $2 RETURNING *`,
        [proxyBody.status || null, req.params.goalId],
      );
      if (proxyBody.status === 'done') {
        await pool.query(
          `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
           VALUES ($1, 'task', $2, $3, $4)`,
          [rows[0].initiative_id, `completed "${rows[0].title}"`, req.user.id, req.user.username],
        );
      }
      return res.json(rows[0]);
    }
    const { status, data } = await proxyToApp(
      p,
      `/goals/${req.params.goalId}`,
      'PATCH',
      proxyBody,
      req.user.username,
    );
    if (status >= 200 && status < 300 && proxyBody.status === 'done' && _initiativeId) {
      await pool.query(
        `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
         VALUES ($1, 'task', $2, $3, $4)`,
        [_initiativeId, `completed "${_title || 'a task'}"`, req.user.id, req.user.username],
      );
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// DELETE /api/initiatives/goals/:goalId
app.delete('/api/initiatives/goals/:goalId', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  try {
    if (!p) {
      const { rows } = await pool.query(`SELECT created_by FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.goalId]);
      if (!rows[0]) return res.status(404).json({ error: 'Task not found' });
      if (rows[0].created_by !== req.user.id) {
        return res.status(403).json({ error: 'Only the task creator can remove this task' });
      }
      await pool.query(`DELETE FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.goalId]);
      await pool.query(`DELETE FROM hub_initiative_task_meta WHERE task_id = $1`, [req.params.goalId]);
      await pool.query(`DELETE FROM hub_initiative_task_checklist WHERE task_id = $1`, [req.params.goalId]);
      await pool.query(`DELETE FROM hub_initiative_task_notes WHERE task_id = $1`, [req.params.goalId]); // replies cascade
      return res.json({ ok: true });
    }
    // External mode: no local created_by tracking exists for proxied tasks — the
    // acting username is forwarded so the external service can apply its own
    // authorization, same trust boundary already used for PATCH on this resource.
    const { status, data } = await proxyToApp(
      p,
      `/goals/${req.params.goalId}`,
      'DELETE',
      undefined,
      req.user.username,
    );
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/initiatives/:id/join
app.post('/api/initiatives/:id/join', authenticate, async (req, res) => {
  const p = await getProvider('initiatives');
  try {
    if (!p) {
      await pool.query(
        `INSERT INTO hub_initiative_local_members (initiative_id, user_id, role) VALUES ($1, $2, 'Member')
         ON CONFLICT (initiative_id, user_id) DO NOTHING`,
        [req.params.id, req.user.id],
      );
      await pool.query(
        `DELETE FROM hub_initiative_leaves WHERE initiative_id = $1 AND user_id = $2`,
        [req.params.id, req.user.id],
      );
      return res.json({ ok: true });
    }
    const { status, data } = await proxyToApp(
      p,
      `/initiatives/${req.params.id}/join`,
      'POST',
      {},
      req.user.username,
    );
    if (status >= 200 && status < 300) {
      await pool.query(
        `DELETE FROM hub_initiative_leaves WHERE initiative_id = $1 AND user_id = $2`,
        [req.params.id, req.user.id],
      );
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /api/initiatives/:id/leave — the external service has no leave endpoint at
// all; this gives "Leave" real, reload-surviving semantics by suppressing viewerIsMember
// in enrichInitiatives() rather than pretending to mutate data the proxy can't mutate.
// Also removes real local membership when the initiative is a local-mode one — the
// UUID-cast is wrapped defensively since :id may be a non-UUID external id.
app.post('/api/initiatives/:id/leave', authenticate, async (req, res) => {
  try {
    await pool.query(
      `INSERT INTO hub_initiative_leaves (initiative_id, user_id) VALUES ($1, $2)
       ON CONFLICT (initiative_id, user_id) DO NOTHING`,
      [req.params.id, req.user.id],
    );
    await pool
      .query(`DELETE FROM hub_initiative_local_members WHERE initiative_id = $1 AND user_id = $2`, [
        req.params.id,
        req.user.id,
      ])
      .catch(() => {});
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Initiatives — local extension routes ────────────────────
// Everything below is fully local (Postgres-only, never calls proxyToApp) — it
// works identically whether or not this hub has an Initiatives provider configured,
// covering everything the external service has no support for at all: resources,
// open roles, persisted updates + threaded comments, an activity log, and banner
// upload. All keyed by the external initiative id (TEXT, no FK — format unverified).

function initiativeActorName(req) {
  return req.user.username;
}

// Restricts an action to the initiative's creator/lead only — for structural
// actions (banner, opening new tasks/roles) that shouldn't be open to every
// member. Fails closed on any lookup error since this is an authorization
// boundary, not a soft membership gate.
async function assertInitiativeCreator(id, req) {
  const p = await getProvider('initiatives');
  if (!p) {
    const { rows } = await pool.query(`SELECT created_by FROM hub_initiatives_local WHERE id = $1`, [id]);
    if (!rows[0]) {
      const err = new Error('Initiative not found');
      err.status = 404;
      throw err;
    }
    if (rows[0].created_by !== req.user.id) {
      const err = new Error('Only the project creator can do this');
      err.status = 403;
      throw err;
    }
    return;
  }
  const { data } = await proxyToApp(p, `/initiatives/${id}`);
  const email = `${req.user.username}@hub.citinet`;
  if (data?.creatorEmail !== email) {
    const err = new Error('Only the project creator can do this');
    err.status = 403;
    throw err;
  }
}

// Task creator (local mode only — external tasks have no local creator record)
// and assignee (works in both modes — task_meta is keyed by task_id regardless
// of where the task itself lives). taskId is defensively try/caught against the
// local_tasks lookup since external task ids aren't guaranteed to be UUIDs.
async function getTaskOwnerIds(taskId) {
  const [{ rows: taskRows }, { rows: metaRows }] = await Promise.all([
    pool.query(`SELECT created_by FROM hub_initiative_local_tasks WHERE id = $1`, [taskId]).catch(() => ({ rows: [] })),
    pool.query(`SELECT assignee_user_id FROM hub_initiative_task_meta WHERE task_id = $1`, [taskId]),
  ]);
  return { creatorId: taskRows[0]?.created_by ?? null, assigneeId: metaRows[0]?.assignee_user_id ?? null };
}

async function assertTaskOwner(taskId, req) {
  const { creatorId, assigneeId } = await getTaskOwnerIds(taskId);
  if (req.user.id !== creatorId && req.user.id !== assigneeId) {
    const err = new Error('Only the task creator or assignee can do this');
    err.status = 403;
    throw err;
  }
}

// Recomputes a task's status from its checklist whenever the checklist changes
// (item added/toggled/removed) — mirrors deriveInitiativeStatus one level down.
// A task with no checklist items is left alone: its status stays whatever the
// simple manual todo/in-progress/done cycle last set, since there's nothing to
// derive from. Silently no-ops for external-mode tasks (not in the local table).
async function recomputeTaskStatusFromChecklist(taskId) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE done)::int AS done
     FROM hub_initiative_task_checklist WHERE task_id = $1`,
    [taskId],
  );
  const { total, done } = rows[0];
  if (total === 0) return null;
  const status = done === total ? 'done' : done === 0 ? 'todo' : 'in-progress';
  const { rows: updated } = await pool
    .query(
      `UPDATE hub_initiative_local_tasks SET status = $1 WHERE id = $2 RETURNING initiative_id, title, status`,
      [status, taskId],
    )
    .catch(() => ({ rows: [] }));
  return updated[0] || null;
}

async function logTaskCompletedIfDone(updatedTask, req) {
  if (!updatedTask || updatedTask.status !== 'done') return;
  await pool.query(
    `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
     VALUES ($1, 'task', $2, $3, $4)`,
    [updatedTask.initiative_id, `completed "${updatedTask.title}"`, req.user.id, req.user.username],
  );
}

// ── Task checklist ──
app.get('/api/initiatives/tasks/:taskId/checklist', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM hub_initiative_task_checklist WHERE task_id = $1 ORDER BY created_at ASC`,
      [req.params.taskId],
    );
    res.json({ checklist: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/tasks/:taskId/checklist', authenticate, async (req, res) => {
  const { text, initiative_id } = req.body || {};
  if (!text?.trim()) return res.status(400).json({ error: 'Checklist text is required' });
  if (!initiative_id) return res.status(400).json({ error: 'initiative_id is required' });
  try {
    await assertTaskOwner(req.params.taskId, req);
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_task_checklist (task_id, initiative_id, text, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.taskId, initiative_id, text.trim(), req.user.id],
    );
    const updatedTask = await recomputeTaskStatusFromChecklist(req.params.taskId);
    await logTaskCompletedIfDone(updatedTask, req);
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.patch('/api/initiatives/checklist/:itemId', authenticate, async (req, res) => {
  const { text, done } = req.body || {};
  try {
    const { rows: itemRows } = await pool.query(`SELECT task_id FROM hub_initiative_task_checklist WHERE id = $1`, [req.params.itemId]);
    if (!itemRows[0]) return res.status(404).json({ error: 'Checklist item not found' });
    await assertTaskOwner(itemRows[0].task_id, req);
    const { rows } = await pool.query(
      `UPDATE hub_initiative_task_checklist SET
         text = COALESCE($1, text), done = COALESCE($2, done), updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [text?.trim() || null, typeof done === 'boolean' ? done : null, req.params.itemId],
    );
    const updatedTask = await recomputeTaskStatusFromChecklist(itemRows[0].task_id);
    await logTaskCompletedIfDone(updatedTask, req);
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/checklist/:itemId', authenticate, async (req, res) => {
  try {
    const { rows: itemRows } = await pool.query(`SELECT task_id FROM hub_initiative_task_checklist WHERE id = $1`, [req.params.itemId]);
    if (!itemRows[0]) return res.status(404).json({ error: 'Checklist item not found' });
    await assertTaskOwner(itemRows[0].task_id, req);
    await pool.query(`DELETE FROM hub_initiative_task_checklist WHERE id = $1`, [req.params.itemId]);
    await recomputeTaskStatusFromChecklist(itemRows[0].task_id);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Task progress notes + replies ──
app.get('/api/initiatives/tasks/:taskId/notes', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT n.*,
              COALESCE(
                (SELECT json_agg(r ORDER BY r.created_at ASC) FROM hub_initiative_task_note_replies r WHERE r.note_id = n.id),
                '[]'
              ) AS replies
       FROM hub_initiative_task_notes n
       WHERE n.task_id = $1
       ORDER BY n.created_at DESC`,
      [req.params.taskId],
    );
    res.json({ notes: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/tasks/:taskId/notes', authenticate, async (req, res) => {
  const { content, initiative_id } = req.body || {};
  if (!content?.trim()) return res.status(400).json({ error: 'Note text is required' });
  if (!initiative_id) return res.status(400).json({ error: 'initiative_id is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_task_notes (task_id, initiative_id, author_id, author_name, content)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [req.params.taskId, initiative_id, req.user.id, initiativeActorName(req), content.trim()],
    );
    // Title lookup is defensive (try/catch to []) the same way getTaskOwnerIds
    // is above — an external-provider task has no row in the local table.
    const { rows: taskRows } = await pool
      .query(`SELECT title FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.taskId])
      .catch(() => ({ rows: [] }));
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'task', $2, $3, $4)`,
      [initiative_id, `left a note on "${taskRows[0]?.title || 'a task'}"`, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json({ ...rows[0], replies: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/notes/:noteId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT author_id FROM hub_initiative_task_notes WHERE id = $1`, [req.params.noteId]);
    if (!rows[0]) return res.status(404).json({ error: 'Note not found' });
    if (rows[0].author_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the author can remove this note' });
    }
    await pool.query(`DELETE FROM hub_initiative_task_notes WHERE id = $1`, [req.params.noteId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/notes/:noteId/replies', authenticate, async (req, res) => {
  const { content } = req.body || {};
  if (!content?.trim()) return res.status(400).json({ error: 'Reply text is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_task_note_replies (note_id, author_id, author_name, content)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.noteId, req.user.id, initiativeActorName(req), content.trim()],
    );

    // Notify the original note's author (skip if replying to your own note).
    // Routed by initiative_id (not the note id) — same level of precision as
    // 'initiative_invite' (lands on the project overview, not a specific
    // task/note deep link, which mobile has no single-param route for).
    const note = await pool.query(
      `SELECT author_id, initiative_id FROM hub_initiative_task_notes WHERE id = $1`,
      [req.params.noteId],
    );
    if (note.rows[0]?.author_id && note.rows[0].author_id !== req.user.id) {
      notifyUser(note.rows[0].author_id, 'note_reply', req.user.id, note.rows[0].initiative_id).catch(() => {});
    }
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/note-replies/:replyId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT author_id FROM hub_initiative_task_note_replies WHERE id = $1`, [req.params.replyId]);
    if (!rows[0]) return res.status(404).json({ error: 'Reply not found' });
    if (rows[0].author_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the author can remove this reply' });
    }
    await pool.query(`DELETE FROM hub_initiative_task_note_replies WHERE id = $1`, [req.params.replyId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Resources — material pledges, shared files, and links ──
app.get('/api/initiatives/:id/resources', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT r.*, f.file_name AS file_display_name, f.mime_type AS file_mime_type, f.size_bytes AS file_size_bytes
       FROM hub_initiative_resources r
       LEFT JOIN hub_files f ON f.id = r.file_id
       WHERE r.initiative_id = $1
       ORDER BY r.created_at ASC`,
      [req.params.id],
    );
    res.json({ resources: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/:id/resources', authenticate, async (req, res) => {
  const { item, qty, kind, url } = req.body || {};
  if (kind === 'link') {
    if (!url?.trim()) return res.status(400).json({ error: 'A link needs a URL' });
    try {
      const { rows } = await pool.query(
        `INSERT INTO hub_initiative_resources (initiative_id, item, kind, url, created_by)
         VALUES ($1, $2, 'link', $3, $4) RETURNING *`,
        [req.params.id, item?.trim() || url.trim(), url.trim(), req.user.id],
      );
      await pool.query(
        `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
         VALUES ($1, 'resource', $2, $3, $4)`,
        [req.params.id, `added "${rows[0].item}" to the list`, req.user.id, initiativeActorName(req)],
      );
      res.status(201).json(rows[0]);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
    return;
  }
  if (!item?.trim()) return res.status(400).json({ error: 'Item is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_resources (initiative_id, item, qty, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, item.trim(), qty?.trim() || null, req.user.id],
    );
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'resource', $2, $3, $4)`,
      [req.params.id, `added "${rows[0].item}" to the list`, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shared file resource — stored in the same hub_files table (and same MinIO
// bucket) as the general Files screen, tagged with initiative_id and always
// is_public — resources added to a project are shared hub-wide by nature,
// so they show up in the general Files list automatically (unlike space
// files, which are deliberately excluded from that list).
app.post('/api/initiatives/:id/resources/file', authenticate, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });
  if (!minioClient) return res.status(503).json({ error: 'Storage not available' });
  try {
    req.file = await convertHeicUpload(req.file);
    const fileKey = `initiative-resources/${req.params.id}/${crypto.randomUUID()}`;
    await minioClient.putObject(STORAGE_BUCKET, fileKey, req.file.buffer, req.file.size, {
      'Content-Type': req.file.mimetype,
    });
    const { rows: fileRows } = await pool.query(
      `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public, initiative_id, shared_to_library)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6, TRUE) RETURNING *`,
      [req.file.originalname, fileKey, req.file.mimetype, req.file.size, req.user.id, req.params.id],
    );
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_resources (initiative_id, item, kind, file_id, owns_file, created_by)
       VALUES ($1, $2, 'file', $3, TRUE, $4) RETURNING *`,
      [req.params.id, req.file.originalname, fileRows[0].id, req.user.id],
    );
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'resource', $2, $3, $4)`,
      [req.params.id, `added "${rows[0].item}" to the list`, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json({
      ...rows[0],
      file_display_name: fileRows[0].file_name,
      file_mime_type: fileRows[0].mime_type,
      file_size_bytes: fileRows[0].size_bytes,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reference a file already sitting in the hub's Files screen instead of
// re-uploading a duplicate copy — the whole point of self-hosting rather than
// pointing people at an external Drive link. You can attach any file that's
// already hub-shared, or your own private file (which this then flips public,
// since the entire premise of a resource on a project is that it's shared).
// You can't force someone else's private file public through this.
app.post('/api/initiatives/:id/resources/attach-file', authenticate, async (req, res) => {
  const { file_id } = req.body || {};
  if (!file_id) return res.status(400).json({ error: 'file_id is required' });
  try {
    const { rows: fileRows } = await pool.query(`SELECT * FROM hub_files WHERE id = $1`, [file_id]);
    if (!fileRows[0]) return res.status(404).json({ error: 'File not found' });
    const file = fileRows[0];
    if (file.owner_id !== req.user.id && !file.is_public) {
      return res.status(403).json({ error: "You can only attach your own files or ones already shared with the hub" });
    }
    if (file.owner_id === req.user.id && !file.is_public) {
      await pool.query(
        `UPDATE hub_files SET is_public = TRUE, initiative_id = $1 WHERE id = $2`,
        [req.params.id, file_id],
      );
    }
    // Attaching a file as a project resource is itself an explicit "share to
    // hub" gesture, so it always earns a spot in the library — including a
    // file that was already public but never explicitly library-shared
    // (e.g. a post attachment). Kept separate from the block above so it
    // never overwrites an existing initiative_id tag.
    await pool.query(`UPDATE hub_files SET shared_to_library = TRUE WHERE id = $1`, [
      file_id,
    ]);
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_resources (initiative_id, item, kind, file_id, created_by)
       VALUES ($1, $2, 'file', $3, $4) RETURNING *`,
      [req.params.id, file.file_name, file_id, req.user.id],
    );
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'resource', $2, $3, $4)`,
      [req.params.id, `added "${rows[0].item}" to the list`, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json({
      ...rows[0],
      file_display_name: file.file_name,
      file_mime_type: file.mime_type,
      file_size_bytes: file.size_bytes,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/initiatives/resources/:resourceId/provide', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE hub_initiative_resources
       SET provided = TRUE, provided_by_user_id = $1, provided_by_name = $2, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [req.user.id, initiativeActorName(req), req.params.resourceId],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Resource not found' });
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'resource', $2, $3, $4)`,
      [rows[0].initiative_id, `marked "${rows[0].item}" as provided`, req.user.id, initiativeActorName(req)],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-service "oops, not for me" retraction — only the person who pledged it
// can undo it, mirroring the ownership rule everywhere else in this feature.
app.patch('/api/initiatives/resources/:resourceId/unprovide', authenticate, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(`SELECT provided_by_user_id FROM hub_initiative_resources WHERE id = $1`, [req.params.resourceId]);
    if (!existing[0]) return res.status(404).json({ error: 'Resource not found' });
    if (existing[0].provided_by_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the person who pledged this can retract it' });
    }
    const { rows } = await pool.query(
      `UPDATE hub_initiative_resources
       SET provided = FALSE, provided_by_user_id = NULL, provided_by_name = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.resourceId],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/resources/:resourceId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT created_by, kind, file_id, owns_file FROM hub_initiative_resources WHERE id = $1`, [req.params.resourceId]);
    if (!rows[0]) return res.status(404).json({ error: 'Resource not found' });
    if (rows[0].created_by !== req.user.id) {
      return res.status(403).json({ error: 'Only the person who added this resource can remove it' });
    }
    await pool.query(`DELETE FROM hub_initiative_resources WHERE id = $1`, [req.params.resourceId]);
    // Only delete the underlying file when this resource is the reason it
    // exists (uploaded directly here). A resource that merely references a
    // pre-existing file must never delete someone's actual file out from
    // under them just because the reference was removed.
    if (rows[0].kind === 'file' && rows[0].file_id && rows[0].owns_file) {
      const { rows: fileRows } = await pool.query(`DELETE FROM hub_files WHERE id = $1 RETURNING file_key`, [rows[0].file_id]);
      if (fileRows[0] && minioClient) {
        await minioClient.removeObject(STORAGE_BUCKET, fileRows[0].file_key).catch(() => {});
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Roles ──
app.get('/api/initiatives/:id/roles', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM hub_initiative_roles WHERE initiative_id = $1 ORDER BY created_at ASC`,
      [req.params.id],
    );
    res.json({ roles: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/:id/roles', authenticate, async (req, res) => {
  const { role, skill } = req.body || {};
  if (!role?.trim()) return res.status(400).json({ error: 'Role is required' });
  try {
    await assertInitiativeCreator(req.params.id, req);
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_roles (initiative_id, role, skill, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, role.trim(), skill?.trim() || 'General', req.user.id],
    );
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'team', $2, $3, $4)`,
      [req.params.id, `opened a new role: ${role.trim()}`, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.post('/api/initiatives/roles/:roleId/claim', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE hub_initiative_roles
       SET filled = TRUE, filled_by_user_id = $1, filled_by_name = $2, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [req.user.id, initiativeActorName(req), req.params.roleId],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Role not found' });
    // Claiming a role is how the design intends someone to join — mirrors that
    // intent via the external join proxy when configured, skips gracefully otherwise.
    const p = await getProvider('initiatives');
    if (p) {
      await proxyToApp(p, `/initiatives/${rows[0].initiative_id}/join`, 'POST', {}, req.user.username).catch(() => {});
      await pool.query(
        `DELETE FROM hub_initiative_leaves WHERE initiative_id = $1 AND user_id = $2`,
        [rows[0].initiative_id, req.user.id],
      );
    }
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'team', $2, $3, $4)`,
      [rows[0].initiative_id, `filled the ${rows[0].role} role`, req.user.id, initiativeActorName(req)],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Self-service "oops, not for me" retraction — only the claimant can unclaim.
// Doesn't touch external join/leave state: unclaiming a role doesn't necessarily
// mean leaving the whole project, just stepping back from that one commitment.
app.post('/api/initiatives/roles/:roleId/unclaim', authenticate, async (req, res) => {
  try {
    const { rows: existing } = await pool.query(`SELECT filled_by_user_id FROM hub_initiative_roles WHERE id = $1`, [req.params.roleId]);
    if (!existing[0]) return res.status(404).json({ error: 'Role not found' });
    if (existing[0].filled_by_user_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the person who claimed this role can unclaim it' });
    }
    const { rows } = await pool.query(
      `UPDATE hub_initiative_roles
       SET filled = FALSE, filled_by_user_id = NULL, filled_by_name = NULL, updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [req.params.roleId],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/roles/:roleId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM hub_initiative_roles WHERE id = $1`, [req.params.roleId]);
    if (!rows[0]) return res.status(404).json({ error: 'Role not found' });
    if (rows[0].created_by !== req.user.id) {
      return res.status(403).json({ error: 'Only the person who opened this role can remove it' });
    }
    await pool.query(`DELETE FROM hub_initiative_roles WHERE id = $1`, [req.params.roleId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Updates + threaded comments ──
app.get('/api/initiatives/:id/updates', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.*,
              COALESCE(
                (SELECT json_agg(c ORDER BY c.created_at ASC)
                 FROM hub_initiative_update_comments c WHERE c.update_id = u.id),
                '[]'
              ) AS comments
       FROM hub_initiative_updates u
       WHERE u.initiative_id = $1
       ORDER BY u.created_at DESC`,
      [req.params.id],
    );
    res.json({ updates: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/:id/updates', authenticate, async (req, res) => {
  const { content } = req.body || {};
  if (!content?.trim()) return res.status(400).json({ error: 'Update text is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_updates (initiative_id, author_id, author_name, content)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.id, req.user.id, initiativeActorName(req), content.trim()],
    );
    await pool.query(
      `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
       VALUES ($1, 'update', 'posted an update', $2, $3)`,
      [req.params.id, req.user.id, initiativeActorName(req)],
    );
    res.status(201).json({ ...rows[0], comments: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/updates/:updateId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT author_id FROM hub_initiative_updates WHERE id = $1`, [req.params.updateId]);
    if (!rows[0]) return res.status(404).json({ error: 'Update not found' });
    if (rows[0].author_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the author can remove this update' });
    }
    await pool.query(`DELETE FROM hub_initiative_updates WHERE id = $1`, [req.params.updateId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/initiatives/updates/:updateId/comments', authenticate, async (req, res) => {
  const { content } = req.body || {};
  if (!content?.trim()) return res.status(400).json({ error: 'Comment text is required' });
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_update_comments (update_id, author_id, author_name, content)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [req.params.updateId, req.user.id, initiativeActorName(req), content.trim()],
    );

    // Notify the update's author (skip if commenting on your own update).
    // Routed by initiative_id, same reasoning as note_reply above.
    const update = await pool.query(
      `SELECT author_id, initiative_id FROM hub_initiative_updates WHERE id = $1`,
      [req.params.updateId],
    );
    if (update.rows[0]?.author_id && update.rows[0].author_id !== req.user.id) {
      notifyUser(update.rows[0].author_id, 'update_comment', req.user.id, update.rows[0].initiative_id).catch(() => {});
    }

    res.status(201).json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/comments/:commentId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT author_id FROM hub_initiative_update_comments WHERE id = $1`, [req.params.commentId]);
    if (!rows[0]) return res.status(404).json({ error: 'Comment not found' });
    if (rows[0].author_id !== req.user.id) {
      return res.status(403).json({ error: 'Only the author can remove this comment' });
    }
    await pool.query(`DELETE FROM hub_initiative_update_comments WHERE id = $1`, [req.params.commentId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Activity log ──
app.get('/api/initiatives/:id/activity', authenticate, async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 5, 50);
  try {
    const { rows } = await pool.query(
      `SELECT * FROM hub_initiative_activity WHERE initiative_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [req.params.id, limit],
    );
    res.json({ activity: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Banner ──
app.get('/api/initiatives/:id/banner', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT banner_image_file_name FROM hub_initiative_meta WHERE initiative_id = $1`,
      [req.params.id],
    );
    if (!rows[0]?.banner_image_file_name) return res.status(404).json({ error: 'No banner' });
    if (!minioClient) return res.status(503).json({ error: 'Storage not available' });
    const fileKey = `initiative-banners/${req.params.id}/${rows[0].banner_image_file_name}`;
    const stream = await minioClient.getObject(STORAGE_BUCKET, fileKey);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post(
  '/api/initiatives/:id/banner',
  authenticate,
  uploadBg.single('banner'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    try {
      await assertInitiativeCreator(req.params.id, req);
      req.file = await convertHeicUpload(req.file);
      const bannerKey = crypto.randomUUID();
      const fileKey = `initiative-banners/${req.params.id}/${bannerKey}`;
      if (minioClient) {
        await minioClient.putObject(STORAGE_BUCKET, fileKey, req.file.buffer, req.file.size, {
          'Content-Type': req.file.mimetype,
        });
      }
      await pool.query(
        `INSERT INTO hub_initiative_meta (initiative_id, banner_mode, banner_image_file_name, created_by)
         VALUES ($1, 'image', $2, $3)
         ON CONFLICT (initiative_id) DO UPDATE SET banner_mode = 'image', banner_image_file_name = $2, updated_at = NOW()`,
        [req.params.id, bannerKey, req.user.id],
      );
      res.json({ file_name: req.file.originalname, file_key: fileKey });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  },
);

app.patch('/api/initiatives/:id/banner', authenticate, async (req, res) => {
  const { banner_mode, banner_color, banner_gradient_from, banner_gradient_to } = req.body || {};
  if (!['gradient', 'solid'].includes(banner_mode)) {
    return res.status(400).json({ error: 'banner_mode must be gradient or solid' });
  }
  try {
    await assertInitiativeCreator(req.params.id, req);
    await pool.query(
      `INSERT INTO hub_initiative_meta (initiative_id, banner_mode, banner_color, banner_gradient_from, banner_gradient_to, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (initiative_id) DO UPDATE SET
         banner_mode = $2, banner_color = $3, banner_gradient_from = $4, banner_gradient_to = $5, updated_at = NOW()`,
      [req.params.id, banner_mode, banner_color || null, banner_gradient_from || null, banner_gradient_to || null, req.user.id],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/initiatives/:id/banner', authenticate, async (req, res) => {
  try {
    await assertInitiativeCreator(req.params.id, req);
    await pool.query(
      `UPDATE hub_initiative_meta
       SET banner_mode = NULL, banner_color = NULL, banner_gradient_from = NULL, banner_gradient_to = NULL,
           banner_image_file_name = NULL, updated_at = NOW()
       WHERE initiative_id = $1`,
      [req.params.id],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Task assignee / due date ──
// Merges task_meta with checklist totals in JS rather than a SQL join — a task
// can have checklist rows before it ever gets a task_meta row (assignee/due
// date/blocked all optional), so neither side can be treated as the anchor.
app.get('/api/initiatives/:id/task-meta', authenticate, async (req, res) => {
  try {
    const [{ rows: metaRows }, { rows: checklistRows }] = await Promise.all([
      pool.query(`SELECT * FROM hub_initiative_task_meta WHERE initiative_id = $1`, [req.params.id]),
      pool.query(
        `SELECT task_id, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE done)::int AS done
         FROM hub_initiative_task_checklist WHERE initiative_id = $1 GROUP BY task_id`,
        [req.params.id],
      ),
    ]);
    const checklistByTask = Object.fromEntries(checklistRows.map((r) => [r.task_id, r]));
    const metaByTask = Object.fromEntries(metaRows.map((r) => [r.task_id, r]));
    const taskIds = new Set([...metaRows.map((r) => r.task_id), ...checklistRows.map((r) => r.task_id)]);
    const taskMeta = [...taskIds].map((taskId) => {
      const m = metaByTask[taskId] || {
        task_id: taskId,
        initiative_id: req.params.id,
        assignee_user_id: null,
        assignee_name: null,
        due_date: null,
        blocked: false,
      };
      const c = checklistByTask[taskId];
      return { ...m, checklist_total: c?.total ?? 0, checklist_done: c?.done ?? 0 };
    });
    res.json({ taskMeta });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/initiatives/goals/:goalId/meta', authenticate, async (req, res) => {
  const { initiative_id, assignee_user_id, assign_self, due_date } = req.body || {};
  if (!initiative_id) return res.status(400).json({ error: 'initiative_id is required' });
  try {
    const finalAssignee = assign_self ? req.user.id : assignee_user_id || null;
    // Fetched once up front (used by both branches below) so activity only
    // logs a real assignment change, not a due-date-only patch that happens
    // to leave the assignee exactly where it already was.
    const { rows: existing } = await pool.query(
      `SELECT assignee_user_id FROM hub_initiative_task_meta WHERE task_id = $1`,
      [req.params.goalId],
    );
    const currentAssignee = existing[0]?.assignee_user_id ?? null;
    if (finalAssignee === null) {
      // Clearing an assignment — self-service "oops, not for me" by the current
      // assignee, or a cleanup by the task creator. No one else may clear it.
      if (currentAssignee && currentAssignee !== req.user.id) {
        const { rows: taskRows } = await pool
          .query(`SELECT created_by FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.goalId])
          .catch(() => ({ rows: [] }));
        if (taskRows[0]?.created_by !== req.user.id) {
          return res.status(403).json({ error: 'Only the assignee or task creator can unassign this task' });
        }
      }
      const { rows } = await pool.query(
        `INSERT INTO hub_initiative_task_meta (task_id, initiative_id, assignee_user_id, assignee_name, due_date)
         VALUES ($1, $2, NULL, NULL, $3)
         ON CONFLICT (task_id) DO UPDATE SET assignee_user_id = NULL, assignee_name = NULL, updated_at = NOW()
         RETURNING *`,
        [req.params.goalId, initiative_id, due_date || null],
      );
      if (currentAssignee) {
        const { rows: taskRows } = await pool
          .query(`SELECT title FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.goalId])
          .catch(() => ({ rows: [] }));
        await pool.query(
          `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
           VALUES ($1, 'task', $2, $3, $4)`,
          [initiative_id, `unassigned "${taskRows[0]?.title || 'a task'}"`, req.user.id, initiativeActorName(req)],
        );
      }
      return res.json(rows[0]);
    }
    const assigneeName = assign_self ? initiativeActorName(req) : null;
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_task_meta (task_id, initiative_id, assignee_user_id, assignee_name, due_date)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (task_id) DO UPDATE SET
         assignee_user_id = $3, assignee_name = COALESCE($4, hub_initiative_task_meta.assignee_name),
         due_date = COALESCE($5, hub_initiative_task_meta.due_date), updated_at = NOW()
       RETURNING *`,
      [req.params.goalId, initiative_id, finalAssignee, assigneeName, due_date || null],
    );
    if (finalAssignee !== currentAssignee) {
      const { rows: taskRows } = await pool
        .query(`SELECT title FROM hub_initiative_local_tasks WHERE id = $1`, [req.params.goalId])
        .catch(() => ({ rows: [] }));
      const taskTitle = taskRows[0]?.title || 'a task';
      const text =
        finalAssignee === req.user.id ? `took on "${taskTitle}"` : `assigned "${taskTitle}" to ${rows[0].assignee_name || 'someone'}`;
      await pool.query(
        `INSERT INTO hub_initiative_activity (initiative_id, kind, text, actor_id, actor_name)
         VALUES ($1, 'task', $2, $3, $4)`,
        [initiative_id, text, req.user.id, initiativeActorName(req)],
      );
    }
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Blocked is the one manual override the checklist can't infer on its own —
// gated to the task's creator/assignee like the rest of its status handling.
app.patch('/api/initiatives/tasks/:taskId/blocked', authenticate, async (req, res) => {
  const { blocked, initiative_id } = req.body || {};
  if (!initiative_id) return res.status(400).json({ error: 'initiative_id is required' });
  try {
    await assertTaskOwner(req.params.taskId, req);
    const { rows } = await pool.query(
      `INSERT INTO hub_initiative_task_meta (task_id, initiative_id, blocked)
       VALUES ($1, $2, $3)
       ON CONFLICT (task_id) DO UPDATE SET blocked = $3, updated_at = NOW()
       RETURNING *`,
      [req.params.taskId, initiative_id, !!blocked],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Invite ──
app.post('/api/initiatives/:id/invite', authenticate, async (req, res) => {
  const { user_id } = req.body || {};
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });
  try {
    await notifyUser(user_id, 'initiative_invite', req.user.id, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Spaces ────────────────────────────────────────────────

// helpers
function spaceRole(members, userId) {
  const m = members.find((r) => r.user_id === userId);
  return m ? m.role : null;
}
function canManageSpace(role) {
  return role === 'owner' || role === 'admin';
}
const SPACE_CATEGORIES = ['civic', 'hobby', 'outdoors', 'parents', 'sports'];

// POST /api/spaces — create a space (any hub member)
app.post('/api/spaces', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        '/societies',
        'POST',
        req.body,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  const { name, slug, description, visibility = 'public', category } = req.body;
  if (!name || !slug)
    return res.status(400).json({ error: 'name and slug required' });
  if (!['public', 'private', 'invite-only'].includes(visibility))
    return res.status(400).json({ error: 'invalid visibility' });
  if (category && !SPACE_CATEGORIES.includes(category))
    return res.status(400).json({ error: `category must be one of: ${SPACE_CATEGORIES.join(', ')}` });
  const cleanSlug = slug
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  try {
    const { rows } = await pool.query(
      `INSERT INTO hub_spaces (slug, name, description, visibility, category, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [cleanSlug, name, description || null, visibility, category || null, req.user.id],
    );
    const space = rows[0];
    // creator becomes owner
    await pool.query(
      `INSERT INTO hub_space_members (space_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active')`,
      [space.id, req.user.id],
    );
    // Return full space with caller's role/status/member_count so frontend has correct state immediately
    const { rows: full } = await pool.query(
      `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.category, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to, s.banner_image_file_name,
        COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
        (SELECT COUNT(*) FROM hub_posts WHERE space_id = s.id)::int AS post_count,
        (SELECT COUNT(*) FROM hub_space_members om JOIN hub_users ou ON ou.id = om.user_id
          WHERE om.space_id = s.id AND om.status = 'active' AND ou.last_seen_at > NOW() - INTERVAL '5 minutes')::int AS online_count,
        me.role   AS my_role,
        me.status AS my_status
      FROM hub_spaces s
      LEFT JOIN hub_space_members sm ON sm.space_id = s.id
      LEFT JOIN hub_space_members me ON me.space_id = s.id AND me.user_id = $1
      WHERE s.id = $2
      GROUP BY s.id, me.role, me.status
    `,
      [req.user.id, space.id],
    );
    res.status(201).json(full[0]);
  } catch (err) {
    if (err.code === '23505')
      return res
        .status(409)
        .json({ error: 'A space with that slug already exists' });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces — browse all spaces on this hub
app.get('/api/spaces', authenticate, async (req, res) => {
  try {
    const localQuery = pool.query(
      `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.category, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to, s.banner_image_file_name,
             s.web_public,
        COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
        (SELECT COUNT(*) FROM hub_posts WHERE space_id = s.id)::int AS post_count,
        (SELECT COUNT(*) FROM hub_space_members om JOIN hub_users ou ON ou.id = om.user_id
          WHERE om.space_id = s.id AND om.status = 'active' AND ou.last_seen_at > NOW() - INTERVAL '5 minutes')::int AS online_count,
        sm2.role  AS my_role,
        sm2.status AS my_status
      FROM hub_spaces s
      LEFT JOIN hub_space_members sm  ON sm.space_id = s.id
      LEFT JOIN hub_space_members sm2 ON sm2.space_id = s.id AND sm2.user_id = $1
      GROUP BY s.id, sm2.role, sm2.status
      ORDER BY s.created_at DESC
    `,
      [req.user.id],
    );

    const sp = await getSpacesProvider();
    const spQuery = sp
      ? proxyToApp(sp, '/societies', 'GET', undefined, req.user.username).catch(
          () => ({ data: [] }),
        )
      : Promise.resolve({ data: [] });

    const [localResult, spResult] = await Promise.all([localQuery, spQuery]);
    const spRows = Array.isArray(spResult.data) ? spResult.data : [];
    res.json([...spRows, ...localResult.rows]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/mine — spaces the caller is an active member of
app.get('/api/spaces/mine', authenticate, async (req, res) => {
  try {
    const localQuery = pool.query(
      `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.category, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to, s.banner_image_file_name,
             s.web_public,
        COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
        (SELECT COUNT(*) FROM hub_posts WHERE space_id = s.id)::int AS post_count,
        (SELECT COUNT(*) FROM hub_space_members om JOIN hub_users ou ON ou.id = om.user_id
          WHERE om.space_id = s.id AND om.status = 'active' AND ou.last_seen_at > NOW() - INTERVAL '5 minutes')::int AS online_count,
        me.role   AS my_role,
        me.status AS my_status
      FROM hub_spaces s
      JOIN hub_space_members me ON me.space_id = s.id AND me.user_id = $1 AND me.status = 'active'
      LEFT JOIN hub_space_members sm ON sm.space_id = s.id
      GROUP BY s.id, me.role, me.status
      ORDER BY s.name
    `,
      [req.user.id],
    );

    const sp = await getSpacesProvider();
    const spQuery = sp
      ? proxyToApp(
          sp,
          '/societies/mine',
          'GET',
          undefined,
          req.user.username,
        ).catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] });

    const [localResult, spResult] = await Promise.all([localQuery, spQuery]);
    const spRows = Array.isArray(spResult.data) ? spResult.data : [];
    res.json([...spRows, ...localResult.rows]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/shared-with/:userId — spaces where both the caller and
// :userId are active members. Added for the mobile app's other-member
// profile screen ("Shared spaces") — no mutual-membership route existed
// before this. Two path segments after /api/spaces/, so this never collides
// with the single-segment /:slug route below (Express matches by segment
// count/shape, and no space can have "shared-with" as its own slug anyway —
// POST /api/spaces already rejects a name that doesn't survive slugification
// into something meaningful, and this route wins by registration order even
// if it somehow did). Local-mode only — no external-provider proxy branch,
// since the external societies API has no equivalent concept.
app.get('/api/spaces/shared-with/:userId', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to, s.banner_image_file_name,
             s.web_public,
        COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
        (SELECT COUNT(*) FROM hub_posts WHERE space_id = s.id)::int AS post_count,
        me.role   AS my_role,
        me.status AS my_status
      FROM hub_spaces s
      JOIN hub_space_members viewer ON viewer.space_id = s.id AND viewer.user_id = $1 AND viewer.status = 'active'
      JOIN hub_space_members other  ON other.space_id  = s.id AND other.user_id  = $2 AND other.status  = 'active'
      LEFT JOIN hub_space_members sm ON sm.space_id = s.id
      LEFT JOIN hub_space_members me ON me.space_id = s.id AND me.user_id = $1
      GROUP BY s.id, me.role, me.status
      ORDER BY s.name
    `,
      [req.user.id, req.params.userId],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/:slug — space detail
app.get('/api/spaces/:slug', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}`,
        'GET',
        undefined,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows } = await pool.query(
      `
      SELECT s.id, s.slug, s.name, s.description, s.visibility, s.category, s.created_by, s.created_at, s.updated_at,
             s.banner_mode, s.banner_color, s.banner_gradient_from, s.banner_gradient_to, s.banner_image_file_name,
             s.web_public,
        COUNT(DISTINCT sm.user_id) FILTER (WHERE sm.status = 'active') AS member_count,
        (SELECT COUNT(*) FROM hub_posts WHERE space_id = s.id)::int AS post_count,
        (SELECT COUNT(*) FROM hub_space_members om JOIN hub_users ou ON ou.id = om.user_id
          WHERE om.space_id = s.id AND om.status = 'active' AND ou.last_seen_at > NOW() - INTERVAL '5 minutes')::int AS online_count,
        me.role   AS my_role,
        me.status AS my_status
      FROM hub_spaces s
      LEFT JOIN hub_space_members sm ON sm.space_id = s.id
      LEFT JOIN hub_space_members me ON me.space_id = s.id AND me.user_id = $1
      WHERE s.slug = $2
      GROUP BY s.id, me.role, me.status
    `,
      [req.user.id, req.params.slug],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Space not found' });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/spaces/:slug — update space settings (owner/admin)
app.patch('/api/spaces/:slug', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}`,
        'PATCH',
        req.body,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT * FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const space = spaceRows[0];
    const { rows: memRows } = await pool.query(
      `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
      [space.id, req.user.id],
    );
    if (!memRows[0] || !canManageSpace(memRows[0].role))
      return res
        .status(403)
        .json({ error: 'Only space admins can edit settings' });

    const {
      name,
      description,
      visibility,
      banner_mode,
      banner_color,
      banner_gradient_from,
      banner_gradient_to,
      web_public,
      category,
    } = req.body;
    if (
      visibility &&
      !['public', 'private', 'invite-only'].includes(visibility)
    )
      return res.status(400).json({ error: 'invalid visibility' });
    if (category && !SPACE_CATEGORIES.includes(category))
      return res.status(400).json({ error: `category must be one of: ${SPACE_CATEGORIES.join(', ')}` });

    const { rows } = await pool.query(
      `
      UPDATE hub_spaces SET
        name                 = COALESCE($1, name),
        description          = COALESCE($2, description),
        visibility           = COALESCE($3, visibility),
        banner_mode          = COALESCE($4, banner_mode),
        banner_color         = COALESCE($5, banner_color),
        banner_gradient_from = COALESCE($6, banner_gradient_from),
        banner_gradient_to   = COALESCE($7, banner_gradient_to),
        web_public           = COALESCE($9, web_public),
        category             = COALESCE($10, category),
        updated_at           = NOW()
      WHERE id = $8 RETURNING *
    `,
      [
        name || null,
        description !== undefined ? description : null,
        visibility || null,
        banner_mode || null,
        banner_color || null,
        banner_gradient_from || null,
        banner_gradient_to || null,
        space.id,
        web_public !== undefined ? web_public : null,
        // '' means "clear the category" — COALESCE only skips actual SQL NULL,
        // so an empty string still writes through and reads back as falsy.
        category !== undefined ? category : null,
      ],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/spaces/:slug — delete space (owner only)
app.delete('/api/spaces/:slug', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}`,
        'DELETE',
        undefined,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const spaceId = spaceRows[0].id;
    const { rows: memRows } = await pool.query(
      `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
      [spaceId, req.user.id],
    );
    if (memRows[0]?.role !== 'owner' && !req.user.is_admin)
      return res
        .status(403)
        .json({ error: 'Only the space owner can delete it' });
    // Null out space_id on posts (keep posts, just detach from space)
    await pool.query(
      `UPDATE hub_posts SET space_id = NULL WHERE space_id = $1`,
      [spaceId],
    );
    await pool.query(`DELETE FROM hub_spaces WHERE id = $1`, [spaceId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/spaces/:slug/join — join (public: auto-active; private: pending)
app.post('/api/spaces/:slug/join', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}/join`,
        'POST',
        {},
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT * FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const space = spaceRows[0];
    if (space.visibility === 'invite-only')
      return res.status(403).json({ error: 'This space is invite-only' });

    const status = space.visibility === 'public' ? 'active' : 'pending';
    await pool.query(
      `
      INSERT INTO hub_space_members (space_id, user_id, role, status)
      VALUES ($1, $2, 'member', $3)
      ON CONFLICT (space_id, user_id) DO UPDATE SET status = EXCLUDED.status
    `,
      [space.id, req.user.id, status],
    );
    res.json({ status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/spaces/:slug/leave — leave a space
app.post('/api/spaces/:slug/leave', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}/leave`,
        'POST',
        {},
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rows: memRows } = await pool.query(
      `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
      [spaceRows[0].id, req.user.id],
    );
    if (memRows[0]?.role === 'owner')
      return res
        .status(400)
        .json({ error: 'Transfer ownership before leaving' });
    await pool.query(
      `DELETE FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
      [spaceRows[0].id, req.user.id],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/:slug/members — list members (active + pending)
app.get('/api/spaces/:slug/members', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}/members`,
        'GET',
        undefined,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rows } = await pool.query(
      `
      SELECT u.id AS user_id, u.username, u.display_name, u.avatar_url, u.profile_headline,
             sm.role, sm.status, sm.joined_at
      FROM hub_space_members sm
      JOIN hub_users u ON u.id = sm.user_id
      WHERE sm.space_id = $1
      ORDER BY CASE sm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'moderator' THEN 2 ELSE 3 END, u.username
    `,
      [spaceRows[0].id],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/spaces/:slug/members/:userId — approve pending / change role
app.patch(
  '/api/spaces/:slug/members/:userId',
  authenticate,
  async (req, res) => {
    const sp = await getSpacesProvider();
    if (sp && isSPSlug(req.params.slug)) {
      try {
        const { status, data } = await proxyToApp(
          sp,
          `/societies/${req.params.slug}/members/${req.params.userId}`,
          'PATCH',
          req.body,
          req.user.username,
        );
        return res.status(status).json(data);
      } catch (err) {
        return res.status(502).json({ error: err.message });
      }
    }
    try {
      const { rows: spaceRows } = await pool.query(
        `SELECT id FROM hub_spaces WHERE slug = $1`,
        [req.params.slug],
      );
      if (!spaceRows[0])
        return res.status(404).json({ error: 'Space not found' });
      const spaceId = spaceRows[0].id;
      const { rows: actorRows } = await pool.query(
        `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
        [spaceId, req.user.id],
      );
      if (!actorRows[0] || !canManageSpace(actorRows[0].role))
        return res
          .status(403)
          .json({ error: 'Only space admins can manage members' });

      const { role, status } = req.body;
      const updates = [];
      const vals = [spaceId, req.params.userId];
      if (role) {
        updates.push(`role = $${vals.length + 1}`);
        vals.push(role);
      }
      if (status) {
        updates.push(`status = $${vals.length + 1}`);
        vals.push(status);
      }
      if (!updates.length)
        return res.status(400).json({ error: 'Nothing to update' });

      await pool.query(
        `UPDATE hub_space_members SET ${updates.join(', ')} WHERE space_id = $1 AND user_id = $2`,
        vals,
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// DELETE /api/spaces/:slug/members/:userId — remove member (admin) or self-kick
app.delete(
  '/api/spaces/:slug/members/:userId',
  authenticate,
  async (req, res) => {
    const sp = await getSpacesProvider();
    if (sp && isSPSlug(req.params.slug)) {
      try {
        const { status, data } = await proxyToApp(
          sp,
          `/societies/${req.params.slug}/members/${req.params.userId}`,
          'DELETE',
          undefined,
          req.user.username,
        );
        return res.status(status).json(data);
      } catch (err) {
        return res.status(502).json({ error: err.message });
      }
    }
    try {
      const { rows: spaceRows } = await pool.query(
        `SELECT id FROM hub_spaces WHERE slug = $1`,
        [req.params.slug],
      );
      if (!spaceRows[0])
        return res.status(404).json({ error: 'Space not found' });
      const spaceId = spaceRows[0].id;
      const isSelf = req.params.userId === req.user.id;
      if (!isSelf) {
        const { rows: actorRows } = await pool.query(
          `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
          [spaceId, req.user.id],
        );
        if (!actorRows[0] || !canManageSpace(actorRows[0].role))
          return res
            .status(403)
            .json({ error: 'Only space admins can remove members' });
      }
      await pool.query(
        `DELETE FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
        [spaceId, req.params.userId],
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// POST /api/spaces/:slug/invite — invite a hub member (admin sends notification)
app.post('/api/spaces/:slug/invite', authenticate, async (req, res) => {
  const { user_id } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id required' });
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT * FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const space = spaceRows[0];
    const { rows: actorRows } = await pool.query(
      `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
      [space.id, req.user.id],
    );
    if (!actorRows[0] || !canManageSpace(actorRows[0].role))
      return res
        .status(403)
        .json({ error: 'Only space admins can invite members' });

    await pool.query(
      `
      INSERT INTO hub_space_members (space_id, user_id, role, status)
      VALUES ($1, $2, 'member', 'invited')
      ON CONFLICT (space_id, user_id) DO NOTHING
    `,
      [space.id, user_id],
    );
    // Send notification to invited user
    await notifyUser(user_id, 'space_invite', req.user.id, space.slug);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/spaces/:slug/invite/accept — accept a space invite
app.post('/api/spaces/:slug/invite/accept', authenticate, async (req, res) => {
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rowCount } = await pool.query(
      `
      UPDATE hub_space_members SET status = 'active'
      WHERE space_id = $1 AND user_id = $2 AND status = 'invited'
    `,
      [spaceRows[0].id, req.user.id],
    );
    if (rowCount === 0)
      return res.status(404).json({ error: 'No pending invite found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/spaces/:slug/posts — posts scoped to this space
app.get('/api/spaces/:slug/posts', authenticate, async (req, res) => {
  const sp = await getSpacesProvider();
  if (sp && isSPSlug(req.params.slug)) {
    try {
      const { status, data } = await proxyToApp(
        sp,
        `/societies/${req.params.slug}/posts`,
        'GET',
        undefined,
        req.user.username,
      );
      return res.status(status).json(data);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rows: memRows } = await pool.query(
      `SELECT status FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
      [spaceRows[0].id, req.user.id],
    );
    if (!memRows[0] || memRows[0].status !== 'active')
      return res.status(403).json({ error: 'Join this space to view posts' });

    // Same shape as GET /api/posts's SELECT (like_count/my_liked/rsvp_count/
    // my_rsvp/poll fields) — this used to return a bare `p.*` with only
    // reply_count attached, which left every space post looking permanently
    // un-liked/0-RSVP'd (those fields would just be undefined) to any client
    // that assumes the general feed's full HubPost shape, PostRow included.
    const { rows } = await pool.query(
      `
      SELECT p.id, p.category, p.title, p.body, p.created_at, p.updated_at,
             p.space_id, p.event_date, p.event_location, p.visibility,
             u.id AS author_id, u.username AS author_username,
             f.file_name AS media_file_name,
             (SELECT COUNT(*) FROM hub_post_replies r WHERE r.post_id = p.id)::int AS reply_count,
             (SELECT COUNT(*) FROM hub_event_rsvps er WHERE er.post_id = p.id)::int AS rsvp_count,
             EXISTS(SELECT 1 FROM hub_event_rsvps er WHERE er.post_id = p.id AND er.user_id = $2) AS my_rsvp,
             (SELECT COUNT(*) FROM hub_post_likes l WHERE l.post_id = p.id)::int AS like_count,
             EXISTS(SELECT 1 FROM hub_post_likes l WHERE l.post_id = p.id AND l.user_id = $2) AS my_liked,
             (SELECT COUNT(*) FROM hub_post_views v WHERE v.post_id = p.id)::int AS view_count,
             pp.options AS poll_options, pp.closes_at AS poll_closes_at, pp.closed AS poll_closed,
             pp.request_id AS poll_request_id, pp.quorum_pct AS poll_quorum_pct, pp.pass_pct AS poll_pass_pct,
             rq.problem AS poll_request_problem
      FROM hub_posts p
      LEFT JOIN hub_users u ON u.id = p.author_id
      LEFT JOIN hub_files f ON f.id = p.media_file_id
      LEFT JOIN hub_post_polls pp ON pp.post_id = p.id
      LEFT JOIN hub_requests rq ON rq.id = pp.request_id
      WHERE p.space_id = $1
      ORDER BY p.created_at DESC
      LIMIT 100
    `,
      [spaceRows[0].id, req.user.id],
    );
    res.json(await attachPollData(rows, req.user.id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/spaces/:slug/posts — create a post in this space (supports media upload)
app.post(
  '/api/spaces/:slug/posts',
  authenticate,
  upload.single('media'),
  async (req, res) => {
    const sp = await getSpacesProvider();
    if (sp && isSPSlug(req.params.slug)) {
      try {
        const { status, data } = await proxyToApp(
          sp,
          `/societies/${req.params.slug}/posts`,
          'POST',
          req.body,
          req.user.username,
        );
        return res.status(status).json(data);
      } catch (err) {
        return res.status(502).json({ error: err.message });
      }
    }
    const { title, body, category = 'DISCUSSION' } = req.body || {};
    if (!title?.trim() && !body?.trim())
      return res.status(400).json({ error: 'Add a title or some text' });
    try {
      const { rows: spaceRows } = await pool.query(
        `SELECT id FROM hub_spaces WHERE slug = $1`,
        [req.params.slug],
      );
      if (!spaceRows[0])
        return res.status(404).json({ error: 'Space not found' });
      const spaceId = spaceRows[0].id;
      const { rows: memRows } = await pool.query(
        `SELECT status FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
        [spaceId, req.user.id],
      );
      if (!memRows[0] || memRows[0].status !== 'active')
        return res.status(403).json({ error: 'Join this space to post' });

      let mediaFileId = null;
      if (req.file) {
        req.file = await convertHeicUpload(req.file);
        const fileKey = `spaces/${spaceId}/${req.user.id}/${crypto.randomUUID()}`;
        if (minioClient) {
          await minioClient.putObject(
            STORAGE_BUCKET,
            fileKey,
            req.file.buffer,
            req.file.size,
            { 'Content-Type': req.file.mimetype },
          );
        }
        const fr = await pool.query(
          `INSERT INTO hub_files (file_name, file_key, mime_type, size_bytes, owner_id, is_public, space_id)
         VALUES ($1, $2, $3, $4, $5, false, $6)
         ON CONFLICT (file_key) DO UPDATE SET uploaded_at = NOW()
         RETURNING id`,
          [
            req.file.originalname,
            fileKey,
            req.file.mimetype,
            req.file.size,
            req.user.id,
            spaceId,
          ],
        );
        mediaFileId = fr.rows[0].id;
      }

      const { rows } = await pool.query(
        `
      INSERT INTO hub_posts (category, title, body, author_id, space_id, media_file_id)
      VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
    `,
        [
          category,
          title?.trim() || null,
          body?.trim() || '',
          req.user.id,
          spaceId,
          mediaFileId,
        ],
      );
      res.status(201).json({
        ...rows[0],
        author_username: req.user.username,
        media_file_name: req.file?.originalname || null,
        reply_count: 0,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// GET /api/spaces/:slug/files — files attached to this space's posts
app.get('/api/spaces/:slug/files', authenticate, async (req, res) => {
  try {
    const { rows: spaceRows } = await pool.query(
      `SELECT id FROM hub_spaces WHERE slug = $1`,
      [req.params.slug],
    );
    if (!spaceRows[0])
      return res.status(404).json({ error: 'Space not found' });
    const { rows: memRows } = await pool.query(
      `SELECT status FROM hub_space_members WHERE space_id = $1 AND user_id = $2`,
      [spaceRows[0].id, req.user.id],
    );
    if (!memRows[0] || memRows[0].status !== 'active')
      return res.status(403).json({ error: 'Join this space to view files' });

    const { rows } = await pool.query(
      `
      SELECT f.id, f.file_name, f.file_key, f.mime_type, f.size_bytes, f.uploaded_at,
             u.username AS uploaded_by, p.id AS post_id, p.title AS post_title
      FROM hub_files f
      LEFT JOIN hub_users u ON u.id = f.owner_id
      LEFT JOIN hub_posts p ON p.media_file_id = f.id
      WHERE f.space_id = $1
      ORDER BY f.uploaded_at DESC
    `,
      [spaceRows[0].id],
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/spaces/:slug/banner — upload banner image (owner/admin)
app.post(
  '/api/spaces/:slug/banner',
  authenticate,
  uploadBg.single('banner'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file provided' });
    try {
      const { rows: spaceRows } = await pool.query(
        `SELECT id FROM hub_spaces WHERE slug = $1`,
        [req.params.slug],
      );
      if (!spaceRows[0])
        return res.status(404).json({ error: 'Space not found' });
      const { rows: memRows } = await pool.query(
        `SELECT role FROM hub_space_members WHERE space_id = $1 AND user_id = $2 AND status = 'active'`,
        [spaceRows[0].id, req.user.id],
      );
      if (!memRows[0] || !canManageSpace(memRows[0].role))
        return res
          .status(403)
          .json({ error: 'Only space admins can change the banner' });

      req.file = await convertHeicUpload(req.file);
      const bannerKey = crypto.randomUUID();
      const fileKey = `space-banners/${spaceRows[0].id}/${bannerKey}`;
      if (minioClient) {
        await minioClient.putObject(
          STORAGE_BUCKET,
          fileKey,
          req.file.buffer,
          req.file.size,
          { 'Content-Type': req.file.mimetype },
        );
      }
      await pool.query(
        `UPDATE hub_spaces SET banner_mode = 'image', banner_image_file_name = $1, updated_at = NOW() WHERE id = $2`,
        [bannerKey, spaceRows[0].id],
      );
      res.json({ file_name: req.file.originalname, file_key: fileKey });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// PATCH /api/posts/:postId/share-to-feed — share a space post into the hub main feed
app.patch(
  '/api/posts/:postId/share-to-feed',
  authenticate,
  async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM hub_posts WHERE id = $1`,
        [req.params.postId],
      );
      if (!rows[0]) return res.status(404).json({ error: 'Post not found' });
      const post = rows[0];
      if (!post.space_id)
        return res.status(400).json({ error: 'Post is not in a space' });
      if (post.author_id !== req.user.id && !isMod(req.user))
        return res
          .status(403)
          .json({ error: 'Only the post author can share it' });
      await pool.query(
        `UPDATE hub_posts SET shared_to_feed = TRUE WHERE id = $1`,
        [post.id],
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// ── AI / Assistant ────────────────────────────────────────

async function isOllamaReady() {
  try {
    const r = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

// ── RAG helpers ───────────────────────────────────────────

const EMBED_MODEL = 'nomic-embed-text';

async function isEmbedModelAvailable() {
  try {
    const r = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return false;
    const { models } = await r.json();
    return (models || []).some(
      (m) => m.name === EMBED_MODEL || m.name.startsWith(EMBED_MODEL),
    );
  } catch {
    return false;
  }
}

async function getEmbedding(text) {
  const r = await fetch(`${OLLAMA_URL}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBED_MODEL, prompt: text.slice(0, 2048) }),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error('Embedding request failed');
  const { embedding } = await r.json();
  return embedding;
}

function cosineSimilarity(a, b) {
  let dot = 0,
    magA = 0,
    magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

async function embedPost(postId, title, body, category) {
  const text = `[${category || 'general'}] ${title || ''}: ${(body || '').slice(0, 1500)}`;
  const embedding = await getEmbedding(text);
  await pool.query(
    `INSERT INTO hub_post_embeddings (post_id, embedding)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (post_id) DO UPDATE SET embedding = $2::jsonb, embedded_at = NOW()`,
    [postId, JSON.stringify(embedding)],
  );
}

async function retrieveRelevantPosts(query, viewerId, topK = 6) {
  const qEmb = await getEmbedding(query);
  const { rows } = await pool.query(
    `SELECT p.id, p.title, p.body, p.category, p.created_at, e.embedding
     FROM hub_posts p
     JOIN hub_post_embeddings e ON e.post_id = p.id
     WHERE ${postVisibleClause('p', 1)}`,
    [viewerId],
  );
  if (rows.length === 0) return [];
  return rows
    .map((row) => ({
      ...row,
      score: cosineSimilarity(qEmb, row.embedding), // JSONB arrives already parsed
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .filter((p) => p.score > 0.25);
}

// Index any posts that don't yet have embeddings (non-blocking, runs in background)
async function indexUnembeddedPosts() {
  try {
    if (!(await isEmbedModelAvailable())) return;
    const { rows } = await pool.query(`
      SELECT p.id, p.title, p.body, p.category
      FROM hub_posts p
      LEFT JOIN hub_post_embeddings e ON e.post_id = p.id
      WHERE e.post_id IS NULL
      LIMIT 100
    `);
    for (const row of rows) {
      try {
        await embedPost(row.id, row.title, row.body, row.category);
      } catch {
        /* skip individual failures silently */
      }
    }
    if (rows.length > 0) console.log(`[rag] indexed ${rows.length} post(s)`);
  } catch (err) {
    console.warn('[rag] background index failed:', err.message);
  }
}

async function getAiConfig() {
  try {
    const r = await pool.query(
      `SELECT key, value FROM hub_config WHERE key IN ('ai_enabled', 'ai_model')`,
    );
    const cfg = Object.fromEntries(r.rows.map((row) => [row.key, row.value]));
    let model = cfg.ai_model || '';
    // If no model configured, auto-pick the first available from Ollama
    if (!model) {
      try {
        const tr = await fetch(`${OLLAMA_URL}/api/tags`, {
          signal: AbortSignal.timeout(3000),
        });
        if (tr.ok) {
          const td = await tr.json();
          model =
            td.models?.find((m) => !m.name.includes('embed'))?.name ||
            'phi3.5';
        }
      } catch {
        model = 'phi3.5';
      }
    }
    return { enabled: cfg.ai_enabled === 'true', model };
  } catch {
    return { enabled: false, model: 'phi3.5' };
  }
}

// ── Auto-provisioning ─────────────────────────────────────
// The ollama/ollama image is bundled by the setup script, but model weights
// (multi-GB) are not -- they only exist once pulled. Rather than leave that
// as a manual step an admin has to discover, we pull the active chat model
// and the RAG embedding model automatically the first time AI gets enabled.
const modelPullState = { active: false, model: '', status: '', error: '' };

async function pullModelBlocking(model) {
  const pullRes = await fetch(`${OLLAMA_URL}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true }),
    signal: AbortSignal.timeout(30 * 60 * 1000), // large models over a slow link can take a while
  });
  if (!pullRes.ok || !pullRes.body)
    throw new Error(`pull request failed for ${model}`);
  const reader = pullRes.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let chunk;
      try {
        chunk = JSON.parse(line);
      } catch {
        continue; // malformed progress line
      }
      if (chunk.error) throw new Error(chunk.error);
      if (chunk.status) {
        modelPullState.model = model;
        modelPullState.status = chunk.status;
      }
    }
  }
}

async function ensureDefaultModelsPulled(chatModel) {
  if (modelPullState.active) return;
  modelPullState.active = true;
  modelPullState.error = '';
  try {
    // citinet-ollama starts as its own container and can still be warming up
    // (or pulling its base image) when this fires, so poll for readiness
    // instead of failing immediately.
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      ready = await isOllamaReady();
      if (!ready) await new Promise((r) => setTimeout(r, 15000));
    }
    if (!ready) throw new Error('AI runtime did not come up in time');

    const tagsRes = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    const { models } = await tagsRes.json();
    const installedNames = (models || []).map((m) => m.name);
    const have = (name) =>
      installedNames.some((n) => n === name || n.startsWith(name));

    if (!have(chatModel)) {
      modelPullState.status = 'downloading chat model';
      await pullModelBlocking(chatModel);
    }
    if (!have(EMBED_MODEL)) {
      modelPullState.status = 'downloading embedding model';
      await pullModelBlocking(EMBED_MODEL);
    }
    modelPullState.status = 'done';
    console.log(`[ai] default models ready (${chatModel}, ${EMBED_MODEL})`);
  } catch (err) {
    modelPullState.error = err.message || 'model download failed';
    console.warn('[ai] auto-pull failed:', modelPullState.error);
  } finally {
    modelPullState.active = false;
  }
}

async function buildHubContext(query, viewerId) {
  try {
    const [cfgResult, membersResult] = await Promise.all([
      pool.query(
        `SELECT key, value FROM hub_config WHERE key IN ('hub_name','hub_location','hub_description')`,
      ),
      pool.query(`SELECT COUNT(*) AS cnt FROM hub_users WHERE status = 'approved'`),
    ]);
    const cfg = Object.fromEntries(cfgResult.rows.map((r) => [r.key, r.value]));
    const name = cfg.hub_name || process.env.HUB_NAME || 'this hub';
    const location = cfg.hub_location || process.env.HUB_LOCATION || '';
    const description =
      cfg.hub_description || process.env.HUB_DESCRIPTION || '';
    const memberCount = parseInt(membersResult.rows[0]?.cnt || '0', 10);

    let postLines = '';
    let usingRag = false;

    // Try RAG first when a query is available and embedding model is ready
    if (query && (await isEmbedModelAvailable())) {
      try {
        const relevant = await retrieveRelevantPosts(query, viewerId);
        if (relevant.length > 0) {
          usingRag = true;
          postLines = relevant
            .map((p) => {
              const preview = (p.body || '').slice(0, 200).replace(/\n+/g, ' ');
              const ts = new Date(p.created_at).toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
              });
              return `  [${ts}] [${p.category || 'general'}] ${p.title || '(untitled)'}: ${preview}`;
            })
            .join('\n');
        }
      } catch {
        /* fall through to recency */
      }
    }

    // Fallback: most recent posts
    if (!postLines) {
      const { rows } = await pool.query(
        `SELECT p.title, p.body, p.category, p.created_at FROM hub_posts p
         WHERE ${postVisibleClause('p', 1)}
         ORDER BY p.created_at DESC LIMIT 15`,
        [viewerId],
      );
      postLines = rows
        .map((p) => {
          const preview = (p.body || '').slice(0, 120).replace(/\n+/g, ' ');
          const ts = new Date(p.created_at).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
          });
          return `  [${ts}] [${p.category || 'general'}] ${p.title || '(untitled)'}: ${preview}`;
        })
        .join('\n');
    }

    return [
      `You are the community AI assistant for "${name}"${location ? `, a local hub in ${location}` : ''}.`,
      description ? `About this hub: ${description}` : '',
      `Members: ${memberCount}`,
      postLines
        ? `\n${usingRag ? 'Relevant' : 'Recent'} community posts:\n${postLines}`
        : '',
      '\nBe helpful and concise. When referencing hub posts, cite them naturally. If asked about something specific to this community you have no context for, say so. Only invoke tools when the member explicitly requests an action — answer general questions conversationally without tools. When using create_post, always write the complete post content yourself based on what the member described before calling the tool.',
    ]
      .filter(Boolean)
      .join('\n');
  } catch {
    return 'You are a helpful community AI assistant.';
  }
}

// ── AI Conversations (per-user, cross-origin history) ─────

app.get('/api/ai/conversations', authenticate, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `
      SELECT c.id, c.title, c.updated_at,
             COUNT(m.id)::int AS message_count
      FROM hub_ai_conversations c
      LEFT JOIN hub_ai_messages m ON m.conversation_id = c.id
      WHERE c.user_id = $1
      GROUP BY c.id
      ORDER BY c.updated_at DESC
      LIMIT 200
    `,
      [req.user.id],
    );
    res.json({ conversations: rows });
  } catch {
    res.status(500).json({ error: 'Failed to load conversations' });
  }
});

app.post('/api/ai/conversations', authenticate, async (req, res) => {
  try {
    const { title } = req.body;
    const {
      rows: [row],
    } = await pool.query(
      `
      INSERT INTO hub_ai_conversations (user_id, title)
      VALUES ($1, $2)
      RETURNING id, title, created_at, updated_at
    `,
      [req.user.id, (title || 'New conversation').slice(0, 200)],
    );
    res.json(row);
  } catch {
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

app.get('/api/ai/conversations/:id', authenticate, async (req, res) => {
  try {
    const {
      rows: [convo],
    } = await pool.query(
      `SELECT id, title, created_at, updated_at FROM hub_ai_conversations WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    if (!convo) return res.status(404).json({ error: 'Not found' });
    const { rows: messages } = await pool.query(
      `SELECT role, content FROM hub_ai_messages WHERE conversation_id = $1 ORDER BY created_at`,
      [req.params.id],
    );
    res.json({ ...convo, messages });
  } catch {
    res.status(500).json({ error: 'Failed to load conversation' });
  }
});

app.patch('/api/ai/conversations/:id', authenticate, async (req, res) => {
  try {
    const { title } = req.body;
    if (!title) return res.status(400).json({ error: 'title required' });
    await pool.query(
      `UPDATE hub_ai_conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3`,
      [title.slice(0, 200), req.params.id, req.user.id],
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update conversation' });
  }
});

app.delete('/api/ai/conversations/:id', authenticate, async (req, res) => {
  try {
    await pool.query(
      `DELETE FROM hub_ai_conversations WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.id],
    );
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to delete conversation' });
  }
});

app.post(
  '/api/ai/conversations/:id/messages',
  authenticate,
  async (req, res) => {
    try {
      const { role, content } = req.body;
      if (!role || !['user', 'assistant'].includes(role)) {
        return res
          .status(400)
          .json({ error: 'role must be user or assistant' });
      }
      const {
        rows: [convo],
      } = await pool.query(
        `SELECT id FROM hub_ai_conversations WHERE id = $1 AND user_id = $2`,
        [req.params.id, req.user.id],
      );
      if (!convo) return res.status(404).json({ error: 'Not found' });
      await pool.query(
        `INSERT INTO hub_ai_messages (conversation_id, role, content) VALUES ($1, $2, $3)`,
        [req.params.id, role, content ?? ''],
      );
      await pool.query(
        `UPDATE hub_ai_conversations SET updated_at = NOW() WHERE id = $1`,
        [req.params.id],
      );
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to save message' });
    }
  },
);

// GET /api/ai/status
app.get('/api/ai/status', authenticate, async (_req, res) => {
  try {
    const [cfg, ready] = await Promise.all([getAiConfig(), isOllamaReady()]);
    res.json({
      enabled: cfg.enabled,
      model: cfg.model,
      ollamaReady: ready,
      autoPulling: modelPullState.active,
      autoPullStatus: modelPullState.status,
      autoPullError: modelPullState.error,
    });
  } catch {
    res.status(500).json({ error: 'Failed to get AI status' });
  }
});

// GET /api/admin/stack/status
// Admin-only proxy to citinet-admin, the internal-only Docker status/restart
// sidecar (see admin-sidecar/server.js) -- never reachable from outside the
// Docker network itself, so this route is the only path to it. Hubs created
// before this feature existed (or where citinet-admin isn't running for any
// other reason) get `available: false` rather than an error -- the System
// tab treats that as "not set up yet", not a failure to explain.
app.get('/api/admin/stack/status', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  if (!ADMIN_SIDECAR_TOKEN) return res.json({ available: false });
  try {
    const sidecarRes = await fetch(`${ADMIN_SIDECAR_URL}/status`, {
      headers: { 'x-admin-token': ADMIN_SIDECAR_TOKEN },
    });
    if (!sidecarRes.ok) return res.json({ available: false });
    const data = await sidecarRes.json();
    res.json({ available: true, ...data });
  } catch {
    // citinet-admin not running / not reachable -- treat as "not set up".
    res.json({ available: false });
  }
});

// POST /api/admin/stack/restart/:service
app.post('/api/admin/stack/restart/:service', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  if (!ADMIN_SIDECAR_TOKEN)
    return res.status(503).json({ error: 'Stack admin sidecar is not configured for this hub' });
  try {
    const sidecarRes = await fetch(`${ADMIN_SIDECAR_URL}/restart/${encodeURIComponent(req.params.service)}`, {
      method: 'POST',
      headers: { 'x-admin-token': ADMIN_SIDECAR_TOKEN },
    });
    const data = await sidecarRes.json().catch(() => ({}));
    res.status(sidecarRes.status).json(data);
  } catch {
    res.status(502).json({ error: 'Could not reach the stack admin sidecar' });
  }
});

// ── Tool definitions ──────────────────────────────────────

const HUB_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'create_post',
      description:
        'Draft and publish a post to the hub feed. ONLY use when the member explicitly asks to post or publish something. You MUST write the full post content yourself in the body field based on what the member described — do not leave body empty or ask the member to fill it in.',
      parameters: {
        type: 'object',
        properties: {
          body: {
            type: 'string',
            description:
              'The COMPLETE written post content you drafted — must be a full, ready-to-publish post, not a placeholder',
          },
          category: {
            type: 'string',
            enum: ['DISCUSSION', 'ANNOUNCEMENT', 'PROJECT', 'REQUEST'],
            description: 'Post category — default DISCUSSION',
          },
        },
        required: ['body', 'category'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_poll',
      description:
        'Create a poll for members to vote on. ONLY use when explicitly asked to create or make a poll (e.g. "create a poll about X", "make a vote on Y").',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'The poll question' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '2–6 answer options',
          },
          closes_in_hours: {
            type: 'number',
            description: 'Hours until poll closes (default 72)',
          },
        },
        required: ['question', 'options'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_hub_posts',
      description:
        'Search hub posts by topic. ONLY use when explicitly asked to find, search, or look up posts (e.g. "find posts about X", "search for discussions on Y"). Do NOT use for general questions.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search topic or keywords' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_member_info',
      description:
        'Look up a specific hub member by their exact username. ONLY use when asked about a named member (e.g. "who is @john", "tell me about member smith"). Do NOT use for general questions about the hub.',
      parameters: {
        type: 'object',
        properties: {
          username: {
            type: 'string',
            description: 'The member username to look up',
          },
        },
        required: ['username'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'summarize_thread',
      description:
        'Fetch and summarize replies on a specific post. ONLY use when explicitly asked to summarize a thread or discussion and a post ID is available.',
      parameters: {
        type: 'object',
        properties: {
          post_id: {
            type: 'string',
            description: 'UUID of the post to summarize',
          },
        },
        required: ['post_id'],
      },
    },
  },
];

const WRITE_TOOLS = new Set(['create_post', 'create_poll']);

async function executeReadTool(toolName, args, viewerId) {
  switch (toolName) {
    case 'search_hub_posts': {
      if (await isEmbedModelAvailable()) {
        const results = await retrieveRelevantPosts(args.query, viewerId, 8);
        if (!results.length) return 'No relevant posts found.';
        return results
          .map(
            (p) =>
              `[${p.category}] "${p.title}": ${(p.body || '').slice(0, 150)}`,
          )
          .join('\n');
      }
      const { rows } = await pool.query(
        `SELECT p.title, p.body, p.category FROM hub_posts p
         WHERE (p.title ILIKE $1 OR p.body ILIKE $1) AND ${postVisibleClause('p', 2)}
         LIMIT 8`,
        [`%${args.query}%`, viewerId],
      );
      return rows.length
        ? rows
            .map(
              (p) =>
                `[${p.category}] "${p.title}": ${(p.body || '').slice(0, 150)}`,
            )
            .join('\n')
        : 'No posts found.';
    }
    case 'get_member_info': {
      const { rows } = await pool.query(
        `SELECT u.username, u.is_admin, u.created_at,
                (SELECT COUNT(*) FROM hub_posts p WHERE p.author_id = u.id AND ${postVisibleClause('p', 2)})::int AS post_count
         FROM hub_users u WHERE username ILIKE $1 AND status = 'approved' AND ${blockedPairClause('u.id', 2)} LIMIT 1`,
        [args.username, viewerId],
      );
      if (!rows[0]) return `No member found with username "${args.username}".`;
      const m = rows[0];
      return `Username: ${m.username} | Role: ${m.is_admin ? 'Admin' : 'Member'} | Posts: ${m.post_count} | Joined: ${new Date(m.created_at).toLocaleDateString()}`;
    }
    case 'summarize_thread': {
      const [post, replies] = await Promise.all([
        pool.query(
          `SELECT p.title, p.body FROM hub_posts p WHERE p.id = $1 AND ${postVisibleClause('p', 2)}`,
          [args.post_id, viewerId],
        ),
        pool.query(
          `SELECT u.username, r.body FROM hub_post_replies r JOIN hub_users u ON u.id = r.author_id
           WHERE r.post_id = $1 AND ${blockedPairClause('r.author_id', 2)} ORDER BY r.created_at`,
          [args.post_id, viewerId],
        ),
      ]);
      if (!post.rows[0]) return 'Post not found.';
      const replyText = replies.rows
        .map((r) => `${r.username}: ${r.body}`)
        .join('\n');
      return `Post: "${post.rows[0].title}"\n${post.rows[0].body}\n\nReplies (${replies.rows.length}):\n${replyText || 'No replies yet.'}`;
    }
    default:
      return 'Unknown tool.';
  }
}

function cleanModelText(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\\39;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\\u0027/g, "'")
    .replace(/\\'/g, "'");
}

function generateActionPreview(toolName, args) {
  switch (toolName) {
    case 'create_post':
      return {
        label: 'Post to feed',
        fields: [
          {
            key: 'Category',
            value:
              (args.category || 'DISCUSSION').charAt(0) +
              (args.category || 'DISCUSSION').slice(1).toLowerCase(),
          },
          { key: 'Content', value: args.body || '' },
        ],
      };
    case 'create_poll':
      return {
        label: 'Create poll',
        fields: [
          { key: 'Question', value: args.question || '' },
          {
            key: 'Options',
            value: (args.options || [])
              .map((o, i) => `${i + 1}. ${o}`)
              .join('\n'),
          },
          { key: 'Closes in', value: `${args.closes_in_hours || 72} hours` },
        ],
      };
    default:
      return { label: toolName, fields: [] };
  }
}

// POST /api/ai/chat — tool-aware, confirms write actions before executing
app.post('/api/ai/chat', authenticate, aiLimiter, async (req, res) => {
  const { messages } = req.body;
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array required' });
  }

  const cfg = await getAiConfig();
  if (!cfg.enabled)
    return res
      .status(403)
      .json({ error: 'AI assistant is not enabled on this hub' });
  if (!(await isOllamaReady()))
    return res.status(503).json({ error: 'AI model is not available yet.' });

  const lastUserMsg =
    messages.filter((m) => m.role === 'user').pop()?.content || '';
  const systemContext = await buildHubContext(lastUserMsg, req.user.id);
  const ollamaMessages = [
    { role: 'system', content: systemContext },
    ...messages
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.content) })),
  ];

  try {
    // Only include tools when the message clearly signals an action intent.
    // For general questions, skip tools entirely and stream directly — faster and more reliable.
    // Require explicit action phrasing — vague mentions of "post" in conversation don't qualify
    const ACTION_SIGNALS = [
      'create the post',
      'create a post',
      'write the post',
      'write a post',
      'make the post',
      'make a post',
      'post this',
      'post it',
      'publish this',
      'publish it',
      'share this to the feed',
      'post for me',
      'post on my behalf',
      'create the poll',
      'create a poll',
      'make the poll',
      'make a poll',
      'start a poll',
      'find posts about',
      'search for posts',
      'search posts',
      'look up posts about',
      'look up member',
      'look up the member',
      'find member',
      'who is @',
      'summarize the thread',
      'summarize the replies',
      'summarize this post',
    ];
    const msgLower = lastUserMsg.toLowerCase();
    const mightNeedTools = ACTION_SIGNALS.some((sig) => msgLower.includes(sig));

    if (!mightNeedTools) {
      // Conversational query — stream directly, no tools overhead
      const streamRes = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          messages: ollamaMessages,
          stream: true,
        }),
        signal: AbortSignal.timeout(120000),
      });
      if (!streamRes.ok) {
        const err = await streamRes.text();
        return res
          .status(502)
          .json({ error: `Model error: ${err.slice(0, 200)}` });
      }
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.setHeader('X-Accel-Buffering', 'no');
      const reader = streamRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const chunk = JSON.parse(line);
            if (chunk.message?.content) res.write(chunk.message.content);
            if (chunk.done) {
              res.end();
              return;
            }
          } catch {
            /* malformed line */
          }
        }
      }
      return res.end();
    }

    // Action-intent path — non-streaming call with tools
    const ollamaRes = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages: ollamaMessages,
        tools: HUB_TOOLS,
        stream: false,
      }),
      signal: AbortSignal.timeout(120000),
    });

    if (!ollamaRes.ok) {
      const err = await ollamaRes.text();
      return res
        .status(502)
        .json({ error: `Model error: ${err.slice(0, 200)}` });
    }

    const response = await ollamaRes.json();
    const message = response.message ?? {};
    let toolCalls = message.tool_calls ?? [];

    // Some models output tool calls as JSON text in content instead of structured tool_calls
    if (toolCalls.length === 0 && message.content) {
      const trimmed = message.content.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[{')) {
        try {
          const arr = trimmed.startsWith('[')
            ? JSON.parse(trimmed)
            : [JSON.parse(trimmed)];
          const call = arr[0];
          if (
            call?.name &&
            HUB_TOOLS.some((t) => t.function.name === call.name)
          ) {
            toolCalls = [
              {
                function: {
                  name: call.name,
                  arguments: call.parameters || call.arguments || {},
                },
              },
            ];
          }
        } catch {
          /* not a tool call, treat as regular text */
        }
      }
    }

    if (toolCalls.length > 0) {
      const call = toolCalls[0];
      const toolName = call.function?.name;
      const rawArgs = call.function?.arguments;
      const toolArgs =
        typeof rawArgs === 'string' ? JSON.parse(rawArgs) : (rawArgs ?? {});

      if (WRITE_TOOLS.has(toolName)) {
        // If the model called create_post with no body, generate the content server-side
        if (toolName === 'create_post' && !toolArgs.body?.trim()) {
          try {
            const genRes = await fetch(`${OLLAMA_URL}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: cfg.model,
                messages: [
                  ...ollamaMessages,
                  {
                    role: 'user',
                    content:
                      'Based on the conversation above, write the complete post text exactly as it should appear in the hub feed. Write naturally and directly — no placeholders like [Name] or [Date], no preamble, no explanation, just the post.',
                  },
                ],
                stream: false,
              }),
              signal: AbortSignal.timeout(60000),
            });
            if (genRes.ok) {
              const genData = await genRes.json();
              let body = cleanModelText(genData.message?.content?.trim() || '');
              if (
                (body.startsWith('"') && body.endsWith('"')) ||
                (body.startsWith("'") && body.endsWith("'"))
              ) {
                body = body.slice(1, -1).trim();
              }
              toolArgs.body = body;
            }
          } catch {
            /* leave body empty, user will see it */
          }
        }
        // Clean and strip wrapping quotes from body
        if (typeof toolArgs.body === 'string') {
          let b = cleanModelText(toolArgs.body).trim();
          if (
            (b.startsWith('"') && b.endsWith('"')) ||
            (b.startsWith("'") && b.endsWith("'"))
          ) {
            b = b.slice(1, -1).trim();
          }
          toolArgs.body = b;
        }
        // Ensure category is valid
        const validCats = ['DISCUSSION', 'ANNOUNCEMENT', 'PROJECT', 'REQUEST'];
        if (!validCats.includes(toolArgs.category))
          toolArgs.category = 'DISCUSSION';

        return res.json({
          type: 'action_required',
          tool: toolName,
          args: toolArgs,
          preview: generateActionPreview(toolName, toolArgs),
        });
      }

      // Read-only tool — execute silently, fold result back, return final response
      const toolResult = await executeReadTool(toolName, toolArgs, req.user.id);
      const messagesWithResult = [
        ...ollamaMessages,
        {
          role: 'assistant',
          content: message.content || '',
          tool_calls: toolCalls,
        },
        { role: 'tool', content: toolResult },
      ];
      const finalRes = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: cfg.model,
          messages: messagesWithResult,
          stream: false,
        }),
        signal: AbortSignal.timeout(120000),
      });
      const final = finalRes.ok ? await finalRes.json() : null;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.write(final?.message?.content || toolResult);
      return res.end();
    }

    // Guard: if the model leaked tool schema or metadata as text, retry without tools
    const content = message.content || '';
    const looksLikeToolLeak =
      content.includes('{function ') ||
      (content.includes('"type": "string"') &&
        content.includes('"description"')) ||
      (content.trim().startsWith('{') && content.includes('parameters'));

    if (looksLikeToolLeak) {
      try {
        const retryRes = await fetch(`${OLLAMA_URL}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: cfg.model,
            messages: ollamaMessages,
            stream: false,
          }),
          signal: AbortSignal.timeout(120000),
        });
        const retryData = retryRes.ok ? await retryRes.json() : null;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.write(
          retryData?.message?.content ||
            "I'm not sure what you'd like to do next — could you give me more details?",
        );
        return res.end();
      } catch {
        /* fall through to original content */
      }
    }

    // Regular response — send as text
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.write(content);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: 'AI request failed' });
    else res.end();
  }
});

// POST /api/ai/action — execute a user-confirmed write action
app.post('/api/ai/action', authenticate, async (req, res) => {
  const { tool, args } = req.body;
  if (!tool || !args)
    return res.status(400).json({ error: 'tool and args required' });
  try {
    switch (tool) {
      case 'create_post': {
        const body = (args.body || '').trim();
        const category = [
          'DISCUSSION',
          'ANNOUNCEMENT',
          'PROJECT',
          'REQUEST',
        ].includes(args.category)
          ? args.category
          : 'DISCUSSION';
        if (!body)
          return res.status(400).json({ error: 'Post body is required' });
        const title = body.split('\n')[0].slice(0, 100) || 'Untitled';
        const {
          rows: [post],
        } = await pool.query(
          `INSERT INTO hub_posts (category, title, body, author_id) VALUES ($1,$2,$3,$4) RETURNING id, title`,
          [category, title, body, req.user.id],
        );
        embedPost(post.id, title, body, category).catch(() => {});
        return res.json({
          ok: true,
          result: `Done — published to the feed as a ${category.charAt(0) + category.slice(1).toLowerCase()}:\n\n"${body}"`,
        });
      }
      case 'create_poll': {
        // This tool never accepts a request_id, so it can only ever create a plain,
        // non-governance poll — the same kind any member can already create through
        // the UI, so no separate mod gate is needed here.
        const { question, options, closes_in_hours = 72 } = args;
        if (!question || !Array.isArray(options) || options.length < 2) {
          return res
            .status(400)
            .json({ error: 'Question and at least 2 options required' });
        }
        const trimmedOptions = options.slice(0, 5).map((o) => String(o).trim());
        const closesAt = new Date(
          Date.now() + Number(closes_in_hours) * 3_600_000,
        );
        const {
          rows: [post],
        } = await pool.query(
          `INSERT INTO hub_posts (category, title, body, author_id, visibility) VALUES ('POLL',$1,'',$2,'hub') RETURNING id`,
          [question, req.user.id],
        );
        await pool.query(
          `INSERT INTO hub_post_polls (post_id, options, closes_at) VALUES ($1,$2::jsonb,$3)`,
          [post.id, JSON.stringify(trimmedOptions), closesAt],
        );
        return res.json({
          ok: true,
          result: `Done — poll created: "${question}" with ${trimmedOptions.length} options. Members can vote right in the feed.`,
        });
      }
      default:
        return res.status(400).json({ error: `Unknown action: ${tool}` });
    }
  } catch (err) {
    console.error('[ai-action]', err.message);
    res.status(500).json({ error: 'Action failed' });
  }
});

// GET /api/ai/models — list installed Ollama models (admin)
app.get('/api/ai/models', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const ready = await isOllamaReady();
  if (!ready) return res.json({ models: [] });
  try {
    const r = await fetch(`${OLLAMA_URL}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    });
    const data = await r.json();
    // Exclude embedding-only models from the chat model list
    const chatModels = (data.models || [])
      .map((m) => m.name)
      .filter((n) => !n.includes('embed'));
    res.json({ models: chatModels });
  } catch {
    res.json({ models: [] });
  }
});

// POST /api/ai/model/pull — pull a model from Ollama library (admin, streams progress)
app.post('/api/ai/model/pull', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const { model } = req.body;
  if (!model || typeof model !== 'string')
    return res.status(400).json({ error: 'model name required' });
  const ready = await isOllamaReady();
  if (!ready) return res.status(503).json({ error: 'Ollama not available' });

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('X-Accel-Buffering', 'no');

  try {
    const pullRes = await fetch(`${OLLAMA_URL}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model, stream: true }),
      signal: AbortSignal.timeout(600000),
    });
    const reader = pullRes.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
    res.end();
  } catch {
    if (!res.headersSent) res.status(500).json({ error: 'Pull failed' });
    else res.end();
  }
});

// A full re-index overwrites embeddings that already exist, so the raw
// hub_post_embeddings count doesn't move during the run -- it's already at
// (or near) `total` before the loop starts. Track real progress here so the
// admin UI can show something truer than "started" with no way to check back.
const reindexState = { active: false, done: 0, total: 0, error: '' };

// GET /api/ai/index/status — embedding coverage stats (admin)
app.get('/api/ai/index/status', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  try {
    const [total, indexed, embedReady] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS cnt FROM hub_posts`),
      pool.query(`SELECT COUNT(*) AS cnt FROM hub_post_embeddings`),
      isEmbedModelAvailable(),
    ]);
    res.json({
      total: parseInt(total.rows[0]?.cnt || '0', 10),
      indexed: parseInt(indexed.rows[0]?.cnt || '0', 10),
      embedModel: EMBED_MODEL,
      embedReady,
      reindexing: reindexState.active,
      reindexDone: reindexState.done,
      reindexTotal: reindexState.total,
      reindexError: reindexState.error,
    });
  } catch {
    res.status(500).json({ error: 'Failed to get index status' });
  }
});

// POST /api/ai/index — trigger background re-index of all posts (admin)
app.post('/api/ai/index', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  if (reindexState.active)
    return res.status(409).json({ error: 'A re-index is already running' });
  if (!(await isEmbedModelAvailable())) {
    return res
      .status(503)
      .json({ error: `Embedding model (${EMBED_MODEL}) not installed` });
  }
  res.json({ ok: true, message: 'Indexing started in background' });
  // Re-index everything (overwrite existing embeddings too)
  reindexState.active = true;
  reindexState.done = 0;
  reindexState.total = 0;
  reindexState.error = '';
  pool
    .query(`SELECT id, title, body, category FROM hub_posts`)
    .then(({ rows }) => {
      (async () => {
        reindexState.total = rows.length;
        for (const row of rows) {
          try {
            await embedPost(row.id, row.title, row.body, row.category);
          } catch {
            /* skip */
          } finally {
            reindexState.done++;
          }
        }
        console.log(
          `[rag] full re-index complete: ${reindexState.done}/${rows.length} posts`,
        );
      })().finally(() => {
        reindexState.active = false;
      });
    })
    .catch((err) => {
      reindexState.active = false;
      reindexState.error = err.message || 're-index failed';
    });
});

// PATCH /api/ai/config — enable/disable AI, set active model (admin)
app.patch('/api/ai/config', authenticate, async (req, res) => {
  if (!req.user.is_admin)
    return res.status(403).json({ error: 'Admin access required' });
  const { enabled, model } = req.body;
  const updates = {};
  if (typeof enabled === 'boolean') updates.ai_enabled = String(enabled);
  if (model && typeof model === 'string') updates.ai_model = model;
  if (Object.keys(updates).length === 0)
    return res.status(400).json({ error: 'enabled or model required' });
  try {
    for (const [key, value] of Object.entries(updates)) {
      await pool.query(
        `INSERT INTO hub_config (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, value],
      );
    }
    if (enabled === true) {
      // Non-blocking -- pulls the active model (and embedding model) if
      // they aren't installed yet, so enabling AI doesn't silently leave
      // the assistant broken until an admin finds the manual pull button.
      getAiConfig()
        .then((cfg) => ensureDefaultModelsPulled(cfg.model))
        .catch(() => {});
    }
    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Failed to update AI config' });
  }
});

// ── Serve portal (bundled into image at build time) ───────
// When the dist/ folder exists, the hub serves its own UI at /.
// API routes defined above always take precedence.
// The SPA fallback returns index.html for any unmatched GET so
// React Router handles client-side navigation (e.g. /feed, /atlas).
const distPath = path.join(__dirname, 'dist');
if (fs.existsSync(distPath)) {
  // Dynamic manifest — injects hub name so the installed PWA icon is distinguishable from Vercel
  app.get('/manifest.webmanifest', async (_req, res) => {
    try {
      const manifestPath = path.join(distPath, 'manifest.webmanifest');
      if (!fs.existsSync(manifestPath)) return res.status(404).end();
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

      let hubName = process.env.HUB_NAME || 'CitiNet Hub';
      try {
        const result = await pool.query(
          `SELECT value FROM hub_config WHERE key = 'hub_name' LIMIT 1`,
        );
        if (result.rows[0]?.value) hubName = result.rows[0].value;
      } catch {
        /* use env fallback */
      }

      const hubSlug =
        process.env.HUB_SLUG || hubName.toLowerCase().replace(/\s+/g, '-');

      manifest.name = `${hubName} — CitiNet`;
      manifest.short_name = hubName;
      manifest.start_url = `/?hub=${encodeURIComponent(hubSlug)}`;

      res.setHeader('Content-Type', 'application/manifest+json');
      res.json(manifest);
    } catch {
      res.status(404).end();
    }
  });

  app.use(express.static(distPath));
  app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
}

// ── Capability backfill ───────────────────────────────────
// Runs non-blocking on startup. For each distinct app URL already in
// hub_app_configs, probe /api/hub-app/info and insert any capability rows
// the app advertises that aren't yet stored. Handles hubs that connected an
// app before multi-capability storage was introduced.
async function backfillAppCapabilities() {
  try {
    await ensureAppConfigTable();
    const distinct = await pool.query(
      `SELECT DISTINCT ON (app_url) app_url, app_key, app_name FROM hub_app_configs WHERE app_url IS NOT NULL`,
    );
    for (const row of distinct.rows) {
      try {
        const infoRes = await fetch(`${row.app_url}/api/hub-app/info`, {
          headers: { 'x-hub-api-key': row.app_key },
          signal: AbortSignal.timeout(8000),
        });
        if (!infoRes.ok) continue;
        const info = await infoRes.json();
        const caps = Array.isArray(info.capabilities) ? info.capabilities : [];
        for (const cap of caps) {
          await pool.query(
            `INSERT INTO hub_app_configs (capability, app_url, app_key, app_name, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (capability) DO NOTHING`,
            [cap, row.app_url, row.app_key, row.app_name],
          );
          if (!APP_PROVIDERS[cap]?.url) {
            APP_PROVIDERS[cap] = { url: row.app_url, key: row.app_key };
          }
        }
        console.log(
          `[hub-app] capabilities for ${row.app_url}: ${caps.join(', ')}`,
        );
      } catch (err) {
        console.warn(`[hub-app] probe failed for ${row.app_url}:`, err.message);
      }
    }
  } catch (err) {
    console.warn('[hub-app] capability backfill failed:', err.message);
  }
}

// Catches multer's fileFilter rejections (and other multer errors) so
// blocked uploads return a clean 400 instead of an unhandled 500.
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || err?.message === 'File type not allowed') {
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

// ── Start ─────────────────────────────────────────────────

async function start() {
  try {
    await initDb();
    await initCommsDb(pool);
    await hubApps.init();
    await knowledgeVault.init();
    await knowledgePacks.init();
    console.log('Database tables ready');
  } catch (err) {
    console.warn('DB init failed (will retry on first request):', err.message);
  }

  await ensureBucket();

  // Public-web feed sources + shared item cache (Outside cards); self-schedules.
  externalFeeds.start();

  // Re-asserts each hosted app's <name>.citinet.io address with the broker (no-op unless opted in).
  hubApps.start();

  // Carries on a content-pack download that a restart interrupted.
  knowledgePacks.start();

  // Non-blocking — discovers missing capabilities from already-connected apps
  backfillAppCapabilities().catch(() => {});

  // Non-blocking — embed any posts that don't yet have RAG vectors
  setTimeout(() => indexUnembeddedPosts().catch(() => {}), 5000);

  // Non-blocking — if AI was already enabled from a previous run (e.g. after
  // a restart), make sure its models are still installed rather than only
  // catching a missing pull when AI is first toggled on.
  setTimeout(() => {
    getAiConfig()
      .then((cfg) => {
        if (cfg.enabled) return ensureDefaultModelsPulled(cfg.model);
      })
      .catch(() => {});
  }, 5000);

  // Email people about notifications they haven't read yet (see sendNotificationDigests)
  setInterval(() => sendNotificationDigests().catch(() => {}), 60 * 1000);

  // Purge expired sessions every 6 hours
  setInterval(
    () => {
      pool
        .query('DELETE FROM hub_sessions WHERE expires_at < NOW()')
        .catch(() => {});
    },
    6 * 60 * 60 * 1000,
  );

  // Node 18+ defaults http.Server's own requestTimeout to 300_000ms (5 min) —
  // a slow-loris mitigation that's separate from, and not overridden by, the
  // per-route `req.socket.setTimeout(0)` the upload/download routes already
  // use. It fires regardless of which route is being served, on the whole
  // request (not just headers), and responds with a bare empty-body 408 —
  // confirmed against a real 288 MB video upload over this hub's Funnel
  // connection: the client finished sending all bytes at ~338s, past the
  // 300s default, and got exactly this (status 408, no body). Raised well
  // past what even a large file needs at this connection's real throughput,
  // rather than disabled outright, to keep some bound against a connection
  // held open indefinitely on an unrelated route.
  const REQUEST_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Citinet API listening on port ${PORT}`);
    console.log(`  Hub:        ${process.env.HUB_NAME || '(unnamed)'}`);
    console.log(`  Visibility: ${process.env.HUB_VISIBILITY || 'local'}`);
    console.log(
      `  Storage:    ${minioClient ? STORAGE_BUCKET + ' (MinIO)' : 'not configured'}`,
    );
    if (process.env.TUNNEL_URL) {
      console.log(`  Tunnel:     ${process.env.TUNNEL_URL}`);
    }
    console.log(`  Comms:      ${livekitConfigured ? 'LiveKit configured' : 'not configured (calls disabled)'}`);
  });
  httpServer.requestTimeout = REQUEST_TIMEOUT_MS;
  // Same http.Server Express is already using — a second server/port would
  // need its own tunnel exposure, which nothing in this stack sets up.
  attachCommsSignaling(httpServer, pool);

  startCertAgent();
  startLanAccessWatch();
  startRegistryHeartbeat();
  startBlogSync(pool);
}

start();
