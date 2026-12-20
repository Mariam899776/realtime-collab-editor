// The tables the shared store and the owner page both use. Creating them is
// idempotent, so every process can run it on its first use.
export const SCHEMA = [
  `create table if not exists room_ops (
     seq bigserial primary key,
     room_id text not null,
     op_key text not null,
     op jsonb not null,
     created_at timestamptz not null default now(),
     unique (room_id, op_key)
   )`,
  `create index if not exists room_ops_room_seq on room_ops (room_id, seq)`,
  `create table if not exists collab_admin (
     id integer primary key default 1 check (id = 1),
     salt text not null,
     hash text not null,
     set_at timestamptz not null default now()
   )`
];
