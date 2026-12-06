#!/usr/bin/env node
'use strict';
// Homelab Lookout: single-file server, no external dependencies. Requires Node.js >= 18.
//
//   node server.js                    start the server
//   node server.js set-admin [user]   create/replace the admin account (prompts for password)
//
// Environment:
//   HOST            address to bind (loopback or private IP only; never 0.0.0.0)   default 127.0.0.1
//   PORT            default 8080
//   DATA_DIR        state directory (0700)                                      default /var/lib/homelab-dashboard
//   KEY_FILE        AES-256 key file (0600) when not using systemd LoadCredential=secret_key
//   ALLOWED_HOSTS   extra comma-separated Host names accepted (e.g. lookout.tailnet.ts.net)
//   PORT            default HTTP port (8080); HTTPS_PORT default HTTPS port (8443). Both can be
//                   changed in Admin afterwards (Dashboard → Web server)
//   TLS_CERT_FILE / TLS_KEY_FILE / TLS_CA_FILE   certificate when not using systemd LoadCredential
//                   (tls_cert, tls_key, ca_cert), e.g. for development
//   COOKIE_SECURE   1/0 override for the Secure cookie flag (default: on for HTTPS requests)
//   LOOKOUT_CONTAINER  1 in the Docker image (set by it): advice and Admin speak of Docker
//
//   node server.js reset-network   reset HTTP/HTTPS ports to the defaults (service stopped)

const http = require('node:http');
const tls = require('node:tls');
const net = require('node:net');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');
const dns = require('node:dns');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/var/lib/homelab-dashboard');
const HOST = (process.env.HOST || '127.0.0.1').trim();
const CONTAINER = process.env.LOOKOUT_CONTAINER === '1';
const PORT = parseInt(process.env.PORT || '8080', 10);
const TZ = 'Europe/Oslo';

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ADMIN_FILE = path.join(DATA_DIR, 'admin.json');
const ENERGY_FILE = path.join(DATA_DIR, 'energy.json');
const REMEMBER_FILE = path.join(DATA_DIR, 'remembered.json');

const SESSION_IDLE_MS = 2 * 3600 * 1000;
const SESSION_MAX_MS = 12 * 3600 * 1000;
// "Keep me signed in": 30 days at most, and over after a week without use
const KEEP_IDLE_MS = 7 * 86400 * 1000;
const KEEP_MAX_MS = 30 * 86400 * 1000;
// Risky changes need the password typed within this time (step-up), however long the session is
const STEP_UP_MS = (Number(process.env.STEP_UP_S) || 15 * 60) * 1000;
const MAX_SESSIONS = 20;
const REMEMBER_MS = 30 * 86400 * 1000; // "Remember this device": view-only, fixed 30 days from login
const REMEMBER_MAX = 20;
const MAX_BODY = 64 * 1024;
const COLLECT_TIMEOUT_MS = 45000; // iDRAC8 can be slow to answer

const HOST_TYPES = {
  idrac: { label: 'Redfish (iDRAC, iLO, XClarity, Supermicro)', short: 'Redfish', port: 443 },
  proxmox: { label: 'Proxmox', port: 8006 },
  truenas: { label: 'TrueNAS', port: 443 },
  synology: { label: 'Synology', port: 161 }, // SNMPv3 over UDP
  unifi: { label: 'UniFi', port: 443 },
  snmp: { label: 'SNMPv3 (switch, router, NAS, UPS card)', short: 'SNMP', port: 161 },
  nut: { label: 'NUT (UPS over USB)', short: 'NUT', port: 3493 },
  omada: { label: 'Omada controller', short: 'Omada', port: 443 },
  ping: { label: 'Ping (reachable or not)', short: 'Ping', port: null }, // ICMP: a host without a port
  // smart plugs and power meters: what a device draws
  shelly: { label: 'Shelly smart plug', short: 'Shelly', port: 80 },
  tasmota: { label: 'Tasmota smart plug', short: 'Tasmota', port: 80 },
  hass: { label: 'Home Assistant power sensor', short: 'Home Assistant', port: null }, // a URL, an entity and a token
  // containers: a Docker host through a read-only socket proxy, or one Portainer environment
  docker: { label: 'Docker (socket proxy)', short: 'Docker', port: 2375 },
  portainer: { label: 'Portainer environment', short: 'Portainer', port: null }, // a URL, an environment ID and a token
};
const PLUG_TYPES = new Set(['shelly', 'tasmota', 'hass']);
const OPTIONAL_SECRET = new Set(['shelly', 'tasmota']); // a plug's web password, if it has one
const POWER_SOURCES = ['auto', 'idrac', 'plug', 'estimate', 'none'];
const SNMP_TYPES = new Set(['synology', 'snmp']); // engine ID instead of a certificate, two passwords
const NO_SECRET = new Set(['nut', 'ping', 'docker']); // nothing secret is sent: no password, nothing to pin
const shortLabel = (type) => HOST_TYPES[type].short || HOST_TYPES[type].label;
// What a Redfish connection is called on the device itself, from the model it reported
function controllerName(h, data) {
  if (h.type !== 'idrac') return shortLabel(h.type);
  const dev = config.devices.find((d) => d.id === h.deviceId);
  const model = String(data?.model || [dev?.model?.brand, dev?.model?.name].filter(Boolean).join(' '));
  return /ProLiant|HPE/i.test(model) ? 'iLO' : /ThinkSystem|Lenovo/i.test(model) ? 'XClarity' : /Super|SYS-|X1[0-3]/i.test(model) ? 'BMC' : /PowerEdge|Dell/i.test(model) ? 'iDRAC' : 'Redfish';
}
const AREAS = ['NO1', 'NO2', 'NO3', 'NO4', 'NO5'];
const THEMES = [
  'auto', 'light', 'dark', 'nord', 'dracula', 'catppuccin-mocha', 'catppuccin-latte',
  'solarized-dark', 'solarized-light', 'gruvbox-dark', 'tokyo-night',
  'graphite', 'oled', 'ocean', 'forest', 'ember', 'rose-pine', 'synthwave', 'arctic', 'sandstone', 'high-contrast',
];
const ACCENTS = ['theme', 'indigo', 'blue', 'teal', 'green', 'amber', 'pink', 'red', 'graphite'];
const BUILTIN_BACKGROUNDS = ['aurora', 'sunset', 'ocean', 'forest', 'nebula', 'graphite'];
const MAX_BACKGROUNDS = 20;
const MAX_BACKGROUND_BYTES = 10 << 20;
const RACK_KINDS = ['server', 'storage', 'nas', 'switch', 'gateway', 'patch-panel', 'shelf', 'pdu', 'ups', 'blank', 'ap', 'camera', 'other'];
// host:<host id> | unifi:<host id>:<device mac> | pve:<host id>:<node name>
const RACK_LINK = /^(host:[0-9a-f-]{36}|unifi:[0-9a-f-]{36}:[0-9a-f:]{17}|pve:[0-9a-f-]{36}:[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const DEFAULT_RACK = { enabled: true, units: 24, numbering: 'bottom', passive: [] };
// Passive rack items: no name, no monitoring, not in the docs
const PASSIVE_KINDS = { blank: 'Blank panel', vented: 'Vented panel', brush: 'Brush panel', cable: 'Cable management', patch: 'Patch panel', shelf: 'Shelf' };
// How a device's front is drawn in the rack ('auto' = from the model it reports)
const FRONTS = ['auto', 'dell13', 'dell14', 'hpe', 'lenovo', 'supermicro', 'udm-pro', 'usw-24-poe', 'unifi-switch', 'synology-rs', 'synology-ds', 'server', 'switch', 'plain'];
const DRIVE_LAYOUTS = ['auto', 'none', '4x3.5', '8x3.5', '12x3.5', '8x2.5', '10x2.5', '16x2.5', '24x2.5'];
const DEVICE_LOCATIONS = ['rack', 'outside', 'none']; // none = not placed
const KIND_FOR_TYPE = { idrac: 'server', proxmox: 'server', truenas: 'storage', synology: 'nas', unifi: 'gateway', snmp: 'switch', nut: 'ups', omada: 'gateway' };
const WIDGET_ID = /^(power-summary|power-chart|device:[0-9a-f-]{36})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NORGESPRIS_ORE_EX_VAT = 40; // 50 øre/kWh incl. 25 % VAT

const DEFAULT_SETTINGS = {
  dashboard: {
    title: 'Homelab Lookout',
    carrier: '', // the internet provider shown on Home; empty = what UniFi reports
    carrierLogo: { kind: 'auto' }, // auto (looked up from the provider's website) | file (uploaded or a link) | none
    refreshSeconds: 30,
    public: false,
    homeServices: 'line', // line (a count at the bottom) | tiles | compact | down (only the ones that are down) | off
    design: 2, // 2 = the 2026 Home: installs from before it get the one-line services once
    serviceAlerts: true, // a down service shows under "Needs you" and in the top pill
    // VMs and containers: where they show, and what
    vms: { home: true, services: true, host: true, rack: true, stopped: true, cpu: true, ram: true, uptime: true, homeNumbers: false },
    // a public page at /status with only up/down and uptime of the services: no addresses or hardware
    statusPage: { enabled: false, title: '' },
    linkUrl: '', // where links in alert messages point; empty = this server's own address
    lookoutUpdates: true, // ask GitHub once a day whether a newer Homelab Lookout release is out
    trustedProxies: [], // reverse proxies whose X-Forwarded-For / -Proto are believed
    timeZone: 'Europe/Oslo', // days, prices by time of day, schedules and times in messages
  },
  power: {
    plan: 'spot',
    area: 'NO1',
    vat: true,
    markupOre: 0,
    support: { enabled: true, thresholdOre: 77, percent: 90 },
    grid: {
      dayOre: 0,
      nightOre: 0,
      ratesInclVat: true, // entered day/night rates already include 25 % VAT
      ratesInclFees: true, // ...and already include elavgift + Enova fee
      elavgiftOre: 7.13, // excl. VAT (2026 standard rate)
      enovaOre: 1.0, // excl. VAT
      dayStartHour: 6,
      dayEndHour: 22,
      weekendNight: true,
      holidayNight: true,
    },
    fixed: { gridMonthlyKr: 0, supplierMonthlyKr: 0, include: false }, // in the plan's currency (kr in Norway)
    includeEstimates: false, // count estimated device power (rack equipment) in cost
    // outside Norway (plan "intl"); amounts per kWh in the currency (0.25 = 25 cents)
    intl: { currency: 'EUR', source: 'fixed', vatPct: 0, enteredInclVat: true, fixedPrice: 0, tou: { other: 0, periods: [] }, entsoeZone: 'SE3', hass: { url: '', entity: '', tlsMode: 'verify', fingerprint: '', inclVat: true, unit: 'auto' }, octopusRegion: 'C', tibberHome: '', markup: 0, grid: { mode: 'none', price: 0, tou: { other: 0, periods: [] } }, taxes: 0 },
  },
  server: {
    https: { enabled: true, port: parseInt(process.env.HTTPS_PORT || '8443', 10) },
    http: { enabled: true, port: PORT, mode: 'redirect' }, // redirect | serve
  },
  appearance: {
    theme: 'auto',
    accent: 'theme', // 'theme' keeps the theme's own accent colour
    background: { type: 'none', builtin: 'aurora', imageId: null },
    blur: 12, // px
    dim: 35, // % scrim over the background
    cardOpacity: 85, // % (below 100 gives frosted-glass cards)
    appIcons: null, // the installed app's icons drawn from the logo: ids in the icon store
    logo: { kind: 'default' }, // default | icon (a built-in icon in a colour) | file (an uploaded or library image)
  },
};

// ---------------------------------------------------------------------------
// Utilities

// bytes per second to Mbit/s (two decimals), or null
const mbps = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 8e-4) / 100 : null);

// A short text from a device's API, or null (control characters removed)
const textOrNull = (v, max) => (typeof v === 'string' && v.trim() ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : null);

class UserError extends Error {} // message is safe to show to the admin

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---------------------------------------------------------------------------
// The change log: everything that changes, with when and who. One JSON line per entry in
// events.jsonl (0600), kept for a year, shown on the Log page (admin only) and kept in backups.
// Each admin request is tied to its user here, so an entry knows who made the change; a change
// a route doesn't describe itself still gets a line ("Changed: …") after the request.
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const EVENT_DAYS = 365;
const EVENT_MAX = 200000;
const EVENT_CATS = ['settings', 'devices', 'services', 'alerts', 'network', 'docs', 'sign-in', 'system'];
const requestCtx = new AsyncLocalStorage();
let events = [];

function loadEvents() {
  events = [];
  let text = '';
  try {
    text = fs.readFileSync(EVENTS_FILE, 'utf8');
  } catch {
    return;
  }
  const cutoff = Date.now() - EVENT_DAYS * 864e5;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (Number.isFinite(e.t) && e.t >= cutoff && typeof e.text === 'string') events.push(e);
    } catch {
      /* a torn last line */
    }
  }
  if (events.length > EVENT_MAX) events = events.slice(-EVENT_MAX);
}

function rewriteEvents() {
  const tmp = `${EVENTS_FILE}.tmp`;
  fs.writeFileSync(tmp, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), { mode: 0o600 });
  fs.renameSync(tmp, EVENTS_FILE);
}

// Drops entries older than a year (once a day is plenty)
function pruneEvents() {
  const cutoff = Date.now() - EVENT_DAYS * 864e5;
  const keep = events.findIndex((e) => e.t >= cutoff);
  const drop = keep < 0 ? events.length : keep;
  if (!drop && events.length <= EVENT_MAX) return;
  events = events.slice(Math.max(drop, events.length - EVENT_MAX));
  rewriteEvents();
}

function event(cat, text, detail = null) {
  const ctx = requestCtx.getStore();
  const e = { t: Date.now(), cat: EVENT_CATS.includes(cat) ? cat : 'system', text: String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 400) };
  if (detail) e.detail = String(detail).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 2000);
  if (ctx?.user) e.by = ctx.user;
  if (ctx) ctx.logged = true;
  if (ctx && !ctx.done) (ctx.texts ||= []).push(e.text);
  else if (historyAuto) historyAuto.push(e.text);
  events.push(e);
  if (events.length > EVENT_MAX + 1000) events = events.slice(-EVENT_MAX);
  try {
    fs.appendFileSync(EVENTS_FILE, `${JSON.stringify(e)}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(new Date().toISOString(), 'Could not write the change log:', err.message);
  }
  log(e.by ? `[${e.cat}] ${e.text} (by ${e.by})` : `[${e.cat}] ${e.text}`);
}

// What changed between two versions of a settings section, device or service, as
// "Title: Homelab → My Lab; Theme: auto → dark". Secrets are only ever said to have changed.
const SECRET_KEY = /secret|password|passphrase|token|apikey|api_key|privatekey/i;
function changesText(before, after, skip = ['id', 'updatedAt', 'createdAt']) {
  const flat = (o, pre = '', out = {}) => {
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const [k, v] of Object.entries(o)) if (!skip.includes(k)) flat(v, pre ? `${pre}.${k}` : k, out);
    } else out[pre] = o;
    return out;
  };
  const a = flat(before);
  const b = flat(after);
  const show = (v) => {
    if (v === undefined || v === null || v === '') return '(none)';
    const t = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return t.length > 60 ? `${t.slice(0, 57)}…` : t;
  };
  const name = (k) => k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\./g, ' › ').toLowerCase().replace(/^./, (c) => c.toUpperCase());
  const out = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])]) {
    if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
    if (SECRET_KEY.test(k)) out.push(`${name(k)} changed`);
    else if (show(a[k]) !== show(b[k])) out.push(`${name(k)}: ${show(a[k])} → ${show(b[k])}`); // an empty field that became a group shows as its parts
  }
  return out.join('; ');
}

// For the change log: where a device is, and a device with its connections minus secrets' values
const placeText = (d) => (d.location === 'rack' ? `rack U${d.u}${d.height > 1 ? `–${d.u + d.height - 1}` : ''}` : 'outside the rack');
function deviceSnapshot(dev) {
  const { id, unifi, ...rest } = dev;
  return { ...rest, connections: Object.fromEntries(deviceHosts(dev).map((h) => [h.type, { address: h.address, username: h.username, tls: h.tlsMode, fingerprint: h.fingerprint, secret: h.secret ? crypto.createHash('sha256').update(String(h.secret)).digest('hex').slice(0, 8) : null, options: h.options }])) };
}

function fatal(msg) {
  console.error('FATAL:', msg);
  process.exit(1);
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

// Saved settings over the defaults, keeping only the fields the defaults know. A choice with a
// `kind` (the logo: default | icon | file) is taken whole, since its other fields depend on the
// kind (a file logo's id isn't in the default, and was lost on every restart).
function deepMerge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return structuredClone(base);
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    const o = over[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && 'kind' in v) out[k] = o && typeof o === 'object' && !Array.isArray(o) && typeof o.kind === 'string' ? structuredClone(o) : structuredClone(v);
    else out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(v, o) : k in over ? o : v;
  }
  return out;
}

function withTimeout(promise, ms, what = 'Request') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new UserError(`${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function hasControlChars(s) {
  return /[\u0000-\u001f\u007f]/.test(s);
}

// ---------------------------------------------------------------------------
// Data directory and encryption key

function ensureDataDir() {
  if (isInside(DATA_DIR, ROOT)) fatal(`DATA_DIR (${DATA_DIR}) must be outside the application directory`);
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const st = fs.statSync(DATA_DIR);
  if (st.uid !== process.getuid()) fatal(`DATA_DIR ${DATA_DIR} is not owned by the user running the server`);
  if ((st.mode & 0o777) !== 0o700) {
    fs.chmodSync(DATA_DIR, 0o700);
    log(`Fixed permissions on ${DATA_DIR} to 0700`);
  }
}

function loadKey() {
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  let file;
  let fromCredential = false;
  if (credDir && fs.existsSync(path.join(credDir, 'secret_key'))) {
    file = path.join(credDir, 'secret_key');
    fromCredential = true;
  } else {
    file = path.resolve(process.env.KEY_FILE || path.join(DATA_DIR, 'secret.key'));
  }
  if (isInside(file, ROOT)) fatal('The encryption key file must be outside the application directory');
  if (!fromCredential) {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
      log(`Generated new encryption key at ${file}`);
    }
    const st = fs.statSync(file);
    if (st.mode & 0o077) fatal(`Key file ${file} is accessible by other users; run: chmod 600 ${file}`);
  }
  const raw = fs.readFileSync(file);
  let key;
  if (raw.length === 32) key = raw;
  else {
    const text = raw.toString('utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(text)) key = Buffer.from(text, 'hex');
    else if (/^[A-Za-z0-9+/]{43}=$/.test(text)) key = Buffer.from(text, 'base64');
  }
  if (!key || key.length !== 32) fatal('Encryption key must be 32 bytes (raw, 64 hex chars or base64)');
  return key;
}

let KEY = null;

// The secret is bound to the host's identity: changing type/address/username/TLS pin
// makes old ciphertext undecryptable, on top of being deleted explicitly.
function secretAad(h) {
  return Buffer.from(JSON.stringify(['v1', h.id, h.type, h.address, h.username, h.tlsMode, h.fingerprint || '']));
}

function encryptSecret(h, plaintext) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  c.setAAD(secretAad(h));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return 'v1.' + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decryptSecret(h) {
  try {
    if (typeof h.secret !== 'string' || !h.secret.startsWith('v1.')) throw new Error('format');
    const buf = Buffer.from(h.secret.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, buf.subarray(0, 12));
    d.setAAD(secretAad(h));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch {
    throw new UserError('Stored credential could not be decrypted (key changed?); please re-enter it');
  }
}

// ---------------------------------------------------------------------------
// Admin account (scrypt)

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };

function scryptAsync(password, salt, p) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 128 * p.N * p.r * 2 }, (e, k) =>
      e ? reject(e) : resolve(k)
    )
  );
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const p = { N: +parts[1], r: +parts[2], p: +parts[3] };
  const expected = Buffer.from(parts[5], 'base64');
  const actual = await scryptAsync(password, Buffer.from(parts[4], 'base64'), { ...p, keylen: expected.length });
  return crypto.timingSafeEqual(actual, expected);
}

// Used so unknown usernames cost the same time as known ones.
let DUMMY_HASH = null;

function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Password must be at least 12 characters';
  if (pw.length > 1024) return 'Password is too long';
  return null;
}

function readAdmin() {
  return readJson(ADMIN_FILE, null);
}

// ---------------------------------------------------------------------------
// Config

let config = null;

// A device is a physical box (server, NAS, switch, patch panel, ...). Monitoring connections
// (`hosts`: iDRAC, Proxmox, TrueNAS, Synology, UniFi) belong to a device via `deviceId`.
// Devices found through a UniFi console are created automatically (`discovered`, `unifi`).
function newDevice(fields) {
  return { id: crypto.randomUUID(), name: 'Device', kind: 'other', location: 'none', u: null, height: 1, estimateW: null, unifi: null, discovered: false, hidden: false, ...fields };
}

function loadConfig(raw = readJson(CONFIG_FILE, {})) {
  config = {
    version: 2,
    settings: deepMerge(DEFAULT_SETTINGS, raw.settings),
    hosts: Array.isArray(raw.hosts) ? raw.hosts : [],
    backgrounds: Array.isArray(raw.backgrounds) ? raw.backgrounds : [], // [{ id, mime, bytes, name, uploadedAt }]
    layout: raw.layout && Array.isArray(raw.layout.items) ? raw.layout : null,
    wall: raw.wall && typeof raw.wall === 'object' ? raw.wall : null,
    cables: Array.isArray(raw.cables) ? raw.cables : [], // patch cables in the rack: [{ id, a: { item, port }, b, color, label }]
    rack: {
      enabled: raw.rack?.enabled !== false,
      units: Number.isInteger(raw.rack?.units) ? raw.rack.units : DEFAULT_RACK.units,
      numbering: raw.rack?.numbering === 'top' ? 'top' : 'bottom',
      passive: cleanPassive(raw.rack?.passive),
    },
    devices: Array.isArray(raw.devices) ? raw.devices : [],
    services: Array.isArray(raw.services) ? raw.services : [],
    icons: Array.isArray(raw.icons) ? raw.icons : [], // [{ id, mime, bytes, source, addedAt }]
    servicesLayout: raw.servicesLayout?.groups ? raw.servicesLayout : null,
    backup: { ...structuredClone(DEFAULT_BACKUP), ...(raw.backup || {}), schedule: { ...DEFAULT_BACKUP.schedule, ...(raw.backup?.schedule || {}) } },
    alerts: normalizeAlerts(raw.alerts),
    checkins: Array.isArray(raw.checkins) ? raw.checkins : [], // [{ id, name, token, everyMin, graceMin, deviceId, createdAt }]
    maintenance: Array.isArray(raw.maintenance) ? raw.maintenance : [], // [{ id, name, targets, schedule }]
    agents: Array.isArray(raw.agents) ? raw.agents : [], // [{ id, name, tokenHash, deviceId, guest, watch, updates, interval, createdAt }]
    metricsTokens: Array.isArray(raw.metricsTokens) ? raw.metricsTokens : [], // [{ id, name, tokenHash, allow, createdAt }]
    claude: normalizeClaude(raw.claude), // { reporters: [{ id, name, tokenHash, limits, createdAt }], adminKey, status: { enabled, alert } }
    security: normalizeSecurity(raw.security), // { syslog: { enabled, port, allow }, api: { enabled, hostId }, geo, keepEventsDays, keepCountsDays, insideAlert }
    climate: normalizeClimate(raw.climate), // { sources: [{ id, type, name, address, …, secret, pushToken }], sensors: { key: { name, room, deviceId, hidden, min, max } }, unit }
    // keys for electricity prices outside Norway, encrypted: { entsoe, tibber, hass }
    powerKeys: Object.fromEntries(['entsoe', 'tibber', 'hass'].map((k) => [k, typeof raw.powerKeys?.[k] === 'string' && raw.powerKeys[k].startsWith('v1.') ? raw.powerKeys[k] : null])),
  };
  if (!Array.isArray(raw.devices)) migrateToDevices(raw);
  if (raw.settings?.dashboard?.showStoppedGuests === false && !raw.settings.dashboard.vms) config.settings.dashboard.vms.stopped = false;
  // The 2026 Home shows services as one line; an install from before keeps any other choice it made
  if (raw.settings?.dashboard && raw.settings.dashboard.design !== 2 && config.settings.dashboard.homeServices === 'tiles') config.settings.dashboard.homeServices = 'line';
  // Blank panels, patch panels and shelves used to be devices; they are passive rack items now
  const PASSIVE_FROM = { blank: 'blank', 'patch-panel': 'patch', shelf: 'shelf' };
  config.devices = config.devices.filter((d) => {
    if (!PASSIVE_FROM[d.kind] || d.unifi || config.hosts.some((h) => h.deviceId === d.id)) return true;
    if (d.location === 'rack' && Number.isInteger(d.u)) {
      config.rack.passive.push({ id: d.id, kind: PASSIVE_FROM[d.kind], u: d.u, height: Math.min(Math.max(d.height || 1, 1), 4), ...(d.kind === 'patch-panel' ? { ports: 24 } : {}) });
      return false;
    }
    return true;
  });
  // Every connection belongs to a device
  for (const h of config.hosts) {
    if (config.devices.some((d) => d.id === h.deviceId)) continue;
    const d = newDevice({ name: h.name, kind: KIND_FOR_TYPE[h.type] || 'other' });
    config.devices.push(d);
    h.deviceId = d.id;
  }
}

// Version 1 had hosts plus rack items that linked to them; turn that into devices.
function migrateToDevices(raw) {
  const hostById = new Map(config.hosts.map((h) => [h.id, h]));
  for (const it of Array.isArray(raw.rack?.items) ? raw.rack.items : []) {
    const d = newDevice({
      id: typeof it.id === 'string' && UUID.test(it.id) ? it.id : crypto.randomUUID(),
      name: String(it.name || 'Device').slice(0, 48),
      kind: RACK_KINDS.includes(it.kind) ? it.kind : 'other',
      location: it.location || (it.u === null || it.u === undefined ? 'outside' : 'rack'),
      u: it.u ?? null,
      height: it.height || 1,
      estimateW: it.estimateW ?? null,
    });
    for (const l of it.links || []) {
      const [kind, hostId, ...rest] = String(l).split(':');
      const h = hostById.get(hostId);
      if (kind === 'host' && h && !h.deviceId) h.deviceId = d.id;
      if (kind === 'pve' && h && !h.deviceId) {
        h.deviceId = d.id;
        h.options = { ...(h.options || {}), node: rest.join(':') };
      }
      if (kind === 'unifi' && !d.unifi) d.unifi = { hostId, mac: rest.join(':') };
    }
    config.devices.push(d);
  }
  // A UniFi console's own device is the gateway it reports (e.g. the UDM Pro rack item)
  for (const h of config.hosts) {
    if (h.type !== 'unifi' || h.deviceId) continue;
    const gw = config.devices.find((d) => d.unifi?.hostId === h.id && ['gateway', 'other'].includes(d.kind));
    if (gw) h.deviceId = gw.id;
  }
  for (const h of config.hosts) {
    if (h.deviceId) continue;
    const d = newDevice({ name: h.name, kind: KIND_FOR_TYPE[h.type] || 'other' });
    config.devices.push(d);
    h.deviceId = d.id;
  }
  // Dashboard layout: one widget per device instead of per host
  if (config.layout) {
    const toDevice = (id) => {
      const m = /^(idrac|proxmox|truenas|synology|unifi):(.+)$/.exec(id);
      if (!m) return id;
      const h = hostById.get(m[2]);
      return h ? `device:${h.deviceId}` : null;
    };
    const seen = new Set();
    config.layout.items = config.layout.items
      .map((i) => ({ ...i, id: toDevice(i.id) }))
      .filter((i) => i.id && !seen.has(i.id) && seen.add(i.id));
    config.layout.hidden = [...new Set((config.layout.hidden || []).map(toDevice).filter(Boolean))];
  }
  if (raw.rack?.items) log(`Converted ${config.devices.length} devices from the old rack/host setup`);
}

function saveConfig() {
  writeJsonAtomic(CONFIG_FILE, config);
  configSaved();
}

// --- Configuration history: every change made in Admin as a version that can be undone ---
// Kept in config-history.json: `last` is the whole tracked configuration as it was last saved,
// `versions` hold only what each save changed (before and after, per device, service, settings
// section, ...). Passwords stay as they are stored (encrypted) and never leave the server; only
// the description of a change does. Left out on purpose: the admin account and passkeys (other
// files), the web server's ports and addresses, uploaded images, and the backup run log.
const CONFIG_HISTORY_FILE = path.join(DATA_DIR, 'config-history.json');
const CONFIG_HISTORY_DAYS = 90;
const CONFIG_HISTORY_MAX = 500;
const CONFIG_HISTORY_BYTES = 20e6;
const HISTORY_LISTS = ['devices', 'hosts', 'services', 'checkins', 'maintenance', 'agents', 'metricsTokens'];
const HISTORY_SECTIONS = ['rack', 'cables', 'layout', 'wall', 'servicesLayout', 'claude', 'climate', 'security'];
let configHistory = { last: null, versions: [] };
let historyAuto = null; // texts of a change made outside a request, recorded right after

// The configuration as separate parts: "devices/<id>", "settings/power", "rack", ...
function configParts(c) {
  const parts = {};
  for (const list of HISTORY_LISTS) (c[list] || []).forEach((x, i) => (parts[`${list}/${x.id}`] = { value: x, pos: i }));
  (c.alerts?.channels || []).forEach((x, i) => (parts[`channels/${x.id}`] = { value: x, pos: i }));
  if (c.alerts) parts.alerts = { value: { rules: c.alerts.rules, settings: c.alerts.settings } };
  for (const s of ['dashboard', 'power', 'appearance']) parts[`settings/${s}`] = { value: c.settings?.[s] ?? null };
  for (const s of HISTORY_SECTIONS) parts[s] = { value: c[s] ?? null };
  if (c.backup) {
    const { history, lastAutoDate, lastAutoSlot, ...rest } = c.backup;
    parts.backup = { value: rest };
  }
  return JSON.parse(JSON.stringify(parts));
}

// equal whatever order the fields are in
const canonical = (v) => JSON.stringify(v ?? null, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));
const samePart = (a, b) => canonical(a) === canonical(b);

function cleanConfigHistory(h) {
  const versions = (Array.isArray(h?.versions) ? h.versions : []).filter((x) => Number.isInteger(x?.v) && Number.isFinite(x.at) && Array.isArray(x.changes))
    .map((x) => ({
      v: x.v, at: x.at, by: typeof x.by === 'string' ? x.by.slice(0, 64) : null,
      texts: (Array.isArray(x.texts) ? x.texts : []).filter((t) => typeof t === 'string').slice(0, 20).map((t) => t.slice(0, 400)),
      ...(Number.isInteger(x.undoOf) ? { undoOf: x.undoOf } : {}), ...(Number.isInteger(x.restoreTo) ? { restoreTo: x.restoreTo } : {}),
      changes: x.changes.filter((ch) => typeof ch?.k === 'string').map((ch) => ({ k: ch.k, b: ch.b ?? null, a: ch.a ?? null, ...(Number.isInteger(ch.bp) ? { bp: ch.bp } : {}) })),
    }));
  return { last: h?.last && typeof h.last === 'object' ? h.last : null, versions };
}

function saveConfigHistory() {
  const cutoff = Date.now() - CONFIG_HISTORY_DAYS * 864e5;
  let vs = configHistory.versions.filter((x) => x.at >= cutoff).slice(-CONFIG_HISTORY_MAX);
  let text = JSON.stringify({ last: configHistory.last, versions: vs });
  while (text.length > CONFIG_HISTORY_BYTES && vs.length > 1) {
    vs = vs.slice(Math.ceil(vs.length / 10));
    text = JSON.stringify({ last: configHistory.last, versions: vs });
  }
  configHistory.versions = vs;
  writeJsonAtomic(CONFIG_HISTORY_FILE, configHistory);
}

// What changed since the last version; adds a version when anything did
function recordConfigVersion({ by = null, texts = [], undoOf, restoreTo } = {}) {
  const now = configParts(config);
  const last = configHistory.last || now;
  const changes = [];
  for (const k of new Set([...Object.keys(last), ...Object.keys(now)])) {
    if (samePart(last[k]?.value, now[k]?.value)) continue;
    changes.push({ k, b: last[k]?.value ?? null, a: now[k]?.value ?? null, ...(Number.isInteger(last[k]?.pos) ? { bp: last[k].pos } : {}) });
  }
  configHistory.last = now;
  if (changes.length) {
    const v = (configHistory.versions.at(-1)?.v || 0) + 1;
    configHistory.versions.push({ v, at: Date.now(), by, texts: [...new Set(texts)].slice(0, 20), ...(undoOf ? { undoOf } : {}), ...(restoreTo ? { restoreTo } : {}), changes });
  }
  saveConfigHistory();
}

// Called on every save: in a request, the version is made when it ends (with what it logged);
// otherwise (UniFi found a device, a browser turned push off) right after
function configSaved() {
  const ctx = requestCtx.getStore();
  if (ctx && !ctx.done) {
    ctx.configSaved = true;
    return;
  }
  if (historyAuto) return;
  historyAuto = [];
  setImmediate(() => {
    const texts = historyAuto;
    historyAuto = null;
    recordConfigVersion({ texts });
  });
}

function loadConfigHistory() {
  configHistory = cleanConfigHistory(readJson(CONFIG_HISTORY_FILE, null));
  if (!configHistory.last) {
    configHistory.last = configParts(config);
    saveConfigHistory();
  } else recordConfigVersion({ texts: ['Changed outside the dashboard (config.json edited, or an update added settings)'] });
}

// What a part is, for people: "Device atlas", "Power settings"
const PART_NAMES = { devices: 'Device', hosts: 'Connection', services: 'Service', checkins: 'Check-in', maintenance: 'Maintenance window', agents: 'Agent', channels: 'Alert channel', metricsTokens: 'Metrics token' };
const SECTION_NAMES = { alerts: 'Alert rules', 'settings/dashboard': 'Dashboard settings', 'settings/power': 'Power settings', 'settings/appearance': 'Look', rack: 'Rack', cables: 'Patch cables', layout: 'Home layout', wall: 'Wall display', servicesLayout: 'Services layout', backup: 'Backup settings', claude: 'Claude settings', climate: 'Climate sensors', security: 'Network security' };
function partLabel(k, value) {
  const [list] = k.split('/');
  if (!PART_NAMES[list]) return SECTION_NAMES[k] || k;
  const name = value?.name || value?.label || '';
  return `${PART_NAMES[list]} ${name}${list === 'hosts' && value?.type ? ` (${value.type})` : ''}`.trim();
}
// For people: ids become the names of what they point to (a rule's channels, a check-in's device),
// and push subscriptions the browsers' names, never their keys
function historyShown(v, names) {
  const walk = (x) => {
    if (typeof x === 'string') return UUID.test(x) ? names.get(x) || '(removed)' : x;
    if (Array.isArray(x)) return x.every((y) => typeof y === 'string' && UUID.test(y)) ? x.map(walk).join(', ') : x.map(walk);
    if (!x || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'subs' && Array.isArray(y) ? y.map((z) => z?.label || 'browser').join(', ') : walk(y)]));
  };
  return walk(v);
}
function historyNames() {
  const names = new Map();
  for (const list of [config.devices, config.hosts, config.services, config.checkins, config.maintenance, config.agents, config.alerts.channels]) for (const x of list) if (x?.id && x.name) names.set(x.id, x.name);
  // and what has been removed since, by the name it last had
  for (let i = configHistory.versions.length - 1; i >= 0; i--) {
    for (const ch of configHistory.versions[i].changes) for (const x of [ch.a, ch.b]) if (x?.id && typeof x.name === 'string' && !names.has(x.id)) names.set(x.id, x.name);
  }
  return names;
}
function partChange(ch, names = historyNames()) {
  const label = partLabel(ch.k, ch.a || ch.b);
  if (ch.b === null) return { label, kind: 'added' };
  if (ch.a === null) return { label, kind: 'removed' };
  if (Array.isArray(ch.a) || Array.isArray(ch.b)) return { label, kind: 'changed', detail: `${(ch.b || []).length} → ${(ch.a || []).length} items` };
  const skip = ['id', 'updatedAt', 'createdAt', 'secretHost', 'design'];
  const detail = changesText(historyShown(ch.b, names), historyShown(ch.a, names), skip);
  return { label, kind: 'changed', detail: detail.length > 1500 ? `${detail.slice(0, 1497)}…` : detail };
}

function publicVersion(x, names = historyNames()) {
  return {
    v: x.v, at: x.at, by: x.by, texts: x.texts, undoOf: x.undoOf ?? null, restoreTo: x.restoreTo ?? null,
    changes: x.changes.slice(0, 50).map((ch) => partChange(ch, names)), more: Math.max(0, x.changes.length - 50),
  };
}

// Puts parts back into a copy of the configuration and loads it like at start; nothing is changed
// when it doesn't check out. `parts`: key -> { value (null = gone), pos }
function applyConfigParts(parts) {
  const raw = structuredClone(config);
  for (const [k, { value, pos }] of Object.entries(parts)) {
    const [list, id] = k.split('/');
    const arr = HISTORY_LISTS.includes(list) ? raw[list] : list === 'channels' ? raw.alerts.channels : null;
    if (arr && id) {
      const i = arr.findIndex((x) => x.id === id);
      if (value === null) {
        if (i >= 0) arr.splice(i, 1);
      } else if (i >= 0) arr[i] = value;
      else arr.splice(Math.min(Number.isInteger(pos) ? pos : arr.length, arr.length), 0, value);
    } else if (k === 'alerts') Object.assign(raw.alerts, value || {});
    else if (list === 'settings') raw.settings[id] = value;
    else if (k === 'backup') raw.backup = { ...(value || {}), history: raw.backup.history, lastAutoDate: raw.backup.lastAutoDate, lastAutoSlot: raw.backup.lastAutoSlot };
    else if (HISTORY_SECTIONS.includes(k)) raw[k] = value;
  }
  const keep = config;
  try {
    loadConfig(JSON.parse(JSON.stringify(raw)));
    // settings put back are checked like in Admin (an image that was deleted since, ...)
    const st = config.settings;
    const check = { dashboard: validateDashboard, power: validatePower, appearance: validateAppearance };
    for (const sec of Object.keys(check)) if (parts[`settings/${sec}`]) st[sec] = check[sec](st[sec]);
  } catch (e) {
    config = keep;
    throw new UserError(`It can't be put back as it was: ${e instanceof UserError ? e.message : 'the configuration did not check out'}`);
  }
  if (samePart(configParts(config), configParts(keep))) {
    config = keep;
    throw new UserError('Nothing to change: it is already like that');
  }
  saveConfig();
  configReplaced();
}

// After the configuration was replaced (a restore, an undo): connections start over
function configReplaced() {
  results.clear();
  serviceResults.clear();
  lastSample.clear();
  unifiSessions.clear();
  svcSessions.clear();
  schedulePolling();
  scheduleClaude();
  scheduleClimate();
  scheduleSecurity();
}

// Undo one version: its parts as they were before it. A part changed again since is a conflict,
// which is only overwritten when asked to (`force`).
function undoConfigVersion(v, force) {
  const x = configHistory.versions.find((y) => y.v === v);
  if (!x) throw new UserError('That version is no longer kept');
  const now = configParts(config);
  const touched = x.changes.filter((ch) => !samePart(now[ch.k]?.value, ch.a));
  if (touched.length && !force) {
    const later = configHistory.versions.filter((y) => y.v > v && y.changes.some((ch) => touched.some((t) => t.k === ch.k)));
    return { conflict: true, parts: touched.map((ch) => partLabel(ch.k, now[ch.k]?.value || ch.a || ch.b)), later: later.map((y) => ({ v: y.v, at: y.at, text: y.texts[0] || '' })) };
  }
  applyConfigParts(Object.fromEntries(x.changes.map((ch) => [ch.k, { value: ch.b, pos: ch.bp }])));
  const text = (x.texts[0] || x.changes.map((ch) => partLabel(ch.k, ch.a || ch.b)).join(', ')).replace(/^(Undid|Redid) a change: /, '');
  return { conflict: false, text, redo: Boolean(x.undoOf) };
}

// Everything as it was right after version v: the versions since are undone, newest first
function restoreConfigTo(v) {
  const x = configHistory.versions.find((y) => y.v === v);
  if (!x) throw new UserError('That version is no longer kept');
  const parts = {};
  for (const y of configHistory.versions.filter((z) => z.v > v).reverse()) for (const ch of y.changes) parts[ch.k] = { value: ch.b, pos: ch.bp };
  const now = configParts(config);
  for (const k of Object.keys(parts)) if (samePart(now[k]?.value, parts[k].value)) delete parts[k];
  if (!Object.keys(parts).length) throw new UserError('Nothing has changed since then');
  applyConfigParts(parts);
  return x;
}

// Only these fields ever leave the server for a host. `secret` never does.
function publicHost(h) {
  return {
    id: h.id,
    type: h.type,
    name: h.name,
    address: h.address,
    username: h.username,
    tlsMode: h.tlsMode,
    fingerprint: h.fingerprint ? formatFingerprint(h.fingerprint) : '',
    options: h.options || {},
    hasSecret: Boolean(h.secret),
  };
}

function normalizeAddress(input, type) {
  let s = String(input || '').trim();
  s = s.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  let host;
  let port;
  const v6 = s.match(/^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/);
  if (v6) [, host, port] = v6;
  else if (net.isIPv6(s)) host = s;
  else {
    const m = s.match(/^([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?$/);
    if (!m) throw new UserError('Address must be a hostname or IP, optionally with :port (no path)');
    [, host, port] = m;
    if (!net.isIPv4(host) && !host.split('.').every((l) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l)))
      throw new UserError('Invalid hostname');
  }
  if (net.isIPv6(host) === false && v6) throw new UserError('Invalid IPv6 address');
  if (type === 'ping') {
    if (port) throw new UserError('Enter only the host or IP here, without a port');
    return net.isIPv6(host) ? `[${host}]` : host.toLowerCase();
  }
  const portNum = port ? parseInt(port, 10) : HOST_TYPES[type].port;
  if (!(portNum >= 1 && portNum <= 65535)) throw new UserError('Invalid port');
  return net.isIPv6(host) ? `[${host}]:${portNum}` : `${host.toLowerCase()}:${portNum}`;
}

function splitAddress(address) {
  const bare = /^\[(.+)\]$/.exec(address); // a ping address: no port
  if (bare || !/:\d+$/.test(address)) return { host: bare ? bare[1] : address, port: null };
  const m = address.match(/^\[(.+)\]:(\d+)$/) || address.match(/^(.+):(\d+)$/);
  return { host: m[1], port: parseInt(m[2], 10) };
}

function normalizeFingerprint(fp) {
  const hex = String(fp || '')
    .replace(/^sha256[:/ ]*/i, '')
    .replace(/[\s:]/g, '')
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new UserError('Fingerprint must be a SHA-256 hash (64 hex characters)');
  return hex;
}

function formatFingerprint(hex) {
  return hex.toUpperCase().match(/../g).join(':');
}

function validateHostInput(body, type) {
  const name = String(body.name ?? '').trim();
  if (!name || name.length > 64 || hasControlChars(name)) throw new UserError('Name is required (max 64 characters)');
  if (type === 'hass') {
    // Home Assistant: its URL, the sensor's entity ID (in the user name field) and a long-lived token
    const u = parseServiceUrl(String(body.address || '').trim());
    const entity = String(body.username ?? '').trim();
    if (!/^[a-z_]+\.[a-z0-9_]{1,120}$/.test(entity)) throw new UserError('Entity ID: like sensor.server_plug_power');
    const tlsMode = u.https && body.tlsMode === 'pin' ? 'pin' : u.https ? 'verify' : 'none';
    return { name, address: u.href, username: entity, tlsMode, fingerprint: tlsMode === 'pin' ? normalizeFingerprint(body.fingerprint) : '', options: {} };
  }
  if (type === 'portainer') {
    // Portainer: its URL, the environment ID (in the user name field; empty = the first) and an access token
    const u = parseServiceUrl(String(body.address || '').trim());
    const env = String(body.username ?? '').trim();
    if (env && !/^\d{1,6}$/.test(env)) throw new UserError('Environment ID: a number (empty = the first environment)');
    const tlsMode = u.https && body.tlsMode === 'pin' ? 'pin' : u.https ? 'verify' : 'none';
    return { name, address: u.href, username: env, tlsMode, fingerprint: tlsMode === 'pin' ? normalizeFingerprint(body.fingerprint) : '', options: {} };
  }
  const address = normalizeAddress(body.address, type);
  if (type === 'docker') return { name, address, username: '', tlsMode: 'none', fingerprint: '', options: {} };
  if (type === 'shelly' || type === 'tasmota') {
    // plain HTTP on the local network; a password only if the plug has one
    const username = String(body.username ?? '').trim();
    if (username.length > 64 || hasControlChars(username) || /[\s:]/.test(username)) throw new UserError('Invalid user name');
    return { name, address, username, tlsMode: 'none', fingerprint: '', options: {} };
  }
  const username = String(body.username ?? '').trim();
  if (username.length > 128 || hasControlChars(username) || /\s/.test(username)) throw new UserError('Invalid username');
  if (type === 'idrac' && username.includes(':')) throw new UserError('Redfish username cannot contain ":"');
  if (type === 'idrac' && !username) throw new UserError('Username is required for Redfish');
  if (type === 'proxmox' && !/^[^\s@!=]+@[^\s@!=]+![A-Za-z][A-Za-z0-9._-]*$/.test(username))
    throw new UserError('Proxmox username must be the full token ID, e.g. root@pam!dashboard');
  if (['unifi', 'synology', 'snmp', 'omada'].includes(type) && !username) throw new UserError('Username is required');
  if (type === 'ping') return { name, address, username: '', tlsMode: 'none', fingerprint: '', options: {} };
  if (type === 'nut') {
    // plain TCP, read-only commands without a login: nothing secret is sent, so nothing to pin
    if (!NUT_NAME.test(username)) throw new UserError('Enter the UPS name from ups.conf (letters, digits, . _ -)');
    return { name, address, username, tlsMode: 'none', fingerprint: '', options: {} };
  }
  if (SNMP_TYPES.has(type)) {
    // SNMP has no TLS; the agent's engine ID is pinned instead
    const engineId = String(body.fingerprint || '').replace(/[\s:]/g, '').toLowerCase();
    if (!/^([0-9a-f]{2}){5,32}$/.test(engineId)) throw new UserError('SNMP engine ID is required (fetch it from the device)');
    const snmpAuth = body.options?.snmpAuth === 'sha256' ? 'sha256' : 'sha';
    return { name, address, username, tlsMode: 'pin', fingerprint: engineId, options: { snmpAuth } };
  }
  const tlsMode = body.tlsMode === 'pin' ? 'pin' : 'verify';
  const fingerprint = tlsMode === 'pin' ? normalizeFingerprint(body.fingerprint) : '';
  return { name, address, username, tlsMode, fingerprint, options: {} };
}

// Synology stores two SNMPv3 passwords; they are set together as one encrypted secret.
function secretFromBody(type, body) {
  if (NO_SECRET.has(type)) return null;
  if (!SNMP_TYPES.has(type)) return validateSecret(body.secret);
  const auth = validateSecret(body.secret);
  const priv = validateSecret(body.secret2);
  if (!auth && !priv) return null;
  if (!auth || !priv) throw new UserError('Enter both the authentication and the privacy password');
  if (auth.length < 8 || priv.length < 8) throw new UserError('SNMPv3 passwords must be at least 8 characters');
  return JSON.stringify({ auth, priv });
}

function validateSecret(s) {
  if (typeof s !== 'string') return null;
  if (s.length === 0) return null;
  if (s.length > 4096 || hasControlChars(s)) throw new UserError('Invalid password/token/key');
  return s;
}

function num(v, min, max, name, { int = false } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n)))
    throw new UserError(`${name} must be ${int ? 'a whole number' : 'a number'} between ${min} and ${max}`);
  return n;
}

const HOME_SERVICES = ['line', 'tiles', 'compact', 'down', 'off'];

function validateDashboard(d) {
  const title = String(d.title ?? '').trim() || 'Homelab Lookout';
  if (title.length > 60 || hasControlChars(title)) throw new UserError('Title is too long');
  const carrier = String(d.carrier ?? '').trim();
  if (carrier.length > 60 || hasControlChars(carrier)) throw new UserError('Internet provider name is too long');
  const homeServices = d.homeServices ?? 'line';
  if (!HOME_SERVICES.includes(homeServices)) throw new UserError('Invalid choice for services on Home');
  const v = d.vms && typeof d.vms === 'object' ? d.vms : {};
  const vms = {};
  for (const [k, def] of Object.entries(DEFAULT_SETTINGS.dashboard.vms)) vms[k] = typeof v[k] === 'boolean' ? v[k] : def;
  if (typeof v.stopped !== 'boolean' && d.showStoppedGuests === false) vms.stopped = false; // the older setting
  const cl = d.carrierLogo;
  let carrierLogo = structuredClone(config.settings.dashboard.carrierLogo || { kind: 'auto' }); // left out: kept
  if (cl !== undefined) {
    if (cl?.kind === 'auto' || cl?.kind === 'none') carrierLogo = { kind: cl.kind };
    else if (cl?.kind === 'file' && config.icons.some((i) => i.id === cl.id)) carrierLogo = { kind: 'file', id: cl.id };
    else throw new UserError('Upload or link the provider logo again');
  }
  // reverse proxies allowed to report the visitor's address: IPs or CIDR ranges
  let trustedProxies = config.settings.dashboard.trustedProxies || [];
  if (d.trustedProxies !== undefined) {
    const list = (Array.isArray(d.trustedProxies) ? d.trustedProxies : String(d.trustedProxies).split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
    if (list.length > 10) throw new UserError('At most 10 reverse proxies');
    for (const x of list) {
      const [base, bits] = x.split('/');
      const okBits = bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (net.isIPv6(base) ? 128 : 32) && Number(bits) >= (net.isIPv6(base) ? 64 : 16));
      if (!net.isIP(base) || !okBits) throw new UserError(`Reverse proxy: ${x.slice(0, 60)} is not an IP address or a range like 10.0.0.0/24 (at most /16)`);
    }
    trustedProxies = [...new Set(list)];
  }
  // the address links in alert messages point to (empty: this server's own)
  const linkUrl = d.linkUrl === undefined ? config.settings.dashboard.linkUrl || '' : str(d.linkUrl, 200, 'Address for links');
  if (linkUrl && !/^https?:\/\/[a-z0-9.\-]+(:\d{1,5})?$|^https?:\/\/\[[0-9a-f:.]+\](:\d{1,5})?$/i.test(linkUrl.replace(/\/$/, ''))) throw new UserError('Address for links: like https://lookout.home.arpa:8443, without a path');
  const sp = d.statusPage;
  const statusPage = sp === undefined ? structuredClone(config.settings.dashboard.statusPage || { enabled: false, title: '' }) : { enabled: sp?.enabled === true, title: str(sp?.title, 60, 'Status page title') };
  return {
    title,
    carrier, // '' = what UniFi reports
    carrierLogo,
    refreshSeconds: num(d.refreshSeconds, 10, 3600, 'Refresh interval', { int: true }),
    public: d.public === true,
    homeServices,
    design: 2,
    serviceAlerts: d.serviceAlerts !== false,
    vms,
    statusPage,
    linkUrl: linkUrl.replace(/\/$/, ''),
    trustedProxies,
    lookoutUpdates: d.lookoutUpdates !== false,
    // left out: kept; an unknown zone is refused
    timeZone: d.timeZone === undefined ? config.settings.dashboard.timeZone || 'Europe/Oslo' : TIME_ZONES.has(d.timeZone) ? d.timeZone : (() => { throw new UserError('Choose a time zone from the list'); })(),
  };
}

function validatePower(p) {
  const g = p.grid || {};
  const s = p.support || {};
  const fx = p.fixed || {};
  if (!['spot', 'norgespris', 'intl'].includes(p.plan)) throw new UserError('Invalid plan');
  if (!AREAS.includes(p.area)) throw new UserError('Invalid price area');
  // outside Norway: only checked closely when chosen, kept as it was otherwise
  let intl;
  try {
    intl = validateIntl(p.intl || {});
  } catch (e) {
    if (p.plan === 'intl') throw e;
    intl = structuredClone(DEFAULT_SETTINGS.power.intl);
  }
  const dayStartHour = num(g.dayStartHour, 0, 23, 'Day start hour', { int: true });
  const dayEndHour = num(g.dayEndHour, 1, 24, 'Day end hour', { int: true });
  if (dayEndHour <= dayStartHour) throw new UserError('Day end hour must be after day start hour');
  return {
    plan: p.plan,
    area: p.area,
    vat: p.vat !== false,
    markupOre: num(p.markupOre ?? 0, -100, 1000, 'Supplier markup'),
    support: {
      enabled: s.enabled === true,
      thresholdOre: num(s.thresholdOre, 0, 1000, 'Subsidy threshold'),
      percent: num(s.percent, 0, 100, 'Subsidy percentage'),
    },
    grid: {
      dayOre: num(g.dayOre, 0, 1000, 'Day rate'),
      nightOre: num(g.nightOre, 0, 1000, 'Night rate'),
      ratesInclVat: g.ratesInclVat === true,
      ratesInclFees: g.ratesInclFees === true,
      elavgiftOre: num(g.elavgiftOre, 0, 100, 'Elavgift'),
      enovaOre: num(g.enovaOre, 0, 100, 'Enova fee'),
      dayStartHour,
      dayEndHour,
      weekendNight: g.weekendNight === true,
      holidayNight: g.holidayNight === true,
    },
    fixed: {
      gridMonthlyKr: num(fx.gridMonthlyKr ?? 0, 0, 100000, 'Fixed grid fee'),
      supplierMonthlyKr: num(fx.supplierMonthlyKr ?? 0, 0, 100000, 'Supplier monthly fee'),
      include: fx.include === true,
    },
    includeEstimates: p.includeEstimates === true,
    intl,
  };
}

// The logo: the shipped one, a built-in icon drawn in one of these colours, or an image
const LOGO_ICONS = ['server', 'house', 'cpu', 'hard-drive', 'database', 'router', 'network', 'wifi', 'globe', 'shield-check', 'zap', 'layers', 'box', 'container', 'monitor', 'tv', 'activity', 'gauge', 'cable', 'plug', 'memory-stick', 'fan', 'cctv', 'layout-dashboard'];
const LOGO_COLORS = { blue: '#4f8dff', indigo: '#7b7bff', teal: '#2ec4b6', green: '#34c46a', amber: '#f5a524', pink: '#f05aa6', red: '#f06065', white: '#eef0f3' };

function validateLogo(l) {
  if (l === undefined) return structuredClone(config.settings.appearance.logo || DEFAULT_SETTINGS.appearance.logo);
  if (l?.kind === 'default') return { kind: 'default' };
  if (l?.kind === 'icon') {
    if (!LOGO_ICONS.includes(l.name)) throw new UserError('Unknown logo icon');
    return { kind: 'icon', name: l.name, color: LOGO_COLORS[l.color] ? l.color : 'blue' };
  }
  if (l?.kind === 'file') {
    if (!config.icons.some((i) => i.id === l.id)) throw new UserError('Upload or pick the logo image again');
    return { kind: 'file', id: l.id };
  }
  throw new UserError('Invalid logo');
}

function validateAppearance(a) {
  const bg = a.background || {};
  if (!THEMES.includes(a.theme)) throw new UserError('Unknown theme');
  if (a.accent !== undefined && !ACCENTS.includes(a.accent)) throw new UserError('Unknown accent colour');
  if (!['none', 'builtin', 'image'].includes(bg.type)) throw new UserError('Invalid background type');
  const builtin = BUILTIN_BACKGROUNDS.includes(bg.builtin) ? bg.builtin : 'aurora';
  const imageId = typeof bg.imageId === 'string' && config.backgrounds.some((b) => b.id === bg.imageId) ? bg.imageId : null;
  if (bg.type === 'image' && !imageId) throw new UserError('Choose an uploaded image');
  return {
    theme: a.theme,
    accent: a.accent ?? config.settings.appearance.accent ?? 'theme',
    background: { type: bg.type, builtin, imageId },
    blur: num(a.blur, 0, 40, 'Blur', { int: true }),
    dim: num(a.dim, 0, 90, 'Background dimming', { int: true }),
    cardOpacity: num(a.cardOpacity, 30, 100, 'Card opacity', { int: true }),
    logo: validateLogo(a.logo), // left out (an older client): kept as it is
    appIcons: validAppIcons(a.appIcons === undefined ? config.settings.appearance?.appIcons : a.appIcons),
  };
}

// The installed app's icons, drawn from the logo by the browser (Admin → Look): ids in the icon store
const APP_ICON_SIZES = { 180: 180, 192: 192, 512: 512, maskable: 512 };
function validAppIcons(v) {
  if (!v || typeof v !== 'object') return null;
  const out = {};
  for (const k of Object.keys(APP_ICON_SIZES)) {
    if (!config.icons.some((i) => i.id === v[k] && i.source === `app-icon:${k}`)) return null;
    out[k] = v[k];
  }
  return out;
}

// A PNG of exactly this size (from its IHDR chunk)
function appIconPng(b64, size) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length > 600 * 1024) throw new UserError('App icon too large');
  if (buf.length < 33 || !buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || buf.toString('latin1', 12, 16) !== 'IHDR') throw new UserError('App icons must be PNG');
  if (buf.readUInt32BE(16) !== size || buf.readUInt32BE(20) !== size) throw new UserError(`App icon must be ${size}×${size}`);
  return buf;
}

// Sections not present in the request keep their current values.
function validateSettings(b, current) {
  return {
    dashboard: b.dashboard ? validateDashboard(b.dashboard) : current.dashboard,
    power: b.power ? validatePower(b.power) : current.power,
    appearance: b.appearance ? validateAppearance(b.appearance) : current.appearance,
    server: current.server, // changed only through /api/admin/server
  };
}

function validateServerSettings(b) {
  const port = (v, name) => num(v, 1, 65535, `${name} port`, { int: true });
  const https = { enabled: b.https?.enabled === true, port: port(b.https?.port, 'HTTPS') };
  const http = { enabled: b.http?.enabled === true, port: port(b.http?.port, 'HTTP'), mode: b.http?.mode === 'serve' ? 'serve' : 'redirect' };
  if (!https.enabled && !http.enabled) throw new UserError('At least one of HTTP and HTTPS must be on');
  if (https.enabled && http.enabled && https.port === http.port) throw new UserError('HTTP and HTTPS need different ports');
  if (https.enabled && !tlsInfo) throw new UserError('No certificate is installed; re-run the installer to create one');
  if (http.enabled && http.mode === 'redirect' && !https.enabled) throw new UserError('Redirecting to HTTPS needs HTTPS to be on');
  return { https, http };
}

// Typical draw from spec sheets, used to pre-fill estimates (W, without PoE output).
const POWER_HINTS = { DS418: 26, DS418play: 26, DS420: 24, DS918: 28, DS920: 32, DS923: 35, DS220: 17, DS224: 15, UDMPRO: 25, UDMPROSE: 30, UDM: 15, UCGMAX: 12 };
const TYPE_HINTS = { usw: 20, udm: 25, ugw: 15, uxg: 15 };

// Normalized names, used to pick the Proxmox node matching a device ("Orion" = node "orion").
const matchName = (n) => String(n || '').toLowerCase().split('.')[0].replace(/[^a-z0-9]/g, '');
const PVE_NODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validateRackSettings(b) {
  const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  if (!int(b.units, 1, 60)) throw new UserError('Rack size must be 1–60 U');
  const tooHigh = config.devices.find((d) => !d.hidden && d.location === 'rack' && d.u + d.height - 1 > b.units)
    || config.rack.passive.map((x) => ({ ...x, name: `The ${PASSIVE_KINDS[x.kind].toLowerCase()}` })).find((x) => x.u + x.height - 1 > b.units);
  if (tooHigh) throw new UserError(`${tooHigh.name} sits at U${tooHigh.u + tooHigh.height - 1}; move it before shrinking the rack`);
  return { enabled: b.enabled !== false, units: b.units, numbering: b.numbering === 'top' ? 'top' : 'bottom', passive: config.rack.passive };
}

function rackClash(dev, selfId) {
  const overlaps = (o) => o.id !== selfId && o.u <= dev.u + dev.height - 1 && dev.u <= o.u + o.height - 1;
  const d = config.devices.find((o) => !o.hidden && o.location === 'rack' && overlaps(o));
  if (d) return d;
  const p = config.rack.passive.find(overlaps);
  return p ? { name: `the ${PASSIVE_KINDS[p.kind].toLowerCase()} at U${p.u}` } : null;
}

function validatePassive(b, selfId) {
  const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  if (!PASSIVE_KINDS[b.kind]) throw new UserError('Invalid panel type');
  const label = PASSIVE_KINDS[b.kind];
  const height = b.height ?? 1;
  if (!int(height, 1, 4)) throw new UserError('Height must be 1–4 U');
  if (!int(b.u, 1, config.rack.units) || b.u + height - 1 > config.rack.units) throw new UserError(`The ${label.toLowerCase()} does not fit at U${b.u ?? '?'} (the rack has ${config.rack.units} U)`);
  const clash = rackClash({ u: b.u, height }, selfId);
  if (clash) throw new UserError(`The ${label.toLowerCase()} overlaps ${clash.name}`);
  return { kind: b.kind, u: b.u, height, ...(b.kind === 'patch' ? { ports: [12, 24, 48].includes(b.ports) ? b.ports : 24 } : {}) };
}

// From the config file or a backup: keep well-formed items only
const cleanPassive = (list) => (Array.isArray(list) ? list : []).filter((x) => UUID.test(x?.id) && PASSIVE_KINDS[x.kind] && Number.isInteger(x.u) && Number.isInteger(x.height) && x.height >= 1 && x.height <= 4)
  .slice(0, 120).map((x) => ({ id: x.id, kind: x.kind, u: x.u, height: x.height, ...(x.kind === 'patch' ? { ports: [12, 24, 48].includes(x.ports) ? x.ports : 24 } : {}) }));

// Drawn models (public/js/models.js) are "u-<id>" or "m-<id>"; anything unknown is drawn plainly by the browser
const UNIFI_FRONT = /^[um]-[a-z0-9+-]{2,40}$/; // u- UniFi, m- other brands
function validateFront(f) {
  return { model: FRONTS.includes(f?.model) || UNIFI_FRONT.test(f?.model) ? f.model : 'auto', drives: DRIVE_LAYOUTS.includes(f?.drives) ? f.drives : 'auto' };
}

function validatePlacement(b, selfId, name) {
  const int = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
  const location = DEVICE_LOCATIONS.includes(b.location) ? b.location : 'none';
  const height = b.height ?? 1;
  if (!int(height, 1, 12)) throw new UserError('Height must be 1–12 U');
  const u = location === 'rack' ? b.u : null;
  if (location === 'rack') {
    if (!int(u, 1, config.rack.units) || u + height - 1 > config.rack.units) throw new UserError(`${name} does not fit in the rack at U${u ?? '?'} (the rack has ${config.rack.units} U)`);
    const clash = rackClash({ u, height }, selfId);
    if (clash) throw new UserError(`${name} overlaps ${clash.name}`);
  }
  return { location, u, height };
}

// Brand and model, from the catalog or typed in: shown on the device and used to name its controller
function validateModel(m) {
  if (m === null) return null;
  const brand = String(m?.brand ?? '').trim();
  const name = String(m?.name ?? '').trim();
  if (brand.length > 40 || name.length > 60 || hasControlChars(brand + name)) throw new UserError('Brand or model is too long');
  return brand || name ? { brand, name } : null;
}
function validateDeviceFields(b, selfId) {
  const name = String(b.name ?? '').trim();
  if (!name || name.length > 48 || hasControlChars(name)) throw new UserError('Name is required (max 48 characters)');
  if (!RACK_KINDS.includes(b.kind)) throw new UserError('Invalid device type');
  const estimateW = b.estimateW === null || b.estimateW === undefined || b.estimateW === '' ? null : num(b.estimateW, 0, 5000, 'Estimated power');
  if (b.powerSource !== undefined && !POWER_SOURCES.includes(b.powerSource)) throw new UserError('Invalid power source');
  let parent;
  if (b.parent !== undefined) {
    parent = b.parent === null || b.parent === '' ? null : b.parent === 'none' ? 'none' : String(b.parent);
    if (parent && parent !== 'none') {
      const p = config.devices.find((x) => x.id === parent);
      if (!p || parent === selfId) throw new UserError('Reached through: choose another device');
      // no loops: the chosen device may not itself be reached through this one
      if (selfId && (p.id === selfId || ancestorsOf(p).some((x) => x.id === selfId))) throw new UserError(`Reached through: ${p.name} is itself reached through this device`);
    }
  }
  return { name, kind: b.kind, ...validatePlacement(b, selfId, name), estimateW, ...(b.powerSource !== undefined ? { powerSource: b.powerSource } : {}), ...(b.parent !== undefined ? { parent } : {}), ...(b.front !== undefined ? { front: validateFront(b.front) } : {}), ...(b.model !== undefined ? { model: validateModel(b.model) } : {}), ...(b.alerts !== undefined ? { alerts: validateDeviceAlerts(b.alerts) } : {}) };
}

// Alert settings of one device: muted, and limits of its own (null: the ones under Alerts)
function validateDeviceAlerts(a) {
  const opt = (v, min, max, label) => (v === null || v === undefined || v === '' ? null : num(v, min, max, label, { int: true }));
  const out = { mute: a?.mute === true, spacePct: opt(a?.spacePct, 50, 99, 'Full at'), diskC: opt(a?.diskC, 30, 90, 'Disks at'), otherC: opt(a?.otherC, 30, 120, 'Other sensors at') };
  return out.mute || out.spacePct !== null || out.diskC !== null || out.otherC !== null ? out : null;
}

// Creates or updates a connection from request data. A changed address, user name or pinned
// identity without a newly entered secret deletes the stored secret.
function buildConnection(old, body, device) {
  const type = old ? old.type : body.type;
  if (!HOST_TYPES[type]) throw new UserError('Invalid connection type');
  const fields = validateHostInput({ ...body, name: device.name }, type);
  const next = old ? { ...old, ...fields, deviceId: device.id } : { id: crypto.randomUUID(), type, ...fields, deviceId: device.id, secret: null };
  if (type === 'proxmox') {
    const node = String(body.options?.node ?? '').trim();
    if (node && !PVE_NODE.test(node)) throw new UserError('Invalid Proxmox node name');
    next.options = { ...next.options, node };
  }
  if (type === 'omada') {
    const mac = String(body.options?.mac ?? '').trim().toLowerCase().replace(/-/g, ':');
    if (mac && !/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(mac)) throw new UserError('Invalid Omada device');
    next.options = { ...next.options, mac };
  }
  const secret = secretFromBody(type, body);
  let note = null;
  if (secret) next.secret = encryptSecret(next, secret);
  else if (old && body.clearSecret === true) next.secret = null;
  else if (old && old.secret && ['address', 'username', 'tlsMode', 'fingerprint'].some((k) => next[k] !== old[k])) {
    next.secret = null; // never send an old secret to a different endpoint/identity
    note = `${HOST_TYPES[type].label}: the address, user name or pinned identity changed, so the stored secret was deleted. Enter it again.`;
  }
  return { host: next, note };
}

function validateConnections(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > Object.keys(HOST_TYPES).length) throw new UserError('Invalid connections');
  const types = list.map((c) => c?.type);
  if (new Set(types).size !== types.length) throw new UserError('A device can have only one connection of each type');
  return list;
}

function findDevice(id) {
  const d = config.devices.find((x) => x.id === id);
  if (!d) throw Object.assign(new UserError('Device not found'), { status: 404 });
  return d;
}

function deviceHosts(d) {
  return config.hosts.filter((h) => h.deviceId === d.id);
}

// --- Dependencies: what a device is reached through (a switch, the gateway, a Proxmox host) ---
//
// d.parent: a device id, 'none', or empty for automatic: the switch or gateway UniFi says the device
// is plugged into (its uplink). When a device is down, the problems of everything behind it are
// grouped under it and send no alerts of their own: one outage, one alert.
function parentOf(d) {
  if (d.parent === 'none') return null;
  if (d.parent) return config.devices.find((x) => x.id === d.parent && x.id !== d.id) || null;
  if (!d.unifi) return null;
  const ud = results.get(d.unifi.hostId)?.data?.devices?.find((x) => x.mac === d.unifi.mac);
  if (!ud?.uplinkMac) return null;
  return config.devices.find((x) => x.id !== d.id && x.unifi?.hostId === d.unifi.hostId && x.unifi.mac === ud.uplinkMac) || null;
}

function ancestorsOf(d) {
  const out = [];
  for (let p = parentOf(d); p && out.length < 12 && p !== d && !out.includes(p); p = parentOf(p)) out.push(p);
  return out;
}

// Down: every part we can see of it is down (all its connections failing past the grace time, and
// its UniFi device, if it has one, offline). A device with nothing to see is never "down".
function deviceDown(d) {
  const parts = [];
  for (const h of deviceHosts(d)) {
    const r = results.get(h.id);
    if (!r || r.ok === null) continue;
    parts.push(r.ok === false && Date.now() - (r.failingSince ?? 0) >= offlineGraceMs());
  }
  if (d.unifi) {
    const host = results.get(d.unifi.hostId);
    const ud = host?.ok ? host.data?.devices?.find((x) => x.mac === d.unifi.mac) : null;
    if (ud) parts.push(!ud.online);
  }
  return parts.length > 0 && parts.every(Boolean);
}

// The device a problem is about (as for maintenance), and what is down "above" it: the topmost
// down device among its ancestors (and, for a service or check-in, the device it runs on).
function rootCause(c, downIds) {
  const host = config.hosts.find((h) => h.id === c.owner);
  const svc = config.services.find((x) => x.id === c.owner);
  const chk = config.checkins.find((x) => x.id === c.owner);
  const devId = c.device || host?.deviceId || svc?.deviceId || chk?.deviceId || null;
  const dev = devId && config.devices.find((x) => x.id === devId);
  if (!dev) return null;
  const chain = [...(c.type === 'offline' ? [] : [dev]), ...ancestorsOf(dev)];
  if (!['offline', 'service', 'checkin'].includes(c.type)) return null;
  const down = chain.filter((x) => downIds.has(x.id));
  return down.length ? down[down.length - 1] : null;
}

// For a set of problems: which ones are behind another device's outage (key -> root device), and
// for each root, the names of what is behind it
function dependencyCauses(cond) {
  const downIds = new Set(config.devices.filter((d) => !d.hidden && deviceDown(d)).map((d) => d.id));
  const behind = new Map();
  const byRoot = new Map();
  if (!downIds.size) return { behind, byRoot };
  for (const [key, c] of cond) {
    const root = rootCause(c, downIds);
    if (!root) continue;
    behind.set(key, root);
    const host = config.hosts.find((h) => h.id === c.owner);
    // a service or check-in by its own name, a device by its name
    const who = config.services.find((x) => x.id === c.owner)?.name || config.checkins.find((x) => x.id === c.owner)?.name || config.devices.find((x) => x.id === (c.device || host?.deviceId))?.name || c.title;
    const names = byRoot.get(root.id) || [];
    if (!names.includes(who)) names.push(who);
    byRoot.set(root.id, names);
  }
  return { behind, byRoot };
}

// "also unreachable: a, b, c and 4 more"
const alsoText = (names) => (names?.length ? `; also unreachable: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` and ${names.length - 6} more` : ''}` : '');

// The Proxmox node a device represents: chosen, the only node, or the one named like the device.
function effectiveNode(h, d) {
  if (h.options?.node) return h.options.node;
  const nodes = results.get(h.id)?.data?.nodes || [];
  if (nodes.length === 1) return nodes[0].name;
  return nodes.find((n) => matchName(n.name) === matchName(d.name))?.name || null;
}

// Rack/status links for the dashboard (derived from the device's connections)
function deviceLinks(d) {
  const links = [];
  for (const h of deviceHosts(d)) {
    if (h.type === 'proxmox') {
      const node = effectiveNode(h, d);
      links.push(node ? `pve:${h.id}:${node}` : `host:${h.id}`);
    } else if (h.type !== 'unifi') links.push(`host:${h.id}`);
  }
  if (d.unifi) links.push(`unifi:${d.unifi.hostId}:${d.unifi.mac}`);
  return links;
}

// Devices reported by a UniFi console appear automatically; the console's own gateway
// (e.g. the UDM Pro) is attached to the device that holds the connection.
function syncUnifiDevices(h, devices) {
  const owner = config.devices.find((d) => d.id === h.deviceId);
  let added = 0;
  for (const ud of devices) {
    if (!ud.mac || config.devices.some((d) => d.unifi?.hostId === h.id && d.unifi.mac === ud.mac)) continue;
    const gateway = ['udm', 'uxg', 'ugw'].includes(ud.type);
    const hint = ud.type === 'uap' ? null : POWER_HINTS[ud.model] ?? TYPE_HINTS[ud.type] ?? null;
    if (gateway && owner && !owner.unifi) {
      owner.unifi = { hostId: h.id, mac: ud.mac };
      if (owner.estimateW === null && hint !== null) owner.estimateW = hint;
      added++;
      continue;
    }
    config.devices.push(newDevice({
      name: String(ud.name || ud.model || ud.mac).slice(0, 48),
      kind: ud.type === 'usw' ? 'switch' : ud.type === 'uap' ? 'ap' : ud.type === 'camera' ? 'camera' : ud.type === 'nvr' ? 'nas' : gateway ? 'gateway' : 'other',
      location: ud.type === 'uap' || ud.type === 'camera' ? 'outside' : 'none',
      estimateW: hint,
      unifi: { hostId: h.id, mac: ud.mac },
      discovered: true,
    }));
    added++;
  }
  if (added) {
    saveConfig();
    event('devices', `UniFi: ${added} device(s) found through ${h.name}`);
  }
}

// --- Patch cables: from a port on one thing in the rack to a port on another (devices or patch
// panels), with a colour and an optional label. Only what is in the rack can be patched; cables to
// something that has been removed are dropped.
const CABLE_COLORS = ['blue', 'yellow', 'red', 'green', 'white', 'black', 'orange', 'purple', 'grey'];
const CABLE_PORT = /^(rj|sfp|pp)\d{1,3}$/;
function rackThings() {
  return new Set([...config.devices.filter((d) => d.location === 'rack' && !d.hidden).map((d) => d.id), ...(config.rack.passive || []).filter((p) => p.kind === 'patch').map((p) => p.id)]);
}
function validateCables(list, strict = true) {
  if (!Array.isArray(list) || list.length > 500) throw new UserError('Invalid cable list');
  const things = rackThings();
  const used = new Set();
  const out = [];
  for (const c of list) {
    const end = (e) => (e && typeof e.item === 'string' && things.has(e.item) && typeof e.port === 'string' && CABLE_PORT.test(e.port) ? { item: e.item, port: e.port } : null);
    const a = end(c?.a);
    const b = end(c?.b);
    const bad = !a || !b || (a.item === b.item && a.port === b.port) || used.has(`${a.item}/${a.port}`) || used.has(`${b.item}/${b.port}`);
    if (bad) {
      if (strict) throw new UserError('A cable needs two free ports on things in the rack');
      continue;
    }
    used.add(`${a.item}/${a.port}`);
    used.add(`${b.item}/${b.port}`);
    const label = String(c.label ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    out.push({ id: UUID.test(c.id) ? c.id : crypto.randomUUID(), a, b, color: CABLE_COLORS.includes(c.color) ? c.color : 'blue', ...(label ? { label } : {}) });
  }
  return out;
}
const currentCables = () => validateCables(config.cables || [], false);

// The wall display (/wall): one or more named layouts, each for a screen (/wall?layout=kitchen;
// plain /wall is "default"). A layout is a grid of 2–6 columns (rows automatic or fixed) with
// panels in order, each spanning columns and rows, with its own title and options; a text size,
// the space between panels, the top bar and the services along the bottom. Layouts saved before
// (one, with four sizes) are read as the default one.
const WALL_TYPES = {
  spot: 'Needs you (one at a time)', list: 'All problems', power: 'Power', net: 'Internet', rack: 'Rack', devices: 'Devices', claude: 'Claude', climate: 'Climate', security: 'Network security',
  clock: 'Clock', device: 'One device', service: 'One service', graph: 'A graph', note: 'A note',
};
const WALL_SINGLE = ['spot', 'list', 'power', 'net', 'rack', 'devices', 'claude', 'climate', 'security']; // at most one of each in a layout
const WALL_RANGES = ['24h', '7d', '30d'];
const WALL_GAPS = ['tight', 'normal', 'roomy'];
const MAX_WALL_LAYOUTS = 12;
const MAX_WALL_PANELS = 40;
const WALL_SLUG = /^[a-z0-9][a-z0-9-]{0,29}$/;
const OLD_SIZES = { normal: [1, 1], wide: [2, 1], tall: [1, 2], big: [2, 2] };

function defaultWallLayout() {
  return {
    slug: 'default', name: 'Default', cols: 3, rows: 0, scale: 100, gap: 'normal',
    top: { logo: true, clock: true, vmCount: true },
    services: { show: true, list: null },
    panels: [
      { uid: 'spot', type: 'spot', w: 1, h: 1, title: null, opts: { seconds: 8 } },
      { uid: 'power', type: 'power', w: 1, h: 1, title: null, opts: { range: '24h', show: ['chart', 'today', 'month', 'price'] } },
      { uid: 'rack', type: 'rack', w: 1, h: 2, title: null, opts: { cables: false } },
      { uid: 'list', type: 'list', w: 1, h: 1, title: null, opts: {} },
      { uid: 'net', type: 'net', w: 1, h: 1, title: null, opts: { range: '24h', show: ['chart', 'now', 'clients', 'wifi'] } },
    ],
  };
}

// A layout saved before named layouts (panels with Normal/Wide/Tall/Big, hidden ones listed)
function wallFromOld(b) {
  const L = defaultWallLayout();
  const hidden = new Set(Array.isArray(b.hidden) ? b.hidden : []);
  const panels = [];
  for (const x of Array.isArray(b.panels) ? b.panels : []) {
    if (!WALL_SINGLE.includes(x?.id) || hidden.has(x.id) || panels.some((p) => p.type === x.id)) continue;
    const [w, h] = OLD_SIZES[x.size] || [1, 1];
    const opts = x.id === 'rack' ? { cables: b.cables === true } : x.id === 'devices' ? { devices: b.devices ?? null } : x.id === 'claude' ? { ...(b.claude || {}) } : undefined;
    panels.push({ uid: x.id, type: x.id, w, h, title: null, opts });
  }
  if (!Array.isArray(b.panels)) return L;
  return { ...L, top: { logo: b.logo !== false, clock: b.clock !== false, vmCount: b.vmCount !== false }, services: { show: b.showServices !== false, list: b.services ?? null }, panels };
}

const wallIds = (v, list, max) => (v === null || v === undefined ? null : Array.isArray(v) ? [...new Set(v.filter((id) => typeof id === 'string' && list.some((x) => x.id === id)))].slice(0, max) : null);

function validateWallPanel(p, cols, used) {
  if (!p || !WALL_TYPES[p.type]) throw new UserError('Unknown wall panel');
  if (WALL_SINGLE.includes(p.type) && used.has(p.type)) throw new UserError(`${WALL_TYPES[p.type]} can be on a layout once`);
  used.add(p.type);
  const uid = typeof p.uid === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(p.uid) ? p.uid : `${p.type}-${crypto.randomBytes(4).toString('hex')}`;
  const o = p.opts && typeof p.opts === 'object' ? p.opts : {};
  const range = WALL_RANGES.includes(o.range) ? o.range : '24h';
  const pick = (list, allowed) => (Array.isArray(list) ? allowed.filter((k) => list.includes(k)) : [...allowed]);
  let opts = {};
  if (p.type === 'spot') opts = { seconds: num(o.seconds ?? 8, 4, 60, 'Seconds per problem', { int: true }) };
  if (p.type === 'power') opts = { range, show: pick(o.show, ['chart', 'today', 'month', 'price']) };
  if (p.type === 'net') opts = { range, show: pick(o.show, ['chart', 'now', 'clients', 'wifi']) };
  if (p.type === 'rack') opts = { cables: o.cables === true };
  if (p.type === 'devices') opts = { devices: wallIds(o.devices, config.devices, 100) };
  if (p.type === 'claude') opts = { style: CLAUDE_WALL_STYLES.includes(o.style) ? o.style : 'number', stats: Array.isArray(o.stats) ? CLAUDE_STATS.filter((k) => o.stats.includes(k)) : ['tokens', 'limits', 'status'] };
  if (p.type === 'climate') opts = { sensors: Array.isArray(o.sensors) ? [...new Set(o.sensors.filter((k) => typeof k === 'string' && k.length <= 120))].slice(0, 60) : null, humidity: o.humidity !== false };
  if (p.type === 'security') opts = { split: o.split !== false, top: o.top !== false };
  if (p.type === 'clock') opts = { date: o.date !== false, seconds: o.seconds === true };
  if (p.type === 'device') {
    if (!config.devices.some((d) => d.id === o.deviceId)) throw new UserError('One device: choose the device');
    opts = { deviceId: o.deviceId };
  }
  if (p.type === 'service') {
    if (!config.services.some((s) => s.id === o.serviceId)) throw new UserError('One service: choose the service');
    opts = { serviceId: o.serviceId };
  }
  if (p.type === 'graph') {
    if (!HIST_KEY.test(String(o.key || ''))) throw new UserError('A graph: choose what it shows');
    opts = { key: o.key, key2: HIST_KEY.test(String(o.key2 || '')) ? o.key2 : null, range, unit: str(o.unit, 12, 'Unit'), decimals: num(o.decimals ?? 0, 0, 3, 'Decimals', { int: true }), label: str(o.label, 60, 'Label') };
  }
  if (p.type === 'note') opts = { text: str(o.text, 1000, 'Note', { multiline: true }), size: ['small', 'normal', 'large'].includes(o.size) ? o.size : 'normal' };
  return {
    uid, type: p.type,
    w: num(p.w ?? 1, 1, cols, 'Panel width', { int: true }),
    h: num(p.h ?? 1, 1, 4, 'Panel height', { int: true }),
    title: p.title === null || p.title === undefined ? null : str(p.title, 40, 'Title'), // null: the usual one; '': none
    opts,
  };
}

function validateWallLayout(b, slug = b.slug) {
  if (!b || typeof b !== 'object') throw new UserError('Invalid wall layout');
  if (!WALL_SLUG.test(String(slug || ''))) throw new UserError('Layout address: lowercase letters, digits and -');
  const cols = num(b.cols ?? 3, 2, 6, 'Columns', { int: true });
  const panels = Array.isArray(b.panels) ? b.panels : [];
  if (panels.length > MAX_WALL_PANELS) throw new UserError(`At most ${MAX_WALL_PANELS} panels`);
  const used = new Set();
  const uids = new Set();
  return {
    slug,
    name: str(b.name, 40, 'Layout name') || (slug === 'default' ? 'Default' : slug),
    cols,
    rows: b.rows === 0 || b.rows === undefined || b.rows === null ? 0 : num(b.rows, 1, 8, 'Rows', { int: true }),
    scale: num(b.scale ?? 100, 70, 160, 'Text size', { int: true }),
    gap: WALL_GAPS.includes(b.gap) ? b.gap : 'normal',
    top: { logo: b.top?.logo !== false, clock: b.top?.clock !== false, vmCount: b.top?.vmCount !== false },
    services: { show: b.services?.show !== false, list: wallIds(b.services?.list, config.services, 60) },
    panels: panels.map((p) => {
      const out = validateWallPanel(p, cols, used);
      if (uids.has(out.uid)) out.uid = `${out.type}-${crypto.randomBytes(4).toString('hex')}`;
      uids.add(out.uid);
      return out;
    }),
  };
}

// Every layout, checked again as it is read: devices and services removed since drop out
function wallLayouts() {
  const raw = config.wall;
  const list = !raw ? [] : Array.isArray(raw.layouts) ? raw.layouts : [{ ...wallFromOld(raw) }];
  const out = [];
  for (const l of list) {
    try {
      const panels = (Array.isArray(l.panels) ? l.panels : []).filter((p) => !(p?.type === 'device' && !config.devices.some((d) => d.id === p.opts?.deviceId)) && !(p?.type === 'service' && !config.services.some((s) => s.id === p.opts?.serviceId)));
      out.push(validateWallLayout({ ...l, panels }, l.slug));
    } catch {
      /* left out */
    }
  }
  if (!out.some((l) => l.slug === 'default')) out.unshift(defaultWallLayout());
  return out;
}
const wallLayout = (slug = 'default') => wallLayouts().find((l) => l.slug === slug) || wallLayouts()[0];

// What a graph panel can show: every history series this dashboard keeps, with a name
function wallSeries() {
  const out = [{ key: 'power:total', label: 'Power draw', unit: 'W', decimals: 0 }];
  const devName = (h) => config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
  for (const h of config.hosts) {
    const d = results.get(h.id)?.data;
    if (h.type === 'idrac') out.push({ key: `idrac:${h.id}:watts`, label: `${devName(h)} power`, unit: 'W', decimals: 0 }, { key: `idrac:${h.id}:inlet`, label: `${devName(h)} inlet temperature`, unit: '°C', decimals: 0 }, { key: `idrac:${h.id}:tmax`, label: `${devName(h)} hottest sensor`, unit: '°C', decimals: 0 });
    if (h.type === 'unifi') out.push({ key: `unifi:${h.id}:wan:down`, key2: `unifi:${h.id}:wan:up`, label: 'Internet traffic (down, up)', unit: 'Mbps', decimals: 1 });
    if (h.type === 'ping') out.push({ key: `ping:${h.id}:ms`, label: `${devName(h)} ping`, unit: 'ms', decimals: 0 });
    if (h.type === 'synology') out.push({ key: `syno:${h.id}:temp`, label: `${devName(h)} temperature`, unit: '°C', decimals: 0 }, { key: `syno:${h.id}:cpu`, label: `${devName(h)} CPU`, unit: '%', decimals: 0 });
    if (h.type === 'proxmox') for (const n of d?.nodes || []) out.push({ key: `pve:${h.id}:${n.name}:cpu`, label: `${n.name} CPU`, unit: '%', decimals: 0 }, { key: `pve:${h.id}:${n.name}:mem`, label: `${n.name} memory`, unit: '%', decimals: 0 });
    if (h.type === 'nut' || h.type === 'snmp') out.push({ key: `ups:${h.id}:load`, label: `${devName(h)} UPS load`, unit: '%', decimals: 0 }, { key: `ups:${h.id}:charge`, label: `${devName(h)} UPS charge`, unit: '%', decimals: 0 });
    if (['shelly', 'tasmota', 'hass'].includes(h.type)) out.push({ key: `plug:${h.id}:watts`, label: `${devName(h)} power`, unit: 'W', decimals: 0 });
  }
  for (const a of config.agents) out.push({ key: `agent:${a.id}:cpu`, label: `${a.name} CPU`, unit: '%', decimals: 0 }, { key: `agent:${a.id}:mem`, label: `${a.name} memory`, unit: '%', decimals: 0 });
  for (const s of config.services) if (s.monitor) out.push({ key: `svc:${s.id}:ms`, label: `${s.name} response time`, unit: 'ms', decimals: 0 });
  for (const x of climateSensors()) {
    if (x.temp !== null) out.push({ key: `${x.hist}:temp`, label: `${x.room ? `${x.room} · ` : ''}${x.name} temperature`, unit: '°C', decimals: 1 });
    if (x.humidity !== null) out.push({ key: `${x.hist}:hum`, label: `${x.room ? `${x.room} · ` : ''}${x.name} humidity`, unit: '%', decimals: 0 });
  }
  return out.filter((x) => HIST_KEY.test(x.key));
}

// The Claude tile on Home: shown or not, and which numbers it has
const CLAUDE_HOME_STATS = ['tokens', 'cost', 'limits', 'status'];
const claudeHomeLayout = (x) => ({ hidden: x?.hidden === true, stats: Array.isArray(x?.stats) ? CLAUDE_STATS.filter((k) => x.stats.includes(k)) : [...CLAUDE_HOME_STATS] });

// Home's tiles in an order (v3). Older grid layouts are still read from the config, but not saved.
function validateLayout(b) {
  if (b === null || b.items === null) return null;
  if (b.v !== 3 || !Array.isArray(b.items) || b.items.length > 300) throw new UserError('Invalid layout');
  const seen = new Set();
  const hidden = Array.isArray(b.hidden) ? b.hidden.filter((id) => typeof id === 'string' && WIDGET_ID.test(id)).slice(0, 300) : [];
  const items = b.items.map((i) => {
    if (!i || typeof i.id !== 'string' || !WIDGET_ID.test(i.id) || seen.has(i.id)) throw new UserError('Invalid layout item');
    seen.add(i.id);
    return { id: i.id };
  });
  return { v: 3, items, hidden: [...new Set(hidden)], claude: claudeHomeLayout(b.claude) };
}

// ---------------------------------------------------------------------------
// Outbound TLS with optional certificate pinning
//
// The TLS handshake is completed and the peer certificate verified (CA chain + hostname,
// or SHA-256 pin) before a single byte of application data, and thus any credential,
// is written to the socket.

function friendlyNetError(e) {
  const map = {
    ECONNREFUSED: 'Connection refused',
    EHOSTUNREACH: 'Host unreachable',
    ENETUNREACH: 'Network unreachable',
    ENOTFOUND: 'Hostname not found',
    EAI_AGAIN: 'DNS lookup failed',
    ETIMEDOUT: 'Connection timed out',
    ECONNRESET: 'Connection reset',
    DEPTH_ZERO_SELF_SIGNED_CERT: 'Self-signed certificate; use fingerprint pinning',
    SELF_SIGNED_CERT_IN_CHAIN: 'Certificate not trusted (self-signed CA); use fingerprint pinning',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'Certificate not trusted; use fingerprint pinning',
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'Certificate not trusted; use fingerprint pinning',
    CERT_HAS_EXPIRED: 'Certificate has expired',
    ERR_TLS_CERT_ALTNAME_INVALID: 'Certificate does not match hostname',
  };
  if (e instanceof UserError) return e;
  return new UserError(map[e.code] || 'Connection failed' + (e.code ? ` (${e.code})` : ''));
}

// With `socket`, upgrades an existing connection (SMTP STARTTLS) instead of opening one.
function tlsConnect(target, { timeoutMs = 15000, pin = null, verify = true, alpn = ['http/1.1'], socket = null } = {}) {
  const { host, port } = splitAddress(target);
  return new Promise((resolve, reject) => {
    const opts = { host, port, minVersion: 'TLSv1.2', rejectUnauthorized: verify && !pin, ...(alpn ? { ALPNProtocols: alpn } : {}), ...(socket ? { socket } : {}) };
    if (!net.isIP(host)) opts.servername = host;
    const sock = tls.connect(opts);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new UserError('Connection timed out'));
    }, timeoutMs);
    sock.once('secureConnect', () => {
      clearTimeout(timer);
      if (pin) {
        const cert = sock.getPeerCertificate();
        const actual = cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest() : Buffer.alloc(32);
        if (!crypto.timingSafeEqual(actual, Buffer.from(pin, 'hex'))) {
          sock.destroy();
          return reject(new UserError('TLS fingerprint mismatch; nothing was sent. Verify the certificate and update the pin'));
        }
      }
      resolve(sock);
    });
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(friendlyNetError(e));
    });
  });
}

function connectHost(h, opts = {}) {
  return tlsConnect(h.address, { ...opts, pin: h.tlsMode === 'pin' ? h.fingerprint : null, verify: true });
}

function hostHeader(address) {
  const { host, port } = splitAddress(address);
  const name = net.isIPv6(host) ? `[${host}]` : host;
  return port === 443 ? name : `${name}:${port}`;
}

// With `full`, resolves { status, headers, json, text } for any status instead of rejecting non-2xx.
// With `headOnly`, resolves { status, headers } as soon as the response starts (status checks).
async function httpsRequest(sockPromise, address, { method = 'GET', path: reqPath, headers = {}, body = null, full = false, headOnly = false, binary = false, timeoutMs = 15000, maxBytes = 8 << 20 }) {
  const sock = await sockPromise;
  return new Promise((resolve, reject) => {
    if (body !== null) headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers };
    const req = http.request({
      method,
      path: reqPath,
      createConnection: () => sock,
      headers: { Host: hostHeader(address), Accept: 'application/json', Connection: 'close', ...headers },
      timeout: timeoutMs,
    });
    req.on('timeout', () => req.destroy(new UserError('Request timed out')));
    req.on('error', (e) => reject(e instanceof UserError ? e : friendlyNetError(e)));
    req.on('response', (res) => {
      if (headOnly) {
        resolve({ status: res.statusCode, headers: res.headers });
        res.destroy();
        sock.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) req.destroy(new UserError('Response too large'));
        else chunks.push(c);
      });
      res.on('end', () => {
        sock.destroy();
        if (binary) return resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
        const text = Buffer.concat(chunks).toString('utf8');
        if (full) {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          return resolve({ status: res.statusCode, headers: res.headers, json, text });
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const hint = res.statusCode === 401 ? ' (authentication failed)' : res.statusCode === 403 ? ' (permission denied)' : '';
          const err = new UserError(`HTTP ${res.statusCode}${hint}`);
          err.status = res.statusCode;
          return reject(err);
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new UserError('Invalid JSON response'));
        }
      });
      res.on('error', (e) => reject(friendlyNetError(e)));
    });
    req.end(body ?? undefined);
  });
}

// ---------------------------------------------------------------------------
// Minimal WebSocket client (RFC 6455), used for TrueNAS JSON-RPC

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_MAX_MESSAGE = 32 << 20;

class WsClient extends EventEmitter {
  constructor(sock, initial) {
    super();
    this.sock = sock;
    this.buf = initial;
    this.fragments = [];
    this.fragSize = 0;
    this.closed = false;
    sock.on('data', (d) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      try {
        this.parse();
      } catch (e) {
        this.fail(e);
      }
    });
    sock.on('close', () => this.fail(new UserError('Connection closed')));
    sock.on('error', (e) => this.fail(friendlyNetError(e)));
    if (this.buf.length) setImmediate(() => this.parse());
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    this.sock.destroy();
    this.emit('close', err);
  }

  parse() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(WS_MAX_MESSAGE)) throw new UserError('WebSocket message too large');
        len = Number(big);
        off = 10;
      }
      const masked = b1 & 0x80;
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= this.buf[maskOff + (i & 3)];
      }
      this.buf = this.buf.subarray(off + len);
      this.onFrame(Boolean(b0 & 0x80), b0 & 0x0f, payload);
    }
  }

  onFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.send(0x8, Buffer.alloc(0));
      return this.fail(new UserError('Connection closed by server'));
    }
    if (opcode === 0x9) return this.send(0xa, payload);
    if (opcode === 0xa) return;
    if (opcode === 0x1 || opcode === 0x2) this.fragments = [];
    else if (opcode !== 0x0) throw new UserError('Unexpected WebSocket frame');
    this.fragments.push(payload);
    this.fragSize += payload.length;
    if (this.fragSize > WS_MAX_MESSAGE) throw new UserError('WebSocket message too large');
    if (fin) {
      const msg = Buffer.concat(this.fragments).toString('utf8');
      this.fragments = [];
      this.fragSize = 0;
      this.emit('message', msg);
    }
  }

  send(opcode, data) {
    if (this.closed) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const len = payload.length;
    const header = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    if (len < 126) header[1] = 0x80 | len;
    else if (len < 65536) {
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = crypto.randomBytes(4);
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.sock.write(Buffer.concat([header, mask, masked]));
  }

  close() {
    if (this.closed) return;
    this.send(0x8, Buffer.from([0x03, 0xe8]));
    this.closed = true;
    this.sock.end();
    setTimeout(() => this.sock.destroy(), 1000).unref();
  }
}

async function wsConnect(h, wsPath, timeoutMs = 15000) {
  const sock = await connectHost(h, { timeoutMs });
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => done(new UserError('WebSocket handshake timed out')), timeoutMs);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buf.length > 16384) done(new UserError('Invalid WebSocket handshake'));
        return;
      }
      const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
      const status = lines[0].match(/^HTTP\/1\.1 (\d{3})/);
      const hdrs = {};
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':');
        if (i > 0) hdrs[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
      }
      if (!status || status[1] !== '101')
        return done(new UserError(`WebSocket upgrade failed (HTTP ${status ? status[1] : '?'}); is this TrueNAS 25.04 or newer?`));
      if (hdrs['sec-websocket-accept'] !== expectedAccept) return done(new UserError('Invalid WebSocket handshake'));
      done(null, buf.subarray(end + 4));
    };
    const onErr = (e) => done(friendlyNetError(e));
    const onClose = () => done(new UserError('Connection closed during handshake'));
    function done(err, rest) {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(new WsClient(sock, rest));
    }
    sock.on('data', onData);
    sock.on('error', onErr);
    sock.on('close', onClose);
    sock.write(
      `GET ${wsPath} HTTP/1.1\r\nHost: ${hostHeader(h.address)}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
    );
  });
}

class JsonRpc {
  constructor(ws, timeoutMs = 20000) {
    this.ws = ws;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    ws.on('message', (text) => {
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      const p = msg && msg.id != null ? this.pending.get(msg.id) : null;
      if (!p) return; // notifications (e.g. collection_update) are ignored
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const e = new UserError(`${p.method}: ${String(msg.error.data?.reason || msg.error.message || 'error').slice(0, 200)}`);
        e.rpcCode = msg.error.code;
        p.reject(e);
      } else p.resolve(msg.result);
    });
    ws.on('close', (err) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err || new UserError('Connection closed'));
      }
      this.pending.clear();
    });
  }

  call(method, params = []) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UserError(`${method} timed out`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(0x1, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }
}

// ---------------------------------------------------------------------------
// SNMPv3 client (RFC 3412/3414/3826/7860), used for Synology
//
// Only authPriv is supported: HMAC-SHA-96 or HMAC-SHA-256-192 authentication plus
// AES-128-CFB encryption. Passwords never leave the server; they only key the HMAC and
// the cipher. The agent's engine ID is pinned (like a TLS fingerprint): it is checked
// after the unauthenticated discovery step and before any authenticated message is sent,
// so a device impersonating the NAS never receives a message it could use to attack the
// passwords offline.

const T = {
  INT: 0x02, OCTETS: 0x04, NULL: 0x05, OID: 0x06, SEQ: 0x30,
  IPADDR: 0x40, COUNTER32: 0x41, GAUGE32: 0x42, TIMETICKS: 0x43, COUNTER64: 0x46,
  NO_SUCH_OBJECT: 0x80, NO_SUCH_INSTANCE: 0x81, END_OF_MIB: 0x82,
  GET: 0xa0, GETNEXT: 0xa1, RESPONSE: 0xa2, GETBULK: 0xa5, REPORT: 0xa8,
};
const SNMP_AUTH = { sha: { hash: 'sha1', macLen: 12 }, sha256: { hash: 'sha256', macLen: 24 } };
const USM_REPORTS = {
  '1.3.6.1.6.3.15.1.1.1.0': 'SNMP user is not configured for authentication + privacy (authPriv)',
  '1.3.6.1.6.3.15.1.1.2.0': 'SNMP time window error',
  '1.3.6.1.6.3.15.1.1.3.0': 'Unknown SNMP user name',
  '1.3.6.1.6.3.15.1.1.4.0': 'Unknown SNMP engine ID',
  '1.3.6.1.6.3.15.1.1.5.0': 'Wrong SNMP authentication password or protocol',
  '1.3.6.1.6.3.15.1.1.6.0': 'Wrong SNMP privacy password (or the device does not use AES)',
};

function berLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (; n > 0; n = Math.floor(n / 256)) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, value) => Buffer.concat([Buffer.from([tag]), berLength(value.length), value]);
function berInt(n) {
  const bytes = [];
  let v = n;
  do {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  } while (v > 0);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(T.INT, Buffer.from(bytes));
}
function berOid(oid) {
  const p = oid.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const n of p.slice(2)) {
    const enc = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return tlv(T.OID, Buffer.from(out));
}
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

function berRead(buf, pos) {
  if (pos + 2 > buf.length) throw new UserError('Malformed SNMP packet');
  const tag = buf[pos];
  let len = buf[pos + 1];
  let p = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n < 1 || n > 4 || p + n > buf.length) throw new UserError('Malformed SNMP packet');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p++];
  }
  if (p + len > buf.length) throw new UserError('Malformed SNMP packet');
  return { tag, start: p, end: p + len };
}
function berChildren(buf, node) {
  const out = [];
  for (let p = node.start; p < node.end; ) {
    const c = berRead(buf, p);
    out.push(c);
    p = c.end;
  }
  return out;
}
function berToInt(buf, n) {
  let v = n.end > n.start && buf[n.start] & 0x80 ? -1 : 0;
  for (let i = n.start; i < n.end; i++) v = v * 256 + buf[i];
  return v;
}
function berToOid(buf, n) {
  const b = buf.subarray(n.start, n.end);
  const first = b[0] < 40 ? 0 : b[0] < 80 ? 1 : 2;
  const parts = [first, b[0] - 40 * first];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}
function berValue(buf, n) {
  switch (n.tag) {
    case T.INT:
      return berToInt(buf, n);
    case T.COUNTER32:
    case T.GAUGE32:
    case T.TIMETICKS: {
      let v = 0;
      for (let i = n.start; i < n.end; i++) v = v * 256 + buf[i];
      return v;
    }
    case T.COUNTER64: {
      let v = 0n;
      for (let i = n.start; i < n.end; i++) v = v * 256n + BigInt(buf[i]);
      return Number(v);
    }
    case T.OCTETS:
      return buf.subarray(n.start, n.end).toString('utf8');
    case T.OID:
      return berToOid(buf, n);
    case T.IPADDR:
      return [...buf.subarray(n.start, n.end)].join('.');
    default:
      return null; // NULL, noSuchObject, noSuchInstance, endOfMibView
  }
}

function scopedPdu(engineId, pduTag, requestId, a, b, oids) {
  const vbs = oids.map((oid) => tlv(T.SEQ, Buffer.concat([berOid(oid), tlv(T.NULL, Buffer.alloc(0))])));
  const pdu = tlv(pduTag, Buffer.concat([berInt(requestId), berInt(a), berInt(b), tlv(T.SEQ, Buffer.concat(vbs))]));
  return tlv(T.SEQ, Buffer.concat([tlv(T.OCTETS, engineId), tlv(T.OCTETS, Buffer.alloc(0)), pdu]));
}

function snmpMessage({ msgId, flags, engineId, boots, time, user, authParams, privParams, data }) {
  const sec = tlv(T.SEQ, Buffer.concat([
    tlv(T.OCTETS, engineId), berInt(boots), berInt(time), tlv(T.OCTETS, Buffer.from(user, 'utf8')),
    tlv(T.OCTETS, authParams), tlv(T.OCTETS, privParams),
  ]));
  const global = tlv(T.SEQ, Buffer.concat([berInt(msgId), berInt(65507), tlv(T.OCTETS, Buffer.from([flags])), berInt(3)]));
  return tlv(T.SEQ, Buffer.concat([berInt(3), global, tlv(T.OCTETS, sec), data]));
}

function snmpParse(buf) {
  const [version, global, secOctets, data] = berChildren(buf, berRead(buf, 0));
  if (!data || berToInt(buf, version) !== 3) throw new UserError('Not an SNMPv3 message');
  const g = berChildren(buf, global);
  const s = berChildren(buf, berRead(buf, secOctets.start));
  return {
    msgId: berToInt(buf, g[0]),
    flags: buf[g[2].start],
    engineId: Buffer.from(buf.subarray(s[0].start, s[0].end)),
    boots: berToInt(buf, s[1]),
    time: berToInt(buf, s[2]),
    authNode: s[4],
    privParams: Buffer.from(buf.subarray(s[5].start, s[5].end)),
    data,
  };
}

function parseScopedPdu(buf, node) {
  const [, , pdu] = berChildren(buf, node);
  const [rid, errStatus, , vbl] = berChildren(buf, pdu);
  return {
    type: pdu.tag,
    requestId: berToInt(buf, rid),
    errorStatus: berToInt(buf, errStatus),
    varbinds: berChildren(buf, vbl).map((vb) => {
      const [o, v] = berChildren(buf, vb);
      return { oid: berToOid(buf, o), type: v.tag, value: berValue(buf, v) };
    }),
  };
}

const randId = () => crypto.randomInt(1, 0x7fffffff);

// Sends a datagram and waits for a reply accepted by `match` (which returns a value, or
// null to keep waiting). Packets that fail to parse or authenticate are ignored.
function udpExchange(host, port, packet, match, { timeoutMs = 2500, attempts = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    let tries = 0;
    let timer = null;
    let lastProblem = null;
    const finish = (err, value) => {
      clearTimeout(timer);
      sock.close();
      if (err) reject(err);
      else resolve(value);
    };
    sock.on('message', (msg, rinfo) => {
      if (rinfo.port !== port) return;
      try {
        const v = match(msg);
        if (v !== null) finish(null, v);
      } catch (e) {
        if (e instanceof UserError && e.fatal) return finish(e);
        lastProblem = e;
      }
    });
    sock.on('error', (e) => finish(friendlyNetError(e)));
    const send = () => {
      tries++;
      sock.send(packet, port, host, (e) => e && finish(friendlyNetError(e)));
      timer = setTimeout(() => {
        if (tries < attempts) send();
        else
          finish(new UserError(lastProblem instanceof UserError ? lastProblem.message
            : 'No SNMP response (check the address, that SNMPv3 is enabled in DSM, and firewall rules)'));
      }, timeoutMs);
    };
    send();
  });
}

async function snmpDiscover(host, port) {
  const msgId = randId();
  const pkt = snmpMessage({
    msgId, flags: 0x04, engineId: Buffer.alloc(0), boots: 0, time: 0, user: '',
    authParams: Buffer.alloc(0), privParams: Buffer.alloc(0), data: scopedPdu(Buffer.alloc(0), T.GET, randId(), 0, 0, []),
  });
  const res = await udpExchange(host, port, pkt, (raw) => {
    const m = snmpParse(raw);
    return m.msgId === msgId ? m : null;
  });
  if (!res.engineId.length) throw new UserError('The SNMP agent did not report an engine ID (is SNMPv3 enabled?)');
  return res;
}

function snmpPasswordKey(password, hash) {
  const pw = Buffer.from(password, 'utf8');
  const block = Buffer.alloc(1048576);
  for (let i = 0; i < block.length; i += pw.length) pw.copy(block, i);
  return crypto.createHash(hash).update(block).digest();
}
const localizeKey = (ku, engineId, hash) => crypto.createHash(hash).update(Buffer.concat([ku, engineId, ku])).digest();

async function snmpSession(h, secrets) {
  const { host, port } = splitAddress(h.address);
  const auth = SNMP_AUTH[h.options?.snmpAuth] || SNMP_AUTH.sha;
  const d = await snmpDiscover(host, port);
  const pinned = Buffer.from(h.fingerprint, 'hex');
  if (d.engineId.length !== pinned.length || !crypto.timingSafeEqual(d.engineId, pinned))
    throw new UserError('SNMP engine ID mismatch; nothing was sent. Verify the device and update the pinned engine ID');
  return {
    host, port, user: h.username, auth, engineId: d.engineId, boots: d.boots, time: d.time, timeAt: Date.now(),
    authKey: localizeKey(snmpPasswordKey(secrets.auth, auth.hash), d.engineId, auth.hash),
    privKey: localizeKey(snmpPasswordKey(secrets.priv, auth.hash), d.engineId, auth.hash).subarray(0, 16),
  };
}

async function snmpRequest(ctx, pduTag, oids, a = 0, b = 0, retried = false) {
  const msgId = randId();
  const time = ctx.time + Math.floor((Date.now() - ctx.timeAt) / 1000);
  const salt = crypto.randomBytes(8);
  const cipher = crypto.createCipheriv('aes-128-cfb', ctx.privKey, Buffer.concat([u32(ctx.boots), u32(time), salt]));
  const plain = scopedPdu(ctx.engineId, pduTag, randId(), a, b, oids);
  const placeholder = crypto.randomBytes(ctx.auth.macLen);
  const msg = snmpMessage({
    msgId, flags: 0x07, engineId: ctx.engineId, boots: ctx.boots, time, user: ctx.user,
    authParams: placeholder, privParams: salt, data: tlv(T.OCTETS, Buffer.concat([cipher.update(plain), cipher.final()])),
  });
  const at = msg.indexOf(placeholder);
  msg.fill(0, at, at + ctx.auth.macLen);
  crypto.createHmac(ctx.auth.hash, ctx.authKey).update(msg).digest().subarray(0, ctx.auth.macLen).copy(msg, at);

  const res = await udpExchange(ctx.host, ctx.port, msg, (raw) => {
    const m = snmpParse(raw);
    if (m.msgId !== msgId) return null;
    if (!(m.flags & 0x01)) {
      // Unauthenticated: only acceptable as a USM error report
      const pdu = parseScopedPdu(raw, m.data);
      if (pdu.type !== T.REPORT) return null;
      return { m, pdu };
    }
    const mac = Buffer.from(raw.subarray(m.authNode.start, m.authNode.end));
    const copy = Buffer.from(raw);
    copy.fill(0, m.authNode.start, m.authNode.end);
    const expected = crypto.createHmac(ctx.auth.hash, ctx.authKey).update(copy).digest().subarray(0, ctx.auth.macLen);
    if (mac.length !== expected.length || !crypto.timingSafeEqual(mac, expected)) throw new UserError('SNMP response failed authentication');
    if (!m.engineId.equals(ctx.engineId)) throw new UserError('SNMP engine ID changed');
    if (!(m.flags & 0x02)) return { m, pdu: parseScopedPdu(raw, m.data) };
    const decipher = crypto.createDecipheriv('aes-128-cfb', ctx.privKey, Buffer.concat([u32(m.boots), u32(m.time), m.privParams]));
    const enc = raw.subarray(m.data.start, m.data.end);
    const clear = Buffer.concat([decipher.update(enc), decipher.final()]);
    return { m, pdu: parseScopedPdu(clear, berRead(clear, 0)) };
  }).catch((e) => {
    // Discovery worked, so silence here usually means the agent could not decrypt the request
    if (/^No SNMP response/.test(e.message))
      throw new UserError('No response to the encrypted request: most likely a wrong privacy password, or the device is not set to AES');
    throw e;
  });

  if (res.pdu.type === T.REPORT) {
    const oid = res.pdu.varbinds[0]?.oid;
    if (oid === '1.3.6.1.6.3.15.1.1.2.0' && !retried) {
      Object.assign(ctx, { boots: res.m.boots, time: res.m.time, timeAt: Date.now() });
      return snmpRequest(ctx, pduTag, oids, a, b, true);
    }
    throw new UserError(USM_REPORTS[oid] || `SNMP error report (${oid || 'unknown'})`);
  }
  if (res.pdu.errorStatus) throw new UserError(`SNMP error status ${res.pdu.errorStatus}`);
  return res.pdu.varbinds;
}

async function snmpGet(ctx, oidMap) {
  const entries = Object.entries(oidMap);
  const out = {};
  for (let i = 0; i < entries.length; i += 20) {
    const chunk = entries.slice(i, i + 20);
    const vbs = await snmpRequest(ctx, T.GET, chunk.map(([, oid]) => oid));
    chunk.forEach(([k], j) => (out[k] = vbs[j]?.value ?? null));
  }
  return out;
}

// Walks a table and returns rows keyed by index: { index: { column: value } }
async function snmpTable(ctx, tableOid, maxVarbinds = 2000) {
  const rows = {};
  let cur = tableOid;
  for (let count = 0; count < maxVarbinds; ) {
    const vbs = await snmpRequest(ctx, T.GETBULK, [cur], 0, 40);
    if (!vbs.length) break;
    for (const vb of vbs) {
      if (vb.type === T.END_OF_MIB || !vb.oid.startsWith(tableOid + '.')) return rows;
      const [col, ...idx] = vb.oid.slice(tableOid.length + 1).split('.');
      (rows[idx.join('.')] ||= {})[col] = vb.value;
      cur = vb.oid;
      count++;
    }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Collectors

const redfishPathCache = new Map();

function okPath(p) {
  return typeof p === 'string' && p.startsWith('/redfish/v1/') && !p.includes('..') ? p : null;
}

function healthOf(status) {
  return status ? { health: status.Health || status.HealthRollup || null, state: status.State || null } : { health: null, state: null };
}

// Drive bays: which bay holds which drive (Redfish Storage). Drives rarely change and this takes a
// request per drive, so it is read every 15 minutes; the rack draws real drives and empty bays.
const DRIVE_INVENTORY_MS = 15 * 60 * 1000;
const driveCache = new Map(); // `${host id}|${address}` -> { at, drives }

// The front bay a Redfish drive sits in. Dell: "Disk.Bay.3"; HPE, Lenovo and Supermicro report a
// location instead ("1I:1:3", or an ordinal); drives without one are internal.
function driveBay(x) {
  if (!x) return null;
  const dell = /Disk\.Bay\.(\d+)/.exec(x.Id || '');
  if (dell) return Number(dell[1]);
  if (/BOSS|M\.2/i.test(String(x.Id || ''))) return null;
  const ord = x.PhysicalLocation?.PartLocation?.LocationOrdinalValue;
  if (Number.isInteger(ord) && ord >= 0 && ord < 100) return ord;
  const info = String(x.Location?.[0]?.Info || x.PhysicalLocation?.Info || '');
  const last = /(\d+)\s*$/.exec(info);
  return last && /[:.]/.test(info) ? Number(last[1]) : null;
}

async function idracDrives(tryGet, sysPath) {
  const coll = await tryGet(`${sysPath}/Storage`);
  const ctrls = (coll?.Members || []).map((m) => okPath(m['@odata.id'])).filter(Boolean).slice(0, 8);
  const drives = [];
  for (const cp of ctrls) {
    const ctrl = await tryGet(cp);
    for (const dp of (ctrl?.Drives || []).map((x) => okPath(x['@odata.id'])).filter(Boolean).slice(0, 48)) {
      const x = await tryGet(dp);
      const bay = driveBay(x);
      if (bay === null) continue; // BOSS and other internal cards are not in a front bay
      const ff = String(x.Oem?.Dell?.DellPhysicalDisk?.DriveFormFactor || x.FormFactor || '');
      drives.push({
        bay,
        model: x.Model ? String(x.Model).trim().slice(0, 60) : null,
        mediaType: ['HDD', 'SSD'].includes(x.MediaType) ? x.MediaType : null,
        capacityBytes: typeof x.CapacityBytes === 'number' ? x.CapacityBytes : null,
        size: /TwoPointFive|2\.5/i.test(ff) ? '2.5' : /ThreePointFive|3\.5/i.test(ff) ? '3.5' : null,
        failurePredicted: x.FailurePredicted === true,
        ...healthOf(x.Status),
      });
    }
  }
  return drives.sort((a, b) => a.bay - b.bay);
}

// One request at a time, with time to spare: an older BMC (iDRAC 8) answers one request in under a
// second but slows to 3–10 s when several connections arrive at once, and then runs out of time.
async function collectIdrac(h, secret, poll = false) {
  const auth = 'Basic ' + Buffer.from(`${h.username}:${secret}`).toString('base64');
  const get = (p) => httpsRequest(connectHost(h, { timeoutMs: 25000 }), h.address, { path: p, headers: { Authorization: auth, 'OData-Version': '4.0' }, timeoutMs: 25000 });
  const tryGet = (p) => get(p).catch((e) => (e.status === 404 || e.status === 405 ? null : Promise.reject(e)));

  const cacheKey = `${h.id}|${h.address}`;
  let paths = redfishPathCache.get(cacheKey);
  if (!paths) {
    const systems = await get('/redfish/v1/Systems');
    const sysPath = okPath(systems.Members?.[0]?.['@odata.id']);
    if (!sysPath) throw new UserError('No Redfish system found');
    const sys = await get(sysPath);
    const chassisPath = okPath(sys.Links?.Chassis?.[0]?.['@odata.id']) || '/redfish/v1/Chassis/System.Embedded.1';
    paths = { sysPath, chassisPath };
    redfishPathCache.set(cacheKey, paths);
  }
  const sys = await get(paths.sysPath);
  const power = await tryGet(paths.chassisPath + '/Power');
  const thermal = await tryGet(paths.chassisPath + '/Thermal');

  const out = {
    model: sys.Model || null,
    serviceTag: sys.SKU || sys.SerialNumber || null,
    hostName: sys.HostName || null,
    powerState: sys.PowerState || null,
    ...healthOf(sys.Status),
    watts: null,
    psus: [],
    temps: [],
    fans: [],
  };

  if (power) {
    const pc = (power.PowerControl || [])[0];
    out.watts = typeof pc?.PowerConsumedWatts === 'number' ? pc.PowerConsumedWatts : null;
    out.psus = (power.PowerSupplies || []).map((p) => ({
      name: p.Name || p.MemberId || 'PSU',
      ...healthOf(p.Status),
      inputWatts: p.PowerInputWatts ?? null,
      outputWatts: p.PowerOutputWatts ?? p.LastPowerOutputWatts ?? null,
      capacityWatts: p.PowerCapacityWatts ?? null,
      voltage: p.LineInputVoltage ?? null,
    }));
  } else {
    // Newer Redfish schema (PowerSubsystem / EnvironmentMetrics)
    const env = await tryGet(paths.chassisPath + '/EnvironmentMetrics');
    out.watts = env?.PowerWatts?.Reading ?? null;
    const coll = await tryGet(paths.chassisPath + '/PowerSubsystem/PowerSupplies');
    const members = (coll?.Members || []).map((m) => okPath(m['@odata.id'])).filter(Boolean).slice(0, 8);
    const list = [];
    for (const m of members) list.push(await tryGet(m));
    out.psus = list.filter(Boolean).map((p) => ({
      name: p.Name || p.Id || 'PSU',
      ...healthOf(p.Status),
      inputWatts: null,
      outputWatts: null,
      capacityWatts: p.PowerCapacityWatts ?? null,
      voltage: null,
    }));
  }

  if (thermal) {
    out.temps = (thermal.Temperatures || [])
      .filter((t) => typeof t.ReadingCelsius === 'number')
      .map((t) => ({
        name: t.Name || t.MemberId || 'Sensor',
        celsius: t.ReadingCelsius,
        warn: t.UpperThresholdNonCritical ?? null,
        crit: t.UpperThresholdCritical ?? null,
        ...healthOf(t.Status),
      }));
    out.fans = (thermal.Fans || []).map((f) => ({
      name: f.Name || f.FanName || f.MemberId || 'Fan',
      rpm: f.ReadingUnits === 'Percent' ? null : (f.Reading ?? null),
      percent: f.ReadingUnits === 'Percent' ? f.Reading : null,
      ...healthOf(f.Status),
    }));
  } else {
    const metrics = await tryGet(paths.chassisPath + '/ThermalSubsystem/ThermalMetrics');
    out.temps = (metrics?.TemperatureReadingsCelsius || [])
      .filter((t) => typeof t.Reading === 'number')
      .map((t) => ({ name: t.DeviceName || 'Sensor', celsius: t.Reading, warn: null, crit: null, health: null, state: null }));
    const coll = await tryGet(paths.chassisPath + '/ThermalSubsystem/Fans');
    const members = (coll?.Members || []).map((m) => okPath(m['@odata.id'])).filter(Boolean).slice(0, 16);
    const list = [];
    for (const m of members) list.push(await tryGet(m));
    out.fans = list.filter(Boolean).map((f) => ({
      name: f.Name || f.Id || 'Fan',
      rpm: f.SpeedPercent?.SpeedRPM ?? null,
      percent: f.SpeedPercent?.Reading ?? null,
      ...healthOf(f.Status),
    }));
  }

  // The drive inventory (a request per bay) runs on its own after the poll, never inside it: on an
  // iDRAC 8 it can take longer than a whole poll may. Until it is done the last one is used.
  const known = driveCache.get(cacheKey);
  out.drives = known?.drives || null;
  if (poll && (!known || Date.now() - known.at >= DRIVE_INVENTORY_MS) && !known?.running) {
    driveCache.set(cacheKey, { ...(known || { drives: null }), at: known?.at || 0, running: true });
    setImmediate(() => idracDrives(tryGet, paths.sysPath)
      .then((drives) => {
        driveCache.set(cacheKey, { at: Date.now(), drives });
        // straight into the latest reading, so a failing drive shows (and alerts) without waiting a poll
        const r = results.get(h.id);
        if (r?.data && config.hosts.some((x) => x.id === h.id)) {
          r.data = { ...r.data, drives };
          alertsSoon();
        }
      })
      .catch(() => driveCache.set(cacheKey, { at: Date.now(), drives: known?.drives || null })) // try again in 15 min
      .finally(() => delete driveCache.get(cacheKey)?.running));
  }
  return out;
}

// Proxmox. Every poll: nodes, guests (with LXC disk use and traffic counters) and storage, three
// requests in all. Every 5 minutes, in the background like the iDRAC drives: SMART health of the
// node disks, ZFS pools, the last backup job per node, and for VMs with the QEMU guest agent their
// filesystems, addresses and OS. Everything is read-only (PVEAuditor; the guest agent needs
// VM.GuestAgent.Audit on Proxmox 9, VM.Monitor on 8).
const PVE_EXTRA_MS = (Number(process.env.PVE_EXTRA_S) || 300) * 1000;
const pveExtra = new Map(); // host id -> { at, running, nodes: { name: { disks, zfs } }, backups, agents, notes }
const pveCounters = new Map(); // `${host id}:${vmid}` -> { t, netin, netout, diskread, diskwrite }
const SKIP_FS = /^(tmpfs|devtmpfs|squashfs|overlay|iso9660|udf|proc|sysfs|cgroup2?|autofs|fuse\..*|nsfs|ramfs)$/i;

async function collectProxmox(h, secret, poll = false) {
  const headers = { Authorization: `PVEAPIToken=${h.username}=${secret}` };
  const get = (p, timeoutMs) => httpsRequest(connectHost(h), h.address, { path: p, headers, ...(timeoutMs ? { timeoutMs } : {}) }).then((r) => r.data);
  const [nodes, guests, storage] = await Promise.all([
    get('/api2/json/nodes'),
    get('/api2/json/cluster/resources?type=vm'),
    get('/api2/json/cluster/resources?type=storage').catch(() => null),
  ]);
  const now = Date.now();
  // bytes per second from the counters Proxmox keeps since the guest started
  const rate = (g, prev, k) => (prev && g[k] >= prev[k] && now > prev.t ? (1000 * (g[k] - prev[k])) / (now - prev.t) : null);
  const out = {
    nodes: (nodes || [])
      .map((n) => ({
        name: n.node,
        status: n.status,
        cpu: n.cpu ?? null,
        maxcpu: n.maxcpu ?? null,
        mem: n.mem ?? null,
        maxmem: n.maxmem ?? null,
        disk: n.disk ?? null,
        maxdisk: n.maxdisk ?? null,
        uptime: n.uptime ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    guests: (guests || [])
      .filter((g) => !g.template)
      .map((g) => {
        const type = g.type === 'lxc' ? 'lxc' : 'qemu';
        const running = g.status === 'running';
        const key = `${h.id}:${g.vmid}`;
        const prev = pveCounters.get(key);
        if (running && poll) pveCounters.set(key, { t: now, netin: g.netin, netout: g.netout, diskread: g.diskread, diskwrite: g.diskwrite });
        return {
          vmid: g.vmid,
          name: g.name || `${g.type}-${g.vmid}`,
          type,
          status: g.status,
          node: g.node,
          template: false,
          cpu: g.cpu ?? null,
          maxcpu: g.maxcpu ?? null,
          mem: g.mem ?? null,
          maxmem: g.maxmem ?? null,
          uptime: g.uptime ?? null,
          // a VM's "disk" is always 0 (Proxmox can't see inside it); a container's is its root disk
          disk: type === 'lxc' && running && g.maxdisk ? g.disk ?? null : null,
          maxdisk: g.maxdisk ?? null,
          rxBps: running ? rate(g, prev, 'netin') : null,
          txBps: running ? rate(g, prev, 'netout') : null,
          readBps: running ? rate(g, prev, 'diskread') : null,
          writeBps: running ? rate(g, prev, 'diskwrite') : null,
        };
      })
      .sort((a, b) => a.vmid - b.vmid),
    // shared storage (NFS, Ceph…) is listed once per node: keep one
    storage: (storage || [])
      .filter((x) => x.status === 'available' && x.maxdisk > 0)
      .filter((x, i, all) => !x.shared || all.findIndex((y) => y.storage === x.storage && y.shared) === i)
      .map((x) => ({ name: x.storage, node: x.shared ? null : x.node, type: x.plugintype || null, used: x.disk ?? null, size: x.maxdisk, shared: Boolean(x.shared) }))
      .sort((a, b) => String(a.node).localeCompare(String(b.node)) || a.name.localeCompare(b.name)),
  };
  for (const k of pveCounters.keys()) if (k.startsWith(`${h.id}:`) && !out.guests.some((g) => k === `${h.id}:${g.vmid}`)) pveCounters.delete(k);

  const known = pveExtra.get(h.id);
  if (poll && (!known || now - known.at >= PVE_EXTRA_MS) && !known?.running) {
    pveExtra.set(h.id, { ...(known || {}), at: known?.at || 0, running: true });
    setImmediate(() => pveDetails(get, out)
      .then((ex) => {
        pveExtra.set(h.id, { ...ex, at: Date.now() });
        const r = results.get(h.id);
        if (r?.data && config.hosts.some((x) => x.id === h.id)) {
          r.data = withPveExtra(r.data, ex);
          alertsSoon();
        }
      })
      .catch(() => pveExtra.set(h.id, { ...(known || {}), at: Date.now() }))
      .finally(() => delete pveExtra.get(h.id)?.running));
  }
  return withPveExtra(out, known);
}

// The slow part: a few requests per node and three per VM with the guest agent, four at a time
async function pveDetails(get, data) {
  const notes = new Set();
  const denied = (e) => /\b403\b|permission/i.test(e.message || '');
  const nodes = {};
  for (const n of data.nodes.filter((x) => x.status === 'online')) {
    const p = `/api2/json/nodes/${encodeURIComponent(n.name)}/disks`;
    const [disks, zfs] = await Promise.all([
      get(`${p}/list`).catch((e) => (denied(e) && notes.add('Disk health needs Sys.Audit on /nodes (the PVEAuditor role has it).'), null)),
      get(`${p}/zfs`).catch(() => null),
    ]);
    nodes[n.name] = {
      disks: Array.isArray(disks)
        ? disks.map((x) => ({
          dev: String(x.devpath || ''),
          model: x.model || null,
          serial: x.serial || null,
          size: x.size ?? null,
          kind: x.type || null, // hdd, ssd, nvme
          health: x.health || null, // PASSED, FAILED, OK, UNKNOWN
          wearLeft: typeof x.wearout === 'number' ? x.wearout : Number.isFinite(Number(x.wearout)) ? Number(x.wearout) : null,
        }))
        : null,
      zfs: Array.isArray(zfs) ? zfs.map((z) => ({ name: z.name, health: z.health || null, size: z.size ?? null, alloc: z.alloc ?? null, frag: z.frag ?? null })) : null,
    };
  }
  // the last backup job (vzdump) per node, from the node's own task log: the cluster's list of
  // recent tasks is too short for a job that runs once a month
  const backups = [];
  const vzdumps = []; // [{ node, task }] newest first, for the per-VM results in their logs
  for (const n of data.nodes.filter((x) => x.status === 'online')) {
    const tasks = await get(`/api2/json/nodes/${encodeURIComponent(n.name)}/tasks?typefilter=vzdump&limit=10`).catch(() => null);
    const done = (Array.isArray(tasks) ? tasks : []).filter((x) => x.type === 'vzdump' && x.endtime && x.upid).sort((x, y) => y.endtime - x.endtime);
    const t = done[0];
    if (t) backups.push({ node: n.name, at: t.endtime * 1000, status: String(t.status || ''), ok: t.status === 'OK', warnings: /^WARNINGS/i.test(t.status || ''), vmid: t.id || null });
    vzdumps.push(...done.slice(0, 4).map((task) => ({ node: n.name, task })));
  }
  // the newest backup of each VM, from the storages that hold backups (NFS, CIFS, a directory,
  // Proxmox Backup Server…). Each storage looked at is reported, with what it held or why not.
  let vmBackups = null;
  const backupStorages = [];
  const seenStorage = new Set();
  for (const n of data.nodes.filter((x) => x.status === 'online')) {
    const list = await get(`/api2/json/nodes/${encodeURIComponent(n.name)}/storage?content=backup`).catch((e) => e);
    if (list instanceof Error) {
      backupStorages.push({ node: n.name, name: null, error: `Could not list the storages: ${list.message}` });
      continue;
    }
    vmBackups ||= {};
    if (!list.length) backupStorages.push({ node: n.name, name: null, error: 'No storage is set to hold backups (content "VZDump backup file")' });
    for (const st of list) {
      if (st.shared && seenStorage.has(st.storage)) continue; // NFS or PBS: the same backups on every node
      seenStorage.add(st.storage);
      const rec = { node: n.name, name: st.storage, type: st.type || null, count: 0, error: null };
      backupStorages.push(rec);
      if (st.enabled === 0 || st.active === 0) {
        rec.error = st.enabled === 0 ? 'Disabled in Proxmox' : 'Not mounted (inactive)';
        continue;
      }
      const items = await httpsTimeout(get, `/api2/json/nodes/${encodeURIComponent(n.name)}/storage/${encodeURIComponent(st.storage)}/content?content=backup`).catch((e) => e);
      if (items instanceof Error) {
        rec.error = denied(items) ? 'Not allowed: the token needs Datastore.Audit on /storage' : items.message;
        continue;
      }
      for (const bk of Array.isArray(items) ? items : []) {
        const id = Number(bk.vmid);
        if (!Number.isInteger(id) || !Number.isFinite(bk.ctime)) continue;
        rec.count++;
        const cur = (vmBackups[id] ||= { last: null, count: 0, size: null, storage: null, verified: null });
        cur.count++;
        if (!cur.last || bk.ctime * 1000 > cur.last) Object.assign(cur, { last: bk.ctime * 1000, size: bk.size ?? null, storage: st.storage, verified: bk.verification?.state || null });
      }
    }
  }
  // Proxmox hides backup files from a token that may not make backups itself (that needs
  // Datastore.AllocateSpace and VM.Backup), so a read-only token often sees none. The backup jobs'
  // logs say which VMs were backed up, and where, and only need Sys.Audit: read the newest ones.
  const fromLog = {}; // vmid -> { at, storage, failed }
  for (const { node: nn, task } of vzdumps.sort((x, y) => y.task.endtime - x.task.endtime).slice(0, 8)) {
    const log = await get(`/api2/json/nodes/${encodeURIComponent(nn)}/tasks/${encodeURIComponent(task.upid)}/log?limit=20000`).catch(() => null);
    if (!Array.isArray(log)) continue;
    let current = null;
    let storage = null;
    for (const { t: line } of log) {
      const text = String(line || '');
      const start = /Starting Backup of VM (\d+)/.exec(text);
      if (start) {
        current = Number(start[1]);
        storage = null;
      }
      const where = /\/mnt\/pve\/([A-Za-z0-9._-]+)\/|archive '([A-Za-z0-9._-]+):/.exec(text) || /storage '([A-Za-z0-9._-]+)'/.exec(text);
      if (where && current !== null) storage = where[1] || where[2];
      const fin = /Finished Backup of VM (\d+)/.exec(text);
      const fail = /Backup of VM (\d+) failed/.exec(text);
      const id = fin ? Number(fin[1]) : fail ? Number(fail[1]) : null;
      if (id === null || fromLog[id]?.done) continue;
      // the newest task decides; an older success still gives the time of the last good backup
      const cur = (fromLog[id] ||= { at: null, storage: null, failedAt: null });
      if (fin && !cur.at) Object.assign(cur, { at: task.endtime * 1000, storage: storage || cur.storage, done: true });
      if (fail && !cur.at && !cur.failedAt) cur.failedAt = task.endtime * 1000;
    }
  }
  if (Object.keys(fromLog).length) {
    vmBackups ||= {};
    for (const [id, x] of Object.entries(fromLog)) {
      const cur = (vmBackups[id] ||= { last: null, count: 0, size: null, storage: null, verified: null });
      if (x.at && (!cur.last || x.at > cur.last)) Object.assign(cur, { last: x.at, storage: x.storage || cur.storage, fromLog: true });
      if (x.failedAt) cur.failedAt = x.failedAt;
    }
    // the storages the logs name, where the listing showed nothing: the files are there, just hidden
    const named = new Set(Object.values(fromLog).map((x) => x.storage).filter(Boolean));
    for (const st of backupStorages) if (st.name && !st.count && !st.error && named.has(st.name)) st.hidden = true;
  }
  // the backup jobs: which VMs each covers and how often it runs, so a monthly job isn't late
  // after three days
  const jobs = [];
  const rawJobs = await get('/api2/json/cluster/backup').catch((e) => (denied(e) && notes.add('To read the backup jobs, give the token Sys.Audit on / (the PVEAuditor role has it).'), null));
  for (const j of Array.isArray(rawJobs) ? rawJobs : []) {
    if (j.enabled === 0 || j.enabled === false || j.enabled === '0') continue;
    const every = backupEveryDays(j);
    const exclude = new Set(String(j.exclude || '').split(/[,\s]+/).filter(Boolean).map(Number));
    const vmids = j.all
      ? data.guests.filter((g) => (!j.node || g.node === j.node) && !exclude.has(g.vmid)).map((g) => g.vmid)
      : String(j.vmid || '').split(/[,\s]+/).filter(Boolean).map(Number).filter(Number.isInteger);
    jobs.push({ id: String(j.id || ''), schedule: String(j.schedule || j.dow || ''), every, storage: j.storage || null, vmids, pool: j.pool || null, nextRun: Number.isFinite(j['next-run']) ? j['next-run'] * 1000 : null });
  }
  if (vmBackups) {
    for (const g of data.guests) {
      const mine = jobs.filter((j) => j.vmids.includes(g.vmid));
      const job = mine.sort((x, y) => x.every - y.every)[0];
      const rec = (vmBackups[g.vmid] ||= { last: null, count: 0, size: null, storage: null, verified: null });
      rec.job = job ? { schedule: job.schedule, every: job.every, storage: job.storage, nextRun: job.nextRun } : null;
      if (rec.last && !rec.storage && job) rec.storage = job.storage;
    }
  }
  // inside the VMs, through the QEMU guest agent (where it's installed and switched on)
  const agents = {};
  const vms = data.guests.filter((g) => g.type === 'qemu' && g.status === 'running');
  for (let i = 0; i < vms.length; i += 4) {
    await Promise.all(vms.slice(i, i + 4).map(async (g) => {
      const p = `/api2/json/nodes/${encodeURIComponent(g.node)}/qemu/${g.vmid}/agent`;
      const fsInfo = await get(`${p}/get-fsinfo`).catch((e) => e);
      if (fsInfo instanceof Error) {
        if (denied(fsInfo)) notes.add('To see inside VMs, give the token VM.GuestAgent.Audit (Proxmox 9) or VM.Monitor (Proxmox 8) on /vms.');
        agents[`${g.node}/${g.vmid}`] = { running: false };
        return;
      }
      const [net, os] = await Promise.all([get(`${p}/network-get-interfaces`).catch(() => null), get(`${p}/get-osinfo`).catch(() => null)]);
      const seen = new Set();
      agents[`${g.node}/${g.vmid}`] = {
        running: true,
        fs: (fsInfo?.result || [])
          .filter((f) => !SKIP_FS.test(f.type || '') && f['total-bytes'] > 0 && !/^\/(boot\/efi|snap\/)/.test(f.mountpoint || ''))
          .filter((f) => !seen.has(f.mountpoint) && seen.add(f.mountpoint))
          .map((f) => ({ mount: String(f.mountpoint || f.name || '').slice(0, 120), type: f.type || null, used: f['used-bytes'] ?? null, size: f['total-bytes'] }))
          .slice(0, 20),
        ips: (net?.result || [])
          .filter((n) => n.name !== 'lo' && !/^(docker|br-|veth|virbr|tailscale)/.test(n.name || ''))
          .flatMap((n) => (n['ip-addresses'] || []).map((a) => a['ip-address']))
          .filter((a) => a && !/^(127\.|::1$|fe80:)/i.test(a))
          .slice(0, 8),
        os: os?.result?.['pretty-name'] || os?.result?.name || null,
      };
    }));
  }
  return { nodes, backups, agents, vmBackups, backupStorages, backupJobs: jobs.length, notes: [...notes] };
}

// Listing the backups on a big NFS share can take a while: a minute instead of the usual 15 s
function httpsTimeout(get, p) {
  return get(p, 60000);
}

// Days between runs of a backup job, from its schedule: Proxmox calendar events ("monthly",
// "sat 02:00", "mon..fri 21:00", "*-*-01 03:00") or, before Proxmox 7, its days of the week
function backupEveryDays(job) {
  const s = String(job.schedule || '').trim().toLowerCase();
  const DOW = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  const gap = (days) => {
    const d = [...new Set(days)].sort((a, b) => a - b);
    if (!d.length) return 7;
    let max = 0;
    for (let i = 0; i < d.length; i++) max = Math.max(max, ((d[(i + 1) % d.length] - d[i] + 7) % 7) || 7);
    return max;
  };
  if (!s) return job.dow ? gap(String(job.dow).split(',').map((x) => DOW.indexOf(x.trim())).filter((x) => x >= 0)) : 31;
  const named = { minutely: 1, hourly: 1, daily: 1, weekly: 7, monthly: 31, quarterly: 92, semiannually: 183, yearly: 366, annually: 366 };
  if (named[s]) return named[s];
  // a date part (YYYY-MM-DD with * and lists): a fixed day of the month, or of the year
  const date = /(?:^|\s)(?:[\d*.,]+-)?([\d*.,/]+)-([\d*.,/]+)(?=\s|$)/.exec(s);
  if (date) {
    if (date[1] !== '*') return 366;
    if (date[2] !== '*') return date[2].includes(',') ? 16 : 31;
  }
  // weekdays: "sat", "mon,wed,fri", "mon..fri"
  const wd = [];
  for (const part of s.split(/\s+/)[0].split(',')) {
    const r = /^(mon|tue|wed|thu|fri|sat|sun)(?:\.\.(mon|tue|wed|thu|fri|sat|sun))?$/.exec(part);
    if (!r) continue;
    const a = DOW.indexOf(r[1]);
    const b = r[2] ? DOW.indexOf(r[2]) : a;
    for (let i = a; ; i = (i + 1) % 7) {
      wd.push(i);
      if (i === b) break;
    }
  }
  return wd.length ? gap(wd) : 1; // only a time: every day
}

// The last background details on top of a poll's numbers
function withPveExtra(data, ex) {
  if (!ex?.nodes) return { ...data, backups: data.backups || [], notes: data.notes || [] };
  return {
    ...data,
    nodes: data.nodes.map((n) => ({ ...n, disks: ex.nodes[n.name]?.disks ?? null, zfs: ex.nodes[n.name]?.zfs ?? null })),
    guests: data.guests.map((g) => ({
      ...g,
      agent: g.type === 'qemu' && g.status === 'running' ? ex.agents?.[`${g.node}/${g.vmid}`] ?? null : null,
      // undefined: not read yet; null: Proxmox didn't list its backup storages; { last: null }: none found
      backup: ex.vmBackups ? ex.vmBackups[g.vmid] || { last: null, count: 0 } : null,
    })),
    backups: ex.backups || [],
    backupStorages: ex.backupStorages || [],
    notes: ex.notes || [],
  };
}

// Connects, logs in and hands the JSON-RPC client to `fn`; the socket is always closed
async function truenasSession(h, secret, fn) {
  const ws = await wsConnect(h, '/api/current');
  const rpc = new JsonRpc(ws);
  try {
    let loggedIn = false;
    if (h.username) {
      try {
        const r = await rpc.call('auth.login_ex', [{ mechanism: 'API_KEY_PLAIN', username: h.username, api_key: secret }]);
        if (r?.response_type !== 'SUCCESS')
          throw new UserError(r?.response_type === 'EXPIRED' ? 'API key has expired' : 'Authentication failed (check username and API key)');
        loggedIn = true;
      } catch (e) {
        if (e.rpcCode !== -32601) throw e; // fall back only if the method does not exist
      }
    }
    if (!loggedIn) {
      const ok = await rpc.call('auth.login_with_api_key', [secret]);
      if (ok !== true) throw new UserError('Authentication failed (check API key)');
    }
    return await fn(rpc);
  } finally {
    ws.close();
  }
}

function collectTruenas(h, secret) {
  return truenasSession(h, secret, async (rpc) => {
    const poolFields = ['name', 'status', 'healthy', 'warning', 'status_detail', 'size', 'allocated', 'free'];
    const [info, pools, alerts] = await Promise.all([
      rpc.call('system.info'),
      rpc.call('pool.query', [[], { select: poolFields }]).catch(() => rpc.call('pool.query')),
      rpc.call('alert.list'),
    ]);

    const outPools = (pools || []).map((p) => ({
      name: p.name,
      status: p.status,
      healthy: p.healthy,
      warning: p.warning ?? false,
      detail: p.status_detail || null,
      size: p.size ?? null,
      allocated: p.allocated ?? null,
      free: p.free ?? null,
    }));
    // pool.query counts the raw disks, parity and mirrors included; the pool's root dataset says
    // what is usable (used + available), which is what TrueNAS itself shows as the pool's size
    const ds = await rpc
      .call('pool.dataset.query', [[['id', 'in', outPools.map((p) => p.name)]], { extra: { retrieve_children: false } }])
      .catch(() => []);
    for (const p of outPools) {
      const d = (Array.isArray(ds) ? ds : []).find((x) => x.id === p.name);
      const used = d?.used?.parsed;
      const avail = d?.available?.parsed;
      if (typeof used === 'number' && typeof avail === 'number') {
        p.rawSize = p.size;
        p.allocated = used;
        p.free = avail;
        p.size = used + avail;
      }
    }

    const ts = (d) => (typeof d === 'number' ? d : typeof d?.$date === 'number' ? d.$date : null);
    return {
      system: {
        hostname: info.hostname || null,
        version: info.version || null,
        model: info.system_product || info.model || null,
        cpuModel: info.model || null,
        cores: info.cores ?? null,
        memory: info.physmem ?? null,
        uptime: info.uptime_seconds ?? null,
        loadavg: Array.isArray(info.loadavg) ? info.loadavg : null,
      },
      pools: outPools,
      alerts: (alerts || [])
        .filter((a) => !a.dismissed)
        .map((a) => ({ level: a.level, text: String(a.formatted || a.text || a.klass || '').slice(0, 1000), time: ts(a.datetime) }))
        .sort((a, b) => (b.time || 0) - (a.time || 0)),
    };
  });
}


// --- Synology (SNMPv3) ---

const SYNO = '1.3.6.1.4.1.6574';
const SYNO_DISK_STATUS = { 1: 'Normal', 2: 'Initialized', 3: 'Not initialized', 4: 'System partition failed', 5: 'Crashed' };
const SYNO_DISK_HEALTH = { 1: 'Normal', 2: 'Warning', 3: 'Critical', 4: 'Failing' };
const SYNO_RAID_STATUS = {
  1: 'Normal', 2: 'Repairing', 3: 'Migrating', 4: 'Expanding', 5: 'Deleting', 6: 'Creating', 7: 'Syncing',
  8: 'Parity checking', 9: 'Assembling', 10: 'Canceling', 11: 'Degraded', 12: 'Crashed', 13: 'Data scrubbing',
  14: 'Deploying', 15: 'Undeploying', 16: 'Mounting cache', 17: 'Unmounting cache', 18: 'Expanding', 19: 'Converting', 20: 'Migrating',
};

async function collectSynology(h, secretJson) {
  const ctx = await snmpSession(h, snmpSecrets(secretJson));
  const v = await snmpGet(ctx, {
    name: '1.3.6.1.2.1.1.5.0',
    uptime: '1.3.6.1.2.1.25.1.1.0',
    status: `${SYNO}.1.1.0`,
    temp: `${SYNO}.1.2.0`,
    power: `${SYNO}.1.3.0`,
    systemFan: `${SYNO}.1.4.1.0`,
    cpuFan: `${SYNO}.1.4.2.0`,
    model: `${SYNO}.1.5.1.0`,
    serial: `${SYNO}.1.5.2.0`,
    version: `${SYNO}.1.5.3.0`,
    upgrade: `${SYNO}.1.5.4.0`,
    cpuIdle: '1.3.6.1.4.1.2021.11.11.0',
    memTotal: '1.3.6.1.4.1.2021.4.5.0',
    memAvail: '1.3.6.1.4.1.2021.4.6.0',
    memBuffer: '1.3.6.1.4.1.2021.4.14.0',
    memCached: '1.3.6.1.4.1.2021.4.15.0',
    load1: '1.3.6.1.4.1.2021.10.1.3.1',
    load5: '1.3.6.1.4.1.2021.10.1.3.2',
    load15: '1.3.6.1.4.1.2021.10.1.3.3',
  });
  const [disks, raids, storage] = [
    await snmpTable(ctx, `${SYNO}.2.1.1`),
    await snmpTable(ctx, `${SYNO}.3.1.1`),
    await snmpTable(ctx, '1.3.6.1.2.1.25.2.3.1'),
  ];
  const ok = (n) => (n === 1 ? 'Normal' : n === 2 ? 'Failed' : null);
  const kb = (n) => (typeof n === 'number' ? n * 1024 : null);
  const memUsed = v.memTotal != null && v.memAvail != null ? v.memTotal - v.memAvail - (v.memBuffer || 0) - (v.memCached || 0) : null;
  return {
    system: {
      name: v.name,
      model: v.model,
      serial: v.serial,
      version: v.version,
      upgradeAvailable: v.upgrade === 1,
      uptime: typeof v.uptime === 'number' ? Math.round(v.uptime / 100) : null,
      temp: v.temp,
      status: ok(v.status),
      powerStatus: ok(v.power),
      systemFan: ok(v.systemFan),
      cpuFan: ok(v.cpuFan),
      cpu: typeof v.cpuIdle === 'number' ? Math.max(0, 100 - v.cpuIdle) / 100 : null,
      memTotal: kb(v.memTotal),
      memUsed: kb(memUsed),
      load: [v.load1, v.load5, v.load15].every((x) => x != null) ? [v.load1, v.load5, v.load15].map(Number) : null,
    },
    volumes: Object.values(storage)
      .filter((r) => typeof r['3'] === 'string' && /^\/volume\d+$/.test(r['3']))
      .map((r) => ({ name: r['3'], size: r['5'] * r['4'], used: r['6'] * r['4'] }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })),
    pools: Object.values(raids).map((r) => ({
      name: r['2'],
      status: SYNO_RAID_STATUS[r['3']] || `Status ${r['3']}`,
      healthy: r['3'] === 1 || r['3'] === 13 || r['3'] === 8,
      free: r['4'] ?? null,
      size: r['5'] ?? null,
    })),
    disks: Object.entries(disks)
      .sort((a, b) => Number(a[0]) - Number(b[0]))
      .map(([, r]) => ({
        id: r['2'],
        model: typeof r['3'] === 'string' ? r['3'].trim() : null,
        type: r['4'] ?? null,
        status: SYNO_DISK_STATUS[r['5']] || null,
        health: SYNO_DISK_HEALTH[r['13']] || null,
        temp: r['6'] ?? null,
        remainingLife: typeof r['11'] === 'number' && r['11'] >= 0 ? r['11'] : null,
      })),
  };
}

// --- Any SNMPv3 device: switches, routers, NAS, UPS network cards ---
//
// Standard MIBs only, so it works across brands (Cisco, HPE/Aruba, MikroTik, Netgear, QNAP, APC,
// Eaton…): SNMPv2-MIB system, IF-MIB ports, HOST-RESOURCES CPU and storage, UPS-MIB (RFC 1628).
// Whatever a device doesn't implement is simply left out.

const IF_TABLE = '1.3.6.1.2.1.2.2.1';
const IFX_TABLE = '1.3.6.1.2.1.31.1.1.1';
const UPS_MIB = '1.3.6.1.2.1.33.1';
const UPS_BATTERY = { 1: 'Unknown', 2: 'Normal', 3: 'Low', 4: 'Depleted' };
const UPS_SOURCE = { 1: 'Other', 2: 'None', 3: 'Mains', 4: 'Bypass', 5: 'Battery', 6: 'Booster', 7: 'Reducer' };
const ETHERNET_IF = new Set([6, 62, 69, 117]); // ethernetCsmacd, fastEther, fastEtherFX, gigabitEthernet
const counterCache = new Map(); // `${host id}|${address}` -> { t, ports: { idx: [in, out] } }

function snmpSecrets(secretJson) {
  try {
    return JSON.parse(secretJson);
  } catch {
    throw new UserError('Stored SNMP credentials are invalid; please re-enter them');
  }
}

async function collectSnmp(h, secretJson) {
  const ctx = await snmpSession(h, snmpSecrets(secretJson));
  const v = await snmpGet(ctx, {
    descr: '1.3.6.1.2.1.1.1.0',
    uptime: '1.3.6.1.2.1.1.3.0',
    name: '1.3.6.1.2.1.1.5.0',
    location: '1.3.6.1.2.1.1.6.0',
    upsMaker: `${UPS_MIB}.1.1.0`,
    upsModel: `${UPS_MIB}.1.2.0`,
    battery: `${UPS_MIB}.2.1.0`,
    onBatterySec: `${UPS_MIB}.2.2.0`,
    minutes: `${UPS_MIB}.2.3.0`,
    charge: `${UPS_MIB}.2.4.0`,
    batteryTemp: `${UPS_MIB}.2.7.0`,
    source: `${UPS_MIB}.4.1.0`,
  });
  const [ifs, ifx, cpus, storage] = [
    await snmpTable(ctx, IF_TABLE, 3000),
    await snmpTable(ctx, IFX_TABLE, 3000).catch(() => ({})),
    await snmpTable(ctx, '1.3.6.1.2.1.25.3.3.1').catch(() => ({})),
    await snmpTable(ctx, '1.3.6.1.2.1.25.2.3.1').catch(() => ({})),
  ];

  // Ports: physical Ethernet ports only, with traffic from the counters since the last poll
  const key = `${h.id}|${h.address}`;
  const prev = counterCache.get(key);
  const now = Date.now();
  const counters = {};
  const ports = Object.entries(ifs)
    .filter(([, r]) => ETHERNET_IF.has(r['3']))
    .slice(0, 128)
    .map(([idx, r]) => {
      const x = ifx[idx] || {};
      const inO = typeof x['6'] === 'number' ? x['6'] : r['10'];
      const outO = typeof x['10'] === 'number' ? x['10'] : r['16'];
      counters[idx] = [inO, outO];
      const was = prev?.ports[idx];
      const secs = prev ? (now - prev.t) / 1000 : 0;
      const rate = (a, b) => (secs > 0 && typeof a === 'number' && typeof b === 'number' && a >= b ? Math.round(((a - b) * 8) / secs) : null);
      const highMbps = typeof x['15'] === 'number' && x['15'] > 0 ? x['15'] : null;
      return {
        idx: Number(idx),
        name: String(x['1'] || r['2'] || `Port ${idx}`).slice(0, 40),
        alias: x['18'] ? String(x['18']).slice(0, 60) : null,
        up: r['8'] === 1,
        enabled: r['7'] !== 2,
        speedMbps: highMbps ?? (typeof r['5'] === 'number' && r['5'] > 0 ? Math.round(r['5'] / 1e6) : null),
        inBps: was ? rate(inO, was[0]) : null,
        outBps: was ? rate(outO, was[1]) : null,
      };
    })
    .sort((a, b) => a.idx - b.idx);
  counterCache.set(key, { t: now, ports: counters });

  const loads = Object.values(cpus).map((r) => r['2']).filter((x) => typeof x === 'number');
  const HR = '1.3.6.1.2.1.25.2.1.';
  const stores = Object.values(storage).filter((r) => typeof r['4'] === 'number' && r['5'] > 0);
  const ram = stores.find((r) => r['2'] === `${HR}2`);
  const disks = stores
    .filter((r) => r['2'] === `${HR}4` && typeof r['3'] === 'string' && !/^\/(proc|sys|dev|run|boot)\b/.test(r['3']))
    .map((r) => ({ name: r['3'].slice(0, 60), size: r['5'] * r['4'], used: (r['6'] || 0) * r['4'] }))
    .filter((d) => d.size >= 1 << 30)
    .slice(0, 16);

  const isUps = typeof v.battery === 'number' || typeof v.charge === 'number';
  const out = {
    system: {
      name: v.name || null,
      descr: v.descr ? String(v.descr).replace(/\s+/g, ' ').slice(0, 200) : null,
      location: v.location || null,
      uptime: typeof v.uptime === 'number' ? Math.round(v.uptime / 100) : null,
      cpu: loads.length ? loads.reduce((a, b) => a + b, 0) / loads.length / 100 : null,
      memTotal: ram ? ram['5'] * ram['4'] : null,
      memUsed: ram ? (ram['6'] || 0) * ram['4'] : null,
    },
    ports,
    volumes: disks,
    ups: null,
  };
  if (isUps) {
    const [outputs, inputs] = [await snmpTable(ctx, `${UPS_MIB}.4.4.1`).catch(() => ({})), await snmpTable(ctx, `${UPS_MIB}.3.3.1`).catch(() => ({}))];
    const sum = (rows, col) => {
      const xs = Object.values(rows).map((r) => r[col]).filter((x) => typeof x === 'number');
      return xs.length ? xs.reduce((a, b) => a + b, 0) : null;
    };
    const loadPct = Object.values(outputs).map((r) => r['5']).filter((x) => typeof x === 'number');
    const inputV = Object.values(inputs).map((r) => r['3']).find((x) => typeof x === 'number');
    out.ups = {
      maker: v.upsMaker || null,
      model: v.upsModel || null,
      onBattery: v.source === 5 || (typeof v.onBatterySec === 'number' && v.onBatterySec > 0),
      source: UPS_SOURCE[v.source] || null,
      battery: UPS_BATTERY[v.battery] || null,
      lowBattery: v.battery === 3 || v.battery === 4,
      charge: typeof v.charge === 'number' ? v.charge : null,
      runtimeMin: typeof v.minutes === 'number' ? v.minutes : null,
      loadPct: loadPct.length ? Math.max(...loadPct) : null,
      outputW: sum(outputs, '4'),
      inputV: typeof inputV === 'number' ? inputV : null,
      temp: typeof v.batteryTemp === 'number' ? v.batteryTemp : null,
    };
  }
  return out;
}

// --- UPS through NUT (Network UPS Tools), e.g. a USB UPS on a Raspberry Pi or the NAS ---
//
// Reads variables only (LIST VAR), which upsd allows without logging in, so nothing secret is sent.
// The address is upsd's (default port 3493); the "user name" field holds the UPS name in ups.conf.

const NUT_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function nutList(h) {
  const { host, port } = splitAddress(h.address);
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: host.replace(/^\[|\]$/g, ''), port });
    let buf = '';
    const done = (err, val) => {
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => done(new UserError('NUT server did not answer in time')), 10000);
    sock.on('connect', () => sock.write(`LIST VAR ${h.username}\n`));
    sock.on('error', (e) => done(new UserError(friendlyNetError(e))));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (buf.length > 256 * 1024) return done(new UserError('NUT answer too large'));
      const err = /^ERR (\S+)/m.exec(buf);
      if (err) return done(new UserError(err[1] === 'UNKNOWN-UPS' ? `No UPS called "${h.username}" on this NUT server` : err[1] === 'ACCESS-DENIED' ? 'The NUT server refused access (check LISTEN and allowed hosts in upsd.conf)' : `NUT error ${err[1]}`));
      if (!buf.includes(`END LIST VAR ${h.username}`)) return;
      const vars = {};
      for (const m of buf.matchAll(/^VAR \S+ (\S+) "((?:[^"\\]|\\.)*)"$/gm)) vars[m[1]] = m[2].replace(/\\(.)/g, '$1');
      done(null, vars);
    });
  });
}

async function collectNut(h) {
  return nutFromVars(await nutList(h));
}

// NUT variables (from upsd, or PeaNUT's API) -> what the dashboard shows
function nutFromVars(v) {
  const n = (k) => (v[k] !== undefined && v[k] !== '' && Number.isFinite(Number(v[k])) ? Number(v[k]) : null);
  const flags = String(v['ups.status'] || '').split(/\s+/).filter(Boolean);
  const load = n('ups.load');
  const nominal = n('ups.realpower.nominal');
  return {
    ups: {
      maker: v['device.mfr'] || v['ups.mfr'] || null,
      model: v['device.model'] || v['ups.model'] || null,
      onBattery: flags.includes('OB'),
      source: flags.includes('OB') ? 'Battery' : flags.includes('BYPASS') ? 'Bypass' : flags.includes('OL') ? 'Mains' : null,
      battery: flags.includes('LB') ? 'Low' : flags.includes('RB') ? 'Replace battery' : v['battery.charge'] !== undefined ? 'Normal' : null,
      lowBattery: flags.includes('LB'),
      replaceBattery: flags.includes('RB'),
      charge: n('battery.charge'),
      runtimeMin: n('battery.runtime') !== null ? Math.round(n('battery.runtime') / 60) : null,
      loadPct: load,
      outputW: n('ups.realpower') ?? (load !== null && nominal !== null ? Math.round((load / 100) * nominal) : null),
      inputV: n('input.voltage'),
      temp: n('battery.temperature') ?? n('ups.temperature'),
      status: flags.join(' ') || null,
    },
  };
}

// --- TP-Link Omada controller (software, OC200/OC300 or cloud-based hardware controller) ---
//
// Logs in with a Viewer account like the UniFi console: the session lives in memory, and after a
// failed login no new attempt is made for 15 minutes.

const omadaSessions = new Map(); // `${id}|${address}|${username}` -> { cookie, token, cid, failedUntil, error }

async function omadaLogin(h, password) {
  const key = `${h.id}|${h.address}|${h.username}`;
  const s = omadaSessions.get(key) || {};
  if (s.failedUntil > Date.now())
    throw new UserError(`${s.error} Next login attempt in ${Math.ceil((s.failedUntil - Date.now()) / 60000)} min.`);
  const info = await httpsRequest(connectHost(h), h.address, { path: '/api/info' });
  const cid = info?.result?.omadacId;
  if (typeof cid !== 'string' || !/^[A-Za-z0-9]{1,64}$/.test(cid)) throw new UserError('This does not look like an Omada controller');
  const r = await httpsRequest(connectHost(h), h.address, {
    method: 'POST',
    path: `/${cid}/api/v2/login`,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: h.username, password }),
    full: true,
  });
  const token = r.json?.result?.token;
  const cookie = [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => c.startsWith('TPOMADA_SESSIONID='));
  if (r.status === 200 && r.json?.errorCode === 0 && typeof token === 'string' && cookie) {
    const sess = { cookie, token, cid };
    omadaSessions.set(key, sess);
    return sess;
  }
  const error = r.json?.errorCode === -30109 || r.json?.errorCode === -30101 || r.status === 401 ? 'Omada login failed (check the username/password of the Viewer account).' : `Omada login failed (${r.json?.msg ? String(r.json.msg).slice(0, 80) : `HTTP ${r.status}`}).`;
  omadaSessions.set(key, { failedUntil: Date.now() + UNIFI_BACKOFF_MS, error });
  throw new UserError(error);
}

async function omadaGet(h, password, apiPath) {
  const key = `${h.id}|${h.address}|${h.username}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = omadaSessions.get(key)?.token ? omadaSessions.get(key) : await omadaLogin(h, password);
    const r = await httpsRequest(connectHost(h), h.address, { path: `/${s.cid}${apiPath}`, headers: { Cookie: s.cookie, 'Csrf-Token': s.token }, full: true });
    const code = r.json?.errorCode;
    if ((r.status === 401 || code === -1200 || code === -1005) && attempt === 0) {
      omadaSessions.delete(key); // session expired: log in again once
      continue;
    }
    if (r.status < 200 || r.status >= 300) throw Object.assign(new UserError(`HTTP ${r.status}`), { status: r.status });
    if (code !== 0) throw new UserError(`Omada error ${code}${r.json?.msg ? `: ${String(r.json.msg).slice(0, 80)}` : ''}`);
    return r.json.result;
  }
  throw new UserError('Omada session could not be established');
}

function omadaDevice(d) {
  const type = { gateway: 'gateway', switch: 'switch', ap: 'ap' }[d.type] || 'other';
  const online = d.statusCategory === 1 || d.status === 14;
  const pct = (x) => (num0(x) !== null ? num0(x) / 100 : null);
  return {
    mac: String(d.mac || '').toLowerCase().replace(/-/g, ':'),
    name: String(d.name || d.model || d.mac || 'Device').slice(0, 64),
    model: d.model || d.showModel || null,
    type,
    online,
    state: online ? 'Online' : d.statusCategory === 2 ? 'Pending' : d.statusCategory === 3 ? 'Isolated' : 'Offline',
    version: d.firmwareVersion ? String(d.firmwareVersion).slice(0, 60) : null,
    upgradable: Boolean(d.needUpgrade),
    ip: d.ip || null,
    uptime: num0(d.uptimeLong),
    cpu: pct(d.cpuUtil),
    mem: pct(d.memUtil),
    clients: num0(d.clientNum),
    poe: num0(d.poeRemain) !== null && num0(d.poeTotalPower) ? { usedW: Math.max(0, num0(d.poeTotalPower) - num0(d.poeRemain)), budgetW: num0(d.poeTotalPower) } : null,
  };
}

async function collectOmada(h, password) {
  const sites = await omadaGet(h, password, '/api/v2/sites?currentPage=1&currentPageSize=50');
  const list = (sites?.data || []).filter((x) => typeof x.id === 'string' && /^[A-Za-z0-9]{1,64}$/.test(x.id)).slice(0, 5);
  const devices = [];
  for (const site of list) {
    const devs = await omadaGet(h, password, `/api/v2/sites/${site.id}/devices`);
    for (const d of Array.isArray(devs) ? devs : devs?.data || []) devices.push({ site: String(site.name || '').slice(0, 40), ...omadaDevice(d) });
  }
  const order = { gateway: 0, switch: 1, ap: 2 };
  devices.sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3) || a.name.localeCompare(b.name));
  return { devices: devices.slice(0, 200) };
}

// --- UniFi (UniFi OS console, local View Only account) ---
//
// The session cookie is kept in memory only. After a failed login no new attempt is made
// for 15 minutes, so a wrong password can't lock the account on the console.

const unifiSessions = new Map(); // `${id}|${address}|${username}` -> { cookie, failedUntil, error }
const UNIFI_BACKOFF_MS = 15 * 60 * 1000;

async function unifiLogin(h, password) {
  const key = `${h.id}|${h.address}|${h.username}`;
  const s = unifiSessions.get(key) || {};
  if (s.failedUntil > Date.now())
    throw new UserError(`${s.error} Next login attempt in ${Math.ceil((s.failedUntil - Date.now()) / 60000)} min.`);
  const r = await httpsRequest(connectHost(h), h.address, {
    method: 'POST',
    path: '/api/auth/login',
    body: JSON.stringify({ username: h.username, password, rememberMe: false }),
    full: true,
  });
  if (r.status === 200) {
    const cookies = [].concat(r.headers['set-cookie'] || []);
    const token = cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('TOKEN='));
    if (!token) throw new UserError('UniFi login returned no session token');
    unifiSessions.set(key, { cookie: token, csrf: [].concat(r.headers['x-csrf-token'] || [])[0] || null });
    return token;
  }
  const error =
    r.status === 499 ? 'The UniFi account requires MFA; use a local account without MFA.'
      : r.status === 429 ? 'Too many login attempts on the UniFi console.'
        : r.status === 401 || r.status === 403 || r.status === 400 ? 'UniFi login failed (check the username/password of the local account).'
          : `UniFi login failed (HTTP ${r.status}).`;
  unifiSessions.set(key, { failedUntil: Date.now() + UNIFI_BACKOFF_MS, error });
  throw new UserError(error);
}

async function unifiGet(h, password, apiPath) {
  const key = `${h.id}|${h.address}|${h.username}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = unifiSessions.get(key)?.cookie || (await unifiLogin(h, password));
    const r = await httpsRequest(connectHost(h), h.address, { path: apiPath, headers: { Cookie: cookie }, full: true });
    if (r.status === 401 && attempt === 0) {
      unifiSessions.delete(key); // session expired: log in again once
      continue;
    }
    if (r.status === 403) throw new UserError('The UniFi account lacks access to the Network application');
    if (r.status < 200 || r.status >= 300) throw Object.assign(new UserError(`HTTP ${r.status}`), { status: r.status });
    if (!r.json) throw new UserError('Invalid JSON response');
    return r.json.data ?? r.json;
  }
  throw new UserError('UniFi session could not be established');
}

const num0 = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

function unifiDevice(d) {
  const ports = (d.port_table || []).map((p) => ({
    idx: p.port_idx,
    name: p.name || `Port ${p.port_idx}`,
    up: Boolean(p.up),
    speed: num0(p.speed),
    uplink: Boolean(p.is_uplink),
    sfp: /sfp/i.test(String(p.media || '')),
    poeW: p.port_poe && p.poe_enable !== false ? num0(p.poe_power) ?? 0 : null,
  }));
  const poePorts = ports.filter((p) => p.poeW !== null);
  const temps = (d.temperatures || []).map((t) => ({ name: t.name || t.type || 'Sensor', value: num0(t.value) })).filter((t) => t.value !== null);
  if (!temps.length && num0(d.general_temperature) !== null) temps.push({ name: 'General', value: num0(d.general_temperature) });
  const stats = d['system-stats'] || {};
  return {
    mac: String(d.mac || '').toLowerCase(),
    name: d.name || d.model || d.mac,
    model: d.model || null,
    type: d.type || null, // udm, ugw, usw, uap, ...
    online: d.state === 1,
    state: d.state === 1 ? 'Online' : d.state === 0 ? 'Offline' : d.state === 4 ? 'Upgrading' : d.state === 5 ? 'Provisioning' : `State ${d.state}`,
    version: d.version || null,
    upgradable: Boolean(d.upgradable),
    upgradeTo: d.upgradable && typeof d.upgrade_to_firmware === 'string' ? d.upgrade_to_firmware.slice(0, 40) : null,
    ip: d.ip || null,
    uptime: num0(d.uptime),
    cpu: num0(stats.cpu) !== null ? num0(stats.cpu) / 100 : null,
    mem: num0(stats.mem) !== null ? num0(stats.mem) / 100 : null,
    temps,
    fanLevel: num0(d.fan_level),
    clients: num0(d.num_sta),
    ports,
    poe: poePorts.length ? { usedW: poePorts.reduce((a, p) => a + p.poeW, 0), budgetW: num0(d.total_max_power) } : null,
    radios: (d.radio_table_stats || []).map((r) => ({ radio: r.radio, channel: r.channel ?? null, clients: num0(r.num_sta), satisfaction: num0(r.satisfaction) })),
    uplinkMac: d.uplink?.uplink_mac ? String(d.uplink.uplink_mac).toLowerCase() : null,
    uplinkPort: num0(d.uplink?.uplink_remote_port),
  };
}

async function collectUnifi(h, password) {
  const sites = await unifiGet(h, password, '/proxy/network/api/self/sites');
  const names = (Array.isArray(sites) ? sites : [])
    .map((x) => x.name)
    .filter((n) => typeof n === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(n))
    .slice(0, 5);
  const devices = [];
  let health = null;
  for (const site of names.length ? names : ['default']) {
    const [devs, hl] = await Promise.all([
      unifiGet(h, password, `/proxy/network/api/s/${site}/stat/device`),
      unifiGet(h, password, `/proxy/network/api/s/${site}/stat/health`).catch(() => []),
    ]);
    for (const d of Array.isArray(devs) ? devs : []) devices.push({ site, ...unifiDevice(d) });
    if (!health && Array.isArray(hl)) {
      const sub = Object.fromEntries(hl.map((x) => [x.subsystem, x]));
      health = {
        // the carrier as the console knows it (from the WAN IP's owner); Admin can set it instead
        wan: sub.wan ? { status: sub.wan.status, ip: sub.wan.wan_ip || null, isp: textOrNull(sub.wan.isp_name, 60) || textOrNull(sub.wan.isp_organization, 60) } : null,
        // 0/0 means no speed test has run on the console: show nothing rather than "0 Mbps"
        internet: sub.www || sub.wan ? {
          status: sub.www?.status ?? sub.wan.status,
          latencyMs: num0(sub.www?.latency),
          downMbps: num0(sub.www?.xput_down) || null,
          upMbps: num0(sub.www?.xput_down) ? num0(sub.www?.xput_up) : null,
          // traffic right now (bytes/s through the WAN port, as the console reports it), in Mbit/s
          rxMbps: mbps(sub.wan?.['rx_bytes-r'] ?? sub.www?.['rx_bytes-r']),
          txMbps: mbps(sub.wan?.['tx_bytes-r'] ?? sub.www?.['tx_bytes-r']),
        } : null,
        clients: (num0(sub.wlan?.num_user) || 0) + (num0(sub.lan?.num_user) || 0),
        wifiClients: num0(sub.wlan?.num_user),
        wiredClients: num0(sub.lan?.num_user),
      };
    }
  }
  const protect = await protectDevices(h, password, devices);
  const order = { udm: 0, ugw: 0, uxg: 0, usw: 1, uap: 2, nvr: 3, camera: 4 };
  devices.sort((a, b) => (order[a.type] ?? 5) - (order[b.type] ?? 5) || a.name.localeCompare(b.name));
  return { health, protect, devices: devices.slice(0, 300) };
}

// UniFi Protect on the same console, read with the same account (it needs View Only access to
// Protect too; without it, Protect is simply left out). Cameras and a separate recorder become
// devices like switches and access points.
async function protectDevices(h, password, devices) {
  let b;
  try {
    b = await unifiGet(h, password, '/proxy/protect/api/bootstrap');
  } catch {
    return null;
  }
  if (!b || typeof b !== 'object' || !Array.isArray(b.cameras)) return null;
  const now = Date.now();
  const mac = (m) => String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '').replace(/(..)(?!$)/g, '$1:');
  const cams = b.cameras.slice(0, 200).map((c) => {
    const online = c.state === 'CONNECTED';
    return {
      site: 'protect',
      mac: mac(c.mac),
      name: String(c.name || c.marketName || c.type || 'Camera').slice(0, 64),
      model: String(c.marketName || c.type || '').replace(/^UVC\s+/i, '').slice(0, 40) || null,
      type: 'camera',
      online,
      state: online ? 'Online' : c.state === 'DISCONNECTED' ? 'Offline' : String(c.state || 'Unknown').charAt(0) + String(c.state || 'unknown').slice(1).toLowerCase(),
      version: c.firmwareVersion ? String(c.firmwareVersion).slice(0, 40) : null,
      upgradable: false,
      upgradeTo: null,
      ip: c.host || c.connectionHost || null,
      uptime: online && num0(c.upSince) ? Math.round((now - c.upSince) / 1000) : null,
      cpu: null,
      mem: null,
      temps: [],
      fanLevel: null,
      clients: null,
      ports: [],
      poe: null,
      radios: [],
      recording: c.isRecording === true,
      lastMotion: num0(c.lastMotion),
    };
  }).filter((c) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(c.mac));
  devices.push(...cams);
  const n = b.nvr || {};
  const st = n.storageInfo || {};
  // a separate recorder (UNVR); on a UDM the console itself records
  const nvrMac = mac(n.mac);
  if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(nvrMac) && !devices.some((d) => d.mac === nvrMac)) {
    devices.push({ site: 'protect', mac: nvrMac, name: String(n.name || n.marketName || 'NVR').slice(0, 64), model: String(n.marketName || n.type || 'NVR').slice(0, 40), type: 'nvr', online: true, state: 'Online', version: n.version ? String(n.version).slice(0, 40) : null, upgradable: false, upgradeTo: null, ip: n.host || null, uptime: num0(n.uptime) !== null ? Math.round(num0(n.uptime) / 1000) : null, cpu: null, mem: null, temps: [], fanLevel: null, clients: null, ports: [], poe: null, radios: [] });
  }
  return {
    cameras: cams.length,
    online: cams.filter((c) => c.online).length,
    recording: cams.filter((c) => c.recording).length,
    storage: num0(st.totalSize) ? { used: num0(st.totalSpaceUsed) ?? null, total: num0(st.totalSize) } : null,
  };
}

// Ping: three echo requests through the system's ping, which works without privileges where
// net.ipv4.ping_group_range allows it (Debian's default). The host was checked by normalizeAddress
// (it can't start with "-") and execFile passes it as one argument, after "--".
const PING_BIN = process.env.PING_BIN || 'ping';
function pingHost(host, count = 3) {
  return new Promise((resolve, reject) => {
    execFile(PING_BIN, ['-n', '-q', '-c', String(count), '-i', '0.2', '-W', '2', '--', host], { timeout: 12000, maxBuffer: 1 << 16 }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      const got = /(\d+) (?:packets )?received/.exec(out);
      const rtt = /= [\d.]+\/([\d.]+)\//.exec(out);
      if (got && Number(got[1]) > 0 && rtt) return resolve({ ms: Math.round(Number(rtt[1]) * 100) / 100, loss: Math.round(100 * (1 - Number(got[1]) / count)) });
      if (err?.code === 'ENOENT') return reject(new UserError('ping is not installed on the dashboard server'));
      if (/unknown host|not known|resolve|Temporary failure/i.test(String(stderr || ''))) return reject(new UserError(`Unknown host: ${host}`));
      reject(new UserError('No reply to ping'));
    });
  });
}
const collectPing = (h) => pingHost(splitAddress(h.address).host);

// --- Smart plugs: the power a device draws ---

// Shelly: Gen 1 (/status) and Gen 2 and newer (JSON-RPC). Gen 1 can have a password (HTTP Basic);
// a Gen 2+ plug with its login switched on is refused, as it needs digest authentication.
async function collectShelly(h, secret) {
  const headers = secret ? { Authorization: `Basic ${Buffer.from(`${h.username || 'admin'}:${secret}`).toString('base64')}` } : {};
  const get = async (p) => {
    const r = await connRequest({ url: `http://${h.address}` }, p, { headers, full: true, timeoutMs: 8000 });
    if (r.status === 401) throw new UserError(secret ? 'The plug refused the password' : 'The plug asks for a password (on Shelly Gen 2 and newer, switch the login off: this dashboard only reads)');
    if (r.status < 200 || r.status >= 300 || !r.json) throw new UserError(`HTTP ${r.status}: is this a Shelly?`);
    return r.json;
  };
  const info = await get('/shelly');
  const gen = Number(info.gen) || 1;
  if (gen >= 2) {
    let st = await get('/rpc/Switch.GetStatus?id=0').catch(() => null);
    if (typeof st?.apower !== 'number') st = await get('/rpc/PM1.GetStatus?id=0').catch(() => null);
    if (typeof st?.apower !== 'number') throw new UserError('This Shelly does not measure power');
    return { watts: Math.round(st.apower * 10) / 10, on: typeof st.output === 'boolean' ? st.output : null, voltage: st.voltage ?? null, current: st.current ?? null, totalWh: st.aenergy?.total ?? null, model: info.model || info.app || 'Shelly', gen };
  }
  const st = await get('/status');
  const m = st.meters?.[0] || st.emeters?.[0];
  if (typeof m?.power !== 'number') throw new UserError('This Shelly does not measure power');
  // Gen 1 counts energy in watt-minutes
  return { watts: Math.round(m.power * 10) / 10, on: st.relays?.[0]?.ison ?? null, voltage: m.voltage ?? null, current: m.current ?? null, totalWh: typeof m.total === 'number' ? Math.round(m.total / 60) : null, model: info.type || 'Shelly', gen: 1 };
}

// Tasmota: Status 0 has the energy meter and the relay. With a web password, it goes in the query.
async function collectTasmota(h, secret) {
  const auth = secret ? `user=${encodeURIComponent(h.username || 'admin')}&password=${encodeURIComponent(secret)}&` : '';
  const r = await connRequest({ url: `http://${h.address}` }, `/cm?${auth}cmnd=Status%200`, { full: true, timeoutMs: 8000 });
  if (r.status === 401 || /Need user=/.test(JSON.stringify(r.json || {}))) throw new UserError(secret ? 'Tasmota refused the password' : 'Tasmota asks for its web password');
  if (r.status < 200 || r.status >= 300 || !r.json) throw new UserError(`HTTP ${r.status}: is this a Tasmota device?`);
  const e = r.json.StatusSNS?.ENERGY;
  const power = Array.isArray(e?.Power) ? e.Power.reduce((a, v) => a + (Number(v) || 0), 0) : e?.Power;
  if (typeof power !== 'number') throw new UserError('This Tasmota device does not measure power');
  const on = r.json.StatusSTS?.POWER ?? r.json.StatusSTS?.POWER1;
  return { watts: power, on: on === 'ON' ? true : on === 'OFF' ? false : null, voltage: e.Voltage ?? null, current: e.Current ?? null, totalWh: typeof e.Total === 'number' ? Math.round(e.Total * 1000) : null, model: r.json.Status?.DeviceName || 'Tasmota' };
}

// Home Assistant: any power sensor it has (W or kW), with a long-lived access token
async function collectHass(h, secret) {
  const r = await connRequest({ url: h.address, tlsMode: h.tlsMode, fingerprint: h.fingerprint }, `/api/states/${encodeURIComponent(h.username)}`, { headers: { Authorization: `Bearer ${secret}` }, full: true, timeoutMs: 8000 });
  if (r.status === 401) throw new UserError('Home Assistant refused the token');
  if (r.status === 404) throw new UserError(`Home Assistant has no entity ${h.username}`);
  if (r.status < 200 || r.status >= 300 || !r.json) throw new UserError(`HTTP ${r.status}`);
  const unit = r.json.attributes?.unit_of_measurement;
  const v = Number(r.json.state);
  if (unit !== 'W' && unit !== 'kW') throw new UserError(`${h.username} is not a power sensor (its unit is ${unit || 'none'}; W or kW is needed)`);
  if (!Number.isFinite(v)) throw new UserError(`${h.username} is ${r.json.state}`);
  return { watts: Math.round((unit === 'kW' ? v * 1000 : v) * 10) / 10, on: null, model: r.json.attributes?.friendly_name || h.username };
}

// --- Docker: containers through a read-only socket proxy or Portainer ---
//
// Only the container list, each container's inspect (for its restart count, health, exit code and
// restart policy) and a one-shot stats reading are asked for. Inspect also carries the container's
// environment (often passwords): it is read for those few fields and never kept or passed on.
const dockerPrev = new Map(); // `${host id}|${container id}` -> { cpu, sys } for the CPU share between polls
const dockerRestarts = new Map(); // `${host id}|${name}` -> [[t, restartCount], …] for the last 30 minutes

async function dockerContainers(h, get) {
  const list = await get('/containers/json?all=1');
  if (!Array.isArray(list)) throw new UserError('Not a Docker API answer');
  const now = Date.now();
  const out = [];
  const one = async (c) => {
    const id = String(c.Id || '').slice(0, 12);
    const name = String(c.Names?.[0] || id).replace(/^\//, '').slice(0, 128);
    const labels = c.Labels && typeof c.Labels === 'object' ? c.Labels : {};
    const ins = await get(`/containers/${encodeURIComponent(c.Id)}/json`).catch(() => null);
    const st = ins?.State || {};
    const health = st.Health?.Status || (/\(unhealthy\)/.test(c.Status) ? 'unhealthy' : /\(healthy\)/.test(c.Status) ? 'healthy' : /health: starting/.test(c.Status) ? 'starting' : null);
    const rec = {
      id, name, image: String(c.Image || '').slice(0, 200), state: String(c.State || st.Status || 'unknown'), status: String(c.Status || '').slice(0, 120), health,
      restarts: Number.isFinite(ins?.RestartCount) ? ins.RestartCount : null,
      exitCode: Number.isFinite(st.ExitCode) ? st.ExitCode : Number(/Exited \((\d+)\)/.exec(c.Status || '')?.[1] ?? NaN) || null,
      oom: st.OOMKilled === true, policy: ins?.HostConfig?.RestartPolicy?.Name || null,
      startedAt: Date.parse(st.StartedAt || '') || (c.Created ? c.Created * 1000 : null),
      project: labels['com.docker.compose.project'] || null, service: labels['com.docker.compose.service'] || null,
      ignore: labels['lookout.ignore'] === 'true', cpu: null, cpus: null, memUsed: null, memLimit: null,
    };
    if (rec.state === 'running') {
      const s = await get(`/containers/${encodeURIComponent(c.Id)}/stats?stream=false&one-shot=true`).catch(() => null);
      const cpu = s?.cpu_stats?.cpu_usage?.total_usage;
      const sys = s?.cpu_stats?.system_cpu_usage;
      const cpus = s?.cpu_stats?.online_cpus || s?.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
      const prev = dockerPrev.get(`${h.id}|${id}`);
      if (Number.isFinite(cpu) && Number.isFinite(sys)) {
        // like `docker stats`: 1 = one full core (so up to the number of cores)
        if (prev && sys > prev.sys && cpu >= prev.cpu) rec.cpu = Math.round(((cpu - prev.cpu) / (sys - prev.sys)) * cpus * 1000) / 1000;
        rec.cpus = cpus;
        dockerPrev.set(`${h.id}|${id}`, { cpu, sys });
      }
      const m = s?.memory_stats;
      if (Number.isFinite(m?.usage)) {
        rec.memUsed = Math.max(0, m.usage - (m.stats?.inactive_file ?? m.stats?.total_inactive_file ?? m.stats?.cache ?? 0));
        rec.memLimit = Number.isFinite(m.limit) ? m.limit : null;
      }
    }
    // restarts in the last 15 minutes: a restart loop shows here before Docker gives up
    if (rec.restarts !== null) {
      const key = `${h.id}|${name}`;
      const log = (dockerRestarts.get(key) || []).filter(([t]) => now - t < 30 * 60e3);
      log.push([now, rec.restarts]);
      dockerRestarts.set(key, log);
      const window = log.filter(([t]) => now - t <= 15 * 60e3);
      rec.recentRestarts = Math.max(0, rec.restarts - Math.min(...window.map(([, n]) => n)));
    }
    out.push(rec);
  };
  const todo = list.slice(0, 200);
  for (let i = 0; i < todo.length; i += 6) await Promise.all(todo.slice(i, i + 6).map(one));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function collectDocker(h) {
  const get = async (p) => {
    const r = await connRequest({ url: `http://${h.address}` }, p, { full: true, timeoutMs: 10000 });
    if (r.status === 403) throw new UserError('The socket proxy refused: set CONTAINERS=1 on it (and keep POST=0)');
    if (r.status < 200 || r.status >= 300) throw new UserError(`HTTP ${r.status}`);
    return r.json;
  };
  const version = await get('/version').catch(() => null);
  return { engine: version ? { version: version.Version || null, os: version.Os || null } : null, containers: await dockerContainers(h, get) };
}

async function collectPortainer(h, secret) {
  const conn = { url: h.address, tlsMode: h.tlsMode, fingerprint: h.fingerprint };
  const api = async (p) => {
    const r = await connRequest(conn, p, { headers: { 'X-API-Key': secret }, full: true, timeoutMs: 10000 });
    if (r.status === 401 || r.status === 403) throw new UserError('Portainer refused the access token');
    if (r.status === 404) throw new UserError('Not found: check the environment ID');
    if (r.status < 200 || r.status >= 300) throw new UserError(`HTTP ${r.status}`);
    return r.json;
  };
  let env = h.username;
  let envName = null;
  if (!env) {
    const envs = await api('/api/endpoints');
    if (!Array.isArray(envs) || !envs.length) throw new UserError('Portainer has no environments');
    env = String(envs[0].Id);
    envName = envs[0].Name || null;
  }
  return { engine: { version: null, os: null, environment: envName || `#${env}` }, containers: await dockerContainers(h, (p) => api(`/api/endpoints/${env}/docker${p}`)) };
}

const COLLECTORS = { idrac: collectIdrac, proxmox: collectProxmox, truenas: collectTruenas, synology: collectSynology, unifi: collectUnifi, snmp: collectSnmp, nut: collectNut, omada: collectOmada, ping: collectPing, shelly: collectShelly, tasmota: collectTasmota, hass: collectHass, docker: collectDocker, portainer: collectPortainer };

function safeErrorMessage(e, secret) {
  let msg = e instanceof UserError ? e.message : 'Unexpected error while collecting data';
  if (!(e instanceof UserError)) log('collector error:', e && e.stack ? e.stack.split('\n')[0] : e);
  const parts = [secret];
  try {
    parts.push(...Object.values(JSON.parse(secret)));
  } catch {
    /* not a JSON secret */
  }
  for (const part of parts) if (typeof part === 'string' && part.length >= 4) msg = msg.split(part).join('[redacted]');
  return msg.slice(0, 300);
}

// ---------------------------------------------------------------------------
// Services (Homepage-style): a link card with a status check and an optional integration
//
// A service has a user-facing link (`href`, never requested by the server) and an optional
// connection URL used for the status check and the integration. HTTPS connections use the
// same CA verification / SHA-256 pinning as devices; plain HTTP is allowed for LAN services,
// and the admin page warns that a key would then travel unencrypted.

function parseServiceUrl(input) {
  let url;
  try {
    url = new URL(String(input || '').trim());
  } catch {
    throw new UserError('Invalid URL (include http:// or https://)');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new UserError('Only http:// and https:// URLs are supported');
  if (url.username || url.password) throw new UserError('Put credentials in the credential fields, not in the URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return { https: url.protocol === 'https:', host, port, base: url.pathname.replace(/\/+$/, ''), href: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}` };
}

function plainConnect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new UserError('Connection timed out'));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(friendlyNetError(e));
    });
  });
}

// conn: { url, tlsMode, fingerprint }
function connRequest(conn, reqPath, opts = {}) {
  const u = parseServiceUrl(conn.url);
  const address = net.isIPv6(u.host) ? `[${u.host}]:${u.port}` : `${u.host}:${u.port}`;
  const timeoutMs = opts.timeoutMs || 10000;
  const sock = u.https
    ? tlsConnect(address, { pin: conn.tlsMode === 'pin' ? conn.fingerprint : null, verify: true, timeoutMs })
    : plainConnect(u.host, u.port, timeoutMs);
  return httpsRequest(sock, address, { ...opts, timeoutMs, path: u.base + reqPath });
}

// Integration context: small helpers so each integration only describes its API.
function integrationCtx(svc, secret) {
  const conn = svc.connection;
  const req = async (method, p, { headers = {}, body = null, form = null, okStatus } = {}) => {
    const h = { ...headers };
    let b = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    if (form) {
      b = new URLSearchParams(form).toString();
      h['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const r = await connRequest(conn, p, { method, headers: h, body: b, full: true });
    if (okStatus ? !okStatus(r.status) : r.status < 200 || r.status >= 300) {
      const hint = r.status === 401 ? ' (authentication failed)' : r.status === 403 ? ' (permission denied)' : r.status === 404 ? ' (not found: check the URL and the version)' : '';
      throw Object.assign(new UserError(`HTTP ${r.status}${hint}`), { status: r.status });
    }
    return r;
  };
  const json = async (method, p, o) => {
    const r = await req(method, p, o);
    if (r.json === null) throw new UserError('Invalid JSON response (is the URL correct?)');
    return r.json;
  };
  return {
    svc,
    secret,
    username: svc.integration.username,
    options: svc.integration.options || {},
    req,
    get: (p, o) => json('GET', p, o),
    post: (p, body, o) => json('POST', p, { ...o, body }),
    basic: () => ({ Authorization: 'Basic ' + Buffer.from(`${svc.integration.username}:${secret}`).toString('base64') }),
  };
}

const svcSessions = new Map(); // `${service id}|${url}|${user}` -> session token/cookie (memory only)

// Pi-hole v6 sessions are limited, so the stats and the update check share one
const piholeLogin = (x) => async () => {
  const r = await x.post('/api/auth', { password: x.secret });
  if (!r.session?.valid || !r.session.sid) throw Object.assign(new UserError('Pi-hole login failed'), { status: 401 });
  return r.session.sid;
};
async function withSession(x, login, use) {
  const key = `${x.svc.id}|${x.svc.connection.url}|${x.username}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let session = svcSessions.get(key);
    if (!session) {
      session = await login();
      svcSessions.set(key, session);
    }
    try {
      return await use(session);
    } catch (e) {
      svcSessions.delete(key);
      if (attempt === 1 || ![401, 403].includes(e.status)) throw e;
    }
  }
}

const stat = (label, value, unit) => ({ label, value: value ?? null, ...(unit ? { unit } : {}) });
const count = (r) => (Array.isArray(r) ? r.length : 0);
const total = (r) => r?.totalRecords ?? r?.total ?? null;

// --- Infrastructure cards: the numbers come from a device the dashboard already reads, or from
// the card's own login (the same code as the device, run on the card's URL and secret) ---

// A device-like record for the collectors, built from the service's URL; it never lands in config.hosts
function ownHost(x, type) {
  const u = parseServiceUrl(x.svc.connection.url);
  if (!u.https) throw new UserError(`${INTEGRATIONS[type].label} needs an https:// URL`);
  return { id: `svc-${x.svc.id}`, type, address: net.isIPv6(u.host) ? `[${u.host}]:${u.port}` : `${u.host}:${u.port}`, username: x.username, tlsMode: x.svc.connection.tlsMode, fingerprint: x.svc.connection.fingerprint, options: {} };
}

const pctOf = (used, size) => (size ? (100 * used) / size : null);
const sum = (list, f) => list.reduce((a, v) => a + (Number(f(v)) || 0), 0);

function truenasStats(d) {
  const pools = d.pools || [];
  const sized = pools.filter((p) => p.size);
  const alerts = (d.alerts || []).filter((a) => !['INFO', 'NOTICE'].includes(a.level));
  return [
    stat('Alerts', alerts.length),
    stat('Unhealthy pools', pools.filter((p) => !p.healthy).length),
    stat('Used', sized.length ? pctOf(sum(sized, (p) => p.allocated), sum(sized, (p) => p.size)) : null, '%'),
    stat('Free', sized.length ? sum(sized, (p) => p.free) : null, 'B'),
    stat('Pools', pools.length),
    stat('Uptime', d.system?.uptime, 's'),
    stat('Load', d.system?.loadavg?.[0] ?? null),
  ];
}

// Synology from SNMP (a device) or from DSM's own API (a card's login): the same numbers
function synologyStats(d) {
  const vols = (d.volumes || []).filter((v) => v.size);
  const sys = d.system || {};
  const mem = sys.memPct ?? pctOf(sys.memUsed, sys.memTotal);
  return [
    stat('Volume used', vols.length ? pctOf(sum(vols, (v) => v.used), sum(vols, (v) => v.size)) : null, '%'),
    stat('Free', vols.length ? sum(vols, (v) => v.size - v.used) : null, 'B'),
    stat('CPU', sys.cpu != null ? sys.cpu * 100 : null, '%'),
    stat('Memory', mem, '%'),
    stat('Uptime', sys.uptime, 's'),
    stat('Temperature', sys.temp != null ? `${sys.temp} °C` : null),
    stat('Disk warnings', d.disks ? d.disks.filter((x) => x.health && !['Normal', 'normal'].includes(x.health)).length : null),
  ];
}

const DSM_ERRORS = { 400: 'Wrong user name or password', 401: 'The account is disabled', 402: 'Permission denied', 403: 'This account uses 2-step verification: use an account without it', 404: 'This account uses 2-step verification: use an account without it', 407: 'Blocked after too many failed logins', 105: 'The account lacks permission' };
async function dsmCall(x, sid, api, version, method, extra = {}) {
  const r = await x.req('POST', '/webapi/entry.cgi', { form: { api, version: String(version), method, ...extra, ...(sid ? { _sid: sid } : {}) } });
  if (!r.json) throw new UserError("Invalid JSON response (is this DSM's address, e.g. :5001?)");
  if (!r.json.success) {
    const code = r.json.error?.code;
    // 106/107/119: the session expired or was not found, so log in again
    throw Object.assign(new UserError(DSM_ERRORS[code] || `DSM error ${code}`), { status: [106, 107, 119].includes(code) ? 401 : 400 });
  }
  return r.json.data || {};
}
async function dsmCollect(x) {
  const login = async () => (await dsmCall(x, null, 'SYNO.API.Auth', 6, 'login', { account: x.username, passwd: x.secret, session: 'HomelabDashboard', format: 'sid' })).sid;
  return withSession(x, login, async (sid) => {
    const [util, info, storage] = await Promise.all([
      dsmCall(x, sid, 'SYNO.Core.System.Utilization', 1, 'get'),
      dsmCall(x, sid, 'SYNO.Core.System', 1, 'info').catch(() => ({})),
      dsmCall(x, sid, 'SYNO.Storage.CGI.Storage', 1, 'load_info').catch(() => null), // administrators only
    ]);
    const up = /^(\d+):(\d+):(\d+)$/.exec(String(info.up_time || ''));
    const cpu = util.cpu ? (Number(util.cpu.user_load) || 0) + (Number(util.cpu.system_load) || 0) + (Number(util.cpu.other_load) || 0) : null;
    return {
      system: {
        cpu: cpu != null ? cpu / 100 : null,
        memPct: util.memory?.real_usage ?? null,
        uptime: up ? Number(up[1]) * 3600 + Number(up[2]) * 60 + Number(up[3]) : null,
        temp: typeof info.sys_temp === 'number' ? info.sys_temp : null,
      },
      volumes: storage ? (storage.volumes || []).map((v) => ({ name: v.vol_path || v.id, size: Number(v.size?.total) || 0, used: Number(v.size?.used) || 0 })) : [],
      disks: storage ? (storage.disks || []).map((d) => ({ health: d.overview_status || d.smart_status || null })) : null,
    };
  });
}

function proxmoxStats(d) {
  const nodes = d.nodes || [];
  const on = nodes.filter((n) => n.status === 'online');
  const guests = d.guests || [];
  const fullest = [...(d.storage || [])].sort((a, b) => pctOf(b.used, b.size) - pctOf(a.used, a.size))[0];
  return [
    stat('VMs running', `${guests.filter((g) => g.status === 'running').length}/${guests.length}`),
    stat('Nodes online', `${on.length}/${nodes.length}`),
    stat('CPU', on.length ? (100 * sum(on, (n) => n.cpu * n.maxcpu)) / (sum(on, (n) => n.maxcpu) || 1) : null, '%'),
    stat('Memory', on.length ? pctOf(sum(on, (n) => n.mem), sum(on, (n) => n.maxmem)) : null, '%'),
    stat('Fullest storage', fullest ? pctOf(fullest.used, fullest.size) : null, '%'),
  ];
}

function unifiStats(d) {
  const h = d.health || {};
  const devs = d.devices || [];
  const cams = d.protect?.cameras;
  return [
    stat('Clients', h.clients ?? null),
    stat('WAN', h.wan ? (h.wan.status === 'ok' ? 'Up' : 'Down') : null),
    stat('Devices offline', devs.length ? devs.filter((x) => !x.online).length : null),
    stat('Wi-Fi clients', h.wifiClients ?? null),
    stat('Wired clients', h.wiredClients ?? null),
    stat('Latency', h.internet?.latencyMs ?? null, 'ms'),
    stat('Download', h.internet?.downMbps ?? null, 'Mbps'),
    stat('Upload', h.internet?.upMbps ?? null, 'Mbps'),
    ...(d.protect ? [stat('Cameras online', `${d.protect.online}/${cams}`)] : []),
  ];
}

function upsStats(u, name) {
  if (!u) throw new UserError('No UPS data from this device');
  const alerts = [];
  if (u.lowBattery) alerts.push({ key: 'low', severity: 'critical', title: `${name}: UPS battery low`, detail: u.runtimeMin != null ? `${u.runtimeMin} min left` : '' });
  else if (u.onBattery) alerts.push({ key: 'battery', severity: 'warning', title: `${name}: UPS on battery`, detail: u.charge != null ? `${u.charge} % charged` : '' });
  if (u.replaceBattery) alerts.push({ key: 'replace', severity: 'warning', title: `${name}: replace the UPS battery`, detail: '' });
  return {
    stats: [
      stat('Charge', u.charge, '%'),
      stat('Runtime', u.runtimeMin, 'min'),
      stat('Load', u.loadPct, '%'),
      stat('Power from', u.source),
      stat('Output', u.outputW, 'W'),
      stat('Input', u.inputV != null ? `${u.inputV} V` : null),
    ],
    alerts,
  };
}

// Tailscale's API (on the internet): the whole tailnet, read with a read-only API access token
const TAILSCALE_API = process.env.TAILSCALE_API_URL || 'https://api.tailscale.com'; // overridable for the tests
async function tailscaleStats(x) {
  const tailnet = String(x.options.tailnet || '-').trim() || '-';
  if (!/^[A-Za-z0-9._@-]{1,100}$/.test(tailnet)) throw new UserError('Invalid tailnet name');
  const r = await connRequest({ url: TAILSCALE_API, tlsMode: 'verify' }, `/api/v2/tailnet/${encodeURIComponent(tailnet)}/devices?fields=all`, { headers: { Authorization: `Bearer ${x.secret}`, Accept: 'application/json' }, full: true });
  if (r.status === 401 || r.status === 403) throw Object.assign(new UserError(`HTTP ${r.status} (the API access token is wrong or expired)`), { status: r.status });
  if (r.status < 200 || r.status >= 300 || !r.json) throw new UserError(`HTTP ${r.status}`);
  const now = Date.now();
  const devices = Array.isArray(r.json.devices) ? r.json.devices : [];
  const online = (d) => d.connectedToControl === true || (d.connectedToControl === undefined && Date.parse(d.lastSeen) > now - 5 * 60000);
  const expiry = (d) => (d.keyExpiryDisabled || !d.expires || d.expires.startsWith('0001') ? null : Date.parse(d.expires));
  const soon = devices.filter((d) => expiry(d) !== null && expiry(d) - now < 14 * 86400000);
  const name = (d) => String(d.hostname || d.name || '?').split('.')[0];
  const expired = soon.filter((d) => expiry(d) <= now);
  const alerts = [];
  if (expired.length) alerts.push({ key: 'expired', severity: 'critical', title: `Tailscale: ${expired.length} device key${expired.length === 1 ? ' has' : 's have'} expired`, detail: expired.map(name).slice(0, 8).join(', ') });
  if (soon.length > expired.length) {
    const s2 = soon.filter((d) => !expired.includes(d));
    alerts.push({ key: 'expiring', severity: 'warning', title: `Tailscale: ${s2.length} device key${s2.length === 1 ? '' : 's'} expire within 14 days`, detail: s2.map(name).slice(0, 8).join(', ') });
  }
  return {
    stats: [
      stat('Online', devices.filter(online).length),
      stat('Devices', devices.length),
      stat('Expiring keys', soon.length),
      stat('Updates', devices.filter((d) => d.updateAvailable).length),
      stat('Offline', devices.filter((d) => !online(d)).length),
    ],
    alerts,
  };
}

async function mediaStats(x, headers) {
  const H = { headers };
  const [c, sessions] = await Promise.all([x.get('/Items/Counts', H), x.get('/Sessions', H)]);
  return [stat('Movies', c.MovieCount), stat('Series', c.SeriesCount), stat('Episodes', c.EpisodeCount), stat('Streaming', sessions.filter((s) => s.NowPlayingItem).length)];
}

// Each integration: label, what it needs, and fetch(x) -> up to 4 stats.
const INTEGRATIONS = {
  // --- Media ---
  jellyfin: {
    label: 'Jellyfin', group: 'Media', secret: 'API key', icon: 'jellyfin',
    // Jellyfin 10.11+ turns off the old X-Emby-Token header by default; this header works on all versions
    async fetch(x) {
      const key = x.secret.trim();
      if (/["\\\s]/.test(key)) throw new UserError('The API key has characters Jellyfin keys never have: copy it again from Dashboard → API keys');
      return mediaStats(x, { Authorization: `MediaBrowser Token="${key}"` });
    },
  },
  emby: {
    label: 'Emby', group: 'Media', secret: 'API key', icon: 'emby',
    async fetch(x) {
      return mediaStats(x, { 'X-Emby-Token': x.secret });
    },
  },
  plex: {
    label: 'Plex', group: 'Media', secret: 'Plex token', icon: 'plex',
    async fetch(x) {
      const H = { headers: { 'X-Plex-Token': x.secret, Accept: 'application/json' } };
      const [sessions, sections] = await Promise.all([x.get('/status/sessions', H), x.get('/library/sections', H)]);
      const dirs = sections.MediaContainer?.Directory || [];
      const size = async (type) => {
        let n = 0;
        for (const d of dirs.filter((y) => y.type === type)) {
          const r = await x.get(`/library/sections/${encodeURIComponent(d.key)}/all?X-Plex-Container-Start=0&X-Plex-Container-Size=0`, H);
          n += r.MediaContainer?.totalSize ?? r.MediaContainer?.size ?? 0;
        }
        return n;
      };
      return [stat('Streams', sessions.MediaContainer?.size ?? 0), stat('Movies', await size('movie')), stat('TV shows', await size('show')), stat('Libraries', dirs.length)];
    },
  },
  tautulli: {
    label: 'Tautulli', group: 'Media', secret: 'API key', icon: 'tautulli',
    async fetch(x) {
      const r = await x.get(`/api/v2?apikey=${encodeURIComponent(x.secret)}&cmd=get_activity`);
      const d = r.response?.data || {};
      return [stat('Streams', Number(d.stream_count) || 0), stat('Transcoding', Number(d.stream_count_transcode) || 0), stat('Bandwidth', (Number(d.total_bandwidth) || 0) * 1000, 'bps')];
    },
  },
  sonarr: {
    label: 'Sonarr', group: 'Media', secret: 'API key', icon: 'sonarr',
    async fetch(x) {
      const H = { headers: { 'X-Api-Key': x.secret } };
      const [series, wanted, queue] = await Promise.all([x.get('/api/v3/series', H), x.get('/api/v3/wanted/missing?pageSize=1', H), x.get('/api/v3/queue?pageSize=1', H)]);
      return [stat('Series', count(series)), stat('Wanted', total(wanted)), stat('Queued', total(queue))];
    },
  },
  radarr: {
    label: 'Radarr', group: 'Media', secret: 'API key', icon: 'radarr',
    async fetch(x) {
      const H = { headers: { 'X-Api-Key': x.secret } };
      const [movies, wanted, queue] = await Promise.all([x.get('/api/v3/movie', H), x.get('/api/v3/wanted/missing?pageSize=1', H), x.get('/api/v3/queue?pageSize=1', H)]);
      return [stat('Movies', count(movies)), stat('On disk', Array.isArray(movies) ? movies.filter((m) => m.hasFile).length : null), stat('Wanted', total(wanted)), stat('Queued', total(queue))];
    },
  },
  lidarr: {
    label: 'Lidarr', group: 'Media', secret: 'API key', icon: 'lidarr',
    async fetch(x) {
      const H = { headers: { 'X-Api-Key': x.secret } };
      const [artists, wanted, queue] = await Promise.all([x.get('/api/v1/artist', H), x.get('/api/v1/wanted/missing?pageSize=1', H), x.get('/api/v1/queue?pageSize=1', H)]);
      return [stat('Artists', count(artists)), stat('Wanted', total(wanted)), stat('Queued', total(queue))];
    },
  },
  prowlarr: {
    label: 'Prowlarr', group: 'Media', secret: 'API key', icon: 'prowlarr',
    async fetch(x) {
      const H = { headers: { 'X-Api-Key': x.secret } };
      const [indexers, st] = await Promise.all([x.get('/api/v1/indexer', H), x.get('/api/v1/indexerstats', H)]);
      const rows = st.indexers || [];
      const sum = (k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      return [stat('Indexers', Array.isArray(indexers) ? indexers.filter((i) => i.enable).length : null), stat('Grabs', sum('numberOfGrabs')), stat('Queries', sum('numberOfQueries')), stat('Failed', sum('numberOfFailedQueries'))];
    },
  },
  bazarr: {
    label: 'Bazarr', group: 'Media', secret: 'API key', icon: 'bazarr',
    async fetch(x) {
      const H = { headers: { 'X-API-KEY': x.secret } };
      const [ep, mv] = await Promise.all([x.get('/api/episodes/wanted?start=0&length=1', H), x.get('/api/movies/wanted?start=0&length=1', H)]);
      return [stat('Missing episodes', ep.total ?? null), stat('Missing movies', mv.total ?? null)];
    },
  },
  overseerr: {
    label: 'Seerr / Overseerr / Jellyseerr', group: 'Media', secret: 'API key', icon: 'overseerr',
    async fetch(x) {
      const c = await x.get('/api/v1/request/count', { headers: { 'X-Api-Key': x.secret } });
      return [stat('Pending', c.pending), stat('Processing', c.processing), stat('Approved', c.approved), stat('Available', c.available)];
    },
  },
  qbittorrent: {
    label: 'qBittorrent', group: 'Media', user: 'Username', secret: 'Password', icon: 'qbittorrent',
    async fetch(x) {
      const origin = parseServiceUrl(x.svc.connection.url).href;
      return withSession(x, async () => {
        const r = await x.req('POST', '/api/v2/auth/login', { form: { username: x.username, password: x.secret }, headers: { Referer: origin, Origin: origin } });
        // "SID" before qBittorrent 5.x; newer versions may use "QBT_SID_<port>"
        const sid = [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).find((c) => /^(SID|QBT_SID[\w-]*)=/.test(c));
        if (!sid || /fail/i.test(r.text || '')) throw Object.assign(new UserError('qBittorrent login failed'), { status: 401 });
        return sid;
      }, async (sid) => {
        const H = { headers: { Cookie: sid, Referer: origin, Origin: origin } };
        const [info, torrents] = await Promise.all([x.get('/api/v2/transfer/info', H), x.get('/api/v2/torrents/info', H)]);
        const states = (Array.isArray(torrents) ? torrents : []).map((t) => t.state);
        return [stat('Download', info.dl_info_speed, 'B/s'), stat('Upload', info.up_info_speed, 'B/s'),
          stat('Leeching', states.filter((y) => ['downloading', 'stalledDL', 'metaDL', 'forcedDL'].includes(y)).length),
          stat('Seeding', states.filter((y) => ['uploading', 'stalledUP', 'forcedUP'].includes(y)).length)]; // paused/queued not counted
      });
    },
  },
  transmission: {
    label: 'Transmission', group: 'Media', user: 'Username (optional)', secret: 'Password (optional)', optionalSecret: true, icon: 'transmission',
    async fetch(x) {
      const auth = x.username ? x.basic() : {};
      const call = (sid) => x.req('POST', '/transmission/rpc', { body: { method: 'session-stats' }, headers: { ...auth, ...(sid ? { 'X-Transmission-Session-Id': sid } : {}) }, okStatus: (st) => st === 200 || st === 409 });
      let r = await call(null);
      if (r.status === 409) r = await call(r.headers['x-transmission-session-id']);
      const a = r.json?.arguments || {};
      return [stat('Download', a.downloadSpeed, 'B/s'), stat('Upload', a.uploadSpeed, 'B/s'), stat('Active', a.activeTorrentCount), stat('Torrents', a.torrentCount)];
    },
  },
  sabnzbd: {
    label: 'SABnzbd', group: 'Media', secret: 'API key', icon: 'sabnzbd',
    async fetch(x) {
      const r = await x.get(`/api?mode=queue&output=json&apikey=${encodeURIComponent(x.secret)}`);
      const q = r.queue || {};
      return [stat('Speed', (Number(q.kbpersec) || 0) * 1024, 'B/s'), stat('Queue', Number(q.noofslots) || 0), stat('Time left', q.timeleft || '0:00:00')];
    },
  },

  // --- Network & DNS ---
  pihole: {
    label: 'Pi-hole', group: 'Network', secret: 'Password (v6) or API token (v5)', icon: 'pi-hole',
    async fetch(x) {
      // Pi-hole v6: session API (sessions are reused; v6 limits concurrent sessions)
      try {
        return await withSession(x, piholeLogin(x), async (sid) => {
          const s = await x.get('/api/stats/summary', { headers: { 'X-FTL-SID': sid } });
          return [stat('Queries', s.queries?.total), stat('Blocked', s.queries?.blocked), stat('Block rate', s.queries?.percent_blocked, '%'), stat('On blocklist', s.gravity?.domains_being_blocked)];
        });
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      const s = await x.get(`/admin/api.php?summaryRaw&auth=${encodeURIComponent(x.secret)}`); // v5
      return [stat('Queries', s.dns_queries_today), stat('Blocked', s.ads_blocked_today), stat('Block rate', s.ads_percentage_today, '%'), stat('On blocklist', s.domains_being_blocked)];
    },
  },
  adguard: {
    label: 'AdGuard Home', group: 'Network', user: 'Username', secret: 'Password', icon: 'adguard-home',
    async fetch(x) {
      const s = await x.get('/control/stats', { headers: x.basic() });
      const q = s.num_dns_queries || 0;
      return [stat('Queries', q), stat('Blocked', s.num_blocked_filtering), stat('Block rate', q ? (100 * (s.num_blocked_filtering || 0)) / q : 0, '%'), stat('Latency', (s.avg_processing_time || 0) * 1000, 'ms')];
    },
  },
  npm: {
    label: 'Nginx Proxy Manager', group: 'Network', user: 'E-mail', secret: 'Password', icon: 'nginx-proxy-manager',
    async fetch(x) {
      return withSession(x, async () => {
        const r = await x.post('/api/tokens', { identity: x.username, secret: x.secret });
        if (!r.token) throw Object.assign(new UserError('Login failed'), { status: 401 });
        return r.token;
      }, async (token) => {
        const hosts = await x.get('/api/nginx/proxy-hosts', { headers: { Authorization: `Bearer ${token}` } });
        const list = Array.isArray(hosts) ? hosts : [];
        return [stat('Enabled', list.filter((h) => h.enabled).length), stat('Disabled', list.filter((h) => !h.enabled).length), stat('Total', list.length)];
      });
    },
  },
  traefik: {
    label: 'Traefik', group: 'Network', user: 'Username (optional)', secret: 'Password (optional)', optionalSecret: true, icon: 'traefik',
    async fetch(x) {
      const o = await x.get('/api/overview', { headers: x.username ? x.basic() : {} });
      return [stat('Routers', o.http?.routers?.total), stat('Services', o.http?.services?.total), stat('Middleware', o.http?.middlewares?.total), stat('Errors', (o.http?.routers?.errors || 0) + (o.http?.services?.errors || 0))];
    },
  },

  // --- Home & productivity ---
  homeassistant: {
    label: 'Home Assistant', group: 'Home', secret: 'Long-lived access token', icon: 'home-assistant',
    async fetch(x) {
      const states = await x.get('/api/states', { headers: { Authorization: `Bearer ${x.secret}` } });
      const list = Array.isArray(states) ? states : [];
      const on = (prefix) => list.filter((e) => e.entity_id.startsWith(prefix) && e.state === 'on').length;
      return [stat('People home', list.filter((e) => e.entity_id.startsWith('person.') && e.state === 'home').length), stat('Lights on', on('light.')), stat('Switches on', on('switch.')), stat('Entities', list.length)];
    },
  },
  nextcloud: {
    label: 'Nextcloud', group: 'Home', user: 'Username (empty = serverinfo token)', secret: 'App password or serverinfo token', icon: 'nextcloud',
    async fetch(x) {
      const headers = { 'OCS-APIRequest': 'true', ...(x.username ? x.basic() : { 'NC-Token': x.secret }) };
      const r = await x.get('/ocs/v2.php/apps/serverinfo/api/v1/info?format=json', { headers });
      const d = r.ocs?.data || {};
      return [stat('Active users (24 h)', d.activeUsers?.last24hours), stat('Files', d.nextcloud?.storage?.num_files), stat('Free space', d.nextcloud?.system?.freespace, 'B'), stat('CPU load', d.nextcloud?.system?.cpuload?.[0])];
    },
  },
  immich: {
    label: 'Immich', group: 'Home', secret: 'API key', icon: 'immich',
    async fetch(x) {
      const H = { headers: { 'x-api-key': x.secret } };
      let s;
      try {
        s = await x.get('/api/server/statistics', H);
      } catch (e) {
        if (e.status !== 404) throw e;
        s = await x.get('/api/server-info/statistics', H); // older versions
      }
      return [stat('Photos', s.photos), stat('Videos', s.videos), stat('Storage', s.usage, 'B'), stat('Users', s.usageByUser?.length)];
    },
  },
  paperless: {
    label: 'Paperless-ngx', group: 'Home', secret: 'API token', icon: 'paperless-ngx',
    async fetch(x) {
      const s = await x.get('/api/statistics/', { headers: { Authorization: `Token ${x.secret}` } });
      return [stat('Documents', s.documents_total), stat('Inbox', s.documents_inbox)];
    },
  },

  // --- Monitoring & admin ---
  uptimekuma: {
    label: 'Uptime Kuma', group: 'Monitoring', secret: null, icon: 'uptime-kuma', options: [{ key: 'slug', label: 'Status page slug', required: true, placeholder: 'e.g. homelab' }],
    async fetch(x) {
      const slug = encodeURIComponent(x.options.slug || '');
      const hb = await x.get(`/api/status-page/heartbeat/${slug}`);
      const last = Object.values(hb.heartbeatList || {}).map((beats) => beats[beats.length - 1]).filter(Boolean);
      const ratios = Object.entries(hb.uptimeList || {}).filter(([k]) => k.endsWith('_24')).map(([, v]) => v);
      const avg = ratios.length ? (100 * ratios.reduce((a, b) => a + b, 0)) / ratios.length : null;
      return [stat('Up', last.filter((b) => b.status === 1).length), stat('Down', last.filter((b) => b.status === 0).length), stat('Uptime 24 h', avg, '%')];
    },
  },
  grafana: {
    label: 'Grafana', group: 'Monitoring', user: 'Username (empty = API token)', secret: 'Password or service account token', icon: 'grafana',
    async fetch(x) {
      const s = await x.get('/api/admin/stats', { headers: x.username ? x.basic() : { Authorization: `Bearer ${x.secret}` } });
      return [stat('Dashboards', s.dashboards), stat('Data sources', s.datasources), stat('Alert rules', s.alerts), stat('Users', s.users)];
    },
  },
  portainer: {
    label: 'Portainer', group: 'Monitoring', secret: 'Access token', icon: 'portainer', options: [{ key: 'env', label: 'Environment ID', placeholder: 'empty = first' }],
    async fetch(x) {
      const H = { headers: { 'X-API-Key': x.secret } };
      let env = String(x.options.env || '').trim();
      if (!env) env = String((await x.get('/api/endpoints', H))[0]?.Id ?? '1');
      if (!/^\d+$/.test(env)) throw new UserError('Environment ID must be a number');
      const containers = await x.get(`/api/endpoints/${env}/docker/containers/json?all=1`, H);
      const list = Array.isArray(containers) ? containers : [];
      return [stat('Running', list.filter((c) => c.State === 'running').length), stat('Stopped', list.filter((c) => c.State !== 'running').length), stat('Total', list.length)];
    },
  },
  speedtest: {
    label: 'Speedtest Tracker', group: 'Monitoring', secret: 'API token (v1 API; empty for old versions)', optionalSecret: true, icon: 'speedtest-tracker',
    async fetch(x) {
      const r = x.secret
        ? await x.get('/api/v1/results/latest', { headers: { Authorization: `Bearer ${x.secret}`, Accept: 'application/json' } })
        : await x.get('/api/speedtest/latest');
      const d = r.data || {};
      const mbps = (bits, legacy) => (bits != null ? bits / 1e6 : legacy != null ? Number(legacy) : null);
      return [stat('Download', mbps(d.download_bits, d.download), 'Mbps'), stat('Upload', mbps(d.upload_bits, d.upload), 'Mbps'), stat('Ping', Number(d.ping), 'ms')];
    },
  },
  prometheus: {
    label: 'Prometheus', group: 'Monitoring', secret: null, icon: 'prometheus',
    async fetch(x) {
      const r = await x.get('/api/v1/targets?state=active');
      const t = r.data?.activeTargets || [];
      return [stat('Targets up', t.filter((y) => y.health === 'up').length), stat('Down', t.filter((y) => y.health !== 'up').length)];
    },
  },
  authentik: {
    label: 'authentik', group: 'Monitoring', secret: 'API token', icon: 'authentik',
    async fetch(x) {
      const H = { headers: { Authorization: `Bearer ${x.secret}` } };
      const since = new Date(Date.now() - 86400000).toISOString();
      const [users, logins, failed] = await Promise.all([
        x.get('/api/v3/core/users/?page_size=1', H),
        x.get(`/api/v3/events/events/?action=login&page_size=1&created__gt=${encodeURIComponent(since)}`, H),
        x.get(`/api/v3/events/events/?action=login_failed&page_size=1&created__gt=${encodeURIComponent(since)}`, H),
      ]);
      return [stat('Users', users.pagination?.count), stat('Logins (24 h)', logins.pagination?.count), stat('Failed (24 h)', failed.pagination?.count)];
    },
  },

  // --- Infrastructure: from a device the dashboard reads, or the card's own login ---
  truenas: {
    label: 'TrueNAS', group: 'Infrastructure', user: 'Username (TrueNAS 25.04 and newer)', secret: 'API key', icon: 'truenas', fromDevice: ['truenas'],
    stats: truenasStats,
    async fetch(x) {
      return truenasStats(await collectTruenas(ownHost(x, 'truenas'), x.secret));
    },
  },
  synology: {
    label: 'Synology DSM', group: 'Infrastructure', user: 'Username', secret: 'Password', icon: 'synology', fromDevice: ['synology'],
    stats: synologyStats,
    async fetch(x) {
      return synologyStats(await dsmCollect(x));
    },
  },
  unifi: {
    label: 'UniFi Network', group: 'Infrastructure', user: 'Username (a local View Only account)', secret: 'Password', icon: 'unifi', fromDevice: ['unifi'],
    stats: unifiStats,
    async fetch(x) {
      return unifiStats(await collectUnifi(ownHost(x, 'unifi'), x.secret));
    },
  },
  proxmox: {
    label: 'Proxmox VE', group: 'Infrastructure', user: 'API token ID (e.g. dashboard@pve!monitor)', secret: 'Token secret', icon: 'proxmox', fromDevice: ['proxmox'],
    stats: proxmoxStats,
    async fetch(x) {
      if (!/^[^\s@!=]+@[^\s@!=]+![A-Za-z][A-Za-z0-9._-]*$/.test(x.username)) throw new UserError('Enter the full API token ID, e.g. dashboard@pve!monitor');
      return proxmoxStats(await collectProxmox(ownHost(x, 'proxmox'), x.secret));
    },
  },
  ups: {
    label: 'UPS (NUT)', group: 'Infrastructure', secret: null, icon: 'nut', fromDevice: ['nut', 'snmp'], noUrl: true,
    options: [
      { key: 'address', label: 'NUT server (host or IP, :port optional)', placeholder: '10.0.0.5:3493', own: true, required: true },
      { key: 'ups', label: 'UPS name (from ups.conf)', placeholder: 'ups', own: true, required: true },
    ],
    stats: (d, name) => upsStats(d.ups, name),
    async fetch(x) {
      const ups = String(x.options.ups || '').trim();
      if (!NUT_NAME.test(ups)) throw new UserError('Enter the UPS name from ups.conf (letters, digits, . _ -)');
      const d = await collectNut({ address: normalizeAddress(x.options.address, 'nut'), username: ups });
      return upsStats(d.ups, x.svc.name);
    },
  },
  peanut: {
    label: 'PeaNUT', group: 'Infrastructure', user: 'Username (empty if PeaNUT has no login)', secret: 'Password', optionalSecret: true, icon: 'peanut',
    options: [{ key: 'ups', label: 'UPS name', placeholder: 'ups', required: true }],
    async fetch(x) {
      const ups = String(x.options.ups || '').trim();
      if (!NUT_NAME.test(ups)) throw new UserError('Enter the UPS name (letters, digits, . _ -)');
      const vars = await x.get(`/api/v1/devices/${encodeURIComponent(ups)}`, { headers: x.username ? x.basic() : {} });
      if (!vars || typeof vars !== 'object' || Array.isArray(vars)) throw new UserError('Unexpected answer from PeaNUT');
      return upsStats(nutFromVars(Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, typeof v === 'object' && v !== null ? String(v.value ?? '') : String(v)]))).ups, x.svc.name);
    },
  },
  tailscale: {
    label: 'Tailscale', group: 'Infrastructure', secret: 'API access token', icon: 'tailscale', noUrl: true,
    options: [{ key: 'tailnet', label: 'Tailnet', placeholder: 'empty = the token’s own tailnet' }],
    fetch: tailscaleStats,
  },

  // --- Anything with a JSON API ---
  customapi: {
    label: 'Custom JSON API', group: 'Other', secret: 'Header value (optional)', optionalSecret: true, icon: null,
    options: [
      { key: 'path', label: 'Path', placeholder: '/api/stats' },
      { key: 'header', label: 'Auth header name (optional)', placeholder: 'X-Api-Key' },
      { key: 'fields', label: 'Fields: one per line, "Label = json.path"', multiline: true, required: true, placeholder: 'Users = data.users\nUptime = stats.uptime' },
    ],
    async fetch(x) {
      const p = String(x.options.path || '/');
      if (!p.startsWith('/') || /\s/.test(p)) throw new UserError('Path must start with /');
      const header = String(x.options.header || '').trim();
      if (header && !/^[A-Za-z0-9-]{1,64}$/.test(header)) throw new UserError('Invalid header name');
      const data = await x.get(p, { headers: header && x.secret ? { [header]: x.secret } : {} });
      return String(x.options.fields || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4).map((line) => {
        const [label, expr = ''] = line.split('=').map((v) => v.trim());
        const value = expr.split('.').filter(Boolean).reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), data);
        return stat(label.slice(0, 30), typeof value === 'number' || typeof value === 'string' ? value : value === undefined ? null : JSON.stringify(value).slice(0, 40));
      });
    },
  },
};

// What the admin form needs to know about each integration (no code)
// The numbers a card shows unless you pick others: first the ones that say something is waiting for you
const DEFAULT_FIELDS = {
  jellyfin: ['Streaming', 'Movies', 'Series'], emby: ['Streaming', 'Movies', 'Series'], plex: ['Streams', 'Movies', 'TV shows'],
  tautulli: ['Streams', 'Transcoding', 'Bandwidth'], sonarr: ['Wanted', 'Queued', 'Series'], radarr: ['Wanted', 'Queued', 'Movies'],
  lidarr: ['Wanted', 'Queued', 'Artists'], prowlarr: ['Failed', 'Grabs', 'Indexers'], bazarr: ['Missing episodes', 'Missing movies'],
  overseerr: ['Pending', 'Processing', 'Available'], qbittorrent: ['Download', 'Upload', 'Leeching'], transmission: ['Download', 'Active', 'Torrents'],
  sabnzbd: ['Speed', 'Queue', 'Time left'], pihole: ['Queries', 'Blocked', 'Block rate'], adguard: ['Queries', 'Blocked', 'Block rate'],
  npm: ['Enabled', 'Disabled'], traefik: ['Routers', 'Services', 'Errors'], homeassistant: ['People home', 'Lights on', 'Switches on'],
  nextcloud: ['Active users (24 h)', 'Files', 'Free space'], immich: ['Photos', 'Videos', 'Storage'], paperless: ['Inbox', 'Documents'],
  uptimekuma: ['Up', 'Down', 'Uptime 24 h'], grafana: ['Dashboards', 'Alert rules'], portainer: ['Running', 'Stopped'],
  speedtest: ['Download', 'Upload', 'Ping'], prometheus: ['Targets up', 'Down'], authentik: ['Logins (24 h)', 'Failed (24 h)', 'Users'],
  proxmox: ['VMs running', 'CPU', 'Memory'],
  truenas: ['Alerts', 'Unhealthy pools', 'Used'], synology: ['Volume used', 'CPU', 'Memory'], unifi: ['Clients', 'WAN', 'Devices offline'],
  ups: ['Charge', 'Runtime', 'Load'], peanut: ['Charge', 'Runtime', 'Load'], tailscale: ['Online', 'Expiring keys', 'Updates'],
};
const MAX_FIELDS = 4;

// The integration's own order; the ones you picked, or the defaults
function shownStats(svc, stats) {
  if (!stats) return null;
  const want = svc.integration?.fields?.length ? svc.integration.fields : DEFAULT_FIELDS[svc.integration?.type];
  return (want ? stats.filter((x) => want.includes(x.label)) : stats).slice(0, MAX_FIELDS);
}

function integrationDefs() {
  return Object.fromEntries(Object.entries(INTEGRATIONS).map(([k, v]) => [k, {
    label: v.label, group: v.group, user: v.user || null, secret: v.secret, optionalSecret: Boolean(v.optionalSecret), icon: v.icon, options: v.options || [], fields: DEFAULT_FIELDS[k] || null,
    fromDevice: v.fromDevice || null, noUrl: Boolean(v.noUrl),
  }]));
}

const serviceResults = new Map(); // service id -> { check, stats, error, updatedAt }

// Up or down: the connection URL answers (any HTTP status below 500), or with a status check of
// its own, a ping or a TCP connection. An https:// URL also tells when its certificate expires.
async function checkService(svc) {
  const mon = svc.monitor;
  const t0 = Date.now();
  const down = (via, e, fallback) => ({ up: false, via, code: null, ms: null, error: e instanceof UserError ? e.message : fallback });
  if (mon?.type === 'ping') {
    try {
      const r = await pingHost(splitAddress(mon.host).host);
      return { up: true, via: 'ping', ms: r.ms, loss: r.loss };
    } catch (e) {
      return down('ping', e, 'No reply to ping');
    }
  }
  if (mon?.type === 'tcp') {
    try {
      (await plainConnect(splitAddress(mon.host).host, mon.port, 5000)).destroy();
      return { up: true, via: 'tcp', port: mon.port, ms: Date.now() - t0 };
    } catch (e) {
      return { ...down('tcp', e, 'Unreachable'), port: mon.port };
    }
  }
  if (mon?.type === 'dns') return dnsCheck(mon);
  if (!svc.connection?.url) return null;
  const cert = certExpiry(svc).catch(() => null);
  const opts = mon?.type === 'http' ? mon : {};
  const body = Boolean(opts.contains || opts.jsonPath); // the page itself is only read when it's needed
  try {
    const r = await connRequest(svc.connection, opts.path || '/', { method: 'GET', headOnly: !body, full: true, timeoutMs: 8000, maxBytes: 1 << 20 });
    let up = opts.okStatus === 'success' ? r.status >= 200 && r.status < 400 : r.status < 500;
    let why = null;
    if (up && opts.contains && !String(r.text || '').includes(opts.contains)) [up, why] = [false, `The answer doesn't contain "${opts.contains.slice(0, 60)}"`];
    if (up && opts.jsonPath) {
      const v = jsonAt(r.json, opts.jsonPath);
      if (v === undefined) [up, why] = [false, `No ${opts.jsonPath} in the answer`];
      else if (opts.jsonEquals !== '' && String(v) !== opts.jsonEquals) [up, why] = [false, `${opts.jsonPath} is ${String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 60)}, expected ${opts.jsonEquals.slice(0, 60)}`];
    }
    return { up, via: 'http', code: r.status, ms: Date.now() - t0, cert: await cert, ...(why ? { error: why } : {}) };
  } catch (e) {
    return { ...down('http', e, 'Unreachable'), cert: await cert };
  }
}

// A value in a JSON answer: "status", "data.health", "items[0].state"
function jsonAt(obj, p) {
  let v = obj;
  for (const part of p.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, part)) return undefined;
    v = v[part];
  }
  return v;
}

// DNS: ask that server (a Pi-hole, AdGuard, the router) for a name; up when it answers, and with an
// expected address, when the answer has it
const DNS_ERRORS = { ENOTFOUND: 'No such name', ETIMEOUT: 'The DNS server did not answer', ECONNREFUSED: 'The DNS server refused', ESERVFAIL: 'The DNS server failed (SERVFAIL)', EREFUSED: 'The DNS server refused the question', ENODATA: 'No address for that name' };
async function dnsCheck(mon) {
  const r = new dns.promises.Resolver({ timeout: 3000, tries: 2 });
  r.setServers([mon.server]);
  const t0 = Date.now();
  try {
    const addrs = await r.resolve4(mon.name).catch((e) => (e.code === 'ENODATA' ? r.resolve6(mon.name) : Promise.reject(e)));
    const ms = Date.now() - t0;
    if (mon.expect && !addrs.includes(mon.expect)) return { up: false, via: 'dns', ms: null, error: `${mon.name} is ${addrs.slice(0, 3).join(', ')}, expected ${mon.expect}` };
    return { up: true, via: 'dns', ms, answer: addrs.slice(0, 4) };
  } catch (e) {
    return { up: false, via: 'dns', ms: null, error: DNS_ERRORS[e.code] || 'DNS lookup failed' };
  } finally {
    r.cancel();
  }
}

// When an https:// service's certificate expires, read from a TLS handshake (nothing is sent),
// at most every 6 hours. Self-signed and pinned certificates expire too, so none are skipped.
const certCache = new Map(); // service id -> { href, at, validTo }
async function certExpiry(svc) {
  const u = parseServiceUrl(svc.connection.url);
  if (!u.https) return null;
  const c = certCache.get(svc.id);
  if (c && c.href === u.href && Date.now() - c.at < (c.validTo ? 6 * 3600e3 : 1800e3)) return c.validTo;
  const validTo = await new Promise((resolve) => {
    const sock = tls.connect({ host: u.host, port: u.port, servername: net.isIP(u.host) ? undefined : u.host, rejectUnauthorized: false, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.destroy();
      const t = Date.parse(cert?.valid_to || '');
      resolve(Number.isFinite(t) ? t : null);
    });
    sock.on('error', () => resolve(null));
    sock.on('timeout', () => {
      sock.destroy();
      resolve(null);
    });
  });
  certCache.set(svc.id, { href: u.href, at: Date.now(), validTo });
  return validTo;
}

// A status check of the service's own: { type: 'ping', host }, { type: 'tcp', host, port },
// { type: 'dns', server, name, expect } or { type: 'http', path, contains, jsonPath, jsonEquals,
// okStatus } (the connection URL, with more to check than "it answers"; none of that = null)
const JSON_PATH = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+|\[\d{1,4}\])*$/;
const DNS_NAME = /^(?=.{1,253}$)([A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.?$/;
function validateMonitor(m) {
  if (m?.type === 'http') {
    const path = str(m.path, 200, 'Path');
    if (path && !/^\/[\x21-\x7e]*$/.test(path)) throw new UserError('Path: starts with / and has no spaces');
    const contains = str(m.contains, 200, 'Must contain');
    const jsonPath = str(m.jsonPath, 100, 'JSON value');
    if (jsonPath && !JSON_PATH.test(jsonPath)) throw new UserError('JSON value: a path like status or data.health or items[0].state');
    const jsonEquals = jsonPath ? str(m.jsonEquals, 200, 'Equals') : '';
    const okStatus = m.okStatus === 'success' ? 'success' : 'any';
    if (!path && !contains && !jsonPath && okStatus === 'any') return null; // the plain check
    return { type: 'http', path, contains, jsonPath, jsonEquals, okStatus };
  }
  if (m?.type === 'dns') {
    const server = str(m.server, 52, 'DNS server', { required: true });
    // an IP address, with a port if it isn't 53: 10.0.0.53, 10.0.0.53:5353, [fd00::53]:53
    const sm = /^(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+))(?::(\d{1,5}))?$/.exec(server) || (net.isIPv6(server) ? [server, server] : null);
    if (!sm || !net.isIP(sm[1] || sm[2]) || (sm[3] && !(Number(sm[3]) >= 1 && Number(sm[3]) <= 65535))) throw new UserError('DNS server: an IP address, e.g. your Pi-hole');
    const name = str(m.name, 253, 'Name to look up', { required: true });
    if (!DNS_NAME.test(name)) throw new UserError('Name to look up: a host name, e.g. google.com');
    const expect = str(m.expect, 45, 'Expected address');
    if (expect && !net.isIP(expect)) throw new UserError('Expected address: an IP address, or empty');
    return { type: 'dns', server, name, expect };
  }
  if (m?.type !== 'ping' && m?.type !== 'tcp') return null;
  const host = normalizeAddress(m.host, 'ping');
  return m.type === 'ping' ? { type: 'ping', host } : { type: 'tcp', host, port: num(m.port, 1, 65535, 'Port', { int: true }) };
}
// The same for a check that comes from a file (a backup): a valid one or none
function safeMonitor(m) {
  try {
    return validateMonitor(m);
  } catch {
    return null;
  }
}

// The device connection a card reads its numbers from, if it is set to one
function sourceHost(svc) {
  const def = svc.integration && INTEGRATIONS[svc.integration.type];
  const id = svc.integration?.options?.device;
  return def?.fromDevice && id ? config.hosts.find((h) => h.id === id && def.fromDevice.includes(h.type)) || null : null;
}

// fetch() returns the stats, or { stats, alerts } where alerts are shown under "Needs you"
async function runIntegration(svc, plainSecret = null) {
  const def = svc.integration && INTEGRATIONS[svc.integration.type];
  if (!def) return { stats: null, error: null };
  let secret = plainSecret;
  try {
    let out;
    if (def.fromDevice && svc.integration.options?.device) {
      // the numbers the device already collected: no login of its own
      const h = sourceHost(svc);
      if (!h) throw new UserError('The device this card reads from was removed; pick another in Admin → Services');
      const r = results.get(h.id);
      if (!r?.data) throw new UserError(r && !r.ok ? r.error : 'Waiting for the device’s first reading');
      out = def.stats(r.data, svc.name);
      if (!r.ok) return { ...(Array.isArray(out) ? { stats: out } : out), error: `${r.error} (showing the last known numbers)` };
    } else {
      if (!secret && svc.secret) secret = decryptSecret(serviceSecretHost(svc));
      if (def.secret && !def.optionalSecret && !secret) throw new UserError('No credentials set; enter them in Admin → Services');
      out = await withTimeout(def.fetch(integrationCtx(svc, secret || '')), 20000, 'Integration');
    }
    const { stats, alerts = [] } = Array.isArray(out) ? { stats: out } : out;
    return { stats: stats.slice(0, 12), alerts: alerts.slice(0, 5), error: null };
  } catch (e) {
    return { stats: null, error: safeErrorMessage(e, secret) };
  }
}

// The secret is bound to the service and its connection (AAD), like device secrets.
function serviceIdentity(svc) {
  return { id: svc.id, type: `svc:${svc.integration?.type || ''}`, address: svc.connection?.url || '', username: svc.integration?.username || '', tlsMode: svc.connection?.tlsMode || '', fingerprint: svc.connection?.fingerprint || '' };
}
// What encryptSecret/decryptSecret take: the identity plus the stored ciphertext
function serviceSecretHost(svc) {
  return { ...serviceIdentity(svc), secret: svc.secret };
}

async function pollService(svc) {
  const [check, integ] = await Promise.all([checkService(svc), runIntegration(svc)]);
  if (config.services.find((x) => x.id === svc.id) !== svc) return;
  const prev = serviceResults.get(svc.id);
  if (check?.up && check.ms != null) histRecord(`svc:${svc.id}:ms`, check.ms, Date.now());
  // uptime: 1 up, 0 down; time in a maintenance window doesn't count either way
  if (check && !inMaintenance({ serviceId: svc.id })) histRecord(`upsvc:${svc.id}`, check.up ? 1 : 0, Date.now());
  serviceResults.set(svc.id, {
    check,
    stats: integ.stats ?? (integ.error ? prev?.stats ?? null : null),
    alerts: integ.alerts ?? (integ.error ? prev?.alerts ?? [] : []),
    error: integ.error,
    updatedAt: Date.now(),
  });
  alertsSoon();
}

function forgetService(id) {
  certCache.delete(id);
  serviceResults.delete(id);
  for (const k of unifiSessions.keys()) if (k.startsWith(`svc-${id}|`)) unifiSessions.delete(k);
  for (const k of svcSessions.keys()) if (k.startsWith(id + '|')) svcSessions.delete(k);
}

// --- Service configuration ---

const ICON_DIR = path.join(DATA_DIR, 'icons');
const ICON_INDEX_URL = { host: 'cdn.jsdelivr.net:443', path: '/gh/homarr-labs/dashboard-icons/tree.json' };
let iconIndex = { names: null, fetchedAt: 0 };
const iconPreviewCache = new Map(); // name -> sanitized image (memory only)

const validId = (v) => typeof v === 'string' && UUID.test(v);
const str = (v, max, name, { required = false, multiline = false } = {}) => {
  const s = String(v ?? '').trim();
  if (required && !s) throw new UserError(`${name} is required`);
  if (s.length > max) throw new UserError(`${name} is too long (max ${max} characters)`);
  if (multiline ? /[\u0000-\u0008\u000b-\u001f\u007f]/.test(s) : hasControlChars(s)) throw new UserError(`${name} contains invalid characters`);
  return s;
};

function validateLink(v) {
  const s = str(v, 500, 'Link');
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new UserError('Link must be a full URL (https://…)');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new UserError('Link must start with http:// or https://');
  return u.href;
}

// For links that come from a file (config, backup) rather than the form: an http(s) link or nothing
function safeLink(v) {
  try {
    return validateLink(v);
  } catch {
    return '';
  }
}

function validateServiceInput(b) {
  const name = str(b.name, 48, 'Name', { required: true });
  const out = {
    name,
    group: str(b.group, 32, 'Group').replace(/^@+/, '') || 'Services',
    description: str(b.description, 120, 'Description'),
    href: validateLink(b.href),
    deviceId: b.deviceId && config.devices.some((d) => d.id === b.deviceId) ? b.deviceId : null,
    onHome: b.onHome !== false,
    muted: b.muted === true, // no alerts sent for it
    icon: b.icon?.kind === 'file' && config.icons.some((i) => i.id === b.icon.id) ? { kind: 'file', id: b.icon.id } : { kind: 'letter' },
    connection: null,
    monitor: validateMonitor(b.monitor),
    integration: null,
  };
  const url = str(b.connection?.url, 500, 'Connection URL');
  if (url) {
    const u = parseServiceUrl(url);
    const tlsMode = u.https && b.connection?.tlsMode === 'pin' ? 'pin' : 'verify';
    out.connection = { url: u.href, tlsMode, fingerprint: tlsMode === 'pin' ? normalizeFingerprint(b.connection.fingerprint) : '' };
  }
  if (out.monitor?.type === 'http' && !out.connection) throw new UserError('A web page check needs the connection URL');
  const type = b.integration?.type;
  if (type) {
    const def = INTEGRATIONS[type];
    if (!def) throw new UserError('Unknown integration');
    // numbers from a device: no login and no URL of its own (a URL still gives an up/down check)
    const device = def.fromDevice && validId(b.integration.options?.device) ? config.hosts.find((h) => h.id === b.integration.options.device && def.fromDevice.includes(h.type)) : null;
    if (def.fromDevice && b.integration.options?.device && !device) throw new UserError('Pick one of the listed devices');
    if (!out.connection && !device && !def.noUrl) throw new UserError(`${def.label} needs a connection URL`);
    const options = device ? { device: device.id } : {};
    for (const o of def.options || []) {
      if (device && o.own) continue;
      options[o.key] = str(b.integration.options?.[o.key], o.multiline ? 1000 : 200, o.label, { required: o.required, multiline: o.multiline });
    }
    if (type === 'ups' && !device) normalizeAddress(options.address, 'nut');
    const username = def.user && !device ? str(b.integration.username, 128, def.user) : '';
    if (def.user && !device && !/optional|empty|newer/i.test(def.user) && !username) throw new UserError(`${def.user} is required for ${def.label}`);
    // which numbers to show (none chosen = the defaults)
    const fields = Array.isArray(b.integration.fields) ? [...new Set(b.integration.fields.map((f) => str(f, 40, 'Number')).filter(Boolean))] : [];
    if (fields.length > MAX_FIELDS) throw new UserError(`Pick at most ${MAX_FIELDS} numbers`);
    out.integration = { type, username, options, ...(fields.length ? { fields } : {}) };
  }
  return out;
}

// Applies a create/update. A changed connection, integration type or user name without a
// newly entered secret deletes the stored secret (it is never sent anywhere new).
function buildService(old, b) {
  const fields = validateServiceInput(b);
  const next = old ? { ...old, ...fields } : { id: crypto.randomUUID(), ...fields, secret: null, order: Math.max(0, ...config.services.map((x) => x.order || 0)) + 1 };
  const secret = typeof b.secret === 'string' && b.secret.length ? b.secret : null;
  if (secret && (secret.length > 4096 || hasControlChars(secret))) throw new UserError('Invalid secret');
  let note = null;
  const ident = (x) => JSON.stringify(serviceIdentity(x));
  if (!next.integration || next.integration.options?.device) next.secret = null; // a card on a device's numbers has no login
  else if (secret) next.secret = encryptSecret(serviceSecretHost(next), secret);
  else if (old && b.clearSecret === true) next.secret = null;
  else if (old?.secret && ident(old) !== ident(next)) {
    next.secret = null;
    note = 'The URL, integration or user name changed, so the stored secret was deleted. Enter it again.';
  }
  return { svc: next, note };
}

function publicService(svc) {
  return { ...svc, secret: undefined, hasSecret: Boolean(svc.secret) };
}

function iconUrl(icon) {
  return icon?.kind === 'file' ? `/media/icon/${icon.id}` : null;
}

// Services page: groups in the order chosen with Customize, with an optional column count each.
// Hidden services are only listed for the admin. VMs have their own page now; '@vms', the group
// they had here, may still be in a saved layout and is left out.
const VMS_GROUP = '@vms';

function servicesPayload(admin = false, visitor = false) {
  const wins = activeMaintenance();
  const layout = config.servicesLayout || { groups: [], columns: {} };
  const byGroup = new Map();
  const hidden = [];
  for (const svc of [...config.services].sort((a, b) => (a.order || 0) - (b.order || 0))) {
    const r = serviceResults.get(svc.id);
    const card = {
      id: svc.id,
      name: svc.name,
      description: svc.description,
      href: safeLink(svc.href),
      icon: iconUrl(svc.icon),
      device: config.devices.find((d) => d.id === svc.deviceId)?.name || null,
      onHome: svc.onHome !== false,
      integration: svc.integration ? INTEGRATIONS[svc.integration.type]?.label : null,
      check: svc.connection || svc.monitor ? r?.check ?? null : undefined,
      maintenance: Boolean(inMaintenance({ serviceId: svc.id }, wins)),
      stats: shownStats(svc, r?.stats ?? null),
      error: r?.error ?? null,
      updatedAt: r?.updatedAt ?? null,
    };
    if (svc.hidden) {
      if (admin) hidden.push({ ...card, group: svc.group });
      continue;
    }
    if (!byGroup.has(svc.group)) byGroup.set(svc.group, []);
    byGroup.get(svc.group).push(card);
  }
  const keys = layout.groups.filter((k) => byGroup.has(k));
  for (const k of byGroup.keys()) if (!keys.includes(k)) keys.push(k);
  const cols = (key) => (Number.isInteger(layout.columns?.[key]) && layout.columns[key] >= 1 && layout.columns[key] <= 6 ? layout.columns[key] : 0);
  return {
    groups: keys.map((key) => ({ key, name: key, columns: cols(key), services: byGroup.get(key) })),
    vmCount: vmsPayload(visitor)?.items.length ?? null, // a link to the VMs page
    ...(admin ? { hidden } : {}),
    refreshSeconds: config.settings.dashboard.refreshSeconds,
  };
}

// Validates everything first, then applies, so a rejected layout changes nothing
function saveServicesLayout(b) {
  if (!Array.isArray(b.groups) || b.groups.length > 200) throw new UserError('Invalid layout');
  const plan = [];
  for (const g of b.groups) {
    const key = g?.key === VMS_GROUP ? VMS_GROUP : str(g?.key, 32, 'Group name', { required: true });
    if (key !== VMS_GROUP && key.startsWith('@')) throw new UserError('Group names cannot start with @');
    if (plan.some((x) => x.key === key)) throw new UserError(`The group ${key} appears twice`);
    const columns = num(g.columns ?? 0, 0, 6, 'Columns', { int: true });
    const from = key !== VMS_GROUP && typeof g.from === 'string' && g.from !== key ? g.from : null;
    if (key === VMS_GROUP) continue; // from before VMs had their own page
    plan.push({ key, columns, from, ids: !Array.isArray(g.services) ? [] : g.services });
  }
  const placed = new Set();
  let n = 0;
  for (const g of plan) {
    for (const id of g.ids) {
      const svc = config.services.find((x) => x.id === id);
      if (!svc || placed.has(id)) continue;
      placed.add(id);
      Object.assign(svc, { group: g.key, order: ++n });
    }
  }
  // services the layout didn't mention (e.g. hidden ones) keep their group, renamed if it was
  const renamed = new Map(plan.filter((g) => g.from).map((g) => [g.from, g.key]));
  for (const svc of [...config.services].sort((x, y) => (x.order || 0) - (y.order || 0))) {
    if (placed.has(svc.id)) continue;
    svc.order = ++n;
    if (renamed.has(svc.group)) svc.group = renamed.get(svc.group);
  }
  const hidden = new Set(Array.isArray(b.hidden) ? b.hidden : []);
  for (const svc of config.services) svc.hidden = hidden.has(svc.id);
  config.servicesLayout = { groups: plan.map((g) => g.key), columns: Object.fromEntries(plan.filter((g) => g.columns).map((g) => [g.key, g.columns])) };
}

// Proxmox VMs and containers, for the VMs page (the device drawer keeps the node health).
// Visitors to a public dashboard get the numbers without addresses, OS or links into Proxmox.
function vmsPayload(visitor = false, admin = false) {
  const pve = config.hosts.filter((h) => h.type === 'proxmox');
  if (!pve.length && !config.hosts.some((h) => h.type === 'docker' || h.type === 'portainer')) return null;
  const items = [];
  const notes = [];
  const backupStorages = []; // where backups were looked for, and what was found
  for (const h of pve) {
    const r = results.get(h.id);
    const name = config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
    if (r && !r.ok) notes.push(`${name}: ${r.error}${r.data ? ' (showing the last known state)' : ''}`);
    for (const g of r?.data?.guests || []) {
      // two connections to the same cluster report the same guests: list each once
      if (items.some((x) => x.vmid === g.vmid && x.node === g.node)) continue;
      // the fullest disk: a container's root disk, or the fullest filesystem the guest agent reports
      const fs = g.agent?.fs?.length ? g.agent.fs.reduce((a, f) => (f.used / f.size > a.used / a.size ? f : a)) : null;
      const disk = g.disk != null && g.maxdisk ? { used: g.disk, size: g.maxdisk, mount: '/' } : fs ? { used: fs.used, size: fs.size, mount: fs.mount } : null;
      items.push({
        key: `${h.id}:${g.vmid}`, host: h.id, hostName: name, vmid: g.vmid, name: g.name, type: g.type, node: g.node, status: g.status,
        cpu: g.cpu, maxcpu: g.maxcpu, mem: g.mem, maxmem: g.maxmem, maxdisk: g.maxdisk ?? null, uptime: g.uptime, disk,
        rxBps: g.rxBps ?? null, txBps: g.txBps ?? null, readBps: g.readBps ?? null, writeBps: g.writeBps ?? null,
        agent: g.agent ? (g.agent.running ? { running: true, ips: visitor ? [] : g.agent.ips, os: visitor ? null : g.agent.os, fs: g.agent.fs } : { running: false }) : null,
        backup: g.backup, // undefined: not read yet; null: couldn't be read; { last: null }: none found
        // the Lookout agent inside it, if any: memory as Linux counts it, services, updates…
        lookout: (() => {
          const la = !visitor && config.agents.find((x) => x.guest === `${h.id}:${g.vmid}`);
          return la ? agentSummary(la) : null;
        })(),
        proxmoxUrl: admin ? `https://${h.address}/#v1:0:=${g.type}%2F${g.vmid}` : null,
      });
    }
    for (const n of r?.data?.notes || []) if (!notes.includes(n)) notes.push(n);
    for (const st of r?.data?.backupStorages || []) if (!backupStorages.some((x) => x.name === st.name && x.node === st.node)) backupStorages.push(st);
  }
  const v = config.settings.dashboard.vms;
  // containers from every Docker host and Portainer environment, with the host they run on
  const containers = [];
  const containerHosts = [];
  for (const h of config.hosts.filter((x) => x.type === 'docker' || x.type === 'portainer')) {
    const r = results.get(h.id);
    const name = config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
    const ip = /^https?:\/\//.test(h.address) ? new URL(h.address).hostname : splitAddress(h.address).host;
    containerHosts.push({ id: h.id, name, type: h.type, ok: r ? r.ok : null, error: r && !r.ok ? r.error : null, ip: visitor ? null : ip });
    for (const c of r?.data?.containers || []) containers.push({ key: `${h.id}:${c.name}`, host: h.id, hostName: name, hostIp: visitor ? null : ip, ...c });
  }
  return { items, notes, backupStorages, containers, containerHosts, hasProxmox: pve.length > 0, backupDays: config.alerts.rules.backup.vmDays, showStopped: v.stopped, show: { cpu: v.cpu, ram: v.ram, uptime: v.uptime } };
}

// Icons: stored like backgrounds (sanitized PNG/JPEG/WebP, 0600, random id)
function storeIcon(buf, source, clean = sanitizeImage) {
  const { mime, data } = clean(buf);
  const existing = config.icons.find((i) => i.source === source && source.startsWith('library:'));
  if (existing) return existing;
  const id = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(ICON_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(ICON_DIR, id), data, { mode: 0o600, flag: 'wx' });
  const rec = { id, mime, bytes: data.length, source, addedAt: Date.now() };
  config.icons.push(rec);
  return rec;
}

function pruneIcons() {
  const used = new Set(config.services.filter((s) => s.icon?.kind === 'file').map((s) => s.icon.id));
  if (config.settings.appearance.logo?.kind === 'file') used.add(config.settings.appearance.logo.id);
  for (const id of Object.values(config.settings.appearance.appIcons || {})) used.add(id);
  if (config.settings.dashboard.carrierLogo?.kind === 'file') used.add(config.settings.dashboard.carrierLogo.id);
  if (alertState.carrier?.iconId) used.add(alertState.carrier.iconId);
  for (const icon of config.icons.filter((i) => !used.has(i.id))) {
    if (Date.now() - icon.addedAt < 3600 * 1000) continue; // just picked in an unsaved form
    fs.rmSync(path.join(ICON_DIR, icon.id), { force: true });
    config.icons = config.icons.filter((i) => i !== icon);
  }
}

async function iconNames() {
  if (iconIndex.names && Date.now() - iconIndex.fetchedAt < 24 * 3600 * 1000) return iconIndex.names;
  const r = await httpsRequest(tlsConnect(ICON_INDEX_URL.host, { verify: true }), ICON_INDEX_URL.host, { path: ICON_INDEX_URL.path, full: true, maxBytes: 4 << 20 });
  if (r.status !== 200 || !Array.isArray(r.json?.png)) throw new UserError('Could not load the icon library');
  iconIndex = { names: r.json.png.filter((n) => /^[a-z0-9][a-z0-9._-]{0,80}\.png$/.test(n)).map((n) => n.slice(0, -4)), fetchedAt: Date.now() };
  return iconIndex.names;
}

async function fetchLibraryIcon(name) {
  const names = await iconNames();
  if (!names.includes(name)) throw new UserError('Unknown icon');
  const host = ICON_INDEX_URL.host;
  const r = await httpsRequest(tlsConnect(host, { verify: true }), host, { path: `/gh/homarr-labs/dashboard-icons/png/${name}.png`, binary: true, maxBytes: 2 << 20 });
  if (r.status !== 200) throw new UserError(`Icon download failed (HTTP ${r.status})`);
  return storeIcon(r.body, `library:${name}`);
}

// --- Documentation (always behind login, even with a public dashboard) ---

const DOCS_FILE = path.join(DATA_DIR, 'docs.json');
let docs = null;
const emptyDocs = () => ({ servers: {}, network: { networks: [], reservations: [], notes: '' }, pages: [] });

function loadDocs() {
  const d = readJson(DOCS_FILE, null);
  docs = normalizeDocs(d);
}

function normalizeDocs(d) {
  const out = { ...emptyDocs(), ...(d && typeof d === 'object' ? d : {}) };
  try {
    out.nav = out.nav ? validateDocsNav(out.nav) : defaultDocsNav(out.pages);
  } catch {
    out.nav = defaultDocsNav(out.pages);
  }
  return out;
}

// --- Docs menu: groups of server sheets and pages, plus the fixed Network group ---
// 'devices' and 'pages' are where sheets and pages land when they're in no other group, so they
// can be renamed and moved but not deleted.
const DOCS_ITEM = /^(server|page):[0-9a-f-]{36}$/;
const DOCS_FIXED_GROUPS = { devices: 'Servers & devices', pages: 'Pages' };

function defaultDocsNav(pages = []) {
  const folders = new Map(); // folders from before groups existed become groups
  for (const p of pages) if (p.folder) folders.set(p.folder, [...(folders.get(p.folder) || []), `page:${p.id}`]);
  return {
    groups: [
      { id: 'devices', name: DOCS_FIXED_GROUPS.devices, items: [] },
      { id: 'network' },
      ...[...folders].map(([name, items]) => ({ id: crypto.randomUUID(), name: name.slice(0, 48), items })),
      { id: 'pages', name: DOCS_FIXED_GROUPS.pages, items: [] },
    ],
  };
}

function validateDocsNav(b) {
  if (!Array.isArray(b?.groups) || b.groups.length > 100) throw new UserError('Invalid menu');
  const ids = new Set();
  const items = new Set();
  const groups = b.groups.map((g) => {
    if (g?.id === 'network') {
      if (ids.has('network')) throw new UserError('Invalid menu');
      ids.add('network');
      return { id: 'network' };
    }
    // new groups come with a temporary id from the browser
    const id = (DOCS_FIXED_GROUPS[g?.id] || UUID.test(g?.id)) ? g.id : /^new-\d{1,6}$/.test(g?.id) ? crypto.randomUUID() : null;
    if (!id || ids.has(id)) throw new UserError('Invalid menu');
    ids.add(id);
    const list = (Array.isArray(g.items) ? g.items : []).filter((it) => typeof it === 'string' && DOCS_ITEM.test(it) && !items.has(it) && items.add(it));
    return { id, name: str(g.name, 48, 'Group name', { required: true }), items: list.slice(0, 2000) };
  });
  if (!ids.has('network')) groups.push({ id: 'network' });
  for (const [id, name] of Object.entries(DOCS_FIXED_GROUPS)) if (!ids.has(id)) groups.push({ id, name, items: [] });
  return { groups };
}

// --- Page history: the last versions of each page, and recently deleted pages ---
// Kept in its own file so docs.json stays small. Saves within 10 minutes of each other are one
// version; a restore always becomes a version of its own.
const DOCS_HISTORY_FILE = path.join(DATA_DIR, 'docs-history.json');
const PAGE_VERSIONS = 50;
const MERGE_MS = 10 * 60e3;
const MAX_DELETED = 50;
let docsHistory = { pages: {}, deleted: [] };

// From the file or a backup: well-formed entries only
function cleanDocsHistory(h) {
  const out = { pages: {}, deleted: [] };
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const version = (x) => (Number.isInteger(x?.v) && Number.isFinite(x?.at)
    ? { v: x.v, at: x.at, title: text(x.title, 120), body: text(x.body, 200000), ...(Number.isInteger(x.restoredFrom) || x.restoredFrom === 'deleted' ? { restoredFrom: x.restoredFrom } : {}) }
    : null);
  for (const [id, list] of Object.entries(h?.pages && typeof h.pages === 'object' ? h.pages : {})) {
    if (!UUID.test(id) || !Array.isArray(list)) continue;
    const versions = list.map(version).filter(Boolean).slice(-PAGE_VERSIONS);
    if (versions.length) out.pages[id] = versions;
  }
  for (const d of Array.isArray(h?.deleted) ? h.deleted : []) {
    if (UUID.test(d?.id) && Number.isFinite(d.deletedAt)) out.deleted.push({ id: d.id, title: text(d.title, 120), body: text(d.body, 200000), group: text(d.group, 64), deletedAt: d.deletedAt });
  }
  out.deleted = out.deleted.slice(0, MAX_DELETED);
  return out;
}

function loadDocsHistory() {
  docsHistory = cleanDocsHistory(readJson(DOCS_HISTORY_FILE, null));
}
function saveDocsHistory() {
  writeJsonAtomic(DOCS_HISTORY_FILE, docsHistory);
}

// After a page is saved: add its new state as a version (or update the last one, within 10 minutes).
// `prev` is the page before the save, for pages that existed before history did.
function recordPageVersion(page, { prev = null, restoredFrom = null } = {}) {
  const list = (docsHistory.pages[page.id] ||= []);
  if (!list.length && prev) list.push({ v: 1, at: prev.updatedAt || Date.now(), title: prev.title, body: prev.body });
  const last = list[list.length - 1];
  const now = Date.now();
  if (last && !restoredFrom && last.title === page.title && last.body === page.body) return; // nothing changed
  if (last && !restoredFrom && !last.restoredFrom && list.length > 1 && now - last.at < MERGE_MS) Object.assign(last, { at: now, title: page.title, body: page.body });
  else list.push({ v: (last?.v || 0) + 1, at: now, title: page.title, body: page.body, ...(restoredFrom ? { restoredFrom } : {}) });
  if (list.length > PAGE_VERSIONS) list.splice(0, list.length - PAGE_VERSIONS);
  saveDocsHistory();
}

const pageGroup = (id) => docs.nav.groups.find((g) => g.items?.includes(`page:${id}`))?.id || 'pages';

// Puts a sheet or page into a group (or back where unplaced ones go)
function placeDocsItem(item, groupId) {
  for (const g of docs.nav.groups) if (g.items) g.items = g.items.filter((x) => x !== item);
  if (groupId === undefined) return;
  const target = docs.nav.groups.find((g) => g.items && g.id === groupId);
  if (target) target.items.push(item);
}
function saveDocs() {
  writeJsonAtomic(DOCS_FILE, docs);
}

const SERVER_DOC_FIELDS = { role: 80, os: 80, location: 80, purchased: 20, warranty: 20, notes: 50000 };
function validateServerDoc(b) {
  const out = {};
  for (const [k, max] of Object.entries(SERVER_DOC_FIELDS)) out[k] = str(b[k], max, k, { multiline: k === 'notes' });
  out.custom = (Array.isArray(b.custom) ? b.custom : []).slice(0, 40).map((f) => ({ label: str(f?.label, 60, 'Field name'), value: str(f?.value, 500, 'Field value') })).filter((f) => f.label || f.value);
  out.updatedAt = Date.now();
  return out;
}

function validateNetworkDoc(b) {
  const row = (r, spec) => Object.fromEntries(Object.entries(spec).map(([k, max]) => [k, str(r?.[k], max, k)]));
  const networks = (Array.isArray(b.networks) ? b.networks : []).slice(0, 100).map((r) => row(r, { name: 60, vlan: 10, subnet: 50, gateway: 50, dhcp: 80, purpose: 200 }));
  const reservations = (Array.isArray(b.reservations) ? b.reservations : []).slice(0, 1000).map((r) => ({
    ...row(r, { ip: 50, name: 80, mac: 30, notes: 200 }),
    deviceId: validId(r?.deviceId) && config.devices.some((d) => d.id === r.deviceId) ? r.deviceId : null,
  }));
  return { networks, reservations, notes: str(b.notes, 50000, 'Notes', { multiline: true }), updatedAt: Date.now() };
}

function validatePage(b) {
  return {
    title: str(b.title, 120, 'Title', { required: true }),
    body: str(b.body, 200000, 'Page', { multiline: true }),
    updatedAt: Date.now(),
  };
}

// UniFi data that only the docs need (networks, clients); fetched on demand, cached briefly.
// Only whitelisted fields are kept: network configs can also contain VPN/PPPoE secrets.
const unifiDocsCache = new Map(); // host id -> { at, data }
async function unifiDocsData(h) {
  const c = unifiDocsCache.get(h.id);
  if (c && Date.now() - c.at < 60000) return c.data;
  const password = decryptSecret(h);
  const site = 'default';
  const [nets, sta] = await Promise.all([
    unifiGet(h, password, `/proxy/network/api/s/${site}/rest/networkconf`).catch(() => []),
    unifiGet(h, password, `/proxy/network/api/s/${site}/stat/sta`).catch(() => []),
  ]);
  const data = {
    networks: (Array.isArray(nets) ? nets : []).filter((n) => n.purpose !== 'wan' && n.ip_subnet).map((n) => ({
      name: String(n.name || ''), vlan: n.vlan_enabled ? String(n.vlan ?? '') : '', subnet: String(n.ip_subnet || ''), purpose: String(n.purpose || ''),
      dhcp: n.dhcpd_enabled ? `${n.dhcpd_start || ''} – ${n.dhcpd_stop || ''}` : '', domain: String(n.domain_name || ''),
    })),
    clients: (Array.isArray(sta) ? sta : []).slice(0, 2000).map((x) => ({
      mac: String(x.mac || '').toLowerCase(), name: String(x.name || x.hostname || ''), ip: String(x.ip || ''), wired: Boolean(x.is_wired),
      swMac: x.sw_mac ? String(x.sw_mac).toLowerCase() : null, swPort: num0(x.sw_port), apMac: x.ap_mac ? String(x.ap_mac).toLowerCase() : null,
      network: String(x.network || ''), fixedIp: x.use_fixedip ? String(x.fixed_ip || '') : '',
    })),
  };
  unifiDocsCache.set(h.id, { at: Date.now(), data });
  return data;
}

// Facts gathered automatically for the documentation (login only)
async function docsAuto() {
  const hostIp = (h) => (/^https?:\/\//.test(h.address) ? new URL(h.address).hostname : splitAddress(h.address).host);
  const devices = config.devices.filter((d) => !d.hidden).map((d) => {
    const conns = deviceHosts(d);
    const data = (type) => results.get(conns.find((h) => h.type === type)?.id)?.data;
    const idrac = data('idrac');
    const pveHost = conns.find((h) => h.type === 'proxmox');
    const pve = pveHost && results.get(pveHost.id)?.data;
    const node = pveHost ? effectiveNode(pveHost, d) : null;
    const syno = data('synology');
    const tn = data('truenas');
    const ud = d.unifi ? results.get(d.unifi.hostId)?.data?.devices?.find((x) => x.mac === d.unifi.mac) : null;
    const nodeInfo = pve?.nodes?.find((n) => n.name === node) || (pve?.nodes?.length === 1 ? pve.nodes[0] : null);
    return {
      id: d.id, name: d.name, kind: d.kind, location: d.location, u: d.u, height: d.height, estimateW: d.estimateW,
      connections: conns.map((h) => ({ type: h.type, label: HOST_TYPES[h.type].label, address: h.address, ip: hostIp(h) })),
      ips: [...new Set([...conns.map(hostIp), ud?.ip].filter(Boolean))],
      model: idrac?.model || syno?.system?.model || tn?.system?.model || ud?.model || null,
      serviceTag: idrac?.serviceTag || syno?.system?.serial || null,
      hostName: idrac?.hostName || tn?.system?.hostname || syno?.system?.name || null,
      firmware: syno?.system?.version || tn?.system?.version || ud?.version || null,
      cpu: nodeInfo?.maxcpu ? `${nodeInfo.maxcpu} threads` : tn?.system?.cores ? `${tn.system.cores} cores` : null,
      memory: nodeInfo?.maxmem || tn?.system?.memory || syno?.system?.memTotal || null,
      psus: idrac?.psus?.map((p) => p.capacityWatts && `${p.name}: ${p.capacityWatts} W`).filter(Boolean) || [],
      disks: [
        ...(idrac?.drives || []).map((x) => `Bay ${x.bay}: ${[x.model, x.capacityBytes ? `${Math.round(x.capacityBytes / 1e11) / 10} TB` : null, x.mediaType].filter(Boolean).join(' ')} (${x.failurePredicted ? 'predicted to fail' : x.health || 'unknown'})`),
        ...(syno?.disks || []).map((x) => `${x.id}: ${x.model || ''} (${x.health || x.status || ''})`),
        // what Proxmox sees, when the controller doesn't list the drives itself
        ...(idrac?.drives?.length ? [] : nodeInfo?.disks || []).map((x) => `${x.dev}: ${[x.model, x.size ? `${Math.round(x.size / 1e11) / 10} TB` : null, x.kind].filter(Boolean).join(' ')} (${x.health || 'unknown'}${x.wearLeft != null ? `, ${x.wearLeft} % wear left` : ''})`),
      ],
      pools: [...(syno?.pools || []).map((p) => `${p.name}: ${p.status}`), ...(tn?.pools || []).map((p) => `${p.name}: ${p.status}`), ...(nodeInfo?.zfs || []).map((z) => `${z.name}: ${z.health} (ZFS)`)],
      vms: pve ? pve.guests.filter((g) => !node || g.node === node).map((g) => ({ vmid: g.vmid, name: g.name, type: g.type, status: g.status, maxmem: g.maxmem, maxcpu: g.maxcpu, maxdisk: g.maxdisk ?? null, ips: g.agent?.ips || [], os: g.agent?.os || null })) : [],
      services: config.services.filter((s) => s.deviceId === d.id).map((s) => ({ name: s.name, href: safeLink(s.href) })),
      unifiMac: d.unifi?.mac || null,
    };
  });
  const unifi = [];
  for (const h of config.hosts.filter((x) => x.type === 'unifi' && x.secret)) {
    const r = results.get(h.id);
    if (!r?.data) continue;
    let extra = { networks: [], clients: [] };
    try {
      extra = await unifiDocsData(h);
    } catch {
      /* show what we have */
    }
    unifi.push({
      console: h.name,
      devices: r.data.devices.map((x) => ({ mac: x.mac, name: x.name, type: x.type, model: x.model, ip: x.ip, online: x.online, uplinkMac: x.uplinkMac, uplinkPort: x.uplinkPort, ports: x.ports })),
      ...extra,
    });
  }
  return { devices, unifi };
}

// ---------------------------------------------------------------------------
// History: metrics over time for the small graphs
//
// Every poll adds a value per series; values are averaged into 1-minute (kept 24 h),
// 15-minute (8 days) and 2-hour (92 days) buckets. Series: power:total, idrac:<host>:watts|inlet|tmax,
// pve:<host>:<node>:cpu|mem, syno:<host>:temp|cpu|mem, nas:<host>:load, unifi:<host>:<mac>:cpu|mem|temp|clients|poe,

const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const HIST_TIERS = [
  { name: 'm', step: 60e3, keep: 24 * 3600e3 + 3600e3 },
  { name: 'q', step: 15 * 60e3, keep: 8 * 86400e3 },
  { name: 'h', step: 2 * 3600e3, keep: 92 * 86400e3 },
  // a day's average, lowest and highest (dmin, dmax), kept for two years: the long graphs and the reports
  { name: 'd', step: 86400e3, keep: 731 * 86400e3, minmax: true },
];
const HIST_STORED = ['m', 'q', 'h', 'd', 'dmin', 'dmax']; // what is kept per series (dmin/dmax come with d)
const HIST_KEEP = { dmin: 731 * 86400e3, dmax: 731 * 86400e3 };
const HIST_KEY = /^(power:total|snmp:[0-9a-f-]{36}:(cpu|traffic)|ups:[0-9a-f-]{36}:(load|charge|watts)|omada:[0-9a-f-]{36}:[0-9a-f:]{17}:(clients|cpu)|idrac:[0-9a-f-]{36}:(watts|inlet|tmax)|pve:[0-9a-f-]{36}:[A-Za-z0-9._-]{1,64}:(cpu|mem)|syno:[0-9a-f-]{36}:(temp|cpu|mem)|nas:[0-9a-f-]{36}:load|unifi:[0-9a-f-]{36}:[0-9a-f:]{17}:(cpu|mem|temp|clients|poe)|unifi:[0-9a-f-]{36}:wan:(down|up)|ping:[0-9a-f-]{36}:ms|svc:[0-9a-f-]{36}:ms|pveg:[0-9a-f-]{36}:\d{1,9}:(rx|tx|read|write|cpu|mem)|upsvc:[0-9a-f-]{36}|plug:[0-9a-f-]{36}:watts|ctr:[0-9a-f-]{36}:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}:(cpu|mem)|disk:[0-9a-f-]{36}:[\w.:/-]{1,160}|uphost:[0-9a-f-]{36}|agent:[0-9a-f-]{36}:(cpu|mem|load)|clim:[0-9a-f-]{36}:[0-9a-f]{10}:(temp|hum))$/;
let history = { series: {} }; // key -> { m: [[t, v]], q: [...], h: [...], acc: { m: { t, sum, n }, ... }, seen }
let historyDirty = false;

// Where the points live: SQLite (node:sqlite, Node 22.5 and newer), one row per point, written when
// its bucket is full, so nothing is rewritten; `history` then only holds each series' open buckets.
// Without it (older Node, or HISTORY_JSON=1) they stay in memory and history.json is rewritten every
// 5 minutes. A history.json from before is imported once and kept as history.json.imported.
let sqlite = null;
try {
  if (!process.env.HISTORY_JSON) sqlite = require('node:sqlite');
} catch {}
const HISTORY_DB = path.join(DATA_DIR, 'history.db');
let histDb = null;
let histSql = null;

function openHistoryDb() {
  const db = new sqlite.DatabaseSync(HISTORY_DB);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS points (key TEXT NOT NULL, tier TEXT NOT NULL, t INTEGER NOT NULL, v REAL NOT NULL, PRIMARY KEY (key, tier, t)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS series (key TEXT PRIMARY KEY, seen INTEGER NOT NULL, acc TEXT NOT NULL) WITHOUT ROWID;`);
  fs.chmodSync(HISTORY_DB, 0o600);
  histSql = {
    add: db.prepare('INSERT OR REPLACE INTO points (key, tier, t, v) VALUES (?, ?, ?, ?)'),
    range: db.prepare('SELECT t, v FROM points WHERE key = ? AND tier = ? AND t >= ? ORDER BY t'),
    between: db.prepare('SELECT t, v FROM points WHERE key = ? AND tier = ? AND t >= ? AND t < ? ORDER BY t'),
    all: db.prepare('SELECT tier, t, v FROM points WHERE key = ? ORDER BY tier, t'),
    prune: db.prepare('DELETE FROM points WHERE tier = ? AND t < ?'),
    put: db.prepare('INSERT OR REPLACE INTO series (key, seen, acc) VALUES (?, ?, ?)'),
    drop: db.prepare('DELETE FROM series WHERE key = ?'),
    dropPoints: db.prepare('DELETE FROM points WHERE key = ?'),
    list: db.prepare('SELECT key, seen, acc FROM series'),
    hasTier: db.prepare('SELECT 1 FROM points WHERE key = ? AND tier = ? LIMIT 1'),
  };
  return db;
}

function histTransaction(fn) {
  histDb.exec('BEGIN');
  try {
    fn();
    histDb.exec('COMMIT');
  } catch (e) {
    histDb.exec('ROLLBACK');
    throw e;
  }
}

// Replaces everything in the database with `h` (a cleaned history.json or backup)
function importHistory(h) {
  histTransaction(() => {
    histDb.exec('DELETE FROM points; DELETE FROM series;');
    for (const [k, v] of Object.entries(h.series)) {
      histSql.put.run(k, v.seen || 0, JSON.stringify(v.acc || {}));
      for (const tier of HIST_STORED) for (const [t, val] of v[tier] || []) histSql.add.run(k, tier, t, val);
    }
  });
}

// Only well-formed series with known keys are kept (the file may come from a backup)
function cleanHistory(h) {
  const out = { series: {} };
  const pts = (a) => (Array.isArray(a) ? a.filter((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)) : []);
  for (const [k, v] of Object.entries(h?.series && typeof h.series === 'object' ? h.series : {})) {
    if (!HIST_KEY.test(k) || !v || typeof v !== 'object') continue;
    const acc = {};
    for (const t of HIST_TIERS) {
      const a = v.acc?.[t.name];
      if (a && [a.t, a.sum, a.n].every(Number.isFinite)) acc[t.name] = { t: a.t, sum: a.sum, n: a.n, ...(t.minmax && Number.isFinite(a.min) && Number.isFinite(a.max) ? { min: a.min, max: a.max } : {}) };
    }
    out.series[k] = { ...Object.fromEntries(HIST_STORED.map((x) => [x, pts(v[x])])), acc, seen: Number.isFinite(v.seen) ? v.seen : 0 };
  }
  return out;
}

function loadHistory() {
  if (sqlite) {
    try {
      histDb = openHistoryDb();
      if (fs.existsSync(HISTORY_FILE)) {
        importHistory(cleanHistory(readJson(HISTORY_FILE, null)));
        fs.renameSync(HISTORY_FILE, `${HISTORY_FILE}.imported`);
        log('Graph history moved from history.json into history.db');
      }
      history = { series: {} };
      for (const r of histSql.list.all()) {
        if (!HIST_KEY.test(r.key)) continue;
        const acc = cleanHistory({ series: { [r.key]: { acc: JSON.parse(r.acc || '{}') } } }).series[r.key].acc;
        history.series[r.key] = { acc, seen: r.seen };
      }
      backfillDaily();
      return;
    } catch (e) {
      log('The history database could not be opened, using history.json:', e.message);
      histDb = null;
    }
  }
  history = cleanHistory(readJson(HISTORY_FILE, null));
  backfillDaily();
}

// What runs the dashboard, for Admin → Server. NODE_END: when each Node.js line stops getting
// security fixes upstream. VERSION is written by the deploy script (commit and time).
const NODE_END = { 18: '2025-04-30', 19: '2023-06-01', 20: '2026-04-30', 21: '2024-06-01', 22: '2027-04-30', 23: '2025-06-01', 24: '2028-04-30', 25: '2026-06-01' };
function runtimeInfo() {
  const end = NODE_END[parseInt(process.versions.node, 10)] || null;
  const { commit, deployedAt, version } = runningVersion();
  return {
    node: process.versions.node,
    nodeEnd: end,
    nodeSupported: !end || Date.now() <= Date.parse(end),
    history: histDb ? 'sqlite' : 'json',
    install: CONTAINER ? 'docker' : 'service',
    version: commit ? { commit: commit.slice(0, 7), deployedAt, release: version } : null,
    repo: LOOKOUT_REPO,
  };
}
function readText(file, max = 200) {
  try {
    return fs.readFileSync(file, 'utf8').slice(0, max);
  } catch {
    return null;
  }
}

// Days before the daily tier existed: made from the 2-hour points (their average, lowest and highest),
// once per series, and never over days it already has. Today stays in its open bucket.
function backfillDaily() {
  const today = Math.floor(Date.now() / 86400e3) * 86400e3;
  const days = (pts) => {
    const by = new Map();
    for (const [t, v] of pts) {
      const d = Math.floor(t / 86400e3) * 86400e3;
      if (d >= today) continue;
      const x = by.get(d) || { sum: 0, n: 0, min: Infinity, max: -Infinity };
      x.sum += v;
      x.n++;
      x.min = Math.min(x.min, v);
      x.max = Math.max(x.max, v);
      by.set(d, x);
    }
    return [...by].sort((a, b) => a[0] - b[0]);
  };
  let n = 0;
  if (histDb) {
    histTransaction(() => {
      for (const k of Object.keys(history.series)) {
        if (histSql.hasTier.get(k, 'd')) continue;
        for (const [d, x] of days(histSql.range.all(k, 'h', 0).map((r) => [r.t, r.v]))) {
          histSql.add.run(k, 'd', d, round2(x.sum / x.n));
          histSql.add.run(k, 'dmin', d, round2(x.min));
          histSql.add.run(k, 'dmax', d, round2(x.max));
          n++;
        }
      }
    });
  } else {
    for (const sr of Object.values(history.series)) {
      if (sr.d?.length) continue;
      const list = days(sr.h || []);
      sr.d = list.map(([d, x]) => [d, round2(x.sum / x.n)]);
      sr.dmin = list.map(([d, x]) => [d, round2(x.min)]);
      sr.dmax = list.map(([d, x]) => [d, round2(x.max)]);
      n += list.length;
    }
    if (n) historyDirty = true;
  }
  if (n) log(`Daily history: ${n} days filled in from the 2-hour points`);
}

// A restored backup's history
function setHistory(h) {
  if (histDb) {
    importHistory(h);
    history = { series: Object.fromEntries(Object.entries(h.series).map(([k, v]) => [k, { acc: v.acc, seen: v.seen }])) };
  } else history = h;
  forecastCache.clear(); // worked out from the history before
  backfillDaily();
  historyDirty = true;
  saveHistory();
}

// The whole history in the history.json shape, for a backup
function historySnapshot() {
  if (!histDb) return history;
  const series = {};
  for (const [k, s] of Object.entries(history.series)) {
    const out = { ...Object.fromEntries(HIST_STORED.map((x) => [x, []])), acc: s.acc, seen: s.seen };
    for (const r of histSql.all.all(k)) out[r.tier]?.push([r.t, r.v]);
    series[k] = out;
  }
  return { series };
}

function saveHistory() {
  if (!historyDirty) return;
  const now = Date.now();
  const cutoff = now - 30 * 86400e3;
  const gone = Object.keys(history.series).filter((k) => (history.series[k].seen || 0) < cutoff); // removed devices
  for (const k of gone) delete history.series[k];
  if (histDb) {
    histTransaction(() => {
      for (const k of gone) {
        histSql.drop.run(k);
        histSql.dropPoints.run(k);
      }
      for (const [k, s] of Object.entries(history.series)) histSql.put.run(k, s.seen || 0, JSON.stringify(s.acc));
      for (const tier of HIST_TIERS) histSql.prune.run(tier.name, now - tier.keep);
      for (const [tier, keep] of Object.entries(HIST_KEEP)) histSql.prune.run(tier, now - keep);
    });
  } else writeJsonAtomic(HISTORY_FILE, history);
  historyDirty = false;
}

const round2 = (v) => Math.round(v * 100) / 100;

function histRecord(key, value, t = Date.now()) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return;
  const s = (history.series[key] ||= histDb ? { acc: {} } : { ...Object.fromEntries(HIST_STORED.map((x) => [x, []])), acc: {} });
  s.seen = t;
  const keep = (tier, tt, v) => {
    if (histDb) return histSql.add.run(key, tier, tt, v);
    const arr = (s[tier] ||= []);
    arr.push([tt, v]);
    const from = t - (HIST_KEEP[tier] || HIST_TIERS.find((x) => x.name === tier).keep);
    let i = 0;
    while (i < arr.length && arr[i][0] < from) i++;
    if (i) arr.splice(0, i);
  };
  for (const tier of HIST_TIERS) {
    const bucket = Math.floor(t / tier.step) * tier.step;
    const a = s.acc[tier.name];
    if (a && a.t !== bucket && a.n) {
      keep(tier.name, a.t, round2(a.sum / a.n));
      if (tier.minmax && Number.isFinite(a.min)) {
        keep('dmin', a.t, round2(a.min));
        keep('dmax', a.t, round2(a.max));
      }
    }
    if (!a || a.t !== bucket) s.acc[tier.name] = { t: bucket, sum: 0, n: 0, ...(tier.minmax ? { min: Infinity, max: -Infinity } : {}) };
    const b = s.acc[tier.name];
    b.sum += value;
    b.n++;
    if (tier.minmax) {
      b.min = Math.min(b.min ?? Infinity, value);
      b.max = Math.max(b.max ?? -Infinity, value);
    }
  }
  historyDirty = true;
}

// Values for a range, averaged down to at most `points` points
function histQuery(key, rangeMs, points) {
  const s = history.series[key];
  if (!s) return [];
  const tier = rangeMs <= 26 * 3600e3 ? 'm' : rangeMs <= 8 * 86400e3 ? 'q' : rangeMs <= 92 * 86400e3 ? 'h' : 'd';
  const from = Date.now() - rangeMs;
  let data = histDb ? histSql.range.all(key, tier, from).map((r) => [r.t, r.v]) : s[tier].filter(([t]) => t >= from);
  const a = s.acc[tier];
  if (a?.n) data = [...data, [a.t, round2(a.sum / a.n)]];
  if (data.length <= points) return data;
  const out = [];
  for (let g = 0; g < points; g++) {
    const chunk = data.slice(Math.floor((g * data.length) / points), Math.floor(((g + 1) * data.length) / points));
    out.push([chunk[0][0], round2(chunk.reduce((x, [, v]) => x + v, 0) / chunk.length)]);
  }
  return out;
}

// Every storage a connection reports, with how full it is: what the "full at" alert checks, the
// history behind the forecast, and the report
function storagesOf(h, d) {
  if (!d) return [];
  const out = [];
  const add = (key, label, used, size) => {
    if (typeof used === 'number' && typeof size === 'number' && size > 0 && /^[\w.:/-]{1,160}$/.test(key)) out.push({ key, label, used, size, pct: (100 * used) / size });
  };
  if (h.type === 'proxmox') {
    const dev = config.devices.find((x) => x.id === h.deviceId);
    const mine = dev ? effectiveNode(h, dev) : null;
    const ours = (n) => !mine || !n || n === mine;
    for (const st of d.storage || []) if (ours(st.node)) add(`st:${st.node || ''}:${st.name}`, `storage ${st.name}`, st.used, st.size);
    for (const n of (d.nodes || []).filter((x) => ours(x.name))) for (const z of n.zfs || []) add(`zfs:${n.name}:${z.name}`, `ZFS pool ${z.name}`, z.alloc, z.size);
    for (const g of (d.guests || []).filter((x) => x.status === 'running' && ours(x.node))) {
      if (g.disk != null) add(`ct:${g.vmid}`, `${g.name}'s disk`, g.disk, g.maxdisk);
      for (const f of g.agent?.fs || []) add(`vm:${g.vmid}:${f.mount}`, `${g.name} ${f.mount}`, f.used, f.size);
    }
  } else if (h.type === 'truenas') for (const p of d.pools || []) add(p.name, `pool ${p.name}`, p.allocated, p.size);
  else if (h.type === 'synology') for (const v of d.volumes || []) add(v.name, v.name.replace('/', ''), v.used, v.size);
  else if (h.type === 'snmp') for (const v of d.volumes || []) add(v.name, v.name, v.used, v.size);
  else if (h.type === 'agent') for (const f of d.fs || []) add(f.mount, f.mount, f.used, f.size);
  return out;
}

// When a storage will be full, from how its daily level grew over the last 60 days (a straight line
// through at least 7 days). Not growing, or less than 0.02 percentage points a day: no forecast.
const forecastCache = new Map(); // key -> { at, value }
function storageForecast(hostId, st) {
  const key = `disk:${hostId}:${st.key}`;
  const hit = forecastCache.get(key);
  if (hit && Date.now() - hit.at < 3600e3) return hit.value;
  const pts = histDays(key, Date.now() - 60 * 86400e3, Date.now() + 86400e3);
  let value = null;
  if (pts.length >= 7 && pts.at(-1)[0] - pts[0][0] >= 6 * 86400e3) {
    const xs = pts.map(([t]) => (t - pts[0][0]) / 86400e3);
    const ys = pts.map(([, v]) => v);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    const slope = sxx ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx : 0; // points per day
    const days = slope > 0.02 ? (100 - st.pct) / slope : null;
    value = { perMonth: round2(slope * 30), days: days != null ? Math.max(0, Math.round(days)) : null, since: pts[0][0] };
  }
  forecastCache.set(key, { at: Date.now(), value });
  if (forecastCache.size > 2000) forecastCache.clear();
  return value;
}

// A series' daily points in [from, to), with today's open day: for reports
function histDays(key, from, to, tier = 'd') {
  const s = history.series[key];
  if (!s) return [];
  const data = histDb ? histSql.between.all(key, tier, from, to).map((r) => [r.t, r.v]) : (s[tier] || []).filter(([t]) => t >= from && t < to);
  const a = s.acc?.d;
  if (a?.n && a.t >= from && a.t < to && !data.some(([t]) => t === a.t)) data.push([a.t, round2(tier === 'dmin' ? a.min : tier === 'dmax' ? a.max : a.sum / a.n)]);
  return data;
}

// ---------------------------------------------------------------------------
// The monthly report: uptime of each service and device, incidents, energy and cost, and how storage
// grows. Days are whole UTC days of the month's dates; uptime counts only time with readings, and
// time in maintenance isn't counted.

function reportPeriods() {
  const months = new Set();
  const daily = histDays('power:total', 0, Date.now() + 86400e3);
  const first = Math.min(...[...incidents.map((x) => x.start), ...energyPeriods().months.map((p) => Date.parse(`${p}-01`)), daily[0]?.[0]].filter(Number.isFinite), Date.now());
  for (let t = Date.UTC(new Date(first).getUTCFullYear(), new Date(first).getUTCMonth(), 1); t <= Date.now(); t = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth() + 1, 1)) months.add(new Date(t).toISOString().slice(0, 7));
  return [...months].reverse().slice(0, 36);
}

function reportPayload(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new UserError('Choose a month, like 2026-10');
  const [y, m] = period.split('-').map(Number);
  const from = Date.UTC(y, m - 1, 1);
  const to = Date.UTC(y, m, 1);
  const prevPeriod = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
  const now = Date.now();
  const avg = (pts) => (pts.length ? pts.reduce((a, [, v]) => a + v, 0) / pts.length : null);
  const minutes = (pts) => pts.length * 1440;
  const inMonth = (x) => x.start < to && (x.end || now) >= from;
  const overlap = (x) => Math.max(0, Math.min(x.end || now, to, now) - Math.max(x.start, from));
  const counted = (x) => !x.behind && !x.maintenance;

  // services with a status check
  // every service that is checked (a status check, or the default check of its connection URL)
  const services = config.services.filter((x) => x.monitor || x.connection || history.series[`upsvc:${x.id}`]).map((svc) => {
    const pts = histDays(`upsvc:${svc.id}`, from, to);
    const up = avg(pts);
    const inc = incidents.filter((x) => x.serviceId === svc.id && inMonth(x) && counted(x));
    return { id: svc.id, name: svc.name, group: svc.group, uptime: up == null ? null : round2(up * 100), downMin: up == null ? null : Math.round((1 - up) * minutes(pts)), days: pts.length, incidents: inc.length };
  }).sort((a, b) => (a.uptime ?? 101) - (b.uptime ?? 101) || a.name.localeCompare(b.name));

  // devices: the average of their connections answering
  const devices = config.devices.filter((d) => !d.hidden).map((d) => {
    const hs = config.hosts.filter((h) => h.deviceId === d.id);
    const per = hs.map((h) => histDays(`uphost:${h.id}`, from, to)).filter((p) => p.length);
    if (!per.length) return null;
    const up = per.reduce((a, p) => a + avg(p), 0) / per.length;
    const days = Math.max(...per.map((p) => p.length));
    const inc = incidents.filter((x) => x.deviceId === d.id && inMonth(x) && counted(x));
    return { id: d.id, name: d.name, uptime: round2(up * 100), downMin: Math.round((1 - up) * days * 1440), days, incidents: inc.length };
  }).filter(Boolean).sort((a, b) => a.uptime - b.uptime || a.name.localeCompare(b.name));

  // incidents
  const sumInc = (list) => {
    const real = list.filter(counted);
    const closed = real.filter((x) => x.end);
    return {
      total: real.length,
      critical: real.filter((x) => x.severity === 'critical').length,
      acknowledged: real.filter((x) => x.ack).length,
      minutes: Math.round(real.reduce((a, x) => a + overlap(x), 0) / 60e3),
      meanClearMin: closed.length ? Math.round(closed.reduce((a, x) => a + (x.end - x.start), 0) / closed.length / 60e3) : null,
      muted: list.length - real.length,
    };
  };
  const monthInc = incidents.filter(inMonth);
  const [py, pm] = prevPeriod.split('-').map(Number);
  const pFrom = Date.UTC(py, pm - 1, 1);
  const prevInc = incidents.filter((x) => x.start < from && (x.end || now) >= pFrom);
  const longest = monthInc.filter(counted).sort((a, b) => overlap(b) - overlap(a)).slice(0, 8).map((x) => ({ ...publicIncident(x), inMonthMin: Math.round(overlap(x) / 60e3) }));

  // storage: level at the start and end of the month, and the forecast
  const storage = [];
  for (const h of config.hosts) {
    const data = results.get(h.id)?.data;
    const name = config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
    for (const st of storagesOf(h, data)) {
      const pts = histDays(`disk:${h.id}:${st.key}`, from, to);
      const f = storageForecast(h.id, st);
      storage.push({ device: name, label: st.label, pct: round2(st.pct), size: st.size, first: pts[0]?.[1] ?? null, last: pts.at(-1)?.[1] ?? null, change: pts.length >= 2 ? round2(pts.at(-1)[1] - pts[0][1]) : null, forecast: f });
    }
  }
  for (const a of config.agents) {
    for (const st of storagesOf({ type: 'agent', id: a.id }, agentState(a).data)) {
      const pts = histDays(`disk:${a.id}:${st.key}`, from, to);
      storage.push({ device: a.name, label: st.label, pct: round2(st.pct), size: st.size, first: pts[0]?.[1] ?? null, last: pts.at(-1)?.[1] ?? null, change: pts.length >= 2 ? round2(pts.at(-1)[1] - pts[0][1]) : null, forecast: storageForecast(a.id, st) });
    }
  }
  storage.sort((a, b) => (a.forecast?.days ?? 1e9) - (b.forecast?.days ?? 1e9) || b.pct - a.pct);

  let energy = null;
  try {
    energy = { ...energyReport(period).totals, previous: energyReport(prevPeriod).totals };
  } catch {
    /* no prices or no data */
  }
  const svcUp = services.filter((x) => x.uptime != null);
  const prevSvc = config.services.filter((x) => x.monitor || x.connection || history.series[`upsvc:${x.id}`]).map((svc) => avg(histDays(`upsvc:${svc.id}`, pFrom, from))).filter((v) => v != null);
  return {
    period, previous: prevPeriod, periods: reportPeriods(), partial: to > now, title: config.settings.dashboard.title,
    summary: {
      uptime: svcUp.length ? round2(svcUp.reduce((a, x) => a + x.uptime, 0) / svcUp.length) : null,
      prevUptime: prevSvc.length ? round2((100 * prevSvc.reduce((a, v) => a + v, 0)) / prevSvc.length) : null,
      incidents: sumInc(monthInc),
      prevIncidents: sumInc(prevInc),
    },
    services, devices, longest, storage, energy,
  };
}

// What a poll result contributes to the history
function recordHistory(h, data, t) {
  for (const st of storagesOf(h, data)) histRecord(`disk:${h.id}:${st.key}`, round2(st.pct), t);
  const pct = (a, b) => (typeof a === 'number' && b ? (100 * a) / b : null);
  if (h.type === 'idrac') {
    histRecord(`idrac:${h.id}:watts`, data.watts, t);
    const inlet = data.temps.find((x) => /inlet/i.test(x.name));
    if (inlet) histRecord(`idrac:${h.id}:inlet`, inlet.celsius, t);
    if (data.temps.length) histRecord(`idrac:${h.id}:tmax`, Math.max(...data.temps.map((x) => x.celsius)), t);
  } else if (h.type === 'proxmox') {
    for (const n of data.nodes.filter((x) => x.status === 'online')) {
      histRecord(`pve:${h.id}:${n.name}:cpu`, typeof n.cpu === 'number' ? n.cpu * 100 : null, t);
      histRecord(`pve:${h.id}:${n.name}:mem`, pct(n.mem, n.maxmem), t);
    }
    // per guest: network in Mbit/s, disk in MB/s
    for (const g of data.guests.filter((x) => x.status === 'running')) {
      const k = `pveg:${h.id}:${g.vmid}`;
      if (g.rxBps != null) histRecord(`${k}:rx`, (g.rxBps * 8) / 1e6, t);
      if (g.txBps != null) histRecord(`${k}:tx`, (g.txBps * 8) / 1e6, t);
      if (g.readBps != null) histRecord(`${k}:read`, g.readBps / 1e6, t);
      if (g.writeBps != null) histRecord(`${k}:write`, g.writeBps / 1e6, t);
      if (typeof g.cpu === 'number') histRecord(`${k}:cpu`, g.cpu * 100, t);
      if (g.maxmem) histRecord(`${k}:mem`, (100 * g.mem) / g.maxmem, t);
    }
  } else if (h.type === 'synology') {
    histRecord(`syno:${h.id}:temp`, data.system.temp, t);
    histRecord(`syno:${h.id}:cpu`, typeof data.system.cpu === 'number' ? data.system.cpu * 100 : null, t);
    histRecord(`syno:${h.id}:mem`, pct(data.system.memUsed, data.system.memTotal), t);
  } else if (h.type === 'truenas') {
    histRecord(`nas:${h.id}:load`, data.system.loadavg?.[0], t);
  } else if (h.type === 'snmp' || h.type === 'nut') {
    if (h.type === 'snmp') {
      histRecord(`snmp:${h.id}:cpu`, typeof data.system.cpu === 'number' ? data.system.cpu * 100 : null, t);
      const bps = data.ports.reduce((a, p) => a + (p.inBps || 0) + (p.outBps || 0), 0);
      if (data.ports.some((p) => p.inBps !== null)) histRecord(`snmp:${h.id}:traffic`, bps / 1e6, t);
    }
    if (data.ups) {
      histRecord(`ups:${h.id}:load`, data.ups.loadPct, t);
      histRecord(`ups:${h.id}:charge`, data.ups.charge, t);
      histRecord(`ups:${h.id}:watts`, data.ups.outputW, t);
    }
  } else if (h.type === 'ping') {
    histRecord(`ping:${h.id}:ms`, data.ms, t);
  } else if (PLUG_TYPES.has(h.type)) {
    histRecord(`plug:${h.id}:watts`, data.watts, t);
  } else if (h.type === 'docker' || h.type === 'portainer') {
    // per running container: CPU in % (100 = one core), memory in MB
    for (const c of data.containers.filter((x) => x.state === 'running' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(x.name)).slice(0, 80)) {
      if (c.cpu != null) histRecord(`ctr:${h.id}:${c.name}:cpu`, c.cpu * 100, t);
      if (c.memUsed != null) histRecord(`ctr:${h.id}:${c.name}:mem`, c.memUsed / 1e6, t);
    }
  } else if (h.type === 'omada') {
    for (const d of data.devices.filter((x) => x.online)) {
      histRecord(`omada:${h.id}:${d.mac}:clients`, d.clients, t);
      histRecord(`omada:${h.id}:${d.mac}:cpu`, typeof d.cpu === 'number' ? d.cpu * 100 : null, t);
    }
  } else if (h.type === 'unifi') {
    for (const d of data.devices.filter((x) => x.online)) {
      const k = `unifi:${h.id}:${d.mac}`;
      histRecord(`${k}:cpu`, typeof d.cpu === 'number' ? d.cpu * 100 : null, t);
      histRecord(`${k}:mem`, typeof d.mem === 'number' ? d.mem * 100 : null, t);
      if (d.temps.length) histRecord(`${k}:temp`, Math.max(...d.temps.map((x) => x.value)), t);
      histRecord(`${k}:clients`, d.clients, t);
      if (d.poe) histRecord(`${k}:poe`, d.poe.usedW, t);
    }
    // the internet traffic through the gateway, in Mbit/s
    histRecord(`unifi:${h.id}:wan:down`, data.health?.internet?.rxMbps, t);
    histRecord(`unifi:${h.id}:wan:up`, data.health?.internet?.txMbps, t);
  }
}

// ---------------------------------------------------------------------------
// Polling

const results = new Map(); // host id -> { ok, error, data, updatedAt, lastOkAt }
let pollTimer = null;
const inFlight = new Map(); // host or service id -> its running poll (one at a time each)

// After a poll, the alerts are checked once for everything that finished at about the same time
let alertsSoonTimer = null;
function alertsSoon() {
  if (alertsSoonTimer) return;
  alertsSoonTimer = setTimeout(() => {
    alertsSoonTimer = null;
    evaluateAlerts().catch((e) => log('Alert check failed:', e.message));
  }, 200);
}

// `plainSecret` is only used to test a connection before it is saved.
// `poll`: a regular poll (not a Test button), which may also start slow background work
async function runCollector(h, plainSecret = null, poll = false) {
  let secret = plainSecret;
  try {
    if (!NO_SECRET.has(h.type)) {
      if (!secret && !h.secret && !OPTIONAL_SECRET.has(h.type)) throw new UserError('No credentials set; enter them in Admin');
      if (!secret && h.secret) secret = decryptSecret(h);
    }
    const data = await withTimeout(COLLECTORS[h.type](h, secret, poll), COLLECT_TIMEOUT_MS, 'Data collection');
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: safeErrorMessage(e, secret) };
  }
}

// The public IP from the UniFi console. A change becomes a notice at the top of Home and the wall
// (until an admin closes it) and a line in the change log; the first one seen is only logged.
function watchWan(h, health) {
  const ip = health?.wan?.ip;
  if (!ip || !net.isIP(ip)) return; // during an outage the console has none: not a change
  const prev = alertState.wan[h.id];
  if (prev === ip) return;
  alertState.wan[h.id] = ip;
  alertsDirty = true;
  const isp = health.wan.isp ? ` (${health.wan.isp})` : '';
  if (!prev) {
    event('network', `Public IP: ${ip}${isp}`);
  } else {
    event('network', `Public IP changed: ${prev} → ${ip}${isp}`);
    alertState.notices = [{ id: crypto.randomBytes(8).toString('hex'), kind: 'ip', title: 'Public IP changed', detail: `${prev} → ${ip}`, at: Date.now(), hostId: h.id }, ...alertState.notices].slice(0, 20);
  }
  saveAlertState();
}

function pollHost(h) {
  return requestCtx.exit(() => pollHostNow(h));
}

async function pollHostNow(h) {
  const r = await runCollector(h, null, true);
  if (config.hosts.find((x) => x.id === h.id) !== h) return; // host edited/removed meanwhile
  const now = Date.now();
  const prev = results.get(h.id);
  if (r.ok) {
    results.set(h.id, { ok: true, data: r.data, updatedAt: now, lastOkAt: now });
    recordHistory(h, r.data, now);
    // only the source the device's power is read from (see powerSourceOf)
    const owner = config.devices.find((d) => d.id === h.deviceId);
    const src = owner ? powerSourceOf(owner) : null;
    if (src?.host === h && typeof r.data.watts === 'number') recordPower(`${src.kind === 'idrac' ? 'idrac' : 'plug'}:${h.id}`, r.data.watts, now, false, h.deviceId);
    if (h.type === 'unifi') {
      // PoE a switch delivers counts for that switch
      for (const d of r.data.devices) if (d.poe) recordPower(`poe:${h.id}:${d.mac}`, d.poe.usedW, now, false, config.devices.find((v) => v.unifi?.hostId === h.id && v.unifi.mac === d.mac)?.id || null);
      syncUnifiDevices(h, r.data.devices);
      watchWan(h, r.data.health);
      carrierLogoSoon();
    }
    if (h.type === 'idrac' || h.type === 'unifi') histRecord('power:total', measuredWatts().total, now);
  } else {
    results.set(h.id, { ok: false, error: r.error, data: prev?.data ?? null, updatedAt: now, lastOkAt: prev?.lastOkAt ?? null, failingSince: prev?.ok === false ? prev.failingSince ?? now : now });
  }
  // answering or not, for the report's uptime (a short failure inside the grace time counts as up,
  // and time in maintenance doesn't count at all)
  if (!inMaintenance({ deviceId: h.deviceId })) histRecord(`uphost:${h.id}`, r.ok || inGrace(results.get(h.id)) ? 1 : 0, now);
  alertsSoon();
}

// Runs `fn` unless the previous poll of `id` is still running (a slow or hanging device then
// misses a round on its own; the others carry on)
function pollOnce(id, fn) {
  if (inFlight.has(id)) return inFlight.get(id);
  const run = fn().finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}

async function pollAll() {
  await ensurePrices().catch(() => {});
  const hostRuns = new Map(config.hosts.map((h) => [h.id, pollOnce(h.id, () => pollHost(h))]));
  // a service card on a device's numbers is read right after that device
  const svcRuns = config.services.map((svc) => pollOnce(svc.id, async () => {
    const src = sourceHost(svc);
    if (src) await hostRuns.get(src.id);
    await pollService(svc);
  }));
  const now = Date.now();
  for (const d of estimatedDevices()) recordPower(`est:${d.id}`, d.estimateW, now, true, d.id);
  await Promise.all([...hostRuns.values(), ...svcRuns]);
}

function schedulePolling() {
  clearInterval(pollTimer);
  const round = () => pollAll().catch((e) => log('Poll failed:', e.message));
  pollTimer = setInterval(round, config.settings.dashboard.refreshSeconds * 1000);
  round();
}

// ---------------------------------------------------------------------------
// Time helpers, in the dashboard's time zone (Admin → Dashboard; Europe/Oslo unless changed)

const TIME_ZONES = new Set(Intl.supportedValuesOf('timeZone'));
let zonedTz = null;
let zonedFmt = null;
function zoneFormatter() {
  const tz = config?.settings?.dashboard?.timeZone || TZ;
  if (tz !== zonedTz) {
    zonedTz = tz;
    zonedFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' });
    // dates worked out in the old zone
    if (typeof bucketDayCache !== 'undefined') bucketDayCache.clear();
    if (typeof claudeHourDates !== 'undefined') claudeHourDates.clear();
  }
  return zonedFmt;
}

function zoned(ms) {
  const p = {};
  for (const { type, value } of zoneFormatter().formatToParts(new Date(ms))) p[type] = value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    month: `${p.year}-${p.month}`,
    year: p.year,
    hour: parseInt(p.hour, 10),
    minute: parseInt(p.minute, 10),
    second: parseInt(p.second, 10),
    weekend: p.weekday === 'Sat' || p.weekday === 'Sun',
    weekday: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday), // 0 = Monday
  };
}

// "2026-10-13 02:07", Oslo time
function osloText(ms) {
  const z = zoned(ms);
  return `${z.date} ${String(z.hour).padStart(2, '0')}:${String(z.minute).padStart(2, '0')}`;
}

function osloDayStart(ms) {
  const z = zoned(ms);
  let t = ms - ((z.hour * 60 + z.minute) * 60 + z.second) * 1000 - (ms % 1000);
  // Correct for DST shifts within the day
  for (let i = 0; i < 3 && zoned(t).date !== z.date; i++) t += 3600 * 1000;
  for (let i = 0; i < 3 && zoned(t - 3600 * 1000).date === z.date; i++) t -= 3600 * 1000;
  return t;
}

// ---------------------------------------------------------------------------
// Electricity prices

const spotCache = new Map(); // `${area}|${date}` -> { slots: [{start,end,nokPerKwh}] } | { failedAt }

async function fetchSpot(area, date) {
  const [y, m, d] = date.split('-');
  const address = 'www.hvakosterstrommen.no:443';
  const data = await httpsRequest(tlsConnect(address, { verify: true }), address, {
    path: `/api/v1/prices/${y}/${m}-${d}_${area}.json`,
  });
  if (!Array.isArray(data) || !data.length) throw new UserError('Empty price data');
  return data
    .map((e) => ({ start: Date.parse(e.time_start), end: Date.parse(e.time_end), nok: Number(e.NOK_per_kWh) }))
    .filter((e) => Number.isFinite(e.start) && Number.isFinite(e.end) && Number.isFinite(e.nok))
    .sort((a, b) => a.start - b.start);
}

async function loadSpot(area, date) {
  const k = `${area}|${date}`;
  const c = spotCache.get(k);
  if (c?.slots) return c.slots;
  if (c?.failedAt && Date.now() - c.failedAt < 10 * 60 * 1000) return null;
  try {
    const slots = await fetchSpot(area, date);
    spotCache.set(k, { slots });
    return slots;
  } catch (e) {
    spotCache.set(k, { failedAt: Date.now() });
    if (!(e.status === 404)) log(`Spot price fetch failed for ${area} ${date}: ${e.message}`);
    return null;
  }
}

async function ensurePrices() {
  const p = config.settings.power;
  if (p.plan === 'intl') return ensureIntlPrices();
  if (p.plan !== 'spot') return;
  const now = Date.now();
  await loadSpot(p.area, zoned(now).date);
  if (zoned(now).hour >= 13) await loadSpot(p.area, zoned(now + 24 * 3600 * 1000).date);
  if (spotCache.size > 20) {
    const keep = new Set([0, -1, 1].map((d) => `${p.area}|${zoned(now + d * 86400000).date}`));
    for (const k of spotCache.keys()) if (!keep.has(k)) spotCache.delete(k);
  }
}

function spotAt(area, t) {
  const slots = spotCache.get(`${area}|${zoned(t).date}`)?.slots;
  return slots?.find((s) => t >= s.start && t < s.end) ?? null;
}

// Norwegian public holidays (helligdager) as YYYY-MM-DD, for tariffs with night rate on holidays.
const holidayCache = new Map();
function holidays(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);
  // Easter Sunday (anonymous Gregorian algorithm)
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const easter = Date.UTC(year, month - 1, day);
  const rel = (n) => new Date(easter + n * 86400000).toISOString().slice(0, 10);
  const set = new Set(
    [`${year}-01-01`, `${year}-05-01`, `${year}-05-17`, `${year}-12-25`, `${year}-12-26`].concat([-3, -2, 0, 1, 39, 49, 50].map(rel))
  );
  holidayCache.set(year, set);
  return set;
}

function gridRateAt(t, p) {
  const g = p.grid;
  const z = zoned(t);
  const offDay = (g.weekendNight && z.weekend) || (g.holidayNight && holidays(+z.year).has(z.date));
  const day = z.hour >= g.dayStartHour && z.hour < g.dayEndHour && !offDay;
  let ore = day ? g.dayOre : g.nightOre;
  if (g.ratesInclVat) ore /= 1.25;
  if (!g.ratesInclFees) ore += g.elavgiftOre + g.enovaOre;
  return { ore: ore * (p.vat ? 1.25 : 1), period: day ? 'day' : 'night' };
}

function fixedPerHourKr(p) {
  return p.fixed.include ? ((p.fixed.gridMonthlyKr + p.fixed.supplierMonthlyKr) * 12) / 8760 : 0;
}

// Returns total price in øre/kWh (energy incl. VAT/markup/subsidy + grid tariff), or null if unknown.
function priceAt(t, p = config.settings.power) {
  if (p.plan === 'intl') return intlPriceAt(t, p);
  const vat = p.vat ? 1.25 : 1;
  let energy;
  let spotOre = null;
  // Under Norgespris the supplier still bills spot + markup; the state settles spot vs. 40 øre.
  if (p.plan === 'norgespris') energy = NORGESPRIS_ORE_EX_VAT * vat + p.markupOre;
  else {
    const slot = spotAt(p.area, t);
    if (!slot) return null;
    spotOre = slot.nok * 100;
    let ex = spotOre;
    if (p.support.enabled) ex -= Math.max(0, spotOre - p.support.thresholdOre) * (p.support.percent / 100);
    energy = ex * vat + p.markupOre;
  }
  const grid = gridRateAt(t, p);
  return { energy, grid: grid.ore, total: energy + grid.ore, period: grid.period, spotOre };
}

// ---------------------------------------------------------------------------
// Electricity prices outside Norway (plan "intl"): a currency, a source for the energy price, a
// supplier markup, a grid fee (none, fixed or by time of day), taxes and VAT. Prices are kept in
// hundredths of the currency per kWh (cents, øre, pence), like the Norwegian plans' øre, so the
// energy log and the reports work the same. Sources:
//   fixed    one price per kWh
//   tou      prices by time of day and weekday (peak/off-peak), with a price for other times
//   entsoe   the day-ahead market price of a bidding zone (ENTSO-E, a free API key), in EUR/MWh,
//            converted with the ECB's daily reference rates
//   hass     a Home Assistant sensor with the price now (Nord Pool, Tibber, Octopus, Amber …)
//   tibber   the price Tibber bills, VAT and taxes included (a personal token)
//   octopus  Octopus Agile in the UK, half-hourly, public (a region letter)
// The API keys are kept encrypted in config.powerKeys, never in the settings.

const INTL_SOURCES = ['fixed', 'tou', 'entsoe', 'hass', 'tibber', 'octopus'];
const CURRENCIES = ['EUR', 'SEK', 'DKK', 'NOK', 'GBP', 'USD', 'CHF', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK', 'AUD', 'CAD', 'NZD', 'JPY'];
// day-ahead bidding zones: code shown, and ENTSO-E's EIC code
const ENTSOE_ZONES = {
  SE1: '10Y1001A1001A44P', SE2: '10Y1001A1001A45N', SE3: '10Y1001A1001A46L', SE4: '10Y1001A1001A47J',
  DK1: '10YDK-1--------W', DK2: '10YDK-2--------M', FI: '10YFI-1--------U',
  NO1: '10YNO-1--------2', NO2: '10YNO-2--------T', NO3: '10YNO-3--------J', NO4: '10YNO-4--------9', NO5: '10Y1001A1001A48H',
  EE: '10Y1001A1001A39I', LV: '10YLV-1001A00074', LT: '10YLT-1001A0008Q',
  'DE-LU': '10Y1001A1001A82H', NL: '10YNL----------L', BE: '10YBE----------2', FR: '10YFR-RTE------C', AT: '10YAT-APG------L', CH: '10YCH-SWISSGRIDZ',
  PL: '10YPL-AREA-----S', CZ: '10YCZ-CEPS-----N', SK: '10YSK-SEPS-----K', HU: '10YHU-MAVIR----U', SI: '10YSI-ELES-----O', HR: '10YHR-HEP------M',
  RO: '10YRO-TEL------P', BG: '10YCA-BULGARIA-R', GR: '10YGR-HTSO-----Y', ES: '10YES-REE------0', PT: '10YPT-REN------W', 'IT-North': '10Y1001A1001A73I', IE: '10Y1001A1001A59C',
};
const OCTOPUS_REGIONS = 'ABCDEFGHJKLMNP'.split('');
const ENTSOE_URL = process.env.ENTSOE_API_URL || 'https://web-api.tp.entsoe.eu'; // these four overridable for the tests
const ECB_URL = process.env.ECB_RATES_URL || 'https://www.ecb.europa.eu';
const TIBBER_URL = process.env.TIBBER_API_URL || 'https://api.tibber.com';
const OCTOPUS_URL = process.env.OCTOPUS_API_URL || 'https://api.octopus.energy';
const POWER_KEYS = ['entsoe', 'tibber', 'hass'];
const powerKeyHost = (k) => ({ id: `power-key-${k}`, type: 'power-price', address: k, username: '', tlsMode: '', fingerprint: '', secret: config.powerKeys?.[k] || null });
const powerKey = (k) => (config.powerKeys?.[k] ? decryptSecret(powerKeyHost(k)) : null);

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
// Prices by time of day: periods (days 0 = Monday … 6, from–to; to before from runs past midnight)
// tried in order, and a price for the rest of the time
function validateTou(t, name) {
  const periods = (Array.isArray(t?.periods) ? t.periods : []).slice(0, 12).map((x, i) => {
    if (!HHMM.test(String(x?.from)) || !HHMM.test(String(x?.to)) || x.from === x.to) throw new UserError(`${name}, period ${i + 1}: times as HH:MM, from and to different`);
    const days = [...new Set((Array.isArray(x.days) ? x.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (!days.length) throw new UserError(`${name}, period ${i + 1}: choose at least one day`);
    return { name: str(x.name, 30, 'Period name') || `Period ${i + 1}`, price: num(x.price, -100, 1000, `${name}, period ${i + 1} price`), days, from: x.from, to: x.to };
  });
  return { other: num(t?.other ?? 0, -100, 1000, `${name}: price at other times`), periods };
}
function touAt(tou, t) {
  const z = zoned(t);
  const min = z.hour * 60 + z.minute;
  const m = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  for (const p of tou.periods) {
    const from = m(p.from);
    const to = m(p.to);
    // past midnight, the part after midnight belongs to the day before
    const inPeriod = from < to ? p.days.includes(z.weekday) && min >= from && min < to
      : (p.days.includes(z.weekday) && min >= from) || (p.days.includes((z.weekday + 6) % 7) && min < to);
    if (inPeriod) return { price: p.price, name: p.name };
  }
  return { price: tou.other, name: 'Other times' };
}

function validateIntl(x = {}) {
  const currency = CURRENCIES.includes(x.currency) ? x.currency : 'EUR';
  const source = INTL_SOURCES.includes(x.source) ? x.source : 'fixed';
  const zone = Object.hasOwn(ENTSOE_ZONES, x.entsoeZone) ? x.entsoeZone : 'SE3';
  const h = x.hass || {};
  let hass = { url: '', entity: '', tlsMode: 'verify', fingerprint: '', inclVat: h.inclVat !== false, unit: ['auto', 'major', 'minor', 'mwh'].includes(h.unit) ? h.unit : 'auto' };
  if (source === 'hass' || h.url) {
    const u = parseServiceUrl(str(h.url, 300, 'Home Assistant address', { required: source === 'hass' }) || 'http://homeassistant.local:8123');
    const entity = str(h.entity, 120, 'Price sensor', { required: source === 'hass' });
    if (entity && !/^sensor\.[a-z0-9_]+$/.test(entity)) throw new UserError('Price sensor: an entity like sensor.electricity_price');
    hass = { ...hass, url: u.href.replace(/\/$/, ''), entity, tlsMode: u.https && h.tlsMode === 'pin' ? 'pin' : 'verify', fingerprint: u.https && h.tlsMode === 'pin' ? normalizeFingerprint(h.fingerprint) : '' };
  }
  const g = x.grid || {};
  const gridMode = ['none', 'fixed', 'tou'].includes(g.mode) ? g.mode : 'none';
  return {
    currency, source,
    vatPct: num(x.vatPct ?? 0, 0, 50, 'VAT'),
    enteredInclVat: x.enteredInclVat !== false,
    fixedPrice: num(x.fixedPrice ?? 0, -100, 1000, 'Price per kWh'),
    tou: source === 'tou' ? validateTou(x.tou, 'Energy price') : { other: num(x.tou?.other ?? 0, -100, 1000, 'Price'), periods: [] },
    entsoeZone: zone,
    hass,
    octopusRegion: OCTOPUS_REGIONS.includes(x.octopusRegion) ? x.octopusRegion : 'C',
    tibberHome: /^[0-9a-f-]{36}$/.test(String(x.tibberHome || '')) ? x.tibberHome : '',
    markup: num(x.markup ?? 0, -100, 1000, 'Supplier markup'),
    grid: { mode: gridMode, price: num(g.price ?? 0, 0, 1000, 'Grid fee'), tou: gridMode === 'tou' ? validateTou(g.tou, 'Grid fee') : { other: 0, periods: [] } },
    taxes: num(x.taxes ?? 0, 0, 1000, 'Taxes'),
  };
}

// --- exchange rates: the ECB's reference rates, euro based, once every 12 hours ---
let ecbRates = { at: 0, rates: null, failedAt: 0 };
async function eurTo(currency) {
  if (currency === 'EUR') return 1;
  const fresh = ecbRates.rates && Date.now() - ecbRates.at < 12 * 3600e3;
  if (!fresh && Date.now() - ecbRates.failedAt > 10 * 60e3) {
    try {
      const r = await connRequest({ url: ECB_URL, tlsMode: 'verify' }, '/stats/eurofxref/eurofxref-daily.xml', { full: true, maxBytes: 1 << 20, headers: { Accept: 'application/xml' } });
      if (r.status !== 200) throw new UserError(`HTTP ${r.status} from the ECB`);
      const rates = {};
      for (const [, c, v] of String(r.text).matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) rates[c] = Number(v);
      if (!Object.keys(rates).length) throw new UserError('No rates in the ECB file');
      ecbRates = { at: Date.now(), rates, failedAt: 0 };
    } catch (e) {
      ecbRates.failedAt = Date.now();
      log(`Exchange rates could not be fetched: ${e.message}`);
    }
  }
  return ecbRates.rates?.[currency] ?? null;
}

// --- the sources: each fills intlSlots with [{ start, end, minor (per kWh), inclVat }] ---
let intlSlots = { key: '', at: 0, slots: [], error: null, failedAt: 0 };
const isoMin = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, '');

async function entsoeSlots(x) {
  const key = powerKey('entsoe');
  if (!key) throw new UserError('Add your ENTSO-E API key');
  const start = osloDayStart(Date.now()) - 864e5;
  const end = start + 3 * 864e5;
  const q = new URLSearchParams({ securityToken: key, documentType: 'A44', in_Domain: ENTSOE_ZONES[x.entsoeZone], out_Domain: ENTSOE_ZONES[x.entsoeZone], periodStart: isoMin(start), periodEnd: isoMin(end) });
  const r = await connRequest({ url: ENTSOE_URL, tlsMode: 'verify' }, `/api?${q}`, { full: true, maxBytes: 4 << 20, timeoutMs: 20000, headers: { Accept: 'application/xml' } });
  const xml = String(r.text || '');
  if (r.status === 401) throw new UserError('ENTSO-E refused the API key');
  const reason = /<Reason>[\s\S]*?<text>([^<]{0,200})<\/text>/.exec(xml)?.[1];
  if (r.status !== 200 || !xml.includes('<TimeSeries>')) throw new UserError(reason ? `ENTSO-E: ${reason}` : `HTTP ${r.status} from ENTSO-E`);
  const rate = await eurTo(x.currency);
  if (rate === null) throw new UserError(`No exchange rate for ${x.currency}`);
  const slots = new Map();
  for (const period of xml.matchAll(/<Period>([\s\S]*?)<\/Period>/g)) {
    const p = period[1];
    const t0 = Date.parse(/<start>([^<]+)<\/start>/.exec(p)?.[1]);
    const t1 = Date.parse(/<end>([^<]+)<\/end>/.exec(p)?.[1]);
    const res = /<resolution>PT(\d+)M<\/resolution>/.exec(p);
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || !res) continue;
    const step = Number(res[1]) * 60e3;
    const points = new Map([...p.matchAll(/<Point>\s*<position>(\d+)<\/position>\s*<price\.amount>(-?[0-9.]+)<\/price\.amount>/g)].map((m) => [Number(m[1]), Number(m[2])]));
    // positions with the same price as the one before may be left out (curve type A03)
    let last = null;
    for (let i = 1; t0 + (i - 1) * step < t1; i++) {
      if (points.has(i)) last = points.get(i);
      if (last === null) continue;
      const s = t0 + (i - 1) * step;
      if (!slots.has(s)) slots.set(s, { start: s, end: s + step, minor: (last * rate) / 10, inclVat: false }); // per MWh → per kWh, in hundredths
    }
  }
  if (!slots.size) throw new UserError('ENTSO-E sent no prices for this zone');
  return [...slots.values()].sort((a, b) => a.start - b.start);
}

async function tibberSlots(x) {
  const token = powerKey('tibber');
  if (!token) throw new UserError('Add your Tibber token');
  const query = '{ viewer { homes { id appNickname currentSubscription { priceInfo { today { total startsAt currency } tomorrow { total startsAt currency } } } } } }';
  const r = await connRequest({ url: TIBBER_URL, tlsMode: 'verify' }, '/v1-beta/gql', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }), full: true, timeoutMs: 15000 });
  if (r.status === 401 || r.status === 403) throw new UserError('Tibber refused the token');
  if (r.status !== 200 || !r.json?.data?.viewer) throw new UserError(`Tibber: ${r.json?.errors?.[0]?.message?.slice(0, 120) || `HTTP ${r.status}`}`);
  const homes = r.json.data.viewer.homes || [];
  const home = homes.find((h) => h.id === x.tibberHome) || homes.find((h) => h.currentSubscription?.priceInfo) || null;
  const info = home?.currentSubscription?.priceInfo;
  if (!info) throw new UserError('Tibber: no home with an active subscription');
  const list = [...(info.today || []), ...(info.tomorrow || [])].map((e) => ({ start: Date.parse(e.startsAt), total: Number(e.total), currency: e.currency })).filter((e) => Number.isFinite(e.start) && Number.isFinite(e.total)).sort((a, b) => a.start - b.start);
  if (list[0] && list[0].currency && list[0].currency !== x.currency) throw new UserError(`Tibber bills in ${list[0].currency}: choose that currency`);
  return list.map((e, i) => ({ start: e.start, end: list[i + 1]?.start ?? e.start + (i ? e.start - list[i - 1].start : 3600e3), minor: e.total * 100, inclVat: true, final: true }));
}

let octopusProduct = { at: 0, code: null };
async function octopusSlots(x) {
  const get = async (p) => {
    const r = await connRequest({ url: OCTOPUS_URL, tlsMode: 'verify' }, p, { full: true, maxBytes: 4 << 20, timeoutMs: 15000, headers: { Accept: 'application/json' } });
    if (r.status !== 200 || !r.json) throw new UserError(`HTTP ${r.status} from Octopus`);
    return r.json;
  };
  // the current Agile product, looked up once a day
  if (!octopusProduct.code || Date.now() - octopusProduct.at > 864e5) {
    const j = await get('/v1/products/?brand=OCTOPUS_ENERGY&is_variable=true&page_size=100');
    const agile = (j.results || []).filter((p) => /^AGILE-/.test(p.code) && !/OUTGOING/i.test(p.code) && (!p.available_to || Date.parse(p.available_to) > Date.now()))
      .sort((a, b) => Date.parse(b.available_from || 0) - Date.parse(a.available_from || 0))[0];
    if (!agile) throw new UserError('Octopus: no Agile tariff found');
    octopusProduct = { at: Date.now(), code: agile.code };
  }
  const code = octopusProduct.code;
  const from = new Date(osloDayStart(Date.now()) - 864e5).toISOString();
  const to = new Date(osloDayStart(Date.now()) + 2 * 864e5).toISOString();
  const j = await get(`/v1/products/${code}/electricity-tariffs/E-1R-${code}-${x.octopusRegion}/standard-unit-rates/?period_from=${from}&period_to=${to}&page_size=200`);
  const slots = (j.results || []).map((e) => ({ start: Date.parse(e.valid_from), end: Date.parse(e.valid_to), minor: Number(e.value_exc_vat), inclVat: false })).filter((e) => Number.isFinite(e.start) && Number.isFinite(e.end) && Number.isFinite(e.minor));
  if (!slots.length) throw new UserError('Octopus sent no prices for this region');
  return slots.sort((a, b) => a.start - b.start);
}

// Home Assistant only knows the price now: one slot from now, refreshed every poll
async function hassSlots(x) {
  const token = powerKey('hass');
  if (!token) throw new UserError('Add a Home Assistant access token');
  const r = await connRequest({ url: x.hass.url, tlsMode: x.hass.tlsMode, fingerprint: x.hass.fingerprint }, `/api/states/${encodeURIComponent(x.hass.entity)}`, { headers: { Authorization: `Bearer ${token}` }, full: true, timeoutMs: 8000 });
  if (r.status === 401) throw new UserError('Home Assistant refused the token');
  if (r.status === 404) throw new UserError(`Home Assistant has no ${x.hass.entity}`);
  if (r.status !== 200 || !r.json) throw new UserError(`HTTP ${r.status} from Home Assistant`);
  const v = Number(r.json.state);
  if (!Number.isFinite(v)) throw new UserError(`${x.hass.entity} is ${String(r.json.state).slice(0, 30)}, not a number`);
  // the unit tells whether it is per kWh in the currency (0.24), in hundredths (24 c) or per MWh
  const unit = String(r.json.attributes?.unit_of_measurement || '');
  const kind = x.hass.unit !== 'auto' ? x.hass.unit : /MWh/i.test(unit) ? 'mwh' : /^(c|ct|cent|cents|öre|øre|p|pence|¢)\s*\//i.test(unit) ? 'minor' : 'major';
  const minor = kind === 'minor' ? v : kind === 'mwh' ? v / 10 : v * 100;
  const now = Date.now();
  return [{ start: now - 3600e3, end: now + 3600e3, minor, inclVat: x.hass.inclVat, current: true, unit }];
}

const INTL_FETCH = { entsoe: [entsoeSlots, 30 * 60e3], tibber: [tibberSlots, 15 * 60e3], octopus: [octopusSlots, 30 * 60e3], hass: [hassSlots, 60e3] };
async function ensureIntlPrices(force = false) {
  const x = config.settings.power.intl;
  const f = INTL_FETCH[x.source];
  if (!f) return;
  const key = JSON.stringify([x.source, x.currency, x.entsoeZone, x.octopusRegion, x.tibberHome, x.hass]);
  const fresh = intlSlots.key === key && Date.now() - intlSlots.at < f[1];
  // tomorrow's prices come in the afternoon: a market source with only today asks again sooner
  if (!force && fresh) return;
  if (!force && intlSlots.key === key && intlSlots.error && Date.now() - intlSlots.failedAt < 5 * 60e3) return;
  try {
    intlSlots = { key, at: Date.now(), slots: await f[0](x), error: null, failedAt: 0 };
  } catch (e) {
    const keep = intlSlots.key === key ? intlSlots.slots.filter((s) => s.end > Date.now()) : [];
    if (intlSlots.error !== e.message) log(`Electricity price (${x.source}): ${e.message}`);
    intlSlots = { key, at: intlSlots.key === key ? intlSlots.at : 0, slots: keep, error: e.message, failedAt: Date.now() };
  }
}

// The currency costs are in: kroner in Norway, the chosen one elsewhere, and what a hundredth is called
const MINOR_UNITS = { NOK: 'øre', DKK: 'øre', SEK: 'öre', EUR: 'c', GBP: 'p', USD: '¢', AUD: 'c', CAD: '¢', NZD: 'c', CHF: 'Rp' };
function currencyInfo(p = config.settings.power) {
  const code = p.plan === 'intl' ? p.intl.currency : 'NOK';
  return { code, minor: MINOR_UNITS[code] || null };
}

const POWER_KEY_NAMES = { entsoe: 'ENTSO-E API key', tibber: 'Tibber token', hass: 'Home Assistant token' };
// For Admin: which keys are saved (never the keys), and whether the price source answers
function powerPriceStatus() {
  const p = config.settings.power;
  const now = Date.now();
  return {
    keys: Object.fromEntries(POWER_KEYS.map((k) => [k, Boolean(config.powerKeys[k])])),
    plan: p.plan,
    source: p.plan === 'intl' ? p.intl.source : null,
    error: p.plan === 'intl' && INTL_FETCH[p.intl.source] ? intlSlots.error : null,
    fetchedAt: p.plan === 'intl' && INTL_FETCH[p.intl.source] ? intlSlots.at || null : null,
    slots: p.plan === 'intl' ? intlSlots.slots.filter((s) => s.end > now).length : null,
    priceNow: priceAt(now),
    zones: Object.keys(ENTSOE_ZONES), currencies: CURRENCIES, regions: OCTOPUS_REGIONS,
  };
}

// The price for one moment, in hundredths of the currency per kWh, or null
function intlPriceAt(t, p) {
  const x = p.intl;
  const vat = 1 + x.vatPct / 100;
  const entered = (v) => (x.enteredInclVat ? v : v * vat) * 100; // what you typed, per kWh, as on the bill
  let energy;
  let market = null;
  let period = null;
  if (x.source === 'fixed') energy = entered(x.fixedPrice);
  else if (x.source === 'tou') {
    const r = touAt(x.tou, t);
    energy = entered(r.price);
    period = r.name;
  } else {
    const s = intlSlots.slots.find((y) => (y.current ? Math.abs(t - Date.now()) < 864e5 * 2 : t >= y.start && t < y.end));
    if (!s) return null;
    market = s.minor;
    energy = s.inclVat ? s.minor : s.minor * vat;
  }
  energy += entered(x.markup);
  let grid = 0;
  if (x.grid.mode === 'fixed') grid = entered(x.grid.price);
  if (x.grid.mode === 'tou') {
    const r = touAt(x.grid.tou, t);
    grid = entered(r.price);
    period ||= r.name;
  }
  const taxes = entered(x.taxes);
  return { energy, grid: grid + taxes, total: energy + grid + taxes, period, spotOre: market };
}

// ---------------------------------------------------------------------------
// Energy log: integrates iDRAC power readings into hourly buckets

let energy = { buckets: {} }; // hourStartMs -> { wh, ore, unpricedWh }
let energyDirty = false;
const lastSample = new Map(); // host id -> { t, w }

function loadEnergy() {
  const e = readJson(ENERGY_FILE, null);
  if (e && e.buckets && typeof e.buckets === 'object') energy = e;
}

function saveEnergy() {
  if (!energyDirty) return;
  const cutoff = Date.now() - 3 * 366 * 86400000;
  for (const k of Object.keys(energy.buckets)) if (+k < cutoff) delete energy.buckets[k];
  writeJsonAtomic(ENERGY_FILE, energy);
  energyDirty = false;
}

// Measured sources: `idrac:<host>`, `poe:<host>:<mac>`. Estimated: 'estimate' (rack equipment).
// Integrates readings into hourly buckets: totals, and (since the energy report) per device in
// `dev: { [device id]: { wh, ore, estWh, estOre } }`.
function recordPower(sourceId, watts, t, estimated = false, deviceId = null) {
  const prev = lastSample.get(sourceId);
  lastSample.set(sourceId, { t, w: watts });
  if (!prev) return;
  const dt = t - prev.t;
  const maxGap = Math.max(3 * config.settings.dashboard.refreshSeconds * 1000, 5 * 60 * 1000);
  if (dt <= 0 || dt > maxGap) return;
  const mid = prev.t + dt / 2;
  const wh = ((prev.w + watts) / 2) * (dt / 3600000);
  const key = String(Math.floor(mid / 3600000) * 3600000);
  const b = (energy.buckets[key] ||= { wh: 0, ore: 0, unpricedWh: 0 });
  const price = priceAt(mid);
  const [whKey, oreKey, unKey] = estimated ? ['estWh', 'estOre', 'estUnpricedWh'] : ['wh', 'ore', 'unpricedWh'];
  b[whKey] = (b[whKey] || 0) + wh;
  if (price) b[oreKey] = (b[oreKey] || 0) + (wh / 1000) * price.total;
  else b[unKey] = (b[unKey] || 0) + wh;
  if (deviceId) {
    const d = ((b.dev ||= {})[deviceId] ||= {});
    const [dw, dor] = estimated ? ['estWh', 'estOre'] : ['wh', 'ore'];
    d[dw] = Math.round(((d[dw] || 0) + wh) * 100) / 100;
    if (price) d[dor] = Math.round(((d[dor] || 0) + (wh / 1000) * price.total) * 100) / 100;
  }
  energyDirty = true;
}

const bucketDayCache = new Map();

function energySummary() {
  const now = Date.now();
  const zNow = zoned(now);
  const fixedHour = fixedPerHourKr(config.settings.power); // fixed fees pro rata per logged hour, if enabled
  const est = config.settings.power.includeEstimates;
  const add = (acc, b) => {
    acc.kwh += (b.wh + (est ? b.estWh || 0 : 0)) / 1000;
    acc.cost += (b.ore + (est ? b.estOre || 0 : 0)) / 100 + fixedHour;
    acc.unpricedKwh += (b.unpricedWh + (est ? b.estUnpricedWh || 0 : 0)) / 1000;
  };
  const blank = () => ({ kwh: 0, cost: 0, unpricedKwh: 0 });
  const today = blank();
  const month = blank();
  const year = blank();
  const days = new Map();
  for (let i = 29; i >= 0; i--) days.set(zoned(now - i * 86400000).date, { date: zoned(now - i * 86400000).date, ...blank() });
  let first = null;
  for (const [k, b] of Object.entries(energy.buckets)) {
    let date = bucketDayCache.get(k);
    if (!date) {
      date = zoned(+k + 1).date;
      bucketDayCache.set(k, date);
    }
    if (first === null || +k < first) first = +k;
    if (date === zNow.date) add(today, b);
    if (date.startsWith(zNow.month)) add(month, b);
    if (date.startsWith(zNow.year)) add(year, b);
    if (days.has(date)) add(days.get(date), b);
  }
  return { today, month, year, days: [...days.values()], since: first };
}

// ---------------------------------------------------------------------------
// Energy report: a month or a year from the hourly log, by day or by month, per device where the
// log has it. Costs are counted like the power card: estimates and fixed fees only if enabled.

function energyReport(period, by = null) {
  const kind = /^\d{4}-(0[1-9]|1[0-2])$/.test(period) ? 'month' : /^\d{4}$/.test(period) ? 'year' : null;
  if (!kind) throw new UserError('Choose a month (2026-10) or a year (2026)');
  const step = by || (kind === 'month' ? 'day' : 'month');
  if (step === 'month' && kind === 'month') throw new UserError('Per month needs a year');
  const est = config.settings.power.includeEstimates;
  const fixedHour = fixedPerHourKr(config.settings.power);
  const today = zoned(Date.now()).date;
  const blank = () => ({ kwh: 0, cost: 0, energyOre: 0, pricedKwh: 0, unpricedKwh: 0, hours: 0 });
  // every day (or month) of the period, so gaps show as zero and the future as empty
  const rows = new Map();
  const y = Number(period.slice(0, 4));
  if (step === 'day') {
    for (let d = new Date(Date.UTC(y, kind === 'month' ? Number(period.slice(5)) - 1 : 0, 1)); d.toISOString().startsWith(period); d = new Date(d.getTime() + 86400e3)) {
      const key = d.toISOString().slice(0, 10);
      rows.set(key, { key, future: key > today, ...blank() });
    }
  } else {
    for (let m = 1; m <= 12; m++) {
      const key = `${period}-${String(m).padStart(2, '0')}`;
      rows.set(key, { key, future: key > today.slice(0, 7), ...blank() });
    }
  }
  const totals = blank();
  const devices = new Map();
  let devicesSince = null;
  let first = null;
  for (const [k, b] of Object.entries(energy.buckets)) {
    let date = bucketDayCache.get(k);
    if (!date) {
      date = zoned(+k + 1).date;
      bucketDayCache.set(k, date);
    }
    if (!date.startsWith(period)) continue;
    const row = rows.get(step === 'day' ? date : date.slice(0, 7));
    if (!row) continue;
    const wh = b.wh + (est ? b.estWh || 0 : 0);
    const ore = b.ore + (est ? b.estOre || 0 : 0);
    const un = b.unpricedWh + (est ? b.estUnpricedWh || 0 : 0);
    for (const acc of [row, totals]) {
      acc.kwh += wh / 1000;
      acc.energyOre += ore;
      acc.pricedKwh += (wh - un) / 1000;
      acc.unpricedKwh += un / 1000;
      acc.cost += ore / 100 + fixedHour;
      acc.hours++;
    }
    if (first === null || +k < first) first = +k;
    for (const [id, d] of Object.entries(b.dev || {})) {
      if (devicesSince === null || +k < devicesSince) devicesSince = +k;
      const acc = devices.get(id) || { id, kwh: 0, cost: 0, estKwh: 0, estCost: 0 };
      acc.kwh += (d.wh || 0) / 1000;
      acc.cost += (d.ore || 0) / 100;
      acc.estKwh += (d.estWh || 0) / 1000;
      acc.estCost += (d.estOre || 0) / 100;
      devices.set(id, acc);
    }
  }
  const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
  const out = (a) => ({ kwh: round(a.kwh), cost: round(a.cost, 2), avgPrice: a.pricedKwh > 0.0005 ? round(a.energyOre / a.pricedKwh, 1) : null, unpricedKwh: round(a.unpricedKwh) });
  const devName = (id) => config.devices.find((d) => d.id === id)?.name || 'Removed device';
  return {
    period, kind, by: step,
    rows: [...rows.values()].map((r) => ({ key: r.key, future: r.future, ...(r.hours ? out(r) : { kwh: 0, cost: 0, avgPrice: null, unpricedKwh: 0 }) })),
    totals: out(totals),
    loggedSince: first,
    devices: [...devices.values()].map((d) => ({ id: d.id, name: devName(d.id), kwh: round(d.kwh), cost: round(d.cost, 2), estKwh: round(d.estKwh), estCost: round(d.estCost, 2) }))
      .sort((a, b) => b.kwh + b.estKwh - (a.kwh + a.estKwh)),
    devicesSince,
    includeEstimates: est,
    fixedIncluded: fixedHour > 0,
  };
}

// Months and years that have logged energy, newest first (for the period picker)
function energyPeriods() {
  const months = new Set();
  for (const k of Object.keys(energy.buckets)) {
    let date = bucketDayCache.get(k);
    if (!date) {
      date = zoned(+k + 1).date;
      bucketDayCache.set(k, date);
    }
    months.add(date.slice(0, 7));
  }
  months.add(zoned(Date.now()).month);
  const list = [...months].sort().reverse();
  return { months: list, years: [...new Set(list.map((m) => m.slice(0, 4)))] };
}

// CSV for spreadsheets. "no": semicolons, decimal comma and a BOM, as Norwegian Excel expects;
// "std": commas and decimal points. Text that a spreadsheet would run as a formula is defused.
function energyCsv(r, format) {
  const no = format === 'no';
  const sep = no ? ';' : ',';
  const num = (v, d) => (v === null || v === undefined ? '' : (Math.round(v * 10 ** d) / 10 ** d).toFixed(d).replace('.', no ? ',' : '.'));
  const text = (v) => {
    let t = String(v).replace(/[\r\n]+/g, ' ');
    if (/^[=+\-@\t]/.test(t)) t = `'${t}`;
    return /["\n;,]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const info = currencyInfo();
  const cur = { code: info.code === 'NOK' ? 'kr' : info.code, minor: info.minor || `1/100 ${info.code}` }; // Norway as it always was
  const header = [r.by === 'day' ? 'Date' : 'Month', 'kWh', `Cost (${cur.code})`, `Average price (${cur.minor}/kWh)`, 'kWh without price'];
  const lines = [header.map(text).join(sep)];
  for (const row of r.rows.filter((x) => !x.future)) lines.push([text(row.key), num(row.kwh, 3), num(row.cost, 2), num(row.avgPrice, 1), num(row.unpricedKwh, 3)].join(sep));
  lines.push([text('Total'), num(r.totals.kwh, 3), num(r.totals.cost, 2), num(r.totals.avgPrice, 1), num(r.totals.unpricedKwh, 3)].join(sep));
  if (r.devices.length) {
    lines.push('');
    lines.push(['Device', 'Measured kWh', `Measured cost (${cur.code})`, 'Estimated kWh', `Estimated cost (${cur.code})`].map(text).join(sep));
    for (const d of r.devices) lines.push([text(d.name), num(d.kwh, 3), num(d.cost, 2), num(d.estKwh, 3), num(d.estCost, 2)].join(sep));
  }
  return (no ? '﻿' : '') + lines.join('\r\n') + '\r\n';
}

// Where a device's power comes from: its Redfish controller, a smart plug, its estimate, or nowhere.
// "auto" takes the first of those it has. One source per device, so nothing is counted twice; PoE
// a switch delivers is counted on the switch, as before.
function powerSourceOf(d) {
  const conns = deviceHosts(d);
  const idrac = conns.find((h) => h.type === 'idrac');
  const plug = conns.find((h) => PLUG_TYPES.has(h.type));
  const want = d.powerSource || 'auto';
  if (want === 'none') return { kind: 'none' };
  if (want === 'idrac' && idrac) return { kind: 'idrac', host: idrac };
  if (want === 'plug' && plug) return { kind: 'plug', host: plug };
  if (want === 'estimate') return d.estimateW > 0 ? { kind: 'estimate' } : { kind: 'none' };
  if (idrac) return { kind: 'idrac', host: idrac }; // auto, or the chosen source was removed
  if (plug) return { kind: 'plug', host: plug };
  return d.estimateW > 0 ? { kind: 'estimate' } : { kind: 'none' };
}

// Devices whose power is their estimate
function estimatedDevices() {
  return config.devices.filter((d) => !d.hidden && powerSourceOf(d).kind === 'estimate');
}

function estimatedWatts() {
  return estimatedDevices().reduce((w, d) => w + d.estimateW, 0);
}

function measuredWatts() {
  let idrac = null;
  let plug = null;
  let poe = null;
  for (const d of config.devices) {
    const src = powerSourceOf(d);
    if (src.kind !== 'idrac' && src.kind !== 'plug') continue;
    const r = results.get(src.host.id);
    if (!r?.ok && !inGrace(r)) continue; // a missed poll doesn't drop the server from the total
    if (typeof r.data?.watts !== 'number') continue;
    if (src.kind === 'idrac') idrac = (idrac || 0) + r.data.watts;
    else plug = (plug || 0) + r.data.watts;
  }
  for (const h of config.hosts.filter((x) => x.type === 'unifi')) {
    const r = results.get(h.id);
    if (!r?.ok && !inGrace(r)) continue;
    for (const d of r.data.devices) if (d.poe) poe = (poe || 0) + d.poe.usedW;
  }
  const parts = [idrac, plug, poe];
  return { idrac, plug, poe, total: parts.every((x) => x === null) ? null : parts.reduce((a, x) => a + (x || 0), 0) };
}

function powerSummary() {
  const p = config.settings.power;
  const measured = measuredWatts();
  const estimatedW = estimatedWatts();
  const watts = measured.total === null && !(p.includeEstimates && estimatedW) ? null : (measured.total || 0) + (p.includeEstimates ? estimatedW : 0);
  const now = Date.now();
  const priceNow = priceAt(now);
  let estimate = null;
  if (watts !== null) {
    // Cost for a full day at the current draw with today's price profile
    const start = osloDayStart(now);
    const end = osloDayStart(start + 36 * 3600 * 1000);
    let ore = 0;
    let complete = true;
    for (let t = start; t < end; t += 15 * 60 * 1000) {
      const pr = priceAt(t + 7.5 * 60 * 1000);
      if (!pr) {
        complete = false;
        break;
      }
      ore += (watts / 1000) * 0.25 * pr.total;
    }
    const kwhDay = (watts / 1000) * ((end - start) / 3600000);
    const fixedMonth = p.fixed.include ? p.fixed.gridMonthlyKr + p.fixed.supplierMonthlyKr : 0;
    estimate = complete
      ? {
          kwhDay,
          day: ore / 100 + (fixedMonth * 12) / 365,
          month: (ore / 100) * 30.4375 + fixedMonth,
          year: (ore / 100) * 365 + fixedMonth * 12,
        }
      : { kwhDay, day: null, month: null, year: null };
  }
  return {
    watts, // what the cost is based on
    measured,
    estimatedW,
    includeEstimates: p.includeEstimates,
    plan: p.plan,
    area: p.area,
    vat: p.vat,
    currency: currencyInfo(p),
    // outside Norway: where the price comes from, and whether it answers
    source: p.plan === 'intl' ? { kind: p.intl.source, zone: p.intl.source === 'entsoe' ? p.intl.entsoeZone : p.intl.source === 'octopus' ? p.intl.octopusRegion : null, error: INTL_FETCH[p.intl.source] ? intlSlots.error : null, vatPct: p.intl.vatPct } : null,
    priceNow,
    fixed: { monthlyKr: p.fixed.gridMonthlyKr + p.fixed.supplierMonthlyKr, included: p.fixed.include },
    estimate,
    usage: energySummary(),
  };
}

// ---------------------------------------------------------------------------
// Sessions, rate limiting

// Sessions are keyed by the SHA-256 of the cookie's token and saved (0600) so a restart or deploy
// doesn't sign anyone out; the file holds no token, so it can't be used to sign in. A session made
// under an earlier password is dropped when loaded.
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const sessions = new Map(); // token hash -> { id (= hash), pub, user, csrf, created, seen, secure, keep, authAt, pw, name, ip }
let sessionsDirty = false;
const sessionHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const sessionLimits = (s) => (s.keep ? [KEEP_IDLE_MS, KEEP_MAX_MS] : [SESSION_IDLE_MS, SESSION_MAX_MS]);
const sessionExpired = (s, now = Date.now()) => now - s.seen > sessionLimits(s)[0] || now - s.created > sessionLimits(s)[1];
const freshAuth = (s) => Boolean(s && !s.readOnly && Date.now() - (s.authAt || 0) < STEP_UP_MS);

function saveSessions() {
  sessionsDirty = false;
  writeJsonAtomic(SESSIONS_FILE, { sessions: [...sessions.values()] });
}

function loadSessions() {
  const admin = readAdmin();
  const now = Date.now();
  for (const r of readJson(SESSIONS_FILE, {}).sessions || []) {
    const ok = r && /^[0-9a-f]{64}$/.test(r.id) && /^[0-9a-f]{16}$/.test(r.pub) && typeof r.csrf === 'string' && r.csrf.length >= 32
      && [r.created, r.seen, r.authAt].every(Number.isFinite) && typeof r.secure === 'boolean'
      && admin && r.user === admin.username && r.pw === (admin.changedAt ?? null);
    if (ok && !sessionExpired(r, now)) sessions.set(r.id, { id: r.id, pub: r.pub, user: r.user, csrf: r.csrf, created: r.created, seen: r.seen, secure: r.secure, keep: r.keep === true, authAt: r.authAt, pw: r.pw, name: String(r.name || '').slice(0, 60), ip: String(r.ip || '').slice(0, 64) });
  }
}

// What a stolen, still-signed-in browser must not do without the password: change how the server
// listens, touch backups (they carry every secret, encrypted) or where they go, or where alerts are
// sent. Tests of a channel or destination are left out; so is the password change, which asks for
// the current password itself. Making the dashboard or status page public is checked in its route.
function needsStepUp(p, m) {
  if (m === 'GET') return p.startsWith('/api/admin/backup/local/');
  if (/\/test$/.test(p)) return false;
  return p === '/api/admin/server' || p === '/api/admin/backup/settings' || p === '/api/admin/backup/download'
    || p === '/api/admin/backup/restore' || p === '/api/admin/backup/restore-local'
    || p.startsWith('/api/admin/backup/destinations') || p.startsWith('/api/admin/backup/local/') || p.startsWith('/api/admin/alerts/channels')
    || p.startsWith('/api/admin/passkeys') || p.startsWith('/api/admin/config-history/') || p.startsWith('/api/admin/metrics-tokens');
}

function stepUpRequired(res) {
  return sendJson(res, 403, { error: 'Confirm your password to make this change', reauth: true });
}

function endSession(s) {
  sessions.delete(s.id);
  saveSessions();
}

// HTTPS requests get a __Host- cookie with the Secure flag; plain HTTP a separate cookie, so a
// session created over HTTPS is never sent over HTTP. COOKIE_SECURE=1 is for TLS-terminating proxies.
function secureRequest(req) {
  return process.env.COOKIE_SECURE === '1' || (process.env.COOKIE_SECURE !== '0' && (Boolean(req.socket.encrypted) || forwardedHttps(req)));
}

// Behind a reverse proxy (Admin → Server → Address & reverse proxy): only a connection from a proxy
// you entered may say who the visitor is (X-Forwarded-For) and that it came over https
// (X-Forwarded-Proto). From anywhere else those headers are ignored, so nobody can fake an address.
const plainIp = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.)/, '');
function ipInList(ip, list) {
  const a = plainIp(ip);
  if (!net.isIP(a)) return false;
  return (list || []).some((entry) => {
    const [base, bits] = entry.split('/');
    if (bits === undefined) return plainIp(base) === a;
    if (net.isIPv4(a) && net.isIPv4(base)) {
      const n = (x) => x.split('.').reduce((v, o) => (v << 8) + Number(o), 0) >>> 0;
      const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
      return (n(a) & mask) === (n(base) & mask);
    }
    const bl = new net.BlockList();
    try {
      bl.addSubnet(base, Number(bits), net.isIPv6(base) ? 'ipv6' : 'ipv4');
      return bl.check(a, net.isIPv6(a) ? 'ipv6' : 'ipv4');
    } catch {
      return false;
    }
  });
}
const proxyList = () => config.settings.dashboard.trustedProxies || [];
const fromProxy = (req) => ipInList(req.socket.remoteAddress, proxyList());
// The visitor: the right-most address in X-Forwarded-For that isn't one of your proxies
function clientIp(req) {
  const sock = plainIp(req.socket.remoteAddress);
  if (!fromProxy(req)) return sock;
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => plainIp(x.trim())).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!net.isIP(chain[i])) return sock; // garbage: don't guess
    if (!ipInList(chain[i], proxyList())) return chain[i];
  }
  return chain[0] && net.isIP(chain[0]) ? chain[0] : sock;
}
function forwardedHttps(req) {
  if (!fromProxy(req)) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}
const cookieName = (req) => (secureRequest(req) ? '__Host-hd_session' : 'hd_session');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function getSession(req) {
  const token = parseCookies(req.headers.cookie)[cookieName(req)];
  if (!token || token.length > 100) return null;
  const s = sessions.get(sessionHash(token));
  if (!s || s.secure !== secureRequest(req)) return null; // HTTPS sessions are only valid over HTTPS (and vice versa)
  const now = Date.now();
  if (sessionExpired(s, now)) {
    endSession(s);
    return null;
  }
  if (now - s.seen > 60e3) sessionsDirty = true; // "last used" is saved now and then, not on every request
  s.seen = now;
  s.ip = clientIp(req) || s.ip;
  return s;
}

function createSession(req, res, user, { keep = false } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const admin = readAdmin();
  const s = {
    id: sessionHash(token), pub: crypto.randomBytes(8).toString('hex'), user, csrf: crypto.randomBytes(32).toString('base64url'),
    created: now, seen: now, secure: secureRequest(req), keep: Boolean(keep), authAt: now, pw: admin?.changedAt ?? null,
    name: deviceName(req.headers['user-agent']), ip: clientIp(req),
  };
  sessions.set(s.id, s);
  // at most 20 at a time: the longest unused go
  for (const old of [...sessions.values()].filter((x) => x.user === user).sort((a, b) => b.seen - a.seen).slice(MAX_SESSIONS)) sessions.delete(old.id);
  saveSessions();
  setCookie(req, res, token, (keep ? KEEP_MAX_MS : SESSION_MAX_MS) / 1000);
  return s;
}

function setCookie(req, res, value, maxAge, name = cookieName(req)) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [
    ...(prev ? [].concat(prev) : []),
    `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureRequest(req) ? '; Secure' : ''}`,
  ]);
}

// ---------------------------------------------------------------------------
// Passkeys (WebAuthn): sign in with Face ID, Touch ID, Windows Hello or a security key, as well
// as with the password, which always keeps working. A passkey belongs to a domain, so it works on
// the Dashboard address from Admin → Dashboard (a name, not an IP), and only there. A passkey
// sign-in also counts as typing the password for risky changes. Only public keys are stored.

const PASSKEYS_FILE = path.join(DATA_DIR, 'passkeys.json');
const MAX_PASSKEYS = 20;
let passkeys = { userId: null, list: [] }; // list: { id, alg, key (SPKI DER, base64url), rpId, name, created, lastUsed, signCount, transports }
const passkeyChallenges = new Map(); // challenge -> { kind, expires, session }

function loadPasskeys() {
  const raw = readJson(PASSKEYS_FILE, null);
  passkeys = cleanPasskeys(raw);
}
function cleanPasskeys(raw) {
  const list = (Array.isArray(raw?.list) ? raw.list : []).filter((x) => x && typeof x.id === 'string' && /^[A-Za-z0-9_-]{16,1400}$/.test(x.id) && typeof x.key === 'string' && [-7, -257, -8].includes(x.alg) && typeof x.rpId === 'string')
    .map((x) => ({ id: x.id, alg: x.alg, key: x.key, rpId: x.rpId.slice(0, 253), name: String(x.name || 'Passkey').slice(0, 60), created: Number(x.created) || Date.now(), lastUsed: Number(x.lastUsed) || null, signCount: Number(x.signCount) || 0, transports: Array.isArray(x.transports) ? x.transports.filter((t) => typeof t === 'string').slice(0, 6) : [] }))
    .slice(0, MAX_PASSKEYS);
  return { userId: typeof raw?.userId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(raw.userId) ? raw.userId : null, list };
}
function savePasskeys() {
  writeJsonAtomic(PASSKEYS_FILE, passkeys);
}

// Where passkeys work: the Dashboard address, when it is a name on https (or localhost)
function passkeySite() {
  const link = config.settings.dashboard.linkUrl;
  if (!link) return { ok: false, why: 'Set a Dashboard address with a domain name (Admin → Dashboard) to use passkeys.' };
  const u = new URL(link);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return { ok: false, why: 'Passkeys need a domain name, not an IP address: set the Dashboard address to a name (Admin → Dashboard).' };
  if (u.protocol !== 'https:' && host !== 'localhost') return { ok: false, why: 'Passkeys need https:// in the Dashboard address.' };
  return { ok: true, rpId: host.toLowerCase(), origin: u.origin, url: link };
}
// Is this request on that address (the browser only offers the passkey there)?
const onPasskeySite = (req, site) => site.ok && String(req.headers.host || '').toLowerCase() === new URL(site.origin).host.toLowerCase();

function newChallenge(kind, extra = {}) {
  const now = Date.now();
  for (const [k, v] of passkeyChallenges) if (v.expires < now) passkeyChallenges.delete(k);
  if (passkeyChallenges.size > 500) passkeyChallenges.clear(); // a flood: start over
  const c = crypto.randomBytes(32).toString('base64url');
  passkeyChallenges.set(c, { kind, expires: now + 120e3, ...extra });
  return c;
}
// One use only, and only for what it was made for
function takeChallenge(c, kind) {
  const v = typeof c === 'string' ? passkeyChallenges.get(c) : null;
  if (!v) return null;
  passkeyChallenges.delete(c);
  return v.kind === kind && v.expires >= Date.now() ? v : null;
}

// A small CBOR reader: what WebAuthn uses (integers, byte and text strings, arrays, maps, simple values)
function cborDecode(buf, pos = 0) {
  const at = (n) => {
    if (pos + n > buf.length) throw new UserError('Invalid passkey data');
  };
  at(1);
  const first = buf[pos++];
  const major = first >> 5;
  let info = first & 31;
  let len;
  if (info < 24) len = info;
  else if (info === 24) { at(1); len = buf[pos]; pos += 1; }
  else if (info === 25) { at(2); len = buf.readUInt16BE(pos); pos += 2; }
  else if (info === 26) { at(4); len = buf.readUInt32BE(pos); pos += 4; }
  else if (info === 27) { at(8); len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
  else throw new UserError('Invalid passkey data');
  if (major === 0) return { value: len, pos };
  if (major === 1) return { value: -1 - len, pos };
  if (major === 2) { at(len); return { value: buf.subarray(pos, pos + len), pos: pos + len }; }
  if (major === 3) { at(len); return { value: buf.toString('utf8', pos, pos + len), pos: pos + len }; }
  if (major === 4 || major === 5) {
    if (len > 1000) throw new UserError('Invalid passkey data');
    if (major === 4) {
      const arr = [];
      for (let i = 0; i < len; i++) { const r = cborDecode(buf, pos); arr.push(r.value); pos = r.pos; }
      return { value: arr, pos };
    }
    const map = new Map();
    for (let i = 0; i < len; i++) { const k = cborDecode(buf, pos); const v = cborDecode(buf, k.pos); map.set(k.value, v.value); pos = v.pos; }
    return { value: map, pos };
  }
  if (major === 7) return { value: info === 20 ? false : info === 21 ? true : null, pos };
  throw new UserError('Invalid passkey data');
}

// A COSE public key (ES256, RS256 or Ed25519) as a key Node can verify with
function coseToKey(cose) {
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b = (x) => Buffer.from(x).toString('base64url');
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) return { alg, key: crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b(cose.get(-2)), y: b(cose.get(-3)) }, format: 'jwk' }) };
  if (kty === 3 && alg === -257) return { alg, key: crypto.createPublicKey({ key: { kty: 'RSA', n: b(cose.get(-1)), e: b(cose.get(-2)) }, format: 'jwk' }) };
  if (kty === 1 && alg === -8 && cose.get(-1) === 6) return { alg, key: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b(cose.get(-2)) }, format: 'jwk' }) };
  throw new UserError('This kind of passkey is not supported');
}

// The authenticator data: which site, user present and verified, the counter, and (on creation) the key
function parseAuthData(ad) {
  if (ad.length < 37) throw new UserError('Invalid passkey data');
  const out = { rpIdHash: ad.subarray(0, 32), flags: ad[32], signCount: ad.readUInt32BE(33) };
  if (out.flags & 0x40) {
    if (ad.length < 55) throw new UserError('Invalid passkey data');
    const idLen = ad.readUInt16BE(53);
    if (idLen > 1023 || ad.length < 55 + idLen) throw new UserError('Invalid passkey data');
    out.credId = ad.subarray(55, 55 + idLen);
    out.cose = cborDecode(ad, 55 + idLen).value;
  }
  return out;
}

// clientDataJSON: the right kind, our challenge, our address
function checkClientData(raw, type, kind, site) {
  let cd;
  try {
    cd = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new UserError('Invalid passkey data');
  }
  // the challenge is used up first, so a refused answer can't be tried again
  const ch = takeChallenge(cd.challenge, kind);
  if (!ch) throw new UserError('The passkey request ran out; try again');
  if (cd.type !== type) throw new UserError('Invalid passkey data');
  if (cd.origin !== site.origin || cd.crossOrigin === true) throw new UserError(`The passkey was used on ${String(cd.origin).slice(0, 80)}, not on ${site.origin}`);
  return ch;
}
const b64u = (v, max = 4096) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(v) || v.length > max) throw new UserError('Invalid passkey data');
  return Buffer.from(v, 'base64url');
};
const rpHash = (rpId) => crypto.createHash('sha256').update(rpId).digest();

// Registration: attestation "none" (which phone or key it is doesn't matter, only that it holds the key)
function verifyRegistration(b, site) {
  checkClientData(b.clientDataJSON, 'webauthn.create', 'create', site);
  const att = cborDecode(b64u(b.attestationObject, 16384)).value;
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new UserError('Invalid passkey data');
  const ad = parseAuthData(att.get('authData'));
  if (!ad.rpIdHash.equals(rpHash(site.rpId))) throw new UserError('The passkey is for another site');
  if (!(ad.flags & 0x01) || !(ad.flags & 0x04)) throw new UserError('The passkey must check that it is you (Face ID, fingerprint or PIN)');
  if (!ad.credId || !(ad.cose instanceof Map)) throw new UserError('Invalid passkey data');
  const { alg, key } = coseToKey(ad.cose);
  return { id: ad.credId.toString('base64url'), alg, key: key.export({ type: 'spki', format: 'der' }).toString('base64url'), signCount: ad.signCount };
}

// Sign-in or confirmation: the signature over the authenticator data and the client data's hash
function verifyAssertion(b, kind, site) {
  const ch = checkClientData(b.clientDataJSON, 'webauthn.get', kind, site);
  const cred = passkeys.list.find((x) => x.id === b.id && x.rpId === site.rpId);
  if (!cred) throw new UserError('This passkey is not known here (it may have been removed)');
  if (b.userHandle && passkeys.userId && b64u(b.userHandle, 128).toString('base64url') !== passkeys.userId) throw new UserError('This passkey is not known here');
  const adBuf = b64u(b.authenticatorData);
  const ad = parseAuthData(adBuf);
  if (!ad.rpIdHash.equals(rpHash(site.rpId))) throw new UserError('The passkey is for another site');
  if (!(ad.flags & 0x01) || !(ad.flags & 0x04)) throw new UserError('The passkey must check that it is you (Face ID, fingerprint or PIN)');
  const data = Buffer.concat([adBuf, crypto.createHash('sha256').update(b64u(b.clientDataJSON)).digest()]);
  const key = crypto.createPublicKey({ key: Buffer.from(cred.key, 'base64url'), format: 'der', type: 'spki' });
  const ok = crypto.verify(cred.alg === -8 ? null : 'sha256', data, key, b64u(b.signature, 1024));
  if (!ok) throw new UserError('The passkey signature did not match');
  // a counter that goes backwards means a copied key (passkeys synced between devices keep it at 0)
  if (ad.signCount && cred.signCount && ad.signCount <= cred.signCount) throw new UserError('This passkey looks copied; remove it and add it again');
  cred.signCount = ad.signCount;
  cred.lastUsed = Date.now();
  savePasskeys();
  return { cred, ch };
}

const publicPasskey = (x) => ({ id: x.id, name: x.name, created: x.created, lastUsed: x.lastUsed, rpId: x.rpId });
const passkeyFailure = (ip) => {
  registerFailure('ip:' + ip, 5);
  registerFailure('global', 20);
};

// Remembered devices. "Remember this device" at login gives that browser 30 days of view-only
// access: what the dashboard shows, plus Docs and Updates, but no changes and no Admin; those ask
// for the password. The cookie holds a random token; only its SHA-256 hash is stored, so the file
// can't be used to sign in. Admin → Sign-in & security lists the devices and can sign them out.
const remembered = new Map(); // hash -> { id, hash, user, name, created, lastSeen, lastIp, expires, secure }
const viewerCsrf = new Map(); // device id -> CSRF token for its log-out (memory only)
let rememberedDirty = false;
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
const deviceCookieName = (req) => (secureRequest(req) ? '__Host-hd_device' : 'hd_device');

function loadRemembered() {
  const admin = readAdmin();
  for (const r of readJson(REMEMBER_FILE, {}).devices || []) {
    // Devices remembered under an earlier password (changed here or with set-admin) are dropped
    if (r && typeof r.hash === 'string' && /^[0-9a-f]{16}$/.test(r.id) && r.expires > Date.now() && admin && r.user === admin.username && r.pw === (admin.changedAt ?? null)) remembered.set(r.hash, r);
  }
}

function saveRemembered() {
  rememberedDirty = false;
  writeJsonAtomic(REMEMBER_FILE, { devices: [...remembered.values()] });
}

function deviceName(ua) {
  ua = String(ua || '');
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows'
    : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg(A|iOS)?\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /OPR\//.test(ua) ? 'Opera' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [browser, os].filter(Boolean).join(' on ') || 'Unknown browser';
}

function rememberDevice(req, res, admin) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const rec = { id: crypto.randomBytes(8).toString('hex'), hash: tokenHash(token), user: admin.username, pw: admin.changedAt ?? null, name: deviceName(req.headers['user-agent']), created: now, lastSeen: now, lastIp: clientIp(req), expires: now + REMEMBER_MS, secure: secureRequest(req) };
  remembered.set(rec.hash, rec);
  for (const r of [...remembered.values()].sort((a, b) => b.lastSeen - a.lastSeen).slice(REMEMBER_MAX)) forgetDevice(r);
  saveRemembered();
  setCookie(req, res, token, REMEMBER_MS / 1000, deviceCookieName(req));
}

function forgetDevice(rec) {
  remembered.delete(rec.hash);
  viewerCsrf.delete(rec.id);
  rememberedDirty = true;
}

function rememberedFor(req) {
  const token = parseCookies(req.headers.cookie)[deviceCookieName(req)];
  if (!token) return null;
  const rec = remembered.get(tokenHash(token));
  return rec && rec.secure === secureRequest(req) && rec.expires > Date.now() ? rec : null;
}

// View-only access from a remembered device, shaped like a session for the routes that read
function getViewer(req) {
  const rec = rememberedFor(req);
  if (!rec) return null;
  rec.lastSeen = Date.now();
  rec.lastIp = clientIp(req);
  rememberedDirty = true;
  if (!viewerCsrf.has(rec.id)) viewerCsrf.set(rec.id, crypto.randomBytes(32).toString('base64url'));
  return { user: rec.user, csrf: viewerCsrf.get(rec.id), readOnly: true, device: rec };
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (!sessionExpired(s, now)) continue;
    sessions.delete(id);
    sessionsDirty = true;
  }
  if (sessionsDirty) saveSessions();
  for (const r of remembered.values()) if (r.expires <= now) forgetDevice(r);
  for (const [k, v] of loginFailures) if (now - v.last > 24 * 3600 * 1000) loginFailures.delete(k);
}, 60 * 1000).unref();

const loginFailures = new Map(); // key -> { count, last, lockedUntil }

function lockRemaining(key) {
  const f = loginFailures.get(key);
  return f && f.lockedUntil > Date.now() ? Math.ceil((f.lockedUntil - Date.now()) / 1000) : 0;
}

function registerFailure(key, freeAttempts) {
  const now = Date.now();
  const f = loginFailures.get(key) || { count: 0, last: 0, lockedUntil: 0 };
  if (now - f.last > 3600 * 1000) f.count = 0;
  f.count++;
  f.last = now;
  if (f.count >= freeAttempts) f.lockedUntil = now + Math.min(30000 * 2 ** (f.count - freeAttempts), 3600 * 1000);
  loginFailures.set(key, f);
}

// ---------------------------------------------------------------------------
// HTTP plumbing

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');

function securityHeaders(req, res) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Cache-Control', 'no-store');
  if (req.socket.encrypted) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

// Larger data responses are gzipped. Only these read-only GETs: they hold no secrets or tokens
// (so compression can't leak one, as in BREACH), and they are the ones fetched every refresh.
const GZIP_JSON = new Set(['/api/dashboard', '/api/services', '/api/vms', '/api/history', '/api/updates', '/api/docs', '/api/energy/report', '/api/security']);
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const req = res.req;
  const zip = body.length > 2048 && req?.method === 'GET' && GZIP_JSON.has(req.url.split('?')[0]) && acceptsGzip(req);
  const out = zip ? zlib.gzipSync(body) : body;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length, ...(zip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}) });
  res.end(out);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

function redirect(res, location) {
  res.writeHead(303, { Location: location });
  res.end();
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return reject(Object.assign(new UserError('Content-Type must be application/json'), { status: 415 }));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new UserError('Request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch {
        reject(Object.assign(new UserError('Invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const allowedHosts = new Set();
function initAllowedHosts() {
  allowedHosts.clear();
  const ports = [listeners.https?.port, listeners.http?.port].filter(Boolean);
  const names = [HOST.includes(':') ? `[${HOST}]` : HOST];
  if (HOST === '127.0.0.1' || HOST === '::1') names.push('localhost', '127.0.0.1', '[::1]');
  for (const extra of String(process.env.ALLOWED_HOSTS || '').split(',')) if (extra.trim()) names.push(extra.trim().toLowerCase());
  // the dashboard address set in Admin (a domain name): answered on too
  const own = config.settings?.dashboard?.linkUrl;
  if (own) {
    const u = new URL(own);
    names.push(u.host.toLowerCase());
    if (!u.port) names.push(u.hostname.toLowerCase());
  }
  for (const n of names) {
    if (/:\d+$/.test(n) && !n.endsWith(']')) allowedHosts.add(n);
    else {
      for (const p of ports) allowedHosts.add(`${n}:${p}`);
      allowedHosts.add(n.replace(/:\d+$/, '')); // default ports and reverse proxies (e.g. tailscale serve)
    }
  }
}

function hostAllowed(h) {
  return typeof h === 'string' && allowedHosts.has(h.toLowerCase());
}

// Blocks cross-site state-changing requests in addition to the CSRF token and SameSite cookie.
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      if (o.host.toLowerCase() !== String(req.headers.host).toLowerCase() && !allowedHosts.has(o.host.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function csrfOk(req, session) {
  const token = req.headers['x-csrf-token'];
  if (typeof token !== 'string' || !session) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(session.csrf);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Static files are loaded once into memory from an explicit allow-list.
const STATIC = {};
const PUBLIC_ASSETS = new Set(['/static/css/style.css', '/static/js/login.js', '/static/js/setup.js', '/static/js/common.js', '/static/js/look.js', '/static/favicon.svg', '/static/js/offline.js',
  '/static/js/icons.js', '/static/fonts/inter-5.3.0.woff2', '/static/licenses/Inter-OFL.txt', '/static/licenses/Lucide-LICENSE.txt', '/static/licenses/world-atlas-LICENSE.txt',
  '/static/icons/icon-192.png', '/static/icons/icon-512.png', '/static/icons/maskable-512.png', '/static/icons/apple-touch-icon.png']);
const DASHBOARD_ASSETS = new Set(['/static/js/vms.js', '/static/js/dashboard.js', '/static/js/wall.js', '/static/js/rack.js', '/static/js/models.js', '/static/js/services.js', '/static/js/energy.js', '/static/js/claude.js', '/static/js/climate.js', '/static/js/netsec.js', '/static/js/worldmap.js']);
function loadStatic() {
  const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
  const files = {
    'login.html': 'login.html',
    'setup.html': 'setup.html',
    '/static/js/setup.js': 'js/setup.js',
    'dashboard.html': 'dashboard.html',
    'admin.html': 'admin.html',
    'services.html': 'services.html',
    'docs.html': 'docs.html',
    'updates.html': 'updates.html',
    'log.html': 'log.html',
    'energy.html': 'energy.html',
    'security.html': 'security.html',
    '/static/js/security.js': 'js/security.js',
    '/static/js/worldmap.js': 'js/worldmap.js',
    'wall.html': 'wall.html',
    'status.html': 'status.html',
    'vms.html': 'vms.html',
    '/static/js/vms.js': 'js/vms.js',
    'report.html': 'report.html',
    '/static/js/report.js': 'js/report.js',
    'offline.html': 'offline.html',
    '/static/js/status.js': 'js/status.js',
    '/sw.js': 'sw.js',
    '/static/js/offline.js': 'js/offline.js',
    '/static/icons/icon-192.png': 'icons/icon-192.png',
    '/static/icons/icon-512.png': 'icons/icon-512.png',
    '/static/icons/maskable-512.png': 'icons/maskable-512.png',
    '/static/icons/apple-touch-icon.png': 'icons/apple-touch-icon.png',
    '/static/js/energy.js': 'js/energy.js',
    '/static/js/updates.js': 'js/updates.js',
    '/static/js/log.js': 'js/log.js',
    '/static/js/services.js': 'js/services.js',
    '/static/js/docs.js': 'js/docs.js',
    '/static/js/markdown.js': 'js/markdown.js',
    '/static/css/style.css': 'css/style.css',
    '/static/js/common.js': 'js/common.js',
    '/static/js/login.js': 'js/login.js',
    '/static/js/dashboard.js': 'js/dashboard.js',
    '/static/js/wall.js': 'js/wall.js',
    '/static/js/claude.js': 'js/claude.js',
    '/static/js/climate.js': 'js/climate.js',
    '/static/js/netsec.js': 'js/netsec.js',
    '/static/js/look.js': 'js/look.js',
    '/static/js/rack.js': 'js/rack.js',
    '/static/js/models.js': 'js/models.js',
    '/static/js/admin.js': 'js/admin.js',
    '/static/js/catalog.js': 'js/catalog.js',
    '/static/favicon.svg': 'favicon.svg',
    '/static/js/icons.js': 'js/icons.js',
    '/static/fonts/inter-5.3.0.woff2': 'fonts/inter-5.3.0.woff2',
    '/static/licenses/Inter-OFL.txt': 'licenses/Inter-OFL.txt',
    '/static/licenses/Lucide-LICENSE.txt': 'licenses/Lucide-LICENSE.txt',
    '/static/licenses/world-atlas-LICENSE.txt': 'licenses/world-atlas-LICENSE.txt',
  };
  for (const [key, rel] of Object.entries(files)) {
    const body = fs.readFileSync(path.join(PUBLIC_DIR, rel));
    const type = types[path.extname(rel)];
    // compressed once here; the ETag lets a browser keep its copy until the file changes (a deploy)
    const gz = /^(text\/|image\/svg)/.test(type) ? zlib.gzipSync(body, { level: 9 }) : null;
    STATIC[key] = { body, type, gz: gz && gz.length < body.length ? gz : null, etag: `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 22)}"` };
  }
}

// The user guide PDF (about 11 MB), read from disk on each request instead of kept in memory
const GUIDE_FILE = path.join(PUBLIC_DIR, 'guide', 'homelab-lookout-guide.pdf');
function sendGuide(req, res) {
  let st;
  try {
    st = fs.statSync(GUIDE_FILE);
  } catch {
    return sendError(res, 404, 'The user guide is not installed');
  }
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers = { 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-cache', ETag: etag, 'Content-Disposition': 'inline; filename="Homelab Lookout - User guide.pdf"' };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(GUIDE_FILE).on('error', () => res.destroy()).pipe(res);
}

const acceptsGzip = (req) => /\bgzip\b/.test(String(req?.headers['accept-encoding'] || ''));

function sendStatic(res, key) {
  const f = STATIC[key];
  const req = res.req;
  // The font's name carries its version, so it can be cached for good; everything else is checked
  // with the server on each use (a 304 without a body when it hasn't changed)
  const cache = key.startsWith('/static/fonts/') ? 'public, max-age=31536000, immutable' : 'private, no-cache';
  const headers = { 'Content-Type': f.type, 'Cache-Control': cache, ETag: f.etag, Vary: 'Accept-Encoding' };
  if (req?.headers['if-none-match'] === f.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const body = f.gz && acceptsGzip(req) ? f.gz : f.body;
  res.writeHead(200, { ...headers, 'Content-Length': body.length, ...(body === f.gz ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(req?.method === 'HEAD' ? undefined : body);
}

// ---------------------------------------------------------------------------
// Background images
//
// Only JPEG, PNG and WebP are accepted, identified by their content (never SVG, which can
// carry scripts). Metadata that may hold GPS position, camera details or comments
// (EXIF, XMP, IPTC, PNG text chunks) is removed before the file is stored. A JPEG's
// EXIF orientation is kept, so portrait photos still display upright.

const BACKGROUND_DIR = path.join(DATA_DIR, 'backgrounds');

function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function exifOrientation(app1) {
  if (app1.length < 14 || app1.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
  const t = app1.subarray(6);
  const le = t.toString('latin1', 0, 2) === 'II';
  const r16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const r32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  try {
    const ifd = r32(4);
    const n = r16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (r16(e) === 0x0112) {
        const v = r16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch {
    /* malformed EXIF: ignore */
  }
  return null;
}

function orientationSegment(v) {
  // APP1 with a minimal big-endian TIFF holding only the Orientation tag
  const tiff = Buffer.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, v, 0, 0, 0, 0, 0, 0]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const hdr = Buffer.from([0xff, 0xe1, 0, 0]);
  hdr.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([hdr, payload]);
}

function stripJpeg(buf) {
  const out = [buf.subarray(0, 2)];
  let pos = 2;
  let orientation = null;
  let scan = false;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) break;
    const m = buf[pos + 1];
    if (m === 0xff) {
      pos++;
      continue;
    }
    if (m === 0xda) {
      out.push(buf.subarray(pos)); // start of scan: the rest is image data
      scan = true;
      break;
    }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      out.push(buf.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    const end = pos + 2 + buf.readUInt16BE(pos + 2);
    if (end > buf.length || end < pos + 4) break;
    if (m === 0xe1) orientation = exifOrientation(buf.subarray(pos + 4, end)) || orientation; // EXIF/XMP: dropped
    else if (m !== 0xed && m !== 0xfe) out.push(buf.subarray(pos, end)); // IPTC (APP13) and comments dropped
    pos = end;
  }
  if (!scan) throw new UserError('Invalid or truncated JPEG');
  if (orientation && orientation !== 1) out.splice(1, 0, orientationSegment(orientation));
  return Buffer.concat(out);
}

function stripPng(buf) {
  const drop = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
  const out = [buf.subarray(0, 8)];
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + buf.readUInt32BE(pos);
    if (end > buf.length) break;
    if (!drop.has(type)) out.push(buf.subarray(pos, end));
    if (type === 'IEND') return Buffer.concat(out);
    pos = end;
  }
  throw new UserError('Invalid or truncated PNG');
}

function stripWebp(buf) {
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    if (pos + 8 + size > buf.length) throw new UserError('Invalid or truncated WebP');
    const end = Math.min(pos + 8 + size + (size & 1), buf.length);
    if (id !== 'EXIF' && id !== 'XMP ') {
      const c = Buffer.from(buf.subarray(pos, end));
      if (id === 'VP8X' && c.length > 8) c[8] &= ~0x0c; // clear EXIF/XMP flags
      chunks.push(c);
    }
    pos = end;
  }
  if (!chunks.length) throw new UserError('Invalid WebP');
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const hdr = Buffer.alloc(8);
  hdr.write('RIFF', 0, 'latin1');
  hdr.writeUInt32LE(body.length, 4);
  return Buffer.concat([hdr, body]);
}

function sanitizeImage(buf) {
  const mime = sniffImage(buf);
  if (!mime) throw new UserError('Only JPEG, PNG and WebP images are supported');
  const clean = mime === 'image/jpeg' ? stripJpeg(buf) : mime === 'image/png' ? stripPng(buf) : stripWebp(buf);
  return { mime, data: clean };
}

// An SVG logo is accepted only as a plain drawing: no scripts, event handlers, embedded HTML,
// entities or references to anything outside the file. It is also only ever served as an image
// with a sandboxing CSP (svgHeaders), so even a drawing that slipped through could not run code.
function sanitizeSvg(buf) {
  if (buf.length > 512 * 1024) throw new UserError('SVG too large (max 512 KB)');
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text) || !/<\/svg>\s*$/i.test(text)) throw new UserError('Not an SVG image');
  const bad = [/<script/i, /<foreignObject/i, /<!DOCTYPE/i, /<!ENTITY/i, /\son[a-z]+\s*=/i, /javascript:/i, /@import/i, /url\(\s*['"]?(?!#)/i, /<(iframe|embed|object|audio|video|image|a)\b/i, /\b(xlink:)?href\s*=\s*['"]\s*(?!#)/i];
  if (bad.some((re) => re.test(text))) throw new UserError('This SVG contains scripts, links or embedded files; save it as a plain drawing or use PNG');
  return { mime: 'image/svg+xml', data: Buffer.from(text) };
}

function sanitizeLogo(buf) {
  return sniffImage(buf) ? sanitizeImage(buf) : sanitizeSvg(buf);
}

function svgHeaders(res) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
}

// Built-in icons (the Lucide subset the pages use), read once for drawing a logo on the server
let iconShapes = null;
function logoIconSvg(name, color, bare = false) {
  if (!iconShapes) {
    try {
      iconShapes = JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'icons.js'), 'utf8').match(/const HD_ICONS = (\{[\s\S]*?\});\n/)[1]);
    } catch {
      iconShapes = {};
    }
  }
  const esc = (v) => String(v).replace(/[^a-zA-Z0-9 .,#-]/g, '');
  const parts = (iconShapes[name] || []).map(([tag, attrs]) => `<${esc(tag)} ${Object.entries(attrs).map(([k, v]) => `${esc(k)}="${esc(v)}"`).join(' ')}/>`).join('');
  const c = LOGO_COLORS[color] || LOGO_COLORS.blue;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${bare ? '' : '<rect width="64" height="64" rx="14" fill="#16191e"/>'}<g transform="translate(14 14) scale(1.5)" fill="none" stroke="${c}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${parts}</g></svg>`;
}

// The current logo as one image: the top bar, the sign-in page and the browser tab all load /logo
function sendLogo(req, res) {
  const logo = config.settings.appearance.logo || { kind: 'default' };
  let mime = 'image/svg+xml';
  let data = null;
  // ?bare=1: a built-in icon without its dark tile (for drawing the app icon on the theme colour)
  if (logo.kind === 'icon') data = Buffer.from(logoIconSvg(logo.name, logo.color, new URL(req.url, 'http://x').searchParams.get('bare') === '1'));
  else if (logo.kind === 'file') {
    const rec = config.icons.find((i) => i.id === logo.id);
    try {
      if (rec) {
        data = fs.readFileSync(path.join(ICON_DIR, rec.id));
        mime = rec.mime;
      }
    } catch {
      data = null;
    }
  }
  if (!data) return sendStatic(res, '/static/favicon.svg');
  const etag = `"logo-${crypto.createHash('sha256').update(data).digest('hex').slice(0, 16)}"`;
  if (mime === 'image/svg+xml') svgHeaders(res);
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': imageType(mime), 'Content-Length': data.length, ETag: etag, 'Cache-Control': 'no-cache' });
  return res.end(data);
}

// --- Fetching from the internet (the provider's logo) ---
// Only https, only public addresses (checked again after every redirect, and the connection goes to
// the address that was checked), size and time limited. PUBLIC_FETCH_ALLOW_LOCAL, PUBLIC_FETCH_CA
// and PUBLIC_FETCH_ONLY (the hosts it may reach) exist for the tests.
function isPublicAddress(ip) {
  if (process.env.PUBLIC_FETCH_ALLOW_LOCAL === '1') return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)));
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPublicAddress(v.slice(7));
  return !(v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff'));
}

async function fetchPublic(link, { accept = '*/*', maxBytes = 1 << 20, hops = 4, agent = 'homelab-dashboard (logo lookup)' } = {}) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new UserError('Not a valid link');
  }
  for (let i = 0; i <= hops; i++) {
    if (url.protocol !== 'https:') throw new UserError('Only https:// links are fetched');
    if (url.username || url.password) throw new UserError('Links with a user name or password are not fetched');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port ? Number(url.port) : 443;
    if (process.env.PUBLIC_FETCH_ONLY && !process.env.PUBLIC_FETCH_ONLY.split(',').includes(host)) throw new UserError(`${host} is not reachable from the tests`);
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.promises.lookup(host, { all: true }).catch(() => []);
    if (!addrs.length) throw new UserError(`Could not find ${host}`);
    if (!addrs.every((a) => isPublicAddress(a.address))) throw new UserError(`${host} is not on the public internet`);
    const ca = process.env.PUBLIC_FETCH_CA ? fs.readFileSync(process.env.PUBLIC_FETCH_CA) : undefined;
    const sock = new Promise((resolve, reject) => {
      const t = tls.connect({ host: addrs[0].address, port, servername: net.isIP(host) ? undefined : host, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'], rejectUnauthorized: true, ...(ca ? { ca } : {}),
        checkServerIdentity: (_h, cert) => tls.checkServerIdentity(host, cert) });
      const timer = setTimeout(() => t.destroy(new UserError('Connection timed out')), 8000);
      t.once('secureConnect', () => (clearTimeout(timer), resolve(t)));
      t.once('error', (e) => (clearTimeout(timer), reject(friendlyNetError(e))));
    });
    const r = await httpsRequest(sock, `${host.includes(':') ? `[${host}]` : host}:${port}`, { path: `${url.pathname}${url.search}`, headers: { Accept: accept, 'User-Agent': agent }, binary: true, timeoutMs: 8000, maxBytes });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.location) {
      url = new URL(r.headers.location, url);
      continue;
    }
    if (r.status !== 200) throw new UserError(`HTTP ${r.status} from ${host}`);
    return { url, body: r.body, type: String(r.headers['content-type'] || '') };
  }
  throw new UserError('Too many redirects');
}

// A logo file from the web: PNG/JPEG/WebP/SVG as for uploads, or the PNG inside a .ico
function webLogo(buf) {
  if (buf.length > 6 && buf.readUInt16LE(0) === 0 && buf.readUInt16LE(2) === 1) {
    let best = null;
    for (let i = 0, n = buf.readUInt16LE(4); i < n && 6 + i * 16 + 16 <= buf.length; i++) {
      const size = buf.readUInt32LE(6 + i * 16 + 8);
      const off = buf.readUInt32LE(6 + i * 16 + 12);
      if (off + size <= buf.length && sniffImage(buf.subarray(off, off + 8)) === 'image/png' && (!best || size > best.size)) best = { size, off };
    }
    if (!best) throw new UserError('Only an old-style .ico, no PNG inside');
    return sanitizeImage(buf.subarray(best.off, best.off + best.size));
  }
  return sanitizeLogo(buf);
}

// The provider's logo, found from who owns the public IP: the registry record (RDAP) names the
// provider's domains (its e-mail addresses and links), then that website's own icon is used.
const RDAP_BASE = process.env.RDAP_URL || 'https://rdap.org';
const REGISTRIES = /(^|\.)(ripe\.net|arin\.net|apnic\.net|lacnic\.net|afrinic\.net|rdap\.org|iana\.org|nic\.ad\.jp)$/;
const registrable = (d) => {
  const parts = d.toLowerCase().replace(/\.$/, '').split('.');
  return parts.length > 2 && /^(co|com|net|org|ac|gov|or|ne)$/.test(parts[parts.length - 2]) ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
};

async function findCarrierLogo(isp, ip) {
  const counts = new Map();
  let country = null;
  const bump = (d, n = 1) => {
    const r = registrable(d);
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(r) && !REGISTRIES.test(r)) counts.set(r, (counts.get(r) || 0) + n);
  };
  const tried = [];
  try {
    const r = await fetchPublic(`${RDAP_BASE}/ip/${encodeURIComponent(ip)}`, { accept: 'application/rdap+json, application/json' });
    const j = JSON.parse(r.body.toString('utf8'));
    if (typeof j.country === 'string' && /^[A-Za-z]{2}$/.test(j.country)) country = j.country.toLowerCase();
    const walk = (o, depth) => {
      if (depth > 8 || o === null || o === undefined) return;
      if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
      if (typeof o === 'object') return Object.values(o).forEach((x) => walk(x, depth + 1));
      if (typeof o !== 'string') return;
      for (const m of o.matchAll(/[a-z0-9._%+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) bump(m[1]);
      for (const m of o.matchAll(/https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) bump(m[1]);
    };
    walk(j, 0);
  } catch (e) {
    tried.push(`registry: ${e.message}`);
  }
  // the provider's own name as a domain too (Telenor Norge → telenor.no, telenor.com)
  const word = String(isp || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, '').split(' ').find((w) => w.length >= 3);
  if (word) {
    // its own domains first, then its name as a domain, and only then other domains the record names
    // (an IP block can be registered by someone else, and their logo would be the wrong one)
    for (const [d, n] of counts) if (d.split('.')[0].includes(word)) counts.set(d, n + 100);
    if (country && country !== 'us') bump(`${word}.${country}`, 50);
    bump(`${word}.com`, 49);
  }
  const domains = [...counts].sort((a, b) => b[1] - a[1]).map(([d]) => d).slice(0, 4);
  for (const domain of domains) {
    const links = [];
    try {
      const page = await fetchPublic(`https://${domain}/`, { accept: 'text/html', maxBytes: 768 << 10 });
      const html = page.body.toString('utf8');
      for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
        const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1]?.toLowerCase() || '';
        const href = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1];
        if (!href || !/icon/.test(rel) || /mask-icon/.test(rel)) continue;
        const size = Number(/\bsizes\s*=\s*["']?(\d+)/i.exec(tag)?.[1] || 0);
        const score = (/apple-touch/.test(rel) ? 300 : 0) + (/\.svg(\?|$)/i.test(href) ? 250 : 0) + Math.min(size, 256) - (/\.ico(\?|$)/i.test(href) ? 200 : 0);
        try {
          links.push({ url: new URL(href.replace(/&amp;/g, '&'), page.url).href, score });
        } catch {
          /* a broken link */
        }
      }
    } catch (e) {
      tried.push(`${domain}: ${e.message}`);
    }
    links.sort((a, b) => b.score - a.score);
    for (const link of [...links.slice(0, 3).map((l) => l.url), `https://${domain}/apple-touch-icon.png`, `https://${domain}/favicon.ico`]) {
      try {
        const got = await fetchPublic(link, { accept: 'image/*' });
        const icon = storeIcon(got.body, `carrier:${domain}`, webLogo);
        return { domain, iconId: icon.id, from: link };
      } catch (e) {
        tried.push(`${link}: ${e.message}`);
      }
    }
  }
  return { domain: null, iconId: null, error: domains.length ? `No usable logo on ${domains.join(', ')}` : 'The registry named no website for this provider', tried: tried.slice(0, 12) };
}

function currentWan() {
  for (const h of config.hosts.filter((x) => x.type === 'unifi')) {
    const w = results.get(h.id)?.data?.health?.wan;
    if (w?.ip) return w;
  }
  return null;
}

let carrierRunning = null;
function carrierLogoSoon(force = false) {
  if (config.settings.dashboard.carrierLogo?.kind !== 'auto' || carrierRunning) return carrierRunning;
  const wan = currentWan();
  if (!wan?.isp) return null;
  const c = alertState.carrier || {};
  if (!force && c.isp === wan.isp && (c.iconId || Date.now() - (c.at || 0) < 7 * 864e5)) return null; // known, or tried this week
  carrierRunning = findCarrierLogo(wan.isp, wan.ip).then((r) => {
    alertState.carrier = { isp: wan.isp, at: Date.now(), ...r };
    alertsDirty = true;
    saveAlertState();
    if (r.iconId) event('network', `Logo found for ${wan.isp} at ${r.domain}`, r.from);
    else event('network', `No logo found for ${wan.isp}`, [r.error, ...(r.tried || [])].join('; '));
    pruneIcons();
    saveConfig();
    return alertState.carrier;
  }).catch((e) => log('Provider logo lookup failed:', e.message)).finally(() => (carrierRunning = null));
  return carrierRunning;
}

function carrierLogoUrl() {
  const cl = config.settings.dashboard.carrierLogo || { kind: 'auto' };
  if (cl.kind === 'file') return config.icons.some((i) => i.id === cl.id) ? `/media/icon/${cl.id}` : null;
  if (cl.kind !== 'auto') return null;
  const c = alertState.carrier;
  return c?.iconId && config.icons.some((i) => i.id === c.iconId) && c.isp === currentWan()?.isp ? `/media/icon/${c.iconId}` : null;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const declared = parseInt(req.headers['content-length'] || '0', 10);
    if (declared > maxBytes) {
      req.resume();
      return reject(Object.assign(new UserError(`Image too large (max ${maxBytes >> 20} MB)`), { status: 413 }));
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new UserError(`Image too large (max ${maxBytes >> 20} MB)`), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Stored images are only ever sent as images (whatever a config file or backup might say)
const imageType = (mime) => (['image/jpeg', 'image/png', 'image/webp', 'image/svg+xml'].includes(mime) ? mime : 'application/octet-stream');

function backgroundVisible(session) {
  return Boolean(session) || config.settings.dashboard.public;
}

// Per-request appearance: CSS custom properties and the background image URL.
function appearanceCss(session) {
  const a = config.settings.appearance;
  const n = (v, min, max, d) => (Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d);
  let css = `:root{--bg-blur:${n(a.blur, 0, 40, 0)}px;--bg-dim:${n(a.dim, 0, 90, 0) / 100};--card-alpha:${n(a.cardOpacity, 30, 100, 100) / 100};}\n`;
  if (a.background.type === 'image' && /^[0-9a-f]{32}$/.test(a.background.imageId) && backgroundVisible(session))
    css += `.app-bg{background-image:url("/media/bg/${a.background.imageId}");}\n`;
  return css;
}

function htmlAttrs(session) {
  const a = config.settings.appearance;
  const bg =
    a.background.type === 'builtin' ? a.background.builtin : a.background.type === 'image' && backgroundVisible(session) ? 'image' : 'none';
  // Both go into the page's HTML: only values from the fixed lists, checked here as well
  const theme = THEMES.includes(a.theme) ? a.theme : 'auto';
  const accent = ACCENTS.includes(a.accent) ? a.accent : 'theme';
  return `data-theme="${theme}" data-accent="${accent}" data-bg="${[...BUILTIN_BACKGROUNDS, 'image', 'none'].includes(bg) ? bg : 'none'}"`;
}

// The bar colour of the installed app follows the theme (its --surface colour)
const THEME_COLORS = {
  light: '#fbfbfc', dark: '#08090a', nord: '#3b4252', dracula: '#282a36', 'catppuccin-mocha': '#1e1e2e', 'catppuccin-latte': '#eff1f5',
  'solarized-dark': '#073642', 'solarized-light': '#fdf6e3', 'gruvbox-dark': '#282828', 'tokyo-night': '#1a1b26',
  graphite: '#0e0e0f', oled: '#000000', ocean: '#06121f', forest: '#0a110f', ember: '#0d0b08', 'rose-pine': '#191724', synthwave: '#120820', arctic: '#f3f7fb', sandstone: '#f5f1ea', 'high-contrast': '#000000',
};

function appHead() {
  const theme = config.settings.appearance.theme;
  const color = THEME_COLORS[theme]
    ? `<meta name="theme-color" content="${THEME_COLORS[theme]}">`
    : `<meta name="theme-color" content="${THEME_COLORS.light}" media="(prefers-color-scheme: light)"><meta name="theme-color" content="${THEME_COLORS.dark}" media="(prefers-color-scheme: dark)">`;
  // use-credentials: the app gets its name from the dashboard title only when signed in
  return `<link rel="preload" href="/static/fonts/inter-5.3.0.woff2" as="font" type="font/woff2" crossorigin><link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">${color}<link rel="apple-touch-icon" href="${appIconUrl(180)}"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default">\n</head>`;
}

// The app icon: drawn from the logo, else the shipped one (?v= changes with the picture, so it is fetched again)
function appIconUrl(k) {
  const id = config.settings.appearance.appIcons?.[k];
  if (id) return `/app-icon/${k}.png?v=${id.slice(0, 12)}`;
  return { 180: '/static/icons/apple-touch-icon.png', 192: '/static/icons/icon-192.png', 512: '/static/icons/icon-512.png', maskable: '/static/icons/maskable-512.png' }[k];
}

// Installable app. The name is the dashboard title for those who may see the dashboard,
// otherwise just "Homelab Lookout"; nothing else in it says anything about the lab.
function manifest(sees) {
  const name = sees ? config.settings.dashboard.title : 'Homelab Lookout';
  return {
    id: '/',
    name,
    short_name: name.length > 12 ? 'Lookout' : name,
    description: 'Homelab Lookout: your homelab at a glance',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    background_color: '#08090a',
    theme_color: THEME_COLORS[config.settings.appearance.theme] || THEME_COLORS.dark,
    icons: [
      { src: appIconUrl(192), sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: appIconUrl(512), sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: appIconUrl('maskable'), sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

function sendPage(res, key, session, edit = (html) => html) {
  const html = edit(STATIC[key].body.toString('utf8').replace('<html lang="en">', `<html lang="en" ${htmlAttrs(session)}>`).replace('</head>', appHead()));
  const body = Buffer.from(html);
  res.writeHead(200, { 'Content-Type': STATIC[key].type, 'Content-Length': body.length });
  res.end(body);
}

// ---------------------------------------------------------------------------
// Routes

// What visitors of a public dashboard don't get: addresses (UniFi reports WAN and LAN IPs) and
// software versions, which tell an attacker what to try. Names and status stay.
function forVisitors(payload) {
  payload.notices = []; // they carry the public IP
  payload.devices = payload.devices.map((d) => ({ ...d, alerts: null, lookout: [] }));
  payload.attention = payload.attention.map((a) => ({ ...a, incidentId: null, ack: a.ack ? { at: a.ack.at } : null })); // not who
  payload.unifi = payload.unifi.map((h) => (h.data ? {
    ...h,
    data: {
      ...h.data,
      health: h.data.health ? { ...h.data.health, wan: h.data.health.wan ? { ...h.data.health.wan, ip: null } : null } : null,
      devices: h.data.devices.map(({ ip, version, upgradable, upgradeTo, ...d }) => d),
    },
  } : h));
  payload.synology = payload.synology.map((h) => (h.data ? { ...h, data: { ...h.data, system: { ...h.data.system, version: null, upgradeAvailable: false } } } : h));
  payload.omada = payload.omada.map((h) => (h.data ? { ...h, data: { ...h.data, devices: h.data.devices.map(({ ip, version, upgradable, ...d }) => d) } } : h));
  payload.snmp = payload.snmp.map((h) => (h.data ? { ...h, data: { ...h.data, system: { ...h.data.system, descr: null, location: null } } } : h));
  payload.truenas = payload.truenas.map((h) => (h.data ? { ...h, data: { ...h.data, system: { ...h.data.system, version: null } } } : h));
  // what the guest agent tells about a VM (its addresses, its OS) and disk serial numbers
  payload.proxmox = payload.proxmox.map((h) => (h.data ? {
    ...h,
    data: {
      ...h.data,
      nodes: h.data.nodes.map((n) => (n.disks ? { ...n, disks: n.disks.map(({ serial, ...x }) => x) } : n)),
      guests: h.data.guests.map((g) => (g.agent ? { ...g, agent: { ...g.agent, ips: [], os: null } } : g)),
    },
  } : h));
  if (payload.security) payload.security = { ...payload.security, inside: [], home: null }; // which of your machines, and where you are
  payload.claude = null; // how much Claude is used is the owner's own business
  return payload;
}

// What needs attention, worst first, tied to the device or service it is about
function attentionList() {
  const rank = { critical: 0, warning: 1 };
  const wins = activeMaintenance();
  const all = alertConditions(true);
  const deps = dependencyCauses(all);
  return [...all].map(([key, c]) => {
    const host = config.hosts.find((h) => h.id === c.owner);
    const chk = c.type === 'checkin' ? config.checkins.find((x) => x.id === c.owner) : null;
    const win = maintenanceFor(c, wins);
    const deviceId = c.device || host?.deviceId || null;
    const dev = deviceId && config.devices.find((d) => d.id === deviceId);
    const svc = c.type === 'service' ? config.services.find((x) => x.id === c.owner) : null;
    const agent = config.agents.find((x) => x.id === c.owner); // a VM's agent: named after the VM, not its server
    const subject = agent?.name || dev?.name || svc?.name || chk?.name || null;
    // titles read "titan: PS2 failed"; the subject is shown separately
    const text = subject && c.title.startsWith(`${subject}: `) ? c.title.slice(subject.length + 2) : c.title;
    // a TrueNAS alert's own text says more than "TrueNAS critical"
    const own = c.type === 'nas' && c.detail;
    return { key, type: c.type, severity: c.severity, subject, text: own ? c.detail : text, detail: own ? text : c.detail, deviceId: dev ? deviceId : null, serviceId: svc?.id || null, since: alertState.active[key]?.since || null, snoozedUntil: snoozedUntil(key, c.severity), maintenance: win ? { name: win.name, until: win.until } : null,
      behind: deps.behind.has(key) ? { deviceId: deps.behind.get(key).id, name: deps.behind.get(key).name } : null,
      behindCount: c.type === 'offline' && deviceId && deps.byRoot.has(deviceId) ? deps.byRoot.get(deviceId).length : 0,
      incidentId: openIncidentFor(key)?.id || null, ack: openIncidentFor(key)?.ack || null, muted: mutedFor(c) };
  }).filter((a) => !a.deviceId || !config.devices.find((d) => d.id === a.deviceId)?.hidden)
    .sort((a, b) => rank[a.severity] - rank[b.severity] || (a.subject || '').localeCompare(b.subject || ''));
}

// Snoozed warnings: left out of the top of Home and the wall display for everyone until the time
// is up, or sooner if the problem gets worse (a warning that turns critical). The device itself
// still shows the problem, and notifications are sent as before.
const SNOOZE_DAYS = [1, 7];
function snoozedUntil(key, severity) {
  const z = alertState.snoozed[key];
  if (!z) return null;
  if (!(z.until > Date.now()) || (severity === 'critical' && z.severity !== 'critical')) {
    delete alertState.snoozed[key];
    alertsDirty = true;
    return null;
  }
  return z.until;
}

// The share of time up (0–1) over a range, from the 1/0 history; null without data
function uptimeOver(key, rangeMs) {
  const pts = histQuery(key, rangeMs, 500);
  return pts.length ? pts.reduce((a, [, v]) => a + v, 0) / pts.length : null;
}

// The public status page: services with a status check, their state and uptime; no links,
// addresses, descriptions or hardware
function statusPayload() {
  const sp = config.settings.dashboard.statusPage;
  const wins = activeMaintenance();
  const groups = [];
  for (const svc of [...config.services].sort((a, b) => (a.order || 0) - (b.order || 0))) {
    if (svc.hidden || !(svc.connection || svc.monitor)) continue;
    const check = serviceResults.get(svc.id)?.check;
    const maint = inMaintenance({ serviceId: svc.id }, wins);
    const key = `upsvc:${svc.id}`;
    let g = groups.find((x) => x.name === svc.group);
    if (!g) groups.push((g = { name: svc.group, services: [] }));
    g.services.push({
      name: svc.name,
      state: maint ? 'maintenance' : !check ? 'unknown' : check.up ? 'up' : 'down',
      uptime: { d1: uptimeOver(key, 86400e3), d7: uptimeOver(key, 7 * 86400e3), d30: uptimeOver(key, 30 * 86400e3), d90: uptimeOver(key, 90 * 86400e3) },
      days: histQuery(key, 90 * 86400e3, 90).map(([t, v]) => [t, round2(v)]),
    });
  }
  const all = groups.flatMap((g) => g.services);
  const shown = new Set(config.services.map((x) => x.id));
  const relevant = (w) => w.targets.all || w.targets.services.some((id) => shown.has(id)) || w.targets.devices.some((id) => config.services.some((x) => x.deviceId === id));
  const now = Date.now();
  return {
    title: sp.title || `${config.settings.dashboard.title} status`,
    overall: all.some((x) => x.state === 'down') ? 'down' : all.some((x) => x.state === 'maintenance') ? 'maintenance' : all.length ? 'up' : 'unknown',
    groups,
    maintenance: config.maintenance.filter(relevant).map((w) => publicMaintenance(w, now)).filter((w) => w.active || w.next)
      .map((w) => ({ name: w.name, active: w.active, until: w.until, next: w.next })).slice(0, 10),
    generatedAt: now,
  };
}

function servicesSummary() {
  const checked = config.services.filter((s) => (s.connection || s.monitor) && !s.hidden).map((s) => serviceResults.get(s.id)?.check).filter(Boolean);
  return { total: config.services.filter((s) => !s.hidden).length, up: checked.filter((c) => c.up).length, down: checked.filter((c) => !c.up).length };
}

function dashboardPayload() {
  const s = config.settings.dashboard;
  const group = (type) =>
    config.hosts
      .filter((h) => h.type === type)
      .map((h) => {
        const r = results.get(h.id);
        return {
          id: h.id,
          name: h.name,
          ok: r ? r.ok : null,
          error: r && !r.ok ? r.error : null,
          updatedAt: r?.updatedAt ?? null,
          lastOkAt: r?.lastOkAt ?? null,
          data: r?.data ?? null,
        };
      });
  const devices = config.devices
    .filter((d) => !d.hidden)
    .map((d) => ({
      id: d.id,
      name: d.name,
      kind: d.kind,
      location: d.location,
      u: d.u,
      height: d.height,
      estimateW: d.estimateW,
      powerSource: d.powerSource || 'auto',
      powerFrom: powerSourceOf(d).kind, // what it is read from now
      parent: d.parent || null, // a device id, 'none', or null = automatic (UniFi uplink)
      reachedThrough: parentOf(d)?.id || null,
      alerts: d.alerts || null, // muted, own limits (signed in only)
      // Lookout agents running on the machine itself (a VM's agent shows with the VM)
      lookout: config.agents.filter((a) => a.deviceId === d.id && !a.guest).map(agentSummary),
      // storage that is filling up, and when it will be full at that pace
      growing: [...deviceHosts(d), ...config.agents.filter((a) => a.deviceId === d.id).map((a) => ({ type: 'agent', id: a.id, name: a.name }))].flatMap((h) => storagesOf(h, h.type === 'agent' ? agentState(config.agents.find((a) => a.id === h.id)).data : results.get(h.id)?.data).map((st) => ({ label: h.type === 'agent' ? `${h.name} ${st.label}` : st.label, pct: round2(st.pct), forecast: storageForecast(h.id, st) })))
        .filter((x) => x.forecast?.perMonth > 0).sort((a, b) => (a.forecast.days ?? 1e9) - (b.forecast.days ?? 1e9)).slice(0, 12),
      front: d.front || null,
      model: d.model || null,
      unifi: d.unifi,
      links: deviceLinks(d),
      connections: deviceHosts(d).map((h) => ({ id: h.id, type: h.type, node: h.type === 'proxmox' ? effectiveNode(h, d) : undefined, mac: h.type === 'omada' ? h.options?.mac || null : undefined })),
    }));
  return {
    title: s.title,
    carrier: s.carrier || null,
    carrierLogo: carrierLogoUrl(),
    notices: alertState.notices,
    refreshSeconds: s.refreshSeconds,
    homeServices: s.homeServices,
    vms: s.vms,
    layout: config.layout,
    wall: wallLayout(), // the default layout
    walls: wallLayouts(), // every one: a screen opens /wall?layout=<slug>
    cables: currentCables(),
    generatedAt: Date.now(),
    idrac: group('idrac'),
    proxmox: group('proxmox'),
    truenas: group('truenas'),
    synology: group('synology'),
    unifi: group('unifi'),
    snmp: group('snmp'),
    nut: group('nut'),
    omada: group('omada'),
    ping: group('ping'),
    shelly: group('shelly'),
    tasmota: group('tasmota'),
    hass: group('hass'),
    docker: group('docker'),
    portainer: group('portainer'),
    devices,
    rack: { ...config.rack }, // its items are `devices` (the page puts them back; not sent twice)
    power: powerSummary(),
    // with service alerts off, Home and the wall leave services out of "Needs you" and the top pill
    attention: attentionList().filter((a) => s.serviceAlerts || !a.serviceId),
    // maintenance on now: what it covers, so tiles and cards can say so
    maintenance: activeMaintenance().map((w) => ({ id: w.id, name: w.name, until: w.until, all: w.targets.all, devices: w.targets.devices, services: w.targets.services })),
    services: s.serviceAlerts ? servicesSummary() : null,
    claude: claudeSummary(),
    climate: climateSummary(),
    security: securitySummary('24h'),
  };
}

async function handleLogin(req, res) {
  const ip = clientIp(req) || '?';
  const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
  }
  const body = await readBody(req);
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password.slice(0, 1024) : '';
  const admin = readAdmin();
  if (!admin) return sendError(res, 503, 'No admin account exists. Run: node server.js set-admin');
  const userOk = crypto.timingSafeEqual(
    crypto.createHash('sha256').update(username).digest(),
    crypto.createHash('sha256').update(admin.username).digest()
  );
  const passOk = await verifyPassword(password, userOk ? admin.hash : DUMMY_HASH);
  if (!(userOk && passOk)) {
    registerFailure('ip:' + ip, 5);
    registerFailure('global', 20);
    event('sign-in', `Failed sign-in from ${ip}`);
    await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(400)));
    return sendError(res, 401, 'Invalid username or password');
  }
  loginFailures.delete('ip:' + ip);
  const old = getSession(req);
  if (old) sessions.delete(old.id);
  const keep = body.keep === true;
  createSession(req, res, admin.username, { keep });
  const known = rememberedFor(req);
  if (body.remember === true && !known) rememberDevice(req, res, admin);
  const ctx = requestCtx.getStore();
  if (ctx) ctx.user = admin.username;
  event('sign-in', `Signed in from ${ip}${keep ? ' (kept signed in for 30 days)' : ''}${body.remember === true && !known ? ' (device remembered for viewing)' : ''}`);
  sendJson(res, 200, { ok: true, remembered: Boolean(known) || body.remember === true });
}

function findHost(id) {
  const h = config.hosts.find((x) => x.id === id);
  if (!h) throw Object.assign(new UserError('Host not found'), { status: 404 });
  return h;
}

function forgetHost(id) {
  results.delete(id);
  for (const m of [dockerPrev, dockerRestarts]) for (const k of m.keys()) if (k.startsWith(`${id}|`)) m.delete(k);
  for (const k of lastSample.keys()) if (k === `idrac:${id}` || k.startsWith(`poe:${id}:`)) lastSample.delete(k);
  for (const k of unifiSessions.keys()) if (k.startsWith(id + '|')) unifiSessions.delete(k);
  for (const k of redfishPathCache.keys()) if (k.startsWith(id + '|')) redfishPathCache.delete(k);
}

// What a remembered device may read besides the dashboard views; anything else asks for the password
const VIEWER_READS = new Set(['/api/session', '/api/docs', '/api/updates']);

async function handleApi(req, res, url, session, viewer = null) {
  const p = url.pathname;
  const m = req.method;
  const sees = Boolean(session || viewer || config.settings.dashboard.public);

  if (p === '/api/login' && m === 'POST') return handleLogin(req, res);
  if (p === '/api/setup' && m === 'POST') return handleSetup(req, res);

  // Passkey sign-in: whether it works here, a challenge, and the answer (locked out like the password)
  if (p === '/api/passkey' && m === 'GET') {
    const site = passkeySite();
    return sendJson(res, 200, { available: site.ok && passkeys.list.some((x) => x.rpId === site.rpId), here: onPasskeySite(req, site), url: site.ok ? site.url : null });
  }
  if (p === '/api/passkey/options' && m === 'POST') {
    if (!openLimitOk(req, res)) return;
    const site = passkeySite();
    if (!site.ok) return sendError(res, 404, site.why);
    const ctx = requestCtx.getStore();
    if (ctx) ctx.logged = true; // a challenge is not a change
    return sendJson(res, 200, { challenge: newChallenge('login'), rpId: site.rpId, timeout: 120000, userVerification: 'required' });
  }
  if (p === '/api/passkey/login' && m === 'POST') {
    const ip = clientIp(req) || '?';
    const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
    }
    const site = passkeySite();
    if (!site.ok) return sendError(res, 404, site.why);
    const body = await readBody(req, 64 * 1024);
    const admin = readAdmin();
    let used;
    try {
      if (!admin) throw new UserError('No admin account');
      used = verifyAssertion(body, 'login', site).cred;
    } catch (e) {
      passkeyFailure(ip);
      event('sign-in', `Failed passkey sign-in from ${ip}`, e.message);
      return sendError(res, 401, e instanceof UserError ? e.message : 'The passkey was not accepted');
    }
    loginFailures.delete('ip:' + ip);
    const old = getSession(req);
    if (old) sessions.delete(old.id);
    const keep = body.keep === true;
    createSession(req, res, admin.username, { keep });
    const ctx = requestCtx.getStore();
    if (ctx) ctx.user = admin.username;
    event('sign-in', `Signed in with the passkey "${used.name}" from ${ip}${keep ? ' (kept signed in for 30 days)' : ''}`);
    return sendJson(res, 200, { ok: true });
  }

  // the status page: public once switched on (signed in, it can be previewed before)
  if (p === '/api/status' && m === 'GET') {
    if (!config.settings.dashboard.statusPage.enabled && !session) return sendError(res, 404, 'The status page is switched off');
    return sendJson(res, 200, statusPayload());
  }

  if (p === '/api/dashboard' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    const payload = dashboardPayload();
    if (!session && !viewer) forVisitors(payload);
    else {
      const up = updatesPayload().rows.filter((r) => r.available);
      payload.updates = { available: up.length, devices: [...new Set(up.filter((r) => r.ownerType === 'device' && r.owner).map((r) => r.owner))] };
    }
    return sendJson(res, 200, { ...payload, loggedIn: Boolean(session), viewer: Boolean(viewer) });
  }

  if (p === '/api/security' && m === 'GET') {
    if (!session && !viewer) return sendError(res, 401, 'Login required');
    const range = SEC_RANGES[url.searchParams.get('range')] ? url.searchParams.get('range') : '24h';
    return sendJson(res, 200, { summary: securitySummary(range, { detail: true }), on: securityOn(), credit: geoDbs.kind ? 'IP geolocation by DB-IP' : null, loggedIn: Boolean(session), viewer: Boolean(viewer), title: config.settings.dashboard.title });
  }
  const sip = p.match(/^\/api\/security\/ip\/([0-9a-fA-F.:]{3,45})$/);
  if (sip && m === 'GET') {
    if (!session && !viewer) return sendError(res, 401, 'Login required');
    if (!net.isIP(sip[1])) throw new UserError('Not an IP address');
    return sendJson(res, 200, await securityIpInfo(sip[1]));
  }
  if (p === '/api/energy/report' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    const period = url.searchParams.get('period') || zoned(Date.now()).month;
    const report = energyReport(period);
    const prev = report.kind === 'month'
      ? (() => { const [yy, mm] = period.split('-').map(Number); return mm === 1 ? `${yy - 1}-12` : `${yy}-${String(mm - 1).padStart(2, '0')}`; })()
      : String(Number(period) - 1);
    return sendJson(res, 200, { ...report, previous: { period: prev, totals: energyReport(prev).totals }, periods: energyPeriods(), currency: currencyInfo(), loggedIn: Boolean(session), viewer: Boolean(viewer), title: config.settings.dashboard.title });
  }
  if (p === '/api/report' && m === 'GET') {
    if (!session && !viewer) return sendError(res, 401, 'Login required');
    const period = url.searchParams.get('period') || zoned(Date.now()).month;
    return sendJson(res, 200, { ...reportPayload(period), currency: currencyInfo(), loggedIn: Boolean(session), viewer: Boolean(viewer) });
  }
  if (p === '/api/energy/export' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    const period = url.searchParams.get('period') || '';
    const by = url.searchParams.get('by') === 'month' ? 'month' : 'day';
    const format = url.searchParams.get('format') === 'std' ? 'std' : 'no';
    const body = Buffer.from(energyCsv(energyReport(period, by), format));
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="energy-${period}-per-${by}${format === 'no' ? '-excel' : ''}.csv"`,
      'Content-Length': body.length,
    });
    return res.end(body);
  }
  if (p === '/api/history' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    const ranges = { '24h': 24 * 3600e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3, '90d': 90 * 86400e3, '1y': 365 * 86400e3, '2y': 731 * 86400e3 };
    const rangeMs = ranges[url.searchParams.get('range')] || ranges['24h'];
    const points = Math.min(Math.max(parseInt(url.searchParams.get('points') || '120', 10) || 120, 10), 500);
    const keys = String(url.searchParams.get('keys') || '').split(',').filter((k) => HIST_KEY.test(k)).slice(0, 80);
    return sendJson(res, 200, { series: Object.fromEntries(keys.map((k) => [k, histQuery(k, rangeMs, points)])) });
  }

  if (p === '/api/vms' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    const v = vmsPayload(!session && !viewer, Boolean(session));
    return sendJson(res, 200, { ...(v || { items: [], notes: [], containers: [], containerHosts: [] }), proxmox: Boolean(v?.hasProxmox), loggedIn: Boolean(session), viewer: Boolean(viewer), title: config.settings.dashboard.title, refreshSeconds: config.settings.dashboard.refreshSeconds });
  }

  if (p === '/api/services' && m === 'GET') {
    if (!sees) return sendError(res, 401, 'Login required');
    return sendJson(res, 200, { ...servicesPayload(Boolean(session), !session && !viewer), loggedIn: Boolean(session), viewer: Boolean(viewer), title: config.settings.dashboard.title });
  }

  if (!session) {
    if (!viewer) return sendError(res, 401, 'Login required');
    // A remembered device reads; it never changes anything
    if (!(m === 'GET' && VIEWER_READS.has(p)) && !(m === 'POST' && p === '/api/logout')) return sendError(res, 401, 'Enter your password to make changes');
    session = viewer;
  }

  if (p === '/api/session' && m === 'GET') return sendJson(res, 200, { user: session.user, csrf: session.csrf, readOnly: Boolean(session.readOnly) });

  // Everything below changes state or exposes admin data: require CSRF token on writes.
  if (m !== 'GET' && !csrfOk(req, session)) return sendError(res, 403, 'Invalid CSRF token');

  // Risky changes need the password typed in the last 15 minutes (see needsStepUp)
  if (!session.readOnly && needsStepUp(p, m) && !freshAuth(session)) return stepUpRequired(res);

  if (p === '/api/reauth' && m === 'POST') {
    // Confirming the password: locked out like the login form, logged either way
    const ip = clientIp(req) || '?';
    const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
    }
    if (session.readOnly) return sendError(res, 403, 'Sign in with the password first');
    const body = await readBody(req);
    const admin = readAdmin();
    const ok = admin && session.user === admin.username && (await verifyPassword(typeof body.password === 'string' ? body.password.slice(0, 1024) : '', admin.hash));
    if (!ok) {
      registerFailure('ip:' + ip, 5);
      registerFailure('global', 20);
      event('sign-in', `Wrong password when confirming a change, from ${ip}`);
      await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(400)));
      return sendError(res, 403, 'Wrong password');
    }
    loginFailures.delete('ip:' + ip);
    session.authAt = Date.now();
    saveSessions();
    event('sign-in', 'Password confirmed for a change');
    return sendJson(res, 200, { ok: true, until: session.authAt + STEP_UP_MS });
  }

  // Confirming a risky change with a passkey instead of the password
  if (p === '/api/reauth/passkey/options' && m === 'POST') {
    if (session.readOnly) return sendError(res, 403, 'Sign in with the password first');
    const site = passkeySite();
    if (!site.ok) return sendError(res, 404, site.why);
    requestCtx.getStore().logged = true;
    return sendJson(res, 200, { challenge: newChallenge('reauth', { session: session.id }), rpId: site.rpId, timeout: 120000, userVerification: 'required', allow: passkeys.list.filter((x) => x.rpId === site.rpId).map((x) => ({ id: x.id, transports: x.transports })) });
  }
  if (p === '/api/reauth/passkey' && m === 'POST') {
    if (session.readOnly) return sendError(res, 403, 'Sign in with the password first');
    const ip = clientIp(req) || '?';
    const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
    }
    const site = passkeySite();
    if (!site.ok) return sendError(res, 404, site.why);
    const body = await readBody(req, 64 * 1024);
    try {
      const { cred, ch } = verifyAssertion(body, 'reauth', site);
      if (ch.session !== session.id) throw new UserError('The passkey request was for another sign-in');
      session.authAt = Date.now();
      saveSessions();
      event('sign-in', `Confirmed a change with the passkey "${cred.name}"`);
      return sendJson(res, 200, { ok: true, until: session.authAt + STEP_UP_MS });
    } catch (e) {
      passkeyFailure(ip);
      event('sign-in', `Passkey not accepted when confirming a change, from ${ip}`, e.message);
      return sendError(res, 403, e instanceof UserError ? e.message : 'The passkey was not accepted');
    }
  }

  // --- Passkeys (Admin → Sign-in & security) ---
  if (p === '/api/admin/passkeys' && m === 'GET') {
    const site = passkeySite();
    return sendJson(res, 200, { site: site.ok ? { rpId: site.rpId, url: site.url } : null, why: site.ok ? null : site.why, here: onPasskeySite(req, site), passkeys: passkeys.list.map(publicPasskey) });
  }
  if (p === '/api/admin/passkeys/options' && m === 'POST') {
    const site = passkeySite();
    if (!site.ok) throw new UserError(site.why);
    if (passkeys.list.length >= MAX_PASSKEYS) throw new UserError(`At most ${MAX_PASSKEYS} passkeys`);
    if (!passkeys.userId) {
      passkeys.userId = crypto.randomBytes(16).toString('base64url');
      savePasskeys();
    }
    requestCtx.getStore().logged = true;
    return sendJson(res, 200, {
      challenge: newChallenge('create'),
      rp: { id: site.rpId, name: config.settings.dashboard.title || 'Homelab Lookout' },
      user: { id: passkeys.userId, name: session.user, displayName: `${session.user} (${config.settings.dashboard.title || 'Homelab Lookout'})` },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      timeout: 120000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      exclude: passkeys.list.filter((x) => x.rpId === site.rpId).map((x) => ({ id: x.id, transports: x.transports })),
    });
  }
  if (p === '/api/admin/passkeys' && m === 'POST') {
    const site = passkeySite();
    if (!site.ok) throw new UserError(site.why);
    const b = await readBody(req, 64 * 1024);
    const name = str(b.name, 60, 'Name') || 'Passkey';
    const reg = verifyRegistration(b, site);
    if (passkeys.list.some((x) => x.id === reg.id)) throw new UserError('This passkey is already added');
    if (passkeys.list.length >= MAX_PASSKEYS) throw new UserError(`At most ${MAX_PASSKEYS} passkeys`);
    const transports = Array.isArray(b.transports) ? b.transports.filter((t) => ['internal', 'hybrid', 'usb', 'nfc', 'ble'].includes(t)) : [];
    passkeys.list.push({ ...reg, rpId: site.rpId, name, created: Date.now(), lastUsed: null, transports });
    savePasskeys();
    session.authAt = Date.now(); // just proved who it is
    saveSessions();
    event('sign-in', `Passkey added: ${name}`);
    return sendJson(res, 201, { passkeys: passkeys.list.map(publicPasskey) });
  }
  const pk = p.match(/^\/api\/admin\/passkeys\/([A-Za-z0-9_-]{16,1400})$/);
  if (pk && m === 'DELETE') {
    const x = passkeys.list.find((y) => y.id === pk[1]);
    if (!x) return sendError(res, 404, 'Not found');
    passkeys.list = passkeys.list.filter((y) => y !== x);
    savePasskeys();
    event('sign-in', `Passkey removed: ${x.name}`);
    return sendJson(res, 200, { passkeys: passkeys.list.map(publicPasskey) });
  }

  // --- Signed-in browsers ---
  if (p === '/api/admin/sessions' && m === 'GET') {
    const list = [...sessions.values()].filter((x) => x.user === session.user && !sessionExpired(x)).sort((a, b) => b.seen - a.seen);
    return sendJson(res, 200, {
      keepDays: KEEP_MAX_MS / 86400e3,
      sessions: list.map((x) => ({ id: x.pub, name: x.name, keep: x.keep, created: x.created, lastSeen: x.seen, lastIp: x.ip, expires: Math.min(x.created + sessionLimits(x)[1], x.seen + sessionLimits(x)[0]), current: x === session })),
    });
  }
  if (p === '/api/admin/sessions' && m === 'DELETE') {
    // everywhere but here
    let n = 0;
    for (const x of [...sessions.values()]) if (x !== session && x.user === session.user) n += sessions.delete(x.id) ? 1 : 0;
    saveSessions();
    event('sign-in', `Signed out ${n} other browser${n === 1 ? '' : 's'}`);
    return sendJson(res, 200, { ok: true, count: n });
  }
  const sx = p.match(/^\/api\/admin\/sessions\/([0-9a-f]{16})$/);
  if (sx && m === 'DELETE') {
    const x = [...sessions.values()].find((y) => y.pub === sx[1] && y.user === session.user);
    if (!x) return sendError(res, 404, 'Not found');
    endSession(x);
    event('sign-in', `Signed out: ${x.name}${x === session ? ' (this browser)' : ''}`);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/logout' && m === 'POST') {
    // Logging out also forgets this device, if it was remembered
    if (!session.readOnly) endSession(session);
    const device = rememberedFor(req);
    if (device) {
      forgetDevice(device);
      saveRemembered();
    }
    setCookie(req, res, '', 0);
    setCookie(req, res, '', 0, deviceCookieName(req));
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/admin/remembered' && m === 'GET') {
    const here = rememberedFor(req);
    const devices = [...remembered.values()].filter((r) => r.expires > Date.now()).sort((a, b) => b.lastSeen - a.lastSeen);
    return sendJson(res, 200, { days: REMEMBER_MS / 86400e3, devices: devices.map((r) => ({ id: r.id, name: r.name, created: r.created, lastSeen: r.lastSeen, lastIp: r.lastIp, expires: r.expires, current: r === here })) });
  }
  if (p === '/api/admin/remembered' && m === 'DELETE') {
    for (const r of [...remembered.values()]) forgetDevice(r);
    saveRemembered();
    event('sign-in', 'All remembered devices signed out');
    return sendJson(res, 200, { ok: true });
  }
  const rmd = p.match(/^\/api\/admin\/remembered\/([0-9a-f]{16})$/);
  if (rmd && m === 'DELETE') {
    const rec = [...remembered.values()].find((r) => r.id === rmd[1]);
    if (!rec) return sendError(res, 404, 'Not found');
    forgetDevice(rec);
    saveRemembered();
    event('sign-in', `Remembered device signed out: ${rec.name}`);
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/admin/config' && m === 'GET') {
    return sendJson(res, 200, {
      settings: config.settings,
      alertLimits: limitsFor(null), // the general ones, for "own limits" on a device
      hosts: config.hosts.map((h) => {
        const r = results.get(h.id);
        return {
          ...publicHost(h),
          deviceId: h.deviceId,
          nodes: h.type === 'proxmox' ? (r?.data?.nodes || []).map((n) => n.name) : undefined,
          status: r ? { ok: r.ok, error: r.ok ? null : r.error, updatedAt: r.updatedAt } : null,
        };
      }),
      devices: config.devices,
      types: HOST_TYPES,
      themes: THEMES,
      builtinBackgrounds: BUILTIN_BACKGROUNDS,
      logoIcons: LOGO_ICONS,
      logoColors: LOGO_COLORS,
      carrierAuto: { ...alertState.carrier, current: currentWan()?.isp || null, url: carrierLogoUrl() },
      backgrounds: config.backgrounds,
      rack: config.rack,
      rackKinds: RACK_KINDS,
      runtime: runtimeInfo(),
      user: session.user,
    });
  }

  if (p === '/api/admin/settings' && m === 'PUT') {
    const body = await readBody(req);
    const prevRefresh = config.settings.dashboard.refreshSeconds;
    const prevPower = JSON.stringify(config.settings.power);
    const before = structuredClone(config.settings);
    const next = validateSettings(body, config.settings);
    // making the dashboard or the status page public is a step-up change too
    if (((next.dashboard.public && !before.dashboard.public) || (next.dashboard.statusPage?.enabled && !before.dashboard.statusPage?.enabled) || (next.dashboard.linkUrl || '') !== (before.dashboard.linkUrl || '') || JSON.stringify(next.dashboard.trustedProxies || []) !== JSON.stringify(before.dashboard.trustedProxies || [])) && !freshAuth(session)) return stepUpRequired(res);
    config.settings = next;
    saveConfig();
    if ((next.dashboard.linkUrl || '') !== (before.dashboard.linkUrl || '')) initAllowedHosts();
    if (config.settings.dashboard.refreshSeconds !== prevRefresh) schedulePolling();
    else if (JSON.stringify(config.settings.power) !== prevPower) ensurePrices().catch(() => {});
    const what = changesText(before, config.settings);
    if (what) event('settings', `Settings changed: ${what.split('; ').map((x) => x.split(':')[0]).slice(0, 4).join(', ')}${what.split('; ').length > 4 ? ', …' : ''}`, what);
    else requestCtx.getStore().logged = true; // saved without changes
    // only about the address itself, when it or the proxies were just changed
    const addressChanged = (next.dashboard.linkUrl || '') !== (before.dashboard.linkUrl || '') || JSON.stringify(next.dashboard.trustedProxies || []) !== JSON.stringify(before.dashboard.trustedProxies || []);
    return sendJson(res, 200, { settings: config.settings, warning: addressChanged ? addressWarning(config.settings.dashboard.linkUrl) : null });
  }

  if (p === '/api/admin/hosts' && m === 'POST') {
    const body = await readBody(req);
    const type = body.type;
    if (!HOST_TYPES[type]) throw new UserError('Invalid host type');
    const h = { id: crypto.randomUUID(), type, ...validateHostInput(body, type), secret: null };
    const secret = secretFromBody(type, body);
    if (secret) h.secret = encryptSecret(h, secret);
    const dev = newDevice({ name: h.name, kind: KIND_FOR_TYPE[type] || 'other' });
    h.deviceId = dev.id;
    config.devices.push(dev);
    config.hosts.push(h);
    saveConfig();
    event('devices', `Connection added: ${type} ${h.name}`);
    pollHost(h);
    return sendJson(res, 201, { host: publicHost(h) });
  }

  const hm = p.match(/^\/api\/admin\/hosts\/([0-9a-f-]{36})(\/test)?$/);
  if (hm) {
    const old = findHost(hm[1]);
    if (hm[2] && m === 'POST') {
      const r = await runCollector(old);
      if (r.ok) {
        const now = Date.now();
        results.set(old.id, { ok: true, data: r.data, updatedAt: now, lastOkAt: now });
      }
      return sendJson(res, 200, r.ok ? { ok: true } : { ok: false, error: r.error });
    }
    if (!hm[2] && m === 'PUT') {
      const body = await readBody(req);
      const next = { ...old, ...validateHostInput(body, old.type) };
      const secret = secretFromBody(old.type, body);
      const identityChanged = ['address', 'username', 'tlsMode', 'fingerprint'].some((k) => next[k] !== old[k]);
      let secretNote = null;
      if (secret) next.secret = encryptSecret(next, secret);
      else if (body.clearSecret === true) next.secret = null;
      else if (identityChanged && old.secret) {
        next.secret = null; // never send an old secret to a different endpoint/identity
        secretNote = 'Address, username or the pinned identity changed: the stored secret was deleted. Enter it again.';
      }
      config.hosts[config.hosts.indexOf(old)] = next;
      saveConfig();
      forgetHost(old.id);
      event('devices', `Connection updated: ${next.type} ${next.name}`);
      pollHost(next);
      return sendJson(res, 200, { host: publicHost(next), note: secretNote });
    }
    if (!hm[2] && m === 'DELETE') {
      config.hosts = config.hosts.filter((x) => x !== old);
      // drop the device too if it was only a holder for this connection
      const dev = config.devices.find((d) => d.id === old.deviceId);
      if (dev && !dev.discovered && dev.location === 'none' && !deviceHosts(dev).length) config.devices = config.devices.filter((d) => d !== dev);
      saveConfig();
      forgetHost(old.id);
      recheckAlerts();
      event('devices', `Connection removed: ${old.type} ${old.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }

  if (p === '/api/admin/server' && m === 'GET') return sendJson(res, 200, { ...serverStatus(), current: secureRequest(req) ? 'https' : 'http' });
  if (p === '/api/admin/access' && m === 'GET') return sendJson(res, 200, accessCheck(req));
  // Linux agents
  if (p === '/api/admin/agents' && m === 'GET') {
    const guests = config.hosts.filter((h) => h.type === 'proxmox').flatMap((h) => (results.get(h.id)?.data?.guests || []).map((g) => ({ attach: `guest:${h.id}:${g.vmid}`, name: g.name, vmid: g.vmid, type: g.type, server: config.devices.find((d) => d.id === h.deviceId)?.name || h.name, running: g.status === 'running' })));
    return sendJson(res, 200, {
      agents: config.agents.map((a) => ({ ...agentSummary(a), attach: a.guest ? `guest:${a.guest}` : `device:${a.deviceId}`, watch: a.watch, updates: a.updates, interval: a.interval, createdAt: a.createdAt, removedAt: a.removedAt || null, device: config.devices.find((d) => d.id === a.deviceId)?.name || null, commands: agentCommands(a) })),
      guests: guests.sort((x, y) => x.vmid - y.vmid),
      devices: config.devices.filter((d) => !d.hidden).map((d) => ({ id: d.id, name: d.name })),
      latest: AGENT_VERSION,
      target: agentTarget(),
    });
  }
  if (p === '/api/admin/agents' && m === 'POST') {
    if (config.agents.length >= MAX_AGENTS) throw new UserError(`At most ${MAX_AGENTS} agents`);
    const b = await readBody(req);
    const fields = validateAgent(b);
    if (!fields.deviceId) {
      const dev = newDevice({ name: fields.name, kind: 'server' });
      config.devices.push(dev);
      fields.deviceId = dev.id;
    }
    const a = { id: crypto.randomUUID(), ...fields, tokenHash: null, createdAt: Date.now() };
    const token = newAgentToken(a);
    config.agents.push(a);
    saveConfig();
    event('devices', `Agent added: ${a.name}`);
    return sendJson(res, 201, { agent: { id: a.id, name: a.name }, token, commands: agentCommands(a, token) });
  }
  const ag = p.match(/^\/api\/admin\/agents\/([0-9a-f-]{36})(\/token)?$/);
  if (ag) {
    const a = config.agents.find((x) => x.id === ag[1]);
    if (!a) return sendError(res, 404, 'Not found');
    if (ag[2] && m === 'POST') {
      const token = newAgentToken(a);
      saveConfig();
      event('devices', `Agent ${a.name}: new token (the old one stopped working)`);
      return sendJson(res, 200, { token, commands: agentCommands(a, token) });
    }
    if (!ag[2] && m === 'PUT') {
      const b = await readBody(req);
      const fields = validateAgent({ ...b, attach: b.attach === 'new' ? `device:${a.deviceId}` : b.attach });
      Object.assign(a, fields);
      saveConfig();
      recheckAlerts();
      event('devices', `Agent updated: ${a.name}`);
      return sendJson(res, 200, { ok: true });
    }
    if (!ag[2] && m === 'DELETE') {
      config.agents = config.agents.filter((x) => x !== a);
      agentReports.delete(a.id);
      saveConfig();
      recheckAlerts();
      event('devices', `Agent removed: ${a.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }
  // Network security: syslog, the UniFi API, where addresses are, how long things are kept
  if (p === '/api/admin/security' && m === 'GET') return sendJson(res, 200, securityAdminState());
  if (p === '/api/admin/security' && m === 'PUT') {
    const b = await readBody(req);
    const before = config.security;
    config.security = validateSecurity(b);
    saveConfig();
    event('settings', `Network security: ${securityOn() ? [config.security.syslog.enabled && `syslog on port ${config.security.syslog.port}`, config.security.api.enabled && 'the UniFi API'].filter(Boolean).join(' and ') : 'off'}`);
    if (before.geo !== config.security.geo) geoDbs.at = 0;
    scheduleSecurity();
    return sendJson(res, 200, securityAdminState());
  }
  if (p === '/api/admin/security/geo' && m === 'POST') {
    if (config.security.geo === 'off') throw new UserError('Choose country or city first');
    await geoDownload(config.security.geo);
    return sendJson(res, 200, securityAdminState());
  }
  if (p === '/api/admin/security/clear' && m === 'POST') {
    secDb?.exec('DELETE FROM events; DELETE FROM hourly; VACUUM;');
    event('settings', 'Network security: the kept events and counts were deleted');
    return sendJson(res, 200, securityAdminState());
  }
  // Climate sensors: the sources (Hue Bridge, Home Assistant, Shelly, MQTT) and each sensor's settings
  if (p === '/api/admin/climate' && m === 'GET') return sendJson(res, 200, climateAdminState(req));
  if (p === '/api/admin/climate/settings' && m === 'PUT') {
    const b = await readBody(req);
    config.climate.unit = b.unit === 'F' ? 'F' : 'C';
    saveConfig();
    return sendJson(res, 200, climateAdminState(req));
  }
  if (p === '/api/admin/climate/sources' && m === 'POST') {
    if (config.climate.sources.length >= MAX_CLIMATE_SOURCES) throw new UserError(`At most ${MAX_CLIMATE_SOURCES} climate sources`);
    const b = await readBody(req);
    const s = { id: crypto.randomUUID(), ...validateClimateSource(b), secret: null, pushToken: b.type === 'shelly' ? crypto.randomBytes(24).toString('base64url') : null, createdAt: Date.now() };
    const secret = validateSecret(b.secret);
    if (secret && s.type !== 'hue') s.secret = encryptSecret(climateHostOf(s), secret);
    config.climate.sources.push(s);
    saveConfig();
    event('devices', `Climate source added: ${s.name} (${CLIMATE_TYPES[s.type]})`);
    scheduleClimate();
    return sendJson(res, 201, { id: s.id, ...climateAdminState(req) });
  }
  if (p === '/api/admin/climate/sensors' && m === 'PUT') {
    const b = await readBody(req);
    const key = String(b.key || '');
    if (!config.climate.sources.some((s) => key.startsWith(`${s.id}:`)) || key.length > 120) throw new UserError('No such sensor');
    const v = validateClimateSensor(b);
    if (!v.name && !v.room && !v.deviceId && !v.hidden && v.min === null && v.max === null) delete config.climate.sensors[key];
    else config.climate.sensors[key] = v;
    saveConfig();
    recheckAlerts();
    return sendJson(res, 200, climateAdminState(req));
  }
  const cs = p.match(/^\/api\/admin\/climate\/sources\/([0-9a-f-]{36})(\/pair|\/test)?$/);
  if (cs) {
    const s = config.climate.sources.find((x) => x.id === cs[1]);
    if (!s) return sendError(res, 404, 'Not found');
    if (cs[2] === '/pair' && m === 'POST') {
      if (s.type !== 'hue') throw new UserError('Only a Hue Bridge is paired');
      const r = await huePair(s);
      if (r.waiting) return sendJson(res, 200, { waiting: true });
      s.fingerprint = r.fingerprint;
      s.secret = encryptSecret(climateHostOf(s), r.key);
      saveConfig();
      event('devices', `Hue Bridge ${s.name} paired`);
      await pollClimate();
      return sendJson(res, 200, { paired: true, ...climateAdminState(req) });
    }
    if (cs[2] === '/test' && m === 'POST') {
      await pollClimate();
      return sendJson(res, 200, climateAdminState(req));
    }
    if (!cs[2] && m === 'PUT') {
      const b = await readBody(req);
      const next = { ...s, ...validateClimateSource(b, s) };
      const secret = validateSecret(b.secret);
      if (b.secret === null || (s.type === 'hue' && next.address !== s.address)) next.secret = null; // removed, or another bridge: pair again
      else if (secret && s.type !== 'hue') next.secret = encryptSecret(climateHostOf(next), secret);
      else if (s.secret) next.secret = encryptSecret(climateHostOf(next), climateSecret(s)); // bound to the address and user name
      Object.assign(s, next);
      saveConfig();
      event('devices', `Climate source updated: ${s.name}`);
      scheduleClimate();
      return sendJson(res, 200, climateAdminState(req));
    }
    if (!cs[2] && m === 'DELETE') {
      config.climate.sources = config.climate.sources.filter((x) => x !== s);
      for (const k of Object.keys(config.climate.sensors)) if (k.startsWith(`${s.id}:`)) delete config.climate.sensors[k];
      saveConfig();
      event('devices', `Climate source removed: ${s.name}`);
      scheduleClimate();
      recheckAlerts();
      return sendJson(res, 200, climateAdminState(req));
    }
  }

  // Electricity prices outside Norway: the API keys (write-only), checked by fetching prices
  if (p === '/api/admin/power/keys' && m === 'PUT') {
    const b = await readBody(req);
    const texts = [];
    for (const k of POWER_KEYS) {
      if (b[k] === null) {
        if (config.powerKeys[k]) texts.push(`${POWER_KEY_NAMES[k]} removed`);
        config.powerKeys[k] = null;
      } else if (typeof b[k] === 'string' && b[k].trim()) {
        config.powerKeys[k] = encryptSecret({ ...powerKeyHost(k), secret: null }, validateSecret(b[k].trim()));
        texts.push(`${POWER_KEY_NAMES[k]} saved`);
      }
    }
    saveConfig();
    for (const t of texts) event('settings', `Electricity price: ${t}`);
    if (config.settings.power.plan === 'intl') await ensureIntlPrices(true);
    return sendJson(res, 200, powerPriceStatus());
  }
  if (p === '/api/admin/power/status' && m === 'GET') {
    if (config.settings.power.plan === 'intl') await ensureIntlPrices();
    return sendJson(res, 200, powerPriceStatus());
  }

  // Claude: reporters, the Admin API key and the status page
  if (p === '/api/admin/claude' && m === 'GET') return sendJson(res, 200, claudeAdminState());
  if (p === '/api/admin/claude/settings' && m === 'PUT') {
    const b = await readBody(req);
    const c = config.claude;
    const status = { enabled: b.status?.enabled === true, alert: b.status?.alert !== false };
    const texts = [];
    if (b.adminKey === null) {
      if (c.adminKey) texts.push('Claude: Admin API key removed');
      c.adminKey = null;
      claudeData.api = null;
    } else if (typeof b.adminKey === 'string' && b.adminKey.trim()) {
      const key = validateSecret(b.adminKey.trim());
      if (!/^sk-ant-[A-Za-z0-9_-]{10,300}$/.test(key)) throw new UserError('That is not an Anthropic API key (they start with sk-ant-)');
      // checked before it is kept: a wrong key says so here, not an hour later on Home
      const got = await fetchClaudeApi(key);
      c.adminKey = encryptSecret({ ...claudeKeyHost(), secret: null }, key);
      claudeData.api = { at: Date.now(), lastOkAt: Date.now(), error: null, ...got };
      texts.push('Claude: Admin API key saved');
    }
    if (status.enabled !== c.status.enabled || status.alert !== c.status.alert) texts.push(`Claude status page ${status.enabled ? `checked${status.alert ? ', outages under Needs you' : ''}` : 'not checked'}`);
    c.status = status;
    if (!status.enabled) claudeData.status = null;
    saveConfig();
    saveClaudeData();
    scheduleClaude();
    recheckAlerts();
    for (const t of texts) event('settings', t);
    return sendJson(res, 200, claudeAdminState());
  }
  if (p === '/api/admin/claude/reporters' && m === 'POST') {
    if (config.claude.reporters.length >= MAX_CLAUDE_REPORTERS) throw new UserError(`At most ${MAX_CLAUDE_REPORTERS} reporters`);
    const r = { id: crypto.randomUUID(), ...validateClaudeReporter(await readBody(req)), tokenHash: null, createdAt: Date.now() };
    const token = newAgentToken(r);
    config.claude.reporters.push(r);
    saveConfig();
    event('settings', `Claude reporter added: ${r.name}`);
    return sendJson(res, 201, { reporter: { id: r.id, name: r.name }, token, commands: claudeCommands(r, token) });
  }
  const cr = p.match(/^\/api\/admin\/claude\/reporters\/([0-9a-f-]{36})(\/token)?$/);
  if (cr) {
    const r = config.claude.reporters.find((x) => x.id === cr[1]);
    if (!r) return sendError(res, 404, 'Not found');
    if (cr[2] && m === 'POST') {
      const token = newAgentToken(r);
      saveConfig();
      event('settings', `Claude reporter ${r.name}: new token (the old one stopped working)`);
      return sendJson(res, 200, { token, commands: claudeCommands(r, token) });
    }
    if (!cr[2] && m === 'PUT') {
      Object.assign(r, validateClaudeReporter(await readBody(req)));
      if (!r.limits && claudeData.reporters[r.id]) claudeData.reporters[r.id].limits = null;
      if (!r.usage && claudeData.reporters[r.id]) claudeData.reporters[r.id].hours = {};
      saveConfig();
      saveClaudeData();
      event('settings', `Claude reporter updated: ${r.name} (${[r.usage ? 'tokens' : null, r.limits ? 'plan limits' : null].filter(Boolean).join(' and ')})`);
      return sendJson(res, 200, { ok: true });
    }
    if (!cr[2] && m === 'DELETE') {
      config.claude.reporters = config.claude.reporters.filter((x) => x !== r);
      delete claudeData.reporters[r.id];
      saveConfig();
      saveClaudeData();
      event('settings', `Claude reporter removed: ${r.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }
  // Find devices: start a scan, and its progress and results
  if (p === '/api/admin/discover' && m === 'GET') return sendJson(res, 200, { ...discovery, defaults: defaultScanRanges(), found: discovery.found.map((f) => ({ ...f, known: knownAt(f.ip) })) });
  if (p === '/api/admin/discover' && m === 'POST') {
    if (discovery.running) throw new UserError('A scan is already running');
    const b = await readBody(req);
    const list = (Array.isArray(b.networks) ? b.networks : String(b.networks || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
    if (!list.length) throw new UserError('Enter a network to scan, like 192.168.1.0/24');
    const ranges = list.slice(0, 8).map(parseScanRange);
    const count = new Set(ranges.flatMap((r) => r.ips)).size;
    if (count > DISCOVER_MAX) throw new UserError(`That is ${count} addresses; at most ${DISCOVER_MAX} at a time`);
    runDiscovery(ranges).catch((e) => {
      discovery.running = false;
      discovery.error = e.message;
    });
    return sendJson(res, 202, { started: true, total: count });
  }
  if (p === '/api/admin/server' && m === 'PUT') {
    const next = validateServerSettings(await readBody(req));
    const old = await applyServer(next); // throws (and changes nothing) if a port can't be used
    config.settings.server = next;
    saveConfig();
    event('system', 'Web server settings changed', JSON.stringify(serverUrls()));
    sendJson(res, 200, serverStatus());
    closeListeners(old); // after the response, so the browser gets it on the old port
    return;
  }

  if (p === '/api/admin/rack' && m === 'PUT') {
    config.rack = validateRackSettings(await readBody(req));
    saveConfig();
    event('devices', 'Rack settings changed');
    return sendJson(res, 200, { rack: config.rack });
  }

  if (p === '/api/admin/rack/passive' && m === 'POST') {
    if (config.rack.passive.length >= 120) throw new UserError('Too many panels');
    const item = { id: crypto.randomUUID(), ...validatePassive(await readBody(req), null) };
    config.rack.passive.push(item);
    saveConfig();
    return sendJson(res, 201, { item });
  }
  const rp = p.match(/^\/api\/admin\/rack\/passive\/([0-9a-f-]{36})$/);
  if (rp) {
    const item = config.rack.passive.find((x) => x.id === rp[1]);
    if (!item) throw Object.assign(new UserError('Panel not found'), { status: 404 });
    if (m === 'PUT') {
      Object.assign(item, validatePassive({ ...item, ...(await readBody(req)) }, item.id));
      if (item.kind !== 'patch') delete item.ports;
      saveConfig();
      return sendJson(res, 200, { item });
    }
    if (m === 'DELETE') {
      config.rack.passive = config.rack.passive.filter((x) => x !== item);
      saveConfig();
      return sendJson(res, 200, { ok: true });
    }
  }

  if (p === '/api/admin/devices' && m === 'POST') {
    const body = await readBody(req);
    const dev = newDevice(validateDeviceFields(body, null));
    const built = validateConnections(body.connections).map((c) => buildConnection(null, c, dev));
    config.devices.push(dev);
    config.hosts.push(...built.map((b) => b.host));
    saveConfig();
    event('devices', `Device added: ${dev.name} (${built.map((b) => b.host.type).join(', ') || 'no connections'})`);
    built.forEach((b) => pollHost(b.host));
    return sendJson(res, 201, { device: dev, notes: built.map((b) => b.note).filter(Boolean) });
  }

  const dm = p.match(/^\/api\/admin\/devices\/([0-9a-f-]{36})(\/placement)?$/);
  if (dm) {
    const dev = findDevice(dm[1]);
    if (dm[2] && m === 'PUT') {
      // Drag in the rack view: only placement changes
      const was = placeText(dev);
      Object.assign(dev, validatePlacement({ ...dev, ...(await readBody(req)) }, dev.id, dev.name));
      saveConfig();
      if (placeText(dev) !== was) event('devices', `Device moved: ${dev.name}`, `${was} → ${placeText(dev)}`);
      else requestCtx.getStore().logged = true;
      return sendJson(res, 200, { device: dev });
    }
    if (!dm[2] && m === 'PUT') {
      const body = await readBody(req);
      const fields = validateDeviceFields(body, dev.id);
      const existing = deviceHosts(dev);
      const before = deviceSnapshot(dev);
      // Without a connections list (e.g. "show again"), the connections are left as they are
      const list = body.connections === undefined ? existing.map((h) => ({ ...h, id: h.id, secret: undefined })) : body.connections;
      const built = validateConnections(list).map((c) => {
        const old = c.id ? existing.find((h) => h.id === c.id) : null;
        if (c.id && !old) throw new UserError('Unknown connection');
        return buildConnection(old, c, { ...dev, ...fields });
      });
      const keep = new Set(built.map((b) => b.host.id));
      const removed = existing.filter((h) => !keep.has(h.id));
      Object.assign(dev, fields, { hidden: body.hidden === true });
      const byId = new Map(built.map((b) => [b.host.id, b.host]));
      config.hosts = config.hosts.filter((h) => !removed.includes(h)).map((h) => byId.get(h.id) || h);
      for (const b of built) if (!existing.some((h) => h.id === b.host.id)) config.hosts.push(b.host);
      saveConfig();
      const same = (a, b) => ['address', 'username', 'tlsMode', 'fingerprint', 'secret'].every((k) => a[k] === b[k]) && JSON.stringify(a.options) === JSON.stringify(b.options);
      const changed = built.map((b) => b.host).filter((h) => !existing.some((o) => o.id === h.id && same(o, h)));
      for (const h of [...removed, ...changed]) forgetHost(h.id);
      changed.forEach((h) => pollHost(h));
      event('devices', `Device updated: ${dev.name}`, changesText(before, deviceSnapshot(dev)) || null);
      return sendJson(res, 200, { device: dev, notes: built.map((b) => b.note).filter(Boolean) });
    }
    if (!dm[2] && m === 'DELETE') {
      if (dev.discovered) {
        // Would be re-created by the next UniFi update, so it is hidden instead
        dev.hidden = true;
        saveConfig();
        recheckAlerts();
        event('devices', `Device hidden: ${dev.name}`);
        return sendJson(res, 200, { hidden: true });
      }
      const removed = deviceHosts(dev);
      config.hosts = config.hosts.filter((h) => !removed.includes(h));
      config.devices = config.devices.filter((d) => d !== dev);
      for (const x of config.devices) if (x.parent === dev.id) x.parent = null; // back to automatic
      forgetInSchedules({ deviceId: dev.id });
      saveConfig();
      removed.forEach((h) => forgetHost(h.id));
      recheckAlerts();
      event('devices', `Device removed: ${dev.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }

  if (p === '/api/admin/test-connection' && m === 'POST') {
    // Tests settings from the form; a newly typed secret is used once and not stored.
    const body = await readBody(req);
    const old = typeof body.id === 'string' && UUID.test(body.id) ? config.hosts.find((h) => h.id === body.id) : null;
    const type = old ? old.type : body.type;
    if (!HOST_TYPES[type]) throw new UserError('Invalid connection type');
    const fields = validateHostInput({ ...body, name: old?.name || 'Test' }, type);
    const h = { id: old?.id || crypto.randomUUID(), type, ...fields };
    if (type === 'proxmox') h.options = { ...h.options, node: String(body.options?.node || '') };
    let secret = secretFromBody(type, body);
    if (!secret && old?.secret) {
      if (['address', 'username', 'tlsMode', 'fingerprint'].some((k) => h[k] !== old[k]))
        throw new UserError('The address or identity changed: enter the secret again to test');
      secret = decryptSecret(old);
    }
    if (!secret && !NO_SECRET.has(type) && !OPTIONAL_SECRET.has(type)) throw new UserError('Enter the password/token/key to test');
    const r = await runCollector(h, secret);
    if (!old) for (const m2 of [unifiSessions, omadaSessions]) for (const k of m2.keys()) if (k.startsWith(h.id + '|')) m2.delete(k);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    const d = r.data;
    const info = {
      idrac: () => [d.model, typeof d.watts === 'number' ? `${d.watts} W` : null].filter(Boolean).join(' · '),
      proxmox: () => `${d.nodes.length} node${d.nodes.length === 1 ? '' : 's'}: ${d.nodes.map((n) => n.name).join(', ')}`,
      truenas: () => [d.system.hostname, d.system.version].filter(Boolean).join(' · '),
      synology: () => [d.system.model, d.system.version].filter(Boolean).join(' · '),
      unifi: () => `${d.devices.length} device${d.devices.length === 1 ? '' : 's'} found`,
      snmp: () => [d.system.name, d.ups ? [d.ups.maker, d.ups.model].filter(Boolean).join(' ') || 'UPS' : `${d.ports.length} port${d.ports.length === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
      nut: () => [[d.ups.maker, d.ups.model].filter(Boolean).join(' ') || 'UPS', d.ups.charge != null ? `battery ${d.ups.charge} %` : null].filter(Boolean).join(' · '),
      omada: () => `${d.devices.length} device${d.devices.length === 1 ? '' : 's'} found`,
      ping: () => `replies in ${d.ms} ms`,
      shelly: () => `${d.model} · ${d.watts} W`,
      tasmota: () => `${d.model} · ${d.watts} W`,
      hass: () => `${d.model} · ${d.watts} W`,
      docker: () => `${d.containers.filter((c) => c.state === 'running').length} of ${d.containers.length} containers running${d.engine?.version ? ` · Docker ${d.engine.version}` : ''}`,
      portainer: () => `${d.engine.environment}: ${d.containers.filter((c) => c.state === 'running').length} of ${d.containers.length} containers running`,
    }[type]();
    return sendJson(res, 200, {
      ok: true,
      info,
      nodes: type === 'proxmox' ? d.nodes.map((n) => n.name) : undefined,
      devices: type === 'omada' ? d.devices.map((x) => ({ mac: x.mac, name: x.name, model: x.model })) : undefined,
    });
  }

  if (p === '/api/admin/layout' && m === 'PUT') {
    config.layout = validateLayout(await readBody(req));
    saveConfig();
    log(config.layout ? 'Dashboard layout saved' : 'Dashboard layout reset');
    return sendJson(res, 200, { layout: config.layout });
  }

  if (p === '/api/admin/cables' && m === 'PUT') {
    const before = currentCables();
    config.cables = validateCables((await readBody(req)).cables);
    saveConfig();
    const name = (e) => {
      const d = config.devices.find((x) => x.id === e.item);
      const pp = (config.rack.passive || []).find((x) => x.id === e.item);
      return `${d ? d.name : pp ? `Patch panel U${pp.u}` : '?'} ${e.port.replace(/^rj/, 'port ').replace(/^sfp/, 'SFP ').replace(/^pp/, 'port ')}`;
    };
    const key = (c) => `${c.a.item}/${c.a.port}-${c.b.item}/${c.b.port}`;
    const added = config.cables.filter((c) => !before.some((o) => key(o) === key(c)));
    const removed = before.filter((o) => !config.cables.some((c) => key(o) === key(c)));
    const changed = config.cables.filter((c) => before.some((o) => key(o) === key(c) && (o.color !== c.color || (o.label || '') !== (c.label || ''))));
    for (const c of added) event('devices', `Patch cable added: ${name(c.a)} → ${name(c.b)}`, [c.color, c.label].filter(Boolean).join(' · '));
    for (const c of removed) event('devices', `Patch cable removed: ${name(c.a)} → ${name(c.b)}`);
    for (const c of changed) event('devices', `Patch cable changed: ${name(c.a)} → ${name(c.b)}`, [c.color, c.label].filter(Boolean).join(' · '));
    if (!added.length && !removed.length && !changed.length) requestCtx.getStore().logged = true;
    return sendJson(res, 200, { cables: config.cables });
  }
  // Wall layouts: saved one at a time ({ slug, name, …layout }); a layout in the older form (with
  // Normal/Wide/Tall/Big panels) is the default one; { reset: true } puts the default back
  if (p === '/api/admin/wall' && m === 'PUT') {
    const body = await readBody(req);
    let layouts = wallLayouts();
    let saved;
    if (body === null || body.reset === true) {
      const slug = body?.slug && body.slug !== 'default' ? null : 'default';
      layouts = layouts.map((l) => (l.slug === (slug || body.slug) ? { ...defaultWallLayout(), slug: l.slug, name: l.name } : l));
      saved = layouts.find((l) => l.slug === (slug || body.slug));
    } else {
      const old = Array.isArray(body.panels) && body.panels.some((p) => p && 'size' in p);
      saved = old ? validateWallLayout({ ...wallFromOld(body), slug: 'default', name: 'Default' }, 'default') : validateWallLayout(body, body.slug || 'default');
      const i = layouts.findIndex((l) => l.slug === saved.slug);
      if (i < 0 && layouts.length >= MAX_WALL_LAYOUTS) throw new UserError(`At most ${MAX_WALL_LAYOUTS} layouts`);
      if (i < 0) layouts.push(saved);
      else layouts[i] = saved;
    }
    config.wall = { v: 2, layouts };
    saveConfig();
    log(`Wall display layout ${saved?.name || ''} saved`);
    return sendJson(res, 200, { wall: wallLayout(), walls: wallLayouts(), layout: saved });
  }
  const wl = p.match(/^\/api\/admin\/wall\/([a-z0-9][a-z0-9-]{0,29})$/);
  if (wl && m === 'DELETE') {
    if (wl[1] === 'default') throw new UserError('The default layout stays');
    config.wall = { v: 2, layouts: wallLayouts().filter((l) => l.slug !== wl[1]) };
    saveConfig();
    return sendJson(res, 200, { wall: wallLayout(), walls: wallLayouts() });
  }
  if (p === '/api/admin/wall/series' && m === 'GET') return sendJson(res, 200, { series: wallSeries() });

  if (p === '/api/admin/backgrounds' && m === 'POST') {
    if (config.backgrounds.length >= MAX_BACKGROUNDS) throw new UserError(`At most ${MAX_BACKGROUNDS} images; delete one first`);
    const { mime, data } = sanitizeImage(await readRawBody(req, MAX_BACKGROUND_BYTES));
    const id = crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(BACKGROUND_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(BACKGROUND_DIR, id), data, { mode: 0o600, flag: 'wx' });
    const rawName = String(req.headers['x-file-name'] || '');
    let name = 'Image';
    try {
      name = decodeURIComponent(rawName).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80) || name;
    } catch {
      /* keep default */
    }
    const rec = { id, mime, bytes: data.length, name, uploadedAt: Date.now() };
    config.backgrounds.push(rec);
    saveConfig();
    event('settings', `Background image uploaded (${mime}, ${data.length} bytes)`);
    return sendJson(res, 201, { background: rec });
  }

  const bm = p.match(/^\/api\/admin\/backgrounds\/([0-9a-f]{32})$/);
  if (bm && m === 'DELETE') {
    const rec = config.backgrounds.find((b) => b.id === bm[1]);
    if (!rec) throw Object.assign(new UserError('Image not found'), { status: 404 });
    config.backgrounds = config.backgrounds.filter((b) => b !== rec);
    const a = config.settings.appearance;
    if (a.background.imageId === rec.id) a.background = { ...a.background, type: 'none', imageId: null };
    saveConfig();
    fs.rmSync(path.join(BACKGROUND_DIR, rec.id), { force: true });
    return sendJson(res, 200, { ok: true, appearance: a });
  }

  // --- Services (admin) ---
  if (p === '/api/admin/services' && m === 'GET') {
    return sendJson(res, 200, {
      services: [...config.services].sort((a, b) => (a.order || 0) - (b.order || 0)).map((x) => {
        const r = serviceResults.get(x.id);
        return { ...publicService(x), result: r ? { check: r.check, error: r.error, labels: r.stats?.map((st) => st.label) || [] } : null };
      }),
      integrations: integrationDefs(),
      devices: config.devices.filter((d) => !d.hidden).map((d) => ({ id: d.id, name: d.name })),
      // device connections a card can take its numbers from
      // web: the device's own web interface, suggested as the card's link
      sources: config.hosts.map((h) => ({ id: h.id, type: h.type, name: config.devices.find((d) => d.id === h.deviceId)?.name || h.name, ups: h.type !== 'snmp' || Boolean(results.get(h.id)?.data?.ups), web: ['proxmox', 'truenas', 'unifi'].includes(h.type) ? `https://${h.address.replace(/:443$/, '')}` : null })),
      icons: config.icons.map((i) => ({ id: i.id, source: i.source })),
    });
  }
  if (p === '/api/admin/services' && m === 'POST') {
    const { svc, note } = buildService(null, await readBody(req));
    config.services.push(svc);
    saveConfig();
    event('services', `Service added: ${svc.name}`);
    pollService(svc);
    return sendJson(res, 201, { service: publicService(svc), note });
  }
  if (p === '/api/admin/services/layout' && m === 'PUT') {
    saveServicesLayout(await readBody(req));
    saveConfig();
    event('services', 'Services layout changed');
    return sendJson(res, 200, { ...servicesPayload(true), loggedIn: true, title: config.settings.dashboard.title });
  }
  if (p === '/api/admin/services/order' && m === 'PUT') {
    const { ids } = await readBody(req);
    if (!Array.isArray(ids)) throw new UserError('Invalid order');
    ids.forEach((id, i) => {
      const svc = config.services.find((x) => x.id === id);
      if (svc) svc.order = i + 1;
    });
    saveConfig();
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/admin/services/test' && m === 'POST') {
    // Tests the form as entered; a newly typed secret is used once and not stored
    const body = await readBody(req);
    const old = validId(body.id) ? config.services.find((x) => x.id === body.id) : null;
    const { svc } = buildService(old, { ...body, secret: '' });
    let secret = typeof body.secret === 'string' && body.secret ? body.secret : null;
    if (!secret && old?.secret) {
      if (JSON.stringify(serviceIdentity(old)) !== JSON.stringify(serviceIdentity(svc))) throw new UserError('The URL, integration or user name changed: enter the secret again to test');
      secret = decryptSecret(serviceSecretHost(old));
    }
    const [check, integ] = await Promise.all([checkService(svc), runIntegration(svc, secret)]);
    for (const k of svcSessions.keys()) if (!old && k.startsWith(svc.id + '|')) svcSessions.delete(k);
    return sendJson(res, 200, { check, stats: integ.stats, error: integ.error });
  }
  // A Portainer service card counts containers; its containers themselves come from a Portainer
  // connection on a device. This copies the card's address, environment and token into one (the token
  // never leaves the server), on the device it runs on, or a new device named after it.
  const pc = p.match(/^\/api\/admin\/services\/([0-9a-f-]{36})\/portainer-connection$/);
  if (pc && m === 'POST') {
    const svc = config.services.find((x) => x.id === pc[1]);
    if (!svc) return sendError(res, 404, 'Not found');
    if (svc.integration?.type !== 'portainer' || !svc.connection?.url) throw new UserError('Only for a Portainer card with a connection URL');
    if (!svc.secret) throw new UserError('Enter the access token on the card first');
    const token = decryptSecret(serviceSecretHost(svc));
    const env = String(svc.integration.options?.env || '').trim();
    const fields = validateHostInput({ name: `${svc.name} containers`, address: svc.connection.url, username: env, tlsMode: svc.connection.tlsMode, fingerprint: svc.connection.fingerprint }, 'portainer');
    const same = config.hosts.find((h) => h.type === 'portainer' && h.address === fields.address && (h.username || '') === fields.username);
    if (same) throw new UserError(`It is already a connection on ${config.devices.find((d) => d.id === same.deviceId)?.name || 'a device'}`);
    let dev = svc.deviceId && config.devices.find((d) => d.id === svc.deviceId);
    if (!dev) {
      dev = newDevice({ name: svc.name, kind: 'server' });
      config.devices.push(dev);
    }
    const h = { id: crypto.randomUUID(), type: 'portainer', ...fields, deviceId: dev.id, secret: null };
    h.secret = encryptSecret(h, token);
    config.hosts.push(h);
    saveConfig();
    event('devices', `Portainer connection added to ${dev.name} from the ${svc.name} card`);
    pollHost(h);
    return sendJson(res, 201, { device: dev.name });
  }
  const sm = p.match(/^\/api\/admin\/services\/([0-9a-f-]{36})$/);
  if (sm) {
    const old = config.services.find((x) => x.id === sm[1]);
    if (!old) throw Object.assign(new UserError('Service not found'), { status: 404 });
    if (m === 'PUT') {
      const { svc, note } = buildService(old, await readBody(req));
      event('services', `Service updated: ${svc.name}`, changesText(old, svc, ['id', 'updatedAt', 'createdAt', 'secretHost']) || null);
      config.services[config.services.indexOf(old)] = svc;
      pruneIcons();
      saveConfig();
      forgetService(old.id);
      pollService(svc);
      return sendJson(res, 200, { service: publicService(svc), note });
    }
    if (m === 'DELETE') {
      config.services = config.services.filter((x) => x !== old);
      forgetInSchedules({ serviceId: old.id });
      pruneIcons();
      saveConfig();
      forgetService(old.id);
      recheckAlerts();
      event('services', `Service removed: ${old.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }

  // --- Icons ---
  if (p === '/api/admin/snooze' && m === 'POST') {
    const { key, days } = await readBody(req);
    const a = attentionList().find((x) => x.key === key);
    if (!a) throw new UserError('This warning is no longer active');
    if (days === 0) {
      delete alertState.snoozed[key];
      event('alerts', `Snooze ended: ${a.subject ? `${a.subject}: ` : ''}${a.text}`);
    }
    else if (SNOOZE_DAYS.includes(days)) {
      alertState.snoozed[key] = { until: Date.now() + days * 864e5, severity: a.severity, by: session.user };
      for (const k of Object.keys(alertState.snoozed).slice(0, -500)) delete alertState.snoozed[k]; // a bound, not a feature
      event('alerts', `Snoozed for ${days === 1 ? '1 day' : `${days} days`}: ${a.subject ? `${a.subject}: ` : ''}${a.text}`);
    } else throw new UserError('Snooze for 1 or 7 days');
    alertsDirty = true;
    saveAlertState();
    return sendJson(res, 200, { ok: true, snoozedUntil: alertState.snoozed[key]?.until || null });
  }

  if (p === '/api/admin/icons/search' && m === 'GET') {
    const q = String(url.searchParams.get('q') || '').toLowerCase().replace(/[^a-z0-9.-]/g, '');
    if (q.length < 2) return sendJson(res, 200, { names: [] });
    const names = await iconNames();
    const hits = names.filter((n) => n.includes(q)).sort((a, b) => (a.startsWith(q) ? 0 : 1) - (b.startsWith(q) ? 0 : 1) || a.length - b.length).slice(0, 36);
    return sendJson(res, 200, { names: hits });
  }
  const ip = p.match(/^\/api\/admin\/icons\/preview\/([a-z0-9][a-z0-9._-]{0,80})$/);
  if (ip && m === 'GET') {
    // Thumbnail for the icon search: fetched by the server (CSP keeps the browser on this origin)
    let entry = iconPreviewCache.get(ip[1]);
    if (!entry) {
      if (!(await iconNames()).includes(ip[1])) throw Object.assign(new UserError('Unknown icon'), { status: 404 });
      const host = ICON_INDEX_URL.host;
      const r = await httpsRequest(tlsConnect(host, { verify: true }), host, { path: `/gh/homarr-labs/dashboard-icons/png/${ip[1]}.png`, binary: true, maxBytes: 2 << 20 });
      if (r.status !== 200) throw new UserError('Icon not available');
      entry = sanitizeImage(r.body);
      iconPreviewCache.set(ip[1], entry);
      if (iconPreviewCache.size > 300) iconPreviewCache.delete(iconPreviewCache.keys().next().value);
    }
    res.writeHead(200, { 'Content-Type': entry.mime, 'Content-Length': entry.data.length, 'Cache-Control': 'private, max-age=86400' });
    return res.end(entry.data);
  }
  if (p === '/api/admin/icons/library' && m === 'POST') {
    const { name } = await readBody(req);
    const icon = await fetchLibraryIcon(String(name || ''));
    saveConfig();
    return sendJson(res, 201, { icon: { id: icon.id, source: icon.source } });
  }
  // --- Change log ---
  if ((p === '/api/admin/events' && m === 'GET') || (p === '/api/admin/events.csv' && m === 'GET')) {
    const cat = url.searchParams.get('cat') || '';
    const q = String(url.searchParams.get('q') || '').toLowerCase().slice(0, 100);
    const before = Number(url.searchParams.get('before')) || Infinity;
    const from = Number(url.searchParams.get('from')) || 0;
    const match = (e) => (!cat || e.cat === cat) && e.t >= from && (!q || `${e.text} ${e.detail || ''} ${e.by || ''}`.toLowerCase().includes(q));
    if (p.endsWith('.csv')) {
      const cell = (v) => `"${String(v ?? '').replace(/"/g, '""').replace(/^[=+\-@\t\r]/, "'$&")}"`; // no formulas in Excel
      const rows = events.filter(match).reverse().map((e) => [new Date(e.t).toISOString(), e.cat, e.text, e.detail || '', e.by || ''].map(cell).join(','));
      const body = Buffer.from(`\uFEFF"Time (UTC)","Category","What","Details","By"\r\n${rows.join('\r\n')}\r\n`);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="homelab-log-${new Date().toISOString().slice(0, 10)}.csv"`, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    const out = [];
    for (let i = events.length - 1; i >= 0 && out.length < 201; i--) if (events[i].t < before && match(events[i])) out.push(events[i]);
    return sendJson(res, 200, { events: out.slice(0, 200), more: out.length > 200, categories: EVENT_CATS, keepDays: EVENT_DAYS, total: events.length, title: config.settings.dashboard.title });
  }

  if (p === '/api/admin/carrier-logo/url' && m === 'POST') {
    const { url: link } = await readBody(req);
    const got = await fetchPublic(String(link || '').trim(), { accept: 'image/*' });
    const icon = storeIcon(got.body, `link:${got.url.hostname}`, webLogo);
    saveConfig();
    return sendJson(res, 201, { icon: { id: icon.id, source: icon.source } });
  }
  if (p === '/api/admin/carrier-logo/auto' && m === 'POST') {
    if (!currentWan()?.isp) throw new UserError('The UniFi console has not reported a provider yet');
    config.settings.dashboard.carrierLogo = { kind: 'auto' };
    saveConfig();
    const r = await carrierLogoSoon(true);
    return sendJson(res, 200, { carrier: r || alertState.carrier, url: carrierLogoUrl() });
  }
  if (p === '/api/admin/notices' && m === 'DELETE') {
    // close every notice
    const n = alertState.notices.length;
    alertState.notices = [];
    alertsDirty = true;
    saveAlertState();
    if (n) event('network', `Closed ${n} notice${n === 1 ? '' : 's'}`);
    return sendJson(res, 200, { ok: true });
  }
  const nm = p.match(/^\/api\/admin\/notices\/([0-9a-f]{16})$/);
  if (nm && m === 'DELETE') {
    const n = alertState.notices.find((x) => x.id === nm[1]);
    if (!n) throw Object.assign(new UserError('Already closed'), { status: 404 });
    alertState.notices = alertState.notices.filter((x) => x !== n);
    alertsDirty = true;
    saveAlertState();
    event('network', `Notice closed: ${n.title} (${n.detail})`);
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/admin/logo' && m === 'POST') {
    const icon = storeIcon(await readRawBody(req, 1 << 20), 'logo', sanitizeLogo);
    saveConfig();
    return sendJson(res, 201, { icon: { id: icon.id, source: icon.source } });
  }
  if (p === '/api/admin/icons' && m === 'POST') {
    const icon = storeIcon(await readRawBody(req, 2 << 20), 'upload');
    saveConfig();
    return sendJson(res, 201, { icon: { id: icon.id, source: icon.source } });
  }

  // --- Documentation (login required even when the dashboard is public) ---
  if (p === '/api/docs' && m === 'GET') return sendJson(res, 200, { docs, auto: await docsAuto(), deletedCount: docsHistory.deleted.length, readOnly: Boolean(session.readOnly), title: config.settings.dashboard.title });
  const ds = p.match(/^\/api\/docs\/servers\/([0-9a-f-]{36})$/);
  if (ds && m === 'PUT') {
    findDevice(ds[1]);
    docs.servers[ds[1]] = validateServerDoc(await readBody(req));
    saveDocs();
    return sendJson(res, 200, { server: docs.servers[ds[1]] });
  }
  if (p === '/api/docs/nav' && m === 'PUT') {
    docs.nav = validateDocsNav(await readBody(req));
    saveDocs();
    return sendJson(res, 200, { nav: docs.nav });
  }
  if (p === '/api/docs/network' && m === 'PUT') {
    docs.network = validateNetworkDoc(await readBody(req));
    saveDocs();
    return sendJson(res, 200, { network: docs.network });
  }
  if (p === '/api/docs/pages' && m === 'POST') {
    if (docs.pages.length >= 500) throw new UserError('Too many pages');
    const body = await readBody(req);
    const page = { id: crypto.randomUUID(), ...validatePage(body) };
    docs.pages.push(page);
    placeDocsItem(`page:${page.id}`, typeof body.group === 'string' ? body.group : 'pages');
    saveDocs();
    recordPageVersion(page);
    return sendJson(res, 201, { page, nav: docs.nav });
  }
  // Recently deleted pages
  if (p === '/api/docs/deleted' && m === 'GET') {
    return sendJson(res, 200, { deleted: docsHistory.deleted.map((d) => ({ id: d.id, title: d.title, deletedAt: d.deletedAt, size: d.body.length, versions: docsHistory.pages[d.id]?.length || 0 })) });
  }
  const del = p.match(/^\/api\/docs\/deleted\/([0-9a-f-]{36})(\/restore)?$/);
  if (del) {
    const gone = docsHistory.deleted.find((x) => x.id === del[1]);
    if (!gone) throw Object.assign(new UserError('Not in Recently deleted'), { status: 404 });
    if (del[2] && m === 'POST') {
      if (docs.pages.some((x) => x.id === gone.id)) throw new UserError('That page exists already');
      if (docs.pages.length >= 500) throw new UserError('Too many pages');
      docsHistory.deleted = docsHistory.deleted.filter((x) => x !== gone);
      const page = { id: gone.id, title: gone.title, body: gone.body, updatedAt: Date.now() };
      docs.pages.push(page);
      placeDocsItem(`page:${page.id}`, docs.nav.groups.some((g) => g.items && g.id === gone.group) ? gone.group : 'pages');
      saveDocs();
      recordPageVersion(page, { restoredFrom: 'deleted' });
      return sendJson(res, 200, { page, nav: docs.nav });
    }
    if (!del[2] && m === 'DELETE') {
      docsHistory.deleted = docsHistory.deleted.filter((x) => x !== gone);
      delete docsHistory.pages[gone.id];
      saveDocsHistory();
      return sendJson(res, 200, { ok: true });
    }
  }
  const dh = p.match(/^\/api\/docs\/pages\/([0-9a-f-]{36})\/history(?:\/(\d{1,6})(\/restore)?)?$/);
  if (dh) {
    const page = docs.pages.find((x) => x.id === dh[1]);
    if (!page) throw Object.assign(new UserError('Page not found'), { status: 404 });
    const list = docsHistory.pages[page.id] || [];
    if (!dh[2] && m === 'GET') {
      // pages from before history existed show their current state as the first version
      const versions = list.length ? list : [{ v: 1, at: page.updatedAt || Date.now(), title: page.title, body: page.body }];
      return sendJson(res, 200, { versions: versions.map((x) => ({ v: x.v, at: x.at, title: x.title, size: x.body.length, restoredFrom: x.restoredFrom ?? null })).reverse() });
    }
    const ver = list.find((x) => x.v === Number(dh[2]));
    if (!ver) throw Object.assign(new UserError('That version is no longer kept'), { status: 404 });
    if (!dh[3] && m === 'GET') return sendJson(res, 200, { version: ver });
    if (dh[3] && m === 'POST') {
      Object.assign(page, { title: ver.title, body: ver.body, updatedAt: Date.now() });
      saveDocs();
      recordPageVersion(page, { restoredFrom: ver.v });
      return sendJson(res, 200, { page, nav: docs.nav });
    }
  }
  const dp = p.match(/^\/api\/docs\/pages\/([0-9a-f-]{36})$/);
  if (dp) {
    const page = docs.pages.find((x) => x.id === dp[1]);
    if (!page) throw Object.assign(new UserError('Page not found'), { status: 404 });
    if (m === 'PUT') {
      const body = await readBody(req);
      const prev = { ...page };
      Object.assign(page, validatePage(body));
      delete page.folder; // replaced by menu groups
      if (typeof body.group === 'string') placeDocsItem(`page:${page.id}`, body.group);
      saveDocs();
      recordPageVersion(page, { prev });
      return sendJson(res, 200, { page, nav: docs.nav });
    }
    if (m === 'DELETE') {
      // to Recently deleted, with its history, so it can come back
      if (!docsHistory.pages[page.id]) recordPageVersion(page);
      docsHistory.deleted.unshift({ id: page.id, title: page.title, body: page.body, group: pageGroup(page.id), deletedAt: Date.now() });
      for (const old of docsHistory.deleted.splice(MAX_DELETED)) delete docsHistory.pages[old.id];
      docs.pages = docs.pages.filter((x) => x !== page);
      placeDocsItem(`page:${page.id}`);
      saveDocs();
      saveDocsHistory();
      return sendJson(res, 200, { ok: true });
    }
  }

  // --- Backup ---
  // --- Updates (admin only: versions help an attacker) ---
  if (p === '/api/updates' && m === 'GET') return sendJson(res, 200, { ...updatesPayload(), readOnly: Boolean(session.readOnly), title: config.settings.dashboard.title });
  if (p === '/api/admin/updates/check' && m === 'POST') {
    if (!updatesRunning && Date.now() - updatesManualAt < UPDATE_CHECK_GAP_MS) throw Object.assign(new UserError('Checked less than a minute ago; try again shortly'), { status: 429 });
    updatesManualAt = Date.now();
    await checkUpdates();
    return sendJson(res, 200, updatesPayload());
  }

  // --- Alerts ---
  if (p === '/api/admin/alerts' && m === 'GET') return sendJson(res, 200, alertsStatus());

  // --- Incidents ---
  if (p === '/api/admin/incidents' && m === 'GET') {
    const dev = url.searchParams.get('device');
    const list = incidents.filter((x) => !dev || x.deviceId === dev).slice(-500).reverse();
    return sendJson(res, 200, { incidents: list.map(publicIncident), keepDays: INCIDENT_DAYS, total: incidents.length });
  }
  const ia = p.match(/^\/api\/admin\/incidents\/([0-9a-f]{16})\/ack$/);
  if (ia && m === 'POST') {
    const x = incidents.find((y) => y.id === ia[1]);
    if (!x) return sendError(res, 404, 'Not found');
    if (x.end) throw new UserError('It has already cleared');
    ackIncident(x, session.user, 'dashboard');
    alertsSoon();
    return sendJson(res, 200, { incident: publicIncident(x) });
  }

  // --- Metrics tokens (Prometheus, Home Assistant) ---
  if (p === '/api/admin/metrics-tokens' && m === 'GET') return sendJson(res, 200, { tokens: config.metricsTokens.map(publicMetricsToken), setup: metricsSetup({ id: '<id>' }, null, req) });
  if (p === '/api/admin/metrics-tokens' && m === 'POST') {
    if (config.metricsTokens.length >= MAX_METRICS_TOKENS) throw new UserError(`At most ${MAX_METRICS_TOKENS} metrics tokens`);
    const t = { id: crypto.randomUUID(), ...validateMetricsToken(await readBody(req)), tokenHash: null, createdAt: Date.now() };
    const token = newAgentToken(t);
    config.metricsTokens.push(t);
    saveConfig();
    event('settings', `Metrics token added: ${t.name}`, `from ${t.allow.join(', ')}`);
    return sendJson(res, 201, { token: publicMetricsToken(t), secret: `${t.id}.${token}`, setup: metricsSetup(t, token, req) });
  }
  const mt = p.match(/^\/api\/admin\/metrics-tokens\/([0-9a-f-]{36})$/);
  if (mt) {
    const t = config.metricsTokens.find((x) => x.id === mt[1]);
    if (!t) return sendError(res, 404, 'Not found');
    if (m === 'PUT') {
      const before = { name: t.name, allow: t.allow.join(', ') };
      Object.assign(t, validateMetricsToken(await readBody(req)));
      saveConfig();
      event('settings', `Metrics token changed: ${t.name}`, changesText(before, { name: t.name, allow: t.allow.join(', ') }) || null);
      return sendJson(res, 200, { token: publicMetricsToken(t) });
    }
    if (m === 'DELETE') {
      config.metricsTokens = config.metricsTokens.filter((x) => x !== t);
      metricsUse.delete(t.id);
      saveConfig();
      event('settings', `Metrics token removed: ${t.name}`);
      return sendJson(res, 200, { ok: true });
    }
  }

  // --- Configuration history ---
  if (p === '/api/admin/config-history' && m === 'GET') {
    const before = parseInt(url.searchParams.get('before'), 10);
    const list = configHistory.versions.filter((x) => !(before > 0) || x.v < before);
    const page = list.slice(-50).reverse();
    const names = historyNames();
    return sendJson(res, 200, { versions: page.map((x) => publicVersion(x, names)), more: list.length > page.length, latest: configHistory.versions.at(-1)?.v ?? null, keepDays: CONFIG_HISTORY_DAYS, keepMax: CONFIG_HISTORY_MAX, total: configHistory.versions.length });
  }
  const chm = p.match(/^\/api\/admin\/config-history\/(\d{1,9})\/(undo|restore)$/);
  if (chm && m === 'POST') {
    const v = parseInt(chm[1], 10);
    const ctx = requestCtx.getStore();
    if (chm[2] === 'undo') {
      const r = undoConfigVersion(v, (await readBody(req, 1024)).force === true);
      if (r.conflict) {
        ctx.logged = true; // nothing changed yet: the page asks, then tries again with force
        return sendJson(res, 200, r);
      }
      ctx.history = { undoOf: v };
      event('settings', `${r.redo ? 'Redid' : 'Undid'} a change: ${r.text}`);
    } else {
      const x = restoreConfigTo(v);
      ctx.history = { restoreTo: v };
      event('settings', `Configuration restored to how it was on ${new Date(x.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`, x.texts[0] || null);
    }
    return sendJson(res, 200, { ok: true });
  }

  // --- Check-ins ---
  if (p === '/api/admin/checkins' && m === 'GET') return sendJson(res, 200, checkinsPayload());
  if (p === '/api/admin/checkins' && m === 'POST') {
    if (config.checkins.length >= 100) throw new UserError('At most 100 check-ins');
    const c = { id: crypto.randomUUID(), ...validateCheckin(await readBody(req)), token: crypto.randomBytes(24).toString('base64url'), createdAt: Date.now() };
    config.checkins.push(c);
    saveConfig();
    event('alerts', `Check-in added: ${c.name} (every ${durationText(c.everyMin)}, grace ${durationText(c.graceMin)})`);
    return sendJson(res, 201, { checkin: publicCheckin(c), ...checkinsPayload() });
  }
  const ck = p.match(/^\/api\/admin\/checkins\/([0-9a-f-]{36})(\/token|\/reset)?$/);
  if (ck) {
    const c = config.checkins.find((x) => x.id === ck[1]);
    if (!c) return sendError(res, 404, 'Check-in not found');
    if (!ck[2] && m === 'PUT') {
      const before = { ...c };
      Object.assign(c, validateCheckin(await readBody(req)));
      saveConfig();
      alertsSoon();
      event('alerts', `Check-in changed: ${changesText({ name: before.name, every: durationText(before.everyMin), grace: durationText(before.graceMin) }, { name: c.name, every: durationText(c.everyMin), grace: durationText(c.graceMin) }) || c.name}`);
      return sendJson(res, 200, { checkin: publicCheckin(c), ...checkinsPayload() });
    }
    if (ck[2] === '/token' && m === 'POST') {
      // a new URL: the old one stops working at once
      c.token = crypto.randomBytes(24).toString('base64url');
      saveConfig();
      event('alerts', `Check-in ${c.name}: new URL (the old one no longer works)`);
      return sendJson(res, 200, { checkin: publicCheckin(c), ...checkinsPayload() });
    }
    if (ck[2] === '/reset' && m === 'POST') {
      // forget a failure or missed check-in, e.g. after fixing the job by hand
      delete alertState.checkins[c.id];
      alertsDirty = true;
      alertsSoon();
      event('alerts', `Check-in ${c.name}: reset`);
      return sendJson(res, 200, { checkin: publicCheckin(c), ...checkinsPayload() });
    }
    if (!ck[2] && m === 'DELETE') {
      config.checkins = config.checkins.filter((x) => x !== c);
      for (const w of config.maintenance) w.targets.checkins = w.targets.checkins.filter((id) => id !== c.id);
      forgetInSchedules({});
      delete alertState.checkins[c.id];
      alertsDirty = true;
      saveConfig();
      alertsSoon();
      event('alerts', `Check-in deleted: ${c.name}`);
      return sendJson(res, 200, checkinsPayload());
    }
  }

  // --- Maintenance windows ---
  if (p === '/api/admin/maintenance' && m === 'GET') return sendJson(res, 200, maintenancePayload());
  if (p === '/api/admin/maintenance' && m === 'POST') {
    if (config.maintenance.length >= 50) throw new UserError('At most 50 maintenance windows');
    const w = { id: crypto.randomUUID(), ...validateMaintenance(await readBody(req)) };
    config.maintenance.push(w);
    saveConfig();
    alertsSoon();
    event('alerts', `Maintenance planned: ${w.name} (${maintenanceText(w)})`);
    return sendJson(res, 201, maintenancePayload());
  }
  const mw = p.match(/^\/api\/admin\/maintenance\/([0-9a-f-]{36})(\/end)?$/);
  if (mw) {
    const w = config.maintenance.find((x) => x.id === mw[1]);
    if (!w) return sendError(res, 404, 'Maintenance window not found');
    if (!mw[2] && m === 'PUT') {
      const before = maintenanceText(w);
      Object.assign(w, validateMaintenance(await readBody(req)), { skipUntil: undefined });
      saveConfig();
      alertsSoon();
      event('alerts', `Maintenance changed: ${w.name} (${before} → ${maintenanceText(w)})`);
      return sendJson(res, 200, maintenancePayload());
    }
    if (mw[2] && m === 'POST') {
      // over now: a one-off window ends, a weekly one skips the rest of this time
      const on = activeMaintenance().find((x) => x.id === w.id);
      if (!on) throw new UserError('It is not on right now');
      if (w.schedule.kind === 'once') w.schedule.end = Date.now();
      else w.skipUntil = on.until;
      saveConfig();
      alertsSoon();
      event('alerts', `Maintenance ended early: ${w.name}`);
      return sendJson(res, 200, maintenancePayload());
    }
    if (!mw[2] && m === 'DELETE') {
      config.maintenance = config.maintenance.filter((x) => x !== w);
      saveConfig();
      alertsSoon();
      event('alerts', `Maintenance deleted: ${w.name}`);
      return sendJson(res, 200, maintenancePayload());
    }
  }
  if (p === '/api/admin/alerts' && m === 'PUT') {
    const b = await readBody(req);
    const ids = new Set(config.alerts.channels.map((c) => c.id));
    const rules = Object.fromEntries(Object.keys(ALERT_TYPES).map((k) => [k, validateRule(k, b.rules?.[k] ?? config.alerts.rules[k], ids)]));
    const repeatHours = Number(b.settings?.repeatHours ?? 0);
    if (!REPEAT_HOURS.includes(repeatHours)) throw new UserError('Invalid reminder interval');
    config.alerts = { ...config.alerts, rules, settings: { resolved: b.settings?.resolved !== false, repeatHours } };
    saveConfig();
    recheckAlerts();
    event('alerts', 'Alert rules changed');
    return sendJson(res, 200, alertsStatus());
  }
  if (p === '/api/admin/alerts/test' && m === 'POST') {
    // Test before saving: with a newly typed secret, or the stored one if it would go to the same place
    const b = await readBody(req);
    const old = b.id ? config.alerts.channels.find((c) => c.id === b.id) : null;
    if (b.id && !old) throw Object.assign(new UserError('Channel not found'), { status: 404 });
    const c = { ...(old ? { ...old, secret: undefined } : {}), id: old?.id || 'new', ...validateChannel({ ...b, type: old?.type || b.type }) };
    let secret = channelSecret(c, b.secret);
    if (!secret && channelNeedsSecret(c)) {
      if (!old?.secret) throw new UserError('Enter the token, password or webhook URL to test');
      if (!sameChannelIdentity(old, c)) throw new UserError('The server, user or certificate changed: enter the password or token again to test');
      secret = decryptSecret(channelHost(old));
    }
    return sendJson(res, 200, await sendToChannel({ ...c, id: null }, testMessage(), { secret, rateLimit: false }));
  }
  // The app icons, drawn by the browser from the logo: { icons: { 180, 192, 512, maskable } } as base64 PNG, or null for the shipped ones
  if (p === '/api/admin/app-icons' && m === 'GET') {
    const theme = config.settings.appearance.theme;
    return sendJson(res, 200, { background: THEME_COLORS[theme] || THEME_COLORS.dark, custom: Boolean(config.settings.appearance.appIcons), logo: config.settings.appearance.logo?.kind || 'default' });
  }
  if (p === '/api/admin/app-icons' && m === 'PUT') {
    const b = await readBody(req, 4 << 20);
    const old = config.settings.appearance.appIcons;
    let next = null;
    if (b.icons) {
      const bufs = Object.fromEntries(Object.entries(APP_ICON_SIZES).map(([k, size]) => [k, appIconPng(b.icons[k], size)]));
      next = Object.fromEntries(Object.entries(bufs).map(([k, buf]) => [k, storeIcon(buf, `app-icon:${k}`).id]));
    }
    config.settings.appearance.appIcons = next;
    for (const id of Object.values(old || {})) {
      fs.rmSync(path.join(ICON_DIR, id), { force: true });
      config.icons = config.icons.filter((i) => i.id !== id);
    }
    saveConfig();
    event('settings', next ? 'App icon drawn from the logo' : 'App icon back to the default');
    return sendJson(res, 200, { custom: Boolean(next) });
  }

  // Push: the key a browser subscribes with, and turning it on or off for this browser
  if (p === '/api/admin/push/key' && m === 'GET') return sendJson(res, 200, { publicKey: vapidKeys().publicKey });
  const ps = p.match(/^\/api\/admin\/alerts\/channels\/([0-9a-f-]{36})\/subscriptions(?:\/([0-9a-f]{16}))?$/);
  if (ps) {
    const ch = config.alerts.channels.find((c) => c.id === ps[1] && c.type === 'push');
    if (!ch) throw Object.assign(new UserError('Channel not found'), { status: 404 });
    if (!ps[2] && m === 'POST') {
      const b = await readBody(req);
      const sub = validatePushSub(b.subscription);
      const label = str(b.label, 60, 'Name') || 'Browser';
      // the same browser again: the same entry, with its keys renewed
      const was = (ch.subs || []).find((x) => x.endpoint === sub.endpoint);
      ch.subs = (ch.subs || []).filter((x) => x !== was);
      if (ch.subs.length >= MAX_PUSH_SUBS) throw new UserError(`At most ${MAX_PUSH_SUBS} browsers per channel`);
      const x = { id: was?.id || crypto.randomBytes(8).toString('hex'), label, at: Date.now(), by: session.user, ...sub };
      ch.subs.push(x);
      saveConfig();
      event('alerts', `Push turned on for ${label} (${ch.name})`);
      return sendJson(res, 201, { sub: publicSub(x), status: alertsStatus() });
    }
    if (ps[2] && m === 'DELETE') {
      const x = (ch.subs || []).find((y) => y.id === ps[2]);
      if (!x) throw Object.assign(new UserError('Not found'), { status: 404 });
      ch.subs = ch.subs.filter((y) => y !== x);
      saveConfig();
      event('alerts', `Push turned off for ${x.label} (${ch.name})`);
      return sendJson(res, 200, alertsStatus());
    }
  }
  if (p === '/api/admin/alerts/channels' && m === 'POST') {
    const b = await readBody(req);
    if (config.alerts.channels.length >= MAX_CHANNELS) throw new UserError(`At most ${MAX_CHANNELS} channels`);
    const c = { id: crypto.randomUUID(), ...validateChannel(b), secret: null };
    const secret = channelSecret(c, b.secret);
    if (channelNeedsSecret(c) && !secret) throw new UserError('Enter the token, password or webhook URL');
    if (secret) c.secret = encryptSecret(channelHost(c), secret);
    config.alerts.channels.push(c);
    for (const r of Object.values(config.alerts.rules)) if (r.enabled) r.channels.push(c.id); // adjust per alert in the table
    saveConfig();
    event('alerts', `Alert channel added: ${c.name} (${c.type})`);
    return sendJson(res, 201, { channel: publicChannel(c), status: alertsStatus() });
  }
  const ac = p.match(/^\/api\/admin\/alerts\/channels\/([0-9a-f-]{36})(\/test)?$/);
  if (ac) {
    const old = config.alerts.channels.find((c) => c.id === ac[1]);
    if (!old) throw Object.assign(new UserError('Channel not found'), { status: 404 });
    if (ac[2] && m === 'POST') {
      const r = await sendToChannel(old, testMessage(), { rateLimit: false });
      saveAlertState();
      return sendJson(res, 200, r);
    }
    if (!ac[2] && m === 'PUT') {
      const b = await readBody(req);
      const next = { ...old, ...validateChannel({ ...b, type: old.type }) };
      const secret = channelSecret(next, b.secret);
      let note = null;
      if (secret) next.secret = encryptSecret(channelHost(next), secret);
      else if (!channelNeedsSecret(next)) next.secret = null;
      else if (old.secret && !sameChannelIdentity(old, next)) {
        next.secret = null;
        note = 'The server, user or certificate changed, so the stored password or token was deleted. Enter it again.';
      }
      config.alerts.channels = config.alerts.channels.map((c) => (c.id === old.id ? next : c));
      saveConfig();
      event('alerts', `Alert channel updated: ${next.name}`);
      return sendJson(res, 200, { channel: publicChannel(next), note, status: alertsStatus() });
    }
    if (!ac[2] && m === 'DELETE') {
      config.alerts.channels = config.alerts.channels.filter((c) => c.id !== old.id);
      for (const r of Object.values(config.alerts.rules)) r.channels = r.channels.filter((id) => id !== old.id);
      delete alertState.channels[old.id];
      alertsDirty = true;
      saveConfig();
      saveAlertState();
      event('alerts', `Alert channel deleted: ${old.name}`);
      return sendJson(res, 200, alertsStatus());
    }
  }

  if (p === '/api/admin/backup' && m === 'GET') return sendJson(res, 200, backupStatus());
  if (p === '/api/admin/backup/settings' && m === 'PUT') {
    const b = await readBody(req);
    const schedule = validateBackupSchedule(b.schedule || {});
    if (typeof b.passphrase === 'string' && b.passphrase) {
      const problem = backupPassphraseProblem(b.passphrase);
      if (problem) throw new UserError(problem);
      config.backup.passphrase = encryptSecret(passHost(), b.passphrase);
    }
    if (schedule.enabled && !config.backup.passphrase) throw new UserError('Set a backup passphrase to enable automatic backups');
    config.backup.schedule = schedule;
    saveConfig();
    return sendJson(res, 200, backupStatus());
  }
  if (p === '/api/admin/backup/run' && m === 'POST') {
    const entry = await runBackup('manual');
    return sendJson(res, entry.error ? 400 : 200, { entry, status: backupStatus(), error: entry.error });
  }
  if (p === '/api/admin/backup/download' && m === 'POST') {
    const { passphrase } = await readBody(req);
    const problem = backupPassphraseProblem(passphrase);
    if (problem) throw new UserError(problem);
    saveEnergy();
    const data = await encryptBackup(backupBundle(), passphrase);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${backupStamp('-manual')}"`, 'Content-Length': data.length });
    return res.end(data);
  }
  if ((p === '/api/admin/backup/restore' || p === '/api/admin/backup/restore-local') && m === 'POST') {
    let passphrase;
    let buf;
    let opts;
    if (p.endsWith('-local')) {
      const b = await readBody(req);
      if (typeof b.file !== 'string' || !BACKUP_NAME.test(b.file)) throw new UserError('Unknown backup');
      buf = fs.readFileSync(path.join(LOCAL_BACKUP_DIR, b.file));
      passphrase = String(b.passphrase || '');
      opts = { admin: b.admin === true, server: b.server === true };
    } else {
      try {
        passphrase = decodeURIComponent(String(req.headers['x-backup-passphrase'] || ''));
      } catch {
        throw new UserError('Invalid passphrase header');
      }
      opts = { admin: req.headers['x-restore-admin'] === '1', server: req.headers['x-restore-server'] === '1' };
      buf = await readRawBody(req, 512 << 20);
    }
    const bundle = await decryptBackup(buf, passphrase);
    // Safety net: the current state, encrypted with the same passphrase, kept as a local copy
    fs.mkdirSync(LOCAL_BACKUP_DIR, { recursive: true, mode: 0o700 });
    saveEnergy();
    fs.writeFileSync(path.join(LOCAL_BACKUP_DIR, backupStamp('-pre-restore')), await encryptBackup(backupBundle(), passphrase), { mode: 0o600 });
    await restoreBundle(bundle, opts);
    event('system', `Backup restored from ${new Date(bundle.createdAt).toISOString()} (${bundle.host})`);
    return sendJson(res, 200, { ok: true, createdAt: bundle.createdAt, host: bundle.host });
  }
  const lb = p.match(/^\/api\/admin\/backup\/local\/(homelab-dashboard-[0-9a-z-]+\.hldb)$/);
  if (lb && BACKUP_NAME.test(lb[1])) {
    const file = path.join(LOCAL_BACKUP_DIR, lb[1]);
    if (!fs.existsSync(file)) throw Object.assign(new UserError('Not found'), { status: 404 });
    if (m === 'DELETE') {
      fs.rmSync(file);
      return sendJson(res, 200, backupStatus());
    }
    if (m === 'GET') {
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${lb[1]}"`, 'Content-Length': data.length });
      return res.end(data);
    }
  }
  if (p === '/api/admin/backup/keyscan' && m === 'POST') {
    const b = await readBody(req);
    const d = validateDestination({ type: 'rsync', host: b.host, port: b.port, user: 'x', path: 'x' });
    return sendJson(res, 200, await sshKeyscan(d.host, d.port));
  }
  if (p === '/api/admin/backup/destinations' && m === 'POST') {
    const b = await readBody(req);
    const d = { id: crypto.randomUUID(), ...validateDestination(b), secret: null };
    if (d.type === 's3' && b.secret) d.secret = encryptSecret(destHost(d), String(b.secret));
    config.backup.destinations.push(d);
    saveConfig();
    return sendJson(res, 201, { destination: { ...d, secret: undefined, hasSecret: Boolean(d.secret) }, status: backupStatus() });
  }
  const dd = p.match(/^\/api\/admin\/backup\/destinations\/([0-9a-f-]{36})(\/test|\/sshkey)?$/);
  if (dd) {
    const old = config.backup.destinations.find((x) => x.id === dd[1]);
    if (!old) throw Object.assign(new UserError('Destination not found'), { status: 404 });
    if (dd[2] === '/sshkey' && m === 'POST') {
      if (old.type !== 'rsync') throw new UserError('Only for rsync destinations');
      const key = await generateSshKey(`homelab-dashboard@${os.hostname()}`);
      old.publicKey = key.publicKey;
      old.secret = encryptSecret(destHost(old), key.privateKey);
      saveConfig();
      return sendJson(res, 200, { publicKey: key.publicKey, status: backupStatus() });
    }
    if (dd[2] === '/test' && m === 'POST') {
      try {
        if (old.type === 'folder') {
          const dir = path.join(BACKUP_BASE, old.folder || '');
          if (!fs.existsSync(BACKUP_BASE)) throw new UserError(CONTAINER ? `${BACKUP_BASE} is not mounted: add a folder for it to the container's volumes` : `${BACKUP_BASE} does not exist (re-run the installer, then mount your share there)`);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          const probe = path.join(dir, `.write-test-${crypto.randomBytes(4).toString('hex')}`);
          fs.writeFileSync(probe, 'ok');
          fs.rmSync(probe);
        } else if (old.type === 's3') {
          const secret = secretOrNull(destHost(old));
          if (!secret) throw new UserError('No secret access key set');
          await s3List(old, secret);
        } else {
          fs.mkdirSync(LOCAL_BACKUP_DIR, { recursive: true, mode: 0o700 });
          await rsyncPush(old, LOCAL_BACKUP_DIR, { dryRun: true });
        }
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e instanceof UserError ? e.message : safeErrorMessage(e, null) });
      }
    }
    if (!dd[2] && m === 'PUT') {
      const b = await readBody(req);
      const next = { ...old, ...validateDestination({ ...b, type: old.type, publicKey: old.publicKey }) };
      let note = null;
      if (old.type === 's3') {
        const changed = ['endpoint', 'accessKey', 'tlsMode', 'fingerprint'].some((k) => next[k] !== old[k]);
        if (b.secret) next.secret = encryptSecret(destHost(next), String(b.secret));
        else if (changed && old.secret) {
          next.secret = null;
          note = 'The endpoint, access key or certificate changed, so the stored secret was deleted. Enter it again.';
        }
      }
      if (old.type === 'rsync') {
        if (next.host !== old.host || next.port !== old.port) {
          if (next.knownHosts === old.knownHosts) next.knownHosts = ''; // a different server needs its own pinned host key
        }
        // the SSH key is bound to the destination id, not to the host: keep it decryptable
        next.secret = old.secret ? encryptSecret(destHost(next), decryptSecret(destHost(old))) : null;
      }
      config.backup.destinations[config.backup.destinations.indexOf(old)] = next;
      saveConfig();
      return sendJson(res, 200, { destination: { ...next, secret: undefined, hasSecret: Boolean(next.secret) }, note, status: backupStatus() });
    }
    if (!dd[2] && m === 'DELETE') {
      config.backup.destinations = config.backup.destinations.filter((x) => x !== old);
      saveConfig();
      return sendJson(res, 200, backupStatus());
    }
  }

  if (p === '/api/admin/fingerprint' && m === 'POST') {
    // Connects and reads the certificate only; no application data is sent.
    const body = await readBody(req);
    if (!HOST_TYPES[body.type]) throw new UserError('Invalid host type');
    const hassUrl = body.type === 'hass' || body.type === 'portainer' ? parseServiceUrl(String(body.address || '')) : null;
    if (hassUrl && !hassUrl.https) throw new UserError('This URL is http://, so there is no certificate');
    const address = hassUrl ? (net.isIPv6(hassUrl.host) ? `[${hassUrl.host}]:${hassUrl.port}` : `${hassUrl.host}:${hassUrl.port}`) : normalizeAddress(body.address, body.type);
    if (NO_SECRET.has(body.type) || OPTIONAL_SECRET.has(body.type)) throw new UserError(`${shortLabel(body.type)} has no certificate or identity to fetch`);
    if (SNMP_TYPES.has(body.type)) {
      // SNMPv3 discovery: unauthenticated, carries no user name or credentials
      const { host, port } = splitAddress(address);
      const d = await snmpDiscover(host, port);
      return sendJson(res, 200, { address, engineId: formatFingerprint(d.engineId.toString('hex')), boots: d.boots, uptime: d.time });
    }
    const sock = await tlsConnect(address, { verify: false, timeoutMs: 10000 });
    const cert = sock.getPeerCertificate();
    const caTrusted = sock.authorized;
    sock.destroy();
    if (!cert || !cert.raw) throw new UserError('No certificate presented');
    return sendJson(res, 200, {
      address,
      fingerprint: formatFingerprint(crypto.createHash('sha256').update(cert.raw).digest('hex')),
      subject: cert.subject?.CN || null,
      issuer: cert.issuer?.CN || cert.issuer?.O || null,
      validFrom: cert.valid_from,
      validTo: cert.valid_to,
      caTrusted,
    });
  }

  if (p === '/api/admin/password' && m === 'POST') {
    // Guessing the current password here is locked out like the login form
    const ip = clientIp(req) || '?';
    const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
    if (wait) {
      res.setHeader('Retry-After', String(wait));
      return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
    }
    const body = await readBody(req);
    const admin = readAdmin();
    if (!(await verifyPassword(String(body.current || '').slice(0, 1024), admin.hash))) {
      registerFailure('ip:' + ip, 5);
      registerFailure('global', 20);
      event('sign-in', `Wrong current password on password change from ${ip}`);
      throw new UserError('Current password is incorrect');
    }
    const problem = passwordProblem(body.password);
    if (problem) throw new UserError(problem);
    const changedAt = Date.now();
    writeJsonAtomic(ADMIN_FILE, { username: admin.username, hash: await hashPassword(body.password), changedAt });
    for (const id of sessions.keys()) if (id !== session.id) sessions.delete(id);
    session.pw = changedAt; // this one stays, under the new password
    session.authAt = Date.now();
    saveSessions();
    const here = rememberedFor(req);
    for (const r of [...remembered.values()]) if (r !== here) forgetDevice(r);
    if (here) here.pw = changedAt;
    saveRemembered();
    event('sign-in', 'Admin password changed; other sessions and remembered devices signed out');
    return sendJson(res, 200, { ok: true });
  }

  sendError(res, 404, 'Not found');
}

// Requests that change nothing (tests, look-ups, sign-in) get no line of their own
const QUIET = [/^\/api\/(login|logout|session)$/, /\/test(-connection)?$/, /\/keyscan$/, /\/fingerprint$/, /^\/api\/admin\/icons/, /^\/api\/admin\/(logo|carrier-logo\/url)$/, /^\/api\/admin\/backup\/download$/, /^\/api\/admin\/updates\/check$/];
const CHANGE_NAMES = [
  [/^\/api\/admin\/settings$/, 'settings', 'settings'],
  [/^\/api\/admin\/hosts/, 'devices', 'connection'],
  [/^\/api\/admin\/server$/, 'system', 'web server settings'],
  [/^\/api\/admin\/rack\/passive/, 'devices', 'rack panel'],
  [/^\/api\/admin\/rack$/, 'devices', 'rack settings'],
  [/^\/api\/admin\/devices/, 'devices', 'device'],
  [/^\/api\/admin\/layout$/, 'settings', 'Home layout'],
  [/^\/api\/admin\/wall$/, 'settings', 'wall display layout'],
  [/^\/api\/admin\/backgrounds/, 'settings', 'background image'],
  [/^\/api\/admin\/services\/layout$/, 'services', 'services layout'],
  [/^\/api\/admin\/services\/order$/, 'services', 'services order'],
  [/^\/api\/admin\/services/, 'services', 'service'],
  [/^\/api\/docs\/servers/, 'docs', 'server sheet'],
  [/^\/api\/docs\/nav$/, 'docs', 'docs menu'],
  [/^\/api\/docs\/network$/, 'docs', 'network plan'],
  [/^\/api\/docs\/deleted/, 'docs', 'deleted docs page'],
  [/^\/api\/docs\/pages/, 'docs', 'docs page'],
  [/^\/api\/admin\/alerts\/channels/, 'alerts', 'alert channel'],
  [/^\/api\/admin\/alerts$/, 'alerts', 'alert rules'],
  [/^\/api\/admin\/backup\/run$/, 'system', 'backup (run now)'],
  [/^\/api\/admin\/backup\/destinations/, 'system', 'backup destination'],
  [/^\/api\/admin\/backup\/local/, 'system', 'local backup file'],
  [/^\/api\/admin\/backup/, 'system', 'backup settings'],
  [/^\/api\/admin\/remembered/, 'sign-in', 'remembered device'],
  [/^\/api\/admin\/notices/, 'network', 'notice'],
  [/^\/api\/admin\/carrier-logo/, 'settings', 'internet provider logo'],
];
function changeName(p, m) {
  if (QUIET.some((re) => re.test(p))) return null;
  const hit = CHANGE_NAMES.find(([re]) => re.test(p));
  const what = hit ? hit[2] : p.replace(/^\/api\/(admin\/)?/, '').replace(/\/[0-9a-f-]{16,}/g, '');
  const verb = m === 'DELETE' ? 'Removed' : m === 'POST' ? 'Added or ran' : 'Changed';
  return { cat: hit ? hit[1] : 'system', text: `${verb}: ${what}` };
}

async function handle(req, res) {
  securityHeaders(req, res);
  if (!hostAllowed(req.headers.host)) return sendError(res, 421, 'Unknown host; add it to ALLOWED_HOSTS');
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return sendError(res, 400, 'Bad request');
  }
  const p = url.pathname;
  // check-ins: called by scripts on other machines, so no login and no same-origin rule
  // what answers without a sign-in is limited per address
  if ((p.startsWith('/ping/') || p === '/status' || p === '/api/status' || p === '/guide.pdf') && !openLimitOk(req, res)) return;
  const pm = p.match(/^\/ping\/([A-Za-z0-9_-]{32})(?:\/(start|fail))?\/?$/);
  if (pm) return handlePing(req, res, pm[1], pm[2]);
  // the Linux agent: its scripts (nothing secret in them) and its reports, from other machines
  if (p.startsWith('/agent/')) {
    if (!openLimitOk(req, res)) return;
    if ((p === '/agent/report' || p === '/agent/bye') && req.method === 'POST') return handleAgentReport(req, res, p === '/agent/bye');
    if ((p === '/agent/install.sh' || p === '/agent/lookout-agent.sh') && req.method === 'GET') {
      // the install script gets this dashboard's address, as the machine reached it
      let text = fs.readFileSync(p === '/agent/install.sh' ? AGENT_INSTALL : AGENT_SCRIPT, 'utf8');
      if (p === '/agent/install.sh') text = text.replaceAll('__URL__', `${secureRequest(req) ? 'https' : 'http'}://${req.headers.host}`);
      const body = Buffer.from(text);
      res.writeHead(200, { 'Content-Type': 'text/x-shellscript; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    return sendError(res, 404, 'Not found');
  }
  // a climate sensor that pushes its readings (a Shelly H&T's report URL or webhook)
  const cp = p.match(/^\/climate\/push\/([A-Za-z0-9_-]{32})$/);
  if (cp && (req.method === 'GET' || req.method === 'POST')) {
    if (!openLimitOk(req, res)) return;
    return handleClimatePush(req, res, cp[1], url);
  }
  // the Claude reporter: its scripts (nothing secret in them) and its reports
  if (p.startsWith('/claude/')) {
    if (!openLimitOk(req, res)) return;
    if ((p === '/claude/report' || p === '/claude/bye') && req.method === 'POST') return handleClaudeReport(req, res, p === '/claude/bye');
    if ((p === '/claude/install.sh' || p === '/claude/lookout-claude.py') && req.method === 'GET') {
      let text = fs.readFileSync(p === '/claude/install.sh' ? CLAUDE_INSTALL : CLAUDE_SCRIPT, 'utf8');
      if (p === '/claude/install.sh') text = text.replaceAll('__URL__', `${secureRequest(req) ? 'https' : 'http'}://${req.headers.host}`);
      const body = Buffer.from(text);
      res.writeHead(200, { 'Content-Type': `${p.endsWith('.sh') ? 'text/x-shellscript' : 'text/x-python'}; charset=utf-8`, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
      return res.end(body);
    }
    return sendError(res, 404, 'Not found');
  }
  // metrics for Prometheus and Home Assistant: a metrics token, from the addresses it lists
  if (p === '/metrics' || p === '/metrics.json') {
    if (!openLimitOk(req, res)) return;
    if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed');
    return handleMetrics(req, res, p === '/metrics.json');
  }
  if (req.method !== 'GET' && !sameOrigin(req)) return sendError(res, 403, 'Cross-origin request blocked');
  // the acknowledge link from an alert message: no login, the token in the link is the permission
  const am = p.match(/^\/ack\/([0-9a-f]{16})$/);
  if (am) return openLimitOk(req, res) && handleAck(req, res, am[1], url);
  const session = getSession(req);
  const viewer = session ? null : getViewer(req); // a remembered device: view only
  const seer = session || viewer;
  const sees = Boolean(seer || config.settings.dashboard.public);

  try {
    if (p.startsWith('/api/')) {
      const ctx = { user: session?.user || null, logged: false };
      try {
        await requestCtx.run(ctx, () => handleApi(req, res, url, session, viewer));
        // a change no route described itself still goes in the change log
        if (session && req.method !== 'GET' && res.statusCode < 400 && !ctx.logged) {
          const c = changeName(p, req.method);
          if (c) requestCtx.run(ctx, () => event(c.cat, c.text));
        }
      } finally {
        // what the request saved becomes a version; a save from work it left running gets its own
        ctx.done = true;
        if (ctx.configSaved) recordConfigVersion({ by: ctx.user, texts: ctx.texts || [], ...ctx.history });
      }
      return;
    }
    if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed');

    if (p === '/setup') return readAdmin() ? redirect(res, '/login') : sendPage(res, 'setup.html', null, (h) => h.replace(`id="where-${CONTAINER ? 'service' : 'docker'}"`, `id="where-${CONTAINER ? 'service' : 'docker'}" hidden`));
    if (p === '/login') {
      if (!readAdmin()) return redirect(res, '/setup');
      if (session) return redirect(res, '/');
      // A remembered device comes here when something needs the password; it's already remembered
      return sendPage(res, 'login.html', seer, viewer ? (h) => h.replace('id="reauth" hidden', 'id="reauth"').replace('id="remember-row"', 'id="remember-row" hidden') : undefined);
    }
    if (p === '/') {
      if (!sees) return redirect(res, '/login');
      return sendPage(res, 'dashboard.html', seer);
    }
    if (p === '/wall') {
      if (!sees) return redirect(res, '/login?next=wall');
      return sendPage(res, 'wall.html', seer);
    }
    if (p === '/admin') return session ? sendPage(res, 'admin.html', session) : redirect(res, '/login?next=admin');
    if (p === '/services') {
      if (!sees) return redirect(res, '/login?next=services');
      return sendPage(res, 'services.html', seer);
    }
    if (p === '/docs') return seer ? sendPage(res, 'docs.html', seer) : redirect(res, '/login?next=docs');
    if (p === '/updates') return seer ? sendPage(res, 'updates.html', seer) : redirect(res, '/login?next=updates');
    if (p === '/log') return session ? sendPage(res, 'log.html', session) : redirect(res, '/login?next=log');
    if (p === '/vms') {
      if (!sees) return redirect(res, '/login?next=vms');
      return sendPage(res, 'vms.html', seer);
    }
    if (p === '/report') return seer ? sendPage(res, 'report.html', seer) : redirect(res, '/login?next=report');
    if (p === '/status') {
      if (!config.settings.dashboard.statusPage.enabled && !session) return sendError(res, 404, 'Not found');
      return sendPage(res, 'status.html', seer);
    }
    if (p === '/guide.pdf') {
      // the user guide: sample data only, for anyone who may see the dashboard
      if (!sees) return redirect(res, '/login?next=guide');
      return sendGuide(req, res);
    }
    if (p === '/security') return seer ? sendPage(res, 'security.html', seer) : redirect(res, '/login?next=security');
    if (p === '/energy') {
      if (!sees) return redirect(res, '/login?next=energy');
      return sendPage(res, 'energy.html', seer);
    }
    // The installable app: manifest, service worker and its offline screen hold no data
    if (p === '/manifest.webmanifest') {
      const body = Buffer.from(JSON.stringify(manifest(sees)));
      res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Content-Length': body.length });
      return res.end(body);
    }
    if (p === '/sw.js') return sendStatic(res, '/sw.js');
    // the app icon, like the logo: public (a home screen fetches it without a session)
    const ai = p.match(/^\/app-icon\/(180|192|512|maskable)\.png$/);
    if (ai) {
      const id = config.settings.appearance.appIcons?.[ai[1]];
      if (!id) return sendStatic(res, appIconUrl(ai[1]));
      const data = fs.readFileSync(path.join(ICON_DIR, id));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
      return res.end(data);
    }
    if (p === '/offline') return sendPage(res, 'offline.html', null);
    const im = p.match(/^\/media\/icon\/([0-9a-f]{32})$/);
    if (im) {
      const rec = config.icons.find((i) => i.id === im[1]);
      if (!rec) return sendError(res, 404, 'Not found');
      if (!backgroundVisible(seer)) return sendError(res, 401, 'Login required');
      const data = fs.readFileSync(path.join(ICON_DIR, rec.id));
      if (rec.mime === 'image/svg+xml') svgHeaders(res);
      res.writeHead(200, { 'Content-Type': imageType(rec.mime), 'Content-Length': data.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
      return res.end(data);
    }
    if (p === '/appearance.css') {
      const css = Buffer.from(appearanceCss(seer));
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Content-Length': css.length });
      return res.end(css);
    }
    const mm = p.match(/^\/media\/bg\/([0-9a-f]{32})$/);
    if (mm) {
      const rec = config.backgrounds.find((b) => b.id === mm[1]);
      if (!rec) return sendError(res, 404, 'Not found');
      if (!backgroundVisible(seer)) return sendError(res, 401, 'Login required');
      const data = fs.readFileSync(path.join(BACKGROUND_DIR, rec.id));
      // Immutable: ids are random and never reused
      res.writeHead(200, { 'Content-Type': imageType(rec.mime), 'Content-Length': data.length, 'Cache-Control': 'private, max-age=31536000, immutable' });
      return res.end(data);
    }
    if (STATIC[p] && p.startsWith('/static/')) {
      const allowed = PUBLIC_ASSETS.has(p) || session || (p === '/static/js/status.js' && config.settings.dashboard.statusPage.enabled) || (viewer && p !== '/static/js/admin.js') || (DASHBOARD_ASSETS.has(p) && config.settings.dashboard.public);
      return allowed ? sendStatic(res, p) : sendError(res, 401, 'Login required');
    }
    if (p === '/favicon.ico' || p === '/logo') return sendLogo(req, res);
    if (p === '/ca.crt') {
      // The local CA certificate (public), for importing on phones and PCs
      if (!tlsInfo?.ca) return sendError(res, 404, 'No local CA');
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="homelab-dashboard-ca.crt"', 'Content-Length': tlsInfo.ca.length });
      return res.end(tlsInfo.ca);
    }
    sendError(res, 404, 'Not found');
  } catch (e) {
    if (e instanceof UserError) return sendError(res, e.status || 400, e.message);
    log('Request error:', e && e.stack ? e.stack : e);
    if (!res.headersSent) sendError(res, 500, 'Internal error');
  }
}

// ---------------------------------------------------------------------------
// Alerts
//
// After each poll the current problems ("conditions") are compared with the active alerts. A
// condition that lasts longer than its rule's delay is sent to the channels chosen for that rule,
// and again when it clears. Channels: ntfy, Telegram, Discord webhooks, e-mail (SMTP) and iMessage
// through Sendblue. Their
// tokens and passwords are encrypted like device credentials, bound to where they are sent, and
// never returned by the API. Hosts without fresh data keep their alerts as they are, so a NAS that
// stops answering doesn't "resolve" its degraded pool.

const ALERTS_FILE = path.join(DATA_DIR, 'alerts.json');
const TELEGRAM_API = process.env.TELEGRAM_API_URL || 'https://api.telegram.org'; // overridable for the tests
const DISCORD_HOSTS = ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com', ...String(process.env.DISCORD_WEBHOOK_HOSTS || '').split(',').filter(Boolean)];
const SENDBLUE_API = process.env.SENDBLUE_API_URL || 'https://api.sendblue.com'; // overridable for the tests
const CHANNEL_TYPES = { push: 'Push to the app', ntfy: 'ntfy', telegram: 'Telegram', discord: 'Discord', email: 'E-mail (SMTP)', sendblue: 'iMessage (Sendblue)', webhook: 'Webhook' };
const PHONE_RE = /^\+[1-9]\d{6,14}$/; // E.164
const phoneNumber = (v) => String(v).replace(/[\s().-]/g, '');
const ALERT_TYPES = {
  offline: { label: 'Device offline', hint: 'A connection stops answering, a Proxmox node goes offline or a UniFi device disconnects.', delay: 5 },
  service: { label: 'Service down', hint: 'A service status check fails, or a service card reports a problem (a UPS on battery, Tailscale keys about to expire).', delay: 5 },
  hardware: { label: 'Hardware fault', hint: 'Power supplies, fans and system health (iDRAC, Synology).', delay: 0 },
  storage: { label: 'Storage problem', hint: 'Degraded or crashed pools (also ZFS on Proxmox), failing disks and worn-out SSDs.', delay: 0 },
  temperature: {
    label: 'High temperature',
    hint: 'iDRAC sensors use their own warning limits; other sensors use these.',
    delay: 5,
    params: { diskC: { label: 'Disks at', unit: '°C', min: 30, max: 90, def: 55 }, otherC: { label: 'Other sensors at', unit: '°C', min: 30, max: 120, def: 80 } },
  },
  space: { label: 'Storage almost full', hint: 'A pool, volume or Proxmox storage is fuller than the limit, or a disk inside a container or VM (with the guest agent).', delay: 0, params: { pct: { label: 'Full at', unit: '%', min: 50, max: 99, def: 90 } } },
  nas: { label: 'TrueNAS alerts', hint: 'New critical alerts reported by TrueNAS.', delay: 0, params: { warnings: { label: 'Warnings too', type: 'bool', def: false } } },
  power: { label: 'High power draw', hint: 'The total measured draw stays above the limit.', delay: 10, off: true, params: { watts: { label: 'Above', unit: 'W', min: 10, max: 50000, def: 600 } } },
  agent: { label: 'Linux machine (agent)', hint: 'From the Lookout agent: a systemd service failed or a watched one stopped, security updates are waiting, or the machine needs a reboot.', delay: 5 },
  container: { label: 'Container problem', hint: 'A Docker container keeps restarting, stopped although its restart policy says it should run, or fails its health check. Label a container lookout.ignore=true to leave it out.', delay: 2 },
  checkin: { label: 'Check-in missed', hint: 'A backup or cron job did not check in on time, or reported that it failed.', delay: 0 },
  climate: {
    label: 'Room climate',
    hint: 'A climate sensor is warmer or colder than its own limits (set on the sensor in Admin), its battery is low, it has stopped reporting, or its source does not answer.',
    delay: 5,
    params: { battery: { label: 'Low battery at', unit: '%', min: 5, max: 50, def: 15 }, silentH: { label: 'Silent for', unit: 'hours', min: 1, max: 72, def: 6 } },
  },
  security: { label: 'Network threat', hint: 'One of your own machines triggered an intrusion prevention (IPS) signature on the UniFi gateway: it reached out to something known to be bad. From network security in Admin.', delay: 0, params: { minutes: { label: 'Show for', unit: 'minutes', min: 10, max: 1440, def: 60 } } },
  claude: { label: 'Claude outage', hint: 'status.claude.com reports a major outage (with the status page switched on in Admin → Dashboard → Claude).', delay: 0, off: true },
  backup: {
    label: 'Backup failed',
    hint: 'An automatic backup of the dashboard or one of its destinations failed, a Proxmox backup job did, or a VM has no backup newer than its backup job\'s interval plus a day (VMs in no job: the limit here).',
    delay: null,
    params: { vmDays: { label: 'VMs in no backup job: backups older than', unit: 'days', min: 1, max: 365, def: 35 } },
  },
};
const SEVERITY_RANK = { warning: 1, critical: 2 };
const REPEAT_HOURS = [0, 1, 4, 12, 24];
const MAX_CHANNELS = 20;
const CHANNEL_RATE = 30; // messages per channel per hour
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function validateRule(type, b, channelIds) {
  const t = ALERT_TYPES[type];
  const out = {
    enabled: b?.enabled === true,
    delay: t.delay === null ? null : num(b?.delay ?? t.delay, 0, 1440, `${t.label}: delay`, { int: true }),
    channels: [...new Set((Array.isArray(b?.channels) ? b.channels : []).filter((id) => channelIds.has(id)))],
  };
  for (const [k, d] of Object.entries(t.params || {})) out[k] = d.type === 'bool' ? b?.[k] === true : num(b?.[k] ?? d.def, d.min, d.max, `${t.label}: ${d.label.toLowerCase()}`, { int: true });
  return out;
}

function defaultRule(type) {
  const t = ALERT_TYPES[type];
  return validateRule(type, { enabled: !t.off }, new Set());
}

// From the config file or a backup: unknown or broken entries fall back to the defaults
function normalizeAlerts(raw, channels = Array.isArray(raw?.channels) ? raw.channels.filter((c) => UUID.test(c?.id) && CHANNEL_TYPES[c.type]).map(cleanPushSubs) : []) {
  const ids = new Set(channels.map((c) => c.id));
  const rules = {};
  for (const k of Object.keys(ALERT_TYPES)) {
    try {
      rules[k] = raw?.rules?.[k] ? validateRule(k, raw.rules[k], ids) : defaultRule(k);
    } catch {
      rules[k] = defaultRule(k);
    }
  }
  const rh = Number(raw?.settings?.repeatHours);
  return { channels, rules, settings: { resolved: raw?.settings?.resolved !== false, repeatHours: REPEAT_HOURS.includes(rh) ? rh : 0 } };
}

function validateChannel(b) {
  const type = b.type;
  if (!CHANNEL_TYPES[type]) throw new UserError('Unknown channel type');
  const out = { type, name: str(b.name, 48, 'Name') || CHANNEL_TYPES[type], enabled: b.enabled !== false };
  if (type === 'ntfy') {
    const u = parseServiceUrl(str(b.url, 300, 'Server') || 'https://ntfy.sh');
    out.url = u.href;
    out.topic = str(b.topic, 64, 'Topic', { required: true });
    if (!/^[A-Za-z0-9_-]+$/.test(out.topic)) throw new UserError('Topic: letters, digits, - and _ only');
    out.auth = ['token', 'basic'].includes(b.auth) ? b.auth : 'none';
    out.username = out.auth === 'basic' ? str(b.username, 64, 'User name', { required: true }) : '';
    out.tlsMode = u.https && b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
  }
  if (type === 'telegram') {
    out.chatId = str(b.chatId, 40, 'Chat ID', { required: true });
    if (!/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(out.chatId)) throw new UserError('Chat ID: a number (e.g. 123456789 or -100…) or @channelname');
  }
  if (type === 'email') {
    out.host = str(b.host, 253, 'SMTP server', { required: true });
    if (!net.isIP(out.host) && !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(out.host)) throw new UserError('Invalid SMTP server');
    out.security = ['tls', 'starttls', 'none'].includes(b.security) ? b.security : 'starttls';
    out.port = num(b.port || { tls: 465, starttls: 587, none: 25 }[out.security], 1, 65535, 'Port', { int: true });
    out.username = str(b.username, 254, 'User name');
    if (out.security === 'none' && out.username) throw new UserError('Logging in needs TLS or STARTTLS, so the password is never sent unencrypted');
    out.from = str(b.from, 254, 'From', { required: true });
    out.to = [...new Set((Array.isArray(b.to) ? b.to : String(b.to ?? '').split(/[\s,;]+/)).map((x) => String(x).trim()).filter(Boolean))];
    if (!out.to.length || out.to.length > 10) throw new UserError('Enter 1 to 10 recipients');
    for (const a of [out.from, ...out.to]) if (a.length > 254 || !EMAIL_RE.test(a)) throw new UserError(`Invalid e-mail address: ${a.slice(0, 80)}`);
    out.tlsMode = out.security !== 'none' && b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
  }
  if (type === 'sendblue') {
    // the key ID says which account; the secret key is the secret
    out.keyId = str(b.keyId, 128, 'API key ID', { required: true });
    if (!/^[A-Za-z0-9._-]+$/.test(out.keyId)) throw new UserError('API key ID: letters, digits, . _ and - only');
    out.from = phoneNumber(str(b.from, 32, 'Your Sendblue line', { required: true }));
    out.to = [...new Set((Array.isArray(b.to) ? b.to : String(b.to ?? '').split(/[,;\n]+/)).map((x) => phoneNumber(x)).filter(Boolean))];
    if (!out.to.length || out.to.length > 10) throw new UserError('Enter 1 to 10 phone numbers');
    for (const n of [out.from, ...out.to]) if (!PHONE_RE.test(n)) throw new UserError(`Phone numbers need the country code, like +4791234567 (${n.slice(0, 32)})`);
  }
  if (type === 'webhook') {
    // the whole URL is the secret (its path often carries a token); only where it goes is shown
    if (b.secret) out.url = webhookTarget(b.secret).origin;
    else if (b.url !== undefined) out.url = parseServiceUrl(b.url).href.replace(/^(https?:\/\/[^/]+).*$/, '$1');
    out.tlsMode = /^https:/.test(out.url || b.url || '') && b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
  }
  return out;
}

// A webhook URL: http(s), no login in it; sent to as it is
function webhookTarget(v) {
  const s = String(v || '').trim();
  if (s.length > 1000) throw new UserError('Webhook URL: at most 1000 characters');
  const u = parseServiceUrl(s);
  const url = new URL(s);
  return { origin: `${url.protocol}//${url.host}`, path: `${u.base}${url.search}` || '/', https: u.https };
}

function parseDiscordWebhook(s) {
  let u = null;
  try {
    u = new URL(s);
  } catch {
    /* handled below */
  }
  if (!u || u.protocol !== 'https:' || !DISCORD_HOSTS.includes(u.host) || u.username || u.password || u.search || !/^\/api\/webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,100}$/.test(u.pathname))
    throw new UserError('Paste the whole webhook URL (https://discord.com/api/webhooks/…)');
  return { url: `https://${u.host}`, path: u.pathname };
}

const channelNeedsSecret = (c) => (c.type === 'ntfy' ? c.auth !== 'none' : c.type === 'email' ? Boolean(c.username) : c.type !== 'push');

function channelSecret(c, s) {
  const v = validateSecret(s);
  if (!v || !channelNeedsSecret(c)) return null;
  if (c.type === 'telegram' && !/^\d{3,20}:[A-Za-z0-9_-]{20,100}$/.test(v)) throw new UserError('That does not look like a bot token (123456789:AA…)');
  if (c.type === 'discord') parseDiscordWebhook(v);
  if (c.type === 'sendblue' && /\s/.test(v)) throw new UserError('That does not look like an API secret key');
  if (c.type === 'webhook') webhookTarget(v);
  return v;
}

// Where the secret is sent: changing any of this without re-entering it deletes the stored one
function channelIdentity(c) {
  const address = c.type === 'ntfy' ? c.url : c.type === 'email' ? `${c.security}://${c.host}:${c.port}` : c.type === 'telegram' ? TELEGRAM_API : c.type === 'sendblue' ? SENDBLUE_API : c.type === 'webhook' ? c.url : c.type;
  const username = c.type === 'ntfy' ? `${c.auth}:${c.username || ''}` : c.type === 'email' ? c.username : c.type === 'sendblue' ? c.keyId : '';
  return { id: c.id, type: `alert:${c.type}`, address, username, tlsMode: c.tlsMode || '', fingerprint: c.fingerprint || '' };
}
const channelHost = (c) => ({ ...channelIdentity(c), secret: c.secret });
const sameChannelIdentity = (a, b) => JSON.stringify(channelIdentity(a)) === JSON.stringify(channelIdentity(b));

// --- Sending ---

async function checkedSend(request, label, errorOf) {
  const r = await request;
  if (r.status >= 200 && r.status < 300) return;
  const why = errorOf(r);
  throw new UserError(`${label}: HTTP ${r.status}${why ? ` (${String(why).slice(0, 160)})` : ''}`);
}

const SEVERITY_ICON = { critical: '🔴', warning: '🟠', resolved: '✅', test: '🔔' };

// The acknowledge link as a line of text, for channels without buttons
const ackLine = (m) => (m.ackUrl ? `\nAcknowledge (stops reminders): ${m.ackUrl}` : '');

function sendNtfy(c, secret, m) {
  const headers = {};
  if (c.auth === 'token') headers.Authorization = `Bearer ${secret}`;
  if (c.auth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${c.username}:${secret}`).toString('base64')}`;
  const body = JSON.stringify({
    topic: c.topic,
    title: `${m.site}: ${m.title}`.slice(0, 250),
    message: m.text || m.title,
    priority: { critical: 5, warning: 4 }[m.severity] || 3,
    tags: [{ critical: 'rotating_light', warning: 'warning', resolved: 'white_check_mark' }[m.severity] || 'bell'],
    ...(m.link ? { click: m.link } : {}),
    ...(m.ackUrl ? { actions: [{ action: 'view', label: 'Acknowledge', url: m.ackUrl, clear: true }] } : {}),
  });
  return checkedSend(connRequest({ url: c.url, tlsMode: c.tlsMode, fingerprint: c.fingerprint }, '/', { method: 'POST', headers, body, full: true }), 'ntfy', (r) => r.json?.error);
}

function sendTelegram(c, token, m) {
  const text = `${SEVERITY_ICON[m.severity] || ''} ${m.title}${m.text ? `\n${m.text}` : ''}${ackLine(m)}\n— ${m.site}`.trim().slice(0, 4000);
  return checkedSend(connRequest({ url: TELEGRAM_API, tlsMode: 'verify' }, `/bot${token}/sendMessage`, {
    method: 'POST', body: JSON.stringify({ chat_id: c.chatId, text, disable_web_page_preview: true }), full: true,
  }), 'Telegram', (r) => r.json?.description);
}

function sendDiscord(c, webhook, m) {
  const hook = parseDiscordWebhook(webhook);
  const body = JSON.stringify({
    username: m.site.slice(0, 80),
    allowed_mentions: { parse: [] }, // names and messages from devices can't ping anyone
    embeds: [{ title: m.title.slice(0, 256), ...(m.ackUrl || m.link ? { url: m.ackUrl || m.link } : {}), description: `${m.text || ''}${m.ackUrl ? `\n[Acknowledge](${m.ackUrl}) (stops reminders)` : ''}`.trim().slice(0, 4000) || undefined, color: { critical: 0xd03b3b, warning: 0xfab219, resolved: 0x0ca30c }[m.severity] ?? 0x2a78d6, timestamp: new Date().toISOString() }],
  });
  return checkedSend(connRequest({ url: hook.url, tlsMode: 'verify' }, hook.path, { method: 'POST', body, full: true }), 'Discord', (r) => r.json?.message);
}

// iMessage through Sendblue (SMS where the phone has no iMessage): one request per recipient
async function sendSendblue(c, secret, m) {
  const content = `${SEVERITY_ICON[m.severity] || ''} ${m.title}${m.text ? `\n${m.text}` : ''}${ackLine(m)}\n— ${m.site}`.trim().slice(0, 4000);
  const headers = { 'sb-api-key-id': c.keyId, 'sb-api-secret-key': secret };
  const why = (r) => r.json?.error_message || r.json?.message || r.json?.error;
  for (const number of c.to) {
    const r = await connRequest({ url: SENDBLUE_API, tlsMode: 'verify' }, '/api/send-message', {
      method: 'POST', headers, body: JSON.stringify({ number, from_number: c.from, content }), full: true,
    });
    // a refused message can come back as 200 with status ERROR
    if (r.status >= 200 && r.status < 300 && r.json?.status === 'ERROR') throw new UserError(`Sendblue (${number}): ${String(why(r) || 'message refused').slice(0, 160)}`);
    await checkedSend(Promise.resolve(r), `Sendblue (${number})`, why);
  }
}

// RFC 2047 encoded words for non-ASCII header text, folded so each stays short
function mimeHeader(s) {
  const clean = String(s).replace(/[\r\n\t]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(clean) && clean.length < 900) return clean;
  const words = [];
  let cur = '';
  for (const ch of clean) {
    if (Buffer.byteLength(cur + ch) > 45) {
      words.push(cur);
      cur = '';
    }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n ');
}

function emailMessage(c, m) {
  const body = `${m.title}\n\n${m.text ? `${m.text}\n` : ''}${ackLine(m).trim() ? `${ackLine(m).trim()}\n` : ''}\n— ${m.site}\n`.replace(/\r?\n/g, '\r\n');
  return [
    `From: ${mimeHeader(m.site)} <${c.from}>`,
    `To: ${c.to.join(', ')}`,
    `Subject: ${mimeHeader(`[${m.site}] ${m.title}`.slice(0, 200))}`,
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@homelab-dashboard>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
    '',
    Buffer.from(body).toString('base64').replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

// Minimal SMTP client: implicit TLS or STARTTLS (required, never downgraded), AUTH PLAIN/LOGIN.
// The certificate (CA or pinned fingerprint) is checked before the login is sent.
async function sendEmail(c, password, m) {
  const address = net.isIPv6(c.host) ? `[${c.host}]:${c.port}` : `${c.host}:${c.port}`;
  const pin = c.tlsMode === 'pin' ? c.fingerprint : null;
  let sock = c.security === 'tls' ? await tlsConnect(address, { pin, verify: true, alpn: null }) : await plainConnect(c.host, c.port, 15000);
  const lines = [];
  let buf = '';
  let failed = null;
  let wake = null;
  const onData = (d) => {
    buf += d.toString('latin1');
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      lines.push(buf.slice(0, i).replace(/\r$/, ''));
      buf = buf.slice(i + 1);
    }
    if (buf.length > 65536 || lines.length > 500) failed ||= new UserError('SMTP: reply too long');
    wake?.();
  };
  const onError = (e) => {
    failed ||= friendlyNetError(e);
    wake?.();
  };
  const onClose = () => {
    failed ||= new UserError('SMTP: the server closed the connection');
    wake?.();
  };
  const attach = (s) => s.on('data', onData).on('error', onError).on('close', onClose);
  const detach = (s) => s.off('data', onData).off('error', onError).off('close', onClose);
  const reply = () => new Promise((resolve, reject) => {
    wake = () => {
      const end = lines.findIndex((l) => /^\d{3}( |$)/.test(l));
      if (end >= 0) {
        wake = null;
        const all = lines.splice(0, end + 1);
        return resolve({ code: Number(all[end].slice(0, 3)), text: all.map((l) => l.slice(4)).join('\n') });
      }
      if (failed) {
        wake = null;
        reject(failed);
      }
    };
    wake();
  });
  const expect = async (prefix) => {
    const r = await reply();
    if (!String(r.code).startsWith(prefix)) throw new UserError(`SMTP: ${r.code} ${r.text.split('\n')[0].slice(0, 160)}`);
    return r;
  };
  const cmd = (line, prefix) => {
    sock.write(`${line}\r\n`);
    return expect(prefix);
  };
  const helo = /^[A-Za-z0-9.-]{1,253}$/.test(os.hostname()) ? os.hostname() : 'homelab-dashboard';
  try {
    attach(sock);
    await expect('2');
    let ehlo = await cmd(`EHLO ${helo}`, '250');
    if (c.security === 'starttls') {
      if (!/^STARTTLS$/im.test(ehlo.text)) throw new UserError('The server does not offer STARTTLS; nothing was sent');
      await cmd('STARTTLS', '220');
      detach(sock);
      sock = await tlsConnect(address, { pin, verify: true, alpn: null, socket: sock });
      attach(sock);
      ehlo = await cmd(`EHLO ${helo}`, '250');
    }
    if (c.username) {
      const methods = (/^AUTH[ =](.*)$/im.exec(ehlo.text)?.[1] || '').toUpperCase().split(/\s+/);
      if (methods.includes('PLAIN')) await cmd(`AUTH PLAIN ${Buffer.from(`\0${c.username}\0${password}`).toString('base64')}`, '235');
      else if (methods.includes('LOGIN')) {
        await cmd('AUTH LOGIN', '334');
        await cmd(Buffer.from(c.username).toString('base64'), '334');
        await cmd(Buffer.from(password).toString('base64'), '235');
      } else throw new UserError('The server offers no supported login method (PLAIN or LOGIN)');
    }
    await cmd(`MAIL FROM:<${c.from}>`, '250');
    for (const to of c.to) await cmd(`RCPT TO:<${to}>`, '25');
    await cmd('DATA', '354');
    await cmd(`${emailMessage(c, m).replace(/^\./gm, '..')}\r\n.`, '250');
    sock.write('QUIT\r\n');
  } finally {
    detach(sock);
    sock.on('error', () => {});
    sock.end();
    setTimeout(() => sock.destroy(), 2000).unref();
  }
}

// A JSON POST to any URL (Home Assistant, n8n, Node-RED, your own script)
function sendWebhook(c, url, m) {
  const t = webhookTarget(url);
  if (t.origin !== c.url) throw new UserError('Webhook: the URL does not match the channel; enter it again');
  const body = JSON.stringify({
    source: 'homelab-lookout', site: m.site, severity: m.severity, title: m.title, text: m.text || '',
    link: m.link || null, ackUrl: m.ackUrl || null, alerts: m.events || [], sentAt: new Date().toISOString(),
  });
  return checkedSend(connRequest({ url: t.origin, tlsMode: c.tlsMode, fingerprint: c.fingerprint }, t.path, { method: 'POST', headers: { 'User-Agent': 'homelab-lookout' }, body, full: true }), 'Webhook', (r) => r.json?.message || r.json?.error);
}

// ---------------------------------------------------------------------------
// Web Push: notifications on phones and computers where the installed app (or the browser) said
// yes, without a third-party app. Each browser gets its own address at its push service (Google,
// Mozilla, Apple, Microsoft); the message is encrypted for that browser (RFC 8291), so the push
// service sees nothing but its size. This server proves who it is with a VAPID key (RFC 8292),
// derived from the server key: nothing extra to store or back up.

const PUSH_HOSTS = process.env.PUSH_HOSTS ? process.env.PUSH_HOSTS.split(',').map((x) => x.trim()) : null; // tests: exact host:port, http allowed
const PUSH_SUFFIXES = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
const MAX_PUSH_SUBS = 20;
let vapid = null;
function vapidKeys() {
  if (vapid) return vapid;
  // a P-256 private key from the server key; a value out of range (never in practice) tries the next one
  for (let i = 0; ; i++) {
    const d = Buffer.from(crypto.hkdfSync('sha256', KEY, '', `homelab-lookout vapid ${i}`, 32));
    try {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.setPrivateKey(d);
      const pub = ecdh.getPublicKey();
      const b64 = (x) => x.toString('base64url');
      const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: b64(d), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) }, format: 'jwk' });
      vapid = { key, publicKey: b64(pub) };
      return vapid;
    } catch {
      /* the next one */
    }
  }
}

function vapidAuth(endpoint) {
  const u = new URL(endpoint);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = `${b64({ typ: 'JWT', alg: 'ES256' })}.${b64({ aud: `${u.protocol}//${u.host}`, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.PUSH_CONTACT || 'mailto:homelab-lookout@example.com' })}`;
  const sig = crypto.sign('sha256', Buffer.from(data), { key: vapidKeys().key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${data}.${sig}, k=${vapidKeys().publicKey}`;
}

// RFC 8291 (aes128gcm): one record, the browser's key and secret from its subscription
function pushEncrypt(sub, plaintext) {
  const ua = Buffer.from(sub.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(ua);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPublic]), 32));
  const salt = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head);
  head.writeUInt32BE(4096, 16);
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, body]);
}

// From the config file or a backup: only well-formed subscriptions
function cleanPushSubs(c) {
  if (c.type !== 'push') return c;
  const subs = [];
  for (const x of Array.isArray(c.subs) ? c.subs : []) {
    try {
      subs.push({ id: /^[0-9a-f]{16}$/.test(x.id) ? x.id : crypto.randomBytes(8).toString('hex'), label: String(x.label || 'Browser').slice(0, 60), at: Number(x.at) || Date.now(), by: String(x.by || '').slice(0, 64), ...validatePushSub({ endpoint: x.endpoint, keys: { p256dh: x.p256dh, auth: x.auth } }) });
    } catch {
      /* dropped */
    }
  }
  return { ...c, subs: subs.slice(0, MAX_PUSH_SUBS) };
}

// A subscription from the browser: an https address at a known push service and the two keys
function validatePushSub(b) {
  const endpoint = String(b?.endpoint || '');
  let u;
  try {
    u = new URL(endpoint);
  } catch {
    throw new UserError('Invalid push subscription');
  }
  const ok = PUSH_HOSTS ? PUSH_HOSTS.includes(u.host) && /^https?:$/.test(u.protocol)
    : u.protocol === 'https:' && !u.port && PUSH_SUFFIXES.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  if (!ok || endpoint.length > 1024 || u.username || u.password) throw new UserError('This browser uses a push service the dashboard does not know');
  const p256dh = String(b?.keys?.p256dh || '');
  const auth = String(b?.keys?.auth || '');
  if (!/^[A-Za-z0-9_-]{86,88}={0,2}$/.test(p256dh) || Buffer.from(p256dh, 'base64url').length !== 65 || !/^[A-Za-z0-9_-]{22,24}={0,2}$/.test(auth) || Buffer.from(auth, 'base64url').length !== 16) throw new UserError('Invalid push subscription keys');
  try {
    const e = crypto.createECDH('prime256v1');
    e.generateKeys();
    e.computeSecret(Buffer.from(p256dh, 'base64url'));
  } catch {
    throw new UserError('Invalid push subscription keys');
  }
  return { endpoint, p256dh: p256dh.replace(/=+$/, ''), auth: auth.replace(/=+$/, '') };
}

// For the page: which browsers, never their addresses
const publicSub = (x) => ({ id: x.id, label: x.label, at: x.at, by: x.by, service: new URL(x.endpoint).hostname });

async function sendPush(c, _secret, m) {
  const subs = c.subs || [];
  if (!subs.length) throw new UserError('No browser has push turned on yet: open the dashboard on the phone or computer, and turn it on there');
  const msg = JSON.stringify({
    title: m.severity === 'test' ? m.title : `${{ critical: '🔴 ', warning: '🟠 ', resolved: '✅ ' }[m.severity] || ''}${m.title}`.slice(0, 200),
    body: (m.text || '').slice(0, 1500), site: m.site, severity: m.severity, url: '/', ack: m.ackUrl ? new URL(m.ackUrl).pathname + new URL(m.ackUrl).search : null,
  });
  const gone = [];
  const errors = [];
  await Promise.all(subs.map(async (x) => {
    try {
      const u = new URL(x.endpoint);
      const r = await connRequest({ url: `${u.protocol}//${u.host}`, tlsMode: 'verify' }, `${u.pathname}${u.search}`, {
        method: 'POST', full: true, body: pushEncrypt(x, msg),
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: '86400', Urgency: m.severity === 'critical' ? 'high' : 'normal', Authorization: vapidAuth(x.endpoint) },
      });
      if (r.status === 404 || r.status === 410) gone.push(x.id); // the browser turned it off
      else if (r.status < 200 || r.status >= 300) errors.push(`${x.label}: HTTP ${r.status}`);
    } catch (e) {
      errors.push(`${x.label}: ${e instanceof UserError ? e.message : 'not sent'}`);
    }
  }));
  const ch = c.id && config.alerts.channels.find((y) => y.id === c.id);
  if (gone.length && ch) {
    ch.subs = ch.subs.filter((x) => !gone.includes(x.id));
    saveConfig();
    event('alerts', `Push: ${gone.length} browser${gone.length === 1 ? '' : 's'} had turned notifications off and ${gone.length === 1 ? 'was' : 'were'} removed from ${ch.name}`);
  }
  if (errors.length + gone.length === subs.length) throw new UserError(errors.length ? errors.join('; ').slice(0, 300) : 'Every browser had turned notifications off');
}

const CHANNEL_SENDERS = { ntfy: sendNtfy, telegram: sendTelegram, discord: sendDiscord, email: sendEmail, sendblue: sendSendblue, webhook: sendWebhook, push: sendPush };
const channelSends = new Map(); // channel id -> send times in the last hour (rate limit)

// `secret` overrides the stored one (testing a channel before it is saved)
async function sendToChannel(c, m, { secret, rateLimit = true } = {}) {
  const now = Date.now();
  const recent = (channelSends.get(c.id) || []).filter((t) => now - t < 3600e3);
  let plain = secret ?? null;
  let res;
  try {
    if (rateLimit && recent.length >= CHANNEL_RATE) throw new UserError(`Skipped: more than ${CHANNEL_RATE} messages in the last hour`);
    if (secret === undefined && channelNeedsSecret(c)) plain = c.secret ? decryptSecret(channelHost(c)) : null;
    if (channelNeedsSecret(c) && !plain) throw new UserError('No token or password stored; edit the channel');
    await withTimeout(CHANNEL_SENDERS[c.type](c, plain, m), 30000, 'Sending');
    recent.push(now);
    res = { ok: true };
  } catch (e) {
    res = { ok: false, error: safeErrorMessage(e instanceof UserError ? e : new UserError('Sending failed'), plain) };
  }
  if (c.id) {
    channelSends.set(c.id, recent);
    alertState.channels[c.id] = { at: now, ...res };
    alertsDirty = true;
  }
  return res;
}

function duration(ms) {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h${min % 60 ? ` ${min % 60} min` : ''}` : `${Math.floor(h / 24)} days`;
}

function alertMessage(events) {
  const site = config.settings.dashboard.title;
  const head = (e) => `${{ reminder: 'Still active: ', resolved: 'Resolved: ' }[e.event] || ''}${e.title}`;
  if (events.length === 1) {
    const e = events[0];
    const text = e.event === 'resolved' ? `Cleared after ${duration(Date.now() - e.since)}.` : e.event === 'reminder' ? `Active for ${duration(Date.now() - e.since)}. ${e.detail || ''}` : e.detail || '';
    // one open problem: a link to acknowledge it (which stops the reminders)
    const x = e.event !== 'resolved' && e.key ? openIncidentFor(e.key) : null;
    return { site, severity: e.event === 'resolved' ? 'resolved' : e.severity, title: head(e), text: text.trim(), ...(x && !x.ack ? { ackUrl: ackUrl(x) } : {}), link: linkBase(), events: events.map(webhookEvent) };
  }
  const open = events.filter((e) => e.event !== 'resolved');
  const resolved = events.length - open.length;
  return {
    site,
    severity: open.some((e) => e.severity === 'critical') ? 'critical' : open.length ? 'warning' : 'resolved',
    title: [open.length && `${open.length} alert${open.length === 1 ? '' : 's'}`, resolved && `${resolved} resolved`].filter(Boolean).join(', '),
    text: events.slice(0, 20).map((e) => `• ${e.event === 'resolved' ? '' : `[${e.severity === 'critical' ? 'Critical' : 'Warning'}] `}${head(e)}${e.detail && e.event !== 'resolved' ? ` (${e.detail})` : ''}`).join('\n')
      + (events.length > 20 ? `\n…and ${events.length - 20} more` : ''),
    link: linkBase(),
    events: events.map(webhookEvent),
  };
}
const webhookEvent = (e) => ({ type: e.type, event: e.event, severity: e.severity, title: e.title, detail: e.detail || '', since: e.since ? new Date(e.since).toISOString() : null });

const testMessage = () => ({ site: config.settings.dashboard.title, severity: 'test', title: 'Test notification', text: `Alerts from ${config.settings.dashboard.title} will arrive here.` });

// --- State and evaluation ---

let alertState = { active: {}, log: [], channels: {}, snoozed: {}, seen: {}, wan: {}, notices: [], carrier: {}, checkins: {} };
let alertsDirty = false;
let alertsRunning = false;
let alertsAgain = false; // a check was asked for while one was running

function loadAlertState() {
  const s = readJson(ALERTS_FILE, null);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  alertState = { active: obj(s?.active), log: Array.isArray(s?.log) ? s.log.slice(0, 200) : [], channels: obj(s?.channels), snoozed: obj(s?.snoozed), seen: obj(s?.seen), wan: obj(s?.wan), notices: Array.isArray(s?.notices) ? s.notices.slice(0, 20) : [], carrier: obj(s?.carrier), checkins: obj(s?.checkins) };
}

// ---------------------------------------------------------------------------
// Check-ins: a backup script or cron job calls its own secret URL when it has run. Silence past
// the period plus the grace time is a missed check-in; calling …/fail reports a failure.

const CHECKIN_TOKEN = /^[A-Za-z0-9_-]{32}$/;
const CHECKIN_MINUTE = Number(process.env.CHECKIN_MINUTE_MS) || 60e3; // shorter in the tests

function validateCheckin(b) {
  const name = str(b.name, 48, 'Name', { required: true });
  return {
    name,
    everyMin: num(b.everyMin, 1, 31 * 1440, 'Expected every (minutes)', { int: true }),
    graceMin: num(b.graceMin, 1, 7 * 1440, 'Grace time (minutes)', { int: true }),
    deviceId: b.deviceId && config.devices.some((d) => d.id === b.deviceId) ? b.deviceId : null,
  };
}

function durationText(min) {
  if (min % 10080 === 0) return `${min / 10080} week${min === 10080 ? '' : 's'}`;
  if (min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`;
  if (min % 60 === 0) return `${min / 60} h`;
  return `${min} min`;
}

// new (never called), up, late (past the period, within the grace time), down, or failed
function checkinStatus(c, now = Date.now()) {
  const st = alertState.checkins[c.id] || {};
  const base = { last: st.last || null, lastStart: st.lastStart || null, lastFail: st.lastFail || null };
  if (st.failed) return { ...base, state: 'failed' };
  if (!st.last) return { ...base, state: 'new' };
  const due = st.last + c.everyMin * CHECKIN_MINUTE;
  return { ...base, state: now <= due ? 'up' : now <= due + c.graceMin * CHECKIN_MINUTE ? 'late' : 'down', due };
}

// Requests per address and minute to what needs no sign-in (check-ins, the status page, the guide):
// plenty for scripts and people, not for guessing tokens or hammering the server
const OPEN_LIMIT = Number(process.env.OPEN_LIMIT_PER_MIN) || 120;
const openHits = new Map(); // address -> { start, n }
function openLimitOk(req, res) {
  const ip = clientIp(req) || '?';
  const now = Date.now();
  let h = openHits.get(ip);
  if (!h || now - h.start >= 60e3) openHits.set(ip, (h = { start: now, n: 0 }));
  if (++h.n <= OPEN_LIMIT) return true;
  if (openHits.size > 10000) for (const [k, v] of openHits) if (now - v.start >= 60e3) openHits.delete(k);
  res.setHeader('Retry-After', String(Math.ceil((h.start + 60e3 - now) / 1000)));
  sendError(res, 429, 'Too many requests; try again in a minute');
  return false;
}

// GET, HEAD or POST /ping/<token>[/start|/fail]: no login, the token is the secret
function handlePing(req, res, token, kind) {
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return sendError(res, 405, 'Method not allowed');
  const c = config.checkins.find((x) => x.token === token);
  if (!c) return sendError(res, 404, 'Unknown check-in');
  const st = (alertState.checkins[c.id] ||= {});
  const now = Date.now();
  if (kind === 'start') st.lastStart = now;
  else {
    st.last = now;
    st.failed = kind === 'fail';
    if (st.failed) st.lastFail = now;
  }
  alertsDirty = true;
  alertsSoon();
  req.resume(); // a body (curl --data-binary @log) is read and ignored
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(req.method === 'HEAD' ? undefined : 'OK\n');
}

function publicCheckin(c) {
  return { ...c, status: checkinStatus(c), path: `/ping/${c.token}`, every: durationText(c.everyMin), grace: durationText(c.graceMin) };
}

// ---------------------------------------------------------------------------
// Maintenance windows: planned work on chosen devices, services and check-ins (or everything).
// Their problems still show, marked as maintenance, but send no alerts and don't count against
// uptime. Once: a start and an end. Weekly: days, a start time (Oslo) and a length.

function validateMaintenance(b, { restoring = false } = {}) {
  const name = str(b.name, 48, 'Name', { required: true });
  const ids = (list, pool) => [...new Set((Array.isArray(list) ? list : []).filter((id) => pool.some((x) => x.id === id)))];
  const t = b.targets || {};
  const targets = t.all === true
    ? { all: true, devices: [], services: [], checkins: [] }
    : { all: false, devices: ids(t.devices, config.devices), services: ids(t.services, config.services), checkins: ids(t.checkins, config.checkins) };
  if (!targets.all && !targets.devices.length && !targets.services.length && !targets.checkins.length) throw new UserError('Choose what the maintenance is for');
  const sc = b.schedule || {};
  let schedule;
  if (sc.kind === 'weekly') {
    const days = [...new Set((Array.isArray(sc.days) ? sc.days : []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
    if (!days.length) throw new UserError('Choose at least one day');
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(sc.start || ''));
    if (!m) throw new UserError('Start time: HH:MM');
    schedule = { kind: 'weekly', days, start: m[0], minutes: num(sc.minutes, 5, 1440, 'Length (minutes)', { int: true }) };
  } else {
    const start = Number(sc.start);
    const end = Number(sc.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new UserError('The end must be after the start');
    if (end - start > 31 * 86400e3) throw new UserError('At most 31 days; use a weekly window for regular work');
    if (!restoring && end <= Date.now()) throw new UserError('That time has already passed');
    schedule = { kind: 'once', start: Math.round(start), end: Math.round(end) };
  }
  return { name, targets, schedule };
}

// The occurrences of a window that touch [from, to): [{ start, end }]
function maintenanceOccurrences(w, from, to) {
  const sc = w.schedule;
  if (sc.kind === 'once') return sc.end > from && sc.start < to ? [{ start: sc.start, end: sc.end }] : [];
  const out = [];
  const [hh, mm] = sc.start.split(':').map(Number);
  // from the day before (a window may run past midnight) to the last day of the range
  for (let day = osloDayStart(from - 86400e3); day < to; day = osloDayStart(day + 30 * 3600e3)) {
    if (!sc.days.includes(zoned(day + 12 * 3600e3).weekday)) continue;
    const start = day + (hh * 60 + mm) * 60e3;
    const end = start + sc.minutes * 60e3;
    if (end > from && start < to && !(w.skipUntil && end <= w.skipUntil)) out.push({ start, end });
  }
  return out;
}

// Windows on right now, each with when it ends
function activeMaintenance(now = Date.now()) {
  return config.maintenance.flatMap((w) => {
    const occ = maintenanceOccurrences(w, now, now + 1).find((o) => o.start <= now && now < o.end);
    return occ ? [{ ...w, until: occ.end }] : [];
  });
}

function nextMaintenance(w, now = Date.now()) {
  return maintenanceOccurrences(w, now, now + 8 * 86400e3).find((o) => o.end > now) || null;
}

// The window (if any) that covers a problem: by its device, service or check-in
function maintenanceFor(c, wins) {
  if (!wins.length) return null;
  const host = config.hosts.find((h) => h.id === c.owner);
  const svc = config.services.find((x) => x.id === c.owner);
  const chk = config.checkins.find((x) => x.id === c.owner);
  const dev = c.device || host?.deviceId || svc?.deviceId || chk?.deviceId || null;
  return wins.find((w) => w.targets.all || (dev && w.targets.devices.includes(dev)) || (svc && w.targets.services.includes(svc.id)) || (chk && w.targets.checkins.includes(chk.id))) || null;
}

// Is a device or service in maintenance right now (for tiles, cards and uptime)?
function inMaintenance({ deviceId = null, serviceId = null }, wins = activeMaintenance()) {
  const svc = serviceId && config.services.find((x) => x.id === serviceId);
  const dev = deviceId || svc?.deviceId || null;
  return wins.find((w) => w.targets.all || (dev && w.targets.devices.includes(dev)) || (serviceId && w.targets.services.includes(serviceId))) || null;
}

// A deleted device or service leaves the check-ins and maintenance windows that named it; a window
// left with nothing to cover is removed
function forgetInSchedules({ deviceId = null, serviceId = null }) {
  for (const c of config.checkins) if (deviceId && c.deviceId === deviceId) c.deviceId = null;
  for (const w of config.maintenance) {
    if (deviceId) w.targets.devices = w.targets.devices.filter((id) => id !== deviceId);
    if (serviceId) w.targets.services = w.targets.services.filter((id) => id !== serviceId);
  }
  config.maintenance = config.maintenance.filter((w) => w.targets.all || w.targets.devices.length || w.targets.services.length || w.targets.checkins.length);
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
function maintenanceText(w) {
  const sc = w.schedule;
  if (sc.kind === 'weekly') return `${sc.days.length === 7 ? 'every day' : sc.days.map((d) => DAY_NAMES[d]).join(', ')} ${sc.start} for ${durationText(sc.minutes)}`;
  return `${osloText(sc.start)} to ${osloText(sc.end)}`;
}

function checkinsPayload() {
  return {
    checkins: config.checkins.map(publicCheckin),
    devices: config.devices.filter((d) => !d.hidden).map((d) => ({ id: d.id, name: d.name })),
    httpPort: listeners.http ? effectiveServer(config.settings.server).http?.port || null : null, // check-ins also answer over plain HTTP
  };
}

function maintenancePayload() {
  return {
    windows: config.maintenance.map((w) => publicMaintenance(w)),
    devices: config.devices.filter((d) => !d.hidden).map((d) => ({ id: d.id, name: d.name })),
    services: config.services.filter((x) => !x.hidden).map((x) => ({ id: x.id, name: x.name })),
    checkins: config.checkins.map((c) => ({ id: c.id, name: c.name })),
  };
}

function publicMaintenance(w, now = Date.now()) {
  const on = activeMaintenance(now).find((x) => x.id === w.id);
  return { ...w, skipUntil: undefined, text: maintenanceText(w), active: Boolean(on), until: on?.until || null, next: on ? null : nextMaintenance(w, now) };
}

function saveAlertState() {
  if (!alertsDirty) return;
  writeJsonAtomic(ALERTS_FILE, alertState);
  alertsDirty = false;
}

// A device's own alert limits (Admin → Devices → Alerts), else the general ones
function limitsFor(deviceId) {
  const own = (deviceId && config.devices.find((d) => d.id === deviceId)?.alerts) || {};
  const { temperature: t, space } = config.alerts.rules;
  return { own, pct: own.spacePct ?? space.pct, diskC: own.diskC ?? t.diskC, otherC: own.otherC ?? t.otherC };
}

// Alerts muted on a device (and so its services and check-ins) or on a service: shown, never sent
function mutedFor(c) {
  const host = config.hosts.find((h) => h.id === c.owner);
  const svc = config.services.find((x) => x.id === c.owner);
  const chk = config.checkins.find((x) => x.id === c.owner);
  const dev = c.device || host?.deviceId || svc?.deviceId || chk?.deviceId || null;
  return Boolean(svc?.muted || (dev && config.devices.find((d) => d.id === dev)?.alerts?.mute));
}

// Everything that is wrong right now: Map of key -> { type, severity, title, detail, owner, fromData }
// `all`: for the dashboard's "needs attention" list, every kind counts whether or not notifications
// are on (except the power limit, which only exists when you set it).
function alertConditions(all = false) {
  const rules = config.alerts.rules;
  const out = new Map();
  const add = (type, id, severity, title, detail, owner, fromData = true, device = null) => {
    if (all ? type !== 'power' || rules.power.enabled : rules[type]?.enabled) out.set(`${type}:${id}`, { type, severity, title: String(title).slice(0, 200), detail: String(detail || '').slice(0, 300), owner, fromData, device });
  };
  // Over a limit; once active it only clears below the limit minus a margin, so it doesn't flap
  const over = (type, id, value, limit, margin) => typeof value === 'number' && (value >= limit || (Boolean(alertState.active[`${type}:${id}`]) && value > limit - margin));
  const { temperature: temp } = rules;
  const pct = (used, size) => (size ? (100 * used) / size : null);
  for (const h of config.hosts) {
    const r = results.get(h.id);
    const name = config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
    // "not answering" only after it has failed for a while: one slow or missed poll is not an outage
    if (r?.ok === false && Date.now() - (r.failingSince ?? 0) >= offlineGraceMs()) add('offline', h.id, 'critical', h.type === 'ping' ? `${name} is not answering ping` : `${name}: ${controllerName(h, r.data)} not answering`, r.error, h.id, false);
    if (!r?.ok && !inGrace(r)) continue; // meanwhile its last reading still counts
    const d = r.data;
    const own = h.id;
    const lim = limitsFor(h.deviceId);
    if (h.type === 'idrac') {
      let specific = false;
      for (const p of d.psus) {
        if (p.state === 'Absent' || !['Critical', 'Warning'].includes(p.health)) continue;
        specific = true;
        add('hardware', `${h.id}:psu:${p.name}`, p.health === 'Critical' ? 'critical' : 'warning', `${name}: ${p.name} ${p.health.toLowerCase()}`, 'Power supply', own);
      }
      for (const f of d.fans) {
        if (!['Critical', 'Warning'].includes(f.health)) continue;
        specific = true;
        add('hardware', `${h.id}:fan:${f.name}`, f.health === 'Critical' ? 'critical' : 'warning', `${name}: ${f.name} ${f.health.toLowerCase()}`, f.rpm != null ? `${f.rpm} rpm` : 'Fan', own);
      }
      for (const x of d.drives || []) {
        if (!['Critical', 'Warning'].includes(x.health) && !x.failurePredicted) continue;
        specific = true;
        const what = x.health === 'Critical' ? 'failed' : x.failurePredicted ? 'is predicted to fail' : 'has a warning';
        add('storage', `${h.id}:drive:${x.bay}`, x.health === 'Critical' ? 'critical' : 'warning', `${name}: drive in bay ${x.bay} ${what}`, x.model || '', own);
      }
      if (d.health === 'Critical' && !specific) add('hardware', `${h.id}:system`, 'critical', `${name}: the management controller reports critical health`, '', own);
      for (const t of d.temps) {
        const limit = lim.own.otherC ?? t.warn ?? temp.otherC; // a limit set on the device wins over the iDRAC's own
        if (over('temperature', `${h.id}:${t.name}`, t.celsius, limit, 3))
          add('temperature', `${h.id}:${t.name}`, t.crit && t.celsius >= t.crit ? 'critical' : 'warning', `${name}: ${t.name} at ${t.celsius} °C`, `Limit ${limit} °C${t.crit ? `, critical at ${t.crit} °C` : ''}`, own);
      }
    } else if (h.type === 'proxmox') {
      // a connection that represents one node only reports that node, so a cluster isn't reported twice
      const dev = config.devices.find((x) => x.id === h.deviceId);
      const mine = dev ? effectiveNode(h, dev) : null;
      for (const n of d.nodes) if (n.status !== 'online' && (!mine || n.name === mine)) add('offline', `${h.id}:node:${n.name}`, 'critical', `${name}: Proxmox node ${n.name} is ${n.status || 'offline'}`, '', own);
      const ours = (nodeName) => !mine || !nodeName || nodeName === mine;
      const full = (key, what, used, size) => {
        const f = pct(used, size);
        if (over('space', `${h.id}:${key}`, f, lim.pct, 2)) add('space', `${h.id}:${key}`, 'warning', `${name}: ${what} is ${Math.round(f)} % full`, `Limit ${lim.pct} %`, own);
      };
      for (const st of d.storage || []) if (ours(st.node)) full(`st:${st.node || ''}:${st.name}`, `storage ${st.name}`, st.used, st.size);
      for (const n of d.nodes.filter((x) => ours(x.name))) {
        for (const z of n.zfs || []) {
          if (z.health && z.health !== 'ONLINE') add('storage', `${h.id}:zfs:${n.name}:${z.name}`, z.health === 'DEGRADED' ? 'warning' : 'critical', `${name}: ZFS pool ${z.name} is ${z.health.toLowerCase()}`, `Node ${n.name}`, own);
          full(`zfs:${n.name}:${z.name}`, `ZFS pool ${z.name}`, z.alloc, z.size);
        }
        for (const x of n.disks || []) {
          const id = `${h.id}:disk:${n.name}:${x.dev}`;
          if (x.health && !['PASSED', 'OK', 'UNKNOWN'].includes(x.health.toUpperCase())) add('storage', id, 'critical', `${name}: disk ${x.dev} failed its SMART check`, [x.model, x.serial].filter(Boolean).join(' · '), own);
          else if (x.wearLeft != null && x.wearLeft <= 10) add('storage', `${id}:wear`, 'warning', `${name}: SSD ${x.dev} is worn out (${x.wearLeft} % left)`, [x.model, x.serial].filter(Boolean).join(' · '), own);
        }
      }
      for (const g of d.guests.filter((x) => x.status === 'running' && ours(x.node))) {
        if (g.disk != null) full(`ct:${g.vmid}`, `${g.name}'s disk`, g.disk, g.maxdisk);
        for (const f of g.agent?.fs || []) full(`vm:${g.vmid}:${f.mount}`, `${g.name} ${f.mount}`, f.used, f.size);
      }
      // a VM that is backed up, but not lately: later than its backup job's interval plus a day, or
      // (backed up by hand, in no job) the limit set in Admin. VMs without any backup aren't alerted.
      for (const g of d.guests.filter((x) => ours(x.node) && x.backup?.last)) {
        const limit = g.backup.job ? g.backup.job.every + 1 : rules.backup.vmDays;
        const age = Math.floor((Date.now() - g.backup.last) / 86400e3);
        if (age >= limit) add('backup', `${h.id}:vmbackup:${g.vmid}`, 'warning', `${name}: ${g.name} last backed up ${age} days ago`, `Newest backup on ${g.backup.storage}, ${osloText(g.backup.last)}; ${g.backup.job ? `its backup job runs every ${g.backup.job.every} days` : `limit ${limit} days`}`, own);
      }
      for (const b of (d.backups || []).filter((x) => ours(x.node) && !x.ok)) {
        add('backup', `${h.id}:vzdump:${b.node}`, b.warnings ? 'warning' : 'critical', `${name}: Proxmox backup ${b.warnings ? 'finished with warnings' : 'failed'}`, `${b.status} · node ${b.node} · ${osloText(b.at)}`, own);
      }
    } else if (h.type === 'docker' || h.type === 'portainer') {
      for (const c of d.containers.filter((x) => !x.ignore)) {
        const id = `${h.id}:${c.name}`;
        if (c.state === 'restarting' || c.recentRestarts >= 3) {
          add('container', `${id}:loop`, 'critical', `${name}: ${c.name} keeps restarting`, `${c.recentRestarts ? `${c.recentRestarts} restarts in 15 minutes` : `Restarting now${c.restarts ? `, ${c.restarts} restarts in all` : ''}`}${c.exitCode ? `; last exit code ${c.exitCode}` : ''}`, own);
        } else if (c.state === 'exited' && c.policy && c.policy !== 'no' && (c.oom || (c.exitCode && ![137, 143].includes(c.exitCode)))) {
          // its restart policy says it should run; 137/143 are a stop by hand (killed or terminated)
          add('container', `${id}:stopped`, 'critical', `${name}: ${c.name} stopped`, c.oom ? 'It ran out of memory' : `Exit code ${c.exitCode}; its restart policy is ${c.policy}`, own);
        }
        if (c.health === 'unhealthy') add('container', `${id}:health`, 'warning', `${name}: ${c.name} is unhealthy`, 'Its own health check fails', own);
      }
    } else if (h.type === 'truenas') {
      for (const p of d.pools) {
        if (!p.healthy) add('storage', `${h.id}:pool:${p.name}`, 'critical', `${name}: pool ${p.name} is ${p.status}`, p.detail || '', own);
        const f = pct(p.allocated, p.size);
        if (over('space', `${h.id}:${p.name}`, f, lim.pct, 2)) add('space', `${h.id}:${p.name}`, 'warning', `${name}: pool ${p.name} is ${Math.round(f)} % full`, `Limit ${lim.pct} %`, own);
      }
      for (const a of d.alerts) {
        const crit = ['CRITICAL', 'ERROR', 'ALERT', 'EMERGENCY'].includes(a.level);
        if (crit || (rules.nas.warnings && a.level === 'WARNING')) add('nas', `${h.id}:${sha256hex(a.text).slice(0, 16)}`, crit ? 'critical' : 'warning', `${name}: TrueNAS ${a.level.toLowerCase()}`, a.text, own);
      }
    } else if (h.type === 'synology') {
      const s = d.system;
      if (s.status === 'Failed') add('hardware', `${h.id}:system`, 'critical', `${name}: system status failed`, '', own);
      if (s.systemFan === 'Failed') add('hardware', `${h.id}:fan:system`, 'critical', `${name}: system fan failed`, '', own);
      if (s.cpuFan === 'Failed') add('hardware', `${h.id}:fan:cpu`, 'critical', `${name}: CPU fan failed`, '', own);
      if (s.powerStatus === 'Failed') add('hardware', `${h.id}:power`, 'critical', `${name}: power supply failed`, '', own);
      if (over('temperature', `${h.id}:system`, s.temp, lim.otherC, 3)) add('temperature', `${h.id}:system`, 'warning', `${name}: system at ${s.temp} °C`, `Limit ${lim.otherC} °C`, own);
      for (const x of d.disks) {
        const crit = ['Critical', 'Failing'].includes(x.health) || x.status === 'Crashed';
        if (crit || x.health === 'Warning') add('storage', `${h.id}:disk:${x.id}`, crit ? 'critical' : 'warning', `${name}: ${x.id} ${x.status === 'Crashed' ? 'crashed' : x.health.toLowerCase()}`, x.model || '', own);
        if (over('temperature', `${h.id}:disk:${x.id}`, x.temp, lim.diskC, 3)) add('temperature', `${h.id}:disk:${x.id}`, 'warning', `${name}: ${x.id} at ${x.temp} °C`, `Limit ${lim.diskC} °C`, own);
      }
      for (const p of d.pools) if (!p.healthy) add('storage', `${h.id}:pool:${p.name}`, /Crashed/.test(p.status) ? 'critical' : 'warning', `${name}: ${p.name} is ${p.status}`, '', own);
      for (const v of d.volumes) {
        const f = pct(v.used, v.size);
        if (over('space', `${h.id}:${v.name}`, f, lim.pct, 2)) add('space', `${h.id}:${v.name}`, 'warning', `${name}: ${v.name.replace('/', '')} is ${Math.round(f)} % full`, `Limit ${lim.pct} %`, own);
      }
    } else if (h.type === 'snmp' || h.type === 'nut') {
      const u = d.ups;
      if (u?.lowBattery) add('hardware', `${h.id}:ups:low`, 'critical', `${name}: UPS battery low`, u.runtimeMin != null ? `About ${u.runtimeMin} min left` : '', own);
      else if (u?.onBattery) add('hardware', `${h.id}:ups:battery`, 'warning', `${name}: running on battery`, [u.charge != null && `${u.charge} % charge`, u.runtimeMin != null && `about ${u.runtimeMin} min left`].filter(Boolean).join(', '), own);
      if (u?.replaceBattery) add('hardware', `${h.id}:ups:replace`, 'warning', `${name}: UPS battery needs replacing`, '', own);
      for (const v of d.volumes || []) {
        const f = pct(v.used, v.size);
        if (over('space', `${h.id}:${v.name}`, f, lim.pct, 2)) add('space', `${h.id}:${v.name}`, 'warning', `${name}: ${v.name} is ${Math.round(f)} % full`, `Limit ${lim.pct} %`, own);
      }
    } else if (h.type === 'omada') {
      const dev = config.devices.find((x) => x.id === h.deviceId);
      for (const x of d.devices) {
        if (h.options?.mac && x.mac !== h.options.mac) continue; // bound to one Omada device
        if (!x.online) add('offline', `${h.id}:${x.mac}`, 'critical', `${h.options?.mac && dev ? dev.name : x.name} is ${x.state.toLowerCase()}`, 'Reported by Omada', own);
      }
    } else if (h.type === 'unifi') {
      for (const x of d.devices) {
        const dev = config.devices.find((v) => v.unifi?.hostId === h.id && v.unifi.mac === x.mac);
        if (dev?.hidden) continue; // deleted in Admin
        const dn = dev?.name || x.name;
        if (!x.online) add('offline', `${h.id}:${x.mac}`, 'critical', `${dn} is ${String(x.state || 'offline').toLowerCase()}`, 'Reported by UniFi', own, true, dev?.id);
        const t = x.temps.length ? Math.max(...x.temps.map((v) => v.value)) : null;
        const limU = limitsFor(dev?.id || h.deviceId);
        if (over('temperature', `${h.id}:${x.mac}`, t, limU.otherC, 3)) add('temperature', `${h.id}:${x.mac}`, 'warning', `${dn} at ${t} °C`, `Limit ${limU.otherC} °C`, own, true, dev?.id);
      }
    }
  }
  // Linux agents: not reporting, full filesystems, hot sensors, services, updates, a reboot
  for (const a of config.agents) {
    if (a.removedAt) continue;
    const guest = agentGuest(a);
    if (a.guest && guest && guest.status !== 'running') continue; // a stopped VM is Proxmox's to report
    const st = agentState(a);
    const name = a.name;
    const own = a.id;
    const dev = a.deviceId;
    if (!st.ok) {
      add('offline', `agent:${a.id}`, 'warning', `${name}: the agent is not reporting`, st.never ? 'Not installed yet, or it cannot reach the dashboard (run: lookout-agent test)' : `Last report ${osloText(st.at)}`, own, false, dev);
      continue;
    }
    const d = st.data;
    const lim = limitsFor(dev);
    for (const f of d.fs) {
      const pct = (100 * f.used) / f.size;
      if (over('space', `${a.id}:${f.mount}`, pct, lim.pct, 2)) add('space', `${a.id}:${f.mount}`, 'warning', `${name}: ${f.mount} is ${Math.round(pct)} % full`, `Limit ${lim.pct} %`, own, true, dev);
      if (f.inodes != null && f.inodes >= 95) add('space', `${a.id}:${f.mount}:inodes`, 'warning', `${name}: ${f.mount} is out of inodes (${f.inodes} %)`, 'Too many small files', own, true, dev);
    }
    const hot = d.temps.filter((x) => x.c >= lim.otherC).sort((x, y) => y.c - x.c)[0];
    if (hot && over('temperature', `${a.id}:temp`, hot.c, lim.otherC, 3)) add('temperature', `${a.id}:temp`, 'warning', `${name}: ${hot.name.trim()} at ${hot.c} °C`, `Limit ${lim.otherC} °C`, own, true, dev);
    for (const u of d.failed) add('agent', `${a.id}:failed:${u}`, 'warning', `${name}: ${u} failed`, 'systemctl status for why', own, true, dev);
    for (const w of d.watched.filter((x) => x.state !== 'active' && !d.failed.includes(x.unit))) add('agent', `${a.id}:watch:${w.unit}`, 'critical', `${name}: ${w.unit} is not running`, `It is ${w.state}`, own, true, dev);
    if (d.updates?.security) add('agent', `${a.id}:security`, 'warning', `${name}: ${d.updates.security} security update${d.updates.security === 1 ? '' : 's'} waiting`, `${d.updates.count} update${d.updates.count === 1 ? '' : 's'} in all`, own, true, dev);
    if (d.updates?.reboot) add('agent', `${a.id}:reboot`, 'warning', `${name}: needs a reboot`, 'After updates (the kernel or system libraries)', own, true, dev);
  }
  // storage that will be full within 30 days at its current growth: an early "storage almost full"
  for (const h of config.hosts) {
    const r = results.get(h.id);
    if (!r?.data) continue;
    const name = config.devices.find((d) => d.id === h.deviceId)?.name || h.name;
    const lim = limitsFor(h.deviceId);
    for (const st of storagesOf(h, r.data)) {
      if (st.pct >= lim.pct) continue; // already over the limit: that alert says enough
      const f = storageForecast(h.id, st);
      if (f?.days != null && f.days <= 30) add('space', `${h.id}:${st.key}:soon`, 'warning', `${name}: ${st.label} will be full in about ${f.days} day${f.days === 1 ? '' : 's'}`, `${Math.round(st.pct)} % now, growing ${f.perMonth} percentage points a month`, h.id);
    }
  }
  for (const a of config.agents) {
    const st = agentState(a);
    if (!st.ok) continue;
    const lim = limitsFor(a.deviceId);
    for (const x of storagesOf({ type: 'agent', id: a.id }, st.data)) {
      if (x.pct >= lim.pct) continue;
      const f = storageForecast(a.id, x);
      if (f?.days != null && f.days <= 30) add('space', `${a.id}:${x.key}:soon`, 'warning', `${a.name}: ${x.label} will be full in about ${f.days} day${f.days === 1 ? '' : 's'}`, `${Math.round(x.pct)} % now, growing ${f.perMonth} percentage points a month`, a.id, true, a.deviceId);
    }
  }
  for (const svc of config.services) {
    const c = serviceResults.get(svc.id)?.check;
    if (c && !c.up) add('service', svc.id, 'critical', `${svc.name} is down`, c.error || (c.code ? `HTTP ${c.code}` : ''), svc.id, false);
    if (c?.cert) {
      // a certificate that expires soon: a warning two weeks before, critical for the last 3 days
      const days = Math.floor((c.cert - Date.now()) / 86400e3);
      const when = days < 0 ? 'has expired' : days === 0 ? 'expires today' : `expires in ${days} day${days === 1 ? '' : 's'}`;
      if (days < 14) add('service', `${svc.id}:cert`, days < 3 ? 'critical' : 'warning', `${svc.name}: certificate ${when}`, `Valid until ${new Date(c.cert).toISOString().slice(0, 10)}`, svc.id, false);
    }
    // what an integration reports (a UPS on battery, Tailscale keys about to expire)
    for (const a of serviceResults.get(svc.id)?.alerts || []) add('service', `${svc.id}:${a.key}`, a.severity, a.title, a.detail, svc.id, false);
  }
  for (const c of config.checkins) {
    const st = checkinStatus(c);
    if (st.state === 'down') add('checkin', c.id, 'critical', `${c.name}: missed its check-in`, `Last check-in ${osloText(st.last)}; expected every ${durationText(c.everyMin)}`, c.id, false, c.deviceId);
    if (st.state === 'failed') add('checkin', c.id, 'critical', `${c.name}: reported a failure`, `At ${osloText(st.lastFail)}`, c.id, false, c.deviceId);
  }
  const w = measuredWatts().total;
  if (over('power', 'total', w, rules.power.watts, rules.power.watts * 0.05)) add('power', 'total', 'warning', `Power draw ${Math.round(w)} W`, `Limit ${rules.power.watts} W`, null, false);
  // Climate sensors: their own limits, the battery, silence, and a source that doesn't answer
  const cl = rules.climate;
  for (const src of config.climate.sources) {
    const st = climateReadings.get(src.id);
    if (st?.ok === false && Date.now() - (st.failingSince ?? 0) >= offlineGraceMs()) add('climate', `${src.id}:source`, 'warning', `${src.name} is not answering`, st.error, null, false);
  }
  for (const x of climateSensors()) {
    const who = x.room && !x.name.toLowerCase().includes(x.room.toLowerCase()) ? `${x.room}: ${x.name}` : x.name;
    if (x.stale && Date.now() - x.at >= cl.silentH * 3600e3) add('climate', `${x.key}:silent`, 'warning', `${who} has stopped reporting`, `Last reading ${osloText(x.at)}`, null, false, x.deviceId);
    else if (!x.stale && x.temp !== null) {
      if (x.max !== null && over('climate', `${x.key}:hot`, x.temp, x.max, 0.5)) add('climate', `${x.key}:hot`, x.temp >= x.max + 5 ? 'critical' : 'warning', `${who} is ${climateTemp(x.temp)}`, `Above ${climateTemp(x.max)}`, null, true, x.deviceId);
      if (x.min !== null && over('climate', `${x.key}:cold`, -x.temp, -x.min, 0.5)) add('climate', `${x.key}:cold`, x.temp <= x.min - 5 ? 'critical' : 'warning', `${who} is ${climateTemp(x.temp)}`, `Below ${climateTemp(x.min)}`, null, true, x.deviceId);
    }
    if (x.battery !== null && x.battery <= cl.battery) add('climate', `${x.key}:battery`, 'warning', `${who}: battery ${x.battery} %`, 'Change or charge the battery', null, false, x.deviceId);
  }
  // Network security: one of your own machines that set off an IPS signature lately
  if (config.security.insideAlert && secDb) {
    const since = Date.now() - rules.security.minutes * 60e3;
    for (const r of secDb.prepare("SELECT client, src, mac, sig, risk, remote, cc, max(t) t, count(*) n FROM events WHERE kind = 'ips' AND dir = 'out' AND t >= ? GROUP BY coalesce(mac, src), sig LIMIT 20").all(since)) {
      const who = r.client || r.src || 'A machine';
      add('security', `${r.mac || r.src}:${crypto.createHash('sha1').update(String(r.sig)).digest('hex').slice(0, 10)}`, r.risk === 'high' ? 'critical' : 'warning', `${who}: ${r.sig || 'an IPS signature'}`, `${r.n > 1 ? `${r.n} times, last` : 'At'} ${osloText(r.t)}, to ${r.remote || 'an outside address'}${r.cc ? ` (${r.cc})` : ''}`, null, false);
    }
  }
  // Claude's status page: a major outage there (only while the page answers; Admin → Dashboard → Claude)
  const cs = claudeData.status;
  if (config.claude.status.enabled && config.claude.status.alert && !cs?.error && ['major', 'critical'].includes(cs?.indicator)) {
    add('claude', 'status', cs.indicator === 'critical' ? 'critical' : 'warning', `Claude: ${cs.text}`, cs.incidents.map((x) => x.name).join(' · ') || 'status.claude.com', null, false);
  }
  return out;
}

function evaluateAlerts(now = Date.now()) {
  return requestCtx.exit(() => evaluateAlertsNow(now));
}

async function evaluateAlertsNow(now) {
  if (alertsRunning) {
    alertsAgain = true; // run once more when this one is done
    return;
  }
  alertsRunning = true;
  try {
    logProblems();
    const cond = alertConditions();
    const { rules, settings } = config.alerts;
    // in a maintenance window: nothing is sent, and nothing starts counting towards its wait
    const wins = activeMaintenance(now);
    const quiet = new Set([...cond].filter(([, c]) => maintenanceFor(c, wins) || mutedFor(c)).map(([k]) => k));
    // behind a device that is down: no alert of their own; the device's alert names them
    const deps = dependencyCauses(cond);
    for (const k of deps.behind.keys()) quiet.add(k);
    for (const c of cond.values()) {
      const host = config.hosts.find((h) => h.id === c.owner);
      const devId = c.device || host?.deviceId;
      if (c.type === 'offline' && devId && deps.byRoot.has(devId)) c.detail = `${c.detail || ''}${alsoText(deps.byRoot.get(devId))}`.replace(/^; /, '').slice(0, 300);
    }
    const events = [];
    for (const [key, a] of Object.entries(alertState.active)) {
      if (cond.has(key)) continue;
      // deleted (or hidden) things go away quietly instead of "resolving"
      const exists = (!a.owner || config.hosts.some((h) => h.id === a.owner) || config.services.some((s) => s.id === a.owner) || config.checkins.some((x) => x.id === a.owner) || config.agents.some((x) => x.id === a.owner))
        && !(a.device && config.devices.find((d) => d.id === a.device)?.hidden);
      const agent = config.agents.find((x) => x.id === a.owner);
      const fresh = agent ? agentState(agent).ok : results.get(a.owner)?.ok;
      if (exists && rules[a.type]?.enabled && a.fromData && !fresh) continue; // no fresh data: unknown
      delete alertState.active[key];
      alertsDirty = true;
      if (exists && a.firedAt && rules[a.type]?.enabled && settings.resolved) events.push({ ...a, key, event: 'resolved' });
    }
    for (const [key, c] of cond) {
      if (quiet.has(key)) continue;
      let a = alertState.active[key];
      if (!a) {
        a = alertState.active[key] = { ...c, since: now, firedAt: null, notifiedAt: null };
        alertsDirty = true;
      }
      const escalated = a.firedAt && SEVERITY_RANK[c.severity] > SEVERITY_RANK[a.severity];
      Object.assign(a, { severity: c.severity, detail: c.detail, owner: c.owner, fromData: c.fromData, device: c.device }, a.firedAt && !escalated ? {} : { title: c.title });
      let event = null;
      if (!a.firedAt && now - a.since >= (rules[c.type].delay || 0) * 60e3) event = 'fired';
      else if (escalated) event = 'escalated';
      else if (a.firedAt && !a.ackAt && settings.repeatHours && now - a.notifiedAt >= settings.repeatHours * (Number(process.env.REMIND_HOUR_MS) || 3600e3)) event = 'reminder'; // acknowledged: no reminders
      if (!event) continue;
      if (event === 'fired') a.firedAt = now;
      a.notifiedAt = now;
      alertsDirty = true;
      events.push({ ...a, key, event });
    }
    if (events.length) await deliverAlerts(events, now);
  } finally {
    alertsRunning = false;
    saveAlertState();
    if (alertsAgain) {
      alertsAgain = false;
      setImmediate(() => evaluateAlerts().catch((e) => log('Alert check failed:', e.message)));
    }
  }
}

// Every problem the dashboard shows goes in the change log when it starts and when it clears,
// whether or not a notification is set up for it. Hosts without fresh data keep theirs.
function logProblems() {
  const seen = alertState.seen || (alertState.seen = {});
  const now = new Map(attentionList().map((a) => [a.key, a]));
  for (const [key, a] of now) {
    if (seen[key]) {
      updateIncident(key, a);
      continue;
    }
    seen[key] = { text: `${a.subject ? `${a.subject}: ` : ''}${a.text}`, severity: a.severity };
    event('alerts', `${a.severity === 'critical' ? 'Fault' : 'Warning'}: ${seen[key].text}`, a.detail || null);
    openIncident(key, a);
    alertsDirty = true;
  }
  for (const key of Object.keys(seen)) {
    if (now.has(key)) continue;
    const owner = key.split(':')[1];
    if (results.get(owner) && results.get(owner).ok === false && !key.startsWith('offline:')) continue; // no fresh data: unknown
    event('alerts', `Cleared: ${seen[key].text}`);
    closeIncident(key);
    delete seen[key];
    alertsDirty = true;
  }
}

// ---------------------------------------------------------------------------
// Incidents: every problem from when it appeared to when it cleared, kept a year (at most 5,000),
// with who acknowledged it. Acknowledging stops the reminders; it can be done on Home or from the
// link in an alert message (a per-incident token, so the link alone can only acknowledge that one).

const INCIDENTS_FILE = path.join(DATA_DIR, 'incidents.json');
const INCIDENT_DAYS = 365;
const INCIDENT_MAX = 5000;
let incidents = []; // oldest first: { id, key, type, severity, title, subject, deviceId, serviceId, start, end, ack, behind, maintenance }
let incidentsDirty = false;

function loadIncidents() {
  const cutoff = Date.now() - INCIDENT_DAYS * 86400e3;
  incidents = cleanIncidents(readJson(INCIDENTS_FILE, null)?.incidents).filter((x) => (x.end || Date.now()) >= cutoff);
}

function cleanIncidents(list) {
  const str2 = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, n) : null);
  return (Array.isArray(list) ? list : []).filter((x) => x && /^[0-9a-f]{16}$/.test(x.id) && typeof x.key === 'string' && Number.isFinite(x.start)).map((x) => ({
    id: x.id, key: str2(x.key, 200), type: str2(x.type, 20), severity: x.severity === 'critical' ? 'critical' : 'warning', title: str2(x.title, 200) || '', subject: str2(x.subject, 80),
    deviceId: UUID.test(x.deviceId || '') ? x.deviceId : null, serviceId: UUID.test(x.serviceId || '') ? x.serviceId : null,
    start: x.start, end: Number.isFinite(x.end) ? x.end : null,
    ack: x.ack && Number.isFinite(x.ack.at) ? { at: x.ack.at, by: str2(x.ack.by, 64) || 'admin', via: x.ack.via === 'link' ? 'link' : 'dashboard' } : null,
    behind: str2(x.behind, 80), maintenance: x.maintenance === true,
  })).slice(-INCIDENT_MAX);
}

function saveIncidents() {
  incidentsDirty = false;
  writeJsonAtomic(INCIDENTS_FILE, { incidents });
}

const openIncidentFor = (key) => incidents.findLast((x) => x.key === key && !x.end) || null;

function openIncident(key, a) {
  if (openIncidentFor(key)) return;
  incidents.push({
    id: crypto.randomBytes(8).toString('hex'), key, type: a.type, severity: a.severity, title: a.text, subject: a.subject || null,
    deviceId: a.deviceId || null, serviceId: a.serviceId || null, start: a.since || Date.now(), end: null, ack: null,
    behind: a.behind?.name || null, maintenance: Boolean(a.maintenance),
  });
  if (incidents.length > INCIDENT_MAX) incidents = incidents.slice(-INCIDENT_MAX);
  saveIncidents();
}

// while open: it can get worse, turn out to be behind another outage, or fall in a maintenance window
function updateIncident(key, a) {
  const x = openIncidentFor(key);
  if (!x) return openIncident(key, a);
  let changed = false;
  if (a.severity === 'critical' && x.severity !== 'critical') [x.severity, changed] = ['critical', true];
  if (a.behind && !x.behind) [x.behind, changed] = [a.behind.name, true];
  if (a.maintenance && !x.maintenance) [x.maintenance, changed] = [true, true];
  if (changed) incidentsDirty = true;
}

function closeIncident(key) {
  const x = openIncidentFor(key);
  if (!x) return;
  x.end = Date.now();
  saveIncidents();
}

function pruneIncidents() {
  const cutoff = Date.now() - INCIDENT_DAYS * 86400e3;
  const before = incidents.length;
  incidents = incidents.filter((x) => !x.end || x.end >= cutoff);
  if (incidents.length !== before) saveIncidents();
}

// Acknowledge: "someone is on it". The open alert stops reminding.
function ackIncident(x, by, via) {
  if (x.end || x.ack) return false;
  x.ack = { at: Date.now(), by, via };
  const a = alertState.active[x.key];
  if (a) {
    a.ackAt = x.ack.at;
    alertsDirty = true;
  }
  saveIncidents();
  event('alerts', `Acknowledged${via === 'link' ? ' from the alert message' : ''}: ${x.subject ? `${x.subject}: ` : ''}${x.title}`);
  return true;
}

// The link in an alert message: /ack/<id>?t=<token>, the token an HMAC of the id with a key derived
// from the server key (its own key, not the one that encrypts secrets)
let ackKey = null;
const ackToken = (id) => crypto.createHmac('sha256', (ackKey ||= Buffer.from(crypto.hkdfSync('sha256', KEY, '', 'homelab-lookout ack links', 32)))).update(`ack:${id}`).digest('base64url').slice(0, 32);
function ackTokenOk(id, t) {
  const want = Buffer.from(ackToken(id));
  const got = Buffer.from(String(t || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// A dashboard address the certificate doesn't cover: browsers would refuse it. Not when a reverse
// proxy is set up: then the proxy shows its own certificate for the name.
function addressWarning(link) {
  if (!link || !link.startsWith('https:') || !tlsInfo || (config.settings.dashboard.trustedProxies || []).length) return null;
  const u = new URL(link);
  const name = u.hostname.replace(/^\[|\]$/g, '');
  const x = new crypto.X509Certificate(tlsInfo.cert);
  const covered = net.isIP(name) ? x.checkIP(name) : x.checkHost(name);
  return covered ? null : `The dashboard's own certificate doesn't cover ${name}, so browsers will warn on that address. Put a reverse proxy with its own certificate in front and add it under Reverse proxies (Admin → Server → Address & reverse proxy shows how)${CONTAINER ? ', or add the name to LOOKOUT_NAMES in the compose file and make a new CA' : ''}.`;
}

// Where links in messages point: the address set in Admin, or this server's own
function linkBase() {
  const set = config.settings.dashboard.linkUrl;
  if (set) return set.replace(/\/$/, '');
  const srv = effectiveServer(config.settings.server);
  const host = HOST.includes(':') ? `[${HOST}]` : HOST;
  return srv.https ? `https://${host}${srv.https.port === 443 ? '' : `:${srv.https.port}`}` : `http://${host}${srv.http.port === 80 ? '' : `:${srv.http.port}`}`;
}
const ackUrl = (x) => `${linkBase()}/ack/${x.id}?t=${ackToken(x.id)}`;

const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

// GET shows the problem and a button (so a link preview or scanner acknowledges nothing); POST acknowledges
async function handleAck(req, res, id, url) {
  const x = incidents.find((y) => y.id === id);
  let token = url.searchParams.get('t');
  let done = false;
  if (req.method === 'POST') {
    const raw = await new Promise((resolve, reject) => {
      let b = '';
      req.on('data', (c) => ((b += c), b.length > 2048 && req.destroy()));
      req.on('end', () => resolve(b));
      req.on('error', reject);
    });
    token = new URLSearchParams(raw).get('t');
  } else if (req.method !== 'GET') return sendError(res, 405, 'Method not allowed');
  const valid = x && ackTokenOk(id, token);
  if (valid && req.method === 'POST') done = ackIncident(x, 'link', 'link') || Boolean(x.ack);
  const what = x ? `${x.subject ? `${x.subject}: ` : ''}${x.title}` : '';
  const body = !valid ? '<h2>This link is not valid</h2><p class="muted">It may be mistyped, or the problem was deleted.</p>'
    : x.end ? `<h2>Already cleared</h2><p>${escHtml(what)}</p><p class="muted">It cleared ${escHtml(osloText(x.end))}. Nothing to do.</p>`
      : done || x.ack ? `<h2>Acknowledged</h2><p>${escHtml(what)}</p><p class="muted">No more reminders for it. It still shows on Home until it clears.</p>`
        : `<h2>Acknowledge this problem?</h2><p><strong>${escHtml(what)}</strong></p><p class="muted">Since ${escHtml(osloText(x.start))}. Acknowledging means someone is on it: the reminders stop.</p>
<form method="post" action="/ack/${id}"><input type="hidden" name="t" value="${escHtml(token)}"><button class="primary" type="submit">Acknowledge</button></form>`;
  const html = Buffer.from(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Acknowledge · ${escHtml(config.settings.dashboard.title)}</title><link rel="stylesheet" href="/static/css/style.css"></head><body><div class="login-wrap"><section class="card login ack-page"><h1>${escHtml(config.settings.dashboard.title)}</h1>${body}<p class="small"><a href="/">Open the dashboard</a></p></section></div></body></html>`);
  // same-origin, not no-referrer: with no-referrer the form's POST says "Origin: null" and is refused
  res.writeHead(valid ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, 'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin' });
  res.end(html);
}

function publicIncident(x) {
  return { ...x, key: undefined, duration: (x.end || Date.now()) - x.start, open: !x.end };
}

// How long a connection must keep failing before it counts as not answering (OFFLINE_GRACE_S for the tests)
// Failing, but not for long enough to count as down: its last data is still used
const inGrace = (r) => Boolean(r && r.ok === false && r.data && Date.now() - (r.failingSince ?? 0) < offlineGraceMs());
const offlineGraceMs = () => (process.env.OFFLINE_GRACE_S !== undefined ? Number(process.env.OFFLINE_GRACE_S) * 1000 : Math.max(120000, 3 * config.settings.dashboard.refreshSeconds * 1000));

const recheckAlerts = () => setImmediate(() => evaluateAlerts().catch((e) => log('Alert check failed:', e.message)));

// One-off events (a failed backup): sent right away, nothing to resolve
async function alertEvent(type, severity, title, detail) {
  if (!config.alerts.rules[type]?.enabled) return;
  const now = Date.now();
  await deliverAlerts([{ type, key: `${type}:${now}`, severity, title, detail, since: now, event: 'fired' }], now);
  saveAlertState();
}

// Several alerts for the same channel in one round go out as one message
async function deliverAlerts(events, now) {
  const entries = events.map((e) => ({ at: now, type: e.type, event: e.event, severity: e.severity, title: e.title, detail: e.detail || '', sent: [] }));
  const groups = new Map();
  events.forEach((e, i) => {
    for (const id of config.alerts.rules[e.type]?.channels || []) {
      const ch = config.alerts.channels.find((c) => c.id === id && c.enabled);
      if (ch) groups.set(ch, [...(groups.get(ch) || []), i]);
    }
  });
  await Promise.all([...groups].map(async ([ch, idx]) => {
    const r = await sendToChannel(ch, alertMessage(idx.map((i) => events[i])));
    for (const i of idx) entries[i].sent.push({ id: ch.id, name: ch.name, ok: r.ok, ...(r.ok ? {} : { error: r.error }) });
  }));
  for (const e of entries) {
    const line = `Alert ${e.event}: ${e.title}`;
    if (e.sent.length) event('alerts', `Notification sent (${e.event}): ${e.title}`, e.sent.map((s) => `${s.name} ${s.ok ? 'ok' : `FAILED: ${s.error || ''}`}`).join(', '));
    else log(`${line} (no channel)`);
  }
  alertState.log = [...entries.reverse(), ...alertState.log].slice(0, 200);
  alertsDirty = true;
}

const publicChannel = (c) => ({ ...c, secret: undefined, hasSecret: Boolean(c.secret), last: alertState.channels[c.id] || null, ...(c.type === 'push' ? { subs: (c.subs || []).map(publicSub) } : {}) });

function alertsStatus() {
  return {
    types: Object.fromEntries(Object.entries(ALERT_TYPES).map(([k, t]) => [k, { label: t.label, hint: t.hint, event: t.delay === null, params: t.params || {} }])),
    channelTypes: CHANNEL_TYPES,
    channels: config.alerts.channels.map(publicChannel),
    rules: config.alerts.rules,
    settings: config.alerts.settings,
    repeatOptions: REPEAT_HOURS,
    active: Object.entries(alertState.active)
      .map(([key, a]) => ({ key, type: a.type, severity: a.severity, title: a.title, detail: a.detail, since: a.since, firedAt: a.firedAt }))
      .sort((a, b) => b.since - a.since),
    log: alertState.log.slice(0, 100),
  };
}

// ---------------------------------------------------------------------------
// Updates
//
// What can be updated, and to which version. UniFi firmware and Synology DSM come with every poll;
// Proxmox packages, TrueNAS (and its apps) and the apps' own update APIs are checked once a day at
// night, or with "Check now". Read-only: nothing is ever installed from here. Software versions
// help an attacker, so this is shown to the logged-in admin only, even on a public dashboard.

const UPDATES_FILE = path.join(DATA_DIR, 'updates.json');
const UPDATE_HOUR = 4; // 04:00–04:59 Europe/Oslo, after the nightly backup
let updates = { checkedAt: null, lastAutoDate: null, items: [] };
let updatesRunning = null; // promise while a check runs
let updatesManualAt = 0;
const UPDATE_CHECK_GAP_MS = (Number(process.env.UPDATE_CHECK_GAP_S) || 60) * 1000; // Check now, at most this often

const RELEASE_NOTES = {
  sonarr: 'https://github.com/Sonarr/Sonarr/releases', radarr: 'https://github.com/Radarr/Radarr/releases', lidarr: 'https://github.com/Lidarr/Lidarr/releases',
  prowlarr: 'https://github.com/Prowlarr/Prowlarr/releases', overseerr: 'https://github.com/seerr-team/seerr/releases', pihole: 'https://github.com/pi-hole/pi-hole/releases',
  paperless: 'https://github.com/paperless-ngx/paperless-ngx/releases', authentik: 'https://goauthentik.io/docs/releases', portainer: 'https://github.com/portainer/portainer/releases',
  homeassistant: 'https://www.home-assistant.io/blog/', tautulli: 'https://github.com/Tautulli/Tautulli/releases', plex: 'https://forums.plex.tv/t/plex-media-server/30447',
  adguard: 'https://github.com/AdguardTeam/AdGuardHome/releases',
  proxmox: 'https://pve.proxmox.com/wiki/Roadmap', truenas: 'https://www.truenas.com/docs/softwarereleases/', unifi: 'https://community.ui.com/releases', synology: 'https://www.synology.com/releaseNote/DSM',
};

const cleanVersion = (v) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, 60));

// Sonarr, Radarr, Lidarr, Prowlarr: the newest release first, the installed one marked
const servarrUpdate = (api) => async (x) => {
  const list = await x.get(`${api}/update`, { headers: { 'X-Api-Key': x.secret } });
  if (!Array.isArray(list) || !list.length) return { current: null, latest: null, available: false };
  const installed = list.find((u) => u.installed);
  return { current: installed?.version, latest: list[0].version, available: !list[0].installed };
};

// Per integration: { current, latest, available, detail?, list?, url? }
const UPDATE_CHECKS = {
  sonarr: servarrUpdate('/api/v3'),
  radarr: servarrUpdate('/api/v3'),
  lidarr: servarrUpdate('/api/v1'),
  prowlarr: servarrUpdate('/api/v1'),
  async overseerr(x) {
    const s = await x.get('/api/v1/status', { headers: { 'X-Api-Key': x.secret } });
    return { current: s.version, latest: null, available: Boolean(s.updateAvailable), detail: s.commitsBehind ? `${s.commitsBehind} commits behind` : '' };
  },
  async pihole(x) {
    try {
      return await withSession(x, piholeLogin(x), async (sid) => {
        const v = (await x.get('/api/info/version', { headers: { 'X-FTL-SID': sid } })).version || {};
        const parts = [['Core', v.core], ['Web', v.web], ['FTL', v.ftl]].filter(([, p]) => p?.local?.version);
        const behind = parts.filter(([, p]) => p.remote?.version && p.remote.version !== p.local.version);
        return { current: parts.map(([n, p]) => `${n} ${p.local.version}`).join(', '), latest: behind.map(([n, p]) => `${n} ${p.remote.version}`).join(', '), available: behind.length > 0 };
      });
    } catch (e) {
      if (e.status !== 404) throw e;
    }
    const v = await x.get(`/admin/api.php?versions&auth=${encodeURIComponent(x.secret)}`); // v5
    const parts = [['Core', v.core_current, v.core_latest, v.core_update], ['Web', v.web_current, v.web_latest, v.web_update], ['FTL', v.FTL_current, v.FTL_latest, v.FTL_update]];
    return { current: parts.map(([n, c]) => `${n} ${c}`).join(', '), latest: parts.filter((p) => p[3]).map(([n, , l]) => `${n} ${l}`).join(', '), available: parts.some((p) => p[3]) };
  },
  async paperless(x) {
    const r = await x.get('/api/remote_version/', { headers: { Authorization: `Token ${x.secret}` } });
    return { current: null, latest: r.version, available: Boolean(r.update_available) };
  },
  async authentik(x) {
    const r = await x.get('/api/v3/admin/version/', { headers: { Authorization: `Bearer ${x.secret}` } });
    return { current: r.version_current, latest: r.version_latest, available: Boolean(r.outdated) };
  },
  async portainer(x) {
    const r = await x.get('/api/system/version', { headers: { 'X-API-Key': x.secret } });
    return { current: r.ServerVersion, latest: r.LatestVersion, available: Boolean(r.UpdateAvailable) };
  },
  async homeassistant(x) {
    const states = await x.get('/api/states', { headers: { Authorization: `Bearer ${x.secret}` } });
    const list = (Array.isArray(states) ? states : []).filter((e) => e.entity_id?.startsWith('update.'));
    const pending = list.filter((e) => e.state === 'on');
    const core = list.find((e) => e.entity_id === 'update.home_assistant_core_update');
    return {
      current: core?.attributes?.installed_version, latest: pending.length === 1 ? pending[0].attributes?.latest_version : null, available: pending.length > 0,
      detail: list.length ? `${pending.length} of ${list.length} update entities` : 'No update entities',
      list: pending.map((e) => ({ name: String(e.attributes?.title || e.attributes?.friendly_name || e.entity_id).slice(0, 80), current: cleanVersion(e.attributes?.installed_version), latest: cleanVersion(e.attributes?.latest_version) })),
    };
  },
  async tautulli(x) {
    const r = await x.get(`/api/v2?apikey=${encodeURIComponent(x.secret)}&cmd=update_check`);
    const d = r.response?.data || {};
    return { current: null, latest: d.latest_release || null, available: Boolean(d.update) };
  },
  async plex(x) {
    const r = await x.get('/updater/status', { headers: { 'X-Plex-Token': x.secret, Accept: 'application/json' } });
    const rel = r.MediaContainer?.Release?.[0];
    return { current: null, latest: rel?.version || null, available: Boolean(rel) };
  },
  async adguard(x) {
    const [st, v] = await Promise.all([x.get('/control/status', { headers: x.basic() }), x.post('/control/version.json', { recheck_now: false }, { headers: x.basic() })]);
    return { current: st.version, latest: v.new_version || null, available: Boolean(v.new_version) && v.new_version !== st.version, url: /^https:\/\//.test(v.announcement_url || '') ? v.announcement_url : null };
  },
};

// Which device a Proxmox node is: the one whose connection represents that node, else the connection's device
function nodeDevice(h, node) {
  for (const d of config.devices) {
    if (deviceHosts(d).some((x) => x.type === 'proxmox' && effectiveNode(x, d) === node)) return d.id;
  }
  return h.deviceId;
}

// Read-only: apt/versions (Sys.Audit) lists the Proxmox packages with the installed version and the
// newest one the node's own package lists know (Proxmox refreshes them daily). apt/update would list
// Debian's packages too, but it needs Sys.Modify, which can change the node, so it is never used.
async function proxmoxUpdates(h, node) {
  const headers = { Authorization: `PVEAPIToken=${h.username}=${decryptSecret(h)}` };
  const get = (p) => httpsRequest(connectHost(h), h.address, { path: p, headers }).then((r) => r.data);
  const n = encodeURIComponent(node);
  let list;
  try {
    list = await get(`/api2/json/nodes/${n}/apt/versions`);
  } catch (e) {
    if (/403/.test(e.message)) throw new UserError(`The token can't read package versions: give it Sys.Audit on /nodes/${node} (with privilege separation, the token itself needs it too, not only its user)`);
    throw e;
  }
  const all = (Array.isArray(list) ? list : []).filter((p) => p.CurrentState === 'Installed' && p.OldVersion);
  const pkgs = all.filter((p) => p.Version && p.Version !== p.OldVersion)
    .map((p) => ({ name: String(p.Package || '').slice(0, 80), current: cleanVersion(p.OldVersion), latest: cleanVersion(p.Version) }));
  const mgr = all.find((p) => p.Package === 'pve-manager');
  const ver = mgr ? null : await get(`/api2/json/nodes/${n}/version`).catch(() => null);
  const current = mgr ? cleanVersion(mgr.OldVersion) : ver?.version || null;
  const latest = mgr ? cleanVersion(mgr.Version) : null;
  return {
    current: current ? `Proxmox VE ${current}` : null,
    latest: latest ? `Proxmox VE ${latest}` : null,
    available: pkgs.length > 0,
    count: pkgs.length,
    detail: pkgs.length ? `${pkgs.length} Proxmox package${pkgs.length === 1 ? '' : 's'}` : '',
    list: pkgs.slice(0, 300),
  };
}

function truenasUpdates(h) {
  return truenasSession(h, decryptSecret(h), async (rpc) => {
    let os;
    try {
      const r = await rpc.call('update.check_available');
      os = { latest: r?.version || null, available: r?.status === 'AVAILABLE', detail: r?.status === 'REBOOT_REQUIRED' ? 'Installed; restart to finish' : '' };
    } catch (e) {
      if (e.rpcCode !== -32601) throw e;
      const st = await rpc.call('update.status'); // newer releases
      const nv = st?.status?.new_version ?? st?.new_version ?? null;
      os = { latest: typeof nv === 'string' ? nv : nv?.version || null, available: Boolean(nv) };
    }
    const out = [{ part: 'TrueNAS', current: results.get(h.id)?.data?.system?.version || null, ...os, url: RELEASE_NOTES.truenas }];
    const apps = await rpc.call('app.query').catch(() => null);
    if (Array.isArray(apps) && apps.length) {
      const up = apps.filter((a) => a.upgrade_available);
      out.push({
        part: 'TrueNAS apps', sub: 'apps', current: `${apps.length} app${apps.length === 1 ? '' : 's'}`, latest: null, available: up.length > 0, count: up.length,
        detail: up.length ? `${up.length} can be updated` : '',
        list: up.slice(0, 100).map((a) => ({ name: String(a.name).slice(0, 80), current: cleanVersion(a.human_version || a.version), latest: cleanVersion(a.latest_app_version || a.latest_version) })),
      });
    }
    return out;
  });
}

async function serviceUpdate(svc) {
  const secret = svc.secret ? decryptSecret(serviceSecretHost(svc)) : null;
  return UPDATE_CHECKS[svc.integration.type](integrationCtx(svc, secret));
}

const updateError = (e) => (e instanceof UserError ? e.message : 'Check failed').slice(0, 300);

// --- Homelab Lookout's own updates ---
// The running version is the commit it was built from (VERSION: commit, build time and, for a
// release image, its version). Once a day GitHub is asked for the latest release and compares it
// with that commit: a release with changes this one lacks is an update. It never updates itself.
const LOOKOUT_REPO = /^[\w.-]+\/[\w.-]+$/.test(process.env.LOOKOUT_REPO || '') ? process.env.LOOKOUT_REPO : 'Quant-0/homelab-lookout';
const GITHUB_API = process.env.LOOKOUT_GITHUB_API || 'https://api.github.com';
const VERSION_FILE = process.env.LOOKOUT_VERSION_FILE || path.join(__dirname, 'VERSION');
function runningVersion() {
  const [commit, built, version] = String(readText(VERSION_FILE) || '').split('\n').map((x) => x.trim());
  return {
    commit: /^[0-9a-f]{40}$/.test(commit || '') && !/^0+$/.test(commit) ? commit : null,
    deployedAt: Date.parse(built) || null,
    version: /^\d{1,4}\.\d{1,4}\.\d{1,4}([-+][\w.]{1,40})?$/.test(version || '') ? version : null,
  };
}

const lookoutHowTo = () => (CONTAINER
  ? 'Portainer: Stacks → lookout → Editor → Update the stack, with Re-pull image and redeploy. Or: docker compose pull && docker compose up -d'
  : 'On the server: cd homelab-lookout && git pull && sudo sh deploy/install.sh (it keeps your settings)');

async function lookoutUpdate() {
  const run = runningVersion();
  const base = { key: 'lookout', source: 'lookout', ownerType: 'lookout', owner: null, part: 'This dashboard', url: `https://github.com/${LOOKOUT_REPO}/releases` };
  if (!run.commit) return { ...base, current: 'development copy', available: false, detail: 'Not built or deployed from a commit, so it is not compared with releases' };
  const short = run.commit.slice(0, 7);
  const gh = async (p) => JSON.parse((await fetchPublic(`${GITHUB_API}/repos/${LOOKOUT_REPO}${p}`, { accept: 'application/vnd.github+json', maxBytes: 4 << 20, agent: 'homelab-lookout (update check)' })).body.toString('utf8'));
  let rel;
  try {
    rel = await gh('/releases/latest');
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return { ...base, current: run.version || short, available: false, detail: 'No release has been published yet' };
    throw e;
  }
  const tag = String(rel?.tag_name || '');
  if (!/^[\w.+-]{1,40}$/.test(tag)) throw new UserError('Unexpected answer from GitHub');
  let cmp;
  try {
    cmp = await gh(`/compare/${run.commit}...${encodeURIComponent(tag)}`);
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return { ...base, current: short, latest: tag, available: false, detail: `This version (${short}) is not on GitHub, so it can't be compared with ${tag}` };
    throw e;
  }
  const ahead = Number(cmp?.ahead_by) || 0; // changes in the release that this one lacks
  const behind = Number(cmp?.behind_by) || 0; // changes here that the release doesn't have
  const available = ahead > 0;
  const current = cmp?.status === 'identical' ? tag : run.version ? `${run.version} (${short})` : behind && !ahead ? `${short}, ${behind} change${behind === 1 ? '' : 's'} newer than ${tag}` : short;
  const notes = String(rel.body || '').replace(/\r/g, '').trim();
  return {
    ...base, current, latest: tag, available,
    url: /^https:\/\/github\.com\//.test(rel.html_url || '') ? rel.html_url : base.url,
    detail: available ? `${ahead} change${ahead === 1 ? '' : 's'} since this version` : null,
    howTo: available ? lookoutHowTo() : null,
    notes: available ? (notes.length > 4000 ? `${notes.slice(0, 3997)}…` : notes) || null : null,
    released: Date.parse(rel.published_at) || null,
  };
}

async function runUpdateChecks() {
  const jobs = [];
  const now = Date.now();
  const seenNodes = new Set();
  for (const h of config.hosts.filter((x) => x.type === 'proxmox' && x.secret)) {
    const dev = config.devices.find((d) => d.id === h.deviceId);
    const mine = dev ? effectiveNode(h, dev) : null;
    const nodes = mine ? [mine] : (results.get(h.id)?.data?.nodes || []).filter((n) => n.status === 'online').map((n) => n.name);
    for (const node of nodes) {
      if (seenNodes.has(node)) continue; // two connections to one cluster
      seenNodes.add(node);
      const base = { key: `pve:${h.id}:${node}`, source: 'proxmox', ownerType: 'device', owner: nodeDevice(h, node), part: `Proxmox node ${node}`, url: RELEASE_NOTES.proxmox };
      jobs.push(withTimeout(proxmoxUpdates(h, node), 45000, 'Update check').then((r) => [{ ...base, ...r }], (e) => [{ ...base, error: updateError(e) }]));
    }
  }
  for (const h of config.hosts.filter((x) => x.type === 'truenas' && x.secret)) {
    const base = { source: 'truenas', ownerType: 'device', owner: h.deviceId };
    jobs.push(withTimeout(truenasUpdates(h), 60000, 'Update check').then(
      (list) => list.map((r) => ({ ...base, key: `truenas:${h.id}${r.sub ? `:${r.sub}` : ''}`, ...r })),
      (e) => [{ ...base, key: `truenas:${h.id}`, part: 'TrueNAS', url: RELEASE_NOTES.truenas, error: updateError(e) }]));
  }
  if (config.settings.dashboard.lookoutUpdates !== false) {
    jobs.push(withTimeout(lookoutUpdate(), 30000, 'Update check').then((r) => [r], (e) => [{ key: 'lookout', source: 'lookout', ownerType: 'lookout', owner: null, part: 'This dashboard', current: runningVersion().version || runningVersion().commit?.slice(0, 7) || null, error: updateError(e) }]));
  }
  for (const svc of config.services.filter((x) => x.connection && x.integration && UPDATE_CHECKS[x.integration.type])) {
    const base = { key: `svc:${svc.id}`, source: svc.integration.type, ownerType: 'service', owner: svc.id, part: INTEGRATIONS[svc.integration.type].label, url: RELEASE_NOTES[svc.integration.type] || null };
    jobs.push(withTimeout(serviceUpdate(svc), 30000, 'Update check').then((r) => [{ ...base, ...r }], (e) => [{ ...base, error: updateError(e) }]));
  }
  const items = (await Promise.all(jobs)).flat().map((it) => ({
    ...it,
    current: cleanVersion(it.current), latest: cleanVersion(it.latest), available: Boolean(it.available), checkedAt: now,
    url: it.url && /^https:\/\//.test(it.url) ? it.url : null,
  }));
  const was = updates.items.find((x) => x.key === 'lookout');
  const own = items.find((x) => x.key === 'lookout');
  if (own?.available && own.latest !== (was?.available ? was.latest : null)) event('system', `Homelab Lookout ${own.latest} is available (running ${own.current})`);
  updates = { ...updates, checkedAt: now, items };
  writeJsonAtomic(UPDATES_FILE, updates);
  const n = items.filter((x) => x.available).length;
  event('system', `Update check: ${n} can be updated, ${items.filter((x) => x.error).length} could not be checked`);
}

function checkUpdates() {
  if (!updatesRunning) updatesRunning = runUpdateChecks().catch((e) => log('Update check failed:', e.message)).finally(() => (updatesRunning = null));
  return updatesRunning;
}

function loadUpdates() {
  const u = readJson(UPDATES_FILE, null);
  if (u && Array.isArray(u.items)) updates = { checkedAt: u.checkedAt || null, lastAutoDate: u.lastAutoDate || null, items: u.items };
}

// Every few minutes: once a night, and soon after start if the last check is more than a day old
function updatesTick() {
  const now = Date.now();
  const z = zoned(now);
  const stale = !updates.checkedAt || now - updates.checkedAt > 26 * 3600e3;
  if ((z.hour === UPDATE_HOUR && updates.lastAutoDate !== z.date) || stale) {
    updates.lastAutoDate = z.date;
    checkUpdates();
  }
}

// Everything that can be checked, live and daily, named after its device or service as it is now
function updatesPayload() {
  const rows = [];
  const devName = (id) => config.devices.find((d) => d.id === id)?.name || null;
  for (const h of config.hosts.filter((x) => x.type === 'unifi')) {
    const r = results.get(h.id);
    for (const d of r?.data?.devices || []) {
      const dev = config.devices.find((v) => v.unifi?.hostId === h.id && v.unifi.mac === d.mac);
      if (dev?.hidden) continue;
      rows.push({ key: `unifi:${h.id}:${d.mac}`, source: 'unifi', ownerType: 'device', owner: dev?.id || null, name: dev?.name || d.name, part: 'UniFi firmware', current: d.version || null, latest: d.upgradeTo || null, available: d.upgradable, url: RELEASE_NOTES.unifi, checkedAt: r.updatedAt });
    }
  }
  for (const h of config.hosts.filter((x) => x.type === 'synology')) {
    const r = results.get(h.id);
    const s = r?.data?.system;
    if (s) rows.push({ key: `dsm:${h.id}`, source: 'synology', ownerType: 'device', owner: h.deviceId, name: devName(h.deviceId) || h.name, part: 'DSM', current: s.version || null, latest: null, available: Boolean(s.upgradeAvailable), url: RELEASE_NOTES.synology, checkedAt: r.updatedAt });
  }
  // what the Linux agents found: package updates, security fixes, a reboot
  for (const a of config.agents) {
    const st = agentState(a);
    const u = st.data?.updates;
    if (!u) continue;
    rows.push({ key: `agent:${a.id}`, source: 'agent', ownerType: 'device', owner: a.deviceId, name: a.name, part: st.data.os || 'Linux', current: st.data.kernel ? `kernel ${st.data.kernel}` : null, latest: null, available: u.count > 0 || u.reboot,
      detail: [u.count ? `${u.count} package${u.count === 1 ? '' : 's'}` : null, u.security ? `${u.security} security` : null, u.reboot ? 'reboot needed' : null].filter(Boolean).join(' · '),
      list: (st.data.updates.packages || []).map((x) => ({ name: `${x.name}${x.security ? ' (security)' : ''}`, current: null, latest: x.version })), checkedAt: st.at });
  }
  for (const it of updates.items) {
    if (it.ownerType === 'lookout') {
      if (config.settings.dashboard.lookoutUpdates !== false) rows.push({ ...it, name: 'Homelab Lookout' });
      continue;
    }
    const svc = it.ownerType === 'service' ? config.services.find((x) => x.id === it.owner) : null;
    if (it.ownerType === 'service' && !svc) continue; // removed since the check
    if (it.ownerType === 'device' && !config.devices.some((d) => d.id === it.owner)) continue;
    rows.push({ ...it, name: svc ? svc.name : devName(it.owner) });
  }
  rows.sort((a, b) => Number(b.available) - Number(a.available) || Number(Boolean(b.error)) - Number(Boolean(a.error)) || String(a.name).localeCompare(String(b.name)));
  const z = zoned(Date.now());
  return {
    checkedAt: updates.checkedAt,
    running: Boolean(updatesRunning),
    nextCheck: `${z.hour >= UPDATE_HOUR + 1 || updates.lastAutoDate === z.date ? 'tomorrow' : 'tonight'} at 0${UPDATE_HOUR}:00`,
    available: rows.filter((r) => r.available).length,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Backup and restore
//
// A backup is one file: settings, devices, connections, services, docs, energy history and
// uploaded images, gzip-compressed and encrypted with a passphrase (scrypt + AES-256-GCM).
// Secrets are decrypted with the server key and travel inside the passphrase-encrypted file,
// so a backup restores on a fresh install (new server key); the server key itself never leaves.
// Automatic backups keep the last N copies locally and send them to the chosen destinations:
// a mounted folder, S3-compatible storage, or rsync over SSH (pinned host key, encrypted SSH key).

const os = require('node:os');
const { execFile } = require('node:child_process');

const BACKUP_MAGIC = Buffer.from('HLDBAK1\n');
const BACKUP_SCRYPT = { N: 32768, r: 8, p: 1 };
const LOCAL_BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_BASE = path.resolve(process.env.BACKUP_DIR || '/var/backups/homelab-dashboard'); // mount NAS shares here
const BACKUP_NAME = /^homelab-dashboard-\d{4}-\d{2}-\d{2}-\d{6}(-[a-z-]+)?\.hldb$/;
const DEFAULT_BACKUP = { schedule: { enabled: false, every: 'day', time: '03:30', hours: 6, weekday: 0, day: 1, keep: 14 }, passphrase: null, destinations: [], history: [], lastAutoDate: null, lastAutoSlot: null };
// How often automatic backups run: every few hours (counted from the time), every day, a day of the
// week or a day of the month (1–28, so every month has it), each at the time set
const BACKUP_EVERY = ['hours', 'day', 'week', 'month'];
const BACKUP_HOURS = [1, 2, 3, 4, 6, 8, 12];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function validateBackupSchedule(b) {
  const time = String(b?.time || '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new UserError('Time must be HH:MM');
  const every = BACKUP_EVERY.includes(b.every) ? b.every : 'day';
  const hours = Number(b.hours ?? DEFAULT_BACKUP.schedule.hours);
  if (!BACKUP_HOURS.includes(hours)) throw new UserError(`Every … hours: ${BACKUP_HOURS.join(', ')}`);
  return {
    enabled: b.enabled === true, every, time, hours,
    weekday: num(b.weekday ?? 0, 0, 6, 'Day of the week', { int: true }),
    day: num(b.day ?? 1, 1, 28, 'Day of the month', { int: true }),
    keep: num(b.keep, 1, 100, 'Copies to keep', { int: true }),
  };
}
// The minutes after midnight a backup is due on a day that has one
function backupMinutes(sch) {
  const [hh, mm] = sch.time.split(':').map(Number);
  if (sch.every !== 'hours') return [hh * 60 + mm];
  const step = sch.hours * 60;
  const out = [];
  for (let t = (hh * 60 + mm) % step; t < 1440; t += step) out.push(t);
  return out;
}
const backupDay = (sch, z) => (sch.every === 'week' ? z.weekday === sch.weekday : sch.every === 'month' ? Number(z.date.slice(8)) === sch.day : true);
// The next time an automatic backup runs, or null
function nextBackupAt(sch, now = Date.now()) {
  if (!sch.enabled) return null;
  const today = osloDayStart(now);
  for (let i = 0; i < 62; i++) {
    const start = osloDayStart(today + i * 864e5 + 12 * 3600e3);
    if (!backupDay(sch, zoned(start + 12 * 3600e3))) continue;
    for (const t of backupMinutes(sch)) if (start + t * 60e3 > now) return start + t * 60e3;
  }
  return null;
}
function scheduleText(sch) {
  const at = sch.every === 'hours' ? `every ${sch.hours === 1 ? 'hour' : `${sch.hours} hours`} from ${sch.time}` : `at ${sch.time}`;
  return sch.every === 'week' ? `every ${WEEKDAYS[sch.weekday]} ${at}` : sch.every === 'month' ? `on day ${sch.day} of every month ${at}` : sch.every === 'day' ? `every day ${at}` : at;
}

async function backupKey(passphrase, salt) {
  return scryptAsync(passphrase, salt, { ...BACKUP_SCRYPT, keylen: 32 });
}

function backupPassphraseProblem(p) {
  return typeof p !== 'string' || p.length < 12 ? 'The backup passphrase must be at least 12 characters' : p.length > 1024 ? 'Passphrase too long' : null;
}

const secretOrNull = (holder) => {
  if (!holder?.secret) return null;
  try {
    return decryptSecret(holder);
  } catch {
    return null;
  }
};
const destHost = (d) => ({ id: d.id, type: `backup:${d.type}`, address: d.endpoint || d.host || '', username: d.accessKey || d.user || '', tlsMode: d.tlsMode || '', fingerprint: d.fingerprint || '', secret: d.secret });
const passHost = () => ({ id: 'backup-passphrase', type: 'backup', address: '', username: '', tlsMode: '', fingerprint: '', secret: config.backup.passphrase });

// Everything worth keeping, with secrets in plain text (only ever written encrypted)
function backupBundle() {
  const files = (dir, list) => Object.fromEntries(list.map((x) => {
    try {
      return [x.id, fs.readFileSync(path.join(dir, x.id)).toString('base64')];
    } catch {
      return [x.id, null];
    }
  }).filter(([, v]) => v));
  return {
    format: 'homelab-dashboard-backup',
    version: 1,
    createdAt: Date.now(),
    host: os.hostname(),
    admin: readAdmin(),
    config: {
      ...config,
      hosts: config.hosts.map((h) => ({ ...h, secret: undefined, secretPlain: secretOrNull(h) })),
      services: config.services.map((x) => ({ ...x, secret: undefined, secretPlain: x.secret ? secretOrNull(serviceSecretHost(x)) : null })),
      backup: {
        ...config.backup,
        passphrase: undefined,
        passphrasePlain: config.backup.passphrase ? secretOrNull(passHost()) : null,
        destinations: config.backup.destinations.map((d) => ({ ...d, secret: undefined, secretPlain: d.secret ? secretOrNull(destHost(d)) : null })),
      },
      alerts: { ...config.alerts, channels: config.alerts.channels.map((c) => ({ ...c, secret: undefined, secretPlain: c.secret ? secretOrNull(channelHost(c)) : null })) },
      claude: { ...config.claude, adminKey: undefined, adminKeyPlain: config.claude.adminKey ? secretOrNull(claudeKeyHost()) : null },
      powerKeys: undefined,
      climate: { ...config.climate, sources: config.climate.sources.map((x) => ({ ...x, secret: undefined, secretPlain: x.secret ? secretOrNull(climateHostOf(x)) : null })) },
      powerKeysPlain: Object.fromEntries(POWER_KEYS.map((k) => [k, config.powerKeys[k] ? secretOrNull(powerKeyHost(k)) : null])),
    },
    docs,
    docsHistory,
    events,
    incidents,
    passkeys,
    energy,
    history: historySnapshot(),
    files: { backgrounds: files(BACKGROUND_DIR, config.backgrounds), icons: files(ICON_DIR, config.icons) },
  };
}

async function encryptBackup(bundle, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', await backupKey(passphrase, salt), iv);
  c.setAAD(BACKUP_MAGIC);
  const body = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(bundle)))), c.final()]);
  return Buffer.concat([BACKUP_MAGIC, salt, iv, c.getAuthTag(), body]);
}

async function decryptBackup(buf, passphrase) {
  if (buf.length < 52 || !buf.subarray(0, 8).equals(BACKUP_MAGIC)) throw new UserError('Not a homelab dashboard backup file');
  const d = crypto.createDecipheriv('aes-256-gcm', await backupKey(passphrase, buf.subarray(8, 24)), buf.subarray(24, 36));
  d.setAAD(BACKUP_MAGIC);
  d.setAuthTag(buf.subarray(36, 52));
  let plain;
  try {
    plain = Buffer.concat([d.update(buf.subarray(52)), d.final()]);
  } catch {
    throw new UserError('Wrong passphrase, or the file is damaged');
  }
  const bundle = JSON.parse(zlib.gunzipSync(plain, { maxOutputLength: 1024 * 1024 * 1024 }).toString('utf8'));
  if (bundle?.format !== 'homelab-dashboard-backup' || bundle.version !== 1 || !bundle.config) throw new UserError('Unsupported backup format');
  return bundle;
}

async function restoreBundle(bundle, { admin = false, server = false } = {}) {
  const c = bundle.config;
  const arr = (v) => (Array.isArray(v) ? v : []);
  // connections are checked like in Admin (a backup file is input too); one that doesn't pass is left out
  const hosts = arr(c.hosts).filter((h) => UUID.test(h?.id) && HOST_TYPES[h.type]).flatMap(({ secretPlain, ...h }) => {
    try {
      const fields = validateHostInput({ ...h, name: String(h.name || 'Connection').slice(0, 64) }, h.type);
      const options = { ...fields.options };
      if (h.type === 'proxmox' && PVE_NODE.test(String(h.options?.node || ''))) options.node = h.options.node;
      if (h.type === 'omada' && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/.test(String(h.options?.mac || ''))) options.mac = h.options.mac;
      const out = { id: h.id, type: h.type, deviceId: UUID.test(h.deviceId || '') ? h.deviceId : null, ...fields, options, secret: null };
      if (secretPlain && !NO_SECRET.has(h.type)) out.secret = encryptSecret(out, secretPlain);
      return [out];
    } catch {
      return [];
    }
  });
  const services = arr(c.services).filter((x) => UUID.test(x?.id)).map(({ secretPlain, ...x }) => {
    const out = { ...x, href: safeLink(x.href), monitor: safeMonitor(x.monitor), secret: null };
    if (secretPlain) out.secret = encryptSecret(serviceSecretHost(out), secretPlain);
    return out;
  });
  const b = c.backup || {};
  // backup destinations too: a folder, host, user or path from a file is checked before rsync or ssh sees it
  const destinations = arr(b.destinations).filter((d) => UUID.test(d?.id)).flatMap(({ secretPlain, ...d }) => {
    try {
      const out = { id: d.id, ...validateDestination(d), secret: null };
      if (secretPlain) out.secret = encryptSecret(destHost(out), secretPlain);
      return [out];
    } catch {
      return [];
    }
  });
  const channels = arr(c.alerts?.channels).filter((x) => UUID.test(x?.id)).flatMap(({ secretPlain, ...x }) => {
    try {
      const out = { id: x.id, ...validateChannel(x), secret: null };
      if (secretPlain && channelNeedsSecret(out)) out.secret = encryptSecret(channelHost(out), secretPlain);
      return [out];
    } catch {
      return []; // not valid in this version
    }
  });
  const keepServer = config.settings.server;
  // Uploaded images are checked like new uploads: the type comes from the content (JPEG, PNG or
  // WebP only), never from the file, and metadata is stripped. Anything else is left out.
  const images = (list, key, fields) => arr(list).filter((rec) => /^[0-9a-f]{32}$/.test(rec?.id) && typeof bundle.files?.[key]?.[rec.id] === 'string').flatMap((rec) => {
    try {
      const img = (key === 'icons' ? sanitizeLogo : sanitizeImage)(Buffer.from(bundle.files[key][rec.id], 'base64'));
      return [{ rec: { id: rec.id, mime: img.mime, bytes: img.data.length, ...fields(rec) }, data: img.data }];
    } catch {
      return [];
    }
  });
  const text = (v, max, fallback) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '') || fallback;
  const time = (v) => (Number.isFinite(v) ? v : Date.now());
  const restoredImages = {
    backgrounds: images(c.backgrounds, 'backgrounds', (r) => ({ name: text(r.name, 80, 'Image'), uploadedAt: time(r.uploadedAt) })).slice(0, MAX_BACKGROUNDS),
    icons: images(c.icons, 'icons', (r) => ({ source: text(r.source, 120, 'upload'), addedAt: time(r.addedAt) })),
  };
  config = {
    version: 2,
    settings: deepMerge(DEFAULT_SETTINGS, c.settings),
    hosts,
    backgrounds: restoredImages.backgrounds.map((x) => x.rec),
    layout: c.layout?.items ? c.layout : null,
    wall: c.wall && typeof c.wall === 'object' ? c.wall : null,
    cables: Array.isArray(c.cables) ? c.cables : [],
    rack: { ...DEFAULT_RACK, ...(c.rack || {}), passive: cleanPassive(c.rack?.passive) },
    devices: arr(c.devices).map((d) => {
      // brand/model and front are re-checked like in Admin
      let model = null;
      try {
        model = d?.model ? validateModel(d.model) : null;
      } catch {
        /* dropped */
      }
      return { ...d, model, ...(d?.front ? { front: validateFront(d.front) } : {}) };
    }),
    services,
    icons: restoredImages.icons.map((x) => x.rec),
    servicesLayout: Array.isArray(c.servicesLayout?.groups) ? { groups: c.servicesLayout.groups.filter((k) => typeof k === 'string').slice(0, 200), columns: c.servicesLayout.columns || {} } : null,
    backup: { ...structuredClone(DEFAULT_BACKUP), ...b, schedule: (() => {
      try {
        return validateBackupSchedule({ ...DEFAULT_BACKUP.schedule, ...(b.schedule || {}) }); // a file from before intervals: every day
      } catch {
        return structuredClone(DEFAULT_BACKUP.schedule);
      }
    })(), passphrase: null, passphrasePlain: undefined, destinations },
    alerts: normalizeAlerts(c.alerts, channels),
    checkins: [],
    maintenance: [],
    agents: [],
    metricsTokens: [],
    claude: normalizeClaude({ ...c.claude, adminKey: null }),
    climate: { sources: [], sensors: {}, unit: 'C' },
    security: normalizeSecurity(c.security), // its console is checked when it is read
  };
  // check-ins and windows are checked like in Admin, after the devices and services they name
  for (const x of arr(c.checkins)) {
    try {
      if (UUID.test(x.id) && CHECKIN_TOKEN.test(x.token)) config.checkins.push({ id: x.id, ...validateCheckin(x), token: x.token, createdAt: Number.isFinite(x.createdAt) ? x.createdAt : Date.now() });
    } catch {
      /* dropped */
    }
  }
  for (const x of arr(c.maintenance)) {
    try {
      if (UUID.test(x.id)) config.maintenance.push({ id: x.id, ...validateMaintenance(x, { restoring: true }) });
    } catch {
      /* dropped */
    }
  }
  for (const x of arr(c.agents)) {
    try {
      if (UUID.test(x.id) && /^[0-9a-f]{64}$/.test(x.tokenHash)) config.agents.push({ id: x.id, ...validateAgent({ ...x, attach: x.guest ? `guest:${x.guest}` : `device:${x.deviceId}` }), tokenHash: x.tokenHash, createdAt: Number(x.createdAt) || Date.now() });
    } catch {
      /* dropped */
    }
  }
  for (const x of arr(c.metricsTokens)) {
    try {
      if (UUID.test(x.id) && /^[0-9a-f]{64}$/.test(x.tokenHash) && config.metricsTokens.length < MAX_METRICS_TOKENS) config.metricsTokens.push({ id: x.id, ...validateMetricsToken(x), tokenHash: x.tokenHash, createdAt: Number(x.createdAt) || Date.now() });
    } catch {
      /* dropped */
    }
  }
  if (b.passphrasePlain) config.backup.passphrase = encryptSecret(passHost(), b.passphrasePlain);
  config.claude.reporters = config.claude.reporters.flatMap((x) => {
    try {
      return [{ id: x.id, ...validateClaudeReporter(x), tokenHash: x.tokenHash, createdAt: Number(x.createdAt) || Date.now() }];
    } catch {
      return [];
    }
  });
  // climate sources are checked like in Admin; their secrets encrypted again here
  config.climate = { sources: [], sensors: {}, unit: c.climate?.unit === 'F' ? 'F' : 'C' };
  for (const x of arr(c.climate?.sources).slice(0, MAX_CLIMATE_SOURCES)) {
    try {
      if (!UUID.test(x.id)) continue;
      const s = { id: x.id, ...validateClimateSource(x), secret: null, pushToken: x.type === 'shelly' && /^[A-Za-z0-9_-]{32}$/.test(x.pushToken || '') ? x.pushToken : x.type === 'shelly' ? crypto.randomBytes(24).toString('base64url') : null, createdAt: Number(x.createdAt) || Date.now() };
      if (s.type === 'hue' && /^[0-9a-f]{64}$/.test(x.fingerprint || '')) s.fingerprint = x.fingerprint;
      if (typeof x.secretPlain === 'string' && x.secretPlain) s.secret = encryptSecret(climateHostOf(s), x.secretPlain);
      config.climate.sources.push(s);
    } catch {
      /* dropped */
    }
  }
  for (const [k, v] of Object.entries(c.climate?.sensors || {})) {
    try {
      if (config.climate.sources.some((s) => k.startsWith(`${s.id}:`)) && k.length <= 120) config.climate.sensors[k] = validateClimateSensor(v);
    } catch {
      /* dropped */
    }
  }
  config.powerKeys = { entsoe: null, tibber: null, hass: null };
  for (const k of POWER_KEYS) {
    const v = c.powerKeysPlain?.[k];
    if (typeof v === 'string' && v && v.length <= 4096 && !hasControlChars(v)) config.powerKeys[k] = encryptSecret({ ...powerKeyHost(k), secret: null }, v);
  }
  const ck = c.claude?.adminKeyPlain;
  if (typeof ck === 'string' && /^sk-ant-[A-Za-z0-9_-]{10,300}$/.test(ck)) config.claude.adminKey = encryptSecret({ ...claudeKeyHost(), secret: null }, ck);
  // Settings are validated like changes made in Admin; a section that doesn't pass gets the defaults
  const valid = (fn, v, fallback) => {
    try {
      return fn(v);
    } catch {
      return structuredClone(fallback);
    }
  };
  const st = config.settings;
  config.settings = {
    dashboard: valid(validateDashboard, st.dashboard, DEFAULT_SETTINGS.dashboard),
    power: valid(validatePower, st.power, DEFAULT_SETTINGS.power),
    appearance: valid(validateAppearance, st.appearance, DEFAULT_SETTINGS.appearance), // after config.backgrounds is set
    server: server ? valid(validateServerSettings, st.server, keepServer) : keepServer,
  };
  // uploaded images
  for (const [dir, key] of [[BACKGROUND_DIR, 'backgrounds'], [ICON_DIR, 'icons']]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const { rec, data } of restoredImages[key]) fs.writeFileSync(path.join(dir, rec.id), data, { mode: 0o600 });
  }
  saveConfig();
  docs = normalizeDocs(bundle.docs);
  saveDocs();
  docsHistory = cleanDocsHistory(bundle.docsHistory);
  saveDocsHistory();
  energy = bundle.energy?.buckets ? bundle.energy : { buckets: {} };
  energyDirty = true;
  saveEnergy();
  setHistory(cleanHistory(bundle.history));
  // the change log comes back too (entries checked like when loading), and the restore is added to it
  incidents = cleanIncidents(bundle.incidents);
  saveIncidents();
  if (bundle.passkeys) {
    passkeys = cleanPasskeys(bundle.passkeys);
    savePasskeys();
  }
  if (Array.isArray(bundle.events)) {
    const cutoff = Date.now() - EVENT_DAYS * 864e5;
    events = bundle.events.filter((e) => e && Number.isFinite(e.t) && e.t >= cutoff && typeof e.text === 'string')
      .map((e) => ({ t: e.t, cat: EVENT_CATS.includes(e.cat) ? e.cat : 'system', text: String(e.text).slice(0, 400), ...(e.detail ? { detail: String(e.detail).slice(0, 2000) } : {}), ...(e.by ? { by: String(e.by).slice(0, 64) } : {}) }))
      .sort((a, b) => a.t - b.t).slice(-EVENT_MAX);
    rewriteEvents();
  }
  if (admin && bundle.admin?.username && bundle.admin?.hash) {
    writeJsonAtomic(ADMIN_FILE, bundle.admin);
    for (const r of [...remembered.values()]) forgetDevice(r); // they belonged to the replaced password
    saveRemembered();
    sessions.clear(); // so did every sign-in, this one too: sign in with the restored password
    saveSessions();
  }
  configReplaced();
}

// --- destinations ---

const BACKUP_TYPES = { folder: 'Folder (mounted NAS share)', s3: 'S3-compatible', rsync: 'rsync over SSH' };

function validateDestination(b) {
  const type = b.type;
  if (!BACKUP_TYPES[type]) throw new UserError('Unknown destination type');
  const out = { type, name: str(b.name, 48, 'Name') || BACKUP_TYPES[type], enabled: b.enabled !== false };
  if (type === 'folder') {
    const sub = str(b.folder, 120, 'Folder');
    if (sub && !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(sub)) throw new UserError('Folder: letters, digits, . _ - and / only');
    if (sub.split('/').some((x) => x === '..' || x === '.')) throw new UserError('Invalid folder');
    out.folder = sub;
  }
  if (type === 's3') {
    const u = parseServiceUrl(str(b.endpoint, 300, 'Endpoint', { required: true }));
    if (!u.https) throw new UserError('S3 endpoint must use https://');
    out.endpoint = u.href;
    out.region = str(b.region, 40, 'Region') || 'us-east-1';
    if (!/^[a-z0-9-]+$/.test(out.region)) throw new UserError('Invalid region');
    out.bucket = str(b.bucket, 63, 'Bucket', { required: true });
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(out.bucket)) throw new UserError('Invalid bucket name');
    out.prefix = str(b.prefix, 200, 'Folder in bucket').replace(/^\/+|\/+$/g, '');
    if (out.prefix && !/^[A-Za-z0-9._\/-]+$/.test(out.prefix)) throw new UserError('Folder in bucket: letters, digits, . _ - / only');
    out.accessKey = str(b.accessKey, 128, 'Access key ID', { required: true });
    out.pathStyle = b.pathStyle === true;
    out.tlsMode = b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
  }
  if (type === 'rsync') {
    out.host = str(b.host, 253, 'Host', { required: true });
    if (!net.isIP(out.host) && !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(out.host)) throw new UserError('Invalid host');
    out.port = num(b.port || 22, 1, 65535, 'SSH port', { int: true });
    out.user = str(b.user, 32, 'User', { required: true });
    if (!/^[a-z_][a-z0-9_.-]*$/i.test(out.user)) throw new UserError('Invalid user name');
    out.path = str(b.path, 200, 'Remote folder', { required: true });
    if (!/^[A-Za-z0-9._\/~-]+$/.test(out.path) || out.path.split('/').includes('..')) throw new UserError('Remote folder: letters, digits, . _ - / ~ only');
    out.knownHosts = str(b.knownHosts, 4000, 'Host key', { multiline: true });
    if (out.knownHosts && !/^(\S+ (ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) [A-Za-z0-9+/=]+\n?)+$/.test(out.knownHosts.trim() + '\n')) throw new UserError('Invalid host key');
    out.publicKey = str(b.publicKey, 600, 'Public key');
    out.rsyncPath = str(b.rsyncPath, 200, 'Remote rsync path');
    if (out.rsyncPath && !/^\/[A-Za-z0-9._\/-]+$/.test(out.rsyncPath)) throw new UserError('Remote rsync path must be an absolute path');
  }
  return out;
}

// --- S3 (AWS Signature Version 4) ---

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const awsEncode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

// Returns the Authorization header for a request (kept generic so it can be checked against AWS's test vectors)
function sigV4({ method, path: uriPath, query = {}, headers, payloadHash, accessKey, secretKey, region, service, amzDate }) {
  const date = amzDate.slice(0, 8);
  const canonicalQuery = Object.keys(query).sort().map((k) => `${awsEncode(k)}=${awsEncode(query[k])}`).join('&');
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonicalRequest = [method, uriPath, canonicalQuery, names.map((h) => `${h}:${lower[h]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), region), service), 'aws4_request');
  return `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${hmac(kSigning, stringToSign).toString('hex')}`;
}

async function s3Request(d, secretKey, method, key, { body = Buffer.alloc(0), query = {} } = {}) {
  const u = parseServiceUrl(d.endpoint);
  const hostName = d.pathStyle ? u.host : `${d.bucket}.${u.host}`;
  const port = u.port === 443 ? '' : `:${u.port}`;
  const uriPath = `${u.base}${d.pathStyle ? `/${d.bucket}` : ''}/${key.split('/').map(awsEncode).join('/')}`.replace(/\/+$/, key ? '' : '/');
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const payloadHash = sha256hex(body);
  const headers = { host: `${hostName}${port}`, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const auth = sigV4({ method, path: uriPath, query, headers, payloadHash, accessKey: d.accessKey, secretKey, region: d.region, service: 's3', amzDate });
  const qs = Object.keys(query).sort().map((k) => `${awsEncode(k)}=${awsEncode(query[k])}`).join('&');
  const address = `${hostName}:${u.port}`;
  const r = await httpsRequest(tlsConnect(address, { pin: d.tlsMode === 'pin' ? d.fingerprint : null, verify: true }), address, {
    method, path: uriPath + (qs ? `?${qs}` : ''), full: true, timeoutMs: 120000, maxBytes: 4 << 20,
    headers: { ...headers, Authorization: auth, 'Content-Type': 'application/octet-stream', ...(method === 'PUT' ? { 'Content-Length': body.length } : {}) },
    body: method === 'PUT' ? body : null,
  });
  if (r.status < 200 || r.status >= 300) {
    const code = /<Code>([^<]+)<\/Code>/.exec(r.text || '')?.[1];
    throw Object.assign(new UserError(`S3: HTTP ${r.status}${code ? ` (${code})` : ''}`), { status: r.status });
  }
  return r;
}

async function s3List(d, secretKey) {
  const prefix = d.prefix ? `${d.prefix}/` : '';
  const r = await s3Request(d, secretKey, 'GET', '', { query: { 'list-type': '2', prefix } });
  return [...(r.text || '').matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]).filter((k) => BACKUP_NAME.test(k.slice(prefix.length)));
}

// --- rsync over SSH (fixed binaries and validated arguments only; no shell) ---

function run(cmd, argv, { timeoutMs = 120000, input } = {}) {
  return new Promise((resolve, reject) => {
    const env = { PATH: '/usr/bin:/bin', HOME: DATA_DIR, ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) };
    const child = execFile(cmd, argv, { timeout: timeoutMs, maxBuffer: 1 << 20, env }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stderr: String(stderr) }));
      resolve(String(stdout));
    });
    if (input) child.stdin.end(input);
  });
}

// SSH key and known_hosts exist decrypted only in a private temporary folder during a run
async function withSshFiles(d, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-ssh-'));
  try {
    const key = secretOrNull(destHost(d));
    if (!key) throw new UserError('No SSH key: generate one for this destination');
    if (!d.knownHosts) throw new UserError('No pinned host key: fetch and trust the host key first');
    fs.writeFileSync(path.join(dir, 'key'), key, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'known_hosts'), d.knownHosts.trim() + '\n', { mode: 0o600 });
    const ssh = ['ssh', '-F', '/dev/null', '-i', path.join(dir, 'key'), '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile=${path.join(dir, 'known_hosts')}`,
      '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-p', String(d.port)];
    return await fn(ssh, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Prefer ssh's own explanation over rsync's generic "connection unexpectedly closed"
function sshError(e) {
  const lines = String(e.stderr || e.message).split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(l)))
    return new UserError("The server's SSH host key does not match the pinned key. Check the server, then fetch and trust its host key again.");
  const ssh = lines.find((l) => /Permission denied|Connection refused|Connection timed out|No route to host|Could not resolve|Too many authentication failures|No such file or directory/i.test(l));
  return new UserError((ssh || lines.slice(-2).join(' ') || 'ssh/rsync failed').slice(0, 300));
}

async function rsyncPush(d, sourceDir, { dryRun = false } = {}) {
  return withSshFiles(d, async (ssh) => {
    if (ssh.concat([sourceDir]).some((a) => /\s/.test(a))) throw new UserError('Paths with spaces are not supported');
    const argv = ['-a', '--delete', '--include=*.hldb', '--exclude=*', ...(dryRun ? ['--dry-run'] : []), ...(d.rsyncPath ? [`--rsync-path=${d.rsyncPath}`] : []),
      '-e', ssh.join(' '), `${sourceDir}/`, `${d.user}@${d.host}:${d.path.replace(/\/+$/, '')}/`];
    try {
      await run(process.env.RSYNC || 'rsync', argv);
    } catch (e) {
      throw e.code === 'ENOENT' ? new UserError('rsync is not installed on this server (the installer installs it)') : sshError(e);
    }
  });
}

async function sshKeyscan(host, port) {
  let out;
  try {
    out = await run('ssh-keyscan', ['-T', '10', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', host], { timeoutMs: 20000 });
  } catch (e) {
    throw sshError(e);
  }
  const lines = out.split('\n').filter((l) => l && !l.startsWith('#'));
  if (!lines.length) throw new UserError('No SSH host key received');
  const fingerprints = lines.map((l) => {
    const [, type, b64] = l.split(' ');
    return { type, fingerprint: `SHA256:${crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('base64').replace(/=+$/, '')}` };
  });
  return { knownHosts: lines.join('\n'), fingerprints };
}

async function generateSshKey(comment) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-keygen-'));
  try {
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', path.join(dir, 'key')]);
    return { privateKey: fs.readFileSync(path.join(dir, 'key'), 'utf8'), publicKey: fs.readFileSync(path.join(dir, 'key.pub'), 'utf8').trim() };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- running backups ---

const backupStamp = (suffix = '') => {
  const z = zoned(Date.now());
  const two = (n) => String(n).padStart(2, '0');
  return `homelab-dashboard-${z.date}-${two(z.hour)}${two(z.minute)}${two(z.second)}${suffix}.hldb`;
};

function keepNewest(dir, keep) {
  const files = fs.readdirSync(dir).filter((f) => BACKUP_NAME.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
}

async function sendToDestination(d, file, data, keep) {
  if (d.type === 'folder') {
    const dir = path.join(BACKUP_BASE, d.folder || '');
    if (!isInside(dir, BACKUP_BASE)) throw new UserError('Invalid folder');
    if (!fs.existsSync(BACKUP_BASE)) throw new UserError(CONTAINER ? `${BACKUP_BASE} is not mounted: add a folder for it to the container's volumes` : `${BACKUP_BASE} does not exist (re-run the installer, then mount your share there)`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, file), data, { mode: 0o600 });
    keepNewest(dir, keep);
  } else if (d.type === 's3') {
    const secret = secretOrNull(destHost(d));
    if (!secret) throw new UserError('No secret access key set');
    const prefix = d.prefix ? `${d.prefix}/` : '';
    await s3Request(d, secret, 'PUT', prefix + file, { body: data });
    const keys = (await s3List(d, secret)).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - keep))) await s3Request(d, secret, 'DELETE', k);
  } else if (d.type === 'rsync') {
    await rsyncPush(d, LOCAL_BACKUP_DIR); // mirrors the local copies, so old ones are pruned too
  }
}

let backupRunning = false;
async function runBackup(trigger) {
  if (backupRunning) throw new UserError('A backup is already running');
  backupRunning = true;
  const entry = { at: Date.now(), trigger, file: null, bytes: 0, results: [] };
  try {
    const passphrase = config.backup.passphrase ? secretOrNull(passHost()) : null;
    if (!passphrase) throw new UserError('Set a backup passphrase first');
    saveEnergy();
    const data = await encryptBackup(backupBundle(), passphrase);
    const file = backupStamp();
    fs.mkdirSync(LOCAL_BACKUP_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(LOCAL_BACKUP_DIR, file), data, { mode: 0o600 });
    keepNewest(LOCAL_BACKUP_DIR, config.backup.schedule.keep);
    Object.assign(entry, { file, bytes: data.length });
    for (const d of config.backup.destinations.filter((x) => x.enabled)) {
      const t0 = Date.now();
      try {
        await withTimeout(sendToDestination(d, file, data, config.backup.schedule.keep), 10 * 60000, 'Backup upload');
        entry.results.push({ id: d.id, name: d.name, ok: true, ms: Date.now() - t0 });
      } catch (e) {
        entry.results.push({ id: d.id, name: d.name, ok: false, error: safeErrorMessage(e, null) });
      }
    }
    event('system', `Backup ${file} (${data.length} bytes): ${entry.results.map((r) => `${r.name} ${r.ok ? 'ok' : 'FAILED'}`).join(', ') || 'local only'}`);
  } catch (e) {
    entry.error = e instanceof UserError ? e.message : 'Backup failed';
    event('system', `Backup failed: ${e.message}`);
  } finally {
    backupRunning = false;
    config.backup.history = [entry, ...config.backup.history].slice(0, 30);
    saveConfig();
  }
  const failed = entry.results.filter((x) => !x.ok);
  if (trigger === 'scheduled' && (entry.error || failed.length)) {
    alertEvent('backup', 'critical', entry.error ? 'Automatic backup failed' : 'Backup upload failed', entry.error || failed.map((x) => `${x.name}: ${x.error}`).join('; '))
      .catch((e) => log('Alert failed:', e.message));
  }
  return entry;
}

// Checked every 30 s: runs once per day at the chosen time (Europe/Oslo)
// Every 30 s: a backup that is due runs once, within half an hour of its time (after a restart too)
function backupTick() {
  const sch = config.backup.schedule;
  if (!sch.enabled || backupRunning) return;
  const z = zoned(Date.now());
  if (!backupDay(sch, z)) return;
  const now = z.hour * 60 + z.minute;
  const t = backupMinutes(sch).find((x) => now >= x && now <= x + 30);
  if (t === undefined) return;
  const slot = `${z.date} ${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  // a daily backup from before slots were kept: the date says it ran today
  if (config.backup.lastAutoSlot === slot || (!config.backup.lastAutoSlot && sch.every === 'day' && config.backup.lastAutoDate === z.date)) return;
  config.backup.lastAutoSlot = slot;
  config.backup.lastAutoDate = z.date;
  runBackup('scheduled').catch(() => {});
}

function backupStatus() {
  const b = config.backup;
  let local = [];
  try {
    local = fs.readdirSync(LOCAL_BACKUP_DIR).filter((f) => BACKUP_NAME.test(f)).sort().reverse()
      .map((f) => ({ file: f, bytes: fs.statSync(path.join(LOCAL_BACKUP_DIR, f)).size }));
  } catch {
    /* none yet */
  }
  return {
    schedule: b.schedule,
    next: nextBackupAt(b.schedule),
    scheduleText: scheduleText(b.schedule),
    hasPassphrase: Boolean(b.passphrase),
    destinations: b.destinations.map((d) => ({ ...d, secret: undefined, hasSecret: Boolean(d.secret) })),
    history: b.history,
    local,
    folderBase: BACKUP_BASE,
    folderBaseExists: fs.existsSync(BACKUP_BASE),
    docker: CONTAINER,
    types: BACKUP_TYPES,
    running: backupRunning,
  };
}

// ---------------------------------------------------------------------------
// Web server: HTTPS and/or HTTP listeners, configurable in Admin
//
// Port changes bind the new port first and only then close the old one, so a port that can't be
// used never takes the dashboard offline. HTTP can redirect to HTTPS or serve the dashboard.

const listeners = { https: null, http: null }; // kind -> { server, port }
let tlsInfo = null;

function loadTls() {
  const cred = process.env.CREDENTIALS_DIRECTORY;
  const pick = (credName, envName) => {
    const p = cred && path.join(cred, credName);
    return p && fs.existsSync(p) ? p : process.env[envName] || null;
  };
  const certFile = pick('tls_cert', 'TLS_CERT_FILE');
  const keyFile = pick('tls_key', 'TLS_KEY_FILE');
  if (!certFile || !keyFile) return null;
  const cert = fs.readFileSync(certFile);
  const x = new crypto.X509Certificate(cert);
  const caFile = pick('ca_cert', 'TLS_CA_FILE');
  const ca = caFile ? fs.readFileSync(caFile) : null;
  return {
    cert,
    key: fs.readFileSync(keyFile),
    ca,
    subject: x.subject,
    names: x.subjectAltName,
    validTo: Date.parse(x.validTo),
    fingerprint: x.fingerprint256,
    caFingerprint: ca ? new crypto.X509Certificate(ca).fingerprint256 : null,
    caValidTo: ca ? Date.parse(new crypto.X509Certificate(ca).validTo) : null,
  };
}

// What actually runs: without a certificate only plain HTTP is possible.
function effectiveServer(cfg) {
  const httpsOn = cfg.https.enabled && Boolean(tlsInfo);
  return {
    https: httpsOn ? { port: cfg.https.port } : null,
    http: cfg.http.enabled || !httpsOn ? { port: cfg.http.port, mode: httpsOn ? cfg.http.mode : 'serve' } : null,
  };
}

function hostOnly(hostHeader) {
  const h = String(hostHeader || '');
  return h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d+$/, '');
}

function redirectToHttps(req, res) {
  securityHeaders(req, res);
  if (!hostAllowed(req.headers.host)) return sendError(res, 421, 'Unknown host; add it to ALLOWED_HOSTS');
  const port = listeners.https.port;
  const target = `https://${hostOnly(req.headers.host)}${port === 443 ? '' : `:${port}`}${String(req.url).startsWith('/') ? req.url : '/'}`;
  res.writeHead(308, { Location: target, 'Content-Length': 0 });
  res.end();
}

// Decided on the path as the app will see it, so /ping/../admin can't reach the app over plain HTTP
function isPingPath(raw) {
  try {
    return /^\/ping\/[A-Za-z0-9_-]{32}(\/(start|fail))?\/?$/.test(new URL(String(raw), 'http://x').pathname);
  } catch {
    return false;
  }
}

// The HTTP listener decides per request, so switching between redirect and serve needs no re-bind.
function httpHandler(req, res) {
  const mode = effectiveServer(config.settings.server).http?.mode;
  // a check-in also works over plain HTTP, so `curl http://…/ping/…` needs no trusted certificate
  if (mode === 'redirect' && listeners.https && !isPingPath(req.url) && !forwardedHttps(req)) return redirectToHttps(req, res);
  return handle(req, res);
}

function makeServer(kind) {
  const srv = kind === 'https'
    ? require('node:https').createServer({ cert: tlsInfo.cert, key: tlsInfo.key, minVersion: 'TLSv1.2' }, handle)
    : http.createServer(httpHandler);
  srv.headersTimeout = 15000;
  srv.requestTimeout = 30000;
  srv.keepAliveTimeout = 5000;
  return srv;
}

function listenOn(srv, port) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, HOST, () => {
      srv.off('error', reject);
      resolve();
    });
  });
}

// Starts listeners that are new or moved; returns the old ones (closed later by the caller).
async function applyServer(cfg) {
  const want = effectiveServer(cfg);
  const started = [];
  try {
    for (const kind of ['https', 'http']) {
      const w = want[kind];
      if (!w || listeners[kind]?.port === w.port) continue;
      const other = listeners[kind === 'https' ? 'http' : 'https'];
      if (other && other.port === w.port) throw new UserError(`Port ${w.port} is in use by this server's ${kind === 'https' ? 'HTTP' : 'HTTPS'} listener; change one port at a time`);
      const srv = makeServer(kind);
      try {
        await listenOn(srv, w.port);
      } catch (e) {
        throw new UserError(e.code === 'EACCES' ? `Port ${w.port} needs extra privileges (ports below 1024): re-run the installer with --low-ports`
          : e.code === 'EADDRINUSE' ? `Port ${w.port} is already in use by another program` : `Could not listen on port ${w.port} (${e.code || e.message})`);
      }
      started.push({ kind, server: srv, port: w.port });
    }
  } catch (e) {
    for (const st of started) st.server.close();
    throw e;
  }
  const old = [];
  for (const kind of ['https', 'http']) {
    const st = started.find((x) => x.kind === kind);
    if (st) {
      if (listeners[kind]) old.push(listeners[kind]);
      listeners[kind] = { server: st.server, port: st.port };
    } else if (!want[kind] && listeners[kind]) {
      old.push(listeners[kind]);
      listeners[kind] = null;
    }
  }
  initAllowedHosts();
  return old;
}

function closeListeners(old, delayMs = 1500) {
  if (!old.length) return;
  setTimeout(() => {
    for (const l of old) {
      l.server.close();
      l.server.closeAllConnections?.();
    }
  }, delayMs).unref();
}

function serverUrls() {
  const host = HOST.includes(':') ? `[${HOST}]` : HOST;
  return {
    https: listeners.https ? `https://${host}${listeners.https.port === 443 ? '' : `:${listeners.https.port}`}` : null,
    http: listeners.http ? `http://${host}${listeners.http.port === 80 ? '' : `:${listeners.http.port}`}` : null,
  };
}

// What the server sees of this very request, and what doesn't add up
function accessCheck(req) {
  const sock = plainIp(req.socket.remoteAddress);
  const trusted = fromProxy(req);
  const xff = req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).slice(0, 200) : null;
  const xfp = req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).slice(0, 20) : null;
  const host = String(req.headers.host || '').slice(0, 200);
  const link = config.settings.dashboard.linkUrl;
  const warnings = [];
  if (!trusted && (xff || xfp)) warnings.push(`This came through a proxy at ${sock}, but it is not listed as a reverse proxy, so every visitor looks like ${sock} (the sign-in lockout and the logs too). Add it below.`);
  if (trusted && !xff) warnings.push(`The proxy at ${sock} sends no X-Forwarded-For, so visitors still look like ${sock}. Turn it on in the proxy (see the instructions).`);
  if (trusted && !req.socket.encrypted && !xfp) warnings.push('The proxy says nothing about https (X-Forwarded-Proto), so sign-in cookies are not marked secure.');
  if (link && new URL(link).host.toLowerCase() !== host.toLowerCase() && host.toLowerCase() !== new URL(link).hostname.toLowerCase()) warnings.push(`You opened the dashboard as ${host}; links, push and passkeys use ${new URL(link).host}.`);
  if (link && link.startsWith('http:') && new URL(link).hostname !== 'localhost') warnings.push('The dashboard address is http://: logins and links would travel unencrypted. Use https://.');
  return { socketIp: sock, clientIp: clientIp(req), host, https: secureRequest(req), viaProxy: trusted, forwardedFor: xff, forwardedProto: xfp, dashboardAddress: link || null, proxies: proxyList(), warnings,
    target: { host: HOST, https: effectiveServer(config.settings.server).https?.port || null, http: effectiveServer(config.settings.server).http?.port || null } };
}

function serverStatus() {
  return {
    settings: config.settings.server,
    urls: serverUrls(),
    httpMode: effectiveServer(config.settings.server).http?.mode || null,
    tls: tlsInfo ? { subject: tlsInfo.subject, names: tlsInfo.names, validTo: tlsInfo.validTo, fingerprint: tlsInfo.fingerprint, caFingerprint: tlsInfo.caFingerprint, caValidTo: tlsInfo.caValidTo } : null,
  };
}



// ---------------------------------------------------------------------------
// Linux agents (Admin → Devices → Linux agents): a small shell script on a VM, container or machine
// that reports once a minute what Proxmox can't see from outside: real memory, load, every
// filesystem, systemd services, pending updates, temperatures. It pushes (no open port on the
// machine), with its own token (only its hash is kept); it never runs anything the dashboard sends.
// Updating the agent itself is always done by hand (`sudo lookout-agent update`).

const AGENT_SCRIPT = path.join(PUBLIC_DIR, 'agent', 'lookout-agent.sh');
const AGENT_INSTALL = path.join(PUBLIC_DIR, 'agent', 'install.sh');
const AGENT_VERSION = (/^VERSION=([0-9.]+)$/m.exec(readText(AGENT_SCRIPT, 4096) || '') || [])[1] || null;
const UNIT_RE = /^[A-Za-z0-9@._:-]{1,100}$/;
const MAX_AGENTS = 200;
const agentReports = new Map(); // id -> { at, data, ip, startedAt }
const agentStart = Date.now();

// attach: "guest:<proxmox host>:<vmid>", "device:<id>" or "new"
function validateAgent(b) {
  const name = str(b.name, 48, 'Name', { required: true });
  let deviceId = null;
  let guest = null;
  const attach = String(b.attach || '');
  const g = /^guest:([0-9a-f-]{36}):(\d{1,9})$/.exec(attach);
  if (g) {
    const h = config.hosts.find((x) => x.id === g[1] && x.type === 'proxmox');
    if (!h) throw new UserError('Choose a VM or container from a Proxmox server');
    guest = `${g[1]}:${g[2]}`;
    deviceId = h.deviceId;
  } else if (attach.startsWith('device:')) {
    deviceId = attach.slice(7);
    if (!config.devices.some((d) => d.id === deviceId)) throw new UserError('Choose a device');
  } else if (attach !== 'new') throw new UserError('Choose what the agent runs on');
  const watch = [...new Set((Array.isArray(b.watch) ? b.watch : String(b.watch || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean))];
  if (watch.length > 30) throw new UserError('At most 30 services to watch');
  for (const u of watch) if (!UNIT_RE.test(u)) throw new UserError(`${u.slice(0, 40)}: a systemd unit name, like nginx or docker.service`);
  return { name, deviceId, guest, watch, updates: b.updates !== false, interval: num(b.interval ?? 60, 30, 3600, 'Interval (seconds)', { int: true }) };
}

const agentTokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');
function newAgentToken(a) {
  const token = crypto.randomBytes(32).toString('base64url');
  a.tokenHash = agentTokenHash(token);
  return token;
}

// The dashboard address an agent reaches, and the CA fingerprint when that is this server's own
// certificate (not a proxy with a public one)
function agentTarget() {
  const base = linkBase();
  const u = new URL(base);
  let ca = null;
  if (u.protocol === 'https:' && tlsInfo?.ca) {
    const x = new crypto.X509Certificate(tlsInfo.cert);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const ours = net.isIP(host) ? x.checkIP(host) : x.checkHost(host);
    if (ours) ca = crypto.createHash('sha256').update(new crypto.X509Certificate(tlsInfo.ca).raw).digest('hex');
  }
  return { base, ca };
}

function agentCommands(a, token) {
  const { base, ca } = agentTarget();
  const args = `--id ${a.id} --token ${token || '<token>'}`;
  const install = ca
    ? `curl -fsSk ${base}/ca.crt -o /tmp/lookout-ca.crt && [ "$(sed '/-----/d' /tmp/lookout-ca.crt | base64 -d | sha256sum | cut -c1-64)" = "${ca}" ] && curl -fsS --cacert /tmp/lookout-ca.crt ${base}/agent/install.sh | sudo sh -s -- ${args} --ca /tmp/lookout-ca.crt`
    : `curl -fsS ${base}/agent/install.sh | sudo sh -s -- ${args}`;
  return { install, update: 'sudo lookout-agent update', uninstall: 'sudo lookout-agent uninstall', status: 'sudo lookout-agent status', watch: 'sudo lookout-agent watch add nginx', caChecked: Boolean(ca) };
}

// A report, checked field by field: numbers are numbers, text is short, lists are bounded
function cleanAgentReport(j) {
  const n = (v, max = 1e18) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
  const t = (v, len = 120) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, len) : null);
  const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
  const unit = (u) => (typeof u === 'string' && UNIT_RE.test(u) ? u : null);
  return {
    agent: t(j.agent, 20), hostname: t(j.hostname, 64), os: t(j.os, 80), kernel: t(j.kernel, 80), uptime: n(j.uptime), interval: n(j.interval, 86400),
    ips: t(j.ips, 300)?.split(/\s+/).filter((x) => net.isIP(x)).slice(0, 10) || [],
    cpu: j.cpu ? { cores: n(j.cpu.cores, 4096), usage: n(j.cpu.usage, 100), iowait: n(j.cpu.iowait, 100), steal: n(j.cpu.steal, 100), load: arr(j.cpu.load, 3).map((x) => n(x, 1e5)) } : null,
    mem: j.mem ? { total: n(j.mem.total), available: n(j.mem.available), cache: n(j.mem.cache), swapTotal: n(j.mem.swapTotal), swapUsed: n(j.mem.swapUsed) } : null,
    fs: arr(j.fs, 30).map((f) => ({ mount: t(f?.mount, 160), type: t(f?.type, 20), size: n(f?.size), used: n(f?.used), inodes: n(f?.inodes, 100) })).filter((f) => f.mount && f.size),
    net: arr(j.net, 30).map((x) => ({ name: t(x?.name, 32), rx: n(x?.rx), tx: n(x?.tx) })).filter((x) => x.name),
    temps: arr(j.temps, 24).map((x) => ({ name: t(x?.name, 60), c: typeof x?.c === 'number' && x.c > -40 && x.c < 200 ? x.c : null })).filter((x) => x.c != null),
    failed: arr(j.failed, 30).map(unit).filter(Boolean),
    watched: arr(j.watched, 60).map((x) => ({ unit: unit(x?.unit), state: t(x?.state, 20) })).filter((x) => x.unit),
    updates: j.updates ? { count: n(j.updates.count, 1e5) ?? 0, security: n(j.updates.security, 1e5) ?? 0, reboot: j.updates.reboot === true, packages: arr(j.updates.packages, 60).map((x) => ({ name: t(x?.name, 80), version: t(x?.version, 60), security: x?.security === true })).filter((x) => x.name) } : null,
    top: arr(j.top, 5).map((x) => ({ name: t(x?.name, 40), cpu: n(x?.cpu, 1e4), mem: n(x?.mem, 100) })).filter((x) => x.name),
  };
}

// POST /agent/report (Authorization: Bearer <id>.<token>): the answer is the panel's settings as
// key=value lines the shell script reads
async function handleAgentReport(req, res, bye = false) {
  const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization || ''));
  const a = m && config.agents.find((x) => x.id === m[1]);
  const ok = a && crypto.timingSafeEqual(Buffer.from(agentTokenHash(m[2]), 'hex'), Buffer.from(a.tokenHash, 'hex'));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 300));
    return sendError(res, 401, 'Unknown agent or wrong token');
  }
  if (bye) {
    agentReports.delete(a.id);
    a.removedAt = Date.now();
    saveConfig();
    event('devices', `The agent on ${a.name} was uninstalled there`);
    return sendJson(res, 200, { ok: true });
  }
  const body = await readBody(req, 256 * 1024);
  const data = cleanAgentReport(body);
  const now = Date.now();
  const prev = agentReports.get(a.id);
  // traffic per second from the counters
  if (prev?.data?.net && now > prev.at) {
    const dt = (now - prev.at) / 1000;
    for (const x of data.net) {
      const o = prev.data.net.find((y) => y.name === x.name);
      if (o && x.rx >= o.rx && x.tx >= o.tx) Object.assign(x, { rxBps: (x.rx - o.rx) / dt, txBps: (x.tx - o.tx) / dt });
    }
  }
  if (a.removedAt) delete a.removedAt;
  agentReports.set(a.id, { at: now, data, ip: clientIp(req) });
  if (!prev) event('devices', `The agent on ${a.name} reports (${data.os || 'Linux'}, agent ${data.agent || '?'})`);
  // history: CPU, memory as Linux counts it, load, and every filesystem (for the forecast)
  if (data.cpu?.usage != null) histRecord(`agent:${a.id}:cpu`, data.cpu.usage, now);
  if (data.mem?.total) histRecord(`agent:${a.id}:mem`, round2((100 * (data.mem.total - data.mem.available)) / data.mem.total), now);
  if (data.cpu?.load?.[0] != null) histRecord(`agent:${a.id}:load`, data.cpu.load[0], now);
  for (const st of storagesOf({ type: 'agent', id: a.id }, data)) histRecord(`disk:${a.id}:${st.key}`, round2(st.pct), now);
  alertsSoon();
  const lines = [`interval=${a.interval}`, `watch=${a.watch.join(' ')}`, `updates=${a.updates ? 'yes' : 'no'}`, `latest=${AGENT_VERSION || ''}`];
  const text = Buffer.from(`${lines.join('\n')}\n`);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': text.length });
  return res.end(text);
}

// Reporting, or how long it has been quiet: quiet for three intervals (at least 2.5 minutes) is down
function agentState(a) {
  const r = agentReports.get(a.id);
  const limit = Math.max(3 * a.interval * 1000, 150e3);
  if (r && Date.now() - r.at <= limit) return { ok: true, at: r.at, data: r.data };
  return { ok: false, at: r?.at || null, data: r?.data || null, quietSince: r?.at || Math.max(a.createdAt, agentStart), never: !r };
}

// The VM an agent belongs to, from Proxmox
function agentGuest(a) {
  if (!a.guest) return null;
  const [hid, vmid] = a.guest.split(':');
  return results.get(hid)?.data?.guests?.find((g) => String(g.vmid) === vmid) || null;
}

// For pages: what the agent says, short
function agentSummary(a) {
  const st = agentState(a);
  const d = st.data;
  const used = d?.mem?.total ? d.mem.total - d.mem.available : null;
  return {
    id: a.id, name: a.name, ok: st.ok, at: st.at, never: st.never, version: d?.agent || null, latest: AGENT_VERSION, guest: a.guest,
    os: d?.os || null, kernel: d?.kernel || null, uptime: d?.uptime ?? null, ips: d?.ips || [],
    cpu: d?.cpu || null, mem: d?.mem ? { ...d.mem, used } : null, fs: d?.fs || [], temps: d?.temps || [], top: d?.top || [],
    net: (d?.net || []).map((x) => ({ name: x.name, rxBps: x.rxBps ?? null, txBps: x.txBps ?? null })),
    failed: d?.failed || [], down: (d?.watched || []).filter((x) => x.state !== 'active'), watched: d?.watched || [],
    updates: d?.updates ? { count: d.updates.count, security: d.updates.security, reboot: d.updates.reboot } : null,
  };
}

// ---------------------------------------------------------------------------
// Claude (Admin → Dashboard → Claude): how much Claude is used, on Home and the wall display.
// Three sources, each one optional:
// - Claude reporters: a small Python script on a machine where Claude Code runs (as that user)
//   adds up Claude Code's own logs and pushes numbers only: tokens per model and hour, sessions
//   started and active minutes. When plan limits are switched on here, it also asks Anthropic how
//   much of the plan's 5-hour and weekly limits is used, with that machine's own Claude sign-in,
//   which never leaves the machine (an unofficial endpoint: it may change without notice). Its
//   token is kept as a hash, like an agent's.
// - The Usage and Cost Analytics API of a Claude Console organization, with an Admin API key
//   (kept encrypted), once an hour.
// - status.claude.com, every 5 minutes; a major outage can show under Needs you.
// Costs for Claude Code are estimates at API list prices; a subscription is billed differently.

const CLAUDE_SCRIPT = path.join(PUBLIC_DIR, 'claude', 'lookout-claude.py');
const CLAUDE_INSTALL = path.join(PUBLIC_DIR, 'claude', 'install.sh');
const CLAUDE_VERSION = (/^VERSION = '([0-9.]+)'$/m.exec(readText(CLAUDE_SCRIPT, 4096) || '') || [])[1] || null;
const CLAUDE_FILE = path.join(DATA_DIR, 'claude-usage.json');
const CLAUDE_STATUS_URL = process.env.CLAUDE_STATUS_URL || 'https://status.claude.com'; // overridable for the tests
const ANTHROPIC_API_URL = process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com';
const CLAUDE_STATUS_MS = (Number(process.env.CLAUDE_STATUS_S) || 300) * 1000;
const CLAUDE_API_MS = (Number(process.env.CLAUDE_API_S) || 3600) * 1000;
const CLAUDE_REPORT_MS = 5 * 60 * 1000; // how often a reporter sends
const CLAUDE_DAYS = 30;
const MAX_CLAUDE_REPORTERS = 50;
const CLAUDE_STATS = ['tokens', 'cost', 'sessions', 'models', 'limits', 'status'];
const CLAUDE_WALL_STYLES = ['number', 'rings', 'tile', 'ticker'];

// API list prices, dollars per million tokens: input, output, cache read. Cache writes cost 1.25×
// input (kept 5 minutes) or 2× input (kept an hour). The longest matching start of the name wins.
const CLAUDE_PRICES = [
  ['claude-fable-5-1', 10, 50, 0.25], ['claude-fable-5', 10, 50, 1], ['claude-mythos-5', 10, 50, 0.25],
  ['claude-opus-5-5', 4, 20, 0.2], ['claude-opus-5', 5, 25, 0.5],
  ['claude-opus-4-8', 5, 25, 0.5], ['claude-opus-4-7', 5, 25, 0.5], ['claude-opus-4-6', 5, 25, 0.5], ['claude-opus-4-5', 5, 25, 0.5], ['claude-opus-4', 15, 75, 1.5],
  ['claude-sonnet-5-5', 2, 10, 0.2], ['claude-sonnet-5', 2, 10, 0.2], ['claude-sonnet-4', 3, 15, 0.3], ['claude-3-7-sonnet', 3, 15, 0.3],
  ['claude-haiku-4-5', 1, 5, 0.1], ['claude-3-5-haiku', 0.8, 4, 0.08], ['claude-3-haiku', 0.25, 1.25, 0.03],
].sort((a, b) => b[0].length - a[0].length);
function claudePrice(model) {
  return CLAUDE_PRICES.find(([p]) => model === p || model.startsWith(`${p}-`)) || null;
}
// one row from a reporter: [input, output, cache read, cache write 5 min, cache write 1 h, replies]
function claudeRowCost(model, r) {
  const p = claudePrice(model);
  if (!p) return null;
  const [, inp, out, read] = p;
  return (r[0] * inp + r[1] * out + r[2] * read + r[3] * inp * 1.25 + r[4] * inp * 2) / 1e6;
}
// "claude-opus-5-5" -> "Opus 5.5"
function claudeModelName(model) {
  const m = /^claude-(?:(\d+(?:-\d)?)-)?([a-z]+)(?:-(\d+(?:-\d)?))?(?:-\d{8})?$/.exec(model);
  if (!m) return model;
  const ver = (m[3] || m[1] || '').replace('-', '.');
  return `${m[2][0].toUpperCase()}${m[2].slice(1)}${ver ? ` ${ver}` : ''}`;
}

function normalizeClaude(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    reporters: (Array.isArray(r.reporters) ? r.reporters : []).filter((x) => UUID.test(x?.id) && /^[0-9a-f]{64}$/.test(x.tokenHash || '')).slice(0, MAX_CLAUDE_REPORTERS).map((x) => ({ ...x, usage: x.usage !== false, limits: x.limits === true })),
    adminKey: typeof r.adminKey === 'string' && r.adminKey.startsWith('v1.') ? r.adminKey : null,
    status: { enabled: r.status?.enabled === true, alert: r.status?.alert !== false },
  };
}
const claudeOn = () => Boolean(config.claude.reporters.length || config.claude.adminKey || config.claude.status.enabled);
// the Admin API key is bound to a fixed identity (not the test address)
const claudeKeyHost = () => ({ id: 'claude-admin-key', type: 'anthropic', address: 'api.anthropic.com', username: '', tlsMode: 'verify', fingerprint: '', secret: config.claude.adminKey });

function validateClaudeReporter(b) {
  const out = { name: str(b.name, 48, 'Name', { required: true }), usage: b.usage !== false, limits: b.limits === true };
  if (!out.usage && !out.limits) throw new UserError('Choose what it reports: Claude Code tokens, plan limits or both');
  return out;
}

// What the reporters, the API and the status page last said: kept across restarts
let claudeData = { reporters: {}, api: null, status: null };
function loadClaudeData() {
  const d = readJson(CLAUDE_FILE, {});
  claudeData = { reporters: d.reporters && typeof d.reporters === 'object' && !Array.isArray(d.reporters) ? d.reporters : {}, api: d.api || null, status: d.status || null };
}
function saveClaudeData() {
  for (const id of Object.keys(claudeData.reporters)) if (!config.claude.reporters.some((r) => r.id === id)) delete claudeData.reporters[id];
  writeJsonAtomic(CLAUDE_FILE, claudeData);
}

// A report, checked field by field: hours are "YYYY-MM-DDTHH" (UTC) within the last 36 days
function cleanClaudeReport(j) {
  const n = (v, max = 1e13) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : 0);
  const t = (v, len) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').slice(0, len) : null);
  const now = Date.now();
  const hours = {};
  const src = j.hours && typeof j.hours === 'object' && !Array.isArray(j.hours) ? j.hours : {};
  for (const [k, v] of Object.entries(src).slice(0, 24 * 40)) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k) || !v || typeof v !== 'object') continue;
    const at = Date.parse(`${k}:00:00Z`);
    if (!(at >= now - 36 * 864e5) || at > now + 3600e3) continue;
    const m = {};
    for (const [model, row] of Object.entries(v.m && typeof v.m === 'object' ? v.m : {}).slice(0, 20)) {
      if (/^claude-[a-z0-9.-]{1,60}$/.test(model) && Array.isArray(row)) m[model] = [0, 1, 2, 3, 4, 5].map((i) => n(row[i]));
    }
    hours[k] = { s: n(v.s, 1000), a: n(v.a, 60), m };
  }
  let limits = null;
  if (j.limits && typeof j.limits === 'object') {
    const w = (x) => (x && typeof x.pct === 'number' && Number.isFinite(x.pct) ? { pct: Math.max(0, Math.min(1000, x.pct)), resetsAt: Number.isFinite(Date.parse(x.resetsAt)) ? Date.parse(x.resetsAt) : null } : null);
    const l = j.limits;
    // this week's use split by product (Claude Code, Chats, Cowork, Other), in percent
    const breakdown = (Array.isArray(l.breakdown) ? l.breakdown : []).slice(0, 8).map((x) => ({ key: t(x?.key, 30), name: t(x?.name, 40), pct: typeof x?.pct === 'number' && Number.isFinite(x.pct) ? Math.max(0, Math.min(100, x.pct)) : null })).filter((x) => x.key && x.name && x.pct !== null);
    limits = { plan: t(l.plan, 20), error: t(l.error, 160), fiveHour: w(l.fiveHour), sevenDay: w(l.sevenDay), sevenDayOpus: w(l.sevenDayOpus), sevenDaySonnet: w(l.sevenDaySonnet), breakdown };
  }
  return { version: t(j.reporter, 20), host: t(j.hostname, 64), hours, limits };
}

// POST /claude/report (Authorization: Bearer <id>.<token>): the answer is key=value lines
async function handleClaudeReport(req, res, bye = false) {
  const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization || ''));
  const r = m && config.claude.reporters.find((x) => x.id === m[1]);
  const ok = r && crypto.timingSafeEqual(Buffer.from(agentTokenHash(m[2]), 'hex'), Buffer.from(r.tokenHash, 'hex'));
  if (!ok) {
    await new Promise((x) => setTimeout(x, 300));
    return sendError(res, 401, 'Unknown reporter or wrong token');
  }
  if (bye) {
    delete claudeData.reporters[r.id];
    r.removedAt = Date.now();
    saveConfig();
    saveClaudeData();
    event('settings', `The Claude reporter ${r.name} was uninstalled there`);
    return sendJson(res, 200, { ok: true });
  }
  const data = cleanClaudeReport(await readBody(req, 2 * 1024 * 1024));
  const now = Date.now();
  const prev = claudeData.reporters[r.id];
  if (r.removedAt) {
    delete r.removedAt;
    saveConfig();
  }
  claudeData.reporters[r.id] = { at: now, ip: clientIp(req), version: data.version, host: data.host, hours: r.usage ? data.hours : {}, limits: r.limits && data.limits ? { ...data.limits, at: now } : r.limits ? prev?.limits || null : null };
  saveClaudeData();
  if (!prev) event('settings', `The Claude reporter ${r.name} reports (${data.host || '?'}, reporter ${data.version || '?'})`);
  const text = Buffer.from(`usage=${r.usage ? 'yes' : 'no'}\nlimits=${r.limits ? 'yes' : 'no'}\nlatest=${CLAUDE_VERSION || ''}\n`);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': text.length });
  return res.end(text);
}

function claudeCommands(r, token) {
  const { base, ca } = agentTarget();
  const args = `--id ${r.id} --token ${token || '<token>'}`;
  const install = ca
    ? `curl -fsSk ${base}/ca.crt -o /tmp/lookout-ca.crt && [ "$(sed '/-----/d' /tmp/lookout-ca.crt | base64 -d | sha256sum | cut -c1-64)" = "${ca}" ] && curl -fsS --cacert /tmp/lookout-ca.crt ${base}/claude/install.sh | sh -s -- ${args} --ca /tmp/lookout-ca.crt`
    : `curl -fsS ${base}/claude/install.sh | sh -s -- ${args}`;
  return { install, status: '~/.local/bin/lookout-claude status', test: '~/.local/bin/lookout-claude test', update: '~/.local/bin/lookout-claude update', uninstall: '~/.local/bin/lookout-claude uninstall', caChecked: Boolean(ca) };
}

// --- the status page (Atlassian Statuspage) ---
const STATUS_WORDS = { none: 'All systems operational', minor: 'Minor problems', major: 'Major outage', critical: 'Critical outage', maintenance: 'Maintenance' };
async function pollClaudeStatus() {
  const now = Date.now();
  try {
    const r = await connRequest({ url: CLAUDE_STATUS_URL, tlsMode: 'verify' }, '/api/v2/summary.json', { headers: { Accept: 'application/json', 'User-Agent': 'homelab-lookout (Claude status)' }, full: true, maxBytes: 2 << 20 });
    if (r.status !== 200 || !r.json?.status) throw new UserError(`HTTP ${r.status} from the status page`);
    const j = r.json;
    const t = (v, len) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, len);
    const indicator = Object.hasOwn(STATUS_WORDS, j.status.indicator) ? j.status.indicator : 'none';
    const prev = claudeData.status;
    claudeData.status = {
      at: now, lastOkAt: now, error: null, indicator,
      text: t(j.status.description, 100) || STATUS_WORDS[indicator],
      components: (Array.isArray(j.components) ? j.components : []).filter((c) => c && !c.group && typeof c.name === 'string').slice(0, 16).map((c) => ({ name: t(c.name, 60), status: t(c.status, 30) })),
      incidents: (Array.isArray(j.incidents) ? j.incidents : []).slice(0, 5).map((x) => ({ name: t(x.name, 160), impact: t(x.impact, 20), status: t(x.status, 30), link: /^https:\/\/[^\s"<>]{1,300}$/.test(x.shortlink || '') ? x.shortlink : null, updatedAt: Date.parse(x.updated_at) || null })),
    };
    if (prev && !prev.error && prev.indicator !== indicator) event('network', `Claude status: ${claudeData.status.text}`);
  } catch (e) {
    claudeData.status = { ...(claudeData.status || { components: [], incidents: [], indicator: null, text: null, lastOkAt: null }), at: now, error: e.message };
  }
  saveClaudeData();
  alertsSoon();
}

// --- the Usage and Cost Analytics API (a Claude Console organization) ---
async function anthropicAdminGet(key, reqPath) {
  const r = await connRequest({ url: ANTHROPIC_API_URL, tlsMode: 'verify' }, reqPath, {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'analytics-usage-cost-2026-08-24', Accept: 'application/json', 'User-Agent': 'homelab-lookout (usage)' }, full: true, maxBytes: 8 << 20, timeoutMs: 20000 });
  if (r.status === 401 || r.status === 403) throw new UserError(`HTTP ${r.status}: the Admin API key is wrong, revoked or not an Admin key`);
  if (r.status !== 200 || !r.json) throw new UserError(`HTTP ${r.status} from Anthropic${r.json?.error?.message ? `: ${String(r.json.error.message).slice(0, 160)}` : ''}`);
  return r.json;
}
async function anthropicRows(key, endpoint, from, to) {
  const rows = [];
  let page = null;
  for (let i = 0; i < 10; i++) {
    const q = new URLSearchParams({ starting_at: from, ending_at: to, time_bucket_width: '1d', order_by: 'time', order: 'asc', limit: '1000' });
    q.append('group_by[]', 'model');
    if (page) q.set('page', page);
    const j = await anthropicAdminGet(key, `/v1/organizations/analytics/${endpoint}?${q}`);
    rows.push(...(Array.isArray(j.data) ? j.data : []));
    if (!j.has_more || !j.next_page) return { rows, refreshedAt: Date.parse(j.data_refreshed_at) || null };
    page = String(j.next_page);
  }
  return { rows, refreshedAt: null };
}
async function fetchClaudeApi(key) {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const to = `${day(Date.now() + 864e5)}T00:00:00Z`;
  const from = `${day(Date.now() - CLAUDE_DAYS * 864e5)}T00:00:00Z`;
  const [usage, cost] = await Promise.all([anthropicRows(key, 'usage', from, to), anthropicRows(key, 'cost', from, to)]);
  const days = {};
  const models = {};
  const d = (row) => (days[String(row.starting_at).slice(0, 10)] ||= { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0, cost: 0 });
  const mod = (row, date) => (models[`${date}|${String(row.group?.model || 'other').slice(0, 60)}`] ||= { tokens: 0, cost: 0 });
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  for (const row of usage.rows) {
    const u = row.usage || {};
    const x = d(row);
    const write = n(u.cache_creation?.ephemeral_5m_input_tokens) + n(u.cache_creation?.ephemeral_1h_input_tokens);
    const total = n(u.total_tokens) || n(u.uncached_input_tokens) + n(u.cache_read_input_tokens) + write + n(u.output_tokens);
    x.tokens += total;
    x.input += n(u.uncached_input_tokens);
    x.output += n(u.output_tokens);
    x.cacheRead += n(u.cache_read_input_tokens);
    x.cacheWrite += write;
    x.requests += n(u.requests);
    mod(row, String(row.starting_at).slice(0, 10)).tokens += total;
  }
  for (const row of cost.rows) {
    const usd = n(row.cost?.amount) / 100; // cents, as a decimal string
    d(row).cost += usd;
    mod(row, String(row.starting_at).slice(0, 10)).cost += usd;
  }
  return { days, models, refreshedAt: usage.refreshedAt || cost.refreshedAt };
}
async function pollClaudeApi() {
  if (!config.claude.adminKey) return;
  const now = Date.now();
  try {
    const got = await fetchClaudeApi(decryptSecret(claudeKeyHost()));
    claudeData.api = { at: now, lastOkAt: now, error: null, ...got };
  } catch (e) {
    claudeData.api = { ...(claudeData.api || { days: {}, models: {}, refreshedAt: null, lastOkAt: null }), at: now, error: e.message };
  }
  saveClaudeData();
}

let claudeTimers = { status: null, api: null };
function scheduleClaude() {
  clearInterval(claudeTimers.status);
  clearInterval(claudeTimers.api);
  claudeTimers = { status: null, api: null };
  if (config.claude.status.enabled) {
    pollClaudeStatus();
    claudeTimers.status = setInterval(pollClaudeStatus, CLAUDE_STATUS_MS);
    claudeTimers.status.unref();
  }
  if (config.claude.adminKey) {
    pollClaudeApi();
    claudeTimers.api = setInterval(pollClaudeApi, CLAUDE_API_MS);
    claudeTimers.api.unref();
  }
}

// --- for pages ---
function claudeReporterState(r) {
  const d = claudeData.reporters[r.id];
  // quiet for three reports is "not reporting"
  return { ok: Boolean(d && Date.now() - d.at <= 3 * CLAUDE_REPORT_MS + 60e3), at: d?.at || null, never: !d, data: d || null };
}

function claudeAdminState() {
  const c = config.claude;
  return {
    reporters: c.reporters.map((r) => {
      const st = claudeReporterState(r);
      return { id: r.id, name: r.name, usage: r.usage, limits: r.limits, createdAt: r.createdAt, removedAt: r.removedAt || null, ok: st.ok, at: st.at, never: st.never, host: st.data?.host || null, version: st.data?.version || null, latest: CLAUDE_VERSION, limitsError: st.data?.limits?.error || null, commands: claudeCommands(r) };
    }),
    adminKey: Boolean(c.adminKey),
    api: claudeData.api ? { at: claudeData.api.at, lastOkAt: claudeData.api.lastOkAt, error: claudeData.api.error, refreshedAt: claudeData.api.refreshedAt } : null,
    status: { ...c.status, at: claudeData.status?.at || null, error: claudeData.status?.error || null, text: claudeData.status?.text || null },
    latest: CLAUDE_VERSION,
  };
}

// "2026-11-03T22" (UTC) -> its Oslo date, kept since it never changes
const claudeHourDates = new Map();
function claudeHourDate(k) {
  let d = claudeHourDates.get(k);
  if (!d) {
    if (claudeHourDates.size > 5000) claudeHourDates.clear();
    d = zoned(Date.parse(`${k}:00:00Z`)).date;
    claudeHourDates.set(k, d);
  }
  return d;
}

// The last 30 days (Oslo time), today and this week (the last 7 days), over every reporter;
// plus each machine, the plan limits, the API and the status page
function claudeSummary() {
  if (!claudeOn()) return null;
  const c = config.claude;
  const now = Date.now();
  const start = osloDayStart(now);
  const dates = Array.from({ length: CLAUDE_DAYS }, (_, i) => zoned(start - (CLAUDE_DAYS - 1 - i) * 864e5 + 12 * 3600e3).date);
  const today = dates[dates.length - 1];
  const week = new Set(dates.slice(-7));
  const blank = () => ({ tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, replies: 0, cost: 0, unpriced: 0, sessions: 0, active: 0 });
  const days = new Map(dates.map((d) => [d, { date: d, ...blank() }]));
  const add = (x, model, row) => {
    const cost = claudeRowCost(model, row);
    x.tokens += row[0] + row[1] + row[2] + row[3] + row[4];
    x.input += row[0];
    x.output += row[1];
    x.cacheRead += row[2];
    x.cacheWrite += row[3] + row[4];
    x.replies += row[5];
    if (cost === null) x.unpriced += row[0] + row[1] + row[2] + row[3] + row[4];
    else x.cost += cost;
  };
  const models = { today: new Map(), week: new Map() };
  const machines = [];
  let limits = null;
  for (const r of c.reporters) {
    const st = claudeReporterState(r);
    const mine = { today: blank(), week: blank() };
    for (const [k, h] of Object.entries(st.data?.hours || {})) {
      const date = claudeHourDate(k);
      const day = days.get(date);
      if (!day) continue;
      const spans = [day, ...(date === today ? [mine.today] : []), ...(week.has(date) ? [mine.week] : [])];
      for (const x of spans) {
        x.sessions += h.s;
        x.active += h.a;
      }
      for (const [model, row] of Object.entries(h.m)) {
        for (const x of spans) add(x, model, row);
        for (const [span, on] of [['today', date === today], ['week', week.has(date)]]) {
          if (!on) continue;
          if (!models[span].has(model)) models[span].set(model, { model, name: claudeModelName(model), ...blank() });
          add(models[span].get(model), model, row);
        }
      }
    }
    const l = st.data?.limits;
    if (r.limits && l && (!limits || l.at > limits.at)) limits = { ...l, machine: r.name };
    machines.push({ id: r.id, name: r.name, host: st.data?.host || null, ok: st.ok, at: st.at, never: st.never, removedAt: r.removedAt || null, version: st.data?.version || null, latest: CLAUDE_VERSION, usageOn: r.usage, limitsOn: r.limits, today: mine.today, week: mine.week });
  }
  const list = [...days.values()];
  const sum = (rows) => rows.reduce((a, x) => {
    for (const k of Object.keys(a)) a[k] += x[k];
    return a;
  }, blank());
  const hit = (x) => (x.input + x.cacheRead + x.cacheWrite ? x.cacheRead / (x.input + x.cacheRead + x.cacheWrite) : null);
  const span = (x) => ({ ...x, cost: round2(x.cost), cacheHit: hit(x) });
  const byTokens = (m) => [...m.values()].sort((a, b) => b.tokens - a.tokens).map(span);
  for (const x of machines) Object.assign(x, { today: span(x.today), week: span(x.week) });
  // the API: its days are UTC days, as Anthropic counts them
  let api = null;
  if (c.adminKey) {
    const a = claudeData.api;
    const apiDays = Array.from({ length: CLAUDE_DAYS }, (_, i) => new Date(now - (CLAUDE_DAYS - 1 - i) * 864e5).toISOString().slice(0, 10));
    const month = new Date(now).toISOString().slice(0, 7);
    const rows = apiDays.map((date) => ({ date, tokens: a?.days?.[date]?.tokens || 0, cost: round2(a?.days?.[date]?.cost || 0), requests: a?.days?.[date]?.requests || 0 }));
    const monthCost = Object.entries(a?.days || {}).filter(([date]) => date.startsWith(month)).reduce((s, [, x]) => s + x.cost, 0);
    const mods = new Map();
    for (const [k, v] of Object.entries(a?.models || {})) {
      const [date, model] = k.split('|');
      if (!apiDays.slice(-7).includes(date)) continue;
      const x = mods.get(model) || { model, name: claudeModelName(model), tokens: 0, cost: 0 };
      x.tokens += v.tokens;
      x.cost += v.cost;
      mods.set(model, x);
    }
    api = {
      at: a?.at || null, lastOkAt: a?.lastOkAt || null, error: a?.error || null, refreshedAt: a?.refreshedAt || null,
      today: rows[rows.length - 1], week: { tokens: rows.slice(-7).reduce((s, x) => s + x.tokens, 0), cost: round2(rows.slice(-7).reduce((s, x) => s + x.cost, 0)) },
      month: round2(monthCost), days: rows, models: [...mods.values()].sort((x, y) => y.cost - x.cost).map((x) => ({ ...x, cost: round2(x.cost) })),
    };
  }
  const s = claudeData.status;
  return {
    reporters: c.reporters.length,
    usage: c.reporters.filter((r) => r.usage).length, // reporters that count Claude Code's tokens
    today: span(days.get(today)), week: span(sum(list.slice(-7))), month: span(sum(list.filter((x) => x.date.startsWith(today.slice(0, 7))))),
    days: list.map((x) => ({ date: x.date, tokens: x.tokens, cost: round2(x.cost), sessions: x.sessions, active: x.active })),
    models: { today: byTokens(models.today), week: byTokens(models.week) },
    machines, limits, api,
    status: c.status.enabled ? (s ? { ...s, stale: !s.lastOkAt || now - s.lastOkAt > 3 * CLAUDE_STATUS_MS } : { at: null, error: null, indicator: null, text: null, components: [], incidents: [] }) : null,
    home: claudeHomeLayout(config.layout?.claude),
  };
}

// ---------------------------------------------------------------------------
// Climate (Admin → Devices → Climate sensors): temperature, humidity and thermostats, read only.
// Sources:
//   hue     a Philips Hue Bridge on the network: paired by pressing its link button; its motion
//           sensors give temperature, motion, light level and battery (also other Zigbee sensors
//           paired to it). HTTPS with the bridge's own certificate pinned when paired.
//   hass    Home Assistant: temperature and humidity sensors, motion, and climate entities
//           (thermostats: the temperature now, the one set, the mode and whether it heats)
//   shelly  Shelly H&T and other Shelly sensors: read over HTTP when awake (powered), and/or
//           pushed to its own secret URL (/climate/push/<token>) by the sensor's report URL or
//           webhook, as battery H&Ts sleep between readings
//   mqtt    an MQTT broker with Zigbee2MQTT: its device topics (<base>/<name>), kept connected
// Lookout never sets anything on them. Each sensor is "<source id>:<its id>"; its name, room,
// device and limits are set in config.climate.sensors. Temperatures are kept in °C.

const CLIMATE_TYPES = { hue: 'Philips Hue Bridge', hass: 'Home Assistant', shelly: 'Shelly', mqtt: 'MQTT (Zigbee2MQTT)' };
const MAX_CLIMATE_SOURCES = 20;
const MAX_CLIMATE_SENSORS = 300;
const CLIMATE_ID = /^[A-Za-z0-9_.:@/ -]{1,80}$/;
const climateReadings = new Map(); // source id -> { at, ok, error, items: Map(id -> reading), failingSince }
const climateHostOf = (s) => ({ id: s.id, type: `climate-${s.type}`, address: s.address || '', username: s.username || '', tlsMode: s.tlsMode || '', fingerprint: s.fingerprint || '', secret: s.secret });
const climateSecret = (s) => (s.secret ? decryptSecret(climateHostOf(s)) : null);
const climateKey = (sid, id) => `${sid}:${id}`;
const climateHist = (key) => `clim:${key.slice(0, 36)}:${crypto.createHash('sha1').update(key.slice(37)).digest('hex').slice(0, 10)}`;
const round1 = (v) => Math.round(v * 10) / 10;
const numOr = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

function normalizeClimate(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const sources = (Array.isArray(r.sources) ? r.sources : []).filter((s) => UUID.test(s?.id) && CLIMATE_TYPES[s.type]).slice(0, MAX_CLIMATE_SOURCES);
  const sensors = {};
  for (const [k, v] of Object.entries(r.sensors && typeof r.sensors === 'object' ? r.sensors : {}).slice(0, 2000)) if (/^[0-9a-f-]{36}:/.test(k) && v && typeof v === 'object') sensors[k] = v;
  return { sources, sensors, unit: r.unit === 'F' ? 'F' : 'C' };
}

function validateClimateSource(b, old = null) {
  const type = old ? old.type : b.type;
  if (!CLIMATE_TYPES[type]) throw new UserError('Choose what to read from');
  const out = { type, name: str(b.name, 48, 'Name') || CLIMATE_TYPES[type], address: '', username: '', tlsMode: 'verify', fingerprint: '', base: '', tls: false };
  if (type === 'hue') {
    out.address = str(b.address, 100, 'Bridge address', { required: true });
    if (!/^[A-Za-z0-9.-]{1,100}(:\d{1,5})?$/.test(out.address)) throw new UserError('Bridge address: an IP address like 192.168.1.20');
    out.tlsMode = 'pin';
    out.fingerprint = old && old.address === out.address ? old.fingerprint : ''; // pinned when paired
  }
  if (type === 'hass') {
    const u = parseServiceUrl(str(b.address, 300, 'Home Assistant address', { required: true }));
    out.address = u.href.replace(/\/$/, '');
    out.tlsMode = u.https && b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
  }
  if (type === 'shelly') {
    out.address = str(b.address, 100, 'Address');
    if (out.address && !/^[A-Za-z0-9.-]{1,100}(:\d{1,5})?$/.test(out.address)) throw new UserError('Address: an IP address like 192.168.1.30, or empty if it only pushes');
    out.username = out.address ? str(b.username, 64, 'User name') : '';
  }
  if (type === 'mqtt') {
    out.address = str(b.address, 100, 'Broker', { required: true });
    if (!/^[A-Za-z0-9.-]{1,100}(:\d{1,5})?$/.test(out.address)) throw new UserError('Broker: host or IP, with :port if not 1883 (8883 with TLS)');
    out.tls = b.tls === true;
    out.tlsMode = out.tls && b.tlsMode === 'pin' ? 'pin' : 'verify';
    out.fingerprint = out.tlsMode === 'pin' ? normalizeFingerprint(b.fingerprint) : '';
    out.username = str(b.username, 64, 'User name');
    out.base = str(b.base, 60, 'Base topic') || 'zigbee2mqtt';
    if (!/^[A-Za-z0-9_\-/]{1,60}$/.test(out.base) || out.base.endsWith('/')) throw new UserError('Base topic: like zigbee2mqtt');
  }
  return out;
}

function validateClimateSensor(b) {
  const lim = (v, name) => (v === null || v === undefined || v === '' ? null : num(v, -50, 120, name));
  const out = {
    name: str(b.name, 60, 'Name'),
    room: str(b.room, 40, 'Room'),
    deviceId: b.deviceId ? (config.devices.some((d) => d.id === b.deviceId) ? b.deviceId : (() => { throw new UserError('Choose a device'); })()) : null,
    hidden: b.hidden === true,
    min: lim(b.min, 'Too cold below'),
    max: lim(b.max, 'Too warm above'),
  };
  if (out.min !== null && out.max !== null && out.min >= out.max) throw new UserError('"Too cold below" must be lower than "too warm above"');
  return out;
}

// One reading, checked: what a source found about one sensor
function climateReading(x) {
  const t = numOr(x.temp);
  const h = numOr(x.humidity);
  const tgt = numOr(x.target);
  const pct = (v) => (v === null ? null : Math.max(0, Math.min(100, Math.round(v))));
  return {
    name: String(x.name || '').replace(/[\u0000-\u001f]/g, '').slice(0, 60),
    model: x.model ? String(x.model).replace(/[\u0000-\u001f]/g, '').slice(0, 60) : null,
    temp: t !== null && t > -60 && t < 150 ? round1(t) : null,
    humidity: h !== null && h >= 0 && h <= 100 ? round1(h) : null,
    battery: pct(numOr(x.battery)),
    motion: typeof x.motion === 'boolean' ? x.motion : null,
    lux: numOr(x.lux) !== null && numOr(x.lux) >= 0 ? Math.round(numOr(x.lux)) : null,
    target: tgt !== null && tgt > -60 && tgt < 150 ? round1(tgt) : null,
    mode: x.mode ? String(x.mode).slice(0, 20) : null,
    heating: typeof x.heating === 'boolean' ? x.heating : null,
    reachable: x.reachable !== false,
    at: Number.isFinite(x.at) && x.at > 0 ? Math.min(x.at, Date.now()) : Date.now(),
  };
}
// a temperature as the dashboard shows it (°C, or °F if chosen)
const climateTemp = (c) => (config.climate.unit === 'F' ? `${round1(c * 1.8 + 32)} °F` : `${c} °C`);
const hasClimate = (r) => r.temp !== null || r.humidity !== null || r.target !== null;

// --- Philips Hue (API v1) ---
async function hueRequest(s, method, p, body = null, pin = s.fingerprint) {
  const r = await connRequest({ url: `https://${s.address}`, tlsMode: 'pin', fingerprint: pin }, p, { method, body: body ? JSON.stringify(body) : null, full: true, timeoutMs: 8000 });
  if (r.status !== 200 || r.json === null) throw new UserError(`HTTP ${r.status}: is this a Hue Bridge?`);
  return r.json;
}
// The bridge's certificate, read from a handshake (nothing is sent), to pin it
function peerFingerprint(address) {
  const { host, port } = splitAddress(address.includes(':') ? address : `${address}:443`);
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, rejectUnauthorized: false, timeout: 8000 }, () => {
      const cert = sock.getPeerCertificate();
      sock.destroy();
      cert?.raw ? resolve(crypto.createHash('sha256').update(cert.raw).digest('hex')) : reject(new UserError('No certificate from the bridge'));
    });
    sock.on('error', (e) => reject(friendlyNetError(e)));
    sock.on('timeout', () => {
      sock.destroy();
      reject(new UserError('The bridge did not answer'));
    });
  });
}
// Pairing: asks the bridge for a key; it gives one within 30 s of its link button being pressed
async function huePair(s) {
  const pin = await peerFingerprint(s.address);
  const j = await hueRequest(s, 'POST', '/api', { devicetype: `homelab_lookout#${os.hostname().slice(0, 19)}` }, pin);
  const ans = Array.isArray(j) ? j[0] : null;
  if (ans?.error?.type === 101) return { waiting: true };
  if (!ans?.success?.username) throw new UserError(ans?.error?.description ? `The bridge says: ${ans.error.description}` : 'The bridge did not give a key');
  return { key: ans.success.username, fingerprint: pin };
}
async function collectHue(s) {
  const key = climateSecret(s);
  if (!key) throw new UserError('Not paired yet: press the link button on the bridge, then Pair');
  const j = await hueRequest(s, 'GET', `/api/${encodeURIComponent(key)}/sensors`);
  if (Array.isArray(j) && j[0]?.error) throw new UserError(j[0].error.type === 1 ? 'The bridge no longer knows this key: pair again' : `The bridge says: ${j[0].error.description}`);
  // the parts of one physical sensor share the start of their unique id (its Zigbee address)
  const groups = new Map();
  for (const [hid, x] of Object.entries(j || {})) {
    if (!/^(ZLL|ZHA)(Temperature|Presence|LightLevel|Humidity)$/.test(x?.type || '')) continue;
    const dev = String(x.uniqueid || hid).split('-')[0];
    const g = groups.get(dev) || { id: dev, parts: [] };
    g.parts.push(x);
    groups.set(dev, g);
  }
  const out = [];
  for (const g of groups.values()) {
    const part = (re) => g.parts.find((x) => re.test(x.type));
    const t = part(/Temperature$/);
    const pres = part(/Presence$/);
    const ll = part(/LightLevel$/);
    const hum = part(/Humidity$/);
    const at = Math.max(...g.parts.map((x) => Date.parse(`${x.state?.lastupdated}Z`)).filter(Number.isFinite), 0);
    const lux = typeof ll?.state?.lightlevel === 'number' ? 10 ** ((ll.state.lightlevel - 1) / 10000) : null;
    out.push({ id: g.id, name: (pres || t || g.parts[0]).name, model: (pres || t).productname || (pres || t).modelid, temp: typeof t?.state?.temperature === 'number' ? t.state.temperature / 100 : null, humidity: typeof hum?.state?.humidity === 'number' ? hum.state.humidity / 100 : null,
      motion: typeof pres?.state?.presence === 'boolean' ? pres.state.presence : null, lux, battery: g.parts.find((x) => typeof x.config?.battery === 'number')?.config.battery ?? null,
      reachable: !g.parts.some((x) => x.config?.reachable === false), at: at || Date.now() });
  }
  return out;
}

// --- Home Assistant: sensors grouped by their name (living_room_temperature + _humidity) ---
async function collectHassClimate(s) {
  const token = climateSecret(s);
  if (!token) throw new UserError('Add an access token');
  const r = await connRequest({ url: s.address, tlsMode: s.tlsMode, fingerprint: s.fingerprint }, '/api/states', { headers: { Authorization: `Bearer ${token}` }, full: true, timeoutMs: 10000, maxBytes: 16 << 20 });
  if (r.status === 401) throw new UserError('Home Assistant refused the token');
  if (r.status !== 200 || !Array.isArray(r.json)) throw new UserError(`HTTP ${r.status} from Home Assistant`);
  const groups = new Map();
  const group = (e, name) => {
    const g = groups.get(name) || { id: name, name: null, at: 0 };
    g.at = Math.max(g.at, Date.parse(e.last_updated) || 0);
    groups.set(name, g);
    return g;
  };
  const base = (id) => id.split('.')[1].replace(/_(temperature|temp|humidity|battery|battery_level|occupancy|motion|presence|illuminance|lux)$/, '');
  const pretty = (e, id) => String(e.attributes?.friendly_name || id).replace(/\s+(Temperature|Humidity|Battery|Occupancy|Motion|Presence|Illuminance)$/i, '');
  for (const e of r.json) {
    const id = String(e?.entity_id || '');
    const a = e?.attributes || {};
    const v = numOr(e?.state);
    if (id.startsWith('climate.')) {
      const g = group(e, base(id));
      const f = a.temperature_unit === '°F' || a.unit_of_measurement === '°F';
      const c = (x) => (x === null ? null : f ? (x - 32) / 1.8 : x);
      Object.assign(g, { name: g.name || a.friendly_name || id, temp: g.temp ?? c(numOr(a.current_temperature)), target: c(numOr(a.temperature)), mode: e.state, heating: a.hvac_action ? a.hvac_action === 'heating' : null, humidity: g.humidity ?? numOr(a.current_humidity), thermostat: true });
    } else if (id.startsWith('sensor.') && v !== null && ['temperature', 'humidity', 'battery', 'illuminance'].includes(a.device_class)) {
      const g = group(e, base(id));
      g.name ||= pretty(e, id);
      if (a.device_class === 'temperature') g.temp = a.unit_of_measurement === '°F' ? (v - 32) / 1.8 : v;
      if (a.device_class === 'humidity') g.humidity = v;
      if (a.device_class === 'battery') g.battery = v;
      if (a.device_class === 'illuminance') g.lux = v;
    } else if (id.startsWith('binary_sensor.') && ['motion', 'occupancy', 'presence'].includes(a.device_class)) {
      const g = group(e, base(id));
      g.name ||= pretty(e, id);
      g.motion = e.state === 'on';
    }
  }
  return [...groups.values()].filter((g) => g.temp != null || g.humidity != null || g.target != null).map((g) => ({ ...g, model: g.thermostat ? 'Thermostat' : null }));
}

// --- Shelly: H&T and sensors on add-ons, when awake ---
async function collectShellyClimate(s) {
  if (!s.address) return null; // only pushes
  const secret = climateSecret(s);
  const headers = secret ? { Authorization: `Basic ${Buffer.from(`${s.username || 'admin'}:${secret}`).toString('base64')}` } : {};
  const get = async (p) => {
    const r = await connRequest({ url: `http://${s.address}` }, p, { headers, full: true, timeoutMs: 6000 });
    if (r.status === 401) throw new UserError('The Shelly asks for a password');
    if (r.status !== 200 || !r.json) throw new UserError(`HTTP ${r.status}: is this a Shelly?`);
    return r.json;
  };
  const info = await get('/shelly');
  if ((Number(info.gen) || 1) >= 2) {
    const st = await get('/rpc/Shelly.GetStatus');
    const temps = Object.entries(st).filter(([k, v]) => /^temperature:\d+$/.test(k) && typeof v?.tC === 'number');
    const hum = Object.entries(st).find(([k]) => /^humidity:\d+$/.test(k))?.[1];
    if (!temps.length && !hum) throw new UserError('This Shelly has no temperature or humidity sensor');
    const battery = Object.entries(st).find(([k]) => /^devicepower:\d+$/.test(k))?.[1]?.battery?.percent ?? null;
    return temps.length > 1
      ? temps.map(([k, v], i) => ({ id: `${info.id || s.address}:${k}`, name: `${info.name || s.name} ${i + 1}`, model: info.model, temp: v.tC, humidity: i === 0 ? hum?.rh : null, battery }))
      : [{ id: info.id || s.address, name: info.name || s.name, model: info.model || info.app, temp: temps[0]?.[1].tC ?? null, humidity: hum?.rh ?? null, battery }];
  }
  const st = await get('/status');
  if (!st.tmp && !st.hum) throw new UserError('This Shelly has no temperature or humidity sensor');
  const c = st.tmp?.units === 'F' ? (st.tmp.value - 32) / 1.8 : st.tmp?.value ?? st.tmp?.tC;
  return [{ id: info.mac || s.address, name: s.name, model: info.type, temp: st.tmp?.is_valid === false ? null : c, humidity: st.hum?.value ?? null, battery: st.bat?.value ?? null }];
}

// GET or POST /climate/push/<token>?temp=21.5&hum=40&bat=90&id=…: a Shelly's report URL or
// webhook (Gen 1 H&T sends hum, temp and id; Gen 2 and newer webhooks can send ${ev.tC} and ${ev.rh})
function handleClimatePush(req, res, token, url) {
  const h = (t) => crypto.createHash('sha256').update(String(t)).digest();
  const s = config.climate.sources.find((x) => x.type === 'shelly' && x.pushToken && crypto.timingSafeEqual(h(x.pushToken), h(token)));
  if (!s) return sendError(res, 404, 'Not found');
  const q = url.searchParams;
  if (!['temp', 'tC', 'tF', 'hum', 'rh', 'bat'].some((k) => q.has(k))) return sendError(res, 400, 'Send temp, hum or both');
  const id = String(q.get('id') || 'sensor').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 60) || 'sensor';
  const st = climateReadings.get(s.id) || { at: 0, ok: true, error: null, items: new Map() };
  const prev = st.items.get(id) || { name: q.has('id') ? id : s.name }; // its own id (shellyht-…), renamed in Admin
  const n = (k) => (q.has(k) ? numOr(q.get(k)) : null);
  const temp = n('temp') ?? n('tC') ?? (n('tF') !== null ? (n('tF') - 32) / 1.8 : null);
  const next = climateReading({ ...prev, name: prev.name || s.name, temp: temp ?? prev.temp, humidity: n('hum') ?? n('rh') ?? prev.humidity, battery: n('bat') ?? prev.battery, at: Date.now() });
  if (!hasClimate(next)) return sendError(res, 400, 'Send temp, hum or both');
  st.items.set(id, next);
  st.at = Date.now();
  climateReadings.set(s.id, { ...st, pushedAt: Date.now() });
  climateRecord(s.id, id, next);
  alertsSoon();
  return sendJson(res, 200, { ok: true });
}

// --- MQTT 3.1.1 (only what reading Zigbee2MQTT needs: connect, subscribe, QoS 0 messages) ---
const mqttClients = new Map(); // source id -> { sock, stop, connected, error }
function mqttString(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]);
}
function mqttPacket(type, flags, body) {
  const len = [];
  let n = body.length;
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n) d |= 128;
    len.push(d);
  } while (n);
  return Buffer.concat([Buffer.from([(type << 4) | flags, ...len]), body]);
}
function startMqtt(s) {
  stopMqtt(s.id);
  const state = { stop: false, sock: null, connected: false, error: null, timer: null, ping: null, backoff: 2000 };
  mqttClients.set(s.id, state);
  const fail = (msg) => {
    const st = climateReadings.get(s.id) || { items: new Map(), at: 0 };
    climateReadings.set(s.id, { ...st, ok: false, error: msg, failingSince: st.failingSince || Date.now() });
  };
  const connect = () => {
    if (state.stop) return;
    const { host, port } = splitAddress(s.address.includes(':') ? s.address : `${s.address}:${s.tls ? 8883 : 1883}`);
    const sock = s.tls ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: s.tlsMode !== 'pin', minVersion: 'TLSv1.2' }) : net.connect({ host, port });
    state.sock = sock;
    let buf = Buffer.alloc(0);
    const password = climateSecret(s);
    sock.setTimeout(90000);
    sock.on(s.tls ? 'secureConnect' : 'connect', () => {
      if (s.tls && s.tlsMode === 'pin') {
        const cert = sock.getPeerCertificate();
        if (!cert?.raw || crypto.createHash('sha256').update(cert.raw).digest('hex') !== s.fingerprint) {
          fail('TLS fingerprint mismatch: nothing was sent');
          return sock.destroy();
        }
      }
      const flags = 0x02 | (s.username ? 0x80 : 0) | (s.username && password ? 0x40 : 0); // clean session
      const body = Buffer.concat([mqttString('MQTT'), Buffer.from([4, flags, 0, 60]), mqttString(`lookout-${crypto.randomBytes(4).toString('hex')}`),
        ...(s.username ? [mqttString(s.username)] : []), ...(s.username && password ? [mqttString(password)] : [])]);
      sock.write(mqttPacket(1, 0, body));
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 4 << 20) return sock.destroy();
      for (;;) {
        if (buf.length < 2) return;
        let len = 0;
        let mul = 1;
        let i = 1;
        for (; i < 5; i++) {
          if (i >= buf.length) return;
          len += (buf[i] & 127) * mul;
          mul *= 128;
          if (!(buf[i] & 128)) break;
        }
        const start = i + 1;
        if (buf.length < start + len) return;
        const type = buf[0] >> 4;
        const qos = (buf[0] >> 1) & 3;
        const body = buf.subarray(start, start + len);
        buf = buf.subarray(start + len);
        if (type === 2) { // CONNACK
          if (body[1] !== 0) {
            fail(body[1] === 4 || body[1] === 5 ? 'The broker refused the user name or password' : `The broker refused the connection (code ${body[1]})`);
            return sock.destroy();
          }
          state.connected = true;
          state.backoff = 2000;
          const st = climateReadings.get(s.id) || { items: new Map(), at: 0 };
          climateReadings.set(s.id, { ...st, ok: true, error: null, failingSince: null, at: Date.now() });
          sock.write(mqttPacket(8, 2, Buffer.concat([Buffer.from([0, 1]), mqttString(`${s.base}/+`), Buffer.from([0])])));
          clearInterval(state.ping);
          state.ping = setInterval(() => sock.write(mqttPacket(12, 0, Buffer.alloc(0))), 45000);
          state.ping.unref();
        } else if (type === 3) { // PUBLISH
          const tl = body.readUInt16BE(0);
          const topic = body.subarray(2, 2 + tl).toString('utf8');
          const payload = body.subarray(2 + tl + (qos ? 2 : 0)).toString('utf8');
          mqttMessage(s, topic, payload);
        }
      }
    });
    const closed = (e) => {
      clearInterval(state.ping);
      state.connected = false;
      if (state.stop) return;
      if (e) fail(friendlyNetError(e).message);
      else if (climateReadings.get(s.id)?.ok !== false) fail('The broker closed the connection');
      state.timer = setTimeout(connect, state.backoff);
      state.timer.unref();
      state.backoff = Math.min(state.backoff * 2, 5 * 60e3);
    };
    sock.on('error', (e) => closed(e));
    sock.on('timeout', () => sock.destroy());
    sock.on('close', () => !sock.errored && closed(null));
  };
  connect();
}
function stopMqtt(id) {
  const c = mqttClients.get(id);
  if (!c) return;
  c.stop = true;
  clearTimeout(c.timer);
  clearInterval(c.ping);
  c.sock?.destroy();
  mqttClients.delete(id);
}
// <base>/<device>: Zigbee2MQTT's JSON state of one device
function mqttMessage(s, topic, payload) {
  const name = topic.slice(s.base.length + 1);
  if (!name || name.includes('/') || name === 'bridge' || payload.length > 65536) return;
  let j;
  try {
    j = JSON.parse(payload);
  } catch {
    return;
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return;
  const id = name.replace(/[^A-Za-z0-9_.:@ -]/g, '_').slice(0, 80);
  const st = climateReadings.get(s.id) || { at: 0, ok: true, error: null, items: new Map() };
  const prev = st.items.get(id) || {};
  const pick = (...keys) => keys.map((k) => numOr(j[k])).find((v) => v !== null) ?? null;
  const reading = climateReading({
    ...prev, name,
    temp: pick('temperature', 'local_temperature') ?? prev.temp,
    humidity: pick('humidity') ?? prev.humidity,
    battery: pick('battery') ?? prev.battery,
    motion: typeof j.occupancy === 'boolean' ? j.occupancy : typeof j.presence === 'boolean' ? j.presence : prev.motion ?? null,
    lux: pick('illuminance_lux', 'illuminance') ?? prev.lux,
    target: pick('current_heating_setpoint', 'occupied_heating_setpoint') ?? prev.target,
    mode: typeof j.system_mode === 'string' ? j.system_mode : prev.mode,
    heating: typeof j.running_state === 'string' ? j.running_state === 'heat' : prev.heating ?? null,
    at: Date.now(),
  });
  if (!hasClimate(reading)) return;
  st.items.set(id, reading);
  climateReadings.set(s.id, { ...st, at: Date.now() });
  climateRecord(s.id, id, reading);
}

// history: temperature and humidity of each sensor, for the graphs
const climateLast = new Map();
function climateRecord(sid, id, r) {
  const key = climateKey(sid, id);
  const t = Date.now();
  if (t - (climateLast.get(key) || 0) < 50e3) return; // at most about once a minute
  climateLast.set(key, t);
  if (r.temp !== null) histRecord(`${climateHist(key)}:temp`, r.temp, t);
  if (r.humidity !== null) histRecord(`${climateHist(key)}:hum`, r.humidity, t);
}

const CLIMATE_POLL = { hue: collectHue, hass: collectHassClimate, shelly: collectShellyClimate };
async function pollClimate() {
  await Promise.all(config.climate.sources.filter((s) => CLIMATE_POLL[s.type]).map(async (s) => {
    const prev = climateReadings.get(s.id);
    try {
      const list = await CLIMATE_POLL[s.type](s);
      if (list === null) return; // a Shelly that only pushes
      const items = new Map(prev?.pushedAt ? prev.items : []);
      for (const x of list) {
        const id = String(x.id).replace(/[^A-Za-z0-9_.:@/ -]/g, '_').slice(0, 80);
        const r = climateReading(x);
        if (!hasClimate(r) && !(s.type === 'hue' && r.motion !== null)) continue;
        items.set(id, r);
        climateRecord(s.id, id, r);
      }
      climateReadings.set(s.id, { at: Date.now(), ok: true, error: null, items, failingSince: null, pushedAt: prev?.pushedAt });
    } catch (e) {
      climateReadings.set(s.id, { ...(prev || { items: new Map() }), at: Date.now(), ok: false, error: e.message, failingSince: prev?.failingSince || Date.now() });
    }
  }));
  alertsSoon();
}

let climateTimer = null;
function scheduleClimate() {
  clearInterval(climateTimer);
  for (const id of [...mqttClients.keys()]) if (!config.climate.sources.some((s) => s.id === id && s.type === 'mqtt')) stopMqtt(id);
  for (const s of config.climate.sources) if (s.type === 'mqtt') startMqtt(s);
  for (const id of [...climateReadings.keys()]) if (!config.climate.sources.some((s) => s.id === id)) climateReadings.delete(id);
  if (!config.climate.sources.some((s) => CLIMATE_POLL[s.type])) return;
  pollClimate();
  climateTimer = setInterval(pollClimate, Math.max(30, config.settings.dashboard.refreshSeconds) * 1000);
  climateTimer.unref();
}

// For pages: every sensor that isn't hidden, with its settings and whether it is up to date
const CLIMATE_STALE_MS = 2 * 3600e3;
function climateSensors({ hidden = false } = {}) {
  const out = [];
  for (const s of config.climate.sources) {
    const st = climateReadings.get(s.id);
    for (const [id, r] of st?.items || []) {
      const key = climateKey(s.id, id);
      const set = config.climate.sensors[key] || {};
      if (set.hidden && !hidden) continue;
      out.push({ key, hist: climateHist(key), source: s.type, sourceName: s.name, ...r, name: set.name || r.name || id, customName: Boolean(set.name), room: set.room || '', deviceId: set.deviceId || null, hidden: Boolean(set.hidden), min: set.min ?? null, max: set.max ?? null, stale: Date.now() - r.at > CLIMATE_STALE_MS });
      if (out.length >= MAX_CLIMATE_SENSORS) return out;
    }
  }
  return out.sort((a, b) => (a.room || '￿').localeCompare(b.room || '￿') || a.name.localeCompare(b.name));
}
function climateSummary() {
  if (!config.climate.sources.length) return null;
  return {
    unit: config.climate.unit,
    sensors: climateSensors(),
    sources: config.climate.sources.map((s) => {
      const st = climateReadings.get(s.id);
      return { id: s.id, name: s.name, type: s.type, ok: st ? st.ok !== false : null, error: st?.ok === false ? st.error : null, at: st?.at || null };
    }),
  };
}

function climateAdminState(req) {
  const base = linkBase();
  return {
    unit: config.climate.unit,
    types: CLIMATE_TYPES,
    sources: config.climate.sources.map((s) => {
      const st = climateReadings.get(s.id);
      return { id: s.id, type: s.type, name: s.name, address: s.address, username: s.username, tls: s.tls, tlsMode: s.tlsMode, fingerprint: s.type === 'hue' ? null : s.fingerprint, base: s.base, hasSecret: Boolean(s.secret), paired: s.type === 'hue' ? Boolean(s.secret) : null,
        pushUrl: s.type === 'shelly' && s.pushToken ? `${base}/climate/push/${s.pushToken}` : null,
        ok: st ? st.ok !== false : null, error: st?.ok === false ? st.error : null, at: st?.at || null, count: st?.items?.size || 0 };
    }),
    sensors: climateSensors({ hidden: true }),
    devices: config.devices.filter((d) => !d.hidden).map((d) => ({ id: d.id, name: d.name })),
  };
}

// ---------------------------------------------------------------------------
// Find devices (Admin → Devices): a scan of private networks you choose, started by hand only.
// Each address gets a quick TCP knock on the ports homelab gear uses; what answers gets one plain
// web request (no login is ever tried) to recognise it. The result suggests a device connection or
// a service card; nothing is added by itself. One scan at a time, at most 1024 addresses.

const https = require('node:https');
// tests: other ports (DISCOVER_PORTS), each standing in for a real one (DISCOVER_ROLES=18484:2375,…), and 127.0.0.1
const DISCOVER_ROLES = Object.fromEntries(String(process.env.DISCOVER_ROLES || '').split(',').filter(Boolean).map((x) => x.split(':').map(Number)));
const DISCOVER_PORTS = process.env.DISCOVER_PORTS ? process.env.DISCOVER_PORTS.split(',').map(Number) : [22, 80, 81, 443, 2283, 2375, 3000, 3001, 3493, 5000, 5001, 5055, 6767, 7878, 8000, 8006, 8007, 8080, 8096, 8123, 8686, 8989, 9000, 9090, 9443, 9696, 32400];
const DISCOVER_MAX = 1024;
let discovery = { running: false, startedAt: null, finishedAt: null, networks: [], total: 0, done: 0, found: [], error: null };

// a private IPv4 range, at most /22
function parseScanRange(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(String(s).trim());
  if (!m || m.slice(1, 5).some((x) => Number(x) > 255)) throw new UserError(`${String(s).slice(0, 40)}: an address range like 192.168.1.0/24`);
  const bits = m[5] === undefined ? 32 : Number(m[5]);
  if (bits < 22 || bits > 32) throw new UserError(`${s}: at most /22 (1024 addresses)`);
  const ip = m.slice(1, 5).map(Number);
  const n = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0;
  const isPrivate = (process.env.DISCOVER_LOOPBACK === '1' && ip[0] === 127) || ip[0] === 10 || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 192 && ip[1] === 168) || (ip[0] === 100 && ip[1] >= 64 && ip[1] <= 127);
  if (!isPrivate) throw new UserError(`${s}: only private networks (10.x, 172.16–31.x, 192.168.x, 100.64–127.x)`);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  const base = (n & mask) >>> 0;
  const size = 2 ** (32 - bits);
  const out = [];
  for (let i = 0; i < size; i++) {
    if (size > 2 && (i === 0 || i === size - 1)) continue; // network and broadcast
    const v = (base + i) >>> 0;
    out.push(`${v >>> 24}.${(v >> 16) & 255}.${(v >> 8) & 255}.${v & 255}`);
  }
  return { cidr: `${base >>> 24}.${(base >> 16) & 255}.${(base >> 8) & 255}.${base & 255}/${bits}`, ips: out };
}

// This server's own IPv4 addresses. Reading the network cards needs netlink, which a hardened
// systemd unit (RestrictAddressFamilies) may not allow: then the address it listens on, if any.
function localIPv4s() {
  try {
    return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal);
  } catch {
    return net.isIPv4(HOST) && !HOST.startsWith('127.') && HOST !== '0.0.0.0' ? [{ address: HOST, family: 'IPv4', internal: false }] : [];
  }
}

// this server's own private networks, as /24s
function defaultScanRanges() {
  const out = new Set();
  for (const list of [localIPv4s()]) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      try {
        out.add(parseScanRange(`${a.address.split('.').slice(0, 3).join('.')}.0/24`).cidr);
      } catch {
        /* not private */
      }
    }
  }
  return [...out];
}

function knock(ip, port, ms = 700) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(ms, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

// One GET, certificate not checked (it only reads a public page), at most 96 kB
function peek(ip, port, pathname, useTls) {
  return new Promise((resolve) => {
    const mod = useTls ? https : http;
    const rq = mod.request({ host: ip, port, path: pathname, method: 'GET', timeout: 2500, rejectUnauthorized: false, headers: { 'User-Agent': 'homelab-lookout-discovery', Accept: '*/*' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
        if (body.length > 96 * 1024) res.destroy();
      });
      const end = () => resolve({ status: res.statusCode, headers: res.headers, body: body.slice(0, 96 * 1024) });
      res.on('end', end);
      res.on('close', end);
    });
    rq.on('timeout', () => rq.destroy());
    rq.on('error', () => resolve(null));
    rq.end();
  });
}

function nutUps(ip, port = 3493) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: ip, port });
    let data = '';
    const done = () => {
      sock.destroy();
      const names = [...data.matchAll(/^UPS (\S+) /gm)].map((x) => x[1]);
      resolve(names);
    };
    sock.setTimeout(1500, done);
    sock.once('connect', () => sock.write('LIST UPS\n'));
    sock.on('data', (c) => {
      data += c;
      if (/END LIST UPS/.test(data) || data.length > 4096) done();
    });
    sock.once('error', done);
  });
}

const titleOf = (b) => (/<title[^>]*>([^<]{0,120})/i.exec(b || '') || [])[1]?.trim() || '';
// web apps recognised by their page: [pattern, kind, type, label]
const WEB_SIGNS = [
  [/(?:\bProxmox Virtual Environment\b)/, 'device', 'proxmox', 'Proxmox VE'],
  [/(?:\bProxmox Backup Server\b)/, 'other', null, 'Proxmox Backup Server'],
  [/(?:\bTrueNAS\b)/, 'device', 'truenas', 'TrueNAS'],
  [/(?:\bUniFi OS\b|\bUniFi Network\b|\bUniFi Console\b)/, 'device', 'unifi', 'UniFi console'],
  [/(?:\bOmada\b)/, 'device', 'omada', 'Omada controller'],
  [/(?:\biDRAC\b)/, 'device', 'idrac', 'Dell iDRAC'],
  [/(?:\biLO\b|\bIntegrated Lights-Out\b)/, 'device', 'idrac', 'HPE iLO'],
  [/(?:\bXClarity\b)/, 'device', 'idrac', 'Lenovo XClarity'],
  [/(?:\bSynology\b|\bDiskStation\b|\bDSM\b)/, 'device', 'synology', 'Synology DSM'],
  [/(?:\bQNAP\b|\bQTS\b)/, 'device', 'snmp', 'QNAP'],
  [/(?:\bPortainer\b)/, 'service', 'portainer', 'Portainer'],
  [/(?:\bHome Assistant\b)/, 'service', 'homeassistant', 'Home Assistant'],
  [/(?:\bPi-hole\b)/, 'service', 'pihole', 'Pi-hole'],
  [/(?:\bAdGuard Home\b)/, 'service', 'adguard', 'AdGuard Home'],
  [/(?:\bNginx Proxy Manager\b)/, 'service', 'npm', 'Nginx Proxy Manager'],
  [/(?:\bNextcloud\b)/, 'service', 'nextcloud', 'Nextcloud'],
  [/(?:\bImmich\b)/, 'service', 'immich', 'Immich'],
  [/(?:\bPaperless\b)/, 'service', 'paperless', 'Paperless-ngx'],
  [/(?:\bUptime Kuma\b)/, 'service', 'uptimekuma', 'Uptime Kuma'],
  [/(?:\bGrafana\b)/, 'service', 'grafana', 'Grafana'],
  [/(?:\bPrometheus\b)/, 'service', 'prometheus', 'Prometheus'],
  [/(?:\bauthentik\b)/, 'service', 'authentik', 'authentik'],
  [/(?:\bSonarr\b)/, 'service', 'sonarr', 'Sonarr'],
  [/(?:\bRadarr\b)/, 'service', 'radarr', 'Radarr'],
  [/(?:\bLidarr\b)/, 'service', 'lidarr', 'Lidarr'],
  [/(?:\bProwlarr\b)/, 'service', 'prowlarr', 'Prowlarr'],
  [/(?:\bBazarr\b)/, 'service', 'bazarr', 'Bazarr'],
  [/(?:\bOverseerr\b|\bJellyseerr\b|\bSeerr\b)/, 'service', 'overseerr', 'Overseerr'],
  [/(?:\bqBittorrent\b)/, 'service', 'qbittorrent', 'qBittorrent'],
  [/(?:\bTransmission\b)/, 'service', 'transmission', 'Transmission'],
  [/(?:\bSABnzbd\b)/, 'service', 'sabnzbd', 'SABnzbd'],
  [/(?:\bTautulli\b)/, 'service', 'tautulli', 'Tautulli'],
  [/(?:\bTraefik\b)/, 'service', 'traefik', 'Traefik'],
  [/(?:\bSpeedtest Tracker\b)/, 'service', 'speedtest', 'Speedtest Tracker'],
  [/(?:\bJellyfin\b)/, 'service', 'jellyfin', 'Jellyfin'],
  [/(?:\bEmby\b)/, 'service', 'emby', 'Emby'],
  [/(?:\bPlex\b)/, 'service', 'plex', 'Plex'],
];

// What answers on one open port: [{ kind, type, label, url, port, detail }]
async function identify(ip, realPort) {
  const port = realPort;
  const role = DISCOVER_ROLES[realPort] || realPort; // what the port is (the same, outside the tests)
  const tlsFirst = [443, 5001, 8006, 8007, 8443, 9443].includes(role);
  const url = (t, pth = '/') => `${t ? 'https' : 'http'}://${ip}${(t && port === 443) || (!t && port === 80) ? '' : `:${port}`}${pth === '/' ? '' : pth}`;
  const out = [];
  if (role === 22) return [{ kind: 'other', type: null, label: 'SSH', port }];
  if (role === 3493) {
    const ups = await nutUps(ip, port);
    return [{ kind: 'device', type: 'nut', label: ups.length ? `NUT UPS ${ups.join(', ')}` : 'NUT server', address: `${ip}:${port}`, ups: ups[0] || null, port }];
  }
  if (role === 2375) {
    const r = await peek(ip, port, '/version', false);
    if (r && /ApiVersion/.test(r.body)) return [{ kind: 'device', type: 'docker', label: `Docker API${/"Version":"([\d.]+)"/.exec(r.body) ? ` ${/"Version":"([\d.]+)"/.exec(r.body)[1]}` : ''}`, address: `${ip}:${port}`, port }];
    if (r) return [{ kind: 'device', type: 'docker', label: 'Docker socket proxy (containers not allowed yet)', address: `${ip}:${port}`, port }];
    return [];
  }
  // a smart plug answers a small JSON page
  if (role === 80) {
    const sh = await peek(ip, port, '/shelly', false);
    if (sh?.status === 200 && /"(mac|type|model|gen)"/.test(sh.body)) {
      let j = {};
      try {
        j = JSON.parse(sh.body);
      } catch {}
      return [{ kind: 'device', type: 'shelly', label: `Shelly ${j.model || j.type || 'plug'}`, address: port === 80 ? ip : `${ip}:${port}`, port }];
    }
  }
  if (role === 8096) {
    const r = await peek(ip, port, '/System/Info/Public', false);
    if (r && /"ProductName"\s*:\s*"(Jellyfin|Emby)/.test(r.body)) {
      const emby = /Emby/.test(r.body);
      return [{ kind: 'service', type: emby ? 'emby' : 'jellyfin', label: emby ? 'Emby' : 'Jellyfin', url: url(false), port, name: (/"ServerName"\s*:\s*"([^"]{1,60})"/.exec(r.body) || [])[1] || null }];
    }
  }
  if (role === 32400) {
    const r = await peek(ip, port, '/identity', false);
    if (r && /MediaContainer/.test(r.body)) return [{ kind: 'service', type: 'plex', label: 'Plex', url: url(false), port }];
  }
  let page = await peek(ip, port, '/', tlsFirst);
  let useTls = tlsFirst;
  if (!page || (page.status >= 400 && !titleOf(page.body))) {
    const other = await peek(ip, port, '/', !tlsFirst);
    if (other) {
      page = other;
      useTls = !tlsFirst;
    }
  }
  if (!page) return [];
  if (/plain HTTP request was sent to HTTPS port/i.test(page.body)) return [{ kind: 'other', type: null, label: 'HTTPS web server (answers by host name only)', port }];
  // follow its redirects to the app's own page (a login page often carries the name): same address only
  const pages = [page];
  for (let hop = 0, cur = page; hop < 3 && cur.status >= 300 && cur.status < 400 && cur.headers.location; hop++) {
    let next = null;
    try {
      const u = new URL(cur.headers.location, `${useTls ? 'https' : 'http'}://${ip}:${port}/`);
      if (u.hostname !== ip || Number(u.port || (u.protocol === 'https:' ? 443 : 80)) !== port) break;
      useTls = u.protocol === 'https:';
      next = await peek(ip, port, `${u.pathname}${u.search}`.slice(0, 300), useTls);
    } catch {
      break;
    }
    if (!next) break;
    pages.push(next);
    cur = next;
  }
  const titles = pages.map((x) => titleOf(x.body)).filter(Boolean).join(' ');
  const servers = pages.map((x) => x.headers.server || '').join(' ');
  // the readable text only: styles and scripts name fonts and libraries ("IBM Plex Sans")
  const bodies = pages.map((x) => x.body.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').slice(0, 6000)).join(' ');
  if (/Tasmota/i.test(`${titles} ${bodies}`)) return [{ kind: 'device', type: 'tasmota', label: 'Tasmota plug', address: port === 80 ? ip : `${ip}:${port}`, port }];
  const push = ([, kind, type, label]) => {
    if (kind === 'device') out.push({ kind, type, label, address: port === 443 ? ip : `${ip}:${port}`, url: url(useTls), port });
    else out.push({ kind, type, label, url: url(useTls), port });
  };
  // 1. the title (and server name): a page's text may mention other apps (Seerr's sign-in offers Jellyfin)
  const byTitle = WEB_SIGNS.find(([re]) => re.test(`${titles} ${servers}`));
  if (byTitle) push(byTitle);
  // 2. apps whose page names nothing: their own small API says what they are
  if (!out.length) {
    const ver = await peek(ip, port, '/api/versions', useTls);
    if (ver?.status === 200 && /^\s*\[\s*"v\d/.test(ver.body)) push([null, 'device', 'truenas', 'TrueNAS']);
  }
  if (!out.length) {
    const st = await peek(ip, port, '/api/v1/status', useTls);
    if (st?.status === 200 && /"commitTag"/.test(st.body)) push([null, 'service', 'overseerr', 'Seerr (Overseerr, Jellyseerr)']);
  }
  // 3. the page's readable text
  if (!out.length) {
    const byText = WEB_SIGNS.find(([re]) => re.test(bodies));
    if (byText) push(byText);
  }
  // a management controller: Redfish answers on https whatever the page says
  if (!out.length && useTls) {
    const rf = await peek(ip, port, '/redfish/v1', true);
    if (rf && /RedfishVersion/.test(rf.body)) out.push({ kind: 'device', type: 'idrac', label: `Redfish (${(/"Vendor"\s*:\s*"([^"]{1,30})"/.exec(rf.body) || [])[1] || 'BMC'})`, address: port === 443 ? ip : `${ip}:${port}`, url: url(true), port });
  }
  if (!out.length) out.push({ kind: 'other', type: null, label: titles ? `Web page "${titles.slice(0, 60)}"` : 'Web page', url: url(useTls), port });
  return out;
}

// What the dashboard already has at an address
function knownAt(ip) {
  const hostOf = (a) => {
    try {
      return /^https?:\/\//.test(a) ? new URL(a).hostname : splitAddress(a).host;
    } catch {
      return null;
    }
  };
  const hosts = config.hosts.filter((h) => hostOf(h.address) === ip).map((h) => ({ type: h.type, device: config.devices.find((d) => d.id === h.deviceId)?.name || h.name }));
  const services = config.services.filter((x) => x.connection?.url && hostOf(x.connection.url) === ip || x.monitor?.host === ip).map((x) => ({ name: x.name, type: x.integration?.type || null, port: x.connection?.url ? Number(new URL(x.connection.url).port) || (x.connection.url.startsWith('https') ? 443 : 80) : null }));
  return { hosts, services };
}

// A name for an address: a device the dashboard already knows (UniFi), else reverse DNS
async function nameOf(ip) {
  for (const h of config.hosts.filter((x) => x.type === 'unifi')) {
    const d = results.get(h.id)?.data?.devices?.find((x) => x.ip === ip);
    if (d?.name) return d.name;
  }
  try {
    const names = await Promise.race([dns.promises.reverse(ip), new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), 1500))]);
    return names[0] || null;
  } catch {
    return null;
  }
}

async function runDiscovery(ranges) {
  const ips = [...new Set(ranges.flatMap((r) => r.ips))];
  discovery = { running: true, startedAt: Date.now(), finishedAt: null, networks: ranges.map((r) => r.cidr), total: ips.length, done: 0, found: [], error: null };
  const queue = [...ips];
  const worker = async () => {
    for (let ip = queue.shift(); ip; ip = queue.shift()) {
      try {
        const open = [];
        for (let i = 0; i < DISCOVER_PORTS.length; i += 9) {
          const part = DISCOVER_PORTS.slice(i, i + 9);
          const res = await Promise.all(part.map((p) => knock(ip, p)));
          part.forEach((p, k) => res[k] && open.push(p));
        }
        if (open.length) {
          const all = (await Promise.all(open.map((p) => identify(ip, p).catch(() => [])))).flat();
          // the same app on two ports (TrueNAS on 80 and 443): once, the https one
          const what = all.filter((w, i) => !w.type || !all.some((o, j) => j !== i && o.type === w.type && o.kind === w.kind && ((o.url || '').startsWith('https') && !(w.url || '').startsWith('https') || (j < i && (o.url || '').startsWith('https') === (w.url || '').startsWith('https')))));
          discovery.found.push({ ip, name: await nameOf(ip), ports: open, what, known: knownAt(ip) });
        }
      } catch {
        /* one address failing doesn't stop the scan */
      }
      discovery.done++;
    }
  };
  try {
    await Promise.all(Array.from({ length: 24 }, worker));
  } catch (e) {
    discovery.error = e.message;
  }
  const order = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  discovery.found.sort((a, b) => order(a.ip) - order(b.ip));
  discovery.running = false;
  discovery.finishedAt = Date.now();
  event('devices', `Network scan of ${discovery.networks.join(', ')}: ${discovery.found.length} address${discovery.found.length === 1 ? '' : 'es'} answered`);
}

// ---------------------------------------------------------------------------
// Startup

function validateBindHost() {
  if (!net.isIP(HOST) && HOST !== 'localhost') fatal('HOST must be an IP address (loopback or private)');
  const h = HOST === 'localhost' ? '127.0.0.1' : HOST;
  if (h === '0.0.0.0' || h === '::' || /^0+(\.0+){3}$/.test(h)) fatal('Refusing to listen on all interfaces; set HOST to 127.0.0.1 or the internal IP');
  const privateV4 = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./];
  const ok = net.isIPv4(h) ? privateV4.some((r) => r.test(h)) : h === '::1' || /^f[cd]/i.test(h) || /^fe80:/i.test(h);
  if (!ok) fatal(`HOST ${HOST} is not a loopback/private address`);
}

let pipedInput = '';
function readPasswordFromTty(prompt) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    if (!stdin.isTTY) {
      const tryLine = () => {
        const i = pipedInput.indexOf('\n');
        if (i === -1) return false;
        const line = pipedInput.slice(0, i).replace(/\r$/, '');
        pipedInput = pipedInput.slice(i + 1);
        stdin.off('data', onData);
        stdin.pause();
        process.stdout.write('\n');
        resolve(line);
        return true;
      };
      const onData = (d) => {
        pipedInput += d;
        tryLine();
      };
      if (tryLine()) return;
      stdin.setEncoding('utf8');
      stdin.on('data', onData);
      stdin.resume();
      return;
    }
    let pw = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(pw);
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') pw = pw.slice(0, -1);
        else pw += c;
      }
    };
    stdin.on('data', onData);
  });
}

// The first admin account, made in the browser: only with the one-time code from the server's log,
// which changes on every start and is gone once the account exists
let setupCode = null;
function newSetupCode() {
  const abc = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
  const c = Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
  return `${c.slice(0, 5)}-${c.slice(5)}`;
}
const setupNorm = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);

async function handleSetup(req, res) {
  if (readAdmin() || !setupCode) return sendError(res, 404, 'The admin account already exists: sign in instead');
  const ip = clientIp(req) || '?';
  const wait = Math.max(lockRemaining('ip:' + ip), lockRemaining('global'));
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return sendError(res, 429, `Too many failed attempts. Try again in ${wait} s.`);
  }
  const body = await readBody(req);
  const given = crypto.createHash('sha256').update(setupNorm(body.code)).digest();
  if (!crypto.timingSafeEqual(given, crypto.createHash('sha256').update(setupNorm(setupCode)).digest())) {
    registerFailure('ip:' + ip, 5);
    registerFailure('global', 20);
    event('sign-in', `Wrong setup code from ${ip}`);
    await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(400)));
    return sendError(res, 401, CONTAINER ? 'Wrong setup code. It is in the container\'s log (Portainer: the container → Logs; or docker logs lookout) and changes on every restart.' : 'Wrong setup code. It is in the service\'s log (journalctl -u homelab-dashboard) and changes on every restart.');
  }
  const username = String(body.username ?? '').trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) throw new UserError('User name: letters, digits, . _ and - only');
  const pw = typeof body.password === 'string' ? body.password : '';
  const problem = passwordProblem(pw);
  if (problem) throw new UserError(problem);
  if (body.password2 !== pw) throw new UserError('The passwords do not match');
  const hash = await hashPassword(pw);
  if (readAdmin() || !setupCode) return sendError(res, 409, 'The admin account was just made elsewhere: sign in instead');
  writeJsonAtomic(ADMIN_FILE, { username, hash, changedAt: Date.now() });
  setupCode = null;
  loginFailures.delete('ip:' + ip);
  createSession(req, res, username, { keep: false });
  const ctx = requestCtx.getStore();
  if (ctx) ctx.user = username;
  event('sign-in', `Admin account "${username}" made on the setup page from ${ip}`);
  return sendJson(res, 200, { ok: true });
}

async function cliSetAdmin(username) {
  ensureDataDir();
  username = (username || 'admin').trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(username)) fatal('Username may only contain letters, digits, . _ -');
  const pw = await readPasswordFromTty(`New password for ${username}: `);
  const problem = passwordProblem(pw);
  if (problem) fatal(problem);
  const again = await readPasswordFromTty('Repeat password: ');
  if (again !== pw) fatal('Passwords do not match');
  writeJsonAtomic(ADMIN_FILE, { username, hash: await hashPassword(pw), changedAt: Date.now() });
  console.log(`Admin account "${username}" saved in ${ADMIN_FILE}. Restart the service to end existing sessions and remembered devices.`);
}

// ---------------------------------------------------------------------------
// Metrics export: /metrics for Prometheus (and so Grafana), /metrics.json for Home Assistant's REST
// sensors. Read-only, with a token made in Admin (only its hash is stored) that works only from the
// addresses entered with it. Values carry names and kinds, never addresses or anything secret.

const MAX_METRICS_TOKENS = 20;
const metricsUse = new Map(); // token id -> { at, ip } (since the dashboard started)

function validateMetricsToken(b) {
  const name = str(b.name, 48, 'Name', { required: true });
  const list = (Array.isArray(b.allow) ? b.allow : String(b.allow ?? '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) throw new UserError('Enter the addresses it may be used from, like 192.168.1.30 (Prometheus) or 192.168.1.0/24');
  if (list.length > 20) throw new UserError('At most 20 addresses');
  for (const x of list) {
    const [base, bits] = x.split('/');
    const okBits = bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (net.isIPv6(base) ? 128 : 32) && Number(bits) >= (net.isIPv6(base) ? 48 : 8));
    if (!net.isIP(base) || !okBits) throw new UserError(`${x.slice(0, 60)} is not an IP address or a range like 192.168.1.0/24`);
  }
  return { name, allow: [...new Set(list)] };
}

function publicMetricsToken(t) {
  const use = metricsUse.get(t.id);
  return { id: t.id, name: t.name, allow: t.allow, createdAt: t.createdAt, usedAt: use?.at || null, usedFrom: use?.ip || null };
}

// The token in `Authorization: Bearer <id>.<token>`, from one of its addresses. Answers and returns
// null when it isn't.
async function metricsAuth(req, res) {
  const ip = clientIp(req) || '';
  const fail = async (code, msg) => {
    await new Promise((r) => setTimeout(r, 300));
    sendError(res, code, msg);
    return null;
  };
  // an address no token may be used from learns nothing about the tokens
  if (!config.metricsTokens.some((t) => ipInList(ip, t.allow))) return fail(403, 'Metrics are not available from this address; add it to the token in Admin → Server → Metrics');
  const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization || ''));
  const t = m && config.metricsTokens.find((x) => x.id === m[1]);
  const ok = t && crypto.timingSafeEqual(Buffer.from(agentTokenHash(m[2]), 'hex'), Buffer.from(t.tokenHash, 'hex'));
  if (!ok) return fail(401, 'Unknown or wrong metrics token');
  if (!ipInList(ip, t.allow)) return fail(403, 'Metrics are not available from this address; add it to the token in Admin → Server → Metrics');
  metricsUse.set(t.id, { at: Date.now(), ip });
  return t;
}

// Prometheus text format: families with HELP and TYPE, values with labels
function metricsWriter() {
  const fams = new Map();
  const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
  const put = (name, help, labels, v, type = 'gauge') => {
    if (v === true || v === false) v = v ? 1 : 0;
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    if (!fams.has(name)) fams.set(name, { help, type, lines: [] });
    const l = Object.entries(labels || {}).filter(([, x]) => x !== null && x !== undefined && x !== '');
    fams.get(name).lines.push(`${name}${l.length ? `{${l.map(([k, x]) => `${k}="${esc(x)}"`).join(',')}}` : ''} ${Number.isInteger(v) ? v : Math.round(v * 1e4) / 1e4}`);
  };
  const text = () => [...fams].map(([n, f]) => `# HELP ${n} ${f.help}\n# TYPE ${n} ${f.type}\n${f.lines.join('\n')}`).join('\n') + '\n';
  return { put, text };
}

const ratio = (x) => (typeof x === 'number' ? x : null);
const healthy = (h) => (h ? (h === 'OK' ? 1 : 0) : null);

function metricsText() {
  const { put, text } = metricsWriter();
  const version = runtimeInfo().version?.commit || 'dev';
  put('lookout_info', 'This Homelab Lookout (always 1)', { version }, 1);
  const devName = (id) => config.devices.find((d) => d.id === id)?.name || null;

  // devices and their connections
  for (const d of config.devices.filter((x) => !x.hidden)) {
    const hosts = deviceHosts(d);
    const agents = config.agents.filter((a) => a.deviceId === d.id && !a.guest && !a.removedAt);
    const states = [...hosts.map((h) => results.get(h.id)).filter(Boolean).map((r) => r.ok), ...agents.map((a) => agentState(a).ok)];
    if (states.length) put('lookout_device_up', 'Whether the device answers (1) on any of its connections', { device: d.name, kind: d.kind }, states.some(Boolean));
    for (const h of hosts) {
      const r = results.get(h.id);
      if (!r) continue;
      const L = { device: d.name, connection: h.type };
      put('lookout_connection_up', 'Whether the connection answered at the last poll', L, r.ok);
      if (r.lastOkAt) put('lookout_connection_last_ok_timestamp_seconds', 'When the connection last answered', L, Math.round(r.lastOkAt / 1000));
      if (r.data) hostMetrics(put, d, h, r.data);
    }
  }

  // power and energy
  const ps = powerSummary();
  put('lookout_power_watts_total', 'Power drawn now by everything measured (plus estimates, if switched on)', {}, ps.watts);
  for (const [period, u] of Object.entries({ today: ps.usage.today, month: ps.usage.month, year: ps.usage.year })) {
    put('lookout_energy_kwh', 'Energy used in the period so far', { period }, u.kwh);
    put('lookout_energy_cost', 'What the energy cost in the period so far, in kroner', { period, currency: 'NOK' }, u.cost);
  }
  if (ps.priceNow) put('lookout_electricity_price_per_kwh', 'The electricity price now, all in, in kroner per kWh', { currency: 'NOK' }, ps.priceNow.total / 100);

  // services
  for (const s of config.services.filter((x) => !x.hidden)) {
    const c = serviceResults.get(s.id)?.check;
    if (!c) continue;
    const L = { service: s.name };
    put('lookout_service_up', 'Whether the service answers', L, c.up);
    if (c.ms != null) put('lookout_service_response_seconds', 'How long the last check took', L, c.ms / 1000);
    if (typeof c.cert === 'number') put('lookout_service_certificate_expiry_timestamp_seconds', 'When the service\'s certificate expires', L, Math.round((c.cert > 1e12 ? c.cert / 1000 : c.cert)));
  }

  // problems now, and check-ins
  const att = attentionList();
  for (const sev of ['critical', 'warning']) put('lookout_problems', 'Problems now (as under Needs you), by severity', { severity: sev }, att.filter((a) => a.severity === sev).length);
  put('lookout_problems_muted', 'Problems now that are muted, behind another outage or in maintenance', {}, att.filter((a) => a.muted || a.behind || a.maintenance).length);
  for (const c of config.checkins) {
    const st = checkinStatus(c);
    put('lookout_checkin_up', 'Whether the check-in came in on time (1), late or missed (0)', { checkin: c.name, device: devName(c.deviceId) }, st.state === 'up' ? 1 : st.state === 'new' ? null : 0);
    if (st.last) put('lookout_checkin_last_timestamp_seconds', 'When the check-in last came in', { checkin: c.name }, Math.round(st.last / 1000));
  }

  // Linux agents
  for (const a of config.agents.filter((x) => !x.removedAt)) {
    const st = agentState(a);
    const L = { agent: a.name, device: a.guest ? null : devName(a.deviceId) };
    put('lookout_agent_up', 'Whether the agent reported recently', L, st.ok);
    const x = st.ok ? st.data : null;
    if (!x) continue;
    put('lookout_agent_cpu_ratio', 'CPU in use (0–1)', L, x.cpu?.usage != null ? x.cpu.usage / 100 : null);
    put('lookout_agent_load1', 'Load average over a minute', L, x.cpu?.load?.[0]);
    put('lookout_agent_memory_total_bytes', 'Memory in all', L, x.mem?.total);
    put('lookout_agent_memory_used_bytes', 'Memory in use, as Linux counts it (total − available)', L, x.mem?.total != null && x.mem?.available != null ? x.mem.total - x.mem.available : null);
    put('lookout_agent_swap_used_bytes', 'Swap in use', L, x.mem?.swapUsed);
    put('lookout_agent_uptime_seconds', 'How long the machine has been up', L, x.uptime);
    for (const f of x.fs) {
      put('lookout_storage_used_bytes', 'Storage in use', { ...L, device: L.device || a.name, storage: f.mount }, f.used);
      put('lookout_storage_size_bytes', 'Storage size', { ...L, device: L.device || a.name, storage: f.mount }, f.size);
    }
    for (const t of x.temps) put('lookout_temperature_celsius', 'Temperature', { device: L.device || a.name, sensor: t.name }, t.c);
    if (x.updates) {
      put('lookout_agent_updates_pending', 'Package updates waiting', L, x.updates.count);
      put('lookout_agent_security_updates_pending', 'Security updates waiting', L, x.updates.security);
      put('lookout_agent_reboot_required', 'Whether the machine wants a restart', L, x.updates.reboot);
    }
    put('lookout_agent_failed_units', 'systemd services that have failed', L, x.failed.length);
    for (const w of x.watched) put('lookout_agent_service_up', 'Whether a watched systemd service is running', { ...L, unit: w.unit }, w.state === 'active');
  }
  return text();
}

// What one connection's last poll says, as metrics
function hostMetrics(put, d, h, data) {
  const D = { device: d.name };
  // storage, with when it will be full at the pace of the last 60 days
  for (const st of storagesOf(h, data)) {
    const L = { ...D, storage: st.label };
    put('lookout_storage_used_bytes', 'Storage in use', L, st.used);
    put('lookout_storage_size_bytes', 'Storage size', L, st.size);
    put('lookout_storage_days_until_full', 'Days until the storage is full at the pace of the last 60 days', L, storageForecast(h.id, st)?.days ?? null);
  }
  const ups = data.ups;
  if (ups) {
    put('lookout_ups_on_battery', 'Whether the UPS runs on battery', D, ups.onBattery);
    put('lookout_ups_battery_charge_percent', 'Battery charge', D, ups.charge);
    put('lookout_ups_runtime_seconds', 'Runtime left on battery', D, ups.runtimeMin != null ? ups.runtimeMin * 60 : null);
    put('lookout_ups_load_percent', 'Load', D, ups.loadPct);
    put('lookout_ups_output_watts', 'Power out', D, ups.outputW);
    put('lookout_ups_input_volts', 'Mains voltage in', D, ups.inputV);
  }
  if (h.type === 'idrac') {
    put('lookout_power_watts', 'Power drawn, as measured by the device', { ...D, source: 'idrac' }, data.watts);
    for (const t of data.temps || []) put('lookout_temperature_celsius', 'Temperature', { ...D, sensor: t.name }, t.celsius);
    for (const f of data.fans || []) {
      put('lookout_fan_rpm', 'Fan speed', { ...D, fan: f.name }, f.rpm);
      put('lookout_fan_percent', 'Fan speed', { ...D, fan: f.name }, f.percent);
    }
    for (const p of data.psus || []) put('lookout_psu_healthy', 'Whether the power supply reports OK', { ...D, psu: p.name }, healthy(p.health));
    put('lookout_hardware_healthy', 'Whether the server reports its overall health as OK', D, healthy(data.health));
  } else if (PLUG_TYPES.has(h.type)) put('lookout_power_watts', 'Power drawn, as measured by the device', { ...D, source: h.type }, data.watts);
  else if (h.type === 'proxmox') {
    for (const n of data.nodes || []) {
      const L = { ...D, node: n.name };
      put('lookout_node_up', 'Whether the Proxmox node is online', L, n.status === 'online');
      if (n.status !== 'online') continue;
      put('lookout_cpu_ratio', 'CPU in use (0–1)', L, ratio(n.cpu));
      put('lookout_memory_used_bytes', 'Memory in use', L, n.mem);
      put('lookout_memory_total_bytes', 'Memory in all', L, n.maxmem);
    }
    for (const g of data.guests || []) {
      const L = { ...D, node: g.node, vmid: String(g.vmid), guest: g.name, type: g.type };
      put('lookout_guest_up', 'Whether the VM or container is running', L, g.status === 'running');
      if (g.status !== 'running') continue;
      put('lookout_guest_cpu_ratio', 'CPU in use (0–1 of what it was given)', L, ratio(g.cpu));
      put('lookout_guest_memory_used_bytes', 'Memory in use', L, g.mem);
      put('lookout_guest_memory_total_bytes', 'Memory it was given', L, g.maxmem);
      put('lookout_guest_network_receive_bytes_per_second', 'Network in', L, g.rxBps);
      put('lookout_guest_network_transmit_bytes_per_second', 'Network out', L, g.txBps);
      put('lookout_guest_disk_read_bytes_per_second', 'Disk reads', L, g.readBps);
      put('lookout_guest_disk_write_bytes_per_second', 'Disk writes', L, g.writeBps);
    }
  } else if (h.type === 'synology' || h.type === 'snmp' || h.type === 'truenas') {
    const s = data.system || {};
    put('lookout_cpu_ratio', 'CPU in use (0–1)', D, ratio(s.cpu));
    if (h.type === 'synology') {
      put('lookout_memory_used_bytes', 'Memory in use', D, s.memUsed);
      put('lookout_memory_total_bytes', 'Memory in all', D, s.memTotal);
      put('lookout_temperature_celsius', 'Temperature', { ...D, sensor: 'system' }, s.temp);
    }
    if (h.type === 'truenas') put('lookout_load1', 'Load average over a minute', D, s.loadavg?.[0]);
  } else if (h.type === 'ping') put('lookout_ping_seconds', 'Round trip of the last ping', D, data.ms != null ? data.ms / 1000 : null);
  else if (h.type === 'docker' || h.type === 'portainer') {
    for (const c of data.containers || []) {
      const L = { ...D, container: c.name };
      put('lookout_container_up', 'Whether the container is running', L, c.state === 'running');
      put('lookout_container_restarts', 'How often Docker has restarted it', L, c.restarts, 'counter');
      if (c.state !== 'running') continue;
      put('lookout_container_cpu_ratio', 'CPU in use (1 = one core)', L, ratio(c.cpu));
      put('lookout_container_memory_used_bytes', 'Memory in use', L, c.memUsed);
    }
  } else if (h.type === 'unifi' || h.type === 'omada') {
    for (const x of data.devices || []) {
      const L = { ...D, network_device: x.name };
      put('lookout_network_device_up', 'Whether the access point, switch or gateway is online', L, x.online);
      if (!x.online) continue;
      put('lookout_network_device_cpu_ratio', 'CPU in use (0–1)', L, ratio(x.cpu));
      put('lookout_network_device_memory_ratio', 'Memory in use (0–1)', L, ratio(x.mem));
      put('lookout_network_device_clients', 'Clients connected', L, x.clients);
      put('lookout_network_device_poe_watts', 'Power over Ethernet delivered', L, x.poe?.usedW);
      if (x.temps?.length) put('lookout_network_device_temperature_celsius', 'Hottest sensor', L, Math.max(...x.temps.map((t) => t.value)));
    }
    const inet = data.health?.internet;
    if (inet) {
      put('lookout_internet_up', 'Whether the gateway reports the internet as working', D, inet.status === 'ok');
      put('lookout_internet_latency_seconds', 'Latency to the internet, as the gateway measures it', D, inet.latencyMs != null ? inet.latencyMs / 1000 : null);
      put('lookout_internet_receive_bits_per_second', 'Internet traffic in now', D, inet.rxMbps != null ? inet.rxMbps * 1e6 : null);
      put('lookout_internet_transmit_bits_per_second', 'Internet traffic out now', D, inet.txMbps != null ? inet.txMbps * 1e6 : null);
    }
  }
}

// A short summary for Home Assistant: names become keys ("Core Switch" -> core_switch), so a
// template reads value_json.devices.core_switch.up
function metricsJson() {
  const slug = (s, used) => {
    const base = String(s).toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '') || 'item';
    let k = base;
    for (let i = 2; used.has(k); i++) k = `${base}_${i}`;
    used.add(k);
    return k;
  };
  const ps = powerSummary();
  const att = attentionList();
  const live = att.filter((a) => !a.muted && !a.behind && !a.maintenance);
  const round = (v, n = 2) => (typeof v === 'number' ? Math.round(v * 10 ** n) / 10 ** n : null);
  const devices = {};
  const usedD = new Set();
  for (const d of config.devices.filter((x) => !x.hidden)) {
    const hosts = deviceHosts(d);
    const rs = hosts.map((h) => results.get(h.id)).filter(Boolean);
    const agents = config.agents.filter((a) => a.deviceId === d.id && !a.guest && !a.removedAt);
    if (!rs.length && !agents.length) continue;
    const src = powerSourceOf(d);
    const watts = src.kind === 'idrac' || src.kind === 'plug' ? results.get(src.host.id)?.data?.watts ?? null : null;
    const idrac = hosts.find((h) => h.type === 'idrac');
    const temps = idrac ? results.get(idrac.id)?.data?.temps || [] : [];
    const ups = rs.map((r) => r.data?.ups).find(Boolean);
    devices[slug(d.name, usedD)] = {
      name: d.name, kind: d.kind,
      up: rs.some((r) => r.ok) || agents.some((a) => agentState(a).ok),
      problems: live.filter((a) => a.deviceId === d.id).length,
      ...(watts != null ? { watts: round(watts, 1) } : {}),
      ...(temps.length ? { temp_max: Math.max(...temps.map((t) => t.celsius)) } : {}),
      ...(ups ? { ups: { on_battery: ups.onBattery, charge: ups.charge, runtime_min: ups.runtimeMin, load: ups.loadPct } } : {}),
    };
  }
  const services = {};
  const usedS = new Set();
  for (const s of config.services.filter((x) => !x.hidden)) {
    const c = serviceResults.get(s.id)?.check;
    if (c) services[slug(s.name, usedS)] = { name: s.name, up: c.up, ms: c.ms ?? null };
  }
  const inet = config.hosts.filter((h) => h.type === 'unifi').map((h) => results.get(h.id)?.data?.health?.internet).find(Boolean);
  return {
    generated_at: new Date().toISOString(),
    problems: { critical: live.filter((a) => a.severity === 'critical').length, warning: live.filter((a) => a.severity === 'warning').length,
      list: live.slice(0, 10).map((a) => ({ severity: a.severity, subject: a.subject, text: a.text })) },
    power: { watts: round(ps.watts, 1), price_now: ps.priceNow ? round(ps.priceNow.total / 100, 3) : null,
      today_kwh: round(ps.usage.today.kwh), today_cost: round(ps.usage.today.cost), month_kwh: round(ps.usage.month.kwh), month_cost: round(ps.usage.month.cost), currency: 'NOK' },
    services: { up: Object.values(services).filter((x) => x.up).length, down: Object.values(services).filter((x) => !x.up).length, ...services },
    internet: inet ? { up: inet.status === 'ok', latency_ms: inet.latencyMs, down_mbps: round(inet.rxMbps), up_mbps: round(inet.txMbps) } : null,
    devices,
  };
}

async function handleMetrics(req, res, json) {
  if (!(await metricsAuth(req, res))) return;
  const body = Buffer.from(json ? JSON.stringify(metricsJson()) : metricsText());
  res.writeHead(200, { 'Content-Type': json ? 'application/json; charset=utf-8' : 'text/plain; version=0.0.4; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

// What Admin shows to set Prometheus and Home Assistant up with a token
function metricsSetup(t, token, req) {
  const base = config.settings.dashboard.linkUrl || `${secureRequest(req) ? 'https' : 'http'}://${req.headers.host}`;
  const u = new URL(base);
  const secret = token ? `${t.id}.${token}` : `${t.id}.<the token>`;
  return {
    url: `${u.origin}/metrics`,
    jsonUrl: `${u.origin}/metrics.json`,
    prometheus: [
      'scrape_configs:',
      '  - job_name: homelab-lookout',
      '    scrape_interval: 30s',
      `    scheme: ${u.protocol.replace(':', '')}`,
      '    authorization:',
      `      credentials: ${secret}`,
      ...(u.protocol === 'https:' ? ['    tls_config:', '      ca_file: /etc/prometheus/lookout-ca.crt  # this dashboard\'s CA (from its sign-in page); not needed behind a reverse proxy with a public certificate'] : []),
      '    static_configs:',
      `      - targets: ['${u.host}']`,
    ].join('\n'),
    homeAssistant: [
      '# configuration.yaml (put the token in secrets.yaml as lookout_metrics: "Bearer ' + secret + '")',
      'rest:',
      `  - resource: ${u.origin}/metrics.json`,
      '    scan_interval: 30',
      '    headers:',
      '      Authorization: !secret lookout_metrics',
      ...(u.protocol === 'https:' ? ['    verify_ssl: true  # with a reverse proxy and a public certificate; else add this dashboard\'s CA to Home Assistant'] : []),
      '    sensor:',
      '      - name: Lookout power',
      '        value_template: "{{ value_json.power.watts }}"',
      '        unit_of_measurement: W',
      '        device_class: power',
      '      - name: Lookout energy today',
      '        value_template: "{{ value_json.power.today_kwh }}"',
      '        unit_of_measurement: kWh',
      '        device_class: energy',
      '        state_class: total_increasing',
      '      - name: Lookout problems',
      '        value_template: "{{ value_json.problems.critical + value_json.problems.warning }}"',
      '        json_attributes_path: "$.problems"',
      '        json_attributes: [list]',
      '    binary_sensor:',
      '      - name: Lookout services all up',
      '        value_template: "{{ value_json.services.down == 0 }}"',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Network security (the Security page, a card on Home, a wall panel): what the UniFi gateway
// blocks — its firewall rules and its intrusion prevention (IPS) — and from where, on a world map.
// Two sources, either or both:
//   syslog  UniFi sends its security events here (Settings → CyberSecure → Traffic Logging →
//           SIEM server, this server's address and port). CEF lines ("Threat Detected and
//           Blocked"), and the older iptables lines ([WAN_IN-D-2000] … SRC= DST=). Firewall rules
//           need Logging switched on to be sent.
//   api     the UniFi connection already in Devices: the IPS events (stat/ips/event, or the v2
//           system log on Network 10 and newer, where that is gone), read every 5 minutes.
// Where an address is, from DB-IP's free database (CC BY 4.0, "IP data by DB-IP"): by country, or
// by city if chosen. UniFi often says the country itself (UNIFIsrcRegion). Kept in security.db:
// each event for some days, counts per hour, country and city for longer — both chosen in Admin.
// One of your own machines that triggers an IPS signature is an alert ("Network threat").

const SECURITY_DB = path.join(DATA_DIR, 'security.db');
const GEO_DIR = path.join(DATA_DIR, 'geo');
const DEFAULT_SECURITY = { syslog: { enabled: false, port: 5514, allow: [] }, api: { enabled: false, hostId: null }, geo: 'country', home: '', internal: false, keepEventsDays: 7, keepCountsDays: 365, insideAlert: true };
// where you are on the map, set by hand: a country code (NO) or a latitude and longitude (59.91, 10.75)
const SEC_HOME = /^(?:[A-Z]{2}|-?\d{1,2}(?:\.\d+)?,\s*-?\d{1,3}(?:\.\d+)?)$/;
const SEC_GEO = ['off', 'country', 'city'];
// DB-IP itself first (the newest, monthly; .mmdb.gz), then the same data as an npm package (a .tgz
// with the .mmdb files, from a mirror that may be some months behind). DB-IP's own address is
// blocked by some DNS filters; the package is not.
const GEO_DBIP = process.env.GEO_DBIP_BASE || 'https://download.db-ip.com/free';
const GEO_NPM = process.env.GEO_NPM_REGISTRY || 'https://registry.npmjs.org';
const GEO_PACKAGES = { country: { pkg: '@ip-location-db/dbip-country-mmdb', files: { 'dbip-country.mmdb': '' } }, city: { pkg: '@ip-location-db/dbip-city-mmdb', files: { 'dbip-city-ipv4.mmdb': '-ipv4', 'dbip-city-ipv6.mmdb': '-ipv6' } } };

function normalizeSecurity(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const n = (v, lo, hi, def) => (Number.isInteger(v) && v >= lo && v <= hi ? v : def);
  return {
    syslog: { enabled: r.syslog?.enabled === true, port: n(r.syslog?.port, 1024, 65535, 5514), allow: Array.isArray(r.syslog?.allow) ? r.syslog.allow.filter((x) => typeof x === 'string' && x.length <= 50).slice(0, 20) : [] },
    api: { enabled: r.api?.enabled === true, hostId: UUID.test(r.api?.hostId || '') ? r.api.hostId : null },
    geo: SEC_GEO.includes(r.geo) ? r.geo : 'country',
    home: typeof r.home === 'string' && SEC_HOME.test(r.home.trim()) ? r.home.trim() : '',
    internal: r.internal === true, // blocks between your own networks (VLANs) too
    keepEventsDays: n(r.keepEventsDays, 1, 90, 7),
    keepCountsDays: n(r.keepCountsDays, 7, 1095, 365),
    insideAlert: r.insideAlert !== false,
  };
}

function validateSecurity(b) {
  const out = normalizeSecurity({ ...b, syslog: { ...b.syslog, port: Number(b.syslog?.port) }, keepEventsDays: Number(b.keepEventsDays), keepCountsDays: Number(b.keepCountsDays) });
  if (b.syslog?.port !== undefined && out.syslog.port !== Number(b.syslog.port)) throw new UserError('Syslog port: 1024–65535');
  if (Number(b.keepEventsDays) !== out.keepEventsDays) throw new UserError('Keep each event: 1–90 days');
  if (Number(b.keepCountsDays) !== out.keepCountsDays) throw new UserError('Keep the counts: 7–1095 days');
  if (out.keepCountsDays < out.keepEventsDays) throw new UserError('The counts are kept at least as long as the events');
  const home = String(b.home ?? '').trim().toUpperCase();
  if (home && !SEC_HOME.test(home)) throw new UserError('Where you are: a country code like NO, or a latitude and longitude like 59.91, 10.75');
  if (home.includes(',')) {
    const [la, lo] = home.split(',').map(Number);
    if (Math.abs(la) > 90 || Math.abs(lo) > 180) throw new UserError('Where you are: latitude −90 to 90, longitude −180 to 180');
  }
  out.home = home;
  const allow = Array.isArray(b.syslog?.allow) ? b.syslog.allow : String(b.syslog?.allow || '').split(/[\s,]+/);
  out.syslog.allow = allow.map((x) => String(x).trim()).filter(Boolean).map((x) => {
    if (!net.isIP(x) && !(/^[0-9.]+\/\d{1,2}$/.test(x) && net.isIPv4(x.split('/')[0]))) throw new UserError(`${x.slice(0, 40)}: an address like 192.168.1.1 or a range like 192.168.1.0/24`);
    return x;
  }).slice(0, 20);
  if (out.api.enabled && !config.hosts.some((h) => h.id === out.api.hostId && h.type === 'unifi')) throw new UserError('Choose the UniFi console to read from');
  return out;
}

// --- MaxMind DB (.mmdb) reader: what DB-IP's files are; read from disk as needed, not all in memory ---
class Mmdb {
  constructor(file) {
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
    const tail = this.read(Math.max(0, this.size - 128 * 1024), Math.min(this.size, 128 * 1024));
    const marker = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')]);
    const at = tail.lastIndexOf(marker);
    if (at < 0) throw new Error('not an mmdb file');
    this.meta = this.decode(tail, at + marker.length)[0];
    this.nodes = this.meta.node_count;
    this.recordSize = this.meta.record_size;
    this.nodeBytes = (this.recordSize * 2) / 8;
    this.dataStart = this.nodes * this.nodeBytes + 16;
    this.ipv4Start = 0;
    if (this.meta.ip_version === 6) {
      let node = 0;
      for (let i = 0; i < 96 && node < this.nodes; i++) node = this.record(node, 0);
      this.ipv4Start = node;
    }
  }
  read(off, len) {
    const b = Buffer.alloc(len);
    fs.readSync(this.fd, b, 0, len, off);
    return b;
  }
  record(node, bit) {
    const b = this.read(node * this.nodeBytes, this.nodeBytes);
    if (this.recordSize === 24) return bit ? b.readUIntBE(3, 3) : b.readUIntBE(0, 3);
    if (this.recordSize === 28) return bit ? ((b[3] & 0x0f) << 24) | b.readUIntBE(4, 3) : ((b[3] & 0xf0) << 20) | b.readUIntBE(0, 3);
    return bit ? b.readUInt32BE(4) : b.readUInt32BE(0);
  }
  close() {
    fs.closeSync(this.fd);
  }
  // the record for an address, or null
  lookup(ip) {
    const v4 = net.isIPv4(ip);
    let bytes;
    if (v4) bytes = ip.split('.').map(Number);
    else {
      const full = ip.includes('::') ? (() => { const [a, b] = ip.split('::'); const l = a ? a.split(':') : []; const r = b ? b.split(':') : []; return [...l, ...Array(8 - l.length - r.length).fill('0'), ...r]; })() : ip.split(':');
      bytes = full.flatMap((g) => { const n = parseInt(g || '0', 16); return [n >> 8, n & 255]; });
    }
    if (!v4 && this.meta.ip_version === 4) return null;
    let node = v4 ? this.ipv4Start : 0;
    for (let i = 0; i < bytes.length * 8 && node < this.nodes; i++) node = this.record(node, (bytes[i >> 3] >> (7 - (i & 7))) & 1);
    if (node <= this.nodes) return null;
    const off = node - this.nodes - 16;
    const chunk = this.read(this.dataStart + off, Math.min(4096, this.size - this.dataStart - off));
    return this.decode(chunk, 0, this.dataStart + off)[0];
  }
  // one value from the data section (pointers read further from the file)
  decode(buf, i, base = 0) {
    const ctrl = buf[i++];
    let type = ctrl >> 5;
    if (type === 1) { // pointer
      const ss = (ctrl >> 3) & 3;
      const v = ctrl & 7;
      let p;
      if (ss === 0) p = (v << 8) | buf[i];
      else if (ss === 1) p = ((v << 16) | (buf[i] << 8) | buf[i + 1]) + 2048;
      else if (ss === 2) p = ((v << 24) | (buf[i] << 16) | (buf[i + 1] << 8) | buf[i + 2]) + 526336;
      else p = buf.readUInt32BE(i);
      const len = [1, 2, 3, 4][ss];
      const chunk = this.read(this.dataStart + p, Math.min(4096, this.size - this.dataStart - p));
      return [this.decode(chunk, 0, this.dataStart + p)[0], i + len];
    }
    if (type === 0) type = 7 + buf[i++];
    let size = ctrl & 31;
    if (size === 29) size = 29 + buf[i++];
    else if (size === 30) { size = 285 + buf.readUInt16BE(i); i += 2; }
    else if (size === 31) { size = 65821 + buf.readUIntBE(i, 3); i += 3; }
    const uint = (n) => { let x = 0; for (let k = 0; k < n; k++) x = x * 256 + buf[i + k]; return x; };
    switch (type) {
      case 2: return [buf.toString('utf8', i, i + size), i + size];
      case 3: return [buf.readDoubleBE(i), i + 8];
      case 4: return [buf.subarray(i, i + size), i + size];
      case 5: case 6: case 9: case 10: return [uint(size), i + size];
      case 8: return [size ? buf.readIntBE(i, size) : 0, i + size];
      case 14: return [size !== 0, i];
      case 15: return [buf.readFloatBE(i), i + 4];
      case 7: {
        const o = {};
        for (let k = 0; k < size; k++) {
          const [key, j] = this.decode(buf, i, base);
          const [val, j2] = this.decode(buf, j, base);
          o[key] = val;
          i = j2;
        }
        return [o, i];
      }
      case 11: {
        const a = [];
        for (let k = 0; k < size; k++) {
          const [val, j] = this.decode(buf, i, base);
          a.push(val);
          i = j;
        }
        return [a, i];
      }
      default: return [null, i];
    }
  }
}

// --- the geo databases: downloaded when chosen, again each month ---
let geoDbs = { kind: null, files: [], meta: null, from: null, at: 0, error: null, busy: false };
const geoFile = (kind, part = '') => path.join(GEO_DIR, `dbip-${kind}${part}.mmdb`);
function geoOpen(kind) {
  for (const d of geoDbs.files) d.db.close();
  geoDbs.files = [];
  const parts = [geoFile(kind), geoFile(kind, '-ipv4'), geoFile(kind, '-ipv6')].filter((f) => fs.existsSync(f));
  for (const f of parts) {
    try {
      const db = new Mmdb(f);
      geoDbs.files.push({ db, file: f, v4: !/-ipv6/.test(f), v6: !/-ipv4/.test(f) });
    } catch (e) {
      log(`Geo database ${path.basename(f)} could not be read: ${e.message}`);
    }
  }
  geoDbs.kind = geoDbs.files.length ? kind : null;
  const m = geoDbs.files[0]?.db.meta;
  geoDbs.meta = m ? { built: m.build_epoch ? m.build_epoch * 1000 : null, type: m.database_type || null } : null;
  geoCache.clear();
  if (geoDbs.files.length) {
    try {
      relocateSecurity();
    } catch (e) {
      log('Network security: could not place the events kept on the map:', e.message);
    }
  }
}
async function geoDownload(kind) {
  if (geoDbs.busy) return;
  geoDbs.busy = true;
  fs.mkdirSync(GEO_DIR, { recursive: true, mode: 0o700 });
  const ym = (d) => new Date(d).toISOString().slice(0, 7);
  const errors = [];
  const put = (parts, from, mirror) => {
    for (const p of ['', '-ipv4', '-ipv6']) fs.rmSync(geoFile(kind, p), { force: true });
    for (const p of parts) fs.renameSync(`${geoFile(kind, p)}.part`, geoFile(kind, p));
    Object.assign(geoDbs, { from, mirror, at: Date.now(), error: null });
    fs.writeFileSync(path.join(GEO_DIR, `${kind}.json`), JSON.stringify({ from, mirror, at: geoDbs.at }), { mode: 0o600 });
    event('system', `IP location database (${kind}) downloaded from ${from}`);
    geoOpen(kind);
  };
  try {
    // DB-IP: this month's, or last month's early in a month
    for (const t of [Date.now(), Date.now() - 32 * 864e5]) {
      const url = `${GEO_DBIP}/dbip-${kind}-lite-${ym(t)}.mmdb.gz`;
      try {
        await geoFetch(url, (res) => pipeTo(res.pipe(zlib.createGunzip()), `${geoFile(kind)}.part`));
        return put([''], new URL(url).hostname, false);
      } catch (e) {
        errors.push(`${new URL(url).hostname}: ${e.message}`);
        if (/blocked|DNS/.test(e.message)) break;
      }
    }
    // the npm package
    const P = GEO_PACKAGES[kind];
    try {
      const meta = await geoFetch(`${GEO_NPM}/${P.pkg.replace('/', '%2f')}/latest`, (res) => readAll(res, 1 << 20).then((b) => JSON.parse(b.toString('utf8'))));
      const tarball = meta?.dist?.tarball;
      if (typeof tarball !== 'string' || !/^https?:\/\//.test(tarball)) throw new Error('no package to download');
      const got = await geoFetch(tarball, (res) => untarMmdb(res.pipe(zlib.createGunzip()), P.files, (part) => `${geoFile(kind, part)}.part`));
      if (!Object.values(P.files).every((p) => got.includes(p))) throw new Error('the package did not have the database');
      return put(got, `${new URL(GEO_NPM).hostname} (${P.pkg} ${String(meta.version).slice(0, 30)})`, true);
    } catch (e) {
      errors.push(`${new URL(GEO_NPM).hostname}: ${e.message}`);
    }
    geoDbs.error = `Could not download the ${kind} database (${errors.join('; ')})`;
    log(geoDbs.error);
    geoOpen(kind); // whatever was there before
  } finally {
    geoDbs.busy = false;
    for (const p of ['', '-ipv4', '-ipv6']) fs.rmSync(`${geoFile(kind, p)}.part`, { force: true });
  }
}
// a GET (redirects followed), handed to `use` as a stream; at most 400 MB and 5 minutes
function geoFetch(url, use, hops = 0) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('http:') ? http : https;
    const req = mod.get(url, { headers: { 'User-Agent': 'homelab-lookout (IP location)' }, timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
        res.resume();
        return geoFetch(new URL(res.headers.location, url).href, use, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes > 400 << 20) req.destroy(new Error('too large'));
      });
      const timer = setTimeout(() => req.destroy(new Error('took too long')), 5 * 60e3);
      Promise.resolve(use(res)).then(resolve, reject).finally(() => clearTimeout(timer));
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(new Error(e.code === 'ECONNREFUSED' && /^(0\.0\.0\.0|::)$/.test(e.address || '') ? 'blocked (a DNS filter?)' : e.code === 'ENOTFOUND' ? 'not found (DNS)' : e.message)));
  });
}
function readAll(stream, max) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    stream.on('data', (c) => {
      n += c.length;
      if (n > max) stream.destroy(new Error('too large'));
      else parts.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(parts)));
    stream.on('error', reject);
  });
}
function pipeTo(src, file) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file, { mode: 0o600 });
    src.on('error', (e) => {
      out.destroy();
      reject(e);
    });
    out.on('error', reject);
    out.on('finish', resolve);
    src.pipe(out);
  });
}
// The .mmdb files out of a tar stream (an npm package). `want` maps a file name to its part; the
// parts written are returned.
function untarMmdb(src, want, fileOf) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let left = 0; // bytes of the current file still to come
    let pad = 0;
    let out = null;
    const got = [];
    const outs = [];
    const fail = (e) => {
      out?.destroy();
      reject(e);
    };
    src.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length) {
        if (left > 0) {
          const n = Math.min(left, buf.length);
          if (out && !out.write(buf.subarray(0, n))) {
            src.pause();
            out.once('drain', () => src.resume());
          }
          left -= n;
          buf = buf.subarray(n);
          if (!left && out) {
            out.end();
            out = null;
          }
          continue;
        }
        if (pad > 0) {
          const n = Math.min(pad, buf.length);
          pad -= n;
          buf = buf.subarray(n);
          continue;
        }
        if (buf.length < 512) break;
        const h = buf.subarray(0, 512);
        buf = buf.subarray(512);
        if (h.every((x) => x === 0)) continue;
        const name = path.basename(h.toString('latin1', 0, 100).replace(/\0[\s\S]*$/, ''));
        const size = parseInt(h.toString('latin1', 124, 136).replace(/\0[\s\S]*$/, '').trim() || '0', 8);
        if (!Number.isFinite(size) || size < 0) return fail(new Error('a broken package'));
        left = size;
        pad = (512 - (size % 512)) % 512;
        const part = h[156] === 48 || h[156] === 0 ? want[name] : undefined; // regular files only
        out = part !== undefined && size ? fs.createWriteStream(fileOf(part), { mode: 0o600 }) : null;
        if (out) {
          got.push(part);
          outs.push(new Promise((r) => out.on('close', r)));
          out.on('error', fail);
        }
      }
    });
    src.on('error', fail);
    src.on('end', () => {
      out?.end();
      Promise.all(outs).then(() => resolve(got));
    });
  });
}
function scheduleGeo() {
  const kind = config.security.geo;
  if (kind === 'off') return geoOpen('none');
  try {
    const info = JSON.parse(fs.readFileSync(path.join(GEO_DIR, `${kind}.json`), 'utf8'));
    geoDbs.from = typeof info.from === 'string' ? info.from : null;
    geoDbs.mirror = info.mirror === true;
    geoDbs.at = Number(info.at) || 0;
  } catch {
    geoDbs.at = 0;
  }
  geoOpen(kind);
  // a month old, or none yet: fetch it (in the background)
  if (!geoDbs.files.length || Date.now() - geoDbs.at > 30 * 864e5) geoDownload(kind).catch((e) => log('IP location download failed:', e.message));
}
const geoCache = new Map();
function geoLookup(ip) {
  if (!ip || !geoDbs.files.length || isPrivateIp(ip)) return null;
  if (geoCache.has(ip)) return geoCache.get(ip);
  let out = null;
  try {
    const v4 = net.isIPv4(ip);
    for (const d of geoDbs.files) {
      if (v4 ? !d.v4 : !d.v6) continue;
      const r = d.db.lookup(ip);
      if (!r) continue;
      // DB-IP's mirror files are flat ({ country_code, city, latitude, longitude }); its own are nested
      const cc = r.country?.iso_code || r.country_code || null;
      out = { cc: cc ? String(cc).toUpperCase().slice(0, 2) : null, city: r.city?.names?.en || (typeof r.city === 'string' ? r.city : null), lat: r.location?.latitude ?? r.latitude ?? null, lon: r.location?.longitude ?? r.longitude ?? null };
      break;
    }
  } catch {
    out = null;
  }
  if (geoCache.size > 20000) geoCache.clear();
  geoCache.set(ip, out);
  return out;
}
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0 || a >= 224;
  }
  return /^(::1?$|f[cd]|fe[89ab])/i.test(ip);
}

// --- parsing what UniFi sends ---
// CEF: "CEF:0|Ubiquiti|UniFi Network|10.6.101|201|Threat Detected and Blocked|7|key=value …"
function parseCefExt(s) {
  const out = {};
  const msgAt = s.search(/(?:^|\s)msg=/);
  const head = msgAt >= 0 ? s.slice(0, msgAt) : s;
  if (msgAt >= 0) out.msg = s.slice(msgAt).replace(/^\s*msg=/, '');
  // values may hold spaces: a value runs until the next " key="
  const re = /(?:^|\s)([A-Za-z][A-Za-z0-9_]*)=((?:\\=|[^=])*?)(?=\s+[A-Za-z][A-Za-z0-9_]*=|$)/g;
  let m;
  while ((m = re.exec(head))) out[m[1]] = m[2].replace(/\\([=\\|])/g, '$1').trim();
  return out;
}
const ipOr = (v) => (v && net.isIP(String(v).trim()) ? String(v).trim() : null);
function parseSecurityLine(line) {
  const text = String(line).replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 8192);
  const cef = /CEF:\d+\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|(\d+)\|(.*)$/.exec(text);
  if (cef) {
    const [, vendor, product, , classId, name, sev, ext] = cef;
    const x = parseCefExt(ext);
    if (!/ubiquiti/i.test(vendor) || !/network/i.test(product)) return null;
    const cat = String(x.UNIFIcategory || '');
    const act = String(x.act || '').toLowerCase();
    const blocked = /block|drop|deny|reject/.test(act) || /blocked/i.test(name);
    const ips = Boolean(x.UNIFIipsSignature || x.UNIFIipsSignatureId) || /IDS|IPS/i.test(x.UNIFIpolicyType || '');
    if (!/security|firewall|threat/i.test(cat) && !ips && !(Number(classId) >= 200 && Number(classId) < 300)) return null;
    if (!blocked && !ips) return null; // allowed traffic is not kept
    const dir = /out/i.test(x.UNIFIdirection || '') ? 'out' : /in/i.test(x.UNIFIdirection || '') ? 'in' : null;
    return {
      t: Date.parse(x.UNIFIutcTime) || Number(x.rt) || Date.now(),
      kind: ips ? 'ips' : 'firewall', action: blocked ? 'blocked' : 'alerted', dir,
      src: ipOr(x.src), dst: ipOr(x.dst), sport: Number(x.spt) || null, dport: Number(x.dpt) || null, proto: x.proto || null,
      srcCc: /^[A-Z]{2}$/.test(x.UNIFIsrcRegion || '') ? x.UNIFIsrcRegion : null, dstCc: /^[A-Z]{2}$/.test(x.UNIFIdstRegion || '') ? x.UNIFIdstRegion : null,
      client: x.UNIFIsrcClientAlias && dir !== 'in' ? x.UNIFIsrcClientAlias : x.UNIFIdstClientAlias && dir === 'in' ? x.UNIFIdstClientAlias : x.UNIFIsrcClientAlias || null,
      clientMac: (dir === 'in' ? x.UNIFIdstClientMac : x.UNIFIsrcClientMac) || null,
      sig: x.UNIFIipsSignature || x.UNIFIpolicyName || name || null, sigId: Number(x.UNIFIipsSignatureId) || null,
      policy: x.UNIFIpolicyName || null, risk: x.UNIFIrisk || (Number(sev) >= 9 ? 'high' : Number(sev) >= 6 ? 'medium' : 'low'),
      session: x.UNIFIipsSessionId || null,
      srcZone: x.UNIFIsrcZone || null, dstZone: x.UNIFIdstZone || null,
    };
  }
  // iptables: "[WAN_IN-D-2000] DESCR="Block bad" IN=eth8 OUT= … SRC=1.2.3.4 DST=… PROTO=TCP SPT=… DPT=…"
  const rule = /\[([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)\]/.exec(text);
  if (rule && /\bSRC=/.test(text) && /\bIN=/.test(text)) {
    const f = {};
    for (const m of text.matchAll(/\b([A-Z]+)=(\S*)/g)) f[m[1]] = m[2];
    const blocked = /-(D|R)-|DROP|BLOCK|DENY|REJECT/i.test(rule[1]);
    if (!blocked) return null;
    const descr = /DESCR="([^"]*)"/.exec(text)?.[1] || null;
    const src = ipOr(f.SRC);
    const dst = ipOr(f.DST);
    return { t: Date.now(), kind: 'firewall', action: 'blocked', dir: src && dst ? (isPrivateIp(src) && !isPrivateIp(dst) ? 'out' : !isPrivateIp(src) ? 'in' : null) : null,
      src, dst, sport: Number(f.SPT) || null, dport: Number(f.DPT) || null, proto: f.PROTO || null, srcCc: null, dstCc: null, client: null, clientMac: null,
      sig: descr || rule[1], sigId: null, policy: descr || rule[1], risk: 'low', session: null };
  }
  return null;
}

// --- the store ---
let secDb = null;
let secSql = null;
const secStats = { syslog: { listening: false, error: null, received: 0, kept: 0, lastAt: null, lastFrom: null, refused: 0 }, api: { at: null, error: null, via: null, kept: 0 } };
function openSecurityDb() {
  if (!sqlite) return null;
  const db = new sqlite.DatabaseSync(SECURITY_DB);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, t INTEGER NOT NULL, kind TEXT, action TEXT, dir TEXT, src TEXT, dst TEXT, sport INTEGER, dport INTEGER, proto TEXT,
      remote TEXT, cc TEXT, city TEXT, lat REAL, lon REAL, client TEXT, mac TEXT, sig TEXT, sigid INTEGER, policy TEXT, risk TEXT, via TEXT, fp TEXT UNIQUE);
    CREATE INDEX IF NOT EXISTS events_t ON events(t);
    CREATE TABLE IF NOT EXISTS hourly (hour INTEGER NOT NULL, kind TEXT NOT NULL, cc TEXT NOT NULL, city TEXT NOT NULL, lat REAL, lon REAL, n INTEGER NOT NULL, PRIMARY KEY (hour, kind, cc, city));`);
  try { fs.chmodSync(SECURITY_DB, 0o600); } catch { /* ok */ }
  secSql = {
    insert: db.prepare('INSERT OR IGNORE INTO events (t, kind, action, dir, src, dst, sport, dport, proto, remote, cc, city, lat, lon, client, mac, sig, sigid, policy, risk, via, fp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
    count: db.prepare('INSERT INTO hourly (hour, kind, cc, city, lat, lon, n) VALUES (?,?,?,?,?,?,1) ON CONFLICT(hour, kind, cc, city) DO UPDATE SET n = n + 1'),
  };
  return db;
}

// one event: where the other end is, then kept (once: the same event from syslog and the API counts once)
// Your own networks only (one VLAN to another, or to the gateway itself, where UniFi names no
// destination): every address known is private, or UniFi's zones say both sides are inside
const OUTSIDE_ZONE = /external|internet|wan|vpn/i;
const internalOnly = (e) => {
  if (e.kind === 'ips' && e.dir === 'out' && !e.dst) return false; // one of yours reaching out: never hidden
  const known = [e.src, e.dst].filter(Boolean);
  if (known.length && known.every(isPrivateIp)) return true;
  return Boolean(e.srcZone && e.dstZone && !OUTSIDE_ZONE.test(e.srcZone) && !OUTSIDE_ZONE.test(e.dstZone));
};
function securityRecord(e, via) {
  if (!secDb) return false;
  if (!config.security.internal && internalOnly(e)) return false;
  const remote = e.dir === 'out' ? e.dst || null : e.dir === 'in' ? e.src || null : [e.src, e.dst].find((ip) => ip && !isPrivateIp(ip)) || null;
  const regionCc = e.dir === 'out' ? e.dstCc : e.srcCc || e.dstCc;
  const g = remote ? geoLookup(remote) : null;
  const cc = g?.cc || regionCc || null;
  const city = config.security.geo === 'city' ? g?.city || null : null;
  const t = Math.min(e.t || Date.now(), Date.now());
  const fp = e.session ? `s:${e.session}` : crypto.createHash('sha1').update([Math.round(t / 2000), e.kind, e.src, e.dst, e.sport, e.dport, e.sig].join('|')).digest('base64').slice(0, 22);
  const r = secSql.insert.run(t, e.kind, e.action, e.dir, e.src, e.dst, e.sport, e.dport, e.proto, remote, cc, city, city ? g.lat : null, city ? g.lon : null, e.client ? String(e.client).slice(0, 80) : null, e.clientMac, e.sig ? String(e.sig).slice(0, 160) : null, e.sigId, e.policy ? String(e.policy).slice(0, 80) : null, e.risk, via, fp);
  if (!r.changes) return false;
  secSql.count.run(Math.floor(t / 3600e3) * 3600e3, e.kind, cc || '', city || '', city ? g.lat : null, city ? g.lon : null);
  if (e.kind === 'ips' && insideThreat(e)) alertsSoon();
  return true;
}
const insideThreat = (e) => e.kind === 'ips' && (e.dir === 'out' || (e.src && isPrivateIp(e.src) && e.dst && !isPrivateIp(e.dst)));

// Events kept before the location database was there (the first read takes the last day at once,
// while it is still downloading), or before cities were chosen: placed now, in the counts too
function relocateSecurity() {
  if (!secDb || !geoDbs.files.length) return;
  const city = config.security.geo === 'city';
  const rows = secDb.prepare(`SELECT id, t, kind, remote, cc, city FROM events WHERE remote IS NOT NULL AND (cc IS NULL${city ? ' OR city IS NULL' : ''}) LIMIT 20000`).all();
  const setEv = secDb.prepare('UPDATE events SET cc = ?, city = ?, lat = ?, lon = ? WHERE id = ?');
  const less = secDb.prepare('UPDATE hourly SET n = n - 1 WHERE hour = ? AND kind = ? AND cc = ? AND city = ?');
  let moved = 0;
  secDb.exec('BEGIN');
  try {
    for (const r of rows) {
      const g = geoLookup(r.remote);
      const cc = r.cc || g?.cc || null;
      const c = city && g?.city && (!r.cc || g.cc === r.cc) ? g.city : r.city || null;
      if (cc === r.cc && c === r.city) continue;
      const lat = c ? g.lat : null;
      const lon = c ? g.lon : null;
      setEv.run(cc, c, lat, lon, r.id);
      const hour = Math.floor(r.t / 3600e3) * 3600e3;
      less.run(hour, r.kind, r.cc || '', r.city || '');
      secSql.count.run(hour, r.kind, cc || '', c || '', lat, lon);
      moved++;
    }
    secDb.exec('DELETE FROM hourly WHERE n <= 0; COMMIT');
  } catch (e) {
    secDb.exec('ROLLBACK');
    throw e;
  }
  if (moved) log(`Network security: ${moved} events kept before were placed on the map`);
}

// With blocks between your own networks left out: the ones kept before go, from the counts too
function dropInternal() {
  if (!secDb || config.security.internal) return;
  const rows = secDb.prepare('SELECT id, t, kind, src, dst, cc, city FROM events WHERE remote IS NULL AND (src IS NOT NULL OR dst IS NOT NULL)').all().filter(internalOnly);
  if (!rows.length) return;
  const less = secDb.prepare('UPDATE hourly SET n = n - 1 WHERE hour = ? AND kind = ? AND cc = ? AND city = ?');
  const del = secDb.prepare('DELETE FROM events WHERE id = ?');
  secDb.exec('BEGIN');
  try {
    for (const r of rows) {
      less.run(Math.floor(r.t / 3600e3) * 3600e3, r.kind, r.cc || '', r.city || '');
      del.run(r.id);
    }
    secDb.exec('DELETE FROM hourly WHERE n <= 0; COMMIT');
  } catch (e) {
    secDb.exec('ROLLBACK');
    throw e;
  }
  log(`Network security: ${rows.length} blocks between your own networks left out`);
}

function pruneSecurity() {
  if (!secDb) return;
  const s = config.security;
  secDb.prepare('DELETE FROM events WHERE t < ?').run(Date.now() - s.keepEventsDays * 864e5);
  secDb.prepare('DELETE FROM hourly WHERE hour < ?').run(Date.now() - s.keepCountsDays * 864e5);
}

// --- syslog: UDP (and TCP, one line per event) on the chosen port ---
let syslogServers = [];
function allowedSender(ip) {
  const a = String(ip).replace(/^::ffff:/, '');
  const list = config.security.syslog.allow;
  if (!list.length) return isPrivateIp(a);
  return list.some((x) => {
    if (!x.includes('/')) return x === a;
    const [base, bits] = x.split('/');
    if (!net.isIPv4(a)) return false;
    const n = (s) => s.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
    const mask = Number(bits) === 0 ? 0 : 2 ** 32 - 2 ** (32 - Number(bits));
    return Math.floor(n(a) / 2 ** (32 - Number(bits))) === Math.floor(n(base) / 2 ** (32 - Number(bits))) && mask >= 0;
  });
}
function syslogLine(line, from) {
  secStats.syslog.received++;
  if (!allowedSender(from)) {
    secStats.syslog.refused++;
    return;
  }
  secStats.syslog.lastAt = Date.now();
  secStats.syslog.lastFrom = String(from).replace(/^::ffff:/, '');
  const e = parseSecurityLine(line);
  if (e && securityRecord(e, 'syslog')) secStats.syslog.kept++;
}
function scheduleSyslog() {
  for (const s of syslogServers) s.close();
  syslogServers = [];
  secStats.syslog.listening = false;
  secStats.syslog.error = null;
  const sy = config.security.syslog;
  if (!sy.enabled || !secDb) return;
  // the dashboard's own address; behind a proxy on 127.0.0.1 the gateway can't reach that, so then
  // every address (the senders are still checked: private addresses, or the ones listed)
  const bindHost = (process.env.SYSLOG_HOST || (/^(127\.|::1$|localhost$)/.test(HOST) ? '0.0.0.0' : HOST)).trim();
  secStats.syslog.bind = bindHost;
  const udp = dgram.createSocket(net.isIPv6(bindHost) ? 'udp6' : 'udp4');
  udp.on('message', (msg, rinfo) => {
    for (const line of msg.toString('utf8').split(/\r?\n/)) if (line.trim()) syslogLine(line, rinfo.address);
  });
  udp.on('listening', () => (secStats.syslog.listening = true));
  udp.on('error', (e) => {
    secStats.syslog.error = e.code === 'EADDRINUSE' ? `Port ${sy.port} is in use` : e.code === 'EACCES' ? `Not allowed to use port ${sy.port}` : e.message;
    secStats.syslog.listening = false;
    udp.close();
  });
  udp.bind(sy.port, bindHost);
  const tcp = net.createServer((sock) => {
    if (!allowedSender(sock.remoteAddress)) {
      secStats.syslog.refused++;
      return sock.destroy();
    }
    let buf = '';
    sock.setTimeout(300000, () => sock.destroy());
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.length > 1 << 20) return sock.destroy();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        // octet-counted framing ("123 <134>…") is stripped
        if (line.trim()) syslogLine(line.replace(/^\d+ (?=<)/, ''), sock.remoteAddress);
      }
    });
    sock.on('error', () => {});
  });
  tcp.maxConnections = 20;
  tcp.on('error', () => {});
  tcp.listen(sy.port, bindHost);
  syslogServers = [udp, tcp];
}

// --- the UniFi API: the IPS events, every 5 minutes ---
async function unifiPost(h, password, apiPath, body) {
  const key = `${h.id}|${h.address}|${h.username}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = unifiSessions.get(key)?.cookie || (await unifiLogin(h, password));
    const csrf = unifiSessions.get(key)?.csrf;
    const r = await httpsRequest(connectHost(h), h.address, { method: 'POST', path: apiPath, body: JSON.stringify(body), headers: { Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, full: true, maxBytes: 16 << 20 });
    if (r.status === 401 && attempt === 0) {
      unifiSessions.delete(key);
      continue;
    }
    if (r.status < 200 || r.status >= 300) throw Object.assign(new UserError(`HTTP ${r.status}`), { status: r.status });
    if (!r.json) throw new UserError('Invalid JSON response');
    return r.json;
  }
  throw new UserError('UniFi session could not be established');
}
// a row from either API, made into an event: the legacy one has src_ip, dest_ip, inner_alert_*; the
// v2 system log is read loosely (its fields aren't documented): addresses and a signature where found
function apiEvent(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.src_ip || row.dest_ip || row.inner_alert_signature) {
    const src = ipOr(row.src_ip);
    const dst = ipOr(row.dest_ip);
    return { t: Number(row.timestamp) || Number(row.time) || Date.now(), kind: 'ips', action: /block|drop/i.test(row.inner_alert_action || 'blocked') ? 'blocked' : 'alerted',
      dir: src && dst ? (isPrivateIp(src) && !isPrivateIp(dst) ? 'out' : 'in') : null, src, dst, sport: Number(row.src_port) || null, dport: Number(row.dest_port) || null, proto: row.proto || null,
      srcCc: /^[A-Z]{2}$/.test(row.srcipCountry || '') ? row.srcipCountry : null, dstCc: /^[A-Z]{2}$/.test(row.dstipCountry || '') ? row.dstipCountry : null,
      client: row.src_name || row.hostname || null, clientMac: row.src_mac || null, sig: row.inner_alert_signature || row.msg || null, sigId: Number(row.inner_alert_signature_id) || null,
      policy: row.inner_alert_category || row.catname || null, risk: Number(row.inner_alert_severity) <= 1 ? 'high' : Number(row.inner_alert_severity) === 2 ? 'medium' : 'low', session: row.unique_alertid || row._id || null };
  }
  const flat = [];
  const walk = (o, k = '') => {
    if (o && typeof o === 'object') for (const [kk, v] of Object.entries(o)) walk(v, `${k}.${kk}`);
    else flat.push([k.toLowerCase(), o]);
  };
  walk(row);
  const find = (re) => flat.find(([k, v]) => re.test(k) && ipOr(v))?.[1] || null;
  const src = ipOr(find(/src|source|client/)) || null;
  const dst = ipOr(find(/dst|dest|target/)) || null;
  const text = String(row.message || row.msg || row.title || '');
  const ipsInText = [...text.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g)].map((m) => m[1]).filter((x) => net.isIPv4(x));
  const s2 = src || ipsInText[0] || null;
  const d2 = dst || ipsInText[1] || null;
  const subcat = String(row.subcategory || row.subCategory || '');
  return { t: Number(row.timestamp) || Date.parse(row.time) || Date.now(), kind: /INTRUSION|IPS|THREAT/i.test(subcat + (row.key || '')) ? 'ips' : 'firewall', action: 'blocked',
    dir: s2 && d2 ? (isPrivateIp(s2) && !isPrivateIp(d2) ? 'out' : 'in') : null, src: s2, dst: d2, sport: null, dport: Number(flat.find(([k]) => /dst.?port|dest.?port/.test(k))?.[1]) || null, proto: null,
    srcCc: null, dstCc: null, client: null, clientMac: null, sig: String(flat.find(([k]) => /signature|rule|policy/.test(k))?.[1] || row.title || text || '').slice(0, 160) || null, sigId: null, policy: null, risk: /HIGH/i.test(row.severity || '') ? 'high' : 'medium', session: row.id || row._id || null };
}
async function pollSecurityApi() {
  const a = config.security.api;
  const h = a.enabled && config.hosts.find((x) => x.id === a.hostId && x.type === 'unifi');
  if (!h || !secDb) return;
  const pw = decryptSecret(h);
  const end = Date.now();
  const start = Math.max(end - 24 * 3600e3, secStats.api.until || 0) - 10 * 60e3; // overlap; the same event is kept once
  let rows = null;
  let via = 'stat/ips/event';
  try {
    try {
      const j = await unifiPost(h, pw, '/proxy/network/api/s/default/stat/ips/event', { start, end, _limit: 2000 });
      rows = Array.isArray(j.data) ? j.data : Array.isArray(j) ? j : null;
    } catch (e) {
      if (e.status !== 404 && e.status !== 400) throw e;
    }
    // Network 10 and newer: the full system log, SECURITY (firewall blocks and IPS), page by page
    if (!rows?.length) {
      via = 'system log';
      rows = [];
      for (let page = 0; page < 10; page++) {
        const j = await unifiPost(h, pw, '/proxy/network/v2/api/site/default/system-log/all', { timestampFrom: start, timestampTo: end, categories: ['SECURITY'], pageNumber: page, pageSize: 100 });
        const list = Array.isArray(j) ? j : j.data || j.logs || j.items || [];
        rows.push(...list);
        if (list.length < 100) break;
      }
    }
    let kept = 0;
    let noAddress = 0;
    for (const row of rows) {
      const e = apiEvent(row);
      if (e && !e.src && !e.dst) noAddress++;
      if (e && (e.src || e.dst || e.sig) && securityRecord(e, 'api')) kept++;
    }
    // the last rows as UniFi sent them, for Admin (its format is not documented and may change)
    const sample = rows.length ? rows.slice(-3).map((r) => JSON.stringify(r, null, 1).slice(0, 2500)) : secStats.api.sample || [];
    secStats.api = { at: Date.now(), error: null, via, kept: (secStats.api.kept || 0) + kept, until: end, rows: rows.length, noAddress, sample };
  } catch (e) {
    secStats.api = { ...secStats.api, at: Date.now(), error: e.message };
  }
}

let secTimers = [];
function scheduleSecurity() {
  for (const t of secTimers) clearInterval(t);
  secTimers = [];
  if (!secDb && sqlite && securityOn()) {
    try {
      secDb = openSecurityDb();
    } catch (e) {
      log('The security database could not be opened:', e.message);
    }
  }
  scheduleSyslog();
  if (!securityOn()) return geoOpen('none'); // nothing downloaded or read while it is off
  scheduleGeo();
  pruneSecurity();
  try {
    dropInternal();
  } catch (e) {
    log('Network security: could not tidy away internal blocks:', e.message);
  }
  const t1 = setInterval(pruneSecurity, 3600e3);
  const t2 = setInterval(() => pollSecurityApi().catch(() => {}), 5 * 60e3);
  const t3 = setInterval(() => config.security.geo !== 'off' && Date.now() - geoDbs.at > 30 * 864e5 && geoDownload(config.security.geo).catch(() => {}), 24 * 3600e3);
  secTimers = [t1, t2, t3];
  for (const t of secTimers) t.unref();
  pollSecurityApi().catch(() => {});
}
const securityOn = () => config.security.syslog.enabled || config.security.api.enabled;

// Where you are, for the lines on the map: as set in Admin, else where your public IP is (from the
// UniFi console) by the location database
function securityHome() {
  const h = config.security.home;
  if (h && h.includes(',')) {
    const [lat, lon] = h.split(',').map(Number);
    return { lat, lon, cc: null, from: 'set' };
  }
  if (h) return { cc: h, lat: null, lon: null, from: 'set' };
  const ip = Object.values(alertState.wan || {}).find((x) => net.isIP(String(x)));
  const g = ip ? geoLookup(ip) : null;
  return g?.cc ? { cc: g.cc, lat: g.lat ?? null, lon: g.lon ?? null, from: 'ip' } : null;
}

// --- one address: who owns it (the registry's record, RDAP), its name (reverse DNS), where it is,
// and everything Lookout has kept from it. The registry and DNS answers are kept for a day ---
const ipInfoCache = new Map(); // ip -> { at, rdap, names }
let ipLookups = []; // times of the last registry look-ups (at most 30 a minute)
function rdapSummary(j) {
  const vcard = (e) => Object.fromEntries((e?.vcardArray?.[1] || []).filter((x) => Array.isArray(x)).map((x) => [x[0], Array.isArray(x[3]) ? x[3].filter(Boolean).join(', ') : x[3]]));
  const all = [];
  const walk = (list, depth) => {
    for (const e of Array.isArray(list) ? list : []) {
      if (depth > 4 || !e || typeof e !== 'object') continue;
      all.push(e);
      walk(e.entities, depth + 1);
    }
  };
  walk(j.entities, 0);
  const role = (r) => all.find((e) => Array.isArray(e.roles) && e.roles.includes(r));
  const owner = role('registrant') || role('administrative') || role('technical');
  const abuse = role('abuse');
  const text = (v, n = 200) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : null);
  const cidr = Array.isArray(j.cidr0_cidrs) && j.cidr0_cidrs[0] ? `${j.cidr0_cidrs[0].v4prefix || j.cidr0_cidrs[0].v6prefix}/${j.cidr0_cidrs[0].length}` : null;
  const ev = (a) => text((Array.isArray(j.events) ? j.events : []).find((e) => e?.eventAction === a)?.eventDate, 40);
  const descr = (Array.isArray(j.remarks) ? j.remarks : []).flatMap((r) => (Array.isArray(r?.description) ? r.description : [])).map((x) => text(x, 160)).filter(Boolean).slice(0, 3);
  const regHost = (() => {
    try {
      return new URL((Array.isArray(j.links) ? j.links : []).find((l) => l?.rel === 'self')?.href || j.port43 && `https://${j.port43}` || '').hostname || null;
    } catch {
      return null;
    }
  })();
  return {
    network: text(j.name, 100), handle: text(j.handle, 100), owner: text(vcard(owner).fn, 160), ownerHandle: text(owner?.handle, 60),
    kind: text(vcard(owner).kind, 40), address: text(vcard(owner).adr, 200), abuse: text(vcard(abuse).email, 120) || text(vcard(owner).email, 120),
    country: /^[A-Za-z]{2}$/.test(j.country || '') ? j.country.toUpperCase() : null,
    range: cidr || (j.startAddress && j.endAddress ? `${text(j.startAddress, 45)} – ${text(j.endAddress, 45)}` : null),
    registered: ev('registration'), changed: ev('last changed'), remarks: descr, registry: regHost,
  };
}
async function securityIpInfo(ip, { lookup = true } = {}) {
  const priv = isPrivateIp(ip);
  const g = priv ? null : geoLookup(ip);
  let cached = ipInfoCache.get(ip);
  if (cached && Date.now() - cached.at > 864e5) cached = null;
  if (!cached && !priv && lookup) {
    const now = Date.now();
    ipLookups = ipLookups.filter((t) => now - t < 60e3);
    let rdap = null;
    let rdapError = null;
    if (ipLookups.length >= 30) rdapError = 'Too many look-ups just now; try again in a minute';
    else {
      ipLookups.push(now);
      try {
        const r = await fetchPublic(`${RDAP_BASE}/ip/${encodeURIComponent(ip)}`, { accept: 'application/rdap+json, application/json', maxBytes: 512 << 10, agent: 'homelab-lookout (IP owner look-up)' });
        rdap = rdapSummary(JSON.parse(r.body.toString('utf8')));
      } catch (e) {
        rdapError = e instanceof UserError ? e.message : 'The registry did not answer';
      }
    }
    const names = await Promise.race([dns.promises.reverse(ip).catch(() => []), new Promise((r) => setTimeout(() => r([]), 3000))]);
    cached = { at: now, rdap, rdapError, names: names.slice(0, 4).map((n) => String(n).slice(0, 200)) };
    if (!rdapError) ipInfoCache.set(ip, cached);
    if (ipInfoCache.size > 500) ipInfoCache.delete(ipInfoCache.keys().next().value);
  }
  const q = (sql, ...a) => (secDb ? secDb.prepare(sql).all(...a) : []);
  // without the database: where the events kept say it is (UniFi's own region)
  const kept = g?.cc ? null : q('SELECT cc, city, lat, lon FROM events WHERE remote = ? AND cc IS NOT NULL ORDER BY city IS NULL LIMIT 1', ip)[0];
  const geo = g?.cc ? { cc: g.cc, city: g.city, lat: g.lat, lon: g.lon } : kept ? { cc: kept.cc, city: kept.city, lat: kept.lat ?? null, lon: kept.lon ?? null } : null;
  const seen = q("SELECT count(*) n, min(t) first, max(t) last, sum(kind = 'ips') ips, sum(kind = 'firewall') fw, sum(dir = 'out') outs FROM events WHERE remote = ? OR src = ? OR dst = ?", ip, ip, ip)[0] || {};
  return {
    ip, private: priv, geo,
    owner: cached?.rdap || null, ownerError: cached?.rdapError || null, names: cached?.names || [],
    seen: { n: Number(seen.n || 0), first: seen.first || null, last: seen.last || null, ips: Number(seen.ips || 0), firewall: Number(seen.fw || 0), out: Number(seen.outs || 0), keptDays: config.security.keepEventsDays },
    signatures: q('SELECT sig, count(*) n, max(risk) risk FROM events WHERE (remote = ? OR src = ?) AND sig IS NOT NULL GROUP BY sig ORDER BY n DESC LIMIT 8', ip, ip),
    ports: q('SELECT dport, proto, count(*) n FROM events WHERE (remote = ? OR src = ?) AND dport IS NOT NULL GROUP BY dport, proto ORDER BY n DESC LIMIT 8', ip, ip),
    targets: q('SELECT coalesce(client, CASE WHEN dir = \'out\' THEN src ELSE dst END) who, count(*) n FROM events WHERE remote = ? GROUP BY who ORDER BY n DESC LIMIT 8', ip).filter((x) => x.who),
    events: q('SELECT t, kind, action, dir, dport, proto, sig, client, risk FROM events WHERE remote = ? OR src = ? OR dst = ? ORDER BY t DESC LIMIT 20', ip, ip, ip),
  };
}

// --- for the pages ---
const SEC_RANGES = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5, '1y': 365 * 864e5 };
function securitySummary(range = '24h', { detail = false } = {}) {
  if (!securityOn() || !secDb) return null;
  const ms = SEC_RANGES[range] || SEC_RANGES['24h'];
  const from = Date.now() - ms;
  const q = (sql, ...a) => secDb.prepare(sql).all(...a);
  const totals = Object.fromEntries(q('SELECT kind, sum(n) n FROM hourly WHERE hour >= ? GROUP BY kind', Math.floor(from / 3600e3) * 3600e3).map((r) => [r.kind, Number(r.n)]));
  const countries = q("SELECT cc, sum(n) n FROM hourly WHERE hour >= ? AND cc != '' GROUP BY cc ORDER BY n DESC", Math.floor(from / 3600e3) * 3600e3).map((r) => ({ cc: r.cc, n: Number(r.n) }));
  const cities = config.security.geo === 'city' ? q("SELECT city, cc, avg(lat) lat, avg(lon) lon, sum(n) n FROM hourly WHERE hour >= ? AND city != '' AND lat IS NOT NULL GROUP BY city, cc ORDER BY n DESC LIMIT 400", Math.floor(from / 3600e3) * 3600e3).map((r) => ({ city: r.city, cc: r.cc, lat: r.lat, lon: r.lon, n: Number(r.n) })) : [];
  const unknown = Number(q("SELECT sum(n) n FROM hourly WHERE hour >= ? AND cc = ''", Math.floor(from / 3600e3) * 3600e3)[0]?.n || 0);
  const inside = q("SELECT t, client, src, dst, dport, sig, risk, cc FROM events WHERE kind = 'ips' AND t >= ? AND (dir = 'out') ORDER BY t DESC LIMIT 20", from);
  // the lines on the map: from where (or, going out, to where), the busiest, from the events kept
  const flows = q('SELECT dir, cc, city, avg(lat) lat, avg(lon) lon, count(*) n FROM events WHERE t >= ? AND cc IS NOT NULL GROUP BY dir, cc, city ORDER BY n DESC LIMIT 24', from)
    .map((r) => ({ dir: r.dir === 'out' ? 'out' : 'in', cc: r.cc, city: r.city || null, lat: r.lat ?? null, lon: r.lon ?? null, n: Number(r.n) }));
  const out = { range, total: (totals.ips || 0) + (totals.firewall || 0), ips: totals.ips || 0, firewall: totals.firewall || 0, countries, cities, unknown, inside, flows, home: securityHome(), geo: config.security.geo };
  if (detail) {
    out.hours = q('SELECT hour, sum(n) n FROM hourly WHERE hour >= ? GROUP BY hour ORDER BY hour', Math.floor(from / 3600e3) * 3600e3).map((r) => [r.hour, Number(r.n)]);
    out.recent = q('SELECT t, kind, action, dir, remote, cc, city, dport, proto, sig, client, risk FROM events WHERE t >= ? ORDER BY t DESC LIMIT 50', from);
    out.signatures = q("SELECT sig, count(*) n FROM events WHERE t >= ? AND sig IS NOT NULL GROUP BY sig ORDER BY n DESC LIMIT 10", from);
    out.ports = q('SELECT dport, proto, count(*) n FROM events WHERE t >= ? AND dport IS NOT NULL GROUP BY dport, proto ORDER BY n DESC LIMIT 10', from);
    out.keptDays = config.security.keepEventsDays;
  }
  return out;
}

// How much room it takes, and an estimate for other choices: from the last week's pace
function securityStorage() {
  if (!secDb) return sqlite ? { bytes: 0, events: 0, hourly: 0, eventsPerDay: 0, countsPerDay: 0, perEventB: 260, perCountB: 70, geoBytes: 0 } : null;
  const one = (sql, ...a) => secDb.prepare(sql).get(...a);
  const bytes = (() => { try { return fs.statSync(SECURITY_DB).size + (fs.existsSync(`${SECURITY_DB}-wal`) ? fs.statSync(`${SECURITY_DB}-wal`).size : 0); } catch { return 0; } })();
  const events = Number(one('SELECT count(*) n FROM events').n);
  const hourly = Number(one('SELECT count(*) n FROM hourly').n);
  const since = Number(one('SELECT min(t) t FROM events').t || Date.now());
  const days = Math.max(1, (Date.now() - since) / 864e5);
  const perEventB = events ? Math.max(150, (bytes * 0.85) / Math.max(events, 1)) : 260;
  const perCountB = 70;
  const weekStart = Date.now() - 7 * 864e5;
  const eventsPerDay = Number(one('SELECT count(*) n FROM events WHERE t >= ?', weekStart).n) / Math.min(7, days);
  const countsPerDay = Number(one('SELECT count(*) n FROM hourly WHERE hour >= ?', weekStart).n) / Math.min(7, days);
  return { bytes, events, hourly, eventsPerDay: Math.round(eventsPerDay), countsPerDay: Math.round(countsPerDay), perEventB: Math.round(perEventB), perCountB, geoBytes: geoDbs.files.reduce((s, f) => s + f.db.size, 0) };
}

function securityAdminState() {
  const s = config.security;
  return {
    settings: s,
    sqlite: Boolean(sqlite),
    syslog: { ...secStats.syslog, port: s.syslog.port },
    api: { at: secStats.api.at, error: secStats.api.error, via: secStats.api.via, kept: secStats.api.kept, rows: secStats.api.rows ?? null, noAddress: secStats.api.noAddress ?? 0, sample: secStats.api.sample || [] },
    geo: { kind: geoDbs.kind, from: geoDbs.from, at: geoDbs.at, built: geoDbs.meta?.built || null, error: geoDbs.error, busy: geoDbs.busy, mirror: Boolean(geoDbs.mirror) },
    storage: securityStorage(),
    home: securityHome(),
    consoles: config.hosts.filter((h) => h.type === 'unifi').map((h) => ({ id: h.id, name: config.devices.find((d) => d.id === h.deviceId)?.name || h.name })),
    server: { addresses: localIPv4s().map((a) => a.address) },
  };
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'set-admin') return cliSetAdmin(arg);
  if (cmd === 'reset-network') {
    ensureDataDir();
    const raw = readJson(CONFIG_FILE, {});
    raw.settings = { ...(raw.settings || {}), server: structuredClone(DEFAULT_SETTINGS.server) };
    writeJsonAtomic(CONFIG_FILE, raw);
    console.log(`Web server reset to HTTPS port ${DEFAULT_SETTINGS.server.https.port} and HTTP port ${DEFAULT_SETTINGS.server.http.port} (redirect). Start the service again.`);
    return;
  }
  if (cmd) fatal(`Unknown command: ${cmd}`);

  const major = parseInt(process.versions.node, 10);
  if (major < 18) fatal('Node.js 18 or newer is required');
  if (process.getuid && process.getuid() === 0) fatal('Do not run as root; use the dedicated service user');
  process.umask(0o077);
  validateBindHost();
  ensureDataDir();
  KEY = loadKey();
  loadConfig();
  loadEnergy();
  loadClaudeData();
  loadHistory();
  loadAlertState();
  loadEvents();
  loadIncidents();
  loadPasskeys();
  loadUpdates();
  loadDocs();
  loadDocsHistory();
  loadConfigHistory();
  loadRemembered();
  loadSessions();
  loadStatic();
  initAllowedHosts();
  DUMMY_HASH = await hashPassword(crypto.randomBytes(16).toString('hex'));

  tlsInfo = loadTls();
  if (!tlsInfo && config.settings.server.https.enabled) log('No TLS certificate found: serving plain HTTP only');
  try {
    await applyServer(config.settings.server);
  } catch (e) {
    fatal(`${e.message}. To go back to the default ports: node server.js reset-network`);
  }
  const urls = serverUrls();
  if (!readAdmin()) {
    setupCode = newSetupCode();
    const where = `${urls.https || urls.http}/setup`;
    log(`\n\n  No admin account yet. Open ${where}\n  and enter this setup code: ${setupCode}\n  (it changes on every restart${CONTAINER ? '' : '; or run: node server.js set-admin <username>'})\n`);
  }
  log(`Listening on ${[urls.https, urls.http && `${urls.http}${effectiveServer(config.settings.server).http.mode === 'redirect' ? ' (redirects to HTTPS)' : ''}`].filter(Boolean).join(' and ')}`);

  event('system', 'Dashboard started');
  // Node.js lines out of upstream support (no security fixes): 20 ended 2026-04-30
  const nodeEnd = NODE_END[major];
  if (nodeEnd && Date.now() > Date.parse(nodeEnd)) event('system', `Node.js ${process.versions.node} no longer gets security updates (support ended ${nodeEnd}); upgrade to Node.js 24`);
  schedulePolling();
  scheduleClaude();
  scheduleClimate();
  scheduleSecurity();
  setInterval(pruneEvents, 24 * 3600 * 1000).unref();
  setInterval(pruneIncidents, 24 * 3600 * 1000).unref();
  setInterval(() => incidentsDirty && saveIncidents(), 60 * 1000).unref();
  setInterval(saveEnergy, 5 * 60 * 1000).unref();
  setInterval(saveHistory, 5 * 60 * 1000).unref();
  setInterval(() => rememberedDirty && saveRemembered(), 5 * 60 * 1000).unref(); // "last used"
  setInterval(() => sessionsDirty && saveSessions(), 5 * 60 * 1000).unref();
  setInterval(backupTick, 30 * 1000).unref();
  setInterval(() => config.checkins.length && alertsSoon(), 30 * 1000).unref(); // a missed check-in needs no poll to be noticed
  setTimeout(updatesTick, 2 * 60 * 1000).unref(); // after the first polls, so Proxmox nodes are known
  setInterval(updatesTick, 5 * 60 * 1000).unref();
  const shutdown = () => {
    try {
      saveEnergy();
      saveHistory();
      histDb?.close(); // folds the write-ahead log into history.db
      secDb?.close();
      saveAlertState();
      if (rememberedDirty) saveRemembered();
      if (sessionsDirty) saveSessions();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => fatal(e && e.stack ? e.stack : String(e)));
