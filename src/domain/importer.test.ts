import { describe, expect, it } from 'vitest';

import { type ExportFile, planImport } from './importer';
import { buildLibrary } from './library';
import type { Collection, Entry, Issue, Series } from './types';

const series: Series[] = [{ id: 's', title: 'Alpha', volume_year: 2020, publisher: 'Marvel' } as Series];
const issue = (n: number) => ({ id: `i${n}`, series_id: 's', number: String(n), label: null, status: 'unread', completed_at: null, date_precision: 'unknown', rating: null, notes: null, cover_path: null, pub_year: 2020 }) as Issue;
const line = (id: string, position: number, x: Partial<Entry>): Entry => ({ id, parent_id: 'c', position, child_issue_id: null, child_collection_id: null, via_collection_id: null, note: null, ...x });
const collections = [{ id: 'c', kind: 'crisis', title: 'Order' } as Collection];
const file = (entries: Entry[]): ExportFile => ({ format: 'darkhold-export', version: 1, series, issues: [issue(1), issue(2)], collections, entries, read_log: [] });
let n = 0;
const run = (entries: Entry[], f: ExportFile) => planImport(buildLibrary({ series, issues: [issue(1), issue(2)], collections, entries }), f, () => `new${n++}`);
const lines = [line('h1', 1, { heading: 'Part One' }), line('a', 2, { child_issue_id: 'i1' }), line('h2', 3, { heading: 'Interlude' }), line('b', 4, { child_issue_id: 'i2' }), line('h3', 5, { heading: 'Interlude' })];

describe('importing a list you already have', () => {
  it('adds nothing the second time, chapter headings included', () => {
    expect(run(lines, file(lines)).entries).toEqual([]);
  });
  it('adds only the chapter that is missing', () => {
    expect(run(lines.slice(0, 2), file(lines.slice(0, 3))).entries.map((e) => e.heading)).toEqual(['Interlude']);
  });
  it('keeps two chapters with the same title', () => {
    expect(run([], file(lines)).entries.map((e) => e.heading ?? 'issue')).toEqual(['Part One', 'issue', 'Interlude', 'issue', 'Interlude']);
    expect(run(lines.slice(0, 4), file(lines)).entries.map((e) => e.heading)).toEqual(['Interlude']);
  });
});
