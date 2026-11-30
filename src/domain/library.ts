import { titleFor } from './modes';
import type { Collection, CollectionStatus, Entry, Issue, Kind, Link, LinkKind, PageLog, PageNote, ReadLog, Review, Series } from './types';

/** Types whose lines show which run or event each issue belongs to, worked out automatically. */
export const READING_KINDS: Kind[] = ['crisis', 'era'];
/** When an issue sits in several lists, the one a reading order shows it as part of: the most specific story first. */
const PART_OF_RANK: Kind[] = ['event', 'arc', 'run'];

/** An in-memory snapshot of everything, indexed for the tree walks below. */
export interface Library {
  series: Map<string, Series>;
  issues: Map<string, Issue>;
  collections: Map<string, Collection>;
  /** Children of each collection, sorted by position. */
  children: Map<string, Entry[]>;
  /** Collections each collection or issue sits inside. */
  parents: Map<string, string[]>;
  /** For a run or event: the collections that hold slices of it (a crisis reading order). */
  slicedInto: Map<string, string[]>;
  /** Connections between lists and issues that aren't "inside" (follows, background, tie-in). */
  links: Link[];
  /** Your review of each list or issue, by the list's or issue's id. */
  reviews: Map<string, Review>;
  /** Each issue's rereads (history lines after the first read), oldest first. */
  rereads: Map<string, { id: string; day: string }[]>;
  /** Books: the page you reached each day, by book, oldest first. */
  pageLog: Map<string, PageLog[]>;
  /** Books: notes on pages, by book, in page order. */
  pageNotes: Map<string, PageNote[]>;
}

export function buildLibrary(rows: {
  series: Series[];
  issues: Issue[];
  collections: Collection[];
  entries: Entry[];
  links?: Link[];
  reviews?: Review[];
  readLog?: ReadLog[];
  pageLog?: PageLog[];
  pageNotes?: PageNote[];
}): Library {
  const pageLog = new Map<string, PageLog[]>();
  for (const l of rows.pageLog ?? []) pageLog.set(l.collection_id, [...(pageLog.get(l.collection_id) ?? []), { ...l, page: Number(l.page) }]);
  for (const list of pageLog.values()) list.sort((a, b) => a.read_on.localeCompare(b.read_on) || a.page - b.page);
  const pageNotes = new Map<string, PageNote[]>();
  for (const n of rows.pageNotes ?? []) pageNotes.set(n.collection_id, [...(pageNotes.get(n.collection_id) ?? []), { ...n, starred: !!n.starred }]);
  for (const list of pageNotes.values()) list.sort((a, b) => (a.page ?? Infinity) - (b.page ?? Infinity) || (a.created_at ?? '').localeCompare(b.created_at ?? ''));
  const rereads = new Map<string, { id: string; day: string }[]>();
  for (const l of rows.readLog ?? []) {
    if (!l.reread || !l.read_on) continue;
    const list = rereads.get(l.issue_id) ?? [];
    list.push({ id: l.id, day: l.read_on });
    rereads.set(l.issue_id, list);
  }
  for (const list of rereads.values()) list.sort((a, b) => a.day.localeCompare(b.day));
  const reviews = new Map<string, Review>();
  // One review per list or issue; if two ever exist, the later day wins.
  for (const r of rows.reviews ?? []) {
    const key = r.collection_id ?? r.issue_id;
    if (!key) continue;
    const had = reviews.get(key);
    if (!had || (r.reviewed_on ?? '') >= (had.reviewed_on ?? '')) reviews.set(key, { ...r, score: r.score == null ? null : Number(r.score) });
  }
  const children = new Map<string, Entry[]>();
  const parents = new Map<string, string[]>();
  const slicedInto = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) => {
    const list = map.get(key) ?? [];
    if (!list.includes(value)) map.set(key, [...list, value]);
  };
  const collections = new Map(rows.collections.map((c) => [c.id, c]));
  const all: Entry[] = [];
  for (const raw of rows.entries) {
    const e: Entry = { ...raw, via_collection_id: raw.via_collection_id ?? null, optional: !!raw.optional };
    all.push(e);
    const list = children.get(e.parent_id) ?? [];
    list.push(e);
    children.set(e.parent_id, list);
    const child = e.child_issue_id ?? e.child_collection_id;
    if (child) add(parents, child, e.parent_id);
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position);
  // "Part of": a pinned list wins; in a reading order, otherwise the event or run the issue is in.
  for (const e of all) {
    const pinned = e.via_collection_id && e.via_collection_id !== e.parent_id && collections.has(e.via_collection_id) ? e.via_collection_id : null;
    e.part_of = pinned ?? (e.child_issue_id ? homeFor(collections, parents, e.parent_id, e.child_issue_id) : null);
    if (e.part_of) add(slicedInto, e.part_of, e.parent_id);
  }
  return {
    series: new Map(rows.series.map((s) => [s.id, s])),
    issues: new Map(rows.issues.map((i) => [i.id, i])),
    collections,
    children,
    parents,
    slicedInto,
    links: rows.links ?? [],
    reviews,
    rereads,
    pageLog,
    pageNotes,
  };
}

/** In a reading order: the event (else arc, else run) an issue line belongs to, or null. */
function homeFor(collections: Map<string, Collection>, parents: Map<string, string[]>, parentId: string, issueId: string): string | null {
  const parent = collections.get(parentId);
  if (!parent || !READING_KINDS.includes(parent.kind)) return null;
  const homes = (parents.get(issueId) ?? []).filter((p) => p !== parentId && collections.has(p));
  for (const kind of PART_OF_RANK) {
    const hit = homes.find((p) => collections.get(p)!.kind === kind);
    if (hit) return hit;
  }
  return null;
}

/** True when a collection sits inside another one, whole or as slices. */
export function isNested(lib: Library, id: string): boolean {
  return (lib.parents.get(id) ?? []).length > 0 || (lib.slicedInto.get(id) ?? []).length > 0;
}

/** One issue in reading order, with the collections that lead to it (outermost first). */
export interface Step {
  issueId: string;
  path: string[];
  /** The run or event this issue is a slice of, when it sits in a crisis reading order. */
  via: string | null;
  /** On an optional line (or inside one): shown, skipped by Next up, counted only once you've read it. */
  optional: boolean;
  /** Not out yet: shown, skipped by Next up, left out of the counts. */
  upcoming: boolean;
}

/** Whether a step counts toward a list's numbers: every required issue, plus optional ones you've read. */
export const counts = (lib: Library, s: Step, read = (id: string) => lib.issues.get(id)?.status === 'read') => !s.optional || read(s.issueId);

/** Every issue under a collection in reading order. An issue linked twice appears twice. */
export function walk(lib: Library, rootId: string): Step[] {
  const out: Step[] = [];
  const onPath = new Set<string>();
  const visit = (id: string, path: string[], optional: boolean) => {
    if (onPath.has(id)) return;
    onPath.add(id);
    const here = [...path, id];
    for (const e of lib.children.get(id) ?? []) {
      if (e.child_issue_id) {
        const issue = lib.issues.get(e.child_issue_id);
        if (issue) out.push({ issueId: e.child_issue_id, path: here, via: e.part_of ?? null, optional: optional || !!e.optional, upcoming: notOutYet(issue) });
      } else if (e.child_collection_id && lib.collections.has(e.child_collection_id)) {
        visit(e.child_collection_id, here, optional || !!e.optional);
      }
    }
    onPath.delete(id);
  };
  visit(rootId, [], false);
  return out;
}

export interface Progress {
  read: number;
  total: number;
  left: number;
  /** Issues in the list that aren't out yet; not in total or left. */
  upcoming: number;
}

/** Today as "YYYY-MM-DD", local time. */
export function todayKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * True while an announced issue can't be read yet. It stops being "not out yet" by itself once its
 * release day (or the first of its release month) has come, or once it's read or being read.
 */
export function notOutYet(issue: Issue, today = todayKey()): boolean {
  if (!issue.upcoming || issue.status !== 'unread') return false;
  if (!issue.release_on) return true;
  const day = issue.release_on.length === 7 ? `${issue.release_on}-01` : issue.release_on;
  return day > today;
}

/**
 * Counts each issue once, however many times it is linked inside the collection. Optional issues count
 * only once read: 10 of 20 read plus 1 optional read is 11 of 21.
 */
export function progress(lib: Library, rootId: string): Progress {
  const seen = new Set<string>();
  const later = new Set<string>();
  let read = 0;
  for (const s of walk(lib, rootId)) {
    if (!counts(lib, s) || seen.has(s.issueId) || later.has(s.issueId)) continue;
    if (s.upcoming) {
      later.add(s.issueId);
      continue;
    }
    seen.add(s.issueId);
    if (lib.issues.get(s.issueId)!.status === 'read') read++;
  }
  return { read, total: seen.size, left: seen.size - read, upcoming: later.size };
}

/** Where to pick up: an issue marked "currently reading" wins, else the first unread one in order. Optional lines are skipped. */
export function nextUp(lib: Library, rootId: string): Step | null {
  const steps = walk(lib, rootId).filter((s) => !s.optional && !s.upcoming);
  // Rereading a finished list: the first issue not read again since the reread started.
  const since = lib.collections.get(rootId)?.reread_since;
  if (since) return steps.find((s) => !rereadSince(lib, s.issueId, since)) ?? null;
  return (
    steps.find((s) => lib.issues.get(s.issueId)!.status === 'reading') ??
    steps.find((s) => lib.issues.get(s.issueId)!.status === 'unread') ??
    null
  );
}

/** The most recently dated read issue; without dates, the last read one in order. */
export function lastRead(lib: Library, rootId: string): Step | null {
  let best: Step | null = null;
  let bestDate = '';
  for (const s of walk(lib, rootId)) {
    const issue = lib.issues.get(s.issueId)!;
    if (issue.status !== 'read') continue;
    const date = issue.completed_at ?? '';
    if (date >= bestDate) {
      best = s;
      bestDate = date;
    }
  }
  return best;
}

/** True when some collection inside this one has no issues yet, e.g. a crisis part still to be filled in. */
export function hasEmptyPart(lib: Library, id: string): boolean {
  return (lib.children.get(id) ?? []).some(
    (e) => e.child_collection_id != null && (progress(lib, e.child_collection_id).total === 0 || hasEmptyPart(lib, e.child_collection_id)),
  );
}

export function collectionStatus(lib: Library, id: string): CollectionStatus {
  const c = lib.collections.get(id);
  // A finished list you're reading again counts as Reading until the reread is done.
  if (c?.reread_since && !c.on_hold) return 'reading';
  const p = progress(lib, id);
  if (p.total > 0 && p.read === p.total && p.upcoming === 0 && !hasEmptyPart(lib, id)) return 'completed';
  if (c?.on_hold) return 'on_hold';
  // Only lists you switched to "Reading now" are active. Issues read elsewhere (in an event, say) still
  // tick off here, but they don't start the list.
  if (c?.reading_now) return 'reading';
  // You choose Reading and On hold yourself. Everything else waits on Plan to read, even if a few of its
  // issues are read already because they were part of something else.
  return 'planned';
}


/** Why a list can't go inside another, or null if it can: any list can hold any other, but never itself. Mirrors the database trigger. */
export function cannotNest(lib: Library, parentId: string, childId: string): string | null {
  const parent = lib.collections.get(parentId);
  const child = lib.collections.get(childId);
  if (!parent || !child) return 'Not found';
  const stack = [childId];
  const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!;
    if (id === parentId) return 'That would put a list inside itself';
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of lib.children.get(id) ?? []) if (e.child_collection_id) stack.push(e.child_collection_id);
  }
  return null;
}

/** Whether lines of one list can be shown as part of another: any two different lists. */
export function canSlice(lib: Library, parentId: string, viaId: string): boolean {
  return lib.collections.has(parentId) && lib.collections.has(viaId) && parentId !== viaId;
}

/** Collections being read that aren't already inside (or sliced into) another collection being read. */
export function activeRoots(lib: Library): string[] {
  return rootsWithStatus(lib, 'reading');
}

/** Lists with a status that aren't already inside (or sliced into) another list with that status: the ones to show on Home. */
export function rootsWithStatus(lib: Library, status: CollectionStatus): string[] {
  const reading = new Set([...lib.collections.keys()].filter((id) => collectionStatus(lib, id) === status));
  const covered = new Set<string>();
  for (const id of reading) {
    for (const s of walk(lib, id)) {
      s.path.slice(1).forEach((p) => covered.add(p));
      if (s.via) covered.add(s.via);
    }
  }
  // A list that only has its status because of what's in it (no switch, hold or Plan to read of its own)
  // isn't shown on its own when it sits inside another list, like a run inside a reading order.
  const own = (id: string) => {
    const c = lib.collections.get(id)!;
    return status === 'reading' ? !!c.reading_now : status === 'on_hold' ? !!c.on_hold : status === 'planned' ? !!c.planned : true;
  };
  return [...reading].filter((id) => !covered.has(id) && (own(id) || !isNested(lib, id)));
}

export interface Stats {
  issuesRead: number;
  issuesLeft: number;
  reading: number;
  completed: number;
}

/** Home screen totals. Every number counts an issue once, wherever it is linked. */
export function stats(lib: Library): Stats {
  const roots = activeRoots(lib);
  const left = new Set<string>();
  for (const id of roots) {
    for (const s of walk(lib, id)) if (!s.optional && !s.upcoming && lib.issues.get(s.issueId)!.status !== 'read') left.add(s.issueId);
  }
  let completed = 0;
  for (const id of lib.collections.keys()) if (collectionStatus(lib, id) === 'completed') completed++;
  return {
    issuesRead: [...lib.issues.values()].filter((i) => i.status === 'read').length,
    issuesLeft: left.size,
    reading: roots.length,
    completed,
  };
}

export function issueTitle(lib: Library, issueId: string): string {
  const issue = lib.issues.get(issueId);
  if (!issue) return '';
  const series = lib.series.get(issue.series_id);
  const name = series ? series.title : 'Unknown series';
  // A book read by page is one "Whole book" line: it goes by the book's title alone.
  if (issue.number == null) return issue.label && issue.label !== 'Whole book' ? (series?.format === 'book' ? `${name} · ${issue.label}` : issue.label) : name;
  return titleFor(name, series?.format ?? 'comic', issue.number);
}

/** A position that sorts between two neighbours, so reordering touches one row. */
export function positionBetween(before: number | null, after: number | null): number {
  if (before == null && after == null) return 1024;
  if (before == null) return after! - 1024;
  if (after == null) return before + 1024;
  return (before + after) / 2;
}

/** One movable piece of a collection's list: an inner run/event, one issue, or a slice block of a run/event. */
export interface Unit {
  key: string;
  entryIds: string[];
  kind: 'collection' | 'issue' | 'slice' | 'heading';
  /** The inner collection, or the run/event a slice belongs to. */
  collectionId: string | null;
}

/** Splits a collection's lines into the pieces "Edit order" moves around. Consecutive slices of one run stay together. */
export function entryUnits(lib: Library, parentId: string): Unit[] {
  const entries = lib.children.get(parentId) ?? [];
  const units: Unit[] = [];
  for (const e of entries) {
    if (e.heading) {
      units.push({ key: e.id, entryIds: [e.id], kind: 'heading', collectionId: null });
      continue;
    }
    const via = e.part_of ?? null;
    const last = units[units.length - 1];
    if (via && last?.kind === 'slice' && last.collectionId === via) {
      last.entryIds.push(e.id);
    } else if (via) {
      units.push({ key: e.id, entryIds: [e.id], kind: 'slice', collectionId: via });
    } else if (e.child_collection_id) {
      units.push({ key: e.id, entryIds: [e.id], kind: 'collection', collectionId: e.child_collection_id });
    } else {
      units.push({ key: e.id, entryIds: [e.id], kind: 'issue', collectionId: null });
    }
  }
  return units;
}

/** The entry ids in order after moving one unit to a new index. */
export function moveUnit(units: Unit[], from: number, to: number): string[] {
  const next = [...units];
  const [moved] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, moved);
  return next.flatMap((u) => u.entryIds);
}

/**
 * The entry ids in order after moving several pieces (by index) so they sit together, in their
 * current order, just before position `slot` (units.length = at the end).
 */
export function moveUnits(units: Unit[], picked: number[], slot: number): string[] {
  const chosen = new Set(picked);
  const moving = units.filter((_, i) => chosen.has(i));
  const rest = units.filter((_, i) => !chosen.has(i));
  const before = picked.filter((i) => i < slot).length;
  const at = Math.max(0, Math.min(slot - before, rest.length));
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)].flatMap((u) => u.entryIds);
}

/**
 * How far along a card of consecutive issues is. An optional issue counts once read; a card that's all optional
 * counts everything. A mostly optional card (an optional event with a tie-in or two added as essential) counts
 * everything too once you've read one of its optional issues, so it isn't done while the rest of the event is
 * unread. Issues not out yet don't count.
 */
export function blockCount(lib: Library, entries: Entry[]): { read: number; total: number } {
  const isRead = (e: Entry) => lib.issues.get(e.child_issue_id!)?.status === 'read';
  const out = entries.filter((e) => {
    const issue = lib.issues.get(e.child_issue_id ?? '');
    return issue && !notOutYet(issue);
  });
  const optional = out.filter((e) => e.optional);
  const all = optional.length === out.length || (optional.length > out.length / 2 && optional.some(isRead));
  const counted = all ? out : out.filter((e) => !e.optional || isRead(e));
  return { read: counted.filter(isRead).length, total: counted.length };
}

/**
 * New positions that put a list's lines in this order, moving as few as possible: the longest run already in
 * order stays put and the rest slot in between. Only when there's no room left between two is it all renumbered.
 */
export function planPositions(lines: { id: string; position: number }[], orderedIds: string[]): Map<string, number> {
  const at = new Map(lines.map((e) => [e.id, e.position]));
  const ids = orderedIds.filter((id) => at.has(id));
  const pos = ids.map((id) => at.get(id)!);
  // Longest strictly rising run of positions (patience sorting): those lines keep theirs.
  const tails: number[] = [];
  const before: number[] = [];
  for (let k = 0; k < pos.length; k++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pos[tails[mid]] < pos[k]) lo = mid + 1;
      else hi = mid;
    }
    before[k] = lo ? tails[lo - 1] : -1;
    tails[lo] = k;
  }
  const stay = new Set<number>();
  for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = before[k]) stay.add(k);
  const out = new Map<string, number>();
  for (let k = 0; k < ids.length; ) {
    if (stay.has(k)) {
      k++;
      continue;
    }
    let end = k;
    while (end < ids.length && !stay.has(end)) end++;
    const low = k > 0 ? pos[k - 1] : null;
    const high = end < ids.length ? pos[end] : null;
    const n = end - k;
    const step = low == null || high == null ? 1024 : (high - low) / (n + 1);
    const from = low != null ? low : high != null ? high - 1024 * (n + 1) : 0;
    if (step < 0.0001) return new Map(ids.map((id, j) => [id, (j + 1) * 1024] as const).filter(([id, p]) => at.get(id) !== p));
    for (let j = 0; j < n; j++) out.set(ids[k + j], from + step * (j + 1));
    k = end;
  }
  return out;
}

/**
 * The line ids in order after moving `ids` (kept in their order) so they sit just before line `beforeId`
 * (null = at the end). `beforeId` must not be one of the moved lines.
 */
export function moveLines(order: string[], ids: string[], beforeId: string | null): string[] {
  const moving = new Set(ids);
  const rest = order.filter((id) => !moving.has(id));
  const block = order.filter((id) => moving.has(id));
  const found = beforeId == null ? -1 : rest.indexOf(beforeId);
  const at = found < 0 ? rest.length : found;
  return [...rest.slice(0, at), ...block, ...rest.slice(at)];
}

/** One card or line as the list shows it: the lines it holds, and whether it's a chapter heading. */
export interface Piece {
  ids: string[];
  heading: boolean;
}

/** A chapter's lines: its heading and everything up to the next heading. */
export function sectionLines(pieces: Piece[], k: number): string[] {
  let end = k + 1;
  while (end < pieces.length && !pieces[end].heading) end++;
  return pieces.slice(k, end).flatMap((p) => p.ids);
}

/**
 * Where the ↑ and ↓ buttons send piece `k`: the line it goes just before (null = the end), or undefined
 * when it can't go that way. A card steps past one neighbour; next to a heading it crosses into the
 * chapter above or below. A heading moves its whole chapter past the chapter above or below.
 */
export function stepTargets(pieces: Piece[], k: number): { up: string | null | undefined; down: string | null | undefined } {
  const first = (i: number) => (i < pieces.length ? pieces[i].ids[0] : null);
  if (pieces[k].heading) {
    let prev = k - 1;
    while (prev >= 0 && !pieces[prev].heading) prev--;
    let next = k + 1;
    while (next < pieces.length && !pieces[next].heading) next++;
    let after = next + 1;
    while (after < pieces.length && !pieces[after].heading) after++;
    return { up: prev >= 0 ? pieces[prev].ids[0] : undefined, down: next < pieces.length ? first(after) : undefined };
  }
  return {
    up: k > 0 ? pieces[k - 1].ids[0] : undefined,
    down: k < pieces.length - 1 ? first(k + 2) : undefined,
  };
}

/**
 * The picture for one issue line. A book read by page keeps its cover on the book, not on its single
 * "Whole book" line, so that line shows its book's cover: History and Recently read then match the Library.
 */
export function issueCover(lib: Library, issueId: string): string | null {
  const issue = lib.issues.get(issueId);
  if (!issue) return null;
  if (lib.series.get(issue.series_id)?.format === 'book') {
    for (const p of lib.parents.get(issueId) ?? []) {
      const c = lib.collections.get(p);
      if (c && c.kind !== 'crisis' && c.cover_path) return c.cover_path;
    }
  }
  return issue.cover_path;
}

/** A collection's cover: its own, else the first issue in reading order that has one. */
export function coverFor(lib: Library, collectionId: string): string | null {
  const c = lib.collections.get(collectionId);
  if (c?.cover_path) return c.cover_path;
  // A reading order builds to its finale, so it wears its last event's cover (Secret Wars, Armageddon…).
  if (c && READING_KINDS.includes(c.kind)) {
    const entries = lib.children.get(collectionId) ?? [];
    for (let k = entries.length - 1; k >= 0; k--) {
      const target = lib.collections.get(entries[k].child_collection_id ?? entries[k].part_of ?? '');
      if (target?.kind !== 'event') continue;
      const cover = coverFor(lib, target.id);
      if (cover) return cover;
      break;
    }
  }
  for (const s of walk(lib, collectionId)) {
    const cover = lib.issues.get(s.issueId)?.cover_path;
    if (cover) return cover;
  }
  // Books keep their cover on the book, not its one line: a book series wears its first book's cover.
  for (const e of lib.children.get(collectionId) ?? []) {
    const cover = e.child_collection_id && lib.collections.has(e.child_collection_id) ? coverFor(lib, e.child_collection_id) : null;
    if (cover) return cover;
  }
  return null;
}

/** Progress of each chapter heading's section: the lines after it, up to the next heading. */
export function headingSections(lib: Library, parentId: string): Map<string, { read: number; total: number; issueIds: Set<string> }> {
  const out = new Map<string, { read: number; total: number; issueIds: Set<string> }>();
  let current: { read: number; total: number; issueIds: Set<string> } | null = null;
  for (const e of lib.children.get(parentId) ?? []) {
    if (e.heading) {
      current = { read: 0, total: 0, issueIds: new Set() };
      out.set(e.id, current);
      continue;
    }
    if (!current) continue;
    // Same rule as progress(): optional issues (on this line or inside a nested list) count once read.
    const steps: Step[] = e.child_issue_id
      ? [{ issueId: e.child_issue_id, path: [], via: null, optional: !!e.optional, upcoming: false }]
      : e.child_collection_id
        ? walk(lib, e.child_collection_id).map((s) => ({ ...s, optional: s.optional || !!e.optional }))
        : [];
    for (const s of steps) {
      const id = s.issueId;
      if (!counts(lib, s) || current.issueIds.has(id) || !lib.issues.has(id) || notOutYet(lib.issues.get(id)!)) continue;
      current.issueIds.add(id);
      current.total++;
      if (lib.issues.get(id)!.status === 'read') current.read++;
    }
  }
  return out;
}

export interface Connection {
  link: Link;
  /** The other end, as a list or an issue. */
  collectionId: string | null;
  issueId: string | null;
}

/** What a connection reads as, seen from this side. */
export type ConnectionGroup = 'before' | 'next' | 'background' | 'background_for' | 'tie_in_of' | 'tie_ins';

export const CONNECTION_TITLE: Record<ConnectionGroup, string> = {
  before: 'Before this',
  next: 'What’s next',
  background: 'Background',
  background_for: 'Background for',
  tie_in_of: 'Tie-in of',
  tie_ins: 'Tie-ins',
};

const GROUP_OF: Record<LinkKind, [ConnectionGroup, ConnectionGroup]> = {
  follows: ['before', 'next'],
  background: ['background', 'background_for'],
  tie_in: ['tie_in_of', 'tie_ins'],
};

/** A list's or issue's connections, grouped as they read from its side ("Before this: Armageddon"). */
export function connections(lib: Library, end: { collectionId?: string; issueId?: string }): Map<ConnectionGroup, Connection[]> {
  const out = new Map<ConnectionGroup, Connection[]>();
  const push = (g: ConnectionGroup, c: Connection) => out.set(g, [...(out.get(g) ?? []), c]);
  const exists = (collectionId: string | null, issueId: string | null) => (collectionId ? lib.collections.has(collectionId) : !!issueId && lib.issues.has(issueId));
  for (const link of lib.links) {
    const [mine, theirs] = GROUP_OF[link.kind];
    const isFrom = end.collectionId ? link.from_collection_id === end.collectionId : !!end.issueId && link.from_issue_id === end.issueId;
    const isTo = end.collectionId ? link.to_collection_id === end.collectionId : !!end.issueId && link.to_issue_id === end.issueId;
    if (isFrom && exists(link.to_collection_id, link.to_issue_id)) push(mine, { link, collectionId: link.to_collection_id, issueId: link.to_issue_id });
    if (isTo && exists(link.from_collection_id, link.from_issue_id)) push(theirs, { link, collectionId: link.from_collection_id, issueId: link.from_issue_id });
  }
  return out;
}

/** True when the issue was reread on or after this day. */
export const rereadSince = (lib: Library, issueId: string, since: string) => (lib.rereads.get(issueId) ?? []).some((r) => r.day >= since);

/** How many times an issue has been read: the first read plus every reread. */
export const timesRead = (lib: Library, issueId: string) => (lib.issues.get(issueId)?.status === 'read' ? 1 : 0) + (lib.rereads.get(issueId)?.length ?? 0);

/**
 * The progress to show for a list: normally its read count, but while you're rereading it, how many of
 * its issues you've read again since the reread started.
 */
export function shownProgress(lib: Library, id: string): Progress {
  const p = progress(lib, id);
  const since = lib.collections.get(id)?.reread_since;
  if (!since) return p;
  // This time through, an optional issue counts once you've read it again.
  const again = (iid: string) => rereadSince(lib, iid, since);
  const counted = [...new Set(walk(lib, id).filter((s) => counts(lib, s, again)).map((s) => s.issueId))];
  const read = counted.filter(again).length;
  return { ...p, read, left: counted.length - read, total: counted.length };
}

/** Which reread of a list this is: 2 for the second time through. */
export function rereadNumber(lib: Library, id: string): number {
  const since = lib.collections.get(id)?.reread_since;
  if (!since) return 0;
  const counted = [...new Set(walk(lib, id).filter((s) => !s.optional).map((s) => s.issueId))];
  // Times through before this one = the fewest earlier rereads of any issue, plus the first read.
  const before = Math.min(...counted.map((iid) => (lib.rereads.get(iid) ?? []).filter((r) => r.day < since).length));
  return (Number.isFinite(before) ? before : 0) + 2;
}

/**
 * The counted issues of a list you've read, one line per series in reading order, with runs of numbers
 * joined: ["Dark Reign: Fantastic Four #1–5", "Fantastic Four #570–588, #600–611"].
 */
export function readRanges(lib: Library, rootId: string): string[] {
  const bySeries = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const s of walk(lib, rootId)) {
    if (!counts(lib, s) || s.upcoming || seen.has(s.issueId)) continue;
    seen.add(s.issueId);
    const issue = lib.issues.get(s.issueId);
    if (!issue || issue.status !== 'read') continue;
    const nums = bySeries.get(issue.series_id) ?? [];
    nums.push(issue.number ?? issue.label ?? '?');
    bySeries.set(issue.series_id, nums);
  }
  const whole = (n: string) => /^\d+$/.test(n);
  const out: string[] = [];
  for (const [seriesId, nums] of bySeries) {
    const sorted = [...nums].sort((a, b) => parseFloat(a) - parseFloat(b) || a.localeCompare(b));
    const parts: string[] = [];
    for (let i = 0; i < sorted.length; ) {
      let j = i;
      while (j + 1 < sorted.length && whole(sorted[j]) && whole(sorted[j + 1]) && Number(sorted[j + 1]) === Number(sorted[j]) + 1) j++;
      parts.push(j > i ? `#${sorted[i]}–${sorted[j]}` : `#${sorted[i]}`);
      i = j + 1;
    }
    out.push(`${lib.series.get(seriesId)?.title ?? 'Unknown series'} ${parts.join(', ')}`);
  }
  return out;
}

/**
 * When a list was finished: the day you read the last of its counted issues. Each issue counts on its
 * first read day; one first read on an unknown date counts as earlier than any dated one. Rereads never
 * count: rereading the end of something you finished long ago isn't finishing it today.
 * Null while anything is unread, or when no first read has a date.
 */
export function finishedOn(lib: Library, id: string): string | null {
  let last = '';
  for (const s of walk(lib, id)) {
    if (!counts(lib, s)) continue;
    const issue = lib.issues.get(s.issueId);
    if (!issue || issue.status !== 'read') return null;
    const day = issue.completed_at ?? '';
    if (day > last) last = day;
  }
  return last || null;
}

/**
 * The day a review belongs to: when you read what it's about (the issue's read day, or the day you
 * finished the list). A review of something read on an unknown date has no date either.
 */
export function reviewDay(lib: Library, r: Review): string | null {
  if (r.collection_id) return lib.collections.has(r.collection_id) ? finishedOn(lib, r.collection_id) : null;
  return r.issue_id ? (lib.issues.get(r.issue_id)?.completed_at ?? null) : null;
}

/** A chapter of a list, as "Add issues" offers it: where new lines go to land at its end, and the runs or events its issues are part of. */
export interface ChapterSpot {
  headingId: string;
  title: string;
  /** The chapter's last line (or the heading itself when it's empty): new lines go right after it. */
  afterEntryId: string;
  /** Runs and events its issues belong to, the latest last. */
  partOf: string[];
}

export function chapterSpots(lib: Library, parentId: string): ChapterSpot[] {
  const list = lib.children.get(parentId) ?? [];
  const out: ChapterSpot[] = [];
  for (let i = 0; i < list.length; i++) {
    const h = list[i];
    if (!h.heading) continue;
    let j = i + 1;
    while (j < list.length && !list[j].heading) j++;
    const vias: string[] = [];
    for (const e of list.slice(i + 1, j)) {
      const via = e.child_issue_id ? (e.part_of ?? e.via_collection_id ?? null) : null;
      if (!via || !lib.collections.has(via)) continue;
      if (vias.includes(via)) vias.splice(vias.indexOf(via), 1);
      vias.push(via);
    }
    out.push({ headingId: h.id, title: h.heading, afterEntryId: list[j - 1].id, partOf: vias });
  }
  return out;
}

/** Lists ordered by their latest read issue, newest first (`readLog` comes newest first). Lists with no reads keep their order, last. */
export function byLatestRead(lib: Library, ids: string[], readLog: { issue_id: string }[]): string[] {
  const rank = new Map<string, number>();
  readLog.forEach((l, i) => { if (!rank.has(l.issue_id)) rank.set(l.issue_id, i); });
  const latest = new Map(ids.map((id) => [id, Math.min(Infinity, ...walk(lib, id).map((s) => rank.get(s.issueId) ?? Infinity))]));
  return ids.map((id, i) => ({ id, i })).sort((a, b) => latest.get(a.id)! - latest.get(b.id)! || a.i - b.i).map((x) => x.id);
}
