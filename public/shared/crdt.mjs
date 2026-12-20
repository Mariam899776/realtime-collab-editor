// The whole editor rests on one idea: a character never has a position, it has
// an identity. People don't say "put my letter at index 12", they say "put my
// letter right after this exact character". Positions shift as other people
// type; identities never do. That is what lets two edits at the same spot both
// survive instead of one overwriting the other.
//
// Why an id at all: with plain positions, my "insert at 12" is a lie the moment
// anybody else types before index 12, because their edit moves everything after
// it. An id does not move.
//
// Why an insert points backwards (at the character before it, not after): the
// character before me already exists, so every replica can find it. The one
// after me might not exist yet on a slow replica, and then there would be
// nothing to anchor to.

export function compareIds(a, b) {
  // An id is [counter, site]. Bigger counter wins, and if two counters are equal
  // the site name breaks the tie the same way on every machine.
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return 0;
}

export function idKey(id) {
  return id[0] + '@' + id[1];
}

// Small FNV-1a hash. Every replica hashes its text and the server compares the
// hashes, which is how the app can prove "we all agree" instead of just claiming it.
export function hashText(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export class Doc {
  constructor(siteId) {
    this.siteId = siteId;
    this.clock = 0;
    this.items = [];            // { id, ch, deleted } in document order
    this.index = new Map();     // idKey -> item
    this.pending = [];          // operations that arrived before what they depend on
    this._text = null;
  }

  get text() {
    if (this._text === null) {
      let out = '';
      for (const item of this.items) if (!item.deleted) out += item.ch;
      this._text = out;
    }
    return this._text;
  }

  get length() {
    return this.text.length;
  }

  // Which character sits at a visible position? -1 means "before everything".
  idAt(pos) {
    let seen = -1;
    for (const item of this.items) {
      if (item.deleted) continue;
      seen += 1;
      if (seen === pos) return item.id;
    }
    return null;
  }

  itemAt(pos) {
    let seen = -1;
    for (const item of this.items) {
      if (item.deleted) continue;
      seen += 1;
      if (seen === pos) return item;
    }
    return null;
  }

  nextId() {
    this.clock += 1;
    return [this.clock, this.siteId];
  }

  observeClock(counter) {
    if (counter > this.clock) this.clock = counter;
  }

  // Local edit. The operation returned is what goes on the wire.
  insert(pos, ch) {
    // A position past the end of the document means the editor is working from a
    // view that is out of date (somebody else deleted text since it was drawn).
    // Appending is the only reading of it that keeps the character where the person
    // meant it: anchoring to "nothing before me" would drop it at the start of the
    // document, a thousand characters away from the cursor.
    const at = Math.max(0, Math.min(Number.isFinite(pos) ? Math.trunc(pos) : 0, this.length));
    const after = at <= 0 ? null : this.idAt(at - 1);
    const op = { t: 'ins', id: this.nextId(), after, ch };
    this._applyInsert(op);
    return op;
  }

  // Deletes never remove the character from the list, they only mark it. If the
  // character really disappeared, any insert anchored to it would lose its
  // place, and a replica that receives the two in a different order could never
  // agree with the others. The tombstone keeps one shared history.
  delete(pos) {
    const item = this.itemAt(pos);
    if (!item) return null;
    item.deleted = true;
    this._text = null;
    return { t: 'del', id: item.id };
  }

  // Apply an operation that came from somebody else (or from the server echo).
  // Safe to call twice with the same operation: the second call is a no-op.
  integrate(op) {
    if (!op || !op.t) return false;
    if (op.t === 'ins') {
      if (this.index.has(idKey(op.id))) return false;
      if (op.after && !this.index.has(idKey(op.after))) {
        // The character I have to sit after hasn't reached me yet. Hold on to it
        // instead of dropping it; it gets placed as soon as the anchor shows up.
        // This is the whole reason a message arriving out of order is harmless:
        // the buffer is a waiting room, not a bin.
        this.pending.push(op);
        return false;
      }
      this.observeClock(op.id[0]);
      this._applyInsert(op);
      this._drain();
      return true;
    }
    if (op.t === 'del') {
      const item = this.index.get(idKey(op.id));
      if (!item) {
        // Same waiting room: a delete can arrive before the character it deletes.
        this.pending.push(op);
        return false;
      }
      if (!item.deleted) {
        item.deleted = true;
        this._text = null;
      }
      this._drain();
      return true;
    }
    return false;
  }

  integrateAll(ops) {
    for (const op of ops) this.integrate(op);
  }

  _applyInsert(op) {
    let at;
    if (op.after === null) {
      at = 0;
    } else {
      const anchor = this.index.get(idKey(op.after));
      at = this.items.indexOf(anchor) + 1;
    }
    // If other characters were already inserted at this same anchor and their
    // ids sort higher, mine goes after them. Because every counter only grows
    // past what its author had seen, a run of children keeps its descendants
    // together and the result is the same on every replica.
    while (at < this.items.length && compareIds(this.items[at].id, op.id) > 0) at += 1;
    const item = { id: op.id, ch: op.ch, deleted: false };
    this.items.splice(at, 0, item);
    this.index.set(idKey(op.id), item);
    this._text = null;
  }

  _drain() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const still = [];
      for (const op of this.pending) {
        if (op.t === 'ins') {
          if (this.index.has(idKey(op.id))) { progressed = true; continue; }
          if (op.after && !this.index.has(idKey(op.after))) { still.push(op); continue; }
          this.observeClock(op.id[0]);
          this._applyInsert(op);
          progressed = true;
        } else if (op.t === 'del') {
          const item = this.index.get(idKey(op.id));
          if (!item) { still.push(op); continue; }
          if (!item.deleted) { item.deleted = true; this._text = null; }
          progressed = true;
        }
      }
      this.pending = still;
    }
  }

  hash() {
    return hashText(this.text);
  }
}
