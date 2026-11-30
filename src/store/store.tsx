import type { Session } from '@supabase/supabase-js';
import { useSQLiteContext, type SQLiteDatabase } from 'expo-sqlite';
import { createContext, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';

import { creditsSummary } from '@/domain/credits';
import { collectionStatus, type Library } from '@/domain/library';
import { scopeLibrary, scopeReadLog, WORDS, type Words } from '@/domain/modes';
import { releaseRadar } from '@/domain/radar';
import { FORMATS, type Format, type ReadLog } from '@/domain/types';
import { fetchMissingCovers, fillDetails, getComicVineKey, setRequestGate } from '@/lib/comicvine';
import { supabase, supabaseConfigured } from '@/lib/supabase';
import { getMeta, setMeta, TABLES, touchAll } from './db';
import { Live, SavedNotShown, type Preview, type Snapshot } from './live';
import { loadSnapshot, setCurrentFormat, updateCollection } from './repo';
import { keepSchedules } from './schedule';
import { syncNow } from './sync';

export type SyncState = { state: 'idle' | 'syncing' | 'error'; message?: string; at?: string };

/** A Comic Vine job that keeps going while you move around the app. */
export type Job = { kind: 'covers' | 'details'; busy: boolean; status: string; collectionId?: string };

interface Store {
  /** Everything in the mode you're in (Comics, Manga or Books Darkhold). */
  lib: Library;
  readLog: ReadLog[];
  /** Every mode at once, for the few places that look across them (search hints, the avatar dot). */
  fullLib: Library;
  mode: Format;
  setMode: (mode: Format) => void;
  words: Words;
  /** Unread issues or chapters out now, per mode: the avatar's dot for the modes you're not in. */
  news: Record<Format, number>;
  ready: boolean;
  /** undefined while checking; null when signed out. */
  session: Session | null | undefined;
  /**
   * Runs a change against the phone copy, updates the screens, then uploads shortly after. Changes are saved one at
   * a time. With a preview, the screens show it at once instead of after it's saved. Never call `act` inside `act`.
   */
  act: <R>(fn: (db: SQLiteDatabase, lib: Library) => Promise<R>, preview?: Preview) => Promise<R>;
  syncNow: () => Promise<void>;
  signOut: () => Promise<void>;
  /** The running (or last finished) Comic Vine job. */
  job: Job | null;
  /** Finds covers for every issue without one. False when there's no key or a job is already running. */
  findCovers: () => Promise<boolean>;
  /** Fills writer & artist details for these issues (and the list's main writers when it has none). */
  fillDetailsFor: (issueIds: string[], collectionId?: string, force?: boolean) => Promise<boolean>;
  stopJob: () => void;
  clearJob: () => void;
  /** Lists you were reading that just got finished, for Home to celebrate. */
  finished: string[];
  dismissFinished: (id: string) => void;
}

const Ctx = createContext<Store | null>(null);
/** Apart from the rest: it changes several times per sync, and only the few places that show it should redraw. */
const SyncCtx = createContext<SyncState>({ state: 'idle' });

/** A change that couldn't be saved (or shown). `count` is how many since the message was last closed. */
export type SaveProblem = { title: string; text: string; detail: string; count: number };
const ProblemCtx = createContext<{ problem: SaveProblem | null; dismiss: () => void }>({ problem: null, dismiss: () => undefined });
/** Apart from the rest too: the tabs only need to know whether you're signed in. */
const SessionCtx = createContext<Session | null | undefined>(undefined);

export function StoreProvider({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [session, setSession] = useState<Session | null | undefined>(supabaseConfigured ? undefined : null);
  const [sync, setSync] = useState<SyncState>({ state: 'idle' });
  const running = useRef(false);
  const again = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [finished, setFinished] = useState<string[]>([]);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const jobRunning = useRef(false);
  const jobStop = useRef(false);
  const lastRefresh = useRef(0);
  const [mode, setModeState] = useState<Format>('comic');

  // The mode is this phone's choice, kept with the phone's copy of the library.
  useEffect(() => {
    getMeta(db, 'mode').then((m) => {
      const f = (FORMATS as string[]).includes(m ?? '') ? (m as Format) : 'comic';
      setCurrentFormat(f);
      setModeState(f);
    });
  }, [db]);
  const setMode = useCallback(
    (f: Format) => {
      setCurrentFormat(f);
      setModeState(f);
      setMeta(db, 'mode', f);
    },
    [db],
  );

  // Comic Vine requests wait while the app is in the background and carry on when it's back in front.
  useEffect(() => {
    setRequestGate(
      () =>
        new Promise<void>((resolve) => {
          if (AppState.currentState === 'active') return resolve();
          const sub = AppState.addEventListener('change', (state) => {
            if (state === 'active') {
              sub.remove();
              resolve();
            }
          });
        }),
    );
  }, []);

  // The library in memory. It tells the screens what to show, now and after every change.
  const [live] = useState(() => {
    let shown: Snapshot | null = null;
    return new Live(db, (next) => {
      const prev = shown;
      shown = next;
      setSnap(next);
      // A list switched to Reading now that this change finished: Home shows a little celebration.
      if (!prev || prev.lib === next.lib) return;
      const done = [...prev.lib.collections.values()]
        .filter((c) => c.reading_now && !c.on_hold && collectionStatus(prev.lib, c.id) === 'reading' && collectionStatus(next.lib, c.id) === 'completed')
        .map((c) => c.id);
      if (done.length) setFinished((f) => [...f, ...done.filter((id) => !f.includes(id))]);
    });
  });
  const refresh = useCallback(() => live.refresh(), [live]);

  useEffect(() => {
    live.start();
  }, [live]);

  useEffect(() => {
    if (!supabaseConfigured) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_event, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  const runSync = useCallback(async () => {
    if (!session) return;
    if (running.current) {
      again.current = true;
      return;
    }
    running.current = true;
    // A change made while a sync is running asks for one more round.
    do {
      again.current = false;
      setSync((s) => ({ ...s, state: 'syncing' }));
      try {
        await syncNow(db, (job) => live.alone(job));
        setSync({ state: 'idle', at: new Date().toISOString() });
        await refresh();
        // Manga schedules: the next chapter on Release radar, and AniList's word on a hiatus (once a day).
        if (await live.act((d, l) => keepSchedules(d, l))) again.current = true;
      } catch (e) {
        setSync({ state: 'error', message: e instanceof Error ? e.message : String(e) });
        break;
      }
    } while (again.current);
    running.current = false;
  }, [db, live, session, refresh]);

  // Sync on sign-in and whenever the app comes back to the front.
  useEffect(() => {
    const first = setTimeout(runSync, 0);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') runSync();
    });
    return () => {
      clearTimeout(first);
      sub.remove();
    };
  }, [runSync]);

  const act = useCallback(
    async <R,>(fn: (db: SQLiteDatabase, lib: Library) => Promise<R>, preview?: Preview) => {
      try {
        return await live.act(fn, preview);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        const saved = e instanceof SavedNotShown;
        setProblem((was) => {
          const count = (was?.count ?? 0) + 1;
          if (saved) return { title: 'Saved, but this screen is behind', text: 'Close and reopen the app to see it.', detail, count };
          const many = count > 1;
          return {
            title: many ? `${count} changes weren’t saved` : 'That wasn’t saved',
            text: preview ? (many ? 'They’ve been taken back. Try again.' : 'It’s been taken back. Try again.') : 'Try again.',
            detail,
            count,
          };
        });
        throw e;
      } finally {
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(runSync, 1500);
      }
    },
    [live, runSync],
  );

  /** Runs one long Comic Vine job. Screens refresh every few seconds, so covers show up as they're found. */
  const runJob = useCallback(
    async (start: Job, work: (db: SQLiteDatabase, lib: Library, progress: (status: string) => void, shouldStop: () => boolean) => Promise<string>) => {
      if (jobRunning.current) return false;
      jobRunning.current = true;
      jobStop.current = false;
      setJob(start);
      const progress = (status: string) => {
        setJob({ ...start, status });
        const now = Date.now();
        if (now - lastRefresh.current > 4000) {
          lastRefresh.current = now;
          refresh();
        }
      };
      try {
        const current = await live.current();
        // Comic Vine jobs only ever look at comics.
        const summary = await work(db, scopeLibrary(current.lib, 'comic'), progress, () => jobStop.current);
        setJob({ ...start, busy: false, status: summary });
      } catch (e) {
        setJob({ ...start, busy: false, status: e instanceof Error ? e.message : String(e) });
      } finally {
        jobRunning.current = false;
        await refresh();
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(runSync, 1500);
      }
      return true;
    },
    [db, live, refresh, runSync],
  );

  const findCovers = useCallback(async () => {
    const key = await getComicVineKey(db);
    if (!key) return false;
    return runJob({ kind: 'covers', busy: true, status: 'Starting…' }, async (d, l, progress, shouldStop) => {
      const r = await fetchMissingCovers(d, l, key, (done, total, title) => progress(`Series ${done} of ${total}: ${title}`), undefined, shouldStop);
      const found = `Found ${r.found} cover${r.found === 1 ? '' : 's'}.`;
      const missing = r.missing
        ? ` ${r.missing} not found${r.seriesNotFound.length ? ` (no match for: ${r.seriesNotFound.slice(0, 4).join(', ')}${r.seriesNotFound.length > 4 ? '…' : ''})` : ''} — paste links for those on the issue page.`
        : '';
      return r.stoppedEarly ? `${found} Stopped: ${r.stoppedEarly}. Run it again to carry on.` : found + missing;
    });
  }, [db, runJob]);

  const fillDetailsFor = useCallback(
    async (issueIds: string[], collectionId?: string, force = false) => {
      const key = await getComicVineKey(db);
      if (!key) return false;
      return runJob({ kind: 'details', busy: true, status: 'Starting…', collectionId }, async (d, l, progress, shouldStop) => {
        const r = await fillDetails(d, l, key, issueIds, (done, total, label) => progress(`${done + 1} of ${total}: ${label}`), shouldStop, force);
        if (collectionId) {
          const fresh = await loadSnapshot(d);
          const c = fresh.lib.collections.get(collectionId);
          if (c) {
            const sum = creditsSummary(fresh.lib, collectionId);
            const patch: { writer?: string; artist?: string } = {};
            if (!c.writer && sum.mainWriters.length) patch.writer = sum.mainWriters.join(', ');
            if (!c.artist && sum.mainArtists.length) patch.artist = sum.mainArtists.join(', ');
            if (patch.writer || patch.artist) await updateCollection(d, fresh.lib, collectionId, patch);
          }
        }
        const parts = [`Filled ${r.filled}`];
        if (r.skipped) parts.push(`${r.skipped} already had details`);
        if (r.notFound) parts.push(`${r.notFound} not found on Comic Vine`);
        return r.stoppedEarly ? `${parts.join(' · ')}. Stopped: ${r.stoppedEarly}. Run it again later to carry on.` : `${parts.join(' · ')}.`;
      });
    },
    [db, runJob],
  );

  const stopJob = useCallback(() => {
    jobStop.current = true;
  }, []);
  const dismissFinished = useCallback((id: string) => setFinished((f) => f.filter((x) => x !== id)), []);
  const dismissProblem = useCallback(() => setProblem(null), []);
  const problemValue = useMemo(() => ({ problem, dismiss: dismissProblem }), [problem, dismissProblem]);
  const clearJob = useCallback(() => {
    if (!jobRunning.current) setJob(null);
  }, []);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
    await live.alone(async () => {
      for (const t of TABLES) await db.runAsync(`DELETE FROM ${t}`);
      touchAll();
    });
    // The library and sync markers go; this phone's own settings stay (your Comic Vine and Google Books keys,
    // which sources are on, and the mode), so signing back in doesn't mean typing keys again.
    await db.runAsync("DELETE FROM meta WHERE key NOT IN ('comicvine_key', 'gb:key', 'mode') AND key NOT LIKE 'src:%'");
    await refresh();
  }, [db, live, refresh]);

  const fullLib = snap?.lib ?? EMPTY;
  const scoped = useMemo(() => scopeLibrary(fullLib, mode), [fullLib, mode]);
  const scopedLog = useMemo(() => scopeReadLog(scoped, snap?.readLog ?? []), [scoped, snap]);
  const news = useMemo(() => {
    const out = { comic: 0, manga: 0, book: 0 } as Record<Format, number>;
    for (const f of FORMATS) out[f] = releaseRadar(f === mode ? scoped : scopeLibrary(fullLib, f)).outNow.length;
    return out;
  }, [fullLib, scoped, mode]);

  const value: Store = {
    lib: scoped,
    readLog: scopedLog,
    fullLib,
    mode,
    setMode,
    words: WORDS[mode],
    news,
    ready: !!snap,
    session,
    act,
    syncNow: runSync,
    signOut,
    job,
    findCovers,
    fillDetailsFor,
    stopJob,
    clearJob,
    finished,
    dismissFinished,
  };
  return (
    <Ctx.Provider value={value}>
      <SessionCtx.Provider value={session}>
        <SyncCtx.Provider value={sync}>
          <ProblemCtx.Provider value={problemValue}>{children}</ProblemCtx.Provider>
        </SyncCtx.Provider>
      </SessionCtx.Provider>
    </Ctx.Provider>
  );
}

/** Who's signed in: undefined while checking, null when nobody is. */
export const useSession = () => useContext(SessionCtx);

/** The change that couldn't be saved, if any, and a way to close the message. */
export const useSaveProblem = () => useContext(ProblemCtx);

/** How syncing is going. */
export const useSync = () => useContext(SyncCtx);

/**
 * Holds what's inside to the library it last showed while it's out of sight, so a tick elsewhere doesn't redraw it.
 * 'live' shows every change at once; 'soon' catches up a moment later, in the background (the tabs next to the one
 * you're on, ready to swipe to); 'paused' waits until it's needed again.
 */
export function StoreView({ mode, children }: { mode: 'live' | 'soon' | 'paused'; children: ReactNode }) {
  const now = useContext(Ctx);
  const [kept, setKept] = useState(now);
  const [caughtUp, setCaughtUp] = useState(true);
  if (mode === 'live' && caughtUp && kept !== now) setKept(now);
  if (mode !== 'live' && caughtUp && kept !== now) setCaughtUp(false);
  useEffect(() => {
    if (mode === 'paused' || (kept === now && caughtUp)) return;
    // Coming back into view: let the screen change happen first, then catch up.
    const t = setTimeout(
      () =>
        startTransition(() => {
          setKept(now);
          setCaughtUp(true);
        }),
      mode === 'live' ? 30 : 500,
    );
    return () => clearTimeout(t);
  }, [mode, kept, now, caughtUp]);
  return <Ctx.Provider value={mode === 'live' && caughtUp ? now : kept}>{children}</Ctx.Provider>;
}

const EMPTY: Library = { series: new Map(), issues: new Map(), collections: new Map(), children: new Map(), parents: new Map(), slicedInto: new Map(), links: [], reviews: new Map(), rereads: new Map(), pageLog: new Map(), pageNotes: new Map() };

export function useStore() {
  const s = useContext(Ctx);
  if (!s) throw new Error('useStore outside StoreProvider');
  return s;
}
