import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createImpClient, waitForOperation } from '@impz/client';
import type { ImpClient } from '@impz/client';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { RPCHandler } from '@orpc/server/fetch';
import { isRecord } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByRef } from '../../core/rows/read-imp-by-ref';
import { updateImpSettings } from '../../core/rows/update-imp-settings';
import { readCallAudit } from '../../services/access/audit/read-call-audit';
import { getStubPid } from '../../test-utils/core/get-stub-pid';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedProjectImp } from '../../test-utils/platform/seed-project-imp';
import { buildMockPrincipal } from '../../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/services/build-mock-token-record';
import { removeTokenRecord } from '../../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';

type Principal = ReturnType<typeof buildMockPrincipal>;

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const gate = {
    isArmed: false,
    reached: Promise.withResolvers<void>(),
    released: Promise.withResolvers<void>(),
  };

  onTestFinished(() => {
    gate.released.resolve();
  });

  // the disk budget reads the usage first in a create, after the route has checked the image
  const harness = await startTestImpd(stack, {
    boundaries: {
      readDiskSpace: async () => {
        if (gate.isArmed) {
          gate.isArmed = false;

          gate.reached.resolve();

          await gate.released.promise;
        }

        return { usedBytes: 0, availableBytes: 1024 ** 4 };
      },
    },
  });

  const handler = new RPCHandler(harness.impd.api.router);

  return {
    impd: harness.impd,
    now: harness.now,
    listCalls: async (principal: Principal) => {
      const calls = await readCallAudit(
        { audit: harness.impd.audit, imps: harness.impd.tableCore.imps },
        { principal, nowMs: harness.now() },
        {},
      );

      return requireAnswer(calls);
    },
    buildCaller: (principal: Principal) =>
      createImpClient({
        url: 'http://impd.test',
        token: TEST_TOKEN,
        fetch: async (request) => {
          const result = await handler.handle(request, {
            prefix: '/rpc',
            context: { principal, ends: null },
          });

          invariant(result.matched);

          return result.response;
        },
      }),
    createPrincipal: async (overrides: Partial<Principal> = {}) => {
      const token = buildMockTokenRecord();

      await writeTokenRecord(harness.db, token, []);

      return buildMockPrincipal({
        credentialId: token.id,
        revokedBy: [token.id],
        ...overrides,
      });
    },
    removeToken: (principal: Principal) => removeTokenRecord(harness.db, principal.credentialId),
    fake: harness.fake,
    advance: harness.advance,
    client: harness.client,
    buildClient: harness.buildClient,
    holdNextCreate: () => {
      gate.isArmed = true;
    },
    reachedCreate: gate.reached.promise,
    releaseCreate: () => {
      gate.released.resolve();
    },
    createTestImage: harness.createTestImage,
    db: harness.db,
    storage: harness.storage,
  };
}

test('#imps.create makes an imp from the image an alias points at', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const imp = await createReadyImp(ctx.client, { name: 'dev', image: 'agent' });

  expect(imp.image).toBe('base-1');
});

test('#imps.create gives an existing imp the image it was made from after the alias moves', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  await createReadyImp(ctx.client, { name: 'old', image: 'agent' });

  await ctx.client.images.alias({ alias: 'agent', image: 'base-2' });

  await createReadyImp(ctx.client, { name: 'new', image: 'agent' });

  const [old, current] = await Promise.all([
    ctx.client.imps.get({ name: 'old' }),
    ctx.client.imps.get({ name: 'new' }),
  ]);

  expect([old.image, current.image]).toStrictEqual(['base-1', 'base-2']);
});

test('#imps.create checks a scoped caller and creates from one resolved record', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  ctx.holdNextCreate();

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'agent' });

  await ctx.reachedCreate;

  // the alias moves to a template the token may not copy, after the route has checked its image
  await ctx.client.images.alias({ alias: 'agent', image: 'tpl' });

  ctx.releaseCreate();

  const imp = await creating;

  expect(imp.image).toBe('base-1');
});

test('#imps.create refuses a scoped caller the template an alias points at', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'secret', name: 'tpl' });
  await ctx.client.images.alias({ alias: 'agent', image: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'agent' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.list shows a caller whose grant covers dev-* only the imps with no project that match', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base-1' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base-1' });
  await seedProjectImp(ctx, { name: 'dev-b', project: 'shop' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'read', imps: ['dev-*'] });
  const listed = await ctx.buildClient(made.secret).imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev-a']);
});

test('#imps.list shows a token with an exec grant on one name only that imp, and #imps.get answers NOT_FOUND for another', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-a', image: 'base-1' });
  await createReadyImp(ctx.client, { name: 'prod-a', image: 'base-1' });

  const made = await ctx.client.tokens.create({
    name: 'dev',
    grants: [{ scope: 'exec', on: { names: ['dev-a'] } }],
  });

  const holder = ctx.buildClient(made.secret);

  const listed = await holder.imps.list();

  expect(listed.map((imp) => imp.name)).toStrictEqual(['dev-a']);

  await expect(holder.imps.get({ name: 'prod-a' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#imps.create refuses a scoped caller the template of an imp that another imp has since replaced', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create refuses a scoped caller the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });

  const creating = createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test('#imps.create makes an imp for a scoped caller from the template of an imp it may manage', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });

  const made = await ctx.client.tokens.create({ name: 'dev', scope: 'manage', imps: ['dev-*'] });
  const imp = await createReadyImp(ctx.buildClient(made.secret), { name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create makes an imp for a host-wide manage caller from the template of an imp that no longer exists', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'dev-src', image: 'base-1' });

  await ctx.client.templates.create({ imp: 'dev-src', name: 'tpl' });
  await ctx.client.imps.remove({ name: 'dev-src' });

  const imp = await createReadyImp(ctx.client, { name: 'dev-a', image: 'tpl' });

  expect(imp.name).toBe('dev-a');
});

test('#imps.create refuses a network to a principal with read on every imp and manage on some', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.client.networks.create({ name: 'lab' });

  const caller = ctx.buildCaller(
    buildMockPrincipal({
      revokedBy: [],
      grants: [
        { scope: 'read', on: 'all' },
        { scope: 'manage', on: { names: ['dev-*'] } },
      ],
    }),
  );

  const creating = caller.imps.create({ name: 'dev-a', networks: ['lab'] });

  await expect(creating).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.get reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const imp = await ctx.buildCaller(principal).imps.get({ name: row.refer(seeded.id) });

  expect(imp.id).toBe(seeded.id);
});

test.each([
  { title: 'project and name', refer: () => 'shop/pr-142' },
  { title: 'ID', refer: (id: string) => id },
])('#imps.sleep reaches an imp in a project by its $title', async (row) => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const answer = await ctx
    .buildCaller(principal)
    .imps.sleep({ name: row.refer(seeded.id), waitSeconds: 25 });

  expect(answer.result?.state).toBe('sleeping');
});

test.each([
  { action: 'start', before: ['stop'], step: 'boot', state: 'running' },
  { action: 'wake', before: ['sleep'], step: 'wake', state: 'running' },
  { action: 'sleep', before: [], step: 'sleep', state: 'sleeping' },
  { action: 'stop', before: [], step: 'stop', state: 'stopped' },
] as const)('it answers a $action with its operation before the work ends', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  for (const action of row.before) {
    await ctx.client.imps[action]({ name: 'dev' });
  }

  const held = ctx.fake.hold(row.step);
  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps[row.action]({ name: 'dev' });

  await held.reached;

  held.release();

  const ended = await waitForOperation(ctx.client, answer.operationID ?? '');
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'running',
    result: null,
    error: null,
  });

  expect([ended.state, imp.state]).toStrictEqual(['succeeded', row.state]);
});

test.each([
  { action: 'start', before: ['stop'], state: 'running' },
  { action: 'wake', before: ['sleep'], state: 'running' },
  { action: 'sleep', before: [], state: 'sleeping' },
  { action: 'stop', before: [], state: 'stopped' },
] as const)('it answers a $action with the imp when the work ends within the wait', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  for (const action of row.before) {
    await ctx.client.imps[action]({ name: 'dev' });
  }

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps[row.action]({ name: 'dev', waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: expect.objectContaining({ name: 'dev', state: row.state }),
    error: null,
  });
});

test('#imps.stop answers with no operation for an imp that is stopped already', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.stop({ name: 'dev' });

  expect(answer).toStrictEqual({
    operationID: null,
    state: 'succeeded',
    result: expect.objectContaining({ name: 'dev', state: 'stopped' }),
    error: null,
  });
});

test('#imps.start answers with the failure of a boot that began', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.start({ name: 'dev', waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'failed',
    result: null,
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
  });
});

test('#imps.create answers with its operation before the imp is made', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const held = ctx.fake.hold('boot');
  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.create({ name: 'dev' });

  await held.reached;

  held.release();

  const ended = await waitForOperation(ctx.client, answer.operationID ?? '');
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'running',
    result: null,
    error: null,
  });

  expect([ended.kind, ended.impID, imp.state]).toStrictEqual(['imp.create', imp.id, 'running']);
});

test('#imps.create answers with the imp when it is made within the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.create({ name: 'dev', waitSeconds: 25 });
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: expect.objectContaining({ id: imp.id, name: 'dev', state: 'running' }),
    error: null,
  });
});

test('#imps.create gives a failure in the words of its operation, and keeps the imp in error', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.queue('boot', 'fail');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.create({ name: 'dev', waitSeconds: 25 });
  const operation = await ctx.client.operations.get({ id: answer.operationID ?? '' });
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(operation.error).not.toBeNull();

  expect(answer).toStrictEqual({
    operationID: operation.id,
    state: 'failed',
    result: null,
    error: operation.error,
  });

  expect(imp.state).toBe('error');
});

test('#imps.create answers that it was cancelled when a caller cancels it meanwhile', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const held = ctx.fake.hold('boot');
  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));
  const answering = caller.imps.create({ name: 'dev', waitSeconds: 25 });

  await held.reached;

  const [creating] = await ctx.client.operations.list({ limit: 1 });

  invariant(creating);

  await ctx.client.operations.cancel({ id: creating.id });

  held.release();

  const answer = await answering;
  const cancelled = await ctx.client.operations.get({ id: creating.id });

  invariant(cancelled.error);

  expect(answer).toStrictEqual({
    operationID: creating.id,
    state: 'cancelled',
    result: null,
    error: { code: 'CANCELLED', message: cancelled.error.message },
  });
});

test('#imps.create answers a repeat of a failed create with its failure, also once the imp is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.fake.queue('boot', 'fail');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));
  const input = { name: 'dev', retryKey: 'orchard-1' };

  const first = await caller.imps.create({ ...input, waitSeconds: 25 });

  await ctx.client.imps.remove({ name: 'dev' });

  const repeated = await caller.imps.create(input);
  const imps = await ctx.client.imps.list();

  expect(first.state).toBe('failed');
  expect(repeated).toStrictEqual(first);
  expect(imps).toBeEmpty();
});

test('#imps.create answers a repeat of a finished create with the imp at once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));
  const input = { name: 'dev', retryKey: 'orchard-1' };

  const first = await caller.imps.create({ ...input, waitSeconds: 25 });
  const repeated = await caller.imps.create(input);

  expect(repeated).toStrictEqual({
    operationID: first.operationID,
    state: 'succeeded',
    result: expect.objectContaining({ id: first.result?.id, name: 'dev' }),
    error: null,
  });
});

test('#imps.resizeDisk answers with its operation before the disk has grown', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 1024 });

  const held = ctx.fake.hold('grow');
  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.resizeDisk({ name: 'dev', diskMib: 2048 });

  await held.reached;

  const running = await ctx.client.operations.get({ id: answer.operationID ?? '' });

  held.release();

  const ended = await waitForOperation(ctx.client, running.id);

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'running',
    result: null,
    error: null,
  });

  expect([running.state, ended.state, ended.impID]).toStrictEqual([
    'running',
    'succeeded',
    running.impID,
  ]);
});

test('#imps.resizeDisk answers with the larger imp when the disk grows within the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 1024 });

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.resizeDisk({ name: 'dev', diskMib: 2048, waitSeconds: 25 });
  const [latest] = await ctx.client.operations.list({ limit: 1 });

  invariant(latest);

  expect(answer).toStrictEqual({
    operationID: latest.id,
    state: 'succeeded',
    result: expect.objectContaining({ name: 'dev', diskMib: 2048 }),
    error: null,
  });
});

test('#imps.resizeDisk answers with no operation for a disk that has the size already', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 1024 });

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.resizeDisk({ name: 'dev', diskMib: 1024 });

  expect(answer).toStrictEqual({
    operationID: null,
    state: 'succeeded',
    result: expect.objectContaining({ name: 'dev', diskMib: 1024 }),
    error: null,
  });
});

test('#imps.resizeDisk fails, as its operation does, when the guest cannot use the room', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 1024 });

  ctx.fake.queue('grow', 'die');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.resizeDisk({ name: 'dev', diskMib: 2048, waitSeconds: 25 });
  const operation = await ctx.client.operations.get({ id: answer.operationID ?? '' });

  expect(answer).toStrictEqual({
    operationID: operation.id,
    state: 'failed',
    result: null,
    error: { code: 'AGENT_OUTDATED', message: expect.any(String) },
  });

  expect([operation.state, operation.error]).toStrictEqual(['failed', answer.error]);
});

test('#imps.remove answers with its operation before the work ends, and the imp goes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const held = ctx.fake.hold('stop');
  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.remove({ name: 'dev' });

  await held.reached;

  held.release();

  const ended = await waitForOperation(ctx.client, answer.operationID ?? '');
  const imps = await ctx.client.imps.list();

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'running',
    result: null,
    error: null,
  });

  expect([ended.kind, ended.state]).toStrictEqual(['imp.remove', 'succeeded']);
  expect(imps).toBeEmpty();
});

test('#imps.remove answers once the imp is gone when the work ends within the wait', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.remove({ name: 'dev', waitSeconds: 25 });
  const imps = await ctx.client.imps.list();

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'succeeded',
    result: null,
    error: null,
  });

  expect(imps).toBeEmpty();
});

test('#imps.remove answers that its work is parked when the VM does not stop', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.remove({ name: 'dev', waitSeconds: 25 });

  expect(answer).toStrictEqual({
    operationID: expect.any(String),
    state: 'parked',
    result: null,
    error: { code: 'PARKED', message: 'The removal needs recovery before it can finish.' },
  });
});

test.each([
  { title: 'labels alone', change: { labels: { tier: 'web' } } },
  { title: 'a CPU limit', change: { cpuLimit: 0.5 } },
  { title: 'an HTTP port', change: { httpPort: 3000 } },
])('#imps.update answers a change of $title with the imp and no operation', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  await createReadyImp(ctx.client, { name: 'dev' });

  const caller = ctx.buildCaller(buildMockPrincipal({ revokedBy: [] }));

  const answer = await caller.imps.update({ name: 'dev', ...row.change });

  expect(answer).toStrictEqual({
    operationID: null,
    state: 'succeeded',
    result: expect.objectContaining({ name: 'dev', state: 'running' }),
    error: null,
  });
});

test('#imps.remove records the destroy of a project imp and a later call on it by its project and name', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'plot-7', project: 'orchard' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['orchard'] } }],
  });

  const caller = ctx.buildCaller(principal);

  await caller.imps.remove({ name: 'orchard/plot-7', waitSeconds: 25 });

  const again = caller.imps.remove({ name: 'orchard/plot-7' });

  await expect(again).rejects.toMatchObject({ code: 'NOT_FOUND' });

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(principal);

    expect(found).toHaveLength(2);

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.remove', 'orchard/plot-7', 'NOT_FOUND'],
    ['imps.remove', 'orchard/plot-7', 'ok'],
  ]);
});

test('#imps.remove names a project imp by its project and name when its ID no longer matches', async () => {
  const ctx = await setupTest();

  await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const destroying = ctx
    .buildCaller(principal)
    .imps.remove({ name: 'shop/pr-142', id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b' });

  await expect(destroying).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'imp shop/pr-142 is no longer the imp with id 0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    data: { kind: 'imp', name: 'shop/pr-142', reason: 'id_changed' },
  });
});

test.each([['shop/pr-142'], ['shop/missing']])(
  '#imps.get fails %s with one not found for a caller whose grant names another project',
  async (name) => {
    const ctx = await setupTest();

    await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

    const principal = buildMockPrincipal({
      revokedBy: [],
      grants: [{ scope: 'manage', on: { projects: ['blog'] } }],
    });

    const getting = ctx.buildCaller(principal).imps.get({ name });

    await expect(getting).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: `imp ${name} not found`,
      data: { kind: 'imp', name },
    });
  },
);

test('#imps.get fails a reference to no imp for a caller whose grants reach every imp', async () => {
  const ctx = await setupTest();

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const getting = ctx.buildCaller(principal).imps.get({ name: 'shop/missing' });

  await expect(getting).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { name: 'shop/missing' },
  });
});

test("#imps.get shows what an imp's disk takes", async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  // the disk use comes from FIEMAP, which a tmpfs lacks
  const dataDir = await mkdtemp('/var/tmp/imps-api-');

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const harness = await startTestImpd(stack, { dataDir });

  await harness.createTestImage('base');

  const imp = await createReadyImp(harness.client, { name: 'dev' });

  await harness.tickers.fire('disk-usage');

  const shown = await harness.client.imps.get({ name: imp.id });

  expect(shown.diskUsage).toStrictEqual({ bytes: expect.toBePositive(), isUpperBound: false });
});

test('#imps.update takes one lock for the two references of one imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const caller = ctx.buildCaller(principal);
  const calls = ['shop/pr-142', seeded.id].map((name) => caller.imps.update({ name }));

  await waitFor(() => {
    // the lock's holder and the two calls
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(3);
  });

  held.resolve();

  await holding;

  const updated = await Promise.all(calls);

  expect(updated.map((changed) => changed.result?.id)).toStrictEqual([seeded.id, seeded.id]);
});

test('#imps.sleep records a call made by ID against the project and name of the imp', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  await ctx.buildCaller(principal).imps.sleep({ name: seeded.id });

  const calls = await waitFor(async () => {
    const found = await ctx.listCalls(principal);

    expect(found).not.toBeEmpty();

    return found;
  });

  expect(calls.map((each) => [each.procedure, each.imp, each.outcome])).toStrictEqual([
    ['imps.sleep', 'shop/pr-142', 'ok'],
  ]);
});

test.each([
  { route: 'stop', run: (caller: ImpClient, name: string) => caller.imps.stop({ name }) },
  { route: 'sleep', run: (caller: ImpClient, name: string) => caller.imps.sleep({ name }) },
  { route: 'remove', run: (caller: ImpClient, name: string) => caller.imps.remove({ name }) },
])('it refuses a $route call whose token went while it waited on the imp’s lock', async (row) => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx, {
    name: 'plot-7',
    isRunning: true,
  });

  const principal = await ctx.createPrincipal();

  const viewer = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  invariant(before !== undefined);

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = row.run(ctx.buildCaller(principal), seeded.id);
  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await ctx.removeToken(principal);

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });
  const calls = await ctx.listCalls(viewer);

  invariant(after !== undefined);

  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: isRecord(reason) ? reason['code'] : 'resolved',
    row: after,
    isVmAlive: ctx.fake.alive.has(getStubPid(ctx.fake, after)),
    vmStops: ctx.fake.stops,
    outcomes: calls.map((each) => [each.procedure, each.outcome]),
  }).toStrictEqual({
    settled: 'UNAUTHORIZED',
    row: before,
    isVmAlive: true,
    vmStops: [],
    outcomes: [[`imps.${row.route}`, 'UNAUTHORIZED']],
  });
});

test('it refuses a stop of a dashboard session whose cookie expired while its call waited on the lock', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });

  const session = await ctx.createPrincipal({
    kind: 'dashboard',
    expiresAt: ctx.now() + 60_000,
  });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = ctx.buildCaller(session).imps.stop({ name: seeded.id });
  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  ctx.advance(61_000);
  held.resolve();

  await holding;

  const [settled] = await outcome;

  expect([settled, ctx.fake.stops]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    [],
  ]);
});

test.each([
  {
    title: 'the root token',
    overrides: { credentialId: 'root', revokedBy: ['root'] },
  },
  {
    title: 'a tailnet caller',
    overrides: { kind: 'tailnet' as const, revokedBy: [] },
  },
])('it still runs a stop of $title that waited on the lock', async (row) => {
  const ctx = await setupTest();

  const seeded = await seedProjectImp(ctx, {
    name: 'plot-7',
    isRunning: true,
  });

  const caller = ctx.buildCaller(buildMockPrincipal(row.overrides));
  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const waiting = caller.imps.stop({ name: seeded.id, waitSeconds: 25 });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  held.resolve();

  await holding;

  const stopped = await waiting;

  expect(stopped.result?.state).toBe('stopped');
});

test('#imps.update refuses a move to another project by a token removed while it waited on the lock, and changes nothing', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });
  const principal = await ctx.createPrincipal();
  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  const held = Promise.withResolvers<void>();
  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const waiting = ctx
    .buildCaller(principal)
    .imps.update({ name: seeded.id, project: 'shop', labels: { tier: 'web' } });

  const outcome = Promise.allSettled([waiting]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await ctx.removeToken(principal);

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect(settled).toMatchObject({ status: 'rejected', reason: { code: 'UNAUTHORIZED' } });
  expect(after).toStrictEqual(before);
});

test('#imps.update decides a move to another project again on the grants its token’s row holds, and changes nothing', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'plot-7', isRunning: true });

  const token = buildMockTokenRecord({
    grants: [{ scope: 'manage', on: { names: ['plot-*'] } }],
  });

  await writeTokenRecord(ctx.db, token, []);

  // the grants the call started with reach every imp; the row's reach only imps with no project
  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  const before = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  const updating = ctx.buildCaller(caller).imps.update({ name: seeded.id, project: 'shop' });

  await expect(updating).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect(after).toStrictEqual(before);
});

test('#imps.create refuses a token removed after the image was read, and leaves the image as it was', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const caller = await ctx.createPrincipal();

  // a use written at the later time would show in the image's row
  ctx.advance(60_000);

  const before = await ctx.db.selectFrom('artifacts').selectAll().execute();

  ctx.holdNextCreate();

  const creating = ctx.buildCaller(caller).imps.create({ name: 'dev-a', image: 'base-1' });
  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  await ctx.removeToken(caller);

  ctx.releaseCreate();

  const [settled] = await outcome;
  const after = await ctx.db.selectFrom('artifacts').selectAll().execute();
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, after, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'UNAUTHORIZED' } },
    before,
    [],
  ]);
});

test('#imps.create fails with NOT_FOUND when its image is removed after the route read it, and makes no imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const caller = await ctx.createPrincipal();

  ctx.holdNextCreate();

  const creating = ctx.buildCaller(caller).imps.create({ name: 'dev-a', image: 'base-1' });
  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  await ctx.client.images.remove({ name: 'base-1' });

  await runArtifactRetention(ctx);

  ctx.releaseCreate();

  const [settled] = await outcome;
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'NOT_FOUND', data: { kind: 'image', name: 'base-1' } } },
    [],
  ]);
});

test('#imps.create makes the imp from newer files when its image is replaced meanwhile', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');
  await ctx.createTestImage('base-2');
  await ctx.client.images.alias({ alias: 'tools', image: 'base-1' });

  ctx.holdNextCreate();

  const creating = createReadyImp(ctx.client, { name: 'dev-a', image: 'tools' });

  await ctx.reachedCreate;

  await ctx.client.images.alias({ alias: 'tools', image: 'base-2' });
  await ctx.client.images.remove({ name: 'base-1' });

  await runArtifactRetention(ctx);

  ctx.releaseCreate();

  const imp = await creating;

  expect(imp.image).toBe('base-2');
});

test('#imps.create puts an imp in a project with its labels, and a get by project and name returns it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const read = await ctx.client.imps.get({ name: 'shop/pr-142' });

  expect(read.id).toBe(created.id);
  expect([created.project, created.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('#imps.create serves an imp in a project at its host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
  });

  expect(created.url).toStartWith('http://pr-142--shop.imp.localhost:');
});

test.each([
  { title: 'a name of two characters', name: 'ab' },
  { title: 'a name that holds --', name: 'pr--142' },
])('#imps.create refuses $title in a project', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await expect(
    createReadyImp(ctx.client, { name: row.name, image: 'base-1', project: 'shop' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  const imps = await ctx.client.imps.list();

  expect(imps).toBeEmpty();
});

test('#imps.update replaces the labels and leaves the project alone', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web', env: 'dev' },
  });

  const updated = await ctx.client.imps.update({ name: 'shop/pr-142', labels: { tier: 'db' } });

  expect([updated.project, updated.labels]).toStrictEqual(['shop', { tier: 'db' }]);
});

test('#imps.update leaves the labels alone when it names none', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
    labels: { tier: 'web' },
  });

  const updated = await ctx.client.imps.update({ name: 'shop/pr-142', httpPort: 3000 });

  expect([updated.project, updated.labels]).toStrictEqual(['shop', { tier: 'web' }]);
});

test('#imps.update takes an imp out of its project with null and moves its host label', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    project: 'shop',
  });

  const updated = await ctx.client.imps.update({ name: created.id, project: null });

  expect(updated).toMatchObject({
    id: created.id,
    url: expect.stringMatching(/^http:\/\/pr-142\.imp\.localhost:/v),
  });

  expect(updated.project).toBeUndefined();
});

test('#imps.update moves an imp into a project and its URL follows', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1' });

  const updated = await ctx.client.imps.update({ name: 'pr-142', project: 'shop' });

  expect(updated).toMatchObject({
    project: 'shop',
    url: expect.stringMatching(/^http:\/\/pr-142--shop\.imp\.localhost:/v),
  });
});

test('#imps.update changes the size and the labels in one commit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const created = await createReadyImp(ctx.client, { name: 'dev', image: 'base-1', vcpus: 1 });

  await ctx.client.imps.stop({ name: 'dev' });

  const head = await ctx.db.log.readHead();

  await ctx.client.imps.update({
    name: 'dev',
    vcpus: 2,
    labels: { tier: 'db' },
  });

  const events = await readLoggedEvents(ctx.db, head);

  const changes = events.filter((event) => event.ev === 'ImpChanged');

  expect(changes).toMatchObject([{ imp: { id: created.id, vcpus: 2, labels: { tier: 'db' } } }]);
});

test('#imps.update changes neither the size nor the labels when it refuses the new project', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1', project: 'shop' });

  const moving = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    vcpus: 1,
    labels: { tier: 'web' },
  });

  await ctx.client.imps.stop({ name: moving.id });

  const before = await ctx.client.imps.get({ name: moving.id });

  await expect(
    ctx.client.imps.update({
      name: moving.id,
      project: 'shop',
      vcpus: 2,
      labels: { tier: 'db' },
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect(after).toStrictEqual(before);
});

test('#imps.update refuses a move into a project that holds the name, and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1', project: 'shop' });

  const moving = await createReadyImp(ctx.client, {
    name: 'pr-142',
    image: 'base-1',
    labels: { tier: 'web' },
  });

  await expect(
    ctx.client.imps.update({ name: moving.id, project: 'shop', labels: { tier: 'db' } }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test('#imps.create refuses a taken name without naming an imp that the caller cannot see', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142--shop', image: 'base-1' });

  const made = await ctx.client.tokens.create({
    name: 'shop',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const caller = ctx.buildClient(made.secret);

  await expect(
    caller.imps.create({ name: 'pr-142', project: 'shop', image: 'base-1' }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    message:
      'imp shop/pr-142 would share its host label with another imp; choose another name or project',
    data: { kind: 'imp', name: 'shop/pr-142' },
  });
});

test('#imps.update refuses a move that takes the host label of another imp, and changes nothing', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  await createReadyImp(ctx.client, { name: 'pr-142--shop', image: 'base-1' });

  const moving = await createReadyImp(ctx.client, { name: 'pr-142', image: 'base-1' });

  await expect(ctx.client.imps.update({ name: moving.id, project: 'shop' })).rejects.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('would share its host label with imp pr-142--shop'),
  });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test.each([
  { title: 'a name of two characters', name: 'ab' },
  { title: 'a name that holds --', name: 'pr--142' },
])('#imps.update refuses to move an imp with $title into a project', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const moving = await createReadyImp(ctx.client, { name: row.name, image: 'base-1' });

  await expect(ctx.client.imps.update({ name: moving.id, project: 'shop' })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });

  const after = await ctx.client.imps.get({ name: moving.id });

  expect([after.project, after.labels, after.url]).toStrictEqual([
    moving.project,
    moving.labels,
    moving.url,
  ]);
});

test('#imps.update hides the state of a running imp that leaves the caller’s project while waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const updating = ctx
    .buildCaller(principal)
    .imps.update({ name: seeded.id, vcpus: seeded.vcpus + 1, labels: { tier: 'db' } });

  const outcome = Promise.allSettled([updating]);

  await waitFor(() => {
    // the lock's holder and the call, which has passed the access check
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect([settled, after?.project, after?.labels]).toMatchObject([
    {
      status: 'rejected',
      reason: {
        code: 'NOT_FOUND',
        message: `imp ${seeded.id} not found`,
        data: { kind: 'imp', name: seeded.id },
      },
    },
    'blog',
    seeded.labels,
  ]);
});

test('#imps.update goes on for an imp that moved to another project of the caller while waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop', 'blog'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const updating = ctx.buildCaller(principal).imps.update({ name: seeded.id, httpPort: 3000 });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const updated = await updating;

  expect({ project: updated.result?.project, port: updated.result?.httpPort }).toStrictEqual({
    project: 'blog',
    port: 3000,
  });
});

test('#imps.update uses the placement after waiting when the caller’s project still matches', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const updating = ctx.buildCaller(principal).imps.update({ name: 'shop/pr-142', httpPort: 3000 });

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    labels: { tier: 'db' },
  });

  held.resolve();

  await holding;

  const updated = await updating;

  expect({ labels: updated.result?.labels, port: updated.result?.httpPort }).toStrictEqual({
    labels: { tier: 'db' },
    port: 3000,
  });
});

test('#imps.update requires one grant for the current and requested projects after waiting', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop' });

  const caller = buildMockPrincipal({
    revokedBy: [],
    grants: [
      { scope: 'manage', on: { projects: ['shop', 'blog'] } },
      { scope: 'manage', on: { projects: ['stage'] } },
    ],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);

  const outcome = Promise.allSettled([
    ctx
      .buildCaller(caller)
      .imps.update({ name: seeded.id, project: 'blog', labels: { target: 'blog' } }),
  ]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'stage',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  expect([settled, after?.project, after?.labels]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    'stage',
    seeded.labels,
  ]);
});

test('#imps.create decides again on the grants its token’s row holds when it writes, and makes no imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base-1');

  const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({
    credentialId: token.id,
    revokedBy: [token.id],
    grants: [{ scope: 'manage', on: 'all' }],
  });

  ctx.holdNextCreate();

  const creating = ctx
    .buildCaller(caller)
    .imps.create({ name: 'pr-142', image: 'base-1', project: 'shop' });

  const outcome = Promise.allSettled([creating]);

  await ctx.reachedCreate;

  // the grants narrow to imps with no project after the access check, and the row is still there
  await removeTokenRecord(ctx.db, token.id);

  await writeTokenRecord(
    ctx.db,
    { ...token, grants: [{ scope: 'manage', on: { names: ['plot-*'] } }] },
    [],
  );

  ctx.releaseCreate();

  const [settled] = await outcome;
  const imps = await ctx.db.selectFrom('imps').select('name').execute();

  expect([settled, imps]).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    [],
  ]);
});

test.each([
  { source: 'a template', image: 'tpl', networks: undefined },
  { source: 'a network', image: 'base-1', networks: ['lab'] },
])(
  '#imps.create decides $source again on the grants its token’s row holds when it writes, and makes no imp',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base-1');
    await ctx.client.networks.create({ name: 'lab' });

    await createReadyImp(ctx.client, { name: 'secret', image: 'base-1' });

    await ctx.client.templates.create({ imp: 'secret', name: 'tpl' });

    const token = buildMockTokenRecord({ grants: [{ scope: 'manage', on: 'all' }] });

    await writeTokenRecord(ctx.db, token, []);

    const caller = buildMockPrincipal({
      credentialId: token.id,
      revokedBy: [token.id],
      grants: [{ scope: 'manage', on: 'all' }],
    });

    ctx.holdNextCreate();

    const creating = ctx.buildCaller(caller).imps.create({
      name: 'dev-a',
      image: row.image,
      ...(row.networks !== undefined && { networks: [...row.networks] }),
    });

    const outcome = Promise.allSettled([creating]);

    await ctx.reachedCreate;

    // the grants still cover the new imp, and no longer what it is made from
    await removeTokenRecord(ctx.db, token.id);

    await writeTokenRecord(
      ctx.db,
      { ...token, grants: [{ scope: 'manage', on: { names: ['dev-*'] } }] },
      [],
    );

    ctx.releaseCreate();

    const [settled] = await outcome;
    const imps = await ctx.db.selectFrom('imps').select('name').execute();

    expect([settled, imps]).toMatchObject([
      { status: 'rejected', reason: { code: 'FORBIDDEN' } },
      [{ name: 'secret' }],
    ]);
  },
);

test('#imps.remove refuses a destroy of an imp that moved out of the caller’s project while the call waited on the lock, and leaves the imp and its VM', async () => {
  const ctx = await setupTest();
  const seeded = await seedProjectImp(ctx, { name: 'pr-142', project: 'shop', isRunning: true });

  const principal = buildMockPrincipal({
    revokedBy: [],
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const held = Promise.withResolvers<void>();

  onTestFinished(() => {
    held.resolve();
  });

  const holding = ctx.impd.imps.withImpId(seeded.id, () => held.promise);
  const destroying = ctx.buildCaller(principal).imps.remove({ name: seeded.id });
  const outcome = Promise.allSettled([destroying]);

  await waitFor(() => {
    expect(ctx.impd.imps.countTurnQueue(seeded.id)).toBe(2);
  });

  await updateImpSettings(ctx.db, seeded.id, {
    cpu: seeded.cpu,
    vcpus: seeded.vcpus,
    httpPort: seeded.httpPort,
    project: 'blog',
  });

  held.resolve();

  await holding;

  const [settled] = await outcome;
  const after = await readImpByRef(ctx.db, { kind: 'id', id: seeded.id });

  invariant(after !== undefined);

  const reason: unknown = settled.status === 'rejected' ? settled.reason : null;

  expect({
    settled: reason,
    project: after.project,
    isVmAlive: ctx.fake.alive.has(getStubPid(ctx.fake, after)),
    vmStops: ctx.fake.stops,
  }).toMatchObject({
    settled: { code: 'NOT_FOUND' },
    project: 'blog',
    isVmAlive: true,
    vmStops: [],
  });
});
