// Amazon affiliate products: paste links/ASINs or search, then add them as ads whose "Buy on Amazon" link carries your Associates tag.
// With Product Advertising API keys (Admin > Settings > Amazon affiliate) the title, picture and price come from Amazon and prices are
// refreshed every hour for items older than 23 h. Amazon only allows showing prices that came from its API within the last 24 hours,
// so without API keys the price is left at 0 and the site shows "See price on Amazon" instead.
import crypto from 'crypto';
import { db, getSetting, addMedia } from './db.js';
import { clean, wrap, adminOnly, safeApp, auth, limiter } from './util.js';
import { pictureSvg } from './seed-data.js';

const MARKETS = { 'www.amazon.in': ['webservices.amazon.in', 'eu-west-1'], 'www.amazon.com': ['webservices.amazon.com', 'us-east-1'], 'www.amazon.co.uk': ['webservices.amazon.co.uk', 'eu-west-1'] };
const AMAZON_HOST = /^https?:\/\/([\w-]+\.)*(amazon\.[a-z.]{2,6}|amzn\.(to|in|eu|asia)|a\.co)(\/|$|\?)/i;
const SHORT_HOST = /^https?:\/\/(amzn\.(to|in|eu|asia)|a\.co)\//i;
export const ONLINE_CITY = 'All India';

const market = () => (MARKETS[getSetting('amazon_marketplace')] ? getSetting('amazon_marketplace') : 'www.amazon.in');
const tag = () => clean(getSetting('amazon_tag'), 60);
export const apiReady = () => !!(tag() && getSetting('amazon_access_key') && getSetting('amazon_secret_key'));
export const isAmazonUrl = (u) => AMAZON_HOST.test(String(u || ''));
export const affiliateUrl = (asin, t = tag()) => `https://${market()}/dp/${asin}${t ? `?tag=${encodeURIComponent(t)}` : ''}`;
const TAG_RE = /^[A-Za-z0-9_.-]{2,60}$/;
export const validTag = (t) => (TAG_RE.test(String(t || '').trim()) ? String(t).trim() : '');

// Put your tag on any Amazon link (manual Buy links in admin too); other links are returned unchanged
export function tagUrl(url) {
  if (!isAmazonUrl(url) || !tag() || SHORT_HOST.test(url)) return url;
  try { const u = new URL(url); u.searchParams.set('tag', tag()); return u.toString(); } catch { return url; }
}

// ASIN, final link and Associates tag from a product link, a short amzn.to link or a bare ASIN.
// Short links are followed by reading their redirect headers only (the Amazon page itself is never downloaded).
export async function parseLink(text) {
  let s = String(text || '').trim();
  if (/^[A-Z0-9]{10}$/i.test(s)) return { asin: s.toUpperCase(), url: '', tag: '' };
  for (let hop = 0; hop < 4 && SHORT_HOST.test(s); hop++) {
    try {
      const r = await fetch(s, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
      const loc = r.headers.get('location');
      if (!loc) break;
      s = new URL(loc, s).toString();
    } catch { return null; }
  }
  if (!isAmazonUrl(s)) return null;
  const m = s.match(/\/(?:dp|gp\/product|gp\/aw\/d|product|o\/ASIN)\/([A-Z0-9]{10})(?=[/?#]|$)/i);
  if (!m) return null;
  let t = ''; try { t = validTag(new URL(s).searchParams.get('tag')); } catch { /* no tag */ }
  return { asin: m[1].toUpperCase(), url: s, tag: t };
}
export async function asinOf(text) { return (await parseLink(text))?.asin || null; }

// Product name from the words Amazon puts in its links: amazon.in/Samsung-Galaxy-M35-Moonlight-Blue/dp/B0D...
export function titleFromUrl(u) {
  try {
    const parts = new URL(u).pathname.split('/').filter(Boolean), i = parts.findIndex((x) => /^(dp|gp)$/i.test(x));
    const seg = i > 0 ? decodeURIComponent(parts[i - 1]) : '';
    if (!seg || /^(dp|gp|product|d)$/i.test(seg) || !/[a-z]/i.test(seg)) return '';
    return clean(seg.replace(/[-_]+/g, ' ').replace(/\s+/g, ' '), 150);
  } catch { return ''; }
}

// Product picture through Amazon's official Associates image link (used when there are no Product API keys)
const WIDGET = { 'www.amazon.in': ['ws-in', 'IN'], 'www.amazon.com': ['ws-na', 'US'], 'www.amazon.co.uk': ['ws-eu', 'GB'] };
export const AMAZON_IMG = /^https:\/\/(m\.media-amazon\.com|images-[a-z]{2}\.ssl-images-amazon\.com|images\.amazon\.com)\//i;
export async function widgetImage(asin, t) {
  const [host, mp] = WIDGET[market()];
  const url = `https://${host}.amazon-adsystem.com/widgets/q?_encoding=UTF8&ASIN=${asin}&Format=_SL500_&ID=AsinImage&MarketPlace=${mp}&ServiceVersion=20070822&WS=1${t ? `&tag=${encodeURIComponent(t)}` : ''}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const size = (await r.arrayBuffer()).byteLength;                          // a missing picture comes back as a tiny 1×1 GIF
    return r.ok && /^image\/(jpeg|png|webp)/.test(r.headers.get('content-type') || '') && size > 2000 && AMAZON_IMG.test(r.url) ? r.url : '';
  } catch { return ''; }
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
const GUESS = [[/phone|mobile|galaxy|iphone|redmi|oneplus|realme|vivo|oppo|iqoo|poco|pixel|ipad|macbook|laptop|earbud|headphone|speaker|charger|power ?bank|tv|television|camera|tablet|monitor|keyboard|mouse|router|smart ?watch/i, 'Electronics'],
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
    const have = new Set((asins.length ? await db.prepare("SELECT source_id FROM listings WHERE source='amazon' AND shop_id IS NULL AND source_id IN (?)").all(asins) : []).map((r) => r.source_id));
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
    const have = new Set((items.length ? await db.prepare("SELECT source_id FROM listings WHERE source='amazon' AND shop_id IS NULL AND source_id IN (?)").all(items.map((i) => i.asin)) : []).map((r) => r.source_id));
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
      if (await db.prepare("SELECT 1 x FROM listings WHERE source='amazon' AND shop_id IS NULL AND source_id=?").get(w.asin)) { skipped.push({ asin: w.asin, why: 'already added' }); continue; }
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

  // ---------- Shop owners: paste Amazon affiliate links, the products are fetched and added to their shop ----------
  // The "Buy on Amazon" link carries the tag from the pasted link, else the shop's saved tag, else the site's tag.
  const shopOn = () => getSetting('shop_amazon_enabled') !== '0';
  const maxPerShop = () => Math.max(1, Number(getSetting('shop_amazon_max')) || 300);
  const myShop = (req, id) => db.prepare("SELECT id, name, city, amazon_tag FROM shops WHERE id=? AND user_id=? AND status='active'").get(Number(id) || 0, req.user.id);
  const countIn = async (shopId) => Number((await db.prepare("SELECT COUNT(*) n FROM listings WHERE source='amazon' AND shop_id=?").get(shopId)).n);
  const gate = async (req, res, id) => {
    if (!shopOn()) { res.status(403).json({ error: 'Adding Amazon products is switched off on this site.' }); return null; }
    const s = await myShop(req, id);
    if (!s) res.status(404).json({ error: 'Shop not found, or it is not active yet.' });
    return s;
  };

  app.get('/api/shop-amazon/:shopId', auth, wrap(async (req, res) => {
    const s = await gate(req, res, req.params.shopId); if (!s) return;
    res.json({ tag: s.amazon_tag, site_tag: !!tag(), api: apiReady(), count: await countIn(s.id), max: maxPerShop(), marketplace: market() });
  }));
  app.put('/api/shop-amazon/:shopId/tag', auth, wrap(async (req, res) => {
    const s = await gate(req, res, req.params.shopId); if (!s) return;
    const t = String(req.body.tag || '').trim();
    if (t && !validTag(t)) return res.status(400).json({ error: 'That does not look like an Associates tag. It is usually like yourname-21.' });
    await db.prepare('UPDATE shops SET amazon_tag=? WHERE id=?').run(validTag(t), s.id);
    res.json({ ok: true, tag: validTag(t) });
  }));

  app.post('/api/shop-amazon/:shopId/lookup', auth, limiter(40), wrap(async (req, res) => {
    const s = await gate(req, res, req.params.shopId); if (!s) return;
    const lines = String(req.body.text || '').split(/[\s,]+/).filter(Boolean).slice(0, 20), bad = [], found = [];
    for (const l of lines) {
      const p = await parseLink(l);
      if (!p) bad.push(l.slice(0, 80));
      else if (!found.some((f) => f.asin === p.asin)) found.push(p);
    }
    if (!found.length) return res.status(400).json({ error: bad.length ? 'These are not Amazon product links. Open the product on Amazon and copy its link (or use SiteStripe → Text link).' : 'Paste at least one Amazon product link.', bad });
    const have = new Set((await db.prepare("SELECT source_id FROM listings WHERE source='amazon' AND shop_id=? AND source_id IN (?)").all(s.id, found.map((f) => f.asin))).map((r) => r.source_id));
    let live = new Map(), note = '';
    if (apiReady()) { try { live = new Map((await getItems(found.map((f) => f.asin))).map((i) => [i.asin, i])); } catch (e) { note = 'Amazon did not send the product details right now, so names come from the links. Check them before adding.'; } }
    const items = await Promise.all(found.map(async (f) => {
      const t = f.tag || s.amazon_tag || tag(), it = live.get(f.asin);
      return { asin: f.asin, tag: t, url: affiliateUrl(f.asin, t), exists: have.has(f.asin),
        title: it?.title || titleFromUrl(f.url), description: it?.description || '', price: it?.price || 0,
        image: it?.image || (have.has(f.asin) ? '' : await widgetImage(f.asin, t)), category: guessCategory(it?.title || titleFromUrl(f.url)) };
    }));
    res.json({ items, bad, api: apiReady(), note, left: Math.max(0, maxPerShop() - await countIn(s.id)) });
  }));

  app.post('/api/shop-amazon/:shopId/add', auth, limiter(40), wrap(async (req, res) => {
    const s = await gate(req, res, req.params.shopId); if (!s) return;
    const wanted = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 20)
      .map((i) => ({ asin: String(i.asin || '').toUpperCase(), title: clean(i.title, 150), description: clean(i.description, 900), category: clean(i.category, 60),
        tag: validTag(i.tag), image: AMAZON_IMG.test(String(i.image || '')) ? String(i.image).slice(0, 255) : '' }))
      .filter((i) => /^[A-Z0-9]{10}$/.test(i.asin));
    if (!wanted.length) return res.status(400).json({ error: 'Choose at least one product.' });
    let left = maxPerShop() - await countIn(s.id);
    if (left <= 0) return res.status(400).json({ error: `Your shop already has ${maxPerShop()} Amazon products, the most allowed.` });
    const cats = new Set((await db.prepare('SELECT name FROM categories WHERE active=1').all()).map((c) => c.name));
    const live = apiReady() ? new Map((await getItems(wanted.map((w) => w.asin)).catch(() => [])).map((i) => [i.asin, i])) : new Map();
    const added = [], skipped = [];
    for (const w of wanted) {
      if (left <= 0) { skipped.push({ asin: w.asin, why: 'shop limit reached' }); continue; }
      if (await db.prepare("SELECT 1 x FROM listings WHERE source='amazon' AND shop_id=? AND source_id=?").get(s.id, w.asin)) { skipped.push({ asin: w.asin, why: 'already in your shop' }); continue; }
      const it = live.get(w.asin) || {}, title = w.title || it.title;
      if (!title) { skipped.push({ asin: w.asin, why: 'type a product name' }); continue; }
      const category = cats.has(w.category) ? w.category : guessCategory(title);
      const t = w.tag || s.amazon_tag || tag();
      const image = it.image || w.image || await addMedia('image/svg+xml', Buffer.from(pictureSvg(title, category, 0)));
      const id = (await db.prepare(`INSERT INTO listings (user_id,shop_id,title,description,price,category,city,phone,image,images,buy_url,status,source,source_id,price_updated_at)
        VALUES (?,?,?,?,?,?,?,'',?,?,?,'active','amazon',?,${it.price ? 'NOW()' : 'NULL'})`)
        .run(req.user.id, s.id, title, w.description || it.description || '', it.price || 0, category, ONLINE_CITY, image, JSON.stringify([image]), affiliateUrl(w.asin, t), w.asin)).lastInsertRowid;
      added.push({ id, asin: w.asin, title }); left--;
    }
    res.json({ added, skipped });
  }));
}
