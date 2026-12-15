import { execFile } from 'node:child_process';
import os from 'node:os';

export const THIS_PC = 'this-pc';

/** Parses Windows `arp -a` output into ip -> mac (aa:bb:cc:dd:ee:ff). */
export function parseArp(output: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})\s+\w+/gim;
  for (const m of output.matchAll(re)) {
    const mac = m[2].toLowerCase().replace(/-/g, ':');
    if (mac === 'ff:ff:ff:ff:ff:ff' || mac.startsWith('01:00:5e') || mac === '00:00:00:00:00:00') continue;
    map.set(m[1], mac);
  }
  return map;
}

/** Phones and tablets hide their real hardware address with a random one (one per network). */
export function isRandomizedMac(mac: string | null | undefined): boolean {
  if (!mac) return false;
  return (parseInt(mac.slice(0, 2), 16) & 0x02) === 0x02;
}

/** Parses Linux `ip neigh show` output into ip -> mac. Entries without an address (FAILED/INCOMPLETE) are skipped. */
export function parseIpNeigh(output: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /^(\d{1,3}(?:\.\d{1,3}){3})\s.*?\blladdr\s+([0-9a-f]{2}(?::[0-9a-f]{2}){5})\b/gim;
  for (const m of output.matchAll(re)) {
    const mac = m[2].toLowerCase();
    if (mac === 'ff:ff:ff:ff:ff:ff' || mac.startsWith('01:00:5e') || mac === '00:00:00:00:00:00') continue;
    map.set(m[1], mac);
  }
  return map;
}

/** Reads the neighbour (ARP) table in whichever format this system uses. */
export function parseNeighbors(output: string): Map<string, string> {
  return /\blladdr\b/.test(output) ? parseIpNeigh(output) : parseArp(output);
}

function runArp(): Promise<string> {
  const [cmd, args] = process.platform === 'win32' ? ['arp', ['-a']] : ['ip', ['-4', 'neigh', 'show']];
  return new Promise((resolve, reject) =>
    execFile(cmd as string, args as string[], { windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
  );
}

function localIps(): Set<string> {
  const ips = new Set(['127.0.0.1']);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) ips.add(a.address);
  return ips;
}

export interface Resolved { key: string; mac: string | null }

/**
 * Works out which device sent a lookup. Devices are identified by hardware (MAC)
 * address from the ARP table, so a name you give a device survives IP changes.
 * Until the MAC is known, the device is tracked as "ip:<address>" and merged later.
 */
export class DeviceResolver {
  private ipToMac = new Map<string, string>();
  private readonly mine = localIps();
  private lastRefresh = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly onMacLearned: (ip: string, mac: string) => void,
    private readonly arp: () => Promise<string> = runArp,
    // Maps a device's MAC to the named device it's been linked to, so a rotated address is
    // attributed to the same device. Identity is by MAC; the returned key may be a different MAC.
    private readonly canonical: (mac: string) => string = (m) => m,
  ) {}

  resolve(ip: string): Resolved {
    if (this.mine.has(ip)) return { key: THIS_PC, mac: null };
    const mac = this.ipToMac.get(ip);
    if (mac) {
      // Re-check now and then: the router may have handed this address to a different device.
      this.requestRefresh(60_000);
      return { key: this.canonical(mac), mac };
    }
    this.requestRefresh();
    return { key: `ip:${ip}`, mac: null };
  }

  requestRefresh(minGapMs = 5000): void {
    if (Date.now() - this.lastRefresh < minGapMs) return;
    void this.refresh();
  }

  /** Is this IP in the live neighbour table right now? */
  hasIp(ip: string): boolean {
    this.requestRefresh(60_000);
    return this.ipToMac.has(ip);
  }

  /**
   * The IP currently mapped to this MAC in the live neighbour table, or null if
   * the device isn't present. Used to steer by a device's CURRENT address rather
   * than a stale stored one (so a rotated/offline device is never redirected).
   */
  currentIp(mac: string): string | null {
    this.requestRefresh(60_000);
    for (const [ip, m] of this.ipToMac) if (m === mac) return ip;
    return null;
  }

  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.lastRefresh = Date.now();
    this.inFlight = this.arp()
      .then((out) => {
        for (const [ip, mac] of parseNeighbors(out)) {
          if (this.ipToMac.get(ip) !== mac) {
            this.ipToMac.set(ip, mac);
            this.onMacLearned(ip, mac);
          }
        }
      })
      .catch(() => {})
      .finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
