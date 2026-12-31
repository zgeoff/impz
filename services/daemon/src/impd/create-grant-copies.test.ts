import { expect, onTestFinished, test } from 'bun:test';
import { buildMockBrokerRule } from '@impz/api/test-utils/build-mock-broker-rule';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpByName } from '../platform/db/list-imps';
import { withImpTransaction } from '../platform/db/with-imp-transaction';
import { seedSecret } from '../test-utils/platform/seed-secret';
import { listGrants } from '../test-utils/secrets/list-grants';
import { seedUncheckedGrant } from '../test-utils/secrets/seed-unchecked-grant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('base');

  await createReadyImp(harness.client, { name: 'dev' });
  await createReadyImp(harness.client, { name: 'copy' });

  await harness.client.secrets.add({ name: 'gh', kind: 'github', value: 'sk-synthetic-fork' });
  await harness.client.grants.add({ name: 'dev', secret: 'gh' });

  const dev = await readImpByName(harness.db, 'dev');
  const copy = await readImpByName(harness.db, 'copy');

  invariant(dev);
  invariant(copy);

  return Object.assign(harness, { dev, copy, copies: harness.impd.backupWork.grants });
}

test('it reports a fork whose grants cannot be copied, and logs the cause', async () => {
  const ctx = await setupTest();

  const report = await withImpTransaction(ctx.db, (trx) =>
    ctx.copies.copyForkGrants(trx, ctx.dev, { ...ctx.copy, id: 'gone', name: 'gone' }, () => true),
  );

  expect(report).toStrictEqual({
    notCopied: [],
    error:
      "the source's grants could not be copied, so the fork has none; impd's log has the cause",
  });

  expect(ctx.logs).toContainEqual(
    expect.toStartWith('WARNING impd.imps imp=gone forked without the grants of dev: '),
  );
});

test('it skips a grant the caller may not make on a fork, and logs why', async () => {
  const ctx = await setupTest();

  const report = await withImpTransaction(ctx.db, (trx) =>
    ctx.copies.copyForkGrants(trx, ctx.dev, ctx.copy, () => false),
  );

  expect(report).toStrictEqual({
    notCopied: [{ secret: 'gh', reason: 'not-grantable' }],
    error: null,
  });

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=copy forked without grant gh of dev: the caller may not grant it',
  );
});

test('it gives a fork a github-app grant from before scopes as it is', async () => {
  const ctx = await setupTest();

  await seedSecret(ctx, {
    name: 'app',
    kind: 'github-app',
    rules: [],
    githubApp: { clientId: 'Iv1.fakeclient' },
    valueFile: 'app.a1',
  });

  await seedUncheckedGrant(ctx, 'dev', 'app', { filter: null, scope: null });

  const report = await withImpTransaction(ctx.db, (trx) =>
    ctx.copies.copyForkGrants(trx, ctx.dev, ctx.copy, () => true),
  );

  const copied = await listGrants(ctx.impd, 'copy');

  expect(report).toStrictEqual({ notCopied: [], error: null });

  expect(copied).toStrictEqual([
    { secret: 'app', filter: null, scope: null },
    { secret: 'gh', filter: null, scope: null },
  ]);
});

test('it skips a grant that clashes on a fork, and logs why', async () => {
  const ctx = await setupTest();

  await ctx.client.secrets.add({
    name: 'gh-api',
    kind: 'custom',
    value: 'sk-synthetic-clash',
    rules: [buildMockBrokerRule({ host: 'api.github.com' })],
  });

  await ctx.client.grants.add({ name: 'copy', secret: 'gh-api' });

  const report = await withImpTransaction(ctx.db, (trx) =>
    ctx.copies.copyForkGrants(trx, ctx.dev, ctx.copy, () => true),
  );

  expect(report).toStrictEqual({ notCopied: [{ secret: 'gh', reason: 'clash' }], error: null });

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=copy forked without grant gh of dev: it has another credential for that host',
  );
});
