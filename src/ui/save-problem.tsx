import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useSaveProblem } from '@/store/store';
import { T } from '@/ui/parts';
import { C, F } from '@/ui/theme';

/** Says so, on every screen, when a change couldn't be saved. (An alert wouldn't show in a browser.) */
export function SaveProblemBanner() {
  const { problem, dismiss } = useSaveProblem();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (!problem) return;
    const t = setTimeout(dismiss, 10000);
    return () => clearTimeout(t);
  }, [problem, dismiss]);

  if (!problem) return null;
  return (
    <View pointerEvents="box-none" style={[s.wrap, { top: insets.top + 8 }]}>
      <View style={s.bar} accessibilityRole="alert" accessibilityLiveRegion="assertive">
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[T.small, { color: C.text, fontFamily: F.semibold }]}>{problem.title}</Text>
          <Text style={[T.tiny, { color: C.text }]}>{problem.text}</Text>
          <Text style={T.tiny} numberOfLines={2}>{problem.detail}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Close this message" onPress={dismiss} hitSlop={8} style={s.btn}>
          <Text style={[T.small, { color: C.text }]}>Close</Text>
        </Pressable>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { position: 'absolute', left: 12, right: 12, zIndex: 100 },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 12, backgroundColor: '#3A1C1E', borderWidth: 1, borderColor: C.danger, elevation: 12 },
  btn: { minHeight: 36, paddingHorizontal: 10, justifyContent: 'center' },
});
