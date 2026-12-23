// Photo service for the trip guide, reading the family's shared iCloud album (new-style CloudKit link, no sign-in).
//   /api/latest-photo?d=<date>          newest photo as a JPEG (the stack thumbnail)
//   /api/latest-photo?list=1&d=<date>   every photo with the itinerary stop it belongs to
//   /api/latest-photo?img=<id>&s=med    one photo as a JPEG
//   /api/latest-photo?flags=1           photos that couldn't be placed, for Claude to ask about
// Placement: a photo taken at a venue on the itinerary goes to that stop; otherwise it goes to the stop
// happening when it was taken. Photos taken far from every stop that day are held back and flagged.
import PS from './photo-stops.mjs';
const TOKEN = '04ejK5x4cKS_QvQGGRr6PKs2Q';
const CK = 'https://ckdatabasews.icloud.com/database/1/com.apple.photos.cloud/production';
const FLAG_KM = 2;
const LOG = [];

// Only the fields we use: without this Apple sends ~70 per photo and big albums time out
const KEYS = ['resJPEGMedRes', 'resJPEGFullRes', 'resJPEGThumbRes', 'originalCreationDate', 'masterRef', 'assetDate', 'addedDate', 'isHidden', 'locationEnc'];

async function post(url, body, label) {
  const t0 = Date.now();
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  LOG.push({ label, status: r.status, ms: Date.now() - t0, kb: Math.round(text.length / 1024) });
  return { status: r.status, data };
}

// Minimal binary plist reader (bplist00)
function bplist(buf) {
  if (buf.length < 40 || buf.toString('latin1', 0, 8) !== 'bplist00') return null;
  const t = buf.length - 32, oSize = buf[t + 6], rSize = buf[t + 7];
  const n = Number(buf.readBigUInt64BE(t + 8)), top = Number(buf.readBigUInt64BE(t + 16)), ot = Number(buf.readBigUInt64BE(t + 24));
  const uint = (p, sz) => { let v = 0; for (let i = 0; i < sz; i++) v = v * 256 + buf[p + i]; return v; };
  const offs = []; for (let i = 0; i < n; i++) offs.push(uint(ot + i * oSize, oSize));
  const seen = new Map();
  const obj = (k, depth = 0) => {
    if (depth > 40) return null;
    if (seen.has(k)) return seen.get(k);
    const p = offs[k], m = buf[p], hi = m >> 4, lo = m & 15;
    const len = () => { if (lo !== 15) return [lo, p + 1]; const s = 1 << (buf[p + 1] & 15); return [uint(p + 2, s), p + 2 + s]; };
    let v = null;
    if (hi === 0) v = lo === 8 ? false : lo === 9 ? true : null;
    else if (hi === 1) { const s = 1 << lo; v = s === 8 ? Number(buf.readBigInt64BE(p + 1)) : uint(p + 1, s); }
    else if (hi === 2) v = lo === 2 ? buf.readFloatBE(p + 1) : buf.readDoubleBE(p + 1);
    else if (hi === 3) v = buf.readDoubleBE(p + 1);
    else if (hi === 4) { const [l, s] = len(); v = buf.subarray(s, s + l); }
    else if (hi === 5) { const [l, s] = len(); v = buf.toString('latin1', s, s + l); }
    else if (hi === 6) { const [l, s] = len(); v = Buffer.from(buf.subarray(s, s + 2 * l)).swap16().toString('utf16le'); }
    else if (hi === 8) v = { UID: uint(p + 1, lo + 1) };
    else if (hi === 10) { const [l, s] = len(); v = []; seen.set(k, v); for (let i = 0; i < l; i++) v.push(obj(uint(s + i * rSize, rSize), depth + 1)); }
    else if (hi === 13) { const [l, s] = len(); v = {}; seen.set(k, v); for (let i = 0; i < l; i++) v[obj(uint(s + i * rSize, rSize), depth + 1)] = obj(uint(s + (l + i) * rSize, rSize), depth + 1); }
    seen.set(k, v); return v;
  };
  return obj(top);
}
// Find latitude/longitude anywhere in a decoded plist (plain dict or NSKeyedArchiver)
function findLatLon(o) {
  let lat = null, lon = null; const stack = [o], seen = new Set();
  while (stack.length && (lat == null || lon == null)) {
    const x = stack.pop(); if (!x || typeof x !== 'object' || seen.has(x) || Buffer.isBuffer(x)) continue; seen.add(x);
    for (const [k, v] of Object.entries(x)) {
      if (typeof v === 'number') { if (lat == null && /lat/i.test(k)) lat = v; else if (lon == null && /lon|lng/i.test(k)) lon = v; }
      else if (v && typeof v === 'object') stack.push(v);
    }
  }
  return lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0) ? [lat, lon] : null;
}
function decodeLoc(v) {
  if (!v) return null;
  try { const b = Buffer.from(String(v), 'base64'); const pl = bplist(b); return pl ? { ll: findLatLon(pl), pl } : null; } catch { return null; }
}
const km = (a, b) => { const R = 6371, r = x => x * Math.PI / 180, dLa = r(b[0] - a[0]), dLo = r(b[1] - a[1]);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a[0])) * Math.cos(r(b[0])) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

function place(p) {
  if (PS.overrides[p.id]) { const o = PS.overrides[p.id]; return o === 'skip' ? { stop: null, how: 'override-skip' } : { stop: o, how: 'override' }; }
  const t = p.taken; if (!t) return { stop: null, how: 'no-time' };
  let k = -1; for (let j = 0; j < PS.timeline.length; j++) { if (PS.timeline[j][0] <= t) k = j; else break; }
  if (k < 0) return { stop: null, how: 'before-trip' };
  const [, di, ii] = PS.timeline[k], timeStop = di + '-' + ii;
  if (!p.ll) return { stop: timeStop, how: 'time' };
  const venues = PS.stops.filter(s => s.di === di).map(s => ({ ...s, dist: km(p.ll, [s.lat, s.lon]) * 1000 })).sort((a, b) => a.dist - b.dist);
  const inR = venues.filter(s => s.dist <= s.r);
  if (inR.length) {
    const best = inR[0].dist, near = inR.filter(s => s.dist <= best + 75);
    const started = near.filter(s => (PS.timeline.find(x => x[1] === s.di && x[2] === s.ii) || [Infinity])[0] <= t);
    const pick = started.length ? started.sort((a, b) => b.ii - a.ii)[0] : near.sort((a, b) => a.ii - b.ii)[0];
    return { stop: pick.di + '-' + pick.ii, how: 'place' };
  }
  const nearest = venues[0];
  if (!nearest || nearest.dist / 1000 <= FLAG_KM) return { stop: timeStop, how: 'time' };
  return { stop: null, how: 'flag', nearest: nearest.h, nearestKm: +(nearest.dist / 1000).toFixed(1), timeStop: PS.names[di][ii] };
}

async function listPhotos(full = false) {
  const q1 = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: TOKEN });
  const res = await post(`${CK}/public/records/resolve?${q1}`, { shortGUIDs: [{ value: TOKEN }] }, 'resolve');
  const r0 = res.data?.results?.[0];
  if (res.status !== 200 || !r0 || r0.serverErrorCode) throw new Error(`resolve: ${r0?.serverErrorCode || res.status}`);
  const acc = r0.anonymousPublicAccess;
  if (r0.requireAppleLogin || !acc?.token || !acc?.databasePartition) throw new Error('album not public');
  const base = `${String(acc.databasePartition).replace(/\/$/, '')}/database/1/com.apple.photos.cloud/production/shared`;
  const qurl = `${base}/records/query?${new URLSearchParams({ remapEnums: 'true', sharing_url_key: TOKEN, publicAccessAuthToken: acc.token })}`;
  const recs = [], seen = new Set();
  const page = async rank => {
    const d = (await post(qurl, { query: { recordType: 'CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted', filterBy: [
      { fieldName: 'startRank', comparator: 'EQUALS', fieldValue: { type: 'INT64', value: rank } },
      { fieldName: 'direction', comparator: 'EQUALS', fieldValue: { type: 'STRING', value: 'ASCENDING' } }] },
      resultsLimit: 200, desiredKeys: KEYS, zoneID: r0.zoneID }, 'query')).data;
    if (!d || d.serverErrorCode) throw new Error(`query: ${d?.serverErrorCode || 'no data'}`);
    return d.records || [];
  };
  const add = rs => { for (const r of rs) { const k = r.recordType + r.recordName; if (!seen.has(k)) { seen.add(k); recs.push(r); } } return rs.filter(r => r.recordType === 'CPLAsset').length; };
  // First page tells us the page size; the rest are fetched side by side
  const size = add(await page(0));
  for (let k = 1, done = !size; !done && k < 60; k += 5) {
    const got = await Promise.all([0, 1, 2, 3, 4].map(x => page((k + x) * size)));
    for (const rs of got) if (add(rs) < size) done = true;
  }
  const masters = new Map(recs.filter(r => r.recordType === 'CPLMaster').map(r => [r.recordName, r]));
  const items = []; let locSample = null;
  for (const a of recs) {
    if (a.recordType !== 'CPLAsset' || a.deleted) continue;
    const af = a.fields || {}, m = masters.get(af.masterRef?.value?.recordName); if (!m) continue;
    const f = m.fields || {};
    if (af.isHidden?.value) continue;
    const med = af.resJPEGMedRes?.value || f.resJPEGMedRes?.value || f.resJPEGFullRes?.value || f.resJPEGThumbRes?.value;
    const thumb = af.resJPEGThumbRes?.value || f.resJPEGThumbRes?.value || med;
    if (!med?.downloadURL) continue;
    const loc = decodeLoc(af.locationEnc?.value);
    if (full && loc && !locSample) locSample = JSON.stringify(loc.pl, (k, v) => (v && v.type === 'Buffer') ? '[bytes]' : v).slice(0, 600);
    const it = { id: m.recordName, taken: Number(af.assetDate?.value || f.originalCreationDate?.value || 0),
      added: Number(af.addedDate?.value || a.created?.timestamp || 0), ll: loc?.ll || null,
      url: { med: String(med.downloadURL).replace('${f}', 'photo.jpg'), thumb: String(thumb.downloadURL).replace('${f}', 'photo.jpg') } };
    Object.assign(it, place(it));
    items.push(it);
  }
  LOG.push({ records: recs.length, photos: items.length, withLocation: items.filter(i => i.ll).length, locSample });
  items.sort((x, y) => y.added - x.added);
  return items;
}

const imgResponse = async (url, maxAge) => {
  const img = await fetch(url);
  if (!img.ok) return new Response('Image fetch failed', { status: 502 });
  return new Response(await img.arrayBuffer(), { headers: {
    'Content-Type': img.headers.get('content-type') || 'image/jpeg',
    'Cache-Control': `public, max-age=${maxAge}`, 'Netlify-CDN-Cache-Control': `public, s-maxage=${maxAge}`, 'Netlify-Vary': 'query' } });
};
const localTime = (t, di) => { const tz = PS.tz[di] || 'Europe/London';
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(t); };

export default async (req) => {
  const q = new URL(req.url).searchParams, debug = q.has('debug');
  LOG.length = 0;
  try {
    const items = await listPhotos(q.has('full'));
    if (q.has('list')) {
      return Response.json({ photos: items.map(({ id, taken, added, stop, how }) => ({ id, taken, added, stop, how })) }, { headers: {
        'Cache-Control': 'public, max-age=86400', 'Netlify-CDN-Cache-Control': 'public, s-maxage=86400', 'Netlify-Vary': 'query' } });
    }
    if (q.has('flags')) {
      const fl = items.filter(i => i.how === 'flag').sort((a, b) => a.taken - b.taken).map(i => {
        let k = -1; for (let j = 0; j < PS.timeline.length; j++) { if (PS.timeline[j][0] <= i.taken) k = j; else break; }
        const di = k < 0 ? 0 : PS.timeline[k][1];
        return { id: i.id, when: localTime(i.taken, di), lat: +i.ll[0].toFixed(4), lon: +i.ll[1].toFixed(4), nearest: i.nearest, nearestKm: i.nearestKm, duringStop: i.timeStop };
      });
      return Response.json({ flagged: fl, total: items.length }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (q.has('img')) {
      const it = items.find(x => x.id === q.get('img'));
      if (!it) return new Response('Not found', { status: 404 });
      return imgResponse(q.get('s') === 'thumb' ? it.url.thumb : it.url.med, 31536000);
    }
    if (!items.length) return debug ? Response.json({ ok: false, why: 'no photos', LOG }) : new Response('No photos yet', { status: 404 });
    if (debug) {
      const hows = {}; items.forEach(i => { hows[i.how] = (hows[i.how] || 0) + 1; });
      return Response.json({ ok: true, count: items.length, hows, LOG });
    }
    return imgResponse(items[0].url.med, 86400);
  } catch (e) {
    if (debug) return Response.json({ ok: false, error: String(e.message || e), LOG });
    return new Response(String(e.message || e), { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
};

export const config = { path: '/api/latest-photo' };
