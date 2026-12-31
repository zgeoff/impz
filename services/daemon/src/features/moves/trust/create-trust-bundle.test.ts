import { expect, test } from 'bun:test';
import { buildMockHostKey } from '@impz/api/test-utils/build-mock-host-key';
import invariant from 'tiny-invariant';
import { createOpenTables } from '../../../core/tables/create-open-tables';
import { createTransactions } from '../../../core/tables/create-transactions';
import { openTableCatalog } from '../../../core/tables/open-table-catalog';
import { buildRefused, isRefused } from '../../../core/tables/refused';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { GENERATED_TABLES } from '../generated-tables';
import type { Rows } from '../generated-tables';
import declarations from '../tables.json' with { type: 'json' };
import { seedTrustedKeys } from '../test-utils/seed-trusted-keys';
import { createTrustBundle } from './create-trust-bundle';

async function setupTest() {
  const testDatabase = await createTestDatabase();

  const db = testDatabase.db;
  const columns = Object.fromEntries(declarations.map((table) => [table.name, table.columns]));

  const catalog = await openTableCatalog(db, columns, []);

  const transactions = createTransactions(db);
  const self = buildMockHostKey();

  const trust = createTrustBundle({
    tables: createOpenTables(catalog, transactions)<Rows>(GENERATED_TABLES),
    transact: transactions.transact,
    readSelf: () => ({ issuer: self.kid, key: self }),
    logUnreadable: () => {},
  });

  return { trust, db, allow: () => Promise.resolve(null) };
}

test('#addIssuer writes nothing for a caller whose check is refused in its transaction', async () => {
  const ctx = await setupTest();

  const refused = buildRefused('UNAUTHORIZED', 'the token is gone');

  const added = await ctx.trust.addIssuer(
    { name: 'cobalt', key: buildMockHostKey(), url: null, isGrantsKept: false },
    () => Promise.resolve(refused),
  );

  const listed = await ctx.trust.listIssuers();

  expect({ added, listed }).toStrictEqual({ added: refused, listed: [] });
});

test('#removeIssuer removes nothing for a caller whose check is refused in its transaction', async () => {
  const ctx = await setupTest();

  const key = buildMockHostKey();
  const refused = buildRefused('UNAUTHORIZED', 'the token is gone');

  const added = await ctx.trust.addIssuer(
    { name: 'cobalt', key, url: null, isGrantsKept: false },
    ctx.allow,
  );

  invariant(!isRefused(added));

  const read = ctx.trust.readTrustEnd(key.kid);

  const removed = await ctx.trust.removeIssuer('cobalt', () => Promise.resolve(refused));
  const listed = await ctx.trust.listIssuers();

  expect({ removed, listed, isReadEnded: read.signal.aborted }).toStrictEqual({
    removed: refused,
    listed: [added],
    isReadEnded: false,
  });
});

test('#removeIssuer ends the open reads of that issuer, and no other issuer’s', async () => {
  const ctx = await setupTest();

  const cobalt = buildMockHostKey();
  const amber = buildMockHostKey();

  await ctx.trust.addIssuer(
    { name: 'cobalt', key: cobalt, url: null, isGrantsKept: false },
    ctx.allow,
  );

  await ctx.trust.addIssuer(
    { name: 'amber', key: amber, url: null, isGrantsKept: false },
    ctx.allow,
  );

  const reads = [ctx.trust.readTrustEnd(cobalt.kid), ctx.trust.readTrustEnd(amber.kid)];

  await ctx.trust.removeIssuer('cobalt', ctx.allow);

  expect(reads.map((read) => read.signal.aborted)).toStrictEqual([true, false]);
});

test.each([
  ['text that is not JSON', '[{"kty"'],
  ['an empty list', '[]'],
  ['a key of the wrong shape', '[{"kty":"RSA"}]'],
])('it trusts nobody by a row whose keys are %s', async (_label, stored) => {
  const ctx = await setupTest();

  const good = buildMockHostKey();
  const bad = buildMockHostKey();

  await ctx.trust.addIssuer({ name: 'bad', key: bad, url: null, isGrantsKept: false }, ctx.allow);

  const trusted = await ctx.trust.addIssuer(
    { name: 'good', key: good, url: null, isGrantsKept: false },
    ctx.allow,
  );

  invariant(!isRefused(trusted));

  await seedTrustedKeys(ctx, 'bad', stored);

  const listed = await ctx.trust.listIssuers();

  expect(listed).toStrictEqual([trusted]);
});
