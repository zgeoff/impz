import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { readSecret } from '../../platform/db/create-checked-grant';
import { loadTokenStore } from '../../services/access/auth/token-store';
import {
  listTokenSshKeyRecords,
  writeTokenRecord,
} from '../../services/access/storage/list-token-records';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockTokenSshKeyRecord } from '../../test-utils/identity/build-mock-token-ssh-key-record';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { createRestoredAccess } from './create-restored-access';
import { readAccessParts } from './read-access-parts';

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

  return { db: host.db, tokens, source };
}

test('it writes the backup’s secrets and tokens, each secret with its generation and value file', async () => {
  const ctx = await setupTest();

  const secret = await seedSecret(ctx.source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  invariant(secret);

  await writeTokenRecord(
    ctx.source.db,
    buildMockTokenRecord({
      name: 'agent',
      scope: 'manage',
      imps: ['dev'],
      grantable: [{ name: 'gh', generation: secret.generation }],
    }),
    [],
  );

  const parts = await readAccessParts(ctx.source.db);
  const result = await createRestoredAccess(ctx.db, ctx.tokens, parts);
  const restored = await readSecret(ctx.db, 'gh');

  expect(result).toStrictEqual({ tokens: ['agent'], secrets: ['gh'], skipped: [] });
  expect(restored).toStrictEqual(secret);
});

test('it keeps this host’s own secret under a name the backup has', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx.source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh.here' });

  const parts = await readAccessParts(ctx.source.db);
  const result = await createRestoredAccess(ctx.db, ctx.tokens, parts);
  const kept = await readSecret(ctx.db, 'gh');

  expect(result.secrets).toStrictEqual([]);
  expect(kept?.valueFile).toBe('gh.here');
});

test('it leaves out a secret whose value file names a path outside the secrets directory', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx.source, { name: 'gh', kind: 'static', rules: [], valueFile: '../token' });

  await seedSecret(ctx.source, {
    name: 'npm',
    kind: 'static',
    rules: [],
    valueFile: 'npm.0123456789abcdef',
  });

  const parts = await readAccessParts(ctx.source.db);
  const result = await createRestoredAccess(ctx.db, ctx.tokens, parts);
  const found = await readSecret(ctx.db, 'gh');

  expect(result).toStrictEqual({
    tokens: [],
    secrets: ['npm'],
    skipped: [{ name: 'gh', reason: 'secret gh: its value file is not a name impd gives' }],
  });

  expect(found).toBeUndefined();
});

test('it restores a token with its grants', async () => {
  const ctx = await setupTest();

  await writeTokenRecord(
    ctx.source.db,
    buildMockTokenRecord({
      name: 'agent',
      scope: 'exec',
      imps: [],
      grants: [{ scope: 'exec', on: { projects: ['shop'] } }],
    }),
    [],
  );

  const parts = await readAccessParts(ctx.source.db);

  await createRestoredAccess(ctx.db, ctx.tokens, parts);

  expect(ctx.tokens.list().map((token) => token.grants)).toStrictEqual([
    [{ scope: 'exec', on: { projects: ['shop'] } }],
  ]);
});

test('it gives a token from before grants the grants of its scope', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord({ scope: 'exec', imps: null, grants: null });

  await writeTokenRecord(ctx.source.db, token, []);

  const parts = await readAccessParts(ctx.source.db);

  await createRestoredAccess(ctx.db, ctx.tokens, parts);

  expect(ctx.tokens.findById(token.id)?.grants).toStrictEqual([{ scope: 'exec', on: 'all' }]);
});

test('it restores a token with its SSH key', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();
  const key = buildMockTokenSshKeyRecord({ tokenId: token.id });

  await writeTokenRecord(ctx.source.db, token, [key]);

  const parts = await readAccessParts(ctx.source.db);
  const result = await createRestoredAccess(ctx.db, ctx.tokens, parts);
  const restored = await listTokenSshKeyRecords(ctx.db);

  expect({ skipped: result.skipped, restored }).toStrictEqual({ skipped: [], restored: [key] });
});

test('it refuses a part of tokens with a field it does not know, and writes no secret', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx.source, {
    name: 'npm',
    kind: 'static',
    rules: [],
    valueFile: 'npm.0123456789abcdef',
  });

  const parts = await readAccessParts(ctx.source.db);

  const restoring = createRestoredAccess(ctx.db, ctx.tokens, {
    secrets: parts.secrets,
    tokens: { files: [], value: { tokens: [], keys: [], limits: [] } },
  });

  await expect(restoring).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  const found = await readSecret(ctx.db, 'npm');

  expect(found).toBeUndefined();
});
