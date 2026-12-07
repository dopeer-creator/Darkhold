import { router, useFocusEffect } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { getComicVineKey } from '@/lib/comicvine';
import { checkDue, checkNewIssues, savedNewIssues, type NewIssue } from '@/lib/new-issues';
import { useStore } from '@/store/store';
import { Cover, T } from '@/ui/parts';
import { C, F } from '@/ui/theme';

let checking = false;

/**
 * Home's note when Ongoing runs have new issues waiting. Checks by itself once a week, quietly;
 * the New issues page checks on demand.
 */
export function NewIssuesCard() {
  const db = useSQLiteContext();
  const { lib } = useStore();
  const [found, setFound] = useState<NewIssue[]>([]);

  useFocusEffect(() => {
    let live = true;
    savedNewIssues(db, lib).then((r) => live && setFound(r.found)).catch(() => undefined);
    if (!checking) {
      checkDue(db, lib)
        .then(async (due) => {
          if (!due || checking) return;
          checking = true;
          try {
            const key = await getComicVineKey(db).catch(() => null);
            await checkNewIssues(db, lib, key || null);
            const r = await savedNewIssues(db, lib);
            if (live) setFound(r.found);
          } finally {
            checking = false;
          }
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  });

  if (!found.length) return null;
  const runs = new Set(found.map((f) => f.runId)).size;
  return (
    <View style={{ paddingHorizontal: 16, marginTop: 20 }}>
      <Pressable accessibilityRole="link" accessibilityLabel={`${found.length} new issues for your runs`} onPress={() => router.push('/new-issues')} style={s.card}>
        <View style={{ flexDirection: 'row' }}>
          {found.slice(0, 3).map((f, i) => (
            <View key={f.key} style={{ marginLeft: i ? -14 : 0 }}>
              <Cover title={lib.series.get(f.seriesId)?.title ?? ''} publisher={lib.series.get(f.seriesId)?.publisher ?? null} width={34} mark={f.number} uri={f.cover} />
            </View>
          ))}
        </View>
        <View style={{ flex: 1 }}>
          <Text style={s.title}>{found.length} new issue{found.length === 1 ? '' : 's'}</Text>
          <Text style={T.tiny} numberOfLines={1}>
            For {runs === 1 ? lib.collections.get(found[0].runId)?.title : `${runs} of your runs`}. Add them or skip.
          </Text>
        </View>
        <Text style={[T.small, { color: C.dc }]}>›</Text>
      </Pressable>
    </View>
  );
}

const s = StyleSheet.create({
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderRadius: 14, backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
  title: { fontFamily: F.semibold, fontSize: 14, color: C.text },
});
