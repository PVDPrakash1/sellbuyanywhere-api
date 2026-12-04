// Admin > Promote: invite users to open a shop by email (free, uses the site's mail server) and by WhatsApp.
// WhatsApp goes out only to people who opted in themselves (ticked the box when signing up, turned it on in My account,
// confirmed from the email link, or replied START), through Meta's official WhatsApp Cloud API with an approved Marketing template.
// Replies of STOP turn WhatsApp offers off; every email carries an unsubscribe link. Each campaign reaches a person at most once.
import crypto from 'crypto';
import { db, getSetting } from './db.js';
import { JWT_SECRET } from './config.js';
import { clean, adminOnly, safeApp, sendMail, mailReady, siteUrl, normalizePhone, isEmail, limiter } from './util.js';

const STOP = /^(stop|unsubscribe|stop promotions|no|ఆపు|ఆపండి)$/i;
const START = /^(start|subscribe|yes|unstop)$/i;
const RANK = { sent: 1, delivered: 2, read: 3 };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let job = null;                                             // the one send running now (or the last one), shown in Admin > Promote

// ---- Signed links for emails (no sign-in needed) ----
const sig = (action, id) => crypto.createHmac('sha256', JWT_SECRET).update(`${action}.${id}`).digest('base64url').slice(0, 24);
const okSig = (action, id, s) => { const want = sig(action, id); return typeof s === 'string' && s.length === want.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(want)); };
const link = (action, id) => `${siteUrl()}/api/u/${action}?u=${id}&s=${sig(action, id)}`;

// ---- Who gets a campaign ----
const REAL = "u.role='user' AND u.status='active' AND u.email NOT LIKE '%.local' AND u.email NOT LIKE '%@demo.sellbuyanywhere.com'";
const NO_SHOP = 'NOT EXISTS (SELECT 1 FROM shops s WHERE s.user_id=u.id)';
const CITY = "(SELECT l.city FROM listings l WHERE l.user_id=u.id AND l.source<>'amazon' ORDER BY l.id DESC LIMIT 1)";
const audienceSql = (audience) => (audience === 'all' ? REAL : `${REAL} AND ${NO_SHOP}`);
const notSent = "NOT EXISTS (SELECT 1 FROM promo_log p WHERE p.campaign=? AND p.user_id=u.id AND p.channel=? AND p.status<>'failed')";
const first = (n) => clean(n, 80).split(/\s+/)[0] || 'there';
const shopLink = (src) => `${siteUrl()}/open-shop?utm_source=${src}&utm_campaign=promo`;

export const DEFAULTS = {
  campaign: 'open-shop',
  subject: '{name}, open your own shop on {site}',
  body: 'Hi {name},\n\nThanks for being part of {site}. Did you know you can open your own shop page in a few minutes?\n\n'
    + '• All your products on one page with your name\n• Buyers call or WhatsApp you directly\n• Listed in "Browse shops" in {city}\n\n'
    + 'Open your shop: {link}\n\nYou can even open it by talking: our AI asks the questions and fills in the details for you.\n\nThanks,\n{site}',
  wa: 'Hi {name}, open your own shop on {site} and reach more buyers in {city}. It takes a few minutes: {link}',
};
const fill = (t, u, src) => String(t).replace(/\{name\}/g, first(u.name)).replace(/\{city\}/g, u.city || 'your city')
  .replace(/\{site\}/g, getSetting('site_name')).replace(/\{link\}/g, shopLink(src));

// ---- WhatsApp Cloud API ----
const waMissing = () => [['wa_token', 'access token'], ['wa_phone_id', 'phone number ID'], ['wa_template', 'template name']].filter(([k]) => !getSetting(k)).map(([, l]) => l);
export const waReady = () => waMissing().length === 0;
const waTo = (phone) => String(phone).replace(/\D/g, '').replace(/^0/, '91');
async function waPost(body) {
  const r = await fetch(`https://graph.facebook.com/${clean(getSetting('wa_api_version'), 10) || 'v24.0'}/${clean(getSetting('wa_phone_id'), 40)}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${getSetting('wa_token')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }), signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = new Error(d.error ? `${d.error.message}${d.error.error_data?.details ? ` (${d.error.error_data.details})` : ''} [code ${d.error.code}]` : `WhatsApp answered ${r.status}`); e.code = d.error?.code; throw e; }
  return d.messages?.[0]?.id || '';
}
function waTemplate(u) {
  const vars = String(getSetting('wa_template_vars') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const val = { name: first(u.name), city: u.city || 'your city', link: shopLink('whatsapp'), site: getSetting('site_name') };
  const params = vars.map((v) => ({ type: 'text', text: String(val[v] ?? v) }));
  return { type: 'template', template: { name: clean(getSetting('wa_template'), 120), language: { code: clean(getSetting('wa_template_lang'), 10) || 'en' }, ...(params.length ? { components: [{ type: 'body', parameters: params }] } : {}) } };
}
const sent24h = async () => Number((await db.prepare("SELECT COUNT(*) n FROM promo_log WHERE channel='whatsapp' AND status<>'failed' AND created_at > (NOW() - INTERVAL 24 HOUR)").get()).n);
const dailyMax = () => Math.max(0, Number(getSetting('wa_daily_max')) || 250);

// ---- Sending ----
async function log(campaign, userId, channel, status, msgId = null, detail = '') {
  await db.prepare('INSERT INTO promo_log (campaign,user_id,channel,status,msg_id,detail) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE status=VALUES(status), msg_id=VALUES(msg_id), detail=VALUES(detail), created_at=NOW()')
    .run(campaign, userId, channel, status, msgId, clean(detail, 300));
}
async function emailOne(u, subject, body) {
  const site = getSetting('site_name'), unsub = link('unsubscribe', u.id);
  const text = `${fill(body, u, 'email')}\n\n---\n`
    + `${u.wa_optin ? '' : `Want shop tips and buyer updates on WhatsApp? Turn them on: ${link('wa-optin', u.id)}\n`}`
    + `You get this email because you have an account on ${site}. Stop these emails: ${unsub}`;
  return sendMail(u.email, fill(subject, u, 'email'), text, { headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
}

async function run(channel, campaign, people, send, gap) {
  job = { channel, campaign, total: people.length, sent: 0, failed: 0, done: false, stopped: false, error: '', startedAt: new Date().toISOString() };
  const me = job;
  for (const u of people) {
    if (me.stopped) break;
    try {
      const id = await send(u);
      if (id === false) throw new Error('The mail server did not accept it (check SMTP settings in .env).');
      await log(campaign, u.id, channel, 'sent', typeof id === 'string' ? id : null); me.sent++;
    } catch (e) {
      me.failed++; me.error = e.message;
      await log(campaign, u.id, channel, 'failed', null, e.message).catch(() => {});
      // The same error for the first sends means a setup problem (token, template, SMTP): stop instead of failing everyone
      if (!me.sent && me.failed >= 3) { me.stopped = true; me.error = `Stopped after 3 failures: ${e.message}`; }
      if ([190, 131031, 132001, 132000, 132012].includes(e.code)) { me.stopped = true; me.error = `Stopped: ${e.message}`; }
    }
    await pause(gap);
  }
  me.done = true;
}

export function registerPromote(appRaw) {
  const app = safeApp(appRaw), A = adminOnly;

  app.get('/api/admin/promote/status', ...A, async (_req, res) => {
    const c = async (where) => Number((await db.prepare(`SELECT COUNT(*) n FROM users u WHERE ${where}`).get()).n);
    res.json({
      mail: mailReady(), wa: waReady(), waMissing: waMissing(), sent24h: await sent24h(), dailyMax: dailyMax(), job,
      webhook: `${siteUrl()}/api/wa/webhook`, defaults: DEFAULTS, site: getSetting('site_name'),
      counts: {
        users: await c(REAL), noShop: await c(`${REAL} AND ${NO_SHOP}`),
        email: await c(`${REAL} AND u.email_optout=0`), emailNoShop: await c(`${REAL} AND u.email_optout=0 AND ${NO_SHOP}`),
        phone: await c(`${REAL} AND u.phone<>''`), wa: await c(`${REAL} AND u.wa_optin=1 AND u.phone<>''`), waNoShop: await c(`${REAL} AND u.wa_optin=1 AND u.phone<>'' AND ${NO_SHOP}`),
      },
      campaigns: await db.prepare('SELECT campaign, channel, status, COUNT(*) n, MAX(created_at) last FROM promo_log GROUP BY campaign, channel, status ORDER BY last DESC LIMIT 40').all(),
    });
  });

  // Send to one address/number first, to see how it looks
  app.post('/api/admin/promote/test', ...A, async (req, res) => {
    const b = req.body, me = { id: req.user.id, name: req.user.name || 'Admin', city: '', wa_optin: 0 };
    if (b.channel === 'whatsapp') {
      if (!waReady()) return res.status(400).json({ error: `Add the WhatsApp ${waMissing().join(', ')} in Settings first.` });
      const phone = normalizePhone(b.to);
      if (!phone) return res.status(400).json({ error: 'Enter a 10-digit mobile number that has WhatsApp.' });
      try { const id = await waPost({ to: waTo(phone), ...waTemplate(me) }); return res.json({ ok: true, id }); }
      catch (e) { return res.status(502).json({ error: e.message }); }
    }
    const to = clean(b.to, 120);
    if (!isEmail(to)) return res.status(400).json({ error: 'Enter an email address.' });
    if (!mailReady()) return res.status(400).json({ error: 'The mail server is not set up: add SMTP_HOST, SMTP_USER and SMTP_PASS to the server .env file.' });
    const ok = await emailOne({ ...me, email: to }, clean(b.subject, 200) || DEFAULTS.subject, clean(b.body, 5000) || DEFAULTS.body);
    ok ? res.json({ ok: true }) : res.status(502).json({ error: 'The mail server did not accept the message. Check the SMTP settings.' });
  });

  app.post('/api/admin/promote/send', ...A, async (req, res) => {
    if (job && !job.done) return res.status(409).json({ error: 'A send is already running. Wait for it to finish or stop it.' });
    const b = req.body, channel = b.channel === 'whatsapp' ? 'whatsapp' : 'email';
    const campaign = clean(b.campaign, 60).toLowerCase().replace(/[^a-z0-9-]+/g, '-') || DEFAULTS.campaign;
    const limit = Math.min(Math.max(Number(b.limit) || 200, 1), 2000);
    const where = `${audienceSql(b.audience)} AND ${notSent}`;
    if (channel === 'email') {
      if (!mailReady()) return res.status(400).json({ error: 'The mail server is not set up: add SMTP_HOST, SMTP_USER and SMTP_PASS to the server .env file.' });
      const subject = clean(b.subject, 200) || DEFAULTS.subject, body = clean(b.body, 5000) || DEFAULTS.body;
      const people = await db.prepare(`SELECT u.id,u.name,u.email,u.wa_optin,${CITY} city FROM users u WHERE ${where} AND u.email_optout=0 ORDER BY u.id LIMIT ?`).all(campaign, 'email', limit);
      if (!people.length) return res.status(400).json({ error: 'Nobody left to email in this campaign. Use a new campaign name to send again.' });
      run('email', campaign, people, (u) => emailOne(u, subject, body), 1500).catch((e) => { job.done = true; job.error = e.message; });
      return res.json({ ok: true, total: people.length });
    }
    if (!waReady()) return res.status(400).json({ error: `Add the WhatsApp ${waMissing().join(', ')} in Settings first.` });
    const room = Math.min(limit, dailyMax() - (await sent24h()));
    if (room <= 0) return res.status(400).json({ error: `The limit of ${dailyMax()} WhatsApp promotions in 24 hours is reached. Try again later.` });
    const people = await db.prepare(`SELECT u.id,u.name,u.phone,${CITY} city FROM users u WHERE ${where} AND u.wa_optin=1 AND u.phone<>'' ORDER BY u.id LIMIT ?`).all(campaign, 'whatsapp', room);
    if (!people.length) return res.status(400).json({ error: 'No opted-in WhatsApp users left in this campaign.' });
    run('whatsapp', campaign, people, (u) => waPost({ to: waTo(u.phone), ...waTemplate(u) }), 400).catch((e) => { job.done = true; job.error = e.message; });
    res.json({ ok: true, total: people.length });
  });
  app.post('/api/admin/promote/stop', ...A, async (_req, res) => { if (job) job.stopped = true; res.json({ ok: true }); });

  // People to message by hand from your own WhatsApp (one click opens a chat with the text filled in)
  app.get('/api/admin/promote/people', ...A, async (req, res) => {
    const campaign = clean(req.query.campaign, 60) || DEFAULTS.campaign;
    const who = req.query.who === 'all' ? "u.phone<>''" : "u.wa_optin=1 AND u.phone<>''";
    const rows = await db.prepare(`SELECT u.id,u.name,u.phone,u.email,u.wa_optin,u.created_at,${CITY} city,
        EXISTS (SELECT 1 FROM shops s WHERE s.user_id=u.id) has_shop,
        (SELECT MAX(p.created_at) FROM promo_log p WHERE p.user_id=u.id AND p.campaign=? AND p.channel IN ('whatsapp','wa_manual') AND p.status<>'failed') sent_at
      FROM users u WHERE ${audienceSql(req.query.audience)} AND ${who} ORDER BY u.wa_optin DESC, sent_at IS NOT NULL, u.id DESC LIMIT 500`).all(campaign);
    const text = clean(req.query.text, 1000) || DEFAULTS.wa;
    res.json(rows.map((u) => ({ ...u, has_shop: !!u.has_shop, wa_optin: !!u.wa_optin, wa_url: `https://wa.me/${waTo(u.phone)}?text=${encodeURIComponent(fill(text, u, 'whatsapp'))}` })));
  });
  app.post('/api/admin/promote/mark', ...A, async (req, res) => {
    const uid = Number(req.body.user_id);
    if (!uid) return res.status(400).json({ error: 'Missing user.' });
    await log(clean(req.body.campaign, 60) || DEFAULTS.campaign, uid, 'wa_manual', 'sent');
    res.json({ ok: true });
  });

  // ---- Links from the emails ----
  const page = (res, title, body, code = 200) => res.status(code).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;background:#f6f5fb;color:#1d1b2e;display:grid;place-items:center;min-height:100vh;margin:0}main{background:#fff;padding:32px;border-radius:16px;max-width:440px;box-shadow:0 8px 30px #0001;text-align:center}button{background:#463acb;color:#fff;border:0;border-radius:10px;padding:12px 22px;font-size:16px;cursor:pointer}a{color:#463acb}</style></head>
<body><main><h1>${title}</h1>${body}<p><a href="${siteUrl()}">Go to ${getSetting('site_name')}</a></p></main></body></html>`);
  const who = async (req) => { const id = Number(req.query.u || req.body?.u); return id && okSig(req.params.action, id, String(req.query.s || req.body?.s || '')) ? db.prepare('SELECT id,phone,wa_optin FROM users WHERE id=?').get(id) : null; };
  const form = (req, label) => `<form method="post"><input type="hidden" name="u" value="${Number(req.query.u)}"><input type="hidden" name="s" value="${clean(req.query.s, 40).replace(/[^\w-]/g, '')}"><button>${label}</button></form>`;
  // GET shows a button and POST does it, so email scanners that open links cannot change anything
  app.get('/api/u/:action(unsubscribe|wa-optin)', limiter(60), async (req, res) => {
    if (!(await who(req))) return page(res, 'Link not valid', '<p>This link is not valid. You can change your choices in My account.</p>', 400);
    req.params.action === 'unsubscribe' ? page(res, 'Stop promotional emails?', `<p>You will still get emails about your account and your ads.</p>${form(req, 'Unsubscribe')}`)
      : page(res, 'Get offers on WhatsApp?', `<p>We will send shop tips, offers and buyer updates to your WhatsApp. Reply STOP any time to stop.</p>${form(req, 'Yes, send me WhatsApp updates')}`);
  });
  app.post('/api/u/:action(unsubscribe|wa-optin)', limiter(60), async (req, res) => {
    const u = await who(req);
    if (!u) return page(res, 'Link not valid', '<p>This link is not valid. You can change your choices in My account.</p>', 400);
    if (req.params.action === 'unsubscribe') { await db.prepare('UPDATE users SET email_optout=1 WHERE id=?').run(u.id); return page(res, 'You are unsubscribed', '<p>We will not send you promotional emails any more.</p>'); }
    if (!u.phone) return page(res, 'Add your mobile number', `<p>Add your mobile number in <a href="${siteUrl()}/dashboard">My account</a> and tick "Send me offers on WhatsApp".</p>`);
    await db.prepare('UPDATE users SET wa_optin=1, wa_optin_at=NOW() WHERE id=?').run(u.id);
    page(res, 'WhatsApp updates are on ✅', `<p>We will message ${u.phone}. Reply STOP on WhatsApp any time to stop.</p>`);
  });

  // ---- WhatsApp webhook: delivery reports and STOP / START replies ----
  app.get('/api/wa/webhook', (req, res) => {
    const want = getSetting('wa_verify_token');
    if (want && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === want) return res.type('text').send(String(req.query['hub.challenge'] || ''));
    res.sendStatus(403);
  });
  app.post('/api/wa/webhook', async (req, res) => {
    const secret = getSetting('wa_app_secret');
    if (secret) {
      const got = String(req.get('x-hub-signature-256') || ''), want = `sha256=${crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex')}`;
      if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return res.sendStatus(401);
    }
    res.sendStatus(200);                                     // answer Meta at once, then handle
    for (const entry of req.body?.entry || []) for (const ch of entry.changes || []) {
      const v = ch.value || {};
      for (const m of v.messages || []) {
        const said = clean(m.text?.body || m.button?.text || m.button?.payload || m.interactive?.button_reply?.title || '', 40);
        const phone = normalizePhone(m.from);
        if (!phone || !(STOP.test(said) || START.test(said))) continue;
        const on = START.test(said) ? 1 : 0;
        const r = await db.prepare('UPDATE users SET wa_optin=?, wa_optin_at=IF(?,NOW(),wa_optin_at) WHERE phone=?').run(on, on, phone).catch(() => null);
        if (r?.changes) waPost({ to: m.from, type: 'text', text: { body: on ? `WhatsApp updates from ${getSetting('site_name')} are on. Reply STOP any time to stop.` : `You will not get offers from ${getSetting('site_name')} on WhatsApp any more. Reply START to turn them back on.` } }).catch(() => {});
      }
      for (const s of v.statuses || []) {
        const row = await db.prepare('SELECT id,user_id,status FROM promo_log WHERE msg_id=?').get(String(s.id || '')).catch(() => null);
        if (!row) continue;
        if (s.status === 'failed') {
          const e = s.errors?.[0] || {};
          await db.prepare("UPDATE promo_log SET status='failed', detail=? WHERE id=?").run(clean(`${e.title || e.message || 'Failed'} [code ${e.code}]`, 300), row.id);
          if (e.code === 131050) await db.prepare('UPDATE users SET wa_optin=0 WHERE id=?').run(row.user_id);   // the person stopped marketing messages in WhatsApp
        } else if ((RANK[s.status] || 0) > (RANK[row.status] || 0)) await db.prepare('UPDATE promo_log SET status=? WHERE id=?').run(s.status, row.id);
      }
    }
  });
}
