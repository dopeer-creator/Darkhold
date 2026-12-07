# Step 2 — Search and add (plan)

Add issues by searching, instead of typing them. One new tab in **Add issues**; everything after
"pick the issues" goes through the add path that already exists, so placement, chapters, Part of,
optional, read marks and Undo all work the same as typing.

## What already exists and gets reused

| Piece | Where | Used for |
|---|---|---|
| Wiki API helper, `seriesVolumes`, `searchWikiCovers`, `volumeCovers`, `issuePage`, `wikiFor` | `src/lib/wikis.ts` | Volumes of a title with cover, year, issue count; covers per issue |
| `searchVolumes`, `volumesNamed`, `volumeIndex`, `issueCredits`, `chooseVolume`, saved `cv_volume_id` | `src/lib/comicvine.ts` | Image / Dynamite / anything the wikis lack (needs the user's key) |
| Volume picker cards (wiki + Comic Vine results) | `src/app/covers.tsx` | Same look for search results: lifted into a shared card |
| `ParsedLine` → `resolveAgainstLibrary` → `ResolvedLine` | `src/domain/parser.ts` | Search picks become ordinary lines, matched to series already in the library (no second "X-Men Legacy") |
| `addIssueBlocks`, `placer`, `insertInOrder`, `recordAdd`, `allOptional` | `src/store/repo.ts` | Saving, placing by number, Part of, Undo (step 1) |
| WHERE / PART OF / I've read / Add them as optional / OptionalChip | `src/app/add-issues.tsx` | Unchanged; they sit above all three tabs |
| `fillDetailsFor` job (Comic Vine credits) | `src/store/store.tsx`, `ui/use-fill-details.ts` | Still available afterwards for anything search couldn't fill |
| Wiki volume memory `wiki:volume:<seriesId>` | `src/app/wiki-cover.tsx` | Saved on add, so covers and later steps use the same volume |

## New code

### 1. `src/lib/wikis.ts` — issue details (added)
- `volumeIssueNumbers(wiki, volume)`: issue numbers in "Batman Vol 4" (category members).
- `issueDetails(wiki, pages[])`: one request per 50 pages, reads `Writer1_1`, `Penciler1_1`,
  `StoryTitle1`, `ReleaseDate` / `Pubyear`+`Pubmonth`, image. Ported from the data scripts used for
  this year's fixes (same parsing that filled the library covers).

### 2. `src/lib/catalog.ts` — one search over every source (new)
```ts
type Source = 'marvel' | 'dc' | 'comicvine';
interface VolumeHit { source; ref; title; year; publisher; issues; cover; inLibrary?: Series }
interface IssueHit  { number; cover; release; story; writers; artists }
searchCatalog(q, { cvKey, lib }): Promise<VolumeHit[]>   // wikis first, Comic Vine if a key is set
volumeIssues(hit): Promise<IssueHit[]>                    // numbers + covers; details for picked ones
```
- Wikis: `seriesVolumes` for the typed title on both wikis, `searchWikiCovers` as fallback.
- Comic Vine: `searchVolumes`. Results merged; same title + year shown once, wiki preferred for
  Marvel/DC (sharper covers), Comic Vine kept for other publishers.
- Each hit is marked **In your library** when a series with that title and year exists.
- Year comes from the volume's #1, never guessed (the lesson from the Iron Man / ASM cover mix-ups).

### 3. `src/domain/parser.ts` + `src/store/repo.ts` — carry details through (small change)
- `ResolvedLine` gets optional `details?: (IssueDetails | null)[]` per number.
- `addIssueBlocks`, when it creates a new issue, fills cover, writers, artists, story title,
  release date from `details`. Existing issues: only blanks are filled — covers you chose are
  never replaced.
- `upcoming` set when the release date is after today (so #17–19-style issues show as upcoming).

### 4. `src/ui/catalog-search.tsx` + `src/ui/volume-card.tsx` (new), `add-issues.tsx` (third tab)
1. Search box (waits 0.4 s after typing). Results as volume cards: cover, title, year, publisher,
   issue count, source badge, In your library.
2. Tap a volume → issue grid with small covers. Issues already in this list are greyed; issues
   you own elsewhere show "have it". Pick by tap, a range (tap first, hold last), **All**, or
   **From #n on**. Per-issue Optional chip (same as today).
3. **Add it myself** always at the bottom → opens Type or paste with `Title (year) #` filled in.
4. The usual **Add N issues** button. `add()` turns picks into one block of `ResolvedLine`s and
   calls `addIssueBlocks` — so Undo, chapter placement, Part of and match-the-card just work.
5. Saves the picked volume on the series (`cv_volume_id` or the wiki volume key).

### 5. Failure cases
- Wiki unreachable / no results → message plus Add it myself.
- No Comic Vine key → wikis only, with a one-line pointer to Profile for other publishers.
- Offline → the tab says so; the other two tabs work as now.

### 6. Tests
- Wiki field parsing on saved sample pages (Batman Vol 4 16, an annual, a .1 issue).
- Picks → `ResolvedLine`: matches an existing series by title + year, makes one otherwise.
- Details fill blanks only; a cover already set is kept.
- In the offline app: search, add a range into a chapter, Undo.

## How later steps plug in
- **Step 3 Add a whole book:** catalog search finds the trade's wiki page → its contents list →
  the same picks → same add path, as one card.
- **Step 4 New issues:** for each Ongoing run, `volumeIssues` of its saved volume, minus what the
  run has → offered with Add / Not interested, added through the same path.
- **Step 5 Library check:** `issueDetails` compares year/cover/writer against the library.
- **Step 6 Import an event:** wiki event page → list of issues → picks → same path.

## Order of work
1. `wikis.ts` details + `catalog.ts` + parsing tests.
2. `ResolvedLine.details` and the fill-blanks rule in `repo.ts` + tests.
3. Search tab UI.
4. Offline-app test, lint, typecheck, push.
