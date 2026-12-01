import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { networkName, parseDeviceTable, parseLoginPage, routerBase64, rsaEncryptLegacy, RouterAuthError, RouterClient, type RouterDevice } from '../src/router';
import { RouterSync } from '../src/routerSync';
import { Store } from '../src/store';

// ---- reference: the router login page's own base64Encode, copied verbatim (minus formatting) ----
const _keyStr = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
function utf8Base64Encode(string: string) {
  string = string.replace(/\r\n/g, '\n');
  let utftext = '';
  for (let n = 0; n < string.length; n++) {
    const c = string.charCodeAt(n);
    if (c < 128) utftext += String.fromCharCode(c);
    else if (c > 127 && c < 2048) { utftext += String.fromCharCode((c >> 6) | 192); utftext += String.fromCharCode((c & 63) | 128); }
    else { utftext += String.fromCharCode((c >> 12) | 224); utftext += String.fromCharCode(((c >> 6) & 63) | 128); utftext += String.fromCharCode((c & 63) | 128); }
  }
  return utftext;
}
function pageBase64Encode(input: string) {
  if (input == '') return input;
  let output = '';
  let chr1: number, chr2: number, chr3: number, enc1: number, enc2: number, enc3: number, enc4: number;
  let i = 0;
  input = utf8Base64Encode(input);
  while (i <= input.length) {
    chr1 = input.charCodeAt(i++); chr2 = input.charCodeAt(i++); chr3 = input.charCodeAt(i++);
    enc1 = chr1 >> 2; enc2 = ((chr1 & 3) << 4) | (chr2 >> 4); enc3 = ((chr2 & 15) << 2) | (chr3 >> 6); enc4 = chr3 & 63;
    if (isNaN(chr2)) { if (isNaN(chr1)) enc3 = 64; enc4 = 64; } else if (isNaN(chr3)) { enc4 = 64; }
    output = output + _keyStr.charAt(enc1) + _keyStr.charAt(enc2) + _keyStr.charAt(enc3) + _keyStr.charAt(enc4);
  }
  return output;
}

function testKey() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = privateKey.export({ format: 'jwk' }) as { n: string; d: string };
  const hex = (b64u: string) => Buffer.from(b64u, 'base64url').toString('hex').toUpperCase();
  return { n: hex(jwk.n), d: hex(jwk.d) };
}

function modPow(b: bigint, e: bigint, m: bigint) {
  let r = 1n; b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}

/** What the router does on receipt: RSA-decrypt and strip the 00 02 ... 00 padding. */
function routerDecrypt(cipher: Buffer, key: { n: string; d: string }, blockSize = 256): string {
  const m = modPow(BigInt('0x' + cipher.toString('hex')), BigInt('0x' + key.d), BigInt('0x' + key.n));
  const block = Buffer.from(m.toString(16).padStart(blockSize * 2, '0'), 'hex');
  expect(block.length).toBe(blockSize);
  expect(block[0]).toBe(0);
  expect(block[1]).toBe(2);
  const sep = block.indexOf(0, 2);
  expect(sep).toBeGreaterThanOrEqual(10); // at least 8 random padding bytes
  for (let i = 2; i < sep; i++) expect(block[i]).not.toBe(0);
  return block.subarray(sep + 1).toString('latin1');
}

const key = testKey();

describe('routerBase64', () => {
  it('matches the router page byte for byte, including its multiple-of-3 quirk', () => {
    for (const pw of ['a', 'ab', 'abc', 'abcd', 'Mellon9', 'p@ss w0rd!', 'abcdef', 'ümlaut€', '']) {
      expect(routerBase64(pw), pw).toBe(pageBase64Encode(pw));
    }
    expect(routerBase64('abc')).toBe('YWJjAA==');
  });
});

describe('rsaEncryptLegacy', () => {
  it('uses a 256-byte block when the page gives a 2048-bit key length (the C3000A does)', () => {
    const msg = routerBase64('correct horse');
    const c = rsaEncryptLegacy(msg, key.n, { keyBits: 2048 });
    expect(c.length % 2).toBe(0);
    expect(routerDecrypt(c, key, 256)).toBe(msg);
  });
  it('falls back to the library default block size (254 bytes) without a key length', () => {
    const msg = routerBase64('correct horse');
    expect(routerDecrypt(rsaEncryptLegacy(msg, key.n), key, 254)).toBe(msg);
  });
  it('uses fresh random padding each time', () => {
    expect(rsaEncryptLegacy('x', key.n).equals(rsaEncryptLegacy('x', key.n))).toBe(false);
  });
});

const TABLE = `
//var hostinfo = "192.168.0.2 &#40;00:23:cd:00:00:01&#41;/192.168.0.2/00:23:cd:00:00:01/Ethernet/DHCP/1/3";
var board_id= htmlDecodeStr('C3000A');
var hostinfo = htmlDecodeStr("192.168.0.50 &#40;Kid-Tablet&#41;/192.168.0.50/aa&#58;bb&#58;cc&#58;00&#58;00&#58;01/802.11/DHCP/1/SSID 1-5G/(null)|192.168.0.51 &#40;aa&#58;bb&#58;cc&#58;00&#58;00&#58;02&#41;/192.168.0.51/aa&#58;bb&#58;cc&#58;00&#58;00&#58;02/802.11/DHCP/1/SSID 5-5G|192.168.0.52 &#40;Old-Phone&#41;/192.168.0.52/aa&#58;bb&#58;cc&#58;00&#58;00&#58;03/802.11/DHCP/0/SSID 1/(null)|192.168.0.53 &#40;Desk&#41;/192.168.0.53/aa&#58;bb&#58;cc&#58;00&#58;00&#58;04/Ethernet/DHCP/1/Ethernet 2");
`;
const NETS = { 'SSID 1': 'Home Wi-Fi', 'SSID 1-5G': 'Home Wi-Fi', 'SSID 5-5G': 'Guest Wi-Fi' };

describe('parseDeviceTable', () => {
  it('reads the live hostinfo line (not the commented example) and decodes entities', () => {
    const list = parseDeviceTable(TABLE)!;
    expect(list).toEqual([
      { ip: '192.168.0.50', mac: 'aa:bb:cc:00:00:01', name: 'Kid-Tablet', medium: '802.11', active: true, connection: 'SSID 1-5G' },
      { ip: '192.168.0.51', mac: 'aa:bb:cc:00:00:02', name: null, medium: '802.11', active: true, connection: 'SSID 5-5G' },
      { ip: '192.168.0.52', mac: 'aa:bb:cc:00:00:03', name: 'Old-Phone', medium: '802.11', active: false, connection: 'SSID 1' },
      { ip: '192.168.0.53', mac: 'aa:bb:cc:00:00:04', name: 'Desk', medium: 'Ethernet', active: true, connection: 'Ethernet 2' },
    ]);
  });
  it('returns null for the sign-in page', () => {
    expect(parseDeviceTable('<html>Modem GUI Login</html>')).toBeNull();
  });
  it('maps connection labels to network names', () => {
    expect(networkName('SSID 1-5G', '802.11', NETS)).toBe('Home Wi-Fi');
    expect(networkName('SSID 5-5G', '802.11', NETS)).toBe('Guest Wi-Fi');
    expect(networkName('Ethernet 2', 'Ethernet', NETS)).toBe('Wired');
    expect(networkName('SSID 3', '802.11', NETS)).toBe('SSID 3');
  });
});

// ---- a fake router: RSA login and an HttpOnly session cookie, like the real C3000A ----
let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

async function fakeRouter(password: string) {
  const sessions = new Set<string>();
  let logins = 0;
  const sessionKey = '1234567';
  const server = http.createServer(async (req, res) => {
    if (req.url === '/login.html') {
      res.end(`<script>var sessionKey = '${sessionKey}'\nencryptKey=new RSAKeyPair("10001","10001","${key.n}",2048);</script>Modem GUI Login`);
    } else if (req.url === '/login.cgi' && req.method === 'POST') {
      let body = '';
      for await (const c of req) body += c;
      const p = new URLSearchParams(body);
      logins++;
      const pw = routerDecrypt(Buffer.from(p.get('adminPassword')!, 'base64'), key);
      const ok = p.get('adminUserName') === 'admin' && p.get('sessionKey') === sessionKey && pw === routerBase64(password);
      const id = String(Math.floor(Math.random() * 1e9));
      if (ok) sessions.add(id);
      // The real router sets the cookie either way and answers 200 with a page.
      res.writeHead(200, { 'Set-Cookie': `sessionid=${id}; path=/; HttpOnly` }).end('<script>var sessionId = -1;</script>');
    } else if (req.url === '/modemstatus_activeuserlist.html') {
      const id = (req.headers.cookie ?? '').match(/sessionid=(\d+)/)?.[1];
      res.end(id && sessions.has(id) ? TABLE : '<html>Modem GUI Login</html>');
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, logins: () => logins };
}

describe('RouterClient', () => {
  it('signs in when needed and reads the device table', async () => {
    const r = await fakeRouter('hunter2!');
    const client = new RouterClient(r.base, 'admin', async () => 'hunter2!');
    expect((await client.devices()).map((d) => d.name)).toEqual(['Kid-Tablet', null, 'Old-Phone', 'Desk']);
    expect(r.logins()).toBe(1);
    await client.devices(); // still signed in: no second login
    expect(r.logins()).toBe(1);
    await client.devices(true); // forced: verifies the password even when already signed in
    expect(r.logins()).toBe(2);
  });
  it('a forced check catches a wrong password even after an earlier good session', async () => {
    const r = await fakeRouter('right');
    let pw = 'right';
    const client = new RouterClient(r.base, 'admin', async () => pw);
    await client.devices();
    pw = 'wrong'; // password changed on disk
    await expect(client.devices(true)).rejects.toBeInstanceOf(RouterAuthError);
  });

  it('signs in again when the router session expires', async () => {
    const r = await fakeRouter('right');
    const client = new RouterClient(r.base, 'admin', async () => 'right');
    await client.devices();
    (client as unknown as { cookie: string }).cookie = 'sessionid=999'; // expired session
    expect(await client.devices()).toHaveLength(4);
    expect(r.logins()).toBe(2);
  });

  it('reports a wrong password as an auth error', async () => {
    const r = await fakeRouter('right');
    const client = new RouterClient(r.base, 'admin', async () => 'wrong');
    await expect(client.devices()).rejects.toBeInstanceOf(RouterAuthError);
  });
});

describe('RouterSync', () => {
  function tempPasswordFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hnw-'));
    const file = path.join(dir, 'pw.dpapi');
    fs.writeFileSync(file, 'x');
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return file;
  }

  it('saves networks and router names onto devices', async () => {
    const store = new Store(':memory:');
    store.enqueue({ ts: Date.now(), ip: '192.168.0.51', device: 'aa:bb:cc:00:00:02', mac: 'aa:bb:cc:00:00:02', domain: 'roblox.com', site: 'roblox.com', app: 'Roblox', background: false, qtype: 'A', rcode: 'NOERROR' });
    store.enqueue({ ts: Date.now(), ip: '192.168.0.50', device: 'ip:192.168.0.50', mac: null, domain: 'x.com', site: 'x.com', app: null, background: false, qtype: 'A', rcode: 'NOERROR' });
    store.flush();
    const sync = new RouterSync({ devices: async () => parseDeviceTable(TABLE)! }, store, tempPasswordFile(), NETS);
    expect(await sync.sync()).toEqual({ ok: true, devices: 3 });
    const byKey = Object.fromEntries(store.devices(0).map((d) => [d.key, d]));
    expect(byKey['aa:bb:cc:00:00:02']).toMatchObject({ network: 'Guest Wi-Fi', routerName: null, networkActive: true });
    expect(byKey['ip:192.168.0.50']).toMatchObject({ network: 'Home Wi-Fi', routerName: 'Kid-Tablet' }); // matched by address
  });

  it('stops after the router rejects the password, until a new one is saved', async () => {
    const store = new Store(':memory:');
    const file = tempPasswordFile();
    let calls = 0;
    const sync = new RouterSync({ devices: async () => { calls++; throw new RouterAuthError('no'); } }, store, file, NETS);
    expect((await sync.sync()).ok).toBe(false);
    expect((await sync.sync()).ok).toBe(false);
    expect(calls).toBe(1); // no repeated sign-in attempts
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later); // "saved again"
    await sync.sync();
    expect(calls).toBe(2);
  });

  it('does nothing without a saved password', async () => {
    const sync = new RouterSync({ devices: async () => { throw new Error('should not be called'); } }, new Store(':memory:'), path.join(os.tmpdir(), 'nope-hnw.dpapi'), NETS);
    expect(await sync.sync()).toEqual({ ok: false, error: 'No router password saved yet.' });
  });

  it('keeps an active network when a stale inactive entry for the same device appears', () => {
    const store = new Store(':memory:');
    store.saveRouterDevices([{ mac: 'aa:bb:cc:00:00:09', ip: '1', name: 'P', connection: 'SSID 5-5G', network: 'Guest Wi-Fi', active: true }]);
    store.saveRouterDevices([{ mac: 'aa:bb:cc:00:00:09', ip: '1', name: 'P', connection: 'SSID 1', network: 'Home Wi-Fi', active: false }]);
    const row = store.db.prepare(`SELECT network, active FROM router_devices WHERE mac = ?`).get('aa:bb:cc:00:00:09') as RouterDevice & { network: string; active: number };
    expect(row).toMatchObject({ network: 'Guest Wi-Fi', active: 0 });
  });

  it('parses the sign-in page', () => {
    expect(parseLoginPage(`var sessionKey = '99'\nnew RSAKeyPair("10001","10001","ABCDEF",2048)`)).toEqual({ sessionKey: '99', exponent: '10001', modulus: 'ABCDEF', keyBits: 2048 });
    expect(parseLoginPage(`var sessionKey = '99'\nnew RSAKeyPair("10001","10001","ABCDEF")`)?.keyBits).toBeNull();
  });
});
