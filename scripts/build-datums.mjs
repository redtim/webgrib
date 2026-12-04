// Builds public/datums/sfbay-datums.json: per-station NAVD88 and MHHW heights
// relative to MLLW (m) for CO-OPS stations inside the SFBOFS domain.
// Usage: node scripts/build-datums.mjs
import { mkdir, writeFile } from 'node:fs/promises';

const API = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi';
const HEADERS = { 'User-Agent': 'gribwebview-build' };
const LON = [-123.04, -121.66];
const LAT = [37.41, 38.23];
const OUT = new URL('../public/datums/sfbay-datums.json', import.meta.url);

async function getJson(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

const round3 = (x) => Math.round(x * 1000) / 1000;

const byId = new Map();
for (const type of ['waterlevels', 'tidepredictions']) {
  const { stations } = await getJson(`${API}/stations.json?type=${type}`);
  for (const s of stations) {
    const lat = Number(s.lat), lon = Number(s.lng);
    if (lon < LON[0] || lon > LON[1] || lat < LAT[0] || lat > LAT[1]) continue;
    if (!byId.has(s.id)) byId.set(s.id, { id: s.id, name: s.name, lat, lon });
  }
}

const out = [];
for (const st of byId.values()) {
  let datums;
  try {
    ({ datums } = await getJson(`${API}/stations/${st.id}/datums.json?units=metric`));
  } catch (e) {
    console.warn(`skip ${st.id}: ${e.message}`);
    continue;
  }
  const v = (name) => {
    const d = datums?.find((x) => x.name === name);
    return d && Number.isFinite(Number(d.value)) ? Number(d.value) : null;
  };
  const mllw = v('MLLW'), mhhw = v('MHHW'), navd = v('NAVD88');
  if (mllw == null || mhhw == null || navd == null) continue;
  out.push({ ...st, navd88: round3(navd - mllw), mhhw: round3(mhhw - mllw) });
}
out.sort((a, b) => a.id.localeCompare(b.id));

await mkdir(new URL('./', OUT), { recursive: true });
await writeFile(OUT, JSON.stringify({ generated: new Date().toISOString(), stations: out }, null, 1) + '\n');
console.log(`wrote ${out.length} stations`);
