import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { LimitWatch, limitStatus, localDate, usedMinutes } from '../src/timeLimits';
import { decide, DEFAULT_SETTINGS } from '../src/blocking';
import { Store, type LookupRow } from '../src/store';
import { classify } from '../src/domains';
import { cleanLimit, createWebServer } from '../src/server';

const MIN = 60_000;
const KID = 'aa:bb:cc:00:00:01';
const OTHER = 'aa:bb:cc:00:00:02';

function row(device: string, name: string, ts: number, extra: Partial<LookupRow> = {}): LookupRow {
  return { ts, ip: '192.168.0.50', device, mac: device, ...classify(name), qtype: 'A', rcode: 'NOERROR', ...extra };
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

describe('usedMinutes', () => {
  it('counts stretches of lookups, plus a minute each', () => {
    expect(usedMinutes([])).toBe(0);
    expect(usedMinutes([0])).toBe(1);
    expect(usedMinutes([0, 5 * MIN, 9 * MIN])).toBe(10); // one stretch, 9 min + 1
    expect(usedMinutes([0, 30 * MIN])).toBe(2); // two separate quick looks
    expect(usedMinutes([30 * MIN, 0, 4 * MIN])).toBe(6); // order doesn't matter
  });
  it('counts an app that only checks in now and then as a minute per lookup, not the whole stretch', () => {
    expect(usedMinutes([0, 9 * MIN, 18 * MIN, 27 * MIN])).toBe(4);
  });
  it('never counts time spent blocked, or the gap before extra time was given', () => {
    // Allowed until 0+5, blocked, extra time given at 8, allowed again at 9: two stretches.
    expect(usedMinutes([0, 2 * MIN, 5 * MIN, 9 * MIN, 11 * MIN], [7 * MIN])).toBe(6 + 3);
    expect(usedMinutes([0, 2 * MIN, 5 * MIN, 9 * MIN, 11 * MIN])).toBe(12);
  });
});

describe('time limits', () => {
  // Noon today, so a 20-minute stretch stays inside today.
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  const t0 = noon.getTime() - 25 * MIN;

  function setup() {
    const s = new Store(':memory:');
    for (let m = 0; m <= 20; m += 4) s.enqueue(row(KID, 'www.youtube.com', t0 + m * MIN)); // ~21 min of YouTube
    s.enqueue(row(OTHER, 'www.youtube.com', t0));
    s.enqueue(row(KID, 'www.roblox.com', t0));
    s.enqueue(row(KID, 'www.youtube.com', t0 - 30 * MIN, { blocked: true })); // blocked lookups don't count
    s.enqueue(row(KID, 'www.youtube.com', noon.getTime() - 30 * 3600_000)); // yesterday doesn't count
    s.flush();
    return s;
  }

  it('works out minutes used today per device and which are used up', () => {
    const s = setup();
    s.addTimeLimit({ targetType: 'app', target: 'YouTube', device: null, minutes: 20, days: 127, enabled: true });
    const st = limitStatus(s, noon);
    expect(st.find((x) => x.device === KID)).toMatchObject({ used: 21, done: true });
    expect(st.find((x) => x.device === OTHER)).toMatchObject({ used: 1, done: false });

    const w = new LimitWatch(s);
    w.refresh(noon);
    expect(w.blocks('rr3---sn-abc.googlevideo.com', KID, noon)).toMatchObject({ target: 'YouTube' });
    expect(w.blocks('www.youtube.com', OTHER, noon)).toBeNull();
    expect(w.blocks('www.roblox.com', KID, noon)).toBeNull();

    // +15 minutes today lifts it.
    s.addLimitBonus(localDate(noon), `1|${KID}`, 15);
    w.refresh(noon);
    expect(w.blocks('www.youtube.com', KID, noon)).toBeNull();
    expect(limitStatus(s, noon).find((x) => x.device === KID)).toMatchObject({ bonus: 15, done: false });
    // Extra time doesn't carry over to another day.
    expect(s.limitBonus('1999-01-01')).toEqual({});
  });

  it('only applies on its days, to its device, and while switched on', () => {
    const s = setup();
    const notToday = 127 & ~(1 << noon.getDay());
    s.addTimeLimit({ targetType: 'app', target: 'YouTube', device: KID, minutes: 5, days: notToday, enabled: true });
    s.addTimeLimit({ targetType: 'domain', target: 'roblox.com', device: OTHER, minutes: 1, days: 127, enabled: true });
    s.addTimeLimit({ targetType: 'domain', target: 'youtube.com', device: KID, minutes: 1, days: 127, enabled: false });
    const w = new LimitWatch(s);
    w.refresh(noon);
    expect(w.blocks('www.youtube.com', KID, noon)).toBeNull();
    expect(w.blocks('www.roblox.com', KID, noon)).toBeNull();
  });

  it('knows which sites a limit is counting for which device, used up or not', () => {
    const s = setup();
    s.addTimeLimit({ targetType: 'app', target: 'YouTube', device: KID, minutes: 500, days: 127, enabled: true });
    s.addTimeLimit({ targetType: 'domain', target: 'roblox.com', device: null, minutes: 500, days: 127, enabled: true });
    s.addTimeLimit({ targetType: 'domain', target: 'tiktok.com', device: KID, minutes: 5, days: 127, enabled: false });
    const w = new LimitWatch(s);
    w.refresh(noon);
    expect(w.watches('rr1---sn-x.googlevideo.com', KID, [], noon)).toBe(true);
    expect(w.watches('www.youtube.com', OTHER, [], noon)).toBe(false);
    expect(w.watches('www.roblox.com', OTHER, [], noon)).toBe(true);
    expect(w.watches('www.roblox.com', OTHER, [OTHER], noon)).toBe(false); // skip list
    expect(w.watches('www.tiktok.com', KID, [], noon)).toBe(false); // switched off
    expect(w.watches('www.google.com', KID, [], noon)).toBe(false);
  });

  it('leaves skip-list devices out of "each device" limits', () => {
    const s = setup();
    s.setBlockSettings({ ...DEFAULT_SETTINGS, exempt: [KID] });
    s.addTimeLimit({ targetType: 'app', target: 'YouTube', device: null, minutes: 1, days: 127, enabled: true });
    const st = limitStatus(s, noon);
    expect(st.map((x) => x.device)).toEqual([OTHER]);
  });

  it('merges extra time when an "ip:" device gets its hardware address', () => {
    const s = new Store(':memory:');
    s.enqueue(row('ip:192.168.0.9', 'a.com', Date.now()));
    s.flush();
    s.addLimitBonus(localDate(new Date()), '1|ip:192.168.0.9', 15);
    s.mergeDevice('192.168.0.9', 'aa:aa:aa:aa:aa:09');
    expect(s.limitBonus(localDate(new Date()))).toEqual({ '1|aa:aa:aa:aa:aa:09': 15 });
  });

  it('matches website limits on the site and its sub-addresses only', () => {
    const s = new Store(':memory:');
    s.enqueue(row(KID, 'www.roblox.com', noon.getTime() - MIN));
    s.enqueue(row(KID, 'roblox.com', noon.getTime() - MIN));
    s.enqueue(row(KID, 'cdn.roblox.com', noon.getTime() - MIN));
    s.flush();
    s.addTimeLimit({ targetType: 'domain', target: 'www.roblox.com', device: KID, minutes: 5, days: 127, enabled: true });
    expect(s.limitHits(s.timeLimits()[0], noon.getTime() - 3600_000).get(KID)?.allowed).toHaveLength(1);
  });

  it('blocks through decide() even for skip-list devices, and quietly', () => {
    const settings = { ...DEFAULT_SETTINGS, exempt: [KID] };
    const hit = (d: string, dev: string) => (dev === KID && d.endsWith('youtube.com') ? { id: 7 } : null);
    expect(decide('www.youtube.com', KID, [], settings, new Date(), () => null, hit))
      .toEqual({ action: 'block', reason: 'time-limit', ruleId: 7, list: 'time-limit' });
    expect(decide('www.youtube.com', OTHER, [], settings, new Date(), () => null, hit)).toEqual({ action: 'forward' });
  });

  it('follows a device when its "ip:" key becomes a hardware address', () => {
    const s = new Store(':memory:');
    s.enqueue(row('ip:192.168.0.9', 'a.com', Date.now()));
    s.flush();
    s.addTimeLimit({ targetType: 'app', target: 'YouTube', device: 'ip:192.168.0.9', minutes: 30, days: 127, enabled: true });
    s.mergeDevice('192.168.0.9', 'aa:aa:aa:aa:aa:09');
    expect(s.timeLimits()[0].device).toBe('aa:aa:aa:aa:aa:09');
  });

  it('validates limits from the dashboard', () => {
    expect(cleanLimit({ targetType: 'app', target: 'YouTube', minutes: 60 })).toMatchObject({ device: null, days: 127, minutes: 60 });
    expect(cleanLimit({ targetType: 'domain', target: 'https://www.Roblox.com/x', minutes: 30, device: KID }))
      .toMatchObject({ target: 'www.roblox.com', device: KID });
    expect(cleanLimit({ targetType: 'all', target: '*', minutes: 60 })).toBeNull();
    expect(cleanLimit({ targetType: 'app', target: 'YouTube', minutes: 0 })).toBeNull();
    expect(cleanLimit({ targetType: 'app', target: 'YouTube', minutes: 2000 })).toBeNull();
    expect(cleanLimit({ targetType: 'app', target: 'YouTube', minutes: '60; drop' })).toBeNull();
    expect(cleanLimit({ targetType: 'app', target: 'Nope', minutes: 60 })).toBeNull();
  });

  it('adds, changes, gives extra time and deletes through the API; the device page shows usage', async () => {
    const store = new Store(':memory:');
    store.enqueue(row(KID, 'www.youtube.com', Date.now() - MIN));
    store.flush();
    let reloads = 0;
    const server: http.Server = createWebServer(store, { dnsListening: true, dnsError: null, upstreams: [], startedAt: 0 }, undefined, () => reloads++);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = { 'Content-Type': 'application/json' };
    const call = (path: string, method: string, body?: unknown) => fetch(base + path, { method, headers: json, body: body ? JSON.stringify(body) : undefined });

    let res = await call('/api/limits', 'POST', { targetType: 'app', target: 'YouTube', minutes: 30, device: KID });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    expect((await call('/api/limits', 'POST', { targetType: 'app', target: 'YouTube', minutes: 30, device: 'nobody' })).status).toBe(400);
    res = await call(`/api/limits/${id}`, 'PATCH', { minutes: 45 });
    expect((await res.json()).limits[0].minutes).toBe(45);
    expect((await call(`/api/limits/${id}/extra`, 'POST', { device: KID, minutes: 15 })).status).toBe(200);
    expect((await call(`/api/limits/${id}/extra`, 'POST', { device: KID, minutes: 999 })).status).toBe(400);
    expect((await call(`/api/limits/${id}/extra`, 'POST', { device: OTHER, minutes: 15 })).status).toBe(400); // not this limit's device

    const act = await (await fetch(`${base}/api/devices/${encodeURIComponent(KID)}/activity`)).json();
    expect(act.limits).toEqual([expect.objectContaining({ id, target: 'YouTube', minutes: 45, bonus: 15, used: 1, done: false })]);
    expect((await (await fetch(`${base}/api/blocking`)).json()).limits).toHaveLength(1);

    res = await call(`/api/limits/${id}`, 'DELETE');
    expect((await res.json()).limits).toEqual([]);
    expect(store.addTimeLimit({ targetType: 'app', target: 'YouTube', device: KID, minutes: 5, days: 127, enabled: true })).not.toBe(id);
    expect(reloads).toBe(4);
    // Other websites can't change limits.
    res = await fetch(`${base}/api/limits`, { method: 'POST', headers: { ...json, Origin: 'https://evil.example' }, body: '{}' });
    expect(res.status).toBe(403);
  });
});
