// The durable store: the log survives, duplicates are ignored, and a second instance
// picks up what the first one wrote.
import test from 'node:test';
import assert from 'node:assert';
import pg from 'pg';
import { PgStore } from '../server/store.mjs';

const URL = process.env.DATABASE_URL;
if (!URL) {
  console.error('DATABASE_URL is not set: these tests need a Postgres database.');
  process.exit(1);
}
const schema = process.env.COLLAB_SCHEMA || 'collab_test';
if (!/^[a-z_][a-z0-9_]{0,40}$/.test(schema)) throw new Error('COLLAB_SCHEMA must be a simple lowercase name');

const local = /@(localhost|127\.0\.0\.1)[:/]/.test(URL);
// The test schema is selected on the connection, so the store's queries (which use
// plain table names) land here instead of the live tables.
const pool = new pg.Pool({ connectionString: URL, max: 4, ssl: local ? undefined : { rejectUnauthorized: false } });

async function reset() {
  await pool.query('create schema if not exists ' + schema);
  await pool.query(`drop table if exists ${schema}.room_ops`);
  await pool.query(`create table ${schema}.room_ops (
    seq bigserial primary key, room_id text not null, op_key text not null,
    op jsonb not null, created_at timestamptz not null default now(), unique (room_id, op_key))`);
}
const room = () => 'r' + Math.random().toString(36).slice(2, 8);

test.before(reset);
test.after(() => pool.end());

test('an operation is stored once and read back in order', async () => {
  const store = new PgStore(pool, { schema });
  const id = room();
  const a = { t: 'ins', id: [1, 'a'], after: null, ch: 'h' };
  const b = { t: 'ins', id: [2, 'a'], after: [1, 'a'], ch: 'i' };
  assert.strictEqual(await store.append(id, a), 1);
  assert.strictEqual(await store.append(id, b), 2);
  assert.strictEqual(await store.append(id, a), null, 'the same operation twice is ignored');
  const log = await store.log(id);
  assert.strictEqual(log.length, 2);
  assert.deepStrictEqual(log[0], a);
  assert.deepStrictEqual(log[1], b);
  await store.close();
});

test('a second instance sees what the first one wrote', async () => {
  const one = new PgStore(pool, { pollMs: 50, schema });
  const two = new PgStore(pool, { pollMs: 50, schema });
  const id = room();
  await one.append(id, { t: 'ins', id: [1, 'a'], after: null, ch: 'x' });
  const seen = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 2000);
    two.subscribe(id, (message) => { clearTimeout(timer); resolve(message); });
  });
  assert.ok(seen, 'the second instance received the operation');
  assert.strictEqual(seen.op.ch, 'x');
  await one.close();
  await two.close();
});

test('a room cleared from the owner page is empty', async () => {
  const store = new PgStore(pool, { schema });
  const id = room();
  await store.append(id, { t: 'ins', id: [1, 'a'], after: null, ch: 'y' });
  await pool.query('delete from ' + schema + '.room_ops where room_id = $1', [id]);
  assert.deepStrictEqual(await store.log(id), []);
  await store.close();
});
