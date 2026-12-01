import { describe, expect, it } from 'vitest';
import { buildSessions } from '../src/timeline';

const m = 60_000;
describe('buildSessions', () => {
  it('merges nearby lookups and splits after a gap, newest first', () => {
    const s = buildSessions([
      { ts: 0, name: 'TikTok', isApp: true },
      { ts: 5 * m, name: 'TikTok', isApp: true },
      { ts: 6 * m, name: 'roblox.com', isApp: false },
      { ts: 40 * m, name: 'TikTok', isApp: true },
    ]);
    expect(s.map((x) => [x.name, x.start, x.end, x.lookups])).toEqual([
      ['TikTok', 40 * m, 40 * m, 1],
      ['roblox.com', 6 * m, 6 * m, 1],
      ['TikTok', 0, 5 * m, 2],
    ]);
  });
});
