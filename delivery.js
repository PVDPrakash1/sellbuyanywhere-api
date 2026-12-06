// Delivery charge estimate for "Buy now", from the seller's city to the buyer's address.
// Zones (prices in Admin > Settings > Delivery charges):
//   local    same city (or within 30 km, for cities the site knows)
//   state    same state
//   national rest of India
//   remote   North-East, Jammu and Kashmir, Ladakh, Andaman and Nicobar, Lakshadweep
// The zone price covers the first kg; each extra kg adds the "per extra kg" price. The weight comes from the seller's
// package weight, else the chosen option ("1/2 kg", "500 ml"), else the price unit ("per 2 kg"), else the default weight.
// A seller can instead offer free delivery or a fixed charge on the ad.
import { db, getSetting } from './db.js';
import { parseList } from './product.js';

const REMOTE = new Set(['jammu and kashmir', 'ladakh', 'arunachal pradesh', 'assam', 'manipur', 'meghalaya', 'mizoram', 'nagaland', 'sikkim', 'tripura', 'andaman and nicobar islands', 'lakshadweep']);
const DEF = { local: 40, state: 70, national: 100, remote: 150 };
const norm = (s) => String(s || '').trim().toLowerCase();
const num = (k, d) => { const v = getSetting(k); const n = Number(v); return v !== '' && Number.isFinite(n) && n >= 0 ? n : d; };
export const SHIP_MODES = ['', 'free', 'fixed'];

// "1/2 kg", "500 g", "2 litre", "250ml" -> kg (a litre counts as a kg)
export function kgFromText(t) {
  const m = /(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?\s*(kg|kgs|kilo|kilos|g|gm|gms|gram|grams|l|ltr|litre|litres|liter|liters|ml)\b/i.exec(String(t || ''));
  if (!m) return null;
  let n = Number(m[1]); if (m[2]) n /= Number(m[2]);
  return /^(g|gm|gms|gram|grams|ml)$/i.test(m[3]) ? n / 1000 : n;
}
export function itemKg(l, option) {
  if (Number(l.ship_kg) > 0) return Number(l.ship_kg);
  const o = option !== null && option !== undefined ? parseList(l.options)[Number(option)] : null;
  const fromOpt = o && kgFromText(o.label);
  if (fromOpt) return fromOpt;
  if (['kg', 'g', 'litre', 'ml'].includes(l.unit)) { const q = Number(l.unit_qty) || 1; return ['g', 'ml'].includes(l.unit) ? q / 1000 : q; }
  return num('delivery_default_kg', 1) || 1;
}

let cache = { at: 0, map: new Map() };
async function cities() {
  if (Date.now() - cache.at > 300000) cache = { at: Date.now(), map: new Map((await db.prepare('SELECT name, state, lat, lng FROM cities').all()).map((c) => [norm(c.name), c])) };
  return cache.map;
}
const km = (a, b) => { const r = (x) => (x * Math.PI) / 180, dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  return 12742 * Math.asin(Math.sqrt(Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2)); };

// Returns { delivery: rupees or null (address not entered yet), label, zone, kg }
export async function quoteDelivery(l, { qty = 1, option = null, city = '', state = '', subtotal = 0 } = {}) {
  if (getSetting('delivery_enabled') === '0') return { delivery: 0, zone: 'off', label: 'Free delivery' };
  if (l.ship_mode === 'free') return { delivery: 0, zone: 'free', label: 'Free delivery from the seller' };
  if (l.ship_mode === 'fixed') return { delivery: Math.max(0, Math.round(Number(l.ship_fee) || 0)), zone: 'fixed', label: 'Delivery charge set by the seller' };
  const free = num('delivery_free_above', 0);
  if (free > 0 && subtotal >= free) return { delivery: 0, zone: 'free', label: `Free delivery on orders of ₹${free.toLocaleString('en-IN')} or more` };
  if (!norm(city) || !norm(state)) return { delivery: null, zone: '', label: 'Enter your city, state and PIN code to see the delivery charge' };
  const C = await cities(), from = norm(l.city), seller = C.get(from), buyer = C.get(norm(city));
  let zone;
  if (REMOTE.has(norm(state))) zone = 'remote';
  else if (from && (norm(city) === from || (seller?.lat != null && buyer?.lat != null && km(seller, buyer) <= 30))) zone = 'local';
  else if (seller?.state && norm(seller.state) === norm(state)) zone = 'state';
  else zone = 'national';
  const kg = Math.round(itemKg(l, option) * qty * 100) / 100;
  const extraKg = Math.max(0, Math.ceil(kg - 0.001) - 1);
  const delivery = Math.round(num(`delivery_${zone}`, DEF[zone]) + extraKg * num('delivery_per_kg', 30));
  const where = { local: `Same-city delivery in ${city.trim()}`, state: `Delivery within ${state}`, national: `Delivery from ${l.city} to ${state}`, remote: `Delivery to ${state} (remote area)` }[zone];
  return { delivery, zone, kg, label: `${where} · about ${kg} kg` };
}
