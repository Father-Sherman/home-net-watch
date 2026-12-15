import { describe, expect, it, vi } from 'vitest';
import { DeviceResolver, isRandomizedMac, parseArp, parseIpNeigh, parseNeighbors, THIS_PC } from '../src/devices';

const ARP = `
Interface: 192.168.0.20 --- 0x5
  Internet Address      Physical Address      Type
  192.168.0.1           a4-08-f5-11-22-33     dynamic
  192.168.0.112         D6-00-00-00-00-7B     dynamic
  192.168.0.255         ff-ff-ff-ff-ff-ff     static
  224.0.0.22            01-00-5e-00-00-16     static
`;

describe('parseArp', () => {
  it('reads unicast entries and skips broadcast/multicast', () => {
    const m = parseArp(ARP);
    expect(m.get('192.168.0.1')).toBe('a4:08:f5:11:22:33');
    expect(m.get('192.168.0.112')).toBe('d6:00:00:00:00:7b');
    expect(m.size).toBe(2);
  });
});

const NEIGH = `192.168.0.1 dev wlan0 lladdr a4:08:f5:11:22:33 REACHABLE
192.168.0.114 dev wlan0 lladdr E6:00:00:00:00:F1 STALE
192.168.0.50 dev wlan0  FAILED
192.168.0.60 dev wlan0 INCOMPLETE
192.168.0.200 dev wlan0 lladdr d6:00:00:00:00:7b router DELAY
`;

describe('parseIpNeigh', () => {
  it('reads Linux neighbour entries and skips ones with no address', () => {
    const m = parseIpNeigh(NEIGH);
    expect(m.get('192.168.0.1')).toBe('a4:08:f5:11:22:33');
    expect(m.get('192.168.0.114')).toBe('e6:00:00:00:00:f1');
    expect(m.get('192.168.0.200')).toBe('d6:00:00:00:00:7b');
    expect(m.size).toBe(3);
  });
  it('parseNeighbors picks the right format', () => {
    expect(parseNeighbors(NEIGH).size).toBe(3);
    expect(parseNeighbors(ARP).size).toBe(2);
  });
});

describe('isRandomizedMac', () => {
  it('detects locally administered (private) addresses', () => {
    expect(isRandomizedMac('d6:00:00:00:00:7b')).toBe(true);
    expect(isRandomizedMac('a4:08:f5:11:22:33')).toBe(false);
    expect(isRandomizedMac(null)).toBe(false);
  });
});

describe('DeviceResolver', () => {
  it('falls back to ip key, then learns the MAC and reports it', async () => {
    const learned = vi.fn();
    const r = new DeviceResolver(learned, async () => ARP);
    expect(r.resolve('192.168.0.112')).toEqual({ key: 'ip:192.168.0.112', mac: null });
    await r.refresh();
    expect(learned).toHaveBeenCalledWith('192.168.0.112', 'd6:00:00:00:00:7b');
    expect(r.resolve('192.168.0.112')).toEqual({ key: 'd6:00:00:00:00:7b', mac: 'd6:00:00:00:00:7b' });
  });
  it('learns MACs from Linux neighbour output too', async () => {
    const learned = vi.fn();
    const r = new DeviceResolver(learned, async () => NEIGH);
    await r.refresh();
    expect(r.resolve('192.168.0.114')).toEqual({ key: 'e6:00:00:00:00:f1', mac: 'e6:00:00:00:00:f1' });
  });
  it('treats loopback as this PC', () => {
    const r = new DeviceResolver(() => {}, async () => '');
    expect(r.resolve('127.0.0.1').key).toBe(THIS_PC);
  });
  it('currentIp gives the live address for a MAC, or null when it is not present', async () => {
    const r = new DeviceResolver(() => {}, async () => ARP);
    await r.refresh();
    expect(r.currentIp('d6:00:00:00:00:7b')).toBe('192.168.0.112'); // on the network now
    expect(r.currentIp('aa:bb:cc:dd:ee:ff')).toBeNull();            // never seen -> not steerable
    expect(r.hasIp('192.168.0.112')).toBe(true);
    expect(r.hasIp('192.168.0.200')).toBe(false);
  });
  it('attributes a linked address to the device it belongs to (canonical)', async () => {
    const primary = '24:f4:0a:7a:99:37';
    const rotated = 'd6:00:00:00:00:7b'; // present in ARP at .112
    const r = new DeviceResolver(() => {}, async () => ARP, (mac) => (mac === rotated ? primary : mac));
    await r.refresh();
    // the lookup keeps the real current MAC but is attributed to the named device
    expect(r.resolve('192.168.0.112')).toEqual({ key: primary, mac: rotated });
  });
});
