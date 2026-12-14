import { getDomain } from 'tldts';
import { APPS } from './domains';
import { DEFAULT_STUDY_LOCK, type StudyGate, type StudyLock } from './studyGate';

/** One blocking rule. `device` null = everyone. `startMin`/`endMin` null = always. */
export interface BlockRule {
  id: number;
  targetType: 'app' | 'domain' | 'all';
  /** App name (from APPS), a domain like "roblox.com", or "*" for everything. */
  target: string;
  device: string | null;
  /** Bitmask of days the rule starts on: bit 0 = Sunday … bit 6 = Saturday. 127 = every day. */
  days: number;
  startMin: number | null;
  endMin: number | null;
  enabled: boolean;
}

export interface BlockSettings {
  safeSearch: boolean;
  /** 'off' | 'moderate' | 'strict' YouTube Restricted Mode. */
  youtube: 'off' | 'moderate' | 'strict';
  /** Devices that skip SafeSearch, YouTube restrictions and category lists (e.g. parents' devices). */
  exempt: string[];
  /** Category blocklists that are switched on, by id (e.g. "adult"). */
  lists: string[];
  /** Tell Firefox and iCloud Private Relay not to bypass this DNS server. */
  preventBypass: boolean;
  /** Hide pictures in search results and block search engines that can't be locked to SafeSearch. */
  strictSearch: boolean;
  /** "Approved sites only" per device: when `on`, only `sites` (plus PHONE_BASICS) work on that device. */
  approved: Record<string, ApprovedSites>;
  /** "Study the scriptures first" per device: when `on`, YouTube is blocked until the daily study time is met. */
  studyGate: Record<string, StudyGate>;
  /** Household "study lock": one device's scripture study brings a group of devices online (see studyGate.ts). */
  studyLock: StudyLock;
}

export interface ApprovedSites { on: boolean; sites: string[] }

export const DEFAULT_SETTINGS: BlockSettings = { safeSearch: false, youtube: 'off', exempt: [], preventBypass: false, lists: [], strictSearch: false, approved: {}, studyGate: {}, studyLock: DEFAULT_STUDY_LOCK };

/**
 * What a phone, tablet or computer needs to stay connected, signed in, on time and up to date.
 * Always allowed in "Approved sites only" mode; none of these are browsable websites.
 */
export const PHONE_BASICS = [
  // Internet-connection checks
  'connectivitycheck.gstatic.com', 'connectivitycheck.android.com', 'captive.apple.com', 'msftconnecttest.com', 'msftncsi.com',
  // Clock
  'time.android.com', 'time.apple.com', 'time.windows.com', 'pool.ntp.org', 'time.google.com',
  // Sign-in, notifications and updates: Android / Google
  'accounts.google.com', 'android.clients.google.com', 'android.googleapis.com', 'play.googleapis.com', 'mtalk.google.com',
  'alt1-mtalk.google.com', 'fcm.googleapis.com', 'firebaseinstallations.googleapis.com', 'gvt1.com', 'gvt2.com', 'gvt3.com',
  // Apple
  'www.googleapis.com',
  'push.apple.com', 'ess.apple.com', 'gsa.apple.com', 'mesu.apple.com', 'gs.apple.com', 'appldnld.apple.com', 'setup.icloud.com',
  // Windows
  'windowsupdate.com', 'update.microsoft.com', 'delivery.mp.microsoft.com', 'login.microsoftonline.com',
  // Security certificate checks (pages fail to load without them)
  'ocsp.pki.goog', 'pki.goog', 'ocsp.digicert.com', 'crl3.digicert.com', 'crl4.digicert.com', 'ocsp.sectigo.com',
  'lencr.org', 'ocsp.apple.com', 'valid.apple.com',
];

/**
 * What a device's list starts with when "Approved sites only" is first switched on. Editable.
 * Specific Google services, not all of google.com (which would include anyone's sites.google.com pages).
 */
export const STARTER_SITES = [
  'www.google.com', 'apis.google.com', 'ogs.google.com', 'classroom.google.com', 'docs.google.com', 'drive.google.com',
  'www.gstatic.com', 'ssl.gstatic.com', 'fonts.gstatic.com', 'fonts.googleapis.com',
];

/**
 * Hosts shared by thousands of unrelated sites (or proxies to every site). Approving one whole would open far
 * more than intended, so only a specific address under them can be approved (e.g. lh3.googleusercontent.com).
 */
export const SHARED_HOSTS = [
  'translate.goog', 'googleusercontent.com', 'googleapis.com', 'gstatic.com', 'google.com', 'appspot.com', 'web.app',
  'firebaseapp.com', 'cloudfront.net', 'amazonaws.com', 'github.io', 'githubusercontent.com', 'blogspot.com',
  'herokuapp.com', 'azurewebsites.net', 'windows.net', 'akamaihd.net', 'akamaized.net', 'fastly.net', 'workers.dev',
  'pages.dev', 'netlify.app', 'vercel.app', 'glitch.me', 'repl.co', 'wordpress.com', 'tumblr.com', 'weebly.com',
  'wixsite.com', 'neocities.org', 'ngrok.io', 'ngrok-free.app', 'r2.dev', 'b-cdn.net', 'cdn.ampproject.org',
];

/** The name to offer for approval when a device was stopped from `domain`: the site, but never a whole shared host. */
export function approvalName(domain: string): string {
  const host = SHARED_HOSTS.find((h) => matches(domain, h));
  if (host) return domain === host ? domain : domain.slice(0, -host.length - 1).split('.').pop() + '.' + host;
  return getDomain(domain, { allowPrivateDomains: true }) ?? domain;
}

/** Turns what a parent types ("https://www.KhanAcademy.org/math") into a site name ("khanacademy.org"), or null. */
export function cleanSite(input: string): string | null {
  let s = String(input).trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^\*\./, '').replace(/\.+$/, '');
  if (s.startsWith('www.') && s.split('.').length > 2) s = s.slice(4);
  if (!/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}[a-z0-9]$/.test(s)) return null;
  return SHARED_HOSTS.includes(s) ? null : s;
}

/** Is this lookup allowed for a device in "Approved sites only" mode? */
export function approvedAllows(domain: string, sites: string[]): boolean {
  return isHousekeeping(domain)
    || /^clients\d\.google\.com$/.test(domain)
    || PHONE_BASICS.some((s) => matches(domain, s))
    || sites.some((s) => matches(domain, s));
}

/**
 * Servers that only deliver the little pictures on search result pages (and Bing's explicit-image server).
 * Blocking them leaves the text results working.
 */
export function isSearchPictureHost(domain: string): boolean {
  return /^encrypted-tbn\d+\.gstatic\.com$/.test(domain)
    || /^tse\d*\.mm\.bing\.net$/.test(domain)
    || ['th.bing.com', 'explicit.bing.net', 'external-content.duckduckgo.com', 'imgs.search.brave.com'].some((s) => matches(domain, s));
}

/** Search engines (and other front doors) that can't be forced into SafeSearch from the network. */
export const UNFILTERED_SEARCH = [
  'yandex.com', 'yandex.ru', 'yandex.net', 'ya.ru', 'search.brave.com', 'startpage.com', 'ecosia.org', 'search.yahoo.com',
  'qwant.com', 'mojeek.com', 'search.aol.com', 'ask.com', 'baidu.com', 'sogou.com', 'presearch.com', 'you.com',
  'metager.org', 'dogpile.com', 'webcrawler.com', 'kagi.com', 'search.naver.com', 'search.seznam.cz', 'yep.com',
  'gibiru.com', 'perplexity.ai', 'cn.bing.com', 'lite.duckduckgo.com', 'html.duckduckgo.com',
];

const matches = (domain: string, suffix: string) => domain === suffix || domain.endsWith('.' + suffix);

/** Is `now` inside the rule's time window? Windows may cross midnight (e.g. 9 PM – 7 AM). */
export function inWindow(rule: Pick<BlockRule, 'days' | 'startMin' | 'endMin'>, now: Date): boolean {
  const day = now.getDay();
  const dayOn = (d: number) => (rule.days & (1 << ((d + 7) % 7))) !== 0;
  if (rule.startMin === null || rule.endMin === null) return dayOn(day);
  const m = now.getHours() * 60 + now.getMinutes();
  if (rule.startMin === rule.endMin) return dayOn(day);
  if (rule.startMin < rule.endMin) return dayOn(day) && m >= rule.startMin && m < rule.endMin;
  // Overnight: started today, or started yesterday and still running.
  return (dayOn(day) && m >= rule.startMin) || (dayOn(day - 1) && m < rule.endMin);
}

/** Names that must keep working even under an "everything" block (local network housekeeping). */
function isHousekeeping(domain: string): boolean {
  return !domain.includes('.') || ['arpa', 'local', 'lan', 'home', 'localdomain'].some((s) => matches(domain, s));
}

export function ruleMatchesDomain(rule: BlockRule, domain: string): boolean {
  switch (rule.targetType) {
    case 'all':
      return !isHousekeeping(domain);
    case 'domain':
      return matches(domain, rule.target.toLowerCase());
    case 'app': {
      const app = APPS.find((a) => a.name === rule.target);
      return !!app && app.suffixes.some((s) => matches(domain, s));
    }
  }
}

export function findBlockingRule(rules: BlockRule[], domain: string, device: string, now: Date): BlockRule | null {
  for (const r of rules) {
    if (!r.enabled) continue;
    if (r.device !== null && r.device !== device) continue;
    if (!ruleMatchesDomain(r, domain)) continue;
    if (!inWindow(r, now)) continue;
    return r;
  }
  return null;
}

/**
 * Canary domains: answering "does not exist" tells Firefox not to switch on its own encrypted DNS,
 * and tells Apple devices that iCloud Private Relay isn't allowed on this network.
 */
export const BYPASS_CANARIES = ['use-application-dns.net', 'mask.icloud.com', 'mask-h2.icloud.com'];

/**
 * Fixed addresses for strict-mode names whose live DNS can't be trusted. On Dec 1 2026,
 * strict.bing.com resolved to 150.171.29.16 / .30.16, which served unfiltered results;
 * 150.171.28.16 and 204.79.197.220 filtered correctly. Re-test with scripts/pi/check-bing-strict.sh
 * if Bing searches stop working or stop being filtered.
 */
export const PINNED_ADDRESSES: Record<string, string[]> = {
  'strict.bing.com': ['150.171.28.16', '204.79.197.220'],
};

/** Where SafeSearch sends each search engine. These are the providers' official strict-mode addresses. */
export function safeSearchTarget(domain: string, s: BlockSettings): string | null {
  if (s.safeSearch) {
    if (/^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(domain)) return 'forcesafesearch.google.com';
    if (domain === 'www.bing.com' || domain === 'bing.com') return 'strict.bing.com';
    if (domain === 'duckduckgo.com' || domain === 'www.duckduckgo.com') return 'safe.duckduckgo.com';
  }
  if (s.youtube !== 'off') {
    const yt = ['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtubei.googleapis.com', 'youtube.googleapis.com', 'www.youtube-nocookie.com'];
    if (yt.includes(domain)) return s.youtube === 'strict' ? 'restrict.youtube.com' : 'restrictmoderate.youtube.com';
  }
  return null;
}

export type Decision =
  | { action: 'forward' }
  | { action: 'block'; reason: string; ruleId?: number; list?: string; nxdomain?: boolean }
  | { action: 'rewrite'; target: string };

/**
 * What to do with one lookup from one device.
 * @param listMatch returns the id of an enabled category list containing the domain, or null.
 */
export function decide(
  domain: string,
  device: string,
  rules: BlockRule[],
  settings: BlockSettings,
  now = new Date(),
  listMatch: (domain: string) => string | null = () => null,
  /** A daily time limit this device has used up for this domain, if any (see timeLimits.ts). */
  limitHit: (domain: string, device: string) => { id: number } | null = () => null,
  /** Whether a study gate is holding YouTube back on this device until study is done (see studyGate.ts). */
  studyBlocks: (domain: string, device: string) => boolean = () => false,
  /** Whether a household study lock is holding this device offline until another device studies. */
  lockBlocks: (domain: string, device: string) => boolean = () => false,
): Decision {
  if (settings.preventBypass && BYPASS_CANARIES.some((c) => matches(domain, c))) {
    return { action: 'block', reason: 'bypass-canary', list: 'bypass', nxdomain: true };
  }
  // Household "study lock": this device stays offline (church sites excepted) until the study is earned.
  if (lockBlocks(domain, device)) return { action: 'block', reason: 'study-lock', list: 'study-lock' };
  const rule = findBlockingRule(rules, domain, device, now);
  if (rule) return { action: 'block', reason: 'rule', ruleId: rule.id };
  const limit = limitHit(domain, device);
  if (limit) return { action: 'block', reason: 'time-limit', ruleId: limit.id, list: 'time-limit' };
  // "Study the scriptures first": hold YouTube back until today's study time is earned.
  if (studyBlocks(domain, device)) return { action: 'block', reason: 'study-gate', list: 'study-gate' };
  const exempt = settings.exempt.includes(device);
  if (!exempt) {
    if (settings.strictSearch) {
      if (isSearchPictureHost(domain)) return { action: 'block', reason: 'strict-search', list: 'search-pictures' };
      if (UNFILTERED_SEARCH.some((s) => matches(domain, s))) return { action: 'block', reason: 'strict-search' };
    }
    const list = listMatch(domain);
    if (list) return { action: 'block', reason: 'list', list };
  }
  // Checked after the category lists, so an adult site still shows up as a red-flag attempt.
  const approved = settings.approved?.[device];
  if (approved?.on && !approvedAllows(domain, approved.sites)) return { action: 'block', reason: 'not-approved', list: 'not-approved' };
  if (!exempt) {
    const target = safeSearchTarget(domain, settings);
    if (target && target !== domain) return { action: 'rewrite', target };
  }
  return { action: 'forward' };
}
