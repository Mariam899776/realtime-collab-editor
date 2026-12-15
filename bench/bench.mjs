// Load test: N clients type into the same document at the same time. The number
// that matters is not how many operations the server can push, it is how long
// until every replica holds the identical text.

import WebSocket from 'ws';
import { startServer } from '../server/node.mjs';
import { Doc } from '../public/shared/crdt.mjs';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : Number(args[i + 1]);
}

const CLIENTS = arg('clients', 25);
const EDITS = arg('edits', 200);
const RATE = arg('rate', 0); // operations per second per client; 0 means as fast as possible
const DOC = `bench-${Date.now()}`;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz ';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class BenchClient {
  constructor(index) {
    this.index = index;
    this.site = `c${index}`;
    this.doc = new Doc(this.site);
    this.rand = mulberry32(index + 1);
    this.sentAt = new Map();
    this.latencies = [];
  }

  connect(url) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${url.replace('http', 'ws')}/api/ws`);
      this.ws.on('error', reject);
      this.ws.on('open', () => {
        this.ws.send(JSON.stringify({ t: 'join', doc: DOC, name: `client-${this.index}` }));
      });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.t === 'welcome') {
          this.doc.integrateAll(msg.ops);
          resolve();
          return;
        }
        if (msg.t === 'op') {
          const key = msg.op.t === 'ins' ? `i${msg.op.id[0]}@${msg.op.id[1]}` : `d${msg.op.id[0]}@${msg.op.id[1]}`;
          const sent = this.sentAt.get(key);
          if (sent !== undefined) {
            this.latencies.push(performance.now() - sent);
            this.sentAt.delete(key);
          }
          this.doc.integrate(msg.op);
        }
      });
    });
  }

  async type(count) {
    for (let i = 0; i < count; i += 1) {
      if (RATE) await new Promise((r) => setTimeout(r, 1000 / RATE));
      const pos = Math.floor(this.rand() * (this.doc.length + 1));
      const ch = LETTERS[Math.floor(this.rand() * LETTERS.length)];
      const op = this.doc.insert(pos, ch);
      this.sentAt.set(`i${op.id[0]}@${op.id[1]}`, performance.now());
      this.ws.send(JSON.stringify({ t: 'op', op }));
    }
  }

  close() {
    this.ws.close();
  }
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const server = await startServer({ port: 0, seed: false });
const clients = Array.from({ length: CLIENTS }, (_, i) => new BenchClient(i));
await Promise.all(clients.map((c) => c.connect(server.url)));

const started = performance.now();
await Promise.all(clients.map((c) => c.type(EDITS)));
const typingDone = performance.now();

const room = server.collab.roomSync(DOC);
let convergedAt = null;
let lastHash = null;
let stableSince = performance.now();

while (performance.now() - started < 60000) {
  await new Promise((r) => setTimeout(r, 10));
  const hash = room.doc.hash();
  const allSame = clients.every((c) => c.doc.hash() === hash);
  if (allSame && hash === lastHash) {
    if (performance.now() - stableSince >= 200) {
      convergedAt = performance.now();
      break;
    }
  } else {
    lastHash = hash;
    stableSince = performance.now();
  }
}

const totalOps = CLIENTS * EDITS;
const expectedLength = totalOps;
const latencies = clients.flatMap((c) => c.latencies);

console.log('');
console.log('=== realtime-collab-editor benchmark ===');
console.log(`clients                ${CLIENTS}`);
console.log(`inserts per client     ${EDITS}${RATE ? ` (paced at ${RATE}/s)` : ' (as fast as possible)'}`);
console.log(`total operations       ${totalOps}`);
console.log(`final length           ${room.doc.length} (expected ${expectedLength})`);
console.log(
  `convergence time       ${convergedAt ? Math.round(convergedAt - started) : 'did not converge'} ms (from the first edit)`
);
console.log(
  `settle after last edit ${convergedAt ? Math.round(convergedAt - typingDone) : '—'} ms`
);
console.log(`throughput             ${convergedAt ? Math.round((totalOps / (convergedAt - started)) * 1000) : 0} ops/s`);
console.log(`echo latency p50/p95   ${percentile(latencies, 50).toFixed(1)} / ${percentile(latencies, 95).toFixed(1)} ms`);
console.log(`all replicas identical ${clients.every((c) => c.doc.hash() === room.doc.hash()) ? 'yes' : 'NO'}`);
console.log(`document hash          ${room.doc.hash()}`);
console.log('');

for (const client of clients) client.close();
server.close();
process.exit(convergedAt && room.doc.length === expectedLength ? 0 : 1);
