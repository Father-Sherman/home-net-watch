import fs from 'node:fs';
import os from 'node:os';

/**
 * Keeps a record of the times Home Net Watch wasn't protecting the house: the Pi was off or
 * unplugged ("power"), the app itself was stopped ("app"), or the network cable was out ("network").
 *
 * How: every minute the app saves a heartbeat. When it starts, a heartbeat older than a few minutes
 * means it was down in between. The Pi has no clock battery, so nothing is recorded until its clock
 * has been set from the internet; until then times could be wrong.
 */

export type OutageKind = 'power' | 'app' | 'network';
export interface Outage { from: number; to: number; kind: OutageKind }

export interface UptimeEnv {
  now(): number;
  /** True once the wall clock can be trusted. */
  clockOk(): boolean;
  /** When the computer started (ms). */
  bootTime(): number;
  /** When this app started (ms). */
  appStart(): number;
  /** Is the network cable connected? null = can't tell (e.g. on Windows). */
  linkUp(): boolean | null;
}

export interface SettingsStore {
  getSetting<T>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

const HEARTBEAT = 'uptime.heartbeat';
const OUTAGES = 'uptime.outages';
const NET_DOWN = 'uptime.netDownSince';
const SEEN = 'uptime.seenAt';

/** Gaps shorter than this are ordinary restarts (updates), not worth reporting. */
export const MIN_GAP_MS = 3 * 60_000;
const MIN_NET_MS = 30_000;
const KEEP_MS = 60 * 86_400_000;
const MAX_KEPT = 200;

export class UptimeWatch {
  private startChecked = false;

  constructor(private readonly store: SettingsStore, private readonly env: UptimeEnv) {}

  /** Call about once a minute (and once at start). */
  tick(): void {
    try {
      this.check();
    } catch (e) {
      // Never let the downtime record take down the DNS server.
      console.error('[uptime]', (e as Error).message);
    }
  }

  private check(): void {
    if (!this.env.clockOk()) return;
    const now = this.env.now();

    if (!this.startChecked) {
      this.startChecked = true;
      const last = this.store.getSetting<number>(HEARTBEAT);
      const start = this.env.appStart();
      if (typeof last === 'number' && start - last > MIN_GAP_MS) {
        // A cable outage still open from before a long stop ends where the app's record ends.
        // (After a quick restart it simply continues below.)
        const netDown = this.store.getSetting<number>(NET_DOWN);
        if (typeof netDown === 'number') {
          if (last - netDown >= MIN_NET_MS) this.add({ from: netDown, to: last, kind: 'network' });
          this.store.setSetting(NET_DOWN, null);
        }
        this.add({ from: last, to: start, kind: this.env.bootTime() > last ? 'power' : 'app' });
      }
    }

    const up = this.env.linkUp();
    const downSince = this.store.getSetting<number>(NET_DOWN);
    if (up === false && typeof downSince !== 'number') {
      this.store.setSetting(NET_DOWN, now);
    } else if (up !== false && typeof downSince === 'number') {
      if (now - downSince >= MIN_NET_MS) this.add({ from: downSince, to: now, kind: 'network' });
      this.store.setSetting(NET_DOWN, null);
    }

    this.store.setSetting(HEARTBEAT, now);
  }

  private add(o: Outage): void {
    const cutoff = this.env.now() - KEEP_MS;
    const list = this.all().filter((x) => x.to >= cutoff);
    list.push(o);
    list.sort((a, b) => a.from - b.from);
    this.store.setSetting(OUTAGES, list.slice(-MAX_KEPT));
  }

  all(): Outage[] {
    const list = this.store.getSetting<Outage[]>(OUTAGES);
    return Array.isArray(list) ? list : [];
  }

  /** Outages that ended after `since`, newest first, plus when they were last acknowledged. */
  report(since: number): { outages: Outage[]; seenAt: number } {
    return {
      outages: this.all().filter((o) => o.to >= since).sort((a, b) => b.from - a.from),
      seenAt: this.store.getSetting<number>(SEEN) ?? 0,
    };
  }

  /** "Got it": hides the warning until the next outage. */
  markSeen(): void {
    if (!this.env.clockOk()) return;
    this.store.setSetting(SEEN, this.env.now());
  }
}

/** The real computer: Linux clock-sync flag and network cable state. */
export function systemEnv(iface = 'eth0'): UptimeEnv {
  const syncDir = '/run/systemd/timesync';
  return {
    now: () => Date.now(),
    clockOk: () => {
      if (process.platform !== 'linux') return true;
      // systemd-timesyncd creates this file once the clock has been set from the internet.
      if (!fs.existsSync(syncDir)) return true;
      return fs.existsSync(`${syncDir}/synchronized`);
    },
    bootTime: () => Date.now() - os.uptime() * 1000,
    appStart: () => Date.now() - process.uptime() * 1000,
    linkUp: () => {
      if (process.platform !== 'linux') return null;
      const file = `/sys/class/net/${iface}/carrier`;
      if (!fs.existsSync(file)) return null;
      try {
        return fs.readFileSync(file, 'utf8').trim() === '1';
      } catch {
        return false; // reading fails while the interface is down
      }
    },
  };
}
