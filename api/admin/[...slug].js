// Owner page for the editor: sign in, see every room, read a room's text, clear one.
// Everything is checked on the server; the page itself holds no secret.
import crypto from 'node:crypto';
import pg from 'pg';
import { Doc } from '../../public/shared/crdt.mjs';
import { SCHEMA } from '../../server/schema.mjs';

const DATABASE_URL = process.env.DATABASE_URL || '';
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const pool = DATABASE_URL
  ? new pg.Pool({ connectionString: DATABASE_URL, max: 3, ssl: local ? undefined : { rejectUnauthorized: false } })
  : null;

let readyPromise = null;
function ready() {
  if (!pool) return Promise.reject(new Error('DATABASE_URL is not set'));
  if (!readyPromise) {
    readyPromise = (async () => { for (const sql of SCHEMA) await pool.query(sql); })().catch((e) => { readyPromise = null; throw e; });
  }
  return readyPromise;
}

const TTL_MS = 12 * 60 * 60 * 1000;
const buckets = new Map();

const hash = (password, salt) => {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return { salt: s, hash: crypto.pbkdf2Sync(String(password), s, 120000, 32, 'sha256').toString('hex') };
};

async function readAuth() {
  const r = await pool.query('select salt, hash from collab_admin where id = 1');
  return r.rows[0] || {};
}

async function secret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const row = await readAuth();
  if (!row.hash) return null;
  return crypto.createHash('sha256').update(row.salt + ':' + row.hash).digest('hex');
}

const sign = (payload, key) => crypto.createHmac('sha256', key).update(payload).digest('base64url');

function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

async function authed(req) {
  const token = cookies(req).collab_admin;
  if (!token) return false;
  const [exp, mac] = String(token).split('.');
  if (!exp || !mac || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const key = await secret();
  if (!key) return false;
  const expected = sign(exp, key);
  return mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
}

function cookie(req, value, maxAge) {
  const secure = String(req.headers['x-forwarded-proto'] || '') === 'https';
  return 'collab_admin=' + encodeURIComponent(value) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + maxAge + (secure ? '; Secure' : '');
}

function ipOf(req) {
  const parts = String(req.headers['x-forwarded-for'] || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length) return parts[parts.length - 1];
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function setupTokenOk(given) {
  const expected = process.env.ADMIN_SETUP_TOKEN || '';
  if (!expected) return false;
  const a = crypto.createHash('sha256').update(String(given || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const setupAllowed = (ip, given) => LOOPBACK.has(String(ip || '')) || setupTokenOk(given);

function limited(ip) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now > b.reset) { b = { count: 0, reset: now + 5 * 60 * 1000 }; buckets.set(ip, b); }
  b.count += 1;
  return b.count > 10;
}

async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

const json = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};

const roomText = (ops) => {
  const doc = new Doc('admin');
  doc.integrateAll(ops);
  return doc.text;
};

export default async function handler(req, res) {
  try { await ready(); } catch (error) {
    return json(res, 500, { error: 'The database is not reachable.' });
  }
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;

  if (path === '/api/admin/state' && m === 'GET') {
    const row = await readAuth();
    return json(res, 200, { passwordSet: Boolean(process.env.ADMIN_PASSWORD || row.hash), authed: await authed(req) });
  }

  if (path === '/api/admin/login' && m === 'POST') {
    if (limited(ipOf(req))) return json(res, 429, { error: 'Too many attempts. Wait five minutes.' });
    const b = await body(req);
    const password = String(b.password || '');
    const row = await readAuth();
    const isSet = Boolean(process.env.ADMIN_PASSWORD || row.hash);
    if (!isSet) {
      if (!setupAllowed(ipOf(req), b.setup_token)) {
        return json(res, 403, { error: 'This deployment has no owner yet. Enter ADMIN_SETUP_TOKEN with the first password.' });
      }
      if (password.length < 6) return json(res, 400, { error: 'The password needs at least 6 characters.' });
      const { salt, hash: h } = hash(password);
      await pool.query(
        `insert into collab_admin (id, salt, hash, set_at) values (1, $1, $2, now())
         on conflict (id) do update set salt = excluded.salt, hash = excluded.hash, set_at = now()`,
        [salt, h]
      );
    } else {
      let ok;
      if (process.env.ADMIN_PASSWORD) {
        const a = crypto.createHash('sha256').update(password).digest();
        const b2 = crypto.createHash('sha256').update(process.env.ADMIN_PASSWORD).digest();
        ok = password.length > 0 && crypto.timingSafeEqual(a, b2);
      } else {
        ok = password.length > 0 && crypto.timingSafeEqual(
          Buffer.from(hash(password, row.salt).hash, 'hex'), Buffer.from(row.hash, 'hex')
        );
      }
      if (!ok) return json(res, 401, { error: 'Wrong password.' });
    }
    const key = await secret();
    if (!key) return json(res, 500, { error: 'The signing key is not ready. Try again.' });
    const exp = String(Date.now() + TTL_MS);
    return json(res, 200, { ok: true }, { 'set-cookie': cookie(req, exp + '.' + sign(exp, key), 43200) });
  }

  if (path === '/api/admin/logout' && m === 'POST') {
    return json(res, 200, { ok: true }, { 'set-cookie': cookie(req, '', 0) });
  }

  if (!(await authed(req))) return json(res, 401, { error: 'Please sign in.' });

  if (path === '/api/admin/password' && m === 'POST') {
    const b = await body(req);
    const row = await readAuth();
    const current = String(b.current || '');
    const ok = current && row.hash && crypto.timingSafeEqual(
      Buffer.from(hash(current, row.salt).hash, 'hex'), Buffer.from(row.hash, 'hex')
    );
    if (!ok) return json(res, 401, { error: 'The current password is wrong.' });
    const next = String(b.next || '');
    if (next.length < 6) return json(res, 400, { error: 'The new password needs at least 6 characters.' });
    const { salt, hash: h } = hash(next);
    await pool.query('update collab_admin set salt = $1, hash = $2, set_at = now() where id = 1', [salt, h]);
    return json(res, 200, { ok: true });
  }

  if (path === '/api/admin/rooms' && m === 'GET') {
    const rooms = await pool.query(
      `select room_id as id, count(*)::int as ops, max(created_at) as updated
         from room_ops group by room_id order by max(created_at) desc limit 25`
    );
    const out = [];
    for (const room of rooms.rows) {
      const ops = await pool.query('select op from room_ops where room_id = $1 order by seq asc', [room.id]);
      out.push({ ...room, chars: roomText(ops.rows.map((r) => r.op)).length });
    }
    return json(res, 200, { rooms: out, store: 'postgres' });
  }

  const roomMatch = /^\/api\/admin\/rooms\/([^/]+)$/.exec(path);
  if (roomMatch && m === 'GET') {
    const id = decodeURIComponent(roomMatch[1]);
    const ops = await pool.query('select op from room_ops where room_id = $1 order by seq asc', [id]);
    if (!ops.rowCount) return json(res, 404, { error: 'No such room.' });
    const text = roomText(ops.rows.map((r) => r.op));
    return json(res, 200, { id, ops: ops.rowCount, chars: text.length, text: text.slice(0, 20000) });
  }

  if (roomMatch && m === 'DELETE') {
    const id = decodeURIComponent(roomMatch[1]);
    const r = await pool.query('delete from room_ops where room_id = $1', [id]);
    return json(res, 200, { ok: true, removed: r.rowCount });
  }

  return json(res, 404, { error: 'not found' });
}
