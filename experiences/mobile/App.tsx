import { useEffect, useState } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, Text, TextInput, View, Pressable, FlatList, ScrollView } from 'react-native';
import createClient from 'openapi-fetch';
import type { paths, components } from './src/api/schema';
import { accessEnabled, getAccessToken, useAccessAuth } from './src/auth';
import { connectSse, type SseFrame } from './src/sse';

type Whiskey = components['schemas']['Whiskey'];
type Review = components['schemas']['Review'];

const API = process.env.EXPO_PUBLIC_API_URL || 'http://localhost:8787';

// Typed client generated from the committed OpenAPI contract (task gen:types) —
// the experience cannot call an endpoint or read a field the contract doesn't define.
const client = createClient<paths>({ baseUrl: API });

// Attach the Access identity token (when signed in) as a bearer on every call,
// so the domain can authenticate this native caller. Inert until sign-in
// (locally the API acts as the fixed dev identity instead). Also self-declare
// the channel so mutations are attributed to mobile in the data products.
client.use({
  onRequest({ request }) {
    request.headers.set('X-Channel', 'mobile');
    const token = getAccessToken();
    if (token) request.headers.set('Authorization', `Bearer ${token}`);
    return request;
  },
});

const stars = (n: number | null) =>
  n === null ? 'unrated' : '★'.repeat(Math.round(n)) + '☆'.repeat(5 - Math.round(n)) + ` ${n}`;

export default function App() {
  const [whiskeys, setWhiskeys] = useState<Whiskey[]>([]);
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<Whiskey | null>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [mySub, setMySub] = useState<string | null>(null);
  const [rating, setRating] = useState(4);
  const [notes, setNotes] = useState('');
  const [conn, setConn] = useState('connecting…');
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const auth = useAccessAuth();

  const loadList = (query?: string) => {
    client
      .GET('/whiskeys', { params: { query: query ? { q: query } : {} } })
      .then(({ data }) => data && setWhiskeys(data))
      .catch(() => setNotice('Could not load whiskeys'));
  };

  const openDetail = async (id: string) => {
    try {
      const [{ data: w }, { data: r }] = await Promise.all([
        client.GET('/whiskeys/{id}', { params: { path: { id } } }),
        client.GET('/whiskeys/{id}/reviews', { params: { path: { id } } }),
      ]);
      if (!w) return;
      setSelected(w);
      setReviews(r ?? []);
      const mine = (r ?? []).find((x) => x.user_id === mySub);
      setRating(mine?.rating ?? 4);
      setNotes(mine?.notes ?? '');
    } catch {
      setNotice('Could not load whiskey');
    }
  };

  useEffect(() => {
    client
      .GET('/me')
      .then(({ data }) => data && setMySub(data.sub))
      .catch(() => {});
    loadList();

    // The live feed is global — the catalogue and its reviews are shared
    // reads, so every client sees the same activity (from any channel).
    return connectSse(`${API}/events/stream`, {
      getToken: getAccessToken,
      onFrame: (frame: SseFrame) => {
        setSelected((current) => {
          if (current && frame.data.whiskey_id === current.id) {
            if (frame.type === 'whiskey.deleted') {
              setReviews([]);
              loadList();
              return null;
            }
            void openDetail(current.id);
          } else if (!current) {
            loadList();
          }
          return current;
        });
      },
      onStatus: setConn,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rateLimitNotice = (response: Response): boolean => {
    if (response.status !== 429) return false;
    const retry = response.headers.get('Retry-After');
    setNotice(retry ? `Rate limited — try again in ${retry}s` : 'Rate limited — please wait a moment');
    return true;
  };

  // Guard against double-taps: one tap, one review write (the upsert makes a
  // duplicate harmless, but there's no reason to spend rate budget on it).
  const saveReview = async () => {
    if (pending || !selected) return;
    setPending(true);
    try {
      const trimmed = notes.trim();
      const { data, response } = await client.PUT('/whiskeys/{id}/review', {
        params: { path: { id: selected.id } },
        body: { rating, ...(trimmed ? { notes: trimmed } : {}) },
      });
      if (rateLimitNotice(response)) return;
      if (data) {
        setNotice(null);
        await openDetail(selected.id);
      }
    } catch {
      setNotice('Network error — please try again');
    } finally {
      setPending(false);
    }
  };

  const deleteReview = async () => {
    if (!selected) return;
    try {
      const { response } = await client.DELETE('/whiskeys/{id}/review', {
        params: { path: { id: selected.id } },
      });
      if (rateLimitNotice(response)) return;
      if (response.status === 204 || response.status === 404) await openDetail(selected.id);
    } catch {
      setNotice('Network error — please try again');
    }
  };

  const myReview = reviews.find((r) => r.user_id === mySub) ?? null;

  if (selected) {
    return (
      <ScrollView style={styles.container} contentContainerStyle={styles.scrollContent}>
        <Pressable onPress={() => { setSelected(null); loadList(q.trim() || undefined); }}>
          <Text style={styles.back}>← back to the inventory</Text>
        </Pressable>
        <Text style={styles.h1}>{selected.name}</Text>
        <Text style={styles.p}>
          {selected.distillery} · {selected.type}
          {selected.region ? ` · ${selected.region}` : ''}
          {selected.abv !== null ? ` · ${selected.abv}%` : ''}
          {selected.age_years !== null ? ` · ${selected.age_years}y` : ''}
        </Text>
        {selected.description ? <Text style={styles.p}>{selected.description}</Text> : null}
        <Text style={styles.stars}>
          {stars(selected.avg_rating)} · {selected.review_count} review{selected.review_count === 1 ? '' : 's'}
        </Text>

        <Text style={styles.h2}>Your review</Text>
        <View style={styles.ratingRow}>
          {[1, 2, 3, 4, 5].map((n) => (
            <Pressable key={n} onPress={() => setRating(n)}>
              <Text style={[styles.star, n <= rating && styles.starActive]}>★</Text>
            </Pressable>
          ))}
        </View>
        <TextInput
          style={styles.notesInput}
          placeholder="Tasting notes (optional)"
          value={notes}
          onChangeText={setNotes}
          multiline
          maxLength={2000}
        />
        <View style={styles.row}>
          <Pressable style={styles.btn} onPress={saveReview} disabled={pending}>
            <Text style={styles.btnText}>{myReview ? 'Update review' : 'Add review'}</Text>
          </Pressable>
          {myReview && (
            <Pressable onPress={deleteReview}>
              <Text style={styles.delete}>delete my review</Text>
            </Pressable>
          )}
        </View>

        {notice && <Text style={styles.notice}>{notice}</Text>}

        <Text style={styles.h2}>All reviews</Text>
        {reviews.length === 0 && <Text style={styles.p}>No reviews yet — be the first.</Text>}
        {reviews.map((r) => (
          <View key={r.id} style={styles.reviewItem}>
            <Text style={styles.reviewWho}>
              {r.user_id === mySub ? 'you' : r.user_id} · {r.updated_at.slice(0, 10)}
            </Text>
            <Text>
              <Text style={styles.starsSmall}>{'★'.repeat(r.rating) + '☆'.repeat(5 - r.rating)}</Text>
              {r.notes ? ` ${r.notes}` : ''}
            </Text>
          </View>
        ))}
        <StatusBar style="auto" />
      </ScrollView>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.h1}>Whiskey inventory</Text>
      <Text style={styles.p}>
        Expo / React Native consuming the same whiskey API — the shared catalogue with everyone's
        reviews, live-updated over the global SSE feed ({conn}).
      </Text>

      {accessEnabled && (
        <Pressable style={[styles.btn, styles.signIn]} onPress={auth.signIn} disabled={!auth.ready}>
          <Text style={styles.btnText}>Sign in with Access</Text>
        </Pressable>
      )}

      <View style={styles.addRow}>
        <TextInput
          style={styles.input}
          placeholder="Search name or distillery…"
          value={q}
          onChangeText={setQ}
          onSubmitEditing={() => loadList(q.trim() || undefined)}
        />
        <Pressable style={styles.btn} onPress={() => loadList(q.trim() || undefined)}>
          <Text style={styles.btnText}>Search</Text>
        </Pressable>
      </View>

      {notice && <Text style={styles.notice}>{notice}</Text>}

      <FlatList
        style={styles.feed}
        data={whiskeys}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => (
          <Pressable style={styles.whiskeyItem} onPress={() => openDetail(item.id)}>
            <View style={styles.whiskeyText}>
              <Text style={styles.whiskeyName} numberOfLines={1}>{item.name}</Text>
              <Text style={styles.whiskeyMeta} numberOfLines={1}>
                {item.distillery} · {item.type}
                {item.region ? ` · ${item.region}` : ''}
              </Text>
            </View>
            <Text style={styles.starsSmall}>
              {stars(item.avg_rating)} ({item.review_count})
            </Text>
          </Pressable>
        )}
      />

      <StatusBar style="auto" />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff', padding: 24, paddingTop: 64, maxWidth: 640, width: '100%', alignSelf: 'center' },
  scrollContent: { paddingBottom: 48 },
  h1: { fontSize: 28, fontWeight: '700', marginBottom: 8 },
  h2: { fontSize: 20, fontWeight: '600', marginTop: 20, marginBottom: 8 },
  p: { color: '#444', marginBottom: 8 },
  back: { color: '#1f6feb', marginBottom: 12 },
  stars: { color: '#b8860b', fontSize: 16, marginBottom: 4 },
  starsSmall: { color: '#b8860b' },
  ratingRow: { flexDirection: 'row', gap: 4, marginBottom: 8 },
  star: { fontSize: 32, color: '#ccc', paddingHorizontal: 2 },
  starActive: { color: '#b8860b' },
  notesInput: { borderWidth: 1, borderColor: '#ccc', borderRadius: 8, padding: 10, fontSize: 16, minHeight: 72, marginBottom: 8, textAlignVertical: 'top' },
  row: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  addRow: { flexDirection: 'row', gap: 8, marginBottom: 12 },
  input: { flex: 1, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  btn: { backgroundColor: '#111', paddingVertical: 12, paddingHorizontal: 20, borderRadius: 8, alignSelf: 'flex-start', justifyContent: 'center' },
  signIn: { backgroundColor: '#1f6feb', marginBottom: 12 },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  notice: { marginTop: 4, marginBottom: 8, color: '#b54708', backgroundColor: '#fff7e0', borderRadius: 6, paddingVertical: 8, paddingHorizontal: 12 },
  feed: { marginTop: 4 },
  whiskeyItem: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 12, backgroundColor: '#f4f4f4', borderRadius: 6, marginBottom: 6, gap: 8 },
  whiskeyText: { flex: 1 },
  whiskeyName: { fontSize: 16, fontWeight: '600' },
  whiskeyMeta: { color: '#888', fontSize: 13 },
  reviewItem: { backgroundColor: '#f4f4f4', borderRadius: 6, padding: 10, marginBottom: 6 },
  reviewWho: { color: '#888', fontSize: 12, marginBottom: 2 },
  delete: { color: '#e5484d' },
});
