import { describe, it, expect } from 'vitest';
import {
  sanitizeDeviceSetting,
  sanitizeSettings,
  buildShaperConfig,
  configsEqual,
  enrollmentStatus,
  parseStats,
  statsAreFresh,
  DEFAULT_PRIORITY,
  MIN_CAP_KBIT,
  MAX_CAP_KBIT,
  type ShaperSettings,
} from '../src/shaper';

describe('sanitizeDeviceSetting', () => {
  it('clamps caps into range and keeps null for no cap', () => {
    expect(sanitizeDeviceSetting({ downKbit: 5000, upKbit: null, priority: 2 }))
      .toEqual({ downKbit: 5000, upKbit: null, priority: 2, suspended: false });
    expect(sanitizeDeviceSetting({ downKbit: 1, upKbit: 99_999_999, priority: 3 }))
      .toEqual({ downKbit: MIN_CAP_KBIT, upKbit: MAX_CAP_KBIT, priority: 3, suspended: false });
  });

  it('treats 0, negative, empty and junk as no cap', () => {
    for (const v of [0, -5, '', NaN, 'abc', undefined]) {
      expect(sanitizeDeviceSetting({ downKbit: v as never }).downKbit).toBeNull();
    }
  });

  it('defaults an out-of-range priority to the middle', () => {
    expect(sanitizeDeviceSetting({ priority: 9 }).priority).toBe(DEFAULT_PRIORITY);
    expect(sanitizeDeviceSetting({ priority: 0 }).priority).toBe(DEFAULT_PRIORITY);
    expect(sanitizeDeviceSetting({ priority: 1 }).priority).toBe(1);
  });
});

describe('sanitizeSettings', () => {
  it('fills defaults and drops bad device entries', () => {
    const s = sanitizeSettings({ enabled: true, uplinkKbit: -3, devices: { 'aa': { downKbit: 2000 } as never, 'bad': null as never } });
    expect(s.enabled).toBe(true);
    expect(s.uplinkKbit).toBe(0); // negative -> unknown
    expect(Object.keys(s.devices)).toEqual(['aa']);
    expect(s.devices.aa).toEqual({ downKbit: 2000, upKbit: null, priority: DEFAULT_PRIORITY, suspended: false });
  });

  it('returns a dormant default for null', () => {
    expect(sanitizeSettings(null)).toEqual({ enabled: false, downlinkKbit: 0, uplinkKbit: 0, devices: {} });
  });
});

const MAC = 'e6:af:8a:42:e3:f1';

function settings(over: Partial<ShaperSettings> = {}): ShaperSettings {
  return sanitizeSettings({ enabled: true, uplinkKbit: 20000, devices: { [MAC]: { downKbit: 5000, upKbit: null, priority: 3, suspended: false } }, ...over });
}

describe('buildShaperConfig', () => {
  const resolve = (key: string) => (key === MAC ? { ip: '192.168.0.110', mac: MAC.toUpperCase() } : null);

  it('includes a reachable enrolled device and lowercases its MAC', () => {
    const c = buildShaperConfig(settings(), { iface: 'eth0', resolve });
    expect(c.enabled).toBe(true);
    expect(c.iface).toBe('eth0');
    expect(c.devices).toEqual([{ key: MAC, ip: '192.168.0.110', mac: MAC, downKbit: 5000, upKbit: null, priority: 3, suspended: false }]);
  });

  it('is disabled when the master switch is off', () => {
    const c = buildShaperConfig(settings({ enabled: false }), { iface: 'eth0', resolve });
    expect(c.enabled).toBe(false);
    expect(c.devices).toEqual([]);
  });

  it('skips a device with no current address (never redirects a stale/unknown IP)', () => {
    const c = buildShaperConfig(settings(), { iface: 'eth0', resolve: () => null });
    expect(c.enabled).toBe(false); // no steerable device -> dormant
    expect(c.devices).toEqual([]);
  });

  it('skips a device with an invalid ip or mac', () => {
    const bad = buildShaperConfig(settings(), { iface: 'eth0', resolve: () => ({ ip: '999.1.1.1', mac: MAC }) });
    expect(bad.devices).toEqual([]);
    const bad2 = buildShaperConfig(settings(), { iface: 'eth0', resolve: () => ({ ip: '192.168.0.110', mac: 'nope' }) });
    expect(bad2.devices).toEqual([]);
  });

  it('honours the skip list (e.g. the admin PC)', () => {
    const c = buildShaperConfig(settings(), { iface: 'eth0', resolve, skip: [MAC] });
    expect(c.devices).toEqual([]);
  });

  it('redirects a suspended device even when bandwidth control is off', () => {
    const s = sanitizeSettings({ enabled: false, uplinkKbit: 0, devices: { [MAC]: { suspended: true } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve });
    expect(c.enabled).toBe(true);
    expect(c.devices).toEqual([{ key: MAC, ip: '192.168.0.110', mac: MAC, downKbit: null, upKbit: null, priority: 3, suspended: true }]);
  });

  it('does not redirect a capped device while bandwidth control is off', () => {
    const s = sanitizeSettings({ enabled: false, uplinkKbit: 20000, devices: { [MAC]: { downKbit: 5000 } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve });
    expect(c.enabled).toBe(false);
    expect(c.devices).toEqual([]);
  });

  it('enrolls an added device at defaults (priority 3, no cap) once control is on', () => {
    // Presence in the list means enrolled - it is steered so it can be measured and
    // placed in the priority order, even with no cap and the default priority.
    const s = sanitizeSettings({ enabled: true, devices: { [MAC]: { priority: 3 } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve });
    expect(c.enabled).toBe(true);
    expect(c.devices).toEqual([{ key: MAC, ip: '192.168.0.110', mac: MAC, downKbit: null, upKbit: null, priority: 3, suspended: false }]);
  });

  it('carries the separate download/upload line speeds into the config', () => {
    const s = sanitizeSettings({ enabled: true, downlinkKbit: 200000, uplinkKbit: 20000, devices: { [MAC]: { priority: 1 } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve });
    expect(c.downlinkKbit).toBe(200000);
    expect(c.uplinkKbit).toBe(20000);
    expect(c.devices[0].priority).toBe(1);
  });

  it('still skips a suspended device with no current address', () => {
    const s = sanitizeSettings({ enabled: false, devices: { [MAC]: { suspended: true } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve: () => null });
    expect(c.devices).toEqual([]);
  });

  it('configsEqual detects changes', () => {
    const a = buildShaperConfig(settings(), { iface: 'eth0', resolve });
    const b = buildShaperConfig(settings(), { iface: 'eth0', resolve });
    expect(configsEqual(a, b)).toBe(true);
    const c = buildShaperConfig(settings({ uplinkKbit: 30000 }), { iface: 'eth0', resolve });
    expect(configsEqual(a, c)).toBe(false);
  });
});

describe('buildShaperConfig auto-manage (candidates)', () => {
  const MAC2 = '00:11:22:33:44:55';
  const resolveBoth = (key: string) =>
    key === MAC ? { ip: '192.168.0.110', mac: MAC } : key === MAC2 ? { ip: '192.168.0.111', mac: MAC2 } : null;

  it('steers a candidate with no saved override at the P3 default when control is on', () => {
    const s = sanitizeSettings({ enabled: true, devices: {} }); // nothing enrolled explicitly
    const c = buildShaperConfig(s, { iface: 'eth0', resolve: resolveBoth, candidates: [MAC2] });
    expect(c.enabled).toBe(true);
    expect(c.devices).toEqual([
      { key: MAC2, ip: '192.168.0.111', mac: MAC2, downKbit: null, upKbit: null, priority: DEFAULT_PRIORITY, suspended: false },
    ]);
  });

  it('applies a saved override on top of the auto-managed set', () => {
    const s = sanitizeSettings({ enabled: true, devices: { [MAC]: { priority: 1 } as never } });
    const c = buildShaperConfig(s, { iface: 'eth0', resolve: resolveBoth, candidates: [MAC, MAC2] });
    const prio = Object.fromEntries(c.devices.map((d) => [d.key, d.priority]));
    expect(prio[MAC]).toBe(1);                 // override honoured
    expect(prio[MAC2]).toBe(DEFAULT_PRIORITY); // default for the rest
  });

  it('does not steer candidates while control is off (only suspended overrides)', () => {
    const s = sanitizeSettings({ enabled: false, devices: {} });
    expect(buildShaperConfig(s, { iface: 'eth0', resolve: resolveBoth, candidates: [MAC, MAC2] }).devices).toEqual([]);
    const sus = sanitizeSettings({ enabled: false, devices: { [MAC]: { suspended: true } as never } });
    const c = buildShaperConfig(sus, { iface: 'eth0', resolve: resolveBoth, candidates: [MAC, MAC2] });
    expect(c.devices.map((d) => d.key)).toEqual([MAC]); // the suspended one, nobody else
  });
});

describe('enrollmentStatus', () => {
  const RANDOM_MAC = MAC;                       // e6:.. has the locally-administered bit set
  const FIXED_MAC = '00:11:22:33:44:55';        // a real hardware address
  const present = (mac: string | null) => () => ({ mac, present: true });

  it('reports a present, steered device', () => {
    const st = enrollmentStatus(settings(), { describe: present(RANDOM_MAC) });
    expect(st).toHaveLength(1);
    expect(st[0]).toMatchObject({ key: MAC, state: 'steered', priority: 3, randomized: true });
  });

  it('flags a device the Pi has no MAC for as no-link (the bandwidth-page / IP-only case)', () => {
    const st = enrollmentStatus(settings(), { describe: () => ({ mac: null, present: false }) });
    expect(st[0].state).toBe('no-link');
  });

  it('flags an enrolled device that is not on the network now as offline (covers a rotated MAC)', () => {
    const st = enrollmentStatus(settings(), { describe: () => ({ mac: RANDOM_MAC, present: false }) });
    expect(st[0].state).toBe('offline');
    expect(st[0].randomized).toBe(true);
  });

  it('reports the admin PC / skip-listed device as exempt', () => {
    const st = enrollmentStatus(settings(), { describe: present(RANDOM_MAC), skip: [MAC] });
    expect(st[0].state).toBe('exempt');
  });

  it('reports disabled when bandwidth control is off and the device is not suspended', () => {
    const st = enrollmentStatus(settings({ enabled: false }), { describe: present(RANDOM_MAC) });
    expect(st[0].state).toBe('disabled');
  });

  it('a suspended device is steered even while bandwidth control is off', () => {
    const s = sanitizeSettings({ enabled: false, devices: { [MAC]: { suspended: true } as never } });
    const st = enrollmentStatus(s, { describe: present(RANDOM_MAC) });
    expect(st[0].state).toBe('steered');
  });

  it('reports an auto-managed candidate with no override as steered at P3', () => {
    const s = sanitizeSettings({ enabled: true, devices: {} });
    const st = enrollmentStatus(s, { describe: () => ({ mac: FIXED_MAC, present: true }), candidates: [FIXED_MAC] });
    expect(st).toHaveLength(1);
    expect(st[0]).toMatchObject({ key: FIXED_MAC, state: 'steered', priority: DEFAULT_PRIORITY });
  });

  it('marks a fixed hardware address as not randomized', () => {
    const s = sanitizeSettings({ enabled: true, devices: { [FIXED_MAC]: { priority: 2 } as never } });
    const st = enrollmentStatus(s, { describe: present(FIXED_MAC) });
    expect(st[0].randomized).toBe(false);
  });

  it("agrees with buildShaperConfig on exactly which devices are steered", () => {
    const resolve = (key: string) => (key === MAC ? { ip: '192.168.0.110', mac: MAC } : null);
    const cfg = buildShaperConfig(settings(), { iface: 'eth0', resolve });
    const steered = enrollmentStatus(settings(), { describe: present(MAC) }).filter((x) => x.state === 'steered').map((x) => x.key);
    expect(steered).toEqual(cfg.devices.map((d) => d.key));
  });
});

describe('parseStats / freshness', () => {
  it('parses a stats payload', () => {
    const s = parseStats(JSON.stringify({ ts: 123, active: true, iface: 'eth0', devices: { [MAC]: { ip: '192.168.0.110', downBitsPerSec: 800, upBitsPerSec: 100 } } }));
    expect(s?.active).toBe(true);
    expect(s?.devices[MAC].downBitsPerSec).toBe(800);
  });

  it('returns null on junk', () => {
    expect(parseStats('not json')).toBeNull();
    expect(parseStats('123')).toBeNull();
  });

  it('treats old or inactive stats as not fresh', () => {
    const now = 1_000_000;
    expect(statsAreFresh({ ts: now - 1000, active: true, devices: {} }, now)).toBe(true);
    expect(statsAreFresh({ ts: now - 60_000, active: true, devices: {} }, now)).toBe(false);
    expect(statsAreFresh({ ts: now, active: false, devices: {} }, now)).toBe(false);
    expect(statsAreFresh(null, now)).toBe(false);
  });
});
