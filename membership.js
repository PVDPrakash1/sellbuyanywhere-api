// Premium membership for buyers, and who may see a seller's phone / WhatsApp.
// Seller contact is shown when the ad's shop is on the premium shop plan (store, Rs 500 by default), or the signed-in viewer is a
// Premium member (one payment, Rs 500 by default, lifetime unless "Membership days" is set), the seller themself, or an admin.
import { db, getSetting } from './db.js';
import { auth, safeApp, limiter } from './util.js';
import { createOrder } from './routes.js';

export const PREMIUM_PLAN = 'store';
const LIFETIME = '2099-12-31 00:00:00';
export const memberPrice = () => Math.max(1, Math.round(Number(getSetting('membership_price')) || 500));
export const memberDays = () => Math.max(0, Math.round(Number(getSetting('membership_days')) || 0));     // 0 = never expires
export const isMember = (u) => !!u && (u.role === 'admin' || (!!u.premium_until && new Date(u.premium_until) > new Date()));
export const contactOk = (u, { ownerId, plan, shopStatus }) => (plan === PREMIUM_PLAN && shopStatus === 'active') || (!!u && (u.id === ownerId || isMember(u)));

export async function activateMembership(userId) {
  const d = memberDays();
  if (d) await db.prepare('UPDATE users SET premium_until = DATE_ADD(GREATEST(NOW(), COALESCE(premium_until, NOW())), INTERVAL ? DAY) WHERE id=?').run(d, userId);
  else await db.prepare('UPDATE users SET premium_until=? WHERE id=?').run(LIFETIME, userId);
  return { kind: 'membership' };
}
export async function setMember(userId, on) {
  if (!on) return db.prepare('UPDATE users SET premium_until=NULL WHERE id=?').run(userId);
  const u = await db.prepare('SELECT premium_until FROM users WHERE id=?').get(userId);
  if (!isMember({ premium_until: u?.premium_until })) await activateMembership(userId);
}

export function registerMembership(appRaw) {
  const app = safeApp(appRaw);
  app.post('/api/membership/order', limiter(20), auth, async (req, res) => {
    if (isMember(req.user) && !memberDays()) return res.status(400).json({ error: 'You are already a Premium member.' });
    res.json({ ...(await createOrder('membership', memberPrice(), { userId: req.user.id }, req.user.id)), label: 'Premium membership' });
  });
}
