import type { SQLiteDatabase } from 'expo-sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { planPositions, type Library } from '@/domain/library';
import type { Issue } from '@/domain/types';

let n = 0;
vi.mock('expo-crypto', () => ({ randomUUID: () => `id${++n}` }));

// ── A pretend Supabase: keeps rows, stamps the time, hands back what's newer ──
const server: Record<string, Map<string, Record<string, unknown>>> = {};
let clock = 0;
let onUpsert: (() => Promise<void>) | null = null;
const stamp = () => new Date(Date.UTC(2030, 0, 1) + ++clock * 1000).toISOString().replace('Z', '+00:00');
const uploads: string[] = [];
vi.mock('@/lib/supabase', () => ({
  supabase: {
    from: (t: string) => ({
      upsert: async (rows: Record<string, unknown>[]) => {
        if (onUpsert) await onUpsert();
        for (const r of rows) {
          uploads.push(`${t}:${r.id}`);
          (server[t] ??= new Map()).set(r.id as string, { ...r, updated_at: stamp() });
        }
        return { error: null };
      },
      select: () => ({
        gt: (_c: string, cursor: string) => ({
          order: () => ({
            limit: async (k: number) => ({
              error: null,
              data: [...(server[t]?.values() ?? [])].filter((r) => new Date(r.updated_at as string) > new Date(cursor)).sort((a, b) => String(a.updated_at).localeCompare(String(b.updated_at))).slice(0, k),
            }),
          }),
        }),
      }),
    }),
  },
}));

const { migrate, putRow, takeTouched } = await import('./db');
const { Live, loadRows, SavedNotShown, snapshotOf } = await import('./live');
const repo = await import('./repo');
const { syncNow } = await import('./sync');

type Sqlite = { exec(sql: string): void; prepare(sql: string): { all(...a: unknown[]): Record<string, unknown>[]; run(...a: unknown[]): unknown } };
const sqlite = (process as unknown as { getBuiltinModule?: (m: string) => { DatabaseSync: new (f: string) => Sqlite } | undefined }).getBuiltinModule?.('node:sqlite');

/** A real SQLite database behind the same calls the phone's has, answering a moment later like the phone's does. */
function open() {
  const raw = new sqlite!.DatabaseSync(':memory:');
  const wait = () => new Promise((r) => setImmediate(r));
  const log = { reads: 0, writes: 0, failNext: null as RegExp | null };
  const params = (a: unknown[]) => (Array.isArray(a[0]) ? (a[0] as unknown[]) : a);
  const db = {
    getAllAsync: async (sql: string, ...a: unknown[]) => {
      log.reads++;
      await wait();
      return raw.prepare(sql).all(...params(a)).map((r) => ({ ...r }));
    },
    getFirstAsync: async (sql: string, ...a: unknown[]) => {
      await wait();
      const r = raw.prepare(sql).all(...params(a))[0];
      return r ? { ...r } : null;
    },
    runAsync: async (sql: string, ...a: unknown[]) => {
      log.writes++;
      await wait();
      if (log.failNext?.test(sql)) {
        log.failNext = null;
        throw new Error('disk full');
      }
      return raw.prepare(sql).run(...params(a));
    },
    execAsync: async (sql: string) => {
      await wait();
      raw.exec(sql);
    },
    withTransactionAsync: async (task: () => Promise<void>) => {
      await wait();
      raw.exec('BEGIN');
      try {
        await task();
        raw.exec('COMMIT');
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
  return { db: db as unknown as SQLiteDatabase, log };
}

const LINES = 12;
async function setup() {
  const { db, log } = open();
  await migrate(db);
  await putRow(db, 'series', { id: 's', title: 'Alpha', volume_year: 2020, publisher: 'Marvel', format: 'comic' });
  for (const [id, kind] of [['c', 'crisis'], ['r', 'run']] as const) await putRow(db, 'collections', { id, kind, title: id, format: 'comic', planned: true });
  for (let k = 1; k <= LINES; k++) {
    await putRow(db, 'issues', { id: `i${k}`, series_id: 's', number: String(k), status: 'unread', date_precision: 'unknown' });
    await putRow(db, 'entries', { id: `e${k}`, parent_id: 'c', position: k * 1024, child_issue_id: `i${k}`, via_collection_id: k % 3 ? null : 'r' });
    await putRow(db, 'entries', { id: `r${k}`, parent_id: 'r', position: k * 1024, child_issue_id: `i${k}` });
  }
  const shown: { lib: Library }[] = [];
  const live = new Live(db, (s) => shown.push(s));
  await live.start();
  log.reads = log.writes = 0;
  return { db, log, live, shown, now: () => shown[shown.length - 1] };
}

/** The same library whichever order its rows were read in. */
const plain = (s: ReturnType<typeof snapshotOf>) =>
  JSON.parse(
    JSON.stringify(
      {
        ...Object.fromEntries(Object.entries(s.lib).map(([k, v]) => [k, v instanceof Map ? [...v].sort(([a], [b]) => a.localeCompare(b)).map(([id, x]) => [id, k === 'parents' || k === 'slicedInto' ? [...(x as string[])].sort() : x]) : v])),
        readLog: s.readLog,
      },
      (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v),
    ),
  );
const order = (lib: Library) => lib.children.get('c')!.map((e) => e.id).join(' ');

beforeEach(() => {
  for (const k of Object.keys(server)) delete server[k];
  uploads.length = 0;
  onUpsert = null;
  takeTouched();
});

describe.skipIf(!sqlite)('the library in memory', () => {
  it('matches a full re-read after every one of many random changes', async () => {
    const { db, live, now } = await setup();
    let seed = 7;
    const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
    for (let step = 0; step < 220; step++) {
      const k = rnd(LINES) + 1;
      const ids = now().lib.children.get('c')!.map((e) => e.id);
      const what = rnd(9);
      if (what < 3) {
        const st = (['read', 'unread', 'reading'] as const)[rnd(3)];
        const date = [undefined, null, '2026-10-05'][rnd(3)];
        await live.act((d, l) => repo.setIssueStatus(d, l, `i${k}`, st, date), repo.previewStatus(`i${k}`, st, date));
      } else if (what < 6 && ids.length > 1) {
        const next = [...ids];
        const [x] = next.splice(rnd(next.length), 1);
        next.splice(rnd(next.length + 1), 0, x);
        await live.act((d, l) => repo.reorderEntries(d, l, 'c', next), repo.previewReorder('c', () => next));
        expect(order(now().lib)).toBe(next.join(' '));
      } else if (what === 6) await live.act((d, l) => repo.setOptional(d, l, 'c', [`e${k}`], !!rnd(2)));
      else if (what === 7) await live.act((d) => repo.logReread(d, `i${k}`));
      else await live.act((d, l) => repo.updateCollection(d, l, 'r', { title: `r${step}`, reading_now: !!rnd(2) }));
      expect(plain(now() as never)).toEqual(plain(snapshotOf(await loadRows(db))));
    }
  });

  it('reads only what a tick touched, and shows it before it is saved', async () => {
    const { log, live, now } = await setup();
    const p = live.act((d, l) => repo.setIssueStatus(d, l, 'i3', 'read'), repo.previewStatus('i3', 'read'));
    expect(now().lib.issues.get('i3')!.status).toBe('read');
    expect(log.writes).toBe(0);
    await p;
    // One look at its history, then the issue and its history line read back.
    expect(log.reads).toBe(3);
    expect(log.writes).toBe(2);
  });

  it('draws a tick or a move once: what was previewed is not drawn again when saved', async () => {
    const { live, shown, now } = await setup();
    const libs = () => new Set(shown.map((s) => s.lib)).size;
    const before = libs();
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i3', 'read'), repo.previewStatus('i3', 'read'));
    expect(libs() - before).toBe(1);
    const next = ['e2', 'e1', ...now().lib.children.get('c')!.map((e) => e.id).slice(2)];
    await live.act((d, l) => repo.reorderEntries(d, l, 'c', next), repo.previewReorder('c', () => next));
    expect(libs() - before).toBe(2);
  });

  it('never flickers: a tick stays ticked while later taps are being saved', async () => {
    const { live, shown } = await setup();
    const taps: Promise<unknown>[] = [];
    for (let k = 1; k <= 6; k++) {
      taps.push(live.act((d, l) => repo.setIssueStatus(d, l, `i${k}`, 'read'), repo.previewStatus(`i${k}`, 'read')));
      // Taps land at every moment of the earlier ones being saved.
      for (let w = 0; w < k * 2; w++) await new Promise((r) => setImmediate(r));
    }
    await Promise.all(taps);
    for (let k = 1; k <= 6; k++) {
      const seen = shown.map((s) => s.lib.issues.get(`i${k}`)!.status).join(' ');
      expect(seen.replace(/^(unread ?)+/, '')).not.toContain('unread');
    }
  });

  it('saves overlapping taps one at a time, all of them', async () => {
    const { db, live, now } = await setup();
    const ticks = ['i1', 'i2', 'i3', 'i4', 'i5'].map((id) => live.act((d, l) => repo.setIssueStatus(d, l, id, 'read'), repo.previewStatus(id, 'read')));
    expect(['i1', 'i5'].map((id) => now().lib.issues.get(id)!.status)).toEqual(['read', 'read']);
    await Promise.all(ticks);
    const saved = snapshotOf(await loadRows(db));
    expect([...saved.lib.issues.values()].filter((i) => i.status === 'read')).toHaveLength(5);
    expect(saved.readLog).toHaveLength(5);
    expect(plain(now() as never)).toEqual(plain(saved));
  });

  it('builds quick moves on each other', async () => {
    const { db, live, now } = await setup();
    const down = (id: string) => (l: Library) => {
      const ids = l.children.get('c')!.map((e) => e.id);
      const k = ids.indexOf(id);
      [ids[k], ids[k + 1]] = [ids[k + 1], ids[k]];
      return ids;
    };
    const all = [1, 2, 3].map(() => live.act((d, l) => repo.reorderEntries(d, l, 'c', down('e1')(l)), repo.previewReorder('c', down('e1'))));
    expect(order(now().lib).startsWith('e2 e3 e4 e1')).toBe(true);
    await Promise.all(all);
    expect(order(snapshotOf(await loadRows(db)).lib).startsWith('e2 e3 e4 e1')).toBe(true);
  });

  it('takes a change back when saving fails, and keeps working', async () => {
    const { db, log, live, now } = await setup();
    log.failNext = /read_log/;
    const p = live.act((d, l) => repo.setIssueStatus(d, l, 'i1', 'read'), repo.previewStatus('i1', 'read'));
    const after = live.act((d, l) => repo.setIssueStatus(d, l, 'i2', 'read'), repo.previewStatus('i2', 'read'));
    await expect(p).rejects.toThrow('disk full');
    await after;
    expect([now().lib.issues.get('i1')!.status, now().lib.issues.get('i2')!.status]).toEqual(['unread', 'read']);
    expect(plain(now() as never)).toEqual(plain(snapshotOf(await loadRows(db))));
  });

  it('never takes back a change that was saved, even when reading it back fails', async () => {
    const { db, live, now } = await setup();
    const real = db.getAllAsync.bind(db);
    let fails = 1;
    const broken = async (sql: string, ...a: unknown[]) => {
      if (fails > 0 && /^SELECT .* FROM issues WHERE deleted_at IS NULL/.test(sql)) {
        fails--;
        throw new Error('read failed');
      }
      return (real as (s: string, ...x: unknown[]) => Promise<unknown[]>)(sql, ...a);
    };
    (db as unknown as { getAllAsync: unknown }).getAllAsync = broken;
    // Once: it's read again, and nobody needs to know.
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i1', 'read'), repo.previewStatus('i1', 'read'));
    expect(now().lib.issues.get('i1')!.status).toBe('read');
    // Twice: it says the screen is behind, not that it wasn't saved, and the tick stays up.
    fails = 2;
    await expect(live.act((d, l) => repo.setIssueStatus(d, l, 'i2', 'read'), repo.previewStatus('i2', 'read'))).rejects.toBeInstanceOf(SavedNotShown);
    expect(now().lib.issues.get('i2')!.status).toBe('read');
    // Taking it back by hand works: the preview that was left up doesn't override it.
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i2', 'unread'));
    expect(now().lib.issues.get('i2')!.status).toBe('unread');
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i2', 'read'));
    // The same for a change that isn't shown ahead of being saved.
    fails = 2;
    await expect(live.act((d, l) => repo.setIssueStatus(d, l, 'i4', 'read'))).rejects.toBeInstanceOf(SavedNotShown);
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i4', 'unread'));
    expect(now().lib.issues.get('i4')!.status).toBe('unread');
    expect(plain(now() as never)).toEqual(plain(snapshotOf(await loadRows(db))));
    // The next change catches everything up.
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i3', 'read'), repo.previewStatus('i3', 'read'));
    expect(plain(now() as never)).toEqual(plain(snapshotOf(await loadRows(db))));
    expect(['i1', 'i2', 'i3'].map((id) => now().lib.issues.get(id)!.status)).toEqual(['read', 'read', 'read']);
  });

  it('merges series without losing track of the history lines it moves', async () => {
    const { db, live, now } = await setup();
    await live.act(async (d) => {
      await putRow(d, 'series', { id: 's2', title: 'Alpha again', volume_year: 2020, format: 'comic' });
      await putRow(d, 'issues', { id: 'dup', series_id: 's2', number: '1', status: 'unread', date_precision: 'unknown' });
    });
    await live.act((d, l) => repo.setIssueStatus(d, l, 'dup', 'read', '2026-01-02'));
    await live.act((d, l) => repo.mergeSeries(d, l, 's2', 's'));
    expect(plain(now() as never)).toEqual(plain(snapshotOf(await loadRows(db))));
    expect(now().lib.issues.get('i1')!.status).toBe('read');
  });
});

describe.skipIf(!sqlite)('syncing', () => {
  const alone = (live: InstanceType<typeof Live>) => <R,>(job: () => Promise<R>) => live.alone(job);
  const dirty = async (db: SQLiteDatabase) => (await Promise.all(['issues', 'entries', 'read_log'].map((t) => db.getAllAsync<{ id: string }>(`SELECT id FROM ${t} WHERE dirty = 1`)))).flat().map((r) => r.id);

  it('uploads changes, and does not rewrite them when they come straight back', async () => {
    const { db, live } = await setup();
    await syncNow(db, alone(live));
    expect(await dirty(db)).toEqual([]);
    takeTouched();
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i4', 'read'));
    uploads.length = 0;
    await syncNow(db, alone(live));
    expect(uploads.filter((u) => u.startsWith('issues'))).toEqual(['issues:i4']);
    const touched = takeTouched();
    expect(touched !== 'all' && touched.size).toBe(0);
  });

  it('never loses a change made while an upload is on its way', async () => {
    const { db, live, now } = await setup();
    await syncNow(db, alone(live));
    await live.act((d, l) => repo.setIssueStatus(d, l, 'i4', 'read', '2026-05-05'));
    await new Promise((r) => setTimeout(r, 5));
    onUpsert = async () => {
      onUpsert = null;
      await live.act((d, l) => repo.setIssueStatus(d, l, 'i4', 'unread'));
    };
    await syncNow(db, alone(live));
    await live.refresh();
    expect(now().lib.issues.get('i4')!.status).toBe('unread');
    await syncNow(db, alone(live));
    expect((server.issues.get('i4') as unknown as Issue).status).toBe('unread');
    expect(await dirty(db)).toEqual([]);
  });

  it('brings in changes and deletions from another device, and only those', async () => {
    const { db, live, now } = await setup();
    await syncNow(db, alone(live));
    await live.refresh();
    server.issues.set('i7', { ...server.issues.get('i7')!, status: 'read', completed_at: '2026-02-03', updated_at: stamp() });
    server.entries.set('e9', { ...server.entries.get('e9')!, deleted_at: '2026-02-03T00:00:00+00:00', updated_at: stamp() });
    await syncNow(db, alone(live));
    const t = takeTouched();
    expect(t !== 'all' && [...t].map(([k, v]) => `${k}:${[...v]}`).sort()).toEqual(['entries:e9', 'issues:i7']);
    const again = new Live(db, (s) => expect(s.lib.children.get('c')!.some((e) => e.id === 'e9')).toBe(false));
    await again.start();
    expect(now().lib.issues.get('i7')!.status).toBe('unread');
  });

  it('uploads and downloads far more rows than fit in one statement', async () => {
    const { db, live } = await setup();
    await live.act(async (d) => {
      for (let k = 0; k < 900; k++) await putRow(d, 'issues', { id: `big${k}`, series_id: 's', number: String(1000 + k), status: 'unread', date_precision: 'unknown' });
    });
    await syncNow(db, alone(live));
    expect(await dirty(db)).toEqual([]);
    expect([...server.issues.keys()].filter((id) => id.startsWith('big'))).toHaveLength(900);
    for (const r of server.issues.values()) Object.assign(r, { story_title: 'From another phone', updated_at: stamp() });
    await syncNow(db, alone(live));
    const rows = await db.getAllAsync<{ story_title: string; dirty: number }>("SELECT story_title, dirty FROM issues WHERE id LIKE 'big%'");
    expect(rows.filter((r) => r.story_title === 'From another phone' && !r.dirty)).toHaveLength(900);
    // Nothing new: nothing is fetched twice, nothing goes back up.
    uploads.length = 0;
    expect(await syncNow(db, alone(live))).toEqual({ pushed: 0, pulled: 0 });
    expect(uploads).toEqual([]);
  });

  it('shows a tick at once even while a sync is running, and keeps both', async () => {
    const { db, live, now } = await setup();
    let tick: Promise<unknown> = Promise.resolve();
    onUpsert = async () => {
      onUpsert = null;
      tick = live.act((d, l) => repo.setIssueStatus(d, l, 'i2', 'read'), repo.previewStatus('i2', 'read'));
      expect(now().lib.issues.get('i2')!.status).toBe('read');
    };
    await Promise.all([syncNow(db, alone(live)), live.act((d, l) => repo.setIssueStatus(d, l, 'i1', 'read'), repo.previewStatus('i1', 'read'))]);
    await tick;
    await live.refresh();
    const saved = snapshotOf(await loadRows(db));
    expect([saved.lib.issues.get('i1')!.status, saved.lib.issues.get('i2')!.status]).toEqual(['read', 'read']);
    expect(plain(now() as never)).toEqual(plain(saved));
  });
});

describe('positions for a new order', () => {
  const lines = (ps: number[]) => ps.map((position, k) => ({ id: `e${k}`, position }));
  const apply = (l: { id: string; position: number }[], ids: string[]) => {
    const at = planPositions(l, ids);
    return { moved: at.size, order: [...l].map((e) => ({ ...e, position: at.get(e.id) ?? e.position })).sort((a, b) => a.position - b.position).map((e) => e.id) };
  };
  it('moves one line when one line moved', () => {
    const l = lines(Array.from({ length: 364 }, (_, k) => k * 37.5 + 3));
    const ids = l.map((e) => e.id);
    const [x] = ids.splice(180, 1);
    ids.splice(181, 0, x);
    expect(apply(l, ids)).toEqual({ moved: 1, order: ids });
  });
  it('gives any order exactly, from any positions, however often', () => {
    let seed = 3;
    const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % k;
    let l = lines([1, 1, 1, 2, 2.00001, 5, 5, 9, -4, 0]);
    for (let t = 0; t < 400; t++) {
      const ids = l.map((e) => e.id);
      for (let k = rnd(4); k >= 0; k--) ids.splice(rnd(ids.length), 0, ...ids.splice(rnd(ids.length), 1));
      const at = planPositions(l, ids);
      l = l.map((e) => ({ ...e, position: at.get(e.id) ?? e.position }));
      expect([...l].sort((a, b) => a.position - b.position).map((e) => e.id)).toEqual(ids);
      expect(new Set(l.map((e) => e.position)).size).toBe(l.length);
    }
  });
  it('renumbers when there is no room left between two lines', () => {
    let l = lines([1024, 2048, 3072]);
    // Keep dropping the last line between the first two: the gap halves every time.
    for (let t = 0; t < 120; t++) {
      const ids = [...l].sort((a, b) => a.position - b.position).map((e) => e.id);
      const next = [ids[0], ids[2], ids[1]];
      const at = planPositions([...l].sort((a, b) => a.position - b.position), next);
      l = l.map((e) => ({ ...e, position: at.get(e.id) ?? e.position }));
      const ps = [...l].sort((a, b) => a.position - b.position);
      expect(ps.map((e) => e.id)).toEqual(next);
      expect(Math.min(ps[1].position - ps[0].position, ps[2].position - ps[1].position)).toBeGreaterThan(0.00009);
    }
    expect(planPositions(lines([1, 1.0001, 5]), ['e0', 'e2', 'e1']).size).toBeGreaterThan(0);
  });
  it('leaves lines it was not told about where they are', () => {
    expect([...planPositions(lines([1, 2, 3, 4]), ['e2', 'e0']).keys()].filter((k) => k === 'e1' || k === 'e3')).toEqual([]);
  });
});
