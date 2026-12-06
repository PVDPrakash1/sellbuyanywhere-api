// Promo videos for shop owners on the top plan. Gemini Flash writes the script; the video is then made either
//  - "slideshow": in the owner's browser from the shop's own photos + the Gemini script (free, instant), or
//  - "veo": Google's Veo model through the same Gemini API key (real AI footage, 8 seconds, billed by Google, takes a few minutes).
// (Gemini Flash itself only produces text and images; video generation is a separate Google model, Veo.)
import multer from 'multer';
import { db, getSetting, addMedia, removeMedia } from './db.js';
import { geminiOnly, parseJson } from './ai.js';
import { auth, clean, limiter, safeApp, siteUrl } from './util.js';
import { adPath } from './product.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const PLAN_NAMES = { basic: 'Basic', ai: 'AI', store: 'Full store' };
const POLL = Number(process.env.VEO_POLL_MS) || 10000;     // how often to ask Google whether the video is ready
const MAX_VIDEO = 15 * 1024 * 1024;                       // photos and videos live in MySQL (MEDIUMBLOB is 16 MB)
const videoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_VIDEO }, fileFilter: (_r, f, cb) => cb(null, /^video\/(webm|mp4)/.test(f.mimetype)) });

export const videoReady = () => !!getSetting('gemini_api_key');
export const videoPlan = () => getSetting('video_plan') || 'store';
export const canVideoShop = (user, shop) => !!(user && shop && videoReady() && shop.user_id === user.id && shop.status === 'active' && shop.plan === videoPlan());
export async function canVideoListing(user, l) {
  if (!user || !l || !videoReady()) return false;
  const shop = l.shop_id ? await db.prepare('SELECT user_id FROM shops WHERE id=?').get(l.shop_id) : null;
  if (l.user_id !== user.id && shop?.user_id !== user.id) return false;                 // only the owner's own shop products and ads
  return !!(await db.prepare("SELECT 1 x FROM shops WHERE user_id=? AND status='active' AND plan=? LIMIT 1").get(user.id, videoPlan()));
}

const imgsOf = (row) => { let a = []; try { a = JSON.parse(row.images || '[]'); } catch { /* ignore */ } return a.length ? a : row.image ? [row.image] : []; };

// ---- Script (Gemini Flash) ----
async function writeScript({ shop, items, lang }) {
  const facts = { business: shop ? { name: shop.name, city: shop.city, about: shop.description, address: shop.address } : null,
    products: items.map((i) => ({ title: i.title, price_in_rupees: Number(i.price), category: i.category, about: String(i.description || '').slice(0, 200) })) };
  const language = lang === 'te' ? 'Telugu (Telugu script)' : 'English';
  const text = await geminiOnly({ maxTokens: 900,
    system: 'You write short promo video scripts for small Indian businesses selling on a local marketplace. Use ONLY the facts given: never invent prices, discounts, offers, awards, years in business or contact details. ' +
      `Reply with ONLY JSON: {"title":"short headline","scenes":[{"caption":"max 8 words"}, 3 to 5 scenes],"cta":"short call to action","caption":"2 friendly sentences for a social media post","hashtags":["#tag", up to 6],"veo_prompt":"English visual description of an 8 second vertical advert showing the business or product; no on-screen text, no real brand logos, no people's faces in close-up"}. Everything except veo_prompt must be in ${language}.`,
    prompt: JSON.stringify(facts) });
  const j = parseJson(text);
  const s = (v, n) => clean(typeof v === 'string' ? v : '', n);
  const name = shop?.name || items[0]?.title || 'Our shop';
  const scenes = (Array.isArray(j?.scenes) ? j.scenes : []).map((x) => ({ caption: s(x?.caption, 90) })).filter((x) => x.caption).slice(0, 5);
  if (!scenes.length) {                                                                      // model gave unusable output: build a plain script from the facts
    scenes.push({ caption: name });
    for (const i of items.slice(0, 3)) scenes.push({ caption: `${i.title}${Number(i.price) ? ` - ₹${Number(i.price).toLocaleString('en-IN')}` : ''}` });
    if (shop?.city) scenes.push({ caption: shop.city });
  }
  return { title: s(j?.title, 80) || name, scenes, cta: s(j?.cta, 60) || (lang === 'te' ? 'ఇప్పుడే సందర్శించండి' : 'Visit us today'),
    caption: s(j?.caption, 300) || `${name} on ${getSetting('site_name')}`,
    hashtags: (Array.isArray(j?.hashtags) ? j.hashtags : []).map((h) => s(h, 30)).filter((h) => /^#\S+$/.test(h)).slice(0, 6),
    veo_prompt: s(j?.veo_prompt, 700) || `A vertical 8 second advert for ${name}, a local business in ${shop?.city || 'India'}, warm natural light, smooth camera movement, no text.` };
}

// ---- Veo (real AI footage) ----
const fail = (id, msg) => db.prepare("UPDATE videos SET status='failed', error=?, updated_at=NOW() WHERE id=? AND status<>'done'").run(clean(msg, 380), id).catch(() => {});
async function startVeo(id, script) {
  const key = getSetting('gemini_api_key'), model = getSetting('veo_model') || 'veo-3.1-generate-preview';
  const call = (withParams) => fetch(`${BASE}/models/${model}:predictLongRunning`, { method: 'POST', signal: AbortSignal.timeout(30000), headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ instances: [{ prompt: script.veo_prompt }], ...(withParams ? { parameters: { aspectRatio: '9:16' } } : {}) }) });
  let r = await call(true), j = await r.json().catch(() => ({}));
  if (r.status === 400) { r = await call(false); j = await r.json().catch(() => ({})); }         // some models reject the portrait option: retry with defaults
  if (!r.ok || !j.name) throw new Error(j.error?.message || `Google rejected the video request (${r.status}).`);
  await db.prepare("UPDATE videos SET status='rendering', veo_op=?, updated_at=NOW() WHERE id=?").run(j.name, id);
  pollVeo(id, j.name);
}
function pollVeo(id, op, tries = 0) {
  setTimeout(async () => {
    const key = getSetting('gemini_api_key');
    try {
      const j = await (await fetch(`${BASE}/${op}`, { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(30000) })).json();
      if (!j.done) return tries >= 60 ? fail(id, 'Google took too long to make the video. Please try again.') : pollVeo(id, op, tries + 1);
      if (j.error) return fail(id, j.error.message || 'Google could not make this video.');
      const gen = j.response?.generateVideoResponse;
      const uri = gen?.generatedSamples?.[0]?.video?.uri;
      if (!uri) return fail(id, gen?.raiMediaFilteredReasons?.[0] || 'Google did not return a video (the request may have been filtered). Try again.');
      const dl = await fetch(uri, { headers: { 'x-goog-api-key': key }, redirect: 'follow', signal: AbortSignal.timeout(120000) });
      const buf = Buffer.from(await dl.arrayBuffer());
      if (!dl.ok) return fail(id, `Could not download the video (${dl.status}).`);
      if (buf.length > MAX_VIDEO) return fail(id, 'The generated video is too large to store (15 MB limit).');
      const url = await addMedia('video/mp4', buf);
      await db.prepare("UPDATE videos SET status='done', media_url=?, error=NULL, updated_at=NOW() WHERE id=?").run(url, id);
    } catch (e) { fail(id, e.message); }
  }, tries === 0 ? POLL / 2 : POLL);
}
export async function resumeVideoJobs() {                      // after a restart, keep waiting for Veo jobs that were still running
  for (const v of await db.prepare("SELECT id, veo_op, updated_at > (NOW() - INTERVAL 1 HOUR) AS fresh FROM videos WHERE status='rendering'").all()) {
    if (v.veo_op && v.fresh) pollVeo(v.id, v.veo_op); else await fail(v.id, 'The server restarted while this video was being made. Please try again.');
  }
}

const parse = (v) => { let s = {}; try { s = JSON.parse(v.script || '{}'); } catch { /* ignore */ } return s; };
const view = (v) => { const s = parse(v); return { id: v.id, kind: v.kind, status: v.status, mode: v.mode, media_url: v.media_url, error: v.error, script: s, images: s.images || [], ctx: s.ctx || {}, created_at: v.created_at }; };

export function registerVideo(appRaw) {
  const app = safeApp(appRaw);
  const mine = async (req) => db.prepare('SELECT * FROM videos WHERE id=? AND user_id=?').get(req.params.id, req.user.id);

  app.post('/api/videos', limiter(20), auth, async (req, res) => {
    if (!videoReady()) return res.status(503).json({ error: 'Promo videos need a Gemini API key. Please ask the site admin to add it in Settings.' });
    const kind = req.body.kind === 'listing' ? 'listing' : 'shop', id = Number(req.body.id), lang = req.body.lang === 'te' ? 'te' : 'en';
    let shop = null, items = [], listing = null;
    if (kind === 'shop') {
      shop = await db.prepare('SELECT * FROM shops WHERE id=?').get(id);
      if (!shop || shop.user_id !== req.user.id) return res.status(403).json({ error: 'You can only make videos for your own shop.' });
      if (!canVideoShop(req.user, shop)) return res.status(403).json({ error: `Promo videos are included in the ${PLAN_NAMES[videoPlan()]} plan (₹${getSetting(`plan_${videoPlan()}_price`)}).` });
      items = await db.prepare("SELECT title, description, price, category, image, images FROM listings WHERE shop_id=? AND status='active' ORDER BY id DESC LIMIT 5").all(shop.id);
    } else {
      listing = await db.prepare("SELECT * FROM listings WHERE id=? AND status='active'").get(id);
      if (!listing || !(await canVideoListing(req.user, listing))) return res.status(403).json({ error: `Promo videos are only for your own products and ads, on the ${PLAN_NAMES[videoPlan()]} plan.` });
      shop = listing.shop_id ? await db.prepare('SELECT * FROM shops WHERE id=?').get(listing.shop_id) : await db.prepare("SELECT * FROM shops WHERE user_id=? AND status='active' AND plan=? LIMIT 1").get(req.user.id, videoPlan());
      items = [listing];
    }
    const limit = Number(getSetting('video_daily_limit')) || 3;
    if ((await db.prepare("SELECT COUNT(*) n FROM videos WHERE user_id=? AND created_at >= (NOW() - INTERVAL 1 DAY)").get(req.user.id)).n >= limit)
      return res.status(429).json({ error: `You can make ${limit} promo videos a day. Try again tomorrow.` });

    let script;
    try { script = await writeScript({ shop, items, lang }); }
    catch (e) { console.error('Promo script failed:', e.message); return res.status(502).json({ error: 'The AI could not write the script right now. Please try again in a moment.' }); }
    const images = [...new Set([...(kind === 'shop' ? [shop?.photo] : []), ...items.flatMap(imgsOf), ...(kind === 'listing' ? [shop?.photo] : [])].filter(Boolean))].slice(0, 6);
    const path = kind === 'shop' ? `/shops/${shop.slug}` : adPath(listing);
    const ctx = { name: shop?.name || items[0]?.title, city: shop?.city || listing?.city || '', price: kind === 'listing' ? Number(listing.price) : null, title: kind === 'listing' ? listing.title : null,
      site: getSetting('site_name'), url: `${siteUrl()}${path}`, path, brand: new URL(siteUrl()).host + path };
    const mode = getSetting('video_mode') === 'veo' ? 'veo' : 'slideshow';
    const vid = (await db.prepare('INSERT INTO videos (user_id, shop_id, listing_id, kind, status, mode, script) VALUES (?,?,?,?,?,?,?)')
      .run(req.user.id, shop?.id || null, listing?.id || null, kind, mode === 'veo' ? 'rendering' : 'script', mode, JSON.stringify({ ...script, images, ctx }))).lastInsertRowid;
    if (mode === 'veo') startVeo(vid, script).catch((e) => fail(vid, e.message));
    res.status(201).json(view(await db.prepare('SELECT * FROM videos WHERE id=?').get(vid)));
  });

  app.get('/api/videos/mine', auth, async (req, res) => {
    const rows = await db.prepare("SELECT * FROM videos WHERE user_id=? AND status='done' AND (?=0 OR shop_id=?) AND (?=0 OR listing_id=?) ORDER BY id DESC LIMIT 6")
      .all(req.user.id, Number(req.query.shop) || 0, Number(req.query.shop) || 0, Number(req.query.listing) || 0, Number(req.query.listing) || 0);
    res.json(rows.map(view));
  });
  app.get('/api/videos/:id/public', async (req, res) => {
    const v = await db.prepare("SELECT * FROM videos WHERE id=? AND status='done'").get(req.params.id);
    if (!v) return res.status(404).json({ error: 'Video not found.' });
    const s = parse(v);
    res.json({ id: v.id, video: v.media_url, title: s.title, caption: s.caption, hashtags: s.hashtags || [], ctx: s.ctx || {} });
  });
  app.get('/api/videos/:id', auth, async (req, res) => { const v = await mine(req); v ? res.json(view(v)) : res.status(404).json({ error: 'Video not found.' }); });
  // The browser renders the photo slideshow and uploads the finished file here (also used if the Veo attempt failed)
  app.post('/api/videos/:id/file', limiter(20), auth, videoUpload.single('video'), async (req, res) => {
    const v = await mine(req);
    if (!v) return res.status(404).json({ error: 'Video not found.' });
    if (!req.file) return res.status(400).json({ error: 'Choose a video file (WebM or MP4, up to 15 MB).' });
    if (v.media_url) await removeMedia([v.media_url]);
    const url = await addMedia(req.file.mimetype.split(';')[0], req.file.buffer);
    await db.prepare("UPDATE videos SET status='done', mode='slideshow', media_url=?, error=NULL, updated_at=NOW() WHERE id=?").run(url, v.id);
    res.json(view(await db.prepare('SELECT * FROM videos WHERE id=?').get(v.id)));
  });
  app.delete('/api/videos/:id', auth, async (req, res) => {
    const v = await mine(req);
    if (!v) return res.status(404).json({ error: 'Video not found.' });
    if (v.media_url) await removeMedia([v.media_url]);
    await db.prepare('DELETE FROM videos WHERE id=?').run(v.id);
    res.json({ ok: true });
  });
}
