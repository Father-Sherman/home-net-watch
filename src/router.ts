import { randomBytes, randomInt } from 'node:crypto';

/**
 * Reads the CenturyLink Actiontec C3000A "Device Table" (Modem Status → Device Table) to learn
 * each device's router-given name and which Wi-Fi network (SSID) it is connected to.
 *
 * Sign-in copies what the router's own login page does in the browser:
 *   1. base64-encode the password (with the page's quirk, see routerBase64)
 *   2. RSA-encrypt it with the public key embedded in login.html (old "ohdave" RSA.js padding)
 *   3. POST it to login.cgi with the page's one-time sessionKey
 * The router answers with an HttpOnly "sessionid" cookie, which must be sent on later requests.
 * That session belongs to this app alone, separate from any browser sign-in.
 */

export interface RouterDevice {
  ip: string;
  mac: string;
  name: string | null;
  medium: string; // "802.11" or "Ethernet"
  active: boolean;
  connection: string; // e.g. "SSID 1", "SSID 1-5G", "SSID 5-5G", "Ethernet 2"
}

// ---------- password encoding (mirrors the router's login page exactly) ----------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';

/**
 * The login page's base64Encode(). It UTF-8 encodes, then base64s, but its loop runs one
 * step too far when the byte length is a multiple of 3, appending an extra "AA==".
 * The router expects that quirk, so it is reproduced faithfully.
 */
export function routerBase64(password: string): string {
  if (password === '') return '';
  const bytes = Buffer.from(password.replace(/\r\n/g, '\n'), 'utf8');
  let out = '';
  for (let i = 0; i <= bytes.length; i += 3) {
    const c1 = i < bytes.length ? bytes[i] : NaN;
    const c2 = i + 1 < bytes.length ? bytes[i + 1] : NaN;
    const c3 = i + 2 < bytes.length ? bytes[i + 2] : NaN;
    const e1 = (c1 as number) >> 2;
    const e2 = (((c1 as number) & 3) << 4) | ((c2 as number) >> 4);
    let e3 = (((c2 as number) & 15) << 2) | ((c3 as number) >> 6);
    let e4 = (c3 as number) & 63;
    if (Number.isNaN(c2)) {
      if (Number.isNaN(c1)) e3 = 64;
      e4 = 64;
    } else if (Number.isNaN(c3)) {
      e4 = 64;
    }
    out += B64[e1] + B64[e2] + B64[e3] + B64[e4];
  }
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

/**
 * The login page's encryptedString(key, s, PKCS1Padding, RawEncoding).
 * Block size is keyBits/8 when the page passes a key length to RSAKeyPair (the C3000A passes
 * 2048 → 256 bytes); otherwise 2 × (index of the modulus's top 16-bit digit), e.g. 254 bytes.
 * The block is big-endian 00 02 <random non-zero> 00 <message>. Output is the ciphertext's
 * 16-bit digits, most significant first.
 */
export function rsaEncryptLegacy(
  message: string,
  modulusHex: string,
  opts: { exponentHex?: string; keyBits?: number | null; rand?: (n: number) => Buffer } = {},
): Buffer {
  const n = BigInt('0x' + modulusHex);
  const e = BigInt('0x' + (opts.exponentHex ?? '10001'));
  const rand = opts.rand ?? randomBytes;
  const highIndex = Math.ceil(n.toString(16).length / 4) - 1;
  const chunk = opts.keyBits ? opts.keyBits / 8 : 2 * highIndex;
  const msg = Buffer.from(message, 'latin1').subarray(0, chunk - 11);
  const block = Buffer.alloc(chunk);
  block[0] = 0x00;
  block[1] = 0x02;
  const padLen = chunk - msg.length - 3;
  let filled = 0;
  while (filled < padLen) {
    for (const b of rand(padLen - filled)) if (b !== 0 && filled < padLen) block[2 + filled++] = b;
  }
  block[2 + padLen] = 0x00;
  msg.copy(block, 3 + padLen);
  const c = modPow(BigInt('0x' + block.toString('hex')), e, n);
  let hex = c.toString(16);
  hex = hex.padStart(Math.ceil(hex.length / 4) * 4, '0');
  return Buffer.from(hex, 'hex');
}

// ---------- reading pages ----------

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** Parses the `var hostinfo = htmlDecodeStr("...")` line on modemstatus_activeuserlist.html. */
export function parseDeviceTable(html: string): RouterDevice[] | null {
  const m = html.match(/^\s*var hostinfo\s*=\s*htmlDecodeStr\("([^"]*)"\)/m);
  if (!m) return null;
  const out: RouterDevice[] = [];
  for (const entry of decodeEntities(m[1]).split('|')) {
    const f = entry.split('/');
    if (f.length < 7) continue;
    const mac = f[2].trim().toLowerCase();
    if (!MAC_RE.test(mac)) continue;
    const label = f[0].match(/\((.*)\)\s*$/)?.[1]?.trim() ?? null;
    out.push({
      ip: f[1].trim(),
      mac,
      name: label && label.toLowerCase() !== mac && label !== 'Unknown' ? label : null,
      medium: f[3].trim(),
      active: f[5].trim() === '1',
      connection: f[6].trim(),
    });
  }
  return out;
}

/** Cumulative internet bytes per LAN device from the router's NAT (conntrack) table. */
export interface NatBytes { up: number; down: number; conns: number }

const LAN_IP = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * Parses the router's NAT table page (modemstatus_nattable.html). Its `init_value` is the
 * conntrack table: each connection has two "src=.. dst=.. … bytes=N" tuples (original and reply
 * directions). Summed per LAN source IP this gives cumulative internet bytes up (traffic the device
 * sent) and down (traffic it received). Diff two reads over time for a live rate. Only NAT'd
 * (internet-bound) traffic is counted — LAN-to-LAN transfers never enter the table.
 */
export function parseNatTable(html: string): Map<string, NatBytes> {
  const m = html.match(/var\s+init_value\s*=\s*"([^"]*)"/);
  const out = new Map<string, NatBytes>();
  if (!m) return out;
  for (const entry of decodeEntities(m[1]).split('|')) {
    const tuples = [...entry.matchAll(/src=(\d+\.\d+\.\d+\.\d+)\s+dst=(\d+\.\d+\.\d+\.\d+)\s+sport=\d+\s+dport=\d+\s+packets=\d+\s+bytes=(\d+)/g)];
    if (!tuples.length) continue;
    const orig = tuples[0];
    const lanIp = LAN_IP.test(orig[1]) ? orig[1] : (LAN_IP.test(orig[2]) ? orig[2] : null);
    if (!lanIp) continue;
    const e = out.get(lanIp) ?? { up: 0, down: 0, conns: 0 };
    e.conns++;
    e.up += Number(orig[3]);                 // original direction: device -> internet
    if (tuples[1]) e.down += Number(tuples[1][3]); // reply direction: internet -> device
    out.set(lanIp, e);
  }
  return out;
}

export function parseLoginPage(html: string): { sessionKey: string; modulus: string; exponent: string; keyBits: number | null } | null {
  const sessionKey = html.match(/var sessionKey\s*=\s*'(\d+)'/)?.[1];
  const key = html.match(/RSAKeyPair\(\s*"([0-9A-Fa-f]+)"\s*,\s*"[0-9A-Fa-f]*"\s*,\s*"([0-9A-Fa-f]+)"\s*(?:,\s*(\d+))?\s*\)/);
  if (!sessionKey || !key) return null;
  return { sessionKey, exponent: key[1], modulus: key[2], keyBits: key[3] ? Number(key[3]) : null };
}

/** Turns the router's connection label into a friendly network name. */
export function networkName(connection: string, medium: string, map: Record<string, string>): string {
  if (map[connection]) return map[connection];
  if (/^ethernet/i.test(connection) || /^ethernet/i.test(medium)) return 'Wired';
  return connection || 'Unknown';
}

// ---------- client ----------

export class RouterAuthError extends Error {}

export class RouterClient {
  /** The router's session cookie(s), e.g. "sessionid=123". */
  private cookie = '';

  constructor(
    private readonly base: string,
    private readonly username: string,
    private readonly getPassword: () => Promise<string>,
    private readonly timeoutMs = 8000,
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.cookie ? { ...extra, Cookie: this.cookie } : extra;
  }

  private remember(res: Response): void {
    const set = res.headers.getSetCookie().map((c) => c.split(';')[0].trim()).filter(Boolean);
    if (set.length) this.cookie = set.join('; ');
  }

  private async get(path: string): Promise<string> {
    const res = await fetch(this.base + path, { headers: this.headers(), signal: AbortSignal.timeout(this.timeoutMs), redirect: 'follow' });
    this.remember(res);
    return res.text();
  }

  async login(): Promise<void> {
    this.cookie = '';
    const page = parseLoginPage(await this.get('/login.html'));
    if (!page) throw new Error('Could not read the router sign-in page.');
    const password = await this.getPassword();
    const cipher = rsaEncryptLegacy(routerBase64(password), page.modulus, { exponentHex: page.exponent, keyBits: page.keyBits });
    const body = new URLSearchParams({
      adminUserName: this.username,
      adminPassword: cipher.toString('base64'),
      sessionKey: page.sessionKey,
      sessionId: String(randomInt(1, 799_999_999)),
      nothankyou: '1',
    });
    const res = await fetch(this.base + '/login.cgi', {
      method: 'POST',
      body,
      headers: this.headers({ 'Content-Type': 'application/x-www-form-urlencoded', Referer: this.base + '/login.html' }),
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'manual',
    });
    this.remember(res);
    await res.arrayBuffer().catch(() => {});
  }

  /** Returns the device table, signing in first if the router asks for it. */
  async devices(forceLogin = false): Promise<RouterDevice[]> {
    // A forced check always signs in fresh (login() drops the old session), so it can only
    // pass if the saved password is right.
    if (!forceLogin && this.cookie) {
      const first = parseDeviceTable(await this.get('/modemstatus_activeuserlist.html'));
      if (first) return first;
    }
    await this.login();
    const second = parseDeviceTable(await this.get('/modemstatus_activeuserlist.html'));
    if (second) return second;
    throw new RouterAuthError('The router did not accept the saved password.');
  }

  /**
   * Cumulative internet bytes per LAN device from the router's NAT table, signing in if the saved
   * session has expired. Returns an empty map if the page can't be read (so a bad poll is harmless).
   */
  async natBytes(): Promise<Map<string, NatBytes>> {
    if (this.cookie) {
      const first = parseNatTable(await this.get('/modemstatus_nattable.html'));
      if (first.size) return first;
    }
    await this.login();
    return parseNatTable(await this.get('/modemstatus_nattable.html'));
  }
}
