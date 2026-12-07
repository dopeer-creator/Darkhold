/**
 * Reading Marvel / DC wiki pages (Fandom wikitext). Pure functions, so they can be tested on saved pages.
 * Issue pages are named "Batman Vol 4 16"; books and events list their issues as page names.
 */

/** What an issue page says about itself. */
export interface IssueFacts {
  writers: string | null;
  artists: string | null;
  story: string | null;
  /** "2026-12-02", or the first of the month when only a month is known. */
  release: string | null;
  /** The main cover's file name, when the page names one. */
  image: string | null;
}

/** One field of a template: "| Writer1_1 = Matt Fraction". */
export function field(text: string, name: string): string {
  const m = new RegExp(`^\\|\\s*${name}\\s*=[ \\t]*(.*)$`, 'm').exec(text);
  return (m?.[1] ?? '').trim();
}

/** Wiki markup to plain text: links, templates, tags and quotes taken out. */
export function plain(s: string): string {
  return s
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/'{2,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "December 2, 2026", "2026-12-02" or "2026, December 2" → "2026-12-02". */
export function readDate(s: string): string | null {
  const t = plain(s);
  const iso = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (iso) return `${iso[1]}-${pad(+iso[2])}-${pad(+iso[3])}`;
  const y = /(\d{4})/.exec(t)?.[1];
  const mi = MONTHS.findIndex((m) => t.toLowerCase().includes(m));
  if (!y || mi < 0) return null;
  const d = /(?:^|\D)(\d{1,2})(?:,|\s|$)/.exec(t.replace(y, ''))?.[1];
  return `${y}-${pad(mi + 1)}-${pad(d ? +d : 1)}`;
}

/** First names in a credits field, comma separated ("Matt Fraction", or "A, B"). */
const names = (...vals: string[]) => {
  const out = [...new Set(vals.map(plain).filter(Boolean))];
  return out.length ? out.join(', ') : null;
};

/**
 * The day it went on sale. Marvel pages say so (ReleaseDate). DC pages give the cover month
 * (Month/Year) and the on-sale day (Day); DC's cover month runs two months ahead, so Batman #16,
 * cover-dated February 2027 with Day 2, came out on 2 December 2026.
 */
export function issueFacts(text: string, wiki?: 'marvel' | 'dc'): IssueFacts {
  let release = readDate(field(text, 'ReleaseDate'));
  if (!release) {
    const y = field(text, 'Pubyear') || field(text, 'Year');
    const m = field(text, 'Pubmonth') || field(text, 'Month');
    const day = field(text, 'Day');
    const mi = /^\d+$/.test(m) ? +m : MONTHS.indexOf(m.toLowerCase()) + 1;
    if (/^\d{4}$/.test(y) && wiki === 'dc' && mi > 0) {
      const sale = new Date(Date.UTC(+y, mi - 1 - 2, /^\d+$/.test(day) ? +day : 1));
      release = `${sale.getUTCFullYear()}-${pad(sale.getUTCMonth() + 1)}-${pad(sale.getUTCDate())}`;
    } else if (/^\d{4}$/.test(y)) release = `${y}-${pad(mi > 0 ? mi : 1)}-01`;
  }
  const image = (field(text, 'Image1') || field(text, 'Image')).replace(/^(File|Image):/i, '').trim() || null;
  return {
    writers: names(field(text, 'Writer1_1'), field(text, 'Writer1_2')),
    artists: names(field(text, 'Penciler1_1'), field(text, 'Penciler1_2')),
    story: plain(field(text, 'StoryTitle1')).replace(/^"|"$/g, '') || null,
    release,
    image,
  };
}

/** "Batman Annual Vol 4 1" → { base: "Batman Annual", vol: 4, volume: "Batman Annual Vol 4", number: "1" }. */
export function splitPage(title: string): { base: string; vol: number; volume: string; number: string } | null {
  const m = /^(.*) Vol (\d+) (\S+)$/.exec(title.trim());
  return m ? { base: m[1], vol: +m[2], volume: `${m[1]} Vol ${m[2]}`, number: m[3] } : null;
}

/** "Blackest Night #1" (DC's short form) → "Blackest Night #1" kept; the caller resolves it through redirects. */
const refName = (s: string) => s.split('|')[0].replace(/_/g, ' ').trim();

/** Infobox fields that name an issue but aren't part of the reading list. */
const SKIP = /^(Image\d*|Name|OfficialName|Title|First|Last|QuoteSource|Quotation|Speaker|Synopsis|Overview|HistoryText|Notes|Trivia|Recommended|Links|Creators|Protagonists|Antagonists|Heroes|Villains|Others|Locations|Reality|Universe|Aliases|Titles|Collected|See Also|Related)$/i;

const sectionName = (field: string) =>
  field === 'IssueList' || field === 'Contents'
    ? 'Contents'
    : field === 'TieIns' || /^tie/i.test(field)
    ? 'Tie-ins'
    : /^Part\d+$/.test(field) || field === 'Issues'
      ? 'Main'
      : field.replace(/([a-z])([A-Z])/g, '$1 $2');

/**
 * The issues a book or event page lists, in page order, each with the section it sits in
 * ("Main", "Tie-ins", "Prelude", or a === heading === inside the issue list). Books list
 * their contents as ReprintOf1..N; events as Part1..N, then lists of {{cl|…}} / {{c|…}}.
 */
export function listedIssues(text: string): { page: string; section: string }[] {
  const out: { page: string; section: string }[] = [];
  const seen = new Set<string>();
  const push = (page: string, section: string) => {
    const p = refName(page);
    if (!p || seen.has(p) || !/( Vol \d+ \S+| #\S+)$/.test(p)) return;
    seen.add(p);
    out.push({ page: p, section });
  };
  let section: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const f = /^\|\s*([A-Za-z_ ]+?\d*)\s*=\s*(.*)$/.exec(line);
    if (f) {
      const [, name, value] = f;
      const reprint = /^Reprint(?:Of|s?_?)\d+$/.test(name);
      if (reprint) {
        push(value.replace(/\s#(\S+)$/, ' $1'), 'Contents');
        section = null;
        continue;
      }
      section = SKIP.test(name) ? null : sectionName(name);
      if (section && /^Part\d+$/.test(name) && value) push(value, section);
    }
    const h = /^={2,}\s*(.*?)\s*={2,}$/.exec(line);
    if (h && section) section = plain(h[1]).replace(/["“”]/g, '') || section;
    if (!section) continue;
    for (const m of line.matchAll(/\{\{(?:cl|c|cvd|cid)\|([^}]+)\}\}/gi)) push(m[1], section);
  }
  return out;
}

/** DC's short form "Green Lantern #43" → { base: "Green Lantern", number: "43" }. */
export function splitShort(ref: string): { base: string; number: string } | null {
  const m = /^(.*\S) #(\S+)$/.exec(ref.trim());
  return m ? { base: m[1], number: m[2] } : null;
}

/** Wiki page title of a book (a trade, omnibus or other collection), from its name. */
export const isBookTitle = (t: string) => /\b(TPB|HC|GN|Omnibus|Epic Collection|Complete Collection|Compendium)\b|\(Collected\)|Deluxe Edition|Absolute Edition/i.test(t);

/** "Wolverine by Jason Aaron Omnibus Vol 1 1" → "Wolverine by Jason Aaron Omnibus"; a TPB's book number kept; DC's "(Collected)" dropped. */
export function bookName(page: string): string {
  const s = splitPage(page);
  if (s) return s.vol === 1 ? (s.number === '1' && !/TPB|Epic/.test(s.base) ? s.base : `${s.base} Vol. ${s.number}`) : `${s.base} Vol ${s.vol} ${s.number}`;
  return page.replace(/ \(Collected\)$/, '');
}

/** Whether a found title is about the search (so "Original Sin" doesn't bring Legion of Super-Heroes). */
export function about(title: string, query: string): boolean {
  const t = norm(title);
  const q = norm(query);
  return !!q && (t.includes(q) || (q.includes(t) && t.length >= 4));
}

const FILLER = new Set(['the', 'a', 'an', 'of', 'and', 'by', 'vol', 'volume', 'omnibus', 'tpb', 'hc', 'gn', 'collection', 'complete', 'epic', 'deluxe', 'edition', 'absolute', 'collected']);

/**
 * Whether a book's name has every word of the search that matters ("Wolverine by Jason Aaron Omnibus"
 * → wolverine, jason, aaron), so unrelated omnibuses the wiki search also brings are left out.
 */
export function mentions(title: string, query: string): boolean {
  const t = title.toLowerCase().replace(/&/g, 'and');
  const words = query.toLowerCase().replace(/&/g, 'and').split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w));
  return words.every((w) => t.includes(w));
}

/** Whether a page is an event or story-arc page (its infobox template). */
export const isEventText = (text: string) => /^\s*\{\{(Marvel|DC) Database:(Event|Storyline|Story Arc) Template/i.test(text);

/** Comparable title: "Batman and Robin" = "Batman & Robin", "The Flash" = "Flash". */
export const sameTitle = (a: string, b: string) => norm(a) === norm(b);
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/^the /, '')
    .replace(/[^a-z0-9]/g, '');
