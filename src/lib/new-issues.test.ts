import { describe, expect, it, vi } from 'vitest';

vi.mock('@/store/db', () => ({ getMeta: async () => null, setMeta: async () => undefined }));
vi.mock('@/store/repo', () => ({ addIssueBlocks: async () => undefined }));

const { mainTop } = await import('./new-issues');
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

describe('where a run is up to', () => {
  it('leaves out a one-off anniversary number (Daredevil #1–12 and #700)', () => {
    expect(mainTop([...range(1, 12), 700])).toBe(12);
  });
  it('follows a switch to legacy numbering (ASM #1–35, then #1000–1010)', () => {
    expect(mainTop([...range(1, 35), ...range(1000, 1010)])).toBe(1010);
  });
  it('takes a run that starts on legacy numbers as it is (Thor #801–806)', () => {
    expect(mainTop(range(801, 806))).toBe(806);
  });
});
