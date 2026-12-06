// Product details that sellers can add to an ad:
//  - unit:    what the price is for, e.g. "1 kg", "500 g", "1 litre", "piece", "dozen"
//  - stock:   how many are available (empty = not tracked)
//  - options: sizes / weights / packs with their own price and stock, e.g. ¼ kg ₹20, ½ kg ₹35, 1 kg ₹60
//  - attrs:   free details shown as a table, e.g. Brand: Amul, Colour: Red, Warranty: 1 year
import { clean } from './util.js';

export const UNITS = ['piece', 'kg', 'g', 'litre', 'ml', 'dozen', 'pack', 'box', 'bag', 'bottle', 'metre', 'foot', 'sq ft', 'acre', 'set', 'pair', 'plate', 'hour', 'day', 'month'];
export const MAX_OPTIONS = 20, MAX_ATTRS = 20;

export const parseList = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const int = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.round(Number(v))));

export function cleanOptions(v) {
  const seen = new Set();
  return parseList(v).slice(0, MAX_OPTIONS).map((o) => ({ label: clean(o?.label, 40), price: int(o?.price) ?? 0, stock: int(o?.stock) }))
    .filter((o) => o.label && !seen.has(o.label.toLowerCase()) && seen.add(o.label.toLowerCase()));
}
export function cleanAttrs(v) {
  return parseList(v).slice(0, MAX_ATTRS).map((a) => ({ name: clean(a?.name, 40), value: clean(a?.value, 120) })).filter((a) => a.name && a.value);
}
export function cleanUnit(qty, unit) {
  const u = UNITS.includes(unit) ? unit : '';
  const q = u && Number.isFinite(Number(qty)) && Number(qty) > 0 ? Math.round(Number(qty) * 1000) / 1000 : null;
  return { unit: u, unit_qty: u ? q : null };
}
export const cleanStock = int;

// "kg", "500 g", "2 litre": shown after the price ("₹60 / kg")
export const unitLabel = (l) => (l.unit ? `${l.unit_qty && Number(l.unit_qty) !== 1 ? `${Number(l.unit_qty)} ` : ''}${l.unit}` : '');

// Is anything left to sell?
export function inStock(l) {
  const opts = parseList(l.options);
  if (opts.length) return opts.some((o) => o.stock === null || o.stock === undefined || o.stock > 0);
  return l.stock === null || l.stock === undefined || Number(l.stock) > 0;
}

// ---- Search-friendly ad URLs: /honda-activa-2019-hyderabad-123 (product name + city + id) ----
// The client has the same function (client/src/seo.js); keep them identical.
export const adSlug = (title, city) => String([title, city && city !== 'All India' ? city : ''].filter(Boolean).join(' '))
  .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/, '') || 'item';
export const adPath = (l) => `/${adSlug(l.title, l.city)}-${l.id}`;
