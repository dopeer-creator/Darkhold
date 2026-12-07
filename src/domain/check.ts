/**
 * Library check: things in the library that are probably mistakes, found locally (no network).
 * Each finding says what's wrong and which screen fixes it; a finding waved off stays hidden (by key).
 */
import { notOutYet, todayKey, type Library } from './library';
import { sameTitle } from './wikitext';

export type CheckKind = 'shared-cover' | 'double-series' | 'no-year' | 'no-cover' | 'twice-in-list' | 'gap' | 'empty-chapter';

export interface Finding {
  /** Stable while the problem stays the same: what "Leave it" remembers. */
  key: string;
  kind: CheckKind;
  title: string;
  detail: string;
  /** Ids the fix needs: an issue, series, collection or entry. */
  issueIds?: string[];
  seriesIds?: string[];
  collectionId?: string;
  entryIds?: string[];
}

export const CHECK_TITLE: Record<CheckKind, string> = {
  'double-series': 'Same series twice',
  'twice-in-list': 'Same issue twice in a list',
  'shared-cover': 'Same cover on different issues',
  'no-year': 'Series without a start year',
  gap: 'Missing issues in a run',
  'empty-chapter': 'Empty chapters',
  'no-cover': 'Out, but no cover',
};
export const CHECK_ORDER: CheckKind[] = ['double-series', 'twice-in-list', 'shared-cover', 'no-year', 'gap', 'empty-chapter', 'no-cover'];

/** Stand-in pictures sites give when there's no cover. */
const PLACEHOLDER = /not[_-]?available|placeholder|no[_-]?image|no[_-]?cover/i;
const isComic = (format: string | null | undefined) => !format || format === 'comic';
const num = (n: string | null) => (n != null && /^\d+$/.test(n.trim()) ? +n : null);
/** "1–3", "5", "7, 9". */
const span = (ns: number[]) => {
  const out: string[] = [];
  for (let i = 0; i < ns.length; i++) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j] + 1) j++;
    out.push(j > i ? `${ns[i]}–${ns[j]}` : String(ns[i]));
    i = j;
  }
  return out.join(', ');
};

export function libraryCheck(lib: Library, today?: string): Finding[] {
  const out: Finding[] = [];
  const seriesName = (id: string) => {
    const s = lib.series.get(id);
    return s ? `${s.title}${s.volume_year ? ` (${s.volume_year})` : ''}` : 'Unknown series';
  };
  const issueName = (id: string) => {
    const i = lib.issues.get(id);
    return i ? `${seriesName(i.series_id)} #${i.number ?? i.label ?? '?'}` : 'Unknown issue';
  };
  const comicSeries = [...lib.series.values()].filter((s) => isComic(s.format));
  const comicIds = new Set(comicSeries.map((s) => s.id));

  // Same title and start year twice: usually one series typed two ways.
  const byTitle = new Map<string, typeof comicSeries>();
  for (const s of comicSeries) {
    const k = `${s.title.toLowerCase().replace(/&/g, 'and').replace(/^the /, '').replace(/[^a-z0-9]/g, '')}|${s.volume_year ?? ''}`;
    byTitle.set(k, [...(byTitle.get(k) ?? []), s]);
  }
  for (const list of byTitle.values()) {
    if (list.length < 2 || !list.every((s) => sameTitle(s.title, list[0].title))) continue;
    const ids = list.map((s) => s.id).sort();
    out.push({ key: `double-series:${ids.join(',')}`, kind: 'double-series', title: seriesName(list[0].id), detail: `${list.length} series with this name and year. Merge them so issues and covers stay together.`, seriesIds: ids });
  }

  // No start year: the typed "Batman (2025)" lines can't tell volumes apart.
  for (const s of comicSeries) {
    if (s.volume_year != null) continue;
    const n = [...lib.issues.values()].filter((i) => i.series_id === s.id).length;
    if (!n) continue;
    out.push({ key: `no-year:${s.id}`, kind: 'no-year', title: s.title, detail: `${n} issue${n === 1 ? '' : 's'}. Add the year it started.`, seriesIds: [s.id] });
  }

  // One cover on issues of different series or numbers: a cover saved to the wrong issue.
  const byCover = new Map<string, string[]>();
  for (const i of lib.issues.values()) {
    if (!i.cover_path || !comicIds.has(i.series_id) || PLACEHOLDER.test(i.cover_path)) continue;
    byCover.set(i.cover_path, [...(byCover.get(i.cover_path) ?? []), i.id]);
  }
  for (const [cover, ids] of byCover) {
    if (ids.length < 2) continue;
    const distinct = new Set(ids.map((id) => `${lib.issues.get(id)!.series_id}#${lib.issues.get(id)!.number}`));
    if (distinct.size < 2) continue;
    const sorted = ids.slice().sort();
    out.push({ key: `shared-cover:${cover}`, kind: 'shared-cover', title: sorted.map(issueName).slice(0, 3).join(' · ') + (sorted.length > 3 ? ` +${sorted.length - 3}` : ''), detail: 'These show the same cover. Pick the right one for each.', issueIds: sorted });
  }

  // Out but no cover, a line per series.
  const noCover = new Map<string, string[]>();
  for (const i of lib.issues.values()) {
    // Out this month, day not known yet: its cover may not be up.
    const thisMonth = !!i.release_on && i.release_on.length === 7 && i.release_on === (today ?? todayKey()).slice(0, 7);
    if (i.cover_path || !comicIds.has(i.series_id) || notOutYet(i, today) || thisMonth) continue;
    noCover.set(i.series_id, [...(noCover.get(i.series_id) ?? []), i.id]);
  }
  for (const [sid, ids] of noCover) {
    const ns = ids.map((id) => num(lib.issues.get(id)!.number)).filter((n): n is number => n != null).sort((a, b) => a - b);
    out.push({ key: `no-cover:${sid}:${ids.length}`, kind: 'no-cover', title: seriesName(sid), detail: ns.length ? `#${span(ns)}${ns.length < ids.length ? ' and others' : ''}` : `${ids.length} issue${ids.length === 1 ? '' : 's'}`, seriesIds: [sid], issueIds: ids });
  }

  for (const c of lib.collections.values()) {
    if (!isComic(c.format)) continue;
    const entries = lib.children.get(c.id) ?? [];

    // The same issue on two lines of one list.
    const seen = new Map<string, string>();
    const twice: string[] = [];
    for (const e of entries) {
      if (!e.child_issue_id) continue;
      if (seen.has(e.child_issue_id)) twice.push(e.id);
      else seen.set(e.child_issue_id, e.id);
    }
    if (twice.length) {
      const names = twice.map((id) => issueName(entries.find((e) => e.id === id)!.child_issue_id!));
      out.push({ key: `twice:${c.id}:${twice.slice().sort().join(',')}`, kind: 'twice-in-list', title: c.title, detail: `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` +${names.length - 4}` : ''} appear${names.length === 1 ? 's' : ''} twice.`, collectionId: c.id, entryIds: twice });
    }

    // A chapter heading with nothing under it.
    const empty: string[] = [];
    entries.forEach((e, k) => {
      if (!e.heading) return;
      const next = entries[k + 1];
      if (!next || next.heading) empty.push(e.id);
    });
    if (empty.length) {
      const names = empty.map((id) => entries.find((e) => e.id === id)!.heading!);
      out.push({ key: `empty:${c.id}:${empty.slice().sort().join(',')}`, kind: 'empty-chapter', title: c.title, detail: names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : ''), collectionId: c.id, entryIds: empty });
    }

    // A run missing a few numbers in the middle (#1–4, 6–9: #5 is missing). Big gaps are usually on purpose.
    if (c.kind !== 'run') continue;
    const bySeries = new Map<string, number[]>();
    for (const e of entries) {
      const i = e.child_issue_id ? lib.issues.get(e.child_issue_id) : undefined;
      // #16.NOW or #16.1 fills the #16 spot.
      const n = i?.number && /^\d+/.test(i.number) ? parseInt(i.number, 10) : null;
      if (i && n != null) bySeries.set(i.series_id, [...(bySeries.get(i.series_id) ?? []), n]);
    }
    for (const [sid, list] of bySeries) {
      const ns = [...new Set(list)].sort((a, b) => a - b);
      if (ns.length < 4) continue;
      const missing: number[] = [];
      for (let k = 1; k < ns.length; k++) {
        const gap = ns[k] - ns[k - 1] - 1;
        if (gap >= 1 && gap <= 3) for (let m = ns[k - 1] + 1; m < ns[k]; m++) missing.push(m);
      }
      if (!missing.length || missing.length > 8) continue;
      out.push({ key: `gap:${c.id}:${sid}:${missing.join(',')}`, kind: 'gap', title: c.title, detail: `${seriesName(sid)}: #${span(missing)} not in the run.`, collectionId: c.id, seriesIds: [sid] });
    }
  }

  return out.sort((a, b) => CHECK_ORDER.indexOf(a.kind) - CHECK_ORDER.indexOf(b.kind) || a.title.localeCompare(b.title));
}
