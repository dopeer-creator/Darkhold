/**
 * One search over every place comics can be found: the Marvel and DC wikis (no key) and Comic Vine
 * (the reader's key, for Image, Dynamite and the rest). A result is a series volume, a book (trade,
 * omnibus) or an event; opening it gives the issues to pick. Picks become ordinary lines, so the add
 * itself is the same as typing them: placement, chapters, Part of, optional, read marks and Undo.
 */
import type { Library } from '@/domain/library';
import type { IssueExtra, ResolvedLine } from '@/domain/parser';
import type { ResolvedBlock } from '@/store/repo';
import type { Series } from '@/domain/types';
import { about, bookName, isBookTitle, isEventText, listedIssues, mentions, sameTitle, splitPage, splitShort } from '@/domain/wikitext';
import { searchVolumes, volumeIndex } from './comicvine';
import { existingPages, issueCoverUrls, issueDetails, pageCovers, pageTexts, searchTitles, seriesVolumes, volumeNumbers, volumeYears, type Wiki } from './wikis';

export type Source = Wiki | 'comicvine';
export type HitKind = 'volume' | 'book' | 'event';

export interface Hit {
  id: string;
  kind: HitKind;
  source: Source;
  /** Series title ("Batman"), book or event name. */
  title: string;
  year: number | null;
  publisher: string | null;
  issues: number | null;
  cover: string | null;
  /** Wiki volume ("Batman Vol 4") or page, or the Comic Vine volume id. */
  ref: string;
  /** For a volume: the library's series with this title and year. */
  inLibrary: Series | null;
}

export interface Pick {
  key: string;
  source: Source;
  /** Wiki issue page ("Batman Vol 4 16"), for details. */
  page: string | null;
  title: string;
  year: number | null;
  number: string;
  /** Where it sits on a book or event page: "Main", "Tie-ins", a chapter of the page. */
  section: string | null;
  cover: string | null;
  series: Series | null;
  existing: string | null;
  publisher: string | null;
  cvVolumeId?: number | null;
  cvIssueId?: number | null;
}

const PUBLISHER: Record<Wiki, string> = { marvel: 'Marvel', dc: 'DC' };

/**
 * Wiki volume names that aren't the title the comic carries. X-Men Vol 1 is Uncanny X-Men
 * (it was renamed at #142; the library keeps the whole run as Uncanny X-Men (1963)).
 */
const ALIASES: { base: string; year: number; title: string }[] = [{ base: 'X-Men', year: 1963, title: 'Uncanny X-Men' }];

/** The library's series for a title and start year: same title (& = and, "The" ignored), same year. */
export function matchSeries(lib: Library, title: string, year: number | null): Series | null {
  const alias = ALIASES.find((a) => a.base === title && a.year === year)?.title;
  const all = [...lib.series.values()].filter((s) => sameTitle(s.title, alias ?? title) || (alias && sameTitle(s.title, title)));
  if (year == null) return all.sort((a, b) => (b.volume_year ?? 0) - (a.volume_year ?? 0))[0] ?? null;
  return all.find((s) => s.volume_year === year) ?? (all.length === 1 && all[0].volume_year == null ? all[0] : null);
}

const titleOf = (base: string, year: number | null) => ALIASES.find((a) => a.base === base && a.year === year)?.title ?? base;

function issueIndex(lib: Library) {
  const idx = new Map<string, string>();
  for (const i of lib.issues.values()) if (i.number != null) idx.set(`${i.series_id}#${i.number}`, i.id);
  return idx;
}

/** Search both wikis, and Comic Vine when there's a key. Wikis come first for Marvel and DC (sharper covers). */
export async function searchCatalog(query: string, lib: Library, cvKey: string | null): Promise<{ hits: Hit[]; failed: string[] }> {
  const q = query.trim();
  const failed: string[] = [];
  const fromWiki = async (wiki: Wiki): Promise<Hit[]> => {
    try {
      return await wikiHits(wiki, q, lib);
    } catch {
      failed.push(wiki === 'marvel' ? 'Marvel wiki' : 'DC wiki');
      return [];
    }
  };
  const fromCv = async (): Promise<Hit[]> => {
    if (!cvKey) return [];
    try {
      return (await searchVolumes(cvKey, q)).map((v) => ({
        id: `cv:${v.id}`, kind: 'volume' as const, source: 'comicvine' as const, title: v.name, year: v.startYear, publisher: v.publisher,
        issues: v.issues, cover: v.image, ref: String(v.id), inLibrary: matchSeries(lib, v.name, v.startYear),
      }));
    } catch {
      failed.push('Comic Vine');
      return [];
    }
  };
  const [m, d, cv] = await Promise.all([fromWiki('marvel'), fromWiki('dc'), fromCv()]);
  const wiki = [...m, ...d];
  // Comic Vine's copy of a volume a wiki already shows is left out.
  const extra = cv.filter((c) => !wiki.some((w) => w.kind === 'volume' && sameTitle(w.title, c.title) && w.year === c.year));
  const order = { volume: 0, book: 1, event: 2 } as const;
  const exact = (h: Hit) => (sameTitle(h.title, q) ? 0 : 1);
  const hits = [...wiki, ...extra].sort((a, b) => order[a.kind] - order[b.kind] || exact(a) - exact(b) || (b.year ?? 0) - (a.year ?? 0));
  return { hits, failed };
}

async function wikiHits(wiki: Wiki, q: string, lib: Library): Promise<Hit[]> {
  const titles = await searchTitles(wiki, q, 30);
  const hits: Hit[] = [];
  // Series: the bases of the issue and volume pages found ("Batman Vol 4 16" → "Batman"), best three.
  const bases = [...new Set(titles.map((t) => splitPage(t)?.base ?? (/ Vol \d+$/.test(t) ? t.replace(/ Vol \d+$/, '') : null)).filter((b): b is string => !!b && !isBookTitle(b) && about(b, q)))];
  bases.sort((a, b) => (sameTitle(a, q) ? 0 : 1) - (sameTitle(b, q) ? 0 : 1));
  for (const base of bases.slice(0, 3)) {
    for (const v of await seriesVolumes(wiki, base, null)) {
      const title = titleOf(base, v.year);
      hits.push({ id: `${wiki}:${v.volume}`, kind: 'volume', source: wiki, title, year: v.year, publisher: PUBLISHER[wiki], issues: v.issues ?? null, cover: v.image || null, ref: v.volume, inLibrary: matchSeries(lib, title, v.year) });
    }
  }
  // Books: trade, omnibus and collection pages.
  const books = titles.filter((t) => isBookTitle(t) && mentions(t, q) && (!!splitPage(t) || / \(Collected\)$/.test(t))).slice(0, 8);
  // Events: pages that aren't issues, volumes or books, checked for the event template.
  const maybe = titles.filter((t) => about(t, q) && !splitPage(t) && !/ Vol \d+$/.test(t) && !isBookTitle(t) && !/\(Earth-|\(New Earth\)|\(Prime Earth\)|^(Category|File):/.test(t)).slice(0, 6);
  const texts = maybe.length ? await pageTexts(wiki, maybe) : new Map<string, { title: string; text: string }>();
  const events = maybe.filter((t) => isEventText(texts.get(t)?.text ?? ''));
  const covers = await pageCovers(wiki, [...books, ...events]);
  for (const b of books) hits.push({ id: `${wiki}:${b}`, kind: 'book', source: wiki, title: bookName(b), year: null, publisher: PUBLISHER[wiki], issues: null, cover: covers.get(b) ?? null, ref: b, inLibrary: null });
  for (const e of events) {
    const n = listedIssues(texts.get(e)!.text).length;
    if (n) hits.push({ id: `${wiki}:${e}`, kind: 'event', source: wiki, title: e.replace(/ \((Event|Story Arc|Storyline)\)$/, ''), year: null, publisher: PUBLISHER[wiki], issues: n, cover: covers.get(e) ?? null, ref: e, inLibrary: null });
  }
  return hits;
}

/** The issues of a result, each matched to the library (series and issue you already have). */
export async function openHit(hit: Hit, lib: Library, cvKey: string | null): Promise<Pick[]> {
  const idx = issueIndex(lib);
  const pick = (p: Omit<Pick, 'key' | 'series' | 'existing'>): Pick => {
    const series = matchSeries(lib, p.title, p.year);
    return { ...p, key: `${p.title}|${p.year}|${p.number}|${p.section ?? ''}`, series, existing: series ? (idx.get(`${series.id}#${p.number}`) ?? null) : null };
  };
  if (hit.source === 'comicvine') {
    if (!cvKey) return [];
    const index = await volumeIndex(cvKey, Number(hit.ref));
    return [...index.entries()]
      .sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]) || a[0].localeCompare(b[0]))
      .map(([number, v]) => pick({ source: 'comicvine', page: null, title: hit.title, year: hit.year, number, section: null, cover: v.image, publisher: hit.publisher, cvVolumeId: Number(hit.ref), cvIssueId: v.id }));
  }
  const wiki = hit.source;
  if (hit.kind === 'volume') {
    const numbers = await volumeNumbers(wiki, hit.ref);
    const covers = await issueCoverUrls(wiki, numbers.map((n) => `${hit.ref} ${n}`));
    return numbers.map((number) => pick({ source: wiki, page: `${hit.ref} ${number}`, title: hit.title, year: hit.year, number, section: null, cover: covers.get(`${hit.ref} ${number}`) ?? null, publisher: hit.publisher }));
  }
  // A book or an event: the issues its page lists, short DC names ("Blackest Night #1") resolved.
  const text = (await pageTexts(wiki, [hit.ref])).get(hit.ref)?.text ?? '';
  const listed = listedIssues(text);
  const landed = await resolveShort(wiki, listed.map((l) => l.page));
  const items = listed.map((l) => ({ ...l, page: splitPage(l.page) ? l.page : (landed.get(l.page) ?? '') })).filter((l) => splitPage(l.page));
  // Each volume's start year, from its #1 (or its first listed issue when the wiki has no #1).
  const volumes = [...new Set(items.map((l) => splitPage(l.page)!.volume))];
  const firsts = await issueDetails(wiki, volumes.map((v) => `${v} 1`));
  const missing = volumes.filter((v) => !firsts.get(`${v} 1`)?.release);
  const fallback = missing.length ? await issueDetails(wiki, missing.map((v) => items.find((l) => l.page.startsWith(`${v} `))!.page)) : new Map();
  const yearOf = (v: string) => {
    const r = firsts.get(`${v} 1`)?.release ?? fallback.get(items.find((l) => l.page.startsWith(`${v} `))!.page)?.release;
    return r ? Number(r.slice(0, 4)) : null;
  };
  const covers = await issueCoverUrls(wiki, items.map((l) => l.page));
  return items.map((l) => {
    const s = splitPage(l.page)!;
    const year = yearOf(s.volume);
    return pick({ source: wiki, page: l.page, title: titleOf(s.base, year), year, number: s.number, section: l.section, cover: covers.get(l.page) ?? null, publisher: PUBLISHER[wiki] });
  });
}

/**
 * DC pages name issues short ("Green Lantern #43"); "#" can't be in a page name, so the volume is worked out:
 * the newest volume of that title that started by the time of the page's other issues and has that number.
 */
async function resolveShort(wiki: Wiki, refs: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const short = refs.map((r) => [r, splitShort(r)] as const).filter((x): x is readonly [string, { base: string; number: string }] => !splitPage(x[0]) && !!x[1]);
  if (!short.length) return out;
  const fullVolumes = [...new Set(refs.map((r) => splitPage(r)?.volume).filter((v): v is string => !!v))];
  const years = await volumeYears(wiki, [...new Set([...short.map(([, s]) => s.base), ...fullVolumes.map((v) => v.replace(/ Vol \d+$/, ''))])]);
  const known = fullVolumes.map((v) => years.get(v.replace(/ Vol \d+$/, ''))?.find((x) => x.volume === v)?.year).filter((y): y is number => y != null);
  const by = known.length ? Math.max(...known) : new Date().getFullYear();
  const candidates = short.map(([ref, s]) => {
    const vols = (years.get(s.base) ?? []).slice().sort((a, b) => b.year - a.year);
    const ordered = [...vols.filter((v) => v.year <= by), ...vols.filter((v) => v.year > by).reverse()];
    return { ref, pages: ordered.map((v) => `${v.volume} ${s.number}`) };
  });
  const exists = await existingPages(wiki, candidates.flatMap((c) => c.pages));
  for (const c of candidates) {
    const hit = c.pages.find((p) => exists.has(p));
    if (hit) out.set(c.ref, hit);
  }
  return out;
}

/** Cover, credits and release date for picked wiki issues (Comic Vine picks bring their cover and id). */
export async function pickDetails(picks: Pick[]): Promise<Map<string, IssueExtra>> {
  const out = new Map<string, IssueExtra>();
  for (const wiki of ['marvel', 'dc'] as Wiki[]) {
    const mine = picks.filter((p) => p.source === wiki && p.page);
    if (!mine.length) continue;
    const facts = await issueDetails(wiki, mine.map((p) => p.page!));
    for (const p of mine) {
      const f = facts.get(p.page!);
      out.set(p.key, { cover: f?.cover ?? p.cover, writers: f?.writers ?? null, artists: f?.artists ?? null, story: f?.story ?? null, release: f?.release ?? null });
    }
  }
  for (const p of picks.filter((x) => x.source === 'comicvine')) out.set(p.key, { cover: p.cover, cvIssueId: p.cvIssueId ?? null });
  return out;
}

/**
 * Picks → blocks for addIssueBlocks. Runs of the same series stay one line ("Batman (2025) #1–6");
 * with `chapters`, each section of a book or event page becomes a chapter heading; `heading` puts
 * everything under one chapter (a book's name).
 */
export function picksToBlocks(picks: Pick[], details: Map<string, IssueExtra>, opts: { chapters?: boolean; heading?: string | null } = {}): ResolvedBlock[] {
  const blocks: ResolvedBlock[] = [];
  if (opts.heading) blocks.push({ kind: 'heading', title: opts.heading, lines: [] });
  let block: ResolvedBlock | null = null;
  let section: string | null | undefined;
  let line: ResolvedLine | null = null;
  for (const p of picks) {
    if (opts.chapters && p.section !== section) {
      section = p.section;
      if (p.section) blocks.push({ kind: 'heading', title: p.section, lines: [] });
      block = null;
      line = null;
    }
    if (!block) {
      block = { kind: null, title: null, lines: [] };
      blocks.push(block);
    }
    const same = line && line.series?.id === p.series?.id && line.seriesTitle === (p.series?.title ?? p.title) && line.volumeYear === (p.series ? p.series.volume_year : p.year);
    if (!same) {
      line = {
        line: 0, raw: '', seriesTitle: p.series?.title ?? p.title, volumeYear: p.series ? (p.series.volume_year ?? null) : p.year, numbers: [], assumedOneShot: false, checked: false, note: null,
        choices: p.series ? [p.series] : [], series: p.series, existing: [], details: [], cvVolumeId: p.cvVolumeId ?? null, publisher: p.publisher,
      } as ResolvedLine;
      block.lines.push(line);
    }
    if (line!.numbers.includes(p.number)) continue;
    line!.numbers.push(p.number);
    line!.existing.push(p.existing);
    line!.details!.push(details.get(p.key) ?? null);
  }
  return blocks.filter((b) => b.kind === 'heading' || b.lines.length);
}
