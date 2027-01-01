import { expect, mock, onTestFinished, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { Principal } from '../../../api/types';
import { readImpByName } from '../../../core/rows/list-imps';
import { withImpTransaction } from '../../../core/rows/with-imp-transaction';
import type { ImpID } from '../../../core/tables/types';
import type { Check } from '../../../core/write-imp/ask';
import { openStandaloneSecretTables } from '../../../impd/open-standalone-secret-tables';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { updateImpMove } from '../../../test-utils/platform/seed-move-claim';
import { buildMockPrincipal } from '../../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../../test-utils/services/build-mock-token-record';
import { listGrants } from '../../../test-utils/services/list-grants';
import { writeTokenRecord } from '../../../test-utils/services/write-token-record';
import { makeCredentialCheck } from '../../access/make-credential-check';
import { listGrantedRules } from '../storage/list-granted-rules';
import type { NewGrant } from './types';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  // the caller's own credential, read in the transaction, with every right on the host
  const buildCheck = (principal: Principal): NewGrant['by'] => {
    const check = makeCredentialCheck({
      principal,
      scope: 'manage',
      readCredential: harness.impd.apiParts.readCredential,
      now: Date.now,
    });

    const by: Check = (trx) => check(trx, { on: 'host' });

    return { imp: by, secret: () => by };
  };

  const secretTables = await openStandaloneSecretTables(harness.db);

  return Object.assign(harness, { buildCheck, secretTables });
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

  const granted = await listGrantedRules(ctx.secretTables, dev.id);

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

  await createReadyImp(ctx.client, { name: 'dev' });
  await createReadyImp(ctx.client, { name: 'copy' });

  const dev = await readImpByName(ctx.db, 'dev');
  const copy = await readImpByName(ctx.db, 'copy');

  invariant(dev);
  invariant(copy);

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
    withImpTransaction(ctx.db, (trx) =>
      ctx.impd.copyWork.grants.copyForkGrants(trx, dev, copy, () => true),
    ),
    ctx.client.grants.add({ name: 'copy', secret: 'gh-api' }),
    ctx.client.grants.add({ name: 'dev', secret: 'npm' }),
  ]);

  const granted = await listGrantedRules(ctx.secretTables, copy.id);

  const hosts = granted.map((each) => each.rule.host);

  const copied = await ctx.client.grants.listNames({ name: 'copy' });

  const skipped = ctx.logs.filter((line) => line.includes('forked without secret'));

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
      copy: { status: 'fulfilled', value: [] },
      forkGrant: { status: 'rejected', reason: expect.toContainEntry(['code', 'CONFLICT']) },
      copied: ['gh'],
      skipped: [],
    },
    {
      copy: { status: 'fulfilled', value: [] },
      forkGrant: { status: 'rejected', reason: expect.toContainEntry(['code', 'CONFLICT']) },
      copied: ['gh', 'npm'],
      skipped: [],
    },
    {
      copy: {
        status: 'fulfilled',
        value: [{ what: 'secret gh', why: 'the fork has another credential for its host' }],
      },
      forkGrant: { status: 'fulfilled', value: {} },
      copied: ['gh-api'],
      skipped: [
        'INFO impd.imps imp=copy forked without secret gh of dev: the fork has another credential for its host',
      ],
    },
    {
      copy: {
        status: 'fulfilled',
        value: [{ what: 'secret gh', why: 'the fork has another credential for its host' }],
      },
      forkGrant: { status: 'fulfilled', value: {} },
      copied: ['gh-api', 'npm'],
      skipped: [
        'INFO impd.imps imp=copy forked without secret gh of dev: the fork has another credential for its host',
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

  await createReadyImp(ctx.client, { name: 'dev' });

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

  const rows = await listGrants(ctx, 'dev');

  expect(results).toStrictEqual([{}, {}]);
  expect(rows).toStrictEqual([{ secret: 'gh-api', filter: null, scope: null }]);
});

test('it takes a grant from an imp that a move has claimed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-claimed' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await updateImpMove(ctx.db, dev.id, 'sending');

  await ctx.client.grants.remove({ name: 'dev', secret: 'gh' });

  const left = await listGrants(ctx, 'dev');
  const imp = await readImpByName(ctx.db, 'dev');

  expect({ left, claimed: imp?.claim?.refusal.code }).toStrictEqual({
    left: [],
    claimed: 'MOVING',
  });
});

test('it gives no grant to an imp that a move has claimed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-claimed' });

  await updateImpMove(ctx.db, dev.id, 'sending');

  await expect(ctx.client.grants.add({ name: 'dev', secret: 'gh' })).rejects.toMatchObject({
    code: 'MOVING',
  });

  const left = await listGrants(ctx, 'dev');

  expect(left).toStrictEqual([]);
});

test('it refuses a grant that names an older binding of the secret', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const older = await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'sk-synthetic-older',
    rules: [buildMockBrokerRule({ host: 'api.example.com' })],
  });

  await ctx.client.secrets.add({
    name: 'api',
    kind: 'custom',
    value: 'sk-synthetic-newer',
    rules: [buildMockBrokerRule({ host: 'other.example.com' })],
    replace: true,
    rebind: true,
  });

  const granting = ctx.client.grants.add({
    name: 'dev',
    secret: 'api',
    generation: older.generation,
  });

  await expect(granting).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'secret api was rebound or deleted since its generation was read',
  });

  const left = await listGrants(ctx, 'dev');

  expect(left).toStrictEqual([]);
});

test('it refuses to take off a secret that the caller may not give', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-take' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const made = await ctx.client.tokens.create({ name: 'agent', scope: 'manage', imps: ['dev'] });

  const taking = ctx.buildClient(made.secret).grants.remove({ name: 'dev', secret: 'gh' });

  await expect(taking).rejects.toMatchObject({
    code: 'FORBIDDEN',
    data: { reason: 'not_grantable' },
  });

  const left = await ctx.client.grants.listNames({ name: 'dev' });

  expect(left).toStrictEqual(['gh']);
});

test('#addGrant refuses a caller whose token row is gone, and grants nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });

  const refused = await ctx.secrets.addGrant({
    impID: toTagged<ImpID>(dev.id),
    secret: 'gh',
    by: ctx.buildCheck(buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] })),
  });

  const left = await listGrants(ctx, 'dev');

  expect({ code: refused?.code, left }).toStrictEqual({ code: 'UNAUTHORIZED', left: [] });
});

test('#addGrant refuses a caller whose SSH key was removed while its token stays', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const refused = await ctx.secrets.addGrant({
    impID: toTagged<ImpID>(dev.id),
    secret: 'gh',
    by: ctx.buildCheck(
      buildMockPrincipal({
        kind: 'ssh',
        credentialId: 'removed-key',
        revokedBy: ['removed-key', token.id],
      }),
    ),
  });

  const left = await listGrants(ctx, 'dev');

  expect({ code: refused?.code, left }).toStrictEqual({ code: 'UNAUTHORIZED', left: [] });
});

test('#addGrant reads the caller before the secret, in the transaction that writes the grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const log = buildStatementLog(ctx.db);

  const refused = await ctx.secrets.addGrant({
    impID: toTagged<ImpID>(dev.id),
    secret: 'gh',
    by: ctx.buildCheck(buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] })),
  });

  const read = log
    .readWriteTransaction('grants')
    .map(
      (statement) =>
        /^select .*? from "(?<table>tokens|secrets)"/u.exec(statement)?.groups?.['table'],
    )
    .filter((table) => table !== undefined);

  expect(refused).toBeNull();
  expect(read.slice(0, 2)).toStrictEqual(['tokens', 'secrets']);
});

test('#removeGrant refuses a caller whose token row is gone from a claimed imp, and keeps the grant', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  await updateImpMove(ctx.db, dev.id, 'sending');

  const refused = await ctx.secrets.removeGrant({
    impID: toTagged<ImpID>(dev.id),
    secret: 'gh',
    by: ctx.buildCheck(buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] })),
  });

  const left = await listGrants(ctx, 'dev');

  expect({ code: refused?.code, left: left.map((grant) => grant.secret) }).toStrictEqual({
    code: 'UNAUTHORIZED',
    left: ['gh'],
  });
});

test('#removeGrant reads the caller before the grant, in the transaction that removes it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const dev = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-grant' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const log = buildStatementLog(ctx.db);

  const refused = await ctx.secrets.removeGrant({
    impID: toTagged<ImpID>(dev.id),
    secret: 'gh',
    by: ctx.buildCheck(buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] })),
  });

  const read = log
    .readWriteTransaction('grants')
    .map(
      (statement) =>
        /^select .*? from "(?<table>tokens|grants)"/u.exec(statement)?.groups?.['table'],
    )
    .filter((table) => table !== undefined);

  expect(refused).toBeNull();
  expect(read.slice(0, 2)).toStrictEqual(['tokens', 'grants']);
});

test('#followGrants keeps a revoke whose follower throws, logs it and calls the next follower', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-follow' });
  await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

  const next = mock(() => Promise.resolve());

  ctx.secrets.followGrants(() => Promise.reject(new Error('the firewall is busy')));
  ctx.secrets.followGrants(next);

  await ctx.client.grants.remove({ name: 'dev', secret: 'gh' });

  const left = await listGrants(ctx, 'dev');

  expect(left).toStrictEqual([]);
  expect(next).toHaveBeenCalledTimes(1);
  expect(ctx.logs).toContain('WARNING impd.broker could not apply grants: the firewall is busy');
});

test('#followGrants calls a follower no more once it leaves', async () => {
  const ctx = await setupTest();

  const follow = mock(() => Promise.resolve());
  const leave = ctx.secrets.followGrants(follow);

  leave();

  await ctx.secrets.applyGrants();

  expect(follow).not.toHaveBeenCalled();
});
