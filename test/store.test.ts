import { describe, expect, it } from 'vitest';
import { Store, type LookupRow } from '../src/store';
import { classify } from '../src/domains';

function row(device: string, name: string, ts: number, ip = '192.168.0.50'): LookupRow {
  const c = classify(name);
  return { ts, ip, device, mac: device.startsWith('ip:') ? null : device, domain: c.domain, site: c.site, app: c.app, background: c.background, qtype: 'A', rcode: 'NOERROR' };
}

describe('Store', () => {
  it('records lookups, summarizes devices and keeps labels through an ip->mac merge', () => {
    const s = new Store(':memory:');
    const now = Date.now();
    s.enqueue(row('ip:192.168.0.50', 'www.tiktok.com', now - 1000));
    s.flush();
    s.updateDevice('ip:192.168.0.50', { label: 'Kid tablet' });
    s.enqueue(row('ip:192.168.0.50', 'v1.tiktokcdn.com', now - 500)); // still pending during merge
    s.mergeDevice('192.168.0.50', 'aa:bb:cc:dd:ee:ff');
    s.enqueue(row('aa:bb:cc:dd:ee:ff', 'settings-win.data.microsoft.com', now));
    s.flush();

    const devs = s.devices(now - 3600_000);
    expect(devs).toHaveLength(1);
    expect(devs[0]).toMatchObject({ key: 'aa:bb:cc:dd:ee:ff', label: 'Kid tablet', lookups: 2 });
    expect(devs[0].top[0]).toMatchObject({ name: 'TikTok', isApp: true, lookups: 2, category: 'social' });

    const act = s.activity('aa:bb:cc:dd:ee:ff', now - 3600_000, now + 1, false);
    expect(act.total).toBe(2);
    expect(act.sessions).toHaveLength(1);
    expect(s.activity('aa:bb:cc:dd:ee:ff', now - 3600_000, now + 1, true).total).toBe(3);
  });

  it('summarizes each day for the calendar and flags blocked sites on the device card', () => {
    const s = new Store(':memory:');
    const today = new Date(); today.setHours(12, 0, 0, 0);
    const yesterday = today.getTime() - 86_400_000;
    const dev = 'aa:bb:cc:dd:ee:01';
    s.enqueue(row(dev, 'www.roblox.com', yesterday));
    s.enqueue(row(dev, 'www.roblox.com', yesterday + 1000));
    s.enqueue(row(dev, 'settings-win.data.microsoft.com', today.getTime() - 2 * 86_400_000)); // background only
    s.enqueue({ ...row(dev, 'www.pornhub.com', today.getTime()), blocked: true });
    s.flush();
    const iso = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    expect(s.dailyActivity(dev, today.getTime() - 5 * 86_400_000)).toEqual([
      { date: iso(today.getTime() - 2 * 86_400_000), lookups: 0, background: 1, blocked: 0 },
      { date: iso(yesterday), lookups: 2, background: 0, blocked: 0 },
      { date: iso(today.getTime()), lookups: 1, background: 0, blocked: 1 },
    ]);
    const card = s.devices(today.getTime() - 3600_000)[0];
    expect(card).toMatchObject({ blockedToday: 1, blockedSites: ['pornhub.com'], blockedNew: 1 });
    // "Got it" clears the red flag; a new attempt brings it back. The day's total stays.
    s.ackBlocked(dev, today.getTime() + 1);
    expect(s.devices(today.getTime() - 3600_000)[0]).toMatchObject({ blockedToday: 1, blockedNew: 0 });
    s.enqueue({ ...row(dev, 'www.xvideos.com', today.getTime() + 2), blocked: true });
    s.flush();
    expect(s.devices(today.getTime() - 3600_000)[0]).toMatchObject({ blockedToday: 2, blockedNew: 1 });
    expect(s.unackedBlocked(dev, today.getTime() - 3600_000)).toBe(1); // the device page's count
  });

  it('flags devices that joined after the baseline until named, hidden or okayed', () => {
    const s = new Store(':memory:');
    const now = Date.now();
    s.enqueue(row('aa:00:00:00:00:01', 'www.roblox.com', now - 10_000)); // already here
    s.flush();
    s.setSetting('devices.newSince', now - 5_000);
    for (const k of ['aa:00:00:00:00:02', 'aa:00:00:00:00:03', 'aa:00:00:00:00:04', 'aa:00:00:00:00:05']) s.enqueue(row(k, 'www.roblox.com', now));
    s.enqueue(row('ip:192.168.0.77', 'www.roblox.com', now)); // waiting for its hardware address: not flagged yet
    s.flush();
    const isNew = () => Object.fromEntries(s.devices(now - 60_000).map((d) => [d.key, d.isNew]));
    expect(isNew()).toEqual({ 'aa:00:00:00:00:01': false, 'aa:00:00:00:00:02': true, 'aa:00:00:00:00:03': true,
      'aa:00:00:00:00:04': true, 'aa:00:00:00:00:05': true, 'ip:192.168.0.77': false });
    s.updateDevice('aa:00:00:00:00:02', { label: 'Kid phone' });
    s.updateDevice('aa:00:00:00:00:03', { hidden: true });
    s.markKnown('aa:00:00:00:00:04');
    expect(isNew()['aa:00:00:00:00:02']).toBe(false);
    expect(isNew()['aa:00:00:00:00:03']).toBe(false);
    expect(isNew()['aa:00:00:00:00:04']).toBe(false);
    expect(isNew()['aa:00:00:00:00:05']).toBe(true);
    // The baseline is set once and kept.
    const fresh = new Store(':memory:');
    const t = fresh.newDeviceBaseline();
    expect(fresh.newDeviceBaseline()).toBe(t);
  });

  it('finds watch-list hits and live rows', () => {
    const s = new Store(':memory:');
    const now = Date.now();
    s.enqueue(row('aa:aa:aa:aa:aa:aa', 'www.bestcasino.example', now));
    s.enqueue(row('aa:aa:aa:aa:aa:aa', 'www.roblox.com', now));
    s.flush();
    s.addWatchTerm(' Casino ');
    const w = s.watch(now - 1000);
    expect(w.terms).toEqual(['casino']);
    expect(w.hits).toHaveLength(1);
    expect(w.hits[0].domain).toBe('www.bestcasino.example');
    expect(s.live(0).map((r) => r.name)).toEqual(['Roblox', 'bestcasino.example']);
  });

  it('reclassifies stored history when the rules change', () => {
    const s = new Store(':memory:');
    s.enqueue({ ...row('aa:aa:aa:aa:aa:aa', 'ads.example-adnet.com', Date.now()), background: false });
    s.flush();
    const changed = s.reclassify((d) => ({ site: 'example-adnet.com', app: null, background: d.includes('adnet') }));
    expect(changed).toBe(1);
    expect(s.live(0)).toHaveLength(0); // now hidden as background
    expect(s.reclassify((d) => ({ site: 'example-adnet.com', app: null, background: true }))).toBe(0);
  });

  it('prunes old lookups', () => {
    const s = new Store(':memory:');
    s.enqueue(row('aa:aa:aa:aa:aa:aa', 'old.example.com', Date.now() - 100 * 86_400_000));
    s.flush();
    expect(s.prune(90)).toBe(1);
  });
});

describe('Device identity (one named device, many addresses)', () => {
  const BRAD = '24:f4:0a:7a:99:37';   // Brad's Phone  (Galaxy-A17-5G)
  const SID = '0a:35:03:86:31:d4';    // Sid's Phone   (Galaxy-A17-5G)
  const ROT = '6e:e9:e8:99:c3:7d';    // a rotated address of one of the two phones
  const PC = '98:48:27:c3:07:6e';     // Brad's PC     (DESKTOP-1JUU14T, unique name)
  const PCROT = 'aa:aa:aa:00:00:01';  // a rotated address of the PC

  function seed() {
    const s = new Store(':memory:');
    const now = Date.now();
    s.enqueue(row(BRAD, 'www.samsung.com', now - 2000, '192.168.0.122'));
    s.enqueue(row(SID, 'www.roblox.com', now - 2000, '192.168.0.121'));
    s.enqueue(row(PC, 'www.microsoft.com', now - 2000, '192.168.0.30'));
    s.enqueue(row(ROT, 'www.google.com', now - 1500, '192.168.0.120'));   // unnamed rotated phone
    s.enqueue(row(PCROT, 'www.microsoft.com', now - 1500, '192.168.0.131')); // unnamed rotated PC
    s.flush();
    s.updateDevice(BRAD, { label: "Brad's Phone" });
    s.updateDevice(SID, { label: "Sid's Phone" });
    s.updateDevice(PC, { label: "Brad's PC" });
    s.saveRouterDevices([
      { mac: BRAD, ip: '192.168.0.122', name: 'Galaxy-A17-5G', connection: 'wifi', network: 'Moria', active: true },
      { mac: SID, ip: '192.168.0.121', name: 'Galaxy-A17-5G', connection: 'wifi', network: 'Moria', active: true },
      { mac: PC, ip: '192.168.0.30', name: 'DESKTOP-1JUU14T', connection: 'wifi', network: 'Moria', active: true },
      { mac: ROT, ip: '192.168.0.120', name: 'Galaxy-A17-5G', connection: 'wifi', network: 'Moria', active: true },
      { mac: PCROT, ip: '192.168.0.131', name: 'DESKTOP-1JUU14T', connection: 'wifi', network: 'Moria', active: true },
    ]);
    return { s, now };
  }

  it('links a rotated address into a named device, folding history and per-device settings', () => {
    const { s, now } = seed();
    s.enqueue(row(ROT, 'www.youtube.com', now - 1000, '192.168.0.120'));
    s.flush();
    const bs = s.blockSettings(); bs.exempt = [ROT]; s.setBlockSettings(bs);

    expect(s.linkDevice(ROT, BRAD).ok).toBe(true);
    expect(s.device(ROT)).toBeNull();                                      // merged away
    expect(s.device(BRAD)!.label).toBe("Brad's Phone");
    expect(s.activity(BRAD, now - 3600_000, now + 1, false).total).toBe(3); // samsung + google + youtube
    expect(s.blockSettings().exempt).toEqual([BRAD]);                       // setting re-pointed
    expect(s.canonicalKey(ROT)).toBe(BRAD);                                 // future lookups map here
    expect(s.aliasesOf(BRAD)).toEqual([ROT]);
  });

  it('auto-matches a unique router name, but never the two identical phones', () => {
    const { s } = seed();
    expect(s.autoMatches()).toEqual([{ from: PCROT, to: PC, label: "Brad's PC" }]);
  });

  it('offers both twins as one-tap matches for an ambiguous unnamed address', () => {
    const { s } = seed();
    const rot = s.device(ROT)!;
    expect(rot.label).toBeNull();
    expect(rot.matches.map((m) => m.label).sort()).toEqual(["Brad's Phone", "Sid's Phone"]);
    // a named device offers no self-suggestion
    expect(s.device(BRAD)!.matches).toEqual([]);
  });

  it('unlink detaches future lookups but keeps the merged history', () => {
    const { s } = seed();
    s.linkDevice(ROT, BRAD);
    expect(s.canonicalKey(ROT)).toBe(BRAD);
    expect(s.unlinkDevice(ROT)).toBe(true);
    expect(s.canonicalKey(ROT)).toBe(ROT);
    expect(s.unlinkDevice(ROT)).toBe(false);
  });

  it('refuses to link a device to itself or to This PC', () => {
    const { s } = seed();
    expect(s.linkDevice(BRAD, BRAD).ok).toBe(false);
    expect(s.linkDevice('this-pc', BRAD).ok).toBe(false);
    expect(s.linkDevice(ROT, 'this-pc').ok).toBe(false);
  });

  it('follows the chain if the link target is itself an alias', () => {
    const { s } = seed();
    s.linkDevice(ROT, BRAD);            // ROT -> Brad
    s.linkDevice(PCROT, ROT);           // link to ROT, which belongs to Brad -> should resolve to Brad
    expect(s.canonicalKey(PCROT)).toBe(BRAD);
  });
});
