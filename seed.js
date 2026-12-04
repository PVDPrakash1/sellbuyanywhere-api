// Demo data: shops, individual sellers, ads (some Premium, one with an Amazon link), banners and an admin login.
// Run: npm run seed      Start over: npm run seed -- --reset      DEMO ONLY: never run this on your live database.
import bcrypt from 'bcryptjs';
import { db, addMedia, initDb, pool } from './db.js';
import { pictureSvg, bannerSvg, shops, people, banners } from './seed-data.js';

await initDb();
if (process.argv.includes('--reset')) {
  for (const t of ['listings', 'shops', 'users', 'ads', 'calls', 'payments', 'messages', 'reports', 'media']) await db.exec(`DELETE FROM ${t}`);
}
if (await db.prepare("SELECT 1 x FROM users WHERE email LIKE '%@demo.sellbuyanywhere.com'").get()) { console.log('Demo data already exists. Use `npm run seed -- --reset` to start over.'); await pool.end(); process.exit(0); }

const PW = 'demo1234', ADMIN = ['admin@demo.sellbuyanywhere.com', 'admin1234'];
const svg = (s) => addMedia('image/svg+xml', Buffer.from(s));
const picture = (t, c, view) => svg(pictureSvg(t, c, view));
const gallery = async (t, c, premium) => [await picture(t, c, 0), await picture(t, c, 1), ...(premium ? [await picture(t, c, 2)] : [])];

const user = (e, hash, role, n, ph = '') => db.prepare('INSERT INTO users (email,password_hash,role,name,phone) VALUES (?,?,?,?,?)').run(e, hash, role, n, ph);
const addAd = async (uid, sid, [t, d, p, c, f, buy], city, phone) => {
  const g = await gallery(t, c, f);
  await db.prepare('INSERT INTO listings (user_id,shop_id,title,description,price,category,city,phone,image,images,buy_url,featured_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,' + (f ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : '?') + ')')
    .run(uid, sid, t, d, p, c, city, phone, g[0], JSON.stringify(g), buy || '', f || null);
};
await user(ADMIN[0], bcrypt.hashSync(ADMIN[1], 10), 'admin', 'Admin');
const hash = bcrypt.hashSync(PW, 10);
for (const [e, n, name, city, phone, addr, plan, desc, items] of shops) {
  const uid = (await user(`${e}@demo.sellbuyanywhere.com`, hash, 'user', n, phone)).lastInsertRowid;
  const sid = (await db.prepare('INSERT INTO shops (user_id,name,city,phone,address,description,plan) VALUES (?,?,?,?,?,?,?)').run(uid, name, city, phone, addr, desc, plan)).lastInsertRowid;
  for (const it of items) await addAd(uid, sid, it, city, phone);
}
for (const [e, n, phone, city, items] of people) {
  const uid = (await user(`${e}@demo.sellbuyanywhere.com`, hash, 'user', n, phone)).lastInsertRowid;
  for (const it of items) await addAd(uid, null, it, city, phone);
}
for (const [slot, title, a, b2, bg, fg, link] of banners) await db.prepare('INSERT INTO ads (slot,title,image,link) VALUES (?,?,?,?)').run(slot, title, await svg(bannerSvg(a, b2, bg, fg)), link);
await db.prepare('INSERT INTO messages (name,email,subject,message) VALUES (?,?,?,?)').run('Sample Visitor', 'visitor@example.com', 'Question about Premium ads', 'How long does a Premium ad stay on the homepage?');
await db.prepare('INSERT INTO reports (listing_id,reason) VALUES (1,?)').run('Sample report: price looks wrong');
const c = await db.prepare("SELECT (SELECT COUNT(*) FROM shops) s, (SELECT COUNT(*) FROM listings) l, (SELECT COUNT(*) FROM listings WHERE featured_until > NOW()) p").get();
console.log(`Added ${c.s} shops, ${c.l} ads (${c.p} Premium), 6 banners.\nAdmin: ${ADMIN[0]} / ${ADMIN[1]}\nShop owners and sellers use password "${PW}", for example ravi@demo.sellbuyanywhere.com (shop) and ramesh@demo.sellbuyanywhere.com (individual).`);
await pool.end();
