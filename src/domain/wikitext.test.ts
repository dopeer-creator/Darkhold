import { describe, expect, it } from 'vitest';

import { issueFacts, listedIssues, readDate, sameTitle, splitPage } from './wikitext';

const ISSUE = `{{DC Database:Comic Template
| Image1                  = Batman Vol 4 16.jpg
| ReleaseDate             = December 2, 2026
| Pubyear                 = 2027
| Pubmonth                = February
| Writer1_1               = [[Matt Fraction]]
| Penciler1_1             = [[Jorge Jiménez]]
| StoryTitle1             = The Assassination of Bruce Wayne, Part Two
}}`;

describe('issue pages', () => {
  it('reads credits, story, release and cover file', () => {
    expect(issueFacts(ISSUE)).toEqual({ writers: 'Matt Fraction', artists: 'Jorge Jiménez', story: 'The Assassination of Bruce Wayne, Part Two', release: '2026-12-02', image: 'Batman Vol 4 16.jpg' });
  });
  it('falls back to the cover month when there is no release date', () => {
    expect(issueFacts('| Pubyear = 1980\n| Pubmonth = 8').release).toBe('1980-08-01');
    expect(issueFacts('| Year = 2010\n| Month = January').release).toBe('2010-01-01');
  });
  it('reads dates in the wiki forms', () => {
    expect(readDate('2023-11-29')).toBe('2023-11-29');
    expect(readDate('November 29, 2023')).toBe('2023-11-29');
    expect(readDate('')).toBeNull();
  });
  it('splits page names', () => {
    expect(splitPage('Batman Annual Vol 4 1')).toEqual({ base: 'Batman Annual', vol: 4, volume: 'Batman Annual Vol 4', number: '1' });
    expect(splitPage('Invincible Iron Man Vol 1 500.1')?.number).toBe('500.1');
    expect(splitPage('Original Sin (Event)')).toBeNull();
  });
});

describe('books and events', () => {
  it('reads a book’s contents in order', () => {
    const book = '| ReprintOf1 = Wolverine Vol 3 56\n| ReprintOf2 = Wolverine Vol 3 #62\n| Reprints3 = Manifest Destiny Vol 1 1';
    expect(listedIssues(book).map((x) => x.page)).toEqual(['Wolverine Vol 3 56', 'Wolverine Vol 3 62', 'Manifest Destiny Vol 1 1']);
  });
  it('reads a Marvel event: parts, then tie-ins; infobox issues left out', () => {
    const ev = `| First = Original Sin Vol 1 0
| Part1 = Original Sin Vol 1 0
| Part2 = Original Sin Vol 1 1
| TieIns = * {{cl|Avengers Vol 5 29}}
* {{cl|Daredevil Vol 4 6}}
| Notes = see {{cl|Uncanny X-Men Vol 3 1}}`;
    expect(listedIssues(ev)).toEqual([
      { page: 'Original Sin Vol 1 0', section: 'Main' },
      { page: 'Original Sin Vol 1 1', section: 'Main' },
      { page: 'Avengers Vol 5 29', section: 'Tie-ins' },
      { page: 'Daredevil Vol 4 6', section: 'Tie-ins' },
    ]);
  });
  it('reads a DC event: headings inside the issue list, short names kept for redirects', () => {
    const ev = `| QuoteSource = Green Lantern Vol 4 6
| Issues =
===Core Issues===
* {{c|Blackest Night #0}}
* {{c|Blackest Night #1}}
===Tie-ins===
* {{c|Green Lantern #43}}`;
    expect(listedIssues(ev)).toEqual([
      { page: 'Blackest Night #0', section: 'Core Issues' },
      { page: 'Blackest Night #1', section: 'Core Issues' },
      { page: 'Green Lantern #43', section: 'Tie-ins' },
    ]);
  });
  it('compares titles loosely', () => {
    expect(sameTitle('Batman and Robin', 'Batman & Robin')).toBe(true);
    expect(sameTitle('The Flash', 'Flash')).toBe(true);
    expect(sameTitle('X-Men', 'X-Men: Legacy')).toBe(false);
  });
});

describe('book search', () => {
  it('keeps books with every word of the search that matters', async () => {
    const { mentions } = await import('./wikitext');
    expect(mentions('Wolverine by Jason Aaron: The Complete Collection TPB Vol 1 1', 'Wolverine by Jason Aaron Omnibus')).toBe(true);
    expect(mentions('Legion of Super-Heroes: Five Years Later Omnibus Vol 1 2', 'Wolverine by Jason Aaron Omnibus')).toBe(false);
    expect(mentions('Blackest Night (Collected)', 'blackest night')).toBe(true);
  });
});
