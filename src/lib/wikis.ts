/**
 * Covers from the Marvel and DC wikis (Marvel Database and DC Database on Fandom). No key needed.
 * Their files are full size, so they're the place to go when a Comic Vine cover is blurry.
 * Issue pages are named "Daredevil Vol 8 1", and each has a main cover file "Daredevil Vol 8 1.jpg"
 * plus variants ("Daredevil Vol 8 1 Kuder Variant.jpg").
 */

import { issueFacts, type IssueFacts } from '@/domain/wikitext';

export type Wiki = 'marvel' | 'dc';
export const WIKIS: Record<Wiki, { name: string; host: string }> = {
  marvel: { name: 'Marvel wiki', host: 'marvel.fandom.com' },
  dc: { name: 'DC wiki', host: 'dc.fandom.com' },
};

/** The wiki for a publisher, or null when neither has it. */
export function wikiFor(publisher: string | null | undefined): Wiki | null {
  if (!publisher) return null;
  if (/marvel/i.test(publisher)) return 'marvel';
  if (/^dc\b|dc comics/i.test(publisher)) return 'dc';
  return null;
}

/** One cover to pick: the wiki page it belongs to and the image. */
export interface WikiCover {
  /** "Daredevil Vol 8 1", or a file's name for a variant. */
  title: string;
  /** What to show under it: "Daredevil (2023) #1", "Kuder Variant". */
  label: string;
  image: string;
  year: number | null;
  /** For a volume: how many issues the wiki lists in it. */
  issues?: number | null;
}

type Page = { title: string; missing?: string; original?: { source: string }; categories?: { title: string }[]; imageinfo?: { url: string }[]; categoryinfo?: { pages: number } };

async function ask(wiki: Wiki, params: Record<string, string>): Promise<{ query?: { pages?: Record<string, Page>; search?: { title: string }[] } }> {
  const url = `https://${WIKIS[wiki].host}/api.php?format=json&origin=*&${new URLSearchParams(params).toString()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${WIKIS[wiki].name} answered ${res.status}`);
  return res.json();
}

const pagesOf = (d: Awaited<ReturnType<typeof ask>>) => Object.values(d.query?.pages ?? {});
const releaseYear = (p: Page) => {
  for (const c of p.categories ?? []) {
    const m = /Released in (\d{4})|^Category:(\d{4}),/.exec(c.title);
    if (m) return Number(m[1] ?? m[2]);
  }
  return null;
};
/** Wiki file names use spaces in titles and underscores nowhere: "Daredevil Vol 8 1" → "File:Daredevil Vol 8 1.jpg". */
const fileFor = (page: string) => `File:${page}.jpg`;

/** The image addresses for some files (missing files are left out). */
async function fileUrls(wiki: Wiki, files: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < files.length; i += 50) {
    const d = await ask(wiki, { action: 'query', prop: 'imageinfo', iiprop: 'url', titles: files.slice(i, i + 50).join('|') });
    for (const p of pagesOf(d)) if (p.imageinfo?.[0]?.url) out.set(p.title, p.imageinfo[0].url);
  }
  return out;
}

/** How many issues each volume has: the wiki files every issue of "Daredevil Vol 8" under that category. */
async function issueCounts(wiki: Wiki, volumes: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < volumes.length; i += 50) {
    const d = await ask(wiki, { action: 'query', prop: 'categoryinfo', titles: volumes.slice(i, i + 50).map((v) => `Category:${v}`).join('|') });
    for (const p of pagesOf(d)) if (p.categoryinfo?.pages) out.set(p.title.replace(/^Category:/, ''), p.categoryinfo.pages);
  }
  return out;
}

/** Search the wiki (a trade, an omnibus, an issue) and get each page's main cover. */
export async function searchWikiCovers(wiki: Wiki, query: string): Promise<WikiCover[]> {
  const d = await ask(wiki, { action: 'query', generator: 'search', gsrsearch: query, gsrnamespace: '0', gsrlimit: '30', prop: 'pageimages|categories', piprop: 'original', cllimit: 'max' });
  // Comics and collected editions are all "… Vol N" pages; characters and creators aren't, and their pictures aren't covers.
  const pages = pagesOf(d).filter((p) => p.original?.source && / Vol \d+/.test(p.title));
  const main = await fileUrls(wiki, pages.map((p) => fileFor(p.title)));
  // A volume page ("Daredevil Vol 8", no issue number) gets its issue count, like Comic Vine's series do.
  const counts = await issueCounts(wiki, pages.filter((p) => / Vol \d+$/.test(p.title)).map((p) => p.title));
  const years = await releaseYears(wiki, pages.filter((p) => releaseYear(p) == null).map((p) => p.title));
  return pages.map((p) => ({ title: p.title, label: p.title, image: main.get(fileFor(p.title)) ?? p.original!.source, year: releaseYear(p) ?? years.get(p.title) ?? null, issues: counts.get(p.title) ?? null }));
}

/**
 * Each wiki volume of a series ("Daredevil Vol 1" … "Vol 9") with its first issue's cover and year,
 * the one closest to `year` first, so the right volume can be picked by looking.
 */
export async function seriesVolumes(wiki: Wiki, title: string, year: number | null): Promise<(WikiCover & { volume: string })[]> {
  const names = Array.from({ length: 20 }, (_, i) => `${title} Vol ${i + 1}`);
  const found = [...(await existingPages(wiki, names.map((n) => `${n} 1`)))].map((title) => ({ title }));
  const [covers, counts, years] = await Promise.all([
    fileUrls(wiki, found.map((p) => fileFor(p.title))),
    issueCounts(wiki, found.map((p) => p.title.replace(/ 1$/, ''))),
    releaseYears(wiki, found.map((p) => p.title)),
  ]);
  const out = found
    .map((p) => {
      const volume = p.title.replace(/ 1$/, '');
      return { volume, title: p.title, label: volume, image: covers.get(fileFor(p.title)) ?? '', year: years.get(p.title) ?? null, issues: counts.get(volume) ?? null };
    })
    .filter((v) => v.image);
  return out.sort((a, b) => (year == null ? 0 : Math.abs((a.year ?? 9999) - year) - Math.abs((b.year ?? 9999) - year)) || a.volume.localeCompare(b.volume, undefined, { numeric: true }));
}

/** The main cover for each issue number of one wiki volume ("Daredevil Vol 8"). */
export async function volumeCovers(wiki: Wiki, volume: string, numbers: string[]): Promise<Map<string, string>> {
  const files = await fileUrls(wiki, numbers.map((n) => fileFor(`${volume} ${n}`)));
  const out = new Map<string, string>();
  for (const n of numbers) {
    const url = files.get(fileFor(`${volume} ${n}`));
    if (url) out.set(n, url);
  }
  return out;
}

/** An issue's main cover and every variant the wiki has for it, main first. */
export async function issueCovers(wiki: Wiki, page: string): Promise<WikiCover[]> {
  const d = await ask(wiki, { action: 'query', list: 'search', srnamespace: '6', srsearch: `"${page}"`, srlimit: '50' });
  const names = (d.query?.search ?? []).map((s) => s.title).filter((t) => t === fileFor(page) || t.startsWith(`File:${page} `));
  // "Daredevil Vol 8 1" also matches "Daredevil Vol 8 10": keep only this issue's own files.
  const own = names.filter((t) => t === fileFor(page) || !/^\d/.test(t.slice(`File:${page} `.length)));
  const urls = await fileUrls(wiki, [fileFor(page), ...own]);
  const list = [...new Set([fileFor(page), ...own])].filter((t) => urls.has(t));
  return list.map((t) => ({ title: t, label: t === fileFor(page) ? 'Main cover' : t.slice(`File:${page} `.length).replace(/\.\w+$/, ''), image: urls.get(t)!, year: null }));
}

/** The wiki page for an issue of a series: its volume (found by year), then the issue. */
export async function issuePage(wiki: Wiki, title: string, year: number | null, number: string, volume?: string | null): Promise<string | null> {
  const vol = volume ?? (await seriesVolumes(wiki, title, year))[0]?.volume;
  return vol ? `${vol} ${number}` : null;
}

// ── Reading pages (search and add, new issues, library check) ──

async function raw(wiki: Wiki, params: Record<string, string>): Promise<any> {
  const url = `https://${WIKIS[wiki].host}/api.php?format=json&origin=*&${new URLSearchParams(params).toString()}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${WIKIS[wiki].name} answered ${res.status}`);
  return res.json();
}

/**
 * The text of some pages, 50 per request, following redirects (DC's "Blackest Night #1" lands on
 * "Blackest Night Vol 1 1"). Keyed by the name asked for; `title` is where it landed.
 */
export async function pageTexts(wiki: Wiki, titles: string[]): Promise<Map<string, { title: string; text: string }>> {
  const out = new Map<string, { title: string; text: string }>();
  const unique = [...new Set(titles)];
  for (let i = 0; i < unique.length; i += 50) {
    const part = unique.slice(i, i + 50);
    const d = await raw(wiki, { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', redirects: '1', titles: part.join('|') });
    const norm = new Map<string, string>((d.query?.normalized ?? []).map((n: { from: string; to: string }) => [n.to, n.from]));
    const redir = new Map<string, string>((d.query?.redirects ?? []).map((r: { from: string; to: string }) => [r.to, r.from]));
    for (const p of Object.values(d.query?.pages ?? {}) as { title: string; revisions?: { slots?: { main?: { '*'?: string } } }[] }[]) {
      const text = p.revisions?.[0]?.slots?.main?.['*'];
      if (!text) continue;
      let asked = redir.get(p.title) ?? p.title;
      asked = norm.get(asked) ?? asked;
      out.set(asked, { title: p.title, text });
      out.set(p.title, { title: p.title, text });
    }
  }
  return out;
}

/** Writer, artist, story, release date and main cover for some issue pages. */
export async function issueDetails(wiki: Wiki, pages: string[]): Promise<Map<string, IssueFacts & { page: string; cover: string | null }>> {
  const texts = await pageTexts(wiki, pages);
  const facts = new Map(pages.map((p) => [p, texts.get(p)] as const).filter((x): x is [string, { title: string; text: string }] => !!x[1]).map(([p, t]) => [p, { page: t.title, ...issueFacts(t.text, wiki) }]));
  const files = [...facts.values()].flatMap((f) => [f.image ? `File:${f.image}` : null, fileFor(f.page)]).filter((x): x is string => !!x);
  const urls = await fileUrls(wiki, files);
  const out = new Map<string, IssueFacts & { page: string; cover: string | null }>();
  for (const [p, f] of facts) out.set(p, { ...f, cover: (f.image ? urls.get(`File:${f.image.replace(/_/g, ' ')}`) : undefined) ?? urls.get(fileFor(f.page)) ?? null });
  return out;
}

/** The issue numbers the wiki has for a volume ("Batman Vol 4" → 1, 2, … 19), solicited ones included. */
export async function volumeNumbers(wiki: Wiki, volume: string): Promise<string[]> {
  const out: string[] = [];
  let cont: string | undefined;
  do {
    const d = await raw(wiki, { action: 'query', list: 'categorymembers', cmtitle: `Category:${volume}`, cmnamespace: '0', cmlimit: '500', ...(cont ? { cmcontinue: cont } : {}) });
    for (const m of d.query?.categorymembers ?? []) {
      const t: string = m.title;
      if (t.startsWith(`${volume} `)) {
        const n = t.slice(volume.length + 1);
        if (/^[\w.]+$/.test(n)) out.push(n);
      }
    }
    cont = d.continue?.cmcontinue;
  } while (cont);
  return [...new Set(out)].sort((a, b) => parseFloat(a) - parseFloat(b) || a.localeCompare(b));
}

/** Page titles a free-text search finds (issues, volumes, books, events). */
export async function searchTitles(wiki: Wiki, query: string, limit = 30): Promise<string[]> {
  const d = await raw(wiki, { action: 'query', list: 'search', srsearch: query, srnamespace: '0', srlimit: String(limit) });
  return (d.query?.search ?? []).map((s: { title: string }) => s.title);
}

/** Covers for any pages (a book, an event), by their main image or "<page>.jpg". */
export async function pageCovers(wiki: Wiki, pages: string[]): Promise<Map<string, string>> {
  const d = pages.length ? await raw(wiki, { action: 'query', prop: 'pageimages', piprop: 'original', titles: pages.slice(0, 50).join('|') }) : null;
  const out = new Map<string, string>();
  for (const p of Object.values(d?.query?.pages ?? {}) as { title: string; original?: { source: string } }[]) if (p.original?.source) out.set(p.title, p.original.source);
  return out;
}

/** The main cover of each issue page ("Batman Vol 4 16" → its .jpg). */
export async function issueCoverUrls(wiki: Wiki, pages: string[]): Promise<Map<string, string>> {
  const urls = await fileUrls(wiki, pages.map(fileFor));
  const out = new Map<string, string>();
  for (const p of pages) {
    const u = urls.get(fileFor(p));
    if (u) out.set(p, u);
  }
  return out;
}

/** Start year of each volume of some titles ("Green Lantern" → Vol 1 1960 … Vol 5 2011), from each #1's categories. */
export async function volumeYears(wiki: Wiki, bases: string[]): Promise<Map<string, { volume: string; year: number }[]>> {
  const titles = [...new Set(bases)].flatMap((b) => Array.from({ length: 20 }, (_, i) => `${b} Vol ${i + 1} 1`));
  const out = new Map<string, { volume: string; year: number }[]>();
  for (const [page, year] of await releaseYears(wiki, titles)) {
    const m = /^(.*) Vol (\d+) 1$/.exec(page);
    if (m) out.set(m[1], [...(out.get(m[1]) ?? []), { volume: `${m[1]} Vol ${m[2]}`, year }]);
  }
  return out;
}

/**
 * The year each page's comic came out. Marvel pages carry hundreds of categories (everyone who
 * appears), more than one answer holds, so only the year ones are asked for: Marvel's
 * "Comics Released in 2026", DC's plain "2026". Missing pages are left out.
 */
export async function releaseYears(wiki: Wiki, titles: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(titles)];
  const last = new Date().getFullYear() + 1;
  const cats = Array.from({ length: last - 1934 }, (_, i) => (wiki === 'marvel' ? `Category:Comics Released in ${1935 + i}` : `Category:${1935 + i}`));
  for (let i = 0; i < unique.length; i += 50) {
    for (let j = 0; j < cats.length; j += 50) {
      let cont: Record<string, string> = {};
      do {
        const d = await raw(wiki, { action: 'query', prop: 'categories', cllimit: 'max', titles: unique.slice(i, i + 50).join('|'), clcategories: cats.slice(j, j + 50).join('|'), ...cont });
        for (const p of Object.values(d.query?.pages ?? {}) as Page[]) {
          for (const c of p.categories ?? []) {
            const y = Number(/(\d{4})$/.exec(c.title)?.[1]);
            if (y && (!out.has(p.title) || y < out.get(p.title)!)) out.set(p.title, y);
          }
        }
        cont = d.continue ?? {};
      } while (cont.clcontinue);
    }
  }
  return out;
}

/** Which of some pages exist. */
export async function existingPages(wiki: Wiki, titles: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const unique = [...new Set(titles)];
  for (let i = 0; i < unique.length; i += 50) {
    const d = await ask(wiki, { action: 'query', prop: 'info', titles: unique.slice(i, i + 50).join('|') });
    for (const p of pagesOf(d)) if (p.missing === undefined) out.add(p.title);
  }
  return out;
}
