import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { todayKey } from '@/domain/library';
import { getComicVineKey } from '@/lib/comicvine';
import { addNewIssues, checkNewIssues, dismissNewIssues, savedNewIssues, watchedRuns, type NewIssue } from '@/lib/new-issues';
import { useStore } from '@/store/store';
import { Cover, PrimaryButton, T } from '@/ui/parts';
import { dayLabel } from '@/ui/release-radar';
import { C, F } from '@/ui/theme';
import { TopBar } from '@/ui/top-bar';

const SOURCE = { marvel: 'Marvel wiki', dc: 'DC wiki', comicvine: 'Comic Vine' } as const;
/** "Wed 2 Dec", "December 2026". */
const day = (on: string) => dayLabel(on).toLowerCase().replace(/[a-z]/g, (c) => c.toUpperCase());

/** Issues that came out (or are coming) after the last one in each Ongoing run, to add or wave off. */
export default function NewIssuesScreen() {
  const db = useSQLiteContext();
  const { lib, act } = useStore();
  const [found, setFound] = useState<NewIssue[] | null>(null);
  const [last, setLast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [gone, setGone] = useState<string[]>([]);
  const watched = useMemo(() => watchedRuns(lib), [lib]);

  useEffect(() => {
    savedNewIssues(db, lib).then((r) => {
      setFound(r.found);
      setLast(r.last);
    });
    // Read once; what's added or waved off is hidden below as the library changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db]);

  const check = async () => {
    setBusy(true);
    setFailed([]);
    try {
      const key = await getComicVineKey(db).catch(() => null);
      const r = await checkNewIssues(db, lib, key || null);
      setFound(r.found);
      setFailed(r.failed);
      setGone([]);
      setLast(todayKey());
    } finally {
      setBusy(false);
    }
  };

  // Still waiting: the run still follows that series and hasn't got the issue yet.
  const max = new Map(watched.map((w) => [w.run.id, w]));
  const shown = (found ?? []).filter((f) => {
    const w = max.get(f.runId);
    return w && w.series.id === f.seriesId && parseFloat(f.number) > w.max && !w.inRun.has(f.number) && !gone.includes(f.key);
  });
  const groups = [...new Set(shown.map((f) => f.runId))].map((id) => ({ run: lib.collections.get(id)!, items: shown.filter((f) => f.runId === id) }));
  const add = (items: NewIssue[]) => act((d, l) => addNewIssues(d, l, items)).catch(() => undefined);
  const dismiss = async (items: NewIssue[]) => {
    setGone((g) => [...g, ...items.map((f) => f.key)]);
    await dismissNewIssues(db, items.map((f) => f.key));
  };
  const today = todayKey();

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: C.bg }}>
      <TopBar title="New issues" back />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32, gap: 14 }}>
        <Text style={[T.tiny, { marginTop: 6 }]}>
          Runs marked Ongoing are checked once a week for issues after the last one you have. Untick Ongoing, put a run on hold or remove it to stop.
          {watched.length ? ` Watching ${watched.length} run${watched.length === 1 ? '' : 's'}.` : ''}
        </Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <PrimaryButton label={busy ? 'Checking…' : 'Check now'} onPress={check} disabled={busy || !watched.length} style={{ flex: 1 }} />
          {busy ? <ActivityIndicator color={C.dim} /> : null}
        </View>
        {last ? <Text style={T.tiny}>Last checked {last === today ? 'today' : day(last)}.</Text> : null}
        {failed.length ? <Text style={[T.tiny, { color: C.indie }]}>Couldn’t reach {failed.join(' or ')}. Try again later.</Text> : null}
        {!watched.length ? <Text style={T.small}>No run is marked Ongoing yet. Edit a run and tick Ongoing to follow it.</Text> : null}
        {found && watched.length && !groups.length && !busy ? <Text style={T.small}>Nothing new. Every Ongoing run is up to date.</Text> : null}

        {groups.map(({ run, items }) => (
          <View key={run.id} style={s.card}>
            <Pressable accessibilityRole="link" onPress={() => router.push(`/collection/${run.id}`)} style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
              <Text style={[T.bodyMedium, { flex: 1 }]} numberOfLines={1}>{run.title}</Text>
              <Text style={[T.tiny, T.num]}>{items.length} new</Text>
            </Pressable>
            {items.map((f) => {
              const series = lib.series.get(f.seriesId);
              const out = f.release && f.release <= today;
              return (
                <View key={f.key} style={s.row}>
                  <Cover title={series?.title ?? ''} publisher={series?.publisher ?? null} width={40} mark={f.number} uri={f.cover} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={T.bodyMedium} numberOfLines={1}>{series?.title} #{f.number}</Text>
                    {f.story ? <Text style={T.tiny} numberOfLines={1}>{f.story}</Text> : null}
                    <Text style={[T.tiny, out ? { color: C.indie } : null]} numberOfLines={1}>
                      {f.release ? `${out ? 'Out' : 'Coming'} ${day(f.release)}` : 'Date not known'} · {SOURCE[f.source]}
                    </Text>
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel={`Not interested in ${series?.title} #${f.number}`} onPress={() => dismiss([f])} hitSlop={6} style={s.ghost}>
                    <Text style={[T.tiny, { color: C.dim }]}>Skip</Text>
                  </Pressable>
                  <Pressable accessibilityRole="button" accessibilityLabel={`Add ${series?.title} #${f.number} to ${run.title}`} onPress={() => add([f])} hitSlop={6} style={s.addBtn}>
                    <Text style={{ color: C.onLight, fontFamily: F.semibold, fontSize: 13 }}>Add</Text>
                  </Pressable>
                </View>
              );
            })}
            {items.length > 1 ? (
              <View style={{ flexDirection: 'row', gap: 16, justifyContent: 'flex-end' }}>
                <Pressable accessibilityRole="button" onPress={() => dismiss(items)} hitSlop={6}><Text style={[T.small, { color: C.dim }]}>Not interested</Text></Pressable>
                <Pressable accessibilityRole="button" onPress={() => add(items)} hitSlop={6}><Text style={[T.small, { color: C.text, fontFamily: F.semibold }]}>Add all {items.length}</Text></Pressable>
              </View>
            ) : null}
          </View>
        ))}
        {groups.length ? <Text style={T.tiny}>Added issues go to the end of the run with their cover, writer and date. Skip hides one for good.</Text> : null}
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  card: { padding: 12, gap: 8, borderRadius: 14, backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 4 },
  ghost: { paddingHorizontal: 8, paddingVertical: 8 },
  addBtn: { paddingHorizontal: 14, height: 34, borderRadius: 10, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
});
