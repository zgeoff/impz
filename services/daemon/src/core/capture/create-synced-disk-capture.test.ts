import { expect, mock, onTestFinished, test } from 'bun:test';
import { dirname, join } from 'node:path';
import type { Request } from '@impz/agent-protocol';
import {
  appendEvent,
  pruneEvents,
  pruneOperations,
  readOpenOperations,
  readOperationsOfKind,
} from '@impz/durable';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import {
  appendCheckpointEvent,
  listCheckpoints,
} from '../../features/checkpoints/checkpoint-record';
import { captureHooks } from '../../impd/create-impd';
import { createImpdOperations } from '../../impd/register-reconcilers';
import { readImpById } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { writeToDiskAsync } from '../../platform/process/write-to-disk-async';
import { buildKillPoints } from '../../test-utils/platform/build-kill-points';
import { buildTransactionFailure } from '../../test-utils/platform/build-transaction-failure';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { buildStubZfs } from '../../test-utils/vm/build-stub-zfs';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';
import { seedLegacyZfsImage } from '../../test-utils/vm/seed-legacy-zfs-image';
import { sendFreeze, sendThawProof } from '../../vm/agent-client/send-agent-request';
import { buildOperationHolder } from '../../vm/storage/artifacts/build-operation-holder';
import { createArtifactOperation } from '../../vm/storage/artifacts/create-artifact-operation';
import { removeOperationHolder } from '../../vm/storage/artifacts/remove-operation-holder';
import { isRoomFailure } from '../../vm/storage/is-room-failure';
import { writeDiskPart } from '../../vm/storage/write-disk-part';
import { createZfsBackend } from '../../vm/storage/zfs/zfs-backend';
import { createFiles } from '../files/create-files';
import { createTransactions } from '../tables/create-transactions';
import type { FilesID } from '../tables/types';
import { CAPTURE_KIND, createCaptureOperation } from './create-capture-operation';
import type { CaptureDiskRequest } from './create-capture-operation';
import { createSyncedDiskCapture } from './create-synced-disk-capture';

type ParkedCapture = ReturnType<ReturnType<typeof createImpdOperations>['listParked']>[number];

async function setupTest(options: Pick<TestImpdOptions, 'createStorage'> = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const requests: Request[] = [];
  const failure = buildTransactionFailure();

  const harness = await startTestImpd(stack, {
    ...options,
    frozenClockMs: Date.UTC(2026, 5, 1),
    wrapDatabase: failure.wrap,
    guest: {},
    onGuestRequest: (request) => {
      requests.push(request);
    },
  });

  const copyDisk = mock(harness.storage.captureArtifactDisk);
  const renameDisk = mock(harness.storage.renameArtifact);
  const removeDisk = mock(harness.storage.removeArtifact);

  const flushDisk = mock(async (key: string) => {
    const disk = await harness.storage.openPart(key, 'disk');

    await writeToDiskAsync([disk, dirname(disk)]);
  });

  const readThawProof = mock((): 'unknown' | 'held' | 'expired' => 'unknown');
  const readMonotonic = mock(harness.now);
  const readJournalNow = mock(harness.now);
  const ids = buildTimeSortedIds();

  const createStack = (cut = buildKillPoints(() => false)) => {
    const db = failure.wrap(cut.wrapDatabase(harness.db));
    const transactions = createTransactions(db);
    const rename = (from: string, to: string) => cut.wrapCall('rename', () => renameDisk(from, to));

    const legacy = createArtifactOperation({
      db,
      storage: { ...harness.storage, renameArtifact: rename },
      now: harness.now,
      writeTree: () => Promise.reject(new Error('This checkpoint has no tar source.')),
      writeFiles: writeDiskPart,
    });

    const recovery = captureHooks.withLegacyCheckpointRecovery(db, legacy.definition);

    const operation = createCaptureOperation({
      db,
      transactions,
      files: createFiles(transactions),
      storage: {
        copy: (key, impID) => cut.wrapCall('copy', () => copyDisk(key, impID)),
        flush: flushDisk,
        rename,
        remove: (key) => cut.wrapCall('discard-capture', () => removeDisk(key)),
      },
      onPublished: captureHooks.appendCapturedCheckpoint,
      isRoomFailure,
      findRunner: () => runner,
      findMemory: () => {
        throw new Error('This capture takes no memory.');
      },
    });

    const runner = createImpdOperations({
      db,
      now: readJournalNow,
      pause: harness.clock.sleep,
      ids,
      definitions: [operation.definition, recovery.definition],
    });

    const synced = createSyncedDiskCapture({
      capture: operation.capture,
      monotonicNow: readMonotonic,
      requireRoom: () => harness.diskBudget.requireRoom(0),
      requireRunning: harness.imps.requireRunningImp,
      freezer: (imp) => {
        const dial = harness.imps.dialImp(imp);

        return {
          freeze: () => sendFreeze(dial, 10_000),
          thaw: async () => {
            await sendThawProof(dial);

            return readThawProof();
          },
        };
      },
    });

    return {
      runner,
      recover: async () => {
        await recovery.recoverEnded();
        await recovery.recover(runner.recover);
      },
      createLegacy: async (id: string, impID: string) => {
        legacy.markLive(id);

        const queued = await runner.start(recovery.definition, {
          params: {
            artifactId: id,
            kind: 'checkpoint',
            origin: { impId: impID },
            source: { kind: 'imp-disk', impId: impID },
            parentId: null,
            tag: { scope: `imp:${impID}`, name: 'legacy', ref: null },
            holder: `imp:${impID}`,
            configPath: null,
            meta: null,
            sourceDigest: null,
            createdAtMs: null,
          },
          principal: 'impd',
          targetId: id,
          parentId: null,
          retryKey: null,
        });

        await runner.run(queued.operationId);
        await cut.wrapCall('legacy-succeeded', () => Promise.resolve());
      },
      capture: async (name: string, label: string) => {
        const id = `cp-${label}`;

        await harness.imps.withImp({ kind: 'name', name }, (imp) =>
          synced(imp, {
            kind: 'checkpoint',
            id,
            principal: 'impd',
            holds: [
              { holder: `imp:${imp.id}`, label: null },
              { holder: `imp:${imp.id}`, label },
            ],
          }),
        );

        return id;
      },
      captureBackup: (name: string, onWarning?: CaptureDiskRequest['onWarning']) =>
        harness.imps.withImp({ kind: 'name', name }, (imp) =>
          synced(imp, {
            kind: 'backup',
            id: 'bk-ash',
            principal: 'impd',
            disk: 'best-effort',
            holds: [
              { holder: harness.impd.openHolds('backup-review').buildHolder('run'), label: null },
            ],
            ...(onWarning !== undefined && { onWarning }),
          }),
        ),
    };
  };

  return Object.assign(harness, {
    copyDisk,
    renameDisk,
    removeDisk,
    flushDisk,
    failure,
    readThawProof,
    readMonotonic,
    readJournalNow,
    requests,
    createStack,
    parkOnDaemon: async (parked: ParkedCapture) => {
      const runner = harness.impd.governed.operations;

      failure.arm();

      await runner.run(parked.id, parked);

      invariant(runner.listParked().some((entry) => entry.id === parked.id && entry.canRetry));
    },
  });
}

test.each([
  { history: 'both operation events retained', prune: 'none', last: 'none', adds: 1 },
  { history: 'the start pruned', prune: 'before-terminal', last: 'none', adds: 1 },
  {
    history: 'the terminal event pruned and the operation hold retained',
    prune: 'including-terminal',
    last: 'none',
    adds: 1,
  },
  {
    history: 'a later event pruned and the operation hold retained',
    prune: 'past-terminal',
    last: 'unrelated',
    adds: 1,
  },
  {
    history: 'a later event pruned after the hold was dropped',
    prune: 'past-terminal',
    last: 'unrelated-without-hold',
    adds: 0,
  },
  {
    history: 'a later unmarked addition pruned after the hold was dropped',
    prune: 'past-terminal',
    last: 'addition',
    adds: 0,
  },
] as const)('it recovers proven missing legacy additions with $history', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  await ctx.client.imps.stop({ name: imp.name });

  const initialAtMs = ctx.now();
  const id = `cp-${Bun.randomUUIDv7('hex', initialAtMs)}`;

  const cut = buildKillPoints(
    (point) =>
      point.kind === 'driver' && point.method === 'legacy-succeeded' && point.moment === 'before',
  );

  const running = ctx.createStack(cut);

  if (row.prune === 'before-terminal' || row.prune === 'past-terminal') {
    ctx.renameDisk.mockImplementation(async (from, to) => {
      ctx.setClock(ctx.now() + 8 * 24 * 60 * 60 * 1000);

      await ctx.storage.renameArtifact(from, to);
    });
  }

  cut.arm();

  await Promise.race([cut.stopped, running.createLegacy(id, imp.id)]);

  invariant(cut.hasStopped(), 'the cut reached the gap after the old operation succeeded');

  const [operation] = await readOperationsOfKind(ctx.db, 'artifact-create');

  invariant(operation?.state === 'succeeded');

  if (row.prune === 'including-terminal') {
    ctx.setClock(ctx.now() + 8 * 24 * 60 * 60 * 1000);
  }

  if (row.last === 'addition' || row.last === 'unrelated-without-hold') {
    await removeOperationHolder(ctx.db, operation.id);
  }

  if (row.prune === 'past-terminal') {
    const [checkpoint] = await listCheckpoints(ctx.db, imp.id);

    invariant(checkpoint?.id === id);

    const pruneAtMs = ctx.now();

    ctx.setClock(initialAtMs);

    await withImpTransaction(ctx.db, async (trx, atMs) => {
      if (row.last === 'addition') {
        await appendCheckpointEvent(trx, atMs, 'CheckpointAdded', checkpoint);
      } else {
        await appendEvent(trx, {
          at: atMs,
          kind: 'core.event',
          targetId: null,
          operationId: null,
          payload: null,
        });
      }
    });

    ctx.setClock(pruneAtMs);
  }

  if (row.prune !== 'none') {
    await withImpTransaction(ctx.db, async (trx, atMs) => {
      await pruneEvents(trx, atMs);
      await pruneOperations(trx, atMs);
    });

    const retained = await ctx.db
      .selectFrom('events')
      .select(['kind', 'seq'])
      .where('operation_id', '=', operation.id)
      .execute();

    const terminal = retained.find((event) => event.kind === 'operation.ended');

    const log = await ctx.db
      .selectFrom('event_log')
      .select('pruned_through')
      .executeTakeFirstOrThrow();

    const holds = await ctx.db
      .selectFrom('file_holds')
      .select('holder')
      .where('artifact_id', '=', id)
      .where('holder', '=', buildOperationHolder(operation.id))
      .execute();

    const addition = await ctx.db
      .selectFrom('events')
      .select('seq')
      .where('kind', '=', 'CheckpointAdded')
      .where('target_id', '=', imp.id)
      .executeTakeFirst();

    if (row.prune === 'including-terminal') {
      const [kept] = await readOperationsOfKind(ctx.db, 'artifact-create');

      invariant(retained.length === 0 && kept?.id === operation.id && kept.state === 'succeeded');
    } else {
      invariant(terminal && retained.every((event) => event.kind !== 'operation.started'));
      invariant(terminal.seq < log.pruned_through === (row.prune === 'past-terminal'));
    }

    invariant(
      (holds.length === 0) === (row.last === 'addition' || row.last === 'unrelated-without-hold'),
    );

    invariant(addition === undefined);
  }

  const head = await ctx.db.log.readHead();

  await ctx.restartImpd();
  await ctx.restartImpd();

  const checkpoints = await listCheckpoints(ctx.db, imp.id);
  const events = await readLoggedEvents(ctx.db, head);

  const staleHold = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('holder', '=', buildOperationHolder(operation.id))
    .executeTakeFirst();

  expect({
    labels: checkpoints.map((checkpoint) => checkpoint.label),
    added: events.flatMap((event) => (event.ev === 'CheckpointAdded' ? [event.checkpoint.id] : [])),
    staleHold,
  }).toStrictEqual({ labels: ['legacy'], added: [id].slice(0, row.adds), staleHold: undefined });
});

test('it leaves a legacy checkpoint alone after its addition was pruned', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const id = `cp-${Bun.randomUUIDv7('hex', ctx.now())}`;

  await ctx.client.imps.stop({ name: imp.name });
  await ctx.createStack().createLegacy(id, imp.id);

  const [operation] = await readOperationsOfKind(ctx.db, 'artifact-create');
  const [record] = await listCheckpoints(ctx.db, imp.id);

  invariant(operation?.state === 'succeeded' && record?.id === id);

  await removeOperationHolder(ctx.db, operation.id);

  await withImpTransaction(ctx.db, (trx, atMs) =>
    appendCheckpointEvent(trx, atMs, 'CheckpointAdded', record),
  );

  const [checkpoint] = await ctx.client.checkpoints.list({ name: imp.name });

  invariant(checkpoint?.id === id);

  ctx.advance(8 * 24 * 60 * 60 * 1000);

  await withImpTransaction(ctx.db, (trx, atMs) => pruneEvents(trx, atMs));

  const head = await ctx.db.log.readHead();

  await ctx.restartImpd();

  const events = await readLoggedEvents(ctx.db, head);
  const visible = await ctx.client.checkpoints.list({ name: imp.name });

  expect({
    visible,
    added: events.filter((event) => event.ev === 'CheckpointAdded'),
  }).toStrictEqual({
    visible: [checkpoint],
    added: [],
  });
});

test('it discards a parked capture on retry after its owner is removed', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const head = await ctx.db.log.readHead();

  const running = ctx.createStack();

  ctx.renameDisk.mockRejectedValue(new Error('the storage is temporarily busy'));

  await expect(running.capture(imp.name, 'clean')).rejects.toThrow();

  const [parked] = running.runner.listParked();

  invariant(parked?.canRetry === true, 'the rename exhausted its retries');

  await ctx.client.imps.remove({ name: imp.name });

  ctx.renameDisk.mockImplementation(ctx.storage.renameArtifact);

  await running.runner.run(parked.id);

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);
  const events = await readLoggedEvents(ctx.db, head);

  expect({
    state: operation?.state,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    added: events.filter((event) => event.ev === 'CheckpointAdded'),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({ state: 'failed', checkpoints: [], added: [], keys: [], arrivals: [] });
});

test('it lets maintenance recover a capture after recording staging fails', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const running = ctx.createStack();

  ctx.flushDisk.mockImplementation(async (key) => {
    const disk = await ctx.storage.openPart(key, 'disk');

    await writeToDiskAsync([disk, dirname(disk)]);

    ctx.failure.arm();
  });

  await expect(running.capture(imp.name, 'clean')).rejects.toThrow();

  const [parked] = running.runner.listParked();

  invariant(parked?.canRetry === true, 'the failed staging write is in the maintenance queue');

  await running.runner.run(parked.id);

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

  expect({
    state: operation?.state,
    copies: ctx.copyDisk.mock.calls.length,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({ state: 'failed', copies: 1, checkpoints: [], keys: [], arrivals: [] });
});

test.each([
  { disk: 'at the stage key', renamed: false },
  { disk: 'at the final key', renamed: true },
])('it cleans a parked capture $disk when removing its imp through impd', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const head = await ctx.db.log.readHead();

  const running = ctx.createStack();

  const busy = new Error('the storage is temporarily busy');

  ctx.renameDisk.mockRejectedValue(busy);

  if (row.renamed) {
    ctx.renameDisk.mockImplementationOnce(async (from, to) => {
      await ctx.storage.renameArtifact(from, to);

      throw busy;
    });
  }

  await expect(running.capture(imp.name, 'clean')).rejects.toThrow();

  const [parked] = running.runner.listParked();

  const arrival = await ctx.db
    .selectFrom('artifact_arrivals')
    .selectAll()
    .executeTakeFirstOrThrow();

  const key = row.renamed ? arrival.storage_key : arrival.stage_key;

  invariant(parked?.canRetry === true, 'the rename exhausted its retries');
  invariant(readStoredArtifactKeys(ctx.dataDir).includes(key));

  await ctx.parkOnDaemon(parked);
  await ctx.client.imps.remove({ name: imp.name });

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);
  const events = await readLoggedEvents(ctx.db, head);

  expect({
    owner: await readImpById(ctx.db, imp.id),
    state: operation?.state,
    added: events.filter((event) => event.ev === 'CheckpointAdded'),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({ owner: undefined, state: 'failed', added: [], keys: [], arrivals: [] });
});

test('it retries a parked backup stage without blocking or taking the source imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const running = ctx.createStack();

  ctx.renameDisk.mockRejectedValue(new Error('the backup rename failed'));
  ctx.removeDisk.mockRejectedValue(new Error('the backup stage is busy'));

  await expect(running.captureBackup(imp.name)).rejects.toThrow('the backup rename failed');

  const [parked] = running.runner.listParked();

  const arrival = await ctx.db
    .selectFrom('artifact_arrivals')
    .selectAll()
    .executeTakeFirstOrThrow();

  invariant(parked?.canRetry === true);
  invariant(ctx.removeDisk.mock.calls.length > 1, 'the failed cleanup exhausted its retries');

  await ctx.parkOnDaemon(parked);

  const wake = await ctx.client.imps.wake({ name: imp.name });

  const release = ctx.imps.tracker.open(imp.id, 'exec');

  onTestFinished(release);

  expect({ state: wake.state, keys: readStoredArtifactKeys(ctx.dataDir) }).toStrictEqual({
    state: 'running',
    keys: [arrival.stage_key],
  });

  await ctx.impd.governed.creates.retryParked(new AbortController().signal);

  await waitFor(async () => {
    const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

    expect({
      state: operation?.state,
      uses: ctx.imps.tracker.count(imp.id, 'exec'),
      copies: ctx.copyDisk.mock.calls.length,
      keys: readStoredArtifactKeys(ctx.dataDir),
      arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
    }).toStrictEqual({ state: 'failed', uses: 1, copies: 1, keys: [], arrivals: [] });
  });
});

test('it lets impd maintenance discard a cut stage during an active use', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const running = ctx.createStack();
  const release = ctx.imps.tracker.open(imp.id, 'exec');

  onTestFinished(release);

  ctx.flushDisk.mockImplementation(async (key) => {
    const disk = await ctx.storage.openPart(key, 'disk');

    await writeToDiskAsync([disk, dirname(disk)]);

    ctx.failure.arm();
  });

  await expect(running.capture(imp.name, 'clean')).rejects.toThrow();

  const [parked] = running.runner.listParked();

  invariant(parked?.canRetry === true && parked.step === 'stage');

  await ctx.parkOnDaemon(parked);
  await ctx.impd.governed.creates.retryParked(new AbortController().signal);

  await waitFor(
    async () => {
      const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

      expect({
        state: operation?.state,
        uses: ctx.imps.tracker.count(imp.id, 'exec'),
        copies: ctx.copyDisk.mock.calls.length,
        checkpoints: await listCheckpoints(ctx.db, imp.id),
        keys: readStoredArtifactKeys(ctx.dataDir),
        arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
      }).toStrictEqual({
        state: 'failed',
        uses: 1,
        copies: 1,
        checkpoints: [],
        keys: [],
        arrivals: [],
      });
    },
    {
      timeoutMs: 1000,
      label: 'maintenance to discard the staged capture while the use stays open',
    },
  );
});

test.each([
  { boundary: 'copyDisk', code: 'ENOSPC' },
  { boundary: 'flushDisk', code: 'EDQUOT' },
  { boundary: 'renameDisk', code: 'ENOSPC' },
] as const)('it reports DISK_FULL and clears the arrival on $code at $boundary', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const running = ctx.createStack();

  ctx[row.boundary].mockRejectedValue(
    Object.assign(new Error('storage error'), { code: row.code }),
  );

  await expect(running.capture(imp.name, 'clean')).rejects.toMatchObject({ code: 'DISK_FULL' });

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

  expect({
    error: operation?.error?.code,
    state: operation?.state,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    error: 'DISK_FULL',
    state: 'failed',
    checkpoints: [],
    keys: [],
    arrivals: [],
  });
});

test('it finishes disk-full cleanup if restart cuts the failure after rename', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const cut = buildKillPoints(
    (point) =>
      point.kind === 'driver' && point.method === 'discard-capture' && point.moment === 'before',
  );

  const running = ctx.createStack(cut);

  ctx.renameDisk.mockImplementation(async (from, to) => {
    await ctx.storage.renameArtifact(from, to);

    throw Object.assign(new Error('the directory could not be flushed'), { code: 'EDQUOT' });
  });

  cut.arm();

  await Promise.race([cut.stopped, running.capture(imp.name, 'clean')]);

  invariant(cut.hasStopped(), 'the daemon stopped before discarding the failed capture');

  const keys = await ctx.storage.readArtifactKeys('saved-');

  invariant(keys.length === 1, 'the failed rename already moved the staged disk');

  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

  expect({
    error: operation?.error?.code,
    state: operation?.state,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    error: 'DISK_FULL',
    state: 'failed',
    checkpoints: [],
    keys: [],
    arrivals: [],
  });
});

test('it wakes the sleeping imp and reads its checkpoint by logical ID', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  await ctx.client.imps.sleep({ name: imp.name });

  ctx.copyDisk.mockImplementation((key, impID) => {
    ctx.advance(9000);

    return ctx.storage.captureArtifactDisk(key, impID);
  });

  const id = await ctx.createStack().capture(imp.name, 'clean');
  const [checkpoint] = await listCheckpoints(ctx.db, imp.id);
  const current = await readImpById(ctx.db, imp.id);

  invariant(checkpoint && current);

  const [saved] = await ctx.impd.files.listFiles({ id: toTagged<FilesID>(id) });

  expect({
    state: current.state,
    label: checkpoint.label,
    storageKey: checkpoint.storageKey,
    savedID: saved?.id,
    isMissing: saved?.isMissing,
    identity: checkpoint.identity?.origin,
    guestCalls: ctx.requests
      .filter((request) => request.op === 'freeze' || request.op === 'thaw')
      .map((request) => request.op),
  }).toStrictEqual({
    state: 'running',
    label: 'clean',
    storageKey: expect.stringMatching(/^saved-/u),
    savedID: toTagged<FilesID>(id),
    isMissing: false,
    identity: imp.id,
    guestCalls: ['freeze', 'thaw'],
  });
});

test('it refuses a label that the holder has on other files, and keeps those files', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const checkpoint = await ctx.client.checkpoints.create({ name: imp.name, label: 'clean' });

  await expect(ctx.createStack().capture(imp.name, 'clean')).rejects.toMatchObject({
    code: 'LABEL_TAKEN',
  });

  const checkpoints = await ctx.client.checkpoints.list({ name: imp.name });

  expect(checkpoints).toStrictEqual([checkpoint]);
});

test('it thaws after a failed freeze without attempting a copy', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const target = { kind: 'name', name: imp.name } as const;

  await ctx.imps.withImp(target, (held) => sendFreeze(ctx.imps.dialImp(held), 10_000));

  const seen = ctx.requests.length;

  await expect(ctx.createStack().capture(imp.name, 'refused')).rejects.toThrow(/already frozen/u);

  expect({
    requests: ctx.requests.slice(seen).map((request) => request.op),
    copies: ctx.copyDisk.mock.calls.length,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
  }).toStrictEqual({ requests: ['freeze', 'thaw'], copies: 0, checkpoints: [], keys: [] });
});

test.each([
  { proof: 'expired', elapsedMs: 1 },
  { proof: 'unknown', elapsedMs: 9001 },
  { proof: 'unknown', elapsedMs: 10_001 },
] as const)('it discards a copy with $proof thaw proof after $elapsedMs ms', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const head = await ctx.db.log.readHead();

  ctx.readThawProof.mockReturnValue(row.proof);

  ctx.copyDisk.mockImplementation((key, impID) => {
    ctx.advance(row.elapsedMs);

    return ctx.storage.captureArtifactDisk(key, impID);
  });

  await expect(ctx.createStack().capture(imp.name, 'expired')).rejects.toMatchObject({
    code: 'FREEZE_LOST',
  });

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);
  const events = await readLoggedEvents(ctx.db, head);

  expect({
    operation: operation?.error?.code,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
    published: events.filter((event) => event.ev === 'CheckpointAdded'),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    operation: 'FREEZE_LOST',
    checkpoints: [],
    keys: [],
    published: [],
    arrivals: [],
  });
});

test.each([
  {
    thaw: 'a lost reply',
    reply: () => {
      throw new Error('thaw reply lost');
    },
    isSynced: false,
    warnings: ['thaw'],
  },
  {
    thaw: 'an explicit legacy unknown reply',
    reply: () => 'unknown' as const,
    isSynced: true,
    warnings: [],
  },
])('it records a best-effort capture as synced=$isSynced after $thaw in 100 ms', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const warnings: string[] = [];

  ctx.readThawProof.mockImplementation(row.reply);

  ctx.copyDisk.mockImplementation((key, impID) => {
    ctx.advance(100);

    return ctx.storage.captureArtifactDisk(key, impID);
  });

  const captured = await ctx.createStack().captureBackup(imp.name, (phase) => {
    warnings.push(phase);
  });

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

  expect({
    capture: captured.isSynced,
    journal: operation?.result,
    disk: await ctx.storage.readPartState(captured.storageKey, 'disk'),
    warnings,
  }).toStrictEqual({
    capture: row.isSynced,
    journal: {
      sizeBytes: captured.sizeBytes,
      wasPending: captured.wasPending,
      isSynced: row.isSynced,
    },
    disk: 'present',
    warnings: [...row.warnings],
  });
});

test('it finishes a cut native ZFS rename with one saved disk', async () => {
  const host = Promise.withResolvers<Parameters<typeof seedLegacyZfsImage>[0]>();

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const zfs = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });

      host.resolve({ dataDir, run: zfs.run, root: 'tank/imp' });

      return createZfsBackend({
        dataDir,
        root: 'tank/imp',
        run: zfs.run,
        streams: zfs.streams,
        readMounts: zfs.readMounts,
        readModuleVersion: () => '2.4.4',
      });
    },
  });

  const image = await ctx.createTestImage('base');
  const legacyHost = await host.promise;

  await seedLegacyZfsImage(legacyHost, image.digest, async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const cut = buildKillPoints(
    (point) => point.kind === 'driver' && point.method === 'rename' && point.moment === 'after',
  );

  const running = ctx.createStack(cut);

  cut.arm();

  await Promise.race([cut.stopped, running.capture(imp.name, 'clean')]);

  invariant(cut.hasStopped(), 'the kill reached the ZFS rename');

  await ctx.createStack().recover();

  const [checkpoint] = await listCheckpoints(ctx.db, imp.id);

  invariant(checkpoint);

  const [saved] = await ctx.impd.files.listFiles({ id: toTagged<FilesID>(checkpoint.id) });

  expect({
    copies: ctx.copyDisk.mock.calls.length,
    disk: await ctx.storage.readPartState(checkpoint.storageKey, 'disk'),
    isMissing: saved?.isMissing,
    keys: await ctx.storage.readArtifactKeys('saved-'),
  }).toStrictEqual({ copies: 1, disk: 'present', isMissing: false, keys: [checkpoint.storageKey] });
});

test('it never copies a live disk again after restart cuts its capture', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const cut = buildKillPoints(
    (point) => point.kind === 'driver' && point.method === 'copy' && point.moment === 'after',
  );

  const running = ctx.createStack(cut);

  cut.arm();

  await Promise.race([cut.stopped, running.capture(imp.name, 'clean')]);

  invariant(cut.hasStopped(), 'the kill reached the disk-copy boundary');

  await ctx.createStack().recover();

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);

  expect({
    copies: ctx.copyDisk.mock.calls.length,
    state: operation?.state,
    checkpoints: await listCheckpoints(ctx.db, imp.id),
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({ copies: 1, state: 'failed', checkpoints: [], keys: [], arrivals: [] });
});

test('it refuses an expired legacy freeze after the wall clock moves back', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });

  const beforeMs = ctx.now();
  const elapsed = { elapsedMs: 0 };

  ctx.readMonotonic.mockImplementation(() => elapsed.elapsedMs);

  ctx.copyDisk.mockImplementation((key, impID) => {
    ctx.advance(10_001);
    ctx.setClock(beforeMs);

    elapsed.elapsedMs = 10_001;

    return ctx.storage.captureArtifactDisk(key, impID);
  });

  await expect(ctx.createStack().capture(imp.name, 'expired')).rejects.toMatchObject({
    code: 'FREEZE_LOST',
  });
});

test.each(['before-rename', 'after-rename', 'publication'] as const)(
  'it publishes one checkpoint and one event after a cut at %s',
  async (boundary) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, { name: 'ash' });
    const head = await ctx.db.log.readHead();

    const mark = { renamed: false };

    const cut = buildKillPoints((point) => {
      if (point.kind === 'driver' && point.method === 'rename') {
        mark.renamed = point.moment === 'after';

        return boundary === `${point.moment}-rename`;
      }

      return mark.renamed && point.kind === 'commit' && point.moment === 'after';
    });

    const running = ctx.createStack(cut);

    cut.arm();

    await Promise.race([cut.stopped, running.capture(imp.name, 'clean')]);

    invariant(cut.hasStopped(), 'the kill reached the publication boundary');

    await ctx.createStack().recover();
    await ctx.createStack().recover();

    const [checkpoint] = await listCheckpoints(ctx.db, imp.id);
    const events = await readLoggedEvents(ctx.db, head);
    const checkpoints = await ctx.client.checkpoints.list({ name: imp.name });

    invariant(checkpoint);

    expect({
      copies: ctx.copyDisk.mock.calls.length,
      checkpointIDs: checkpoints.map((entry) => entry.id),
      events: events.flatMap((event) =>
        event.ev === 'CheckpointAdded' ? [event.checkpoint.id] : [],
      ),
      keys: readStoredArtifactKeys(ctx.dataDir),
      work: await readOpenOperations(ctx.db),
      arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
    }).toStrictEqual({
      copies: 1,
      checkpointIDs: [checkpoint.id],
      events: [checkpoint.id],
      keys: [checkpoint.storageKey],
      work: [],
      arrivals: [],
    });
  },
);

test.each([
  { history: 'the addition is retained', pruneAddition: false, additions: 1 },
  { history: 'only the terminal event remains', pruneAddition: true, additions: 0 },
])(
  'it finishes a shipped checkpoint create from its rename without duplicates when $history',
  async (row) => {
    const ctx = await setupTest();

    await ctx.createTestImage('base');

    const imp = await createReadyImp(ctx.client, { name: 'ash' });

    await ctx.client.imps.stop({ name: imp.name });

    const id = `cp-${Bun.randomUUIDv7('hex', ctx.now())}`;

    let head = await ctx.db.log.readHead();

    const cut = buildKillPoints(
      (point) => point.kind === 'driver' && point.method === 'rename' && point.moment === 'after',
    );

    const running = ctx.createStack(cut);

    cut.arm();

    await Promise.race([cut.stopped, running.createLegacy(id, imp.id)]);

    invariant(cut.hasStopped(), 'the old artifact stopped after its rename');

    const terminalAtMs = ctx.now() + 8 * 24 * 60 * 60 * 1000;

    if (row.pruneAddition) {
      ctx.readJournalNow.mockReturnValue(terminalAtMs);
    }

    await ctx.createStack().recover();

    if (row.pruneAddition) {
      const [work] = await readOperationsOfKind(ctx.db, 'artifact-create');
      const beforePrune = await readLoggedEvents(ctx.db, head);

      invariant(work?.state === 'succeeded');

      invariant(
        beforePrune.some((event) => event.ev === 'CheckpointAdded' && event.checkpoint.id === id),
      );

      ctx.setClock(terminalAtMs);

      await withImpTransaction(ctx.db, async (trx, atMs) => {
        await pruneEvents(trx, atMs);

        const terminal = await trx
          .selectFrom('events')
          .select('seq')
          .where('operation_id', '=', work.id)
          .where('kind', '=', 'operation.ended')
          .where('seq', '>', (eb) =>
            eb.selectFrom('event_log').select('pruned_through').where('id', '=', 1),
          )
          .executeTakeFirst();

        const addition = await trx
          .selectFrom('events')
          .select('seq')
          .where('kind', '=', 'CheckpointAdded')
          .where('target_id', '=', imp.id)
          .executeTakeFirst();

        invariant(
          terminal !== undefined && addition === undefined,
          'retention cuts before the terminal event',
        );
      });

      head = await ctx.db.log.readHead();
    }

    await ctx.restartImpd();

    const [stored] = await listCheckpoints(ctx.db, imp.id);
    const events = await readLoggedEvents(ctx.db, head);
    const [operation] = await readOperationsOfKind(ctx.db, 'artifact-create');

    expect({
      id: stored?.id,
      key: stored?.storageKey,
      label: stored?.label,
      state: operation?.state,
      added: events.flatMap((event) =>
        event.ev === 'CheckpointAdded' ? [event.checkpoint.id] : [],
      ),
      staged: readStoredArtifactKeys(ctx.dataDir),
    }).toStrictEqual({
      id,
      key: id,
      label: 'legacy',
      state: 'succeeded',
      added: [id].slice(0, row.additions),
      staged: [id],
    });
  },
);

test.each([
  { boundary: 'copy', state: 'failed', saved: 0 },
  { boundary: 'rename', state: 'succeeded', saved: 1 },
])('it settles a capture cut at $boundary through full impd startup', async (row) => {
  const ctx = await setupTest();

  await ctx.createTestImage('base');

  const imp = await createReadyImp(ctx.client, { name: 'ash' });
  const head = await ctx.db.log.readHead();

  const cut = buildKillPoints(
    (point) => point.kind === 'driver' && point.method === row.boundary && point.moment === 'after',
  );

  const running = ctx.createStack(cut);

  cut.arm();

  await Promise.race([cut.stopped, running.capture(imp.name, 'clean')]);

  invariant(cut.hasStopped(), 'the daemon stopped at the requested capture boundary');

  const [arrival] = await ctx.db.selectFrom('artifact_arrivals').selectAll().execute();

  invariant(arrival, 'the interrupted capture has an arrival on disk');

  await ctx.restartImpd();
  await ctx.restartImpd();

  const [operation] = await readOperationsOfKind(ctx.db, CAPTURE_KIND);
  const events = await readLoggedEvents(ctx.db, head);
  const checkpoints = await listCheckpoints(ctx.db, imp.id);

  const expectedIDs = [arrival.id].slice(0, row.saved);

  expect({
    state: operation?.state,
    keys: await ctx.storage.readArtifactKeys('saved-'),
    checkpoints: checkpoints.map((checkpoint) => checkpoint.id),
    events: events.flatMap((event) =>
      event.ev === 'CheckpointAdded' ? [event.checkpoint.id] : [],
    ),
    arrivals: await ctx.db.selectFrom('artifact_arrivals').select('id').execute(),
    stages: await ctx.storage.readArtifactKeys('new-'),
  }).toStrictEqual({
    state: row.state,
    keys: [arrival.storage_key].slice(0, row.saved),
    checkpoints: expectedIDs,
    events: expectedIDs,
    arrivals: [],
    stages: [],
  });
});
