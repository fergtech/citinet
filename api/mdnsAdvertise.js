/**
 * Advertises this hub on the local network via mDNS/DNS-SD (Bonjour-style)
 * as `_citinet._tcp`, so the mobile app can find a nearby hub with zero
 * typing instead of only through the online registry + its tunnel_url
 * (which always routes over the internet, even when the phone is standing
 * next to the hub on the same LAN).
 *
 * This is a standalone entrypoint, not something server.js requires --
 * `citinet-api` itself sits on a Docker bridge network (docker-compose.yml),
 * which doesn't forward UDP multicast to the physical LAN. This file runs
 * as its own sidecar container (`citinet-mdns` in docker-compose.yml) with
 * network_mode: host instead, reusing citinet-api's image but overriding
 * the command -- kept fully separate so a host where multicast/host
 * networking isn't available (varies by Docker Desktop version on
 * Windows/Mac) only loses LAN discovery, never touches the main API.
 *
 * Prefers live hub name/slug from GET /api/info (which itself prefers the
 * DB-stored hub_config over the env-var fallback -- see server.js) so a
 * hub renamed via the admin portal doesn't need this container restarted
 * to pick it up. Falls back to the raw HUB_NAME/HUB_SLUG env vars if the
 * main API isn't reachable yet (container startup ordering) or errors,
 * since advertising with a possibly-stale name is still better than not
 * advertising at all -- the whole point here is LAN discoverability, not
 * strict identity accuracy.
 */

const { Bonjour } = require('bonjour-service');

const PORT = parseInt(process.env.PORT || '9090', 10);
const SERVICE_TYPE = 'citinet';

const STARTUP_DELAY_MS = 10 * 1000; // let citinet-api finish booting first
const REFRESH_INTERVAL_MS = 30 * 60 * 1000; // 30 min -- picks up a renamed hub without a restart

// Without an explicit interface, multicast-dns (which bonjour-service wraps
// directly) binds using the OS's default route -- on a host that's also
// running a VPN client (Tailscale, NordVPN/NordLynx, etc.) with a lower
// interface metric than the physical LAN adapter, that's the VPN, not the
// LAN. The advertisement then only reaches processes on the same host
// (loopback-visible), never an actual phone on the WiFi -- silently, no
// error anywhere. LAN_IP is the same env var already used elsewhere here
// for the hub's real address (see server.js's getLanIp), so this pins the
// multicast socket to the same interface that address lives on.
//
// A hub machine's address is not stable: an admin plugs Ethernet in for a
// faster link and unplugs it later, the router hands out a new DHCP lease,
// Wi-Fi roams. So instead of trusting one pinned address for the process's
// whole life, this keeps one advertiser per real local-network interface and
// rebuilds the set whenever the machine's addresses change. LAN_IP is only a
// fallback for when nothing can be auto-detected.
const os = require('os');

const NETWORK_WATCH_MS = 10 * 1000; // how often to look for an address change

// Interfaces that are not "the network the neighbours are on": VPNs, container
// and VM bridges. Matched on the interface NAME because that is all the OS gives us.
const VIRTUAL_IFACE_RE = /vethernet|wsl|hyper-v|docker|veth|br-|vmware|vmnet|virtualbox|vbox|tailscale|nord|wireguard|\bwg\d|zerotier|\bzt|tun\d|tap\d|utun|ppp|vpn|loopback/i;

/** RFC1918 private IPv4: the only addresses that mean "the local network". */
function isPrivateLanIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * The addresses to advertise on: every private IPv4 on a non-virtual interface.
 * `ifaces` is the shape of os.networkInterfaces(); a parameter so it can be tested.
 * Pure: same input, same output, sorted so "did it change" is a string compare.
 */
function pickLanAddresses(ifaces, fallbackIp) {
  const found = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4 && !a.internal && isPrivateLanIPv4(a.address)) found.push(a.address);
    }
  }
  if (found.length === 0 && fallbackIp && isPrivateLanIPv4(fallbackIp)) found.push(fallbackIp);
  return [...new Set(found)].sort();
}

// One definition of "this hub's local name", shared with the Caddy front door so the name
// announced here and the name Caddy answers to can never disagree.
const { hostLabel } = require('./caddyConfig');

/** One Bonjour instance per address, each pinned to its own interface. */
let advertisers = new Map(); // ip -> { bonjour, service }
let lastSlug = null;
let lastName = null;
let currentAddrKey = '';

/** Live hub identity via loopback call to this hub's own /api/info, falling back to env vars. */
async function resolveHubIdentity() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/info`);
    if (res.ok) {
      const info = await res.json();
      if (info.hub_slug && info.hub_name) {
        return { slug: info.hub_slug, name: info.hub_name };
      }
    }
  } catch {
    /* citinet-api not reachable yet -- fall back below */
  }
  const fallbackName = process.env.HUB_NAME || 'Citinet Hub';
  return {
    slug: process.env.HUB_SLUG || fallbackName.toLowerCase().replace(/\s+/g, '-'),
    name: fallbackName,
  };
}

function stopAll() {
  for (const { bonjour } of advertisers.values()) {
    try { bonjour.unpublishAll(() => bonjour.destroy()); } catch { /* already gone */ }
  }
  advertisers = new Map();
}

/**
 * Make what is advertised match reality: the current hub identity on every
 * current local address. Cheap when nothing changed, which is nearly always.
 */
async function publishOrRefresh() {
  const addrs = pickLanAddresses(os.networkInterfaces(), process.env.LAN_IP);
  const addrKey = addrs.join(',');
  const { slug, name } = await resolveHubIdentity();
  // Nothing to do when identity and addresses are unchanged AND the last attempt
  // left us in a settled state (advertising, or deliberately idle with no address).
  // A failed attempt (addresses present, nothing advertising) is retried each tick.
  const settled = advertisers.size > 0 || (addrs.length === 0 && lastSlug !== null);
  if (settled && slug === lastSlug && name === lastName && addrKey === currentAddrKey) return;

  stopAll();
  lastSlug = slug;
  lastName = name;
  currentAddrKey = addrKey;

  if (addrs.length === 0) {
    // Offline / between networks. Not an error: the next watch tick looks again.
    console.log('[mdns-advertise] no local network address right now -- will keep watching');
    return;
  }
  for (const ip of addrs) {
    try {
      const bonjour = new Bonjour({ interface: ip });
      const service = bonjour.publish({
        name: `Citinet — ${name}`,
        type: SERVICE_TYPE,
        protocol: 'tcp',
        port: PORT,
        // A name derived from the hub, not the machine: `<slug>.local` is something a
        // person can be told ("open hub1.local") and it survives the machine being
        // renamed or replaced. Any device with a normal mDNS stack (Windows 10+, macOS,
        // iOS, Android Chrome, Linux with avahi) resolves *.local with no setup and no
        // internet. Falls back to the library default (the machine name) if the slug
        // isn't a valid DNS label.
        ...(hostLabel(slug) ? { host: `${hostLabel(slug)}.local` } : {}),
        txt: { slug, name },
      });
      // bonjour-service answers with an A record for EVERY non-loopback interface on
      // the machine -- including WSL/Hyper-V/Docker bridges and VPNs -- so a client
      // resolving this hub could be handed an address it can never reach. This
      // advertiser is pinned to one interface, so it answers with that address only.
      // (Safe to patch here: the records are first read after the ~1s name probe.)
      const allRecords = service.records.bind(service);
      service.records = () => allRecords().filter((r) => r.type !== 'A' && r.type !== 'AAAA' ? true : r.type === 'A' && r.data === ip);
      advertisers.set(ip, { bonjour, service });
    } catch (err) {
      // One bad interface must not take down advertising on the others.
      console.error(`[mdns-advertise] could not advertise on ${ip}:`, err.message);
    }
  }
  console.log(`[mdns-advertise] publishing _${SERVICE_TYPE}._tcp on port ${PORT} via ${addrs.join(', ')} (slug=${slug}, name=${name})`);
}

function startMdnsAdvertise() {
  const run = (label) => publishOrRefresh().catch((err) => console.error(`[mdns-advertise] ${label} failed:`, err.message));
  setTimeout(() => run('startup publish'), STARTUP_DELAY_MS);
  // Addresses are checked often (a plug/unplug should be followed in seconds, not
  // minutes); identity changes ride the same check, so REFRESH_INTERVAL_MS is
  // kept only as a periodic forced re-announce against a silently stale socket.
  setInterval(() => run('network watch'), NETWORK_WATCH_MS);
  setInterval(() => { currentAddrKey = ''; run('periodic re-announce'); }, REFRESH_INTERVAL_MS);
}

process.on('SIGTERM', () => {
  stopAll();
  process.exit(0);
});

module.exports = { startMdnsAdvertise, pickLanAddresses, isPrivateLanIPv4, hostLabel };

// Runs as its own container command (`node mdnsAdvertise.js`), not required
// by server.js -- so it needs to actually start itself, unlike
// registryHeartbeat.js's startRegistryHeartbeat() which server.js calls.
// Skipped when loaded as a library (tests) so requiring it has no side effects.
if (require.main === module) startMdnsAdvertise();
