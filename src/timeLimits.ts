import { APPS } from './domains';

/**
 * A daily time allowance: e.g. "YouTube, 60 minutes a day, for Alex's tablet".
 * `device` null = every device gets its own allowance. `days` uses the same bitmask as block rules.
 */
export interface TimeLimit {
  id: number;
  targetType: 'app' | 'domain';
  target: string;
  device: string | null;
  minutes: number;
  days: number;
  enabled: boolean;
}

/** Lookups of the same app/site this close together count as one stretch of use (same as the device timeline). */
export const USE_GAP_MS = 10 * 60_000;

/** A stretch only counts its full length if it averages at least one lookup this often (real use, not an idle app). */
export const BUSY_EVERY_MS = 5 * 60_000;

/**
 * Estimated minutes of use from lookup times. Lookups no more than USE_GAP_MS apart form a stretch, which
 * counts from its first lookup to its last, plus one minute. A sparse stretch (an app checking in now and
 * then in the background) counts only one minute per lookup. A `breaks` time (a blocked lookup, or extra
 * time being given) always ends the stretch, so time spent blocked is never counted as use.
 */
export function usedMinutes(times: number[], breaks: number[] = [], gapMs = USE_GAP_MS): number {
  if (!times.length) return 0;
  const t = [...times].sort((a, b) => a - b);
  const br = [...breaks].sort((a, b) => a - b);
  let total = 0;
  let start = t[0];
  let prev = t[0];
  let count = 1;
  const close = () => {
    const len = prev - start;
    total += count * BUSY_EVERY_MS >= len ? len + 60_000 : count * 60_000;
  };
  for (const x of t.slice(1)) {
    if (x - prev > gapMs || br.some((b) => b > prev && b <= x)) { close(); start = x; count = 0; }
    prev = x;
    count++;
  }
  close();
  return Math.round(total / 60_000);
}

const matches = (domain: string, suffix: string) => domain === suffix || domain.endsWith('.' + suffix);

export function limitMatchesDomain(l: Pick<TimeLimit, 'targetType' | 'target'>, domain: string): boolean {
  if (l.targetType === 'domain') return matches(domain, l.target);
  const app = APPS.find((a) => a.name === l.target);
  return !!app && app.suffixes.some((s) => matches(domain, s));
}

export const appliesToday = (l: Pick<TimeLimit, 'days'>, now: Date) => (l.days & (1 << now.getDay())) !== 0;

export function localDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Key for "this limit, this device" (used for the used-up set and extra time). */
export const limitKey = (id: number, device: string) => `${id}|${device}`;

export interface LimitSource {
  timeLimits(): TimeLimit[];
  /** Times of today's foreground lookups matching the limit, per device: allowed ones, and blocked ones. */
  limitHits(l: TimeLimit, from: number): Map<string, { allowed: number[]; blocked: number[] }>;
  /** Extra minutes given today, by limitKey. */
  limitBonus(date: string): Record<string, number>;
  /** When extra time was given today, by limitKey. */
  limitBonusTimes(date: string): Record<string, number[]>;
  /** Devices on the skip list: "each device" limits leave them alone. */
  exemptDevices(): string[];
}

export interface LimitStatus { id: number; target: string; targetType: 'app' | 'domain'; device: string; minutes: number; bonus: number; used: number; done: boolean }

/** How every active limit stands today, for every device it applies to that has used it. */
export function limitStatus(src: LimitSource, now = new Date()): LimitStatus[] {
  const from = new Date(now).setHours(0, 0, 0, 0);
  const limits = src.timeLimits().filter((l) => l.enabled && appliesToday(l, now));
  if (!limits.length) return [];
  const bonus = src.limitBonus(localDate(now));
  const given = src.limitBonusTimes(localDate(now));
  const exempt = new Set(src.exemptDevices());
  const out: LimitStatus[] = [];
  for (const l of limits) {
    const hits = src.limitHits(l, from);
    const devices = l.device ? [l.device] : [...hits.keys()].filter((d) => !exempt.has(d));
    for (const d of devices) {
      const h = hits.get(d);
      const used = h ? usedMinutes(h.allowed, [...h.blocked, ...(given[limitKey(l.id, d)] ?? [])]) : 0;
      const extra = bonus[limitKey(l.id, d)] ?? 0;
      out.push({ id: l.id, target: l.target, targetType: l.targetType, device: d, minutes: l.minutes, bonus: extra, used, done: used >= l.minutes + extra });
    }
  }
  return out;
}

/**
 * Kept in memory by the DNS server: which limits are used up, refreshed every minute and whenever limits change.
 * `blocks()` is called for every lookup, so it only does in-memory checks.
 */
export class LimitWatch {
  private limits: TimeLimit[] = [];
  private usedUp = new Set<string>();
  private date = '';

  constructor(private readonly src: LimitSource) {}

  refresh(now = new Date()): void {
    try {
      this.limits = this.src.timeLimits();
      this.usedUp = new Set(limitStatus(this.src, now).filter((s) => s.done).map((s) => limitKey(s.id, s.device)));
      this.date = localDate(now);
    } catch (e) {
      console.error('[limits]', (e as Error).message); // keep the last known state rather than stopping DNS
    }
  }

  /**
   * Whether a limit is counting this site or app for this device today (used or not).
   * Pass the skip list so "each device" limits leave those devices alone.
   */
  watches(domain: string, device: string, exempt: readonly string[], now = new Date()): boolean {
    return this.limits.some((l) => l.enabled && appliesToday(l, now)
      && (l.device === null ? !exempt.includes(device) : l.device === device)
      && limitMatchesDomain(l, domain));
  }

  /** The used-up limit that blocks this lookup, if any. */
  blocks(domain: string, device: string, now = new Date()): TimeLimit | null {
    if (!this.usedUp.size || localDate(now) !== this.date) return null; // a new day starts fresh
    for (const l of this.limits) {
      if (!l.enabled || (l.device !== null && l.device !== device)) continue;
      if (!this.usedUp.has(limitKey(l.id, device)) || !appliesToday(l, now)) continue;
      if (limitMatchesDomain(l, domain)) return l;
    }
    return null;
  }
}
