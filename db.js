// Database layer. Uses the `pg` package when it is installed (it is on Render via package.json).
// If `pg` is missing it falls back to a tiny built-in Postgres client (SCRAM/MD5 auth, TLS, extended queries),
// so the server can also run with zero npm installs.
'use strict';
const net = require('net'), tls = require('tls'), crypto = require('crypto');

let pg = null;
try { pg = require('pg'); } catch (e) { pg = null; }

function parseVal(oid, v) {
  if (v === null) return null;
  switch (oid) {
    case 16: return v === 't';
    case 20: case 21: case 23: case 26: return parseInt(v, 10);
    case 700: case 701: case 1700: return parseFloat(v);
    case 114: case 3802: return JSON.parse(v);
    case 1114: case 1184: { let x = v.replace(' ', 'T'); if (/[+-]\d\d$/.test(x)) x += ':00'; else if (oid === 1114) x += 'Z'; return new Date(x); }
    case 1005: case 1007: case 1016: { const s = v.slice(1, -1); return s ? s.split(',').map(x => parseInt(x, 10)) : []; }
    case 1009: case 1015: { const s = v.slice(1, -1); return s ? s.split(',').map(x => x.replace(/^"|"$/g, '')) : []; }
    default: return v;
  }
}
function toText(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return '{' + v.map(x => typeof x === 'number' ? String(x) : '"' + String(x).replace(/"/g, '\\"') + '"').join(',') + '}';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 't' : 'f';
  return String(v);
}

class MiniConn {
  constructor(cfg) { this.cfg = cfg; this.buf = Buffer.alloc(0); this.waiters = []; this.queue = Promise.resolve(); }
  async open() {
    const { host, port, ssl } = this.cfg;
    let sock = net.connect(port, host);
    await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    if (ssl) {
      const req = Buffer.alloc(8); req.writeInt32BE(8, 0); req.writeInt32BE(80877103, 4); sock.write(req);
      const ans = await new Promise(res => sock.once('data', d => res(d)));
      if (ans[0] !== 83) throw new Error('Server refused SSL');
      sock = tls.connect({ socket: sock, servername: host, rejectUnauthorized: false });
      await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
    }
    this.sock = sock;
    sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    sock.on('error', e => { this.dead = e; for (const w of this.waiters.splice(0)) w.rej(e); });
    sock.on('close', () => { this.dead = this.dead || new Error('connection closed'); for (const w of this.waiters.splice(0)) w.rej(this.dead); });
    const params = ['user', this.cfg.user, 'database', this.cfg.database, 'client_encoding', 'UTF8'];
    if (this.cfg.options) params.push('options', this.cfg.options);
    const body = Buffer.concat([Buffer.from([0, 3, 0, 0]), ...params.map(p => Buffer.from(p + '\0')), Buffer.from([0])]);
    const len = Buffer.alloc(4); len.writeInt32BE(body.length + 4); sock.write(Buffer.concat([len, body]));
    await this.auth();
  }
  pump() {
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1); if (this.buf.length < len + 1) return;
      const type = String.fromCharCode(this.buf[0]), body = this.buf.slice(5, len + 1);
      this.buf = this.buf.slice(len + 1);
      const w = this.waiters[0];
      if (type === 'N' || type === 'S' || type === 'K' || type === 'A') { if (w && w.msg && type !== 'N') w.msg(type, body); continue; }
      if (w) w.msg(type, body);
    }
  }
  send(type, body) { const h = Buffer.alloc(5); h.write(type, 0); h.writeInt32BE(body.length + 4, 1); this.sock.write(Buffer.concat([h, body])); }
  wait(handler) { return new Promise((res, rej) => { const w = { msg: (t, b) => { try { const r = handler(t, b); if (r !== undefined) { this.waiters.shift(); res(r); } } catch (e) { this.waiters.shift(); rej(e); } }, rej }; this.waiters.push(w); }); }
  errText(b) { const f = {}; let i = 0; while (i < b.length && b[i] !== 0) { const k = String.fromCharCode(b[i]); const e = b.indexOf(0, i + 1); f[k] = b.toString('utf8', i + 1, e); i = e + 1; } const err = new Error(f.M || 'db error'); err.code = f.C; err.detail = f.D; return err; }
  async auth() {
    const { user, password } = this.cfg;
    let scram = null;
    await this.wait((t, b) => {
      if (t === 'E') throw this.errText(b);
      if (t === 'R') {
        const code = b.readInt32BE(0);
        if (code === 0) return undefined;
        if (code === 3) { this.send('p', Buffer.from(password + '\0')); return undefined; }
        if (code === 5) { const salt = b.slice(4, 8); const inner = crypto.createHash('md5').update(password + user).digest('hex'); const outer = 'md5' + crypto.createHash('md5').update(Buffer.concat([Buffer.from(inner), salt])).digest('hex'); this.send('p', Buffer.from(outer + '\0')); return undefined; }
        if (code === 10) {
          const nonce = crypto.randomBytes(18).toString('base64'); const first = 'n=*,r=' + nonce;
          scram = { nonce, first }; const mech = Buffer.from('SCRAM-SHA-256\0'); const msg = Buffer.from('n,,' + first); const l = Buffer.alloc(4); l.writeInt32BE(msg.length);
          this.send('p', Buffer.concat([mech, l, msg])); return undefined;
        }
        if (code === 11) {
          const s = b.slice(4).toString(); const a = Object.fromEntries(s.split(',').map(p => [p[0], p.slice(2)]));
          if (!a.r.startsWith(scram.nonce)) throw new Error('bad scram nonce');
          const salted = crypto.pbkdf2Sync(password, Buffer.from(a.s, 'base64'), parseInt(a.i, 10), 32, 'sha256');
          const ck = crypto.createHmac('sha256', salted).update('Client Key').digest(); const sk = crypto.createHash('sha256').update(ck).digest();
          const without = 'c=biws,r=' + a.r, authMsg = scram.first + ',' + s + ',' + without;
          const sig = crypto.createHmac('sha256', sk).update(authMsg).digest(); const proof = Buffer.from(ck.map((x, i) => x ^ sig[i]));
          scram.server = crypto.createHmac('sha256', crypto.createHmac('sha256', salted).update('Server Key').digest()).update(authMsg).digest('base64');
          this.send('p', Buffer.from(without + ',p=' + proof.toString('base64'))); return undefined;
        }
        if (code === 12) return undefined;
        throw new Error('unsupported auth ' + code);
      }
      if (t === 'Z') return true;
      return undefined;
    });
  }
  query(text, params = []) {
    const run = async () => {
      if (this.dead) throw this.dead;
      const p = params.map(toText);
      const parse = Buffer.concat([Buffer.from('\0' + text + '\0'), Buffer.from([0, 0])]);
      const parts = [Buffer.from('\0\0'), Buffer.from([0, 0])]; const n = Buffer.alloc(2); n.writeInt16BE(p.length); parts.push(n);
      for (const v of p) { const l = Buffer.alloc(4); if (v === null) { l.writeInt32BE(-1); parts.push(l); } else { const vb = Buffer.from(v); l.writeInt32BE(vb.length); parts.push(l, vb); } }
      parts.push(Buffer.from([0, 0]));
      this.send('P', parse); this.send('B', Buffer.concat(parts)); this.send('D', Buffer.from('P\0')); this.send('E', Buffer.from([0, 0, 0, 0, 0])); this.send('S', Buffer.alloc(0));
      let fields = [], rows = [], err = null, rowCount = 0;
      await this.wait((t, b) => {
        if (t === 'T') { const nf = b.readInt16BE(0); let i = 2; fields = []; for (let k = 0; k < nf; k++) { const e = b.indexOf(0, i); const name = b.toString('utf8', i, e); i = e + 1; const oid = b.readInt32BE(i + 6); i += 18; fields.push({ name, oid }); } }
        else if (t === 'D') { const nc = b.readInt16BE(0); let i = 2; const row = {}; for (let k = 0; k < nc; k++) { const l = b.readInt32BE(i); i += 4; let v = null; if (l >= 0) { v = b.toString('utf8', i, i + l); i += l; } row[fields[k].name] = parseVal(fields[k].oid, v); } rows.push(row); }
        else if (t === 'C') { const tag = b.toString('utf8', 0, b.length - 1).split(' '); rowCount = parseInt(tag[tag.length - 1], 10) || 0; }
        else if (t === 'E') err = this.errText(b);
        else if (t === 'Z') return true;
        return undefined;
      });
      if (err) throw err;
      return { rows, rowCount };
    };
    const r = this.queue.then(run, run); this.queue = r.catch(() => { }); return r;
  }
  close() { try { this.send('X', Buffer.alloc(0)); this.sock.end(); } catch (e) { } }
}

class MiniPool {
  constructor(url) {
    const u = new URL(url);
    const local = ['localhost', '127.0.0.1'].includes(u.hostname);
    this.cfg = { host: u.hostname, port: parseInt(u.port || '5432', 10), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) || 'postgres', ssl: u.searchParams.get('sslmode') ? u.searchParams.get('sslmode') !== 'disable' : !local };
    const ep = u.hostname.split('.')[0]; if (u.hostname.includes('neon.tech')) this.cfg.options = 'endpoint=' + ep.replace('-pooler', '');
    this.idle = []; this.size = 0; this.max = 6; this.waiting = [];
  }
  async connect() {
    const c = this.idle.pop();
    if (c && !c.dead) return this.wrap(c);
    if (this.size < this.max) { this.size++; const n = new MiniConn(this.cfg); try { await n.open(); } catch (e) { this.size--; throw e; } return this.wrap(n); }
    return new Promise(res => this.waiting.push(res)).then(() => this.connect());
  }
  wrap(c) { return { query: (t, p) => c.query(t, p), release: () => { if (c.dead) this.size--; else this.idle.push(c); const w = this.waiting.shift(); if (w) w(); } }; }
  async query(t, p) { const c = await this.connect(); try { return await c.query(t, p); } finally { c.release(); } }
}

function createPool(url) {
  if (pg) {
    pg.types.setTypeParser(20, v => parseInt(v, 10));
    pg.types.setTypeParser(1700, v => parseFloat(v));
    const local = /localhost|127\.0\.0\.1/.test(url);
    return new pg.Pool({ connectionString: url, ssl: local ? false : { rejectUnauthorized: false }, max: 8 });
  }
  return new MiniPool(url);
}

module.exports = { createPool, usingPg: !!pg };
