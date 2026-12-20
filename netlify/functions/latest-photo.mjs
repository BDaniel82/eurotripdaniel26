// Returns the most recently uploaded photo from the family's shared iCloud album as a small image.
// The app requests it with ?d=<trip-local date>, so it refreshes once per day after local midnight.
const TOKEN = '04ejK5x4cKS_QvQGGRr6PKs2Q';
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const b62 = s => [...s].reduce((n, c) => n * 62 + B62.indexOf(c), 0);
const firstHost = t => `p${String(t[0] === 'A' ? b62(t[1]) : b62(t.slice(1, 3))).padStart(2, '0')}-sharedstreams.icloud.com`;

const LOG = [];
async function api(host, path, body, hops = 0) {
  const r = await fetch(`https://${host}/${TOKEN}/sharedstreams/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain', 'Origin': 'https://www.icloud.com' }, body: JSON.stringify(body), redirect: 'manual'
  });
  LOG.push({ host, path, status: r.status, mme: r.headers.get('x-apple-mme-host') });
  if (r.status === 330 && hops < 2) {
    const j = await r.json().catch(() => ({}));
    const nh = r.headers.get('x-apple-mme-host') || j['X-Apple-MMe-Host'];
    if (nh) return api(nh, path, body, hops + 1);
  }
  if (!r.ok) { const t = await r.text().catch(() => ''); LOG.push({ body: t.slice(0, 300) }); throw new Error(`iCloud ${path} ${r.status}`); }
  return { host, j: await r.json() };
}

function pickDerivative(p) {
  const d = Object.entries(p.derivatives || {});
  if (!d.length) return null;
  const poster = d.find(([k]) => k === 'PosterFrame');
  if (p.mediaAssetType === 'video' && poster) return poster[1];
  const imgs = d.filter(([k]) => k !== 'PosterFrame').map(([, v]) => v).sort((a, b) => +a.width - +b.width);
  return imgs.find(v => +v.width >= 480) || imgs[imgs.length - 1] || (poster && poster[1]);
}

export default async (req) => {
  const debug = new URL(req.url).searchParams.has('debug');
  LOG.length = 0;
  try {
    const s = await api(firstHost(TOKEN), 'webstream', { streamCtag: null });
    const photos = (s.j.photos || []).slice().sort((a, b) =>
      Date.parse(b.batchDateCreated || b.dateCreated) - Date.parse(a.batchDateCreated || a.dateCreated));
    LOG.push({ photos: photos.length, keys: Object.keys(s.j).slice(0, 12) });
    if (!photos.length) return debug ? Response.json({ ok: false, why: 'no photos', LOG }) : new Response('No photos yet', { status: 404 });
    const p = photos[0], der = pickDerivative(p);
    if (!der) return new Response('No image', { status: 404 });
    const u = await api(s.host, 'webasseturls', { photoGuids: [p.photoGuid] });
    const it = (u.j.items || {})[der.checksum];
    if (!it) return new Response('No asset URL', { status: 502 });
    const img = await fetch(`https://${it.url_location}${it.url_path}`);
    if (debug) return Response.json({ ok: img.ok, imgStatus: img.status, type: img.headers.get('content-type'), LOG });
    if (!img.ok) return new Response('Image fetch failed', { status: 502 });
    return new Response(await img.arrayBuffer(), { headers: {
      'Content-Type': img.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'Netlify-CDN-Cache-Control': 'public, s-maxage=86400',
      'Netlify-Vary': 'query=d',
      'X-Photo-Count': String(photos.length)
    } });
  } catch (e) {
    if (debug) return Response.json({ ok: false, error: String(e.message || e), LOG });
    return new Response(String(e.message || e), { status: 502, headers: { 'Cache-Control': 'no-store' } });
  }
};

export const config = { path: '/api/latest-photo' };
