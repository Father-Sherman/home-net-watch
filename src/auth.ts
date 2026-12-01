import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Password sign-in for the dashboard when it's opened from another device (phone, PC).
 *
 * - The password is stored only as a scrypt hash (data/dashboard-password), written by
 *   scripts/set-dashboard-password.sh. Changing it signs every device out.
 * - A successful sign-in gets a random session token in an HttpOnly, Secure, SameSite=Strict cookie.
 *   Only a hash of each token is kept (data/sessions.json), so the file can't be used to sign in.
 * - Wrong guesses are rate-limited per device and for the whole house.
 */

const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;
/** "__Host-" means only this https site can set it (a plain-http page can't plant one). */
export const COOKIE = '__Host-hnw_session';

function scrypt(pw: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(pw.normalize('NFKC'), salt, keylen, { N, r, p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

/** "scrypt$N$r$p$salt$hash" (base64 parts). */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, saltB64, hashB64] = stored.trim().split('$');
  if (kind !== 'scrypt' || !saltB64 || !hashB64) return false;
  const N = Number(n), R = Number(r), P = Number(p);
  // Refuse silly parameters (a tampered file shouldn't be able to hang the app).
  if (!(N >= 1024 && N <= 1 << 20 && R >= 1 && R <= 32 && P >= 1 && P <= 4)) return false;
  const want = Buffer.from(hashB64, 'base64');
  if (want.length < 16 || want.length > 64) return false;
  const got = await scrypt(pw, Buffer.from(saltB64, 'base64'), N, R, P, want.length);
  return timingSafeEqual(got, want);
}

const tokenHash = (t: string) => createHash('sha256').update(t).digest('hex');

export function readCookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

export type LoginResult = { ok: true; token: string } | { ok: false; reason: 'not-set' | 'wrong' | 'locked'; retryAfterSec?: number };

interface Failures { count: number; first: number; lockedUntil: number }

export class Auth {
  private sessions = new Map<string, number>(); // token hash -> expires
  private failures = new Map<string, Failures>();
  private houseFailures: number[] = [];
  private inFlight = new Set<string>();
  private passwordStamp: number | null;

  constructor(
    private readonly passwordFile: string,
    private readonly sessionsFile: string,
    private readonly now: () => number = Date.now,
  ) {
    this.passwordStamp = this.stamp();
    try {
      const saved = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      if (saved?.passwordStamp === this.passwordStamp) {
        for (const [h, exp] of Object.entries(saved.sessions ?? {})) if (typeof exp === 'number' && exp > this.now()) this.sessions.set(h, exp);
      }
    } catch {
      /* no saved sessions */
    }
  }

  private stamp(): number | null {
    try {
      return fs.statSync(this.passwordFile).mtimeMs;
    } catch {
      return null;
    }
  }

  /** A new or removed password signs everyone out. */
  private checkPasswordChanged() {
    const s = this.stamp();
    if (s !== this.passwordStamp) {
      this.passwordStamp = s;
      this.sessions.clear();
      this.save();
    }
  }

  private save() {
    try {
      const tmp = `${this.sessionsFile}.tmp`;
      fs.mkdirSync(path.dirname(this.sessionsFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ passwordStamp: this.passwordStamp, sessions: Object.fromEntries(this.sessions) }), { mode: 0o600 });
      fs.renameSync(tmp, this.sessionsFile);
    } catch {
      /* sessions then just last until restart */
    }
  }

  configured(): boolean {
    this.checkPasswordChanged();
    return this.passwordStamp !== null;
  }

  async login(password: unknown, clientIp: string): Promise<LoginResult> {
    if (!this.configured()) return { ok: false, reason: 'not-set' };
    const now = this.now();
    const WINDOW = 15 * 60_000;
    // Per device: 5 wrong tries, then a 15-minute wait. Whole house: 20 wrong tries in 15 minutes
    // pauses sign-in for everyone for 15 minutes (devices already signed in keep working).
    this.houseFailures = this.houseFailures.filter((t) => now - t < WINDOW);
    for (const [ip, x] of this.failures) if (now - x.first >= WINDOW && x.lockedUntil <= now) this.failures.delete(ip);
    const prev = this.failures.get(clientIp);
    const houseLocked = this.houseFailures.length >= 20 ? this.houseFailures[0] + WINDOW : 0;
    const lockedUntil = Math.max(prev?.lockedUntil ?? 0, houseLocked);
    if (lockedUntil > now) return { ok: false, reason: 'locked', retryAfterSec: Math.ceil((lockedUntil - now) / 1000) };
    // One check at a time per device, and only a few at once overall, so guesses can't be sent in parallel.
    if (this.inFlight.has(clientIp) || this.inFlight.size >= 3 || this.failures.size >= 1000) {
      return { ok: false, reason: 'locked', retryAfterSec: 2 };
    }

    // Count this try as a failure *before* checking, and take it back only if the password is right.
    const cur = prev && now - prev.first < WINDOW ? prev : { count: 0, first: now, lockedUntil: 0 };
    cur.count++;
    if (cur.count >= 5) cur.lockedUntil = now + WINDOW;
    this.failures.set(clientIp, cur);
    this.houseFailures.push(now);

    let good = false;
    this.inFlight.add(clientIp);
    try {
      if (typeof password === 'string' && password.length > 0 && password.length <= 200) {
        good = await verifyPassword(password, fs.readFileSync(this.passwordFile, 'utf8'));
      }
    } catch {
      good = false;
    } finally {
      this.inFlight.delete(clientIp);
    }
    if (!good) return { ok: false, reason: 'wrong' };
    this.failures.delete(clientIp);
    const i = this.houseFailures.lastIndexOf(now);
    if (i >= 0) this.houseFailures.splice(i, 1);
    const token = randomBytes(32).toString('base64url');
    for (const [h, exp] of this.sessions) if (exp <= now) this.sessions.delete(h);
    this.sessions.set(tokenHash(token), now + SESSION_DAYS * 86_400_000);
    this.save();
    return { ok: true, token };
  }

  check(cookieHeader: string | undefined): boolean {
    this.checkPasswordChanged();
    const token = readCookie(cookieHeader, COOKIE);
    if (!token || token.length > 100) return false;
    const exp = this.sessions.get(tokenHash(token));
    return exp !== undefined && exp > this.now();
  }

  logout(cookieHeader: string | undefined): void {
    const token = readCookie(cookieHeader, COOKIE);
    if (token && this.sessions.delete(tokenHash(token))) this.save();
  }

  static cookie(token: string): string {
    return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86_400}`;
  }
  static clearCookie(): string {
    return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
  }
}
