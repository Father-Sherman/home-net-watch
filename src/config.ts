import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const list = (v: string | undefined, fallback: string) =>
  (v ?? fallback).split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Your own network's settings, in data/config.json (never part of the download, so updates keep it).
 * Every field is optional. See docs/CONFIG.md.
 */
export interface SiteConfig {
  /** Where lookups are forwarded, in order. Default: your router (found automatically), then Cloudflare 1.1.1.1. */
  upstreams?: string[];
  router?: {
    /** Router model to read device names and Wi-Fi networks from. Only "actiontec-c3000a" so far; default "none". */
    model?: 'none' | 'actiontec-c3000a';
    url?: string;
    username?: string;
    /** Router connection labels → the Wi-Fi network names to show, e.g. { "SSID 1": "Our Wi-Fi" }. */
    networks?: Record<string, string>;
  };
  /** Order of the Wi-Fi network sections on the Devices screen. */
  networkOrder?: string[];
}

export const CONFIG_FILE = process.env.HNW_CONFIG ?? path.join(APP_DIR, 'data', 'config.json');

export function readSiteConfig(file = CONFIG_FILE): SiteConfig {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return c && typeof c === 'object' ? c : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Could not read ${file}, using defaults: ${(e as Error).message}`);
    return {};
  }
}

/** The router's address (the default gateway), read from Linux's routing table. Null elsewhere or if not found. */
export function defaultGateway(routeTable?: string): string | null {
  let text = routeTable;
  if (text === undefined) {
    try { text = fs.readFileSync('/proc/net/route', 'utf8'); } catch { return null; }
  }
  for (const line of text.split('\n').slice(1)) {
    const [, dest, gw] = line.trim().split(/\s+/);
    if (dest === '00000000' && gw && gw !== '00000000') {
      const n = parseInt(gw, 16); // little-endian
      return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255].join('.');
    }
  }
  return null;
}

const site = readSiteConfig();
const gateway = defaultGateway();

export const config = {
  /** DNS server the whole house will use. */
  dnsHost: process.env.HNW_DNS_HOST ?? '0.0.0.0',
  dnsPort: Number(process.env.HNW_DNS_PORT ?? 53),
  /** Dashboard. Bound to this PC only so other devices on the network can't open it. */
  webHost: '127.0.0.1',
  webPort: Number(process.env.HNW_WEB_PORT ?? 8080),
  /** Where lookups are forwarded. The router first (keeps local names working), then a public fallback. */
  upstreams: process.env.HNW_UPSTREAMS ? list(process.env.HNW_UPSTREAMS, '')
    : site.upstreams?.length ? site.upstreams : [...(gateway ? [gateway] : []), '1.1.1.1'],
  /** Order of the Wi-Fi network sections on the Devices screen. */
  networkOrder: site.networkOrder ?? [],
  upstreamTimeoutMs: 2500,
  dbPath: process.env.HNW_DB ?? path.join(APP_DIR, 'data','homenetwatch.db'),
  retentionDays: Number(process.env.HNW_RETENTION_DAYS ?? 90),
  /** Category blocklists, refreshed weekly. */
  lists: {
    dir: path.join(APP_DIR, 'data', 'lists'),
    refreshDays: 7,
    defs: [
      {
        id: 'adult',
        name: 'Adult sites',
        // HaGeZi DNS Blocklists, "NSFW" list (domains only, each also covers its subdomains).
        url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/nsfw-onlydomains.txt',
      },
      {
        id: 'ads',
        name: 'Ads, trackers and scam sites',
        // HaGeZi DNS Blocklists, "Multi NORMAL" list (domains only, each also covers its subdomains).
        url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/multi-onlydomains.txt',
      },
      {
        id: 'bypass',
        name: 'Ways around this filter (private DNS, VPNs, proxies)',
        // HaGeZi DNS Blocklists, "DoH/VPN/TOR/Proxy Bypass" list (domains only, each also covers its subdomains).
        // Blocks the services browsers and apps use to send lookups around Home Net Watch.
        url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/doh-vpn-proxy-bypass-onlydomains.txt',
      },
      {
        id: 'gambling',
        name: 'Gambling and betting sites',
        // HaGeZi DNS Blocklists, "Gambling" full list (domains only, each also covers its subdomains). About 12 MB.
        url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/gambling-onlydomains.txt',
      },
    ],
  },
  /**
   * The dashboard for other devices on the home network (phone, PC): https with a password.
   * Only starts when a certificate exists (made on the Pi by scripts/pi/make-cert.sh).
   */
  lan: {
    httpsPort: Number(process.env.HNW_LAN_HTTPS_PORT ?? 443),
    httpPort: Number(process.env.HNW_LAN_HTTP_PORT ?? 80),
    /** Extra names the dashboard may be opened under; this machine's addresses and name are added automatically. */
    extraHosts: list(process.env.HNW_LAN_HOSTS, ''),
    tlsDir: path.join(APP_DIR, 'data', 'tls'),
    passwordFile: path.join(APP_DIR, 'data', 'dashboard-password'),
    sessionsFile: path.join(APP_DIR, 'data', 'sessions.json'),
  },
  /**
   * Bandwidth shaping (per-device usage, caps, priority). The privileged helper
   * scripts/pi/shaper.py watches configFile and writes live usage to statsFile.
   * Pi/Linux only; on other platforms the helper simply isn't installed.
   */
  shaper: {
    iface: process.env.HNW_SHAPER_IFACE ?? 'eth0',
    configFile: process.env.HNW_SHAPER_CONFIG ?? path.join(APP_DIR, 'data', 'shaper.json'),
    statsFile: process.env.HNW_SHAPER_STATS ?? path.join(APP_DIR, 'data', 'shaper-stats.json'),
    available: process.platform === 'linux',
  },
  router: {
    /** Reading the router's device list is optional and only some models are supported. */
    model: site.router?.model ?? 'none',
    base: process.env.HNW_ROUTER_URL ?? site.router?.url ?? `http://${gateway ?? '192.168.1.1'}`,
    username: process.env.HNW_ROUTER_USER ?? site.router?.username ?? 'admin',
    /**
     * Router admin password. On Windows: encrypted with DPAPI (only this Windows account can read it).
     * On the Pi: a file only the app's own system user can read.
     */
    passwordFile: path.join(APP_DIR, 'data', process.platform === 'win32' ? 'router-password.dpapi' : 'router-password'),
    syncMinutes: 5,
    /** Router "connection type" labels → the Wi-Fi network names shown in the dashboard. */
    networks: (JSON.parse(process.env.HNW_NETWORKS ?? 'null') ?? site.router?.networks ?? {}) as Record<string, string>,
  },
};
