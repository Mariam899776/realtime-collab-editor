import test from 'node:test';
import assert from 'node:assert/strict';
import { Doc } from '../public/shared/crdt.mjs';

// A tiny deterministic random generator, so a failing run can be replayed.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LETTERS = 'abcdefghijklmnop ';

function shuffle(list, rand) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// The real claim this project makes: no matter what order the operations arrive
// in, every replica ends up with the exact same text.
test('random concurrent edits converge under random delivery orders', () => {
  for (let trial = 0; trial < 200; trial += 1) {
    const rand = mulberry32(trial + 1);
    const sites = ['a', 'b', 'c'];
    const replicas = new Map(sites.map((s) => [s, new Doc(s)]));
    const allOps = [];

    for (let round = 0; round < 4; round += 1) {
      for (const site of sites) {
        const doc = replicas.get(site);
        const actions = 1 + Math.floor(rand() * 4);
        for (let i = 0; i < actions; i += 1) {
          if (doc.length > 0 && rand() < 0.25) {
            const op = doc.delete(Math.floor(rand() * doc.length));
            if (op) allOps.push(op);
          } else {
            const pos = Math.floor(rand() * (doc.length + 1));
            allOps.push(doc.insert(pos, LETTERS[Math.floor(rand() * LETTERS.length)]));
          }
        }
      }
      // Everyone sees what the others did in this round, in a different order
      // per replica, and with a different amount of lag.
      for (const site of sites) {
        const doc = replicas.get(site);
        for (const op of shuffle(allOps, rand)) doc.integrate(op);
      }
    }

    // Final pass: every replica sees every operation once more, shuffled.
    for (const site of sites) {
      const doc = replicas.get(site);
      for (const op of shuffle(allOps, rand)) doc.integrate(op);
    }

    const texts = sites.map((s) => replicas.get(s).text);
    assert.equal(texts[0], texts[1], `trial ${trial}: a and b differ`);
    assert.equal(texts[1], texts[2], `trial ${trial}: b and c differ`);
    assert.equal(replicas.get('a').pending.length, 0, `trial ${trial}: operations left unplaced`);
  }
});

test('two people working offline for a while still merge cleanly', () => {
  const rand = mulberry32(99);
  const a = new Doc('a');
  const b = new Doc('b');

  // Shared starting document.
  for (const ch of 'the shared paragraph') {
    const op = a.insert(a.length, ch);
    b.integrate(op);
  }

  // The connection drops. Both keep typing in different places.
  const offlineOps = [];
  for (let i = 0; i < 30; i += 1) {
    offlineOps.push(a.insert(Math.floor(rand() * (a.length + 1)), 'A'));
    offlineOps.push(b.insert(Math.floor(rand() * (b.length + 1)), 'B'));
  }
  assert.notEqual(a.text, b.text);

  // They come back and exchange everything.
  for (const op of offlineOps) {
    a.integrate(op);
    b.integrate(op);
  }

  assert.equal(a.text, b.text);
  assert.equal(a.text.length, 'the shared paragraph'.length + 60);
  assert.equal(a.pending.length, 0);
  assert.equal(b.pending.length, 0);
});
