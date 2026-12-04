// Write the sample shops, ads, banners and an admin login as one .sql file to import (phpMyAdmin or `mysql DB < file`).
// No database connection needed.   Run: node scripts/seed-sql.js sample-data.sql
// Importing again replaces the earlier sample data (accounts ending in @demo.sellbuyanywhere.com and the sample banners).
import crypto from 'crypto';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import { pictureSvg, bannerSvg, shops, people, banners } from '../seed-data.js';

const out = process.argv[2] || 'sample-data.sql';
const ADMIN_EMAIL = process.argv[3] || 'admin@sellbuyanywhere.com';
const DOMAIN = '@demo.sellbuyanywhere.com';
const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`);
const hex = (s) => `X'${Buffer.from(s, 'utf8').toString('hex')}'`;

const adminPw = crypto.randomBytes(9).toString('base64url'), demoPw = crypto.randomBytes(9).toString('base64url');
const sql = [
  `-- SellBuyAnywhere sample data, made by scripts/seed-sql.js on ${new Date().toISOString()}`,
  `-- ${shops.length} sample shops, ${shops.reduce((n, s) => n + s[8].length, 0) + people.reduce((n, p) => n + p[4].length, 0)} ads with pictures, ${people.length} individual sellers, ${banners.length} banners and an admin login.`,
  '-- Sample phone numbers are left empty so visitors never dial a stranger; Call/WhatsApp buttons stay hidden on these items.',
  '-- To remove the sample data later, run the "Remove earlier sample data" block below on its own.',
  'SET NAMES utf8mb4;',
  'START TRANSACTION;',
  '',
  '-- Remove earlier sample data (pictures first, then ads, shops, accounts, banners)',
  `DELETE m FROM media m JOIN listings l ON LOCATE(CONCAT('"/media/', m.id, '"'), l.images) > 0 JOIN users u ON u.id = l.user_id WHERE u.email LIKE '%${DOMAIN}';`,
  `DELETE l FROM listings l JOIN users u ON u.id = l.user_id WHERE u.email LIKE '%${DOMAIN}';`,
  `DELETE s FROM shops s JOIN users u ON u.id = s.user_id WHERE u.email LIKE '%${DOMAIN}';`,
  `DELETE FROM users WHERE email LIKE '%${DOMAIN}';`,
  `DELETE m FROM media m JOIN ads a ON a.image = CONCAT('/media/', m.id) WHERE a.title IN (${banners.map((b) => q(b[1])).join(', ')});`,
  `DELETE FROM ads WHERE title IN (${banners.map((b) => q(b[1])).join(', ')});`,
  '',
  '-- Admin login (if this email already exists it becomes an admin with this password)',
  `INSERT INTO users (email, password_hash, role, name, phone, status) VALUES (${q(ADMIN_EMAIL)}, ${q(bcrypt.hashSync(adminPw, 10))}, 'admin', 'Admin', '', 'active')`,
  "ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), role = 'admin', status = 'active';",
  '',
];

const demoHash = bcrypt.hashSync(demoPw, 10);
let n = 0;
const media = (svg) => { const v = `@m${++n}`; sql.push(`INSERT INTO media (mime, data) VALUES ('image/svg+xml', ${hex(svg)}); SET ${v} = LAST_INSERT_ID();`); return v; };
function ad(owner, shop, [title, desc, price, cat, premiumDays, buy], city) {
  const pics = [media(pictureSvg(title, cat, 0)), media(pictureSvg(title, cat, 1)), ...(premiumDays ? [media(pictureSvg(title, cat, 2))] : [])];
  const images = `CONCAT('[', ${pics.map((p) => `'"/media/', ${p}, '"'`).join(", ',', ")}, ']')`;
  sql.push(`INSERT INTO listings (user_id, shop_id, title, description, price, category, city, phone, image, images, buy_url, featured_until, status) VALUES (${owner}, ${shop}, ${q(title)}, ${q(desc)}, ${price}, ${q(cat)}, ${q(city)}, '', CONCAT('/media/', ${pics[0]}), ${images}, ${q(buy || '')}, ${premiumDays ? `DATE_ADD(NOW(), INTERVAL ${Number(premiumDays)} DAY)` : 'NULL'}, 'active');`);
}

for (const [e, name, shopName, city, , address, plan, about, items] of shops) {
  sql.push(`-- Shop: ${shopName}`);
  sql.push(`INSERT INTO users (email, password_hash, role, name, phone) VALUES (${q(e + DOMAIN)}, ${q(demoHash)}, 'user', ${q(name)}, ''); SET @u = LAST_INSERT_ID();`);
  sql.push(`INSERT INTO shops (user_id, name, city, phone, address, description, plan, status) VALUES (@u, ${q(shopName)}, ${q(city)}, '', ${q(address)}, ${q(about)}, ${q(plan)}, 'active'); SET @s = LAST_INSERT_ID();`);
  for (const it of items) ad('@u', '@s', it, city);
  sql.push('');
}
for (const [e, name, , city, items] of people) {
  sql.push(`-- Individual seller: ${name}`);
  sql.push(`INSERT INTO users (email, password_hash, role, name, phone) VALUES (${q(e + DOMAIN)}, ${q(demoHash)}, 'user', ${q(name)}, ''); SET @u = LAST_INSERT_ID();`);
  for (const it of items) ad('@u', 'NULL', it, city);
  sql.push('');
}
sql.push('-- Banners');
for (const [slot, title, a, b, bg, fg, link] of banners) {
  const m = media(bannerSvg(a, b, bg, fg));
  sql.push(`INSERT INTO ads (slot, title, image, link) VALUES (${q(slot)}, ${q(title)}, CONCAT('/media/', ${m}), ${q(link)});`);
}
sql.push('', 'COMMIT;', '');
fs.writeFileSync(out, sql.join('\n'), 'utf8');
console.log(`Wrote ${out}\nAdmin: ${ADMIN_EMAIL} / ${adminPw}\nSample shop owners and sellers (e.g. ravi${DOMAIN}): password ${demoPw}`);
