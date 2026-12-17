/** New music without a rebuild.
 *
 *  Everything under ./gen is baked by tools/fetch_roster.py: full catalogues,
 *  self-hosted artwork, SoundCloud, waveforms. That is still the base. This
 *  asks Apple, at most every few minutes, for each member's newest songs,
 *  works out which ones the bake doesn't have yet, and lays them over the top
 *  — so a single that came out this morning is on its artist's page, the
 *  hub's "New" rail and the search without anyone running a script.
 *
 *  The same rules as the bake apply (tools/fetch_roster.py): a record Apple
 *  marks explicit is never listed, and a record counts as a member's own when
 *  they are its artist, a feature when they are only on it. If Apple can't be
 *  reached the pages render from the bake alone; nothing here can break one.
 *
 *  Server only: pages await getMember()/getIndex(); client components are
 *  handed what they need as props. Artwork for a live record comes straight
 *  from Apple's CDN until the next bake self-hosts it. SoundCloud uploads are
 *  not live — there is no keyless API for them — so those wait for the bake. */

import { DROPS, EDGES, LABEL, SUMMARY } from './gen';
import { DATA as cbl } from './gen/cbl';
import { DATA as efosa } from './gen/efosa';
import { DATA as epho } from './gen/epho';
import { DATA as gelapi } from './gen/gelapi';
import { DATA as gloryboishrty } from './gen/gloryboishrty';
import { DATA as jaetwin } from './gen/jaetwin';
import { DATA as kpydrew } from './gen/kpydrew';
import { DATA as mainetoowavy } from './gen/mainetoowavy';
import { DATA as ttonio } from './gen/ttonio';
import { MEMBERS, leads } from './members';
import type { Appearance, Drop, Edge, Format, LabelRelease, MemberData, Release, Slug, Song, Summary } from './types';

const BAKED: Record<Slug, MemberData> = { jaetwin, epho, mainetoowavy, efosa, kpydrew, gloryboishrty, gelapi, cbl, ttonio };

/** Apple artist ids, and how each member is named inside other people's
 *  credits — the same table as MEMBERS in tools/fetch_roster.py. */
const APPLE: Partial<Record<Slug, number>> = {
  jaetwin: 1788395975,
  epho: 1680618014,
  mainetoowavy: 1613203175,
  efosa: 1629043237,
  kpydrew: 1808595045,
  gloryboishrty: 1732987829,
  gelapi: 1265457645,
  ttonio: 342920624,
};
const MATCH: Record<Slug, RegExp> = {
  jaetwin: /jaetwin/i,
  epho: /\bepho\b/i,
  mainetoowavy: /mainetoowavy/i,
  efosa: /\befosa/i,
  kpydrew: /kpy\.?\s?drew/i,
  gloryboishrty: /glorybo/i,
  gelapi: /gelapi/i,
  cbl: /\bcbl\b/i,
  ttonio: /\bt?tonio\b/i,
};

/** how long one answer from Apple is reused, and how long to wait for one */
const TTL = 10 * 60_000;
const RETRY = 60_000;
const PATIENCE = 3500;
/** newest songs asked for per member; far more than anyone drops between bakes */
const RECENT = 30;

type Row = {
  wrapperType: 'artist' | 'collection' | 'track';
  artistId?: number;
  artistName?: string;
  collectionId?: number;
  collectionName?: string;
  collectionViewUrl?: string;
  collectionExplicitness?: string;
  trackCount?: number;
  copyright?: string;
  trackId?: number;
  trackName?: string;
  trackViewUrl?: string;
  previewUrl?: string;
  trackExplicitness?: string;
  trackNumber?: number;
  discNumber?: number;
  trackTimeMillis?: number;
  artworkUrl100?: string;
  releaseDate?: string;
};

export type Fresh = Partial<Record<Slug, { releases: Release[]; appears: Appearance[] }>>;

// ------------------------------------------------------------------ shaping
// (each of these mirrors the function of the same name in fetch_roster.py)

const cleanTitle = (t: string) => t.replace(/\s+-\s+(Single|EP)$/, '').trim();

function fmt(name: string, count: number): Format {
  if (name.endsWith(' - Single') || count <= 2) return 'SINGLE';
  if (name.endsWith(' - EP') || count <= 6) return 'EP';
  return 'ALBUM';
}

const big = (url100: string | undefined, px: number) => (url100 ?? '').replace(/\/\d+x\d+bb\.(jpg|png)$/, `/${px}x${px}bb.jpg`);

const strip = (u: string | undefined) => (u ?? '').split('?uo=')[0].split('&uo=')[0];

/** A key that survives how one song gets titled on different sites. */
export const norm = (title: string) =>
  title
    .replace(/^[^-]{1,60}\s-\s/, '')
    .replace(/[([][^)\]]*(feat|ft\.|prod|\bp\.)[^)\]]*[)\]]/gi, '')
    .replace(/\s(prod|p)\.\s?\S.*$/i, '')
    .replace(/\s(ft|feat)\.?\s.*$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

const explicit = (r: Row) => r.trackExplicitness === 'explicit' || r.collectionExplicitness === 'explicit';

const day = (r: Row) => (r.releaseDate ?? '').slice(0, 10);
const newestFirst = <T extends { date: string }>(a: T, b: T) => b.date.localeCompare(a.date);

// ------------------------------------------------------- what the bake knows

const KNOWN = Object.fromEntries(
  (Object.keys(BAKED) as Slug[]).map((slug) => {
    const a = BAKED[slug].apple;
    return [
      slug,
      {
        records: new Set(a.releases.map((r) => r.id)),
        songs: new Set([...a.appears.map((x) => x.id), ...a.releases.flatMap((r) => (r.tracks ?? []).map((t) => t.url.split('?i=')[1] ?? ''))]),
        // a single and the album cut of it are one credit, not two
        credits: new Set(a.appears.map((x) => `${norm(x.title)}|${norm(x.artist)}`)),
      },
    ];
  }),
) as Record<Slug, { records: Set<string>; songs: Set<string>; credits: Set<string> }>;

// ----------------------------------------------------------------- fetching

/** Apple refuses requests from Cloudflare (403), so a GitHub job collects the
 *  songs and the site reads its file. */
const FEED_URL = 'https://raw.githubusercontent.com/jaetwin/bldcrwn-feed/main/feed.json';

async function readFeed(): Promise<{ recent: Row[]; detail: Row[] }> {
  const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(PATIENCE) });
  if (!res.ok) throw new Error(`feed ${res.status}`);
  return (await res.json()) as { recent: Row[]; detail: Row[] };
}

async function load(): Promise<Fresh> {
  const slugs = (Object.keys(APPLE) as Slug[]).filter((s) => APPLE[s]);
  const { recent, detail } = await readFeed();

  // the answer comes artist by artist: an artist row, then that artist's songs
  const unseen = new Map<Slug, Row[]>();
  let who: Slug | null = null;
  for (const r of recent) {
    if (r.wrapperType === 'artist') {
      who = slugs.find((s) => APPLE[s] === r.artistId) ?? null;
      continue;
    }
    if (!who || r.wrapperType !== 'track' || !r.trackId || !r.collectionId || explicit(r)) continue;
    const k = KNOWN[who];
    if (k.records.has(String(r.collectionId)) || k.songs.has(String(r.trackId))) continue;
    if (k.credits.has(`${norm(r.trackName ?? '')}|${norm(r.artistName ?? '')}`)) continue;
    unseen.set(who, [...(unseen.get(who) ?? []), r]);
  }
  if (!unseen.size) return {};

  // the records those songs sit on: the ℗ line, the count, the whole tracklist
  const record = new Map<number, Row>();
  const cuts = new Map<number, Row[]>();
  for (const r of detail) {
    if (r.wrapperType === 'collection' && r.collectionId) record.set(r.collectionId, r);
    if (r.wrapperType === 'track' && r.collectionId) cuts.set(r.collectionId, [...(cuts.get(r.collectionId) ?? []), r]);
  }

  const out: Fresh = {};
  for (const [slug, rows] of unseen) {
    const releases: Release[] = [];
    const appears: Appearance[] = [];
    const seen = new Set<string>();
    for (const id of new Set(rows.map((r) => r.collectionId!))) {
      const on = rows.filter((r) => r.collectionId === id);
      const col = record.get(id) ?? on[0];
      if (explicit(col)) continue;
      const artist = record.get(id)?.artistName ?? on[0].artistName ?? '';
      const theirs = record.get(id)?.artistId === APPLE[slug] || MATCH[slug].test(artist);

      if (!theirs) {
        // someone else's record: only the songs this member is credited on
        for (const s of on) {
          const key = `${norm(s.trackName ?? '')}|${norm(s.artistName ?? '')}`;
          if (seen.has(key)) continue;
          seen.add(key);
          appears.push({
            id: String(s.trackId),
            title: s.trackName ?? '',
            artist: s.artistName ?? '',
            project: cleanTitle(s.collectionName ?? ''),
            date: day(s),
            preview: s.previewUrl ?? null,
            url: strip(s.trackViewUrl),
            cover: big(s.artworkUrl100, 300),
          });
        }
        continue;
      }

      const name = col.collectionName ?? '';
      const tracks = (cuts.get(id) ?? on)
        .filter((t) => !explicit(t))
        .sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1) || (a.trackNumber ?? 0) - (b.trackNumber ?? 0));
      const count = col.trackCount ?? tracks.length;
      releases.push({
        id: String(id),
        title: cleanTitle(name),
        artist,
        date: day(col),
        format: fmt(name, count),
        count,
        label: (record.get(id)?.copyright ?? '').replace(/^℗\s*\d{4}\s*/, '').trim(),
        url: strip(col.collectionViewUrl),
        cover: big(col.artworkUrl100, 300),
        art: big(col.artworkUrl100, 640),
        tracks: tracks.map((t) => ({
          n: t.trackNumber ?? 0,
          title: t.trackName ?? '',
          artist: t.artistName ?? '',
          preview: t.previewUrl ?? null,
          url: strip(t.trackViewUrl),
          ms: t.trackTimeMillis ?? 0,
        })),
        preview: tracks.find((t) => t.previewUrl)?.previewUrl,
      });
    }
    if (releases.length || appears.length) out[slug] = { releases: releases.sort(newestFirst), appears: appears.sort(newestFirst) };
  }
  return out;
}

let held: { at: number; ttl: number; value: Fresh } | null = null;
let asking: Promise<Fresh> | null = null;

/** What Apple has that the bake doesn't, per member. Never throws. */
export function fresh(): Promise<Fresh> {
  if (held && Date.now() - held.at < held.ttl) return Promise.resolve(held.value);
  return (asking ??= load()
    .then((value) => {
      console.log('[live] feed read; new for:', Object.keys(value).join(', ') || 'nobody');
      held = { at: Date.now(), ttl: TTL, value };
      return value;
    })
    .catch((err) => {
      console.warn('[live] feed read failed:', String(err));
      // keep what we had and ask again soon, rather than on every request
      held = { at: Date.now(), ttl: RETRY, value: held?.value ?? {} };
      return held.value;
    })
    .finally(() => {
      asking = null;
    }));
}

// ------------------------------------------------------------- what pages use

function laid(slug: Slug, f: Fresh): MemberData {
  const base = BAKED[slug];
  const add = f[slug];
  if (!add) return base;
  return {
    ...base,
    apple: {
      ...base.apple,
      releases: [...add.releases, ...base.apple.releases].sort(newestFirst),
      appears: [...add.appears, ...base.apple.appears].sort(newestFirst),
      songs: base.apple.songs === null ? null : base.apple.songs + add.appears.length + add.releases.reduce((n, r) => n + (r.tracks?.length ?? 1), 0),
    },
  };
}

/** One member's catalogue: the bake, with anything newer laid over it. */
export async function getMember(slug: Slug): Promise<MemberData> {
  return laid(slug, await fresh());
}

/** The newest release that is theirs, not one they are a guest on. */
function lead(slug: Slug, releases: Release[]): Summary['latest'] {
  const own = releases.find((r) => leads(slug, r.artist)) ?? releases[0];
  if (!own) return null;
  const { id, title, date, format, url, cover, art, preview, artist } = own;
  return { id, title, date, format, url, cover, art, preview, artist };
}

/** Whose work isn't filed under their own name on Apple, and the record that
 *  stands for them: CBL's credits live on SoundCloud, which has no previews,
 *  so his is "2025" by NOxWORRIEZ! & Mainetoowavy! — its official video
 *  credits the production to him and Ttonio. Kept by hand. */
const CREDITED: Partial<Record<Slug, { on: Slug; record: string }>> = {
  cbl: { on: 'mainetoowavy', record: '1860506823' },
};

/** A producer with nothing released under their own name still gets a song
 *  on the roster (the panel's play row, and the room when their name is held):
 *  the newest record they are credited on that has a preview. */
function standIn(slug: Slug, f: Fresh): Summary['latest'] {
  const a = laid(slug, f).apple.appears.find((x) => x.preview);
  if (a) return { id: a.id, title: a.title, date: a.date, format: null, url: a.url, cover: a.cover ?? null, art: null, preview: a.preview, artist: a.artist };
  const at = CREDITED[slug];
  const r = at && laid(at.on, f).apple.releases.find((x) => x.id === at.record);
  if (!r) return null;
  const { id, title, date, format, url, cover, art, preview, artist } = r;
  return { id, title, date, format, url, cover, art, preview: preview ?? r.tracks?.find((t) => t.preview)?.preview ?? null, artist };
}

export type Index = { SUMMARY: Record<Slug, Summary>; EDGES: Edge[]; LABEL: LabelRelease[]; DROPS: Drop[] };

/** The roster-wide lists (gen/index.ts), brought up to date the same way. */
export async function getIndex(): Promise<Index> {
  const f = await fresh();
  const slugs = Object.keys(f) as Slug[];

  const summary = { ...SUMMARY };
  // anyone still without a release of their own is given the record that stands for them
  const filled = () => {
    for (const m of MEMBERS) if (!summary[m.slug].latest) summary[m.slug] = { ...summary[m.slug], latest: standIn(m.slug, f) };
    return summary;
  };
  if (!slugs.length) return { SUMMARY: filled(), EDGES, LABEL, DROPS };

  const label: LabelRelease[] = [];
  const drops: Drop[] = [];
  for (const slug of slugs) {
    const { releases, appears } = f[slug]!;
    summary[slug] = {
      ...SUMMARY[slug],
      releases: SUMMARY[slug].releases + releases.length,
      projects: SUMMARY[slug].projects + releases.filter((r) => r.format !== 'SINGLE').length,
      appears: SUMMARY[slug].appears + appears.length,
      latest: releases.length ? lead(slug, laid(slug, f).apple.releases) : SUMMARY[slug].latest,
    };
    for (const r of releases) {
      const { id, title, artist, date, format, url, cover, art, preview } = r;
      drops.push({ slug, kind: 'release', id, title, artist, date, format, url, cover, art, preview });
      if (/^bldcrwn$/i.test(r.label)) label.push({ id, title, artist, date, format, url, cover, art, preview, slug });
    }
    for (const a of appears) drops.push({ slug, kind: 'feature', format: 'FEATURE', id: a.id, title: a.title, artist: a.artist, date: a.date, url: a.url, cover: a.cover, preview: a.preview });
  }

  // what dropped most recently across the whole roster, one row per song
  const said = new Set<string>();
  const newest = [...drops, ...DROPS].sort(newestFirst).filter((d) => {
    const k = norm(d.title);
    if (said.has(k)) return false;
    said.add(k);
    return true;
  });

  return {
    SUMMARY: filled(),
    EDGES: woven(f),
    LABEL: [...label, ...LABEL].sort(newestFirst),
    DROPS: newest.slice(0, Math.max(DROPS.length, 24)),
  };
}

/** Every real credit two members share, with the live ones added (web() in
 *  the bake): a song whose artists or title name two of the roster links them. */
function woven(f: Fresh): Edge[] {
  const pairs = new Map<string, Edge>(EDGES.map((e) => [`${e.a}|${e.b}`, { ...e, tracks: [...e.tracks] }]));
  const credit = (text: string, title: string, url: string, date: string, preview?: string | null) => {
    const hit = (Object.keys(MATCH) as Slug[]).filter((s) => MATCH[s].test(text)).sort();
    for (let i = 0; i < hit.length; i++)
      for (let j = i + 1; j < hit.length; j++) {
        const key = `${hit[i]}|${hit[j]}`;
        const edge = pairs.get(key) ?? { a: hit[i], b: hit[j], tracks: [] };
        const k = norm(title);
        if (!k || edge.tracks.some((t) => norm(t.title) === k)) continue;
        edge.tracks.push({ title, url, date, preview });
        pairs.set(key, edge);
      }
  };
  for (const slug of Object.keys(f) as Slug[]) {
    for (const r of f[slug]!.releases) {
      if (r.tracks?.length) for (const t of r.tracks) credit(`${t.artist} ${t.title}`, t.title, t.url, r.date, t.preview);
      else credit(`${r.artist} ${r.title}`, r.title, r.url, r.date, r.preview);
    }
    for (const a of f[slug]!.appears) credit(`${a.artist} ${a.title} ${slug}`, a.title, a.url, a.date, a.preview);
  }
  return [...pairs.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, e]) => ({ ...e, tracks: e.tracks.sort(newestFirst) }));
}

/** The live songs as rows for search and shuffle (build_songs.py's shape);
 *  the baked rows are loaded by the browser on demand, these ride along. */
export async function getFreshSongs(): Promise<Song[]> {
  const f = await fresh();
  const rows: Song[] = [];
  const heard = new Set<string>();
  const add = (row: Song) => {
    if (!row.src || heard.has(row.src)) return;
    heard.add(row.src);
    rows.push(row);
  };
  for (const m of MEMBERS) {
    const add_ = f[m.slug];
    if (!add_) continue;
    for (const r of add_.releases) {
      const cover = r.art ?? r.cover ?? '';
      const tracks = (r.tracks ?? []).filter((t) => t.preview);
      for (const t of tracks) add({ id: `${r.id}:${t.n}`, slug: m.slug, kind: 'track', title: t.title, artist: t.artist, project: r.title, date: r.date, cover, src: t.preview!, href: t.url || r.url });
      if (!tracks.length && r.preview) add({ id: r.id, slug: m.slug, kind: 'track', title: r.title, artist: r.artist, project: r.title, date: r.date, cover, src: r.preview, href: r.url });
    }
    for (const a of add_.appears) add({ id: a.id, slug: m.slug, kind: 'feature', title: a.title, artist: a.artist, project: a.project, date: a.date, cover: a.cover ?? '', src: a.preview ?? null, href: a.url });
  }
  return rows;
}
