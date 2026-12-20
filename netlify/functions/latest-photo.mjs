// Returns the most recently added photo from the family's shared iCloud album as a JPEG.
// The app requests it with ?d=<trip-local date>, so the thumbnail refreshes once a day after local midnight.
// New-style album links (photos.icloud.com/shared/album/<key>) are CloudKit shares read anonymously.
const TOKEN = '04ejK5x4cKS_QvQGGRr6PKs2Q';
const CK = 'https://ckdatabasews.icloud.com/database/1/com.apple.photos.cloud/production';
const KEYS = ['itemType', 'resJPEGMedRes', 'resJPEGMedWidth', 'resJPEGThumbRes', 'resJPEGThumbWidth',
  'resJPEGFullRes', 'resJPEGFullWidth', 'masterRef', 'addedDate', 'assetDate', 'isHidden'];
const LOG = [];

async function post(url, body, label) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  LOG.push({ label, status: r.status, snippet: data ? undefined : text.slice(0, 200) });
  return { status: r.status, data };
}

async function latestPhotoUrl() {
  const q1 = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: TOKEN });
  const res = await post(`${CK}/public/records/resolve?${q1}`, { shortGUIDs: [{ value: TOKEN }] }, 'resolve');
  const r0 = res.data?.results?.[0];
  if (res.status !== 200 || !r0 || r0.serverErrorCode) throw new Error(`resolve: ${r0?.serverErrorCode || res.status}`);
  const acc = r0.anonymousPublicAccess;
  LOG.push({ requireLogin: !!r0.requireAppleLogin, hasToken: !!acc?.token, partition: acc?.databasePartition });
  if (r0.requireAppleLogin || !acc?.token || !acc?.databasePartition) throw new Error('album not public');
  const base = `${String(acc.databasePartition).replace(/\/$/, '')}/database/1/com.apple.photos.cloud/production/shared`;
  const q2 = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: TOKEN, publicAccessAuthToken: acc.token });
  const recs = []; let sync;
  for (let i = 0; i < 25; i++) {
    const zone = { zoneID: r0.zoneID, resultsLimit: 200, desiredKeys: KEYS };
    if (sync) zone.syncToken = sync;
    const z = (await post(`${base}/changes/zone?${q2}`, { zones: [zone] }, 'zone')).data?.zones?.[0];
    if (!z || z.serverErrorCode) throw new Error(`zone: ${z?.serverErrorCode || 'no zone'}`);
    recs.push(...(z.records || []));
    if (!z.moreComing || !z.syncToken) break;
    sync = z.syncToken;
  }
  const assetByMaster = new Map();
  for (const r of recs) if (r.recordType === 'CPLAsset' && !r.deleted) {
    const m = r.fields?.masterRef?.value?.recordName; if (m) assetByMaster.set(m, r);
  }
  const items = [];
  for (const r of recs) {
    if (r.recordType !== 'CPLMaster' || r.deleted) continue;
    const f = r.fields || {}, a = assetByMaster.get(r.recordName)?.fields || {};
    if (a.isHidden?.value) continue;
    const res = f.resJPEGMedRes?.value || f.resJPEGThumbRes?.value || f.resJPEGFullRes?.value;
    if (!res?.downloadURL) continue;
    const t = Number(a.addedDate?.value || a.assetDate?.value || r.created?.timestamp || 0);
    items.push({ t, url: String(res.downloadURL).replace('${f}', 'photo.jpg') });
  }
  LOG.push({ records: recs.length, photos: items.length });
  if (!items.length) return null;
  items.sort((x, y) => y.t - x.t);
  return { url: items[0].url, count: items.length };
}

export default async (req) => {
  const debug = new URL(req.url).searchParams.has('debug');
  LOG.length = 0;
  try {
    const p = await latestPhotoUrl();
    if (!p) return debug ? Response.json({ ok: false, why: 'no photos', LOG }) : new Response('No photos yet', { status: 404 });
    const img = await fetch(p.url);
    if (debug) return Response.json({ ok: img.ok, imgStatus: img.status, type: img.headers.get('content-type'), count: p.count, LOG });
    if (!img.ok) return new Response('Image fetch failed', { status: 502 });
    return new Response(await img.arrayBuffer(), { headers: {
      'Content-Type': img.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'Netlify-CDN-Cache-Control': 'public, s-maxage=86400',
      'Netlify-Vary': 'query=d',
      'X-Photo-Count': String(p.count)
    } });
  } catch (e) {
    if (debug) return Response.json({ ok: false, error: String(e.message || e), LOG });
    return new Response(String(e.message || e), { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
};

export const config = { path: '/api/latest-photo' };
