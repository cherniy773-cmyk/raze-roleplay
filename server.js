const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const config = require('./lib/config');
const db = require('./lib/db');
const auth = require('./lib/auth');
const status = require('./lib/status');
const { render, pages } = require('./lib/views');
const snapshot = require('./data/community.json');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const SECURITY = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https://i.ytimg.com; script-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function send(req, res, code, body, type, extra = {}) {
  const headers = { ...SECURITY, 'Content-Type': type, 'Cache-Control': 'no-store', ...extra };
  if (/text|json|svg|xml/.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    body = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(code, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}
const json = (req, res, code, data, extra) => send(req, res, code, JSON.stringify(data), 'application/json', extra);
const redirect = (res, to, cookies) => { res.writeHead(302, { ...SECURITY, Location: to, ...(cookies && { 'Set-Cookie': cookies }) }); res.end(); };

// Fixed-window limiter for sign-in attempts
const hits = new Map();
function limited(req) {
  const ip = (config.trustProxy && req.headers['x-forwarded-for']?.split(',').pop().trim()) || req.socket.remoteAddress;
  const now = Date.now();
  if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  let h = hits.get(ip);
  if (!h || h.reset < now) hits.set(ip, h = { n: 0, reset: now + 10 * 60000 });
  return ++h.n > 20;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 10000) req.destroy(); });
    req.on('end', () => { try { const v = JSON.parse(raw); resolve(v && typeof v === 'object' ? v : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

let live, liveAt = 0;
async function community() {
  if (!config.dataUrl) return snapshot;
  if (Date.now() - liveAt > 60000) {
    liveAt = Date.now();
    try {
      const r = await fetch(config.dataUrl, { signal: AbortSignal.timeout(3000) });
      const d = await r.json();
      if (!['gangs', 'factions', 'team', 'admins', 'helpers', 'richest', 'hours'].every((k) => Array.isArray(d[k]))) throw new Error('bad shape');
      live = { ...d, live: true };
    } catch (err) { console.error('DATA_URL:', err.message); live = null; }
  }
  return live || snapshot;
}

let counts, countsAt = 0;
async function discordCounts() {
  if (Date.now() - countsAt < 60000) return counts;
  countsAt = Date.now();
  try {
    const code = config.invite.split('/').filter(Boolean).pop();
    const r = await fetch(`https://discord.com/api/v10/invites/${encodeURIComponent(code)}?with_counts=true`, { signal: AbortSignal.timeout(3000) });
    const d = r.ok ? await r.json() : null;
    counts = d?.approximate_member_count ? { online: d.approximate_presence_count, members: d.approximate_member_count } : null;
  } catch { counts = null; }
  return counts;
}

async function api(req, res, url) {
  if (req.method === 'GET' && url === '/api/status') return json(req, res, 200, await status.cached(config.host, config.gamePort));
  if (req.method === 'GET' && url === '/api/discord') return json(req, res, 200, await discordCounts() || {});
  if (req.method === 'GET') return json(req, res, 404, { error: 'Not found' });

  // Writes: same-origin JSON only (CSRF protection)
  const origin = req.headers.origin;
  if (!/^application\/json/.test(req.headers['content-type'] || '') || (origin && new URL(origin, config.site).host !== req.headers.host && origin !== config.site))
    return json(req, res, 403, { error: 'Request refused.' });
  const body = await readBody(req);
  const text = (k) => (typeof body[k] === 'string' ? body[k].trim() : '');
  const user = auth.currentUser(req);

  if (req.method === 'POST' && (url === '/api/login' || url === '/api/register')) {
    if (limited(req)) return json(req, res, 429, { error: 'Too many attempts. Try again in 10 minutes.' });
    const password = typeof body.password === 'string' ? body.password : '';
    const r = await (url === '/api/login' ? auth.login : auth.register)(text('username'), password);
    if (r.error) return json(req, res, 400, r);
    return json(req, res, 200, { ok: true }, { 'Set-Cookie': auth.startSession(r.id) });
  }
  if (req.method === 'POST' && url === '/api/logout') return json(req, res, 200, { ok: true }, { 'Set-Cookie': auth.endSession(req) });

  if (user?.role !== 'admin') return json(req, res, 403, { error: 'Administrators only.' });
  if (req.method === 'POST' && url === '/api/news') {
    const [title, msg, link] = [text('title'), text('body'), text('link')];
    const category = ['Announcement', 'Update', 'Event', 'Guide'].includes(text('category')) ? text('category') : 'Announcement';
    if (!title || title.length > 120 || !msg || msg.length > 2000) return json(req, res, 400, { error: 'Title and message are required.' });
    if (link && !/^https:\/\/\S+$/.test(link)) return json(req, res, 400, { error: 'The link must start with https://' });
    db.prepare('INSERT INTO news(title,body,category,link) VALUES(?,?,?,?)').run(title, msg, category, link || null);
    return json(req, res, 200, { ok: true });
  }
  const del = req.method === 'DELETE' && url.match(/^\/api\/news\/(\d+)$/);
  if (del) { db.prepare('DELETE FROM news WHERE id = ?').run(Number(del[1])); return json(req, res, 200, { ok: true }); }
  json(req, res, 404, { error: 'Not found' });
}

async function discordAuth(req, res, u) {
  if (!config.discordId || !config.discordSecret) return redirect(res, '/login');
  const redirectUri = `${config.site}/auth/discord/callback`;
  if (u.pathname === '/auth/discord') {
    const state = crypto.randomBytes(16).toString('hex');
    const q = new URLSearchParams({ client_id: config.discordId, redirect_uri: redirectUri, response_type: 'code', scope: 'identify', state });
    return redirect(res, `https://discord.com/oauth2/authorize?${q}`, auth.cookie('oauth', state, 600));
  }
  const state = u.searchParams.get('state'), code = u.searchParams.get('code');
  if (!code || !state || state !== auth.cookies(req).oauth) return redirect(res, '/login?error=1');
  try {
    const token = await (await fetch('https://discord.com/api/oauth2/token', { method: 'POST', signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ client_id: config.discordId, client_secret: config.discordSecret, grant_type: 'authorization_code', code, redirect_uri: redirectUri }) })).json();
    const me = await (await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${token.access_token}` }, signal: AbortSignal.timeout(5000) })).json();
    if (!me.id) throw new Error('no profile');
    db.prepare('INSERT INTO users(username,discord_id) VALUES(?,?) ON CONFLICT(discord_id) DO UPDATE SET username = excluded.username').run(me.global_name || me.username, me.id);
    const { id } = db.prepare('SELECT id FROM users WHERE discord_id = ?').get(me.id);
    redirect(res, '/login', [auth.startSession(id), auth.cookie('oauth', '', 0)]);
  } catch (err) { console.error('Discord login:', err.message); redirect(res, '/login?error=1'); }
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const url = u.pathname.length > 1 ? u.pathname.replace(/\/$/, '') : '/';
  if (url.startsWith('/api/')) return api(req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, 'Method not allowed', 'text/plain');
  if (url === '/auth/discord' || url === '/auth/discord/callback') return discordAuth(req, res, u);
  if (url === '/helpers') return redirect(res, '/staff');
  if (url === '/robots.txt') return send(req, res, 200, `User-agent: *\nDisallow: /api/\nSitemap: ${config.site}/sitemap.xml\n`, 'text/plain');
  if (url === '/sitemap.xml') {
    const urls = Object.keys(pages).filter((p) => p.startsWith('/') && !pages[p].noindex).map((p) => `<url><loc>${config.site}${p}</loc></url>`).join('');
    return send(req, res, 200, `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`, 'application/xml');
  }
  if (TYPES[path.extname(url)]) {
    const file = path.join(PUBLIC, url);
    if (file.startsWith(PUBLIC + path.sep)) {
      try { return send(req, res, 200, await fs.promises.readFile(file), TYPES[path.extname(url)], { 'Cache-Control': 'public, max-age=3600' }); } catch { /* falls through to 404 */ }
    }
  }
  const found = Object.hasOwn(pages, url) && url.startsWith('/');
  const html = render(found ? url : '404', {
    user: auth.currentUser(req), data: await community(), error: u.searchParams.has('error'),
    news: db.prepare('SELECT * FROM news ORDER BY date DESC, id DESC LIMIT 60').all(),
  });
  send(req, res, found ? 200 : 404, html, 'text/html; charset=utf-8');
}

const server = http.createServer((req, res) => handle(req, res).catch((err) => {
  console.error(err);
  if (!res.headersSent) send(req, res, 500, 'Server error', 'text/plain');
}));

auth.ensureAdmin().then(() => server.listen(config.port, () => console.log(`RAZE RolePlay running on ${config.site}`)));
