// Collects the roster's newest Apple Music songs into feed.json
import { writeFileSync } from 'node:fs';

// same artist ids as components/crown/live.ts
const IDS = [1788395975, 1680618014, 1613203175, 1629043237, 1808595045, 1732987829, 1265457645, 342920624];

async function lookup(query) {
  const res = await fetch(`https://itunes.apple.com/lookup?${query}`);
  if (!res.ok) throw new Error(`Apple answered ${res.status}`);
  return (await res.json()).results ?? [];
}

const recent = await lookup(`id=${IDS.join(',')}&entity=song&limit=30&sort=recent`);
if (!recent.some((r) => r.wrapperType === 'track')) throw new Error('No songs came back');

const albums = [...new Set(recent.map((r) => r.collectionId).filter(Boolean))];
const detail = [];
for (let i = 0; i < albums.length; i += 20) {
  detail.push(...(await lookup(`id=${albums.slice(i, i + 20).join(',')}&entity=song&limit=200`)));
}

// ---- music videos: uploads whose title says so
const CHANNELS = {
  jaetwin: '@Jaetwin330',
  kpydrew: '@kpy13drew',
  gloryboishrty: '@Gloryboishrty',
  mainetoowavy: 'UCqYWKJ4w6CZjgb-dHdTeXkg',
  efosa: '@fosaforchrist',
  epho: 'UCLZ4QFEvwKO5i20H_pJiG3A',
  gelapi: '@gelapigelapi',
  cbl: '@prodcbl',
};
const KEY = process.env.YT_KEY;
if (!KEY) throw new Error('The YT_KEY secret is missing');

async function yt(path) {
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}&key=${KEY}`);
  if (!res.ok) throw new Error(`YouTube answered ${res.status}`);
  return (await res.json()).items ?? [];
}

const videos = {};
for (const [slug, channel] of Object.entries(CHANNELS)) {
  const who = channel.startsWith('@') ? `forHandle=${encodeURIComponent(channel)}` : `id=${channel}`;
  const uploads = (await yt(`channels?part=contentDetails&${who}`))[0]?.contentDetails.relatedPlaylists.uploads;
  if (!uploads) { console.log(`No channel found for ${slug}`); continue; }
  const items = await yt(`playlistItems?part=snippet,contentDetails&maxResults=50&playlistId=${uploads}`).catch((e) => (console.log(slug, e.message), []));
  videos[slug] = items
    .filter((v) => /music video|official video/i.test(v.snippet.title) && !/#shorts/i.test(v.snippet.title))
    .map((v) => ({
      id: v.contentDetails.videoId,
      title: v.snippet.title.replace(/\s*[([|][^)\]|]*(official|music video)[^)\]|]*[)\]]?/i, '').trim(),
      date: (v.contentDetails.videoPublishedAt ?? v.snippet.publishedAt).slice(0, 10),
      still: (v.snippet.thumbnails.maxres ?? v.snippet.thumbnails.medium).url,
    }));
  console.log(`${slug}: ${videos[slug].length} music videos`);
}

writeFileSync('feed.json', JSON.stringify({ recent, detail, videos }));
console.log(`Saved ${recent.length} recent rows and ${detail.length} detail rows`);
