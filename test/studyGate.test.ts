import { describe, it, expect } from 'vitest';
import {
  isStudySite, isGatedByStudy, studyStatus, StudyWatch, DEFAULT_STUDY_MINUTES,
  isChurchHost, studyLockStatus, StudyLockWatch, DEFAULT_STUDY_LOCK,
  type StudyGate, type StudyGateSource, type StudyLock, type StudyLockSource,
} from '../src/studyGate';

const DEV = 'aa:bb:cc:dd:ee:ff';
const PHONE = '24:f4:0a:7a:99:37';
const PC = '98:48:27:c3:07:6e';

/** A minute's worth of lookups starting at `base`, one every 30s (a busy stretch). */
function minutes(base: number, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n * 2; i++) out.push(base + i * 30_000);
  return out;
}

function source(gates: Record<string, StudyGate>, hits: Record<string, number[]>): StudyGateSource {
  return { studyGates: () => gates, studyHits: () => new Map(Object.entries(hits)) };
}

describe('study-site and YouTube classification', () => {
  it('counts the church content and media hosts as study', () => {
    expect(isStudySite('www.churchofjesuschrist.org')).toBe(true);
    expect(isStudySite('multimedia-audience-delivery.churchofjesuschrist.org')).toBe(true);
    expect(isStudySite('media2.ldscdn.org')).toBe(true);
    expect(isStudySite('secure-cdn.lds.org')).toBe(true);
  });

  it('does not count church account, sync or analytics hosts as study', () => {
    expect(isStudySite('id.churchofjesuschrist.org')).toBe(false);
    expect(isStudySite('annotation.churchofjesuschrist.org')).toBe(false);
    expect(isStudySite('membertools-api.churchofjesuschrist.org')).toBe(false);
    expect(isStudySite('om.churchofjesuschrist.org')).toBe(false);
  });

  it('gates the whole YouTube domain set', () => {
    expect(isGatedByStudy('www.youtube.com')).toBe(true);
    expect(isGatedByStudy('rr3---sn-abc.googlevideo.com')).toBe(true);
    expect(isGatedByStudy('i.ytimg.com')).toBe(true);
    expect(isGatedByStudy('youtu.be')).toBe(true);
    expect(isGatedByStudy('www.churchofjesuschrist.org')).toBe(false);
  });
});

describe('studyStatus', () => {
  const now = new Date('2026-12-14T15:00:00');
  const todayStart = new Date(now).setHours(0, 0, 0, 0);

  it('returns nothing when no gate is switched on', () => {
    const src = source({ [DEV]: { on: false, minutes: 30 } }, { [DEV]: minutes(todayStart, 40) });
    expect(studyStatus(src, now)).toEqual([]);
  });

  it('counts study minutes and marks earned once the target is met', () => {
    const src = source({ [DEV]: { on: true, minutes: 30 } }, { [DEV]: minutes(todayStart + 3_600_000, 35) });
    const [s] = studyStatus(src, now);
    expect(s.required).toBe(30);
    expect(s.studied).toBeGreaterThanOrEqual(30);
    expect(s.earned).toBe(true);
  });

  it('is not earned yet with too little study', () => {
    const src = source({ [DEV]: { on: true, minutes: 30 } }, { [DEV]: minutes(todayStart + 3_600_000, 10) });
    const [s] = studyStatus(src, now);
    expect(s.studied).toBeLessThan(30);
    expect(s.earned).toBe(false);
  });

  it('falls back to the default target when minutes is unset', () => {
    const src = source({ [DEV]: { on: true, minutes: 0 } }, {});
    expect(studyStatus(src, now)[0].required).toBe(DEFAULT_STUDY_MINUTES);
  });
});

describe('StudyWatch.blocks', () => {
  const now = new Date('2026-12-14T15:00:00');
  const todayStart = new Date(now).setHours(0, 0, 0, 0);

  it('blocks YouTube while the gate is on and study is not done', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, { [DEV]: minutes(todayStart, 5) }));
    w.refresh(now);
    expect(w.blocks('www.youtube.com', DEV, now)).toBe(true);
    expect(w.blocks('rr1.googlevideo.com', DEV, now)).toBe(true);
  });

  it('never blocks the scripture sites themselves', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, {}));
    w.refresh(now);
    expect(w.blocks('www.churchofjesuschrist.org', DEV, now)).toBe(false);
  });

  it('unlocks YouTube once the study time is earned', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, { [DEV]: minutes(todayStart + 3_600_000, 35) }));
    w.refresh(now);
    expect(w.blocks('www.youtube.com', DEV, now)).toBe(false);
  });

  it('leaves YouTube alone when the gate is off', () => {
    const w = new StudyWatch(source({ [DEV]: { on: false, minutes: 30 } }, {}));
    w.refresh(now);
    expect(w.blocks('www.youtube.com', DEV, now)).toBe(false);
  });

  it('does not touch another device', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, {}));
    w.refresh(now);
    expect(w.blocks('www.youtube.com', 'other-device', now)).toBe(false);
  });

  it('re-locks on a new day even before the next refresh', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, { [DEV]: minutes(todayStart + 3_600_000, 35) }));
    w.refresh(now); // earned today
    const tomorrow = new Date('2026-12-15T06:00:00');
    expect(w.blocks('www.youtube.com', DEV, tomorrow)).toBe(true);
  });

  it('only shortens the cache for gated YouTube on a gated device', () => {
    const w = new StudyWatch(source({ [DEV]: { on: true, minutes: 30 } }, {}));
    w.refresh(now);
    expect(w.watches('www.youtube.com', DEV)).toBe(true);
    expect(w.watches('www.churchofjesuschrist.org', DEV)).toBe(false);
    expect(w.watches('www.youtube.com', 'other-device')).toBe(false);
  });
});

function lockSource(lock: StudyLock, hits: Record<string, number[]>, gates: Record<string, StudyGate> = {}): StudyLockSource {
  return { studyLock: () => lock, studyGates: () => gates, studyHits: () => new Map(Object.entries(hits)) };
}

describe('isChurchHost (reachable even while locked, so study can happen)', () => {
  it('matches the whole church domain family, not just the study-content hosts', () => {
    expect(isChurchHost('www.churchofjesuschrist.org')).toBe(true);
    expect(isChurchHost('id.churchofjesuschrist.org')).toBe(true); // sign-in host: allowed through so you can log in to study
    expect(isChurchHost('media2.ldscdn.org')).toBe(true);
    expect(isChurchHost('secure-cdn.lds.org')).toBe(true);
    expect(isChurchHost('www.youtube.com')).toBe(false);
    expect(isChurchHost('www.google.com')).toBe(false);
  });
});

describe('studyLockStatus', () => {
  const now = new Date('2026-12-14T15:00:00');
  const todayStart = new Date(now).setHours(0, 0, 0, 0);

  it('is not "on" without a source and at least one locked device', () => {
    expect(studyLockStatus(lockSource({ on: true, minutes: 30, source: null, devices: [PC] }, {}), now).on).toBe(false);
    expect(studyLockStatus(lockSource({ on: true, minutes: 30, source: PHONE, devices: [] }, {}), now).on).toBe(false);
    expect(studyLockStatus(lockSource({ on: false, minutes: 30, source: PHONE, devices: [PC] }, {}), now).on).toBe(false);
  });

  it('counts the SOURCE device\'s study, not a locked device\'s', () => {
    // Phone (source) studied plenty; PC (locked) studied nothing — the group is earned.
    const s = studyLockStatus(lockSource({ on: true, minutes: 30, source: PHONE, devices: [PC, PHONE] },
      { [PHONE]: minutes(todayStart + 3_600_000, 35) }), now);
    expect(s.on).toBe(true);
    expect(s.studied).toBeGreaterThanOrEqual(30);
    expect(s.earned).toBe(true);
  });

  it('is not earned when the source has not studied enough', () => {
    const s = studyLockStatus(lockSource({ on: true, minutes: 30, source: PHONE, devices: [PC, PHONE] },
      { [PHONE]: minutes(todayStart, 5), [PC]: minutes(todayStart, 99) }), now);
    expect(s.earned).toBe(false); // PC's own study does not count
  });

  it('uses the source device\'s study-gate target as the one shared daily goal', () => {
    // The lock's own minutes say 5, but the source phone's study target is 10 -> 10 wins,
    // so the YouTube gate and the whole-home lock never show two different numbers.
    const gates = { [PHONE]: { on: false, minutes: 10 } };
    const s = studyLockStatus(lockSource({ on: true, minutes: 5, source: PHONE, devices: [PC, PHONE] },
      { [PHONE]: minutes(todayStart, 7) }, gates), now);
    expect(s.required).toBe(10);
    expect(s.earned).toBe(false); // 7 min studied < 10 required
  });
});

describe('StudyLockWatch.blocks (household lock)', () => {
  const now = new Date('2026-12-14T15:00:00');
  const todayStart = new Date(now).setHours(0, 0, 0, 0);
  const lockOf = (hits: Record<string, number[]>, on = true) =>
    new StudyLockWatch(lockSource({ on, minutes: 30, source: PHONE, devices: [PC, PHONE] }, hits));

  it('blocks all non-church sites on a locked device until the source studies', () => {
    const w = lockOf({ [PHONE]: minutes(todayStart, 5) });
    w.refresh(now);
    expect(w.blocks('www.bing.com', PC, now)).toBe(true);
    expect(w.blocks('www.youtube.com', PC, now)).toBe(true);
    expect(w.blocks('api.weather.com', PHONE, now)).toBe(true); // the source device is locked too
  });

  it('always lets church sites through, so study can happen and lift the lock (no deadlock)', () => {
    const w = lockOf({}); // nobody has studied at all
    w.refresh(now);
    expect(w.blocks('www.churchofjesuschrist.org', PHONE, now)).toBe(false);
    expect(w.blocks('id.churchofjesuschrist.org', PHONE, now)).toBe(false);
    expect(w.blocks('media2.ldscdn.org', PC, now)).toBe(false);
  });

  it('always lets the allowlisted services through even on a locked device', () => {
    const w = lockOf({}); // nobody has studied — everything else is locked
    w.refresh(now);
    expect(w.blocks('claude.ai', PC, now)).toBe(false);
    expect(w.blocks('api.anthropic.com', PC, now)).toBe(false);
    expect(w.blocks('claude.com', PHONE, now)).toBe(false);
    expect(w.blocks('teams.microsoft.com', PC, now)).toBe(false);
    expect(w.blocks('www.google.com', PC, now)).toBe(false);
    expect(w.blocks('www.pandora.com', PC, now)).toBe(false);
    expect(w.blocks('www.bing.com', PC, now)).toBe(true); // but not everything
  });

  it('whitelist mode: an edited allow list replaces the defaults', () => {
    const w = new StudyLockWatch(lockSource({ on: true, minutes: 30, source: PHONE, devices: [PC, PHONE], mode: 'whitelist', allow: ['example.com'] }, {}));
    w.refresh(now);
    expect(w.blocks('www.example.com', PC, now)).toBe(false); // on the edited list
    expect(w.blocks('www.churchofjesuschrist.org', PC, now)).toBe(false); // church always loads
    expect(w.blocks('claude.ai', PC, now)).toBe(true); // default was dropped when the list was edited
    expect(w.blocks('www.bing.com', PC, now)).toBe(true);
  });

  it('blacklist mode: allows everything except the block list', () => {
    const w = new StudyLockWatch(lockSource({ on: true, minutes: 30, source: PHONE, devices: [PC, PHONE], mode: 'blacklist', block: ['youtube.com', 'tiktok.com'] }, {}));
    w.refresh(now);
    expect(w.blocks('www.youtube.com', PC, now)).toBe(true); // on the block list
    expect(w.blocks('www.tiktok.com', PHONE, now)).toBe(true);
    expect(w.blocks('www.bing.com', PC, now)).toBe(false); // everything else loads
    expect(w.blocks('api.weather.com', PC, now)).toBe(false);
  });

  it('blacklist mode: the church sites still load even if someone lists them', () => {
    const w = new StudyLockWatch(lockSource({ on: true, minutes: 30, source: PHONE, devices: [PC, PHONE], mode: 'blacklist', block: ['churchofjesuschrist.org'] }, {}));
    w.refresh(now);
    expect(w.blocks('www.churchofjesuschrist.org', PC, now)).toBe(false);
  });

  it('brings the whole group online once the source (phone) earns its study', () => {
    const w = lockOf({ [PHONE]: minutes(todayStart + 3_600_000, 35) });
    w.refresh(now);
    expect(w.blocks('www.bing.com', PC, now)).toBe(false); // PC online because the PHONE studied
    expect(w.blocks('www.youtube.com', PHONE, now)).toBe(false);
  });

  it('never touches a device that is not in the locked list (fails open)', () => {
    const w = lockOf({});
    w.refresh(now);
    expect(w.blocks('www.bing.com', 'some-other-device', now)).toBe(false);
  });

  it('does nothing when the lock is off', () => {
    const w = lockOf({}, false);
    w.refresh(now);
    expect(w.blocks('www.bing.com', PC, now)).toBe(false);
  });

  it('does nothing when misconfigured (no source), so it can never strand a device', () => {
    const w = new StudyLockWatch(lockSource({ on: true, minutes: 30, source: null, devices: [PC] }, {}));
    w.refresh(now);
    expect(w.blocks('www.bing.com', PC, now)).toBe(false);
  });

  it('re-locks on a new day even before the next refresh', () => {
    const w = lockOf({ [PHONE]: minutes(todayStart + 3_600_000, 35) });
    w.refresh(now); // earned today
    const tomorrow = new Date('2026-12-15T06:00:00');
    expect(w.blocks('www.bing.com', PC, tomorrow)).toBe(true);
    expect(w.blocks('www.churchofjesuschrist.org', PC, tomorrow)).toBe(false); // but study still reachable
  });

  it('shortens the cache only for locked devices (so an unlock takes effect fast)', () => {
    const w = lockOf({ [PHONE]: minutes(todayStart, 5) });
    w.refresh(now);
    expect(w.watches(PC)).toBe(true);
    expect(w.watches(PHONE)).toBe(true);
    expect(w.watches('some-other-device')).toBe(false);
  });

  it('has sane defaults', () => {
    expect(DEFAULT_STUDY_LOCK.on).toBe(false);
    expect(DEFAULT_STUDY_LOCK.source).toBe(null);
    expect(DEFAULT_STUDY_LOCK.devices).toEqual([]);
  });
});
