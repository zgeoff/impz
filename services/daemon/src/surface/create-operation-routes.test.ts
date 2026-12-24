import { expect, onTestFinished, test } from 'bun:test';
import { waitForOperation } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { waitFor } from '@zgeoff/testing';
import { removeTokenRecord, writeTokenRecord } from '../platform/db/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/identity/build-mock-token-record';
import { createImplementer } from './create-implementer';
import { createOperationRoutes } from './create-operation-routes';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    frozenClockMs: Date.UTC(2026, 0, 1),
    ...options,
  });

  await ctx.createTestImage('ubuntu');

  return {
    ...ctx,
    createCaller: async (name: string, scope: 'read' | 'manage', imps: string[]) => {
      const made = await ctx.client.tokens.create({ name, scope, imps });

      return ctx.buildClient(made.secret);
    },
  };
}

test('#operations.get answers a caller who may read the imp, and hides the operation from others', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });

  await waitForOperation(ctx.client, created.id);

  const reader = await ctx.createCaller('reader', 'read', ['dev']);
  const stranger = await ctx.createCaller('stranger', 'manage', ['web']);
  const seen = await reader.operations.get({ id: created.id });

  const hidden = stranger.operations.get({ id: created.id });

  expect([seen.id, seen.state]).toStrictEqual([created.id, 'succeeded']);

  await expect(hidden).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.get answers for an imp that is gone only to who started it and to the host’s owner', async () => {
  const ctx = await setupTest();
  const creator = await ctx.createCaller('creator', 'manage', ['dev']);
  const other = await ctx.createCaller('other', 'manage', ['dev*']);
  const created = await creator.imps.create({ name: 'dev' });

  await waitForOperation(creator, created.id);

  await ctx.client.imps.destroy({ name: 'dev' });

  const started = await creator.operations.get({ id: created.id });
  const owned = await ctx.client.operations.get({ id: created.id });

  const hidden = other.operations.get({ id: created.id });

  expect([started.id, owned.id]).toStrictEqual([created.id, created.id]);

  await expect(hidden).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.get hides the work that impd starts itself', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const boot = await ctx.db
    .selectFrom('operations')
    .select('id')
    .where('kind', '=', 'vm.boot')
    .executeTakeFirstOrThrow();

  await expect(ctx.client.operations.get({ id: boot.id })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#operations.list returns the newest operations first, and only those the caller may see', async () => {
  const ctx = await setupTest();
  const dev = await ctx.client.imps.create({ name: 'dev' });

  ctx.advance(1000);

  const web = await ctx.client.imps.create({ name: 'web' });

  await Promise.all([waitForOperation(ctx.client, dev.id), waitForOperation(ctx.client, web.id)]);

  const reader = await ctx.createCaller('reader', 'read', ['dev']);
  const all = await ctx.client.operations.list();
  const latest = await ctx.client.operations.list({ limit: 1 });
  const seen = await reader.operations.list();

  expect(all.map((operation) => operation.id)).toStrictEqual([web.id, dev.id]);
  expect(latest.map((operation) => operation.id)).toStrictEqual([web.id]);
  expect(seen.map((operation) => operation.id)).toStrictEqual([dev.id]);
});

test('#operations.cancel needs manage on the imp, and leaves the create running without it', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  const made = await ctx.client.tokens.create({
    name: 'mixed',
    grants: [
      { scope: 'read', on: { names: ['dev'] } },
      { scope: 'manage', on: { names: ['web'] } },
    ],
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  const refused = ctx.buildClient(made.secret).operations.cancel({ id: created.id });

  await expect(refused).rejects.toMatchObject({ code: 'FORBIDDEN' });

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect([ended.state, ended.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('#operations.cancel decides again on the grants its token’s row holds when it writes, and leaves the create running', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const os = createImplementer({ ...ctx.impd, db: ctx.db, now: () => ctx.clock.now() });

  // the grants narrow to read once the route has asked for the cancel
  const routes = createOperationRoutes(os, {
    ...ctx.impd,
    db: ctx.db,
    clock: ctx.clock,
    now: () => ctx.clock.now(),
    operations: {
      cancel: async (id, check) => {
        await removeTokenRecord(ctx.db, token.id);
        await writeTokenRecord(ctx.db, { ...token, grants: [{ scope: 'read', on: 'all' }] }, []);

        await ctx.impd.governed.operations.cancel(id, check);
      },
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  const cancelling = call(
    routes.cancel,
    { id: created.id },
    { context: { principal: caller, ends: null }, path: ['operations', 'cancel'] },
  );

  await expect(cancelling).rejects.toMatchObject({ code: 'FORBIDDEN' });

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect([ended.state, ended.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('#operations.cancel returns an operation that has ended as it is', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });

  await waitForOperation(ctx.client, created.id);

  const cancelled = await ctx.client.operations.cancel({ id: created.id });

  expect([cancelled.state, cancelled.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('#operations.wait returns the open operation after 60 s', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  await waitFor(async () => {
    const operation = await ctx.client.operations.get({ id: created.id });

    expect(operation.currentStep).toBe('disk');
  });

  const settled = { isDone: false };

  const waitForAnswer = async () => {
    const answer = await ctx.client.operations.wait({ id: created.id });

    settled.isDone = true;

    return answer;
  };

  const waiting = waitForAnswer();

  await waitFor(() => {
    ctx.advance(30_000);

    expect(settled.isDone).toBeTrue();
  });

  const answer = await waiting;

  gate.resolve(undefined);

  await waitForOperation(ctx.client, created.id);

  expect([answer.state, answer.currentStep]).toStrictEqual(['running', 'disk']);
});

test('#imps.create refuses a retry once the caller can no longer read the imp', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const caller = ctx.buildClient(made.secret);
  const input = { name: 'web', project: 'shop', image: 'ubuntu', retryKey: 'orchard-1' };

  const first = await caller.imps.create(input);

  await waitForOperation(caller, first.id);

  await ctx.client.imps.update({ name: 'shop/web', project: 'vault' });

  const retried = caller.imps.create(input);

  await expect(retried).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'operation', name: 'orchard-1' },
  });

  await expect(retried).rejects.not.toHaveProperty('message', expect.stringContaining(first.id));
});

test('#operations.cancel removes the imp of a create that has run no step yet', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });
  const cancelled = await ctx.client.operations.cancel({ id: created.id });
  const [ended] = await Promise.allSettled([waitForOperation(ctx.client, created.id)]);
  const imps = await ctx.client.imps.list();

  expect(cancelled.cancelRequested).toBeTrue();
  expect(ended).toMatchObject({ reason: { code: 'cancelled' } });
  expect(imps).toStrictEqual([]);
});
