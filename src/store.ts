import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { isRandomizedMac, THIS_PC } from './devices';
import { categoryOfApp, siteOf } from './domains';
import { buildSessions } from './timeline';
import { DEFAULT_SETTINGS, type BlockRule, type BlockSettings } from './blocking';
import type { TimeLimit } from './timeLimits';
import { sanitizeSettings, type ShaperSettings } from './shaper';
import { isStudySite, STUDY_SITE_ROOTS } from './studyGate';

export interface LookupRow {
  ts: number;
  ip: string;
  device: string;
  mac: string | null;
  domain: string;
  site: string;
  app: string | null;
  background: boolean;
  qtype: string;
  rcode: string;
  blocked?: boolean;
  /** The lookup was answered with a SafeSearch / Restricted Mode address. */
  safesearch?: boolean;
  /** Which blocklist or mode blocked it (e.g. "adult", "not-approved"). */
  list?: string | null;
}

type Row = Record<string, any>;
export interface SearchHit { device: string; label: string | null; domain: string; lookups: number; last: number }
export interface LiveRow { id: number; ts: number; device: string; domain: string; name: string; isApp: boolean; blocked: boolean; label: string | null }
const DAY = 86_400_000;

export class Store {
  readonly db: DatabaseSync;
  private pending: LookupRow[] = [];
  lastLookupAt = 0;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS lookups (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        ip TEXT NOT NULL,
        device TEXT NOT NULL,
        domain TEXT NOT NULL,
        site TEXT NOT NULL,
        app TEXT,
        background INTEGER NOT NULL,
        qtype TEXT,
        rcode TEXT
      );
      CREATE INDEX IF NOT EXISTS lookups_device_ts ON lookups(device, ts);
      CREATE INDEX IF NOT EXISTS lookups_ts ON lookups(ts);
      CREATE TABLE IF NOT EXISTS devices (
        key TEXT PRIMARY KEY,
        mac TEXT,
        ip TEXT,
        label TEXT,
        hidden INTEGER NOT NULL DEFAULT 0,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watch_terms (term TEXT PRIMARY KEY, added INTEGER NOT NULL);
      -- What the router's Device Table last said about each device.
      CREATE TABLE IF NOT EXISTS router_devices (
        mac TEXT PRIMARY KEY,
        ip TEXT,
        name TEXT,
        connection TEXT,
        network TEXT,
        active INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS block_rules (
        id INTEGER PRIMARY KEY,
        target_type TEXT NOT NULL,
        target TEXT NOT NULL,
        device TEXT,
        days INTEGER NOT NULL DEFAULT 127,
        start_min INTEGER,
        end_min INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    // Older databases: add the "blocked" column.
    const cols = (this.db.prepare(`PRAGMA table_info(lookups)`).all() as Row[]).map((c) => c.name);
    if (!cols.includes('blocked')) this.db.exec(`ALTER TABLE lookups ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('safesearch')) this.db.exec(`ALTER TABLE lookups ADD COLUMN safesearch INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('list')) this.db.exec(`ALTER TABLE lookups ADD COLUMN list TEXT`);
    // For daily time limits, which recount today's use of an app or site every minute.
    this.db.exec(`CREATE INDEX IF NOT EXISTS lookups_app_ts ON lookups(app, ts) WHERE app IS NOT NULL;
      CREATE INDEX IF NOT EXISTS lookups_site_ts ON lookups(site, ts);`);
    const last = this.db.prepare(`SELECT MAX(ts) AS ts FROM lookups`).get() as Row;
    this.lastLookupAt = Number(last?.ts ?? 0);
  }

  // ---------- writing ----------

  enqueue(row: LookupRow): void {
    this.pending.push(row);
    this.lastLookupAt = row.ts;
  }

  /** Writes queued lookups in one transaction. Called about once a second. */
  flush(): number {
    if (!this.pending.length) return 0;
    const rows = this.pending;
    this.pending = [];
    const insert = this.db.prepare(
      `INSERT INTO lookups (ts, ip, device, domain, site, app, background, qtype, rcode, blocked, safesearch, list) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    const touch = this.db.prepare(`
      INSERT INTO devices (key, mac, ip, label, first_seen, last_seen) VALUES (?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET ip = excluded.ip, mac = COALESCE(excluded.mac, devices.mac),
        last_seen = MAX(devices.last_seen, excluded.last_seen)`);
    const seen = new Map<string, LookupRow>();
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        insert.run(r.ts, r.ip, r.device, r.domain, r.site, r.app, r.background ? 1 : 0, r.qtype, r.rcode, r.blocked ? 1 : 0, r.safesearch ? 1 : 0, r.list ?? null);
        const prev = seen.get(r.device);
        if (!prev || r.ts > prev.ts) seen.set(r.device, r);
      }
      for (const r of seen.values()) {
        const first = rows.find((x) => x.device === r.device)!.ts;
        touch.run(r.device, r.mac, r.ip, r.device === THIS_PC ? (process.platform === 'win32' ? 'This PC' : 'Home Net Watch Pi') : null, first, r.ts);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return rows.length;
  }

  /**
   * Re-point every reference to device `from` at device `to`: stored lookups, block rules, and
   * every per-device setting (exempt, approved sites, study gate/lock, time limits + bonus, shaper).
   * Does NOT touch the devices table or the pending queue — callers handle those. Must run inside a
   * transaction. Shared by mergeDevice (fold an "ip:" device into its MAC) and linkDevice (attach a
   * rotated address to a named device).
   */
  private rekeyReferences(from: string, to: string): void {
    this.db.prepare(`UPDATE lookups SET device = ? WHERE device = ?`).run(to, from);
    this.db.prepare(`UPDATE block_rules SET device = ? WHERE device = ?`).run(to, from);
    const s = this.blockSettings();
    let dirty = false;
    if (s.exempt.includes(from)) { s.exempt = [...new Set(s.exempt.map((k) => (k === from ? to : k)))]; dirty = true; }
    const a = s.approved[from];
    if (a) {
      const b = s.approved[to];
      s.approved = { ...s.approved, [to]: b ? { on: a.on || b.on, sites: [...new Set([...b.sites, ...a.sites])] } : a };
      delete s.approved[from];
      dirty = true;
    }
    if (s.studyGate?.[from]) {
      if (!s.studyGate[to]) s.studyGate = { ...s.studyGate, [to]: s.studyGate[from] };
      delete s.studyGate[from];
      dirty = true;
    }
    if (s.studyLock) {
      let sl = s.studyLock;
      if (sl.source === from) { sl = { ...sl, source: to }; dirty = true; }
      if (sl.devices?.includes(from)) { sl = { ...sl, devices: [...new Set(sl.devices.map((k) => (k === from ? to : k)))] }; dirty = true; }
      s.studyLock = sl;
    }
    if (dirty) this.setBlockSettings(s);
    const limits = this.timeLimits();
    if (limits.some((l) => l.device === from)) this.setTimeLimits(limits.map((l) => (l.device === from ? { ...l, device: to } : l)));
    const bonus = this.getSetting<{ date: string; extra: Record<string, number>; at?: Record<string, number[]> }>('limits.bonus');
    if (bonus) {
      const rekey = <T>(o: Record<string, T> | undefined) =>
        Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k.endsWith('|' + from) ? k.slice(0, -from.length) + to : k, v]));
      this.setSetting('limits.bonus', { ...bonus, extra: rekey(bonus.extra), at: rekey(bonus.at) });
    }
    const shaper = this.getSetting<{ devices?: Record<string, unknown> }>('shaper');
    if (shaper?.devices?.[from]) {
      if (!shaper.devices[to]) shaper.devices[to] = shaper.devices[from];
      delete shaper.devices[from];
      this.setSetting('shaper', shaper);
    }
  }

  /** Once a device's hardware address is learned, fold its "ip:" history into the real device. */
  mergeDevice(ip: string, mac: string): void {
    const from = `ip:${ip}`;
    for (const r of this.pending) if (r.device === from) { r.device = mac; r.mac = mac; }
    const old = this.db.prepare(`SELECT * FROM devices WHERE key = ?`).get(from) as Row | undefined;
    if (!old) return;
    this.db.exec('BEGIN');
    try {
      this.rekeyReferences(from, mac);
      this.db.prepare(`
        INSERT INTO devices (key, mac, ip, label, hidden, first_seen, last_seen) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET ip = excluded.ip, label = COALESCE(devices.label, excluded.label),
          first_seen = MIN(devices.first_seen, excluded.first_seen), last_seen = MAX(devices.last_seen, excluded.last_seen)`)
        .run(mac, mac, ip, old.label, old.hidden, old.first_seen, old.last_seen);
      this.db.prepare(`DELETE FROM devices WHERE key = ?`).run(from);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---------- device identity (one named device, many addresses) ----------

  /** Alias map: a rotated/extra address (its device key) -> the named device key it belongs to. */
  deviceAliases(): Record<string, string> {
    return this.getSetting<Record<string, string>>('device.aliases') ?? {};
  }

  /** Follow an alias to the device key that owns it (links never chain, so one hop). */
  canonicalKey(key: string): string {
    return this.deviceAliases()[key] ?? key;
  }

  /** The router's reported name (hostname) for a device key, if the router has one. */
  routerNameOf(key: string): string | null {
    const d = this.db.prepare(`SELECT mac, ip, key FROM devices WHERE key = ?`).get(key) as Row | undefined;
    if (!d) return null;
    const r = this.routerInfo(d.mac as string | null, String(d.key).startsWith('ip:') || d.key === THIS_PC ? (d.ip as string) : null);
    return (r?.name as string | undefined) ?? null;
  }

  /** Named, visible devices that report this router name — the candidates a rotated address could be. */
  namedByRouterName(name: string | null): { key: string; label: string }[] {
    if (!name) return [];
    const rows = this.db.prepare(`
      SELECT d.key, d.label FROM devices d JOIN router_devices rd ON rd.mac = d.mac
      WHERE d.label IS NOT NULL AND d.hidden = 0 AND rd.name = ?`).all(name) as Row[];
    return rows.map((r) => ({ key: r.key as string, label: r.label as string }));
  }

  /**
   * Unnamed, visible devices whose router name identifies exactly one named device: the safe
   * auto-matches (address `from` -> named device `to`). Ambiguous names (two identical phones)
   * match several and are left out, to be resolved by a tap in the UI.
   */
  autoMatches(): { from: string; to: string; label: string }[] {
    const rows = this.db.prepare(`
      SELECT d.key, rd.name AS rname FROM devices d JOIN router_devices rd ON rd.mac = d.mac
      WHERE d.label IS NULL AND d.hidden = 0 AND d.mac IS NOT NULL AND rd.name IS NOT NULL`).all() as Row[];
    const out: { from: string; to: string; label: string }[] = [];
    for (const d of rows) {
      const named = this.namedByRouterName(d.rname as string);
      if (named.length === 1 && named[0].key !== d.key) out.push({ from: d.key as string, to: named[0].key, label: named[0].label });
    }
    return out;
  }

  /** Addresses (device keys) currently aliased to this device key. */
  aliasesOf(key: string): string[] {
    const a = this.deviceAliases();
    return Object.keys(a).filter((k) => a[k] === key);
  }

  /**
   * Attach address `fromKey` to named device `toKey`: fold its history, rules and limits in, and
   * remember the alias so future lookups from that address are attributed to the named device.
   */
  linkDevice(fromKey: string, toKey: string): { ok: boolean; error?: string } {
    const to = this.canonicalKey(toKey); // if the target is itself an alias, point at its owner
    if (fromKey === to) return { ok: false, error: 'same device' };
    if (fromKey === THIS_PC || to === THIS_PC) return { ok: false, error: 'cannot link This PC' };
    if (String(fromKey).startsWith('ip:')) return { ok: false, error: 'address not resolved yet' };
    if (!this.db.prepare(`SELECT 1 FROM devices WHERE key = ?`).get(to)) return { ok: false, error: 'target not found' };
    const fromRow = this.db.prepare(`SELECT * FROM devices WHERE key = ?`).get(fromKey) as Row | undefined;
    this.db.exec('BEGIN');
    try {
      if (fromRow) {
        for (const r of this.pending) if (r.device === fromKey) r.device = to;
        this.rekeyReferences(fromKey, to);
        this.db.prepare(`
          INSERT INTO devices (key, mac, ip, label, hidden, first_seen, last_seen) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(key) DO UPDATE SET ip = excluded.ip, label = COALESCE(devices.label, excluded.label),
            first_seen = MIN(devices.first_seen, excluded.first_seen), last_seen = MAX(devices.last_seen, excluded.last_seen)`)
          .run(to, fromRow.mac, fromRow.ip, fromRow.label, fromRow.hidden, fromRow.first_seen, fromRow.last_seen);
        this.db.prepare(`DELETE FROM devices WHERE key = ?`).run(fromKey);
      }
      const aliases = this.deviceAliases();
      aliases[fromKey] = to;
      for (const k of Object.keys(aliases)) if (aliases[k] === fromKey) aliases[k] = to; // re-point anything that chained to fromKey
      this.setSetting('device.aliases', aliases);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { ok: true };
  }

  /** Forget an alias: future lookups from that address become their own device again (history stays merged). */
  unlinkDevice(fromKey: string): boolean {
    const aliases = this.deviceAliases();
    if (!(fromKey in aliases)) return false;
    delete aliases[fromKey];
    this.setSetting('device.aliases', aliases);
    return true;
  }

  updateDevice(key: string, patch: { label?: string | null; hidden?: boolean }): boolean {
    const dev = this.db.prepare(`SELECT key FROM devices WHERE key = ?`).get(key);
    if (!dev) return false;
    if (patch.label !== undefined) {
      const label = patch.label?.trim() || null;
      this.db.prepare(`UPDATE devices SET label = ? WHERE key = ?`).run(label, key);
    }
    if (patch.hidden !== undefined) this.db.prepare(`UPDATE devices SET hidden = ? WHERE key = ?`).run(patch.hidden ? 1 : 0, key);
    return true;
  }

  /**
   * Re-applies the current site/app/background rules to stored history, so improving the
   * lists in domains.ts also cleans up past activity. Returns how many domains changed.
   */
  reclassify(classify: (domain: string) => { site: string; app: string | null; background: boolean }): number {
    // Blocked rows keep the background flag they were given when blocked (quiet ad blocks).
    const rows = this.db.prepare(`SELECT DISTINCT domain, site, app, background FROM lookups WHERE blocked = 0`).all() as Row[];
    const update = this.db.prepare(`UPDATE lookups SET site = ?, app = ?, background = ? WHERE domain = ? AND blocked = 0`);
    let changed = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of rows) {
        const c = classify(r.domain);
        if (c.site !== r.site || c.app !== r.app || (c.background ? 1 : 0) !== Number(r.background)) {
          update.run(c.site, c.app, c.background ? 1 : 0, r.domain);
          changed++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return changed;
  }

  /**
   * Saves the router's view of each device. A device the router lists as active always wins;
   * an inactive entry only fills in what we don't know yet (so a stale entry can't overwrite
   * the network a device is on right now).
   */
  saveRouterDevices(list: { mac: string; ip: string; name: string | null; connection: string; network: string; active: boolean }[], ts = Date.now()): void {
    const upsertActive = this.db.prepare(`
      INSERT INTO router_devices (mac, ip, name, connection, network, active, updated) VALUES (?,?,?,?,?,1,?)
      ON CONFLICT(mac) DO UPDATE SET ip = excluded.ip, name = COALESCE(excluded.name, router_devices.name),
        connection = excluded.connection, network = excluded.network, active = 1, updated = excluded.updated`);
    const upsertInactive = this.db.prepare(`
      INSERT INTO router_devices (mac, ip, name, connection, network, active, updated) VALUES (?,?,?,?,?,0,?)
      ON CONFLICT(mac) DO UPDATE SET name = COALESCE(router_devices.name, excluded.name), active = 0`);
    this.db.exec('BEGIN');
    try {
      this.db.prepare(`UPDATE router_devices SET active = 0`).run();
      for (const d of list) {
        (d.active ? upsertActive : upsertInactive).run(d.mac, d.ip, d.name, d.connection, d.network, ts);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private routerInfo(mac: string | null, ip: string | null): Row | undefined {
    if (mac) {
      const byMac = this.db.prepare(`SELECT * FROM router_devices WHERE mac = ?`).get(mac) as Row | undefined;
      if (byMac) return byMac;
    }
    if (ip) return this.db.prepare(`SELECT * FROM router_devices WHERE ip = ? ORDER BY active DESC, updated DESC LIMIT 1`).get(ip) as Row | undefined;
    return undefined;
  }

  // ---------- blocking rules and settings ----------

  blockRules(): BlockRule[] {
    return (this.db.prepare(`SELECT * FROM block_rules ORDER BY id`).all() as Row[]).map((r) => ({
      id: Number(r.id),
      targetType: r.target_type,
      target: r.target,
      device: r.device ?? null,
      days: Number(r.days),
      startMin: r.start_min === null ? null : Number(r.start_min),
      endMin: r.end_min === null ? null : Number(r.end_min),
      enabled: !!r.enabled,
    }));
  }

  addBlockRule(r: Omit<BlockRule, 'id'>): number {
    const res = this.db.prepare(`
      INSERT INTO block_rules (target_type, target, device, days, start_min, end_min, enabled, created) VALUES (?,?,?,?,?,?,?,?)`)
      .run(r.targetType, r.target, r.device, r.days, r.startMin, r.endMin, r.enabled ? 1 : 0, Date.now());
    return Number(res.lastInsertRowid);
  }

  updateBlockRule(id: number, patch: Partial<Omit<BlockRule, 'id'>>): boolean {
    const cur = this.blockRules().find((r) => r.id === id);
    if (!cur) return false;
    const r = { ...cur, ...patch };
    this.db.prepare(`UPDATE block_rules SET target_type = ?, target = ?, device = ?, days = ?, start_min = ?, end_min = ?, enabled = ? WHERE id = ?`)
      .run(r.targetType, r.target, r.device, r.days, r.startMin, r.endMin, r.enabled ? 1 : 0, id);
    return true;
  }

  deleteBlockRule(id: number): boolean {
    return Number(this.db.prepare(`DELETE FROM block_rules WHERE id = ?`).run(id).changes) > 0;
  }

  blockSettings(): BlockSettings {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = 'blocking'`).get() as Row | undefined;
    if (!row) return { ...DEFAULT_SETTINGS };
    try {
      return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  setBlockSettings(s: BlockSettings): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES ('blocking', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify(s));
  }

  // ---------- bandwidth shaping (see shaper.ts) ----------

  shaperSettings(): ShaperSettings {
    return sanitizeSettings(this.getSetting<ShaperSettings>('shaper'));
  }

  setShaperSettings(s: ShaperSettings): void {
    this.setSetting('shaper', sanitizeSettings(s));
  }

  // ---------- daily time limits (see timeLimits.ts) ----------

  timeLimits(): TimeLimit[] {
    return this.getSetting<TimeLimit[]>('limits') ?? [];
  }

  setTimeLimits(list: TimeLimit[]): void {
    this.setSetting('limits', list);
  }

  addTimeLimit(l: Omit<TimeLimit, 'id'>): number {
    const list = this.timeLimits();
    // Numbers are never reused, so a new limit can't pick up a deleted one's extra time.
    const id = Math.max(0, this.getSetting<number>('limits.lastId') ?? 0, ...list.map((x) => x.id)) + 1;
    this.setSetting('limits.lastId', id);
    this.setTimeLimits([...list, { ...l, id }]);
    return id;
  }

  limitHits(l: TimeLimit, from: number): Map<string, { allowed: number[]; blocked: number[] }> {
    // Narrow by the indexed app or site column first; for a site, then match the exact address and its sub-addresses.
    const match = l.targetType === 'app' ? 'app = ?' : 'site = ? AND (domain = ? OR domain LIKE ?)';
    const args: (string | number)[] = l.targetType === 'app' ? [l.target] : [siteOf(l.target), l.target, '%.' + l.target];
    args.push(from);
    const dev = l.device ? 'AND device = ?' : '';
    if (l.device) args.push(l.device);
    const rows = this.db.prepare(`SELECT device, ts, blocked FROM lookups WHERE ${match} AND ts >= ? ${dev} AND background = 0`)
      .all(...args) as Row[];
    const out = new Map<string, { allowed: number[]; blocked: number[] }>();
    for (const r of rows) {
      const h = out.get(r.device) ?? { allowed: [], blocked: [] };
      (r.blocked ? h.blocked : h.allowed).push(Number(r.ts));
      out.set(r.device, h);
    }
    return out;
  }

  exemptDevices(): string[] {
    return this.blockSettings().exempt;
  }

  /**
   * Times of today's real study-site lookups, per device (see studyGate.ts). Narrowed by the
   * indexed `site` column to the church's registrable domains, then matched to the content hosts
   * that count as study. Background chatter and blocked tries are left out so only real study earns time.
   */
  studyHits(from: number): Map<string, number[]> {
    const placeholders = STUDY_SITE_ROOTS.map(() => '?').join(', ');
    const rows = this.db.prepare(
      `SELECT device, domain, ts FROM lookups WHERE site IN (${placeholders}) AND ts >= ? AND background = 0 AND blocked = 0`,
    ).all(...STUDY_SITE_ROOTS, from) as Row[];
    const out = new Map<string, number[]>();
    for (const r of rows) {
      if (!isStudySite(r.domain as string)) continue;
      const a = out.get(r.device as string) ?? [];
      a.push(Number(r.ts));
      out.set(r.device as string, a);
    }
    return out;
  }

  private bonusRecord(date: string): { date: string; extra: Record<string, number>; at: Record<string, number[]> } {
    const b = this.getSetting<{ date: string; extra: Record<string, number>; at?: Record<string, number[]> }>('limits.bonus');
    return b && b.date === date ? { date, extra: b.extra ?? {}, at: b.at ?? {} } : { date, extra: {}, at: {} };
  }

  limitBonus(date: string): Record<string, number> {
    return this.bonusRecord(date).extra;
  }

  limitBonusTimes(date: string): Record<string, number[]> {
    return this.bonusRecord(date).at;
  }

  /** "+15 min today" for one limit on one device. Extra time from earlier days is dropped. */
  addLimitBonus(date: string, key: string, minutes: number, at = Date.now()): void {
    const b = this.bonusRecord(date);
    b.extra[key] = Math.min((b.extra[key] ?? 0) + minutes, 24 * 60);
    b.at[key] = [...(b.at[key] ?? []), at].slice(-50);
    this.setSetting('limits.bonus', b);
  }

  /** When new-device flags started. Devices seen before then are never flagged as new. */
  newDeviceBaseline(): number {
    let t = this.getSetting<number>('devices.newSince');
    if (t === null) { t = Date.now(); this.setSetting('devices.newSince', t); }
    return t;
  }

  /** "Got it" on a new device: stop flagging it without naming it (e.g. a guest's phone). */
  markKnown(key: string): void {
    const known = new Set(this.getSetting<string[]>('devices.known') ?? []);
    known.add(key);
    this.setSetting('devices.known', [...known].slice(-2000));
  }

  /** Sites an "Approved sites only" device tried to reach and was stopped from, most tries first. */
  notApproved(key: string, since: number): { domain: string; tries: number; last: number }[] {
    return (this.db.prepare(`
      SELECT domain, COUNT(*) AS n, MAX(ts) AS last FROM lookups WHERE device = ? AND ts >= ? AND list = 'not-approved'
      GROUP BY domain ORDER BY n DESC LIMIT 2000`).all(key, since) as Row[])
      .map((r) => ({ domain: r.domain as string, tries: Number(r.n), last: Number(r.last) }));
  }

  /** Blocked attempts since `since` that nobody has acknowledged with "Got it". */
  unackedBlocked(key: string, since: number): number {
    const ack = this.getSetting<Record<string, number>>('flags.ack')?.[key] ?? 0;
    const r = this.db.prepare(`SELECT COUNT(*) AS b FROM lookups WHERE device = ? AND ts >= ? AND background = 0 AND blocked = 1`)
      .get(key, Math.max(since, ack + 1)) as Row;
    return Number(r.b);
  }

  /** "Got it" on a red device card: attempts up to now no longer flag it. */
  ackBlocked(key: string, ts = Date.now()): void {
    const acks = this.getSetting<Record<string, number>>('flags.ack') ?? {};
    acks[key] = ts;
    this.setSetting('flags.ack', acks);
  }

  /** A small saved value (JSON), e.g. the uptime heartbeat. */
  getSetting<T>(key: string): T | null {
    const row = this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as Row | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setSetting(key: string, value: unknown): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, JSON.stringify(value));
  }

  prune(retentionDays: number): number {
    const r = this.db.prepare(`DELETE FROM lookups WHERE ts < ?`).run(Date.now() - retentionDays * DAY);
    return Number(r.changes);
  }

  addWatchTerm(term: string): void {
    const t = term.trim().toLowerCase();
    if (t) this.db.prepare(`INSERT OR IGNORE INTO watch_terms (term, added) VALUES (?, ?)`).run(t, Date.now());
  }

  removeWatchTerm(term: string): void {
    this.db.prepare(`DELETE FROM watch_terms WHERE term = ?`).run(term.trim().toLowerCase());
  }

  // ---------- reading ----------

  private deviceJson(d: Row) {
    // "ip:" devices and This PC have no MAC of their own yet; match those by address.
    const r = this.routerInfo(d.mac, d.key.startsWith('ip:') || d.key === THIS_PC ? d.ip : null);
    return {
      routerName: (r?.name as string | undefined) ?? null,
      network: (r?.network as string | undefined) ?? null,
      networkActive: !!r?.active,
      key: d.key as string,
      mac: d.mac as string | null,
      ip: d.ip as string | null,
      label: d.label as string | null,
      hidden: !!d.hidden,
      firstSeen: d.first_seen as number,
      lastSeen: d.last_seen as number,
      privateAddress: isRandomizedMac(d.mac),
    };
  }

  devices(sinceTs: number) {
    const rows = this.db.prepare(`SELECT * FROM devices ORDER BY last_seen DESC`).all() as Row[];
    const counts = this.db.prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(blocked), 0) AS b FROM lookups WHERE device = ? AND ts >= ? AND background = 0`);
    const top = this.db.prepare(`
      SELECT COALESCE(app, site) AS name, app IS NOT NULL AS isApp, COUNT(*) AS n
      FROM lookups WHERE device = ? AND ts >= ? AND background = 0 AND blocked = 0
      GROUP BY name ORDER BY n DESC LIMIT 5`);
    const acks = this.getSetting<Record<string, number>>('flags.ack') ?? {};
    const newSince = this.newDeviceBaseline();
    const known = new Set(this.getSetting<string[]>('devices.known') ?? []);
    const blockedAfter = this.db.prepare(
      `SELECT COUNT(*) AS b FROM lookups WHERE device = ? AND ts > ? AND background = 0 AND blocked = 1`);
    const blockedSites = this.db.prepare(`
      SELECT site, COUNT(*) AS n FROM lookups WHERE device = ? AND ts >= ? AND background = 0 AND blocked = 1
      GROUP BY site ORDER BY n DESC LIMIT 3`);
    return rows.map((d) => {
      const c = counts.get(d.key, sinceTs) as Row;
      const dj = this.deviceJson(d);
      return {
      ...dj,
      // Named devices sharing this one's router name — shown as one-tap "same as" chips on unnamed devices.
      matches: !dj.label && dj.routerName ? this.namedByRouterName(dj.routerName).filter((m) => m.key !== d.key) : [],
      lookups: Number(c.n),
      blockedToday: Number(c.b),
      blockedSites: Number(c.b) ? (blockedSites.all(d.key, sinceTs) as Row[]).map((r) => r.site as string) : [],
      // Blocked attempts nobody has acknowledged yet (what turns the card red).
      blockedNew: Number(c.b) ? Number((blockedAfter.get(d.key, Math.max(sinceTs - 1, acks[d.key as string] ?? 0)) as Row).b) : 0,
      // Joined since new-device flags were switched on, and nobody has named, hidden or okayed it yet.
      // A kid's phone that gets a new private address shows up this way.
      isNew: d.first_seen > newSince && !d.label && !d.hidden && !known.has(d.key) && d.key !== THIS_PC && !String(d.key).startsWith('ip:'),
      top: (top.all(d.key, sinceTs) as Row[]).map((t) => ({
        name: t.name as string, isApp: !!t.isApp, lookups: Number(t.n), category: t.isApp ? categoryOfApp(t.name) : null,
      })),
      };
    });
  }

  device(key: string) {
    const d = this.db.prepare(`SELECT * FROM devices WHERE key = ?`).get(key) as Row | undefined;
    if (!d) return null;
    const dj = this.deviceJson(d);
    // Addresses folded into this device, and — when this one is still unnamed — the named devices
    // that share its router name (the one-tap "is this X?" suggestions for identical-model phones).
    const matches = !dj.label && dj.routerName ? this.namedByRouterName(dj.routerName).filter((m) => m.key !== key) : [];
    return { ...dj, aliases: this.aliasesOf(key), matches };
  }

  /** Keys of devices that can be steered through the Pi (have a MAC, not hidden): the
   * auto-manage candidate set. Excludes IP-only and This-PC entries, which have no MAC. */
  steerableKeys(): string[] {
    const rows = this.db.prepare(`SELECT key FROM devices WHERE hidden = 0 AND mac IS NOT NULL`).all() as Row[];
    return rows.map((r) => r.key as string);
  }

  /** Everything one device did between two times: visits, a per-site summary and lookups per hour. */
  /**
   * One entry per local calendar day from `from` on: lookups the person made (not background),
   * background-only lookups, and blocked attempts. Days with nothing are left out.
   */
  dailyActivity(key: string, from: number) {
    const rows = this.db.prepare(`
      SELECT date(ts / 1000, 'unixepoch', 'localtime') AS day,
             SUM(background = 0) AS fg, SUM(background = 1) AS bg, SUM(blocked = 1 AND background = 0) AS blocked
      FROM lookups WHERE device = ? AND ts >= ? GROUP BY day ORDER BY day`).all(key, from) as Row[];
    return rows.map((r) => ({ date: r.day as string, lookups: Number(r.fg), background: Number(r.bg), blocked: Number(r.blocked) }));
  }

  activity(key: string, from: number, to: number, includeBackground: boolean) {
    const bg = includeBackground ? '' : 'AND background = 0';
    const rows = this.db.prepare(`
      SELECT ts, domain, COALESCE(app, site) AS name, app IS NOT NULL AS isApp
      FROM lookups WHERE device = ? AND ts >= ? AND ts < ? AND blocked = 0 ${bg} ORDER BY ts`).all(key, from, to) as Row[];
    const blockedRows = this.db.prepare(`
      SELECT COALESCE(app, site) AS name, app IS NOT NULL AS isApp, COUNT(*) AS attempts, MIN(ts) AS first, MAX(ts) AS last
      FROM lookups WHERE device = ? AND ts >= ? AND ts < ? AND blocked = 1 AND background = 0
      GROUP BY name ORDER BY last DESC`).all(key, from, to) as Row[];

    const sites = new Map<string, { name: string; isApp: boolean; category: string | null; lookups: number; first: number; last: number; domains: Set<string> }>();
    const hours = new Array(24).fill(0);
    for (const r of rows) {
      let s = sites.get(r.name);
      if (!s) {
        s = { name: r.name, isApp: !!r.isApp, category: r.isApp ? categoryOfApp(r.name) : null, lookups: 0, first: r.ts, last: r.ts, domains: new Set() };
        sites.set(r.name, s);
      }
      s.lookups++;
      s.last = r.ts;
      s.domains.add(r.domain);
      hours[new Date(r.ts).getHours()]++;
    }
    return {
      sessions: buildSessions(rows.map((r) => ({ ts: r.ts, name: r.name, isApp: !!r.isApp }))),
      sites: [...sites.values()]
        .map((s) => ({ ...s, domains: [...s.domains].slice(0, 25) }))
        .sort((a, b) => b.lookups - a.lookups),
      hours,
      total: rows.length,
      blocked: blockedRows.map((b) => ({ name: b.name as string, isApp: !!b.isApp, attempts: Number(b.attempts), first: b.first as number, last: b.last as number })),
    };
  }

  live(afterId: number, limit = 200): LiveRow[] {
    return (this.db.prepare(`
      SELECT l.id, l.ts, l.device, l.domain, COALESCE(l.app, l.site) AS name, l.app IS NOT NULL AS isApp, l.blocked, d.label
      FROM lookups l LEFT JOIN devices d ON d.key = l.device
      WHERE l.id > ? AND l.background = 0 ORDER BY l.id DESC LIMIT ?`).all(afterId, limit) as Row[])
      .map((r) => ({ ...r, isApp: !!r.isApp, blocked: !!r.blocked }) as LiveRow);
  }

  search(term: string, since: number): SearchHit[] {
    const like = `%${term.trim().toLowerCase().replace(/[%_]/g, '')}%`;
    return this.db.prepare(`
      SELECT l.device, d.label, l.domain, COUNT(*) AS lookups, MAX(l.ts) AS last
      FROM lookups l LEFT JOIN devices d ON d.key = l.device
      WHERE l.ts >= ? AND l.domain LIKE ?
      GROUP BY l.device, l.domain ORDER BY last DESC LIMIT 300`).all(since, like) as unknown as SearchHit[];
  }

  watch(since: number) {
    const terms = (this.db.prepare(`SELECT term FROM watch_terms ORDER BY term`).all() as Row[]).map((r) => r.term as string);
    const hits = terms.flatMap((term) => this.search(term, since).map((h) => ({ term, ...h })));
    hits.sort((a, b) => b.last - a.last);
    return { terms, hits };
  }

  stats(sinceTs: number) {
    const n = this.db.prepare(`SELECT COUNT(*) AS n FROM lookups WHERE ts >= ?`).get(sinceTs) as Row;
    const d = this.db.prepare(`SELECT COUNT(DISTINCT device) AS n FROM lookups WHERE ts >= ?`).get(sinceTs) as Row;
    return { lookupsToday: Number(n.n) + this.pending.length, devicesToday: Number(d.n), lastLookupAt: this.lastLookupAt || null };
  }

  close(): void {
    this.flush();
    this.db.close();
  }
}
