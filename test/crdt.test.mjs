import test from 'node:test';
import assert from 'node:assert/strict';
import { Doc, compareIds } from '../public/shared/crdt.mjs';

test('typing and deleting on one replica', () => {
  const doc = new Doc('a');
  for (const ch of 'hello') doc.insert(doc.length, ch);
  assert.equal(doc.text, 'hello');
  doc.delete(1);
  assert.equal(doc.text, 'hllo');
  doc.insert(0, 'X');
  assert.equal(doc.text, 'Xhllo');
});

test('ids sort by counter, then by site', () => {
  assert.equal(compareIds([1, 'a'], [2, 'a']), -1);
  assert.equal(compareIds([2, 'a'], [2, 'b']), -1);
  assert.equal(compareIds([2, 'b'], [2, 'b']), 0);
});

test('two people typing at the same spot keep both letters', () => {
  const a = new Doc('a');
  const b = new Doc('b');

  const seed = a.insert(0, 'X');
  b.integrate(seed);

  const fromA = a.insert(1, 'A'); // a sees XA
  const fromB = b.insert(1, 'B'); // b sees XB

  a.integrate(fromB);
  b.integrate(fromA);

  assert.equal(a.text, b.text);
  assert.equal(a.text.length, 3); // the shared X plus both letters
  assert.ok(a.text.includes('A') && a.text.includes('B'));
});

test('an operation that arrives before its anchor waits instead of getting lost', () => {
  const a = new Doc('a');
  const b = new Doc('b');

  const first = a.insert(0, 'a');
  const second = a.insert(1, 'b'); // depends on `first`
  const third = a.insert(2, 'c'); // depends on `second`

  // Deliver out of order: the tail lands before the head.
  b.integrate(third);
  assert.equal(b.text, '');
  b.integrate(second);
  assert.equal(b.text, '');
  b.integrate(first);
  assert.equal(b.text, 'abc');
  assert.equal(b.pending.length, 0);
});

test('a delete that arrives before the character it deletes still applies', () => {
  const a = new Doc('a');
  const b = new Doc('b');

  const ins = a.insert(0, 'z');
  const del = a.delete(0);

  b.integrate(del);
  b.integrate(ins);
  assert.equal(b.text, '');
});

test('applying the same operation twice changes nothing', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  const op = a.insert(0, 'q');
  b.integrate(op);
  b.integrate(op);
  b.integrate(op);
  assert.equal(b.text, 'q');
});

test('two people typing in the middle of the same word', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  const seedOps = [];
  for (const ch of 'wrld') seedOps.push(a.insert(a.length, ch));
  b.integrateAll(seedOps);

  // Both insert at the same visible position (between 'r' and 'l').
  const opA = a.insert(2, 'o');
  const opB = b.insert(2, 'e');
  a.integrate(opB);
  b.integrate(opA);

  assert.equal(a.text, b.text);
  assert.equal(a.text.length, 6);
});
