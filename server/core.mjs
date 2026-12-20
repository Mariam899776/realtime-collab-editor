// The server is a replica too, not the boss. It keeps the log of operations so a
// late joiner can catch up, and it keeps its own copy of the document so it can
// tell everyone whether they agree. The merging rules live in public/shared/crdt.mjs.
//
// The log and the presence roster do not live in this process: Vercel can serve
// two visitors from two different instances, so both go through server/store.mjs
// (Redis in production, memory locally and in the tests).

import { Doc, hashText, idKey } from '../public/shared/crdt.mjs';
import { MemoryStore } from './store.mjs';

export const SEED_TEXT = `Welcome to the shared document.

Open this same link in a second tab, or send it to a friend, and type at the same
time. Nothing either of you writes gets lost, even if one of you goes offline for
a minute and comes back.

Try it: type in the middle of this line while someone else types at the end.`;

const PEER_TTL_MS = 12000;
const PRESENCE_EVERY_MS = 4000;

export class CollabServer {
  constructor({ store = new MemoryStore(), seedText = null, seedRooms = ['welcome'] } = {}) {
    this.store = store;
    this.seedText = seedText;
    this.seedRooms = new Set(seedRooms);
    this.states = new Map();
    this.pending = new Map();
  }

  // A room's local state: the document this instance has rebuilt, the sockets
  // connected to this instance, and the roster of everyone in the room anywhere.
  async room(id) {
    if (this.states.has(id)) return this.states.get(id);
    if (this.pending.has(id)) return this.pending.get(id);
    const building = (async () => {
      const state = {
        id,
        doc: new Doc('server'),
        peers: new Map(),        // peerId -> {id, name, pos, hash, send, lastSeen}
        seq: 0,
        timer: null,
      };
      // If the shared store is unreachable the room still has to open: falling
      // back to this instance's memory keeps the page usable, it only loses the
      // cross-instance part. A silent fallback would hide a broken store, so it
      // is reported on the health endpoint and in the logs.
      let ops = [];
      try {
        // A room must open immediately. If the shared store is slow or down we
        // stop waiting after 600ms and carry on with what we have, because a
        // visitor staring at "waiting for the server" is worse than a room that
        // only has this instance's edits.
        ops = await Promise.race([
          this.store.log(id),
          new Promise((resolve) => setTimeout(() => resolve(null), 600)),
        ]);
        if (ops === null) {
          this.storeError = 'store read timed out';
          ops = [];
        }
        if (ops.length === 0 && this.seedRooms.has(id) && this.seedText) {
          // Writing the seed one operation at a time to a networked store takes longer
          // than a local map, so the seed gets its own budget: a half-written welcome
          // document would be worse than a slow first load, and the seed only runs once.
          await Promise.race([this.seed(id), new Promise((r) => setTimeout(r, 20000))]);
          ops = (await Promise.race([
            this.store.log(id),
            new Promise((r) => setTimeout(() => r([]), 4000)),
          ])) || [];
        }
      } catch (error) {
        this.storeError = String(error && error.message ? error.message : error);
        console.error('room store unavailable, running on instance memory:', this.storeError);
      }
      state.doc.integrateAll(ops);
      state.seq = ops.length;
      try {
        this.store.subscribe(id, (message) => this.onStoreMessage(state, message));
      } catch (error) {
        // Same rule as the log: a broken subscription must not stop the room
        // from opening, it only stops it from hearing other instances.
        this.storeError = String(error && error.message ? error.message : error);
        console.error('room subscription unavailable:', this.storeError);
      }
      return state;
    })();
    this.pending.set(id, building);
    const state = await building;
    this.pending.delete(id);
    this.states.set(id, state);
    return state;
  }

  // For tests and health checks: the room this instance has already built.
  roomSync(id) {
    return this.states.get(id) || null;
  }

  async seed(roomId) {
    let prev = null;
    let counter = 0;
    for (const ch of this.seedText) {
      counter += 1;
      const op = { t: 'ins', id: [counter, 'seed'], after: prev, ch };
      prev = op.id;
      await this.store.append(roomId, op);
    }
  }

  onStoreMessage(room, message) {
    if (message.op) {
      room.doc.integrate(message.op);
      room.seq = message.seq || room.seq;
      this.broadcast(room, { t: 'op', op: message.op, seq: room.seq });
      this.scheduleState(room);
      return;
    }
    if (message.presence) {
      for (const peer of message.presence) {
        const known = room.peers.get(peer.id);
        room.peers.set(peer.id, {
          id: peer.id,
          name: peer.name,
          pos: peer.pos || 0,
          hash: peer.hash || null,
          send: known ? known.send : null,
          lastSeen: Date.now(),
        });
      }
      this.scheduleState(room);
      return;
    }
    if (message.cursor) {
      const peer = room.peers.get(message.cursor.id);
      if (peer) peer.pos = message.cursor.pos;
      this.broadcast(room, { t: 'cursor', from: message.cursor.id, pos: message.cursor.pos });
      this.scheduleState(room);
      return;
    }
    if (message.hash) {
      const peer = room.peers.get(message.hash.id);
      if (peer) peer.hash = message.hash.hash;
      this.scheduleState(room);
      return;
    }
    if (message.left) {
      room.peers.delete(message.left);
      this.scheduleState(room);
    }
  }

  broadcast(room, msg) {
    for (const peer of room.peers.values()) {
      if (!peer.send) continue;
      try {
        peer.send(msg);
      } catch {
        // A socket that died mid-broadcast must not break the room.
      }
    }
  }

  peerList(room) {
    return [...room.peers.values()].map((p) => ({ id: p.id, name: p.name, pos: p.pos, hash: p.hash }));
  }

  announce(room, peers) {
    return this.store.publish(room.id, {
      presence: peers.map((p) => ({ id: p.id, name: p.name, pos: p.pos, hash: p.hash })),
    });
  }

  // Sending the roster after every keystroke turns one edit into a fan-out of
  // its own (that mistake cost the benchmark two seconds of latency before it
  // was fixed). A short delay keeps the roster fresh instead.
  scheduleState(room) {
    if (room.stateTimer) return;
    room.stateTimer = setTimeout(() => {
      room.stateTimer = null;
      this.broadcast(room, { t: 'state', seq: room.seq, serverHash: hashText(room.doc.text), peers: this.peerList(room) });
    }, 40);
    if (typeof room.stateTimer.unref === 'function') room.stateTimer.unref();
  }

  // Presence travels the same road as the edits, otherwise two people on
  // different instances type at each other without ever appearing in each
  // other's list. Each instance re-announces its own people every few seconds and
  // drops entries nobody refreshed, which covers a closed tab or a crashed
  // instance without a real presence service.
  startPresenceLoop(room) {
    if (room.timer) return;
    room.timer = setInterval(() => {
      const local = [...room.peers.values()].filter((p) => p.send);
      if (local.length === 0) return;
      const cutoff = Date.now() - PEER_TTL_MS;
      for (const [id, peer] of room.peers) {
        if (!peer.send && peer.lastSeen < cutoff) room.peers.delete(id);
      }
      this.announce(room, local);
      this.scheduleState(room);
    }, PRESENCE_EVERY_MS);
    if (typeof room.timer.unref === 'function') room.timer.unref();
  }

  // One connection. The transport only has to hand us parsed messages and a way
  // to send replies.
  connect(peerId, send) {
    const collab = this;
    let current = null;

    const leave = () => {
      if (!current) return;
      const room = current;
      current = null;
      room.peers.delete(peerId);
      collab.store.publish(room.id, { left: peerId });
      collab.scheduleState(room);
    };

    return {
      peerId,
      async handle(msg) {
        if (!msg || typeof msg.t !== 'string') return;
        if (msg.t === 'join') {
          leave();
          const room = await collab.room(String(msg.doc || 'welcome'));
          current = room;
          const peer = { id: peerId, name: msg.name || 'Guest', pos: 0, hash: null, send, lastSeen: Date.now() };
          room.peers.set(peerId, peer);
          const ops = await collab.store.log(room.id);
          room.doc.integrateAll(ops);
          room.seq = ops.length;
          send({ t: 'welcome', doc: room.id, peerId, seq: ops.length, ops, peers: collab.peerList(room) });
          collab.announce(room, [peer]);
          collab.startPresenceLoop(room);
          collab.scheduleState(room);
          return;
        }
        if (!current) return;
        const room = current;
        if (msg.t === 'op') {
          try {
            await collab.store.append(room.id, msg.op);
          } catch (error) {
            // Same reason as above: the edit is already applied locally, so the
            // room keeps working while the shared store is down.
            collab.storeError = String(error && error.message ? error.message : error);
            room.doc.integrate(msg.op);
            collab.broadcast(room, { t: 'op', op: msg.op, seq: room.seq });
            collab.scheduleState(room);
          }
          return;
        }
        if (msg.t === 'cursor') {
          const peer = room.peers.get(peerId);
          if (!peer) return;
          peer.pos = Number(msg.pos) || 0;
          peer.lastSeen = Date.now();
          collab.store.publish(room.id, { cursor: { id: peerId, pos: peer.pos } });
          return;
        }
        if (msg.t === 'hash') {
          const peer = room.peers.get(peerId);
          if (!peer) return;
          peer.hash = String(msg.h || '');
          peer.lastSeen = Date.now();
          collab.store.publish(room.id, { hash: { id: peerId, hash: peer.hash } });
          collab.scheduleState(room);
        }
      },
      close: leave,
    };
  }
}
