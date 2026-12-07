import { randomUUID } from 'expo-crypto';
import type { SQLiteDatabase } from 'expo-sqlite';

import type { ExportFile } from '@/domain/importer';
import { planImport } from '@/domain/importer';
import { canSlice, cannotNest, planPositions, positionBetween, todayKey, walk, type Library } from '@/domain/library';
import type { BlockKind, ResolvedLine } from '@/domain/parser';
import type { Collection, Entry, Format, Issue, IssueStatus, Kind, Link, LinkKind, Review, Series, Verdict } from '@/domain/types';
import { putRow, TABLES, touch, touchAll, type Table } from './db';
import { loadRows, snapshotOf, type Preview, type Snapshot } from './live';

export const newId = () => randomUUID();
/** A local day as "YYYY-MM-DD": today, or n days ago. */
export const daysAgo = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const today = () => daysAgo(0);

/** The mode new series and lists are made in. The store keeps it in step with the mode you picked. */
let currentFormat: Format = 'comic';
export const setCurrentFormat = (f: Format) => {
  currentFormat = f;
};
export const getCurrentFormat = () => currentFormat;

/** The whole library, read fresh from the phone's copy. */
export async function loadSnapshot(db: SQLiteDatabase): Promise<Snapshot> {
  return snapshotOf(await loadRows(db));
}

async function softDelete(db: SQLiteDatabase, table: Table, id: string) {
  await db.runAsync(`UPDATE ${table} SET deleted_at = ?, updated_at = ?, dirty = 1 WHERE id = ?`, new Date().toISOString(), new Date().toISOString(), id);
  touch(table, id);
}

/** What one "Add issues" made or changed, so Undo can take it all back. */
export interface Added {
  entries: string[];
  issues: string[];
  series: string[];
  collections: string[];
  /** Issues marked read by the add, as they were before. */
  before: Issue[];
}
let rec: Added | null = null;
const noted = (k: Exclude<keyof Added, 'before'>, id: string) => rec?.[k].push(id);

/** Runs an add and returns everything it made or changed. */
export async function recordAdd(fn: () => Promise<unknown>): Promise<Added> {
  const r: Added = { entries: [], issues: [], series: [], collections: [], before: [] };
  rec = r;
  try {
    await fn();
  } finally {
    rec = null;
  }
  return r;
}

/** Undo for an add: removes what it made and puts read marks back as they were. */
export async function undoAdd(db: SQLiteDatabase, a: Added) {
  await db.withTransactionAsync(async () => {
    for (const id of a.entries) await softDelete(db, 'entries', id);
    for (const id of a.issues) await softDelete(db, 'issues', id);
    for (const id of a.series) await softDelete(db, 'series', id);
    for (const id of a.collections) await softDelete(db, 'collections', id);
    for (const i of a.before) await putRow(db, 'issues', { ...i, updated_at: new Date().toISOString() });
  });
}

/** Marks an issue read for an add, remembering how it was. */
async function markReadForAdd(db: SQLiteDatabase, issue: Issue) {
  rec?.before.push(issue);
  await putRow(db, 'issues', { ...issue, status: 'read', upcoming: false });
}

/**
 * When an issue was read: a day ("2026-11-02"), null for "read, date unknown", or undefined for today.
 * A dated read shows in History on that day; an undated one sits under "Date unknown".
 */
export type ReadDate = string | null | undefined;

/** The issue with a new status and the date that goes with it. */
function statusRow(issue: Issue, status: IssueStatus, date: ReadDate): Issue {
  if (status !== 'read') return { ...issue, status, completed_at: null, date_precision: 'unknown', upcoming: status === 'reading' ? false : issue.upcoming };
  const day = date === undefined ? today() : date;
  return { ...issue, status, completed_at: day, date_precision: day ? 'day' : 'unknown', upcoming: false };
}

/** Sets one issue's status (and read date) without opening a transaction. */
async function applyStatus(db: SQLiteDatabase, issue: Issue, status: IssueStatus, date: ReadDate) {
  const logs = await db.getAllAsync<{ id: string; reread: number }>('SELECT id, reread FROM read_log WHERE issue_id = ? AND deleted_at IS NULL ORDER BY reread, read_on DESC', issue.id);
  if (status !== 'read') {
    await putRow(db, 'issues', statusRow(issue, status, date));
    for (const l of logs) await softDelete(db, 'read_log', l.id);
    return;
  }
  const day = date === undefined ? today() : date;
  await putRow(db, 'issues', statusRow(issue, status, date));
  // One first-read history line per issue: move it to the new day, or drop it when the date is unknown. Rereads stay.
  const firsts = logs.filter((l) => !l.reread);
  const [keep, ...extra] = firsts;
  for (const l of extra) await softDelete(db, 'read_log', l.id);
  if (!day) {
    if (keep) await softDelete(db, 'read_log', keep.id);
  } else {
    await putRow(db, 'read_log', { id: keep?.id ?? newId(), issue_id: issue.id, read_on: day, date_precision: 'day', rating: null, note: null, reread: false });
  }
}

/** The tags most issues of a series carry ("X-Men" for Uncanny X-Men), so a new issue of it gets the same; null for a new series. */
function seriesTags(lib: Library, seriesId: string): string | null {
  const counts = new Map<string, number>();
  for (const i of lib.issues.values()) if (i.series_id === seriesId && i.characters) counts.set(i.characters, (counts.get(i.characters) ?? 0) + 1);
  let best: string | null = null;
  for (const [tags, n] of counts) if (!best || n > counts.get(best)!) best = tags;
  return best;
}

/** Ticks or unticks an issue. Ticking logs today unless a date (or null for "date unknown") is given. */
export async function setIssueStatus(db: SQLiteDatabase, lib: Library, issueId: string, status: IssueStatus, date?: ReadDate) {
  const issue = lib.issues.get(issueId);
  if (!issue || (issue.status === status && date === undefined)) return;
  await db.withTransactionAsync(() => applyStatus(db, issue, status, date));
}

/** Starts (or resumes) a list: switches it to Reading now and takes it off hold. */
export async function startReading(db: SQLiteDatabase, lib: Library, collectionId: string) {
  const c = lib.collections.get(collectionId);
  if (c) await putRow(db, 'collections', { ...c, reading_now: true, on_hold: false });
}

/** Stops reading a list without putting it on hold. */
export async function stopReading(db: SQLiteDatabase, lib: Library, collectionId: string) {
  const c = lib.collections.get(collectionId);
  if (c) await putRow(db, 'collections', { ...c, reading_now: false });
}

/** Changes when a read issue was read (null = date unknown). Marks it read if it wasn't. */
export async function setReadDate(db: SQLiteDatabase, lib: Library, issueId: string, date: string | null) {
  const issue = lib.issues.get(issueId);
  if (issue) await db.withTransactionAsync(() => applyStatus(db, issue, 'read', date));
}

/**
 * Marks every issue in a collection read with one date choice (or unread). Issues already read keep
 * their own dates. Returns how many issues changed.
 */
export async function markCollection(db: SQLiteDatabase, lib: Library, collectionId: string, status: 'read' | 'unread', date?: ReadDate) {
  const ids = [...new Set(walk(lib, collectionId).map((s) => s.issueId))];
  const targets = ids.map((id) => lib.issues.get(id)!).filter((i) => (status === 'read' ? i.status !== 'read' : i.status !== 'unread'));
  await db.withTransactionAsync(async () => {
    for (const issue of targets) await applyStatus(db, issue, status, date);
  });
  return targets.length;
}

/** Puts a collection's lines in the given order (ids of its entries, first to last). */
export async function reorderEntries(db: SQLiteDatabase, lib: Library, parentId: string, orderedIds: string[]) {
  const moved = reordered(lib, parentId, orderedIds);
  if (!moved.length) return;
  await db.withTransactionAsync(async () => {
    for (const e of moved) await putRow(db, 'entries', e);
  });
}

/** The lines that get a new position when a list is put in this order: only the ones that moved, where possible. */
function reordered(lib: Library, parentId: string, orderedIds: string[]): Entry[] {
  const list = lib.children.get(parentId) ?? [];
  const at = planPositions(list, orderedIds);
  return list.filter((e) => at.has(e.id)).map((e) => ({ ...e, position: at.get(e.id)! }));
}

/** How a new order looks before it's saved. */
export const previewReorder = (parentId: string, orderedIds: (lib: Library) => string[] | null): Preview => (lib) => {
  const ids = orderedIds(lib);
  return ids && { entries: reordered(lib, parentId, ids) };
};

/** How a tick looks before it's saved: what `setIssueStatus` will write for the issue. */
export const previewStatus = (issueId: string, status: IssueStatus, date?: ReadDate): Preview => (lib) => {
  const issue = lib.issues.get(issueId);
  if (!issue || (issue.status === status && date === undefined)) return null;
  return { issues: [statusRow(issue, status, date)] };
};

/** How lines look before being made optional (or counted again). */
export const previewOptional = (parentId: string, entryIds: string[], optional: boolean): Preview => (lib) => ({
  entries: (lib.children.get(parentId) ?? []).filter((e) => entryIds.includes(e.id)).map((e) => ({ ...e, optional })),
});

/** Removes several lines at once (e.g. a whole slice block) from a collection. */
export async function removeEntries(db: SQLiteDatabase, entryIds: string[]) {
  await db.withTransactionAsync(async () => {
    for (const id of entryIds) await softDelete(db, 'entries', id);
  });
}

/** Brings back lines removed from a list (Undo after Remove), where they were. */
export async function restoreEntries(db: SQLiteDatabase, entries: Entry[]) {
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    for (const e of entries) await putRow(db, 'entries', { ...e, deleted_at: null, updated_at: now });
  });
}

export async function updateIssue(db: SQLiteDatabase, lib: Library, issueId: string, patch: Partial<Issue>) {
  const issue = lib.issues.get(issueId);
  if (issue) await putRow(db, 'issues', { ...issue, ...patch });
}

function collectionRow(fields: Pick<Collection, 'kind' | 'title'> & Partial<Collection>): Collection {
  return {
    publisher: null, writer: null, artist: null, characters: null, start_year: null, end_year: null,
    description: null, cover_path: null, on_hold: false, ongoing: false, planned: false, reading_now: false, label: null, rating: null, notes: null, format: currentFormat, ...fields, id: newId(), created_at: new Date().toISOString(),
  };
}

export async function createCollection(db: SQLiteDatabase, fields: Pick<Collection, 'kind' | 'title'> & Partial<Collection>, parentId?: string, lib?: Library) {
  const c = collectionRow(fields);
  await putRow(db, 'collections', c);
  if (parentId && lib) await appendEntry(db, lib, parentId, { child_collection_id: c.id });
  return c.id;
}

export async function updateCollection(db: SQLiteDatabase, lib: Library, id: string, patch: Partial<Collection>) {
  const c = lib.collections.get(id);
  if (c) await putRow(db, 'collections', { ...c, ...patch });
}

export async function appendEntry(
  db: SQLiteDatabase,
  lib: Library,
  parentId: string,
  child: { child_issue_id?: string; child_collection_id?: string; via_collection_id?: string | null; heading?: string; note?: string | null; optional?: boolean },
  at?: number,
) {
  const list = lib.children.get(parentId) ?? [];
  const position = at ?? positionBetween(list.length ? list[list.length - 1].position : null, null);
  const entry: Entry = {
    id: newId(), parent_id: parentId, position, child_issue_id: child.child_issue_id ?? null,
    child_collection_id: child.child_collection_id ?? null, via_collection_id: child.via_collection_id ?? null,
    heading: child.heading ?? null, note: child.note ?? null, optional: !!child.optional,
  };
  await putRow(db, 'entries', entry);
  noted('entries', entry.id);
  list.push(entry);
  list.sort((a, b) => a.position - b.position);
  lib.children.set(parentId, list);
}

/**
 * Where each new line goes. With a line to add after (the end of a chapter), an issue whose series is already in
 * that chapter lands by number among them (#139 between #138 and #141); anything else goes after that line, in
 * the order added. Without one, everything goes at the end.
 */
function placer(lib: Library, parentId: string, afterEntryId: string | null | undefined, count: number): (seriesId?: string, number?: string | null) => number {
  const list = () => lib.children.get(parentId) ?? [];
  const start = list();
  const at = afterEntryId ? start.findIndex((e) => e.id === afterEntryId) : -1;
  if (at < 0) {
    let last = start.length ? start[start.length - 1].position : 0;
    return () => (last += 1024);
  }
  const anchor = start[at];
  let from = at;
  while (from > 0 && !start[from].heading) from--;
  const chapterStart = start[from].position;
  const lo = anchor.position;
  const hi = start[at + 1]?.position ?? lo + 1024 * (count + 1);
  // Leave the upper half of the gap after the chapter for lines placed by number.
  const step = (hi - lo) / 2 / (count + 1);
  let k = 0;
  return (seriesId, number) => {
    const n = number == null ? NaN : parseFloat(number);
    if (seriesId && !Number.isNaN(n)) {
      const now = list();
      const inChapter = now
        .map((e, i) => ({ e, i, issue: e.child_issue_id ? lib.issues.get(e.child_issue_id) : undefined }))
        .filter((x) => x.e.position >= chapterStart && x.e.position <= lo && x.issue?.series_id === seriesId && x.issue.number != null && !Number.isNaN(parseFloat(x.issue.number)));
      const after = inChapter.find((x) => parseFloat(x.issue!.number!) > n);
      if (after) return positionBetween(now[after.i - 1]?.position ?? null, after.e.position);
    }
    return lo + step * ++k;
  };
}

/** Puts an issue into a run or event next to its neighbours by number (#139 lands between #138 and #141), or at the end. */
export async function insertInOrder(db: SQLiteDatabase, lib: Library, listId: string, issueId: string, seriesId: string, number: string | null) {
  const list = lib.children.get(listId) ?? [];
  if (list.some((e) => e.child_issue_id === issueId)) return;
  const n = number == null ? NaN : parseFloat(number);
  const sameSeries = list
    .map((e, i) => ({ i, issue: e.child_issue_id ? lib.issues.get(e.child_issue_id) : undefined }))
    .filter((x) => x.issue?.series_id === seriesId && x.issue.number != null && !Number.isNaN(parseFloat(x.issue.number)));
  if (Number.isNaN(n) || !sameSeries.length) return appendEntry(db, lib, listId, { child_issue_id: issueId });
  const before = sameSeries.filter((x) => parseFloat(x.issue!.number!) < n).pop();
  const after = sameSeries.find((x) => parseFloat(x.issue!.number!) > n);
  if (before) return appendEntry(db, lib, listId, { child_issue_id: issueId }, positionBetween(list[before.i].position, list[before.i + 1]?.position ?? null));
  if (after) return appendEntry(db, lib, listId, { child_issue_id: issueId }, positionBetween(list[after.i - 1]?.position ?? null, list[after.i].position));
  return appendEntry(db, lib, listId, { child_issue_id: issueId });
}

/** How "Add issues" places what it adds. */
export interface AddOptions {
  /** Insert right after this line of the list (e.g. at the end of a chapter); otherwise at the end. */
  afterEntryId?: string | null;
  /** Also put the issues in this run or event, by number, and show them here as part of it. */
  partOf?: string | null;
  /** Mark every added issue read. */
  markRead?: boolean;
  /** Issues (picked from the library) to add as optional here: shown, not counted, skipped by Up next. */
  optionalIds?: string[];
  /** Add every line as optional (e.g. to match an optional card it joins). */
  allOptional?: boolean;
}

/** Links an existing run or event into a collection. Returns why not, if the layering rules forbid it. */
export async function linkCollection(db: SQLiteDatabase, lib: Library, parentId: string, childId: string) {
  const reason = cannotNest(lib, parentId, childId);
  if (reason) return reason;
  await appendEntry(db, lib, parentId, { child_collection_id: childId });
  return null;
}

/** Adds issues you already have to a list, placed and filed as the options say. Lines already in the list are skipped. */
export async function linkIssues(db: SQLiteDatabase, lib: Library, parentId: string, issueIds: string[], opts: AddOptions = {}) {
  const ids = issueIds.filter((id) => !(lib.children.get(parentId) ?? []).some((e) => e.child_issue_id === id));
  const via = opts.partOf && canSlice(lib, parentId, opts.partOf) ? opts.partOf : null;
  const next = placer(lib, parentId, opts.afterEntryId, ids.length);
  await db.withTransactionAsync(async () => {
    for (const id of ids) {
      const issue = lib.issues.get(id);
      if (!issue) continue;
      if (via) await insertInOrder(db, lib, via, id, issue.series_id, issue.number);
      if (opts.markRead && issue.status !== 'read') await markReadForAdd(db, issue);
      await appendEntry(db, lib, parentId, { child_issue_id: id, via_collection_id: via, optional: !!opts.allOptional || !!opts.optionalIds?.includes(id) }, next(issue.series_id, issue.number));
    }
  });
}

export interface ResolvedBlock {
  kind: BlockKind | null;
  title: string | null;
  lines: ResolvedLine[];
}

/**
 * Adds issues to a collection, block by block. A block named after a run or event ("run: Captain America
 * by Chip Zdarsky") also puts its issues into that run or event, creating it if needed, and links them here
 * as a slice of it, so the crisis keeps your reading order while the run stays whole. Ticked lines ("[x]")
 * are marked read; nothing is ever marked unread.
 */
export async function addIssueBlocks(db: SQLiteDatabase, lib: Library, parentId: string, blocks: ResolvedBlock[], publisher: string | null, opts: AddOptions = {}) {
  const parent = lib.collections.get(parentId);
  const count = blocks.reduce((n, b) => n + (b.kind === 'heading' ? 1 : b.lines.reduce((m, l) => m + l.numbers.length, 0)), 0);
  const next = placer(lib, parentId, opts.afterEntryId, count);
  const partOf = opts.partOf && canSlice(lib, parentId, opts.partOf) ? opts.partOf : null;
  await db.withTransactionAsync(async () => {
    const madeSeries = new Map<string, string>();
    const madeIssues = new Map<string, string>();
    for (const block of blocks) {
      if (block.kind === 'heading') {
        if (block.title) await appendEntry(db, lib, parentId, { heading: block.title }, next());
        continue;
      }
      let via: string | null = null;
      // Loose issues go into the run or event you picked; named parts ("run: …") keep their own.
      const chosen = !block.title || block.kind === 'issue' ? partOf : null;
      if ((block.kind === 'run' || block.kind === 'event') && block.title) {
        const name = block.title.toLowerCase();
        via = [...lib.collections.values()].find((c) => c.kind === block.kind && c.title.toLowerCase() === name)?.id ?? null;
        if (!via) {
          const c = collectionRow({ kind: block.kind, title: block.title, publisher: publisher ?? parent?.publisher ?? null });
          await putRow(db, 'collections', c);
          noted('collections', c.id);
          lib.collections.set(c.id, c);
          via = c.id;
        }
        // e.g. pasting "event:" blocks into an event: the issues just go in directly.
        if (!canSlice(lib, parentId, via)) via = null;
      }
      for (const line of block.lines) {
        const seriesKey = `${line.seriesTitle.toLowerCase()}|${line.volumeYear ?? ''}`;
        let seriesId = line.series?.id ?? madeSeries.get(seriesKey);
        if (!seriesId) {
          seriesId = newId();
          await putRow(db, 'series', { id: seriesId, title: line.seriesTitle, volume_year: line.volumeYear, publisher: line.publisher ?? publisher ?? parent?.publisher ?? null, format: parent?.format ?? currentFormat, cv_volume_id: line.cvVolumeId ?? null });
          noted('series', seriesId);
          madeSeries.set(seriesKey, seriesId);
        }
        for (let k = 0; k < line.numbers.length; k++) {
          const issueKey = `${seriesId}#${line.numbers[k]}`;
          let issueId = line.existing[k] ?? madeIssues.get(issueKey) ?? null;
          if (!issueId) {
            issueId = newId();
            const release = releaseFromNote(line.note);
            const d = line.details?.[k] ?? null;
            const on = release?.on ?? d?.release ?? null;
            const later = !!on && (on.length === 7 ? `${on}-01` : on) > todayKey();
            await putRow(db, 'issues', {
              id: issueId, series_id: seriesId, number: line.numbers[k], label: null, status: line.checked || opts.markRead ? 'read' : 'unread',
              completed_at: null, date_precision: 'unknown', rating: null, notes: release ? null : line.note, cover_path: d?.cover ?? null, pub_year: on ? Number(on.slice(0, 4)) : null,
              writers: d?.writers ?? null, artists: d?.artists ?? null, story_title: d?.story ?? null, cv_issue_id: d?.cvIssueId ?? null,
              upcoming: (!!release || later) && !line.checked && !opts.markRead, release_on: on,
              characters: seriesTags(lib, seriesId) ?? lib.collections.get(via ?? parentId)?.characters ?? parent?.characters ?? null,
            });
            madeIssues.set(issueKey, issueId);
            noted('issues', issueId);
          } else {
            // Already in the library: mark read if asked, and fill only what's blank (a chosen cover stays).
            const existing = lib.issues.get(issueId);
            const d = line.details?.[k];
            if (existing) {
              const patch: Partial<Issue> = {};
              if ((line.checked || opts.markRead) && existing.status !== 'read') Object.assign(patch, { status: 'read', upcoming: false });
              if (d?.cover && !existing.cover_path) patch.cover_path = d.cover;
              if (d?.writers && !existing.writers) patch.writers = d.writers;
              if (d?.artists && !existing.artists) patch.artists = d.artists;
              if (d?.story && !existing.story_title) patch.story_title = d.story;
              if (d?.cvIssueId && !existing.cv_issue_id) patch.cv_issue_id = d.cvIssueId;
              if (Object.keys(patch).length) {
                rec?.before.push(existing);
                await putRow(db, 'issues', { ...existing, ...patch });
              }
            }
          }
          if (via && !(lib.children.get(via) ?? []).some((e) => e.child_issue_id === issueId)) {
            await appendEntry(db, lib, via, { child_issue_id: issueId });
          } else if (chosen) {
            await insertInOrder(db, lib, chosen, issueId, seriesId, line.numbers[k]);
          }
          // Already in this list: leave that line where it is.
          if ((lib.children.get(parentId) ?? []).some((e) => e.child_issue_id === issueId)) continue;
          // "Ion #1–12 (optional)" in a pasted list: shown, but not counted.
          await appendEntry(db, lib, parentId, { child_issue_id: issueId, via_collection_id: via ?? chosen, optional: !!opts.allOptional || !!line.optional || /^optional\b/i.test(line.note ?? '') }, next(seriesId, line.numbers[k]));
        }
      }
    }
  });
}

/** Adds a plain list of parsed issues to a collection. */
export function addParsedIssues(db: SQLiteDatabase, lib: Library, parentId: string, lines: ResolvedLine[], publisher: string | null, opts: AddOptions = {}) {
  return addIssueBlocks(db, lib, parentId, [{ kind: null, title: null, lines }], publisher, opts);
}

export async function moveEntry(db: SQLiteDatabase, lib: Library, entryId: string, parentId: string, toIndex: number) {
  const list = (lib.children.get(parentId) ?? []).filter((e) => e.id !== entryId);
  const entry = lib.children.get(parentId)?.find((e) => e.id === entryId);
  if (!entry) return;
  const position = positionBetween(list[toIndex - 1]?.position ?? null, list[toIndex]?.position ?? null);
  await putRow(db, 'entries', { ...entry, position });
}

export async function removeEntry(db: SQLiteDatabase, entryId: string) {
  await softDelete(db, 'entries', entryId);
}

/** Deletes a collection and its links. Issues and inner collections stay unless they are used nowhere else and `withContents` is set. */
export async function deleteCollection(db: SQLiteDatabase, lib: Library, id: string, withContents: boolean) {
  await db.withTransactionAsync(() => removeCollection(db, lib, id, withContents));
}

async function removeCollection(db: SQLiteDatabase, lib: Library, id: string, withContents: boolean) {
  const children = lib.children.get(id) ?? [];
  for (const e of children) await softDelete(db, 'entries', e.id);
  for (const parent of lib.parents.get(id) ?? []) {
    for (const e of lib.children.get(parent) ?? []) if (e.child_collection_id === id) await softDelete(db, 'entries', e.id);
  }
  // Slices of it in a reading order stay as plain issue lines; its connections go with it.
  for (const holder of lib.slicedInto.get(id) ?? []) {
    for (const e of lib.children.get(holder) ?? []) if (e.via_collection_id === id) await putRow(db, 'entries', { ...e, via_collection_id: null });
  }
  for (const l of lib.links) if (l.from_collection_id === id || l.to_collection_id === id) await softDelete(db, 'links', l.id);
  const review = lib.reviews.get(id);
  if (review) await softDelete(db, 'reviews', review.id);
  await softDelete(db, 'collections', id);
  if (!withContents) return;
  for (const e of children) {
    const child = e.child_issue_id ?? e.child_collection_id!;
    if ((lib.parents.get(child) ?? []).length > 1) continue;
    if (e.child_issue_id) {
      await softDelete(db, 'issues', e.child_issue_id);
      const issueReview = lib.reviews.get(e.child_issue_id);
      if (issueReview) await softDelete(db, 'reviews', issueReview.id);
    }
    else await removeCollection(db, lib, child, true);
  }
}

export async function importFile(db: SQLiteDatabase, lib: Library, file: ExportFile) {
  const plan = planImport(lib, file, newId);
  await db.withTransactionAsync(async () => {
    for (const s of plan.series) await putRow(db, 'series', s);
    for (const i of [...plan.issues, ...plan.markRead]) await putRow(db, 'issues', i);
    const now = new Date().toISOString();
    for (const c of plan.collections) await putRow(db, 'collections', { ...c, created_at: c.created_at ?? now });
    for (const e of plan.entries) await putRow(db, 'entries', e);
    for (const l of plan.read_log) await putRow(db, 'read_log', l);
    for (const l of plan.links) await putRow(db, 'links', l);
    for (const r of plan.reviews) await putRow(db, 'reviews', r);
  });
  return plan;
}

export async function exportFile(db: SQLiteDatabase): Promise<ExportFile> {
  const { lib, readLog } = await loadSnapshot(db);
  return {
    format: 'darkhold-export', version: 1,
    series: [...lib.series.values()], issues: [...lib.issues.values()], collections: [...lib.collections.values()],
    entries: [...lib.children.values()].flat(), read_log: readLog, links: lib.links, reviews: [...lib.reviews.values()], exported_at: new Date().toISOString(),
  };
}

export async function isEmpty(db: SQLiteDatabase) {
  const counts = await Promise.all(TABLES.map((t) => db.getFirstAsync<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)));
  return counts.every((c) => (c?.n ?? 0) === 0);
}

/**
 * Changes a list's type. Types are labels, so anything can become anything; in a reading order the
 * app works out which run or event each issue belongs to by itself.
 */
export async function changeKind(db: SQLiteDatabase, lib: Library, id: string, kind: Kind) {
  const c = lib.collections.get(id);
  if (c && c.kind !== kind) await putRow(db, 'collections', { ...c, kind });
  return null;
}

/**
 * Marks lines of a crisis or run as a part of one run or event ("Part of…"), adding the issues to
 * that run or event if they aren't in it yet. viaId null makes them plain lines again.
 */
export async function setPartOf(db: SQLiteDatabase, lib: Library, parentId: string, entryIds: string[], viaId: string | null) {
  if (viaId && !canSlice(lib, parentId, viaId)) return 'That kind of collection can’t be a part of this one';
  const byId = new Map((lib.children.get(parentId) ?? []).map((e) => [e.id, e]));
  await db.withTransactionAsync(async () => {
    for (const id of entryIds) {
      const e = byId.get(id);
      if (!e?.child_issue_id) continue;
      await putRow(db, 'entries', { ...e, via_collection_id: viaId });
      if (viaId && !(lib.children.get(viaId) ?? []).some((x) => x.child_issue_id === e.child_issue_id)) {
        await appendEntry(db, lib, viaId, { child_issue_id: e.child_issue_id });
      }
    }
  });
  return null;
}

/** Renames a series or fixes its year, for every issue in it. Forgets its Comic Vine match. */
export async function updateSeries(db: SQLiteDatabase, lib: Library, seriesId: string, patch: Pick<Series, 'title' | 'volume_year'>) {
  const s = lib.series.get(seriesId);
  if (!s) return;
  await putRow(db, 'series', { ...s, ...patch, cv_volume_id: null });
  await db.runAsync('DELETE FROM meta WHERE key = ?', `cv:volume:${seriesId}`);
}

/**
 * Moves one issue to another series (found by title and year, or made), optionally with a new
 * number. Refuses when that series already has that number — the issue exists there already.
 * A Comic Vine cover from the old series is dropped so the right one can be found.
 */
export async function moveIssue(db: SQLiteDatabase, lib: Library, issueId: string, to: { title: string; volume_year: number | null; number: string }) {
  const issue = lib.issues.get(issueId);
  if (!issue) return 'Issue not found';
  const title = to.title.trim();
  const number = to.number.trim();
  if (!title || !number) return 'Give it a series name and a number';
  const old = lib.series.get(issue.series_id);
  let target = [...lib.series.values()].find((s) => s.title.toLowerCase() === title.toLowerCase() && (s.volume_year ?? null) === to.volume_year);
  const clash = target && [...lib.issues.values()].find((i) => i.series_id === target!.id && i.number === number && i.id !== issueId);
  if (clash) return `${title}${to.volume_year ? ` (${to.volume_year})` : ''} #${number} is already in your library`;
  await db.withTransactionAsync(async () => {
    if (!target) {
      target = { id: newId(), title, volume_year: to.volume_year, publisher: old?.publisher ?? null };
      await putRow(db, 'series', target);
    }
    const moved = target.id !== issue.series_id || number !== issue.number;
    await putRow(db, 'issues', { ...issue, series_id: target.id, number, cover_path: moved && issue.cover_path?.includes('comicvine') ? null : issue.cover_path });
  });
  return null;
}

/** Adds a chapter heading ("Phase 2 · The Incursions") to a list, at the end or just before a given line. */
export async function addHeading(db: SQLiteDatabase, lib: Library, parentId: string, heading: string, note: string | null, beforeEntryId?: string) {
  const list = lib.children.get(parentId) ?? [];
  const at = beforeEntryId ? list.findIndex((e) => e.id === beforeEntryId) : -1;
  if (at < 0) return appendEntry(db, lib, parentId, { heading, note });
  const position = positionBetween(list[at - 1]?.position ?? null, list[at].position);
  await putRow(db, 'entries', { id: newId(), parent_id: parentId, position, child_issue_id: null, child_collection_id: null, via_collection_id: null, heading, note });
}

/** Renames a chapter heading or changes its description. */
export async function updateHeading(db: SQLiteDatabase, lib: Library, parentId: string, entryId: string, heading: string, note: string | null) {
  const e = (lib.children.get(parentId) ?? []).find((x) => x.id === entryId);
  if (e) await putRow(db, 'entries', { ...e, heading, note });
}

/** Marks lines of a list optional (shown, not counted) or counted again. */
export async function setOptional(db: SQLiteDatabase, lib: Library, parentId: string, entryIds: string[], optional: boolean) {
  const byId = new Map((lib.children.get(parentId) ?? []).map((e) => [e.id, e]));
  await db.withTransactionAsync(async () => {
    for (const id of entryIds) {
      const e = byId.get(id);
      if (e && !!e.optional !== optional) await putRow(db, 'entries', { ...e, optional });
    }
  });
}

/** One end of a connection: a list or a single issue. */
export type LinkEnd = { collectionId: string } | { issueId: string };
const endCols = (side: 'from' | 'to', end: LinkEnd) =>
  'collectionId' in end ? { [`${side}_collection_id`]: end.collectionId, [`${side}_issue_id`]: null } : { [`${side}_collection_id`]: null, [`${side}_issue_id`]: end.issueId };

/** Connects two lists or issues: from follows to, from has to as background, or from is a tie-in of to. */
export async function addLink(db: SQLiteDatabase, kind: LinkKind, from: LinkEnd, to: LinkEnd, note: string | null) {
  const row = { id: newId(), kind, ...endCols('from', from), ...endCols('to', to), note } as Link;
  if ((row.from_collection_id && row.from_collection_id === row.to_collection_id) || (row.from_issue_id && row.from_issue_id === row.to_issue_id)) {
    return 'It can’t be connected to itself';
  }
  await putRow(db, 'links', row);
  return null;
}

export async function removeLink(db: SQLiteDatabase, linkId: string) {
  await softDelete(db, 'links', linkId);
}

/**
 * Merges one series into another: every issue moves over, and where both have the same number the two
 * become one issue (read if either was read), with every list, history line and connection pointing at it.
 */
export async function mergeSeries(db: SQLiteDatabase, lib: Library, fromId: string, intoId: string) {
  const from = lib.series.get(fromId);
  const into = lib.series.get(intoId);
  if (!from || !into || fromId === intoId) return 'Pick another series';
  const byNumber = new Map([...lib.issues.values()].filter((i) => i.series_id === intoId && i.number != null).map((i) => [i.number!, i]));
  let combined = 0;
  await db.withTransactionAsync(async () => {
    for (const issue of [...lib.issues.values()].filter((i) => i.series_id === fromId)) {
      const keep = issue.number != null ? byNumber.get(issue.number) : undefined;
      if (!keep) {
        await putRow(db, 'issues', { ...issue, series_id: intoId });
        continue;
      }
      combined++;
      const read = keep.status === 'read' || issue.status === 'read';
      await putRow(db, 'issues', {
        ...keep,
        status: read ? 'read' : keep.status === 'reading' || issue.status === 'reading' ? 'reading' : 'unread',
        completed_at: keep.completed_at ?? issue.completed_at,
        date_precision: keep.completed_at ? keep.date_precision : issue.date_precision,
        rating: keep.rating ?? issue.rating, notes: keep.notes ?? issue.notes, cover_path: keep.cover_path ?? issue.cover_path,
        story_title: keep.story_title ?? issue.story_title, writers: keep.writers ?? issue.writers, artists: keep.artists ?? issue.artists,
        cover_date: keep.cover_date ?? issue.cover_date, cv_issue_id: keep.cv_issue_id ?? issue.cv_issue_id,
        characters: keep.characters ?? issue.characters,
      });
      // A review of the duplicate moves over, unless the kept issue has its own.
      const dupReview = lib.reviews.get(issue.id);
      if (dupReview && !lib.reviews.has(keep.id)) await putRow(db, 'reviews', { ...dupReview, issue_id: keep.id });
      // Lines that held the duplicate now hold the kept issue; a list that had both keeps one line.
      for (const parentId of lib.parents.get(issue.id) ?? []) {
        const list = lib.children.get(parentId) ?? [];
        const hasKeep = list.some((e) => e.child_issue_id === keep.id);
        for (const e of list.filter((x) => x.child_issue_id === issue.id)) {
          if (hasKeep) await softDelete(db, 'entries', e.id);
          else await putRow(db, 'entries', { ...e, child_issue_id: keep.id });
        }
      }
      await db.runAsync('UPDATE read_log SET issue_id = ?, updated_at = ?, dirty = 1 WHERE issue_id = ? AND deleted_at IS NULL', keep.id, new Date().toISOString(), issue.id);
      // Its history lines aren't known by id here.
      touchAll();
      for (const l of lib.links) {
        if (l.from_issue_id === issue.id) await putRow(db, 'links', { ...l, from_issue_id: keep.id });
        if (l.to_issue_id === issue.id) await putRow(db, 'links', { ...l, to_issue_id: keep.id });
      }
      await softDelete(db, 'issues', issue.id);
    }
    await putRow(db, 'series', { ...into, volume_year: into.volume_year ?? from.volume_year, publisher: into.publisher ?? from.publisher, cv_volume_id: into.cv_volume_id ?? from.cv_volume_id ?? null });
    await softDelete(db, 'series', fromId);
  });
  return { combined };
}

/** "not out yet", "coming 2027-02", "out 2027-02-10" in a pasted line's brackets → not out yet, with the date if there is one. */
export function releaseFromNote(note: string | null): { on: string | null } | null {
  if (!note || !/^(not out yet|coming|out|upcoming|unreleased)\b/i.test(note.trim())) return null;
  const date = note.match(/\b(\d{4}-\d{2}(?:-\d{2})?)\b/);
  return { on: date ? date[1] : null };
}

/** Marks an issue as not out yet (with an optional day or month), or as out. */
export async function setRelease(db: SQLiteDatabase, lib: Library, issueId: string, upcoming: boolean, releaseOn: string | null) {
  const issue = lib.issues.get(issueId);
  if (issue) await putRow(db, 'issues', { ...issue, upcoming, release_on: upcoming ? releaseOn : null });
}

/** Saves your review of a list or an issue: replaces the one you had, keeping the day you first wrote it. */
export async function saveReview(
  db: SQLiteDatabase,
  lib: Library,
  target: { collection_id?: string | null; issue_id?: string | null },
  fields: { verdict: Verdict; score: number | null; body: string | null; moods?: string | null; pace?: Review['pace'] },
) {
  const key = target.collection_id ?? target.issue_id;
  if (!key) return;
  const had = lib.reviews.get(key);
  await putRow(db, 'reviews', {
    id: had?.id ?? newId(),
    collection_id: target.collection_id ?? null,
    issue_id: target.collection_id ? null : (target.issue_id ?? null),
    verdict: fields.verdict,
    score: fields.score,
    body: fields.body?.trim() || null,
    reviewed_on: had?.reviewed_on ?? today(),
    moods: fields.moods === undefined ? (had?.moods ?? null) : fields.moods,
    pace: fields.pace === undefined ? (had?.pace ?? null) : fields.pace,
  });
}

export async function deleteReview(db: SQLiteDatabase, lib: Library, key: string) {
  const had = lib.reviews.get(key);
  if (had) await softDelete(db, 'reviews', had.id);
}

/** Logs reading an issue again on a day (today by default). The first read stays as it is. */
export async function logReread(db: SQLiteDatabase, issueId: string, day = today()) {
  await putRow(db, 'read_log', { id: newId(), issue_id: issueId, read_on: day, date_precision: 'day', rating: null, note: null, reread: true });
}

export async function removeReread(db: SQLiteDatabase, logId: string) {
  await softDelete(db, 'read_log', logId);
}

/** Starts reading a finished list again: it goes back to Continue reading with its own progress from today. */
export async function startReread(db: SQLiteDatabase, lib: Library, id: string) {
  await updateCollection(db, lib, id, { reread_since: today(), reading_now: true, on_hold: false });
}

export async function stopReread(db: SQLiteDatabase, lib: Library, id: string) {
  await updateCollection(db, lib, id, { reread_since: null, reading_now: false });
}

/**
 * Ticks an issue in a list you're rereading: logs (or takes back) today's reread. When the last issue
 * is read again, the reread is done and the list is finished once more.
 */
export async function toggleRereadInList(db: SQLiteDatabase, lib: Library, collectionId: string, issueId: string) {
  const since = lib.collections.get(collectionId)?.reread_since;
  if (!since) return;
  const done = (lib.rereads.get(issueId) ?? []).filter((r) => r.day >= since);
  await db.withTransactionAsync(async () => {
    if (done.length) {
      for (const r of done) await softDelete(db, 'read_log', r.id);
      return;
    }
    await logReread(db, issueId);
    const counted = [...new Set(walk(lib, collectionId).filter((s) => !s.optional).map((s) => s.issueId))];
    const left = counted.filter((iid) => iid !== issueId && !(lib.rereads.get(iid) ?? []).some((r) => r.day >= since));
    if (!left.length) await updateCollection(db, lib, collectionId, { reread_since: null, reading_now: false });
  });
}
