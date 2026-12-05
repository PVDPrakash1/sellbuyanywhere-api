// WhatsApp Cloud API (Meta): send messages and account/order notifications.
// Business-started messages must use templates approved in WhatsApp Manager. Notifications use Utility templates, one per event;
// leave a template name blank in Admin > Settings to switch that notification off. Every send is logged in notify_log.
import { db, getSetting } from './db.js';
import { clean, siteUrl } from './util.js';

export const waConfigured = () => !!(getSetting('wa_token') && getSetting('wa_phone_id'));
export const waTo = (phone) => String(phone).replace(/\D/g, '').replace(/^0/, '91').replace(/^(\d{10})$/, '91$1');

export async function waPost(body) {
  const r = await fetch(`https://graph.facebook.com/${clean(getSetting('wa_api_version'), 10) || 'v24.0'}/${clean(getSetting('wa_phone_id'), 40)}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${getSetting('wa_token')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...body }), signal: AbortSignal.timeout(20000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) { const e = new Error(d.error ? `${d.error.message}${d.error.error_data?.details ? ` (${d.error.error_data.details})` : ''} [code ${d.error.code}]` : `WhatsApp answered ${r.status}`); e.code = d.error?.code; throw e; }
  return d.messages?.[0]?.id || '';
}

// Template parameters may not contain new lines, tabs or more than 4 spaces in a row, and may not be empty
const param = (v) => ({ type: 'text', text: String(v ?? '').replace(/[\n\r\t]+/g, ' ').replace(/ {4,}/g, '   ').trim().slice(0, 900) || '-' });
export const template = (name, lang, values) => ({ type: 'template', template: { name, language: { code: lang || 'en' }, ...(values.length ? { components: [{ type: 'body', parameters: values.map(param) }] } : {}) } });

// The notifications, with the exact template text to create in WhatsApp Manager (category: Utility). {{n}} are filled from `vars`, in order.
export const NOTICES = {
  welcome: { label: 'New account', setting: 'wa_tpl_welcome', suggested: 'sba_welcome', vars: ['name', 'email', 'link'],
    text: 'Hi {{1}}, welcome to SellBuyAnywhere! Your account is ready. Your sign-in email is {{2}}. Sign in here: {{3}} to post ads or open your shop. Thank you!' },
  shop: { label: 'Shop is live', setting: 'wa_tpl_shop', suggested: 'sba_shop_live', vars: ['name', 'shop', 'link', 'email'],
    text: 'Hi {{1}}, your shop {{2}} is now live on SellBuyAnywhere. Open your shop page: {{3}} . Sign in with {{4}} to add products and manage your shop. Thank you!' },
  ad: { label: 'Ad posted', setting: 'wa_tpl_ad', suggested: 'sba_ad_posted', vars: ['name', 'title', 'state', 'link'],
    text: 'Hi {{1}}, your ad "{{2}}" has been posted and is {{3}}. View your ad here: {{4}} . Thank you for using SellBuyAnywhere!' },
  order: { label: 'Order placed (to buyer)', setting: 'wa_tpl_order', suggested: 'sba_order_placed', vars: ['name', 'code', 'item', 'total', 'link'],
    text: 'Hi {{1}}, thank you for your order {{2}} for {{3}}. We received your payment of Rs {{4}}. Your order is pending while we confirm it with the seller. Track your order here: {{5}} . We will message you when the status changes.' },
  order_update: { label: 'Order status changed (to buyer)', setting: 'wa_tpl_order_update', suggested: 'sba_order_update', vars: ['name', 'code', 'item', 'status', 'note', 'link'],
    text: 'Hi {{1}}, your order {{2}} for {{3}} is now {{4}}. Details: {{5}}. Track your order here: {{6}} . Thank you for shopping with SellBuyAnywhere.' },
};
export const noticeName = (kind) => clean(getSetting(NOTICES[kind].setting), 120);
export const noticeReady = (kind) => waConfigured() && !!noticeName(kind);

// Send one notification. Never throws: a missing setup or a WhatsApp error is logged and the caller carries on.
export async function notify(kind, phone, values, { userId = null, refId = null } = {}) {
  const n = NOTICES[kind];
  if (!n || !phone || !noticeReady(kind)) return false;
  const vals = n.vars.map((v) => values[v]);
  try {
    const id = await waPost({ to: waTo(phone), ...template(noticeName(kind), clean(getSetting('wa_utility_lang'), 10) || 'en', vals) });
    await db.prepare("INSERT INTO notify_log (kind,user_id,ref_id,phone,status,msg_id) VALUES (?,?,?,?,'sent',?)").run(kind, userId, refId, String(phone), id || null).catch(() => {});
    return true;
  } catch (e) {
    console.error(`WhatsApp ${kind} to ${phone}:`, e.message);
    await db.prepare("INSERT INTO notify_log (kind,user_id,ref_id,phone,status,detail) VALUES (?,?,?,?,'failed',?)").run(kind, userId, refId, String(phone), clean(e.message, 300)).catch(() => {});
    return false;
  }
}

// Account notices for a user, only when they have a mobile number and have not switched WhatsApp updates off
export async function notifyUser(kind, userId, values) {
  const u = await db.prepare('SELECT id,name,email,phone,wa_updates FROM users WHERE id=?').get(userId).catch(() => null);
  if (!u || !u.phone || !u.wa_updates) return false;
  return notify(kind, u.phone, { name: (u.name || 'there').split(/\s+/)[0], email: u.email, link: `${siteUrl()}/login`, ...values }, { userId: u.id, refId: values.refId || null });
}
