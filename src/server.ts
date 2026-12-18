import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './store';
import { approvalName, approvedAllows, cleanSite, STARTER_SITES, type BlockRule } from './blocking';
import { APPS } from './domains';
import { Auth } from './auth';
import { limitKey, limitStatus, localDate, usedMinutes, type TimeLimit } from './timeLimits';
import { DEFAULT_STUDY_MINUTES, DEFAULT_STUDY_LOCK, studyLockStatus, lockMode, lockAllow, lockBlock, type StudyGate, type StudyLock } from './studyGate';
import { cleanIp, isLocalAddress } from './dnsProxy';
import { sanitizeDeviceSetting, sanitizeSettings, statsAreFresh, isDefaultSetting, type ShaperSettings, type ShaperStats, type EnrollStatus } from './shaper';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const DAY = 86_400_000;

export interface UptimeHooks { report(since: number): { outages: { from: number; to: number; kind: string }[]; seenAt: number }; markSeen(): void }
export interface ServerInfo {
  dnsListening: boolean; dnsError: string | null; upstreams: string[]; startedAt: number; platform?: string; uptime?: UptimeHooks;
  /** Order of the Wi-Fi network sections on the Devices screen (from data/config.json). */
  networkOrder?: string[];
  /** Resolve the device key of whoever is viewing the dashboard, from their IP (the browsing device). */
  viewer?: (ip: string) => string;
}

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "2026-11-21" -> local midnight of that day */
function dayStart(date: string | null): number {
  const m = date?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return startOfToday();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/** Sent with every response: no framing, no guessing content types, no leaking URLs, only our own scripts. */
const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<any> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('too large');
  }
  return raw ? JSON.parse(raw) : {};
}

export interface RouterHooks {
  status(): unknown;
  sync(forceLogin?: boolean): Promise<unknown>;
}

const DAY_BITS = 127;

/** Checks and cleans a rule sent from the dashboard. Returns null if it isn't valid. */
export function cleanRule(body: any): Omit<BlockRule, 'id'> | null {
  const targetType = body?.targetType;
  if (!['app', 'domain', 'all'].includes(targetType)) return null;
  let target = typeof body.target === 'string' ? body.target.trim() : '';
  if (targetType === 'all') target = '*';
  if (targetType === 'app' && !APPS.some((a) => a.name === target)) return null;
  if (targetType === 'domain') {
    target = target.toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/^\*\./, '').replace(/\.+$/, '');
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(target)) return null;
  }
  const mins = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) < 1440 ? Number(v) : NaN);
  const startMin = mins(body.startMin);
  const endMin = mins(body.endMin);
  if (Number.isNaN(startMin) || Number.isNaN(endMin) || (startMin === null) !== (endMin === null)) return null;
  const days = body.days === undefined ? DAY_BITS : Number(body.days);
  if (!Number.isInteger(days) || days < 1 || days > DAY_BITS) return null;
  const device = typeof body.device === 'string' && body.device ? body.device : null;
  return { targetType, target, device, days, startMin, endMin, enabled: body.enabled !== false };
}

/** Checks a daily time limit sent by the dashboard. Uses the same checks as block rules for the app/site and days. */
export function cleanLimit(body: any): Omit<TimeLimit, 'id'> | null {
  if (!['app', 'domain'].includes(body?.targetType)) return null;
  if (body.device !== undefined && body.device !== null && typeof body.device !== 'string') return null;
  const base = cleanRule({ targetType: body.targetType, target: body.target, device: body.device, days: body.days });
  if (!base || base.targetType === 'all') return null;
  const minutes = Number(body.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return null;
  return { targetType: base.targetType, target: base.target, device: base.device, days: base.days, minutes, enabled: body.enabled !== false };
}

export interface ListHooks {
  status(): { id: string; name: string; domains: number; updatedAt: number | null; lastError: string | null }[];
  refresh(): Promise<void>;
}

export interface ShaperHooks {
  available: boolean;
  get(): ShaperSettings;
  save(next: ShaperSettings): void;
  stats(): ShaperStats | null;
  status?(): EnrollStatus[];
}

export interface BandwidthLiveDevice { key: string; ip: string; downBitsPerSec: number; upBitsPerSec: number; conns: number }
export interface BandwidthHooks {
  available: boolean;
  /** Live per-device internet rate from the router's NAT table, keyed by device key. */
  live(): Promise<{ ts: number; devices: BandwidthLiveDevice[] }>;
}

/**
 * Who may use a listener:
 * - "local": the machine itself (http://localhost), no password. Used on the PC, and on the Pi by its own scripts.
 * - "lan": other devices on the home network (https://<pi address>), password required.
 */
export interface Access {
  mode: 'local' | 'lan';
  /** Host names the dashboard may be reached under (DNS-rebinding protection). */
  hosts: string[];
  /** Required for "lan". */
  auth?: Auth;
}

const LOCAL_ACCESS: Access = { mode: 'local', hosts: ['localhost', '127.0.0.1'] };
/** Files the sign-in page needs before you're signed in. */
const PUBLIC_FILES = new Set(['/login.html', '/login.js', '/styles.css']);

function hostOf(header: string | undefined): string {
  const h = (header ?? '').toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

export function createHandler(
  store: Store,
  info: ServerInfo,
  router?: RouterHooks,
  onBlockingChanged: () => void = () => {},
  lists?: ListHooks,
  access: Access = LOCAL_ACCESS,
  shaper?: ShaperHooks,
  bandwidth?: BandwidthHooks,
): http.RequestListener {
  const scheme = access.mode === 'lan' ? 'https' : 'http';
  const originOk = (origin: string | undefined) => {
    if (!origin) return true;
    try {
      const u = new URL(origin);
      return u.protocol === `${scheme}:` && access.hosts.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  };
  const auth = access.auth;
  if (access.mode === 'lan' && !auth) throw new Error('the home-network dashboard needs a password check');

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const p = url.pathname;
      const clientIp = cleanIp(req.socket.remoteAddress ?? '');

      // Never serve anyone outside the home network, even if a router setting changes.
      if (!isLocalAddress(clientIp)) {
        req.socket.destroy();
        return;
      }
      // Reject requests that arrive under another host name (DNS rebinding).
      if (!access.hosts.includes(hostOf(req.headers.host))) return send(res, 403, { error: 'forbidden' });

      // Changes must come from the dashboard itself, not from another website open in the browser.
      if (p.startsWith('/api/') && req.method !== 'GET') {
        const okType = req.method === 'DELETE' || (req.headers['content-type'] ?? '').startsWith('application/json');
        if (!originOk(req.headers.origin) || !okType) return send(res, 403, { error: 'forbidden' });
      }

      if (auth) {
        if (req.method === 'POST' && p === '/api/login') {
          const body = await readJson(req);
          const r = await auth.login(body.password, clientIp);
          if (r.ok) return send(res, 200, { ok: true }, { 'Set-Cookie': Auth.cookie(r.token) });
          return send(res, r.reason === 'locked' ? 429 : 401, { ok: false, reason: r.reason, retryAfterSec: r.retryAfterSec });
        }
        if (req.method === 'POST' && p === '/api/logout') {
          auth.logout(req.headers.cookie);
          return send(res, 200, { ok: true }, { 'Set-Cookie': Auth.clearCookie() });
        }
        if (req.method === 'GET' && p === '/api/login-status') {
          return send(res, 200, { configured: auth.configured(), signedIn: auth.check(req.headers.cookie) });
        }
        if (!PUBLIC_FILES.has(p) && !auth.check(req.headers.cookie)) {
          if (p.startsWith('/api/')) return send(res, 401, { error: 'sign in first' });
          res.writeHead(302, { ...SECURITY_HEADERS, Location: '/login.html', 'Cache-Control': 'no-store' });
          return res.end();
        }
      }

      if (p.startsWith('/api/')) {
        store.flush();
        if (req.method === 'GET' && p === '/api/status') {
          const { uptime, viewer, ...rest } = info;
          return send(res, 200, { ...rest, ...store.stats(startOfToday()), router: router?.status() ?? null, now: Date.now(),
            downtime: uptime?.report(Date.now() - 30 * 86_400_000) ?? null });
        }
        // Which device is viewing the dashboard right now (resolved from the browsing device's address).
        if (req.method === 'GET' && p === '/api/whoami') {
          return send(res, 200, { key: info.viewer ? info.viewer(clientIp) : null });
        }
        if (req.method === 'POST' && p === '/api/downtime/seen') {
          info.uptime?.markSeen();
          return send(res, 200, { ok: true });
        }
        if (req.method === 'POST' && p === '/api/router/sync') {
          if (!router) return send(res, 404, { error: 'not available' });
          const body = await readJson(req);
          return send(res, 200, await router.sync(body.login === true));
        }
        if (req.method === 'GET' && p === '/api/devices') {
          const approved = store.blockSettings().approved;
          return send(res, 200, { devices: store.devices(startOfToday()).map((d) => ({ ...d, approvedOnly: !!approved[d.key]?.on })) });
        }
        const knownMatch = p.match(/^\/api\/devices\/([^/]+)\/known$/);
        if (knownMatch && req.method === 'POST') {
          const key = decodeURIComponent(knownMatch[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          store.markKnown(key);
          return send(res, 200, { ok: true });
        }
        const ackMatch = p.match(/^\/api\/devices\/([^/]+)\/ack-blocked$/);
        if (ackMatch && req.method === 'POST') {
          const key = decodeURIComponent(ackMatch[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          store.ackBlocked(key);
          return send(res, 200, { ok: true });
        }
        // Bandwidth shaping for one device: set caps/priority, or unenroll (enrolled:false).
        const shaperDev = p.match(/^\/api\/devices\/([^/]+)\/shaper$/);
        if (shaperDev && req.method === 'PUT') {
          if (!shaper?.available) return send(res, 404, { error: 'not available' });
          const key = decodeURIComponent(shaperDev[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          const b = await readJson(req);
          const cur = shaper.get();
          const devices = { ...cur.devices };
          if (b.enrolled === false) {
            delete devices[key];
          } else {
            // Merge onto the existing setting so changing one field (e.g. suspend)
            // doesn't clear the others.
            const prev = cur.devices[key] ?? {};
            const merged = sanitizeDeviceSetting({
              downKbit: 'downKbit' in b ? b.downKbit : prev.downKbit,
              upKbit: 'upKbit' in b ? b.upKbit : prev.upKbit,
              priority: 'priority' in b ? b.priority : prev.priority,
              suspended: 'suspended' in b ? b.suspended : prev.suspended,
            });
            // Every device is auto-managed at the P3 default when control is on, so we
            // only store an entry when it actually overrides something (a non-default
            // priority, a cap, or a suspend). A device back at defaults is pruned.
            if (isDefaultSetting(merged)) delete devices[key];
            else devices[key] = merged;
          }
          const next = sanitizeSettings({ ...cur, devices });
          shaper.save(next);
          return send(res, 200, { settings: next });
        }
        // "Approved sites only": switch it on/off for a device, or add/remove one site.
        const apMatch = p.match(/^\/api\/devices\/([^/]+)\/approved$/);
        if (apMatch && req.method === 'PUT') {
          const key = decodeURIComponent(apMatch[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          const b = await readJson(req);
          const settings = store.blockSettings();
          const cur = settings.approved[key] ?? { on: false, sites: [...STARTER_SITES] };
          const next = { on: typeof b.on === 'boolean' ? b.on : cur.on, sites: [...cur.sites] };
          if (b.add !== undefined) {
            const site = cleanSite(b.add);
            if (!site) return send(res, 400, { error: 'That is not a website address, or it is a shared service that would open far more than one site.' });
            if (!next.sites.includes(site)) {
              if (next.sites.length >= 500) return send(res, 400, { error: 'This device already has 500 approved sites.' });
              next.sites.push(site);
            }
          }
          if (typeof b.remove === 'string') next.sites = next.sites.filter((x) => x !== b.remove);
          store.setBlockSettings({ ...settings, approved: { ...settings.approved, [key]: next } });
          onBlockingChanged();
          return send(res, 200, { approved: next });
        }
        // "Study the scriptures first": switch the YouTube-until-study gate on/off for a device, or set its target minutes.
        const studyMatch = p.match(/^\/api\/devices\/([^/]+)\/study$/);
        if (studyMatch && req.method === 'PUT') {
          const key = decodeURIComponent(studyMatch[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          const b = await readJson(req);
          const settings = store.blockSettings();
          const cur = settings.studyGate?.[key] ?? { on: false, minutes: DEFAULT_STUDY_MINUTES };
          const next: StudyGate = {
            on: typeof b.on === 'boolean' ? b.on : cur.on,
            minutes: Number.isFinite(b.minutes) ? Math.max(1, Math.min(600, Math.round(b.minutes))) : cur.minutes,
          };
          store.setBlockSettings({ ...settings, studyGate: { ...settings.studyGate, [key]: next } });
          onBlockingChanged();
          return send(res, 200, { study: deviceStudy(store, key) });
        }
        // Device identity: attach this address to a named device (so its name/history/rules follow it), or detach it.
        const linkMatch = p.match(/^\/api\/devices\/([^/]+)\/link$/);
        if (linkMatch && req.method === 'POST') {
          const key = decodeURIComponent(linkMatch[1]);
          if (!store.device(key)) return send(res, 404, { error: 'not found' });
          const b = await readJson(req);
          if (typeof b.to !== 'string' || !store.device(b.to)) return send(res, 400, { error: 'pick a device to link to' });
          const r = store.linkDevice(key, b.to);
          if (!r.ok) return send(res, 400, { error: r.error ?? 'could not link' });
          onBlockingChanged();
          return send(res, 200, { ok: true, device: store.device(store.canonicalKey(b.to)) });
        }
        const unlinkMatch = p.match(/^\/api\/devices\/([^/]+)\/unlink$/);
        if (unlinkMatch && req.method === 'POST') {
          const key = decodeURIComponent(unlinkMatch[1]);
          const ok = store.unlinkDevice(key);
          if (ok) onBlockingChanged();
          return send(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not linked' });
        }
        const devMatch = p.match(/^\/api\/devices\/([^/]+)(\/activity)?$/);
        if (devMatch) {
          const key = decodeURIComponent(devMatch[1]);
          if (req.method === 'PATCH' && !devMatch[2]) {
            const body = await readJson(req);
            const ok = store.updateDevice(key, {
              label: typeof body.label === 'string' || body.label === null ? body.label : undefined,
              hidden: typeof body.hidden === 'boolean' ? body.hidden : undefined,
            });
            return ok ? send(res, 200, { device: store.device(key) }) : send(res, 404, { error: 'not found' });
          }
          if (req.method === 'GET' && devMatch[2]) {
            const device = store.device(key);
            if (!device) return send(res, 404, { error: 'not found' });
            const from = dayStart(url.searchParams.get('date'));
            const bg = url.searchParams.get('background') === '1';
            const monthStart = startOfToday() - 29 * DAY - 2 * 3600_000; // a little slack for clock changes
            return send(res, 200, { device, from, ...store.activity(key, from, from + DAY, bg), days: store.dailyActivity(key, monthStart),
              blockedNew: store.unackedBlocked(key, startOfToday()), ...approvedInfo(store, key), limits: deviceLimits(store, key), study: deviceStudy(store, key) });
          }
        }
        // ----- bandwidth shaping -----
        // Live per-device internet usage from the router's NAT table (every device, not just enrolled ones).
        if (p === '/api/bandwidth/live' && req.method === 'GET') {
          if (!bandwidth?.available) return send(res, 200, { available: false });
          try {
            const live = await bandwidth.live();
            return send(res, 200, { available: true, ts: live.ts, devices: live.devices });
          } catch {
            return send(res, 200, { available: true, error: 'Could not read the router just now.', devices: [] });
          }
        }
        if (p === '/api/shaper' && req.method === 'GET') {
          if (!shaper?.available) return send(res, 200, { available: false });
          const stats = shaper.stats();
          const status = shaper.status ? shaper.status() : [];
          return send(res, 200, { available: true, settings: shaper.get(), stats, status, live: statsAreFresh(stats), now: Date.now() });
        }
        if (p === '/api/shaper' && req.method === 'PUT') {
          if (!shaper?.available) return send(res, 404, { error: 'not available' });
          const b = await readJson(req);
          const cur = shaper.get();
          const next = sanitizeSettings({
            ...cur,
            enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled,
            downlinkKbit: b.downlinkKbit ?? cur.downlinkKbit,
            uplinkKbit: b.uplinkKbit ?? cur.uplinkKbit,
          });
          shaper.save(next);
          return send(res, 200, { settings: next });
        }

        // ----- blocking -----
        if (p === '/api/blocking' && req.method === 'GET') {
          return send(res, 200, {
            settings: store.blockSettings(),
            rules: store.blockRules(),
            limits: store.timeLimits(),
            apps: APPS.map((a) => ({ name: a.name, category: a.category })),
            lists: lists?.status() ?? [],
          });
        }
        if (p === '/api/blocking/settings' && req.method === 'PUT') {
          const b = await readJson(req);
          const cur = store.blockSettings();
          const next = {
            safeSearch: typeof b.safeSearch === 'boolean' ? b.safeSearch : cur.safeSearch,
            youtube: ['off', 'moderate', 'strict'].includes(b.youtube) ? b.youtube : cur.youtube,
            exempt: Array.isArray(b.exempt) ? b.exempt.filter((k: unknown) => typeof k === 'string').slice(0, 200) : cur.exempt,
            preventBypass: typeof b.preventBypass === 'boolean' ? b.preventBypass : cur.preventBypass,
            strictSearch: typeof b.strictSearch === 'boolean' ? b.strictSearch : cur.strictSearch,
            approved: cur.approved, // changed per device, through /api/devices/:key/approved
            studyGate: cur.studyGate, // changed per device, through /api/devices/:key/study
            studyLock: cur.studyLock, // changed through /api/studylock
            lists: Array.isArray(b.lists)
              ? b.lists.filter((id: unknown) => typeof id === 'string' && (lists?.status() ?? []).some((l) => l.id === id))
              : cur.lists,
          };
          store.setBlockSettings(next);
          onBlockingChanged();
          return send(res, 200, { settings: next });
        }
        // ----- household study lock: one device's scripture study brings a group of devices online -----
        if (p === '/api/studylock' && req.method === 'GET') {
          return send(res, 200, studyLockInfo(store));
        }
        if (p === '/api/studylock' && req.method === 'PUT') {
          const b = await readJson(req);
          const settings = store.blockSettings();
          const cur = settings.studyLock ?? DEFAULT_STUDY_LOCK;
          const knownKey = (k: unknown): k is string => typeof k === 'string' && !!store.device(k);
          const cleanHosts = (v: unknown): string[] | undefined => Array.isArray(v)
            ? [...new Set((v as unknown[]).filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter((x) => x && x.length <= 253))].slice(0, 500)
            : undefined;
          const next: StudyLock = {
            on: typeof b.on === 'boolean' ? b.on : cur.on,
            minutes: Number.isFinite(b.minutes) ? Math.max(1, Math.min(600, Math.round(b.minutes))) : cur.minutes,
            source: b.source === null ? null : knownKey(b.source) ? b.source : cur.source,
            devices: Array.isArray(b.devices) ? [...new Set<string>((b.devices as unknown[]).filter(knownKey))].slice(0, 200) : cur.devices,
            mode: b.mode === 'whitelist' || b.mode === 'blacklist' ? b.mode : lockMode(cur),
            allow: b.allow !== undefined ? (cleanHosts(b.allow) ?? []) : lockAllow(cur),
            block: b.block !== undefined ? (cleanHosts(b.block) ?? []) : lockBlock(cur),
          };
          store.setBlockSettings({ ...settings, studyLock: next });
          onBlockingChanged();
          return send(res, 200, studyLockInfo(store));
        }
        if (p === '/api/blocking/lists/refresh' && req.method === 'POST') {
          if (!lists) return send(res, 404, { error: 'not available' });
          await lists.refresh();
          return send(res, 200, { lists: lists.status() });
        }
        // ----- daily time limits -----
        if (p === '/api/limits' && req.method === 'POST') {
          const l = cleanLimit(await readJson(req));
          if (!l) return send(res, 400, { error: 'That time limit is missing something or has an invalid value.' });
          if (l.device && !store.device(l.device)) return send(res, 400, { error: 'Unknown device.' });
          const id = store.addTimeLimit(l);
          onBlockingChanged();
          return send(res, 200, { id, limits: store.timeLimits() });
        }
        const limMatch = p.match(/^\/api\/limits\/(\d+)(\/extra)?$/);
        if (limMatch) {
          const id = Number(limMatch[1]);
          const list = store.timeLimits();
          const cur = list.find((l) => l.id === id);
          if (!cur) return send(res, 404, { error: 'not found' });
          if (req.method === 'DELETE' && !limMatch[2]) {
            store.setTimeLimits(list.filter((l) => l.id !== id));
            onBlockingChanged();
            return send(res, 200, { limits: store.timeLimits() });
          }
          if (req.method === 'PATCH' && !limMatch[2]) {
            const b = await readJson(req);
            const next = cleanLimit({ ...cur, ...b });
            if (!next) return send(res, 400, { error: 'invalid time limit' });
            if (next.device && !store.device(next.device)) return send(res, 400, { error: 'Unknown device.' });
            store.setTimeLimits(list.map((l) => (l.id === id ? { ...next, id } : l)));
            onBlockingChanged();
            return send(res, 200, { limits: store.timeLimits() });
          }
          if (req.method === 'POST' && limMatch[2]) {
            const b = await readJson(req);
            const device = typeof b.device === 'string' ? b.device : '';
            const minutes = Number(b.minutes);
            if (!store.device(device) || (cur.device && cur.device !== device) || ![5, 15, 30, 60].includes(minutes)) {
              return send(res, 400, { error: 'invalid' });
            }
            store.addLimitBonus(localDate(new Date()), limitKey(id, device), minutes);
            onBlockingChanged();
            return send(res, 200, { ok: true });
          }
        }
        if (p === '/api/blocking/rules' && req.method === 'POST') {
          const rule = cleanRule(await readJson(req));
          if (!rule) return send(res, 400, { error: 'That rule is missing something or has an invalid value.' });
          const id = store.addBlockRule(rule);
          onBlockingChanged();
          return send(res, 200, { id, rules: store.blockRules() });
        }
        const ruleMatch = p.match(/^\/api\/blocking\/rules\/(\d+)$/);
        if (ruleMatch) {
          const id = Number(ruleMatch[1]);
          if (req.method === 'DELETE') {
            const ok = store.deleteBlockRule(id);
            onBlockingChanged();
            return ok ? send(res, 200, { rules: store.blockRules() }) : send(res, 404, { error: 'not found' });
          }
          if (req.method === 'PATCH') {
            const b = await readJson(req);
            const cur = store.blockRules().find((r) => r.id === id);
            if (!cur) return send(res, 404, { error: 'not found' });
            const rule = cleanRule({ ...cur, ...b });
            if (!rule) return send(res, 400, { error: 'invalid rule' });
            store.updateBlockRule(id, rule);
            onBlockingChanged();
            return send(res, 200, { rules: store.blockRules() });
          }
        }

        if (req.method === 'GET' && p === '/api/live') {
          return send(res, 200, { rows: store.live(Number(url.searchParams.get('after') ?? 0)) });
        }
        if (req.method === 'GET' && p === '/api/search') {
          const q = url.searchParams.get('q') ?? '';
          const days = Math.min(Number(url.searchParams.get('days') ?? 7), 365);
          return send(res, 200, { rows: q.trim() ? store.search(q, Date.now() - days * DAY) : [] });
        }
        if (p === '/api/watch') {
          if (req.method === 'GET') return send(res, 200, store.watch(Date.now() - 7 * DAY));
          if (req.method === 'POST') {
            const body = await readJson(req);
            if (typeof body.term === 'string') store.addWatchTerm(body.term);
            return send(res, 200, store.watch(Date.now() - 7 * DAY));
          }
        }
        const watchDel = p.match(/^\/api\/watch\/(.+)$/);
        if (req.method === 'DELETE' && watchDel) {
          store.removeWatchTerm(decodeURIComponent(watchDel[1]));
          return send(res, 200, store.watch(Date.now() - 7 * DAY));
        }
        return send(res, 404, { error: 'not found' });
      }

      // static files
      const rel = p === '/' ? 'index.html' : p.slice(1);
      const file = path.resolve(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      console.error('[web]', (e as Error).message ?? e);
      send(res, 500, { error: access.mode === 'local' ? String((e as Error).message ?? e) : 'Something went wrong.' });
    }
  };
}

/** The dashboard for this machine only (http://localhost), no password. */
export function createWebServer(
  store: Store,
  info: ServerInfo,
  router?: RouterHooks,
  onBlockingChanged: () => void = () => {},
  lists?: ListHooks,
  shaper?: ShaperHooks,
  bandwidth?: BandwidthHooks,
): http.Server {
  return http.createServer(createHandler(store, info, router, onBlockingChanged, lists, LOCAL_ACCESS, shaper, bandwidth));
}

/** The dashboard for the home network: HTTPS, password required. */
export function createLanServer(tls: { key: Buffer; cert: Buffer }, handler: http.RequestListener): https.Server {
  const server = https.createServer({ key: tls.key, cert: tls.cert, minVersion: 'TLSv1.2' }, handler);
  server.headersTimeout = 20_000;
  server.requestTimeout = 30_000;
  return server;
}

/**
 * Plain http on the home network. It only sends you on to the https address and hands out the
 * Pi's public certificate (so phones and PCs can trust the https page). Nothing private is served.
 */
export function createRedirectServer(hosts: string[], httpsPort: number, caCertDer: Buffer | null): http.Server {
  return http.createServer((req, res) => {
    if (!isLocalAddress(cleanIp(req.socket.remoteAddress ?? ''))) {
      req.socket.destroy();
      return;
    }
    const host = hostOf(req.headers.host);
    if (!hosts.includes(host)) {
      res.writeHead(403, SECURITY_HEADERS);
      return res.end('forbidden');
    }
    const p = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (p === '/homenetwatch-ca.crt' && caCertDer) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="homenetwatch-ca.crt"',
      });
      return res.end(caCertDer);
    }
    res.writeHead(301, { ...SECURITY_HEADERS, Location: `https://${host}${httpsPort === 443 ? '' : `:${httpsPort}`}/` });
    res.end();
  });
}

/** Names the home-network dashboard answers to: this machine's own IPv4 addresses and name.local. */
export function lanHosts(extra: string[] = [], ifaces = os.networkInterfaces(), hostname = os.hostname()): string[] {
  const hosts = new Set<string>();
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) hosts.add(a.address);
  }
  const name = hostname.toLowerCase();
  if (/^[a-z0-9-]+$/.test(name)) hosts.add(`${name}.local`);
  for (const h of extra) hosts.add(h.toLowerCase());
  return [...hosts];
}

/** The device page's "Approved sites only" section: the list, and what was stopped in the last week that still is. */
function approvedInfo(store: Store, key: string) {
  const a = store.blockSettings().approved[key] ?? { on: false, sites: [...STARTER_SITES] };
  const bySite = new Map<string, { site: string; tries: number; last: number }>();
  for (const t of store.notApproved(key, Date.now() - 7 * 86_400_000)) {
    if (approvedAllows(t.domain, a.sites)) continue; // allowed since
    const site = approvalName(t.domain);
    const cur = bySite.get(site) ?? { site, tries: 0, last: 0 };
    cur.tries += t.tries;
    cur.last = Math.max(cur.last, t.last);
    bySite.set(site, cur);
  }
  const tried = [...bySite.values()].sort((x, y) => y.tries - x.tries).slice(0, 25);
  return { approved: a, notApproved: tried };
}

/** The study gate for one device, with today's study minutes so far (shown on the device's page). */
function deviceStudy(store: Store, key: string) {
  const g = store.blockSettings().studyGate?.[key] ?? { on: false, minutes: DEFAULT_STUDY_MINUTES };
  const required = g.minutes > 0 ? g.minutes : DEFAULT_STUDY_MINUTES;
  const from = new Date().setHours(0, 0, 0, 0);
  const studied = usedMinutes(store.studyHits(from).get(key) ?? []);
  return { on: g.on, minutes: required, studied, required, earned: studied >= required };
}

/** The household study lock and today's live status (the source's study minutes, locked or not). */
function studyLockInfo(store: Store) {
  const settings = store.blockSettings();
  const stored = settings.studyLock ?? DEFAULT_STUDY_LOCK;
  // Resolve mode/allow/block defaults so the dashboard always gets concrete values to edit.
  const lock = { ...stored, mode: lockMode(stored), allow: lockAllow(stored), block: lockBlock(stored) };
  const status = studyLockStatus({ studyLock: () => lock, studyGates: () => settings.studyGate ?? {}, studyHits: (from) => store.studyHits(from) });
  return { lock, status };
}

/** Today's time limits that apply to one device, with minutes used so far (shown on the device's page). */
function deviceLimits(store: Store, key: string) {
  const now = new Date();
  const exempt = store.blockSettings().exempt.includes(key);
  const status = limitStatus(store, now).filter((s) => s.device === key);
  const bonus = store.limitBonus(localDate(now));
  // Limits for this device (or everyone) that it hasn't touched yet today still show, at 0 minutes.
  for (const l of store.timeLimits()) {
    if (!l.enabled || (l.device && l.device !== key) || (!l.device && exempt) || status.some((s) => s.id === l.id)) continue;
    if (!(l.days & (1 << now.getDay()))) continue;
    const extra = bonus[limitKey(l.id, key)] ?? 0;
    status.push({ id: l.id, target: l.target, targetType: l.targetType, device: key, minutes: l.minutes, bonus: extra, used: 0, done: l.minutes + extra <= 0 });
  }
  return status.sort((a, b) => a.id - b.id);
}
