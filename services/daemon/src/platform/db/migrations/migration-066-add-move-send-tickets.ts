import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';
import type { NoTables } from './no-tables';

// `imp_id` has no foreign key: the record outlives the imp, and the sender still answers `ask` and
// `done` from it after the imp is removed. `imp_name` and `imp_project` keep who the imp was, for
// the audit of those answers.
export const MIGRATION_066_ADD_MOVE_SEND_TICKETS: Migration = {
  async up(db: Kysely<NoTables>) {
    await sql`
      CREATE TABLE move_send_tickets (
        "id" text not null primary key,
        "secret_sha256" text not null unique,
        "imp_id" text not null,
        "imp_name" text not null,
        "imp_project" text,
        "peer_issuer" text not null,
        "set_name" text not null,
        "phase" text not null check (phase IN ('open', 'fetched', 'accepted', 'committed')),
        "issued_at" integer not null,
        "expires_at" integer not null,
        "done_requested_at" integer,
        "done_at" integer
      )
    `.execute(db);

    await sql`CREATE INDEX move_send_tickets_imp_id ON move_send_tickets (imp_id)`.execute(db);

    await sql`
      CREATE TABLE move_send_outcomes (
        "ticket_id" text not null primary key references move_send_tickets (id),
        "outcome" text not null check (outcome IN ('moved', 'aborted')),
        "at_ms" integer not null
      )
    `.execute(db);

    await sql`
      CREATE TABLE move_send_reads (
        "ticket_id" text not null references move_send_tickets (id),
        "digest" text not null,
        primary key (ticket_id, digest)
      )
    `.execute(db);
  },
};
