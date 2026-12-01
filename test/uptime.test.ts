import { describe, expect, it } from 'vitest';
import { UptimeWatch, type UptimeEnv } from '../src/uptime';

const MIN = 60_000;

function memStore() {
  const m = new Map<string, unknown>();
  return {
    getSetting: <T,>(k: string) => (m.has(k) ? (JSON.parse(JSON.stringify(m.get(k))) as T) : null),
    setSetting: (k: string, v: unknown) => void m.set(k, v),
  };
}

function env(over: Partial<UptimeEnv> & { t: { now: number } }): UptimeEnv {
  return {
    now: () => over.t.now,
    clockOk: over.clockOk ?? (() => true),
    bootTime: over.bootTime ?? (() => 0),
    appStart: over.appStart ?? (() => over.t.now),
    linkUp: over.linkUp ?? (() => true),
  };
}

describe('UptimeWatch', () => {
  it('records a power outage when the Pi booted after the last heartbeat', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    new UptimeWatch(store, env({ t })).tick(); // heartbeat at 1000 min
    t.now = 1_060 * MIN;
    const w = new UptimeWatch(store, env({ t, bootTime: () => 1_058 * MIN, appStart: () => 1_059 * MIN }));
    w.tick();
    expect(w.all()).toEqual([{ from: 1_000 * MIN, to: 1_059 * MIN, kind: 'power' }]);
  });

  it('calls it "app" when only Home Net Watch was stopped, and ignores short restarts', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    new UptimeWatch(store, env({ t })).tick();
    t.now = 1_001 * MIN;
    const quick = new UptimeWatch(store, env({ t, appStart: () => 1_000.5 * MIN }));
    quick.tick();
    expect(quick.all()).toEqual([]); // under 3 minutes: an update/restart
    t.now = 1_030 * MIN;
    const w = new UptimeWatch(store, env({ t, bootTime: () => 10 * MIN, appStart: () => 1_029 * MIN }));
    w.tick();
    expect(w.all()).toEqual([{ from: 1_001 * MIN, to: 1_029 * MIN, kind: 'app' }]);
  });

  it('waits for the clock to be set before judging anything', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    new UptimeWatch(store, env({ t })).tick();
    let synced = false;
    t.now = 900 * MIN; // Pi booted with a stale clock
    const w = new UptimeWatch(store, env({ t, clockOk: () => synced, bootTime: () => 1_050 * MIN, appStart: () => 1_051 * MIN }));
    w.tick();
    expect(w.all()).toEqual([]);
    expect(store.getSetting<number>('uptime.heartbeat')).toBe(1_000 * MIN); // untouched
    synced = true;
    t.now = 1_052 * MIN;
    w.tick();
    expect(w.all()).toEqual([{ from: 1_000 * MIN, to: 1_051 * MIN, kind: 'power' }]);
  });

  it('records the network cable being unplugged', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    let up = true;
    const w = new UptimeWatch(store, env({ t, linkUp: () => up }));
    w.tick();
    up = false; t.now = 1_001 * MIN; w.tick();
    t.now = 1_002 * MIN; w.tick();
    up = true; t.now = 1_010 * MIN; w.tick();
    expect(w.all()).toEqual([{ from: 1_001 * MIN, to: 1_010 * MIN, kind: 'network' }]);
  });

  it('keeps one cable outage across a quick app restart', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    let up = false;
    new UptimeWatch(store, env({ t, linkUp: () => up })).tick(); // cable out from 1000
    t.now = 1_001 * MIN;
    const w = new UptimeWatch(store, env({ t, linkUp: () => up, appStart: () => 1_000.9 * MIN }));
    w.tick();
    up = true; t.now = 1_005 * MIN; w.tick();
    expect(w.all()).toEqual([{ from: 1_000 * MIN, to: 1_005 * MIN, kind: 'network' }]);
  });

  it('never throws, even if saving fails', () => {
    const t = { now: 1_000 * MIN };
    const broken = { getSetting: () => null, setSetting: () => { throw new Error('disk full'); } };
    expect(() => new UptimeWatch(broken, env({ t })).tick()).not.toThrow();
  });

  it('report() filters by date and tracks "Got it"', () => {
    const store = memStore();
    const t = { now: 1_000 * MIN };
    new UptimeWatch(store, env({ t })).tick();
    t.now = 2_000 * MIN;
    const w = new UptimeWatch(store, env({ t, bootTime: () => 1_999 * MIN, appStart: () => 1_999 * MIN }));
    w.tick();
    expect(w.report(0).outages).toHaveLength(1);
    expect(w.report(1_999.5 * MIN).outages).toHaveLength(0);
    expect(w.report(0).seenAt).toBe(0);
    w.markSeen();
    expect(w.report(0).seenAt).toBe(2_000 * MIN);
  });
});
