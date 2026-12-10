import dgram from 'node:dgram';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import dnsPacket from 'dns-packet';
import { randomInt } from 'node:crypto';
import { PINNED_ADDRESSES, type Decision } from './blocking';

export type Outcome = 'forwarded' | 'blocked' | 'safesearch';

export interface LookupEvent {
  ts: number;
  clientIp: string;
  name: string;
  qtype: string;
  rcode: string;
  outcome: Outcome;
  /** For lookups blocked by a category list, which list (e.g. "ads", "adult"). */
  list?: string;
}

export interface ProxyOptions {
  host: string;
  port: number;
  upstreams: string[];
  upstreamPort?: number;
  timeoutMs: number;
  onLookup: (e: LookupEvent) => void;
  onError?: (err: Error) => void;
  /** Which senders get answered. Defaults to home-network addresses only; others are silently dropped. */
  allowClient?: (ip: string) => boolean;
  /** Blocking / SafeSearch decision for each lookup. Defaults to forwarding everything. */
  decide?: (name: string, qtype: string, clientIp: string) => Decision;
  /**
   * Longest time (seconds) a device may remember an answer, or null for no change. Used for sites under a daily
   * time limit: a short lifetime makes the device keep asking while it's in use, so use is counted and the limit bites quickly.
   */
  maxTtl?: (name: string, clientIp: string) => number | null;
}

/** Short TTL so that lifting a block takes effect within a minute. */
const BLOCK_TTL = 60;

/**
 * Answer for a blocked lookup: 0.0.0.0 / :: (so the site can't load, and the device does not
 * fall back to the backup DNS server), or "does not exist" when nxdomain is set.
 */
export function blockedResponse(msg: Buffer, nxdomain = false): Buffer | null {
  try {
    const q = dnsPacket.decode(msg);
    const question = q.questions?.[0];
    if (!question) return null;
    const answers: dnsPacket.Answer[] = [];
    if (!nxdomain && question.type === 'A') answers.push({ type: 'A', name: question.name, ttl: BLOCK_TTL, data: '0.0.0.0' });
    if (!nxdomain && question.type === 'AAAA') answers.push({ type: 'AAAA', name: question.name, ttl: BLOCK_TTL, data: '::' });
    return dnsPacket.encode({
      id: q.id,
      type: 'response',
      flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE | (nxdomain ? 3 : 0),
      questions: q.questions,
      answers,
    });
  } catch {
    return null;
  }
}

/**
 * The same answer with every answer/authority record lifetime cut to at most maxTtl seconds. The lifetimes are
 * overwritten in place, so the answer keeps its exact size and everything else in it. Returned unchanged if it
 * can't be read.
 */
export function capTtl(resp: Buffer, maxTtl: number): Buffer {
  try {
    const out = Buffer.from(resp);
    const skipName = (o: number): number => {
      for (;;) {
        const len = out[o];
        if (len === undefined) throw new Error('short');
        if (len === 0) return o + 1;
        if ((len & 0xc0) === 0xc0) return o + 2; // pointer to a name earlier in the message
        if (len & 0xc0) throw new Error('bad label');
        o += 1 + len;
      }
    };
    const qd = out.readUInt16BE(4);
    const records = out.readUInt16BE(6) + out.readUInt16BE(8); // answers + authorities (not the EDNS section)
    let o = 12;
    for (let i = 0; i < qd; i++) o = skipName(o) + 4;
    for (let i = 0; i < records; i++) {
      o = skipName(o);
      const ttlAt = o + 4;
      const rdLen = out.readUInt16BE(o + 8);
      if (out.readUInt32BE(ttlAt) > maxTtl) out.writeUInt32BE(maxTtl, ttlAt);
      o += 10 + rdLen;
      if (o > out.length) throw new Error('short');
    }
    return out;
  } catch {
    return resp;
  }
}

const RCODES: Record<number, string> = { 0: 'NOERROR', 1: 'FORMERR', 2: 'SERVFAIL', 3: 'NXDOMAIN', 4: 'NOTIMP', 5: 'REFUSED' };

export function parseQuestion(msg: Buffer): { name: string; type: string } | null {
  try {
    const q = dnsPacket.decode(msg).questions?.[0];
    return q ? { name: q.name, type: q.type } : null;
  } catch {
    return null;
  }
}

export function rcodeOf(resp: Buffer): string {
  if (resp.length < 4) return 'SERVFAIL';
  const code = resp[3] & 0x0f;
  return RCODES[code] ?? `RCODE${code}`;
}

/** A "server failed" answer, so a device isn't left waiting if every upstream is down. */
export function servfailFor(msg: Buffer): Buffer | null {
  try {
    const q = dnsPacket.decode(msg);
    return dnsPacket.encode({
      id: q.id,
      type: 'response',
      flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE | 2,
      questions: q.questions,
    });
  } catch {
    return null;
  }
}

export const cleanIp = (ip: string) => ip.replace(/^::ffff:/i, '');

/** True for home-network and loopback addresses (RFC 1918, link-local, 127/8, IPv6 ULA/link-local). */
export function isLocalAddress(raw: string): boolean {
  const ip = cleanIp(raw);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    return l === '::1' || l.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(l);
  }
  return false;
}

function askUdp(msg: Buffer, host: string, port: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const done = (err: Error | null, resp?: Buffer) => {
      clearTimeout(timer);
      sock.close();
      err ? reject(err) : resolve(resp!);
    };
    const timer = setTimeout(() => done(new Error(`timeout from ${host}`)), timeoutMs);
    sock.on('error', (e) => done(e));
    sock.on('message', (resp, rinfo) => {
      // Only accept the answer from the server we asked, with the matching query id.
      if (rinfo.address !== host || rinfo.port !== port) return;
      if (resp.length >= 2 && resp[0] === msg[0] && resp[1] === msg[1]) done(null, resp);
    });
    sock.send(msg, port, host);
  });
}

function askTcp(msg: Buffer, host: string, port: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, host);
    let buf = Buffer.alloc(0);
    const done = (err: Error | null, resp?: Buffer) => {
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(resp!);
    };
    const timer = setTimeout(() => done(new Error(`timeout from ${host}`)), timeoutMs);
    sock.on('error', (e) => done(e));
    sock.on('connect', () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(msg.length);
      sock.write(Buffer.concat([len, msg]));
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) done(null, buf.subarray(2, 2 + buf.readUInt16BE(0)));
    });
  });
}

/**
 * Passes a lookup on to the upstream servers in order. `from` is the device that asked: a lookup is never sent
 * back to the device it came from. (Some routers forward their devices' lookups here while also being the
 * first upstream; sending those back to the router would loop forever.)
 */
export async function forward(msg: Buffer, opts: ProxyOptions, ask: typeof askUdp, from?: string): Promise<Buffer> {
  let lastErr: unknown;
  for (const host of opts.upstreams) {
    if (from && host === from && (opts.upstreamPort ?? 53) === 53) continue;
    try {
      return await ask(msg, host, opts.upstreamPort ?? 53, opts.timeoutMs);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr ?? new Error('no upstreams configured');
}

export interface RunningProxy {
  udpPort: number;
  tcpPort: number;
  close: () => Promise<void>;
}

/**
 * A pass-through DNS server: every lookup is forwarded unchanged to the upstream
 * servers and the answer is relayed back. Each lookup is reported via onLookup.
 */
export async function startDnsProxy(opts: ProxyOptions): Promise<RunningProxy> {
  /**
   * SafeSearch: answer "google.com" with "google.com is an alias of forcesafesearch.google.com"
   * plus that address. Other record types (e.g. HTTPS hints) get an empty answer so they can't
   * point the browser back at the unfiltered servers.
   */
  async function rewrite(msg: Buffer, target: string, ask: typeof askUdp, from?: string): Promise<Buffer | null> {
    let q: dnsPacket.Packet;
    try {
      q = dnsPacket.decode(msg);
    } catch {
      return null;
    }
    const question = q.questions?.[0];
    if (!question) return null;
    const flags = dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE;
    if (question.type !== 'A' && question.type !== 'AAAA') {
      return dnsPacket.encode({ id: q.id, type: 'response', flags, questions: q.questions, answers: [] });
    }
    const pinned = PINNED_ADDRESSES[target];
    if (pinned) {
      // Known-good addresses only; no IPv6 answer, so devices use these.
      const cname = { type: 'CNAME' as const, name: question.name, ttl: 300, data: target };
      const addrs = question.type === 'A' ? pinned.map((ip) => ({ type: 'A' as const, name: target, ttl: 300, data: ip })) : [];
      return dnsPacket.encode({ id: q.id, type: 'response', flags, questions: q.questions, answers: [cname, ...addrs] });
    }
    const sub = dnsPacket.encode({ id: randomInt(0, 65536), type: 'query', flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: question.type, name: target }] });
    try {
      const upstream = dnsPacket.decode(await forward(sub, opts, ask, from));
      return dnsPacket.encode({
        id: q.id,
        type: 'response',
        flags: flags | ((upstream.flags ?? 0) & 0x0f),
        questions: q.questions,
        answers: [{ type: 'CNAME', name: question.name, ttl: 300, data: target }, ...(upstream.answers ?? [])],
      });
    } catch {
      return servfailFor(msg);
    }
  }

  async function handle(msg: Buffer, clientIp: string, ask: typeof askUdp): Promise<Buffer | null> {
    const q = parseQuestion(msg);
    const ip = cleanIp(clientIp);
    const decision: Decision = q && opts.decide ? opts.decide(q.name.toLowerCase().replace(/\.+$/, ''), q.type, ip) : { action: 'forward' };
    let resp: Buffer | null;
    let outcome: Outcome = 'forwarded';
    if (decision.action === 'block') {
      resp = blockedResponse(msg, decision.nxdomain);
      outcome = 'blocked';
    } else if (decision.action === 'rewrite') {
      resp = await rewrite(msg, decision.target, ask, ip);
      outcome = 'safesearch';
    } else {
      try {
        resp = await forward(msg, opts, ask, ip);
      } catch {
        resp = servfailFor(msg);
      }
    }
    if (resp && q && opts.maxTtl && decision.action !== 'block') {
      try {
        const max = opts.maxTtl(q.name.toLowerCase().replace(/\.+$/, ''), ip);
        if (max !== null) resp = capTtl(resp, max);
      } catch (e) {
        opts.onError?.(e as Error); // never turn a good answer into a failure
      }
    }
    if (q) {
      opts.onLookup({ ts: Date.now(), clientIp: ip, name: q.name, qtype: q.type, rcode: resp ? rcodeOf(resp) : 'SERVFAIL', outcome, list: decision.action === 'block' ? decision.list : undefined });
    }
    return resp;
  }

  const allow = opts.allowClient ?? isLocalAddress;

  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    // Never answer outsiders: prevents use as an open resolver / amplification relay.
    if (!allow(rinfo.address)) return;
    handle(msg, rinfo.address, askUdp)
      .then((resp) => resp && udp.send(resp, rinfo.port, rinfo.address))
      .catch((e) => opts.onError?.(e));
  });
  udp.on('error', (e) => opts.onError?.(e));

  const tcp = net.createServer((sock) => {
    if (!allow(sock.remoteAddress ?? '')) {
      sock.destroy();
      return;
    }
    let buf = Buffer.alloc(0);
    sock.on('error', () => sock.destroy());
    sock.setTimeout(10_000, () => sock.destroy());
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const len = buf.readUInt16BE(0);
        const msg = buf.subarray(2, 2 + len);
        buf = buf.subarray(2 + len);
        handle(msg, sock.remoteAddress ?? '', askTcp)
          .then((resp) => {
            if (!resp || sock.destroyed) return;
            const prefix = Buffer.alloc(2);
            prefix.writeUInt16BE(resp.length);
            sock.write(Buffer.concat([prefix, resp]));
          })
          .catch((e) => opts.onError?.(e));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    udp.once('error', reject);
    udp.bind(opts.port, opts.host, () => { udp.off('error', reject); resolve(); });
  });
  const udpPort = udp.address().port;
  await new Promise<void>((resolve, reject) => {
    tcp.once('error', reject);
    // Use the same port as UDP (matters when port 0 was requested in tests).
    tcp.listen(opts.port === 0 ? udpPort : opts.port, opts.host, () => { tcp.off('error', reject); resolve(); });
  });

  return {
    udpPort,
    tcpPort: (tcp.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        udp.close(() => tcp.close(() => resolve()));
      }),
  };
}
