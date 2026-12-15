# Benchmark

The harness in `bench/bench.mjs` starts the real server, opens N real WebSocket clients,
and has every client type into the same document at the same time. It then waits until
every replica's text hash matches the server's, and reports how long that took.

Run it yourself:

```bash
npm install
node bench/bench.mjs --clients 25 --edits 200                 # every client types as fast as it can
node bench/bench.mjs --clients 20 --edits 50 --rate 20        # every client types 20 characters per second
```

## Results (Node 22, local loopback, single process)

### Burst: 25 clients typing as fast as possible

| | |
| --- | --- |
| Clients | 25 |
| Inserts per client | 200 |
| Total operations | 5,000 |
| Final document length | 5,000 characters (as expected) |
| All replicas identical | yes (hash `4f817428`) |
| Time from first edit to full convergence | 954 ms |
| Settle time after the last edit | 870 ms |
| Throughput | 5,240 operations/s |
| Echo latency p50 / p95 | 520 ms / 661 ms |

This is a firehose, not human typing: 25 clients push 5,000 operations in a few
milliseconds, so every operation waits behind the queue. The number that matters is that
the whole thing converges in under a second with no lost or duplicated edits.

### Paced: 20 clients typing 20 characters per second

| | |
| --- | --- |
| Clients | 20 |
| Inserts per client | 50 (paced at 20/s) |
| Total operations | 1,000 |
| Final document length | 1,000 characters (as expected) |
| All replicas identical | yes |
| Settle time after the last edit | 214 ms |
| Echo latency p50 / p95 | 1.0 ms / 8.6 ms |

At a typing pace, the round trip for an edit is about a millisecond on loopback.

## Notes

- Both runs assert the final length equals clients × inserts, so a lost or duplicated
  operation fails the run instead of being reported as a success.
- Numbers are from a local machine on loopback, not from the deployed instance. The
  deployed demo runs on a free instance with a fraction of the CPU; it is there to be
  clicked, not to be benchmarked.
