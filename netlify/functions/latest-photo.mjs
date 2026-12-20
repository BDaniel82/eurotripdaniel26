// Returns the most recently added photo from the family's shared iCloud album as a JPEG.
// The app requests it with ?d=<trip-local date>, so the thumbnail refreshes once a day after local midnight.
// New-style album links (photos.icloud.com/shared/album/<key>) are CloudKit shares read anonymously.
const TOKEN = '04ejK5x4cKS_QvQGGRr6PKs2Q';
const CK = 'https://ckdatabasews.icloud.com/database/1/com.apple.photos.cloud/production';
const KEYS = ['itemType', 'originalCreationDate', 'caption', 'title', 'resJPEGMedRes', 'resJPEGMedWidth', 'resJPEGThumbRes', 'resJPEGThumbWidth',
  'resJPEGFullRes', 'resJPEGFullWidth', 'masterRef', 'addedDate', 'assetDate', 'isHidden', 'captionEnc', 'titleEnc', 'extendedDescEnc'];
const LOG = [];

async function post(url, body, label) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body) });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  LOG.push({ label, status: r.status, snippet: data ? undefined : text.slice(0, 200) });
  return { status: r.status, data };
}

async function listPhotos(full = false) {
  const q1 = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: TOKEN });
  const res = await post(`${CK}/public/records/resolve?${q1}`, { shortGUIDs: [{ value: TOKEN }] }, 'resolve');
  const r0 = res.data?.results?.[0];
  if (res.status !== 200 || !r0 || r0.serverErrorCode) throw new Error(`resolve: ${r0?.serverErrorCode || res.status}`);
  const acc = r0.anonymousPublicAccess;
  LOG.push({ requireLogin: !!r0.requireAppleLogin, hasToken: !!acc?.token, partition: acc?.databasePartition });
  if (r0.requireAppleLogin || !acc?.token || !acc?.databasePartition) throw new Error('album not public');
  const base = `${String(acc.databasePartition).replace(/\/$/, '')}/database/1/com.apple.photos.cloud/production/shared`;
  const q2 = new URLSearchParams({ remapEnums: 'true', getCurrentSyncToken: 'true', sharing_url_key: TOKEN, publicAccessAuthToken: acc.token });
  const qurl = `${base}/records/query?${new URLSearchParams({ remapEnums: 'true', sharing_url_key: TOKEN, publicAccessAuthToken: acc.token })}`;
  const recs = []; let rank = 0;
  for (let page = 0; page < 60; page++) {
    const d = (await post(qurl, { query: { recordType: 'CPLAssetAndMasterByAssetDateWithoutHiddenOrDeleted', filterBy: [
      { fieldName: 'startRank', comparator: 'EQUALS', fieldValue: { type: 'INT64', value: rank } },
      { fieldName: 'direction', comparator: 'EQUALS', fieldValue: { type: 'STRING', value: 'ASCENDING' } }] },
      resultsLimit: 100, zoneID: r0.zoneID }, 'query')).data;
    if (!d || d.serverErrorCode) throw new Error(`query: ${d?.serverErrorCode || 'no data'} ${d?.reason || ''}`);
    const pr = d.records || []; recs.push(...pr);
    const n = pr.filter(r => r.recordType === 'CPLAsset').length;
    if (!n) break; rank += n;
  }
  if (full) {
    const posts = []; let st, other = new Set();
    for (let k = 0; k < 30; k++) {
      const zz = { zoneID: r0.zoneID, resultsLimit: 200 }; if (st) zz.syncToken = st;
      const ch = (await post(`${base}/changes/zone?${q2}`, { zones: [zz] }, 'zone')).data?.zones?.[0];
      for (const r of ch?.records || []) { if (r.recordType === 'CPLPost') posts.push({ n: r.recordName, cap: r.fields?.caption?.value, ts: r.fields?.postTimestamp?.value, by: r.created?.userRecordName?.slice(0, 10) }); else other.add(r.recordType); }
      if (!ch?.moreComing || !ch?.syncToken) break; st = ch.syncToken;
    }
    LOG.push({ posts, otherChangeTypes: [...other] });
  }
  const assetByMaster = new Map();
  for (const r of recs) if (r.recordType === 'CPLAsset' && !r.deleted) {
    const m = r.fields?.masterRef?.value?.recordName; if (m) assetByMaster.set(m, r);
  }
  const dec = v => { if (!v) return ''; try { return Buffer.from(String(v), 'base64').toString('utf8'); } catch { return ''; } };
  const items = []; const assetKeys = new Set();
  for (const r of recs) {
    if (r.recordType !== 'CPLMaster' || r.deleted) continue;
    const f = r.fields || {}, af = assetByMaster.get(r.recordName)?.fields || {};
    Object.keys(af).forEach(k => assetKeys.add(k));
    if (af.isHidden?.value) continue;
    const res = { med: af.resJPEGMedRes?.value || f.resJPEGMedRes?.value || f.resJPEGFullRes?.value || f.resJPEGThumbRes?.value,
                  thumb: af.resJPEGThumbRes?.value || f.resJPEGThumbRes?.value || f.resJPEGMedRes?.value };
    if (!res.med?.downloadURL) continue;
    const cap = [dec(af.captionEnc?.value), dec(af.titleEnc?.value), dec(af.extendedDescEnc?.value)].filter(Boolean).join(' ');
    items.push({ id: r.recordName, taken: Number(af.assetDate?.value || f.originalCreationDate?.value || 0), added: Number(af.addedDate?.value || r.created?.timestamp || 0),
      cap, url: { med: String(res.med.downloadURL).replace('${f}', 'photo.jpg'), thumb: String((res.thumb || res.med).downloadURL).replace('${f}', 'photo.jpg') } });
  }
  LOG.push({ records: recs.length, photos: items.length, types: [...new Set(recs.map(r => r.recordType))] });
  if (full) {
    const assets = recs.filter(r => r.recordType === 'CPLAsset');
    const keys = new Set(); assets.forEach(a => Object.keys(a.fields || {}).forEach(k => keys.add(k)));
    const newest = assets.slice(-3).map(a => Object.fromEntries(Object.entries(a.fields || {}).filter(([k, v]) => v.type === 'REFERENCE' || /post|capt|comment|title|desc/i.test(k)).map(([k, v]) => [k, JSON.stringify(v.value).slice(0, 160)])));
    LOG.push({ assetKeys: [...keys].join(','), newest });
    LOG.push({ locSamples: assets.slice(-3).map(a => ({ loc: String(a.fields?.locationEnc?.value || '').slice(0, 600), locType: a.fields?.locationEnc?.type, tz: String(a.fields?.timeZoneNameEnc?.value || '').slice(0, 200) })) });
  }
  if (full) LOG.push({ recs: recs.filter(r => !/^CPL(Asset|Master)$/.test(r.recordType)).map(r => ({ t: r.recordType, n: String(r.recordName).slice(0, 8), del: r.deleted || undefined,
    created: r.created && { ts: r.created.timestamp, by: String(r.created.userRecordName || '').slice(0, 10) },
    keys: Object.keys(r.fields || {}).join(','),
    small: Object.fromEntries(Object.entries(r.fields || {}).filter(([k]) => !/Res$|Enc$|Data$/.test(k)).map(([k, v]) => [k, JSON.stringify(v.value).slice(0, 120)])) })) });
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

export default async (req) => {
  const q = new URL(req.url).searchParams, debug = q.has('debug');
  LOG.length = 0;
  try {
    const items = await listPhotos(q.has('full'));
    if (q.has('list')) {
      return Response.json({ photos: items.map(({ id, taken, added, cap }) => ({ id, taken, added, cap })) }, { headers: {
        'Cache-Control': 'public, max-age=86400', 'Netlify-CDN-Cache-Control': 'public, s-maxage=86400', 'Netlify-Vary': 'query' } });
    }
    if (q.has('img')) {
      const it = items.find(x => x.id === q.get('img'));
      if (!it) return new Response('Not found', { status: 404 });
      return imgResponse(q.get('s') === 'thumb' ? it.url.thumb : it.url.med, 31536000);
    }
    if (!items.length) return debug ? Response.json({ ok: false, why: 'no photos', LOG }) : new Response('No photos yet', { status: 404 });
    if (debug) return Response.json({ ok: true, count: items.length, sample: items.slice(0, 3).map(({ id, taken, added, cap }) => ({ id, taken, added, cap })), LOG });
    return imgResponse(items[0].url.med, 86400);
  } catch (e) {
    if (debug) return Response.json({ ok: false, error: String(e.message || e), LOG });
    return new Response(String(e.message || e), { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
};

export const config = { path: '/api/latest-photo' };
