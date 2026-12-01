import { execFile } from 'node:child_process';
import fs from 'node:fs';

/**
 * Reads a secret saved by scripts/set-router-password.ps1. The file holds a Windows DPAPI
 * blob (ConvertFrom-SecureString), which only the same Windows user on this PC can decrypt.
 * The plain text is only ever held in memory for the moment it's needed.
 */
export function readDpapiSecret(file: string): Promise<string> {
  if (!fs.existsSync(file)) return Promise.reject(new Error('No router password saved yet.'));
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$s = (Get-Content -Raw -LiteralPath $env:HNW_SECRET_FILE).Trim() | ConvertTo-SecureString',
    '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)',
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }',
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, env: { ...process.env, HNW_SECRET_FILE: file }, timeout: 15_000 },
      (err, stdout) => {
        if (err) reject(new Error('Could not unlock the saved router password. Save it again with scripts\\set-router-password.ps1.'));
        else resolve(stdout);
      },
    );
  });
}

export function secretSavedAt(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Reads a secret saved by scripts/set-router-password.sh on Linux (the Pi). The file is plain text
 * that only the app's own system user may read (mode 600); anything looser is refused, so a
 * mistake with permissions shows up as an error instead of a quietly exposed password.
 */
export async function readFileSecret(file: string): Promise<string> {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    throw new Error('No router password saved yet.');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error('The saved router password file can be read by other accounts. Save it again with scripts/set-router-password.sh.');
  }
  return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
}

/** The right reader for this system: Windows DPAPI on the PC, a locked-down file on Linux. */
export const readSecret = (file: string) => (process.platform === 'win32' ? readDpapiSecret(file) : readFileSecret(file));
