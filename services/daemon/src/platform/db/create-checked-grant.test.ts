import { expect, onTestFinished, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { requireLiveCredential } from '../../services/access/auth/require-live-credential';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import {
  createCheckedGrant,
  removeCheckedGrant,
} from '../../test-utils/platform/create-checked-grant';
import {
  listGrantNames,
  listGrantedRules,
  readSecret,
  readSecretGeneration,
  removeSecret,
  upsertSecret,
} from './create-checked-grant';
import { readImpByName } from './list-imps';
import { withImpTransaction } from './with-imp-transaction';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  return harness;
}

test('it makes exactly one of two clashing grants made at once, and refuses the other', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  const results = await Promise.allSettled([
    ctx.client.grants.add({ name: 'dev', secret: 'gh' }),
    ctx.client.grants.add({ name: 'dev', secret: 'gh-api' }),
  ]);

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const granted = await listGrantedRules(ctx.db, dev.id);

  const hosts = granted.map((each) => each.rule.host);

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  expect(results).toIncludeSameMembers([
    { status: 'fulfilled', value: {} },
    { status: 'rejected', reason: expect.toContainEntry(['code', 'CONFLICT']) },
  ]);

  expect(left).toStrictEqual([expect.toBeOneOf(['gh', 'gh-api'])]);
  expect(new Set(hosts).size).toBe(hosts.length);
});

test('it ends a grant and a revoke made at once as one of the two orders', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  const results = await Promise.allSettled([
    ctx.client.grants.add({ name: 'dev', secret: 'gh' }),
    ctx.client.grants.remove({ name: 'dev', secret: 'gh' }),
  ]);

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  // one outcome of one order: grant then revoke leaves nothing; revoke first
  // finds no grant and the grant stays, so the results and the grants left
  // are checked together
  const outcome: unknown = { results, left };

  expect(outcome).toBeOneOf([
    {
      results: [
        { status: 'fulfilled', value: {} },
        { status: 'fulfilled', value: {} },
      ],
      left: [],
    },
    {
      results: [
        { status: 'fulfilled', value: {} },
        { status: 'rejected', reason: expect.toContainEntry(['code', 'NOT_FOUND']) },
      ],
      left: ['gh'],
    },
  ]);
});

test('it skips the clashing copy when a fork gets a grant while its source’s are copied', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });
  const copy = await createReadyImp(ctx.client, { name: 'copy' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });
  await ctx.client.secrets.add({ name: 'npm', kind: 'npm', value: 'sk-synthetic-race' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const results = await Promise.allSettled([
    withImpTransaction(ctx.db, (trx) => ctx.impd.broker.copyForkGrants(trx, dev, copy, null)),
    ctx.client.grants.add({ name: 'copy', secret: 'gh-api' }),
    ctx.client.grants.add({ name: 'dev', secret: 'npm' }),
  ]);

  const granted = await listGrantedRules(ctx.db, copy.id);

  const hosts = granted.map((each) => each.rule.host);

  const copied = await ctx.client.grants.listNames({ name: 'copy' });

  const skipped = ctx.logs.filter((line) => line.includes('forked without grant'));

  // the copy, the fork's own grant and the skip log follow from one serial
  // order (copy first, or the fork's gh-api first; npm before or after), so
  // they are checked together
  const outcome: unknown = {
    copy: results[0],
    forkGrant: results[1],
    copied,
    skipped,
  };

  expect(outcome).toBeOneOf([
    {
      copy: { status: 'fulfilled', value: { notCopied: [], error: null } },
      forkGrant: { status: 'rejected', reason: expect.toContainEntry(['code', 'CONFLICT']) },
      copied: ['gh'],
      skipped: [],
    },
    {
      copy: { status: 'fulfilled', value: { notCopied: [], error: null } },
      forkGrant: { status: 'rejected', reason: expect.toContainEntry(['code', 'CONFLICT']) },
      copied: ['gh', 'npm'],
      skipped: [],
    },
    {
      copy: {
        status: 'fulfilled',
        value: { notCopied: [{ secret: 'gh', reason: 'clash' }], error: null },
      },
      forkGrant: { status: 'fulfilled', value: {} },
      copied: ['gh-api'],
      skipped: [
        'INFO impd.imps imp=copy forked without grant gh of dev: it has another credential for that host',
      ],
    },
    {
      copy: {
        status: 'fulfilled',
        value: { notCopied: [{ secret: 'gh', reason: 'clash' }], error: null },
      },
      forkGrant: { status: 'fulfilled', value: {} },
      copied: ['gh-api', 'npm'],
      skipped: [
        'INFO impd.imps imp=copy forked without grant gh of dev: it has another credential for that host',
      ],
    },
  ]);

  expect(results[2]).toStrictEqual({ status: 'fulfilled', value: {} });
  expect(new Set(hosts).size).toBe(hosts.length);
});

test('it drops the old grant of a rebind onto a host granted before it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  await ctx.client.secrets.add({
    name: 'other',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'other' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await ctx.client.secrets.add({
    name: 'other',
    kind: 'custom',
    value: 'sk-synthetic-race-2',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    replace: true,
    rebind: true,
  });

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  expect(left).toStrictEqual(['gh']);
});

test('it grants a host after a rebind onto it dropped the old grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  await ctx.client.secrets.add({
    name: 'other',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'other' });

  await ctx.client.secrets.add({
    name: 'other',
    kind: 'custom',
    value: 'sk-synthetic-race-2',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
    replace: true,
    rebind: true,
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  expect(left).toStrictEqual(['gh']);
});

test('it ends a rebind and a revoke made at once with no grant left', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'other',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'other' });

  const results: unknown = await Promise.allSettled([
    ctx.client.secrets.add({
      name: 'other',
      kind: 'custom',
      value: 'sk-synthetic-race-2',
      rules: [buildMockBrokerRule({ host: 'api.github.com' })],
      replace: true,
      rebind: true,
    }),
    ctx.client.grants.remove({ name: 'dev', secret: 'other' }),
  ]);

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  // revoke first, then a rebind with nothing to drop; or the rebind drops
  // the grant and the revoke finds none
  expect(results).toBeOneOf([
    [
      {
        status: 'fulfilled',
        value: {
          name: 'other',
          kind: 'static',
          rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
          env: [],
          imps: [],
          createdAt: expect.any(Date),
          generation: expect.any(String),
          droppedGrants: 0,
        },
      },
      { status: 'fulfilled', value: {} },
    ],
    [
      {
        status: 'fulfilled',
        value: {
          name: 'other',
          kind: 'static',
          rules: [{ host: 'api.github.com', header: 'authorization', scheme: 'bearer' }],
          env: [],
          imps: [],
          createdAt: expect.any(Date),
          generation: expect.any(String),
          droppedGrants: 1,
        },
      },
      { status: 'rejected', reason: expect.toContainEntry(['code', 'NOT_FOUND']) },
    ],
  ]);

  expect(left).toStrictEqual([]);
});

test('it keeps the grant that was there when a clashing one is refused', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const clash = ctx.client.grants.add({ name: 'dev', secret: 'gh-api' });

  await expect(clash).rejects.toMatchObject({ code: 'CONFLICT' });

  const kept = await ctx.client.grants.listNames({ name: 'dev' });

  expect(kept).toStrictEqual(['gh']);
});

test('it makes one row for the same grant made twice at once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-race',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  const results = await Promise.all([
    ctx.client.grants.add({ name: 'dev', secret: 'gh-api' }),
    ctx.client.grants.add({ name: 'dev', secret: 'gh-api' }),
  ]);

  const rows = await listGrantNames(ctx.db, dev.id);

  expect(results).toStrictEqual([{}, {}]);
  expect(rows).toStrictEqual(['gh-api']);
});

test('#readSecretGeneration reads the generation of a secret whose rules are malformed', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-race' });

  const [secret] = await ctx.client.secrets.list();

  await ctx.db
    .updateTable('secrets')
    .set({ rules: '{not json' })
    .where('name', '=', 'gh')
    .execute();

  const generation = await readSecretGeneration(ctx.db, 'gh');

  expect(generation).toBe(secret?.generation);
});

test('#readSecretGeneration returns undefined for a secret that is gone', async () => {
  const ctx = await setupTest();
  const generation = await readSecretGeneration(ctx.db, 'gone');

  expect(generation).toBeUndefined();
});

test('#upsertSecret refuses a caller whose token row is gone, and writes no secret', async () => {
  const ctx = await setupTest();

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const upserting = upsertSecret(
    ctx.db,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    (queries) => requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(upserting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toBeUndefined();
});

test('#upsertSecret reads the caller first in the transaction that writes the secret', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await upsertSecret(
    ctx.db,
    {
      name: 'gh',
      kind: 'static',
      valueFile: 'gh.json',
      rules: [buildMockBrokerRule()],
      oauth: null,
    },
    false,
    (queries) => requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('secrets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeSecret refuses a caller whose token row is gone, and removes nothing', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-remove' });

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = removeSecret(ctx.db, 'gh', (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const stored = await readSecret(ctx.db, 'gh');

  expect(stored).toMatchObject({ name: 'gh' });
});

test('#removeSecret reads the caller first in the transaction that removes the secret', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-remove' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await removeSecret(ctx.db, 'gh', (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('secrets').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#createCheckedGrant refuses a caller whose token row is gone, and grants nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const granting = createCheckedGrant(ctx.db, {
    impId: dev.id,
    secretName: 'gh',
    authority: null,
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(granting).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const names = await listGrantNames(ctx.db, dev.id);

  expect(names).toStrictEqual([]);
});

test('#createCheckedGrant reads the caller first in the transaction that writes the grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await createCheckedGrant(ctx.db, {
    impId: dev.id,
    secretName: 'gh',
    authority: null,
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('grants').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeCheckedGrant refuses a caller whose token row is gone, and keeps the grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const revoking = removeCheckedGrant(ctx.db, dev.id, 'gh', {
    authority: null,
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  await expect(revoking).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const names = await listGrantNames(ctx.db, dev.id);

  expect(names).toStrictEqual(['gh']);
});

test('#removeCheckedGrant reads the caller first in the transaction that removes the grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const dev = await readImpByName(ctx.db, 'dev');

  invariant(dev);

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await removeCheckedGrant(ctx.db, dev.id, 'gh', {
    authority: null,
    guard: (queries = ctx.db) => requireLiveCredential(queries, caller, Date.now()),
  });

  expect(log.readWriteTransaction('grants').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});
