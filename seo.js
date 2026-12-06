// Search engine optimisation.
// The website is a React app, so on its own Google first sees an empty page. Here the server fills every page before sending it:
//  - <title>, meta description, canonical link, robots, Open Graph / WhatsApp / Twitter preview tags
//  - schema.org JSON-LD: Product + Offer (price, stock), BreadcrumbList, Store, WebSite search box, Organization
//  - the page's main content as plain HTML (heading, photo, price, description, details, links to related ads), which React replaces once it loads
//  - correct status codes: 301 from old /ad/123 links to /product-name-city-123, 404 for removed ads and unknown pages
// Plus /robots.txt and /sitemap.xml (with every live ad, shop, category and city page, and product photos).
import fs from 'fs';
import path from 'path';
import { db, getSetting, slugify } from './db.js';
import { adPath, adSlug, parseList, unitLabel, inStock } from './product.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cut = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/[\s,.;:-]+\S*$/, '') + '…' : t; };
const inr = (n) => '₹' + Number(n || 0).toLocaleString('en-IN');
const ld = (o) => `<script type="application/ld+json" data-ssr>${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`;
const site = () => getSetting('site_name') || 'SellBuyAnywhere';
const ONLINE = 'All India';
export const catPath = (c, city) => `/category/${slugify(c)}${city ? `/${slugify(city)}` : ''}`;
export const cityPath = (c) => `/city/${slugify(c)}`;
const NOINDEX = 'noindex, follow';

// Public address of the site: SITE_URL, else the address the visitor used
const baseOf = (req) => {
  const env = (process.env.SITE_URL || '').replace(/\/$/, ''), here = `${req.protocol}://${req.get('host')}`;
  // A SITE_URL left on localhost must never reach Google: then use the address the visitor actually used
  return env && !(/localhost|127\.0\.0\.1/.test(env) && !/localhost|127\.0\.0\.1/.test(here)) ? env : here;
};
const abs = (base, u) => (!u ? '' : /^https?:\/\//i.test(u) ? u : base + (u.startsWith('/') ? u : `/${u}`));
const href = (p) => encodeURI(p);                        // product names may be in Telugu

// ---- Categories and cities (cached for 5 minutes) ----
let lists = { at: 0 };
async function getLists() {
  if (Date.now() - lists.at < 300000) return lists;
  const cats = await db.prepare('SELECT name, icon FROM categories WHERE active=1 ORDER BY sort, id').all();
  const cities = await db.prepare('SELECT name, state FROM cities WHERE active=1 ORDER BY sort, id').all();
  lists = { at: Date.now(), cats, cities, catBySlug: new Map(cats.map((c) => [slugify(c.name), c])), cityBySlug: new Map(cities.map((c) => [slugify(c.name), c])) };
  return lists;
}

const LCOLS = 'l.id, l.title, l.price, l.city, l.category, l.image, l.source, l.unit, l.unit_qty, l.options, COALESCE(l.price_updated_at > (NOW() - INTERVAL 24 HOUR), 0) AS price_fresh';
const priceText = (l) => {
  if (l.source === 'amazon' && !(l.price_fresh && l.price)) return '';
  if (!Number(l.price)) return 'Price on request';
  const u = unitLabel(l);
  return `${parseList(l.options).length ? 'from ' : ''}${inr(l.price)}${u ? ` / ${u}` : ''}`;
};
const adList = (rows) => (rows.length ? `<ul class="ssr-list">${rows.map((l) => `<li><a href="${href(adPath(l))}">${esc(l.title)}</a>${priceText(l) ? ` · ${esc(priceText(l))}` : ''} · ${esc(l.city)}</li>`).join('')}</ul>` : '');
const crumbs = (base, items) => ({ '@context': 'https://schema.org', '@type': 'BreadcrumbList',
  itemListElement: items.map(([name, p], i) => ({ '@type': 'ListItem', position: i + 1, name, item: abs(base, href(p)) })) });
const crumbHtml = (items) => `<nav class="small muted" aria-label="Breadcrumb">${items.map(([n, p], i) => (i < items.length - 1 ? `<a href="${href(p)}">${esc(n)}</a> › ` : esc(n))).join('')}</nav>`;

async function browseLinks(base, { cats, cities }) {
  // Internal links to every category and city page help search engines find them
  return `<section><h2>Browse by category</h2><p>${cats.map((c) => `<a href="${catPath(c.name)}">${esc(c.name)}</a>`).join(' · ')}</p>
<h2>Browse by city</h2><p>${cities.map((c) => `<a href="${cityPath(c.name)}">${esc(c.name)}</a>`).join(' · ')}</p></section>`;
}

// ---------- One handler per kind of page ----------
async function home(base) {
  const L = await getLists();
  const items = await db.prepare(`SELECT ${LCOLS} FROM listings l WHERE l.status='active' ORDER BY (l.featured_until > NOW()) DESC, l.id DESC LIMIT 30`).all();
  const name = site();
  const title = getSetting('seo_home_title') || `${name}: Post Free Ads, Buy & Sell Anything Near You in India`;
  const description = getSetting('seo_home_description') || `Post free ads in a minute and sell faster. Buy and sell mobiles, bikes, cars, furniture, electronics, property and more in ${L.cities.slice(0, 4).map((c) => c.name).join(', ')} and across India. Open your own online shop on ${name}.`;
  return { title, description, canonical: '/', ld: [
    { '@context': 'https://schema.org', '@type': 'WebSite', name, url: base + '/', potentialAction: { '@type': 'SearchAction', target: `${base}/search?q={search_term_string}`, 'query-input': 'required name=search_term_string' } },
    { '@context': 'https://schema.org', '@type': 'Organization', name, url: base + '/', logo: `${base}/logo.png`, ...(getSetting('support_email') ? { email: getSetting('support_email') } : {}) }],
    body: `<h1>Buy &amp; sell anything, anywhere: post free ads on ${esc(name)}</h1>
<p>Post a free ad in under a minute with photos, price and your phone number, or open your own online shop. Buyers find you by search, voice or photo. <a href="/post">Post a free ad</a> · <a href="/open-shop">Open a shop</a> · <a href="/shops">Browse shops</a></p>
<h2>Latest ads</h2>${adList(items)}${await browseLinks(base, L)}` };
}

async function product(base, id, slug) {
  const l = await db.prepare(`SELECT l.*, COALESCE(l.price_updated_at > (NOW() - INTERVAL 24 HOUR), 0) AS price_fresh, s.name AS shop_name, s.slug AS shop_slug, s.status AS shop_status, u.name AS seller_name
    FROM listings l LEFT JOIN shops s ON s.id=l.shop_id LEFT JOIN users u ON u.id=l.user_id WHERE l.id=?`).get(id);
  if (!l || l.status === 'hidden') return { status: 404, title: `Ad not found | ${site()}`, description: 'This ad has been sold or removed.', robots: NOINDEX,
    body: `<h1>This ad is no longer available</h1><p>It may have been sold or removed. <a href="/">See the latest ads</a> or <a href="/categories">browse categories</a>.</p>` };
  const canonical = adPath(l);
  if (slug !== null && slug !== adSlug(l.title, l.city)) return { redirect: canonical };
  const images = (() => { const a = parseList(l.images); return a.length ? a : l.image ? [l.image] : []; })().map((u) => abs(base, u));
  const opts = parseList(l.options), attrs = parseList(l.attrs), unit = unitLabel(l);
  const amazonNoPrice = l.source === 'amazon' && !(l.price_fresh && l.price);
  const where = l.city === ONLINE ? 'online, delivered across India' : `in ${l.city}`;
  const pt = priceText(l);
  const title = cut(`${l.title}${amazonNoPrice || !Number(l.price) ? '' : ` ${opts.length ? '' : 'for '}${pt}`} ${l.city === ONLINE ? '' : `in ${l.city}`}`, 70) + ` | ${site()}`;
  const description = cut(`${l.title}: ${amazonNoPrice ? '' : `${pt}. `}${l.description ? l.description + ' ' : ''}${l.category} ${where}. ${l.shop_name ? `Sold by ${l.shop_name}.` : ''} See photos and contact the seller on ${site()}.`, 158);
  const trail = [['Home', '/'], [l.category, catPath(l.category)], ...(l.city === ONLINE ? [] : [[`${l.category} in ${l.city}`, catPath(l.category, l.city)]]), [l.title, canonical]];
  const related = await db.prepare(`SELECT ${LCOLS} FROM listings l WHERE l.status='active' AND l.category=? AND l.id<>? ORDER BY (l.city=?) DESC, l.id DESC LIMIT 12`).all(l.category, l.id, l.city);
  const out = { title, description, canonical, image: images[0], type: 'product', robots: l.status === 'active' ? '' : NOINDEX, ld: [crumbs(base, trail)] };
  if (!amazonNoPrice && Number(l.price) > 0) {
    const avail = `https://schema.org/${inStock(l) ? 'InStock' : 'OutOfStock'}`;
    const until = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const brand = attrs.find((a) => /^brand$/i.test(a.name))?.value;
    const cond = attrs.find((a) => /^condition$/i.test(a.name))?.value || '';
    const priced = opts.filter((o) => o.price > 0);
    out.price = l.price;
    out.ld.push({ '@context': 'https://schema.org', '@type': 'Product', name: l.title, description: cut(l.description || l.title, 4900), ...(images.length ? { image: images } : {}), sku: String(l.id), category: l.category,
      ...(brand ? { brand: { '@type': 'Brand', name: brand } } : {}),
      ...(attrs.length ? { additionalProperty: attrs.map((a) => ({ '@type': 'PropertyValue', name: a.name, value: a.value })) } : {}),
      offers: priced.length > 1
        ? { '@type': 'AggregateOffer', priceCurrency: 'INR', lowPrice: Math.min(...priced.map((o) => o.price)), highPrice: Math.max(...priced.map((o) => o.price)), offerCount: priced.length, availability: avail, url: abs(base, href(canonical)) }
        : { '@type': 'Offer', priceCurrency: 'INR', price: priced[0]?.price || Number(l.price), priceValidUntil: until, availability: avail, url: abs(base, href(canonical)),
          ...(/used|old|second/i.test(cond) ? { itemCondition: 'https://schema.org/UsedCondition' } : /new/i.test(cond) ? { itemCondition: 'https://schema.org/NewCondition' } : {}),
          seller: { '@type': l.shop_name ? 'Organization' : 'Person', name: l.shop_name || l.seller_name || site() } } });
  }
  out.body = `${crumbHtml(trail)}
<h1>${esc(l.title)}</h1>
${images[0] ? `<p><img src="${esc(images[0])}" alt="${esc(l.title)}" width="480" style="max-width:100%;height:auto"></p>` : ''}
${pt ? `<p class="price big">${esc(pt)}</p>` : ''}
${opts.length ? `<h2>Options</h2><ul>${opts.map((o) => `<li>${esc(o.label)}: ${inr(o.price)}${o.stock === 0 ? ' (out of stock)' : ''}</li>`).join('')}</ul>` : ''}
${!opts.length && l.stock !== null ? `<p>${l.stock > 0 ? `In stock: ${l.stock} available` : 'Out of stock'}${unit ? ` (${esc(unit)} each)` : ''}</p>` : ''}
${l.description ? `<h2>Description</h2><p>${esc(l.description).replace(/\n/g, '<br>')}</p>` : ''}
${attrs.length ? `<h2>Details</h2><table>${attrs.map((a) => `<tr><th>${esc(a.name)}</th><td>${esc(a.value)}</td></tr>`).join('')}</table>` : ''}
<p>${esc(l.category)} ${esc(where)}. ${l.shop_name && l.shop_slug ? `Sold by <a href="/shops/${esc(l.shop_slug)}">${esc(l.shop_name)}</a>.` : l.seller_name ? `Seller: ${esc(l.seller_name)}.` : ''}</p>
${related.length ? `<h2>Similar ${esc(l.category)} ads</h2>${adList(related)}` : ''}
<p><a href="${catPath(l.category)}">All ${esc(l.category)}</a>${l.city !== ONLINE ? ` · <a href="${cityPath(l.city)}">Everything in ${esc(l.city)}</a>` : ''} · <a href="/post">Post a free ad</a></p>`;
  return out;
}

async function browse(base, catSlug, citySlug) {
  const L = await getLists();
  const cat = catSlug ? L.catBySlug.get(catSlug) : null, city = citySlug ? L.cityBySlug.get(citySlug) : null;
  if ((catSlug && !cat) || (citySlug && !city)) return notFound();
  const w = ["l.status='active'"], a = [];
  if (cat) { w.push('l.category=?'); a.push(cat.name); }
  if (city) { w.push("(l.city=? OR l.source='amazon')"); a.push(city.name); }
  const items = await db.prepare(`SELECT ${LCOLS} FROM listings l WHERE ${w.join(' AND ')} ORDER BY (l.featured_until > NOW()) DESC, l.id DESC LIMIT 48`).all(...a);
  const what = cat ? cat.name : 'Ads', inCity = city ? ` in ${city.name}` : ' in India';
  const canonical = cat ? catPath(cat.name, city?.name) : cityPath(city.name);
  const title = cat ? `${cat.name} for Sale${inCity}: Buy & Sell New and Used | ${site()}` : `Buy & Sell in ${city.name}: Free Classified Ads | ${site()}`;
  const description = cut(cat ? `Find ${cat.name.toLowerCase()} for sale${inCity}: ${items.length ? `${items.length}+ ads with photos and prices` : 'new ads every day'}. Contact sellers directly or post your own free ad on ${site()}.`
    : `Free classified ads in ${city.name}${city.state ? `, ${city.state}` : ''}: mobiles, bikes, cars, furniture, property, jobs and more. Post your free ad today on ${site()}.`, 158);
  const trail = [['Home', '/'], ...(cat ? [[cat.name, catPath(cat.name)]] : []), ...(city ? [[cat ? `${cat.name} in ${city.name}` : city.name, canonical]] : [])];
  const others = cat
    ? `<h2>${esc(cat.name)} in other cities</h2><p>${L.cities.filter((c) => c.name !== city?.name).map((c) => `<a href="${catPath(cat.name, c.name)}">${esc(cat.name)} in ${esc(c.name)}</a>`).join(' · ')}</p>`
    : '';
  const cats = city ? `<h2>Categories in ${esc(city.name)}</h2><p>${L.cats.map((c) => `<a href="${catPath(c.name, city.name)}">${esc(c.name)} in ${esc(city.name)}</a>`).join(' · ')}</p>` : '';
  return { title, description, canonical, robots: items.length ? '' : NOINDEX, ld: [crumbs(base, trail),
    { '@context': 'https://schema.org', '@type': 'ItemList', itemListElement: items.slice(0, 30).map((l, i) => ({ '@type': 'ListItem', position: i + 1, url: abs(base, href(adPath(l))), name: l.title })) }],
    body: `${crumbHtml(trail)}<h1>${esc(what)}${esc(inCity)}</h1><p>${esc(description)}</p>${items.length ? adList(items) : '<p>No ads here yet. <a href="/post">Post the first one free</a>.</p>'}${cats}${others}` };
}

async function shop(base, slug) {
  const s = await db.prepare("SELECT id, name, slug, photo, city, address, description, status FROM shops WHERE slug=? AND status IN ('active','unclaimed')").get(slug);
  if (!s) return notFound('Shop not found');
  const items = await db.prepare(`SELECT ${LCOLS} FROM listings l WHERE l.status='active' AND l.shop_id=? ORDER BY l.id DESC LIMIT 60`).all(s.id);
  const canonical = `/shops/${s.slug}`;
  return { title: cut(`${s.name}, ${s.city}: Shop Online`, 70) + ` | ${site()}`, canonical, image: abs(base, s.photo), robots: s.status === 'unclaimed' ? NOINDEX : '',
    description: cut(`${s.name} in ${s.city}${s.address ? ` (${s.address})` : ''}. ${s.description || ''} ${items.length ? `${items.length} products with prices.` : ''} Shop online on ${site()}.`, 158),
    ld: [crumbs(base, [['Home', '/'], ['Shops', '/shops'], [s.name, canonical]]),
      { '@context': 'https://schema.org', '@type': 'Store', name: s.name, url: abs(base, canonical), ...(s.photo ? { image: abs(base, s.photo) } : {}), ...(s.description ? { description: s.description } : {}),
        address: { '@type': 'PostalAddress', ...(s.address ? { streetAddress: s.address } : {}), addressLocality: s.city, addressCountry: 'IN' } }],
    body: `${crumbHtml([['Home', '/'], ['Shops', '/shops'], [s.name, canonical]])}<h1>${esc(s.name)}</h1><p>${esc([s.address, s.city].filter(Boolean).join(', '))}</p>${s.description ? `<p>${esc(s.description)}</p>` : ''}<h2>Products</h2>${adList(items)}` };
}

async function shops(base) {
  const list = await db.prepare("SELECT name, slug, city FROM shops WHERE status='active' ORDER BY id DESC LIMIT 100").all();
  return { title: `Shops Near You: Local Stores Selling Online | ${site()}`, canonical: '/shops', description: `Browse local shops and their products with prices. Open your own online shop on ${site()} in minutes.`,
    body: `<h1>Shops</h1><ul class="ssr-list">${list.map((s) => `<li><a href="/shops/${esc(s.slug)}">${esc(s.name)}</a>, ${esc(s.city)}</li>`).join('')}</ul><p><a href="/open-shop">Open your own shop</a></p>` };
}

async function infoPage(slug) {
  const p = await db.prepare('SELECT title, body FROM pages WHERE slug=?').get(slug);
  if (!p) return notFound('Page not found');
  const fill = (t) => String(t || '').replace(/\{\{(\w+)\}\}/g, (_, k) => ({ site: site(), email: getSetting('support_email') }[k] ?? ''));
  return { title: `${fill(p.title)} | ${site()}`, description: cut(fill(p.body), 158), canonical: slug === 'contact' ? '/contact' : `/page/${slug}`,
    body: `<h1>${esc(fill(p.title))}</h1><p>${esc(cut(fill(p.body), 1500)).replace(/\n/g, '<br>')}</p>` };
}

const STATIC = {
  '/post': async (base) => ({ title: `Post Free Ads Online: Sell Anything Fast in India | ${site()}`, canonical: '/post',
    description: `Post a free classified ad in 1 minute: mobiles, bikes, cars, furniture, electronics, property, jobs and services. Add photos and price, and buyers in your city contact you directly.`,
    body: `<h1>Post a free ad</h1><p>Selling something? Post your ad free on ${esc(site())} in under a minute:</p><ol><li>Type a title, choose a category and city, and set your price.</li><li>Add up to 6 photos. AI can write the description for you.</li><li>Publish: buyers call or WhatsApp you directly.</li></ol><p>Want more buyers? Make it a Premium ad so it shows first, or <a href="/open-shop">open your own shop</a>.</p>${await browseLinks(base, await getLists())}` }),
  '/open-shop': async () => ({ title: `Open Your Online Shop in Minutes | ${site()}`, canonical: '/open-shop',
    description: `Open your own online shop page on ${site()}: all your products on one page with your name, photo, phone and WhatsApp. Sell to buyers in your city and across India.`,
    body: `<h1>Open your online shop</h1><p>Get your own shop page with a link to share, list all your products with prices, units and options, and take orders online. Just talk: AI fills in the details for you.</p><p><a href="/pricing">See shop plans</a></p>` }),
  '/categories': async (base) => { const L = await getLists(); return { title: `All Categories: Buy & Sell Anything | ${site()}`, canonical: '/categories', description: `Browse every category on ${site()}: ${L.cats.map((c) => c.name).join(', ')}.`,
    body: `<h1>Categories</h1><ul class="ssr-list">${L.cats.map((c) => `<li><a href="${catPath(c.name)}">${esc(c.name)}</a></li>`).join('')}</ul>${await browseLinks(base, L)}` }; },
  '/shops': shops,
  '/pricing': async () => ({ title: `Pricing: Free Ads, Premium Ads and Shop Plans | ${site()}`, canonical: '/pricing', description: `Posting an ad on ${site()} is free. See the prices for Premium ads and online shop plans.`, body: '<h1>Pricing</h1><p>Free ads, Premium ads and shop plans.</p>' }),
  '/voice': async () => ({ title: `Voice Assistant: Buy and Sell by Talking | ${site()}`, canonical: '/voice', description: `Talk to our AI voice assistant in Telugu or English to find items or post your ad.`, body: '<h1>Voice assistant</h1>' }),
  '/contact': () => infoPage('contact'),
};
// Pages that must never be in search results
const PRIVATE = /^\/(admin|dashboard|login|reset|checkout|order)(\/|$)/;
const notFound = (h = 'Page not found') => ({ status: 404, title: `${h} | ${site()}`, description: '', robots: NOINDEX, body: `<h1>${esc(h)}</h1><p><a href="/">Go to the home page</a></p>` });

async function route(req, base) {
  let p; try { p = decodeURIComponent(req.path); } catch { return notFound(); }
  if (p.length > 1 && p.endsWith('/')) return { redirect: p.replace(/\/+$/, '') };
  if (p === '/') return home(base);
  if (STATIC[p]) return STATIC[p](base);
  if (PRIVATE.test(p)) return { title: site(), robots: 'noindex, nofollow', body: '' };
  if (p === '/search') return { title: `${req.query.q ? `${cut(String(req.query.q), 60)}: ` : ''}Search | ${site()}`, robots: NOINDEX, canonical: '', body: '' };
  let m;
  if ((m = /^\/ad\/(\d+)$/.exec(p))) { const r = await product(base, Number(m[1]), null); return r.status ? r : { redirect: r.canonical }; }
  if ((m = /^\/shop\/(\d+)$/.exec(p))) { const s = await db.prepare('SELECT slug FROM shops WHERE id=?').get(Number(m[1])); return s?.slug ? { redirect: `/shops/${s.slug}` } : notFound(); }
  if ((m = /^\/shops\/([^/]+)$/.exec(p))) return shop(base, m[1]);
  if ((m = /^\/category\/([^/]+)(?:\/([^/]+))?$/.exec(p))) return browse(base, m[1], m[2] || null);
  if ((m = /^\/city\/([^/]+)$/.exec(p))) return browse(base, null, m[1]);
  if ((m = /^\/page\/([^/]+)$/.exec(p))) return infoPage(m[1]);
  if ((m = /^\/video\/\d+$/.exec(p))) return { title: site(), robots: NOINDEX, body: '' };
  if ((m = /^\/([^/]+)-(\d+)$/.exec(p))) return product(base, Number(m[2]), m[1]);
  return notFound();
}

// ---------- Fill the built index.html ----------
function fill(tpl, base, r) {
  const name = site(), canonical = r.canonical === undefined ? '' : r.canonical;
  const head = [
    r.robots ? `<meta name="robots" content="${r.robots}">` : '',
    canonical ? `<link rel="canonical" href="${esc(abs(base, href(canonical)))}">` : '',
    getSetting('google_site_verification') ? `<meta name="google-site-verification" content="${esc(getSetting('google_site_verification'))}">` : '',
    getSetting('bing_site_verification') ? `<meta name="msvalidate.01" content="${esc(getSetting('bing_site_verification'))}">` : '',
    `<meta property="og:site_name" content="${esc(name)}">`,
    `<meta property="og:type" content="${r.type === 'product' ? 'product' : 'website'}">`,
    `<meta property="og:title" content="${esc(r.title)}">`,
    r.description ? `<meta property="og:description" content="${esc(r.description)}">` : '',
    canonical ? `<meta property="og:url" content="${esc(abs(base, href(canonical)))}">` : '',
    `<meta property="og:image" content="${esc(r.image || `${base}/logo.png`)}">`,
    r.price ? `<meta property="product:price:amount" content="${r.price}"><meta property="product:price:currency" content="INR">` : '',
    `<meta name="twitter:card" content="${r.image ? 'summary_large_image' : 'summary'}">`,
    ...(r.ld || []).map(ld),
  ].filter(Boolean).join('\n    ');
  return tpl
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(r.title || name)}</title>`)
    .replace(/<meta name="description"[^>]*>/, r.description ? `<meta name="description" content="${esc(r.description)}">` : '')
    .replace('</head>', `    ${head}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root">${r.body ? `<div class="ssr"><header class="top"><div class="wrap top-in"><a href="/" class="mark">${esc(name)}</a></div></header><main class="wrap page">${r.body}</main></div>` : ''}</div>`);
}

// ---------- Sitemaps ----------
const PER = 10000;
let smCache = new Map();
const xml = (body) => `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
const url = (loc, lastmod, extra = '') => `<url><loc>${esc(loc)}</loc>${lastmod ? `<lastmod>${String(lastmod).slice(0, 10)}</lastmod>` : ''}${extra}</url>`;
async function sitemap(name, base) {
  const key = `${base}|${name}`, hit = smCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.body;
  let body = null, m;
  const today = new Date().toISOString();
  if (name === 'sitemap') {
    const n = Number((await db.prepare("SELECT COUNT(*) n FROM listings WHERE status='active'").get()).n);
    const parts = ['pages', 'browse', 'shops', ...Array.from({ length: Math.max(1, Math.ceil(n / PER)) }, (_, i) => `ads-${i + 1}`)];
    body = xml(`<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${parts.map((p) => `<sitemap><loc>${base}/sitemap-${p}.xml</loc><lastmod>${today.slice(0, 10)}</lastmod></sitemap>`).join('')}</sitemapindex>`);
  } else if (name === 'sitemap-pages') {
    const pages = (await db.prepare('SELECT slug, updated_at FROM pages').all()).map((p) => url(`${base}${p.slug === 'contact' ? '/contact' : `/page/${p.slug}`}`, p.updated_at));
    body = xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/post', '/open-shop', '/categories', '/shops', '/pricing', '/voice'].map((p) => url(base + p, today)).join('')}${pages.join('')}</urlset>`);
  } else if (name === 'sitemap-browse') {
    const L = await getLists();
    const combos = await db.prepare("SELECT category, city, MAX(COALESCE(updated_at, created_at)) m FROM listings WHERE status='active' GROUP BY category, city").all();
    const catLast = new Map(), cityLast = new Map();
    for (const c of combos) { if (!catLast.has(c.category) || c.m > catLast.get(c.category)) catLast.set(c.category, c.m); if (!cityLast.has(c.city) || c.m > cityLast.get(c.city)) cityLast.set(c.city, c.m); }
    const okCat = new Set(L.cats.map((c) => c.name)), okCity = new Set(L.cities.map((c) => c.name));
    body = xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[
      ...[...catLast].filter(([c]) => okCat.has(c)).map(([c, t]) => url(base + catPath(c), t)),
      ...[...cityLast].filter(([c]) => okCity.has(c)).map(([c, t]) => url(base + cityPath(c), t)),
      ...combos.filter((c) => okCat.has(c.category) && okCity.has(c.city)).map((c) => url(base + catPath(c.category, c.city), c.m))].join('')}</urlset>`);
  } else if (name === 'sitemap-shops') {
    const rows = await db.prepare("SELECT s.slug, (SELECT MAX(COALESCE(l.updated_at, l.created_at)) FROM listings l WHERE l.shop_id=s.id) m, s.created_at FROM shops s WHERE s.status='active' AND s.slug IS NOT NULL").all();
    body = xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${rows.map((s) => url(`${base}/shops/${s.slug}`, s.m || s.created_at)).join('')}</urlset>`);
  } else if ((m = /^sitemap-ads-(\d+)$/.exec(name))) {
    const rows = await db.prepare("SELECT id, title, city, image, COALESCE(updated_at, created_at) m FROM listings WHERE status='active' ORDER BY id LIMIT ? OFFSET ?").all(PER, (Number(m[1]) - 1) * PER);
    if (rows.length || m[1] === '1') body = xml(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${rows.map((l) =>
      url(base + href(adPath(l)), l.m, l.image ? `<image:image><image:loc>${esc(abs(base, l.image))}</image:loc></image:image>` : '')).join('')}</urlset>`);
  }
  if (body) smCache.set(key, { at: Date.now(), body });
  return body;
}

export function registerSeo(app, dist) {
  const tplPath = dist && path.join(dist, 'index.html');
  let tpl = '', tplAt = 0;
  const template = () => { try { const st = fs.statSync(tplPath); if (st.mtimeMs !== tplAt) { tpl = fs.readFileSync(tplPath, 'utf8'); tplAt = st.mtimeMs; } } catch { /* keep the last one */ } return tpl; };

  app.get('/robots.txt', (req, res) => {
    const base = baseOf(req);
    res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /dashboard\nDisallow: /checkout/\nDisallow: /order/\nDisallow: /login\nDisallow: /reset\n\nSitemap: ${base}/sitemap.xml\n`);
  });
  app.get(/^\/(sitemap(?:-[a-z]+(?:-\d+)?)?)\.xml$/, async (req, res, next) => {
    try {
      const body = await sitemap(req.params[0], baseOf(req));
      if (!body) return res.status(404).type('text/plain').send('Not found');
      res.type('application/xml').set('Cache-Control', 'public, max-age=3600').send(body);
    } catch (e) { next(e); }
  });
  if (!dist) return;
  app.get('*', async (req, res) => {
    if (/\.[a-z0-9]{2,5}$/i.test(req.path)) return res.status(404).type('text/plain').send('Not found');    // missing file, not a page
    const t = template();
    res.set('Cache-Control', 'no-cache');
    try {
      const base = baseOf(req), r = await route(req, base);
      if (r.redirect) return res.redirect(301, href(r.redirect) + (req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''));
      res.status(r.status || 200).type('html').send(fill(t, base, r));
    } catch (e) {
      console.error('SEO render failed:', req.path, e.message);
      res.type('html').send(t);                                  // never block the page: send the plain app
    }
  });
}
