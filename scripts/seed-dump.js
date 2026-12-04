// Make a complete database file (same layout as the site's database export: DROP + CREATE + INSERT for every table)
// with the sample shops, ads, pictures, banners and logins filled in.
// Run: node scripts/seed-dump.js <export.sql to use as the template> <out.sql> [sample-data.sql to reuse password hashes from]
// The template supplies every table definition plus categories, cities, pages and settings; tables that are empty in it
// (users, shops, listings, media, ads) get the sample rows. Importing the result REPLACES the whole database.
import crypto from 'crypto';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import { pictureSvg, bannerSvg, shops, people, banners } from '../seed-data.js';

const [template, out = 'sellbuyanywhere-live-data.sql', hashesFrom = 'sample-data.sql'] = process.argv.slice(2);
if (!template) { console.error('Usage: node scripts/seed-dump.js <export.sql> <out.sql> [sample-data.sql]'); process.exit(1); }
let sql = fs.readFileSync(template, 'utf8');

// Reuse the password hashes already handed out with sample-data.sql, so the same logins work; otherwise make new ones
const ADMIN_EMAIL = 'admin@sellbuyanywhere.com', DOMAIN = '@demo.sellbuyanywhere.com';
let adminHash, demoHash, newPw = {};
if (fs.existsSync(hashesFrom)) {
  const s = fs.readFileSync(hashesFrom, 'utf8');
  adminHash = s.match(new RegExp(`'${ADMIN_EMAIL.replace(/\./g, '\\.')}', '(\\$2[aby]\\$[^']+)'`))?.[1];
  demoHash = s.match(/'ravi@demo\.sellbuyanywhere\.com', '(\$2[aby]\$[^']+)'/)?.[1];
}
if (!adminHash) { newPw.admin = crypto.randomBytes(9).toString('base64url'); adminHash = bcrypt.hashSync(newPw.admin, 10); }
if (!demoHash) { newPw.demo = crypto.randomBytes(9).toString('base64url'); demoHash = bcrypt.hashSync(newPw.demo, 10); }

// Values written the way the export writes them
const q = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v)
  : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`);
const hex = (s) => `0x${Buffer.from(s, 'utf8').toString('hex').toUpperCase()}`;
const stamp = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
const now = new Date(), later = (days) => stamp(new Date(now.getTime() + days * 864e5));
const slugify = (s) => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'shop';

const rows = { users: [], shops: [], listings: [], media: [], ads: [] };
const media = (svg) => { const id = rows.media.length + 1; rows.media.push([id, 'image/svg+xml', { raw: hex(svg) }, stamp(now)]); return id; };
rows.users.push([1, ADMIN_EMAIL, adminHash, 'admin', 'Admin', '', 'active', stamp(now)]);
const slugs = new Set();
function addAd(uid, sid, [title, desc, price, cat, premiumDays, buy], city, i) {
  const pics = [media(pictureSvg(title, cat, 0)), media(pictureSvg(title, cat, 1)), ...(premiumDays ? [media(pictureSvg(title, cat, 2))] : [])];
  const made = stamp(new Date(now.getTime() - (i % 9) * 36e5 * 7));                   // spread over the last few days so lists look natural
  rows.listings.push([rows.listings.length + 1, uid, sid, title, desc, price, cat, city, '', `/media/${pics[0]}`, JSON.stringify(pics.map((p) => `/media/${p}`)),
    buy || '', premiumDays ? later(premiumDays) : null, 'active', 0, made]);
}
let n = 0;
for (const [e, name, shopName, city, , address, plan, about, items] of shops) {
  const uid = rows.users.length + 1;
  rows.users.push([uid, e + DOMAIN, demoHash, 'user', name, '', 'active', stamp(now)]);
  let slug = slugify(shopName), k = 2; while (slugs.has(slug)) slug = `${slugify(shopName)}-${k++}`; slugs.add(slug);
  const sid = rows.shops.length + 1;
  rows.shops.push([sid, uid, shopName, city, '', address, about, plan, 'active', '', slug, stamp(now), '', null, '', null]);
  for (const it of items) addAd(uid, sid, it, city, n++);
}
for (const [e, name, , city, items] of people) {
  const uid = rows.users.length + 1;
  rows.users.push([uid, e + DOMAIN, demoHash, 'user', name, '', 'active', stamp(now)]);
  for (const it of items) addAd(uid, null, it, city, n++);
}
for (const [slot, title, a, b, bg, fg, link] of banners) rows.ads.push([rows.ads.length + 1, slot, title, `/media/${media(bannerSvg(a, b, bg, fg))}`, link, 1]);

// Column order straight from each CREATE TABLE in the template
const columns = (t) => {
  const m = sql.match(new RegExp('CREATE TABLE `' + t + '` \\(([\\s\\S]*?)\\n\\) ENGINE'));
  if (!m) throw new Error(`Table ${t} not found in the template`);
  return [...m[1].matchAll(/^\s+`(\w+)`/gm)].map((x) => x[1]);
};
const insert = (t, list, chunk = 50) => {
  const cols = columns(t);
  if (list.length && list[0].length !== cols.length) throw new Error(`${t}: ${list[0].length} values but the table has ${cols.length} columns (${cols.join(', ')})`);
  const parts = [];
  for (let i = 0; i < list.length; i += chunk)
    parts.push(`INSERT INTO \`${t}\` (${cols.map((c) => `\`${c}\``).join(', ')}) VALUES\n${list.slice(i, i + chunk).map((r) => `(${r.map((v) => (v && v.raw ? v.raw : q(v))).join(', ')})`).join(',\n')};`);
  return parts.join('\n\n');
};
for (const t of Object.keys(rows)) {
  if (new RegExp('INSERT INTO `' + t + '`').test(sql)) throw new Error(`The template already has rows in ${t}; use an export of an empty database.`);
  const re = new RegExp('(-- Table: ' + t + '\\n[\\s\\S]*?\\) ENGINE=[^;]*;\\n)');
  sql = sql.replace(re, (block) => `${block}\n${insert(t, rows[t], t === 'media' ? 20 : 50)}\n`);
}
sql = sql.replace(/^-- Generated: .*$/m, `-- Generated: ${now.toISOString()}\n-- Sample data: ${rows.shops.length} shops, ${rows.listings.length} ads, ${rows.media.length} pictures, ${rows.ads.length} banners, ${rows.users.length} users (1 admin)\n-- Importing this file REPLACES every table in the database.`);
fs.writeFileSync(out, sql, 'utf8');
console.log(`Wrote ${out}: ${rows.users.length} users, ${rows.shops.length} shops, ${rows.listings.length} ads, ${rows.media.length} pictures, ${rows.ads.length} banners.`);
if (newPw.admin) console.log(`New admin password for ${ADMIN_EMAIL}: ${newPw.admin}`);
if (newPw.demo) console.log(`New password for sample accounts: ${newPw.demo}`);
