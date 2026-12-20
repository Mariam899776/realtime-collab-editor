// Vercel Functions can serve a WebSocket connection from a plain http server that
// you export instead of listening on. Locally the same room logic runs in
// server/node.mjs, which does call listen().
import http from 'node:http';
import { WebSocketServer } from 'ws';
import Redis from 'ioredis';
import pg from 'pg';
import { CollabServer, SEED_TEXT } from '../server/core.mjs';
import { RedisStore, MemoryStore, PgStore } from '../server/store.mjs';

// Rooms live in this instance's memory. The shared-store version of this file
// (RedisStore, one line below) is kept in the repo for the day the demo moves to
// a host that runs a single process or gets a working credential; until then a
// room that opens instantly beats a room that waits on a store it cannot reach.
// The operation log lives in Postgres, so a document survives a restart, a redeploy
// and a visitor landing on a different instance. Redis is still supported for a host
// that has it; memory is the fallback when neither is configured, and then a room
// only exists for as long as this instance does.
const DATABASE_URL = process.env.DATABASE_URL || '';
const REDIS_URL = process.env.COLLAB_REDIS_URL || '';
const local = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const pool = DATABASE_URL
  ? new pg.Pool({ connectionString: DATABASE_URL, max: 4, ssl: local ? undefined : { rejectUnauthorized: false } })
  : null;
const store = pool ? new PgStore(pool) : REDIS_URL ? new RedisStore(REDIS_URL, Redis) : new MemoryStore();
if (store.ready) await store.ready();
const STORE_KIND = pool ? 'postgres' : REDIS_URL ? 'redis' : 'memory';
const INSTANCE = Math.random().toString(36).slice(2, 8);

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, instance: INSTANCE, store: STORE_KIND, rooms: collab.states.size }));
    return;
  }
  res.writeHead(426, { 'content-type': 'text/plain' });
  res.end('This endpoint only speaks WebSocket.');
});

const collab = new CollabServer({ seedText: SEED_TEXT, store });
const wss = new WebSocketServer({ server });
let counter = 0;

wss.on('connection', (ws) => {
  counter += 1;
  const peerId = `p${counter}-${Math.random().toString(36).slice(2, 7)}`;
  const send = (msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const conn = collab.connect(peerId, send);
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    void conn.handle(msg).catch(() => {});
  });
  ws.on('close', () => conn.close());
  ws.on('error', () => conn.close());
});

export default server;
