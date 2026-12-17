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

writeFileSync('feed.json', JSON.stringify({ recent, detail }));
console.log(`Saved ${recent.length} recent rows and ${detail.length} detail rows`);
