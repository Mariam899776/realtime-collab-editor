// The server is a replica too, not the boss. It keeps the log of operations so a
// late joiner can catch up, and it keeps its own copy of the document so it can
// tell everyone whether they agree. The merging rules live in shared/crdt.mjs.

import { Doc, hashText, idKey } from '../public/shared/crdt.mjs';

export const SEED_TEXT = `Welcome to the shared document.

Open this same link in a second tab, or send it to a friend, and type at the same
time. Nothing either of you writes gets lost, even if one of you goes offline for
a minute and comes back.

Try it: type in the middle of this line while someone else types at the end.`;

class Room {
  constructor(id, seedText) {
    this.id = id;
    this.doc = new Doc('server');
    this.log = [];
    this.seen = new Set();
    this.peers = new Map();
    if (seedText) this._seed(seedText);
  }

  _seed(text) {
    let prev = null;
    let counter = 0;
    for (const ch of text) {
      counter += 1;
      const op = { t: 'ins', id: [counter, 'seed'], after: prev, ch };
      prev = op.id;
      this._push(op);
    }
  }

  get seq() {
    return this.log.length;
  }

  get hash() {
    return hashText(this.doc.text);
  }

  peerList() {
    return [...this.peers.entries()].map(([id, p]) => ({ id, name: p.name, pos: p.pos, hash: p.hash }));
  }

  // Store an operation once. Returns its sequence number, or null if we already
  // had it (the same edit can arrive twice after a reconnect).
  _push(op) {
    const key = (op.t === 'ins' ? 'i' : 'd') + idKey(op.id);
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    this.doc.integrate(op);
    this.log.push(op);
    return this.log.length;
  }

  join(peerId, name, send) {
    this.peers.set(peerId, { name: name || 'Guest', pos: 0, hash: null, send });
    return { seq: this.seq, ops: this.log, peers: this.peerList() };
  }

  leave(peerId) {
    this.peers.delete(peerId);
  }

  // Telling everyone who is in the room is useful, but doing it after every
  // single keystroke turns one edit into a fan-out of its own. A short delay
  // keeps the room list fresh without the extra traffic.
  scheduleState(delay = 50) {
    if (this._stateTimer) return;
    this._stateTimer = setTimeout(() => {
      this._stateTimer = null;
      this.broadcast({ t: 'state', seq: this.seq, serverHash: this.hash, peers: this.peerList() });
    }, delay);
    if (typeof this._stateTimer.unref === 'function') this._stateTimer.unref();
  }

  broadcast(msg, exceptId = null) {
    for (const [id, peer] of this.peers) {
      if (id === exceptId) continue;
      try {
        peer.send(msg);
      } catch {
        // A peer that died mid-broadcast is not allowed to break the room.
      }
    }
  }
}

export class CollabServer {
  constructor({ seedText = null, seedRooms = ['welcome'] } = {}) {
    this.rooms = new Map();
    this.seedText = seedText;
    this.seedRooms = new Set(seedRooms);
  }

  room(id) {
    let room = this.rooms.get(id);
    if (!room) {
      room = new Room(id, this.seedRooms.has(id) ? this.seedText : null);
      this.rooms.set(id, room);
    }
    return room;
  }

  // One connection. The transport (WebSocket, in server/node.mjs) only has to
  // hand us parsed messages and a way to send replies.
  connect(peerId, send) {
    const collab = this;
    let current = null;

    const pushState = (room) => room.scheduleState();

    const leave = () => {
      if (!current) return;
      const room = current;
      room.leave(peerId);
      current = null;
      pushState(room);
    };

    return {
      peerId,
      handle(msg) {
        if (!msg || typeof msg.t !== 'string') return;
        if (msg.t === 'join') {
          leave();
          const room = collab.room(String(msg.doc || 'welcome'));
          current = room;
          const snapshot = room.join(peerId, msg.name, send);
          send({ t: 'welcome', doc: room.id, peerId, ...snapshot });
          pushState(room);
          return;
        }
        if (!current) return;
        const room = current;
        if (msg.t === 'op') {
          const seq = room._push(msg.op);
          if (seq === null) return;
          // Everyone gets the operation, including the sender: its own copy is
          // already applied, and applying it twice is a no-op, so this also
          // confirms the server stored it.
          room.broadcast({ t: 'op', op: msg.op, seq });
          pushState(room);
          return;
        }
        if (msg.t === 'cursor') {
          const peer = room.peers.get(peerId);
          if (!peer) return;
          peer.pos = Number(msg.pos) || 0;
          room.broadcast({ t: 'cursor', from: peerId, name: peer.name, pos: peer.pos }, peerId);
          return;
        }
        if (msg.t === 'hash') {
          const peer = room.peers.get(peerId);
          if (!peer) return;
          peer.hash = String(msg.h || '');
          pushState(room);
        }
      },
      close: leave,
    };
  }
}
