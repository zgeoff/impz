import { expect, test } from 'bun:test';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockTrustedIssuerRecord } from '../../test-utils/identity/build-mock-trusted-issuer-record';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { writeTokenRecord } from './list-token-records';
import {
  listTrustedIssuers,
  readTrustedIssuer,
  removeTrustedIssuer,
  writeTrustedIssuer,
} from './list-trusted-issuers';
import { requireLiveCredential } from './require-live-credential';

async function setupTest() {
  const database = await createTestDatabase();

  return {
    db: database.db,
    insert: { action: 'insert' } as const,
    pickInsert: () => ({ action: 'insert' }) as const,
  };
}

test('#writeTrustedIssuer then #listTrustedIssuers reads the rows back, sorted by name', async () => {
  const ctx = await setupTest();

  const cobalt = buildMockTrustedIssuerRecord({ name: 'cobalt' });
  const amber = buildMockTrustedIssuerRecord({ name: 'amber' });

  await writeTrustedIssuer(ctx.db, cobalt, ctx.pickInsert);
  await writeTrustedIssuer(ctx.db, amber, ctx.pickInsert);

  const rows = await listTrustedIssuers(ctx.db);

  expect(rows).toStrictEqual([amber, cobalt]);
});

test('#writeTrustedIssuer writes nothing for a choice other than insert', async () => {
  const ctx = await setupTest();

  const choice = await writeTrustedIssuer(ctx.db, buildMockTrustedIssuerRecord(), () => ({
    action: 'conflict' as const,
  }));

  const rows = await listTrustedIssuers(ctx.db);

  expect({ choice, rows }).toStrictEqual({ choice: { action: 'conflict' }, rows: [] });
});

test('#writeTrustedIssuer hands the stored rows to the choice', async () => {
  const ctx = await setupTest();

  await writeTrustedIssuer(
    ctx.db,
    buildMockTrustedIssuerRecord({ name: 'cobalt' }),
    ctx.pickInsert,
  );

  const seen: string[][] = [];

  await writeTrustedIssuer(ctx.db, buildMockTrustedIssuerRecord({ name: 'amber' }), (stored) => {
    seen.push(stored.map((record) => record.name));

    return ctx.insert;
  });

  expect(seen).toStrictEqual([['cobalt']]);
});

test.each([
  ['text that is not JSON', '[{"kty"'],
  ['an empty list', '[]'],
  ['a key of the wrong shape', '[{"kty":"RSA"}]'],
])('#listTrustedIssuers leaves out a row whose keys are %s', async (_label, stored) => {
  const ctx = await setupTest();

  const good = buildMockTrustedIssuerRecord({ name: 'good' });

  await writeTrustedIssuer(ctx.db, buildMockTrustedIssuerRecord({ name: 'bad' }), ctx.pickInsert);
  await writeTrustedIssuer(ctx.db, good, ctx.pickInsert);
  await runSql(ctx.db, 'UPDATE trusted_issuers SET keys = ? WHERE name = ?', [stored, 'bad']);

  const rows = await listTrustedIssuers(ctx.db);

  const again = writeTrustedIssuer(
    ctx.db,
    buildMockTrustedIssuerRecord({ name: 'bad' }),
    (present) => ({ action: present.some((row) => row.name === 'bad') ? 'present' : 'insert' }),
  );

  expect({ rows, again: await again }).toStrictEqual({
    rows: [good],
    again: { action: 'present' },
  });
});

test('#writeTrustedIssuer refuses a caller whose token row is gone, and writes nothing', async () => {
  const ctx = await setupTest();

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const writing = writeTrustedIssuer(
    ctx.db,
    buildMockTrustedIssuerRecord(),
    ctx.pickInsert,
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(writing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([writing]);

  const rows = await listTrustedIssuers(ctx.db);

  expect(rows).toStrictEqual([]);
});

test('#writeTrustedIssuer reads the caller first in the transaction that writes the row', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await writeTrustedIssuer(
    ctx.db,
    buildMockTrustedIssuerRecord(),
    ctx.pickInsert,
    (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('trusted_issuers').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/v),
  ]);
});

test('#removeTrustedIssuer removes the named row only, and answers its issuer', async () => {
  const ctx = await setupTest();

  const kept = buildMockTrustedIssuerRecord({ name: 'amber' });
  const removedRecord = buildMockTrustedIssuerRecord({ name: 'cobalt' });

  await writeTrustedIssuer(ctx.db, removedRecord, ctx.pickInsert);
  await writeTrustedIssuer(ctx.db, kept, ctx.pickInsert);

  const removed = await removeTrustedIssuer(ctx.db, 'cobalt');
  const again = await removeTrustedIssuer(ctx.db, 'cobalt');
  const rows = await listTrustedIssuers(ctx.db);

  expect({ removed, again, rows }).toStrictEqual({
    removed: removedRecord.issuer,
    again: null,
    rows: [kept],
  });
});

test('#removeTrustedIssuer refuses a caller whose token row is gone, and removes nothing', async () => {
  const ctx = await setupTest();

  const row = buildMockTrustedIssuerRecord({ name: 'cobalt' });

  await writeTrustedIssuer(ctx.db, row, ctx.pickInsert);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = removeTrustedIssuer(ctx.db, 'cobalt', (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  await Promise.allSettled([removing]);

  const rows = await listTrustedIssuers(ctx.db);

  expect(rows).toStrictEqual([row]);
});

test('#removeTrustedIssuer reads the caller first in the transaction that removes the row', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  await writeTrustedIssuer(
    ctx.db,
    buildMockTrustedIssuerRecord({ name: 'cobalt' }),
    ctx.pickInsert,
  );

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await removeTrustedIssuer(ctx.db, 'cobalt', (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('trusted_issuers').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/v),
  ]);
});

test('#readTrustedIssuer reads the row of an issuer, and null for an issuer with none', async () => {
  const ctx = await setupTest();

  const cobalt = buildMockTrustedIssuerRecord({ name: 'cobalt' });

  await writeTrustedIssuer(ctx.db, cobalt, ctx.pickInsert);

  const found = await readTrustedIssuer(ctx.db, cobalt.issuer);
  const missing = await readTrustedIssuer(ctx.db, 'host:ffffffffffffffffffffffffffffffff');

  expect({ found, missing }).toStrictEqual({ found: cobalt, missing: null });
});
