import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrationsTo } from '../run-migrations';

test('it keeps a trusted host and its ticket from migration 066 with no URL and a stream kind', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '066_add_move_send_tickets');

  await runSql(
    db,
    `INSERT INTO trusted_issuers (issuer, kind, name, keys, created_at)
     VALUES ('host:a', 'host', 'one', '[]', 1)`,
  );

  await runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by)
     VALUES ('t1', 'aa', 'web', 1, 1, 2)`,
  );

  await runMigrationsTo(db, '067_add_host_urls_and_set_tickets');

  const hosts = await runSql(db, 'SELECT url FROM trusted_issuers');
  const tickets = await runSql(db, 'SELECT kind, set_secret FROM move_tickets');

  expect({ hosts, tickets }).toStrictEqual({
    hosts: [{ url: null }],
    tickets: [{ kind: 'stream', set_secret: null }],
  });
});

test('it refuses a ticket kind that is neither stream nor set', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '067_add_host_urls_and_set_tickets');

  const insert = runSql(
    db,
    `INSERT INTO move_tickets (id, secret_sha256, name, bytes, issued_at, stream_by, kind)
     VALUES ('t1', 'aa', 'web', 1, 1, 2, 'other')`,
  );

  await expect(insert).rejects.toThrow();
});
