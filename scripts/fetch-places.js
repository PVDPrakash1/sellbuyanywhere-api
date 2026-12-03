// Fetch real shops from the Google Places API (New) and add them as unclaimed directory shops.
// Run:   npm run fetch-shops                         every active city, every query below, first page of results
//        npm run fetch-shops -- --city Hyderabad     one city
//        npm run fetch-shops -- --pages 3            up to 60 results per query instead of 20
//        npm run fetch-shops -- --dry-run            print what would be added, write nothing
//        npm run fetch-shops -- --sql shops.sql      no database connection: write a .sql file to import (phpMyAdmin or mysql < shops.sql)
// Key:   Admin > Settings > "Google Places API key", or GOOGLE_PLACES_KEY in .env (falls back to the Google Cloud key). Enable "Places API (New)" for it.
//        With --sql the key must be in .env, because the settings table is not read.
// Cost:  each request is billed by Google (Text Search with phone numbers is an Enterprise SKU). Requests = cities x queries x pages.
// Terms: Google allows keeping Places content only for a limited time, so the server deletes unclaimed Google shops 30 days after their last fetch.
//        Re-run this script monthly (for example from cron) to keep the directory filled. Shops show "Listing info from Google Maps".
import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import { db, initDb, pool, getSetting, uniqueSlug, CITIES } from '../db.js';

const QUERIES = ['mobile phone shop', 'electronics store', 'furniture store', 'clothing store', 'saree shop', 'watch shop', 'book store', 'sports goods store',
  'two wheeler dealer', 'hardware store', 'home appliances store', 'gift shop'];
const FIELDS = ['id', 'displayName', 'shortFormattedAddress', 'formattedAddress', 'internationalPhoneNumber', 'googleMapsUri', 'businessStatus', 'primaryTypeDisplayName', 'location']
  .map((f) => `places.${f}`).concat('nextPageToken').join(',');
const DIRECTORY_EMAIL = 'directory@sellbuyanywhere.local';
const MAX_KM = 35;

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const DRY = process.argv.includes('--dry-run');
const SQL_FILE = arg('sql');
const PAGES = Math.min(3, Math.max(1, Number(arg('pages')) || 1));
const ONLY_CITY = arg('city');

const km = (a, b) => { const r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const cut = (s, n) => String(s || '').trim().slice(0, n);
const q = (v) => (v === null ? 'NULL' : `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\0/g, '')}'`);
const done = async (code = 0) => { if (!SQL_FILE) await pool.end(); process.exit(code); };

async function search(key, textQuery, center, pageToken) {
  const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': FIELDS },
    body: JSON.stringify({ textQuery, pageSize: 20, regionCode: 'IN', languageCode: 'en', pageToken,
      locationBias: { circle: { center: { latitude: center.lat, longitude: center.lng }, radius: 30000 } } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Places API ${r.status}: ${j.error?.message || 'request failed'}`);
  return j;
}

const unusableHash = () => bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);       // nobody can sign in as the directory account
async function directoryUser() {
  const u = await db.prepare('SELECT id FROM users WHERE email=?').get(DIRECTORY_EMAIL);
  if (u) return u.id;
  return (await db.prepare("INSERT INTO users (email,password_hash,role,name,status) VALUES (?,?,'user','Shop directory','disabled')").run(DIRECTORY_EMAIL, unusableHash())).lastInsertRowid;
}

// ---- Where results go: the database, or a .sql file ----
const sqlRows = [];
async function save(owner, city, pl, s) {
  if (SQL_FILE) { sqlRows.push([s.name, city.name, s.phone, s.address, s.about, pl.id, s.url]); return 'added'; }
  const old = await db.prepare("SELECT id, status FROM shops WHERE source='google' AND source_id=?").get(pl.id);
  if (old && old.status !== 'unclaimed') return 'skipped';                                    // claimed by its owner: their edits win
  if (old) {
    await db.prepare('UPDATE shops SET name=?,city=?,phone=?,address=?,description=?,source_url=?,fetched_at=NOW() WHERE id=?').run(s.name, city.name, s.phone, s.address, s.about, s.url, old.id);
    return 'updated';
  }
  await db.prepare("INSERT INTO shops (user_id,name,city,phone,address,description,plan,status,slug,source,source_id,source_url,fetched_at) VALUES (?,?,?,?,?,?,'basic','unclaimed',?,'google',?,?,NOW())")
    .run(owner, s.name, city.name, s.phone, s.address, s.about, await uniqueSlug(s.name), pl.id, s.url);
  return 'added';
}
function writeSql(file) {
  const addCol = (col, ddl) => `SET @x := (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='shops' AND COLUMN_NAME='${col}');
SET @s := IF(@x=0, 'ALTER TABLE shops ADD COLUMN ${col} ${ddl.replace(/'/g, "''")}', 'SELECT 1'); PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;`;
  const out = [
    `-- Real shops from Google Places, made by scripts/fetch-places.js on ${new Date().toISOString()}`,
    `-- ${sqlRows.length} shops. Safe to import more than once: shops already imported are refreshed, shops claimed by their owner are left alone.`,
    '-- Shops get their URL name (slug) the next time the server starts; until then their links use the shop id.',
    '-- Google allows keeping this data for a limited time: the updated server deletes unclaimed Google shops 30 days after fetched_at.',
    'SET NAMES utf8mb4;',
    addCol('source', "VARCHAR(20) NOT NULL DEFAULT ''"), addCol('source_id', 'VARCHAR(255) NULL'),
    addCol('source_url', "VARCHAR(500) NOT NULL DEFAULT ''"), addCol('fetched_at', 'DATETIME NULL'),
    `SET @x := (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='shops' AND INDEX_NAME='uq_shop_source');
SET @s := IF(@x=0, 'ALTER TABLE shops ADD UNIQUE KEY uq_shop_source (source, source_id)', 'SELECT 1'); PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;`,
    `INSERT IGNORE INTO users (email,password_hash,role,name,status) VALUES (${q(DIRECTORY_EMAIL)},${q(unusableHash())},'user','Shop directory','disabled');`,
    `SET @owner := (SELECT id FROM users WHERE email=${q(DIRECTORY_EMAIL)});`,
  ];
  for (let i = 0; i < sqlRows.length; i += 100) {
    const vals = sqlRows.slice(i, i + 100).map(([n, c, ph, a, d, id, u]) => `(@owner,${q(n)},${q(c)},${q(ph)},${q(a)},${q(d)},'basic','unclaimed',NULL,'google',${q(id)},${q(u)},NOW())`);
    out.push(`INSERT INTO shops (user_id,name,city,phone,address,description,plan,status,slug,source,source_id,source_url,fetched_at) VALUES\n${vals.join(',\n')}
ON DUPLICATE KEY UPDATE
  name=IF(status='unclaimed',VALUES(name),name), city=IF(status='unclaimed',VALUES(city),city), phone=IF(status='unclaimed',VALUES(phone),phone),
  address=IF(status='unclaimed',VALUES(address),address), description=IF(status='unclaimed',VALUES(description),description),
  source_url=IF(status='unclaimed',VALUES(source_url),source_url), fetched_at=IF(status='unclaimed',VALUES(fetched_at),fetched_at);`);
  }
  fs.writeFileSync(file, out.join('\n\n') + '\n', 'utf8');
}

// ---- Run ----
if (!SQL_FILE) await initDb();
const key = getSetting('google_places_key') || getSetting('google_cloud_key');
if (!key) { console.error(`No Google API key. ${SQL_FILE ? 'Add GOOGLE_PLACES_KEY=... to server/.env.' : 'Save "Google Places API key" in Admin > Settings or set GOOGLE_PLACES_KEY in .env.'}`); await done(1); }

let cities = SQL_FILE ? CITIES.map(([name, , , lat, lng]) => ({ name, lat, lng }))
  : await db.prepare('SELECT name, lat, lng FROM cities WHERE active=1 AND lat IS NOT NULL AND lng IS NOT NULL ORDER BY sort').all();
if (ONLY_CITY) cities = cities.filter((c) => c.name.toLowerCase() === ONLY_CITY.toLowerCase());
if (!cities.length) { console.error(ONLY_CITY ? `No active city named "${ONLY_CITY}" with coordinates.` : 'No active cities with coordinates.'); await done(1); }
console.log(`${DRY ? '[dry run] ' : ''}${cities.length} cities x ${QUERIES.length} queries x up to ${PAGES} page(s) = at most ${cities.length * QUERIES.length * PAGES} Places requests.`);

const owner = DRY || SQL_FILE ? 0 : await directoryUser();
const totals = { added: 0, updated: 0, skipped: 0, requests: 0 };
for (const city of cities) {
  const seen = new Set();
  let added = 0, updated = 0;
  for (const query of QUERIES) {
    let token;
    for (let p = 0; p < PAGES; p++) {
      let j;
      try { j = await search(key, `${query} in ${city.name}`, city, token); totals.requests++; }
      catch (e) { console.error(`  ${city.name} / ${query}: ${e.message}`); if (/ 40[013]:/.test(e.message)) await done(1); break; }
      for (const pl of j.places || []) {
        if (seen.has(pl.id)) continue;
        seen.add(pl.id);
        const s = { name: cut(pl.displayName?.text, 100), phone: cut((pl.internationalPhoneNumber || '').replace(/[^\d+]/g, ''), 20),
          address: cut(pl.shortFormattedAddress || pl.formattedAddress, 300), about: cut(pl.primaryTypeDisplayName?.text, 500), url: cut(pl.googleMapsUri, 500) };
        const far = pl.location && km(city, { lat: pl.location.latitude, lng: pl.location.longitude }) > MAX_KM;
        if (!s.name || pl.businessStatus !== 'OPERATIONAL' || far) { totals.skipped++; continue; }
        if (DRY) { console.log(`  ${city.name} | ${s.name} | ${s.phone || 'no phone'} | ${s.address}`); added++; continue; }
        const r = await save(owner, city, pl, s);
        if (r === 'added') added++; else if (r === 'updated') updated++; else totals.skipped++;
      }
      token = j.nextPageToken;
      if (!token) break;
    }
  }
  totals.added += added; totals.updated += updated;
  console.log(`${city.name}: ${added} new, ${updated} refreshed`);
}
if (SQL_FILE) { writeSql(SQL_FILE); console.log(`Wrote ${sqlRows.length} shops to ${SQL_FILE}`); }
console.log(`Done. ${totals.added} new, ${totals.updated} refreshed, ${totals.skipped} skipped (closed, too far or claimed), ${totals.requests} Places requests.`);
await done(0);
