import type { SQLiteDatabase } from 'expo-sqlite';

import { supabase } from '@/lib/supabase';
import { BOOLEAN_COLUMNS, COLUMNS, getMeta, putRow, setMeta, TABLES, type Table } from './db';

// Parents before children, so foreign keys exist when rows arrive.
const ORDER: Table[] = ['series', 'collections', 'issues', 'entries', 'read_log', 'links', 'reviews', 'page_log', 'page_notes'];

/** Rows per statement when many are looked up or marked at once. */
const CHUNK = 200;

/** Runs a piece of local work with no other change being saved meanwhile. */
type Alone = <R>(job: () => Promise<R>) => Promise<R>;

/** The same moment or value, however each side writes it (1/true, "…Z"/"…+00:00", 1024/"1024"). */
function same(column: string, mine: unknown, theirs: unknown): boolean {
  if (BOOLEAN_COLUMNS.has(column)) return !!mine === !!theirs;
  if (mine == null || theirs == null) return mine == null && theirs == null;
  if (mine === theirs) return true;
  if (column.endsWith('_at')) return new Date(String(mine)).getTime() === new Date(String(theirs)).getTime();
  return typeof mine === 'number' && Number(theirs) === mine;
}

/** Marks uploaded rows as uploaded, unless they changed again meanwhile. */
async function markUploaded(db: SQLiteDatabase, table: Table, rows: Record<string, unknown>[]) {
  await db.withTransactionAsync(async () => {
    for (let k = 0; k < rows.length; k += CHUNK) {
      const part = rows.slice(k, k + CHUNK);
      const pairs = part.map(() => 'SELECT ? AS id, ? AS at').join(' UNION ALL ');
      await db.runAsync(
        `UPDATE ${table} SET dirty = 0 WHERE id IN (SELECT t.id FROM ${table} t JOIN (${pairs}) v ON v.id = t.id AND v.at IS t.updated_at)`,
        part.flatMap((r) => [r.id as string, (r.updated_at as string) ?? null]),
      );
    }
  });
}

/** Saves downloaded rows. A row changed here and not uploaded yet is left alone; one that's already the same isn't rewritten. */
async function saveDownloaded(db: SQLiteDatabase, table: Table, rows: Record<string, unknown>[]) {
  const cols = COLUMNS[table];
  const local = new Map<string, Record<string, unknown>>();
  for (let k = 0; k < rows.length; k += CHUNK) {
    const ids = rows.slice(k, k + CHUNK).map((r) => r.id as string);
    const found = await db.getAllAsync<Record<string, unknown>>(`SELECT ${[...cols, 'deleted_at', 'dirty'].join(',')} FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    for (const r of found) local.set(r.id as string, r);
  }
  const write = rows.filter((r) => {
    const mine = local.get(r.id as string);
    if (!mine) return true;
    return !mine.dirty && ![...cols, 'deleted_at'].every((c) => same(c, mine[c], r[c]));
  });
  if (!write.length) return;
  await db.withTransactionAsync(async () => {
    for (const r of write) await putRow(db, table, r, { dirty: false });
  });
}

/**
 * Two-way sync with Supabase. Phone changes upload first (Supabase stamps the time),
 * then anything newer than the last pull comes down. A row changed on the phone and not
 * yet uploaded is never overwritten by a download. Local work runs through `alone`, so it
 * never mixes with a change being saved; nothing waits on the network while holding it.
 */
export async function syncNow(db: SQLiteDatabase, alone: Alone = (job) => job()): Promise<{ pushed: number; pulled: number }> {
  let pushed = 0;
  let pulled = 0;
  for (const table of ORDER) {
    const dirty = await alone(() => db.getAllAsync<Record<string, unknown>>(`SELECT ${[...COLUMNS[table], 'updated_at', 'deleted_at'].join(',')} FROM ${table} WHERE dirty = 1`));
    if (!dirty.length) continue;
    const rows = dirty.map((r) => {
      const out: Record<string, unknown> = {};
      for (const c of COLUMNS[table]) out[c] = BOOLEAN_COLUMNS.has(c) ? !!r[c] : r[c];
      out.deleted_at = r.deleted_at;
      return out;
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from(table).upsert(rows.slice(i, i + 500));
      if (error) throw new Error(`Upload ${table}: ${error.message}`);
    }
    await alone(() => markUploaded(db, table, dirty));
    pushed += dirty.length;
  }

  for (const table of ORDER) {
    const cursorKey = `pulled:${table}`;
    let cursor = (await getMeta(db, cursorKey)) ?? '1970-01-01T00:00:00Z';
    for (;;) {
      const { data, error } = await supabase
        .from(table)
        .select([...COLUMNS[table], 'updated_at', 'deleted_at'].join(','))
        .gt('updated_at', cursor)
        .order('updated_at')
        .limit(1000);
      if (error) throw new Error(`Download ${table}: ${error.message}`);
      const rows = (data ?? []) as unknown as Record<string, unknown>[];
      if (rows.length) {
        cursor = rows[rows.length - 1].updated_at as string;
        const upTo = cursor;
        await alone(async () => {
          await saveDownloaded(db, table, rows);
          await setMeta(db, cursorKey, upTo);
        });
      }
      pulled += rows.length;
      if (rows.length < 1000) break;
    }
  }
  return { pushed, pulled };
}

export async function hasPendingUploads(db: SQLiteDatabase) {
  for (const t of TABLES) {
    if (await db.getFirstAsync(`SELECT 1 FROM ${t} WHERE dirty = 1 LIMIT 1`)) return true;
  }
  return false;
}
