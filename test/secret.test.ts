import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSecret } from '../src/secret';

// File permissions only mean something on Linux/macOS (the Pi), so these run there.
describe.skipIf(process.platform === 'win32')('readFileSecret', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hnw-secret-'));
  const file = path.join(dir, 'router-password');

  it('reads a file only its owner can read, dropping a trailing newline', async () => {
    fs.writeFileSync(file, 'p@ss word\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    expect(await readFileSecret(file)).toBe('p@ss word');
  });
  it('refuses a file other accounts can read', async () => {
    fs.chmodSync(file, 0o644);
    await expect(readFileSecret(file)).rejects.toThrow(/other accounts/);
  });
  it('says when nothing is saved', async () => {
    await expect(readFileSecret(path.join(dir, 'missing'))).rejects.toThrow(/No router password/);
  });
});
