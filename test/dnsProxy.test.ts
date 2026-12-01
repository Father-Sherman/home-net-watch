import { afterEach, describe, expect, it } from 'vitest';
import dgram from 'node:dgram';
import net from 'node:net';
import dnsPacket from 'dns-packet';
import { forward, startDnsProxy, type LookupEvent, type RunningProxy } from '../src/dnsProxy';

/** A fake upstream DNS server answering every A query with 1.2.3.4 (UDP + TCP). */
async function fakeUpstream() {
  const answer = (msg: Buffer) => {
    const q = dnsPacket.decode(msg);
    return dnsPacket.encode({
      id: q.id, type: 'response', flags: dnsPacket.RECURSION_AVAILABLE, questions: q.questions,
      answers: [{ type: 'A', name: q.questions![0].name, ttl: 60, data: '1.2.3.4' }],
    });
  };
  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, r) => udp.send(answer(m), r.port, r.address));
  await new Promise<void>((res) => udp.bind(0, '127.0.0.1', res));
  const port = udp.address().port;
  const tcp = net.createServer((s) => s.on('data', (d) => {
    const resp = answer(d.subarray(2));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(resp.length);
    s.write(Buffer.concat([len, resp]));
  }));
  await new Promise<void>((res) => tcp.listen(port, '127.0.0.1', res));
  return { port, close: () => { udp.close(); tcp.close(); } };
}

function queryUdp(port: number, name: string): Promise<dnsPacket.Packet> {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    s.on('message', (m) => { s.close(); resolve(dnsPacket.decode(m)); });
    s.send(dnsPacket.encode({ id: 4242, type: 'query', flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'A', name }] }), port, '127.0.0.1');
  });
}

function queryTcp(port: number, name: string): Promise<dnsPacket.Packet> {
  return new Promise((resolve) => {
    const msg = dnsPacket.encode({ id: 7, type: 'query', flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: 'A', name }] });
    const len = Buffer.alloc(2);
    len.writeUInt16BE(msg.length);
    const s = net.connect(port, '127.0.0.1', () => s.write(Buffer.concat([len, msg])));
    let buf = Buffer.alloc(0);
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 2 + buf.readUInt16BE(0)) { s.destroy(); resolve(dnsPacket.decode(buf.subarray(2))); }
    });
  });
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

describe('startDnsProxy', () => {
  it('forwards UDP and TCP lookups, relays answers and reports each lookup', async () => {
    const up = await fakeUpstream();
    const events: LookupEvent[] = [];
    const proxy: RunningProxy = await startDnsProxy({ host: '127.0.0.1', port: 0, upstreams: ['127.0.0.1'], upstreamPort: up.port, timeoutMs: 1000, onLookup: (e) => events.push(e) });
    cleanup.push(up.close, proxy.close);

    const r1 = await queryUdp(proxy.udpPort, 'www.tiktok.com');
    expect(r1.id).toBe(4242);
    expect((r1.answers![0] as any).data).toBe('1.2.3.4');
    const r2 = await queryTcp(proxy.tcpPort, 'roblox.com');
    expect((r2.answers![0] as any).data).toBe('1.2.3.4');

    expect(events.map((e) => [e.name, e.qtype, e.rcode, e.clientIp])).toEqual([
      ['www.tiktok.com', 'A', 'NOERROR', '127.0.0.1'],
      ['roblox.com', 'A', 'NOERROR', '127.0.0.1'],
    ]);
  });

  it('falls back to the next upstream, and answers SERVFAIL when all are down', async () => {
    const up = await fakeUpstream();
    const events: LookupEvent[] = [];
    // 127.0.0.2 has nothing listening -> times out, then the working upstream answers.
    const proxy = await startDnsProxy({ host: '127.0.0.1', port: 0, upstreams: ['127.0.0.2', '127.0.0.1'], upstreamPort: up.port, timeoutMs: 300, onLookup: (e) => events.push(e) });
    cleanup.push(up.close, proxy.close);
    expect((await queryUdp(proxy.udpPort, 'a.example.com') as any).rcode).toBe('NOERROR');

    const dead = await startDnsProxy({ host: '127.0.0.1', port: 0, upstreams: ['127.0.0.2'], upstreamPort: up.port, timeoutMs: 200, onLookup: (e) => events.push(e) });
    cleanup.push(dead.close);
    expect((await queryUdp(dead.udpPort, 'b.example.com') as any).rcode).toBe('SERVFAIL');
    expect(events.at(-1)).toMatchObject({ name: 'b.example.com', rcode: 'SERVFAIL' });
  });

  it('answers Bing SafeSearch with the pinned strict addresses, not the upstream ones', async () => {
    const up = await fakeUpstream();
    const proxy = await startDnsProxy({
      host: '127.0.0.1', port: 0, upstreams: ['127.0.0.1'], upstreamPort: up.port, timeoutMs: 1000, onLookup: () => {},
      decide: (name) => (name === 'www.bing.com' ? { action: 'rewrite', target: 'strict.bing.com' } : name === 'www.google.com' ? { action: 'rewrite', target: 'forcesafesearch.google.com' } : { action: 'forward' }),
    });
    cleanup.push(up.close, proxy.close);
    const bing = await queryUdp(proxy.udpPort, 'www.bing.com');
    expect(bing.answers!.map((a: any) => [a.type, a.data])).toEqual([
      ['CNAME', 'strict.bing.com'], ['A', '150.171.28.16'], ['A', '204.79.197.220'],
    ]);
    // Names without pins still use the live upstream answer.
    const google = await queryUdp(proxy.udpPort, 'www.google.com');
    expect(google.answers!.map((a: any) => [a.type, a.data])).toEqual([['CNAME', 'forcesafesearch.google.com'], ['A', '1.2.3.4']]);
  });
});

describe('forward', () => {
  it("never sends a lookup back to the device it came from (routers that relay their devices' lookups)", async () => {
    const asked: string[] = [];
    const ask = async (_m: Buffer, host: string) => { asked.push(host); return Buffer.from('ok'); };
    const opts = { host: '0.0.0.0', port: 53, upstreams: ['192.168.1.1', '1.1.1.1'], timeoutMs: 100, onLookup: () => {} };
    await forward(Buffer.from('q'), opts, ask, '192.168.1.1');
    expect(asked).toEqual(['1.1.1.1']);
    await forward(Buffer.from('q'), opts, ask, '192.168.1.20');
    expect(asked).toEqual(['1.1.1.1', '192.168.1.1']);
  });
});
