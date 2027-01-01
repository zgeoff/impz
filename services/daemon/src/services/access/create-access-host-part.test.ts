import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import { CREDENTIAL_TOOLS } from '../../impd/credential-tools';
import { openStandaloneAccessTables } from '../../impd/open-standalone-access-tables';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../test-utils/services/build-mock-token-ssh-key-record';
import { loadTokenStore } from './auth/token-store';
import { createAccessHostPart } from './create-access-host-part';
import { listTokenSshKeyRecords, writeTokenRecord } from './storage/list-token-records';

async function setupTest() {
  const host = await createTestDatabase();
  const source = await createTestDatabase();
  const sourceTables = await openStandaloneAccessTables(source.db);
  const hostTables = await openStandaloneAccessTables(host.db);

  const tokens = await loadTokenStore({
    tools: CREDENTIAL_TOOLS,
    hostId: 'test',
    removeGrants: () => Promise.resolve(),
    storage: hostTables,
    rootToken: 'root-secret',
    now: Date.now,
    onRemove: () => {},
    isFileKey: () => false,
  });

  const part = createAccessHostPart(hostTables, tokens);
  const sourcePart = createAccessHostPart(sourceTables, tokens);

  return {
    tokens,
    hostTables,
    sourceTables,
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
    ctx.sourceTables,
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

  await writeTokenRecord(ctx.sourceTables, token, []);

  await ctx.restore();

  expect(ctx.tokens.findById(token.id)?.grants).toStrictEqual([{ scope: 'exec', on: 'all' }]);
});

test('it brings back a token with its SSH key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.sourceTables, token, [key]);

  const report = await ctx.restore();
  const keys = await listTokenSshKeyRecords(ctx.hostTables);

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
