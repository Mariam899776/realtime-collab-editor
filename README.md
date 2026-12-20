# Real-time collaborative editor (CRDT)

A text editor that lets several people write in the same document at the same moment, each
seeing the others' edits as they type. If two people write in the same place, or one of them
loses the connection and comes back, no character is lost and no character is duplicated.

It is built on a CRDT written from scratch (RGA + Lamport clocks): no library does the work
for me, and every merge rule is explained in the code and in [`docs/how-it-works.md`](docs/how-it-works.md).

Live: https://realtime-collab-editor-one.vercel.app

![The live site](docs/screenshot.jpg)

## Tech stack

| Layer | Technology |
|---|---|
| Server | Node.js 20 + `ws` (WebSocket) on one HTTP server, no framework |
| Merge | RGA-style CRDT: every character has a stable ID, and every insert says "after this character" |
| Ordering | A Lamport clock per replica + the replica name as tie-breaker |
| Frontend | Plain JavaScript (ES modules), no build step, one file + the CRDT shared by browser and server |
| Storage | Postgres (`room_ops`, one row per operation) as the durable log; Redis for cross-instance fan-out and presence; in-memory locally and in the tests |
| Tests | `node:test` — 27 tests (unit + 200 random scenarios + WebSocket integration + store + owner page) |
| Hosting | Vercel (Hobby plan, no cost): static files from `public/`, the WebSocket from `api/ws.js`, the owner page from `api/admin` |

## How it resolves conflicts

A character in the document is not "position 12", it has an identity:

```js
{ t: "ins", id: [12, "mariam"], after: [7, "seed"], ch: "l" }
```

"Put my character after the character named `[7, "seed"]`". That sentence stays true no matter
where anyone else typed in the meantime, because a character's place is computed from the
identity of the character before it, not from a number.

When two people write after the same character:

- The higher ID sits first (the counter, and if those are equal, the replica name).
- Every device computes that rule the same way, so everyone reaches the same result without
  asking anyone.
- Both edits survive. Neither overwrites the other.

The full explanation with a worked example on a single word: [`docs/how-it-works.md`](docs/how-it-works.md).

## Features

- **Simultaneous typing**: several people in the same document, and every edit reaches the others at once.
- **Nothing gets lost**: every character has a stable ID, and an insert hangs off the character before it, not off a position number.
- **Works offline**: if the connection drops, edits queue locally and are sent when it returns, then merged.
- **Convergence proven, not claimed**: every replica hashes its text and reports it to the server, and the screen says "all replicas agree" when every hash matches. If anything drifts, the numbers differ and the badge stays on "syncing".
- **Duplicate operations are harmless**: the same operation arriving twice is ignored on the server and in the client.
- **Rooms**: each document is its own room (`?doc=name`), and the people inside it are listed with where their cursor is.
- **Deleted characters stay as tombstones**, so inserts that were anchored to them still resolve.

## Running it

```bash
npm install
npm start          # http://localhost:3000
```

Open the same link in a second tab (or `?doc=test` in both) and type at the same time.
To try offline mode, turn the network off, type, then turn it back on.

Environment variables:

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Server port | 3000 |
| `DATABASE_URL` | Postgres connection string for the operation log | in-memory store |
| `REDIS_URL` / `COLLAB_REDIS_URL` | Redis for cross-instance fan-out and presence | in-memory store |
| `ADMIN_PASSWORD` | Password for the owner page at `/admin` | owner page closed until set |
| `ADMIN_SETUP_TOKEN` | One-time value needed to set the first owner password | — |
| `SESSION_SECRET` | Signs the owner page session cookie | random |

## Deploying

The project runs on Vercel with almost no configuration:

- `public/` is served as static files, and `index.html` is the page.
- `api/ws.js` is a Vercel Function that returns an `http.Server` carrying a `WebSocketServer`, and Vercel upgrades the connection on `/api/ws`. Locally the same room logic runs in `server/node.mjs`, which calls `listen()`.
- `api/admin/[...slug].js` serves the owner page API, and `/admin` is the page itself.
- `vercel.json` sets the function's `maxDuration`, and the client reconnects and resends its operations when the connection closes.

To run it on any other host, there is a `Dockerfile`:

```bash
docker build -t collab-editor .
docker run -p 3000:3000 collab-editor
```

## Tests

```bash
npm test
```

- `test/crdt.test.mjs` — the merge rules: insert and delete, two inserts in the same place, an
  operation arriving before the character it depends on, a duplicate operation, a delete before
  the insert.
- `test/convergence.test.mjs` — 200 random scenarios with 3 replicas: concurrent edits arriving
  in a different order for each one, and the result has to be one text in the end. It also covers
  two replicas going offline and then merging.
- `test/server.test.mjs` — real WebSocket integration: two clients typing at once, and one
  disconnecting, coming back and finding its work there.
- `test/merge.test.mjs`, `test/store.test.mjs`, `test/admin.test.mjs` — merge helpers, the three
  store backends, and the owner page API.

## Benchmark

The harness lives in `bench/bench.mjs` and runs the real server with N real WebSocket clients:

```bash
node bench/bench.mjs --clients 25 --edits 200
```

Result of the last run (local, loopback):

| Scenario | Operations | Convergence | Edit round-trip p50/p95 |
|---|---|---|---|
| 25 clients typing as fast as they can | 5,000 | 954 ms from the first edit, 870 ms after the last | 520 / 661 ms |
| 20 clients typing 20 characters/second | 1,000 | 214 ms after the last edit | 1.0 / 8.6 ms |

In both cases the final text is exactly 5,000 and 1,000 characters as expected, and every
replica has the same hash. Details and how to reproduce the numbers: [`docs/benchmark.md`](docs/benchmark.md).

## Project layout

```
shared/
  crdt.mjs          the heart of the project: RGA + Lamport clock + tombstones + pending buffer
                    (the same file runs in the browser and on the server)
server/
  core.mjs          rooms: the operation log, de-duplication, broadcasting edits, replica state
  store.mjs         where the log lives: memory locally, Postgres and Redis in production
  schema.mjs        the Postgres tables the store and the owner page use
  node.mjs          HTTP + WebSocket + serving the static files
api/
  ws.js             the Vercel function that carries the WebSocket
  admin/            the owner page API: rooms, room text, clearing a room, password change
public/
  index.html        the page
  admin.html        the owner page at /admin
  app.js            connecting, turning typing into operations, resending after offline
  style.css         the design
test/               unit + random convergence + integration + store + owner page
bench/              measuring convergence under load
docs/               how the merge works + benchmark results + a screenshot
```

## Points worth discussing in an interview

- **Why CRDT and not Operational Transformation?** With OT a central server has to transform every
  operation against the ones that happened at the same time, and that transformation gets
  complicated quickly. With a CRDT each replica can merge on its own without coordination, which
  is why offline support is inherent rather than bolted on.
- **Ordering**: a Lamport clock — the counter always rises above the highest value the replica has
  seen, so a child is always greater than its parent, which is what lets the RGA insert algorithm
  stop in the right place.
- **Tombstones**: a delete does not remove the character from the list, it marks it deleted, so any
  insert anchored to it still knows where it belongs.
- **Pending buffer**: an operation that arrives before the character it depends on is kept rather
  than dropped, and is placed as soon as that character arrives.
- **Proving convergence**: the badge in the interface compares the text hash on every replica, so
  you can see the agreement instead of taking my word for it.
- **Performance**: in the first benchmark the server sent the roster on every keystroke, so the
  round trip was 2 seconds. After it was throttled to every 50 ms the whole load dropped and
  convergence went to 954 ms instead of 3240. The numbers in the README are from after that change.
- **Broadcast to everyone including the sender**: the client receives its own operation back as
  confirmation that the server stored it, and applying it again changes nothing.

## Limits

- **No snapshots yet**: every operation is kept in the log, so a very long document means a long
  log to replay. A real product would add periodic snapshots and compaction.
- **Cross-instance delay**: two visitors on two different instances see each other on a short poll
  of the shared log (about 700 ms), not instantly. Visitors on the same instance see each other
  immediately.
- **The connection closes after a while**: Vercel closes the function when it reaches
  `maxDuration`, and the client reconnects within a second and resends all its operations (the
  server drops duplicates), so the text stays as it was.
- **Plain text only**: no formatting (bold/links), no undo/redo, no images.
- **No sign-in for editors**: anyone with the link can type, and the name is just a label. The
  owner page at `/admin` is the only password-protected part.
- **The free instance sleeps**: the first open after an idle period takes a few seconds.
- **Benchmark limits**: the numbers come from one machine on loopback, not from the free instance.

## License

MIT
