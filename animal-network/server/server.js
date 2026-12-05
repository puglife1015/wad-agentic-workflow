// 山海人间 (Mountains and Seas) game server.
// Zero dependencies: Node.js 22.5+ (node:http + node:sqlite).
// Serves the API under /api and, if present, the web app from ../www.
//
// Environment:
//   PORT         port to listen on (default 8787)
//   DB_PATH      SQLite file (default ./data/animal-network.db)
//   INVITE_CODE  if set, players must enter this code to join (keeps it to coworkers)
//   WEB_DIR      static files to serve (default ../www)

'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 8787;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'animal-network.db');
const INVITE_CODE = (process.env.INVITE_CODE || '').trim();
const WEB_DIR = process.env.WEB_DIR || path.join(__dirname, '..', 'www');
const MAX_BODY = 400 * 1024;
const ITEMS = ['kibble', 'salmon', 'bone', 'vitamins', 'ball', 'frisbee', 'squirrel', 'raincoat', 'sweater', 'bandana'];
const BREEDS = ['gsd', 'aussie', 'corgi', 'shiba', 'golden', 'lab', 'yellowlab', 'husky', 'border', 'beagle', 'frenchie', 'samoyed', 'poodle', 'dachshund', 'pom', 'bernese', 'schnauzer', 'dalmatian'];
const LOC_NAMES = { dogwood: ['西雅图', 'Seattle'], tacoma: ['塔科马', 'Tacoma'], olympic: ['奥林匹克半岛', 'Olympic Peninsula'], sanjuan: ['圣胡安群岛', 'San Juan Islands'], bellingham: ['贝灵汉', 'Bellingham'], leavenworth: ['莱文沃斯', 'Leavenworth'], wenatchee: ['韦纳奇', 'Wenatchee'], yakima: ['亚基马', 'Yakima'], rainier: ['雷尼尔山', 'Mount Rainier'], longbeach: ['长滩半岛', 'Long Beach'], spokane: ['斯波坎', 'Spokane'], walla: ['瓦拉瓦拉', 'Walla Walla'] };
const LOCS = ['dogwood', 'tacoma', 'olympic', 'sanjuan', 'bellingham', 'leavenworth', 'wenatchee', 'yakima', 'rainier', 'longbeach', 'spokane', 'walla'];

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL, name_en TEXT NOT NULL DEFAULT '', breed TEXT NOT NULL, dept TEXT NOT NULL DEFAULT '',
    bio TEXT NOT NULL DEFAULT '', bday TEXT NOT NULL DEFAULT '', lang TEXT NOT NULL DEFAULT 'zh',
    photo TEXT, photo_ver INTEGER NOT NULL DEFAULT 0,
    loc TEXT NOT NULL DEFAULT 'dogwood', loc_day TEXT NOT NULL DEFAULT '',
    health INTEGER NOT NULL DEFAULT 80, happiness INTEGER NOT NULL DEFAULT 75,
    state TEXT, seen_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS friends (
    a TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, b TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    level INTEGER NOT NULL DEFAULT 10, updated_at INTEGER NOT NULL, PRIMARY KEY (a, b), CHECK (a < b)
  );
  CREATE TABLE IF NOT EXISTS requests (
    from_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, to_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL, PRIMARY KEY (from_id, to_id)
  );
  CREATE TABLE IF NOT EXISTS plays (
    day TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (day, a, b)
  );
  CREATE TABLE IF NOT EXISTS gifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    to_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, item TEXT NOT NULL, day TEXT NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    title TEXT NOT NULL, date TEXT NOT NULL, loc TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rsvps (
    event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    attended INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (event_id, player_id)
  );
  CREATE TABLE IF NOT EXISTS feed (
    id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS tokens (
    token_hash TEXT PRIMARY KEY, player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS login_codes (
    code TEXT PRIMARY KEY, player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
  );
`);
for (const col of ["start_time TEXT NOT NULL DEFAULT ''", "end_time TEXT NOT NULL DEFAULT ''", "address TEXT NOT NULL DEFAULT ''", "notes TEXT NOT NULL DEFAULT ''",
  'reminder INTEGER', "tz TEXT NOT NULL DEFAULT 'America/Los_Angeles'", 'seq INTEGER NOT NULL DEFAULT 0', 'updated_at INTEGER']) {
  try { db.exec('ALTER TABLE events ADD COLUMN ' + col); } catch (e) { /* column already there */ }
}
for (const col of ["owner_id TEXT NOT NULL DEFAULT ''", "owner_name TEXT NOT NULL DEFAULT ''", "owner_look TEXT NOT NULL DEFAULT ''"]) {
  try { db.exec('ALTER TABLE players ADD COLUMN ' + col); } catch (e) { /* column already there */ }
}
const MAX_DOGS_PER_PERSON = 3;
try { db.exec('ALTER TABLE players ADD COLUMN cal_token TEXT'); } catch (e) { /* column already there */ }
try { db.exec("ALTER TABLE players ADD COLUMN company TEXT NOT NULL DEFAULT 'Dogwood'"); } catch (e) { /* column already there */ }

/* ---------- helpers ---------- */
const now = () => Date.now();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pair = (x, y) => (x < y ? [x, y] : [y, x]);
const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
class HttpError extends Error { constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; } }
const bad = (code, msg) => { throw new HttpError(400, code, msg); };

function cleanProfile(b, partial) {
  const out = {};
  if (!partial || 'name' in b || 'nameEn' in b) {
    out.name = str(b.name, 16); out.name_en = str(b.nameEn, 24);
    if (!out.name && !out.name_en) bad('name_required', 'Enter a name');
    out.name = out.name || out.name_en; out.name_en = out.name_en || out.name;
  }
  if (!partial || 'breed' in b) { if (!BREEDS.includes(b.breed)) bad('bad_breed'); out.breed = b.breed; }
  if ('dept' in b) out.dept = str(b.dept, 12);
  if ('company' in b) out.company = str(b.company, 24) || 'Dogwood';
  // The person behind the dog: one person can have up to three dogs.
  if (b.owner && typeof b.owner === 'object') {
    out.owner_id = str(b.owner.id, 64); out.owner_name = str(b.owner.name, 16);
    const look = b.owner.look && typeof b.owner.look === 'object' ? b.owner.look : {};
    const clean = {};
    for (const k of ['skin', 'hair', 'hairColor', 'top', 'glasses']) if (typeof look[k] === 'string' || typeof look[k] === 'number') clean[k] = String(look[k]).slice(0, 12);
    out.owner_look = JSON.stringify(clean);
  }
  if ('bio' in b) out.bio = str(b.bio, 60);
  if ('bday' in b) { const v = str(b.bday, 5); if (v && !/^\d{2}-\d{2}$/.test(v)) bad('bad_bday'); out.bday = v; }
  if ('lang' in b) out.lang = b.lang === 'en' ? 'en' : 'zh';
  if ('photo' in b) {
    if (b.photo === null || b.photo === '') out.photo = null;
    else if (typeof b.photo === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.photo) && b.photo.length < 300 * 1024) out.photo = b.photo;
    else bad('bad_photo', 'Photo must be a JPEG, PNG or WebP under 200 KB');
  }
  return out;
}
const publicPlayer = (p, day) => ({
  id: p.id, name: p.name, nameEn: p.name_en, breed: p.breed, dept: p.dept, company: p.company, bio: p.bio, bday: p.bday,
  photo: p.photo ? `api/photos/${p.id}?v=${p.photo_ver}` : null,
  owner: p.owner_name ? { id: p.owner_id, name: p.owner_name, look: p.owner_look ? JSON.parse(p.owner_look) : {} } : null,
  loc: p.loc_day === day ? p.loc : 'dogwood', active: p.loc_day === day, seenAt: p.seen_at
});
function feed(actor, kind, data) {
  db.prepare('INSERT INTO feed (actor, kind, data, created_at) VALUES (?, ?, ?, ?)').run(actor, kind, JSON.stringify(data), now());
  db.prepare('DELETE FROM feed WHERE id < (SELECT MAX(id) - 300 FROM feed)').run();
}
function friendLevel(x, y) { const [a, b] = pair(x, y); const r = db.prepare('SELECT level FROM friends WHERE a = ? AND b = ?').get(a, b); return r ? r.level : null; }
function bump(x, y, n) {
  const [a, b] = pair(x, y);
  db.prepare('UPDATE friends SET level = MIN(100, level + ?), updated_at = ? WHERE a = ? AND b = ?').run(n, now(), a, b);
}
function requireFriend(me, other) { if (friendLevel(me, other) === null) throw new HttpError(403, 'not_friends', 'You are not friends yet'); }
function playerOr404(id) { const p = db.prepare('SELECT * FROM players WHERE id = ?').get(String(id || '')); if (!p) throw new HttpError(404, 'no_player'); return p; }

/* ---------- auth ---------- */
function auth(req) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!tok) throw new HttpError(401, 'no_token');
  const h2 = sha(tok);
  const p = db.prepare('SELECT p.* FROM tokens t JOIN players p ON p.id = t.player_id WHERE t.token_hash = ?').get(h2)
    || db.prepare('SELECT * FROM players WHERE token_hash = ?').get(h2);
  if (!p) throw new HttpError(401, 'bad_token');
  db.prepare('UPDATE players SET seen_at = ? WHERE id = ?').run(now(), p.id);
  return p;
}

/* ---------- routes ---------- */
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

route('GET', '/api/health', () => ({ ok: true, inviteRequired: !!INVITE_CODE, players: db.prepare('SELECT COUNT(*) n FROM players').get().n }));

route('POST', '/api/join', ({ body }) => {
  if (INVITE_CODE && str(body.inviteCode, 64) !== INVITE_CODE) throw new HttpError(403, 'bad_invite', 'Wrong invite code');
  const p = cleanProfile(body, false);
  if (p.owner_id && db.prepare('SELECT COUNT(*) n FROM players WHERE owner_id = ?').get(p.owner_id).n >= MAX_DOGS_PER_PERSON) throw new HttpError(409, 'too_many_dogs', 'One person can have up to 3 dogs');
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('base64url');
  const t = now();
  db.prepare(`INSERT INTO players (id, token_hash, name, name_en, breed, dept, bio, bday, lang, photo, photo_ver, created_at, updated_at, seen_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`)
    .run(id, sha(token), p.name, p.name_en, p.breed, p.dept || '', p.bio || '', p.bday || '', p.lang || 'zh', p.photo || null, t, t, t);
  if (p.company) db.prepare('UPDATE players SET company = ? WHERE id = ?').run(p.company, id);
  if (p.owner_id) db.prepare('UPDATE players SET owner_id = ?, owner_name = ?, owner_look = ? WHERE id = ?').run(p.owner_id, p.owner_name, p.owner_look, id);
  db.prepare('INSERT INTO tokens (token_hash, player_id, created_at) VALUES (?, ?, ?)').run(sha(token), id, t);
  feed(id, 'join', {});
  return { token, id };
});

// Signing in on another phone: a signed-in device makes a short code, the new device trades it for its own token.
route('POST', '/api/login-code', ({ me }) => {
  db.prepare('DELETE FROM login_codes WHERE player_id = ? OR expires_at < ?').run(me.id, now());
  let code;
  do { code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'); } while (db.prepare('SELECT 1 FROM login_codes WHERE code = ?').get(code));
  const expiresAt = now() + 10 * 60 * 1000;
  db.prepare('INSERT INTO login_codes (code, player_id, expires_at) VALUES (?, ?, ?)').run(code, me.id, expiresAt);
  return { code, expiresAt };
});
const attempts = new Map();
route('POST', '/api/login', ({ body, ip }) => {
  const a = attempts.get(ip) || { n: 0, t: now() };
  if (now() - a.t > 10 * 60 * 1000) { a.n = 0; a.t = now(); }
  if (++a.n > 20) throw new HttpError(429, 'too_many_tries', 'Too many tries. Wait a few minutes.');
  attempts.set(ip, a);
  const code = str(body.code, 6);
  const row = db.prepare('SELECT * FROM login_codes WHERE code = ? AND expires_at > ?').get(code, now());
  if (!row) throw new HttpError(401, 'bad_code', 'That code is wrong or has expired');
  db.prepare('DELETE FROM login_codes WHERE code = ?').run(code);
  const token = crypto.randomBytes(24).toString('base64url');
  db.prepare('INSERT INTO tokens (token_hash, player_id, created_at) VALUES (?, ?, ?)').run(sha(token), row.player_id, now());
  return { token, id: row.player_id };
});

route('GET', '/api/me', ({ me }) => ({ id: me.id, state: me.state ? JSON.parse(me.state) : null }));

route('PUT', '/api/me', ({ me, body }) => {
  const p = cleanProfile(body, true);
  const keys = Object.keys(p);
  if (keys.length) {
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    db.prepare(`UPDATE players SET ${sets}${'photo' in p ? ', photo_ver = photo_ver + 1' : ''}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => p[k]), now(), me.id);
  }
  return { ok: true };
});

// Saves the player's own game (coins, items, stats) so it follows them across devices, and their public whereabouts.
route('PUT', '/api/me/state', ({ me, body }) => {
  const s = JSON.stringify(body.state || null);
  if (s.length > 200 * 1024) bad('state_too_big');
  const loc = LOCS.includes(body.loc) ? body.loc : 'dogwood';
  const day = isDay(body.day) ? body.day : '';
  db.prepare('UPDATE players SET state = ?, loc = ?, loc_day = ?, health = ?, happiness = ?, updated_at = ? WHERE id = ?')
    .run(s, loc, day, Math.max(0, Math.min(100, +body.health || 0)), Math.max(0, Math.min(100, +body.happiness || 0)), now(), me.id);
  return { ok: true };
});

route('DELETE', '/api/me', ({ me }) => { db.prepare('DELETE FROM players WHERE id = ?').run(me.id); return { ok: true }; });

route('GET', '/api/photos/:id', ({ params }) => {
  const p = db.prepare('SELECT photo FROM players WHERE id = ?').get(params.id);
  if (!p || !p.photo) throw new HttpError(404, 'no_photo');
  const m = /^data:(image\/\w+);base64,(.*)$/.exec(p.photo);
  return { raw: Buffer.from(m[2], 'base64'), type: m[1], cache: 'public, max-age=31536000, immutable' };
});

// One call the app polls every few seconds: everyone, my friendships, my inbox, upcoming events, recent activity.
route('GET', '/api/sync', ({ me, query }) => {
  const day = isDay(query.day) ? query.day : new Date().toISOString().slice(0, 10);
  const players = db.prepare('SELECT * FROM players ORDER BY created_at').all().map((p) => publicPlayer(p, day));
  const friends = db.prepare('SELECT a, b, level FROM friends WHERE a = ? OR b = ?').all(me.id, me.id).map((f) => ({ id: f.a === me.id ? f.b : f.a, level: f.level }));
  const incoming = db.prepare('SELECT from_id AS id, created_at AS at FROM requests WHERE to_id = ?').all(me.id);
  const outgoing = db.prepare('SELECT to_id AS id FROM requests WHERE from_id = ?').all(me.id).map((r) => r.id);
  const gifts = db.prepare('SELECT id, from_id AS "from", item, day, created_at AS at FROM gifts WHERE to_id = ? AND claimed = 0').all(me.id);
  const playedToday = db.prepare('SELECT a, b FROM plays WHERE day = ? AND (a = ? OR b = ?)').all(day, me.id, me.id).map((r) => (r.a === me.id ? r.b : r.a));
  const events = db.prepare(`SELECT e.id, e.host, e.title, e.date, e.loc, e.start_time AS start, e.end_time AS end, e.address, e.notes, e.reminder, e.tz,
      (SELECT json_group_array(player_id) FROM rsvps r WHERE r.event_id = e.id) AS going,
      (SELECT json_group_array(player_id) FROM rsvps r WHERE r.event_id = e.id AND r.attended = 1) AS attended
    FROM events e WHERE e.date >= date(?, '-14 days') ORDER BY e.date`).all(day)
    .map((e) => ({ ...e, id: 'srv' + e.id, going: JSON.parse(e.going), attended: JSON.parse(e.attended) }));
  const activity = db.prepare('SELECT actor, kind, data, created_at AS at FROM feed ORDER BY id DESC LIMIT 30').all().map((f) => ({ ...f, data: JSON.parse(f.data) }));
  return { me: me.id, day, players, friends, incoming, outgoing, gifts, playedToday, events, activity, serverTime: now() };
});

route('POST', '/api/friends/request', ({ me, body }) => {
  const other = playerOr404(body.to);
  if (other.id === me.id) bad('self');
  if (friendLevel(me.id, other.id) !== null) return { ok: true, already: true };
  // If they already asked me, this accepts.
  if (db.prepare('SELECT 1 FROM requests WHERE from_id = ? AND to_id = ?').get(other.id, me.id)) return accept(me, other);
  db.prepare('INSERT OR IGNORE INTO requests (from_id, to_id, created_at) VALUES (?, ?, ?)').run(me.id, other.id, now());
  return { ok: true, pending: true };
});
function accept(me, other) {
  const [a, b] = pair(me.id, other.id);
  db.prepare('INSERT OR IGNORE INTO friends (a, b, level, updated_at) VALUES (?, ?, 10, ?)').run(a, b, now());
  db.prepare('DELETE FROM requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)').run(me.id, other.id, other.id, me.id);
  feed(me.id, 'friends', { with: other.id });
  return { ok: true, friends: true };
}
route('POST', '/api/friends/accept', ({ me, body }) => {
  const other = playerOr404(body.from);
  if (!db.prepare('SELECT 1 FROM requests WHERE from_id = ? AND to_id = ?').get(other.id, me.id)) throw new HttpError(404, 'no_request');
  return accept(me, other);
});
route('POST', '/api/friends/decline', ({ me, body }) => {
  db.prepare('DELETE FROM requests WHERE from_id = ? AND to_id = ?').run(String(body.from || ''), me.id);
  return { ok: true };
});

route('POST', '/api/play', ({ me, body }) => {
  const other = playerOr404(body.with);
  requireFriend(me.id, other.id);
  const day = isDay(body.day) ? body.day : bad('bad_day');
  if (me.loc_day !== day || other.loc_day !== day || me.loc !== other.loc) throw new HttpError(409, 'not_together', 'You need to be in the same place today');
  const [a, b] = pair(me.id, other.id);
  const r = db.prepare('INSERT OR IGNORE INTO plays (day, a, b) VALUES (?, ?, ?)').run(day, a, b);
  if (!r.changes) throw new HttpError(409, 'already_played', 'Already played together today');
  bump(me.id, other.id, 8);
  feed(me.id, 'play', { with: other.id, loc: me.loc });
  return { ok: true, level: friendLevel(me.id, other.id) };
});

route('POST', '/api/gifts', ({ me, body }) => {
  const other = playerOr404(body.to);
  requireFriend(me.id, other.id);
  if (!ITEMS.includes(body.item)) bad('bad_item');
  const day = isDay(body.day) ? body.day : bad('bad_day');
  const bdayBonus = other.bday && other.bday === day.slice(5) ? 10 : 0;
  db.prepare('INSERT INTO gifts (from_id, to_id, item, day, created_at) VALUES (?, ?, ?, ?, ?)').run(me.id, other.id, body.item, day, now());
  bump(me.id, other.id, 10 + bdayBonus);
  feed(me.id, 'gift', { to: other.id, item: body.item });
  return { ok: true, level: friendLevel(me.id, other.id), birthday: !!bdayBonus };
});
route('POST', '/api/gifts/:id/claim', ({ me, params }) => {
  const g = db.prepare('SELECT * FROM gifts WHERE id = ? AND to_id = ? AND claimed = 0').get(+params.id, me.id);
  if (!g) throw new HttpError(404, 'no_gift');
  db.prepare('UPDATE gifts SET claimed = 1 WHERE id = ?').run(g.id);
  return { ok: true, item: g.item };
});

// Real calendar details: optional start/end time (HH:MM, local to tz), address, notes and a reminder in minutes.
const isTime = (t) => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
const REMINDERS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
function eventFields(body, partial) {
  const out = {};
  if (!partial || 'title' in body) { out.title = str(body.title, 40); if (!out.title) bad('title_required'); }
  if (!partial || 'date' in body) { if (!isDay(body.date)) bad('bad_date'); out.date = body.date; }
  if (!partial || 'loc' in body) { if (!LOCS.includes(body.loc)) bad('bad_loc'); out.loc = body.loc; }
  if ('start' in body) { const v = body.start || ''; if (v && !isTime(v)) bad('bad_time'); out.start_time = v; }
  if ('end' in body) { const v = body.end || ''; if (v && !isTime(v)) bad('bad_time'); out.end_time = v; }
  if ((out.end_time || '') && !(out.start_time || '') && !partial) bad('end_without_start');
  if (out.start_time && out.end_time && out.end_time <= out.start_time) bad('end_before_start', 'The end time must be after the start time');
  if ('address' in body) out.address = str(body.address, 120);
  if ('notes' in body) out.notes = str(body.notes, 500);
  if ('reminder' in body) { const v = body.reminder === null || body.reminder === '' ? null : +body.reminder; if (v !== null && !REMINDERS.includes(v)) bad('bad_reminder'); out.reminder = v; }
  if ('tz' in body) { const tz = str(body.tz, 64); try { new Intl.DateTimeFormat('en', { timeZone: tz }); out.tz = tz; } catch (e) { bad('bad_tz'); } }
  return out;
}
route('POST', '/api/events', ({ me, body }) => {
  const f = eventFields(body, false);
  const t = now();
  const r = db.prepare(`INSERT INTO events (host, title, date, loc, start_time, end_time, address, notes, reminder, tz, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(me.id, f.title, f.date, f.loc, f.start_time || '', f.end_time || '', f.address || '', f.notes || '', f.reminder ?? null, f.tz || 'America/Los_Angeles', t, t);
  const id = Number(r.lastInsertRowid);
  db.prepare('INSERT INTO rsvps (event_id, player_id) VALUES (?, ?)').run(id, me.id);
  for (const inv of (Array.isArray(body.invite) ? body.invite : []).slice(0, 20)) {
    if (typeof inv === 'string' && friendLevel(me.id, inv) !== null) feed(me.id, 'invite', { to: inv, event: 'srv' + id, title: f.title });
  }
  feed(me.id, 'event', { event: 'srv' + id, title: f.title, date: f.date, loc: f.loc });
  return { ok: true, id: 'srv' + id };
});
route('PUT', '/api/events/:id', ({ me, params, body }) => {
  const e = eventId(params.id);
  if (e.host !== me.id) throw new HttpError(403, 'not_host');
  const f = eventFields(body, true);
  const merged = { start_time: e.start_time, end_time: e.end_time, ...f };
  if (merged.end_time && !merged.start_time) bad('end_without_start');
  if (merged.start_time && merged.end_time && merged.end_time <= merged.start_time) bad('end_before_start', 'The end time must be after the start time');
  const keys = Object.keys(f);
  if (keys.length) db.prepare(`UPDATE events SET ${keys.map((k) => k + ' = ?').join(', ')}, seq = seq + 1, updated_at = ? WHERE id = ?`).run(...keys.map((k) => f[k]), now(), e.id);
  return { ok: true };
});
function eventId(s) { return eventById(s); }
const eventById = (s) => { const m = /^srv(\d+)$/.exec(String(s)); if (!m) throw new HttpError(404, 'no_event'); const e = db.prepare('SELECT * FROM events WHERE id = ?').get(+m[1]); if (!e) throw new HttpError(404, 'no_event'); return e; };
route('POST', '/api/events/:id/rsvp', ({ me, params, body }) => {
  const e = eventId(params.id);
  if (body.going === false) {
    if (e.host === me.id) bad('host_cannot_leave');
    db.prepare('DELETE FROM rsvps WHERE event_id = ? AND player_id = ?').run(e.id, me.id);
  } else db.prepare('INSERT OR IGNORE INTO rsvps (event_id, player_id) VALUES (?, ?)').run(e.id, me.id);
  return { ok: true };
});
// Attending: everyone else who already attended becomes a little closer to you.
route('POST', '/api/events/:id/attend', ({ me, params, body }) => {
  const e = eventId(params.id);
  if (body.day !== e.date) throw new HttpError(409, 'not_today', 'This event is not today');
  db.prepare('INSERT INTO rsvps (event_id, player_id, attended) VALUES (?, ?, 1) ON CONFLICT(event_id, player_id) DO UPDATE SET attended = 1').run(e.id, me.id);
  const others = db.prepare('SELECT player_id FROM rsvps WHERE event_id = ? AND attended = 1 AND player_id != ?').all(e.id, me.id).map((r) => r.player_id);
  for (const o of others) if (friendLevel(me.id, o) !== null) bump(me.id, o, 6);
  feed(me.id, 'attend', { event: 'srv' + e.id, title: e.title });
  return { ok: true, met: others };
});
/* ---------- calendar subscription ----------
   Each player gets a private iCalendar feed. Subscribed once in Apple Calendar (or Google/Outlook), it keeps
   their signed-up and hosted events and their friends' birthdays in the phone's own calendar. */
function calToken(me, reset) {
  if (me.cal_token && !reset) return me.cal_token;
  const t = crypto.randomBytes(18).toString('base64url');
  db.prepare('UPDATE players SET cal_token = ? WHERE id = ?').run(t, me.id);
  return t;
}
route('GET', '/api/me/calendar', ({ me }) => ({ path: `api/cal/${calToken(me)}.ics` }));
route('POST', '/api/me/calendar/reset', ({ me }) => ({ path: `api/cal/${calToken(me, true)}.ics` }));

const icsEsc = (v) => String(v).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function icsFold(line) {
  // Lines are limited to 75 octets; continuation lines start with a space. Never split a UTF-8 character.
  const out = []; let cur = ''; let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}
const icsDate = (d) => d.replace(/-/g, '');
// Wall-clock time in an IANA zone -> UTC, without a tz database dependency.
function zonedToUtc(date, time, tz) {
  const [y, mo, d] = date.split('-').map(Number), [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (ms) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(ms).map((x) => [x.type, x.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms; };
  let t = guess - offset(guess); t = guess - offset(t);
  return t;
}
const nextDay = (d) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
route('GET', '/api/cal/:file', ({ params }) => {
  const m = /^([A-Za-z0-9_-]{16,64})\.ics$/.exec(params.file);
  const me = m && db.prepare('SELECT * FROM players WHERE cal_token = ?').get(m[1]);
  if (!me) throw new HttpError(404, 'no_calendar');
  const en = me.lang === 'en';
  const name = (p) => (en ? p.name_en || p.name : p.name || p.name_en);
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Dogwood//Mountains and Seas//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEsc((en ? 'Mountains and Seas · ' : '山海人间 · ') + name(me))}`, 'X-WR-TIMEZONE:America/Los_Angeles', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  const events = db.prepare(`SELECT e.*, p.name AS host_name, p.name_en AS host_name_en, (SELECT COUNT(*) FROM rsvps r2 WHERE r2.event_id = e.id) AS going
    FROM events e JOIN rsvps r ON r.event_id = e.id AND r.player_id = ? JOIN players p ON p.id = e.host ORDER BY e.date`).all(me.id);
  for (const e of events) {
    const where = (LOC_NAMES[e.loc] || [e.loc, e.loc])[en ? 1 : 0];
    const host = e.host === me.id ? (en ? 'you' : '你') : name({ name: e.host_name, name_en: e.host_name_en });
    const desc = en ? `Hosted by ${host} · ${e.going} going · Mountains and Seas` : `${host}发起 · ${e.going} 人报名 · 山海人间`;
    const when = [];
    if (e.start_time) {
      const st = zonedToUtc(e.date, e.start_time, e.tz || 'America/Los_Angeles');
      const en2 = e.end_time ? zonedToUtc(e.date, e.end_time, e.tz || 'America/Los_Angeles') : st + 60 * 60 * 1000;
      when.push(`DTSTART:${stamp(st)}`, `DTEND:${stamp(en2)}`, 'TRANSP:OPAQUE');
    } else when.push(`DTSTART;VALUE=DATE:${icsDate(e.date)}`, `DTEND;VALUE=DATE:${icsDate(nextDay(e.date))}`, 'TRANSP:TRANSPARENT');
    const place = e.address || where + (en ? ', Washington' : '，华盛顿州');
    L.push('BEGIN:VEVENT', `UID:event-${e.id}@animal-network`, `DTSTAMP:${stamp(e.updated_at || e.created_at)}`, `LAST-MODIFIED:${stamp(e.updated_at || e.created_at)}`, `SEQUENCE:${e.seq || 0}`, ...when,
      `SUMMARY:${icsEsc(e.title)}`, `LOCATION:${icsEsc(place)}`, `DESCRIPTION:${icsEsc((e.notes ? e.notes + '\n\n' : '') + desc)}`);
    if (e.reminder !== null && e.reminder !== undefined) L.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEsc(e.title)}`, e.start_time ? `TRIGGER:-PT${e.reminder}M` : `TRIGGER:-PT${Math.max(0, e.reminder - 9 * 60)}M`, 'END:VALARM');
    L.push('END:VEVENT');
  }
  const friends = db.prepare(`SELECT p.* FROM friends f JOIN players p ON p.id = CASE WHEN f.a = ? THEN f.b ELSE f.a END WHERE f.a = ? OR f.b = ?`).all(me.id, me.id, me.id);
  const year = new Date().getUTCFullYear();
  for (const f of friends) {
    if (!/^\d{2}-\d{2}$/.test(f.bday || '')) continue;
    const d = `${year}-${f.bday}`;
    L.push('BEGIN:VEVENT', `UID:bday-${f.id}@animal-network`, `DTSTAMP:${stamp(f.created_at)}`, `DTSTART;VALUE=DATE:${icsDate(d)}`, `DTEND;VALUE=DATE:${icsDate(nextDay(d))}`,
      'RRULE:FREQ=YEARLY', `SUMMARY:${icsEsc(en ? `${name(f)}'s birthday` : `${name(f)}的生日`)}`, `DESCRIPTION:${icsEsc(en ? 'Send a gift in Mountains and Seas for extra friendship.' : '在山海人间里送个礼物，好感加倍。')}`, 'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return { raw: Buffer.from(L.map(icsFold).join('\r\n') + '\r\n'), type: 'text/calendar; charset=utf-8', cache: 'no-cache' };
});

route('DELETE', '/api/events/:id', ({ me, params }) => {
  const e = eventId(params.id);
  if (e.host !== me.id) throw new HttpError(403, 'not_host');
  db.prepare('DELETE FROM events WHERE id = ?').run(e.id);
  return { ok: true };
});

/* ---------- http plumbing ---------- */
const PUBLIC = new Set(['/api/health', '/api/join', '/api/login']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml' };

function send(res, status, obj, extra) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(obj));
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Max-Age', '86400');
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new HttpError(413, 'too_big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!chunks.length) return resolve({}); try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new HttpError(400, 'bad_json')); } });
    req.on('error', reject);
  });
}
function serveStatic(req, res, pathname) {
  if (!fs.existsSync(WEB_DIR)) { res.writeHead(404); return res.end('Run `npm run build` to create the web app.'); }
  let rel = decodeURIComponent(pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(path.resolve(WEB_DIR))) { res.writeHead(403); return res.end(); }
  const target = fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(WEB_DIR, 'index.html');
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(target)] || 'application/octet-stream', 'Cache-Control': target.endsWith('.html') ? 'no-cache' : 'public, max-age=3600' });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
  if (!r) return send(res, 404, { error: 'not_found' });
  try {
    const params = r.re.exec(url.pathname).groups || {};
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};
    const me = PUBLIC.has(url.pathname) || url.pathname.startsWith('/api/photos/') || url.pathname.startsWith('/api/cal/') ? null : auth(req);
    const out = r.handler({ me, body, params, query: Object.fromEntries(url.searchParams), ip: req.socket.remoteAddress });
    if (out && out.raw) { res.writeHead(200, { 'Content-Type': out.type, 'Cache-Control': out.cache || 'no-store' }); return res.end(out.raw); }
    send(res, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
    console.error(e);
    send(res, 500, { error: 'server_error' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Mountains and Seas server on http://localhost:${PORT}${INVITE_CODE ? ' (invite code required)' : ''}`));
}
module.exports = { server, db };
