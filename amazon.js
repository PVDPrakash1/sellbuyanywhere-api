// Amazon affiliate products: paste links/ASINs or search, then add them as ads whose "Buy on Amazon" link carries your Associates tag.
// With Product Advertising API keys (Admin > Settings > Amazon affiliate) the title, picture and price come from Amazon and prices are
// refreshed every hour for items older than 23 h. Amazon only allows showing prices that came from its API within the last 24 hours,
// so without API keys the price is left at 0 and the site shows "See price on Amazon" instead.
import crypto from 'crypto';
import { db, getSetting, addMedia } from './db.js';
import { clean, wrap, adminOnly, safeApp } from './util.js';
import { pictureSvg } from './seed-data.js';

const MARKETS = { 'www.amazon.in': ['webservices.amazon.in', 'eu-west-1'], 'www.amazon.com': ['webservices.amazon.com', 'us-east-1'], 'www.amazon.co.uk': ['webservices.amazon.co.uk', 'eu-west-1'] };
const AMAZON_HOST = /^https?:\/\/([\w-]+\.)*(amazon\.[a-z.]{2,6}|amzn\.(to|in|eu|asia)|a\.co)(\/|$|\?)/i;
const SHORT_HOST = /^https?:\/\/(amzn\.(to|in|eu|asia)|a\.co)\//i;
export const ONLINE_CITY = 'All India';

const market = () => (MARKETS[getSetting('amazon_marketplace')] ? getSetting('amazon_marketplace') : 'www.amazon.in');
const tag = () => clean(getSetting('amazon_tag'), 60);
export const apiReady = () => !!(tag() && getSetting('amazon_access_key') && getSetting('amazon_secret_key'));
export const isAmazonUrl = (u) => AMAZON_HOST.test(String(u || ''));
export const affiliateUrl = (asin) => `https://${market()}/dp/${asin}${tag() ? `?tag=${encodeURIComponent(tag())}` : ''}`;

// Put your tag on any Amazon link (manual Buy links in admin too); other links are returned unchanged
export function tagUrl(url) {
  if (!isAmazonUrl(url) || !tag() || SHORT_HOST.test(url)) return url;
  try { const u = new URL(url); u.searchParams.set('tag', tag()); return u.toString(); } catch { return url; }
}

// ASIN from a product link, a short amzn.to link or a bare ASIN
export async function asinOf(text) {
  let s = String(text || '').trim();
  if (/^[A-Z0-9]{10}$/i.test(s)) return s.toUpperCase();
  if (SHORT_HOST.test(s)) {
    try { s = (await fetch(s, { redirect: 'follow', signal: AbortSignal.timeout(10000) })).url; } catch { return null; }
  }
  if (!isAmazonUrl(s)) return null;
  const m = s.match(/\/(?:dp|gp\/product|gp\/aw\/d|product|o\/ASIN)\/([A-Z0-9]{10})(?=[/?#]|$)/i);
  return m ? m[1].toUpperCase() : null;
}

// ---- Product Advertising API 5.0, signed with AWS Signature Version 4 ----
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest();
export function signingKey(secret, date, region, service) { return hmac(hmac(hmac(hmac('AWS4' + secret, date), region), service), 'aws4_request'); }

async function paapi(op, payload) {
  const [host, region] = MARKETS[market()];
  const path = `/paapi5/${op.toLowerCase()}`, body = JSON.stringify({ ...payload, PartnerTag: tag(), PartnerType: 'Associates', Marketplace: market() });
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''), date = amzDate.slice(0, 8);
  const h = { 'content-encoding': 'amz-1.0', 'content-type': 'application/json; charset=utf-8', host, 'x-amz-date': amzDate, 'x-amz-target': `com.amazon.paapi5.v1.ProductAdvertisingAPIv1.${op}` };
  const names = Object.keys(h).sort(), signed = names.join(';');
  const canonical = ['POST', path, '', names.map((k) => `${k}:${h[k]}`).join('\n') + '\n', signed, sha(body)].join('\n');
  const scope = `${date}/${region}/ProductAdvertisingAPI/aws4_request`;
  const sig = crypto.createHmac('sha256', signingKey(getSetting('amazon_secret_key'), date, region, 'ProductAdvertisingAPI')).update(['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n')).digest('hex');
  const { host: _omit, ...send } = h;
  const r = await fetch(`https://${host}${path}`, { method: 'POST', body, signal: AbortSignal.timeout(15000),
    headers: { ...send, Authorization: `AWS4-HMAC-SHA256 Credential=${getSetting('amazon_access_key')}/${scope}, SignedHeaders=${signed}, Signature=${sig}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(`Amazon API: ${j.Errors?.[0]?.Message || j.__type || `error ${r.status}`}`); e.code = j.Errors?.[0]?.Code; throw e; }
  return j;
}

// Amazon has been moving prices from "Offers" to "OffersV2"; ask for V2 and fall back to V1 if this account still uses it
let offersV = 'OffersV2';
async function call(op, payload) {
  const resources = ['ItemInfo.Title', 'ItemInfo.Features', 'ItemInfo.Classifications', 'Images.Primary.Large', `${offersV}.Listings.Price`];
  try { return await paapi(op, { ...payload, Resources: resources }); }
  catch (e) {
    if (offersV === 'OffersV2' && /resource/i.test(e.message)) { offersV = 'Offers'; return call(op, payload); }
    throw e;
  }
}
const toItem = (it) => {
  const listing = (it.OffersV2 || it.Offers)?.Listings?.[0];
  const amount = listing?.Price?.Money?.Amount ?? listing?.Price?.Amount;
  return { asin: it.ASIN, title: clean(it.ItemInfo?.Title?.DisplayValue, 150), description: clean((it.ItemInfo?.Features?.DisplayValues || []).slice(0, 4).join(' '), 900),
    image: it.Images?.Primary?.Large?.URL || '', price: amount ? Math.round(Number(amount)) : 0, group: it.ItemInfo?.Classifications?.ProductGroup?.DisplayValue || '', url: affiliateUrl(it.ASIN) };
};
export async function getItems(asins) {
  const out = [];
  for (let i = 0; i < asins.length; i += 10) {
    const j = await call('GetItems', { ItemIds: asins.slice(i, i + 10), Condition: 'New' });
    out.push(...(j.ItemsResult?.Items || []).map(toItem));
  }
  return out;
}
export async function searchItems(keywords, page = 1) {
  const j = await call('SearchItems', { Keywords: keywords, ItemCount: 10, ItemPage: Math.min(10, Math.max(1, page)), SearchIndex: 'All' });
  return (j.SearchResult?.Items || []).map(toItem);
}

// Best guess of the site category from the product title; the admin can change it before adding
const GUESS = [[/phone|mobile|laptop|earbud|headphone|speaker|charger|power ?bank|tv|television|camera|tablet|monitor|keyboard|mouse|router|smart ?watch/i, 'Electronics'],
  [/saree|kurta|shirt|t-shirt|jeans|shoe|sneaker|sandal|dress|watch|bag|wallet|jacket|lehenga/i, 'Fashion'],
  [/chair|table|sofa|bed|mattress|shelf|wardrobe|cabinet|stool/i, 'Furniture'], [/book|novel|edition|paperback|hardcover/i, 'Books'],
  [/cricket|bat|ball|yoga|fitness|dumbbell|badminton|football|cycle|treadmill/i, 'Sports'], [/helmet|car |bike |motorcycle|scooter/i, 'Vehicles']];
export const guessCategory = (t) => (GUESS.find(([re]) => re.test(t)) || [0, 'Others'])[1];

// ---- Hourly: refresh prices older than 23 h; hide the price of items Amazon no longer returns ----
export async function refreshPrices(max = 100) {
  if (!apiReady()) return 0;
  const rows = await db.prepare("SELECT id, source_id FROM listings WHERE source='amazon' AND status='active' AND (price_updated_at IS NULL OR price_updated_at < (NOW() - INTERVAL 23 HOUR)) ORDER BY price_updated_at LIMIT ?").all(max);
  if (!rows.length) return 0;
  const found = new Map((await getItems(rows.map((r) => r.source_id))).map((it) => [it.asin, it]));
  for (const r of rows) {
    const it = found.get(r.source_id);
    if (it?.price) await db.prepare('UPDATE listings SET price=?, price_updated_at=NOW(), image=IF(?<>\'\', ?, image) WHERE id=?').run(it.price, it.image, it.image, r.id);
    else await db.prepare('UPDATE listings SET price=0, price_updated_at=NULL WHERE id=?').run(r.id);
  }
  return rows.length;
}

// ---- Admin endpoints ----
export function registerAmazon(appRaw) {
  const app = safeApp(appRaw), A = adminOnly;
  app.get('/api/admin/amazon/status', ...A, async (_req, res) => res.json({
    tag: tag(), marketplace: market(), api: apiReady(),
    items: Number((await db.prepare("SELECT COUNT(*) n FROM listings WHERE source='amazon'").get()).n),
  }));

  // Paste links or ASINs (one per line, up to 50)
  app.post('/api/admin/amazon/lookup', ...A, wrap(async (req, res) => {
    if (!tag()) return res.status(400).json({ error: 'Save your Amazon Associates tag in Admin > Settings > Amazon affiliate first.' });
    const lines = String(req.body.text || '').split(/[\s,]+/).filter(Boolean).slice(0, 50), bad = [], asins = [];
    for (const l of lines) { const a = await asinOf(l); if (a) { if (!asins.includes(a)) asins.push(a); } else bad.push(l.slice(0, 80)); }
    const have = new Set((asins.length ? await db.prepare("SELECT source_id FROM listings WHERE source='amazon' AND source_id IN (?)").all(asins) : []).map((r) => r.source_id));
    let items, note = '';
    if (apiReady() && asins.length) {
      try { const got = new Map((await getItems(asins)).map((i) => [i.asin, i])); items = asins.map((a) => got.get(a) || { asin: a, title: '', url: affiliateUrl(a), missing: true }); }
      catch (e) { note = `${e.message} Showing the links without details; type the titles yourself.`; }
    }
    if (!items) items = asins.map((a) => ({ asin: a, title: '', description: '', image: '', price: 0, url: affiliateUrl(a) }));
    res.json({ api: apiReady() && !note, note, bad, items: items.map((i) => ({ ...i, category: guessCategory(i.title || ''), exists: have.has(i.asin) })) });
  }));

  app.post('/api/admin/amazon/search', ...A, wrap(async (req, res) => {
    if (!apiReady()) return res.status(400).json({ error: 'Search needs Product Advertising API keys (Admin > Settings > Amazon affiliate).' });
    const items = await searchItems(clean(req.body.keywords, 120), Number(req.body.page) || 1);
    const have = new Set((items.length ? await db.prepare("SELECT source_id FROM listings WHERE source='amazon' AND source_id IN (?)").all(items.map((i) => i.asin)) : []).map((r) => r.source_id));
    res.json({ items: items.map((i) => ({ ...i, category: guessCategory(i.title), exists: have.has(i.asin) })) });
  }));

  // Add the chosen items as ads. Prices and pictures are taken from Amazon again here, never from what the browser sent.
  app.post('/api/admin/amazon/add', ...A, wrap(async (req, res) => {
    if (!tag()) return res.status(400).json({ error: 'Save your Amazon Associates tag first.' });
    const wanted = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 50)
      .map((i) => ({ asin: String(i.asin || '').toUpperCase(), title: clean(i.title, 150), description: clean(i.description, 900), category: clean(i.category, 60) || 'Others' }))
      .filter((i) => /^[A-Z0-9]{10}$/.test(i.asin));
    if (!wanted.length) return res.status(400).json({ error: 'Choose at least one product.' });
    const cats = new Set((await db.prepare('SELECT name FROM categories WHERE active=1').all()).map((c) => c.name));
    const live = apiReady() ? new Map((await getItems(wanted.map((w) => w.asin)).catch(() => [])).map((i) => [i.asin, i])) : new Map();
    const added = [], skipped = [];
    for (const w of wanted) {
      if (await db.prepare("SELECT 1 x FROM listings WHERE source='amazon' AND source_id=?").get(w.asin)) { skipped.push({ asin: w.asin, why: 'already added' }); continue; }
      const it = live.get(w.asin) || {}, title = w.title || it.title;
      if (!title) { skipped.push({ asin: w.asin, why: 'no title' }); continue; }
      const category = cats.has(w.category) ? w.category : 'Others';
      const image = it.image || await addMedia('image/svg+xml', Buffer.from(pictureSvg(title, category, 0)));
      const id = (await db.prepare(`INSERT INTO listings (user_id,shop_id,title,description,price,category,city,phone,image,images,buy_url,status,source,source_id,price_updated_at)
        VALUES (?,NULL,?,?,?,?,?,'',?,?,?,'active','amazon',?,${it.price ? 'NOW()' : 'NULL'})`)
        .run(req.user.id, title, w.description || it.description || '', it.price || 0, category, ONLINE_CITY, image, JSON.stringify([image]), affiliateUrl(w.asin), w.asin)).lastInsertRowid;
      added.push({ id, asin: w.asin, title });
    }
    res.json({ added, skipped });
  }));

  app.post('/api/admin/amazon/refresh', ...A, wrap(async (_req, res) => res.json({ refreshed: await refreshPrices(200) })));
}
