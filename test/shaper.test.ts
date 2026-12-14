import { describe, it, expect } from 'vitest';
import {
  sanitizeDeviceSetting,
  sanitizeSettings,
  buildShaperConfig,
  configsEqual,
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
