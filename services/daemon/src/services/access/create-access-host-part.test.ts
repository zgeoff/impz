import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../test-utils/identity/build-mock-token-ssh-key-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { loadTokenStore } from './auth/token-store';
import { createAccessHostPart } from './create-access-host-part';
import { listTokenSshKeyRecords, writeTokenRecord } from './storage/list-token-records';
import { resolveAccessTables } from './storage/resolve-access-tables';

async function setupTest() {
  const host = await createTestDatabase();
  const source = await createTestDatabase();

  const tokens = await loadTokenStore({
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    db: host.db,
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: () => {},
    isFileKey: () => false,
  });

  const sourceTables = await resolveAccessTables(source.db);
  const hostTables = await resolveAccessTables(host.db);

  const part = createAccessHostPart(hostTables, tokens);
  const sourcePart = createAccessHostPart(sourceTables, tokens);

  return {
    db: host.db,
    tokens,
    source: source.db,
    part,

    // brings back what the source host has
    restore: async () => {
      const read = await sourceTables.transact((trx) => sourcePart.read(trx));

      invariant(!isRefused(read));

      return part
        .parse(read.value)
        ?.restore(() => Promise.reject(new Error('the part has no files')));
    },
  };
}

test('it brings back a token with its grants', async () => {
  const ctx = await setupTest();

  await writeTokenRecord(
    ctx.source,
    buildMockTokenRecord({
      name: 'agent',
      scope: 'exec',
      imps: [],
      grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    }),
    [],
  );

  const report = await ctx.restore();

  expect(report).toStrictEqual({ restored: ['agent'], left: [] });

  expect(ctx.tokens.list().map((token) => token.grants)).toStrictEqual([
    [{ scope: 'exec', on: { projects: ['shop'] } }],
  ]);
});

test('it gives a token from before grants the grants of its scope', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ scope: 'exec', imps: null, grants: null });

  await writeTokenRecord(ctx.source, token, []);

  await ctx.restore();

  expect(ctx.tokens.findById(token.id)?.grants).toStrictEqual([{ scope: 'exec', on: 'all' }]);
});

test('it brings back a token with its SSH key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.source, token, [key]);

  const report = await ctx.restore();
  const keys = await listTokenSshKeyRecords(ctx.db);

  expect(report).toStrictEqual({ restored: [token.name], left: [] });
  expect(keys).toStrictEqual([key]);
});

test('#parse answers null for a token with an empty list of grants', async () => {
  const ctx = await setupTest();

  const { createdAt, ...token } = buildMockTokenRecord();
  const saved = { ...token, grantable: [], grants: [], createdAtMs: createdAt.getTime() };

  expect(ctx.part.parse({ tokens: [saved], keys: [] })).toBeNull();
});

test('#parse answers null for a field it does not know', async () => {
  const ctx = await setupTest();

  expect(ctx.part.parse({ tokens: [], keys: [], limits: [] })).toBeNull();
});
