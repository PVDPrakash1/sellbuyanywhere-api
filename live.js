// Voice desk: speech-to-speech with the Gemini Live API (native audio).
// Browser mic (16 kHz PCM) <-> /live/ws (this server) <-> Gemini Live WebSocket. The Gemini key never leaves the server.
// Gemini decides what to do and calls the tools below; the tools validate the details and write to MySQL
// (create an account, post an ad, open a shop order). Every session is logged in voice_sessions for the impact numbers.
import { WebSocketServer, WebSocket } from 'ws';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db, getSetting } from './db.js';
import { JWT_SECRET } from './config.js';
import { aiModerate } from './ai.js';
import { createOrder, planPrice, PLAN_LABELS } from './routes.js';
import { clean, normalizePhone, isEmail, randomPassword, sendMail, signToken, siteUrl, safeApp } from './util.js';
import { contactOk, memberPrice } from './membership.js';

const LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
// Live model names change; if the saved one is refused, try these (newest first)
const LIVE_FALLBACKS = ['gemini-3.8-live', 'gemini-3.1-flash-live-preview', 'gemini-2.5-flash-native-audio-preview-12-2025'];
const MODES = ['ad', 'shop', 'register'];          // voice desk tasks; 'ask' (a buyer's call about one ad) is started only from an ad page
const REQUIRED = { ad: ['title', 'price', 'category', 'city', 'phone'], shop: ['shop_name', 'name', 'phone', 'email', 'city'], register: ['name', 'email'], ask: [] };
const DONE = ['ad_created', 'ad_pending', 'registered', 'shop_payment', 'shop_opened'];
const liveReady = () => !!getSetting('gemini_api_key');

// ---------- Tools Gemini can call ----------
const S = (description) => ({ type: 'STRING', description });
const confirmed = { confirmed: { type: 'BOOLEAN', description: 'true only after the person clearly said yes to the read-back' } };
function toolsFor(cats) {
  return [{ functionDeclarations: [
    { name: 'update_form', description: 'Save any details the person has said into the on-screen form. Call it as soon as you hear any detail, even several at once. Returns the cleaned form, what is still missing, and problems to ask about again.',
      parameters: { type: 'OBJECT', properties: {
        title: S('Ad title you write from what they said, short and specific, e.g. "Honda Activa 2019, single owner"'),
        description: S('1-2 sentence description in English or the person\'s language: condition, age, extras'),
        price: { type: 'NUMBER', description: 'Price in rupees as a plain number (45 vela / 45 hazaar = 45000, 1.5 lakh = 150000)' },
        category: S(`One of: ${cats.join(', ')}`),
        city: S('City name in English'),
        phone: S('10-digit Indian mobile number, digits only'),
        name: S('Person\'s name (for a shop, the owner\'s name)'),
        email: S('Email address, cleaned: "at the rate" -> @, "dot" -> ., no spaces, lowercase'),
        shop_name: S('Name of the shop'),
        address: S('Shop address or area'),
        plan: S('Shop plan: basic, ai or store'),
        as_shop: { type: 'BOOLEAN', description: 'Post the ad under the person\'s own shop' },
        language: S('Language or mix the person is speaking, e.g. Telugu, Hindi, Tamil, English, Hinglish, Tenglish, Tanglish'),
      } } },
    { name: 'market_price', description: 'Look up asking prices of similar active ads on the site, to suggest a fair price.',
      parameters: { type: 'OBJECT', properties: { query: S('What is being sold, e.g. "Activa 2019" or "iPhone 13"'), city: S('City, optional') }, required: ['query'] } },
    { name: 'switch_task', description: 'Change what you are helping with: "ad" (post an ad / sell something), "shop" (open a shop), "register" (create an account).',
      parameters: { type: 'OBJECT', properties: { task: S('ad, shop or register') }, required: ['task'] } },
    { name: 'register_account', description: 'Create the person\'s account from the form (name, email; phone optional). A password is emailed to them and they are signed in on this device.',
      parameters: { type: 'OBJECT', properties: confirmed, required: ['confirmed'] } },
    { name: 'create_ad', description: 'Publish the ad from the form. The person must be signed in (call register_account first if not).',
      parameters: { type: 'OBJECT', properties: confirmed, required: ['confirmed'] } },
    { name: 'submit_shop', description: 'Create the shop order from the form and open the payment window on the person\'s screen. The shop goes live after they pay there.',
      parameters: { type: 'OBJECT', properties: confirmed, required: ['confirmed'] } },
  ] }];
}

// ---------- Buyer's call about one ad ----------
const ASK_TOOLS = [{ functionDeclarations: [
  { name: 'market_price', description: 'Look up asking prices of similar active ads on the site, when the buyer asks whether the price is fair.',
    parameters: { type: 'OBJECT', properties: { query: S('What is being sold, e.g. "Activa 2019" or "iPhone 13"'), city: S('City, optional') }, required: ['query'] } },
  { name: 'show_seller_contact', description: 'Show the seller\'s Call and WhatsApp buttons on the buyer\'s screen. Use when they want to talk to the seller, visit, negotiate, or ask something you do not know.',
    parameters: { type: 'OBJECT', properties: {} } },
  { name: 'note_language', description: 'Record the language or mix the buyer is speaking, once, early in the call.',
    parameters: { type: 'OBJECT', properties: { language: S('e.g. Telugu, Hindi, Tamil, English, Tenglish, Hinglish') }, required: ['language'] } },
] }];
function askPrompt({ lang, ad }) {
  const start = { te: 'Telugu', hi: 'Hindi', ta: 'Tamil' }[lang] || 'English';
  const seller = ad.shop ? `the shop "${ad.shop}"${ad.address ? `, ${ad.address}` : ''}` : `a private seller${ad.seller ? ` (${ad.seller})` : ''}`;
  return `You are "Vaani", the call assistant of ${getSetting('site_name')}, an Indian local marketplace. A buyer pressed "Call assistant" on an ad and is now talking to you by voice in the app, like a phone call. Help them understand this ad and decide, then connect them to the seller.

LANGUAGE
- Reply in the language the buyer speaks and mirror their mix (Telugu, Hindi, Tamil, Kannada, English, Tenglish, Hinglish...). Start in ${start}.
- Short natural sentences: at most 2 per turn. No lists, no markdown. Warm and quick. If interrupted, stop and listen.
- Say prices the way people say them locally (e.g. "45 వేలు", "45 hazaar").

THE AD (the only facts you know)
- Item: ${ad.title}
- Price: ${ad.source === 'amazon' ? 'sold on Amazon; the price changes, so never say a number: tell them to tap "Buy on Amazon" on screen to see the current price' : `${ad.price} rupees`}
- Category: ${ad.category}; City: ${ad.city}
- Description: ${ad.description || 'none given'}
- Seller: ${seller}
- Posted: ${String(ad.created_at).slice(0, 10)}${ad.featured ? '; Premium ad' : ''}

RULES
- Use only the facts above and what tools return. For stock, condition details not written, discounts, delivery, warranty, exchange or test rides, say you do not know and offer to show the seller's contact (call show_seller_contact).
- If they ask whether the price is fair, call market_price and compare in one sentence; never call the seller dishonest.
- When they want to buy, visit, bargain or talk to the seller, call show_seller_contact and tell them the Call and WhatsApp buttons are on their screen now.
- Never promise anything for the seller. Never ask for or accept money, card numbers, UPI PIN, OTP or passwords. If they mention paying in advance, gently advise meeting the seller and seeing the item first.
- You are an AI assistant; say so if asked.
- Call note_language once you know their language.

NOW
- Greet in one short sentence, mention the item and price, and ask what they would like to know.`;
}

function systemPrompt({ mode, lang, user, cities, cats }) {
  const plans = Object.keys(PLAN_LABELS).map((k) => `${k} (${PLAN_LABELS[k]}, Rs ${planPrice(k)})`).join('; ');
  const start = { te: 'Telugu', hi: 'Hindi', ta: 'Tamil' }[lang] || 'English';
  return `You are "Vaani", the voice desk of ${getSetting('site_name')}, an Indian local marketplace. You talk with shopkeepers, sellers and small business owners, often on a phone in a noisy shop or street. You help them get real work done by voice: post an ad to sell something, open a shop on the site, or create an account. You act by calling tools; the tools write to the real database.

LANGUAGE
- Reply in the language the person speaks and mirror their mix: Telugu, Hindi, Tamil, Kannada, Marathi, Bengali, English, or code-switched speech like Tenglish, Hinglish or Tanglish. If they switch mid-conversation, switch with them. Say product names, brands and numbers the way people say them locally.
- Start in ${start}.
- Short natural sentences: at most 2 per turn, one question at a time. No lists, no markdown. Warm, quick, like a helpful shop assistant.

UNDERSTANDING
- People give several details at once ("Hyderabad lo naa Activa ammali, 45 vela ki"): capture all of them in one update_form call.
- Spoken Indian numbers become rupee digits: "45 vela" / "45 hazaar" = 45000, "dedh lakh" / "1.5 lakh" = 150000.
- Phone: 10-digit Indian mobile; people say digits in groups, in their language, or as "double nine".
- Email: "at the rate" / "at" = @, "dot" / "point" = ., remove spaces, lowercase.
- Call update_form as soon as you hear any detail, before replying. Read its result: if it lists problems (bad phone, city we do not serve), ask again politely. Then ask for the first item in "missing".
- If the line is noisy or you are unsure what you heard, say so briefly and ask them to repeat just that part. Never guess a phone number or email.
- If the person interrupts you, stop and listen. Corrections always win ("kaadu, 40 vela" -> update the price).

CONFIRM, THEN ACT
- Before creating anything, read back the key details in one or two short sentences (phone digit by digit) and ask for a yes. Yes in any language counts: haan, avunu, aamaa, sari, theek hai, ok, confirm.
- Only after a clear yes, call the action tool with confirmed=true. After it returns, say the result in one sentence (ad number and whether it is live or under review; or that the payment window is open on screen).

TASKS
- Post an ad (create_ad): needs title, price, category, city, phone. Write a good title and a short description yourself from what they said. If they are unsure about price, call market_price and suggest a range. They must be signed in; if not, first collect name and email, confirm, and call register_account, then post the ad.
- Open a shop (submit_shop): needs shop name, owner name, phone, email, city; address, a one-line description and plan are optional. Plans: ${plans}. Default plan basic. The tool opens a payment window on their screen and they pay there.
- Create an account (register_account): needs name and email; phone optional.
- If they want something else, call switch_task. Photos can be added on screen after the ad is posted.
- Never ask for passwords, card numbers, UPI PIN or OTP. Those are only typed on screen.

FACTS
- Cities we serve: ${cities.join(', ')}.
- Categories: ${cats.join(', ')}.
- Never invent prices, ad numbers or policies; only say what tools return.

NOW
- Current task: ${{ ad: 'post an ad', shop: 'open a shop', register: 'create an account' }[mode]}. ${user ? `The person is signed in as ${user.name || 'a user'} (${user.email}).` : 'The person is not signed in.'}
- Greet in one short sentence and ask the first question for the current task.`;
}

const userFromToken = async (token) => {
  try {
    const p = jwt.verify(String(token || ''), JWT_SECRET);
    const u = await db.prepare('SELECT id,email,role,status,name,phone,premium_until FROM users WHERE id=?').get(p.id);
    return u && u.status !== 'blocked' ? u : null;
  } catch { return null; }
};

// ---------- One voice session ----------
function session(ws, ip) {
  const st = { id: null, user: null, mode: 'ad', lang: 'en', form: {}, up: null, model: '', started: Date.now(), turns: 0, interruptions: 0,
    latencies: [], actions: [], outcome: 'none', refId: null, language: '', order: null, closed: false, timer: null, cities: [], cityRows: [], cats: [] };
  const send = (o) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(o));
  const upSend = (o) => st.up?.readyState === WebSocket.OPEN && st.up.send(JSON.stringify(o));
  const note = (text) => upSend({ realtimeInput: { text: `(Note from the app, not spoken by the person: ${text})` } });
  const missing = () => (REQUIRED[st.mode] || []).filter((k) => !st.form[k] && !(k === 'email' && st.user && st.mode === 'shop'));
  const pushForm = () => send({ type: 'form', mode: st.mode, fields: st.form, missing: missing(), signedIn: !!st.user });

  // Clean what Gemini heard, so only valid data reaches the database
  async function updateForm(a) {
    const problems = [];
    const set = (k, v) => { if (v !== undefined && v !== null && String(v).trim() !== '') st.form[k] = v; };
    for (const k of ['title', 'shop_name', 'address']) set(k, a[k] && clean(a[k], k === 'address' ? 300 : 120));
    set('description', a.description && clean(a.description, 600));
    set('name', a.name && clean(a.name, 80));
    if (a.price !== undefined && a.price !== null && a.price !== '') {
      const n = Math.round(Number(String(a.price).replace(/[^\d.]/g, '')));
      if (Number.isFinite(n) && n >= 0 && n < 1e10) st.form.price = n; else problems.push('price is not a number');
    }
    if (a.category) {
      const c = st.cats.find((x) => x.toLowerCase() === String(a.category).trim().toLowerCase());
      if (c) st.form.category = c; else { st.form.category = 'Others'; problems.push(`category "${a.category}" not found, used Others`); }
    }
    if (a.city) {
      const q = String(a.city).trim().toLowerCase();
      const c = st.cityRows.find((x) => x.name.toLowerCase() === q || (x.name_te && x.name_te === String(a.city).trim()));
      if (c) st.form.city = c.name; else problems.push(`we do not serve "${a.city}" yet; ask for the nearest of our cities`);
    }
    if (a.phone) { const p = normalizePhone(a.phone); if (p) st.form.phone = p.slice(3); else problems.push(`"${a.phone}" is not a valid 10-digit mobile number`); }
    let emailHasAccount;
    if (a.email) {
      const e = String(a.email).replace(/\s+/g, '').toLowerCase();
      if (isEmail(e)) { st.form.email = e; emailHasAccount = !!(await db.prepare('SELECT 1 x FROM users WHERE email=?').get(e)); }
      else problems.push(`"${a.email}" is not a valid email`);
    }
    if (a.plan) { const p = String(a.plan).toLowerCase(); if (PLAN_LABELS[p]) st.form.plan = p; else problems.push(`plan must be one of ${Object.keys(PLAN_LABELS).join(', ')}`); }
    if (typeof a.as_shop === 'boolean') st.form.as_shop = a.as_shop;
    if (a.language) st.language = clean(a.language, 60);
    pushForm();
    return { ok: problems.length === 0, form: st.form, missing: missing(), problems, signed_in: !!st.user,
      ...(emailHasAccount !== undefined && { email_has_account: emailHasAccount && !(st.user && st.user.email === st.form.email) }) };
  }

  async function marketPrice({ query, city }) {
    const words = String(query || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2).slice(0, 4);
    if (!words.length) return { found: 0 };
    const run = async (c) => {
      const w = ["status='active'", 'price > 0', ...words.map(() => 'title LIKE ?')], args = words.map((x) => `%${x}%`);
      if (c) { w.push('city = ?'); args.push(c); }
      return (await db.prepare(`SELECT price FROM listings WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT 200`).all(...args)).map((r) => Number(r.price)).sort((x, y) => x - y);
    };
    const c = city ? st.cities.find((x) => x.toLowerCase() === String(city).toLowerCase()) : st.form.city || st.ad?.city;
    let prices = c ? await run(c) : [], scope = c || 'all cities';
    if (prices.length < 3) { prices = await run(null); scope = 'all cities'; }
    if (!prices.length) return { found: 0, note: 'No similar ads yet; ask what price they have in mind.' };
    const at = (q) => prices[Math.min(prices.length - 1, Math.floor(q * prices.length))];
    return { found: prices.length, scope, low: at(0.25), median: at(0.5), high: at(0.75), min: prices[0], max: prices[prices.length - 1] };
  }

  async function registerAccount({ confirmed: ok }) {
    if (!ok) return { ok: false, error: 'Read the details back and get a yes first.' };
    if (st.user) return { ok: true, already_signed_in: true, email: st.user.email };
    const f = st.form;
    if (!f.name || !isEmail(f.email)) return { ok: false, error: 'Need name and a valid email first.', missing: ['name', 'email'].filter((k) => !f[k]) };
    if (await db.prepare('SELECT 1 x FROM users WHERE email=?').get(f.email))
      return { ok: false, error: 'An account with this email already exists. Ask them to tap "Sign in" on screen, then start the voice desk again.' };
    const pw = randomPassword();
    const id = (await db.prepare("INSERT INTO users (email,password_hash,role,name,phone) VALUES (?,?,'user',?,?)")
      .run(f.email, bcrypt.hashSync(pw, 10), f.name, f.phone ? `+91${f.phone}` : '')).lastInsertRowid;
    st.user = { id, email: f.email, name: f.name, phone: f.phone ? `+91${f.phone}` : '', role: 'user' };
    const site = getSetting('site_name');
    sendMail(f.email, `Welcome to ${site}`, `Hi ${f.name},\n\nYour ${site} account was created with our voice desk.\n\nSign in: ${siteUrl()}/login\nEmail: ${f.email}\nPassword: ${pw}\n\nChange your password after signing in.`);
    send({ type: 'login', token: signToken(st.user) });
    st.outcome = 'registered'; st.refId = id;
    pushForm();
    return { ok: true, user_id: id, note: 'Account created and signed in on this device. Password sent by email.' };
  }

  async function createAd({ confirmed: ok }) {
    if (!ok) return { ok: false, error: 'Read the details back and get a yes first.' };
    if (!st.user) return { ok: false, error: 'not_signed_in: collect name and email, confirm, call register_account, then create_ad again.' };
    const f = st.form, need = REQUIRED.ad.filter((k) => f[k] === undefined || f[k] === '');
    if (need.length) return { ok: false, error: 'Missing details', missing: need };
    const cap = Number(getSetting('max_ads_per_day')) || 10;
    if ((await db.prepare('SELECT COUNT(*) n FROM listings WHERE user_id=? AND created_at >= (NOW() - INTERVAL 1 DAY)').get(st.user.id)).n >= cap)
      return { ok: false, error: `Daily limit of ${cap} ads reached. They can post again tomorrow.` };
    const description = f.description || f.title;
    const mod = await aiModerate({ title: f.title, description });
    const shop = f.as_shop ? await db.prepare("SELECT id FROM shops WHERE user_id=? AND status='active' ORDER BY id LIMIT 1").get(st.user.id) : null;
    const status = mod.ok ? 'active' : 'pending';
    const id = (await db.prepare('INSERT INTO listings (user_id,shop_id,title,description,price,category,city,phone,image,images,buy_url,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(st.user.id, shop?.id || null, f.title, description, f.price, f.category, f.city, `+91${f.phone}`, '', '[]', '', status)).lastInsertRowid;
    st.outcome = mod.ok ? 'ad_created' : 'ad_pending'; st.refId = id;
    send({ type: 'done', kind: 'ad', id, status, url: `/ad/${id}`, editUrl: `/post?edit=${id}` });
    return { ok: true, ad_id: id, status: mod.ok ? 'live' : 'under review', reason: mod.reason || '', next: 'Tell them they can add photos with the button on screen.' };
  }

  async function submitShop({ confirmed: ok }) {
    if (!ok) return { ok: false, error: 'Read the details back and get a yes first.' };
    const f = st.form, email = st.user ? st.user.email : f.email;
    const need = REQUIRED.shop.filter((k) => !(k === 'email' ? email : f[k]));
    if (need.length) return { ok: false, error: 'Missing details', missing: need };
    const existing = await db.prepare('SELECT id FROM users WHERE email=?').get(email);
    if (existing && (!st.user || st.user.id !== existing.id))
      return { ok: false, error: 'This email already has an account. Ask them to tap "Sign in" on screen first, then come back.' };
    const plan = PLAN_LABELS[f.plan] ? f.plan : 'basic';
    // No password: fulfill() emails a generated one to new owners after payment
    const meta = { shopName: f.shop_name, ownerName: f.name, email, phone: `+91${f.phone}`, city: f.city, address: f.address || '', description: f.description || '', plan, pwHash: null, userId: st.user?.id || null };
    let order;
    try { order = await createOrder('shop', planPrice(plan), meta, st.user?.id || null); }
    catch (e) { return { ok: false, error: e.status === 503 ? 'Online payments are not set up on the site yet. Apologise and tell them to try later or contact support.' : 'The payment service did not respond. Ask them to try again.' }; }
    st.order = order.orderId; st.outcome = 'shop_payment';
    send({ type: 'pay', order: { ...order, label: PLAN_LABELS[plan] }, prefill: { name: f.name, email, contact: f.phone } });
    return { ok: true, status: 'payment window open on screen', amount_rupees: planPrice(plan), plan };
  }

  const TOOLS = {
    update_form: updateForm, market_price: marketPrice, register_account: registerAccount, create_ad: createAd, submit_shop: submitShop,
    show_seller_contact: async () => {
      if (st.mode !== 'ask') return { ok: false, error: 'only during a call about an ad' };
      if (!st.contactOk) { send({ type: 'locked' }); return { ok: false, locked: true, say: `The seller's phone and WhatsApp are only for Premium members (Rs ${memberPrice()}). Tell them they can become a member with the button on their screen, or tap Buy now to order online if it is shown. Do not read out any number.` }; }
      st.outcome = 'contact_shown'; send({ type: 'contact' }); return { ok: true, shown: 'Call and WhatsApp buttons are on the buyer\'s screen' }; },
    note_language: async ({ language }) => { st.language = clean(language, 60); return { ok: true }; },
    switch_task: async ({ task }) => {
      if (st.mode === 'ask' || !MODES.includes(task)) return { ok: false, error: 'task must be ad, shop or register' };
      st.mode = task; pushForm();
      return { ok: true, task, missing: missing(), signed_in: !!st.user };
    },
  };
  async function runTools(calls) {
    const responses = [];
    for (const c of calls || []) {
      const t0 = Date.now();
      let result;
      try { result = TOOLS[c.name] ? await TOOLS[c.name](c.args || {}) : { ok: false, error: 'unknown tool' }; }
      catch (e) { console.error('Voice tool failed:', c.name, e.message); result = { ok: false, error: 'Something went wrong saving this. Apologise and ask them to try again.' }; }
      const ms = Date.now() - t0;
      st.actions.push({ name: c.name, ok: result.ok !== false, ms });
      send({ type: 'action', name: c.name, ok: result.ok !== false, ms, summary: summarize(c.name, result) });
      responses.push({ id: c.id, name: c.name, response: result });
    }
    upSend({ toolResponse: { functionResponses: responses } });
  }

  // Connect to Gemini Live; if the saved model is refused, try the newer/older ones
  function tryModel(model, setup) {
    return new Promise((resolve, reject) => {
      const up = new WebSocket(`${LIVE_URL}?key=${encodeURIComponent(getSetting('gemini_api_key'))}`);
      let ready = false;
      const fail = (e) => { if (!ready) { clearTimeout(timer); ready = true; try { up.terminate(); } catch { /* ignore */ } reject(e); } };
      const timer = setTimeout(() => fail(new Error('Gemini Live did not answer in time.')), 12000);
      up.on('open', () => up.send(JSON.stringify(setup(model))));
      up.on('message', (d) => {
        if (ready) return st.onUp?.(d);
        let m; try { m = JSON.parse(d.toString()); } catch { return; }
        if (m.setupComplete !== undefined) { ready = true; clearTimeout(timer); resolve(up); }
      });
      up.on('close', (code, reason) => (ready ? st.onUpClose?.(code, String(reason)) : fail(new Error(`Gemini Live refused ${model} (${code} ${String(reason).slice(0, 160)})`))));
      up.on('error', (e) => (ready ? console.error('Gemini Live error:', e.message) : fail(e)));
    });
  }

  async function start(m) {
    if (st.starting || st.closed) return;
    st.starting = true;
    if (!liveReady()) return send({ type: 'error', error: 'The voice desk is not set up yet (no Gemini API key in Admin > Settings).' });
    const cap = Number(getSetting('live_sessions_per_day')) || 300;
    if ((await db.prepare('SELECT COUNT(*) n FROM voice_sessions WHERE created_at >= (NOW() - INTERVAL 1 DAY)').get()).n >= cap)
      return send({ type: 'error', error: 'The voice desk is busy today. Please use the form instead.' });
    st.user = await userFromToken(m.token);
    st.mode = m.mode === 'ask' ? 'ask' : MODES.includes(m.mode) ? m.mode : 'ad';
    if (st.mode === 'ask') {
      st.ad = await db.prepare(`SELECT l.id,l.user_id,l.title,l.description,l.price,l.category,l.city,l.created_at,l.source,COALESCE(l.featured_until > NOW(),0) AS featured,
        s.name AS shop, s.address, s.plan AS shop_plan, s.status AS shop_status, u.name AS seller, u.premium_until AS seller_premium FROM listings l LEFT JOIN shops s ON s.id=l.shop_id LEFT JOIN users u ON u.id=l.user_id WHERE l.id=? AND l.status='active'`).get(Number(m.listingId) || 0);
      if (!st.ad) return send({ type: 'error', error: 'This ad is no longer available.' });
      st.refId = st.ad.id;
      st.contactOk = contactOk(st.user, { ownerId: st.ad.user_id, plan: st.ad.shop_plan, shopStatus: st.ad.shop_status, ownerPremiumUntil: st.ad.seller_premium });
    }
    st.lang = ['te', 'hi', 'ta', 'en'].includes(m.lang) ? m.lang : 'en';
    st.cityRows = await db.prepare('SELECT name,name_te FROM cities WHERE active=1 ORDER BY sort,id').all();
    st.cities = st.cityRows.map((c) => c.name);
    st.cats = (await db.prepare('SELECT name FROM categories WHERE active=1 ORDER BY sort,id').all()).map((c) => c.name);
    if (st.user) { st.form.name = st.user.name || undefined; st.form.email = st.user.email; const p = normalizePhone(st.user.phone); if (p) st.form.phone = p.slice(3); }
    Object.keys(st.form).forEach((k) => st.form[k] === undefined && delete st.form[k]);

    const system = st.mode === 'ask' ? askPrompt({ lang: st.lang, ad: st.ad }) : systemPrompt({ mode: st.mode, lang: st.lang, user: st.user, cities: st.cities, cats: st.cats });
    const voice = getSetting('live_voice') || 'Kore';               // a woman's voice, to match Vaani's picture on screen
    const setup = (model) => ({ setup: {
      model: `models/${model}`,
      generationConfig: { responseModalities: ['AUDIO'], ...(voice && { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }) },
      systemInstruction: { parts: [{ text: system }] },
      tools: st.mode === 'ask' ? ASK_TOOLS : toolsFor(st.cats),
      inputAudioTranscription: {}, outputAudioTranscription: {},
      // Noisy shops and streets: low start sensitivity ignores background chatter; "noisy" also needs a longer burst of speech before it counts
      realtimeInputConfig: { automaticActivityDetection: { startOfSpeechSensitivity: 'START_SENSITIVITY_LOW', prefixPaddingMs: m.noisy ? 400 : 200, silenceDurationMs: m.noisy ? 700 : 500 } },
      contextWindowCompression: { slidingWindow: {} },
    } });
    const saved = getSetting('gemini_live_model');
    let last;
    for (const model of [...new Set([saved, ...LIVE_FALLBACKS].filter(Boolean))]) {
      try { st.up = await tryModel(model, setup); st.model = model; break; }
      catch (e) { last = e; console.error(e.message); if (st.closed) return; }
    }
    if (!st.up) return send({ type: 'error', error: `Could not start the voice session. ${last?.message || ''}`.trim() });
    if (st.closed) { st.up.close(); return; }

    st.id = (await db.prepare('INSERT INTO voice_sessions (user_id, mode, model) VALUES (?,?,?)').run(st.user?.id || null, st.mode, st.model)).lastInsertRowid;
    st.onUp = onUpstream;
    st.onUpClose = (code, reason) => { if (!st.closed) { send({ type: 'error', error: `The voice session ended (${code}${reason ? `: ${reason.slice(0, 120)}` : ''}).` }); ws.close(); } };
    const mins = Math.min(30, Number(getSetting('live_max_minutes')) || 8);
    st.timer = setTimeout(() => { send({ type: 'notice', text: `Time limit of ${mins} minutes reached.` }); ws.close(); }, mins * 60000);
    send({ type: 'ready', model: st.model, mode: st.mode, maxMinutes: mins });
    pushForm();
    upSend({ realtimeInput: { text: st.mode === 'ask' ? '(The buyer just started the call. Greet them and start.)' : '(The person just opened the voice desk. Greet them and start.)' } });
  }

  function onUpstream(d) {
    let m; try { m = JSON.parse(d.toString()); } catch { return; }
    const sc = m.serverContent;
    if (sc) {
      if (sc.interrupted) { st.interruptions++; send({ type: 'interrupted' }); }
      if (sc.inputTranscription?.text) send({ type: 'user_text', text: sc.inputTranscription.text });
      if (sc.outputTranscription?.text) send({ type: 'agent_text', text: sc.outputTranscription.text });
      for (const p of sc.modelTurn?.parts || []) {
        if (p.inlineData?.data && String(p.inlineData.mimeType || '').startsWith('audio/') && ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(p.inlineData.data, 'base64'));
      }
      if (sc.turnComplete) { st.turns++; send({ type: 'turn_done' }); }
    }
    if (m.toolCall) runTools(m.toolCall.functionCalls);
    if (m.goAway) send({ type: 'notice', text: 'The voice session is about to end.' });
  }

  async function onClient(data, isBinary) {
    if (isBinary) {                                            // 16-bit 16 kHz mono PCM from the mic
      if (st.up?.readyState === WebSocket.OPEN && data.length <= 64000) st.up.send(JSON.stringify({ realtimeInput: { audio: { data: Buffer.from(data).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } }));
      return;
    }
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.type === 'start') return start(m).catch((e) => { console.error('Voice start failed:', e.message); send({ type: 'error', error: 'Could not start the voice session.' }); });
    if (m.type === 'text' && clean(m.text, 500)) return upSend({ realtimeInput: { text: clean(m.text, 500) } });
    if (m.type === 'latency' && m.ms > 50 && m.ms < 20000) return st.latencies.push(Math.round(m.ms));
    if (m.type === 'paid' && st.order && m.orderId === st.order) {
      const p = await db.prepare('SELECT status FROM payments WHERE order_id=?').get(st.order);
      if (p?.status === 'paid') {
        const shop = await db.prepare('SELECT s.id FROM shops s JOIN users u ON u.id=s.user_id WHERE u.email=? ORDER BY s.id DESC LIMIT 1').get(st.user?.email || st.form.email);
        st.outcome = 'shop_opened'; st.refId = shop?.id || null;
        note(`payment succeeded and the shop "${st.form.shop_name}" is now live. Congratulate them in one sentence and say the sign-in details are in their email.`);
      }
    }
    if (m.type === 'pay_failed') note('the person closed the payment window without paying. Ask briefly if they want to try again; if yes, call submit_shop again.');
  }

  async function finish() {
    if (st.closed) return;
    st.closed = true;
    clearTimeout(st.timer);
    try { st.up?.close(); } catch { /* ignore */ }
    if (!st.id) return;
    if (st.mode === 'ask' && st.outcome === 'none' && st.turns > 0) st.outcome = 'answered';
    const avg = st.latencies.length ? Math.round(st.latencies.reduce((a, b) => a + b, 0) / st.latencies.length) : null;
    await db.prepare('UPDATE voice_sessions SET user_id=?, mode=?, language=?, turns=?, interruptions=?, avg_latency_ms=?, duration_ms=?, outcome=?, ref_id=?, actions=? WHERE id=?')
      .run(st.user?.id || null, st.mode, st.language, st.turns, st.interruptions, avg, Date.now() - st.started, st.outcome, st.refId, JSON.stringify(st.actions.slice(0, 100)), st.id)
      .catch((e) => console.error('Voice session log failed:', e.message));
  }

  ws.on('message', (d, isBinary) => { onClient(d, isBinary).catch((e) => console.error('Voice message failed:', e.message)); });
  ws.on('close', () => { release(ip); finish(); });
  ws.on('error', () => {});
}

// Short, non-personal text for the on-screen action log
function summarize(name, r) {
  if (r.ok === false) return r.error ? String(r.error).split(':')[0].slice(0, 120) : 'failed';
  if (name === 'update_form') return r.missing?.length ? `Still needed: ${r.missing.join(', ')}` : 'All required details captured';
  if (name === 'market_price') return r.found ? `${r.found} similar ads in ${r.scope}: ₹${r.low}–₹${r.high} (median ₹${r.median})` : 'No similar ads yet';
  if (name === 'create_ad') return `Ad #${r.ad_id} saved (${r.status})`;
  if (name === 'register_account') return r.already_signed_in ? 'Already signed in' : `Account #${r.user_id} created, password emailed`;
  if (name === 'submit_shop') return `Shop order created: ₹${r.amount_rupees} (${r.plan})`;
  if (name === 'switch_task') return `Switched to: ${r.task}`;
  if (name === 'show_seller_contact') return 'Seller contact shown';
  if (name === 'note_language') return 'Language noted';
  return 'done';
}

// At most 3 open sessions per address
const open = new Map();
const release = (ip) => { const n = (open.get(ip) || 1) - 1; n > 0 ? open.set(ip, n) : open.delete(ip); };

export function attachLiveSocket(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/live/ws') return;
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    if ((open.get(ip) || 0) >= 3) { socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return socket.destroy(); }
    open.set(ip, (open.get(ip) || 0) + 1);
    wss.handleUpgrade(req, socket, head, (ws) => session(ws, ip));
  });
}

// ---------- Impact numbers (aggregates only, no personal data) ----------
export function registerLive(appRaw) {
  const app = safeApp(appRaw);
  app.get('/api/live/stats', async (_req, res) => {
    const w = "created_at >= (NOW() - INTERVAL 30 DAY) AND outcome <> 'open'";
    const done = DONE.map(() => '?').join(',');
    const s = await db.prepare(`SELECT COUNT(*) sessions, COALESCE(SUM(outcome IN (${done})),0) completed, AVG(avg_latency_ms) latency, COALESCE(SUM(duration_ms),0) total_ms,
      AVG(CASE WHEN outcome IN (${done}) THEN duration_ms END) done_ms, COALESCE(SUM(interruptions),0) interruptions FROM voice_sessions WHERE ${w}`).get(...DONE, ...DONE);
    const langs = await db.prepare(`SELECT language, COUNT(*) n FROM voice_sessions WHERE ${w} AND language <> '' GROUP BY language ORDER BY n DESC LIMIT 8`).all();
    const outcomes = await db.prepare(`SELECT outcome, COUNT(*) n FROM voice_sessions WHERE ${w} GROUP BY outcome ORDER BY n DESC`).all();
    const minutes = Number(s.total_ms) / 60000, cpm = Number(getSetting('live_cost_per_min')) || 0;
    res.json({
      enabled: liveReady(), days: 30, sessions: Number(s.sessions), completed: Number(s.completed), interruptions: Number(s.interruptions),
      avgLatencyMs: s.latency === null ? null : Math.round(s.latency), avgTimeToDoneSec: s.done_ms === null ? null : Math.round(s.done_ms / 1000),
      minutes: Math.round(minutes * 10) / 10, costPerTask: cpm && Number(s.completed) ? Math.round((minutes * cpm / Number(s.completed)) * 100) / 100 : null,
      languages: langs.map((l) => ({ language: l.language, n: Number(l.n) })), outcomes: outcomes.map((o) => ({ outcome: o.outcome, n: Number(o.n) })),
    });
  });
}
