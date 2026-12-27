import { expect, onTestFinished, test } from 'bun:test';
import { waitForOperation } from '@impz/client';
import {
  defineOperation,
  queueOperation,
  readOperation,
  readOperationsOfKind,
} from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { call } from '@orpc/server';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../platform/db/list-imps';
import { removeTokenRecord, writeTokenRecord } from '../platform/db/list-token-records';
import { buildMockPrincipal } from '../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/identity/build-mock-token-record';
import { buildOperationKiller } from '../test-utils/platform/build-operation-killer';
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
    get imps() {
      return ctx.imps;
    },
    queueAndRestart: async (targetId: string | null, kind = 'wood.join') => {
      const definition = defineOperation({
        kind,
        parseParams: () => ({}),
        steps: { glue: { onRestart: 'rerun', run: () => Promise.resolve({}) } },
      });

      const queued = await ctx.db.transaction().execute((trx) =>
        queueOperation(
          trx,
          definition,
          {
            params: {},
            principal: 'impd',
            targetId,
            parentId: null,
            retryKey: kind === 'imp.create' ? null : 'internal-key',
            now: ctx.now(),
          },
          buildTimeSortedIds(),
        ),
      );

      invariant(queued.kind === 'queued');

      await ctx.restartImpd();

      return queued.operationId;
    },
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

  await ctx.client.imps.remove({ name: 'dev' });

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
      ...ctx.impd.governed.operations,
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

test('#operations.wait shows parked work and ends the wait even at the current revision', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);
  const seen = await ctx.client.operations.get({ id });
  const waited = await ctx.client.operations.wait({ id, revision: seen.revision });

  const why = 'no operation of kind wood.join is defined';

  expect(waited).toStrictEqual({
    ...seen,
    retryKey: null,
    state: 'parked',
    parked: { why },
    error: { code: 'PARKED', message: why },
  });
});

test('#operations.list shows parked work only to a reader of the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);
  const reader = await ctx.createCaller('reader', 'read', ['fern']);
  const other = await ctx.createCaller('other', 'read', ['birch']);
  const visible = await reader.operations.list();

  expect(
    visible.filter((operation) => operation.id === id).map((operation) => operation.state),
  ).toStrictEqual(['parked']);

  const hidden = await other.operations.list();

  expect(hidden).toStrictEqual([]);

  await expect(other.operations.get({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.cancel lets a host manager end unknown host work without running its steps', async () => {
  const ctx = await setupTest();
  const id = await ctx.queueAndRestart(null);
  const cancelled = await ctx.client.operations.cancel({ id });

  expect([cancelled.state, cancelled.steps.map((step) => step.state)]).toStrictEqual([
    'failed',
    ['queued'],
  ]);
});

test('#imps.get shows the recorded state while parked work owns the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'elm' });

  await ctx.queueAndRestart(imp.id);

  ctx.fake.alive.clear();

  const found = await ctx.client.imps.get({ name: 'elm' });

  expect([found.id, found.state]).toStrictEqual([imp.id, 'running']);
});

test('#imps.wake refuses an imp with parked work even when it is running', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);

  await expect(ctx.client.imps.wake({ name: 'fern' })).rejects.toMatchObject({
    code: 'PARKED',
    data: { operationId: id, why: 'no operation of kind wood.join is defined' },
  });
});

test.each(['wake', 'wait', 'now'] as const)(
  '#openGuest with %s refuses the running guest of an imp whose create steps changed',
  async (mode) => {
    const ctx = await setupTest();
    const imp = await createReadyImp(ctx.client, { name: 'fern' });
    const id = await ctx.queueAndRestart(imp.id, 'imp.create');

    await expect(
      ctx.imps.openGuest(
        { kind: 'resolved', imp: { id: imp.id, name: imp.name, project: null } },
        { countAs: 'exec', mode },
      ),
    ).rejects.toMatchObject({
      code: 'PARKED',
      data: { operationId: id },
    });

    expect(ctx.imps.tracker.count(imp.id)).toBe(0);
  },
);

test('#imps.remove ends the parked work and removes the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);

  await ctx.client.imps.remove({ name: 'fern' });

  const ended = await readOperation(ctx.db, id);
  const imps = await ctx.client.imps.list();

  expect(ended?.state).toBe('failed');
  expect(imps).toStrictEqual([]);
});

test('#operations.cancel keeps parked work of an imp until removal', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);
  const before = await ctx.client.operations.get({ id });
  const after = await ctx.client.operations.cancel({ id });

  expect(after).toStrictEqual(before);
});

test('#imps.remove leaves parked work open when the caller names the wrong id', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id);
  const before = await ctx.client.operations.get({ id });

  await expect(
    ctx.client.imps.remove({ name: 'fern', id: '01934123-5b3a-7fcc-8d55-bf9b86de3210' }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
  });

  const after = await ctx.client.operations.get({ id });

  expect(after).toStrictEqual(before);
});

test('#imps.update lets the owner change settings while work is parked', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  await ctx.queueAndRestart(imp.id);

  const updated = await ctx.client.imps.update({
    name: 'fern',
    labels: { tier: 'green' },
    httpPort: 8080,
  });

  expect([updated.labels, updated.httpPort]).toStrictEqual([{ tier: 'green' }, 8080]);
});

test('#imps.wake ignores a parked feature that does not hold the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  await ctx.queueAndRestart(imp.id, 'move-start');

  const woke = await ctx.client.imps.wake({ name: 'fern' });

  expect(woke.state).toBe('running');
});

test('#operations.get keeps a deferred create untouched while another operation parks its imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  const step = { onRestart: 'rerun' as const, run: () => Promise.resolve({}) };

  const definition = defineOperation({
    kind: 'imp.create',
    parseParams: () => ({}),
    isRecoveryDeferred: true,
    steps: { network: step, disk: step, boot: step },
  });

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      definition,
      {
        params: {},
        principal: 'impd',
        targetId: imp.id,
        parentId: null,
        retryKey: null,
        now: ctx.now(),
      },
      buildTimeSortedIds(),
    ),
  );

  const before = await readOperation(ctx.db, queued.operationId);

  await ctx.queueAndRestart(imp.id);

  const after = await readOperation(ctx.db, queued.operationId);

  expect(after).toStrictEqual(before);
});

test.each([
  { name: 'network', moment: 'after-commit' as const },
  { name: 'disk', moment: 'before-commit' as const },
  { name: 'disk', moment: 'after-commit' as const },
])(
  '#imps.remove finishes removing an imp with unknown work after a cut at $name $moment',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 1,
      moment: row.moment,
      step: { kind: 'imp.remove', name: row.name },
    });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });
    const imp = await createReadyImp(ctx.client, { name: 'fern' });
    const peer = await createReadyImp(ctx.client, { name: 'birch' });
    const id = await ctx.queueAndRestart(imp.id);

    ignoreRejection(ctx.client.imps.remove({ name: 'fern' }), 'the restart interrupts the removal');

    await killer.stopped;

    const cut = await readOperation(ctx.db, id);

    await ctx.restartImpd();

    const [removal] = await readOperationsOfKind(ctx.db, 'imp.remove');
    const gone = await readImpByName(ctx.db, 'fern');
    const kept = await readImpByName(ctx.db, 'birch');

    expect([cut?.state, removal?.state, gone, kept?.id, kept?.state]).toStrictEqual([
      'failed',
      'succeeded',
      undefined,
      peer.id,
      'running',
    ]);
  },
);
