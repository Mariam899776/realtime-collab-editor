// Rooms live outside the function instance.
//
// Why one interface with two backends: locally and in the tests there is one
// process, so memory is enough. In production two visitors can be served by two
// different instances, so the state has to live somewhere both can reach. Same
// three operations (append, read the log, subscribe), two implementations. Vercel can serve two visitors from
// two different instances, and memory inside one instance cannot help the other,
// so the operation log and the "something changed" signal both live in Redis.
// Locally (and in the tests) the same interface runs in memory.

export class MemoryStore {
  constructor() {
    this.logs = new Map();
    this.seen = new Set();
    this.handlers = new Map();
  }

  async append(roomId, op) {
    const key = `${roomId}:${op.t}:${op.id[0]}@${op.id[1]}`;
    if (this.seen.has(key)) return null;
    this.seen.add(key);
    const log = this.logs.get(roomId) || [];
    log.push(op);
    this.logs.set(roomId, log);
    const seq = log.length;
    this._publish(roomId, { seq, op });
    return seq;
  }

  async log(roomId) {
    return (this.logs.get(roomId) || []).slice();
  }

  subscribe(roomId, handler) {
    if (!this.handlers.has(roomId)) this.handlers.set(roomId, new Set());
    this.handlers.get(roomId).add(handler);
  }

  unsubscribe(roomId, handler) {
    const set = this.handlers.get(roomId);
    if (set) set.delete(handler);
  }

  async publish(roomId, message) {
    this._publish(roomId, message);
  }

  _publish(roomId, message) {
    const set = this.handlers.get(roomId);
    if (!set) return;
    for (const handler of set) handler(message);
  }

  async close() {}
}

export class RedisStore {
  constructor(url, RedisCtor) {
    // Every command is bounded: without commandTimeout a client stuck retrying an
    // unreachable host leaves commands queued forever, and the room never opens.
    const options = {
      lazyConnect: false,
      connectTimeout: 2000,
      commandTimeout: 2500,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      retryStrategy: (times) => (times > 2 ? null : 200),
    };
    this.cmd = new RedisCtor(url, options);
    this.sub = new RedisCtor(url, options);
    this.handlers = new Map();
    this.sub.on('message', (channel, payload) => {
      const roomId = channel.slice('room:'.length);
      const set = this.handlers.get(roomId);
      if (!set) return;
      let message;
      try {
        message = JSON.parse(payload);
      } catch {
        return;
      }
      for (const handler of set) handler(message);
    });
  }

  async append(roomId, op) {
    // SADD is the duplicate check: the same operation can arrive twice after a
    // reconnect, and the log should hold it once.
    const key = op.t === 'ins' ? `i${op.id[0]}@${op.id[1]}` : `d${op.id[0]}@${op.id[1]}`;
    const added = await this.cmd.sadd(`room:${roomId}:seen`, key);
    if (!added) return null;
    const seq = await this.cmd.rpush(`room:${roomId}:ops`, JSON.stringify(op));
    // A demo room is not a database: a day of silence and it can go. Without a
    // TTL an abandoned room would sit in the free tier's storage forever.
    await this.cmd.expire(`room:${roomId}:ops`, 60 * 60 * 24);
    await this.cmd.expire(`room:${roomId}:seen`, 60 * 60 * 24);
    await this.cmd.publish(`room:${roomId}`, JSON.stringify({ seq, op }));
    return seq;
  }

  async log(roomId) {
    const rows = await this.cmd.lrange(`room:${roomId}:ops`, 0, -1);
    return rows.map((row) => JSON.parse(row));
  }

  async publish(roomId, message) {
    await this.cmd.publish(`room:${roomId}`, JSON.stringify(message));
  }

  subscribe(roomId, handler) {
    if (!this.handlers.has(roomId)) {
      this.handlers.set(roomId, new Set());
      this.sub.subscribe(`room:${roomId}`);
    }
    this.handlers.get(roomId).add(handler);
  }

  unsubscribe(roomId, handler) {
    const set = this.handlers.get(roomId);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) {
      this.handlers.delete(roomId);
      this.sub.unsubscribe(`room:${roomId}`);
    }
  }

  async close() {
    await this.sub.quit().catch(() => {});
    await this.cmd.quit().catch(() => {});
  }
}

// Postgres keeps the operation log for every room, so a document survives a restart,
// a redeploy and a visitor landing on a different instance. It is the durable store:
// the log is the source of truth, and an instance that opens a room rebuilds it from
// here. Live fan-out inside one instance is instant; between two instances it is a
// short poll, because Postgres has no broadcast and the free tier has no Redis.
export class PgStore {
  // `schema` lets the tests keep their rows in their own schema; production leaves it
  // empty and uses the default one. Neon's pooled endpoint rejects a search_path in the
  // startup packet, so the table name is qualified instead.
  constructor(pool, { pollMs = 700, schema = '' } = {}) {
    this.pool = pool;
    this.pollMs = pollMs;
    this.table = schema ? `${schema}.room_ops` : 'room_ops';
    this.handlers = new Map();
    this.timers = new Map();
    this.maxSeq = new Map();
  }

  async ready() {
    const { SCHEMA } = await import('./schema.mjs');
    if (this.table.includes('.')) {
      await this.pool.query('create schema if not exists ' + this.table.split('.')[0]);
    }
    for (const sql of SCHEMA) {
      await this.pool.query(this.table.includes('.') ? sql.replace(/\broom_ops\b/g, this.table) : sql);
    }
  }

  async append(roomId, op) {
    const key = op.t === 'ins' ? `i${op.id[0]}@${op.id[1]}` : `d${op.id[0]}@${op.id[1]}`;
    const result = await this.pool.query(
      `insert into ${this.table} (room_id, op_key, op) values ($1, $2, $3)
       on conflict (room_id, op_key) do nothing
       returning seq`,
      [roomId, key, JSON.stringify(op)]
    );
    if (!result.rowCount) return null;
    const seq = Number(result.rows[0].seq);
    if (!this.maxSeq.has(roomId) || this.maxSeq.get(roomId) < seq) this.maxSeq.set(roomId, seq);
    this._publish(roomId, { seq, op });
    return seq;
  }

  async log(roomId) {
    const result = await this.pool.query(
      'select seq, op from ' + this.table + ' where room_id = $1 order by seq asc',
      [roomId]
    );
    if (result.rowCount) this.maxSeq.set(roomId, Number(result.rows[result.rowCount - 1].seq));
    return result.rows.map((row) => row.op);
  }

  // Anything written by another instance arrives on the next poll. Local writes are
  // published straight away and their sequence numbers are remembered, so the poll
  // never sends the same operation to the same handler twice.
  subscribe(roomId, handler) {
    if (!this.handlers.has(roomId)) this.handlers.set(roomId, new Set());
    this.handlers.get(roomId).add(handler);
    if (!this.timers.has(roomId)) {
      const timer = setInterval(() => { void this._poll(roomId); }, this.pollMs);
      if (timer.unref) timer.unref();
      this.timers.set(roomId, timer);
    }
  }

  unsubscribe(roomId, handler) {
    const set = this.handlers.get(roomId);
    if (set) set.delete(handler);
    if (set && set.size === 0) {
      this.handlers.delete(roomId);
      const timer = this.timers.get(roomId);
      if (timer) clearInterval(timer);
      this.timers.delete(roomId);
    }
  }

  async publish(roomId, message) {
    this._publish(roomId, message);
  }

  _publish(roomId, message) {
    const set = this.handlers.get(roomId);
    if (!set) return;
    for (const handler of set) handler(message);
  }

  async _poll(roomId) {
    const since = this.maxSeq.get(roomId) || 0;
    try {
      const result = await this.pool.query(
        'select seq, op from ' + this.table + ' where room_id = $1 and seq > $2 order by seq asc limit 200',
        [roomId, since]
      );
      for (const row of result.rows) {
        const seq = Number(row.seq);
        this.maxSeq.set(roomId, seq);
        this._publish(roomId, { seq, op: row.op });
      }
    } catch (error) {
      console.error('store poll failed:', error && error.message ? error.message : error);
    }
  }

  async close() {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
}
