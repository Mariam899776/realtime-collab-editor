import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import Redis from 'ioredis';
import { CollabServer, SEED_TEXT } from './core.mjs';
import { RedisStore, MemoryStore } from './store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function resolveFile(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  if (clean === '/' || clean === '') return path.join(root, 'public', 'index.html');
  const candidate = path.join(root, 'public', path.normalize(clean).replace(/^(\.\.[/\\])+/, ''));
  return candidate.startsWith(path.join(root, 'public')) ? candidate : null;
}

export function startServer({ port = 0, seed = true } = {}) {
  const redisUrl = process.env.REDIS_URL || '';
  const store = redisUrl ? new RedisStore(redisUrl, Redis) : new MemoryStore();
  const collab = new CollabServer({ seedText: seed ? SEED_TEXT : null, store });

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: collab.states.size }));
      return;
    }
    const file = resolveFile(req.url || '/');
    if (!file) {
      res.writeHead(400).end('bad path');
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });

  const wss = new WebSocketServer({ server, path: '/api/ws' });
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

  return new Promise((resolve) => {
    server.listen(port, () => {
      const actual = server.address().port;
      resolve({
        port: actual,
        collab,
        url: `http://localhost:${actual}`,
        close: () => {
          for (const client of wss.clients) client.terminate();
          wss.close();
          server.close();
        },
      });
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  startServer({ port }).then(({ port: p }) => {
    console.log(`collab editor listening on http://localhost:${p}`);
  });
}
