# How conflict resolution works here

**بالعربي في سطرين:** كل حرف في المستند له رقم هوية ثابت، ومحدش بيقول "حطّي حرفك في
المكان رقم ١٢"، كل واحد بيقول "حطّ حرفي بعد الحرف ده بالظبط". لما اتنين يكتبوا في نفس
المكان، الترتيب بيتحدد بقاعدة واحدة كل الأجهزة بتحسبها بنفس النتيجة، فمفيش تعديل بيضيع
ومفيش تعديل بيتكرر.

## The problem with positions

A normal text editor thinks in positions. "Insert `x` at index 5", "delete index 9".
That works when one person is typing. With two people it breaks immediately: while your
edit is travelling to me, I type something and every position after my edit shifts by
one. Your "index 5" now lands in the wrong place, or on top of a character I just wrote.

The fix is to stop talking about positions and start talking about identities.

## Every character gets an ID

When you type a character, it gets a permanent ID: a counter plus the name of the
replica that created it.

```
[12, "mariam"]   <- the 12th thing Mariam's replica ever created
[13, "mariam"]
[12, "omar"]     <- Omar's replica has its own counter
```

The counter only ever goes up, and it always goes above the highest counter that
replica has seen. That is a Lamport clock, and it gives every ID a stable order that
every machine agrees on without asking anybody.

An insert operation carries the ID of the new character and the ID of the character it
sits **after**:

```js
{ t: "ins", id: [12, "mariam"], after: [7, "seed"], ch: "l" }
```

"Put my `l` right after the character with ID `[7, "seed"]`." That sentence stays true
no matter how many other people have typed in the meantime.

## Two people editing the same word

Start with the word `helo`, where `e` has ID `[7, "seed"]`. Both people put their caret
after the `e` at the same moment.

| Who | Operation | What they see locally |
| --- | --- | --- |
| Mariam | `{ ins, id: [12, "mariam"], after: [7,"seed"], ch: "l" }` | `hello` |
| Omar | `{ ins, id: [12, "omar"], after: [7,"seed"], ch: "l" }` | `hello` |

Both edits point at the same anchor, so the only question is which one goes first. The
rule: the higher ID goes first, and when the counters are equal, the higher replica name
wins. `[12, "omar"]` is higher than `[12, "mariam"]`, so Omar's `l` goes first. Both
replicas end up with:

```
h e l l l o
```

Same text, same order, on both machines, without either machine asking the other one
for permission. Nothing was overwritten: the word is now `helllo` because both people
really did type an `l`. That is the honest outcome, and it is the same on both sides.

With different letters it is easier to see:

```
Mariam types "l" -> hello     Omar types "x" -> hexlo
merged: helxlo  (both letters are there, order decided by the ID rule)
```

## Why the order is always the same

Every replica applies the same rule with the same IDs, so the rule cannot produce two
different answers. When a character arrives whose anchor has not arrived yet, it is held
in a pending list instead of being dropped, and placed as soon as its anchor shows up.
That is why an operation that arrives late, twice, or in a completely different order
still ends in the same place.

## Deleting

A delete is not "remove position 9", it is "mark the character with this ID as deleted".
The character stays in the list as a tombstone, invisible but still there, so an insert
that was anchored to it still knows where it belongs. Without tombstones, deleting a
letter would break every edit that was queued behind it.

## Offline

Going offline changes nothing about the model. Your replica keeps making operations with
its own IDs, they queue up in a local outbox, and when the connection returns they are
sent. The server drops duplicates, and everybody merges the rest with the same rules.
The document is not "restored from the server", it is merged, so work done offline is
not lost.

## Why the app shows a hash

Every replica hashes its text and reports the hash to the server. When all hashes match,
the app says "all replicas agree". That is a real check on the actual text, not a
promise: if any replica ever drifted, the hashes would differ and the badge would say
"syncing" forever.

## What this is not

- It is not a full Yjs/Automerge replacement: no rich text, no formatting, no undo
  manager, no awareness protocol beyond cursors.
- The operation log lives in memory on the server. Restarting the server loses the
  document (a real product would snapshot it to a database).
- Character order is settled, but the same two people typing the same letter in the same
  place still produces two letters. That is correct, not a bug: both people typed.
