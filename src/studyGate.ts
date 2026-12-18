import { usedMinutes, localDate } from './timeLimits';
import { APPS } from './domains';

/**
 * A per-device "study the scriptures first" gate: YouTube stays blocked until `minutes`
 * of real study on the church's scripture sites have been done today. Everything else on
 * the device is untouched, and the scripture sites themselves are always allowed.
 */
export interface StudyGate {
  on: boolean;
  /** Minutes of study needed before YouTube unlocks for the rest of the day. */
  minutes: number;
}

export const DEFAULT_STUDY_MINUTES = 30;

/**
 * Church scripture and content hosts whose lookups count as study time. These are the hosts the
 * Gospel Library app and churchofjesuschrist.org actually request while reading or watching: the
 * content site, its CDNs, and media/video delivery. Account, sync, analytics and member-tools
 * hosts (id., annotation., membertools-api., unit-program-service., om., foundry.) are left out on
 * purpose, so the app checking in in the background never earns study time on its own.
 */
export const STUDY_SITES = [
  'www.churchofjesuschrist.org',
  'content.churchofjesuschrist.org',
  'content-distribution.churchofjesuschrist.org',
  'cdn.churchofjesuschrist.org',
  'mobile-cdn.churchofjesuschrist.org',
  'ips-cdn-edge.churchofjesuschrist.org',
  'multimedia-audience-delivery.churchofjesuschrist.org', // scripture video / audio playback
  'assets.churchofjesuschrist.org',
  'gospel-living.churchofjesuschrist.org',
  'secure-cdn.lds.org',
  'ldscdn.org', // media CDN (media2.ldscdn.org, edge.ldscdn.org, …)
];

/** The registrable domains STUDY_SITES live under, to narrow a database query before matching. */
export const STUDY_SITE_ROOTS = ['churchofjesuschrist.org', 'lds.org', 'ldscdn.org'];

/** YouTube hosts the gate holds back until the study time is earned (the app's whole domain set). */
export const GATED_SUFFIXES = APPS.find((a) => a.name === 'YouTube')!.suffixes;

const matches = (domain: string, suffix: string) => domain === suffix || domain.endsWith('.' + suffix);

export const isStudySite = (domain: string): boolean => STUDY_SITES.some((s) => matches(domain, s));
export const isGatedByStudy = (domain: string): boolean => GATED_SUFFIXES.some((s) => matches(domain, s));

/**
 * A household "study lock": until ONE device (the `source`, e.g. the phone) has done `minutes` of
 * real scripture study today, every device in `devices` is held offline — only the church's own
 * sites load, so study is still possible, and nothing else does. The source device is normally also
 * one of the locked devices. This is stricter than a per-device {@link StudyGate} (which only holds
 * YouTube back): the whole internet is blocked on the listed devices until the study is earned.
 */
export type LockMode = 'whitelist' | 'blacklist';

export interface StudyLock {
  on: boolean;
  /** Study minutes the source device must earn before the locked devices come online. */
  minutes: number;
  /** Device key whose scripture study unlocks the group (null = nothing is locked). */
  source: string | null;
  /** Device keys held offline (church sites excepted) until the source earns its study. */
  devices: string[];
  /**
   * What "held" means until the study is earned:
   *  - 'whitelist' (default): block everything except the church's sites and `allow`.
   *  - 'blacklist': allow everything except `block`.
   */
  mode?: LockMode;
  /** Whitelist mode: extra domains allowed while held (on top of the church's sites). */
  allow?: string[];
  /** Blacklist mode: domains blocked while held (everything else loads). */
  block?: string[];
}

export const DEFAULT_STUDY_LOCK: StudyLock = { on: false, minutes: DEFAULT_STUDY_MINUTES, source: null, devices: [], mode: 'whitelist' };

/**
 * Any host under the church's registrable domains. These stay reachable even on a locked device, so
 * the Gospel Library app / site can sign in, load and play content — i.e. so study can actually
 * happen and lift the lock. (Only the narrower {@link STUDY_SITES} content hosts earn study time.)
 */
export const isChurchHost = (domain: string): boolean => STUDY_SITE_ROOTS.some((r) => matches(domain, r));

/**
 * The default whitelist for a study lock: domains allowed on a held device on top of the church's
 * sites, so Claude, Teams, Google and Pandora keep working. Seeds `StudyLock.allow`; the user edits the
 * list from the dashboard afterwards. Not counted as study time.
 */
export const DEFAULT_LOCK_ALLOW = [
  // Claude / Anthropic
  'anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com',
  // Microsoft Teams (messaging + its sign-in)
  'teams.microsoft.com', 'teams.live.com', 'cloud.microsoft', 'skype.com', 'microsoftonline.com',
  // Google
  'google.com', 'gstatic.com',
  // Pandora
  'pandora.com', 'p-cdn.com',
];

/** A study lock's mode and lists, with defaults filled in for a lock saved before these existed. */
export const lockMode = (lock: StudyLock): LockMode => lock.mode ?? 'whitelist';
export const lockAllow = (lock: StudyLock): string[] => lock.allow ?? DEFAULT_LOCK_ALLOW;
export const lockBlock = (lock: StudyLock): string[] => lock.block ?? [];

export interface StudyGateSource {
  /** Per-device study gates (from the blocking settings). */
  studyGates(): Record<string, StudyGate>;
  /** Times of today's foreground study-site lookups, per device, from `from` (ms). */
  studyHits(from: number): Map<string, number[]>;
}

export interface StudyLockSource {
  /** The household study lock (from the blocking settings). */
  studyLock(): StudyLock;
  /** Per-device study gates — the lock reuses the source device's target as the daily study goal. */
  studyGates(): Record<string, StudyGate>;
  /** Times of today's foreground study-site lookups, per device, from `from` (ms). */
  studyHits(from: number): Map<string, number[]>;
}

export interface StudyLockStatus {
  /** Whether the lock is actually in force (on, with a source and at least one locked device). */
  on: boolean;
  source: string | null;
  required: number;
  studied: number;
  /** Has the source earned its study today (so the locked devices are online)? */
  earned: boolean;
  devices: string[];
}

/** How much the source device has studied today and whether the locked devices are online yet. */
export function studyLockStatus(src: StudyLockSource, now = new Date()): StudyLockStatus {
  const lock = src.studyLock();
  // One shared number: the daily goal is the source device's own study target (its study gate's
  // minutes), so the YouTube gate and the whole-home lock never show two different numbers.
  const gateMin = lock.source ? src.studyGates()[lock.source]?.minutes : undefined;
  const required = gateMin && gateMin > 0 ? gateMin : lock.minutes > 0 ? lock.minutes : DEFAULT_STUDY_MINUTES;
  const on = lock.on && !!lock.source && lock.devices.length > 0;
  if (!on) return { on: false, source: lock.source, required, studied: 0, earned: false, devices: lock.devices };
  const from = new Date(now).setHours(0, 0, 0, 0);
  const studied = usedMinutes(src.studyHits(from).get(lock.source!) ?? []);
  return { on: true, source: lock.source, required, studied, earned: studied >= required, devices: lock.devices };
}

export interface StudyStatus { device: string; required: number; studied: number; earned: boolean }

/** How much each gated device has studied today, and whether its YouTube is unlocked yet. */
export function studyStatus(src: StudyGateSource, now = new Date()): StudyStatus[] {
  const gates = Object.entries(src.studyGates()).filter(([, g]) => g.on);
  if (!gates.length) return [];
  const from = new Date(now).setHours(0, 0, 0, 0);
  const hits = src.studyHits(from);
  return gates.map(([device, g]) => {
    const required = g.minutes > 0 ? g.minutes : DEFAULT_STUDY_MINUTES;
    const studied = usedMinutes(hits.get(device) ?? []);
    return { device, required, studied, earned: studied >= required };
  });
}

/**
 * Kept in memory by the DNS server: which devices still have YouTube gated behind study.
 * Refreshed every minute and whenever settings change, like the time-limit watch. `blocks()`
 * is called for every lookup, so it only does in-memory checks.
 */
export class StudyWatch {
  private gateOn = new Set<string>();
  private earned = new Set<string>();
  private date = '';

  constructor(private readonly src: StudyGateSource) {}

  refresh(now = new Date()): void {
    try {
      const st = studyStatus(this.src, now);
      this.gateOn = new Set(st.map((s) => s.device));
      this.earned = new Set(st.filter((s) => s.earned).map((s) => s.device));
      this.date = localDate(now);
    } catch (e) {
      console.error('[study]', (e as Error).message); // keep the last known state rather than stopping DNS
    }
  }

  /** Is this device's YouTube still gated, so its answers shouldn't be cached long? */
  watches(domain: string, device: string): boolean {
    return this.gateOn.has(device) && isGatedByStudy(domain);
  }

  /** Should this YouTube lookup be blocked right now because today's study time isn't earned yet? */
  blocks(domain: string, device: string, now = new Date()): boolean {
    if (!this.gateOn.has(device) || !isGatedByStudy(domain)) return false;
    if (localDate(now) !== this.date) return true; // a new day starts locked: study again before YouTube
    return !this.earned.has(device);
  }
}

/**
 * Kept in memory by the DNS server: the household study lock. Refreshed every minute and whenever
 * settings change. `blocks()` runs for every lookup from a locked device, so it only does in-memory
 * checks. Fails open: on any error it keeps the last known state, and an unset/empty lock blocks
 * nothing — so a misconfigured lock never strands a device offline.
 */
export class StudyLockWatch {
  private on = false;
  private earned = false;
  private devices = new Set<string>();
  private date = '';
  private mode: LockMode = 'whitelist';
  private allow: string[] = [];
  private block: string[] = [];

  constructor(private readonly src: StudyLockSource) {}

  refresh(now = new Date()): void {
    try {
      const s = studyLockStatus(this.src, now);
      this.on = s.on;
      this.earned = s.earned;
      this.devices = new Set(s.devices);
      this.date = localDate(now);
      const lock = this.src.studyLock();
      this.mode = lockMode(lock);
      this.allow = lockAllow(lock);
      this.block = lockBlock(lock);
    } catch (e) {
      console.error('[study-lock]', (e as Error).message); // keep the last known state rather than stopping DNS
    }
  }

  /** Is this device under the lock, so its answers shouldn't be cached long (unlock takes effect fast)? */
  watches(device: string): boolean {
    return this.on && this.devices.has(device);
  }

  /** Should this lookup be blocked because the device is locked until the source studies? */
  blocks(domain: string, device: string, now = new Date()): boolean {
    if (!this.on || !this.devices.has(device)) return false;
    // Studied enough today -> the whole group is online. A new day re-locks even before the next refresh.
    if (this.earned && localDate(now) === this.date) return false;
    // Held: the church's own sites always load so study can happen and lift the lock (no deadlock).
    if (isChurchHost(domain)) return false;
    if (this.mode === 'blacklist') return this.block.some((b) => matches(domain, b)); // allow all but the block list
    return !this.allow.some((a) => matches(domain, a)); // whitelist: block all but the church + allow list
  }
}
