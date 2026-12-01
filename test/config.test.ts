import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultGateway, readSiteConfig } from '../src/config';

describe('site settings', () => {
  it('finds the router from the Linux routing table', () => {
    const table = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0',
      'eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0',
    ].join('\n');
    expect(defaultGateway(table)).toBe('192.168.0.1');
    expect(defaultGateway('Iface\tDestination\tGateway\n')).toBeNull();
  });

  it('reads data/config.json, and falls back to defaults when it is missing or broken', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hnw-cfg-'));
    const file = path.join(dir, 'config.json');
    expect(readSiteConfig(file)).toEqual({});
    fs.writeFileSync(file, JSON.stringify({ networkOrder: ['Home'], router: { model: 'actiontec-c3000a' } }));
    expect(readSiteConfig(file)).toMatchObject({ networkOrder: ['Home'], router: { model: 'actiontec-c3000a' } });
    fs.writeFileSync(file, '{ not json');
    expect(readSiteConfig(file)).toEqual({});
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
