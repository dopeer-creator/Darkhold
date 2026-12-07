import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { CHECK_ORDER, CHECK_TITLE, libraryCheck, type CheckKind, type Finding } from '@/domain/check';
import { getMeta, setMeta } from '@/store/db';
import { removeEntries } from '@/store/repo';
import { useStore } from '@/store/store';
import { Cover, T } from '@/ui/parts';
import { C, F } from '@/ui/theme';
import { TopBar } from '@/ui/top-bar';

const LEFT = 'check:dismissed';
const SHOWN = 5;

/** Doubles, missing years and covers, gaps in runs: each with the screen that fixes it, or "Leave it". */
export default function LibraryCheck() {
  const db = useSQLiteContext();
  const { lib, act } = useStore();
  const [left, setLeft] = useState<string[] | null>(null);
  const [open, setOpen] = useState<CheckKind[]>([]);
  const findings = useMemo(() => libraryCheck(lib), [lib]);

  useEffect(() => {
    getMeta(db, LEFT)
      .then((v) => setLeft(v ? (JSON.parse(v) as string[]) : []))
      .catch(() => setLeft([]));
  }, [db]);

  const leave = async (f: Finding) => {
    const next = [...(left ?? []), f.key];
    setLeft(next);
    await setMeta(db, LEFT, JSON.stringify(next.slice(-3000)));
  };
  const showAgain = async () => {
    setLeft([]);
    await setMeta(db, LEFT, '[]');
  };

  if (left == null) return <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: C.bg }}><TopBar title="Library check" back /></SafeAreaView>;
  const hidden = new Set(left);
  const live = findings.filter((f) => !hidden.has(f.key));
  const groups = CHECK_ORDER.map((kind) => ({ kind, items: live.filter((f) => f.kind === kind) })).filter((g) => g.items.length);
  const leftCount = findings.length - live.length;

  return (
    <SafeAreaView edges={['top']} style={{ flex: 1, backgroundColor: C.bg }}>
      <TopBar title="Library check" back />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32, gap: 18 }}>
        <Text style={[T.tiny, { marginTop: 6 }]}>Things that look like mistakes. Fix them from here, or leave them if they’re meant to be that way.</Text>
        {!groups.length ? <Text style={T.small}>Nothing to fix. The library looks clean.</Text> : null}
        {groups.map(({ kind, items }) => {
          const all = open.includes(kind);
          return (
            <View key={kind} style={{ gap: 8 }}>
              <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
                <Text style={[s.head, { flex: 1 }]}>{CHECK_TITLE[kind].toUpperCase()}</Text>
                <Text style={[T.tiny, T.num]}>{items.length}</Text>
              </View>
              {(all ? items : items.slice(0, SHOWN)).map((f) => (
                <Row key={f.key} f={f} onLeave={() => leave(f)} onRemove={(ids) => act((d) => removeEntries(d, ids)).catch(() => undefined)} />
              ))}
              {items.length > SHOWN ? (
                <Pressable accessibilityRole="button" onPress={() => setOpen((o) => (all ? o.filter((k) => k !== kind) : [...o, kind]))} hitSlop={6}>
                  <Text style={[T.small, { color: C.dc }]}>{all ? 'Show fewer' : `Show all ${items.length}`}</Text>
                </Pressable>
              ) : null}
            </View>
          );
        })}
        {leftCount ? (
          <Pressable accessibilityRole="button" onPress={showAgain} hitSlop={6}>
            <Text style={T.tiny}>{leftCount} left as they are · <Text style={{ color: C.dc }}>Show them again</Text></Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}

function Row({ f, onLeave, onRemove }: { f: Finding; onLeave: () => void; onRemove: (entryIds: string[]) => void }) {
  const { lib } = useStore();
  const go = (pathname: string, params: Record<string, string>) => router.push({ pathname: pathname as never, params });
  const actions: { label: string; onPress: () => void }[] = [];
  switch (f.kind) {
    case 'double-series':
      actions.push({ label: 'Merge', onPress: () => go('/merge-series', { from: f.seriesIds![0] }) });
      break;
    case 'twice-in-list':
      actions.push({ label: 'Remove the repeats', onPress: () => onRemove(f.entryIds!) });
      actions.push({ label: 'Open list', onPress: () => go('/collection/[id]', { id: f.collectionId! }) });
      break;
    case 'empty-chapter':
      actions.push({ label: 'Remove the headings', onPress: () => onRemove(f.entryIds!) });
      actions.push({ label: 'Open list', onPress: () => go('/collection/[id]', { id: f.collectionId! }) });
      break;
    case 'no-year':
      actions.push({ label: 'Add the year', onPress: () => go('/series/[id]', { id: f.seriesIds![0] }) });
      break;
    case 'gap':
      actions.push({ label: 'Open run', onPress: () => go('/collection/[id]', { id: f.collectionId! }) });
      break;
    case 'no-cover':
      actions.push({ label: 'Find covers', onPress: () => go('/covers', { series: f.seriesIds![0] }) });
      break;
    case 'shared-cover':
      break;
  }
  return (
    <View style={s.card}>
      <Text style={T.bodyMedium} numberOfLines={2}>{f.title}</Text>
      <Text style={T.tiny}>{f.detail}</Text>
      {f.kind === 'shared-cover' ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
          {f.issueIds!.slice(0, 8).map((id) => {
            const i = lib.issues.get(id)!;
            const series = lib.series.get(i.series_id);
            return (
              <Pressable key={id} accessibilityRole="button" accessibilityLabel={`Pick a cover for ${series?.title} #${i.number}`} onPress={() => go('/wiki-cover', { issue: id })} style={{ width: 56, gap: 3 }}>
                <Cover title={series?.title ?? ''} publisher={series?.publisher ?? null} width={56} mark={i.number ?? '?'} uri={i.cover_path} />
                <Text style={[T.tiny, { fontSize: 10.5 }]} numberOfLines={2}>{series?.title} #{i.number}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      {f.kind === 'shared-cover' ? <Text style={T.tiny}>Tap an issue to pick its cover.</Text> : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {actions.map((a) => (
          <Pressable key={a.label} accessibilityRole="button" onPress={a.onPress} style={s.btn}>
            <Text style={[T.small, { color: C.text }]}>{a.label}</Text>
          </Pressable>
        ))}
        <Pressable accessibilityRole="button" accessibilityLabel={`Leave ${f.title} as it is`} onPress={onLeave} style={s.leave} hitSlop={4}>
          <Text style={[T.small, { color: C.dim }]}>Leave it</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  head: { fontFamily: F.semibold, fontSize: 11.5, letterSpacing: 0.8, color: C.muted },
  card: { padding: 12, gap: 8, borderRadius: 14, backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
  btn: { paddingHorizontal: 12, height: 34, borderRadius: 10, borderWidth: 1, borderColor: C.borderStrong, justifyContent: 'center' },
  leave: { paddingHorizontal: 8, height: 34, justifyContent: 'center' },
});
