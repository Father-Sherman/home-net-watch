import { describe, it, expect } from 'vitest';
import { parseNatTable, type NatBytes } from '../src/router';
import { BandwidthMonitor } from '../src/bandwidth';

/** One conntrack connection line: device <ip> sent `up` bytes and received `down` bytes. */
function conn(ip: string, up: number, down: number, dst = '93.184.216.34'): string {
  return `ipv4     2 tcp      6 431999 ESTABLISHED src=${ip} dst=${dst} sport=51000 dport=443 packets=5 bytes=${up} `
    + `src=${dst} dst=${ip} sport=443 dport=51000 packets=7 bytes=${down} [ASSURED] mark=0 use=1`;
}
function natHtml(...conns: string[]): string {
  return `<html><script>var init_value = "${conns.join('|')}";</script></html>`;
}

describe('parseNatTable', () => {
  it('sums up/down bytes per LAN device across connections', () => {
    const html = natHtml(
      conn('192.168.0.30', 1000, 50000),
      conn('192.168.0.30', 500, 20000),
      conn('192.168.0.102', 200, 900000),
    );
    const m = parseNatTable(html);
    expect(m.get('192.168.0.30')).toEqual({ up: 1500, down: 70000, conns: 2 });
    expect(m.get('192.168.0.102')).toEqual({ up: 200, down: 900000, conns: 1 });
  });

  it('ignores connections with no LAN endpoint', () => {
    const html = natHtml(conn('8.8.8.8', 100, 200, '1.1.1.1'));
    expect(parseNatTable(html).size).toBe(0);
  });

  it('returns an empty map when the page has no table', () => {
    expect(parseNatTable('<html>please sign in</html>').size).toBe(0);
  });
});

describe('BandwidthMonitor', () => {
  function reader(snaps: Map<string, NatBytes>[]) {
    let i = 0;
    return async () => snaps[Math.min(i++, snaps.length - 1)];
  }
  const snap = (ip: string, up: number, down: number): Map<string, NatBytes> =>
    new Map([[ip, { up, down, conns: 1 }]]);

  it('reports no rate on the first sample, then a diffed rate', async () => {
    const m = new BandwidthMonitor(reader([snap('192.168.0.5', 0, 0), snap('192.168.0.5', 1_000, 1_250_000)]));
    const first = await m.sample(0);
    expect(first.rates.size).toBe(0); // nothing to diff yet
    const second = await m.sample(10_000); // 10s later
    const r = second.rates.get('192.168.0.5')!;
    expect(r.downBitsPerSec).toBe(1_000_000); // 1,250,000 bytes * 8 / 10s
    expect(r.upBitsPerSec).toBe(800);         // 1,000 bytes * 8 / 10s
  });

  it('floors a dropped (expired-connection) counter at zero', async () => {
    const m = new BandwidthMonitor(reader([snap('192.168.0.5', 5_000, 5_000), snap('192.168.0.5', 100, 100)]));
    await m.sample(0);
    const r = (await m.sample(5_000)).rates.get('192.168.0.5')!;
    expect(r.downBitsPerSec).toBe(0);
    expect(r.upBitsPerSec).toBe(0);
  });

  it('does not re-poll the router inside the minimum gap', async () => {
    let reads = 0;
    const m = new BandwidthMonitor(async () => { reads++; return snap('192.168.0.5', reads * 1000, reads * 1000); }, 2000);
    await m.sample(0);        // read 1
    await m.sample(10_000);   // read 2 (past the gap)
    await m.sample(10_500);   // within 2s of the last -> cached, no read
    expect(reads).toBe(2);
  });
});
