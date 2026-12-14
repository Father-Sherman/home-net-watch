import type { NatBytes } from './router';

export interface DeviceRate { downBitsPerSec: number; upBitsPerSec: number; conns: number }

/** The reader the monitor polls — the router client's `natBytes`, or a stub in tests. */
export type NatReader = () => Promise<Map<string, NatBytes>>;

/**
 * Turns the router's cumulative per-device NAT byte counters into a live per-device rate, by
 * diffing successive reads. Because conntrack entries come and go, a device's summed bytes can drop
 * when a connection expires; those negatives are floored at zero, so the rate slightly undercounts
 * very bursty traffic and reads steady streams (downloads, video) accurately.
 */
export class BandwidthMonitor {
  private prev: Map<string, NatBytes> | null = null;
  private prevTs = 0;
  private last: { ts: number; rates: Map<string, DeviceRate> } = { ts: 0, rates: new Map() };

  /** Don't hit the router more than this often, however fast the page polls. */
  constructor(private readonly read: NatReader, private readonly minGapMs = 2000) {}

  async sample(now = Date.now()): Promise<{ ts: number; rates: Map<string, DeviceRate> }> {
    if (this.prev && now - this.prevTs < this.minGapMs) return this.last; // reuse the recent reading
    const cur = await this.read();
    const dt = this.prev ? (now - this.prevTs) / 1000 : 0;
    const rates = new Map<string, DeviceRate>();
    if (dt > 0) {
      for (const [ip, b] of cur) {
        const p = this.prev!.get(ip) ?? { up: 0, down: 0, conns: 0 };
        rates.set(ip, {
          downBitsPerSec: Math.round(Math.max(0, b.down - p.down) * 8 / dt),
          upBitsPerSec: Math.round(Math.max(0, b.up - p.up) * 8 / dt),
          conns: b.conns,
        });
      }
    }
    this.prev = cur;
    this.prevTs = now;
    this.last = { ts: now, rates };
    return this.last;
  }
}
