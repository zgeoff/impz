import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { copyFile } from 'node:fs/promises';
import { waitForOperation } from '@impz/client';
import {
  createOperationRunner,
  defineOperation,
  queueOperation,
  readOperation,
  readOperationsOfKind,
} from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd, TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { formatOperationPrincipal } from '../../core/events/format-operation-principal';
import { readImpByName } from '../../core/rows/list-imps';
import { requireWithin } from '../../platform/process/require-within';
import { waitForOutcome } from '../../test-utils/core/wait-for-outcome';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedOperation } from '../../test-utils/platform/seed-operation';
import { listTokenRecords } from '../../test-utils/services/list-token-records';
import { removeTokenRecord } from '../../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../../test-utils/services/write-token-record';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';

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
    waitForDeadline: async (id: string) => {
      const schedule = ctx.clock.schedule;
      const registered = Promise.withResolvers<number>();
      const expired: number[] = [];
      const started = ctx.now();

      const timer = spyOn(ctx.clock, 'schedule').mockImplementationOnce((fire, delayMs) => {
        registered.resolve(delayMs);

        return schedule(() => {
          expired.push(ctx.now() - started);

          fire();
        }, delayMs);
      });

      const controller = new AbortController();

      const waiting = ctx.client.operations.wait({ id }, { signal: controller.signal });

      try {
        const delay = await requireWithin(
          Promise.race([registered.promise, waiting]),
          5000,
          () => new Error('operations.wait never scheduled its deadline'),
        );

        invariant(typeof delay === 'number', 'operations.wait answered without a deadline');

        ctx.advance(59_999);

        // Let impd process a fresh read of the same operation before taking the last tick.
        const held = await ctx.client.operations.get({ id });

        // The read and the wait have separate transports. An early answer can still be in flight.
        const outcome = await waitForOutcome(waiting, 200);

        const before = {
          state: held.state,
          expired: [...expired],
          outcome,
        };

        ctx.advance(1);

        invariant(expired.length > 0, 'the deadline did not fire by 60 seconds');

        const answer = await requireWithin(
          waiting,
          5000,
          () => new Error('operations.wait did not answer at its deadline'),
        );

        return { timing: { delay, before, expired }, answer };
      } finally {
        timer.mockRestore();
        controller.abort();
      }
    },
    queueAndRestart: async (
      targetId: string | null,
      kind = 'wood.join',
      parentId: string | null = null,
    ) => {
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
            parentId,
            retryKey: kind === 'imp.new' ? null : `internal-${kind}`,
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
  const created = await ctx.client.imps.startCreate({ name: 'dev' });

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
  const created = await creator.imps.startCreate({ name: 'dev' });

  await waitForOperation(creator, created.id);

  await ctx.client.imps.remove({ name: 'dev' });

  const started = await creator.operations.get({ id: created.id });
  const owned = await ctx.client.operations.get({ id: created.id });

  const hidden = other.operations.get({ id: created.id });

  expect([started.id, owned.id]).toStrictEqual([created.id, created.id]);

  await expect(hidden).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.wait gives the end of a removal to who asked for it, and hides it from others', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const made = await ctx.client.tokens.create({ name: 'owner', scope: 'manage', imps: ['dev'] });
  const other = await ctx.createCaller('other', 'manage', ['dev*']);

  const owner = ctx.buildRawClient(made.secret);
  const held = ctx.fake.hold('stop');

  const removed = await owner.imps.remove({ name: 'dev' });

  const id = removed.operationID ?? '';

  await held.reached;

  held.release();

  const ended = await waitForOperation(owner, id);
  const listed = await owner.operations.list();

  expect([removed.state, ended.state]).toStrictEqual(['running', 'succeeded']);
  expect(listed.map((entry) => entry.id)).toContain(id);

  await expect(other.operations.get({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.cancel refuses a removal that runs, and the imp goes', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const held = ctx.fake.hold('stop');

  const removed = await ctx.buildRawClient('test-token').imps.remove({ name: 'dev' });

  const id = removed.operationID ?? '';

  await held.reached;

  await expect(ctx.client.operations.cancel({ id })).rejects.toMatchObject({ code: 'TOO_LATE' });

  held.release();

  await waitForOperation(ctx.client, id);

  const imps = await ctx.client.imps.list();

  expect(imps).toBeEmpty();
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

test.each([
  { action: 'start', from: 'stop', kind: 'vm.boot' },
  { action: 'wake', from: 'sleep', kind: 'vm.wake' },
  { action: 'sleep', from: null, kind: 'vm.sleep' },
  { action: 'stop', from: null, kind: 'imp.stop' },
] as const)(
  '#operations.list shows the $action that a caller asked for to its readers',
  async (row) => {
    const ctx = await setupTest();
    const imp = await createReadyImp(ctx.client, { name: 'dev' });
    const reader = await ctx.createCaller('reader', 'read', ['dev']);
    const stranger = await ctx.createCaller('stranger', 'manage', ['web']);

    if (row.from !== null) {
      await ctx.client.imps[row.from]({ name: 'dev' });
    }

    const changed = await ctx
      .buildRawClient('test-token')
      .imps[row.action]({ name: 'dev', waitSeconds: 25 });

    const listed = await reader.operations.list();
    const hidden = await stranger.operations.list();

    const shown = listed.find((entry) => entry.id === changed.operationID);

    expect(shown).toMatchObject({ kind: row.kind, impID: imp.id, state: 'succeeded' });
    expect(hidden).toStrictEqual([]);
  },
);

test('#operations.list hides a sleep that impd did on its own', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.imps.sleepAllImps();

  const slept = await ctx.db
    .selectFrom('operations')
    .select('id')
    .where('kind', '=', 'vm.sleep')
    .execute();

  const listed = await ctx.client.operations.list();

  expect(slept).toHaveLength(1);
  expect(listed.map((entry) => entry.kind)).toStrictEqual(['imp.create']);
});

test('#operations.list hides the sleep of an idle imp that made room for a start, which answers with its boot', async () => {
  const ctx = await setupTest({
    env: { IMP_RAM_BUDGET_MIB: '1000', IMP_BOOT_RESERVE_PERCENT: '100' },
  });

  const big = await createReadyImp(ctx.client, { name: 'big', memoryMib: 720 });

  await ctx.client.imps.stop({ name: 'big' });

  await createReadyImp(ctx.client, { name: 'idle', memoryMib: 512 });

  const changed = await ctx
    .buildRawClient('test-token')
    .imps.start({ name: 'big', waitSeconds: 25 });

  const started = await ctx.client.operations.get({ id: changed.operationID ?? '' });
  const listed = await ctx.client.operations.list();
  const idle = await ctx.client.imps.get({ name: 'idle' });

  expect([started.kind, started.impID, idle.state]).toStrictEqual(['vm.boot', big.id, 'sleeping']);
  expect(listed.map((entry) => entry.kind)).not.toContain('vm.sleep');
});

test('#operations.cancel refuses a sleep that a caller asked for, and the imp sleeps', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  const held = ctx.fake.hold('sleep');

  const changed = await ctx.buildRawClient('test-token').imps.sleep({ name: 'dev' });

  const id = changed.operationID ?? '';

  await held.reached;

  await expect(ctx.client.operations.cancel({ id })).rejects.toMatchObject({ code: 'TOO_LATE' });

  held.release();

  await waitForOperation(ctx.client, id);

  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect(imp.state).toBe('sleeping');
});

test('#operations.wait lasts until the cold boot that follows a wake whose memory did not load', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('load', 'fail');

  const held = ctx.fake.hold('boot');

  const changed = await ctx.buildRawClient('test-token').imps.wake({ name: 'dev' });

  const id = changed.operationID ?? '';
  const waiting = ctx.client.operations.wait({ id });

  await held.reached;

  const whileBooting = await ctx.client.operations.get({ id });
  const outcome = await waitForOutcome(waiting, 200);

  ctx.advance(1000);
  held.release();

  const ended = await waiting;
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect([whileBooting.state, outcome, imp.state]).toStrictEqual(['running', 'hung', 'running']);

  expect([ended.state, ended.error, ended.endedAt?.getTime()]).toStrictEqual([
    'succeeded',
    null,
    ctx.now(),
  ]);
});

test('#operations.get gives no detail of a start that failed unexpectedly, after a restart too', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.stop({ name: 'dev' });

  ctx.fake.queue('boot', 'fail');

  const changed = await ctx
    .buildRawClient('test-token')
    .imps.start({ name: 'dev', waitSeconds: 25 });

  const id = changed.operationID ?? '';

  const before = await ctx.client.operations.get({ id });

  await ctx.restartImpd();

  const after = await ctx.client.operations.get({ id });

  const failure = { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' };

  expect([changed.error, before.error, after.error]).toStrictEqual([failure, failure, failure]);
});

test.each([
  {
    copy: 'a checkpoint',
    start: (client: ReturnType<TestImpd['buildRawClient']>) =>
      client.checkpoints.create({ name: 'dev', label: 'before', waitSeconds: 25 }),
  },
  {
    copy: 'a template',
    start: (client: ReturnType<TestImpd['buildRawClient']>) =>
      client.templates.create({ imp: 'dev', name: 'tools', waitSeconds: 25 }),
  },
])('#operations.get gives no detail of $copy whose disk copy failed unexpectedly', async (row) => {
  const disk = { isBroken: false };

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      if (disk.isBroken) {
        throw Object.assign(new Error(`no such file, open '${source}'`), { code: 'ENOENT' });
      }

      await copyFile(source, target);
    },
  });

  await createReadyImp(ctx.client, { name: 'dev' });

  disk.isBroken = true;

  const changed = await row.start(ctx.buildRawClient('test-token'));
  const read = await ctx.client.operations.get({ id: changed.operationID ?? '' });

  const failure = { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' };

  expect([changed.error, read.state, read.error]).toStrictEqual([failure, 'failed', failure]);
});

test('#operations.list returns the newest operations first, and only those the caller may see', async () => {
  const ctx = await setupTest();
  const dev = await ctx.client.imps.startCreate({ name: 'dev' });

  ctx.advance(1000);

  const web = await ctx.client.imps.startCreate({ name: 'web' });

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

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  const refused = ctx.buildClient(made.secret).operations.cancel({ id: created.id });

  await expect(refused).rejects.toMatchObject({ code: 'FORBIDDEN' });

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect([ended.state, ended.cancelRequested]).toStrictEqual(['succeeded', false]);
});

test('#operations.cancel rechecks narrowed grants before writing, leaving the create running', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  onTestFinished(() => {
    gate.resolve(undefined);
  });

  const made = await ctx.client.tokens.create({ name: 'manager', scope: 'manage', imps: ['dev'] });
  const tokens = await listTokenRecords(ctx.db);

  const token = tokens.find((row) => row.name === made.token.name);

  invariant(token);

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  const runner = ctx.impd.governed.operations;
  const cancel = runner.cancel;

  const cancelling = spyOn(runner, 'cancel').mockImplementation(async (id, check) => {
    await removeTokenRecord(ctx.db, token.id);

    await writeTokenRecord(
      ctx.db,
      { ...token, grants: [{ scope: 'read', on: { names: ['dev'] } }] },
      [],
    );

    return cancel(id, check);
  });

  onTestFinished(() => {
    cancelling.mockRestore();
  });

  await expect(
    ctx.buildClient(made.secret).operations.cancel({ id: created.id }),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });

  gate.resolve(undefined);

  const ended = await waitForOperation(ctx.client, created.id);

  expect([cancelling.mock.calls.length, ended.state, ended.cancelRequested]).toStrictEqual([
    1,
    'succeeded',
    false,
  ]);
});

test('#operations.wait hides a restore when the caller loses its read grant while waiting', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'larch' });

  const id = await seedOperation(ctx.db, {
    kind: 'imp.restore',
    params: {},
    targetId: imp.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  const made = await ctx.client.tokens.create({ name: 'reader', scope: 'read', imps: ['larch'] });
  const tokens = await listTokenRecords(ctx.db);

  const token = tokens.find((row) => row.name === made.token.name);

  invariant(token);

  const runner = ctx.impd.governed.operations;
  const readParked = runner.readParked;
  const waitingOnRestore = Promise.withResolvers<undefined>();

  const parkingCheck = spyOn(runner, 'readParked').mockImplementation((operationID) => {
    const parked = readParked(operationID);

    if (operationID === id) {
      waitingOnRestore.resolve(undefined);
    }

    return parked;
  });

  const controller = new AbortController();

  onTestFinished(() => {
    controller.abort();
    parkingCheck.mockRestore();
  });

  const waiting = ctx
    .buildClient(made.secret)
    .operations.wait({ id }, { signal: controller.signal });

  const started = await Promise.race([waitingOnRestore.promise, waiting]);

  expect(started).toBeUndefined();

  await removeTokenRecord(ctx.db, token.id);

  await writeTokenRecord(
    ctx.db,
    { ...token, grants: [{ scope: 'read', on: { names: ['spruce'] } }] },
    [],
  );

  ctx.advance(60_000);

  await expect(waiting).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#operations.wait returns continuing work at 60 s when a failed wake still boots cold', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.fake.queue('load', 'fail');

  const boot = ctx.fake.hold('boot');

  const changed = await ctx.buildRawClient('test-token').imps.wake({ name: 'dev' });

  const id = changed.operationID;

  invariant(typeof id === 'string' && id.length > 0);

  await boot.reached;

  try {
    const result = await ctx.waitForDeadline(id);

    expect(result.timing).toStrictEqual({
      delay: 60_000,
      before: { state: 'running', outcome: 'hung', expired: [] },
      expired: [60_000],
    });

    expect(result.answer).toMatchObject({ state: 'running', error: null, endedAt: null });
  } finally {
    boot.release();
  }

  await waitForOperation(ctx.client, id);
});

test('#operations.cancel lets only a host manager cancel a live backup capture', async () => {
  const clones = { after: (): Promise<void> => Promise.resolve() };

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await copyFile(source, target);

      await clones.after();
    },
  });

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const manager = await ctx.createCaller('manager', 'manage', ['ash']);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const work = ctx.impd.backupWork;

  clones.after = () => {
    entered.resolve();

    return release.promise;
  };

  const captured = toSettledResult(
    ctx.imps.withImp({ id: imp.id, by: 'impd' }, (held) =>
      ctx.impd.copyWork.captureDisk(held, {
        id: 'bk-ash',
        kind: 'backup',
        disk: 'best-effort',
        holds: [{ holder: work.runHold.holder, label: null }],
        principal: 'impd',
      }),
    ),
  );

  try {
    await entered.promise;

    const operations = await ctx.client.operations.list();

    const open = operations.find((entry) => entry.kind === 'files.capture');

    invariant(open, 'the capture is still in its stage');

    const listed = await manager.operations.list();
    const denied = await toSettledResult(manager.operations.cancel({ id: open.id }));
    const before = await ctx.client.operations.get({ id: open.id });
    const cancelled = await ctx.client.operations.cancel({ id: open.id });

    expect({
      target: open.impID,
      listed: listed.some((entry) => entry.id === open.id),
      denied,
      requestedBeforeHost: before.cancelRequested,
      requestedByHost: cancelled.cancelRequested,
    }).toStrictEqual({
      target: null,
      listed: false,
      denied: { status: 'rejected', reason: expect.objectContaining({ code: 'NOT_FOUND' }) },
      requestedBeforeHost: false,
      requestedByHost: true,
    });
  } finally {
    release.resolve();

    await captured;
  }

  const [ended] = await readOperationsOfKind(ctx.db, 'files.capture');

  expect(ended?.state).toBe('cancelled');
});

test('#operations.list shows the template that a caller asked for to its readers, and not the copy inside it', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  await ctx.client.templates.create({ imp: 'ash', name: 'tools' });

  const reader = await ctx.createCaller('reader', 'read', ['ash']);
  const stranger = await ctx.createCaller('stranger', 'manage', ['web']);
  const listed = await reader.operations.list();
  const hidden = await stranger.operations.list();

  expect(
    listed.map((entry) => ({ kind: entry.kind, impID: entry.impID, state: entry.state })),
  ).toIncludeSameMembers([
    { kind: 'imp.create', impID: imp.id, state: 'succeeded' },
    { kind: 'template.make', impID: imp.id, state: 'succeeded' },
  ]);

  expect(hidden).toStrictEqual([]);
});

test('#operations.list gives the end of a checkpoint to the readers of its imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const taken = await ctx
    .buildRawClient('test-token')
    .checkpoints.create({ name: 'ash', label: 'dawn', waitSeconds: 25 });

  const reader = await ctx.createCaller('reader', 'read', ['ash']);
  const stranger = await ctx.createCaller('stranger', 'manage', ['web']);
  const listed = await reader.operations.list();
  const hidden = await stranger.operations.list();

  expect(listed.find((entry) => entry.id === taken.operationID)).toStrictEqual({
    id: expect.any(String),
    kind: 'files.capture',
    impID: imp.id,
    parentID: null,
    state: 'succeeded',
    retryKey: null,
    currentStep: null,
    steps: [
      {
        name: 'stage',
        state: 'succeeded',
        startedAt: expect.any(Date),
        endedAt: expect.any(Date),
      },
      {
        name: 'commit',
        state: 'succeeded',
        startedAt: expect.any(Date),
        endedAt: expect.any(Date),
      },
    ],
    result: null,
    error: null,
    cancelRequested: false,
    principal: { iss: expect.any(String), sub: 'token:root' },
    revision: expect.any(Number),
    createdAt: expect.any(Date),
    startedAt: expect.any(Date),
    endedAt: expect.any(Date),
  });

  expect(hidden).toStrictEqual([]);
});

test('#operations.list leaves out the copy of a backup once it has ended', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  await ctx.imps.withImp({ id: imp.id, by: 'impd' }, (held) =>
    ctx.impd.copyWork.captureDisk(held, {
      id: 'bk-ash',
      kind: 'backup',
      disk: 'best-effort',
      holds: [{ holder: ctx.impd.backupWork.runHold.holder, label: null }],
      principal: 'impd',
    }),
  );

  const listed = await ctx.client.operations.list();

  expect(listed.map((entry) => entry.kind)).toStrictEqual(['imp.create']);
});

test('#operations.cancel hides an existing backup capture whose target names the source imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const manager = await ctx.createCaller('manager', 'manage', ['ash']);

  const id = await seedOperation(ctx.db, {
    kind: 'files.capture',
    params: { kind: 'backup', impID: imp.id },
    targetId: imp.id,
    state: 'queued',
    nowMs: ctx.now(),
  });

  const seen = await ctx.client.operations.get({ id });
  const denied = await toSettledResult(manager.operations.cancel({ id }));

  expect({ target: seen.impID, denied }).toStrictEqual({
    target: null,
    denied: { status: 'rejected', reason: expect.objectContaining({ code: 'NOT_FOUND' }) },
  });
});

test('#operations.cancel leaves a completed checkpoint copy ready for publication', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const manager = await ctx.createCaller('manager', 'manage', ['ash']);

  const definition = defineOperation({
    kind: 'files.capture',
    parseParams: () => ({}),
    steps: {
      stage: {
        onRestart: 'fail',
        run: () => Promise.resolve({ result: { sizeBytes: 0, wasPending: false } }),
      },
      commit: { kind: 'final', onRestart: 'rerun', run: () => Promise.resolve({ kind: 'done' }) },
    },
  });

  const cut = buildOperationKiller({
    step: { kind: definition.kind, name: 'stage' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const db = cut.wrap(ctx.db);

  const runner = createOperationRunner({
    ids: buildTimeSortedIds(),
    pause: () => Promise.resolve(),
    withTransaction: (run) => db.transaction().execute(run),
    definitions: [definition],
    changes: db.log.changes,
    now: ctx.now,
    log: { warning: () => {} },
  });

  const queued = await runner.start(definition, {
    params: {},
    principal: 'impd',
    parentId: null,
    retryKey: null,
    targetId: imp.id,
  });

  ignoreRejection(runner.run(queued.operationId), 'the capture stops before publication starts');

  await cut.stopped;

  const before = await readOperation(ctx.db, queued.operationId);

  expect(before?.steps.map((step) => [step.name, step.state])).toStrictEqual([
    ['stage', 'succeeded'],
    ['commit', 'queued'],
  ]);

  await expect(manager.operations.cancel({ id: queued.operationId })).rejects.toMatchObject({
    code: 'TOO_LATE',
  });

  const after = await readOperation(ctx.db, queued.operationId);

  expect(after?.cancelRequested).toBeFalse();
});

test('#operations.cancel names the imp it reached in the audit log', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.startCreate({ name: 'dev', project: 'shop' });

  await waitForOperation(ctx.client, created.id);

  await expect(ctx.client.operations.cancel({ id: created.id })).rejects.toMatchObject({
    code: 'TOO_LATE',
  });

  await waitFor(async () => {
    const calls = await ctx.client.audit.calls({});

    expect(calls.filter((call) => call.procedure === 'operations.cancel')).toStrictEqual([
      {
        at: expect.any(Date),
        procedure: 'operations.cancel',
        actor: 'token',
        actorName: 'root',
        imp: 'shop/dev',
        outcome: 'TOO_LATE',
        durationMs: expect.any(Number),
      },
    ]);
  });
});

test('#operations.cancel refuses a create that has ended, and its outcome stands', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.startCreate({ name: 'dev' });
  const ended = await waitForOperation(ctx.client, created.id);

  await expect(ctx.client.operations.cancel({ id: created.id })).rejects.toMatchObject({
    code: 'TOO_LATE',
  });

  const after = await ctx.client.operations.get({ id: created.id });

  expect(after).toStrictEqual(ended);
});

test('#operations.cancel refuses a create whose last step has started', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'dev' });

  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<undefined>();

  const definition = defineOperation({
    kind: 'imp.new',
    parseParams: () => ({}),
    steps: {
      disk: { onRestart: 'rerun', run: () => Promise.resolve({}) },
      boot: { onRestart: 'rerun', run: () => Promise.resolve({}) },
      finish: {
        kind: 'final',
        onRestart: 'rerun',
        run: async () => {
          started.resolve(undefined);

          await gate.promise;

          return { kind: 'done' as const };
        },
      },
    },
  });

  const runner = createOperationRunner({
    ids: buildTimeSortedIds(),
    pause: () => Promise.resolve(),
    withTransaction: (run) => ctx.db.transaction().execute(run),
    definitions: [definition],
    changes: ctx.db.log.changes,
    now: ctx.now,
    log: { warning: () => {} },
  });

  const queued = await runner.start(definition, {
    params: {},
    principal: formatOperationPrincipal({ iss: 'impd', sub: 'token:root' }),
    parentId: null,
    retryKey: null,
    targetId: imp.id,
  });

  const running = runner.run(queued.operationId);

  await started.promise;

  const cancelled = await toSettledResult(ctx.client.operations.cancel({ id: queued.operationId }));

  gate.resolve(undefined);

  await running;

  const after = await readOperation(ctx.db, queued.operationId);

  expect({ cancelled, state: after?.state }).toMatchObject({
    cancelled: { status: 'rejected', reason: { code: 'TOO_LATE' } },
    state: 'succeeded',
  });
});

test('#operations.cancel refuses a create that is parked at its last step', async () => {
  const ctx = await setupTest();

  // each run of the last step fails at its commit, and leaves the create open
  await runSql(
    ctx.db,
    "CREATE TRIGGER refuse_end BEFORE UPDATE OF state ON operation_steps WHEN NEW.name = 'finish' AND NEW.state = 'succeeded' BEGIN SELECT RAISE(ABORT, 'no end'); END",
  );

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toHaveLength(1);
  });

  await expect(ctx.client.operations.cancel({ id: created.id })).rejects.toMatchObject({
    code: 'TOO_LATE',
  });
});

test('#operations.wait returns the open operation after 60 s', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;

      await Bun.write(target, Bun.file(source));
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  await waitFor(async () => {
    const operation = await ctx.client.operations.get({ id: created.id });

    expect(operation.currentStep).toBe('disk');
  });

  try {
    const result = await ctx.waitForDeadline(created.id);

    expect(result.timing).toStrictEqual({
      delay: 60_000,
      before: { state: 'running', outcome: 'hung', expired: [] },
      expired: [60_000],
    });

    expect(result.answer).toMatchObject({ state: 'running', currentStep: 'disk' });
  } finally {
    gate.resolve(undefined);
  }

  await waitForOperation(ctx.client, created.id);
});

test('#imps.create refuses a retry once the caller can no longer read the imp', async () => {
  const ctx = await setupTest();

  const made = await ctx.client.tokens.create({
    name: 'ci',
    grants: [{ scope: 'manage', on: { projects: ['shop'] } }],
  });

  const caller = ctx.buildClient(made.secret);
  const input = { name: 'web', project: 'shop', image: 'ubuntu', retryKey: 'orchard-1' };

  const first = await caller.imps.startCreate(input);

  await waitForOperation(caller, first.id);

  await ctx.client.imps.update({ name: 'shop/web', project: 'vault' });

  const retried = caller.imps.startCreate(input);

  await expect(retried).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'operation', name: 'orchard-1' },
  });

  await expect(retried).rejects.not.toHaveProperty('message', expect.stringContaining(first.id));
});

test('#operations.cancel removes the imp of a create that has run no step yet', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.startCreate({ name: 'dev' });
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

test('#operations.cancel refuses a restore once swap starts and keeps its result private through completion', async () => {
  const swapping = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const backend = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...backend,
        swapDisk: async (id, work, mark) => {
          swapping.resolve();

          await finish.promise;

          return backend.swapDisk(id, work, mark);
        },
      };
    },
  });

  const imp = await createReadyImp(ctx.client, { name: 'hazel' });

  await ctx.client.checkpoints.create({ name: 'hazel', label: 'dawn' });

  const reader = await ctx.createCaller('observer', 'read', ['hazel']);
  const stranger = await ctx.createCaller('visitor', 'manage', ['spruce']);

  ctx.advance(1000);

  const restoring = ctx.client.checkpoints.restore({ name: 'hazel', checkpoint: 'dawn' });

  onTestFinished(async () => {
    finish.resolve();

    await Promise.allSettled([restoring]);
  });

  await Promise.race([swapping.promise, restoring]);

  ctx.advance(1000);

  await createReadyImp(ctx.client, { name: 'fir' });

  const [active] = await ctx.client.operations.list({ limit: 1 });

  invariant(active);

  const id = active.id;

  const seen = await reader.operations.get({ id });

  const waiting = reader.operations.wait({ id });

  await expect(stranger.operations.get({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  await expect(ctx.client.operations.cancel({ id })).rejects.toMatchObject({
    code: 'TOO_LATE',
    defined: true,
  });

  finish.resolve();

  const restored = await restoring;
  const ended = await waiting;
  const [listed] = await reader.operations.list({ limit: 1 });
  const detail = await reader.operations.get({ id });

  expect(seen).toStrictEqual(active);

  expect([
    active.kind,
    active.impID,
    active.state,
    active.currentStep,
    active.result,
  ]).toStrictEqual(['imp.restore', imp.id, 'running', 'swap', null]);

  expect([restored.id, ended.id, ended.state, ended.result, ended.cancelRequested]).toStrictEqual([
    imp.id,
    id,
    'succeeded',
    null,
    false,
  ]);

  expect(listed).toStrictEqual(ended);
  expect(detail).toStrictEqual(ended);

  await expect(ctx.client.operations.cancel({ id })).rejects.toMatchObject({ code: 'TOO_LATE' });
});

test('#operations.cancel checks manage on the restore target and accepts a repeat during undo', async () => {
  const staging = Promise.withResolvers<void>();
  const staged = Promise.withResolvers<void>();
  const undoing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const backend = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...backend,
        stageDisk: async (work, files) => {
          const mark = await backend.stageDisk(work, files);

          staging.resolve();

          await staged.promise;

          return mark;
        },
        dropStage: async (work) => {
          undoing.resolve();

          await finish.promise;

          return backend.dropStage(work);
        },
      };
    },
  });

  await createReadyImp(ctx.client, { name: 'cedar' });

  await ctx.client.checkpoints.create({ name: 'cedar', label: 'sprout' });

  const token = await ctx.client.tokens.create({
    name: 'observer',
    grants: [
      { scope: 'read', on: { names: ['cedar'] } },
      { scope: 'manage', on: { names: ['elm'] } },
    ],
  });

  const reader = ctx.buildClient(token.secret);
  const restoring = ctx.client.checkpoints.restore({ name: 'cedar', checkpoint: 'sprout' });

  onTestFinished(async () => {
    staged.resolve();
    finish.resolve();

    await Promise.allSettled([restoring]);
  });

  await Promise.race([staging.promise, restoring]);

  const operations = await reader.operations.list();

  const restore = operations.find((operation) => operation.kind === 'imp.restore');

  invariant(restore);

  const id = restore.id;

  await expect(reader.operations.cancel({ id })).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const before = await reader.operations.get({ id });
  const first = await ctx.client.operations.cancel({ id });

  staged.resolve();

  await Promise.race([undoing.promise, restoring]);

  const undo = await reader.operations.get({ id });
  const repeated = await ctx.client.operations.cancel({ id });

  finish.resolve();

  await expect(restoring).rejects.toMatchObject({ code: 'CANCELLED' });

  const ended = await reader.operations.wait({ id });

  expect([before.cancelRequested, first.cancelRequested, ended.state]).toStrictEqual([
    false,
    true,
    'cancelled',
  ]);

  expect(repeated).toStrictEqual(undo);
});

test('#operations.wait and the next wake explain a failed undo without publishing paths', async () => {
  const ctx = await setupTest({
    createStorage: (dataDir) => ({
      ...createXfsBackend({ dataDir, run: runCommand, now: Date.now, cloneFile: copyFile }),
      stageDisk: () => Promise.reject(new Error('Read failed at /private/disk')),
      dropStage: () => Promise.reject(new Error('Remove failed at /private/stage')),
    }),
  });

  await createReadyImp(ctx.client, { name: 'sedge' });

  await ctx.client.checkpoints.create({ name: 'sedge', label: 'older' });

  const why = 'Recovery must finish undoing the restore before you can use this imp.';

  await expect(
    ctx.client.checkpoints.restore({ name: 'sedge', checkpoint: 'older' }),
  ).rejects.toMatchObject({ code: 'PARKED', message: expect.stringContaining(why) });

  const operations = await ctx.client.operations.list();

  const work = operations.find((entry) => entry.kind === 'imp.restore');

  invariant(work);

  const waiting = await ctx.client.operations.wait({ id: work.id });

  expect(waiting.parked).toStrictEqual({ why });

  await expect(ctx.client.imps.wake({ name: 'sedge' })).rejects.toMatchObject({
    code: 'PARKED',
    data: { operationID: work.id, why },
  });
});

test('#operations.wait explains a parked swap without publishing the disk path', async () => {
  const ctx = await setupTest({
    createStorage: (dataDir) => ({
      ...createXfsBackend({ dataDir, run: runCommand, now: Date.now, cloneFile: copyFile }),
      swapDisk: () => Promise.resolve({ kind: 'unsettled', why: 'Cannot find /private/disk' }),
    }),
  });

  await createReadyImp(ctx.client, { name: 'beech' });

  await ctx.client.checkpoints.create({ name: 'beech', label: 'dawn' });

  const why = 'The disk swap could not finish. Recovery must establish which disk is in place.';

  const restored = await ctx.buildRawClient('test-token').checkpoints.restore({
    name: 'beech',
    checkpoint: 'dawn',
    waitSeconds: 25,
  });

  expect(restored).toStrictEqual({
    operationID: expect.any(String),
    state: 'parked',
    result: null,
    error: { code: 'PARKED', message: expect.stringContaining(why) },
  });

  await expect(ctx.client.imps.wake({ name: 'beech' })).rejects.toMatchObject({
    code: 'PARKED',
    data: { why },
  });

  const operations = await ctx.client.operations.list();

  const active = operations.find((operation) => operation.kind === 'imp.restore');

  invariant(active);

  const answer = await ctx.client.operations.wait({ id: active.id, revision: active.revision });

  expect(answer).toStrictEqual({
    ...active,
    result: null,
    state: 'parked',
    parked: { why },
    error: { code: 'PARKED', message: why },
  });

  await expect(ctx.client.operations.cancel({ id: active.id })).rejects.toMatchObject({
    code: 'TOO_LATE',
  });
});

test('#operations.list lists a parked restore once and hides it from a caller without read access', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const id = await ctx.queueAndRestart(imp.id, 'imp.restore');
  const reader = await ctx.createCaller('observer', 'read', ['ash']);
  const stranger = await ctx.createCaller('visitor', 'manage', ['spruce']);
  const visible = await reader.operations.list();
  const hidden = await stranger.operations.list();
  const waited = await reader.operations.wait({ id });

  expect(visible.filter((operation) => operation.id === id)).toStrictEqual([waited]);
  expect(hidden).toStrictEqual([]);

  expect(waited.parked).toStrictEqual({
    why: 'The restore needs recovery before it can continue.',
  });

  expect(waited.retryKey).toBeNull();

  const cancelled = await ctx.client.operations.cancel({ id });

  expect(cancelled).toStrictEqual(waited);

  await expect(stranger.operations.wait({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test.each(['vm.restore-boot', 'vm.template-restore'])(
  '#operations.list hides a parked restore child of kind %s from every operation route',
  async (kind) => {
    const ctx = await setupTest();
    const imp = await createReadyImp(ctx.client, { name: 'maple' });
    const parentId = await ctx.queueAndRestart(imp.id, 'imp.restore');
    const id = await ctx.queueAndRestart(imp.id, kind, parentId);
    const visible = await ctx.client.operations.list();

    expect(visible.filter((item) => item.state === 'parked').map((item) => item.id)).toStrictEqual([
      parentId,
    ]);

    await expect(ctx.client.operations.get({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ctx.client.operations.wait({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ctx.client.operations.cancel({ id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  },
);

test.each(['vm.restore-boot', 'vm.template-restore'])(
  '#imps.wake withholds the driver error when only a %s child is parked',
  async (kind) => {
    const ctx = await setupTest();
    const imp = await createReadyImp(ctx.client, { name: 'hazel' });
    const id = await ctx.queueAndRestart(imp.id, kind);

    await expect(ctx.client.imps.wake({ name: 'hazel' })).rejects.toMatchObject({
      code: 'PARKED',
      data: { operationID: id, why: 'The restore needs recovery before it can continue.' },
    });
  },
);

test('#operations.get hides internal failure details for a completed restore', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'larch' });

  const id = await seedOperation(ctx.db, {
    kind: 'imp.restore',
    params: { storageKey: '/private/disk' },
    targetId: imp.id,
    state: 'ended',
    nowMs: ctx.now(),
  });

  const seen = await ctx.client.operations.get({ id });

  expect({
    state: seen.state,
    result: seen.result,
    error: seen.error,
    step: seen.steps[0]?.error,
  }).toStrictEqual({
    state: 'failed',
    result: null,
    error: { code: 'step_failed', message: 'The restore failed.' },
    step: undefined,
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

test('#operations.list shows why a create that impd made for its own work is parked', async () => {
  const ctx = await setupTest({
    env: { IMP_RAM_BUDGET_MIB: '256' },
    createStorage: (dataDir) => ({
      ...createXfsBackend({ dataDir, run: runCommand, now: Date.now, cloneFile: copyFile }),
      removeImpDisk: () => Promise.reject(new Error('the disk is busy')),
    }),
  });

  const image = await ctx.impd.images.readImage('ubuntu');

  invariant(image, 'The test made the image.');

  const created = await ctx.impd.governed.creates.runCreate({
    params: { name: 'fern' },
    principal: null,
    readInput: () => Promise.resolve({ name: 'fern', image, memoryMib: 512 }),
  });

  expect(created).toMatchObject({ kind: 'refused', code: 'RAM_BUDGET_EXCEEDED' });

  const listed = await ctx.client.operations.list();

  expect(listed).toStrictEqual([
    expect.objectContaining({
      kind: 'imp.create',
      principal: null,
      state: 'parked',
      parked: { why: 'disk: the disk is busy' },
      error: { code: 'PARKED', message: 'disk: the disk is busy' },
    }),
  ]);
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
    data: { operationID: id, why: 'no operation of kind wood.join is defined' },
  });
});

test.each(['wake', 'wait', 'now'] as const)(
  '#openGuest with %s refuses the running guest of an imp whose create steps changed',
  async (mode) => {
    const ctx = await setupTest();
    const imp = await createReadyImp(ctx.client, { name: 'fern' });
    const id = await ctx.queueAndRestart(imp.id, 'imp.new');

    await expect(
      ctx.imps.openGuest({ id: imp.id, by: 'impd' }, { countAs: 'exec', mode }),
    ).rejects.toMatchObject({
      code: 'PARKED',
      data: { operationID: id },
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

test('#imps.get allows only a removal for an imp with parked work', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  await ctx.queueAndRestart(imp.id);

  const shown = await ctx.client.imps.get({ name: 'fern' });

  expect(shown.allowedActions).toStrictEqual(['remove']);
});

test('#imps.explain names the parked work on an imp, and why it waits', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const operationID = await ctx.queueAndRestart(imp.id);
  const explained = await ctx.client.imps.explain({ name: 'fern' });

  expect(explained.parked).toStrictEqual({
    operationID,
    why: 'no operation of kind wood.join is defined',
  });
});

test('#imps.wake ignores a parked save of files, which does not hold the imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });
  const id = await ctx.queueAndRestart(imp.id, 'artifact-create');
  const woke = await ctx.client.imps.wake({ name: 'fern' });
  const operation = await ctx.client.operations.get({ id });

  expect([woke.state, operation.state]).toStrictEqual(['running', 'parked']);
});

test('#operations.get keeps a deferred create untouched while another operation parks its imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'fern' });

  const step = { onRestart: 'rerun' as const, run: () => Promise.resolve({}) };

  const definition = defineOperation({
    kind: 'imp.new',
    parseParams: () => ({}),
    isRecoveryDeferred: true,
    steps: { disk: step, boot: step, finish: step },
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
    await ctx.imps.waitForLifecycle();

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
