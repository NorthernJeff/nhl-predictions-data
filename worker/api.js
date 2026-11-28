/**
 * NHL Win/Loss Lines — hockey pool service (Cloudflare Worker route /api).
 * Storage: a Cloudflare D1 database bound to this Worker as "DB" (see wrangler.jsonc).
 * Every rule that matters is enforced here: entry deadline, unique names per pool,
 * exact pick counts, valid playoff players/teams, and no edits after entering.
 *
 * Pool types:
 *   playoffs — 2 C, 2 LW, 2 RW, 4 D, 2 G, 5 teams from the 16 playoff teams.
 *   monthly  — 10 skaters from a top-25 points list frozen when the pool is created, 2 G, 5 teams.
 *              Covers the next calendar month that hasn't started; only each team's first N games of
 *              that month count, N = fewest games any team plays that month (stored with the pool).
 */
import { monthlyValues, snapStatus, takeSnapshot } from './snap.js';
import { nameProblem } from './names.js';
const NEED = { C: 2, LW: 2, RW: 2, D: 4, G: 2, T: 5 };
const NEED_M = { S: 10, G: 2, T: 5 };
// Admins can only pick one of these fixed name requests (no free text, so the site carries no messages).
const NAME_NOTES = { '1': 'Please use your initials.', '2': 'Please use a nickname.', '3': 'Please use your initials plus a team or number, e.g. JL-Habs.' };
const noteText = n => NAME_NOTES[String(n || '')] || '';
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const monthName = m => MONTHS[+m.slice(5, 7) - 1] + ' ' + m.slice(0, 4);
const TZ = 'America/Toronto';

const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
// Random device id kept in a cookie (no personal information) so one device can enter a pool only once.
const DEV_COOKIE = 'pdev';
function deviceOf(request) {
  const m = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)pdev=([A-Za-z0-9]{16,40})/);
  return m ? m[1] : null;
}
const randKey = (len, abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') => [...crypto.getRandomValues(new Uint8Array(len))].map(b => abc[b % abc.length]).join('');
async function sha(s) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); }
const normKey = k => String(k || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// The network a request came from, as a one-way scrambled code (the IP address itself is never stored).
// Every device behind one home router shares an IPv4 address; for IPv6 the home network is the first half (/64).
// Salted with the OWNER_KEY secret, so the code can't be reversed; with no secret set, nothing is stored.
function netPrefix(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.split('::');
  const head = a ? a.split(':') : [], tail = b === undefined ? [] : (b ? b.split(':') : []);
  const full = b === undefined ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
async function netOf(ctx) {
  const secret = String(ctx.env.OWNER_KEY || ''), ip = ctx.request.headers.get('CF-Connecting-IP');
  if (secret.length < 16 || !ip) return null;
  return sha('net:' + secret + ':' + netPrefix(ip));
}

export async function onRequest(ctx) {
  const { request } = ctx;
  let dev = deviceOf(request), fresh = false;
  if (!dev) { dev = randKey(24, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'); fresh = true; }
  ctx.device = dev;
  const res = await handle(ctx);
  if (fresh) res.headers.append('Set-Cookie', `${DEV_COOKIE}=${dev}; Path=/api; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
  return res;
}

async function handle(ctx) {
  const { request, env } = ctx;
  try {
    if (!env.DB) return json({ ok: false, error: 'The pool database is not connected yet.' });
    await ensureTables(env.DB);
    let p = {};
    if (request.method === 'POST') { try { p = JSON.parse(await request.text()); } catch (e) {} }
    else p = Object.fromEntries(new URL(request.url).searchParams);
    if (p.action === 'ping') return json({ ok: true });
    if (p.action === 'create') return json(await createPool(ctx, p));
    if (p.action === 'pool') return json(await getPool(ctx, p));
    if (p.action === 'enter') return json(await addEntry(ctx, p));
    if (p.action === 'admin') return json(await adminView(ctx, p));
    if (p.action === 'remove') return json(await adminRemove(ctx, p));
    if (p.action === 'setnote') return json(await adminNote(ctx, p));
    if (p.action === 'embedcode') return json(await adminEmbed(ctx, p));
    if (p.action === 'embed') return json(await embedBoard(ctx, p));
    if (p.action === 'ownerlist') return json(await ownerList(ctx, p));
    if (p.action === 'ownermark') return json(await ownerMark(ctx, p));
    if (p.action === 'ownerforget') return json(await ownerForget(ctx, p));
    if (p.action === 'snapstatus') return json(await snapStatus(env, (await siteJSON(ctx, 'season.json')).season));
    if (p.action === 'snapnow') return json(await takeSnapshot(env));
    return json({ ok: false, error: 'Unknown request.' });
  } catch (err) {
    return json({ ok: false, error: String((err && err.message) || err) });
  }
}

let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS pools (code TEXT PRIMARY KEY, type TEXT NOT NULL, season TEXT NOT NULL, created TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS owner_marks (kind TEXT NOT NULL, value TEXT NOT NULL, added TEXT NOT NULL, PRIMARY KEY (kind, value))'),
    db.prepare('CREATE TABLE IF NOT EXISTS entries (code TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, picks TEXT NOT NULL, entered TEXT NOT NULL, PRIMARY KEY (code, name_key))'),
  ]);
  // monthly pools keep their month, N and frozen player list in "meta" (added after launch)
  const cols = await db.prepare('PRAGMA table_info(pools)').all();
  for (const col of ['meta', 'admin_hash', 'note', 'embed', 'creator_device', 'creator_net']) if (!cols.results.some(c => c.name === col)) { try { await db.prepare(`ALTER TABLE pools ADD COLUMN ${col} TEXT`).run(); } catch (e) {} }
  const ecols = await db.prepare('PRAGMA table_info(entries)').all();
  for (const col of ['device', 'ekey']) if (!ecols.results.some(c => c.name === col)) { try { await db.prepare(`ALTER TABLE entries ADD COLUMN ${col} TEXT`).run(); } catch (e) {} }
  tablesReady = true;
}

// The site's own data files, read from this same deployment.
async function siteJSON(ctx, file) {
  const url = new URL('/' + file, ctx.request.url);
  const res = await ctx.env.ASSETS.fetch(new Request(url.toString()));
  if (!res.ok) throw new Error('Could not load ' + file + '.');
  return res.json();
}

const normCode = c => String(c == null ? '' : c).replace(/\D/g, '');
const nameKey = n => String(n).trim().replace(/\s+/g, ' ').toLowerCase();
function posGroups(pos) {
  const g = new Set();
  String(pos || '').toUpperCase().split(/[^A-Z]+/).forEach(p => {
    if (p === 'C') g.add('C'); else if (p === 'LW') g.add('LW'); else if (p === 'RW') g.add('RW');
    else if (p === 'W') { g.add('LW'); g.add('RW'); }
    else if (p === 'F') { g.add('C'); g.add('LW'); g.add('RW'); }
    else if (p === 'D') g.add('D');
  });
  return [...g];
}
// Eastern wall-clock time -> UTC milliseconds (handles EST/EDT).
function easternToUTC(date, time) {
  const m = String(time || '').trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
  let h = 12, min = 0;
  if (m) { h = (+m[1]) % 12 + (m[3].toUpperCase() === 'PM' ? 12 : 0); min = +m[2]; }
  const [Y, M, D] = date.split('-').map(Number);
  let guess = Date.UTC(Y, M - 1, D, h, min);
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(guess)).map(x => [x.type, x.value]));
    const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
    guess += Date.UTC(Y, M - 1, D, h, min) - shown;
  }
  return guess;
}
async function entryStatus(ctx, season) {
  const po = await siteJSON(ctx, 'playoffs.json');
  if (!po || po.season !== season) return { state: 'closed', deadline: null, message: 'The ' + season + ' playoffs are over, so this pool is closed to new entries.' };
  if (!po.seeds) return { state: 'notyet', deadline: null, message: 'Entries open once all 16 playoff teams are known.' };
  if (po.games && po.games.length) return { state: 'closed', deadline: null, message: 'Entries closed when the first playoff game started.' };
  let first = null;
  for (const g of po.schedule || []) { const t = easternToUTC(g[0], g[1]); if (first === null || t < first) first = t; }
  if (first !== null && Date.now() >= first) return { state: 'closed', deadline: first, message: 'Entries closed when the first playoff game started.' };
  return { state: 'open', deadline: first, message: '' };
}

// Regular-season games by month: every played and scheduled game, with each team's game count.
async function monthGames(ctx) {
  const [g, s] = await Promise.all([siteJSON(ctx, 'games.json'), siteJSON(ctx, 'schedule.json')]);
  const list = [];
  for (const x of (g && g.games) || []) list.push({ d: x[0], t: null, a: x[1], h: x[3] });
  const seen = new Set(list.map(x => x.d + x.a + x.h));
  for (const x of (s && s.games) || []) if (!seen.has(x[0] + x[2] + x[3])) list.push({ d: x[0], t: x[1], a: x[2], h: x[3] });
  return list;
}
// The month a new monthly pool covers: the earliest month whose first game hasn't started yet.
async function nextMonth(ctx) {
  const list = await monthGames(ctx), by = {};
  for (const x of list) { const m = x.d.slice(0, 7); (by[m] = by[m] || []).push(x); }
  const now = Date.now();
  for (const m of Object.keys(by).sort()) {
    const gs = by[m];
    if (gs.some(x => x.t === null)) continue; // games already played in this month
    let first = null; for (const x of gs) { const t = easternToUTC(x.d, x.t); if (first === null || t < first) first = t; }
    if (first <= now) continue;
    const cnt = {}; for (const x of gs) { cnt[x.a] = (cnt[x.a] || 0) + 1; cnt[x.h] = (cnt[x.h] || 0) + 1; }
    const teams = Object.keys(cnt);
    if (teams.length < 32) continue; // a month with only a few games (e.g. the end of September)
    return { month: m, first, n: Math.min(...teams.map(t => cnt[t])) };
  }
  return null;
}
function topSkaters(stats, k) {
  const sk = [];
  for (const tm in (stats && stats.skaters) || {}) for (const x of stats.skaters[tm]) sk.push({ n: x[0], t: tm, pos: x[1], gp: x[2], pts: x[3], g: x[5] || 0 });
  sk.sort((a, b) => b.pts - a.pts || b.g - a.g || a.gp - b.gp);
  return sk.slice(0, k).map(x => [x.t, x.n, x.pos, x.pts, x.gp]);
}

// The regular season is over once the site leaves the "regular" phase or every regular-season game has been played.
async function regularSeasonDone(ctx, seasonFile) {
  if (seasonFile.phase && seasonFile.phase !== 'regular') return true;
  const g = await siteJSON(ctx, 'games.json');
  return ((g && g.games) || []).length >= 16 * (seasonFile.gamesPerTeam || 82);
}

async function createPool(ctx, p) {
  if (p.type !== 'playoffs' && p.type !== 'monthly') return { ok: false, error: 'Unknown pool type.' };
  const seasonFile = await siteJSON(ctx, 'season.json'), season = seasonFile.season;
  if (p.type === 'playoffs' && !(await regularSeasonDone(ctx, seasonFile)))
    return { ok: false, error: 'Playoff pools open once the regular season has ended.' };
  let meta = null;
  if (p.type === 'monthly') {
    const nm = await nextMonth(ctx);
    if (!nm) return { ok: false, error: 'There are no more monthly pools this regular season.' };
    const stats = await siteJSON(ctx, 'stats.json');
    const players = topSkaters(stats, 25);
    if (players.length < 25) return { ok: false, error: 'Player statistics are not available yet. Please try again later.' };
    meta = { month: nm.month, n: nm.n, deadline: nm.first, players, frozen: stats.updated || null };
  }
  const adminKey = randKey(10), net = await netOf(ctx);
  for (let i = 0; i < 30; i++) {
    const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
    const r = await ctx.env.DB.prepare('INSERT OR IGNORE INTO pools (code, type, season, created, meta, admin_hash, creator_device, creator_net) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(code, p.type, season, new Date().toISOString(), meta ? JSON.stringify(meta) : null, await sha(code + ':' + adminKey), ctx.device, net).run();
    if (r.meta && r.meta.changes === 1) return { ok: true, code, adminKey: adminKey.slice(0, 5) + '-' + adminKey.slice(5), type: p.type, season, month: meta && meta.month, monthName: meta && monthName(meta.month), n: meta && meta.n };
  }
  return { ok: false, error: 'Could not create a pool code. Please try again.' };
}

async function findPool(ctx, code) {
  const c = normCode(code);
  if (c.length !== 6) return null;
  const row = await ctx.env.DB.prepare('SELECT code, type, season, created, meta, admin_hash, note FROM pools WHERE code = ?').bind(c).first();
  if (row) { try { row.meta = row.meta ? JSON.parse(row.meta) : null; } catch (e) { row.meta = null; } }
  return row;
}
function monthlyStatus(pool) {
  const m = pool.meta || {}, dl = m.deadline;
  if (dl && Date.now() >= dl) return { state: 'closed', deadline: dl, message: 'Entries closed when the first game of ' + monthName(m.month) + ' started.' };
  return { state: 'open', deadline: dl || null, message: '' };
}
const statusFor = (ctx, pool) => pool.type === 'monthly' ? monthlyStatus(pool) : entryStatus(ctx, pool.season);

async function getPool(ctx, p) {
  const pool = await findPool(ctx, p.code);
  if (!pool) return { ok: false, error: 'No pool was found with that Pool Code.' };
  const st = await statusFor(ctx, pool);
  const reveal = st.state === 'closed';
  const { results } = await ctx.env.DB.prepare('SELECT name, picks, entered FROM entries WHERE code = ? ORDER BY entered').bind(pool.code).all();
  const entries = results.map(r => {
    const e = { name: r.name, entered: r.entered };
    if (reveal) { try { e.picks = JSON.parse(r.picks); } catch (x) { e.picks = null; } }
    return e;
  });
  const info = { code: pool.code, type: pool.type, season: pool.season, note: noteText(pool.note) };
  if (pool.type === 'monthly' && pool.meta) {
    Object.assign(info, { month: pool.meta.month, monthName: monthName(pool.meta.month), n: pool.meta.n, players: pool.meta.players, frozen: pool.meta.frozen });
    if (reveal) {
      // games each team played before the month, then every pick's points/saves within its team's first N games
      const g = await siteJSON(ctx, 'games.json'), k0 = {}, start = pool.meta.month + '-01';
      for (const x of (g && g.games) || []) for (const t of [x[1], x[3]]) { k0[t] = k0[t] || 0; if (x[0] < start) k0[t]++; }
      const kinds = { s: new Set(), g: new Set() };
      for (const e of entries) if (e.picks) { (e.picks.S || []).forEach(id => kinds.s.add(id)); (e.picks.G || []).forEach(id => kinds.g.add(id)); }
      try { info.values = await monthlyValues(ctx.env, pool.season, { s: [...kinds.s], g: [...kinds.g] }, k0, pool.meta.n); }
      catch (e) { info.values = {}; info.valuesError = String(e.message || e); }
    }
  }
  return { ok: true, pool: info, status: st, entries, picksVisible: reveal };
}

async function validPicks(ctx, picks, season) {
  if (!picks || typeof picks !== 'object') return 'Your picks are missing.';
  const po = await siteJSON(ctx, 'playoffs.json'), st = await siteJSON(ctx, 'stats.json');
  if (po.season !== season || !po.seeds) return 'The playoff teams are not set yet.';
  const teams = new Set(['W', 'E'].flatMap(c => po.seeds[c].flat()));
  const seen = new Set();
  for (const k in NEED) {
    const arr = picks[k];
    if (!Array.isArray(arr) || arr.length !== NEED[k]) return 'Please pick exactly ' + NEED[k] + ' for ' + k + '.';
    for (const raw of arr) {
      const id = String(raw);
      if (seen.has(id)) return 'You picked the same choice twice: ' + id.replace('|', ' ');
      seen.add(id);
      if (k === 'T') { if (!teams.has(id)) return 'Not a playoff team: ' + id; continue; }
      const bar = id.indexOf('|'), tm = id.slice(0, bar), nm = id.slice(bar + 1);
      if (bar < 1 || !teams.has(tm)) return 'Not on a playoff team: ' + id.replace('|', ' ');
      if (k === 'G') {
        if (!(st.goalies[tm] || []).some(r => r[0] === nm)) return 'Unknown goaltender: ' + nm;
      } else {
        const row = (st.skaters[tm] || []).find(r => r[0] === nm);
        if (!row) return 'Unknown player: ' + nm;
        if (!posGroups(row[1]).includes(k)) return nm + ' cannot be picked as ' + k + '.';
      }
    }
  }
  return '';
}

async function validMonthly(ctx, picks, pool) {
  if (!picks || typeof picks !== 'object') return 'Your picks are missing.';
  const st = await siteJSON(ctx, 'stats.json');
  const allowed = new Set(((pool.meta && pool.meta.players) || []).map(r => r[0] + '|' + r[1]));
  const seen = new Set();
  for (const k in NEED_M) {
    const arr = picks[k];
    if (!Array.isArray(arr) || arr.length !== NEED_M[k]) return 'Please pick exactly ' + NEED_M[k] + (k === 'S' ? ' skaters.' : k === 'G' ? ' goaltenders.' : ' teams.');
    for (const raw of arr) {
      const id = String(raw);
      if (seen.has(id)) return 'You picked the same choice twice: ' + id.replace('|', ' ');
      seen.add(id);
      if (k === 'T') { if (!(st.teams && st.teams[id])) return 'Unknown team: ' + id; continue; }
      const bar = id.indexOf('|'), tm = id.slice(0, bar), nm = id.slice(bar + 1);
      if (k === 'S') { if (!allowed.has(id)) return nm + ' is not on this pool\'s top-25 list.'; continue; }
      if (bar < 1 || !(st.goalies[tm] || []).some(r => r[0] === nm)) return 'Unknown goaltender: ' + nm;
    }
  }
  return '';
}

async function addEntry(ctx, p) {
  const pool = await findPool(ctx, p.code);
  if (!pool) return { ok: false, error: 'No pool was found with that Pool Code.' };
  const st = await statusFor(ctx, pool);
  if (st.state !== 'open') return { ok: false, error: st.message };
  const name = String(p.name || '').trim().replace(/\s+/g, ' ');
  const np = nameProblem(name);
  if (np) return { ok: false, error: np };
  // Entry Key: random code shown to the contestant on the form; only the pool admin can see it afterwards.
  const ekey = String(p.ekey || '').toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(ekey)) return { ok: false, error: 'Your Entry Key is missing. Please reload the page and try again.' };
  const monthly = pool.type === 'monthly';
  const bad = monthly ? await validMonthly(ctx, p.picks, pool) : await validPicks(ctx, p.picks, pool.season);
  if (bad) return { ok: false, error: bad };
  const clean = {};
  for (const k in (monthly ? NEED_M : NEED)) clean[k] = p.picks[k].map(String);
  // The (code, name_key) primary key makes duplicate names impossible, even for simultaneous entries.
  const dup = await ctx.env.DB.prepare('SELECT 1 FROM entries WHERE code = ? AND device = ?').bind(pool.code, ctx.device).first();
  if (dup) return { ok: false, error: 'This device has already entered this pool. Each device can enter a pool only once.' };
  const r = await ctx.env.DB.prepare('INSERT OR IGNORE INTO entries (code, name, name_key, picks, entered, device, ekey) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(pool.code, name, nameKey(name), JSON.stringify(clean), new Date().toISOString(), ctx.device, ekey).run();
  if (!r.meta || r.meta.changes !== 1) return { ok: false, error: 'That name is already taken in this pool. Please choose another.' };
  return { ok: true, name };
}

// ---------- pool admin (needs the Admin Key shown once when the pool was started) ----------
async function adminPool(ctx, p) {
  const pool = await findPool(ctx, p.code);
  if (!pool) return { err: 'No pool was found with that Pool Code.' };
  if (!pool.admin_hash) return { err: 'This pool was started before admin keys existed, so it has no admin page.' };
  if (await sha(pool.code + ':' + normKey(p.key)) !== pool.admin_hash) return { err: 'That Admin Key is not correct for this pool.' };
  return { pool };
}
async function adminView(ctx, p) {
  const { pool, err } = await adminPool(ctx, p);
  if (err) return { ok: false, error: err };
  const { results } = await ctx.env.DB.prepare('SELECT name, name_key, entered, ekey FROM entries WHERE code = ? ORDER BY entered').bind(pool.code).all();
  const st = await statusFor(ctx, pool);
  return { ok: true, pool: { code: pool.code, type: pool.type, season: pool.season, note: String(NAME_NOTES[pool.note] ? pool.note : ''), monthName: pool.meta && pool.meta.month ? monthName(pool.meta.month) : null }, status: st,
    entries: results.map(r => ({ name: r.name, id: r.name_key, entered: r.entered, ekey: r.ekey || '' })) };
}
async function adminRemove(ctx, p) {
  const { pool, err } = await adminPool(ctx, p);
  if (err) return { ok: false, error: err };
  const r = await ctx.env.DB.prepare('DELETE FROM entries WHERE code = ? AND name_key = ?').bind(pool.code, String(p.id || '')).run();
  if (!r.meta || r.meta.changes !== 1) return { ok: false, error: 'That entry was not found (it may already be removed).' };
  return { ok: true };
}
async function adminNote(ctx, p) {
  const { pool, err } = await adminPool(ctx, p);
  if (err) return { ok: false, error: err };
  const n = String(p.note || '');
  if (n && !NAME_NOTES[n]) return { ok: false, error: 'Please choose one of the listed requests.' };
  await ctx.env.DB.prepare('UPDATE pools SET note = ? WHERE code = ?').bind(n || null, pool.code).run();
  return { ok: true, note: n, text: noteText(n) };
}

// ---------- website embed (live leaderboard on the admin's own site; uses a separate token, never the Pool Code) ----------
async function adminEmbed(ctx, p) {
  const { pool, err } = await adminPool(ctx, p);
  if (err) return { ok: false, error: err };
  let tok = (await ctx.env.DB.prepare('SELECT embed FROM pools WHERE code = ?').bind(pool.code).first()).embed;
  if (!tok || p.reset) { tok = randKey(14, 'abcdefghijkmnpqrstuvwxyz23456789'); await ctx.env.DB.prepare('UPDATE pools SET embed = ? WHERE code = ?').bind(tok, pool.code).run(); }
  return { ok: true, token: tok };
}
async function embedBoard(ctx, p) {
  const tok = String(p.e || '').replace(/[^a-z0-9]/g, '');
  if (tok.length < 10) return { ok: false, error: 'This leaderboard link is not valid.' };
  await ensureTables(ctx.env.DB);
  const row = await ctx.env.DB.prepare('SELECT code FROM pools WHERE embed = ?').bind(tok).first();
  if (!row) return { ok: false, error: 'This leaderboard is no longer available.' };
  const r = await getPool(ctx, { code: row.code });
  if (r && r.pool) delete r.pool.code;
  return r;
}

// ---------- site owner (needs the OWNER_KEY secret set in Cloudflare; see pool-owner.html) ----------
// Lists every pool and labels each one "mine" when it was started from a device or home network the owner marked.
async function ownerCheck(ctx, p) {
  const secret = String(ctx.env.OWNER_KEY || '');
  if (secret.length < 16) return 'The owner page is not switched on yet: add a secret named OWNER_KEY (at least 16 characters) to this Worker in Cloudflare.';
  if (await sha('owner:' + String(p.key || '')) !== await sha('owner:' + secret)) {
    await new Promise(r => setTimeout(r, 1000)); // slows down guessing
    return 'That owner key is not correct.';
  }
  return '';
}
async function ownerMarks(ctx) {
  const { results } = await ctx.env.DB.prepare('SELECT kind, value FROM owner_marks').all();
  const m = { device: new Set(), net: new Set() };
  for (const r of results) if (m[r.kind]) m[r.kind].add(r.value);
  return m;
}
async function ownerList(ctx, p) {
  const bad = await ownerCheck(ctx, p);
  if (bad) return { ok: false, error: bad };
  const marks = await ownerMarks(ctx), net = await netOf(ctx);
  const { results } = await ctx.env.DB.prepare(
    'SELECT p.code, p.type, p.season, p.created, p.meta, p.creator_device, p.creator_net, (SELECT COUNT(*) FROM entries e WHERE e.code = p.code) AS entries FROM pools p ORDER BY p.created DESC').all();
  const pools = results.map(r => {
    let month = null; try { const m = r.meta ? JSON.parse(r.meta) : null; month = m && m.month ? monthName(m.month) : null; } catch (e) {}
    const byDevice = !!r.creator_device && marks.device.has(r.creator_device), byNet = !!r.creator_net && marks.net.has(r.creator_net);
    const who = byDevice || byNet ? 'mine' : (!r.creator_device && !r.creator_net ? 'unknown' : 'other');
    return { code: r.code, type: r.type, season: r.season, created: r.created, month, entries: r.entries, who, byDevice, byNet };
  });
  return { ok: true, pools, here: { device: marks.device.has(ctx.device), net: !!net && marks.net.has(net) }, marked: { devices: marks.device.size, nets: marks.net.size } };
}
async function ownerMark(ctx, p) {
  const bad = await ownerCheck(ctx, p);
  if (bad) return { ok: false, error: bad };
  const net = await netOf(ctx), now = new Date().toISOString(), q = 'INSERT OR IGNORE INTO owner_marks (kind, value, added) VALUES (?, ?, ?)';
  const ops = [ctx.env.DB.prepare(q).bind('device', ctx.device, now)];
  if (net) ops.push(ctx.env.DB.prepare(q).bind('net', net, now));
  await ctx.env.DB.batch(ops);
  return { ok: true };
}
async function ownerForget(ctx, p) {
  const bad = await ownerCheck(ctx, p);
  if (bad) return { ok: false, error: bad };
  await ctx.env.DB.prepare('DELETE FROM owner_marks').run();
  return { ok: true };
}
