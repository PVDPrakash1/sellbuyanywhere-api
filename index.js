import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import bcrypt from 'bcryptjs';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { db, initDb, pool, UPLOADS_DIR, cleanupStale } from './db.js';
import { registerRoutes } from './routes.js';
import { registerAdmin } from './admin.js';
import { registerVoice, attachVoiceSocket } from './voice.js';
import { registerLive, attachLiveSocket } from './live.js';
import { startBackups } from './backup.js';
import { registerVideo, resumeVideoJobs } from './video.js';
import { registerAmazon, refreshPrices } from './amazon.js';
import { registerPromote } from './promote.js';
import { registerOrders, reconcilePayments } from './orders.js';
import { registerMembership } from './membership.js';
import { safeApp } from './util.js';
import { registerSeo } from './seo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 4000;

try { await initDb(); }
catch (e) { console.error('\nDATABASE ERROR:', e.message, '\n'); process.exit(1); }

// Admin login from the environment (created or updated every start)
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  const h = bcrypt.hashSync(process.env.ADMIN_PASSWORD, 10), e = process.env.ADMIN_EMAIL.toLowerCase();
  const ex = await db.prepare('SELECT id FROM users WHERE email=?').get(e);
  if (ex) await db.prepare("UPDATE users SET role='admin', status='active', password_hash=? WHERE id=?").run(h, ex.id);
  else await db.prepare("INSERT INTO users (email,password_hash,role,name) VALUES (?,?,'admin','Admin')").run(e, h);
}

const app = express();
app.set('trust proxy', 1);
// gzip: pages and scripts download 3-4 times faster (faster sites rank better). Optional, so a missing package never stops the site.
const compression = await import('compression').then((m) => m.default).catch(() => null);
if (compression) app.use(compression());
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors());
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.url.startsWith('/api/wa/')) req.rawBody = buf; } }));   // raw body: WhatsApp webhook signature
app.use(express.urlencoded({ extended: false }));
if (fs.existsSync(UPLOADS_DIR)) app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));   // photos uploaded before the MySQL version
const safe = safeApp(app);

// Photos are stored in MySQL
safe.get('/media/:id', async (req, res) => {
  const m = /^\d+$/.test(req.params.id) ? await db.prepare('SELECT mime, data FROM media WHERE id=?').get(Number(req.params.id)) : null;
  if (!m) return res.status(404).json({ error: 'Photo not found.' });
  res.set({ 'Content-Type': m.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' });
  if (m.mime === 'image/svg+xml') res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  const rg = m.mime.startsWith('video/') && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');      // browsers (Safari especially) need Range support to play video
  if (rg) {
    const size = m.data.length;
    let start = rg[1] ? Number(rg[1]) : 0, end = rg[2] ? Math.min(Number(rg[2]), size - 1) : size - 1;
    if (!rg[1] && rg[2]) { start = Math.max(0, size - Number(rg[2])); end = size - 1; }
    if (start > end || start >= size) return res.status(416).set('Content-Range', `bytes */${size}`).end();
    return res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`).send(m.data.subarray(start, end + 1));
  }
  res.send(m.data);
});
safe.get(['/health', '/api/health'], async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true, version: 2, db: 'mysql' }); } catch { res.status(503).json({ ok: false, db: 'down' }); }
});

registerRoutes(app);
registerAdmin(app);
registerVoice(app);
registerLive(app);
registerVideo(app);
registerAmazon(app);
registerPromote(app);
registerOrders(app);
registerMembership(app);
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

// Built React site: CLIENT_DIST, ./public, ./client/dist or ../client/dist
const dist = [process.env.CLIENT_DIST, path.join(__dirname, 'public'), path.join(__dirname, 'client/dist'), path.join(__dirname, '../client/dist')]
  .filter(Boolean).find((d) => fs.existsSync(path.join(d, 'index.html')));
if (dist) {
  console.log('Serving website from', dist);
  // Built files have a content hash in their name, so browsers may keep them for a year; pages themselves are never cached
  app.use('/assets', express.static(path.join(dist, 'assets'), { maxAge: '365d', immutable: true }));
  app.use(express.static(dist, { index: false, maxAge: '1d' }));
} else {
  console.warn('Website build not found. Copy client/dist to server/public.');
  app.get('/', (_req, res) => res.type('text').send('SellBuyAnywhere API is running. The website build was not found: copy client/dist into server/public and redeploy.'));
}
registerSeo(app, dist);                         // robots.txt, sitemap.xml, and every page filled with its title, description and content for Google
app.use((err, _req, res, _next) => {
  if (err.status !== 503 && !String(err.code || '').startsWith('LIMIT_')) console.error(err);
  res.status(err.status || (String(err.code || '').startsWith('LIMIT_') ? 400 : 500)).json({ error: err.status === 503 ? err.message : err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large (5 MB maximum).' : err.code === 'LIMIT_UNEXPECTED_FILE' ? 'You can upload up to 6 photos.' : 'Something went wrong on our side. Try again.' });
});

const server = app.listen(PORT, '0.0.0.0', () => console.log(`SellBuyAnywhere running on http://localhost:${PORT} (MySQL)`));
attachVoiceSocket(server);
attachLiveSocket(server);
startBackups();
resumeVideoJobs().catch((e) => console.error('Resume failed:', e.message));
setInterval(() => cleanupStale().catch(() => {}), 3600 * 1000).unref();
setInterval(() => reconcilePayments().catch((e) => console.error('Payment check:', e.message)), 15 * 60 * 1000).unref();   // payments where the buyer closed the window early
setInterval(() => refreshPrices().catch((e) => console.error('Amazon price refresh:', e.message)), 3600 * 1000).unref();   // Amazon prices may be at most 24 h old
cleanupStale().catch(() => {});
