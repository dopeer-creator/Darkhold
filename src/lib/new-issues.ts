/**
 * New issues for Ongoing runs. A run that's marked Ongoing (not on hold, a comic) follows its own series
 * (the newest one with a few issues in it, so a relaunch is followed and a tie-in mini isn't): the wiki (or Comic Vine, for other publishers) is asked which issues come after the
 * highest number in the run, and those are offered to add. Removing the run, putting it on hold or
 * unticking Ongoing stops it. Found issues wait until added or waved off ("Not interested").
 */
import type { SQLiteDatabase } from 'expo-sqlite';

import { todayKey, type Library } from '@/domain/library';
import type { IssueExtra } from '@/domain/parser';
import type { Collection, Series } from '@/domain/types';
import { sameTitle } from '@/domain/wikitext';
import { getMeta, setMeta } from '@/store/db';
import { addIssueBlocks, type Added } from '@/store/repo';
import { picksToBlocks, type Pick } from './catalog';
import { volumeIndex } from './comicvine';
import { existingPages, issueDetails, releaseYears, volumeNumbers, volumeYears, wikiFor, type Wiki } from './wikis';

export interface NewIssue {
  /** `${seriesId}#${number}`: what "Not interested" remembers. */
  key: string;
  runId: string;
  seriesId: string;
  number: string;
  source: Wiki | 'comicvine';
  page: string | null;
  cover: string | null;
  release: string | null;
  writers: string | null;
  artists: string | null;
  story: string | null;
  cvIssueId: number | null;
  /** The issue when the library already has it (just not in the run). */
  existing: string | null;
}

const FOUND = 'newissues:found';
const LAST = 'newissues:last';
const DISMISSED = 'newissues:dismissed';
const VOLUME = (seriesId: string) => `wiki:volume:${seriesId}`;
/** How often Home checks by itself. */
export const CHECK_EVERY_DAYS = 7;
/** Volumes tried per title: Captain America is on Vol 14. */
const VOLUMES = 20;

const num = (n: string | null) => (n != null && /^\d+(\.\d+)?$/.test(n.trim()) ? parseFloat(n) : null);
const readJson = async <T>(db: SQLiteDatabase, key: string, empty: T): Promise<T> => {
  try {
    const v = await getMeta(db, key);
    return v ? (JSON.parse(v) as T) : empty;
  } catch {
    return empty;
  }
};

/**
 * Each Ongoing run with the series it follows and the highest number it has of it. That's the newest
 * series (by start year) among those with 3+ issues in the run, so Batman (2025) after Batman (2016) is
 * followed, and a Blackest Night tie-in at the end of the run isn't. A run of 1–2 issues follows its newest.
 *
 * The highest number is the top of the run's main numbering: a one-off like Daredevil #700 in a run of
 * #1–12 is left out (it's after a big jump), so #13 on is still new. A switch to legacy numbering that
 * the run follows (ASM #1–35, then #1000–1010) counts, because the run carries on past the jump.
 */
export interface Watched {
  run: Collection;
  series: Series;
  max: number;
  /** Numbers of this series already in the run: never offered again. */
  inRun: Set<string>;
}
export function watchedRuns(lib: Library): Watched[] {
  const out: Watched[] = [];
  for (const run of lib.collections.values()) {
    if (run.kind !== 'run' || !run.ongoing || run.on_hold || (run.format && run.format !== 'comic')) continue;
    const issues = (lib.children.get(run.id) ?? []).map((e) => (e.child_issue_id ? lib.issues.get(e.child_issue_id) : undefined)).filter((i) => !!i);
    const count = new Map<string, number>();
    issues.forEach((i) => count.set(i.series_id, (count.get(i.series_id) ?? 0) + 1));
    const many = [...count].filter(([, c]) => c >= 3).map(([id]) => id);
    const lastAt = (id: string) => issues.map((i) => i.series_id).lastIndexOf(id);
    const pick = (many.length ? many : [...count.keys()])
      .map((id) => lib.series.get(id))
      .filter((s): s is Series => !!s && (!s.format || s.format === 'comic'))
      .sort((a, b) => (b.volume_year ?? 0) - (a.volume_year ?? 0) || (count.get(b.id) ?? 0) - (count.get(a.id) ?? 0) || lastAt(b.id) - lastAt(a.id));
    const series = pick[0];
    if (!series) continue;
    const mine = issues.filter((i) => i.series_id === series.id);
    const nums = mine.map((i) => num(i.number)).filter((n): n is number => n != null);
    if (nums.length) out.push({ run, series, max: mainTop(nums), inRun: new Set(mine.map((i) => i.number ?? '')) });
  }
  return out;
}

/**
 * Top of the main numbering: numbers are walked up from the lowest; a jump of 50+ ends the run of
 * numbers unless at least 3 follow it (a renumbering the run went on with, not a one-off special).
 */
export function mainTop(nums: number[]): number {
  const ns = [...new Set(nums)].sort((a, b) => a - b);
  let top = ns[0];
  for (let k = 1; k < ns.length; k++) {
    if (ns[k] - ns[k - 1] >= 50 && ns.length - k < 3) break;
    top = ns[k];
  }
  return top;
}
const isNew = (w: Watched, n: string) => (num(n) ?? 0) > w.max && !w.inRun.has(n);

/** What the last check found, still waiting, minus what's been added or waved off since. */
export async function savedNewIssues(db: SQLiteDatabase, lib: Library): Promise<{ found: NewIssue[]; last: string | null }> {
  const [found, dismissed, last] = await Promise.all([readJson<NewIssue[]>(db, FOUND, []), readJson<string[]>(db, DISMISSED, []), getMeta(db, LAST)]);
  const watched = new Map(watchedRuns(lib).map((w) => [w.run.id, w]));
  const gone = new Set(dismissed);
  const live = found.filter((f) => {
    const w = watched.get(f.runId);
    return w && w.series.id === f.seriesId && isNew(w, f.number) && !gone.has(f.key);
  });
  return { found: live, last: last ?? null };
}

/** Whether Home should check by itself (a week since the last check, and there's something to watch). */
export async function checkDue(db: SQLiteDatabase, lib: Library): Promise<boolean> {
  if (!watchedRuns(lib).length) return false;
  const last = await getMeta(db, LAST);
  return !last || Date.parse(`${todayKey()}T12:00:00`) - Date.parse(`${last}T12:00:00`) >= CHECK_EVERY_DAYS * 86400000;
}

/** Asks the wikis (and Comic Vine with a key) for issues after each run's last one, and saves what's found. */
export async function checkNewIssues(db: SQLiteDatabase, lib: Library, cvKey: string | null): Promise<{ found: NewIssue[]; failed: string[] }> {
  const runs = watchedRuns(lib);
  const dismissed = new Set(await readJson<string[]>(db, DISMISSED, []));
  const found: NewIssue[] = [];
  const failed: string[] = [];
  const have = (seriesId: string, n: string) => [...lib.issues.values()].find((i) => i.series_id === seriesId && i.number === n)?.id ?? null;

  // The wiki volume of each series: the one picked for covers, else the title's volume that started that year.
  const volumes = new Map<string, { wiki: Wiki; volume: string }>();
  const byWiki = new Map<Wiki, Watched[]>();
  for (const w of runs) {
    const wiki = wikiFor(w.series.publisher ?? w.run.publisher);
    if (!wiki) continue;
    const saved = await getMeta(db, VOLUME(w.series.id));
    const [src, vol] = saved?.split('|') ?? [];
    if (src === wiki && vol) volumes.set(w.series.id, { wiki, volume: vol });
    else byWiki.set(wiki, [...(byWiki.get(wiki) ?? []), w]);
  }
  for (const [wiki, list] of byWiki) {
    try {
      const years = await volumeYears(wiki, list.map((w) => w.series.title));
      for (const w of list) {
        const vols = [...years.entries()].filter(([base]) => sameTitle(base, w.series.title)).flatMap(([, v]) => v);
        const y = w.series.volume_year;
        let volume: string | undefined = vols.filter((v) => y == null || Math.abs(v.year - y) <= 1).sort((a, b) => (y == null ? b.year - a.year : Math.abs(a.year - y) - Math.abs(b.year - y)))[0]?.volume;
        // No #1 to date it by (Thor Vol 7 starts at #800): the newest volume that has the run's latest issue.
        // It must have come out around when the series did, so an older volume with the same number isn't taken.
        if (!volume) {
          const pages = Array.from({ length: VOLUMES }, (_, k) => `${w.series.title} Vol ${VOLUMES - k} ${w.max}`);
          const there = await existingPages(wiki, pages);
          const dated = await releaseYears(wiki, pages.filter((p) => there.has(p)));
          volume = pages.find((p) => there.has(p) && (y == null || (dated.get(p) ?? 0) >= y - 1))?.replace(/ \S+$/, '');
        }
        if (!volume) continue;
        volumes.set(w.series.id, { wiki, volume });
        await setMeta(db, VOLUME(w.series.id), `${wiki}|${volume}`);
      }
    } catch {
      failed.push(wiki === 'dc' ? 'the DC wiki' : 'the Marvel wiki');
    }
  }

  for (const w of runs) {
    const after = (n: string) => isNew(w, n) && !dismissed.has(`${w.series.id}#${n}`);
    const base = { runId: w.run.id, seriesId: w.series.id };
    const v = volumes.get(w.series.id);
    try {
      if (v) {
        const numbers = (await volumeNumbers(v.wiki, v.volume)).filter((n) => num(n) != null && after(n));
        if (!numbers.length) continue;
        const pages = numbers.map((n) => `${v.volume} ${n}`);
        const facts = await issueDetails(v.wiki, pages);
        numbers.forEach((n, i) => {
          const f = facts.get(pages[i]);
          // Out before the series started: the volume is the wrong one (an older run with the same name).
          const y = w.series.volume_year;
          if (y != null && f?.release && +f.release.slice(0, 4) < y - 1) return;
          found.push({ ...base, key: `${w.series.id}#${n}`, number: n, source: v.wiki, page: pages[i], cover: f?.cover ?? null, release: f?.release ?? null, writers: f?.writers ?? null, artists: f?.artists ?? null, story: f?.story ?? null, cvIssueId: null, existing: have(w.series.id, n) });
        });
      } else if (w.series.cv_volume_id && cvKey) {
        const index = await volumeIndex(cvKey, w.series.cv_volume_id);
        for (const [n, i] of index) {
          if (num(n) == null || !after(n)) continue;
          found.push({ ...base, key: `${w.series.id}#${n}`, number: n, source: 'comicvine', page: null, cover: i.image, release: null, writers: null, artists: null, story: null, cvIssueId: i.id, existing: have(w.series.id, n) });
        }
      }
    } catch {
      const name = v ? (v.wiki === 'dc' ? 'the DC wiki' : 'the Marvel wiki') : 'Comic Vine';
      if (!failed.includes(name)) failed.push(name);
    }
  }

  found.sort((a, b) => a.runId.localeCompare(b.runId) || (num(a.number) ?? 0) - (num(b.number) ?? 0));
  await setMeta(db, FOUND, JSON.stringify(found));
  if (!failed.length || found.length) await setMeta(db, LAST, todayKey());
  return { found, failed };
}

/** "Not interested": never offered again. */
export async function dismissNewIssues(db: SQLiteDatabase, keys: string[]) {
  const dismissed = await readJson<string[]>(db, DISMISSED, []);
  await setMeta(db, DISMISSED, JSON.stringify([...new Set([...dismissed, ...keys])].slice(-2000)));
}

/** Adds found issues to the end of their runs, with covers, credits and dates, the same way the Search tab does. */
export async function addNewIssues(db: SQLiteDatabase, lib: Library, items: NewIssue[]): Promise<void> {
  const byRun = new Map<string, NewIssue[]>();
  for (const f of items) byRun.set(f.runId, [...(byRun.get(f.runId) ?? []), f]);
  for (const [runId, list] of byRun) {
    const run = lib.collections.get(runId);
    if (!run) continue;
    const details = new Map<string, IssueExtra>();
    const picks: Pick[] = list
      .slice()
      .sort((a, b) => (num(a.number) ?? 0) - (num(b.number) ?? 0))
      .map((f) => {
        const series = lib.series.get(f.seriesId) ?? null;
        details.set(f.key, { cover: f.cover, writers: f.writers, artists: f.artists, story: f.story, release: f.release, cvIssueId: f.cvIssueId });
        return { key: f.key, source: f.source, page: f.page, title: series?.title ?? '', year: series?.volume_year ?? null, number: f.number, section: null, cover: f.cover, series, existing: f.existing, publisher: series?.publisher ?? run.publisher };
      });
    await addIssueBlocks(db, lib, runId, picksToBlocks(picks, details), run.publisher);
  }
}

export type { Added };
