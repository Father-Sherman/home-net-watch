import fs from 'node:fs';
import path from 'node:path';
import { isRandomizedMac } from './devices';

/**
 * Bandwidth shaping: per-device live usage, speed caps, and priority.
 *
 * The actual work (redirecting a device's traffic through the Pi at the ARP layer,
 * measuring it, and capping it) is done by a separate privileged helper,
 * scripts/pi/shaper.py, running as root in its own service. This module is the
 * unprivileged half: it turns the dashboard's settings into the small config file
 * the helper watches, and reads back the live usage the helper writes. The main
 * app never gets raw-socket or traffic-control powers.
 *
 * With nothing enrolled the helper is dormant and the network is untouched.
 */

export interface ShaperDeviceSetting {
  /** Download cap in kbit/s, or null for no cap (measure only). */
  downKbit: number | null;
  /** Upload cap in kbit/s, or null for no cap. */
  upKbit: number | null;
  /** 1 (highest priority on a busy line) to 5 (lowest). Default 3. */
  priority: number;
  /** Internet cut off for this device until resumed (works even if caps are off). */
  suspended: boolean;
}

export interface ShaperSettings {
  /** Master switch. Off = helper dormant, nothing redirected or shaped. */
  enabled: boolean;
  /** Internet download capacity in kbit/s. 0 = unknown (priority can't bite until set). */
  downlinkKbit: number;
  /** Internet upload capacity in kbit/s. 0 = unknown. */
  uplinkKbit: number;
  /** Per-device settings, keyed by device key (its MAC). */
  devices: Record<string, ShaperDeviceSetting>;
}

export const DEFAULT_SHAPER: ShaperSettings = { enabled: false, downlinkKbit: 0, uplinkKbit: 0, devices: {} };

export const MIN_CAP_KBIT = 64;          // a sensible floor; below this a link is unusable
export const MAX_CAP_KBIT = 1_000_000;   // 1 Gbit, the Pi's wired ceiling
export const MAX_UPLINK_KBIT = 10_000_000;
export const PRIORITIES = [1, 2, 3, 4, 5];
export const DEFAULT_PRIORITY = 3;

const isValidIp = (ip: string): boolean =>
  /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) && ip.split('.').every((p) => Number(p) <= 255);
const isValidMac = (mac: string): boolean => /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(mac);

function clampCap(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(MAX_CAP_KBIT, Math.max(MIN_CAP_KBIT, n));
}

function clampPriority(v: unknown): number {
  const n = Math.round(Number(v));
  return PRIORITIES.includes(n) ? n : DEFAULT_PRIORITY;
}

/** Validate and clamp a device setting coming from the dashboard. */
export function sanitizeDeviceSetting(raw: Partial<ShaperDeviceSetting>): ShaperDeviceSetting {
  return {
    downKbit: clampCap(raw.downKbit),
    upKbit: clampCap(raw.upKbit),
    priority: clampPriority(raw.priority),
    suspended: !!raw.suspended,
  };
}

/** A device entry with no cap, default priority and not suspended does nothing. */
export function isDefaultSetting(s: ShaperDeviceSetting): boolean {
  return s.downKbit === null && s.upKbit === null && s.priority === DEFAULT_PRIORITY && !s.suspended;
}

/** Validate the whole settings object (e.g. when read from storage or an API). */
export function sanitizeSettings(raw: Partial<ShaperSettings> | null | undefined): ShaperSettings {
  const devices: Record<string, ShaperDeviceSetting> = {};
  const src = raw?.devices && typeof raw.devices === 'object' ? raw.devices : {};
  for (const [key, s] of Object.entries(src)) {
    if (typeof key === 'string' && s && typeof s === 'object') devices[key] = sanitizeDeviceSetting(s);
  }
  const speed = (v: unknown) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) && n > 0 ? Math.min(MAX_UPLINK_KBIT, n) : 0;
  };
  return {
    enabled: !!raw?.enabled,
    downlinkKbit: speed(raw?.downlinkKbit),
    uplinkKbit: speed(raw?.uplinkKbit),
    devices,
  };
}

// ---- the file the helper watches ----

export interface ShaperConfigDevice {
  key: string;
  ip: string;
  mac: string;
  downKbit: number | null;
  upKbit: number | null;
  priority: number;
  suspended: boolean;
}

export interface ShaperConfig {
  enabled: boolean;
  iface: string;
  downlinkKbit: number;
  uplinkKbit: number;
  devices: ShaperConfigDevice[];
}

export interface DeviceAddr { ip: string | null; mac: string | null }
export type ResolveDevice = (key: string) => DeviceAddr | null;

/** A device with no override is managed at this default: default priority, no cap. */
export const DEFAULT_DEVICE_SETTING: ShaperDeviceSetting = { downKbit: null, upKbit: null, priority: DEFAULT_PRIORITY, suspended: false };

/**
 * The set of device keys to consider steering: when bandwidth control is on, every
 * device the Pi can see (the auto-manage candidates), plus any with a saved override
 * (e.g. a suspend, which must bite even while control is off).
 */
function keysToConsider(settings: ShaperSettings, candidates?: Iterable<string>): Set<string> {
  const keys = new Set<string>(Object.keys(settings.devices));
  if (settings.enabled) for (const k of candidates ?? []) keys.add(k);
  return keys;
}

/**
 * Build the helper's config from the settings. With bandwidth control on, EVERY device
 * the Pi can currently see is steered (auto-managed) at its override priority/caps or the
 * P3 default; with it off, only a suspended device is steered (to cut it off). A device is
 * only included if it is currently reachable with a valid IP and MAC (so we never redirect
 * a stale or unknown address) and is not on the skip list (e.g. the admin PC).
 */
export function buildShaperConfig(
  settings: ShaperSettings,
  opts: { iface: string; resolve: ResolveDevice; skip?: Iterable<string>; candidates?: Iterable<string> },
): ShaperConfig {
  const skip = new Set(opts.skip ?? []);
  const devices: ShaperConfigDevice[] = [];
  for (const key of keysToConsider(settings, opts.candidates)) {
    const s = settings.devices[key] ?? DEFAULT_DEVICE_SETTING;
    // A suspended device is steered (and cut off) even when bandwidth control is off.
    const active = s.suspended || settings.enabled;
    if (!active) continue;
    if (skip.has(key)) continue;
    const addr = opts.resolve(key);
    if (!addr || !addr.ip || !addr.mac) continue;
    if (!isValidIp(addr.ip) || !isValidMac(addr.mac)) continue;
    devices.push({ key, ip: addr.ip, mac: addr.mac.toLowerCase(), downKbit: s.downKbit, upKbit: s.upKbit, priority: s.priority, suspended: s.suspended });
  }
  return {
    enabled: devices.length > 0,
    iface: opts.iface,
    downlinkKbit: settings.downlinkKbit || 0,
    uplinkKbit: settings.uplinkKbit || 0,
    devices,
  };
}

export function configsEqual(a: ShaperConfig, b: ShaperConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- enrollment status (why a device is or isn't actually being steered) ----

/**
 * What is really happening to an enrolled device, so the dashboard can tell the
 * user the truth instead of silently doing nothing:
 *  - steered:  flowing through the Pi now; caps and priority apply.
 *  - disabled: bandwidth control is off and the device isn't suspended.
 *  - exempt:   on the skip list (e.g. the admin PC) — never redirected.
 *  - no-link:  the Pi has no hardware (MAC) address for it, so it can't be
 *              steered at the ARP layer. Happens when a device reaches the
 *              internet without ever talking to the Pi (seen only by IP).
 *  - offline:  we know its MAC but it isn't on the network right now — covers a
 *              phone whose rotating Wi-Fi address has changed, or a device that's
 *              powered off. We deliberately do NOT steer a stale address.
 */
export type SteerState = 'steered' | 'disabled' | 'exempt' | 'no-link' | 'offline';

export interface EnrollStatus {
  key: string;
  priority: number;
  suspended: boolean;
  downKbit: number | null;
  upKbit: number | null;
  state: SteerState;
  /** Enrolled under a randomized (private) Wi-Fi MAC, which phones rotate. */
  randomized: boolean;
}

export interface DeviceInfo {
  /** The device's stable hardware address, or null if only ever seen by IP. */
  mac: string | null;
  /** Is this device in the Pi's live neighbour table right now? */
  present: boolean;
}
export type DescribeDevice = (key: string) => DeviceInfo;

/**
 * Classify every enrolled device by whether it is actually being steered, and if
 * not, why. Kept in lockstep with buildShaperConfig: a device is 'steered' here
 * exactly when buildShaperConfig would include it.
 */
export function enrollmentStatus(
  settings: ShaperSettings,
  opts: { describe: DescribeDevice; skip?: Iterable<string>; candidates?: Iterable<string> },
): EnrollStatus[] {
  const skip = new Set(opts.skip ?? []);
  // Report on every auto-manage candidate too (not just overrides), so the dashboard can
  // show each device's real state. Candidates are considered even while control is off
  // (they'll read 'disabled'), so the UI always has a status for them.
  const keys = new Set<string>(Object.keys(settings.devices));
  for (const k of opts.candidates ?? []) keys.add(k);
  const out: EnrollStatus[] = [];
  for (const key of keys) {
    const s = settings.devices[key] ?? DEFAULT_DEVICE_SETTING;
    const active = s.suspended || settings.enabled;
    const info = opts.describe(key);
    let state: SteerState;
    if (!active) state = 'disabled';
    else if (skip.has(key)) state = 'exempt';
    else if (!info.mac || !isValidMac(info.mac)) state = 'no-link';
    else if (!info.present) state = 'offline';
    else state = 'steered';
    out.push({
      key,
      priority: s.priority,
      suspended: s.suspended,
      downKbit: s.downKbit,
      upKbit: s.upKbit,
      state,
      randomized: isValidMac(key) && isRandomizedMac(key),
    });
  }
  return out;
}

// ---- the file the helper writes ----

export interface ShaperStatsDevice {
  ip: string;
  downBitsPerSec: number;
  upBitsPerSec: number;
  downCapKbit: number | null;
  upCapKbit: number | null;
  priority: number;
  suspended?: boolean;
}

export interface ShaperStats {
  ts: number;
  active: boolean;
  iface?: string;
  devices: Record<string, ShaperStatsDevice>;
}

export function parseStats(text: string): ShaperStats | null {
  try {
    const o = JSON.parse(text);
    if (!o || typeof o !== 'object') return null;
    return {
      ts: Number(o.ts) || 0,
      active: !!o.active,
      iface: typeof o.iface === 'string' ? o.iface : undefined,
      devices: o.devices && typeof o.devices === 'object' ? o.devices : {},
    };
  } catch {
    return null;
  }
}

/** Stats older than this are treated as stale (the helper isn't running). */
export const STATS_FRESH_MS = 5000;

export function statsAreFresh(stats: ShaperStats | null, now = Date.now()): boolean {
  return !!stats && stats.active && now - stats.ts < STATS_FRESH_MS;
}

// ---- controller used by the app ----

function writeAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.tmp-${path.basename(file)}-${process.pid}`);
  fs.writeFileSync(tmp, data, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

/**
 * Keeps the helper's config file in step with the current settings and device
 * addresses, and reads back the helper's live usage for the dashboard.
 */
export class ShaperController {
  private lastWritten: ShaperConfig | null = null;

  constructor(
    private readonly opts: {
      iface: string;
      configFile: string;
      statsFile: string;
      resolve: ResolveDevice;
      skip: () => Iterable<string>;
      candidates: () => Iterable<string>;
    },
  ) {}

  /** Regenerate the config file; writes only when it actually changed. */
  sync(settings: ShaperSettings): ShaperConfig {
    const config = buildShaperConfig(settings, { iface: this.opts.iface, resolve: this.opts.resolve, skip: this.opts.skip(), candidates: this.opts.candidates() });
    if (!this.lastWritten || !configsEqual(this.lastWritten, config)) {
      try {
        writeAtomic(this.opts.configFile, JSON.stringify(config, null, 2));
        this.lastWritten = config;
      } catch (e) {
        console.error(`[shaper] could not write config: ${(e as Error).message}`);
      }
    }
    return config;
  }

  /** The helper's latest usage report, or null if it isn't running / no file yet. */
  stats(): ShaperStats | null {
    try {
      return parseStats(fs.readFileSync(this.opts.statsFile, 'utf8'));
    } catch {
      return null;
    }
  }
}
