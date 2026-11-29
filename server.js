// Water vs. Virus — game server with online Versus
// Serves the game at "/" (single-player works there too) and runs Versus rooms over WebSockets.
// Render: build `npm install`, start `node server.js`, env DATABASE_URL = your Neon connection string.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createPool, usingPg } = require('./db');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('Set DATABASE_URL to your Neon connection string.'); process.exit(1); }
const db = createPool(DATABASE_URL);
const INDEX = path.join(__dirname, 'public', 'index.html');

const MATCH_SECONDS = parseInt(process.env.MATCH_SECONDS || '360', 10);          // defenders win if they hold this long
const START_RATING = 1000, K = 32;
const AWAY_GRACE = 20000;           // ms a disconnected player has to come back mid-match
const SNAP_TIMEOUT = 30000;         // ms without game updates from the defender = defender forfeits
const MAPS = ['beach', 'sunset', 'storm', 'marsh'];

/* ===================== DATABASE ===================== */
async function migrate() {
  await db.query(`CREATE TABLE IF NOT EXISTS vs_users (
    id SERIAL PRIMARY KEY,
    username TEXT NOT NULL,
    uname_lower TEXT NOT NULL UNIQUE,
    pass TEXT NOT NULL,
    def_rating INT NOT NULL DEFAULT ${START_RATING},
    vir_rating INT NOT NULL DEFAULT ${START_RATING},
    def_w INT NOT NULL DEFAULT 0, def_l INT NOT NULL DEFAULT 0,
    vir_w INT NOT NULL DEFAULT 0, vir_l INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`CREATE TABLE IF NOT EXISTS vs_sessions (
    token TEXT PRIMARY KEY,
    user_id INT NOT NULL REFERENCES vs_users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`CREATE TABLE IF NOT EXISTS vs_matches (
    id SERIAL PRIMARY KEY,
    def_user INT REFERENCES vs_users(id) ON DELETE SET NULL,
    vir_user INT REFERENCES vs_users(id) ON DELETE SET NULL,
    winner TEXT NOT NULL,
    reason TEXT NOT NULL,
    seconds REAL NOT NULL,
    def_delta INT NOT NULL, vir_delta INT NOT NULL,
    map TEXT,
    at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`CREATE TABLE IF NOT EXISTS vs_saves (
    user_id INT PRIMARY KEY REFERENCES vs_users(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    saved_at BIGINT NOT NULL DEFAULT 0,
    updated TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await db.query(`CREATE INDEX IF NOT EXISTS vs_users_def ON vs_users(def_rating DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS vs_users_vir ON vs_users(vir_rating DESC)`);
}

class Fail extends Error { constructor(msg, code = 400) { super(msg); this.status = code; } }
function hashPass(pw, salt = crypto.randomBytes(16).toString('hex')) { return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPass(pw, stored) { if (!stored) return false; const [salt, h] = stored.split(':'); const t = crypto.scryptSync(pw, salt, 64); const hb = Buffer.from(h, 'hex'); return hb.length === t.length && crypto.timingSafeEqual(t, hb); }
const publicUser = u => ({ id: u.id, name: u.username, def: u.def_rating, vir: u.vir_rating, defW: u.def_w, defL: u.def_l, virW: u.vir_w, virL: u.vir_l });

async function userFromToken(token) {
  if (!token || typeof token !== 'string' || token.length > 100) return null;
  const r = await db.query('SELECT u.* FROM vs_sessions s JOIN vs_users u ON u.id = s.user_id WHERE s.token = $1', [token]);
  return r.rows[0] || null;
}
async function newSession(uid) {
  const token = crypto.randomBytes(24).toString('hex');
  await db.query('INSERT INTO vs_sessions(token, user_id) VALUES ($1, $2)', [token, uid]);
  return token;
}
function checkName(u) {
  u = String(u || '').trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(u)) throw new Fail('Usernames are 3-16 letters, numbers or _.');
  return u;
}
function checkPw(p) {
  p = String(p || '');
  if (p.length < 4 || p.length > 72) throw new Fail('Passwords need 4-72 characters.');
  return p;
}

/* ===================== HTTP ===================== */
const routes = {
  'POST /api/register': async (body) => {
    const name = checkName(body.username), pw = checkPw(body.password);
    const ex = await db.query('SELECT 1 FROM vs_users WHERE uname_lower = $1', [name.toLowerCase()]);
    if (ex.rows.length) throw new Fail('That username is taken.');
    const r = await db.query('INSERT INTO vs_users(username, uname_lower, pass) VALUES ($1, $2, $3) RETURNING *', [name, name.toLowerCase(), hashPass(pw)]);
    return { token: await newSession(r.rows[0].id), user: publicUser(r.rows[0]) };
  },
  'POST /api/login': async (body) => {
    const name = String(body.username || '').trim().toLowerCase(), pw = String(body.password || '');
    const r = await db.query('SELECT * FROM vs_users WHERE uname_lower = $1', [name]);
    const u = r.rows[0];
    if (!u || !checkPass(pw, u.pass)) throw new Fail('Wrong username or password.', 401);
    await db.query('UPDATE vs_users SET last_seen = now() WHERE id = $1', [u.id]);
    return { token: await newSession(u.id), user: publicUser(u) };
  },
  'POST /api/logout': async (body, user, token) => { await db.query('DELETE FROM vs_sessions WHERE token = $1', [token]); return { ok: true }; },
  'GET /api/me': async (body, user) => { if (!user) throw new Fail('Please log in again.', 401); return { user: publicUser(user) }; },
  // cloud save for the single-player game
  'GET /api/save': async (body, user) => {
    if (!user) throw new Fail('Please log in again.', 401);
    const r = await db.query('SELECT data, saved_at FROM vs_saves WHERE user_id = $1', [user.id]);
    return { save: r.rows[0] ? { data: r.rows[0].data, savedAt: Number(r.rows[0].saved_at) } : null };
  },
  'POST /api/save': async (body, user) => {
    if (!user) throw new Fail('Please log in again.', 401);
    const data = String(body.data || ''), at = Math.floor(Number(body.savedAt) || Date.now());
    if (data.length < 10 || data.length > 600000) throw new Fail('That save is too big.');
    try { const d = JSON.parse(data); if (!d || typeof d !== 'object' || !Array.isArray(d.unlocked)) throw 0; } catch (e) { throw new Fail('That save looks broken.'); }
    await db.query(`INSERT INTO vs_saves(user_id, data, saved_at, updated) VALUES ($1, $2, $3, now())
      ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, saved_at = EXCLUDED.saved_at, updated = now()`, [user.id, data, at]);
    return { ok: true, savedAt: at };
  },
  'GET /api/leaderboard': async () => {
    const d = await db.query('SELECT username, def_rating AS r, def_w AS w, def_l AS l FROM vs_users WHERE def_w + def_l > 0 ORDER BY def_rating DESC, def_w DESC LIMIT 15');
    const v = await db.query('SELECT username, vir_rating AS r, vir_w AS w, vir_l AS l FROM vs_users WHERE vir_w + vir_l > 0 ORDER BY vir_rating DESC, vir_w DESC LIMIT 15');
    return { def: d.rows, vir: v.rows, online: sockets.size, rooms: rooms.size };
  }
};

function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function readBody(req, max = 1e4) { return new Promise((res, rej) => { let d = ''; req.on('data', c => { d += c; if (d.length > max) req.destroy(); }); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch (e) { rej(new Fail('Bad request')); } }); }); }
const rate = new Map();
let indexCache = null;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    if (!indexCache || process.env.NODE_ENV !== 'production') { try { indexCache = fs.readFileSync(INDEX); } catch (e) { res.writeHead(500); res.end('public/index.html is missing'); return; } }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(indexCache); return;
  }
  if (url.pathname === '/healthz') { res.writeHead(200); res.end('ok'); return; }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  const r = routes[req.method + ' ' + url.pathname];
  if (!r) { res.writeHead(404); res.end('Not found'); return; }
  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress, now = Date.now(), rl = rate.get(ip) || { n: 0, t: now };
    if (now - rl.t > 10000) { rl.n = 0; rl.t = now; } rl.n++; rate.set(ip, rl);
    if (rl.n > 40) throw new Fail('Slow down a little!', 429);
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const user = token ? await userFromToken(token) : null;
    const body = req.method === 'POST' ? await readBody(req, url.pathname === '/api/save' ? 700000 : 1e4) : {};
    json(res, 200, await r(body, user, token));
  } catch (e) {
    if (e instanceof Fail) json(res, e.status, { error: e.message });
    else { console.error(e); json(res, 500, { error: 'Server error, please try again.' }); }
  }
});

/* ===================== ROOMS ===================== */
const sockets = new Map();   // uid -> ws (latest connection wins)
const rooms = new Map();     // code -> room
const userRoom = new Map();  // uid -> code
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function newCode() { let c; do { c = ''; for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; } while (rooms.has(c)); return c; }
function send(uid, obj) { const ws = sockets.get(uid); if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }
function roomView(R) {
  return { t: 'room', code: R.code, host: R.host, map: R.map, state: R.state,
    players: R.players.map(p => ({ uid: p.uid, name: p.name, role: p.role, ready: p.ready, rating: p.role === 'def' ? p.def : p.vir, def: p.def, vir: p.vir, away: !!p.away })) };
}
function broadcast(R, obj) { const s = typeof obj === 'string' ? obj : JSON.stringify(obj); for (const p of R.players) send(p.uid, s); }
function pushRoom(R) { broadcast(R, roomView(R)); }
function other(R, uid) { return R.players.find(p => p.uid !== uid); }
function me(R, uid) { return R.players.find(p => p.uid === uid); }

function leaveRoom(uid, why) {
  const code = userRoom.get(uid); if (!code) return;
  const R = rooms.get(code); userRoom.delete(uid);
  if (!R) return;
  if (R.state === 'playing') { const p = me(R, uid); if (p) endMatch(R, p.role === 'def' ? 'vir' : 'def', why || 'forfeit'); }
  R.players = R.players.filter(p => p.uid !== uid);
  if (!R.players.length) { rooms.delete(code); return; }
  R.host = R.players[0].uid;
  for (const p of R.players) p.ready = false;
  pushRoom(R);
  send(R.host, { t: 'info', msg: 'Your opponent left the room.' });
}

async function freshUser(uid) { const r = await db.query('SELECT * FROM vs_users WHERE id = $1', [uid]); return r.rows[0]; }

async function createRoom(u, m) {
  leaveRoom(u.id);
  const code = newCode();
  const role = m.role === 'vir' ? 'vir' : m.role === 'def' ? 'def' : (Math.random() < 0.5 ? 'def' : 'vir');
  const R = { code, host: u.id, map: MAPS.includes(m.map) ? m.map : 'beach', state: 'lobby', created: Date.now(),
    players: [{ uid: u.id, name: u.username, role, ready: false, hand: null, def: u.def_rating, vir: u.vir_rating }] };
  rooms.set(code, R); userRoom.set(u.id, code);
  pushRoom(R);
}
async function joinRoom(u, m) {
  const code = String(m.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  const R = rooms.get(code);
  if (!R) return send(u.id, { t: 'error', msg: `No room with code ${code || '????'}. Check the code and try again.` });
  if (me(R, u.id)) return pushRoom(R);
  if (R.players.length >= 2) return send(u.id, { t: 'error', msg: 'That room is full.' });
  leaveRoom(u.id);
  const taken = R.players[0].role;
  R.players.push({ uid: u.id, name: u.username, role: taken === 'def' ? 'vir' : 'def', ready: false, hand: null, def: u.def_rating, vir: u.vir_rating });
  userRoom.set(u.id, code);
  for (const p of R.players) p.ready = false;
  pushRoom(R);
}

function startMatch(R) {
  R.state = 'playing'; R.startedAt = Date.now(); R.lastSnap = Date.now(); R.seed = crypto.randomInt(1e9); R.matchId = crypto.randomBytes(6).toString('hex');
  const D = R.players.find(p => p.role === 'def'), V = R.players.find(p => p.role === 'vir');
  R.info = { match: R.matchId, map: R.map, seconds: MATCH_SECONDS, defHand: D.hand, virHand: V.hand, defName: D.name, virName: V.name, defRating: D.def, virRating: V.vir, equip: D.equip || {} };
  for (const p of R.players) send(p.uid, { t: 'start', role: p.role, ...R.info });
  pushRoom(R);
}

async function endMatch(R, winner, reason) {
  if (R.state !== 'playing') return;
  R.state = 'lobby';
  const secs = (Date.now() - R.startedAt) / 1000;
  const D = R.players.find(p => p.role === 'def'), V = R.players.find(p => p.role === 'vir');
  for (const p of R.players) { p.ready = false; p.away = false; if (p.awayTimer) { clearTimeout(p.awayTimer); p.awayTimer = null; } }
  let dDelta = 0, vDelta = 0;
  try {
    if (D && V) {
      const [du, vu] = await Promise.all([freshUser(D.uid), freshUser(V.uid)]);
      const exp = 1 / (1 + Math.pow(10, (vu.vir_rating - du.def_rating) / 400));
      const s = winner === 'def' ? 1 : 0;
      dDelta = Math.round(K * (s - exp)); vDelta = -dDelta;
      if (dDelta === 0) { dDelta = s ? 1 : -1; vDelta = -dDelta; }
      await db.query(`UPDATE vs_users SET def_rating = GREATEST(100, def_rating + $2), def_w = def_w + $3, def_l = def_l + $4 WHERE id = $1`, [du.id, dDelta, s, 1 - s]);
      await db.query(`UPDATE vs_users SET vir_rating = GREATEST(100, vir_rating + $2), vir_w = vir_w + $3, vir_l = vir_l + $4 WHERE id = $1`, [vu.id, vDelta, 1 - s, s]);
      await db.query(`INSERT INTO vs_matches(def_user, vir_user, winner, reason, seconds, def_delta, vir_delta, map) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [du.id, vu.id, winner, reason, secs, dDelta, vDelta, R.map]);
      const [d2, v2] = await Promise.all([freshUser(D.uid), freshUser(V.uid)]);
      D.def = d2.def_rating; D.vir = d2.vir_rating; V.def = v2.def_rating; V.vir = v2.vir_rating;
      send(D.uid, { t: 'me', user: publicUser(d2) }); send(V.uid, { t: 'me', user: publicUser(v2) });
    }
  } catch (e) { console.error('rating update failed', e.message); }
  for (const p of R.players) {
    const delta = p.role === 'def' ? dDelta : vDelta;
    send(p.uid, { t: 'result', match: R.matchId, winner, reason, role: p.role, won: p.role === winner, delta, rating: p.role === 'def' ? p.def : p.vir, seconds: Math.round(secs) });
  }
  pushRoom(R);
}

function onMessage(u, ws, raw) {
  const s = raw.toString();
  const code = userRoom.get(u.id), R = code && rooms.get(code);
  // hot path: the defender's game snapshots go straight to the virus player without re-encoding
  if (s.startsWith('{"t":"snap"')) {
    if (R && R.state === 'playing') { const p = me(R, u.id); if (p && p.role === 'def') { R.lastSnap = Date.now(); const o = other(R, u.id); if (o) send(o.uid, s); } }
    return;
  }
  let m; try { m = JSON.parse(s); } catch (e) { return; }
  switch (m.t) {
    case 'ping': ws.send('{"t":"pong"}'); break;
    case 'create': createRoom(u, m).catch(e => console.error(e)); break;
    case 'join': joinRoom(u, m).catch(e => console.error(e)); break;
    case 'leave': leaveRoom(u.id, 'left'); send(u.id, { t: 'left' }); break;
    case 'swap':
      if (R && R.state === 'lobby' && R.host === u.id) { for (const p of R.players) { p.role = p.role === 'def' ? 'vir' : 'def'; p.ready = false; } pushRoom(R); }
      break;
    case 'map':
      if (R && R.state === 'lobby' && R.host === u.id && MAPS.includes(m.map) && m.map !== R.map) { R.map = m.map; for (const p of R.players) p.ready = false; pushRoom(R); }
      break;
    case 'ready': {
      if (!R || R.state !== 'lobby') break;
      const p = me(R, u.id); if (!p) break;
      const hand = Array.isArray(m.hand) ? m.hand.filter(x => typeof x === 'string' && x.length < 30).slice(0, 15) : [];
      if (!hand.length) break;
      p.hand = hand; p.ready = true; p.equip = (m.equip && typeof m.equip === 'object') ? m.equip : {};
      pushRoom(R);
      if (R.players.length === 2 && R.players.every(x => x.ready)) startMatch(R);
      break;
    }
    case 'unready': if (R && R.state === 'lobby') { const p = me(R, u.id); if (p) { p.ready = false; pushRoom(R); } } break;
    case 'spawn':  // virus player -> defender host
      if (R && R.state === 'playing') { const p = me(R, u.id); if (p && p.role === 'vir') { const o = other(R, u.id); if (o) send(o.uid, { t: 'spawn', type: String(m.type).slice(0, 30), lane: m.lane | 0, n: m.n | 0 }); } }
      break;
    case 'emote':
      if (R) { const o = other(R, u.id); if (o) send(o.uid, { t: 'emote', e: m.e | 0 }); }
      break;
    case 'end': {  // only the defender's game (which runs the battle) reports the outcome
      if (!R || R.state !== 'playing' || m.match !== R.matchId) break;
      const p = me(R, u.id); if (!p || p.role !== 'def') break;
      const secs = (Date.now() - R.startedAt) / 1000;
      if (m.winner === 'vir') endMatch(R, 'vir', 'infected');
      else if (m.winner === 'def' && secs >= MATCH_SECONDS - 15) endMatch(R, 'def', 'time');
      break;
    }
    case 'forfeit': if (R && R.state === 'playing') { const p = me(R, u.id); if (p) endMatch(R, p.role === 'def' ? 'vir' : 'def', 'forfeit'); } break;
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 256 * 1024 });
wss.on('connection', async (ws, req) => {
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  const queued = []; let u = null, ready = false;
  ws.on('message', raw => { if (!ready) { queued.push(raw); return; } if (u) onMessage(u, ws, raw); });
  try { u = await userFromToken(token); } catch (e) { u = null; }
  if (!u) { ws.close(4001, 'auth'); return; }
  const old = sockets.get(u.id); if (old && old !== ws) { try { old.close(4000, 'replaced'); } catch (e) { } }
  sockets.set(u.id, ws); ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ t: 'hello', user: publicUser(u) }));
  // back in a room? (reconnect mid-lobby or mid-match)
  const code = userRoom.get(u.id), R = code && rooms.get(code);
  if (R) {
    const p = me(R, u.id);
    if (p && p.away) { p.away = false; clearTimeout(p.awayTimer); p.awayTimer = null; const o = other(R, u.id); if (o) send(o.uid, { t: 'oppBack' }); }
    pushRoom(R);
    if (R.state === 'playing' && p) {
      const o = other(R, u.id);
      send(u.id, { t: 'resume', role: p.role, elapsed: (Date.now() - R.startedAt) / 1000, ...R.info });
      if (p.role === 'vir' && o) send(o.uid, { t: 'resync' });  // ask the defender for a full snapshot
    }
  }
  ready = true; for (const q of queued) onMessage(u, ws, q);
  ws.on('close', () => {
    if (sockets.get(u.id) !== ws) return;
    sockets.delete(u.id);
    const code = userRoom.get(u.id), R = code && rooms.get(code);
    if (!R) return;
    const p = me(R, u.id); if (!p) return;
    if (R.state === 'playing') {
      p.away = true; const o = other(R, u.id); if (o) send(o.uid, { t: 'oppAway', secs: AWAY_GRACE / 1000 });
      p.awayTimer = setTimeout(() => { if (p.away && R.state === 'playing') { endMatch(R, p.role === 'def' ? 'vir' : 'def', 'disconnect'); } }, AWAY_GRACE);
    } else {
      p.awayTimer = setTimeout(() => { if (!sockets.has(u.id)) leaveRoom(u.id, 'left'); }, AWAY_GRACE);
    }
  });
});

// keep connections alive through Render's proxy, and watch for frozen matches
setInterval(() => {
  for (const ws of wss.clients) { if (ws.isAlive === false) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) { } }
  const now = Date.now();
  for (const R of rooms.values()) {
    if (R.state === 'playing' && now - R.lastSnap > SNAP_TIMEOUT) { const D = R.players.find(p => p.role === 'def'); if (D && !D.away) endMatch(R, 'vir', 'frozen'); }
    if (R.state === 'playing' && now - R.startedAt > (MATCH_SECONDS + 120) * 1000) endMatch(R, 'def', 'time');
    if (R.state === 'lobby' && R.players.every(p => !sockets.has(p.uid)) && now - R.created > 60000) { for (const p of R.players) userRoom.delete(p.uid); rooms.delete(R.code); }
  }
}, 15000);

(async () => {
  await migrate();
  server.listen(PORT, () => console.log(`Water vs. Virus server on :${PORT} (db driver: ${usingPg ? 'pg' : 'built-in'})`));
})().catch(e => { console.error('startup failed', e); process.exit(1); });
