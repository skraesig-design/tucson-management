// Returns Pop's available DoorLoop rentals as public listing data only.
// The API key stays on the server (Netlify env var DOORLOOP_API_KEY).
// GET /.netlify/functions/listings          -> { listings: [...] }
// GET /.netlify/functions/listings?shape=1  -> field NAMES only (no values), to check DoorLoop's format

const API = 'https://app.doorloop.com/api';

// Look up the first defined value among several possible field paths.
function pick(obj, ...paths) {
  for (const p of paths) {
    let v = obj;
    for (const k of p.split('.')) v = v == null ? undefined : v[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function keysOf(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 5) return typeof o;
  if (Array.isArray(o)) return o.length ? [keysOf(o[0], depth + 1)] : [];
  const out = {};
  for (const k of Object.keys(o)) out[k] = keysOf(o[k], depth + 1);
  return out;
}

async function get(path, key) {
  const r = await fetch(API + path, { headers: { Authorization: 'bearer ' + key, Accept: 'application/json' } });
  if (!r.ok) throw new Error(path + ' ' + r.status);
  return r.json();
}

async function getAll(path, key) {
  const rows = [];
  for (let page = 1; page <= 20; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const body = await get(`${path}${sep}page_number=${page}&page_size=50`, key);
    const data = Array.isArray(body) ? body : body.data || [];
    rows.push(...data);
    const total = body.total;
    if (!data.length || (total != null && rows.length >= total) || data.length < 50) break;
  }
  return rows;
}

const num = (v) => (v == null || v === '' || isNaN(+v) ? null : +v);

function isListed(u) {
  const flag = pick(u, 'rentalApplicationListing.activeListing', 'listing.activeListing', 'listing.isListed', 'listing.active', 'activeListing', 'isListed', 'listed');
  if (flag !== undefined) return flag === true || flag === 'true';
  return false;
}

function toListing(u, propsById) {
  const prop = propsById[pick(u, 'property', 'propertyId', 'property.id')] || {};
  const own = pick(u, 'address') || {};
  const addr = (u.addressSameAsProperty || !pick(own, 'city', 'street1')) ? (pick(prop, 'address') || own) : own;
  const byRank = (arr) => [].concat(arr || []).sort((a, b) => ((a && a.rank) || 0) - ((b && b.rank) || 0));
  // Unit photos first, then the property's photos (DoorLoop keeps photos at both levels).
  const pics = byRank(pick(u, 'pictures', 'listing.pictures', 'listing.photos', 'photos')).concat(byRank(pick(prop, 'pictures', 'photos')));
  const photo = Array.isArray(pics)
    ? pics.map((p) => (typeof p === 'string' ? p : pick(p, 'url', 'fileUrl', 'thumbnailUrl', 'src'))).find((x) => typeof x === 'string' && /^https:\/\//.test(x) && !/\/(undefined|null)(\/|$|\?)/.test(x))
    : undefined;
  return {
    id: String(pick(u, 'id', '_id') || ''),
    title: pick(prop, 'name') || pick(addr, 'street1', 'street') || pick(u, 'listing.title', 'name') || 'Rental home',
    area: pick(addr, 'city') || 'Tucson',
    street: pick(addr, 'street1', 'street', 'line1') || '',
    rent: num(pick(u, 'rentalApplicationListing.rent', 'listing.rent', 'listing.price', 'marketRent', 'rent')),
    beds: num(pick(u, 'beds', 'bedrooms', 'listing.beds')),
    baths: num(pick(u, 'baths', 'bathrooms', 'listing.baths')),
    size: num(pick(u, 'size', 'squareFeet', 'listing.size')),
    available: pick(u, 'rentalApplicationListing.dateAvailable', 'listing.dateAvailable', 'listing.availableDate', 'dateAvailable') || null,
    description: String(pick(u, 'rentalApplicationListing.description', 'listing.description', 'description') || '').slice(0, 400),
    photo: photo || null,
  };
}

export default async (req) => {
  const key = (process.env.DOORLOOP_API_KEY || '').trim();
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' };
  const diag = new URL(req.url).searchParams.get('shape');
  const noStore = { ...headers, 'Cache-Control': 'no-store' };
  // Diagnostic mode always answers 200 so the status can be read; it never returns values, only names and status codes.
  if (diag) {
    if (!key) return new Response(JSON.stringify({ configured: false }), { headers: noStore });
    try {
      const all = await getAll('/units', key);
      const counts = { units: all.length, active: all.filter((u) => pick(u, 'active') !== false).length, listed: all.filter(isListed).length,
        withPictures: all.filter((u) => (pick(u, 'pictures') || []).length).length };
      // Listing flags only: booleans and dates are shown, other values only as their type.
      const props = await getAll('/properties', key).catch(() => []);
      const propsById = Object.fromEntries(props.map((p) => [String(pick(p, 'id', '_id')), p]));
      const safe = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k,
        typeof v === 'boolean' || (typeof v === 'string' && /^\d{4}-\d\d-\d\d/.test(v)) ? v : Array.isArray(v) ? 'array' : typeof v]));
      const units = all.filter(isListed).map((u) => {
        const prop = propsById[pick(u, 'property')] || {};
        return { property: pick(prop, 'name') || null, unitTop: safe(u), listing: safe(u.rentalApplicationListing), propertyTop: safe(prop) };
      });
      return new Response(JSON.stringify({ configured: true, ok: true, counts, units }, null, 1), { headers: noStore });
    } catch (e) {
      return new Response(JSON.stringify({ configured: true, ok: false, error: String(e.message).slice(0, 120) }), { headers: noStore });
    }
  }
  if (!key) return new Response(JSON.stringify({ error: 'not_configured', listings: [] }), { status: 503, headers: noStore });
  try {
    const [units, props] = await Promise.all([getAll('/units', key), getAll('/properties', key).catch(() => [])]);
    const propsById = Object.fromEntries(props.map((p) => [String(pick(p, 'id', '_id')), p]));
    const listings = units.filter((u) => pick(u, 'active') !== false && isListed(u)).map((u) => toListing(u, propsById));
    return new Response(JSON.stringify({ listings }), { headers });
  } catch (e) {
    console.error('DoorLoop listings failed:', e.message);
    return new Response(JSON.stringify({ error: 'upstream', listings: [] }), { status: 502, headers: { ...headers, 'Cache-Control': 'no-store' } });
  }
};
