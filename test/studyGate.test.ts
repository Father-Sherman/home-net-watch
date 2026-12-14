import { describe, it, expect } from 'vitest';
import {
  isStudySite, isGatedByStudy, studyStatus, StudyWatch, DEFAULT_STUDY_MINUTES,
  type StudyGate, type StudyGateSource,
} from '../src/studyGate';

const DEV = 'aa:bb:cc:dd:ee:ff';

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
