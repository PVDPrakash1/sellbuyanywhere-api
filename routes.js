// Public and signed-in user API: auth, listings (ads), shops, search, AI helpers, payments, pages, contact.
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import { db, getSetting, resolvePage, uniqueSlug } from './db.js';
import { canVideoListing, canVideoShop, videoPlan, videoReady } from './video.js';
import { JWT_SECRET } from './config.js';
import { aiEnabled, aiParseSearch, aiSuggestions, aiToEnglish, aiImageToQuery, aiDescribe, aiModerate, aiAsk, aiAssistant, aiShopIntake } from './ai.js';
import { removeMedia, saveImages, safeApp, wrap, clean, normalizePhone, limiter, sendMail, randomPassword, siteUrl, isEmail, auth, optAuth, signToken, upload, memUpload } from './util.js';
import { voiceReady } from './voice.js';
import { buyInfo, orderPaid, orderRef } from './orders.js';
import { notify, notifyUser } from './whatsapp.js';
import { activateMembership, contactOk, isMember, memberPrice, memberDays } from './membership.js';
import { adPath, cleanAttrs, cleanOptions, cleanStock, cleanUnit, parseList, unitLabel } from './product.js';
import { SHIP_MODES } from './delivery.js';
import rateLimit from 'express-rate-limit';

// Ads posted without signing in are managed with a private key in their link (/ad-name-12?k=...), sent to the poster
export const adKey = (id) => crypto.createHmac('sha256', JWT_SECRET).update(`ad.${id}`).digest('base64url').slice(0, 22);
const keyOk = (id, k) => typeof k === 'string' && k.length === 22 && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(adKey(id)));
const keyOf = (req) => String(req.query.k || req.body?.k || '');
// Guests: at most 8 ads an hour from one connection (signed-in users have their own daily limit)
const guestLimit = rateLimit({ windowMs: 3600 * 1000, max: 8, skipFailedRequests: true, standardHeaders: true, legacyHeaders: false, skip: (req) => !!req.user,
  message: { error: 'Too many ads from this connection. Try again in an hour, or sign in.' } });

export const PLAN_LABELS = { basic: 'Basic shop', ai: 'Shop + AI chat and recommendations', store: 'Full e-commerce + AI' };
const regularPrice = (k) => Number(getSetting(`plan_${k}_price`)) || 0;
const promoOn = () => getSetting('promo_active') === 'yes' && Number(getSetting('promo_shop_price')) > 0;
// Basic shop price shown on the banner (Rs 100). Razorpay's minimum order is Rs 1.
export const planPrice = (k) => (k === 'basic' && promoOn() ? Math.max(1, Math.round(Number(getSetting('promo_shop_price')))) : regularPrice(k));
const premium = () => ({ price: Number(getSetting('premium_price')) || 50, days: Number(getSetting('premium_days')) || 7 });

let rz = null, rzKey = '';
export function razorpay() {
  const id = getSetting('razorpay_key_id'), sec = getSetting('razorpay_key_secret');
  if (!id || !sec) return null;
  if (!rz || rzKey !== id + sec) { rz = new Razorpay({ key_id: id, key_secret: sec }); rzKey = id + sec; }
  return rz;
}
export async function createOrder(kind, rupees, meta, userId = null) {
  const r = razorpay();
  if (!r) { const e = new Error('Payments are not configured yet.'); e.status = 503; throw e; }
  const o = await r.orders.create({ amount: rupees * 100, currency: 'INR', receipt: `${kind}_${Date.now()}` });
  (await db.prepare('INSERT INTO payments (kind, order_id, user_id, amount, meta) VALUES (?,?,?,?,?)').run(kind, o.id, userId, rupees, JSON.stringify(meta)));
  return { orderId: o.id, amount: o.amount, keyId: getSetting('razorpay_key_id') };
}

const MAXIMG = 6;
const imagesOf = (row) => { let a = []; try { a = JSON.parse(row.images || '[]'); } catch { /* ignore */ } return a.length ? a : row.image ? [row.image] : []; };
const pubRow = ({ images, options, attrs, ...r }) => ({ ...r, image_count: imagesOf({ images, image: r.image }).length, has_options: parseList(options).length > 0, unit_label: unitLabel(r) });
const rmFiles = (list) => removeMedia(list);
const LSEL = `SELECT l.images,l.buy_url,l.id,l.title,l.description,l.price,l.category,l.city,l.image,l.shop_id,l.user_id,l.status,l.views,l.created_at,l.featured_until,
  l.source,l.price_updated_at,l.stock,l.unit,l.unit_qty,l.options,l.attrs,l.ship_mode,l.ship_fee,l.ship_kg,COALESCE(l.price_updated_at > (NOW() - INTERVAL 24 HOUR), 0) AS price_fresh,
  COALESCE(l.featured_until > NOW(), 0) AS featured, l.guest_name, s.name AS shop_name FROM listings l LEFT JOIN shops s ON s.id = l.shop_id`;

async function findListings({ q = '', terms = [], city = '', category = '', shop = '', minPrice = null, maxPrice = null, limit = 24, offset = 0 }) {
  const w = ["l.status = 'active'"], a = [];
  if (city) { w.push("(l.city = ? OR l.source = 'amazon')"); a.push(city); }      // Amazon products ship everywhere, so they show in every city
  if (category) { w.push('l.category = ?'); a.push(category); }
  if (shop) { w.push('l.shop_id = ?'); a.push(Number(shop)); }
  if (minPrice !== null) { w.push('l.price >= ?'); a.push(minPrice); }
  if (maxPrice !== null) { w.push('l.price <= ?'); a.push(maxPrice); }
  const all = [q, ...terms].filter(Boolean);
  if (all.length) { w.push('(' + all.map(() => '(l.title LIKE ? OR l.description LIKE ? OR l.category LIKE ? OR s.name LIKE ?)').join(' OR ') + ')');
    all.forEach((t) => a.push(`%${t}%`, `%${t}%`, `%${t}%`, `%${t}%`)); }
  const where = w.join(' AND ');
  const total = (await db.prepare(`SELECT COUNT(*) n FROM listings l LEFT JOIN shops s ON s.id = l.shop_id WHERE ${where}`).get(...a)).n;
  const items = (await db.prepare(`${LSEL} WHERE ${where} ORDER BY featured DESC, l.id DESC LIMIT ? OFFSET ?`).all(...a, limit, offset)).map(pubRow);
  return { items, total };
}

export async function fulfill(p, paymentId) {
  const meta = JSON.parse(p.meta || '{}');
  // Only the first caller (browser, or the background payment check) does the work
  const won = (await db.prepare("UPDATE payments SET status='paid', payment_id=? WHERE order_id=? AND status<>'paid'").run(paymentId, p.order_id)).changes;
  if (!won) return p.kind === 'order' ? orderRef(meta) : { kind: p.kind };
  if (p.kind === 'order') return orderPaid(meta, paymentId);
  if (p.kind === 'membership') return activateMembership(meta.userId);
  if (p.kind === 'featured') {
    const { days } = premium();
    (await db.prepare('UPDATE listings SET featured_until = DATE_ADD(CASE WHEN featured_until > NOW() THEN featured_until ELSE NOW() END, INTERVAL ? DAY) WHERE id = ?')
      .run(days, meta.listingId));
    return { kind: 'featured', listingId: meta.listingId };
  }
  let userId = meta.userId || (await db.prepare('SELECT id FROM users WHERE email = ?').get(meta.email))?.id;
  let generated = null;
  if (!userId) {                                   // new owner: use the password they chose; (older orders without one get a random password by email)
    let hash = meta.pwHash;
    if (!hash) { generated = randomPassword(); hash = bcrypt.hashSync(generated, 10); }
    userId = (await db.prepare("INSERT INTO users (email,password_hash,role,name,phone) VALUES (?,?,'user',?,?)").run(meta.email, hash, meta.ownerName || '', meta.phone || '')).lastInsertRowid;
  }
  const slug = await uniqueSlug(meta.shopName);
  const shopId = (await db.prepare('INSERT INTO shops (user_id,name,city,phone,address,description,plan,photo,slug) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(userId, meta.shopName, meta.city, meta.phone, meta.address || '', meta.description || '', meta.plan, meta.photo || '', slug)).lastInsertRowid;
  if (meta.phone) await db.prepare("UPDATE users SET phone=? WHERE id=? AND phone=''").run(meta.phone, userId);
  notifyUser('shop', userId, { shop: meta.shopName, link: `${siteUrl()}/shops/${slug}`, refId: shopId }).catch(() => {});
  const site = getSetting('site_name');
  sendMail(meta.email, `Your ${site} shop is ready`, generated
    ? `Hi ${meta.ownerName || 'there'},\n\nYour shop "${meta.shopName}" is open on ${site}.\n\nSign in: ${siteUrl()}/login\nEmail: ${meta.email}\nPassword: ${generated}\n\nChange your password after signing in, then add your products.`
    : `Hi ${meta.ownerName || 'there'},\n\nYour shop "${meta.shopName}" is open on ${site}.\n\nSign in with ${meta.email} and the password you chose: ${siteUrl()}/login`);
  return { kind: 'shop', shopId };
}

export function registerRoutes(appRaw) {
  const app = safeApp(appRaw);
  const AMAZON = /^https?:\/\/([\w-]+\.)*(amazon\.[a-z.]{2,6}|amzn\.(to|in|eu|asia)|a\.co)(\/|$|\?)/i;
  const cleanUrl = (v) => { const s = clean(v, 600); return /^https?:\/\/[^\s]+$/i.test(s) ? s : ''; };

  const ai = limiter(40);
  const aiWrap = (fn) => wrap(async (req, res) => { try { await fn(req, res); } catch (e) { console.error('AI error:', e.message); if (!res.headersSent) res.status(502).json({ error: 'The AI service did not respond. Please try again in a moment.' }); } });
  const needAi = (res) => res.status(503).json({ error: 'AI is not set up yet.' });

  // ---------- Site info ----------
  app.get('/api/meta', async (_req, res) => res.json({
    version: 2,
    categories: (await db.prepare('SELECT name,name_te,icon FROM categories WHERE active=1 ORDER BY sort,id').all()),
    cities: (await db.prepare('SELECT name,name_te,state,lat,lng FROM cities WHERE active=1 ORDER BY sort,id').all()),
    plans: Object.keys(PLAN_LABELS).map((k) => ({ key: k, label: PLAN_LABELS[k], price: planPrice(k), original: planPrice(k) < regularPrice(k) ? regularPrice(k) : null })),
    promo: promoOn() ? { price: planPrice('basic'), original: regularPrice('basic'), title: getSetting('promo_title') } : null,
    premium: premium(),
    site: { name: getSetting('site_name'), email: getSetting('support_email'), phone: getSetting('support_phone'), address: getSetting('address') },
    aiEnabled: aiEnabled(),
    guestPosting: getSetting('guest_posting') !== '0',             // post ads without an account
    liveEnabled: !!getSetting('gemini_api_key'),              // in-app AI call assistant (Gemini Live)
    membership: { price: memberPrice(), days: memberDays() },
    callsEnabled: voiceReady(),                                 // phone calls through Exotel
    video: { enabled: videoReady(), plan: videoPlan(), mode: getSetting('video_mode') || 'slideshow' },
  }));
  // Nearest supported city to the visitor's coordinates (used to pre-select the city from their location)
  app.get('/api/geo/nearest', async (req, res) => {
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Send lat and lng.' });
    const rad = (x) => (x * Math.PI) / 180;
    let best = null;
    for (const c of (await db.prepare('SELECT name,lat,lng FROM cities WHERE active=1 AND lat IS NOT NULL AND lng IS NOT NULL').all())) {
      const dLa = rad(c.lat - lat), dLo = rad(c.lng - lng);
      const h = Math.sin(dLa / 2) ** 2 + Math.cos(rad(lat)) * Math.cos(rad(c.lat)) * Math.sin(dLo / 2) ** 2;
      const km = 12742 * Math.asin(Math.sqrt(h));
      if (!best || km < best.km) best = { city: c.name, km: Math.round(km) };
    }
    res.json(best && best.km <= 150 ? best : { city: null, nearest: best?.city || null, km: best?.km ?? null });
  });
  app.get('/api/pages/:slug', async (req, res) => {
    const p = await resolvePage(req.params.slug, req.query.lang);
    p ? res.json(p) : res.status(404).json({ error: 'Page not found.' });
  });
  app.get('/api/ads', async (req, res) => res.json((await db.prepare('SELECT id,slot,title,image,link FROM ads WHERE active=1 AND slot=? ORDER BY RAND() LIMIT 3').all(clean(req.query.slot, 40)))));
  app.post('/api/contact', limiter(10), async (req, res) => {
    const b = req.body;
    if (!clean(b.name) || !isEmail(clean(b.email)) || clean(b.message, 3000).length < 5) return res.status(400).json({ error: 'Add your name, a valid email and a message.' });
    (await db.prepare('INSERT INTO messages (name,email,phone,subject,message) VALUES (?,?,?,?,?)').run(clean(b.name), clean(b.email), clean(b.phone, 20), clean(b.subject, 150), clean(b.message, 3000)));
    sendMail(getSetting('support_email'), `New message: ${clean(b.subject, 100) || 'Contact form'}`, `From: ${clean(b.name)} <${clean(b.email)}> ${clean(b.phone, 20)}\n\n${clean(b.message, 3000)}`);
    res.json({ ok: true });
  });

  // ---------- Accounts ----------
  app.post('/api/auth/register', limiter(20), async (req, res) => {
    const email = clean(req.body.email, 120).toLowerCase(), pw = String(req.body.password || '');
    if (!isEmail(email) || pw.length < 6 || !clean(req.body.name)) return res.status(400).json({ error: 'Enter your name, a valid email and a password of at least 6 characters.' });
    if ((await db.prepare('SELECT 1 FROM users WHERE email=?').get(email))) return res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
    const phone = normalizePhone(req.body.phone) || '';
    const wa = req.body.wa_optin && phone ? 1 : 0;
    const id = (await db.prepare("INSERT INTO users (email,password_hash,role,name,phone,wa_optin,wa_optin_at) VALUES (?,?,'user',?,?,?,IF(?,NOW(),NULL))").run(email, bcrypt.hashSync(pw, 10), clean(req.body.name, 80), phone, wa, wa)).lastInsertRowid;
    notifyUser('welcome', id, {}).catch(() => {});
    res.status(201).json({ token: signToken({ id, email }), role: 'user' });
  });
  // Welcome popup: name + mobile + email, no password typed. A unique password is generated, emailed, and the visitor is signed in.
  app.post('/api/auth/quick', limiter(10), async (req, res) => {
    const name = clean(req.body.name, 80), email = clean(req.body.email, 120).toLowerCase(), phone = normalizePhone(req.body.phone);
    const goal = req.body.goal === 'shop' ? 'shop' : 'ad';
    if (!name || !phone || !isEmail(email)) return res.status(400).json({ error: 'Enter your name, a 10-digit mobile number and a valid email.' });
    if (await db.prepare('SELECT 1 x FROM users WHERE email=?').get(email)) return res.status(409).json({ error: 'You already have an account with this email. Please sign in.', exists: true });
    let pw;
    do pw = randomPassword(); while (pw.length < 8 || !/\d/.test(pw));           // 8 characters with at least one digit
    const wa = req.body.wa_optin ? 1 : 0;                                         // only when the visitor ticked the box themselves
    const id = (await db.prepare("INSERT INTO users (email,password_hash,role,name,phone,wa_optin,wa_optin_at) VALUES (?,?,'user',?,?,?,IF(?,NOW(),NULL))").run(email, bcrypt.hashSync(pw, 10), name, phone, wa, wa)).lastInsertRowid;
    notifyUser('welcome', id, {}).catch(() => {});
    const site = getSetting('site_name'), next = goal === 'shop' ? '/open-shop' : '/post';
    sendMail(email, `Welcome to ${site}, ${name}!`, `Hi ${name},\n\nYour ${site} account is ready.\n\nEmail: ${email}\nMobile: ${phone}\nPassword: ${pw}\n\nSign in any time: ${siteUrl()}/login\n` +
      `${goal === 'shop' ? 'Open your shop' : 'Post your first ad'}: ${siteUrl()}${next}\n\nYou can change this password after signing in. If you did not sign up, reply to this email and we will remove the account.\n\nThanks,\n${site}`);
    res.status(201).json({ token: signToken({ id, email }), role: 'user', next });
  });
  app.post('/api/auth/login', limiter(30), async (req, res) => {
    const u = (await db.prepare('SELECT * FROM users WHERE email=?').get(clean(req.body.email, 120).toLowerCase()));
    if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) return res.status(401).json({ error: 'Email or password is incorrect.' });
    if (u.status === 'blocked') return res.status(403).json({ error: 'This account has been blocked. Contact support.' });
    res.json({ token: signToken(u), role: u.role });
  });
  app.post('/api/auth/forgot', limiter(10), async (req, res) => {
    const u = (await db.prepare('SELECT * FROM users WHERE email=?').get(clean(req.body.email, 120).toLowerCase()));
    if (u) {
      const token = jwt.sign({ id: u.id }, JWT_SECRET + u.password_hash, { expiresIn: '30m' });
      sendMail(u.email, 'Reset your password', `Open this link within 30 minutes to choose a new password:\n${siteUrl()}/reset?token=${token}\n\nIf you did not ask for this, ignore this email.`);
    }
    res.json({ ok: true });
  });
  app.post('/api/auth/reset', limiter(10), async (req, res) => {
    const pw = String(req.body.password || '');
    const d = jwt.decode(String(req.body.token || ''));
    const u = d && (await db.prepare('SELECT * FROM users WHERE id=?').get(d.id));
    try { if (!u || pw.length < 6) throw new Error(); jwt.verify(req.body.token, JWT_SECRET + u.password_hash); }
    catch { return res.status(400).json({ error: 'This reset link is invalid or has expired, or the password is too short.' }); }
    (await db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(pw, 10), u.id));
    res.json({ ok: true });
  });
  app.get('/api/me', auth, async (req, res) => {
    const { id, email, role, name, phone } = req.user;
    const o = await db.prepare('SELECT wa_optin, wa_updates, email_optout FROM users WHERE id=?').get(id);
    res.json({ id, email, role, name, phone, premium: isMember(req.user), premium_until: req.user.premium_until, wa_optin: !!o?.wa_optin, wa_updates: !!o?.wa_updates, email_offers: !o?.email_optout, shops: (await db.prepare('SELECT * FROM shops WHERE user_id=?').all(id)) });
  });
  app.patch('/api/me', auth, async (req, res) => {
    const phone = req.body.phone ? normalizePhone(req.body.phone) : '';
    if (req.body.phone && !phone) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number.' });
    (await db.prepare('UPDATE users SET name=?, phone=? WHERE id=?').run(clean(req.body.name, 80), phone, req.user.id));
    if (req.body.wa_optin !== undefined) {
      const wa = req.body.wa_optin && phone ? 1 : 0;
      (await db.prepare('UPDATE users SET wa_optin=?, wa_optin_at=IF(?, COALESCE(IF(wa_optin=1, wa_optin_at, NULL), NOW()), NULL) WHERE id=?').run(wa, wa, req.user.id));
    }
    if (req.body.wa_updates !== undefined) (await db.prepare('UPDATE users SET wa_updates=? WHERE id=?').run(req.body.wa_updates ? 1 : 0, req.user.id));
    if (req.body.email_offers !== undefined) (await db.prepare('UPDATE users SET email_optout=? WHERE id=?').run(req.body.email_offers ? 0 : 1, req.user.id));
    if (req.body.password) {
      if (String(req.body.password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      (await db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(String(req.body.password), 10), req.user.id));
    }
    res.json({ ok: true });
  });
  // Self-service account deletion (required by the App Store and Google Play). Payment rows are kept for tax records but unlinked.
  app.delete('/api/me', auth, limiter(5), async (req, res) => {
    const u = req.user;
    if (u.role === 'admin') return res.status(400).json({ error: 'Admin accounts cannot be deleted from here.' });
    const row = await db.prepare('SELECT password_hash FROM users WHERE id=?').get(u.id);
    if (!row || !bcrypt.compareSync(String(req.body?.password || ''), row.password_hash)) return res.status(400).json({ error: 'That password is not correct.' });
    const ads = await db.prepare('SELECT image, images FROM listings WHERE user_id=? OR shop_id IN (SELECT id FROM shops WHERE user_id=?)').all(u.id, u.id);
    await db.transaction(async (tx) => {
      await tx.prepare('DELETE FROM videos WHERE user_id=?').run(u.id);
      await tx.prepare('DELETE FROM listings WHERE user_id=? OR shop_id IN (SELECT id FROM shops WHERE user_id=?)').run(u.id, u.id);
      await tx.prepare('DELETE FROM shops WHERE user_id=?').run(u.id);
      await tx.prepare('UPDATE payments SET user_id=NULL WHERE user_id=?').run(u.id);
      await tx.prepare('UPDATE voice_sessions SET user_id=NULL WHERE user_id=?').run(u.id);
      await tx.prepare('DELETE FROM promo_log WHERE user_id=?').run(u.id);
      await tx.prepare('DELETE FROM notify_log WHERE user_id=?').run(u.id);
      await tx.prepare('UPDATE orders SET buyer_id=NULL WHERE buyer_id=?').run(u.id);
      await tx.prepare('UPDATE orders SET seller_id=NULL WHERE seller_id=?').run(u.id);
      await tx.prepare('DELETE FROM users WHERE id=?').run(u.id);
    });
    await Promise.resolve(rmFiles(ads.flatMap(imagesOf))).catch(() => {});
    res.json({ ok: true });
  });

  // ---------- Listings (ads) ----------
  app.get('/api/listings', async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 24, 60), page = Math.max(Number(req.query.page) || 1, 1);
    res.json(await findListings({ q: clean(req.query.q, 100), city: clean(req.query.city, 60), category: clean(req.query.category, 60), shop: req.query.shop, limit, offset: (page - 1) * limit }));
  });
  app.get('/api/listings/mine', auth, async (req, res) => res.json((await db.prepare(`${LSEL} WHERE l.user_id=? ORDER BY l.id DESC`).all(req.user.id)).map((l) => ({ ...pubRow(l), images: imagesOf(l) }))));
  app.get('/api/listings/:id', optAuth, async (req, res) => {
    const l = (await db.prepare(`${LSEL} WHERE l.id=?`).get(req.params.id));
    if (!l || l.status === 'hidden') return res.status(404).json({ error: 'This ad is no longer available.' });
    (await db.prepare('UPDATE listings SET views=views+1 WHERE id=?').run(l.id));
    const { plan, status: shopStatus, ...shop } = (l.shop_id && (await db.prepare('SELECT id,name,slug,photo,address,phone,plan,status FROM shops WHERE id=?').get(l.shop_id))) || {};
    const seller = (await db.prepare('SELECT name, premium_until FROM users WHERE id=?').get(l.user_id));
    const { user_id, images, options, attrs, ...pub } = l;
    const guestOwner = !user_id && keyOk(l.id, keyOf(req));
    const open = guestOwner || contactOk(req.user, { ownerId: user_id, plan, shopStatus, ownerPremiumUntil: seller?.premium_until });         // seller phone only for Premium members or Premium shops
    if (!open && shop.id) shop.phone = '';
    res.json({ ...pub, options: parseList(options), attrs: parseList(attrs), unit_label: unitLabel(l), url: adPath(l), can_video: await canVideoListing(req.user, l), buy_is_amazon: AMAZON.test(l.buy_url || ''), images: imagesOf(l), shop: shop.id ? { ...shop, premium: plan === 'store' } : null,
      contact_phone: open ? (await db.prepare('SELECT phone FROM listings WHERE id=?').get(l.id)).phone || shop.phone || '' : '', contact_locked: !open, seller_name: seller?.name || l.guest_name || '', seller_premium: isMember({ premium_until: seller?.premium_until }), ...buyInfo(l), own: (!!user_id && req.user?.id === user_id) || guestOwner, guest: !user_id, manage_key: guestOwner ? keyOf(req) : undefined });
  });
  const listingFields = async (b, user, existing = {}) => {
    const cats = (await db.prepare('SELECT name FROM categories').all()).map((c) => c.name);
    return { title: clean(b.title, 120), description: clean(b.description, 2000), price: Math.max(0, Math.round(Number(b.price) || 0)),
      category: cats.includes(b.category) ? b.category : existing.category || 'Others', city: clean(b.city, 60) || existing.city || '',
      phone: normalizePhone(b.phone) || user?.phone || existing.phone || '',
      buy_url: b.buy_url === undefined ? existing.buy_url || '' : cleanUrl(b.buy_url), ...productFields(b, existing) };
  };
  // Units, stock, options (sizes / weights with their own price) and product details
  const productFields = (b, ex) => {
    const options = b.options === undefined ? cleanOptions(ex.options) : cleanOptions(b.options);
    const attrs = b.attrs === undefined ? cleanAttrs(ex.attrs) : cleanAttrs(b.attrs);
    const u = b.unit === undefined ? { unit: ex.unit || '', unit_qty: ex.unit_qty ?? null } : cleanUnit(b.unit_qty, b.unit);
    const stock = options.length ? null : b.stock === undefined ? ex.stock ?? null : cleanStock(b.stock);
    const ship_mode = b.ship_mode === undefined ? ex.ship_mode || '' : SHIP_MODES.includes(b.ship_mode) ? b.ship_mode : '';
    const ship_fee = ship_mode === 'fixed' ? (b.ship_fee === undefined ? ex.ship_fee ?? 0 : cleanStock(b.ship_fee) ?? 0) : null;
    const kg = b.ship_kg === undefined ? ex.ship_kg ?? null : Number(b.ship_kg) > 0 ? Math.min(1000, Math.round(Number(b.ship_kg) * 1000) / 1000) : null;
    return { ...u, stock, options: options.length ? JSON.stringify(options) : null, attrs: attrs.length ? JSON.stringify(attrs) : null, optionList: options, ship_mode, ship_fee, ship_kg: kg };
  };
  // With options the ad's price is the lowest option price ("from ₹20"), so sorting and price filters keep working
  const basePrice = (f) => { const p = f.optionList.map((o) => o.price).filter((n) => n > 0); return p.length ? Math.min(...p) : f.price; };
  const photos = upload.fields([{ name: 'images', maxCount: MAXIMG }, { name: 'image', maxCount: 1 }]);
  const filesOf = (req) => [...(req.files?.images || []), ...(req.files?.image || [])];
  // Signed in, or as a guest with a name and mobile number (no account needed)
  app.post('/api/listings', optAuth, guestLimit, photos, wrap(async (req, res) => {
    const guest = !req.user;
    if (guest && getSetting('guest_posting') === '0') return res.status(401).json({ error: 'Please sign in to post an ad.' });
    if (req.body.website) return res.status(400).json({ error: 'Could not post this ad.' });          // hidden field only bots fill in
    const f = await listingFields(req.body, req.user);
    if (!f.title || !f.city) return res.status(400).json({ error: 'Add a title and choose a city.' });
    if (!f.phone) return res.status(400).json({ error: 'Add a valid 10-digit mobile number so buyers can reach you.' });
    const g = { name: clean(req.body.guest_name, 80), email: clean(req.body.guest_email, 190).toLowerCase() };
    if (guest && !g.name) return res.status(400).json({ error: 'Add your name.' });
    if (guest && g.email && !isEmail(g.email)) return res.status(400).json({ error: 'Check the email address, or leave it empty.' });
    if (guest) {
      const cap = Number(getSetting('guest_ads_per_day')) || 5;
      if ((await db.prepare("SELECT COUNT(*) n FROM listings WHERE user_id IS NULL AND phone=? AND created_at >= (NOW() - INTERVAL 1 DAY)").get(f.phone)).n >= cap)
        return res.status(429).json({ error: `You can post up to ${cap} ads a day from one mobile number without an account. Sign in to post more.` });
    } else {
      const cap = Number(getSetting('max_ads_per_day')) || 10;
      if ((await db.prepare("SELECT COUNT(*) n FROM listings WHERE user_id=? AND created_at >= (NOW() - INTERVAL 1 DAY)").get(req.user.id)).n >= cap)
        return res.status(429).json({ error: `You can post up to ${cap} ads a day. Try again tomorrow.` });
    }
    const mod = await aiModerate(f);
    const live = mod.ok && !(guest && getSetting('guest_ads_review') === '1');
    const shop = guest ? null : (await db.prepare("SELECT id FROM shops WHERE user_id=? AND status='active' ORDER BY id LIMIT 1").get(req.user.id));
    const useShop = shop && req.body.as_shop === 'true';
    const pics = await saveImages(filesOf(req).slice(0, MAXIMG));
    const id = (await db.prepare('INSERT INTO listings (user_id,shop_id,title,description,price,category,city,phone,image,images,buy_url,status,stock,unit,unit_qty,options,attrs,ship_mode,ship_fee,ship_kg,guest_name,guest_email) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(guest ? null : req.user.id, useShop ? shop.id : null, f.title, f.description, basePrice(f), f.category, f.city, f.phone, pics[0] || '', JSON.stringify(pics), f.buy_url, live ? 'active' : 'pending',
        f.stock, f.unit, f.unit_qty, f.options, f.attrs, f.ship_mode, f.ship_fee, f.ship_kg, guest ? g.name : '', guest ? g.email : '')).lastInsertRowid;
    const path = adPath({ id, title: f.title, city: f.city }), state = live ? 'live now' : 'waiting for a quick review';
    if (guest) {
      const k = adKey(id), manage = `${siteUrl()}${path}?k=${k}`;
      notify('ad', f.phone, { name: g.name.split(/\s+/)[0], title: f.title, state, link: manage }, { refId: id }).catch(() => {});
      if (g.email) sendMail(g.email, `Your ad "${f.title}" is ${state}`, `Hi ${g.name.split(/\s+/)[0]},\n\nYour ad "${f.title}" on ${getSetting('site_name')} is ${state}.\n\nKeep this private link: it lets you edit, mark as sold or delete your ad:\n${manage}\n\nWant all your ads in one place? Create a free account any time: ${siteUrl()}/login\n`);
      return res.status(201).json({ id, status: live ? 'active' : 'pending', reason: mod.reason, k, url: path, manage_url: manage });
    }
    if (!req.user.phone) await db.prepare("UPDATE users SET phone=? WHERE id=? AND phone=''").run(f.phone, req.user.id);
    notifyUser('ad', req.user.id, { title: f.title, state, link: `${siteUrl()}${path}`, refId: id }).catch(() => {});
    res.status(201).json({ id, status: live ? 'active' : 'pending', reason: mod.reason, url: path });
  }));
  const owned = async (req) => {
    const l = await db.prepare('SELECT * FROM listings WHERE id=?').get(req.params.id);
    if (!l) return null;
    if (req.user && l.user_id === req.user.id) return l;
    return !l.user_id && keyOk(l.id, keyOf(req)) ? l : null;
  };
  const needUser = (req, res) => { if (!req.user) { res.status(401).json({ error: 'Please sign in to continue.' }); return true; } return false; };
  app.put('/api/listings/:id', optAuth, photos, async (req, res) => {
    const l = await owned(req);
    if (!l) return res.status(404).json({ error: 'Ad not found.' });
    const f = await listingFields(req.body, req.user, l);
    if (!f.title) return res.status(400).json({ error: 'Add a title.' });
    const had = imagesOf(l);
    let keep = had;
    if (req.body.keep !== undefined) { try { keep = JSON.parse(req.body.keep).filter((u) => had.includes(u)); } catch { keep = had; } }
    const pics = [...keep, ...(await saveImages(filesOf(req).slice(0, Math.max(0, MAXIMG - keep.length))))];
    await rmFiles(had.filter((u) => !pics.includes(u)));
    (await db.prepare('UPDATE listings SET title=?,description=?,price=?,category=?,city=?,phone=?,image=?,images=?,buy_url=?,stock=?,unit=?,unit_qty=?,options=?,attrs=?,ship_mode=?,ship_fee=?,ship_kg=?,updated_at=NOW() WHERE id=?')
      .run(f.title, f.description, basePrice(f), f.category, f.city, f.phone, pics[0] || '', JSON.stringify(pics), f.buy_url, f.stock, f.unit, f.unit_qty, f.options, f.attrs, f.ship_mode, f.ship_fee, f.ship_kg, l.id));
    const path = adPath({ id: l.id, title: f.title, city: f.city });
    res.json({ ok: true, url: path, ...(l.user_id ? {} : { manage_url: `${siteUrl()}${path}?k=${adKey(l.id)}` }) });
  });
  app.delete('/api/listings/:id', optAuth, async (req, res) => {
    const own = await owned(req);
    if (!own) return res.status(404).json({ error: 'Ad not found.' });
    await rmFiles(imagesOf(own));
    (await db.prepare('DELETE FROM listings WHERE id=?').run(req.params.id));
    res.json({ ok: true });
  });
  app.post('/api/listings/:id/report', limiter(10), async (req, res) => {
    if (!(await db.prepare('SELECT 1 FROM listings WHERE id=?').get(req.params.id))) return res.status(404).json({ error: 'Ad not found.' });
    (await db.prepare('INSERT INTO reports (listing_id, reason) VALUES (?,?)').run(req.params.id, clean(req.body.reason, 500) || 'No reason given'));
    res.json({ ok: true });
  });
  app.post('/api/listings/:id/feature/order', auth, wrap(async (req, res) => {
    if (needUser(req, res)) return;
    const l = await owned(req);
    if (!l) return res.status(404).json({ error: 'Ad not found.' });
    if (l.status !== 'active') return res.status(400).json({ error: 'This ad is waiting for review. Premium can be added once it is approved.' });
    const p = premium();
    res.json({ ...(await createOrder('featured', p.price, { listingId: l.id }, req.user.id)), label: `Premium ad, ${p.days} days` });
  }));

  // ---------- Shops ----------
  app.get('/api/shops', async (req, res) => {
    const w = ["s.status IN ('active','unclaimed')"], a = [];
    if (req.query.city) { w.push('s.city = ?'); a.push(clean(req.query.city, 60)); }
    if (req.query.q) { w.push('(s.name LIKE ? OR s.description LIKE ?)'); a.push(`%${clean(req.query.q, 80)}%`, `%${clean(req.query.q, 80)}%`); }
    res.json((await db.prepare(`SELECT s.id,s.name,s.slug,s.photo,s.city,s.address,s.description,s.plan,s.status,
      (SELECT COUNT(*) FROM listings l WHERE l.shop_id=s.id AND l.status='active') AS cnt FROM shops s WHERE ${w.join(' AND ')} ORDER BY s.status='unclaimed', cnt DESC, s.id DESC LIMIT 60`).all(...a)).map(({ cnt, ...s }) => ({ ...s, count: cnt })));
  });
  app.get('/api/shops/:key', optAuth, async (req, res) => {
    const k = String(req.params.key);
    const s = await db.prepare("SELECT id,user_id,name,slug,photo,city,address,description,phone,plan,status,source,source_url FROM shops WHERE (slug=? OR id=?) AND status IN ('active','unclaimed') ORDER BY (slug=?) DESC LIMIT 1").get(k, /^\d+$/.test(k) ? Number(k) : 0, k);
    if (!s) return res.status(404).json({ error: 'Shop not found.' });
    const { user_id, ...pub } = s;
    const mine = !!req.user && user_id === req.user.id;
    const owner = await db.prepare('SELECT premium_until FROM users WHERE id=?').get(user_id);
    const open = contactOk(req.user, { ownerId: user_id, plan: s.plan, shopStatus: s.status, ownerPremiumUntil: owner?.premium_until });
    if (!open) pub.phone = '';
    res.json({ ...pub, contact_locked: !open, premium: s.plan === 'store' || isMember({ premium_until: owner?.premium_until }), is_owner: mine, can_video: canVideoShop(req.user, { ...s, status: 'active' }), video_plan: videoPlan(), listings: (await findListings({ shop: s.id, limit: 60 })).items });
  });
  app.put('/api/shops/:id', auth, upload.single('photo'), async (req, res) => {
    const s = (await db.prepare('SELECT * FROM shops WHERE id=? AND user_id=?').get(req.params.id, req.user.id));
    if (!s) return res.status(404).json({ error: 'Shop not found.' });
    const phone = normalizePhone(req.body.phone) || s.phone;
    let photo = s.photo;
    if (req.file) photo = (await saveImages([req.file]))[0];
    else if (req.body.remove_photo === '1') photo = '';
    if (photo !== s.photo && s.photo) await removeMedia([s.photo]);
    (await db.prepare('UPDATE shops SET name=?,city=?,phone=?,address=?,description=?,photo=? WHERE id=?')
      .run(clean(req.body.name) || s.name, clean(req.body.city, 60) || s.city, phone, clean(req.body.address, 300), clean(req.body.description, 500), photo, s.id));
    res.json({ ok: true, photo });
  });
  app.post('/api/shops/order', limiter(30), optAuth, upload.single('photo'), async (req, res) => {
    const b = req.body, phone = normalizePhone(b.phone);
    const email = req.user ? req.user.email : clean(b.email, 120).toLowerCase();       // signed-in owners always use their own account
    const plan = PLAN_LABELS[b.plan] ? b.plan : 'basic';
    if (!clean(b.shopName) || !isEmail(email) || !phone || !clean(b.city) || !clean(b.ownerName)) return res.status(400).json({ error: 'Fill in shop name, your name, a valid email, a 10-digit mobile number and city.' });
    const existing = await db.prepare('SELECT id, password_hash FROM users WHERE email=?').get(email);
    let pwHash = null, userId = null;
    if (existing) {
      if (!(req.user && req.user.id === existing.id) && !(b.password && bcrypt.compareSync(String(b.password), existing.password_hash)))
        return res.status(409).json({ error: 'You already have an account with this email. Sign in first, or type your existing password in the password box.' });
      userId = existing.id;
    } else {
      const pw = String(b.password || '');
      if (pw.length < 6) return res.status(400).json({ error: 'Choose a password of at least 6 characters. You will use it to sign in and manage your shop.' });
      pwHash = bcrypt.hashSync(pw, 10);                 // only the hash is stored, never the password
    }
    const meta = { shopName: clean(b.shopName, 100), ownerName: clean(b.ownerName, 80), email, phone, city: clean(b.city, 60), address: clean(b.address, 300), description: clean(b.description, 500), plan, pwHash, userId };
    const order = await createOrder('shop', planPrice(plan), meta, userId);
    if (req.file) {                                            // save the shop photo only after the order exists, then attach it to the order
      meta.photo = (await saveImages([req.file]))[0];
      await db.prepare('UPDATE payments SET meta=? WHERE order_id=?').run(JSON.stringify(meta), order.orderId);
    }
    res.json({ ...order, label: PLAN_LABELS[plan] });
  });

  // ---------- Payments (shop plans and Premium ads) ----------
  app.post('/api/payments/verify', limiter(40), async (req, res) => {
    const { razorpay_order_id: oid, razorpay_payment_id: pid, razorpay_signature: sig } = req.body;
    if (!oid || !pid || !sig) return res.status(400).json({ error: 'Missing payment details.' });
    const exp = crypto.createHmac('sha256', getSetting('razorpay_key_secret')).update(`${oid}|${pid}`).digest('hex');
    if (exp.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(sig))) return res.status(400).json({ error: 'Payment could not be verified.' });
    const p = (await db.prepare('SELECT * FROM payments WHERE order_id=?').get(oid));
    if (!p) return res.status(404).json({ error: 'Order not found.' });
    res.json({ ok: true, ...(p.status === 'paid' ? (p.kind === 'order' ? orderRef(JSON.parse(p.meta || '{}')) : { kind: p.kind }) : await fulfill(p, pid)) });
  });

  // ---------- Search ----------
  app.get('/api/search', limiter(120), wrap(async (req, res) => {
    const original = clean(req.query.q, 100);
    let q = original, city = clean(req.query.city, 60), category = clean(req.query.category, 60), minPrice = null, maxPrice = null, parsed = null;
    // AI understands full sentences like "honda bike under 60k in vizag"
    if (original.split(/\s+/).length >= 3 && aiEnabled()) {
      try {
        const cities = (await db.prepare('SELECT name FROM cities WHERE active=1').all()).map((c) => c.name), cats = (await db.prepare('SELECT name FROM categories WHERE active=1').all()).map((c) => c.name);
        parsed = await aiParseSearch(original, cities, cats);
        if (parsed) { q = parsed.keywords; if (parsed.city) city = parsed.city; if (parsed.category && !category) category = parsed.category; minPrice = parsed.min_price; maxPrice = parsed.max_price; }
      } catch (e) { console.error(e.message); }
    }
    const terms = [];
    if (q && /[\u0C00-\u0C7F]/.test(q) && aiEnabled()) { try { const en = await aiToEnglish(q); if (en) terms.push(en); } catch { /* keep going */ } }
    let { items, total } = await findListings({ q, terms, city, category, minPrice, maxPrice, limit: 40 });
    let relaxed = false;
    if (!items.length && parsed) { ({ items, total } = await findListings({ q: original, limit: 40 })); relaxed = items.length > 0; }
    let suggestions = [], aiError = false;
    if ((q || original) && aiEnabled()) { try { suggestions = await aiSuggestions(terms[0] || q || original, city); } catch (e) { console.error(e.message); aiError = true; } }
    res.json({ local: items, total, ai: suggestions, aiEnabled: aiEnabled(), aiError, translatedTo: terms[0] || '', city,
      parsed: parsed && (parsed.keywords || parsed.city || parsed.category || parsed.min_price !== null || parsed.max_price !== null) ? parsed : null, relaxed });
  }));
  app.post('/api/search/image', limiter(30), memUpload.single('image'), aiWrap(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Choose a photo (JPG, PNG or WebP).' });
    if (!aiEnabled()) return needAi(res);
    const query = await aiImageToQuery(req.file.buffer, req.file.mimetype);
    res.json({ query });
  }));

  // ---------- AI helpers ----------
  app.post('/api/ai/chat', ai, aiWrap(async (req, res) => {
    if (!aiEnabled()) return needAi(res);
    const history = (req.body.messages || []).slice(-10).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: clean(m.content, 800) })).filter((m) => m.content);
    if (!history.length) return res.status(400).json({ error: 'Say something first.' });
    const settings = { site: getSetting('site_name'), premium_price: premium().price, premium_days: premium().days, plan_basic_price: planPrice('basic') };
    res.json(await aiAssistant(history, req.body.lang, settings));
  }));
  app.post('/api/ai/describe', ai, auth, aiWrap(async (req, res) => {
    if (!aiEnabled()) return needAi(res);
    if (!clean(req.body.title)) return res.status(400).json({ error: 'Type the title first.' });
    res.json({ description: await aiDescribe({ title: clean(req.body.title, 120), category: clean(req.body.category, 60), city: clean(req.body.city, 60), l: req.body.lang }) });
  }));
  app.post('/api/ai/ask', ai, aiWrap(async (req, res) => {
    if (!aiEnabled()) return needAi(res);
    const l = (await db.prepare(`${LSEL} WHERE l.id=? AND l.status='active'`).get(req.body.listingId));
    if (!l || !clean(req.body.question)) return res.status(400).json({ error: 'Ask a question about an available ad.' });
    const history = (req.body.history || []).slice(-6).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: clean(m.content, 500) }));
    res.json({ reply: await aiAsk(l, clean(req.body.question, 400), history, req.body.lang) });
  }));
  app.post('/api/ai/shop-intake', ai, aiWrap(async (req, res) => {
    if (!aiEnabled()) return needAi(res);
    const cities = (await db.prepare('SELECT name FROM cities WHERE active=1').all()).map((c) => c.name);
    const history = (req.body.history || []).slice(-20).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: clean(m.content, 500) }));
    const r = await aiShopIntake({ history, fields: req.body.fields || {}, l: req.body.lang, cities, plans: Object.keys(PLAN_LABELS).join('/') });
    const f = r.fields, phone = normalizePhone(f.phone);
    if (phone) f.phone = phone.slice(3); else if (f.phone) delete f.phone;
    if (f.email && !isEmail(f.email)) delete f.email;
    if (f.city) { const c = cities.find((x) => x.toLowerCase() === f.city.toLowerCase()); f.city = c || f.city; }
    if (f.plan && !PLAN_LABELS[f.plan]) delete f.plan;
    res.json({ reply: r.reply, fields: f, ready: r.required.every((k) => f[k]) });
  }));
}
