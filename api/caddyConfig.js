/**
 * Caddy configuration the API manages at runtime, and the opt-in "local network
 * access over plain http" setting that rides on it.
 *
 * Why this exists. A hub's normal front door is https on its own hostname, which
 * needs name resolution -- fine with internet, but a hub on a home network with the
 * internet down has nothing resolving `<slug>.hub.citinet.cloud`. The hub already
 * announces `<slug>.local` on the local network (api/mdnsAdvertise.js), which any
 * device resolves with no setup and no internet. This lets an admin turn on a plain
 * http front door for exactly that name.
 *
 * The cost is real and the admin UI says so: http is readable by anyone on the same
 * network and the browser disables encryption on it (so private notes, DMs and
 * private files are switched off there -- see utils/crypto.ts). That is why it is
 * OFF by default and only ever an explicit admin choice, and why it covers only
 * `<slug>.local`, never the hub's https hostname.
 *
 * Single source of truth for the Caddyfile: Caddy's /load REPLACES the running
 * config, so every writer (cert renewal, this toggle, the self-check) must go
 * through buildCaddyfile() or it would undo the others.
 */

const fs = require('fs');
const path = require('path');

const CADDY_DIR = process.env.CADDY_DATA_DIR || '/app/caddy-data'; // this container's view of the shared volume
const LAN_FILE = 'lan-access.caddy';                                // Caddy reads the same file at /data/certs/
const CADDY_ADMIN = process.env.CADDY_ADMIN_URL || 'http://citinet-caddy:2019';

/** A hub slug as a single DNS label (letters, digits, hyphens; max 63), or '' if it can't be one. */
function hostLabel(slug) {
  const s = String(slug || '').toLowerCase();
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(s) ? s : '';
}

/** The name this hub answers to on the local network (matches what the mDNS announcer publishes). */
function lanHostname(slug) {
  const label = hostLabel(slug);
  return label ? `${label}.local` : '';
}

function lanFilePath(dir = CADDY_DIR) {
  return path.join(dir, LAN_FILE);
}

/** The Caddy site block for the plain-http local name. An explicit http:// scheme is what stops Caddy auto-redirecting it to https. */
function lanSiteBlock(host) {
  return [
    '# Written by Citinet (Hub admin -> Local network access). Delete this file, or turn the',
    '# setting off in the admin screen, to go back to https only.',
    `http://${host} {`,
    '    reverse_proxy citinet-api:9090',
    '}',
    '',
  ].join('\n');
}

/**
 * The whole Caddyfile for this hub. `refreshCert` stamps a changing header: Caddy
 * silently no-ops a /load whose adapted config is byte-identical, and would then not
 * re-read cert files that changed on disk.
 */
function buildCaddyfile(hostname, { refreshCert = false } = {}) {
  // Calls go through Caddy only when LiveKit's public URL is this hub's own hostname.
  // A hub using a hosted LiveKit has no /rtc route to proxy.
  let livekitViaCaddy = false;
  try { livekitViaCaddy = new URL(process.env.LIVEKIT_PUBLIC_URL || '').hostname === hostname; } catch { /* unset or not a URL */ }

  return [
    '{',
    '    admin 0.0.0.0:2019 {',
    '        origins citinet-caddy:2019',
    '    }',
    '}',
    '',
    hostname + ' {',
    ...(refreshCert ? ['    header X-Cert-Refreshed "' + new Date().toISOString() + '"'] : []),
    '    tls /data/certs/cert.pem /data/certs/key.pem',
    ...(livekitViaCaddy ? ['    reverse_proxy /rtc* citinet-livekit:7880'] : []),
    '    reverse_proxy citinet-api:9090',
    '}',
    '',
    // Present only while the admin has local-network access switched on; a glob with no
    // match is just a warning to Caddy (verified), so this is safe when the setting is off.
    'import /data/certs/lan-*.caddy',
    '',
  ].join('\n');
}

/** POST the full Caddyfile to Caddy's admin API. Resolves { ok, status, error }. Never throws. */
async function reloadCaddy(hostname, opts) {
  try {
    // Caddy checks the request's Origin against its `origins` list even for server-side
    // calls; fetch() sends none by default, which gets a 403 without this.
    const res = await fetch(`${CADDY_ADMIN}/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/caddyfile', Origin: CADDY_ADMIN },
      body: buildCaddyfile(hostname, opts),
    });
    if (!res.ok) return { ok: false, status: res.status, error: `Caddy refused the new configuration (${res.status})` };
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

function httpPort() {
  const n = parseInt(process.env.HTTP_PORT || '80', 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 80;
}

/** Current state of the setting, plus what the admin UI needs to show. */
function getLanAccess() {
  const host = lanHostname(process.env.HUB_SLUG);
  if (!process.env.HUB_HTTPS_HOSTNAME) {
    return { available: false, enabled: false, host, url: null, reason: 'This hub is not using the automatic HTTPS front door, so this setting is managed by hand.' };
  }
  if (!host) {
    return { available: false, enabled: false, host: '', url: null, reason: 'This hub\'s name can\'t be used as a local network name.' };
  }
  const port = httpPort();
  return {
    available: true,
    enabled: fs.existsSync(lanFilePath()),
    host,
    url: `http://${host}${port === 80 ? '' : ':' + port}`,
  };
}

/**
 * Turn the setting on or off. All-or-nothing: if Caddy won't take the new config the
 * file change is undone and this throws, so the screen never claims something that
 * isn't true.
 */
async function setLanAccess(enabled) {
  const state = getLanAccess();
  if (!state.available) throw new Error(state.reason);
  const file = lanFilePath();
  const wasEnabled = state.enabled;
  if (!!enabled === wasEnabled) return state; // already there

  if (enabled) fs.writeFileSync(file, lanSiteBlock(state.host), { mode: 0o644 });
  else fs.rmSync(file, { force: true });

  const r = await reloadCaddy(process.env.HUB_HTTPS_HOSTNAME);
  if (!r.ok) {
    // Put the file back the way it was and make a best effort to put Caddy back too.
    if (wasEnabled) fs.writeFileSync(file, lanSiteBlock(state.host), { mode: 0o644 });
    else fs.rmSync(file, { force: true });
    await reloadCaddy(process.env.HUB_HTTPS_HOSTNAME);
    throw new Error(`Couldn't ${enabled ? 'turn on' : 'turn off'} local network access: ${r.error}`);
  }
  console.log(`[lan-access] local network access over http is now ${enabled ? 'ON' : 'OFF'} (${state.host})`);
  return getLanAccess();
}

/**
 * If the setting is on but the running Caddy doesn't have it (Caddy was restarted and
 * loaded its static file, or a cert reload from an older build replaced the config),
 * put it back. Cheap: one GET per check, a /load only when something is actually missing.
 */
async function reconcileLanAccess() {
  const state = getLanAccess();
  if (!state.available || !state.enabled) return;
  try {
    const res = await fetch(`${CADDY_ADMIN}/config/apps/http`, { headers: { Origin: CADDY_ADMIN } });
    if (!res.ok) return; // Caddy not ready yet; the next tick looks again
    const text = await res.text();
    if (text.includes(`"${state.host}"`)) return;
    const r = await reloadCaddy(process.env.HUB_HTTPS_HOSTNAME);
    console.log(r.ok ? '[lan-access] restored local network access in Caddy' : `[lan-access] could not restore: ${r.error}`);
  } catch { /* Caddy unreachable; try again next tick */ }
}

function startLanAccessWatch() {
  setTimeout(() => reconcileLanAccess(), 45 * 1000).unref?.();
  setInterval(() => reconcileLanAccess(), 5 * 60 * 1000).unref?.();
}

/** /api/admin/lan-access -- admin only. */
function createLanAccessRouter({ authenticate, express }) {
  const router = express.Router();
  const requireAdmin = (req, res, next) =>
    req.user?.is_admin ? next() : res.status(403).json({ error: 'Admin access required' });

  router.get('/', authenticate, requireAdmin, (_req, res) => res.json(getLanAccess()));

  router.put('/', authenticate, requireAdmin, express.json(), async (req, res) => {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: '`enabled` must be true or false' });
    try {
      res.json(await setLanAccess(req.body.enabled));
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  return router;
}

module.exports = {
  hostLabel, lanHostname, lanSiteBlock, buildCaddyfile, reloadCaddy,
  getLanAccess, setLanAccess, reconcileLanAccess, startLanAccessWatch, createLanAccessRouter,
};
