import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BlockList, parseList } from '../src/lists';
import { decide, DEFAULT_SETTINGS } from '../src/blocking';

let cleanup: (() => unknown)[] = [];
afterEach(() => { for (const c of cleanup) c(); cleanup = []; });

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hnw-lists-'));
  cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

const bigList = (extra: string[] = []) => ['# comment', ...Array.from({ length: 1200 }, (_, i) => `site${i}.example`), ...extra].join('\n');
const fakeFetch = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

describe('parseList', () => {
  it('accepts common list formats and ignores junk', () => {
    const set = parseList([
      '# HaGeZi header',
      '! adblock comment',
      'adult.example',
      '*.wild.example',
      '0.0.0.0 hosts.example',
      '||abp.example^',
      'UPPER.Example.',
      'localhost',
      'not a domain',
      '<script>alert(1)</script>',
      'com',
      'inline.example # trailing comment',
    ].join('\n'));
    expect([...set].sort()).toEqual(['abp.example', 'adult.example', 'hosts.example', 'inline.example', 'upper.example', 'wild.example']);
  });
});

describe('BlockList', () => {
  it('matches a listed domain and its subdomains, but not lookalikes or bare TLDs', async () => {
    const l = new BlockList({ id: 'adult', name: 'Adult sites', url: 'x' }, tmpDir());
    await l.refresh(fakeFetch(bigList(['adult.example'])));
    expect(l.matches('adult.example')).toBe(true);
    expect(l.matches('www.cdn.adult.example')).toBe(true);
    expect(l.matches('notadult.example')).toBe(false);
    expect(l.matches('example')).toBe(false);
    expect(l.size).toBe(1201);
  });

  it('saves the download and reloads it on restart', async () => {
    const dir = tmpDir();
    const a = new BlockList({ id: 'adult', name: 'Adult sites', url: 'x' }, dir);
    await a.refresh(fakeFetch(bigList(['adult.example'])));
    const b = new BlockList({ id: 'adult', name: 'Adult sites', url: 'x' }, dir);
    expect(b.loadFromDisk()).toBe(true);
    expect(b.matches('adult.example')).toBe(true);
    expect(b.isStale(7 * 86_400_000)).toBe(false);
  });

  it('keeps the previous copy if a download fails or looks wrong', async () => {
    const l = new BlockList({ id: 'adult', name: 'Adult sites', url: 'x' }, tmpDir());
    await l.refresh(fakeFetch(bigList(['adult.example'])));
    await expect(l.refresh(fakeFetch('<html>error page</html>'))).rejects.toThrow(/keeping the previous copy/);
    await expect(l.refresh(fakeFetch('', 500))).rejects.toThrow(/HTTP 500/);
    expect(l.matches('adult.example')).toBe(true);
    expect(l.status().lastError).toMatch(/HTTP 500/);
  });

  it('is stale when never downloaded', () => {
    expect(new BlockList({ id: 'a', name: 'A', url: 'x' }, tmpDir()).isStale(1000)).toBe(true);
  });
});

describe('decide with category lists', () => {
  const listMatch = (d: string) => (d === 'adult.example' || d.endsWith('.adult.example') ? 'adult' : null);
  it('blocks list matches, but not for skipped devices', () => {
    const s = { ...DEFAULT_SETTINGS, lists: ['adult'], exempt: ['parent'] };
    expect(decide('www.adult.example', 'kid', [], s, new Date(), listMatch)).toEqual({ action: 'block', reason: 'list', list: 'adult' });
    expect(decide('www.adult.example', 'parent', [], s, new Date(), listMatch)).toEqual({ action: 'forward' });
    expect(decide('fine.example', 'kid', [], s, new Date(), listMatch)).toEqual({ action: 'forward' });
  });
});
