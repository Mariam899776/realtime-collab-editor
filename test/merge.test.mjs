import test from 'node:test';
import assert from 'node:assert/strict';
import { Doc, idKey } from '../public/shared/crdt.mjs';

// These tests are about the merging rules only: what two replicas end up holding
// when they see the same operations in a different order. Every assertion compares
// whole replicas, not just the visible text, because two replicas can show the same
// characters in the same order and still disagree about where a tombstone sits.

// A replica's full state, in document order, tombstones included.
function state(doc) {
  return doc.items.map((item) => idKey(item.id) + (item.deleted ? 'x' : '')).join(' ');
}

function permutations(list) {
  if (list.length <= 1) return [list];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const rest = list.slice(0, i).concat(list.slice(i + 1));
    for (const tail of permutations(rest)) out.push([list[i], ...tail]);
  }
  return out;
}

// A deterministic random generator, so a failing run can be replayed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// A document two peers already share, built once so each test starts from the same place.
function shared(word) {
  const origin = new Doc('origin');
  const ops = [];
  for (const ch of word) ops.push(origin.insert(origin.length, ch));
  return ops;
}

test('three concurrent inserts at one position agree in every arrival order', () => {
  const seedOps = shared('xy');

  // One replica per peer, all three typing at the same visible position (after 'x').
  const peers = ['a', 'b', 'c'].map((site) => {
    const doc = new Doc(site);
    doc.integrateAll(seedOps);
    return doc;
  });
  const concurrent = [
    peers[0].insert(1, 'A'),
    peers[1].insert(1, 'B'),
    peers[2].insert(1, 'C'),
  ];

  const results = new Set();
  for (const order of permutations(concurrent)) {
    const replica = new Doc('replica');
    replica.integrateAll(seedOps);
    replica.integrateAll(order);
    assert.equal(replica.pending.length, 0, `order ${order.map((op) => op.ch)} left an operation unplaced`);
    results.add(state(replica));
    assert.equal(replica.text.length, 5, 'all three letters and both seed characters survive');
    for (const ch of 'ABC') assert.ok(replica.text.includes(ch), `${ch} was lost`);
  }

  assert.equal(results.size, 1, 'the arrival order changed the merged document');
});

test('two peers inserting at the same position converge in either order', () => {
  const seedOps = shared('wrld');
  const a = new Doc('a');
  const b = new Doc('b');
  a.integrateAll(seedOps);
  b.integrateAll(seedOps);

  // Both type between 'r' and 'l' without having seen the other's letter.
  const fromA = a.insert(2, 'o');
  const fromB = b.insert(2, 'e');

  const aFirst = new Doc('a2');
  aFirst.integrateAll(seedOps);
  aFirst.integrateAll([fromA, fromB]);

  const bFirst = new Doc('b2');
  bFirst.integrateAll(seedOps);
  bFirst.integrateAll([fromB, fromA]);

  assert.equal(aFirst.text, bFirst.text);
  assert.equal(state(aFirst), state(bFirst));
  assert.equal(aFirst.text.length, 6);

  // And the peers themselves agree once they exchange.
  a.integrate(fromB);
  b.integrate(fromA);
  assert.equal(state(a), state(aFirst));
  assert.equal(state(b), state(aFirst));
});

test('a delete and an insert at the same spot converge in either order', () => {
  const seedOps = shared('abc');
  const a = new Doc('a');
  const b = new Doc('b');
  a.integrateAll(seedOps);
  b.integrateAll(seedOps);

  // 'a' removes the 'b'; 'b' types a new letter exactly where that 'b' sits.
  const del = a.delete(1);
  const ins = b.insert(1, 'X');
  assert.equal(a.text, 'ac');
  assert.equal(b.text, 'aXbc');

  const delFirst = new Doc('d1');
  delFirst.integrateAll(seedOps);
  delFirst.integrateAll([del, ins]);

  const insFirst = new Doc('d2');
  insFirst.integrateAll(seedOps);
  insFirst.integrateAll([ins, del]);

  assert.equal(delFirst.text, insFirst.text);
  assert.equal(state(delFirst), state(insFirst));
  assert.equal(delFirst.text.includes('b'), false, 'the deleted character came back');
  assert.ok(delFirst.text.includes('X'), 'the concurrent insert was dropped');
});

test('an insert anchored to a character the other peer deleted still lands', () => {
  const seedOps = shared('abc');
  const a = new Doc('a');
  const b = new Doc('b');
  a.integrateAll(seedOps);
  b.integrateAll(seedOps);

  // 'a' types right after 'b'; 'b' deletes that same 'b'. The anchor of the new
  // character is a tombstone by the time the other replica hears about it.
  const ins = a.insert(2, 'Y');
  const del = b.delete(1);

  const insFirst = new Doc('i1');
  insFirst.integrateAll(seedOps);
  insFirst.integrateAll([ins, del]);

  const delFirst = new Doc('i2');
  delFirst.integrateAll(seedOps);
  delFirst.integrateAll([del, ins]);

  assert.equal(insFirst.text, delFirst.text);
  assert.equal(state(insFirst), state(delFirst));
  assert.equal(insFirst.text.includes('b'), false);
  assert.ok(insFirst.text.includes('Y'), 'the insert anchored to a tombstone was lost');
  assert.equal(insFirst.pending.length, 0);
});

test('deleting a run while the other peer types inside it keeps every typed character', () => {
  const seedOps = shared('hello world');
  const a = new Doc('a');
  const b = new Doc('b');
  a.integrateAll(seedOps);
  b.integrateAll(seedOps);

  // 'a' deletes all of "hello"; 'b' types two letters inside it, at the same time.
  const fromA = [];
  for (let i = 0; i < 5; i += 1) fromA.push(a.delete(0));
  const fromB = [b.insert(3, '1'), b.insert(1, '2')];

  const aSide = new Doc('as');
  aSide.integrateAll(seedOps);
  aSide.integrateAll([...fromB, ...fromA]);

  const bSide = new Doc('bs');
  bSide.integrateAll(seedOps);
  bSide.integrateAll([...fromA, ...fromB]);

  assert.equal(aSide.text, bSide.text);
  assert.equal(state(aSide), state(bSide));
  // Both typed characters survive and sit where they were typed, ahead of " world";
  // everything 'a' deleted stays deleted.
  assert.equal(aSide.text, '21 world');
  assert.equal(aSide.pending.length, 0);
});

test('applying the same operation twice changes nothing', () => {
  const seedOps = shared('shared');
  const a = new Doc('a');
  a.integrateAll(seedOps);

  const ins = a.insert(3, 'Z');
  const del = a.delete(0);

  const once = new Doc('once');
  once.integrateAll(seedOps);
  once.integrateAll([ins, del]);

  const twice = new Doc('twice');
  twice.integrateAll(seedOps);
  twice.integrateAll([ins, del]);
  twice.integrateAll([ins, del]);
  twice.integrate([ins]);
  twice.integrate([del]);

  assert.equal(twice.text, once.text);
  assert.equal(state(twice), state(once));
  assert.equal(twice.pending.length, 0);
});

test('an operation that arrives twice before its anchor is applied once', () => {
  const a = new Doc('a');
  const head = a.insert(0, 'm');
  const tail = a.insert(1, 'n');

  const replica = new Doc('b');
  replica.integrate(tail);
  replica.integrate(tail);
  replica.integrate(tail);
  replica.integrate(head);
  replica.integrate(head);

  assert.equal(replica.text, 'mn');
  assert.equal(replica.pending.length, 0);
  assert.equal(replica.items.length, 2);
});

test('replaying the whole log twice ends where replaying it once does', () => {
  const rand = mulberry32(4242);
  const a = new Doc('a');
  const b = new Doc('b');
  const log = [];

  for (const ch of 'a paragraph') log.push(a.insert(a.length, ch));
  for (let i = 0; i < 40; i += 1) {
    const doc = i % 2 === 0 ? a : b;
    for (const op of log) doc.integrate(op);
    if (doc.length > 0 && rand() < 0.3) {
      const op = doc.delete(Math.floor(rand() * doc.length));
      if (op) log.push(op);
    } else {
      log.push(doc.insert(Math.floor(rand() * (doc.length + 1)), 'xy'[i % 2]));
    }
  }

  const once = new Doc('once');
  once.integrateAll(log);

  const twice = new Doc('twice');
  twice.integrateAll(shuffle(log, rand));
  twice.integrateAll(shuffle(log, rand));

  assert.equal(twice.text, once.text);
  assert.equal(state(twice), state(once));
  assert.equal(twice.pending.length, 0);
  assert.equal(once.pending.length, 0);
});

test('randomized edits from two peers converge to identical replicas', () => {
  const LETTERS = 'abcdefgh ';

  for (let trial = 0; trial < 150; trial += 1) {
    const rand = mulberry32(trial + 1);
    const a = new Doc('a');
    const b = new Doc('b');
    const log = [];

    for (let round = 0; round < 6; round += 1) {
      // Both peers edit without seeing this round's other edits.
      for (const [doc, mark] of [[a, 'A'], [b, 'B']]) {
        const actions = 1 + Math.floor(rand() * 4);
        for (let i = 0; i < actions; i += 1) {
          if (doc.length > 0 && rand() < 0.3) {
            const op = doc.delete(Math.floor(rand() * doc.length));
            if (op) log.push(op);
          } else {
            const pos = Math.floor(rand() * (doc.length + 1));
            log.push(doc.insert(pos, rand() < 0.5 ? mark : LETTERS[Math.floor(rand() * LETTERS.length)]));
          }
        }
      }
      // Then each peer hears the whole log in its own order, sometimes twice.
      for (const doc of [a, b]) {
        for (const op of shuffle(log, rand)) {
          doc.integrate(op);
          if (rand() < 0.2) doc.integrate(op);
        }
      }
    }

    for (const doc of [a, b]) for (const op of shuffle(log, rand)) doc.integrate(op);

    assert.equal(a.text, b.text, `trial ${trial}: the two replicas show different text`);
    assert.equal(state(a), state(b), `trial ${trial}: the two replicas disagree on tombstones`);
    assert.equal(a.pending.length, 0, `trial ${trial}: peer a left an operation unplaced`);
    assert.equal(b.pending.length, 0, `trial ${trial}: peer b left an operation unplaced`);

    // A third replica that only ever sees the log must land on the same document.
    const late = new Doc('late');
    for (const op of shuffle(log, rand)) late.integrate(op);
    assert.equal(late.text, a.text, `trial ${trial}: a late joiner rebuilt a different document`);
    assert.equal(state(late), state(a), `trial ${trial}: a late joiner rebuilt a different document`);
  }
});

test('a position past the end of the document appends instead of jumping to the start', () => {
  // An editor working from a stale view can send a position that no longer exists
  // (someone else deleted text in the meantime). Anchoring it to "nothing before me"
  // would drop the character at the very start of the document.
  const doc = new Doc('a');
  const log = [];
  for (const ch of 'abc') log.push(doc.insert(doc.length, ch));

  const op = doc.insert(99, 'Z');
  assert.equal(doc.text, 'abcZ');
  assert.deepEqual(op.after, doc.items[2].id, 'the new character hangs off the last character');

  // The same operation merged into another replica lands in the same place.
  const other = new Doc('b');
  other.integrateAll([...log, op]);
  assert.equal(other.text, 'abcZ');
  assert.equal(state(other), state(doc));
});
