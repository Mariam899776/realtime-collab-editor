import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/node.mjs';
import { Doc } from '../public/shared/crdt.mjs';

function openClient(url, docId, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace('http', 'ws') + '/api/ws');
    const doc = new Doc(name);
    const client = { ws, doc, peers: [], serverHash: null, ready: false };
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.t === 'welcome') {
        doc.integrateAll(msg.ops);
        client.ready = true;
        resolve(client);
      } else if (msg.t === 'op') {
        doc.integrate(msg.op);
      } else if (msg.t === 'state') {
        client.serverHash = msg.serverHash;
        client.peers = msg.peers;
      }
    });
    ws.on('error', reject);
    ws.on('open', () => ws.send(JSON.stringify({ t: 'join', doc: docId, name })));
  });
}

function waitFor(check, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for convergence'));
      }
    }, 20);
  });
}

test('two clients typing at once end up with the same text', async () => {
  const server = await startServer({ port: 0, seed: false });
  try {
    const a = await openClient(server.url, 'room-a', 'a');
    const b = await openClient(server.url, 'room-a', 'b');

    for (const ch of 'hello ') {
      a.ws.send(JSON.stringify({ t: 'op', op: a.doc.insert(a.doc.length, ch) }));
      b.ws.send(JSON.stringify({ t: 'op', op: b.doc.insert(b.doc.length, ch.toUpperCase()) }));
    }

    await waitFor(() => a.doc.hash() === server.collab.roomSync('room-a').doc.hash() && b.doc.hash() === a.doc.hash());
    assert.equal(a.doc.text.length, 12);
    assert.equal(a.doc.text, b.doc.text);

    a.ws.close();
    b.ws.close();
  } finally {
    server.close();
  }
});

test('a client that goes offline and comes back keeps its offline edits', async () => {
  const server = await startServer({ port: 0, seed: false });
  try {
    const a = await openClient(server.url, 'room-b', 'a');
    const b = await openClient(server.url, 'room-b', 'b');

    const first = a.doc.insert(0, 'x');
    a.ws.send(JSON.stringify({ t: 'op', op: first }));
    await waitFor(() => b.doc.text === 'x');

    // b drops out and types while it is alone.
    b.ws.close();
    await new Promise((r) => setTimeout(r, 100));

    const offline = [];
    for (const ch of 'offline') {
      const op = b.doc.insert(b.doc.length, ch);
      offline.push(op);
    }

    // a keeps working meanwhile.
    const live = a.doc.insert(a.doc.length, 'L');
    a.ws.send(JSON.stringify({ t: 'op', op: live }));

    // b reconnects and replays what it did while away.
    const b2 = await openClient(server.url, 'room-b', 'b');
    for (const op of offline) b2.ws.send(JSON.stringify({ t: 'op', op }));

    await waitFor(() => a.doc.hash() === server.collab.roomSync('room-b').doc.hash() && b2.doc.hash() === a.doc.hash());
    assert.equal(a.doc.text, b2.doc.text);
    assert.ok(a.doc.text.includes('offline'));
    assert.ok(a.doc.text.includes('L'));

    a.ws.close();
    b2.ws.close();
  } finally {
    server.close();
  }
});
