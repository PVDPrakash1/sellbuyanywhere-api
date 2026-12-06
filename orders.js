// Online orders: "Buy now" on an ad → delivery address → Razorpay payment of the price plus the service charge (default 2%), paid into
// the site's Razorpay account. A paid order starts as "pending"; the admin confirms it with the seller, then moves it to confirmed,
// shipped, delivered or cancelled (with a Razorpay refund). The buyer gets each change on WhatsApp (and by email), and the admin pays the
// seller outside the site and records it on the order.
import crypto from 'crypto';
import { db, getSetting } from './db.js';
import { JWT_SECRET } from './config.js';
import { clean, adminOnly, safeApp, optAuth, auth, limiter, normalizePhone, isEmail, sendMail, siteUrl } from './util.js';
import { createOrder, razorpay, fulfill } from './routes.js';
import { notify, NOTICES, noticeName, waConfigured, waPost, waTo, template } from './whatsapp.js';
import { inStock, parseList } from './product.js';
import { quoteDelivery } from './delivery.js';

export const STATUS = { awaiting_payment: 'Awaiting payment', pending: 'Pending', confirmed: 'Confirmed', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled', refunded: 'Refunded' };
const ADMIN_SET = ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'];
const NOTE = { pending: 'We are confirming your order with the seller', confirmed: 'The seller has confirmed your order and is preparing it',
  shipped: 'Your order is on the way', delivered: 'Your order has been delivered', cancelled: 'Your order was cancelled', refunded: 'Your money has been refunded to your original payment method; banks take 5 to 7 working days' };
const MAX_TOTAL = 500000;                                    // Razorpay's usual limit per payment (Rs)

const feePct = () => Math.min(Math.max(Number(getSetting('service_fee_percent')) || 0, 0), 30);
const maxQty = () => Math.min(Math.max(Number(getSetting('checkout_max_qty')) || 1, 1), 50);
const excluded = () => String(getSetting('checkout_exclude') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
export const priceFor = (unit, qty, delivery = 0) => { const subtotal = unit * qty, fee = Math.round((subtotal * feePct()) / 100); return { subtotal, fee, delivery, total: subtotal + fee + delivery, fee_percent: feePct() }; };
// Price of one item for the buyer's choice (sizes / weights with their own price), checking stock
function unitFor(l, b, qty) {
  const opts = parseList(l.options);
  if (opts.length) {
    const o = opts[Number(b.option)];
    if (!o || !(o.price >= 1)) return { error: 'Choose an option (size, weight or pack) first.' };
    if (o.stock !== null && o.stock !== undefined && o.stock < qty) return { error: o.stock ? `Only ${o.stock} left of ${o.label}.` : `${o.label} is out of stock.` };
    return { unitPrice: o.price, variant: o.label, option: Number(b.option) };
  }
  if (l.stock !== null && l.stock < qty) return { error: l.stock ? `Only ${l.stock} left.` : 'This item is out of stock.' };
  return { unitPrice: Number(l.price), variant: '', option: null };
}

// Can this ad be bought on the site? (Amazon items and ads with their own buy link go elsewhere; some categories are not products)
export function buyInfo(l) {
  const opts = parseList(l.options);
  const priced = opts.length ? opts.some((o) => o.price >= 1) : Number(l.price) >= 1;
  const ok = getSetting('checkout_enabled') === '1' && !!getSetting('razorpay_key_id') && l.status === 'active' && priced
    && l.source !== 'amazon' && !l.buy_url && !excluded().includes(String(l.category || '').toLowerCase());
  if (!ok) return { can_buy: false };
  if (!inStock(l)) return { can_buy: false, out_of_stock: true };
  const left = !opts.length && l.stock !== null && l.stock !== undefined ? Number(l.stock) : Infinity;
  return { can_buy: true, fee_percent: feePct(), max_qty: Math.max(1, Math.min(maxQty(), left)) };
}
// Take sold items off the stock count (the ad and the chosen option)
async function reduceStock(o) {
  const l = await db.prepare('SELECT stock, options FROM listings WHERE id=?').get(o.listing_id);
  if (!l) return;
  if (l.stock !== null) await db.prepare('UPDATE listings SET stock=GREATEST(stock-?,0) WHERE id=?').run(o.qty, o.listing_id);
  const opts = parseList(l.options), hit = o.variant && opts.find((x) => x.label === o.variant);
  if (hit && hit.stock !== null && hit.stock !== undefined) { hit.stock = Math.max(0, hit.stock - o.qty); await db.prepare('UPDATE listings SET options=? WHERE id=?').run(JSON.stringify(opts), o.listing_id); }
}

export const token = (code) => crypto.createHmac('sha256', JWT_SECRET).update(`order.${code}`).digest('base64url').slice(0, 22);
const tokenOk = (code, t) => { const w = token(code); return typeof t === 'string' && t.length === w.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(w)); };
export const orderLink = (o) => `${siteUrl()}/order/${o.code}?t=${token(o.code)}`;
export const orderRef = (o) => ({ kind: 'order', code: o.code, token: token(o.code) });
const newCode = () => `SB${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString('hex')}`.toUpperCase();
const first = (n) => clean(n, 80).split(/\s+/)[0] || 'there';
const money = (n) => Number(n).toLocaleString('en-IN');
const pub = (o) => ({ code: o.code, listing_id: o.listing_id, item_title: o.item_title, item_image: o.item_image, unit_price: o.unit_price, qty: o.qty, subtotal: o.subtotal,
  fee_percent: Number(o.fee_percent), fee: o.fee, delivery: Number(o.delivery || 0), delivery_note: o.delivery_note || '', total: o.total, name: o.name, phone: o.phone, email: o.email, address: o.address, landmark: o.landmark, city: o.city,
  state: o.state, pincode: o.pincode, status: o.status, status_label: STATUS[o.status] || o.status, payment_id: o.payment_id, paid_at: o.paid_at, created_at: o.created_at, updated_at: o.updated_at });

async function addEvent(orderId, status, note = '', notified = 0) {
  await db.prepare('INSERT INTO order_events (order_id,status,note,notified) VALUES (?,?,?,?)').run(orderId, status, clean(note, 500), notified ? 1 : 0);
}

// Tell the buyer (WhatsApp + email) about a new status
async function tellBuyer(o, status, note = '') {
  const label = STATUS[status] || status, link = orderLink(o), details = note || NOTE[status] || '-';
  let wa = false;
  if (o.wa_updates && o.phone) {
    wa = status === 'pending'
      ? await notify('order', o.phone, { name: first(o.name), code: o.code, item: o.item_title, total: money(o.total), link }, { userId: o.buyer_id, refId: o.id })
      : await notify('order_update', o.phone, { name: first(o.name), code: o.code, item: o.item_title, status: label, note: details, link }, { userId: o.buyer_id, refId: o.id });
  }
  if (o.email) {
    const site = getSetting('site_name');
    sendMail(o.email, status === 'pending' ? `Order ${o.code} received: ${o.item_title}` : `Order ${o.code} is now ${label}`,
      `Hi ${first(o.name)},\n\n${status === 'pending' ? `Thank you for your order. We received your payment of Rs ${money(o.total)}.` : `Your order is now: ${label}.`}\n${details}.\n\n`
      + `Order: ${o.code}\nItem: ${o.item_title} × ${o.qty}\nPrice: Rs ${money(o.subtotal)}\nService charge (${Number(o.fee_percent)}%): Rs ${money(o.fee)}\n${Number(o.delivery) ? `Delivery: Rs ${money(o.delivery)}\n` : ''}Total paid: Rs ${money(o.total)}\n`
      + `Deliver to: ${o.name}, ${o.address}${o.landmark ? `, ${o.landmark}` : ''}, ${o.city} ${o.pincode}\n\nTrack your order: ${link}\n\nThanks,\n${site}`);
  }
  return wa;
}

// Called from the payment step (routes.js fulfill) once Razorpay confirms the money
export async function orderPaid(meta, paymentId) {
  const o = await db.prepare('SELECT * FROM orders WHERE id=?').get(meta.orderId);
  if (!o) return { kind: 'order' };
  const r = await db.prepare("UPDATE orders SET status='pending', payment_id=?, paid_at=NOW() WHERE id=? AND status='awaiting_payment'").run(paymentId, o.id);
  if (r.changes) {
    const paid = { ...o, status: 'pending', payment_id: paymentId };
    await reduceStock(o).catch((e) => console.error('Stock update:', e.message));
    const wa = await tellBuyer(paid, 'pending').catch(() => false);
    await addEvent(o.id, 'pending', 'Payment received. We are confirming the order with the seller.', wa);
    const seller = await db.prepare('SELECT u.name, u.phone, u.email, s.name shop, s.phone shop_phone, l.phone ad_phone FROM listings l LEFT JOIN users u ON u.id=l.user_id LEFT JOIN shops s ON s.id=l.shop_id WHERE l.id=?').get(o.listing_id).catch(() => null);
    sendMail(getSetting('support_email'), `New order ${o.code}: ${o.item_title} (Rs ${money(o.total)})`,
      `A new order was paid. Confirm it with the seller, then update the status in Admin > Orders.\n\nOrder: ${o.code}\nItem: ${o.item_title} × ${o.qty} (ad #${o.listing_id}: ${siteUrl()}/ad/${o.listing_id})\n`
      + `Price Rs ${money(o.subtotal)} + service charge Rs ${money(o.fee)}${Number(o.delivery) ? ` + delivery Rs ${money(o.delivery)} (${o.delivery_note})` : ''} = Rs ${money(o.total)}\nRazorpay payment: ${paymentId}\n\n`
      + `Seller: ${seller?.name || '-'}${seller?.shop ? ` (shop: ${seller.shop})` : ''}\nSeller phone: ${[seller?.ad_phone, seller?.shop_phone, seller?.phone].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ') || '-'}\nSeller email: ${seller?.email || '-'}\n\n`
      + `Buyer: ${o.name}, ${o.phone}${o.email ? `, ${o.email}` : ''}\nAddress: ${o.address}${o.landmark ? `, ${o.landmark}` : ''}, ${o.city}, ${o.state} ${o.pincode}\n\nAdmin: ${siteUrl()}/admin`);
  }
  return orderRef(o);
}

// Payments where the buyer closed the window before the site heard back: ask Razorpay every 15 minutes
export async function reconcilePayments() {
  const r = razorpay();
  if (r) {
    const list = await db.prepare("SELECT * FROM payments WHERE status='created' AND created_at < (NOW() - INTERVAL 3 MINUTE) AND created_at > (NOW() - INTERVAL 2 DAY) ORDER BY id DESC LIMIT 25").all();
    for (const p of list) {
      try { const got = (await r.orders.fetchPayments(p.order_id)).items?.find((x) => x.status === 'captured'); if (got) await fulfill(p, got.id); }
      catch (e) { console.error('Payment check', p.order_id, e.error?.description || e.message); }
    }
  }
  await db.prepare("DELETE FROM orders WHERE status='awaiting_payment' AND created_at < (NOW() - INTERVAL 7 DAY)").run();
}

export function registerOrders(appRaw) {
  const app = safeApp(appRaw), A = adminOnly;

  // ---------- Buyer ----------
  // Delivery estimate while the buyer types their address
  app.post('/api/orders/quote', limiter(120), async (req, res) => {
    const b = req.body;
    const l = await db.prepare('SELECT * FROM listings WHERE id=?').get(Number(b.listing_id) || 0);
    if (!l || !buyInfo(l).can_buy) return res.status(400).json({ error: 'This item cannot be bought online.' });
    const qty = Math.min(Math.max(Math.round(Number(b.qty) || 1), 1), maxQty());
    const u = unitFor(l, b, qty);
    if (u.error) return res.status(400).json({ error: u.error });
    const ship = await quoteDelivery(l, { qty, option: u.option, city: clean(b.city, 80), state: clean(b.state, 60), subtotal: u.unitPrice * qty });
    res.json({ ...priceFor(u.unitPrice, qty, ship.delivery || 0), delivery: ship.delivery, delivery_label: ship.label, zone: ship.zone });
  });

  app.post('/api/orders', limiter(20), optAuth, async (req, res) => {
    const b = req.body;
    const l = await db.prepare('SELECT * FROM listings WHERE id=?').get(Number(b.listing_id) || 0);
    if (!l || !buyInfo(l).can_buy) return res.status(400).json({ error: 'This item cannot be bought online. Contact the seller instead.' });
    if (req.user && req.user.id === l.user_id) return res.status(400).json({ error: 'This is your own ad.' });
    const qty = Math.min(Math.max(Math.round(Number(b.qty) || 1), 1), maxQty());
    const u = unitFor(l, b, qty);
    if (u.error) return res.status(400).json({ error: u.error });
    const { unitPrice, variant } = u;
    const f = { name: clean(b.name, 120), phone: normalizePhone(b.phone), email: clean(b.email, 190).toLowerCase(), address: clean(b.address, 400), landmark: clean(b.landmark, 160),
      city: clean(b.city, 80), state: clean(b.state, 60), pincode: String(b.pincode || '').replace(/\s/g, '') };
    if (!f.name || !f.address || !f.city) return res.status(400).json({ error: 'Enter your name, full address and city.' });
    if (!f.phone) return res.status(400).json({ error: 'Enter a valid 10-digit mobile number.' });
    if (!/^[1-9]\d{5}$/.test(f.pincode)) return res.status(400).json({ error: 'Enter a valid 6-digit PIN code.' });
    if (f.email && !isEmail(f.email)) return res.status(400).json({ error: 'Check the email address, or leave it empty.' });
    if (!f.email && req.user) f.email = req.user.email;
    const ship = await quoteDelivery(l, { qty, option: u.option, city: f.city, state: f.state, subtotal: unitPrice * qty });
    const p = priceFor(unitPrice, qty, ship.delivery || 0);
    if (p.total > MAX_TOTAL) return res.status(400).json({ error: `Online payment is limited to Rs ${money(MAX_TOTAL)}. Contact the seller for this item.` });
    let id, code;
    for (let i = 0; i < 5 && !id; i++) {
      code = newCode();
      try {
        id = (await db.prepare(`INSERT INTO orders (code,listing_id,seller_id,shop_id,buyer_id,item_title,item_image,unit_price,qty,subtotal,fee_percent,fee,total,name,phone,email,address,landmark,city,state,pincode,wa_updates,variant,delivery,delivery_note)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(code, l.id, l.user_id, l.shop_id, req.user?.id || null, (variant ? `${l.title} (${variant})` : l.title).slice(0, 160), l.image || '', unitPrice, qty, p.subtotal, p.fee_percent, p.fee, p.total,
          f.name, f.phone, f.email, f.address, f.landmark, f.city, f.state, f.pincode, b.wa_updates === false ? 0 : 1, variant, p.delivery, ship.label.slice(0, 160))).lastInsertRowid;
      } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
    }
    const rp = await createOrder('order', p.total, { orderId: id, code }, req.user?.id || null);
    await db.prepare('UPDATE orders SET rp_order_id=? WHERE id=?').run(rp.orderId, id);
    await addEvent(id, 'awaiting_payment', 'Order created, waiting for payment');
    res.status(201).json({ ...rp, label: `Order ${code}`, code, token: token(code) });
  });

  app.get('/api/orders/mine', auth, async (req, res) => res.json((await db.prepare("SELECT * FROM orders WHERE buyer_id=? AND status<>'awaiting_payment' ORDER BY id DESC LIMIT 100").all(req.user.id))
    .map((o) => ({ ...pub(o), token: token(o.code) }))));
  // Sellers see orders for their items, without the buyer's contact details (the site handles delivery with them)
  app.get('/api/orders/selling', auth, async (req, res) => res.json((await db.prepare("SELECT code,listing_id,item_title,qty,unit_price,subtotal,status,city,created_at FROM orders WHERE seller_id=? AND status<>'awaiting_payment' ORDER BY id DESC LIMIT 100").all(req.user.id))
    .map((o) => ({ ...o, status_label: STATUS[o.status] || o.status }))));

  app.get('/api/orders/:code', limiter(120), optAuth, async (req, res) => {
    const o = await db.prepare('SELECT * FROM orders WHERE code=?').get(clean(req.params.code, 20).toUpperCase());
    if (!o || !(tokenOk(o.code, String(req.query.t || '')) || (req.user && (req.user.id === o.buyer_id || req.user.role === 'admin')))) return res.status(404).json({ error: 'Order not found. Open the link from your WhatsApp message or email, or sign in.' });
    const events = await db.prepare("SELECT status,note,created_at FROM order_events WHERE order_id=? AND status<>'awaiting_payment' ORDER BY id").all(o.id);
    res.json({ ...pub(o), events: events.map((e) => ({ ...e, label: STATUS[e.status] || e.status })), seller_contact: getSetting('support_phone') });
  });

  // ---------- Admin ----------
  const SELLER = `u.name seller_name, u.phone seller_phone, u.email seller_email, s.name shop_name, s.phone shop_phone, l.phone ad_phone, l.status ad_status`;
  const JOINS = 'LEFT JOIN users u ON u.id=o.seller_id LEFT JOIN shops s ON s.id=o.shop_id LEFT JOIN listings l ON l.id=o.listing_id';
  app.get('/api/admin/orders', ...A, async (req, res) => {
    const st = clean(req.query.status, 20), q = `%${clean(req.query.q, 60)}%`, page = Math.max(1, Number(req.query.page) || 1);
    const where = [st === 'all' ? '1=1' : st ? 'o.status=?' : "o.status<>'awaiting_payment'", '(o.code LIKE ? OR o.name LIKE ? OR o.phone LIKE ? OR o.item_title LIKE ?)'];
    const args = [...(st && st !== 'all' ? [st] : []), q, q, q, q];
    const rows = await db.prepare(`SELECT o.*, ${SELLER} FROM orders o ${JOINS} WHERE ${where.join(' AND ')} ORDER BY o.id DESC LIMIT 50 OFFSET ?`).all(...args, (page - 1) * 50);
    const counts = Object.fromEntries((await db.prepare('SELECT status, COUNT(*) n FROM orders GROUP BY status').all()).map((r) => [r.status, Number(r.n)]));
    const money24 = await db.prepare("SELECT COALESCE(SUM(total),0) total, COALESCE(SUM(fee),0) fee FROM orders WHERE status NOT IN ('awaiting_payment','cancelled','refunded')").get();
    res.json({ rows: rows.map((o) => ({ ...o, status_label: STATUS[o.status] || o.status, link: orderLink(o) })), counts, totals: { total: Number(money24.total), fee: Number(money24.fee) }, statuses: STATUS });
  });
  app.get('/api/admin/orders/:id', ...A, async (req, res) => {
    const o = await db.prepare(`SELECT o.*, ${SELLER} FROM orders o ${JOINS} WHERE o.id=?`).get(req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found.' });
    res.json({ ...o, status_label: STATUS[o.status], link: orderLink(o),
      events: (await db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(o.id)).map((e) => ({ ...e, label: STATUS[e.status] || e.status })),
      messages: await db.prepare("SELECT kind,status,detail,created_at FROM notify_log WHERE ref_id=? AND kind IN ('order','order_update') ORDER BY id").all(o.id) });
  });
  app.put('/api/admin/orders/:id', ...A, async (req, res) => {
    const o = await db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    if (!o) return res.status(404).json({ error: 'Order not found.' });
    const b = req.body;
    if (b.payout_status !== undefined) await db.prepare('UPDATE orders SET payout_status=?, payout_note=? WHERE id=?').run(b.payout_status === 'paid' ? 'paid' : 'unpaid', clean(b.payout_note, 300), o.id);
    if (b.admin_note !== undefined) await db.prepare('UPDATE orders SET admin_note=? WHERE id=?').run(clean(b.admin_note, 3000), o.id);
    let wa = null;
    if (b.status && b.status !== o.status) {
      if (!ADMIN_SET.includes(b.status)) return res.status(400).json({ error: 'Unknown status.' });
      if (!o.payment_id) return res.status(400).json({ error: 'This order has not been paid yet.' });
      if (o.status === 'refunded') return res.status(400).json({ error: 'This order was refunded.' });
      await db.prepare('UPDATE orders SET status=? WHERE id=?').run(b.status, o.id);
      const note = clean(b.note, 300);
      wa = b.notify === false ? false : await tellBuyer({ ...o, status: b.status }, b.status, note);
      await addEvent(o.id, b.status, note || NOTE[b.status] || '', wa);
    }
    res.json({ ok: true, whatsapp: wa });
  });
  app.post('/api/admin/orders/:id/refund', ...A, async (req, res) => {
    const o = await db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    if (!o?.payment_id) return res.status(400).json({ error: 'This order has no payment to refund.' });
    if (o.status === 'refunded') return res.status(400).json({ error: 'Already refunded.' });
    const r = razorpay();
    if (!r) return res.status(503).json({ error: 'Razorpay is not set up.' });
    const amount = Math.min(Math.round(Number(req.body.amount) || o.total), o.total);
    let refund;
    try { refund = await r.payments.refund(o.payment_id, { amount: amount * 100, notes: { order: o.code } }); }
    catch (e) { return res.status(502).json({ error: `Razorpay: ${e.error?.description || e.message}` }); }
    await db.prepare("UPDATE orders SET status='refunded', refund_id=? WHERE id=?").run(refund.id, o.id);
    const note = `Rs ${money(amount)} refunded to your original payment method; banks take 5 to 7 working days`;
    const wa = await tellBuyer({ ...o, status: 'refunded' }, 'refunded', note);
    await addEvent(o.id, 'refunded', `${note} (refund ${refund.id})`, wa);
    res.json({ ok: true, refund: refund.id });
  });
  app.post('/api/admin/orders/:id/check-payment', ...A, async (req, res) => {
    const o = await db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
    const p = o?.rp_order_id && (await db.prepare('SELECT * FROM payments WHERE order_id=?').get(o.rp_order_id));
    if (!p) return res.status(404).json({ error: 'No payment for this order.' });
    const r = razorpay();
    if (!r) return res.status(503).json({ error: 'Razorpay is not set up.' });
    const got = (await r.orders.fetchPayments(p.order_id)).items || [];
    const ok = got.find((x) => x.status === 'captured');
    if (ok && p.status !== 'paid') await fulfill(p, ok.id);
    res.json({ paid: !!ok, attempts: got.map((x) => ({ id: x.id, status: x.status, method: x.method, error: x.error_description })) });
  });

  // WhatsApp notification templates: what to create in WhatsApp Manager, and a test send
  app.get('/api/admin/wa-templates', ...A, async (_req, res) => res.json({ configured: waConfigured(), lang: getSetting('wa_utility_lang') || 'en',
    items: Object.entries(NOTICES).map(([kind, n]) => ({ kind, label: n.label, setting: n.setting, name: noticeName(kind), suggested: n.suggested, text: n.text, vars: n.vars })),
    recent: await db.prepare('SELECT kind,phone,status,detail,created_at FROM notify_log ORDER BY id DESC LIMIT 30').all() }));
  app.post('/api/admin/wa-templates/test', ...A, async (req, res) => {
    const n = NOTICES[req.body.kind], phone = normalizePhone(req.body.phone);
    if (!n) return res.status(400).json({ error: 'Unknown message.' });
    if (!waConfigured()) return res.status(400).json({ error: 'Add the WhatsApp access token and phone number ID in Settings first.' });
    if (!noticeName(req.body.kind)) return res.status(400).json({ error: `Type the approved template name for "${n.label}" in Settings first.` });
    if (!phone) return res.status(400).json({ error: 'Enter a 10-digit mobile number.' });
    const sample = { name: first(req.user.name || 'Admin'), email: req.user.email, link: `${siteUrl()}/login`, shop: 'Test Shop', title: 'Test ad', state: 'live now', code: 'SBTEST1',
      item: 'Test item', total: '1,020', status: 'Confirmed', note: 'This is a test message' };
    try { const id = await waPost({ to: waTo(phone), ...template(noticeName(req.body.kind), getSetting('wa_utility_lang') || 'en', n.vars.map((v) => sample[v])) }); res.json({ ok: true, id }); }
    catch (e) { res.status(502).json({ error: e.message }); }
  });
}
