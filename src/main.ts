import { config } from './config';
import { startDnsProxy, type RunningProxy } from './dnsProxy';
import { classify } from './domains';
import { DeviceResolver } from './devices';
import { Store } from './store';
import fs from 'node:fs';
import path from 'node:path';
import { createHandler, createLanServer, createRedirectServer, createWebServer, lanHosts, type ServerInfo } from './server';
import { Auth } from './auth';
import { RouterClient } from './router';
import { RouterSync } from './routerSync';
import { readSecret } from './secret';
import { decide } from './blocking';
import { BlockList } from './lists';
import { UptimeWatch, systemEnv } from './uptime';
import { LimitWatch } from './timeLimits';
import { StudyWatch, StudyLockWatch, DEFAULT_STUDY_LOCK } from './studyGate';
import { ShaperController, enrollmentStatus } from './shaper';
import { BandwidthMonitor } from './bandwidth';

const store = new Store(config.dbPath);
// One named device can own several addresses: a rotated/linked address (MAC) maps to the device
// it belongs to, so its lookups keep the right name, rules and limits. Refreshed in reloadBlocking().
let aliases = store.deviceAliases();
const devices = new DeviceResolver(
  (ip, mac) => {
    store.mergeDevice(ip, mac);
    reloadBlocking();
  },
  undefined,
  (mac) => aliases[mac] ?? mac,
);

// Blocking rules and settings are kept in memory and reloaded whenever they change.
const lists = config.lists.defs.map((d) => new BlockList(d, config.lists.dir));
for (const l of lists) l.loadFromDisk();
async function refreshLists(force = false) {
  for (const l of lists) {
    if (!force && !l.isStale(config.lists.refreshDays * 86_400_000)) continue;
    try {
      await l.refresh();
      console.log(`List "${l.def.name}": updated, ${l.size} sites.`);
    } catch (e) {
      console.error(`List "${l.def.name}": ${(e as Error).message}`);
    }
  }
}
const listMatch = (domain: string) => {
  for (const l of lists) if (blockSettings.lists.includes(l.def.id) && l.matches(domain)) return l.def.id;
  return null;
};

store.newDeviceBaseline(); // start new-device flags from the first run, so existing devices aren't flagged
let blockRules = store.blockRules();
let blockSettings = store.blockSettings();
// Daily time limits: recounted every minute (and when limits change) from the saved lookups.
const limitWatch = new LimitWatch(store);
const LIMIT_TTL = 30;
// "Study the scriptures first": per-device YouTube gate, recounted on the same cadence.
const studyWatch = new StudyWatch({
  studyGates: () => blockSettings.studyGate ?? {},
  studyHits: (from) => store.studyHits(from),
});
// Household "study lock": one device's scripture study brings a group of devices online.
const studyLockWatch = new StudyLockWatch({
  studyLock: () => blockSettings.studyLock ?? DEFAULT_STUDY_LOCK,
  studyGates: () => blockSettings.studyGate ?? {},
  studyHits: (from) => store.studyHits(from),
});

// Bandwidth shaping: the controller keeps the privileged helper's config file in
// step with the saved settings and current device addresses. Linux (the Pi) only.
const shaper = config.shaper.available
  ? new ShaperController({
      iface: config.shaper.iface,
      configFile: config.shaper.configFile,
      statsFile: config.shaper.statsFile,
      resolve: (key) => {
        // Steer by the device's CURRENT address from the live neighbour table,
        // never a stale stored one: a device we have no MAC for (seen only by IP),
        // or whose MAC isn't on the network now (powered off, or a rotated Wi-Fi
        // address), is not redirected rather than hijacking a recycled IP.
        const d = store.device(key);
        if (!d || !d.mac) return null;
        const ip = devices.currentIp(d.mac);
        return ip ? { ip, mac: d.mac } : null;
      },
      // Never redirect the admin PC(s) exempt from blocking.
      skip: () => blockSettings.exempt,
      // Auto-manage: when control is on, steer every device the Pi can see, at P3 by default.
      candidates: () => store.steerableKeys(),
    })
  : null;
function syncShaper() {
  shaper?.sync(store.shaperSettings());
}
// Why each enrolled device is or isn't actually being steered, for the dashboard.
function shaperStatus() {
  return enrollmentStatus(store.shaperSettings(), {
    skip: blockSettings.exempt,
    candidates: store.steerableKeys(),
    describe: (key) => {
      const d = store.device(key);
      return { mac: d?.mac ?? null, present: !!(d?.mac && devices.currentIp(d.mac)) };
    },
  });
}

function reloadBlocking() {
  blockRules = store.blockRules();
  blockSettings = store.blockSettings();
  aliases = store.deviceAliases();
  store.flush();
  limitWatch.refresh();
  studyWatch.refresh();
  studyLockWatch.refresh();
  syncShaper();
}

// Recognize devices that changed address: an unnamed address whose router name uniquely matches a
// named device is folded into it automatically (identical-model phones stay ambiguous — handled in the UI).
function runAutoMatch() {
  for (const m of store.autoMatches()) {
    if (store.linkDevice(m.from, m.to).ok) console.log(`Device: recognized "${m.label}" at a new address (${m.from}).`);
  }
  aliases = store.deviceAliases();
}
reloadBlocking();
setInterval(() => { store.flush(); limitWatch.refresh(); studyWatch.refresh(); studyLockWatch.refresh(); runAutoMatch(); }, 60_000);
// Record of times the Pi was off, unplugged, or Home Net Watch was stopped (shown on the dashboard).
const uptime = new UptimeWatch(store, systemEnv());
const info: ServerInfo = { dnsListening: false, dnsError: null, upstreams: config.upstreams, startedAt: Date.now(), platform: process.platform, uptime,
  networkOrder: config.networkOrder,
  // The device key of whoever is viewing the dashboard, from their address (so the UI can mark it).
  viewer: (ip) => devices.resolve(ip).key };

let proxy: RunningProxy | null = null;
try {
  proxy = await startDnsProxy({
    host: config.dnsHost,
    port: config.dnsPort,
    upstreams: config.upstreams,
    timeoutMs: config.upstreamTimeoutMs,
    decide: (name, _qtype, clientIp) => decide(name, devices.resolve(clientIp).key, blockRules, blockSettings, new Date(), listMatch,
      (domain, device) => {
        const l = limitWatch.blocks(domain, device);
        return l && (l.device !== null || !blockSettings.exempt.includes(device)) ? l : null; // "each device" skips the skip list
      },
      (domain, device) => studyWatch.blocks(domain, device),
      (domain, device) => studyLockWatch.blocks(domain, device)),
    // Sites under a time limit or study gate: devices may remember the answer for only LIMIT_TTL
    // seconds (see ProxyOptions.maxTtl), so a limit or an earned study gate takes effect quickly.
    maxTtl: (name, clientIp) => {
      const key = devices.resolve(clientIp).key;
      return limitWatch.watches(name, key, blockSettings.exempt) || studyWatch.watches(name, key) || studyLockWatch.watches(key) ? LIMIT_TTL : null;
    },
    onLookup: (e) => {
      const c = classify(e.name);
      const who = devices.resolve(e.clientIp);
      // Blocked ads/trackers and private-DNS/relay services are routine noise (phones and
      // browsers try them on their own): keep them as background so they don't crowd out
      // or red-flag the blocked attempts that matter (adult sites, your own rules).
      // Hidden search-result pictures are routine too (every image search triggers them).
      // Sites outside an "Approved sites only" list are quiet too: apps try dozens of them on their own.
      // They're listed on the device's page instead, with an Allow button.
      const quiet = e.outcome === 'blocked' && (e.list === 'ads' || e.list === 'bypass' || e.list === 'search-pictures' || e.list === 'not-approved' || e.list === 'time-limit' || e.list === 'study-gate' || e.list === 'study-lock');
      store.enqueue({ ts: e.ts, ip: e.clientIp, device: who.key, mac: who.mac, domain: c.domain, site: c.site, app: c.app, background: c.background || quiet, qtype: e.qtype, rcode: e.rcode, blocked: e.outcome === 'blocked', safesearch: e.outcome === 'safesearch', list: e.outcome === 'blocked' ? e.list ?? null : null });
    },
    onError: (err) => console.error('[dns]', err.message),
  });
  info.dnsListening = true;
  console.log(`DNS logger listening on ${config.dnsHost}:${proxy.udpPort} (forwarding to ${config.upstreams.join(', ')})`);
} catch (e) {
  info.dnsError = (e as Error).message;
  console.error(`Could not start the DNS logger on port ${config.dnsPort}: ${info.dnsError}`);
  console.error('The dashboard will still open so you can look at past activity.');
}

// Optional: read device names and Wi-Fi networks from a supported router (set in data/config.json).
const routerClient = config.router.model === 'actiontec-c3000a'
  ? new RouterClient(config.router.base, config.router.username, () => readSecret(config.router.passwordFile))
  : null;
const routerSync = routerClient ? new RouterSync(routerClient, store, config.router.passwordFile, config.router.networks) : undefined;

// Live per-device bandwidth, read passively from the router's NAT table (shares the router session
// with the name sync). Only polled when the dashboard's Bandwidth page asks for it.
const bandwidthMonitor = routerClient ? new BandwidthMonitor(() => routerClient.natBytes()) : null;
const bandwidthHooks = bandwidthMonitor
  ? {
      available: true,
      live: async () => {
        const { ts, rates } = await bandwidthMonitor.sample();
        const byKey = new Map<string, { key: string; ip: string; downBitsPerSec: number; upBitsPerSec: number; conns: number }>();
        for (const [ip, r] of rates) {
          const key = devices.resolve(ip).key;
          const e = byKey.get(key) ?? { key, ip, downBitsPerSec: 0, upBitsPerSec: 0, conns: 0 };
          e.downBitsPerSec += r.downBitsPerSec;
          e.upBitsPerSec += r.upBitsPerSec;
          e.conns += r.conns;
          byKey.set(key, e);
        }
        return { ts, devices: [...byKey.values()] };
      },
    }
  : undefined;

const listHooks = {
  status: () => lists.map((l) => l.status()),
  refresh: () => refreshLists(true),
};
const shaperHooks = shaper
  ? {
      available: true,
      get: () => store.shaperSettings(),
      save: (next: ReturnType<typeof store.shaperSettings>) => { store.setShaperSettings(next); syncShaper(); },
      stats: () => shaper.stats(),
      status: () => shaperStatus(),
    }
  : undefined;
const web = createWebServer(store, info, routerSync, reloadBlocking, listHooks, shaperHooks, bandwidthHooks);
web.on('error', (e) => {
  console.error(`Could not start the dashboard on port ${config.webPort}: ${e.message}`);
  process.exit(1);
});
web.listen(config.webPort, config.webHost, () => {
  console.log(`Dashboard: http://localhost:${config.webPort}`);
});

// Dashboard for the phone and PC: https + password, home network only. Needs a certificate.
const lanServers: { close: () => void }[] = [];
const tlsKey = path.join(config.lan.tlsDir, 'server.key');
const tlsCert = path.join(config.lan.tlsDir, 'server.crt');
if (fs.existsSync(tlsKey) && fs.existsSync(tlsCert)) {
  const hosts = lanHosts(config.lan.extraHosts);
  const auth = new Auth(config.lan.passwordFile, config.lan.sessionsFile);
  const handler = createHandler(store, info, routerSync, reloadBlocking, listHooks, { mode: 'lan', hosts, auth }, shaperHooks, bandwidthHooks);
  const lan = createLanServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, handler);
  lan.on('error', (e) => console.error(`Home-network dashboard: ${e.message}`));
  lan.listen(config.lan.httpsPort, '0.0.0.0', () => {
    console.log(`Home-network dashboard: https://${hosts.find((h) => /^\d/.test(h)) ?? hosts[0]}${config.lan.httpsPort === 443 ? '' : `:${config.lan.httpsPort}`} (password ${auth.configured() ? 'set' : 'NOT set yet'})`);
  });
  const caPath = path.join(config.lan.tlsDir, 'ca.der');
  const redirect = createRedirectServer(hosts, config.lan.httpsPort, fs.existsSync(caPath) ? fs.readFileSync(caPath) : null);
  redirect.on('error', (e) => console.error(`Home-network redirect: ${e.message}`));
  redirect.listen(config.lan.httpPort, '0.0.0.0');
  lanServers.push(lan, redirect);
}

void devices.refresh();
const timers = [
  setInterval(() => store.flush(), 1000),
  setInterval(() => devices.refresh(), 60_000),
  setInterval(() => store.prune(config.retentionDays), 6 * 3600_000),
  ...(routerSync ? [setInterval(() => void routerSync.sync().then(runAutoMatch), config.router.syncMinutes * 60_000)] : []),
  setInterval(() => void refreshLists(), 6 * 3600_000), // checks age; downloads only when a week old
  setInterval(() => uptime.tick(), 60_000),
  // Keep the shaper's config in step with devices' current addresses.
  ...(shaper ? [setInterval(syncShaper, 60_000)] : []),
];
void refreshLists();
uptime.tick();
void routerSync?.sync().then((r) => {
  if (r.ok) console.log(`Router: read ${r.devices} active devices.`);
  else if (r.error) console.log(`Router: ${r.error}`);
  runAutoMatch();
});
store.prune(config.retentionDays);
const reclassified = store.reclassify(classify);
if (reclassified) console.log(`Updated the site/app grouping for ${reclassified} addresses in past activity.`);

async function shutdown() {
  timers.forEach(clearInterval);
  await proxy?.close();
  web.close();
  for (const s of lanServers) s.close();
  store.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
