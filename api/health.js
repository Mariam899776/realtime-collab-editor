// Tiny ops endpoint: which instance answered, and whether rooms are coming from
// Redis or from this instance's memory. Two different instance ids answering the
// same document is exactly the case the shared store exists for.
import { RedisStore, MemoryStore } from '../server/store.mjs';
import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || process.env.KV_URL || process.env.UPSTASH_REDIS_URL || '';
const INSTANCE = Math.random().toString(36).slice(2, 8);
const store = REDIS_URL ? new RedisStore(REDIS_URL, Redis) : new MemoryStore();

export default function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  res.status(200).json({ ok: true, instance: INSTANCE, store: REDIS_URL ? 'redis' : 'memory' });
}
