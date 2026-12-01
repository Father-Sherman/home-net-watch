import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Auth, hashPassword, readCookie, verifyPassword } from '../src/auth';
import { createHandler, createRedirectServer, lanHosts } from '../src/server';
import { Store } from '../src/store';

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string }
/** Raw request, so the Host header is exactly what a phone would send (fetch() overrides Host). */
function raw(port: number, p: string, opts: { method?: string; host: string; headers?: Record<string, string>; body?: string }): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method: opts.method ?? 'GET', headers: { Host: opts.host, ...opts.headers } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hnw-auth-'));
  cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

async function setup(password: string | null = 'correct horse') {
  const dir = tmpDir();
  const pwFile = path.join(dir, 'dashboard-password');
  if (password) fs.writeFileSync(pwFile, await hashPassword(password));
  let now = 1_000_000;
  const auth = new Auth(pwFile, path.join(dir, 'sessions.json'), () => now);
  return { auth, pwFile, dir, advance: (ms: number) => { now += ms; } };
}

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const h = await hashPassword('s3cret-pass');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(h).not.toContain('s3cret');
    expect(await verifyPassword('s3cret-pass', h)).toBe(true);
    expect(await verifyPassword('s3cret-pasS', h)).toBe(false);
  });
  it('rejects tampered or junk hashes without hanging', async () => {
    expect(await verifyPassword('x', 'garbage')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$1073741824$8$1$AAAA$AAAAAAAAAAAAAAAAAAAAAA==')).toBe(false);
  });
});

describe('Auth', () => {
  it('signs in with the right password and recognises the session', async () => {
    const { auth } = await setup();
    const r = await auth.login('correct horse', '192.168.0.5');
    expect(r.ok).toBe(true);
    const token = r.ok ? r.token : '';
    expect(auth.check(`a=b; __Host-hnw_session=${token}`)).toBe(true);
    expect(auth.check('__Host-hnw_session=nope')).toBe(false);
    expect(auth.check(undefined)).toBe(false);
    auth.logout(`__Host-hnw_session=${token}`);
    expect(auth.check(`__Host-hnw_session=${token}`)).toBe(false);
  });

  it('says when no password is set', async () => {
    const { auth } = await setup(null);
    expect(auth.configured()).toBe(false);
    expect(await auth.login('anything', '192.168.0.5')).toEqual({ ok: false, reason: 'not-set' });
  });

  it('locks a device out after 5 wrong tries, even for the right password', async () => {
    const { auth, advance } = await setup();
    for (let i = 0; i < 5; i++) expect((await auth.login('wrong', '192.168.0.5')).ok).toBe(false);
    const locked = await auth.login('correct horse', '192.168.0.5');
    expect(locked).toMatchObject({ ok: false, reason: 'locked' });
    // Another device is not affected.
    expect((await auth.login('correct horse', '192.168.0.6')).ok).toBe(true);
    advance(16 * 60_000);
    expect((await auth.login('correct horse', '192.168.0.5')).ok).toBe(true);
  });

  it('guesses sent all at once are still limited (only one check per device at a time)', async () => {
    const { auth } = await setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => auth.login('wrong', '192.168.0.5')));
    expect(results.filter((r) => !r.ok && r.reason === 'wrong').length).toBe(1);
    expect(results.filter((r) => !r.ok && r.reason === 'locked').length).toBe(9);
    // Sequential guesses still stop at 5.
    for (let i = 0; i < 6; i++) await auth.login('wrong', '192.168.0.5');
    expect(await auth.login('correct horse', '192.168.0.5')).toMatchObject({ ok: false, reason: 'locked' });
  });

  it('a right password after wrong ones does not count against the house', async () => {
    const { auth } = await setup();
    for (let i = 0; i < 3; i++) await auth.login('wrong', '192.168.0.5');
    expect((await auth.login('correct horse', '192.168.0.5')).ok).toBe(true);
    expect((await auth.login('correct horse', '192.168.0.5')).ok).toBe(true);
  });

  it('locks everyone out after 20 wrong tries across the house', async () => {
    const { auth } = await setup();
    for (let i = 0; i < 20; i++) await auth.login('wrong', `192.168.0.${10 + Math.floor(i / 4)}`);
    expect(await auth.login('correct horse', '192.168.0.99')).toMatchObject({ ok: false, reason: 'locked' });
  });

  it('a new password signs every device out', async () => {
    const { auth, pwFile } = await setup();
    const r = await auth.login('correct horse', '192.168.0.5');
    const token = r.ok ? r.token : '';
    fs.writeFileSync(pwFile, await hashPassword('another password'));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(pwFile, later, later);
    expect(auth.check(`__Host-hnw_session=${token}`)).toBe(false);
  });

  it('keeps sessions across restarts, storing only hashes', async () => {
    const { auth, pwFile, dir } = await setup();
    const r = await auth.login('correct horse', '192.168.0.5');
    const token = r.ok ? r.token : '';
    expect(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8')).not.toContain(token);
    const again = new Auth(pwFile, path.join(dir, 'sessions.json'), () => 1_000_000);
    expect(again.check(`__Host-hnw_session=${token}`)).toBe(true);
  });

  it('cookie is HttpOnly, Secure and SameSite=Strict', () => {
    const c = Auth.cookie('abc');
    expect(c).toContain('HttpOnly');
    expect(c).toContain('Secure');
    expect(c).toContain('SameSite=Strict');
    expect(readCookie('x=1; __Host-hnw_session=abc', '__Host-hnw_session')).toBe('abc');
  });
});

describe('home-network dashboard', () => {
  async function start(hosts = ['192.168.1.50', 'homenetwatch.local']) {
    const { auth } = await setup();
    const store = new Store(':memory:');
    const handler = createHandler(store, { dnsListening: true, dnsError: null, upstreams: [], startedAt: 0 }, undefined, () => {}, undefined, { mode: 'lan', hosts, auth });
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    const port = (server.address() as AddressInfo).port;
    // Pretend to be https://192.168.1.50 (the Host and Origin headers the phone would send).
    const req = (p: string, init: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {}) =>
      raw(port, p, { ...init, host: init.host ?? '192.168.1.50' });
    return { req };
  }
  const json = { 'Content-Type': 'application/json', Origin: 'https://192.168.1.50' };

  it('requires sign-in for data and pages, but serves the sign-in page', async () => {
    const { req } = await start();
    expect((await req('/api/devices')).status).toBe(401);
    const page = await req('/');
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe('/login.html');
    expect((await req('/login.html')).status).toBe(200);
    expect((await req('/app.js')).status).toBe(302);
  });

  it('wrong password is refused; right password gives a working session', async () => {
    const { req } = await start();
    const bad = await req('/api/login', { method: 'POST', headers: json, body: JSON.stringify({ password: 'nope' }) });
    expect(bad.status).toBe(401);
    expect(bad.headers['set-cookie']).toBeUndefined();
    const good = await req('/api/login', { method: 'POST', headers: json, body: JSON.stringify({ password: 'correct horse' }) });
    expect(good.status).toBe(200);
    const cookie = (good.headers['set-cookie']?.[0] ?? '').split(';')[0];
    expect(cookie).toMatch(/^__Host-hnw_session=/);
    const data = await req('/api/devices', { headers: { Cookie: cookie } });
    expect(data.status).toBe(200);
    expect(data.headers['x-frame-options']).toBe('DENY');
    expect(data.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('refuses unknown host names (DNS rebinding) and other websites', async () => {
    const { req } = await start();
    expect((await req('/login.html', { host: 'evil.example' })).status).toBe(403);
    const cross = await req('/api/login', { method: 'POST', headers: { ...json, Origin: 'https://evil.example' }, body: '{"password":"correct horse"}' });
    expect(cross.status).toBe(403);
    const plainHttp = await req('/api/login', { method: 'POST', headers: { ...json, Origin: 'http://192.168.1.50' }, body: '{"password":"correct horse"}' });
    expect(plainHttp.status).toBe(403);
  });

  it('the http side only redirects and hands out the public certificate', async () => {
    const server = createRedirectServer(['192.168.1.50'], 443, Buffer.from([0x30, 0x82]));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    const port = (server.address() as AddressInfo).port;
    const r = await raw(port, '/api/devices', { host: '192.168.1.50' });
    expect(r.status).toBe(301);
    expect(r.headers.location).toBe('https://192.168.1.50/');
    const ca = await raw(port, '/homenetwatch-ca.crt', { host: '192.168.1.50' });
    expect(ca.headers['content-type']).toBe('application/x-x509-ca-cert');
    expect((await raw(port, '/', { host: 'evil.example' })).status).toBe(403);
  });

  it('lanHosts lists this machine\'s addresses and names', () => {
    const hosts = lanHosts(['extra.lan'], {
      wlan0: [{ address: '192.168.1.50', family: 'IPv4', internal: false } as os.NetworkInterfaceInfo],
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as os.NetworkInterfaceInfo],
    }, 'HomeNetWatch');
    expect(hosts).toEqual(['192.168.1.50', 'homenetwatch.local', 'extra.lan']);
  });
});
