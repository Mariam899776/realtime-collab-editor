// Vercel Functions can serve a WebSocket connection from a plain http server that
// you export instead of listening on. Locally the same room logic runs in
// server/node.mjs, which does call listen().
import http from 'node:http';
import { WebSocketServer } from 'ws';
import Redis from 'ioredis';
import { CollabServer, SEED_TEXT } from '../server/core.mjs';
import { RedisStore, MemoryStore } from '../server/store.mjs';

// Rooms live in this instance's memory. The shared-store version of this file
// (RedisStore, one line below) is kept in the repo for the day the demo moves to
// a host that runs a single process or gets a working credential; until then a
// room that opens instantly beats a room that waits on a store it cannot reach.
const REDIS_URL = process.env.COLLAB_REDIS_URL || '';
const store = REDIS_URL ? new RedisStore(REDIS_URL, Redis) : new MemoryStore();
const INSTANCE = Math.random().toString(36).slice(2, 8);

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, instance: INSTANCE, store: REDIS_URL ? 'redis' : 'memory', rooms: collab.states.size }));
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
