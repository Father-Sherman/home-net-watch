import { afterEach, describe, expect, it } from 'vitest';
import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import dnsPacket from 'dns-packet';
import { approvalName, approvedAllows, cleanSite, STARTER_SITES, decide, DEFAULT_SETTINGS, inWindow, ruleMatchesDomain, safeSearchTarget, type BlockRule } from '../src/blocking';
import { startDnsProxy, type LookupEvent } from '../src/dnsProxy';
import { cleanRule, createWebServer } from '../src/server';
import { Store } from '../src/store';
import { classify } from '../src/domains';

const rule = (p: Partial<BlockRule>): BlockRule => ({ id: 1, targetType: 'app', target: 'TikTok', device: null, days: 127, startMin: null, endMin: null, enabled: true, ...p });
// Sat Nov 21 2026 is a Saturday (day 6).
const at = (day: number, hh: number, mm = 0) => new Date(2026, 10, 15 + day, hh, mm); // Nov 15 2026 = Sunday

let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

describe('inWindow', () => {
  it('handles same-day windows', () => {
    const r = { days: 127, startMin: 15 * 60, endMin: 17 * 60 };
    expect(inWindow(r, at(1, 16))).toBe(true);
    expect(inWindow(r, at(1, 17))).toBe(false);
    expect(inWindow(r, at(1, 14, 59))).toBe(false);
  });
  it('handles overnight windows using the day the window started', () => {
    const schoolNights = { days: 0b0011111 /* Sun–Thu */, startMin: 21 * 60, endMin: 7 * 60 };
    expect(inWindow(schoolNights, at(0, 22))).toBe(true); // Sunday 10 PM
    expect(inWindow(schoolNights, at(1, 6))).toBe(true); // Monday 6 AM (started Sunday)
    expect(inWindow(schoolNights, at(5, 22))).toBe(false); // Friday night: not a school night
    expect(inWindow(schoolNights, at(6, 6))).toBe(false); // Saturday 6 AM
    expect(inWindow(schoolNights, at(5, 6))).toBe(true); // Friday 6 AM (started Thursday)
    expect(inWindow(schoolNights, at(1, 12))).toBe(false);
  });
  it('treats no times as all day on the chosen days', () => {
    expect(inWindow({ days: 1 << 6, startMin: null, endMin: null }, at(6, 12))).toBe(true);
    expect(inWindow({ days: 1 << 6, startMin: null, endMin: null }, at(5, 12))).toBe(false);
  });
});

describe('rule matching', () => {
  it('matches apps by their domains, websites by suffix, and "all" except local housekeeping', () => {
    expect(ruleMatchesDomain(rule({}), 'v16.tiktokcdn-us.com')).toBe(true);
    expect(ruleMatchesDomain(rule({}), 'youtube.com')).toBe(false);
    expect(ruleMatchesDomain(rule({ targetType: 'domain', target: 'roblox.com' }), 'www.roblox.com')).toBe(true);
    expect(ruleMatchesDomain(rule({ targetType: 'domain', target: 'roblox.com' }), 'notroblox.com')).toBe(false);
    expect(ruleMatchesDomain(rule({ targetType: 'all', target: '*' }), 'anything.example')).toBe(true);
    expect(ruleMatchesDomain(rule({ targetType: 'all', target: '*' }), '30.0.168.192.in-addr.arpa')).toBe(false);
  });
});

describe('decide', () => {
  const s = { ...DEFAULT_SETTINGS };
  it('forwards by default', () => {
    expect(decide('www.google.com', 'kid', [], s)).toEqual({ action: 'forward' });
  });
  it('blocks per device and ignores disabled rules', () => {
    const rules = [rule({ id: 7, device: 'kid' })];
    expect(decide('www.tiktok.com', 'kid', rules, s)).toEqual({ action: 'block', reason: 'rule', ruleId: 7 });
    expect(decide('www.tiktok.com', 'parent', rules, s)).toEqual({ action: 'forward' });
    expect(decide('www.tiktok.com', 'kid', [rule({ enabled: false })], s)).toEqual({ action: 'forward' });
  });
  it('study gate: blocks YouTube when the gate holds, leaves other sites alone', () => {
    const studyBlocks = (domain: string) => domain.endsWith('youtube.com');
    expect(decide('www.youtube.com', 'kid', [], s, new Date(), () => null, () => null, studyBlocks))
      .toEqual({ action: 'block', reason: 'study-gate', list: 'study-gate' });
    // Scripture sites and everything else are untouched by the gate.
    expect(decide('www.churchofjesuschrist.org', 'kid', [], s, new Date(), () => null, () => null, studyBlocks))
      .toEqual({ action: 'forward' });
  });
  it('study lock: blocks everything on a locked device, but study sites pass and it stops at the lock', () => {
    const lockBlocks = (domain: string) => !domain.endsWith('churchofjesuschrist.org');
    // A locked device: any non-church site is held with the study-lock reason...
    expect(decide('www.google.com', 'kid', [], s, new Date(), () => null, () => null, () => false, lockBlocks))
      .toEqual({ action: 'block', reason: 'study-lock', list: 'study-lock' });
    // ...even one that a normal block rule would otherwise catch (the lock is the reason shown).
    const rules = [rule({ id: 7 })]; // the default rule blocks the TikTok app
    expect(decide('www.tiktok.com', 'kid', rules, s, new Date(), () => null, () => null, () => false, lockBlocks))
      .toEqual({ action: 'block', reason: 'study-lock', list: 'study-lock' });
    // Church/study sites stay reachable so the lock can be lifted.
    expect(decide('www.churchofjesuschrist.org', 'kid', [], s, new Date(), () => null, () => null, () => false, lockBlocks))
      .toEqual({ action: 'forward' });
  });
  it('rewrites search engines to SafeSearch unless the device is exempt', () => {
    const on = { ...s, safeSearch: true, exempt: ['parent'] };
    expect(decide('www.google.com', 'kid', [], on)).toEqual({ action: 'rewrite', target: 'forcesafesearch.google.com' });
    expect(decide('www.google.co.uk', 'kid', [], on)).toEqual({ action: 'rewrite', target: 'forcesafesearch.google.com' });
    expect(decide('www.bing.com', 'kid', [], on)).toEqual({ action: 'rewrite', target: 'strict.bing.com' });
    expect(decide('mail.google.com', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('www.google.com', 'parent', [], on)).toEqual({ action: 'forward' });
  });
  it('strict search hides search-result pictures and blocks unfilterable search engines, except for exempt devices', () => {
    const on = { ...s, safeSearch: true, strictSearch: true, exempt: ['parent'] };
    expect(decide('encrypted-tbn0.gstatic.com', 'kid', [], on)).toEqual({ action: 'block', reason: 'strict-search', list: 'search-pictures' });
    expect(decide('tse2.mm.bing.net', 'kid', [], on)).toMatchObject({ action: 'block', list: 'search-pictures' });
    expect(decide('th.bing.com', 'kid', [], on)).toMatchObject({ action: 'block' });
    expect(decide('yandex.com', 'kid', [], on)).toEqual({ action: 'block', reason: 'strict-search' });
    expect(decide('search.brave.com', 'kid', [], on)).toEqual({ action: 'block', reason: 'strict-search' });
    // Search pages themselves and ordinary Google/Bing pieces still work.
    expect(decide('www.google.com', 'kid', [], on)).toEqual({ action: 'rewrite', target: 'forcesafesearch.google.com' });
    expect(decide('www.gstatic.com', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('brave.com', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('encrypted-tbn0.gstatic.com', 'parent', [], on)).toEqual({ action: 'forward' });
    expect(decide('encrypted-tbn0.gstatic.com', 'kid', [], { ...on, strictSearch: false })).toEqual({ action: 'forward' });
  });
  it('applies YouTube Restricted Mode levels', () => {
    expect(safeSearchTarget('www.youtube.com', { ...s, youtube: 'moderate' })).toBe('restrictmoderate.youtube.com');
    expect(safeSearchTarget('youtubei.googleapis.com', { ...s, youtube: 'strict' })).toBe('restrict.youtube.com');
    expect(safeSearchTarget('www.youtube.com', s)).toBeNull();
  });
  it('answers bypass canaries with "does not exist" only when turned on', () => {
    expect(decide('use-application-dns.net', 'kid', [], s)).toEqual({ action: 'forward' });
    expect(decide('use-application-dns.net', 'kid', [], { ...s, preventBypass: true })).toMatchObject({ action: 'block', nxdomain: true });
    expect(decide('mask.icloud.com', 'kid', [], { ...s, preventBypass: true })).toMatchObject({ action: 'block', nxdomain: true });
  });
});

// ---- DNS proxy behaviour ----
async function fakeUpstream() {
  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, r) => {
    const q = dnsPacket.decode(m);
    const qq = q.questions![0];
    const answers = qq.type === 'A' ? [{ type: 'A' as const, name: qq.name, ttl: 60, data: '9.9.9.9' }] : [];
    udp.send(dnsPacket.encode({ id: q.id, type: 'response', flags: dnsPacket.RECURSION_AVAILABLE, questions: q.questions, answers }), r.port, r.address);
  });
  await new Promise<void>((res) => udp.bind(0, '127.0.0.1', res));
  return { port: udp.address().port, close: () => udp.close() };
}

function ask(port: number, name: string, type: 'A' | 'AAAA' | 'HTTPS' = 'A'): Promise<dnsPacket.Packet> {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('message', (m) => { s.close(); resolve(dnsPacket.decode(m)); });
    s.send(dnsPacket.encode({ id: 77, type: 'query', flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: type as any, name }] }), port, '127.0.0.1');
  });
}

describe('DNS proxy with blocking', () => {
  it('blocks with 0.0.0.0 / ::, rewrites SafeSearch with a CNAME, and reports outcomes', async () => {
    const up = await fakeUpstream();
    const events: LookupEvent[] = [];
    const settings = { ...DEFAULT_SETTINGS, safeSearch: true, preventBypass: true };
    const rules = [rule({ targetType: 'domain', target: 'blocked.example' })];
    const proxy = await startDnsProxy({
      host: '127.0.0.1', port: 0, upstreams: ['127.0.0.1'], upstreamPort: up.port, timeoutMs: 1000,
      onLookup: (e) => events.push(e),
      decide: (name) => decide(name, 'kid', rules, settings),
    });
    cleanup.push(up.close, proxy.close);

    const a = await ask(proxy.udpPort, 'www.blocked.example');
    expect(a.id).toBe(77);
    expect(a.answers).toMatchObject([{ type: 'A', data: '0.0.0.0', ttl: 60 }]);
    expect((await ask(proxy.udpPort, 'www.blocked.example', 'AAAA')).answers).toMatchObject([{ type: 'AAAA', data: '::' }]);

    const ss = await ask(proxy.udpPort, 'www.google.com');
    expect(ss.answers).toMatchObject([
      { type: 'CNAME', name: 'www.google.com', data: 'forcesafesearch.google.com' },
      { type: 'A', name: 'forcesafesearch.google.com', data: '9.9.9.9' },
    ]);
    expect((await ask(proxy.udpPort, 'www.google.com', 'HTTPS')).answers).toEqual([]);

    expect((await ask(proxy.udpPort, 'use-application-dns.net') as any).rcode).toBe('NXDOMAIN');
    expect((await ask(proxy.udpPort, 'normal.example')).answers).toMatchObject([{ data: '9.9.9.9' }]);

    expect(events.map((e) => e.outcome)).toEqual(['blocked', 'blocked', 'safesearch', 'safesearch', 'blocked', 'forwarded']);
  });
});

// ---- store + API ----
describe('approved sites only', () => {
  const s = DEFAULT_SETTINGS;
  const on = { ...s, lists: ['adult'], approved: { kid: { on: true, sites: ['khanacademy.org', 'google.com'] }, off: { on: false, sites: [] } } };
  const adult = (d: string) => (d.endsWith('pornhub.com') ? 'adult' : null);
  it('only lets approved sites, their sub-sites and the phone basics through', () => {
    expect(decide('www.khanacademy.org', 'kid', [], on, new Date(), adult)).toEqual({ action: 'forward' });
    expect(decide('docs.google.com', 'kid', [], on, new Date(), adult)).toEqual({ action: 'forward' });
    expect(decide('connectivitycheck.gstatic.com', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('clients3.google.com', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('router.lan', 'kid', [], on)).toEqual({ action: 'forward' });
    expect(decide('www.roblox.com', 'kid', [], on)).toEqual({ action: 'block', reason: 'not-approved', list: 'not-approved' });
    expect(decide('notkhanacademy.org', 'kid', [], on)).toMatchObject({ reason: 'not-approved' });
    expect(decide('www.roblox.com', 'off', [], on)).toEqual({ action: 'forward' }); // switched off
    expect(decide('www.roblox.com', 'other', [], on)).toEqual({ action: 'forward' }); // other devices untouched
  });
  it('still reports adult sites as adult (red flag), and still applies SafeSearch to approved Google', () => {
    expect(decide('www.pornhub.com', 'kid', [], on, new Date(), adult)).toMatchObject({ reason: 'list', list: 'adult' });
    expect(decide('www.google.com', 'kid', [], { ...on, safeSearch: true })).toEqual({ action: 'rewrite', target: 'forcesafesearch.google.com' });
  });
  it('applies even to a device on the exempt list', () => {
    expect(decide('www.roblox.com', 'kid', [], { ...on, exempt: ['kid'] })).toMatchObject({ reason: 'not-approved' });
  });
  it('cleans typed sites', () => {
    expect(cleanSite(' https://www.KhanAcademy.org/math?x=1 ')).toBe('khanacademy.org');
    expect(cleanSite('*.example.com')).toBe('example.com');
    expect(cleanSite('www.com')).toBe('www.com');
    expect(cleanSite('not a site')).toBeNull();
    expect(cleanSite('com')).toBeNull();
    expect(cleanSite('<script>.com')).toBeNull();
    expect(approvedAllows('khanacademy.org.evil.com', ['khanacademy.org'])).toBe(false);
  });
  it('never offers or accepts a whole shared host (Translate proxy, Google user content, cloud hosting)', () => {
    for (const h of ['translate.goog', 'googleusercontent.com', 'github.io', 'cloudfront.net', 'google.com']) expect(cleanSite(h)).toBeNull();
    expect(cleanSite('lh3.googleusercontent.com')).toBe('lh3.googleusercontent.com');
    expect(approvalName('abc-com.translate.goog')).toBe('abc-com.translate.goog');
    expect(approvalName('lh3.googleusercontent.com')).toBe('lh3.googleusercontent.com');
    expect(approvalName('a.b.d1.cloudfront.net')).toBe('d1.cloudfront.net');
    expect(approvalName('cdn.roblox.com')).toBe('roblox.com');
    expect(approvalName('someone.github.io')).toBe('someone.github.io');
    expect(approvalName('sites.google.com')).toBe('sites.google.com');
    expect(STARTER_SITES).not.toContain('google.com');
  });
});

describe('blocking storage and API', () => {
  it('records blocked attempts separately from normal activity', () => {
    const s = new Store(':memory:');
    const now = Date.now();
    const c = classify('www.tiktok.com');
    s.enqueue({ ts: now, ip: '1', device: 'kid', mac: null, ...c, qtype: 'A', rcode: 'NOERROR', blocked: true });
    s.enqueue({ ts: now, ip: '1', device: 'kid', mac: null, ...classify('www.roblox.com'), qtype: 'A', rcode: 'NOERROR' });
    s.flush();
    const act = s.activity('kid', now - 1000, now + 1000, false);
    expect(act.total).toBe(1);
    expect(act.blocked).toMatchObject([{ name: 'TikTok', attempts: 1 }]);
    expect(s.live(0).find((r) => r.name === 'TikTok')?.blocked).toBe(true);
    expect(s.devices(now - 1000)[0]).toMatchObject({ blockedToday: 1 });
  });

  it('keeps quiet (background) blocks such as ads out of blocked attempts, counts and Live', () => {
    const s = new Store(':memory:');
    const now = Date.now();
    s.enqueue({ ts: now, ip: '1', device: 'kid', mac: null, ...classify('ads.some-adnet.example'), background: true, qtype: 'A', rcode: 'NOERROR', blocked: true });
    s.enqueue({ ts: now, ip: '1', device: 'kid', mac: null, ...classify('www.adult.example'), qtype: 'A', rcode: 'NOERROR', blocked: true });
    s.flush();
    s.reclassify(classify); // must not "un-quiet" the ad block
    const act = s.activity('kid', now - 1000, now + 1000, true);
    expect(act.blocked.map((b) => b.name)).toEqual(['adult.example']);
    expect(s.live(0).map((r) => r.domain)).toEqual(['www.adult.example']);
    expect(s.devices(now - 1000)[0].blockedToday).toBe(1);
  });

  it('moves rules and exemptions when an "ip:" device gets its real address', () => {
    const s = new Store(':memory:');
    s.enqueue({ ts: Date.now(), ip: '192.168.0.9', device: 'ip:192.168.0.9', mac: null, ...classify('a.com'), qtype: 'A', rcode: 'NOERROR' });
    s.flush();
    s.addBlockRule({ targetType: 'all', target: '*', device: 'ip:192.168.0.9', days: 127, startMin: 1260, endMin: 420, enabled: true });
    s.setBlockSettings({ ...DEFAULT_SETTINGS, exempt: ['ip:192.168.0.9'] });
    s.mergeDevice('192.168.0.9', 'aa:aa:aa:aa:aa:09');
    expect(s.blockRules()[0].device).toBe('aa:aa:aa:aa:aa:09');
    expect(s.blockSettings().exempt).toEqual(['aa:aa:aa:aa:aa:09']);
  });

  it('moves an approved-sites list when an "ip:" device gets its real address', () => {
    const s = new Store(':memory:');
    s.enqueue({ ts: Date.now(), ip: '192.168.0.9', device: 'ip:192.168.0.9', mac: null, ...classify('a.com'), qtype: 'A', rcode: 'NOERROR' });
    s.flush();
    s.setBlockSettings({ ...DEFAULT_SETTINGS, approved: { 'ip:192.168.0.9': { on: true, sites: ['a.com'] } } });
    s.mergeDevice('192.168.0.9', 'aa:aa:aa:aa:aa:09');
    expect(s.blockSettings().approved).toEqual({ 'aa:aa:aa:aa:aa:09': { on: true, sites: ['a.com'] } });
    // If the real address already had a list, the two are combined and "on" wins.
    s.enqueue({ ts: Date.now(), ip: '192.168.0.10', device: 'ip:192.168.0.10', mac: null, ...classify('a.com'), qtype: 'A', rcode: 'NOERROR' });
    s.flush();
    s.setBlockSettings({ ...s.blockSettings(), approved: { ...s.blockSettings().approved, 'ip:192.168.0.10': { on: false, sites: ['b.com'] } } });
    s.mergeDevice('192.168.0.10', 'aa:aa:aa:aa:aa:09');
    expect(s.blockSettings().approved).toEqual({ 'aa:aa:aa:aa:aa:09': { on: true, sites: ['a.com', 'b.com'] } });
  });

  it('turns approved-sites mode on, adds and removes sites, and lists what was stopped', async () => {
    const store = new Store(':memory:');
    const now = Date.now();
    const kid = 'aa:aa:aa:aa:aa:01';
    for (const d of ['www.roblox.com', 'cdn.roblox.com', 'ixl.com']) {
      store.enqueue({ ts: now, ip: '1', device: kid, mac: kid, ...classify(d), background: true, qtype: 'A', rcode: 'NOERROR', blocked: true, list: 'not-approved' });
    }
    store.enqueue({ ts: now, ip: '1', device: kid, mac: kid, ...classify('ads.adnet.example'), background: true, qtype: 'A', rcode: 'NOERROR', blocked: true, list: 'ads' });
    store.flush();
    let reloads = 0;
    const server: http.Server = createWebServer(store, { dnsListening: true, dnsError: null, upstreams: [], startedAt: 0 }, undefined, () => reloads++);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const put = (body: unknown, key = kid) => fetch(`${base}/api/devices/${encodeURIComponent(key)}/approved`,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    let res = await put({ on: true });
    expect((await res.json()).approved).toEqual({ on: true, sites: STARTER_SITES });
    res = await put({ add: 'https://www.IXL.com/math' });
    expect((await res.json()).approved.sites).toContain('ixl.com');
    res = await put({ remove: 'fonts.googleapis.com' });
    expect((await res.json()).approved.sites).not.toContain('fonts.googleapis.com');
    expect((await put({ add: 'nope' })).status).toBe(400);
    expect((await put({ on: true }, 'unknown-device')).status).toBe(404);
    expect(reloads).toBe(3);

    // A settings change elsewhere must not wipe the lists.
    await fetch(`${base}/api/blocking/settings`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{"safeSearch":true}' });
    expect(store.blockSettings().approved[kid].on).toBe(true);

    const act = await (await fetch(`${base}/api/devices/${encodeURIComponent(kid)}/activity`)).json();
    expect(act.notApproved.map((t: { site: string }) => t.site)).toEqual(['roblox.com']); // ixl.com now allowed; ads aren't listed
    expect(act.notApproved[0].tries).toBe(2);
    const devs = await (await fetch(`${base}/api/devices`)).json();
    expect(devs.devices[0].approvedOnly).toBe(true);
  });

  it('validates rules from the dashboard', () => {
    expect(cleanRule({ targetType: 'domain', target: 'https://www.Roblox.com/games?x=1' })).toMatchObject({ target: 'www.roblox.com', days: 127, startMin: null });
    expect(cleanRule({ targetType: 'domain', target: 'not a site' })).toBeNull();
    expect(cleanRule({ targetType: 'app', target: 'Nonexistent App' })).toBeNull();
    expect(cleanRule({ targetType: 'all', target: 'x', startMin: 1260 })).toBeNull(); // start without end
    expect(cleanRule({ targetType: 'all', startMin: 1260, endMin: 420, days: 62, device: 'kid' })).toMatchObject({ target: '*', device: 'kid', days: 62 });
    expect(cleanRule({ targetType: 'app', target: 'TikTok', days: 0 })).toBeNull();
  });

  it('saves rules and settings through the API and tells the app to reload', async () => {
    const store = new Store(':memory:');
    let reloads = 0;
    const server: http.Server = createWebServer(store, { dnsListening: true, dnsError: null, upstreams: [], startedAt: 0 }, undefined, () => reloads++);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const json = { 'Content-Type': 'application/json' };

    let res = await fetch(`${base}/api/blocking/rules`, { method: 'POST', headers: json, body: JSON.stringify({ targetType: 'app', target: 'Roblox' }) });
    expect(res.status).toBe(200);
    const { id } = await res.json();
    res = await fetch(`${base}/api/blocking/settings`, { method: 'PUT', headers: json, body: JSON.stringify({ safeSearch: true, youtube: 'bogus' }) });
    expect((await res.json()).settings).toMatchObject({ safeSearch: true, youtube: 'off' });
    res = await fetch(`${base}/api/blocking/rules/${id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ enabled: false }) });
    expect((await res.json()).rules[0].enabled).toBe(false);
    res = await fetch(`${base}/api/blocking/rules/${id}`, { method: 'DELETE' });
    expect((await res.json()).rules).toEqual([]);
    expect(reloads).toBe(4);

    // Other websites can't change blocking.
    res = await fetch(`${base}/api/blocking/settings`, { method: 'PUT', headers: { ...json, Origin: 'https://evil.example' }, body: '{"safeSearch":false}' });
    expect(res.status).toBe(403);
  });
});
