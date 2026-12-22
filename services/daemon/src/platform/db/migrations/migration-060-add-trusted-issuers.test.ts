import { expect, test } from 'bun:test';
import { createUnmigratedDatabase } from '../../../test-utils/platform/create-unmigrated-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import { listTrustedIssuers } from '../list-trusted-issuers';
import { runMigrations, runMigrationsTo } from '../run-migrations';

test('it adds an empty table of trusted issuers to a database from before it', async () => {
  const db = createUnmigratedDatabase();

  await runMigrationsTo(db, '059_add_token_grants');
  await runMigrations(db);

  const rows = await listTrustedIssuers(db);

  expect(rows).toStrictEqual([]);
});

test('it keeps a name and an issuer to one row each', async () => {
  const db = createUnmigratedDatabase();

  await runMigrations(db);

  const insert = `INSERT INTO trusted_issuers (issuer, kind, name, keys, created_at) VALUES (?, 'host', ?, '[]', 1)`;

  await runSql(db, insert, ['host:a', 'cobalt']);

  await expect(runSql(db, insert, ['host:b', 'cobalt'])).rejects.toThrow();
  await expect(runSql(db, insert, ['host:a', 'copper'])).rejects.toThrow();
});
