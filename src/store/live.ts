import type { SQLiteDatabase } from 'expo-sqlite';

import { buildLibrary, type Library } from '@/domain/library';
import type { Collection, Entry, Issue, Link, PageLog, PageNote, ReadLog, Review, Series } from '@/domain/types';
import { BOOLEAN_COLUMNS, COLUMNS, TABLES, takeTouched, touchAll, type Table } from './db';

/** Everything on screen comes from one of these. */
export interface Snapshot {
  lib: Library;
  readLog: ReadLog[];
}

type LogRow = ReadLog & { updated_at: string | null };

/** The phone's library as saved, by id. Kept in memory so a change re-reads the rows it touched, not all of them. */
export interface Rows {
  series: Map<string, Series>;
  issues: Map<string, Issue>;
  collections: Map<string, Collection>;
  entries: Map<string, Entry>;
  links: Map<string, Link>;
  reviews: Map<string, Review>;
  read_log: Map<string, LogRow>;
  page_log: Map<string, PageLog>;
  page_notes: Map<string, PageNote>;
}

type AnyRow = { id: string } & Record<string, unknown>;

/** Rows of one table (all of them, or just these ids), with yes/no columns as true/false. */
async function read(db: SQLiteDatabase, table: Table, ids?: string[]): Promise<AnyRow[]> {
  // With updated_at for the read log: the moment it was ticked, so same-day reads come out newest first.
  const cols = table === 'read_log' ? [...COLUMNS[table], 'updated_at'] : COLUMNS[table];
  const sql = `SELECT ${cols.join(',')} FROM ${table} WHERE deleted_at IS NULL`;
  const rows = ids
    ? await db.getAllAsync<AnyRow>(`${sql} AND id IN (${ids.map(() => '?').join(',')})`, ids)
    : await db.getAllAsync<AnyRow>(sql);
  const flags = cols.filter((c) => BOOLEAN_COLUMNS.has(c));
  if (flags.length) for (const r of rows) for (const f of flags) r[f] = !!r[f];
  return rows;
}

export async function loadRows(db: SQLiteDatabase): Promise<Rows> {
  const all = await Promise.all(TABLES.map((t) => read(db, t)));
  return Object.fromEntries(TABLES.map((t, k) => [t, new Map(all[k].map((r) => [r.id, r]))])) as unknown as Rows;
}

/** SQLite takes a limited number of values in one statement. */
const CHUNK = 400;

/** The same rows with the touched ones read again: changed, added or (deleted ones) gone. Nothing is changed in place. */
export async function rereadRows(db: SQLiteDatabase, rows: Rows, touched: Map<Table, Set<string>>): Promise<Rows> {
  const next = { ...rows } as unknown as Record<Table, Map<string, AnyRow>>;
  for (const [table, set] of touched) {
    const ids = [...set];
    const map = new Map(next[table]);
    const found = new Set<string>();
    for (let k = 0; k < ids.length; k += CHUNK) {
      for (const r of await read(db, table, ids.slice(k, k + CHUNK))) {
        map.set(r.id, r);
        found.add(r.id);
      }
    }
    for (const id of ids) if (!found.has(id)) map.delete(id);
    next[table] = map;
  }
  return next as unknown as Rows;
}

function logOf(rows: Rows): ReadLog[] {
  return [...rows.read_log.values()]
    .sort((a, b) => (b.read_on ?? '').localeCompare(a.read_on ?? '') || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
    .map(({ updated_at: _ignored, ...l }) => l);
}

function rereadsOf(rows: Rows): Library['rereads'] {
  const rereads: Library['rereads'] = new Map();
  for (const l of rows.read_log.values()) if (l.reread && l.read_on) rereads.set(l.issue_id, [...(rereads.get(l.issue_id) ?? []), { id: l.id, day: l.read_on }]);
  for (const list of rereads.values()) list.sort((a, b) => a.day.localeCompare(b.day));
  return rereads;
}

/**
 * What the screens show for these rows. When only issues or the read log changed since `prev`, the lists and
 * everything linking them are the same, so just those two are swapped in.
 */
export function snapshotOf(rows: Rows, prev?: Snapshot | null, changed?: Set<Table>): Snapshot {
  if (prev && changed && [...changed].every((t) => t === 'issues' || t === 'read_log')) {
    const log = changed.has('read_log');
    return {
      lib: { ...prev.lib, issues: changed.has('issues') ? new Map(rows.issues) : prev.lib.issues, rereads: log ? rereadsOf(rows) : prev.lib.rereads },
      readLog: log ? logOf(rows) : prev.readLog,
    };
  }
  return {
    lib: buildLibrary({
      series: [...rows.series.values()],
      issues: [...rows.issues.values()],
      collections: [...rows.collections.values()],
      entries: [...rows.entries.values()],
      links: [...rows.links.values()],
      reviews: [...rows.reviews.values()],
      readLog: [...rows.read_log.values()],
      pageLog: [...rows.page_log.values()],
      pageNotes: [...rows.page_notes.values()],
    }),
    readLog: logOf(rows),
  };
}

/** The change was saved, but the screens couldn't be brought up to date with it. */
export class SavedNotShown extends Error {}

/** What a change will do, for showing it before it's saved. Worked out from what's on screen at that moment. */
export type Preview = (lib: Library) => { issues?: Issue[]; entries?: Entry[]; removedEntries?: string[] } | null | undefined;

/**
 * The library as the screens see it: what's saved, plus the changes still being saved. Changes are saved one
 * at a time, in order; each works from what's saved by then, and shows on screen as soon as it's asked for.
 */
export class Live {
  private rows: Rows | null = null;
  private saved: Snapshot | null = null;
  /** What's on screen now, and the rows it was made from. */
  private shown: { rows: Rows; snap: Snapshot } | null = null;
  private pending: Preview[] = [];
  /** Previews of saved changes that couldn't be read back: they stay up until something can be. */
  private behind: Preview[] = [];
  /** True while what's in memory is older than what's saved. */
  private stale = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private db: SQLiteDatabase,
    private show: (s: Snapshot) => void,
  ) {}

  /** Runs when everything asked for before it is done. */
  private inTurn<R>(job: () => Promise<R>): Promise<R> {
    const run = this.tail.then(job);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async ready(): Promise<Snapshot> {
    if (!this.rows || !this.saved) {
      takeTouched();
      this.rows = await loadRows(this.db);
      this.saved = snapshotOf(this.rows);
    }
    return this.saved;
  }

  /** Reads what changed since last time. True when anything did. */
  private async absorb(own?: Preview): Promise<boolean> {
    await this.ready();
    const touched = takeTouched();
    if (touched !== 'all' && !touched.size) return false;
    try {
      // After a big import or a first sync it's quicker to read everything.
      if (touched === 'all' || [...touched.values()].reduce((k, ids) => k + ids.size, 0) > 3000) {
        this.rows = await loadRows(this.db);
        this.saved = snapshotOf(this.rows);
      } else {
        this.rows = await rereadRows(this.db, this.rows!, touched);
        this.saved = this.alreadyShown(touched, own) ?? snapshotOf(this.rows, this.saved, new Set(touched.keys()));
      }
    } catch (e) {
      // Not read back: next time, read everything rather than miss it.
      touchAll();
      this.stale = true;
      throw e;
    }
    this.stale = false;
    if (this.behind.length) {
      this.pending = this.pending.filter((p) => !this.behind.includes(p));
      this.behind = [];
    }
    return true;
  }

  /**
   * When a change turned out exactly as previewed, what's on screen stays (with the new read log), so nothing
   * is drawn a second time.
   */
  private alreadyShown(touched: Map<Table, Set<string>>, own?: Preview): Snapshot | null {
    const { shown, rows } = this;
    if (!shown || !rows || this.pending.some((p) => p !== own)) return null;
    for (const [table, ids] of touched) {
      if (table === 'read_log') continue;
      if (table !== 'issues' && table !== 'entries') return null;
      for (const id of ids) {
        const a = rows[table].get(id) as unknown as AnyRow | undefined;
        const b = shown.rows[table].get(id) as unknown as AnyRow | undefined;
        if (!a || !b) {
          if (a !== b) return null;
          continue;
        }
        for (const c of COLUMNS[table]) if (BOOLEAN_COLUMNS.has(c) ? !!a[c] !== !!b[c] : (a[c] ?? null) !== (b[c] ?? null)) return null;
      }
    }
    // Anything else on screen must be what's saved too: no other row may differ.
    for (const t of TABLES) {
      if (t === 'read_log') continue;
      const now = rows[t] as Map<string, unknown>;
      const then = shown.rows[t] as Map<string, unknown>;
      if (now === then) continue;
      const ids = touched.get(t);
      if (!ids || now.size !== then.size) return null;
      for (const [id, r] of now) if (then.get(id) !== r && !ids.has(id)) return null;
    }
    const log = touched.has('read_log');
    if (log && JSON.stringify([...rereadsOf(rows)]) !== JSON.stringify([...shown.snap.lib.rereads])) return null;
    return { lib: shown.snap.lib, readLog: log ? logOf(rows) : shown.snap.readLog };
  }

  private publish() {
    if (!this.rows || !this.saved) return;
    let rows = this.rows;
    let snap = this.saved;
    for (const preview of this.pending) {
      let p: ReturnType<Preview>;
      try {
        p = preview(snap.lib);
      } catch {
        continue;
      }
      if (!p) continue;
      const changed = new Set<Table>();
      if (p.issues?.length) {
        rows = { ...rows, issues: new Map(rows.issues) };
        for (const i of p.issues) rows.issues.set(i.id, i);
        changed.add('issues');
      }
      if (p.entries?.length || p.removedEntries?.length) {
        rows = { ...rows, entries: new Map(rows.entries) };
        for (const e of p.entries ?? []) rows.entries.set(e.id, e);
        for (const id of p.removedEntries ?? []) rows.entries.delete(id);
        changed.add('entries');
      }
      if (changed.size) snap = snapshotOf(rows, snap, changed);
    }
    this.shown = { rows, snap };
    this.show(snap);
  }

  /** Loads the library and shows it. */
  start(): Promise<void> {
    return this.inTurn(async () => {
      await this.ready();
      this.publish();
    });
  }

  /** Shows whatever was written outside `act` (a sync, a long job). Nothing redraws when nothing changed. */
  refresh(): Promise<void> {
    return this.inTurn(async () => {
      if (await this.absorb()) this.publish();
    });
  }

  /** Runs `job` on its own, with nothing else being saved meanwhile. */
  alone<R>(job: () => Promise<R>): Promise<R> {
    return this.inTurn(job);
  }

  /** Saves a change. With a preview, it shows at once; if saving fails, it's taken back and the error goes to the caller. */
  act<R>(fn: (db: SQLiteDatabase, lib: Library) => Promise<R>, preview?: Preview): Promise<R> {
    if (preview) {
      this.pending.push(preview);
      this.publish();
    }
    return this.inTurn(async () => {
      const done = () => {
        const k = preview ? this.pending.indexOf(preview) : -1;
        if (k >= 0) this.pending.splice(k, 1);
      };
      let result: R;
      try {
        // After a failed read-back, catch up first: a change must start from what's really saved.
        if (this.stale) await this.absorb();
        const base = await this.ready();
        result = await fn(this.db, base.lib);
      } catch (e) {
        done();
        // A change that failed partway was rolled back; read its rows again in case.
        await this.absorb().catch(() => undefined);
        this.publish();
        throw e;
      }
      // Saved. If reading it back fails, try once more (everything, this time) before saying the screen is behind.
      // A preview stays up until then, so a saved change never looks taken back.
      try {
        await this.absorb(preview).catch(() => this.absorb(preview));
      } catch (e) {
        if (preview) this.behind.push(preview);
        throw new SavedNotShown(e instanceof Error ? e.message : String(e));
      }
      done();
      // Once more now that the preview is gone: what's shown comes from what's saved.
      this.publish();
      return result;
    });
  }

  /** What's saved, once everything asked for so far is. */
  current(): Promise<Snapshot> {
    return this.inTurn(() => this.ready());
  }
}
