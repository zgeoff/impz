import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { isRefused } from '../../core/tables/refused';
import type { Json } from '../../core/tables/types';
import { openStandaloneSecretTables } from '../../impd/open-standalone-secret-tables';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { createSecretsHostPart } from './create-secrets-host-part';
import { listSecrets } from './storage/list-secrets';
import { readSecret } from './storage/read-secret';

async function setupTest() {
  const host = await createTestDatabase();
  const source = await createTestDatabase();
  const hostTables = await openStandaloneSecretTables(host.db);
  const sourceTables = await openStandaloneSecretTables(source.db);

  const part = createSecretsHostPart(hostTables);
  const sourcePart = createSecretsHostPart(sourceTables);

  const restoreValue = (value: Json) =>
    part.parse(value)?.restore(() => Promise.reject(new Error('the part has no files')));

  return {
    db: host.db,
    hostTables,
    source,
    part,
    restoreValue,

    // brings back what the source host has
    restore: async () => {
      const read = await sourceTables.transact((trx) => sourcePart.read(trx));

      invariant(!isRefused(read));

      return restoreValue(read.value);
    },
  };
}

test('it brings back a secret with its generation and its value file', async () => {
  const ctx = await setupTest();

  const secret = await seedSecret(ctx.source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  const report = await ctx.restore();
  const here = await readSecret(ctx.hostTables, 'gh');

  expect(report).toStrictEqual({ restored: ['gh'], left: [] });
  expect(here).toStrictEqual(secret);
});

test('it keeps this host’s own secret under a name the backup has', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx.source, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.0123456789abcdef',
  });

  const own = await seedSecret(ctx, {
    name: 'gh',
    kind: 'static',
    rules: [],
    valueFile: 'gh.here',
  });

  const report = await ctx.restore();
  const here = await readSecret(ctx.hostTables, 'gh');

  expect(report).toStrictEqual({ restored: [], left: [] });
  expect(here).toStrictEqual(own);
});

test('it keeps the first of two secrets of one name', async () => {
  const ctx = await setupTest();

  const secret = {
    name: 'gh',
    kind: 'static',
    rules: [],
    env: [],
    generation: 'first',
    valueFile: 'gh.0123456789abcdef',
    githubApp: null,
    oauth: null,
    createdAtMs: 1,
  };

  const report = await ctx.restoreValue([secret, { ...secret, generation: 'second' }]);
  const kept = await readSecret(ctx.hostTables, 'gh');

  expect(report).toStrictEqual({ restored: ['gh'], left: [] });
  expect(kept?.generation).toBe('first');
});

test('it leaves out a secret of a kind it does not know, and brings back the others', async () => {
  const ctx = await setupTest();

  const secret = {
    name: 'gh',
    kind: 'static',
    rules: [],
    env: [],
    generation: 'first',
    valueFile: 'gh.0123456789abcdef',
    githubApp: null,
    oauth: null,
    createdAtMs: 1,
  };

  const report = await ctx.restoreValue([
    { ...secret, name: 'later', kind: 'later-kind', valueFile: 'later' },
    secret,
  ]);

  const here = await listSecrets(ctx.hostTables);

  expect({ report, names: here.map((each) => each.name) }).toStrictEqual({
    report: {
      restored: ['gh'],
      left: [
        {
          what: 'later',
          why: "secret later: this impd can't read it, as when a newer impd wrote it; make it again, or upgrade this host and restore again",
        },
      ],
    },
    names: ['gh'],
  });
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

  const report = await ctx.restore();
  const here = await readSecret(ctx.hostTables, 'gh');

  expect(report).toStrictEqual({
    restored: ['npm'],
    left: [{ what: 'gh', why: 'secret gh: its value file is not a name impd gives' }],
  });

  expect(here).toBeUndefined();
});

test('#parse answers null for a secret with a field it does not know', async () => {
  const ctx = await setupTest();

  const secret = {
    name: 'gh',
    kind: 'static',
    rules: [],
    env: [],
    generation: 'first',
    valueFile: 'gh',
    githubApp: null,
    oauth: null,
    createdAtMs: 1,
  };

  expect(ctx.part.parse([{ ...secret, limit: 1 }])).toBeNull();
});
