export interface Hit { ts: number; name: string; isApp: boolean }
export interface Session { name: string; isApp: boolean; start: number; end: number; lookups: number }

/**
 * Turns individual lookups into "visits": lookups of the same site within `gapMs`
 * of each other are merged into one visit. Newest first.
 */
export function buildSessions(hits: Hit[], gapMs = 10 * 60_000): Session[] {
  const sorted = [...hits].sort((a, b) => a.ts - b.ts);
  const open = new Map<string, Session>();
  const out: Session[] = [];
  for (const h of sorted) {
    const s = open.get(h.name);
    if (s && h.ts - s.end <= gapMs) {
      s.end = h.ts;
      s.lookups++;
    } else {
      const fresh = { name: h.name, isApp: h.isApp, start: h.ts, end: h.ts, lookups: 1 };
      open.set(h.name, fresh);
      out.push(fresh);
    }
  }
  return out.sort((a, b) => b.start - a.start);
}
