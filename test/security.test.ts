import { afterEach, describe, expect, it } from 'vitest';
import dgram from 'node:dgram';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import dnsPacket from 'dns-packet';
import { isLocalAddress, startDnsProxy } from '../src/dnsProxy';
import { createWebServer } from '../src/server';
import { Store } from '../src/store';

let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

describe('isLocalAddress', () => {
  it('accepts home-network and loopback addresses', () => {
    for (const ip of ['192.168.0.112', '10.1.2.3', '172.16.0.1', '172.31.255.255', '127.0.0.1', '169.254.1.1', '::1', 'fe80::1', 'fd12:3456::1', '::ffff:192.168.0.5']) {
      expect(isLocalAddress(ip), ip).toBe(true);
    }
  });
  it('rejects internet addresses', () => {
    for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '205.171.3.25', '2001:4860::8888', '::ffff:8.8.8.8', 'garbage', '']) {
      expect(isLocalAddress(ip), ip).toBe(false);
    }
  });
});

describe('DNS proxy outsider filtering', () => {
  it('silently drops lookups from senders that are not allowed', async () => {
    let lookups = 0;
    const proxy = await startDnsProxy({
      host: '127.0.0.1', port: 0, upstreams: ['127.0.0.1'], upstreamPort: 9, timeoutMs: 200,
      onLookup: () => lookups++, allowClient: () => false,
    });
    cleanup.push(proxy.close);
    const answered = await new Promise<boolean>((resolve) => {
      const s = dgram.createSocket('udp4');
      const t = setTimeout(() => { s.close(); resolve(false); }, 500);
      s.on('message', () => { clearTimeout(t); s.close(); resolve(true); });
      s.send(dnsPacket.encode({ id: 1, type: 'query', questions: [{ type: 'A', name: 'example.com' }] }), proxy.udpPort, '127.0.0.1');
    });
    expect(answered).toBe(false);
    expect(lookups).toBe(0);
  });
});

describe('dashboard request checks', () => {
  async function start() {
    const store = new Store(':memory:');
    const server: http.Server = createWebServer(store, { dnsListening: true, dnsError: null, upstreams: [], startedAt: 0 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => new Promise((r) => server.close(r)));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('rejects changes sent from another website', async () => {
    const base = await start();
    const res = await fetch(`${base}/api/watch`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"term":"x"}' });
    expect(res.status).toBe(403);
  });

  it('rejects form-style posts (no JSON content type)', async () => {
    const base = await start();
    const res = await fetch(`${base}/api/watch`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"term":"x"}' });
    expect(res.status).toBe(403);
  });

  it('accepts changes from the dashboard itself', async () => {
    const base = await start();
    const res = await fetch(`${base}/api/watch`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8080' }, body: '{"term":"vpn"}' });
    expect(res.status).toBe(200);
    expect((await res.json()).terms).toEqual(['vpn']);
  });

  it('rejects requests made under another host name (DNS rebinding)', async () => {
    const base = await start();
    const port = new URL(base).port;
    const res = await new Promise<number>((resolve) => {
      import('node:http').then(({ request }) => {
        const req = request({ host: '127.0.0.1', port, path: '/api/devices', headers: { Host: 'attacker.example' } }, (r) => { r.resume(); resolve(r.statusCode!); });
        req.end();
      });
    });
    expect(res).toBe(403);
  });
});
