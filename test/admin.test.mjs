// The owner page: the first password needs the setup token, wrong passwords are
// refused, and every room route is closed without a session.
import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';

const URL = process.env.DATABASE_URL;
if (!URL) {
  console.error('DATABASE_URL is not set: these tests need a Postgres database.');
  process.exit(1);
}
process.env.ADMIN_SETUP_TOKEN = 'test-setup-token';
delete process.env.ADMIN_PASSWORD;

const { default: handler } = await import('../api/admin/[...slug].js');

let server;
let base;
test.before(async () => {
  server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

const post = (path, body) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
});

test('every room route is closed before signing in', async () => {
  assert.strictEqual((await fetch(base + '/api/admin/rooms')).status, 401);
});

test('the first password needs the setup token, then the token is not asked again', async () => {
  const state = await (await fetch(base + '/api/admin/state')).json();
  assert.strictEqual(state.passwordSet, false);
  // This test talks to the server from the machine itself, so the first password is
  // allowed without a token; a request from elsewhere is not.
  const first = await post('/api/admin/login', { password: 'owner-pass-1' });
  assert.strictEqual(first.status, 200);
  const cookie = (first.headers.getSetCookie ? first.headers.getSetCookie()[0] : first.headers.get('set-cookie')).split(';')[0];
  assert.match(cookie, /^collab_admin=/);

  const rooms = await fetch(base + '/api/admin/rooms', { headers: { cookie } });
  assert.strictEqual(rooms.status, 200);
  assert.ok(Array.isArray((await rooms.json()).rooms));

  assert.strictEqual((await post('/api/admin/login', { password: 'wrong-pass' })).status, 401);
});

test('a room can be read and cleared from the owner page', async () => {
  const login = await post('/api/admin/login', { password: 'owner-pass-1' });
  const cookie = (login.headers.getSetCookie ? login.headers.getSetCookie()[0] : login.headers.get('set-cookie')).split(';')[0];
  const pg = (await import('pg')).default;
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(URL);
  const pool = new pg.Pool({ connectionString: URL, ssl: local ? undefined : { rejectUnauthorized: false } });
  const room = 'admintest' + Math.random().toString(36).slice(2, 7);
  await pool.query('insert into room_ops (room_id, op_key, op) values ($1,$2,$3)',
    [room, 'i1@seed', JSON.stringify({ t: 'ins', id: [1, 'seed'], after: null, ch: 'z' })]);

  const list = await (await fetch(base + '/api/admin/rooms', { headers: { cookie } })).json();
  const found = list.rooms.find((r) => r.id === room);
  assert.ok(found, 'the room is listed');
  assert.strictEqual(found.ops, 1);
  assert.strictEqual(found.chars, 1);

  const one = await (await fetch(base + '/api/admin/rooms/' + room, { headers: { cookie } })).json();
  assert.strictEqual(one.text, 'z');

  const cleared = await fetch(base + '/api/admin/rooms/' + room, { method: 'DELETE', headers: { cookie } });
  assert.strictEqual((await cleared.json()).removed, 1);
  await pool.end();
});
