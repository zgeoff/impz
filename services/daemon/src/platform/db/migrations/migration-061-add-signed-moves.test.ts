import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it adds the peer columns to the tickets and sends of a database from before it', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '060_add_trusted_issuers');
  await runMigrationsTo(db, '061_add_signed_moves');

  const tickets = await runSql(db, `SELECT name FROM pragma_table_info('move_tickets')`);
  const sends = await runSql(db, `SELECT name FROM pragma_table_info('move_sends')`);

  expect({
    peerIssuerOnTickets: tickets.some((row) => JSON.stringify(row).includes('peer_issuer')),
    projectOnTickets: tickets.some((row) => JSON.stringify(row).includes('"project"')),
    peerIssuerOnSends: sends.some((row) => JSON.stringify(row).includes('peer_issuer')),
  }).toStrictEqual({ peerIssuerOnTickets: true, projectOnTickets: true, peerIssuerOnSends: true });
});

test('it keeps a nonce to one row for each issuer', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const insert = 'INSERT INTO peer_nonces (issuer, nonce, expires_at) VALUES (?, ?, 1)';

  await runSql(db, insert, ['host:a', 'n1']);
  await runSql(db, insert, ['host:b', 'n1']);

  await expect(runSql(db, insert, ['host:a', 'n1'])).rejects.toThrow();
});

test('it removes the trust of each issuer that shares a key, and keeps the rest', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '060_add_trusted_issuers');

  const insert =
    'INSERT INTO trusted_issuers (issuer, kind, name, keys, created_at) VALUES (?, ?, ?, ?, 1)';

  await runSql(db, insert, ['host:a', 'host', 'one', '[{"x":"shared"}]']);
  await runSql(db, insert, ['host:b', 'host', 'two', '[{"x":"shared"}]']);
  await runSql(db, insert, ['host:c', 'host', 'three', '[{"x":"own"}]']);
  await runMigrations(db);

  const left = await runSql(db, 'SELECT issuer FROM trusted_issuers');

  expect(left).toStrictEqual([{ issuer: 'host:c' }]);
});
