// Vercel Functions can serve a WebSocket connection from a plain http server that
// you export instead of listening on. Locally the same room logic runs in
// server/node.mjs, which does call listen().
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { CollabServer, SEED_TEXT } from '../server/core.mjs';

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: collab.rooms.size }));
    return;
  }
  res.writeHead(426, { 'content-type': 'text/plain' });
  res.end('This endpoint only speaks WebSocket.');
});

const collab = new CollabServer({ seedText: SEED_TEXT });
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
    conn.handle(msg);
  });
  ws.on('close', () => conn.close());
  ws.on('error', () => conn.close());
});

export default server;
