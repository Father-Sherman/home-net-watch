import fs from 'node:fs';
import path from 'node:path';

/**
 * Category blocklists (e.g. adult sites) downloaded from a public, maintained source.
 * The downloaded file is treated purely as data: each line must look like a domain name
 * or it is ignored. Nothing in it is ever executed.
 */

export interface ListDef { id: string; name: string; url: string }

export interface ListStatus {
  id: string;
  name: string;
  domains: number;
  updatedAt: number | null;
  lastError: string | null;
}

const DOMAIN_RE = /^[a-z0-9_]([a-z0-9_-]{0,62}\.)+[a-z0-9-]{2,63}$/;
const MAX_BYTES = 40 * 1024 * 1024;
const MIN_DOMAINS = 1000;

/** Accepts "example.com", "*.example.com", "0.0.0.0 example.com", "||example.com^"; skips comments. */
export function parseList(text: string): Set<string> {
  const out = new Set<string>();
  for (let line of text.split(/\r?\n/)) {
    line = line.trim().toLowerCase();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    line = line.replace(/\s+#.*$/, '');
    const parts = line.split(/\s+/);
    let d = parts.length > 1 && /^(0\.0\.0\.0|127\.0\.0\.1|::1?|::)$/.test(parts[0]) ? parts[1] : parts[0];
    d = d.replace(/^\|\|/, '').replace(/\^.*$/, '').replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '');
    if (DOMAIN_RE.test(d) && d !== 'localhost') out.add(d);
  }
  return out;
}

export class BlockList {
  private domains = new Set<string>();
  updatedAt: number | null = null;
  lastError: string | null = null;

  constructor(readonly def: ListDef, private readonly dir: string) {}

  get file(): string { return path.join(this.dir, `${this.def.id}.txt`); }
  get size(): number { return this.domains.size; }

  /** True if the domain or any parent domain is on the list. */
  matches(domain: string): boolean {
    if (!this.domains.size) return false;
    let d = domain;
    for (;;) {
      if (this.domains.has(d)) return true;
      const dot = d.indexOf('.');
      if (dot < 0) return false;
      d = d.slice(dot + 1);
      if (!d.includes('.')) return false; // never match a bare TLD like "com"
    }
  }

  loadFromDisk(): boolean {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      this.domains = parseList(text);
      this.updatedAt = fs.statSync(this.file).mtimeMs;
      return true;
    } catch {
      return false;
    }
  }

  isStale(maxAgeMs: number): boolean {
    return this.updatedAt === null || Date.now() - this.updatedAt > maxAgeMs;
  }

  /** Downloads a fresh copy. The old copy stays in use unless the new one checks out. */
  async refresh(fetchImpl: typeof fetch = fetch): Promise<void> {
    try {
      const res = await fetchImpl(this.def.url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > MAX_BYTES) throw new Error('download was unexpectedly large');
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new Error('download was unexpectedly large');
      const parsed = parseList(text);
      if (parsed.size < MIN_DOMAINS) throw new Error(`download only had ${parsed.size} sites; keeping the previous copy`);
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, [...parsed].join('\n'));
      fs.renameSync(tmp, this.file);
      this.domains = parsed;
      this.updatedAt = Date.now();
      this.lastError = null;
    } catch (e) {
      this.lastError = (e as Error).message;
      throw e;
    }
  }

  status(): ListStatus {
    return { id: this.def.id, name: this.def.name, domains: this.size, updatedAt: this.updatedAt, lastError: this.lastError };
  }
}
