import { describe, expect, it } from 'vitest';

import { libraryCheck } from './check';
import { buildLibrary } from './library';
import type { Collection, Entry, Issue, Series } from './types';

const series = (id: string, title: string, volume_year: number | null): Series => ({ id, title, volume_year, publisher: 'DC' });
const issue = (id: string, series_id: string, number: string, cover_path: string | null = `c-${id}`): Issue => ({
  id, series_id, number, label: null, status: 'unread', completed_at: null, date_precision: 'unknown', rating: null, notes: null, cover_path, pub_year: 2020,
});
const coll = (id: string, kind: Collection['kind']): Collection => ({
  id, kind, title: id, publisher: null, writer: null, artist: null, characters: null, start_year: null, end_year: null, description: null, cover_path: null, on_hold: false, ongoing: false, rating: null, notes: null,
});
let n = 0;
const line = (parent: string, e: Partial<Entry>): Entry => ({ id: e.id ?? `e${++n}`, parent_id: parent, position: ++n, child_issue_id: null, child_collection_id: null, via_collection_id: null, note: null, ...e });

describe('library check', () => {
  const nums = ['1', '2', '3', '4', '6', '7', '8.NOW', '9', '20'];
  const lib = buildLibrary({
    series: [series('bat', 'Batman', 2016), series('bat2', 'The Batman', 2016), series('rob', 'Robin', null)],
    issues: [
      ...nums.map((x) => issue(`b${x}`, 'bat', x)),
      issue('r1', 'rob', '1', 'c-b1'),
      issue('r2', 'rob', '2', null),
      { ...issue('r3', 'rob', '3', null), release_on: '2026-12', upcoming: true } as Issue,
      issue('x1', 'bat2', '1', 'https://comicvine/image_not_available.jpg'),
      issue('x2', 'bat2', '2', 'https://comicvine/image_not_available.jpg'),
    ],
    collections: [coll('run', 'run'), coll('era', 'crisis')],
    entries: [
      ...nums.map((x) => line('run', { child_issue_id: `b${x}` })),
      line('era', { id: 'h1', heading: 'Start' }),
      line('era', { child_issue_id: 'b1' }),
      line('era', { id: 'again', child_issue_id: 'b1' }),
      line('era', { id: 'h2', heading: 'Nothing here' }),
      line('era', { id: 'h3', heading: 'Later' }),
      line('era', { child_issue_id: 'r1' }),
    ],
  });
  const found = libraryCheck(lib, '2026-12-07');
  const of = (kind: string) => found.filter((f) => f.kind === kind);

  it('finds a series typed twice (The / no The, same year)', () => {
    expect(of('double-series').map((f) => f.seriesIds)).toEqual([['bat', 'bat2']]);
  });
  it('finds a series with no start year', () => {
    expect(of('no-year').map((f) => f.seriesIds)).toEqual([['rob']]);
  });
  it('finds one cover on two different issues, but not site placeholders', () => {
    expect(of('shared-cover').map((f) => f.issueIds)).toEqual([['b1', 'r1']]);
  });
  it('finds out issues with no cover, not one due this month with no day yet', () => {
    expect(of('no-cover').map((f) => [f.seriesIds, f.detail])).toEqual([[['rob'], '#2']]);
  });
  it('finds the same issue twice in a list, and the repeat is the one to remove', () => {
    expect(of('twice-in-list').map((f) => f.entryIds)).toEqual([['again']]);
  });
  it('finds a chapter with nothing under it', () => {
    expect(of('empty-chapter').map((f) => f.entryIds)).toEqual([['h2']]);
  });
  it('finds a small gap in a run, not a big jump; #8.NOW fills #8', () => {
    expect(of('gap').map((f) => f.detail)).toEqual(['Batman (2016): #5 not in the run.']);
  });
});
