import { useSQLiteContext } from 'expo-sqlite';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import type { Library } from '@/domain/library';
import { getComicVineKey } from '@/lib/comicvine';
import { openHit, searchCatalog, type Hit, type Pick } from '@/lib/catalog';
import { Cover, T } from '@/ui/parts';
import { C, F } from '@/ui/theme';

/** How picked issues from a book or event are laid out in the list. */
export interface PickLayout {
  /** A book's name as one chapter heading over its issues. */
  heading: string | null;
  /** An event's own sections ("Main", "Tie-ins") as chapters. */
  chapters: boolean;
}

const SOURCE: Record<Hit['source'], string> = { marvel: 'Marvel wiki', dc: 'DC wiki', comicvine: 'Comic Vine' };
const KIND: Record<Hit['kind'], string> = { volume: 'Series', book: 'Book', event: 'Event' };

/**
 * The Search tab of Add issues: find a series, a book or an event on the wikis (and Comic Vine with a key),
 * open it and pick issues. Adding is done by the screen, through the same path as typed lines.
 */
export function CatalogSearch({
  lib,
  parentId,
  picked,
  setPicked,
  layout,
  setLayout,
  onTypeIt,
}: {
  lib: Library;
  parentId: string;
  picked: Pick[];
  setPicked: (p: Pick[]) => void;
  layout: PickLayout;
  setLayout: (l: PickLayout) => void;
  onTypeIt: (text: string) => void;
}) {
  const db = useSQLiteContext();
  const [cvKey, setCvKey] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [failed, setFailed] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<{ hit: Hit; picks: Pick[] } | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const ask = useRef(0);
  // Page order across everything opened, so picks are added in reading order, not tap order.
  const ranks = useRef(new Map<string, number>());
  const put = (list: Pick[]) => setPicked([...list].sort((a, b) => (ranks.current.get(a.key) ?? 0) - (ranks.current.get(b.key) ?? 0)));

  useEffect(() => {
    getComicVineKey(db).then((k) => setCvKey(k || null)).catch(() => setCvKey(null));
  }, [db]);

  const search = async (text: string) => {
    const query = text.trim();
    if (query.length < 2) return;
    const n = ++ask.current;
    setBusy('Searching…');
    setOpen(null);
    try {
      const r = await searchCatalog(query, lib, cvKey);
      if (n !== ask.current) return;
      setHits(r.hits);
      setFailed(r.failed);
    } catch {
      if (n === ask.current) {
        setHits([]);
        setFailed(['the wikis']);
      }
    } finally {
      if (n === ask.current) setBusy('');
    }
  };

  // Search a moment after typing stops.
  useEffect(() => {
    if (q.trim().length < 3) return;
    const t = setTimeout(() => search(q), 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const openIt = async (hit: Hit) => {
    const n = ++ask.current;
    setBusy(hit.kind === 'volume' ? 'Getting the issues…' : 'Reading the list…');
    try {
      const picks = await openHit(hit, lib, cvKey);
      if (n !== ask.current) return;
      for (const p of picks) if (!ranks.current.has(p.key)) ranks.current.set(p.key, ranks.current.size);
      setOpen({ hit, picks });
      setAnchor(null);
      if (hit.kind === 'book') setLayout({ heading: null, chapters: false });
      if (hit.kind === 'event') setLayout({ heading: null, chapters: true });
    } catch {
      if (n === ask.current) setFailed([SOURCE[hit.source]]);
    } finally {
      if (n === ask.current) setBusy('');
    }
  };

  const inList = new Set((lib.children.get(parentId) ?? []).map((e) => e.child_issue_id).filter(Boolean) as string[]);
  const isIn = (p: Pick) => !!p.existing && inList.has(p.existing);
  const keys = new Set(picked.map((p) => p.key));
  const choosable = (open?.picks ?? []).filter((p) => !isIn(p));
  const toggle = (p: Pick) => {
    setAnchor(p.key);
    put(keys.has(p.key) ? picked.filter((x) => x.key !== p.key) : [...picked, p]);
  };
  /** Hold an issue: everything from the last one tapped to this one. */
  const range = (p: Pick) => {
    const list = open!.picks;
    const a = list.findIndex((x) => x.key === anchor);
    const b = list.findIndex((x) => x.key === p.key);
    const [from, to] = a < 0 ? [b, list.length - 1] : [Math.min(a, b), Math.max(a, b)];
    const add = list.slice(from, to + 1).filter((x) => !isIn(x) && !keys.has(x.key));
    put([...picked, ...add]);
    setAnchor(p.key);
  };
  const all = () => put([...picked, ...choosable.filter((p) => !keys.has(p.key))]);
  const none = () => setPicked(picked.filter((p) => !open!.picks.some((x) => x.key === p.key)));

  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <TextInput
          value={q}
          onChangeText={setQ}
          onSubmitEditing={() => search(q)}
          returnKeyType="search"
          autoCorrect={false}
          placeholder="A series, a book or an event"
          placeholderTextColor={C.faint}
          accessibilityLabel="Search comics"
          style={[s.input, { flex: 1 }]}
        />
      </View>
      {busy ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <ActivityIndicator color={C.dim} size="small" />
          <Text style={T.tiny}>{busy}</Text>
        </View>
      ) : null}
      {failed.length ? <Text style={[T.tiny, { color: C.indie }]}>Couldn’t reach {failed.join(' or ')}. Check the connection, or add them yourself.</Text> : null}

      {open ? (
        <View style={{ gap: 10 }}>
          <Pressable accessibilityRole="button" onPress={() => setOpen(null)} hitSlop={6}>
            <Text style={[T.small, { color: C.dc }]}>‹ Results</Text>
          </Pressable>
          <View style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
            <Cover title={open.hit.title} publisher={open.hit.publisher} width={44} uri={open.hit.cover} />
            <View style={{ flex: 1 }}>
              <Text style={[T.bodyMedium, { fontSize: 15 }]} numberOfLines={2}>{open.hit.title}{open.hit.year ? ` (${open.hit.year})` : ''}</Text>
              <Text style={T.tiny}>{KIND[open.hit.kind]} · {open.picks.length} issues · {SOURCE[open.hit.source]}</Text>
            </View>
          </View>
          {open.hit.kind === 'book' ? (
            <Toggle label={`Put them under a chapter: ${open.hit.title}`} on={layout.heading === open.hit.title} onPress={() => setLayout({ ...layout, heading: layout.heading === open.hit.title ? null : open.hit.title })} />
          ) : null}
          {open.hit.kind === 'event' ? <Toggle label="Keep the event’s sections as chapters" on={layout.chapters} onPress={() => setLayout({ ...layout, chapters: !layout.chapters })} /> : null}
          <View style={{ flexDirection: 'row', gap: 16, alignItems: 'center' }}>
            <Pressable accessibilityRole="button" onPress={all} hitSlop={6}><Text style={[T.small, { color: C.text }]}>Pick all</Text></Pressable>
            <Pressable accessibilityRole="button" onPress={none} hitSlop={6}><Text style={[T.small, { color: C.dim }]}>None</Text></Pressable>
            <Text style={[T.tiny, { flex: 1, textAlign: 'right' }]}>Hold an issue to pick a range</Text>
          </View>
          {open.picks.length ? (
            <Grid picks={open.picks} picked={keys} isIn={isIn} onTap={toggle} onHold={range} />
          ) : (
            <Text style={T.small}>The page lists no issues it can read. Add them yourself below.</Text>
          )}
        </View>
      ) : hits ? (
        <View>
          {hits.map((h) => (
            <Pressable key={h.id} accessibilityRole="button" accessibilityLabel={`${h.title} ${h.year ?? ''}, ${KIND[h.kind]}`} onPress={() => openIt(h)} style={s.hit}>
              <Cover title={h.title} publisher={h.publisher} width={40} uri={h.cover} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[T.body, { fontSize: 14 }]} numberOfLines={2}>{h.title}{h.year ? ` (${h.year})` : ''}</Text>
                <Text style={T.tiny} numberOfLines={1}>
                  {[KIND[h.kind], h.publisher, h.issues != null ? `${h.issues} issues` : null, SOURCE[h.source]].filter(Boolean).join(' · ')}
                </Text>
                {h.inLibrary ? <Text style={[T.label, { fontSize: 10, color: C.dc }]}>IN YOUR LIBRARY</Text> : null}
              </View>
            </Pressable>
          ))}
          {!hits.length && !busy ? <Text style={T.small}>Nothing found for that.</Text> : null}
        </View>
      ) : (
        <Text style={T.tiny}>Searches the Marvel and DC wikis{cvKey ? ' and Comic Vine' : ''}. Covers, writers and dates come with what you add.</Text>
      )}

      {!cvKey && hits ? <Text style={T.tiny}>Image, Dynamite and other publishers: add your Comic Vine key in Profile to search them too.</Text> : null}
      {hits || open ? (
        <Pressable accessibilityRole="button" onPress={() => onTypeIt(q.trim() ? `${q.trim()} #` : '')} style={s.myself}>
          <Text style={[T.small, { color: C.text }]}>Add it myself</Text>
          <Text style={T.tiny}>Type the series and issue numbers instead.</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function Grid({ picks, picked, isIn, onTap, onHold }: { picks: Pick[]; picked: Set<string>; isIn: (p: Pick) => boolean; onTap: (p: Pick) => void; onHold: (p: Pick) => void }) {
  let last: string | null | undefined;
  const out: React.ReactNode[] = [];
  let row: React.ReactNode[] = [];
  const flush = (k: string) => {
    if (row.length) out.push(<View key={`r${k}`} style={s.grid}>{row}</View>);
    row = [];
  };
  picks.forEach((p, i) => {
    if (p.section !== last && p.section) {
      flush(String(i));
      out.push(<Text key={`h${i}`} style={[T.label, { marginTop: 6 }]}>{p.section.toUpperCase()}</Text>);
    }
    last = p.section;
    const on = picked.has(p.key);
    const here = isIn(p);
    const multi = picks.some((x) => x.title !== p.title);
    row.push(
      <Pressable
        key={p.key}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: on, disabled: here }}
        accessibilityLabel={`${p.title} #${p.number}${here ? ', already in this list' : p.existing ? ', in your library' : ''}`}
        disabled={here}
        onPress={() => onTap(p)}
        onLongPress={() => onHold(p)}
        style={[s.tile, here ? { opacity: 0.35 } : null]}
      >
        <View>
          <Cover title={p.title} publisher={p.publisher} width={62} mark={p.number} uri={p.cover} />
          {on ? <View style={s.tick}><Text style={{ color: C.onLight, fontFamily: F.semibold, fontSize: 12 }}>✓</Text></View> : null}
        </View>
        <Text style={[T.tiny, { color: C.text, fontSize: 11, fontFamily: F.semibold }]} numberOfLines={1}>#{p.number}</Text>
        {multi ? <Text style={[T.tiny, { fontSize: 10 }]} numberOfLines={2}>{p.title}</Text> : null}
        {here ? <Text style={[T.label, { fontSize: 9 }]}>IN LIST</Text> : p.existing ? <Text style={[T.label, { fontSize: 9, color: C.dc }]}>HAVE IT</Text> : null}
      </Pressable>,
    );
  });
  flush('end');
  return <View style={{ gap: 6 }}>{out}</View>;
}

function Toggle({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={label} onPress={onPress} style={s.toggle}>
      <Text style={[T.small, { flex: 1, color: C.text }]}>{label}</Text>
      <View style={[s.box, on ? { backgroundColor: C.text, borderColor: C.text } : null]}>
        {on ? <Text style={{ color: C.onLight, fontFamily: F.semibold, fontSize: 13 }}>✓</Text> : null}
      </View>
    </Pressable>
  );
}

const s = StyleSheet.create({
  input: { minHeight: 48, borderRadius: 12, backgroundColor: C.surface, borderWidth: 1, borderColor: C.border, color: C.text, fontFamily: F.sans, fontSize: 15, paddingHorizontal: 14 },
  hit: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: C.divider },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tile: { width: 62, gap: 3 },
  tick: { position: 'absolute', top: 4, right: 4, width: 22, height: 22, borderRadius: 11, backgroundColor: C.text, alignItems: 'center', justifyContent: 'center' },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44, paddingHorizontal: 12, borderRadius: 12, backgroundColor: C.surface, borderWidth: 1, borderColor: C.border },
  box: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, borderColor: C.borderStrong, alignItems: 'center', justifyContent: 'center' },
  myself: { marginTop: 4, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: C.border, borderStyle: 'dashed', gap: 2 },
});
