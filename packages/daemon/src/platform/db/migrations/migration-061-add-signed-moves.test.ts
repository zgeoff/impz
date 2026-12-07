import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it adds the peer columns to the tickets and sends of a database from before it', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '060_add_trusted_issuers');
  await runMigrations(db);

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

  expect(runSql(db, insert, ['host:a', 'n1'])).rejects.toThrow();
});
