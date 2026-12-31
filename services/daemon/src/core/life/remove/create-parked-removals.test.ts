import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import {
  appendEvent,
  defineOperation,
  queueOperation,
  readEventsAfter,
  readOperationsOfKind,
} from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readCheckpointById } from '../../../features/checkpoints/checkpoint-record';
import { readImpById } from '../../../platform/db/list-imps';
import { listSlotLeases } from '../../../platform/db/list-slot-leases';
import { joinImpTransaction } from '../../../platform/db/with-imp-transaction';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { buildStubNft } from '../../../test-utils/network/build-stub-nft';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../../test-utils/platform/build-transaction-failure';
import { readLoggedEvents } from '../../../test-utils/platform/read-logged-events';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readGroupRecord, removeGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { createXfsBackend } from '../../../vm/storage/create-xfs-backend';
import { buildRefused, isRefused } from '../../tables/refused';
import type { ImpID } from '../../tables/types';
import type { StopPart } from '../stop/types';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { ...options, frozenClockMs: Date.UTC(2026, 3, 22) });

  await ctx.createTestImage('base');

  const withPeer = async () => {
    const name = 'sprout';

    const made = await createReadyImp(ctx.client, { name });
    const other = await createReadyImp(ctx.client, { name: 'thistle' });
    const pin = await ctx.client.checkpoints.create({ name, label: 'saved' });

    await ctx.client.checkpoints.pin({ name, checkpoint: 'saved' });

    const checkpoint = await readCheckpointById(ctx.db, pin.id);

    invariant(checkpoint);

    const file = await ctx.storage.openPart(checkpoint.storageKey, 'disk');

    const inode = statSync(file).ino;

    const imp = await readImpById(ctx.db, made.id);
    const peer = await readImpById(ctx.db, other.id);

    invariant(typeof imp?.vmId === 'string' && typeof peer?.vmId === 'string');

    const pid = getStubPid(ctx.fake, imp);
    const peerPid = getStubPid(ctx.fake, peer);

    const leases = await listSlotLeases(ctx.db);

    const kept = leases.find((lease) => lease.impId === peer.id);

    invariant(kept);

    const disk = ctx.storage.resolveImpPaths(imp.id).disk;

    const head = await ctx.db.log.readHead();

    const read = async () => {
      const work = await readOperationsOfKind(ctx.db, 'imp.remove');
      const slots = await listSlotLeases(ctx.db);
      const row = await readImpById(ctx.db, imp.id);
      const log = await readLoggedEvents(ctx.db, head);

      const removed = log.flatMap((entry) => (entry.ev === 'ImpRemoved' ? [entry.imp.id] : []));

      return {
        work,
        slots,
        row,
        removed,
        alive: ctx.fake.alive.has(pid),
        exists: existsSync(disk),
      };
    };

    const checkComplete = async (id: string) => {
      const done = await waitFor(async () => {
        const result = await read();

        expect(result.work).toMatchObject([{ id, targetId: imp.id, state: 'succeeded' }]);

        // the slot comes free after the removal, which does not wait for it
        expect(result.slots).toStrictEqual([kept]);

        return result;
      });

      expect(done.work[0]?.steps.map((step) => [step.name, step.state])).toStrictEqual([
        ['stop', 'succeeded'],
        ['network', 'succeeded'],
        ['disk', 'succeeded'],
        ['row', 'succeeded'],
      ]);

      expect(done.row).toBeUndefined();
      expect(done.alive).toBeFalse();
      expect(done.exists).toBeFalse();
      expect(done.removed).toStrictEqual([imp.id]);

      const remaining = await readImpById(ctx.db, peer.id);

      expect(remaining).toMatchObject({ state: 'running', vmId: peer.vmId });
      expect(ctx.fake.alive.has(peerPid)).toBeTrue();

      const pins = await ctx.client.checkpoints.listKept();

      expect(pins).toMatchObject([{ id: pin.id, originImpId: imp.id, pinned: true }]);
      expect(statSync(file).ino).toBe(inode);
    };

    return Object.assign(ctx, { name, imp, read, checkComplete });
  };

  const readRemovals = () => readOperationsOfKind(ctx.db, 'imp.remove');

  const waitForEnd = () =>
    waitFor(async () => {
      const work = await readRemovals();

      expect(work.map((entry) => entry.state)).toStrictEqual(['succeeded']);
    });

  return Object.assign(ctx, { withPeer, readRemovals, waitForEnd });
}

test.each(
  (['stop', 'network', 'disk', 'row'] as const).flatMap((name, index) => {
    const states: ('queued' | 'running' | 'succeeded')[] = ['running', 'succeeded'];

    if (name === 'stop') {
      states.unshift('queued');
    }

    return states.flatMap((state) =>
      (['before-commit', 'after-commit'] as const).map((moment) => ({
        name,
        state,
        index,
        moment,
      })),
    );
  }),
)(
  'it interrupts removal at $name $state $moment and restarts without another request',
  async (point) => {
    const cut = buildOperationKiller({
      step: { kind: 'imp.remove', name: point.name, state: point.state },
      moment: point.moment,
      stopAt: 1,
    });

    const fixture = await setupTest({ wrapDatabase: cut.wrap });
    const ctx = await fixture.withPeer();

    await Promise.race([cut.stopped, ctx.client.imps.remove({ name: ctx.name })]);

    expect(cut.countWrites()).toBe(1);

    const before = await ctx.read();

    const after = point.moment === 'after-commit';
    const queued = point.state !== 'queued' || after;

    // A failed commit rolls back the row and event, but cannot undo a host effect.
    const ran = point.state === 'succeeded';
    const stopped = point.name !== 'stop' || ran;

    const released =
      point.name === 'disk' || point.name === 'row' || (point.name === 'network' && ran);

    const removed = point.name === 'row' || (point.name === 'disk' && ran);
    const deleted = point.name === 'row' && ran && after;

    expect(before.work).toHaveLength(Number(queued));
    expect(before.alive).toBe(!stopped);

    expect(
      before.slots.some((lease) => lease.impId === ctx.imp.id && lease.state !== 'retiring'),
    ).toBe(!released);

    expect(before.exists).toBe(!removed);
    expect(before.row === undefined).toBe(deleted);
    expect(before.removed).toHaveLength(Number(deleted));

    await ctx.restartImpd();

    if (!queued) {
      const unchanged = await ctx.read();

      expect(unchanged).toStrictEqual(before);

      return;
    }

    const [operation] = before.work;

    invariant(operation);

    const current = operation.steps[point.index];
    const prior = ran ? 'running' : 'queued';
    const expected = after ? point.state : prior;

    expect(current).toMatchObject({ name: point.name, state: expected });

    expect(operation).toMatchObject({
      targetId: ctx.imp.id,
      finalStep: 'stop',
      params: { slot: ctx.imp.slot, vmIds: [ctx.imp.vmId] },
    });

    await ctx.checkComplete(operation.id);
    await ctx.restartImpd();
    await ctx.checkComplete(operation.id);
  },
);

test('it finishes a removal queued with only the slot and VM IDs stored by rc.16', async () => {
  const fixture = await setupTest();
  const ctx = await fixture.withPeer();

  const vmId = ctx.imp.vmId;

  invariant(vmId !== null);

  const params = { slot: ctx.imp.slot, vmIds: [vmId] };

  const after = {
    kind: 'after' as const,
    onRestart: 'rerun' as const,
    run: () => Promise.resolve({}),
  };

  const legacy = defineOperation({
    kind: 'imp.remove',
    parseParams: () => params,
    steps: {
      stop: {
        kind: 'final',
        onRestart: 'rerun',
        run: () => Promise.resolve({ kind: 'done' as const }),
      },
      network: after,
      disk: after,
      row: after,
    },
  });

  const queued = await ctx.db.transaction().execute((trx) =>
    queueOperation(
      trx,
      legacy,
      {
        params,
        targetId: ctx.imp.id,
        principal: 'impd',
        parentId: null,
        retryKey: null,
        now: ctx.now(),
      },
      buildTimeSortedIds(),
    ),
  );

  await ctx.restartImpd();
  await ctx.checkComplete(queued.operationId);

  const done = await ctx.read();

  expect(done.work[0]?.params).toStrictEqual(params);
});

test('it checks the expected id and staged ticket before queuing removal', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  const staged = await ctx.imps.createImp({
    name: 'pine',
    image: 'base',
    start: false,
    moveTicketId: 'inbound',
  });

  await expect(
    ctx.imps.destroyImp({ kind: 'name', name: 'birch' }, { id: staged.id }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });

  await ctx.imps.destroyStagedImp(imp.id, null);
  await ctx.imps.destroyStagedImp(staged.id, 'other');

  await expect(ctx.imps.destroyImpId(staged.id)).rejects.toThrow();

  const before = await ctx.readRemovals();

  expect(before).toBeEmpty();

  await ctx.imps.destroyStagedImp(staged.id, 'inbound');

  const [work] = await ctx.readRemovals();

  expect(work).toMatchObject({ targetId: staged.id, state: 'succeeded' });

  const kept = await readImpById(ctx.db, imp.id);

  expect(kept?.name).toBe('birch');
});

test('it refuses both internal cleanup paths when another operation is parked', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'birch', image: 'base', start: false });

  await seedOperation(ctx.db, {
    kind: 'sample.task',
    targetId: imp.id,
    state: 'queued',
    params: {},
    nowMs: ctx.now(),
  });

  await ctx.restartImpd();

  await expect(ctx.imps.destroyImpId(imp.id)).rejects.toMatchObject({ code: 'PARKED' });
  await expect(ctx.imps.destroyStagedImp(imp.id, null)).rejects.toMatchObject({ code: 'PARKED' });

  const before = await ctx.readRemovals();

  expect(before).toBeEmpty();

  await expect(ctx.client.imps.remove({ name: 'birch' })).resolves.toStrictEqual({});

  await ctx.waitForEnd();
});

test('it ignores cancellation of a parked removal and resumes that same work on remove', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'birch', image: 'base' });
  const before = await ctx.governor.readUsage();

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await expect(ctx.client.imps.remove({ name: imp.name })).rejects.toMatchObject({
    code: 'PARKED',
  });

  const [work] = await ctx.readRemovals();

  invariant(work);

  expect(work.currentStep).toBe('stop');

  const reported = await ctx.client.operations.get({ id: work.id });
  const ignored = await ctx.client.operations.cancel({ id: work.id });
  const parked = await ctx.readRemovals();
  const held = await ctx.governor.readUsage();

  expect(reported).toMatchObject({ kind: 'imp.remove', state: 'parked', currentStep: 'stop' });
  expect(ignored).toStrictEqual(reported);
  expect(parked).toStrictEqual([work]);
  expect(before.usedMib).toBeGreaterThan(0);
  expect(held.usedMib).toBe(imp.maxMemoryMib ?? imp.memoryMib);

  await expect(ctx.imps.destroyImpId(imp.id)).rejects.toMatchObject({ code: 'PARKED' });

  await ctx.client.imps.remove({ name: imp.name });

  const done = await ctx.readRemovals();

  expect(done).toHaveLength(1);
  expect(done[0]).toMatchObject({ id: work.id, state: 'succeeded' });

  const released = await ctx.governor.readUsage();

  expect(released.usedMib).toBe(0);
});

test('it charges a readable parked removal at its maximum and never re-adds its dead group', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'reed', image: 'base', memoryMib: 512 });
  const row = await readImpById(ctx.db, imp.id);

  invariant(typeof row?.vmId === 'string' && row.vmId !== '');

  const pid = getStubPid(ctx.fake, row);
  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await expect(ctx.client.imps.remove({ name: 'reed' })).rejects.toMatchObject({ code: 'PARKED' });

  const live = await ctx.impd.governed.readVmInventory();
  const usage = await ctx.governor.readUsage();

  ctx.fake.alive.delete(pid);

  const after = await ctx.governor.readUsage();
  const dead = await ctx.impd.governed.readVmInventory();

  expect({
    live: live.map((vm) => ({ vmID: vm.vmID, ramMib: vm.ramMib, isSurvivor: vm.isSurvivor })),
    usedMib: usage.usedMib,
    dead,
    hasGroup: existsSync(paths.groupFile),
    afterMib: after.usedMib,
  }).toStrictEqual({
    live: [{ vmID: row.vmId, ramMib: 512, isSurvivor: true }],
    usedMib: 512,
    dead: [],
    hasGroup: true,
    afterMib: 0,
  });
});

test.each([
  { when: 'before the first scan', vanish: (alive: Set<number>, pid: number) => alive.delete(pid) },
  { when: 'during cleanup', vanish: () => {} },
])('it releases a measured sibling that dies $when', async (row) => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'reed', image: 'base', memoryMib: 512 });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);

  const pid = ctx.fake.spawnOrphan({
    paths,
    pidFile: false,
    owner: { uid: null, cgroup: `/imps/${imp.id}` },
  });

  const inventory = await ctx.impd.governed.readVmInventory();

  ctx.governor.rebuild(inventory);

  const before = await ctx.governor.readUsage();

  row.vanish(ctx.fake.alive, pid);

  await ctx.client.imps.remove({ name: 'reed' });

  const after = await ctx.governor.readUsage();

  expect({
    chargedVMs: inventory.length,
    before: before.usedMib,
    alive: ctx.fake.alive.has(pid),
    after: after.usedMib,
  }).toStrictEqual({ chargedVMs: 2, before: 600, alive: false, after: 0 });
});

test('it records an exited sibling before cleanup and releases its charge on a retried stop commit', async () => {
  const fault = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: fault.wrap });
  const imp = await ctx.imps.createImp({ name: 'reed', image: 'base', memoryMib: 512 });

  const pid = ctx.fake.spawnOrphan({
    paths: buildTestVmPaths(ctx.dataDir, imp.id),
    pidFile: false,
    owner: { uid: null, cgroup: `/imps/${imp.id}` },
  });

  const inventory = await ctx.impd.governed.readVmInventory();

  ctx.governor.rebuild(inventory);

  const gate = ctx.fake.holdCall('stopVm', 'after');

  onTestFinished(gate.release);

  const removal = ctx.client.imps.remove({ name: 'reed' });

  ignoreRejection(removal, 'the test rolls back the removal stop');

  await gate.reached;

  const held = await ctx.governor.readUsage();

  const alive = ctx.fake.alive.has(pid);

  const removals = await ctx.readRemovals();

  const stop = removals[0]?.steps.find((step) => step.name === 'stop');

  fault.arm();
  gate.release();

  await removal;

  const released = await ctx.governor.readUsage();

  expect({
    held: held.usedMib,
    alive,
    sightings: stop?.undoRecord,
    remaining: released.usedMib,
  }).toStrictEqual({
    held: 812,
    alive: false,
    sightings: { vmIDs: [`process:${imp.id}:${pid}:${pid}`] },
    remaining: 0,
  });
});

test('it guards a queued removal against transaction failure and refuses cancellation before stop', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: failure.wrap });
  const imp = await ctx.imps.createImp({ name: 'birch', image: 'base' });

  failure.arm(1);

  await expect(ctx.imps.destroyImpId(imp.id)).rejects.toMatchObject({ code: 'PARKED' });

  const [work] = await ctx.readRemovals();

  invariant(work);

  expect(work.state).toBe('queued');

  const cancelled = await ctx.impd.governed.operations.cancel(work.id);

  expect(cancelled).toBe('TOO_LATE');
  expect(ctx.fake.alive.size).toBe(1);

  ctx.advance(60_000);

  await ctx.waitForEnd();

  expect(ctx.fake.alive.size).toBe(0);
});

test('it retries a staged removal under the move turn after a second restart', async () => {
  const attempts: string[] = [];
  let blocked = true;

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...storage,
        removeImpDisk: async (id, checkpoints) => {
          attempts.push(id);

          if (blocked) {
            throw new Error('busy disk');
          }

          await storage.removeImpDisk(id, checkpoints);
        },
      };
    },
  });

  const staged = await ctx.imps.createImp({
    name: 'pine',
    image: 'base',
    start: false,
    moveTicketId: 'inbound',
  });

  await expect(ctx.imps.destroyStagedImp(staged.id, 'inbound')).rejects.toMatchObject({
    code: 'PARKED',
  });

  const [work] = await ctx.readRemovals();

  invariant(work);

  expect(work.currentStep).toBe('disk');

  await ctx.restartImpd();

  await waitFor(() => {
    expect(ctx.impd.governed.operations.readParked(work.id)).not.toBeNull();
  });

  await expect(ctx.imps.destroyStagedImp(staged.id, 'inbound')).rejects.toMatchObject({
    code: 'PARKED',
  });

  expect(attempts).toHaveLength(6);

  blocked = false;

  ctx.advance(60_000);

  await ctx.waitForEnd();

  expect(attempts).toHaveLength(7);

  const gone = await readImpById(ctx.db, staged.id);

  expect(gone).toBeUndefined();
});

test('it retains the slot without recreating a released lease while a deferred removal runs', async () => {
  const nft = buildStubNft();

  const killer = buildOperationKiller({
    moment: 'after-commit',
    stopAt: 1,
    step: { name: 'network', kind: 'imp.remove', state: 'succeeded' },
  });

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    runNft: nft.runNft,
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...storage,
        removeImpDisk: async (id, checkpoints) => {
          reached.resolve();

          await release.promise;

          await storage.removeImpDisk(id, checkpoints);
        },
      };
    },
  });

  const imp = await ctx.imps.createImp({
    name: 'pine',
    image: 'base',
    start: false,
    policy: { mode: 'none', allow: [] },
  });

  const head = await ctx.db.log.readHead();

  await Promise.race([killer.stopped, ctx.client.imps.remove({ name: 'pine' })]);

  const before = nft.scripts.length;

  await ctx.restartImpd();

  await reached.promise;

  await ctx.impd.egress.refreshTable();

  const rebuilt = nft.scripts.slice(before);

  expect(rebuilt).not.toBeEmpty();
  expect(rebuilt.join('\n')).not.toContain('"imp0"');

  await expect(ctx.impd.egress.checkName(0, 'oak.test')).resolves.toBeNull();

  const held = await ctx.imps.tryWithImp(imp.id, () => Promise.resolve(true));
  const leases = await listSlotLeases(ctx.db);
  const existing = await readImpById(ctx.db, imp.id);

  expect(held.ran).toBeFalse();
  expect(leases).toBeEmpty();
  expect(existing?.slot).toBe(0);

  const early = await ctx.imps.createImp({ name: 'early', image: 'base', start: false });

  expect(early.slot).toBe(1);

  release.resolve();

  await ctx.waitForEnd();

  const owner = await ctx.imps.createImp({
    name: 'fir',
    image: 'base',
    policy: { mode: 'box', allow: ['*.oak.test'] },
  });

  await expect(ctx.impd.egress.checkName(0, 'tree.oak.test')).resolves.toBe('admit');

  const leased = await listSlotLeases(ctx.db);

  await ctx.restartImpd();

  expect(nft.readTable()).toContain('"imp0"');

  await expect(ctx.impd.egress.checkName(0, 'tree.oak.test')).resolves.toBe('admit');

  const current = await listSlotLeases(ctx.db);
  const live = await readImpById(ctx.db, owner.id);
  const events = await readLoggedEvents(ctx.db, head);

  expect(events.filter((event) => event.ev === 'ImpRemoved')).toHaveLength(1);
  expect(leased).toHaveLength(1);
  expect(leased[0]).toMatchObject({ slot: 0, impId: owner.id });
  expect(current.filter((lease) => lease.impId === owner.id)).toStrictEqual(leased);
  expect(live?.state).toBe('running');
  expect(ctx.fake.alive.size).toBe(1);
});

test('it drops an unauthorized removal after hooks but before queuing it', async () => {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const ctx = await setupTest({
    boundaries: {
      stopParts: [
        {
          name: 'gate',
          hooks: {
            beforeStop: async () => {
              reached.resolve();

              await release.promise;

              return null;
            },
          },
        },
      ],
    },
  });

  const imp = await ctx.imps.createImp({ name: 'pine', image: 'base' });
  const token = await ctx.client.tokens.create({ name: 'operator', scope: 'manage' });

  const client = ctx.buildClient(token.secret);
  const request = client.imps.remove({ name: 'pine' });

  await Promise.race([request, reached.promise]);
  await ctx.client.tokens.remove({ name: 'operator' });

  release.resolve();

  await expect(request).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const work = await ctx.readRemovals();

  expect(work).toBeEmpty();
  expect(existsSync(ctx.storage.resolveImpPaths(imp.id).disk)).toBeTrue();
  expect(ctx.fake.alive.size).toBe(1);
});

test.each([
  { moment: 'before-commit', during: 0, after: ['live', 'gone'] },
  { moment: 'after-commit', during: 1, after: ['live'] },
] as const)('it commits optional hook writes with deletion $moment', async (row) => {
  const killer = buildOperationKiller({
    moment: row.moment,
    step: { kind: 'imp.remove', name: 'row', state: 'succeeded' },
    stopAt: 1,
  });

  const calls: string[] = [];

  const writer = (name: string, fail: boolean): StopPart => ({
    name,
    hooks: {
      requiredStopRows: 'forced',
      beforeStop: (_imp, notice) => {
        if (!fail) {
          const guest = notice.guest ? 'live' : 'gone';

          calls.push(guest);
        }

        return Promise.resolve(async (joined) => {
          invariant(joined);

          await joinImpTransaction(ctx.db, joined, async (trx) => {
            await appendEvent(trx, {
              kind: `test.${name}`,
              targetId: _imp.id,
              operationId: null,
              at: ctx.now(),
              payload: notice.to,
            });
          });

          invariant(!fail, 'feature write failed');
        });
      },
    },
  });

  const ctx = await setupTest({
    wrapDatabase: killer.wrap,
    boundaries: {
      stopParts: [
        { name: 'refusal', hooks: { beforeStop: () => Promise.resolve(new Error('busy')) } },
        {
          name: 'silent',
          hooks: {
            requiredStopRows: 'forced',
            beforeStop: () => Promise.reject(new Error('silent')),
          },
        },
        writer('bad', true),
        writer('good', false),
      ],
    },
  });

  const imp = await ctx.imps.createImp({ name: 'pine', image: 'base' });
  const head = await ctx.db.log.readHead();

  const read = async () => {
    const log = await readEventsAfter(ctx.db, { after: head, limit: 500 });

    invariant(log.kind === 'events');

    return log.events
      .filter((entry) => entry.kind.startsWith('test.'))
      .map((entry) => [entry.kind, entry.payload]);
  };

  await Promise.race([killer.stopped, ctx.client.imps.remove({ name: imp.name })]);

  const during = await read();
  const saved = await readImpById(ctx.db, imp.id);

  expect(during).toHaveLength(row.during);
  expect(Number(saved === undefined)).toBe(row.during);

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const finished = await read();

  expect(finished).toStrictEqual([['test.good', 'gone']]);
  expect(calls).toStrictEqual([...row.after]);
});

test('it resumes an interrupted claimed removal at startup', async () => {
  const cut = buildOperationKiller({
    step: { kind: 'imp.remove', name: 'stop', state: 'queued' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'fir' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('removal');
  const disk = ctx.storage.resolveImpPaths(imp.id).disk;

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'Held for removal.'),
      }),
    );

    invariant(!isRefused(result));
  });

  const removal = ctx.imps.destroyImpId(imp.id, token);

  ignoreRejection(removal, 'the restarted daemon finishes the removal');

  await Promise.race([cut.stopped, removal]);

  const [open] = await ctx.readRemovals();

  expect(open).toMatchObject({ targetId: imp.id, state: 'queued' });

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const row = await readImpById(ctx.db, imp.id);

  expect({ row, diskExists: existsSync(disk) }).toStrictEqual({
    row: undefined,
    diskExists: false,
  });
});

test('it retries a parked claimed removal without another owner request', async () => {
  const failure = buildTransactionFailure();

  const ctx = await setupTest({ wrapDatabase: failure.wrap });
  const imp = await createReadyImp(ctx.client, { name: 'fir' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('removal');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'keep',
        isHidden: false,
        refusal: buildRefused('MOVING', 'Held for removal.'),
      }),
    );

    invariant(!isRefused(result));
  });

  failure.arm(1);

  await expect(ctx.imps.destroyImpId(imp.id, token)).rejects.toMatchObject({
    code: 'PARKED',
  });

  ctx.advance(60_000);

  await ctx.waitForEnd();

  const row = await readImpById(ctx.db, imp.id);

  expect(row).toBeUndefined();
});

test('it refuses a removal whose claim token was replaced while preparing hooks', async () => {
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();

  const hook: StopPart = {
    name: 'fixture-removal',
    hooks: {
      beforeStop: async () => {
        entered.resolve();

        await gate.promise;

        return null;
      },
    },
  };

  const ctx = await setupTest({ boundaries: { stopParts: [hook] } });

  onTestFinished(() => {
    gate.resolve();
  });

  const imp = await createReadyImp(ctx.client, { name: 'fir' });

  const id = toTagged<ImpID>(imp.id);
  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('first');
  const refusal = buildRefused('MOVING', 'Held for removal.');
  const disk = ctx.storage.resolveImpPaths(id).disk;

  await ctx.imps.withImpId(id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', { token, ownerMay: 'keep', isHidden: false, refusal }),
    );

    invariant(!isRefused(result));
  });

  const removal = ctx.imps.destroyImpId(id, token);
  const outcome = expect(removal).rejects.toMatchObject({ code: 'CLAIM_CHANGED' });

  await entered.promise;

  const replaced = await core.transact((trx) =>
    core.imps.writeImp(
      trx,
      { id, by: 'impd', token },
      {
        claim: { token: owner.buildToken('next'), ownerMay: 'keep', isHidden: false, refusal },
      },
    ),
  );

  gate.resolve();

  invariant(!isRefused(replaced));

  await outcome;

  const operations = await ctx.readRemovals();

  expect({ operations, diskExists: existsSync(disk) }).toStrictEqual({
    operations: [],
    diskExists: true,
  });
});

test('it never acknowledges an open removal after the runner stops mid-step', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'fir', image: 'base' });

  const gate = ctx.fake.hold('stop');

  onTestFinished(gate.release);

  const request = ctx.client.imps.remove({ name: imp.name });

  await Promise.race([request, gate.reached]);

  const stop = ctx.impd.governed.operations.stop();

  gate.release();

  await expect(request).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  await stop;

  const [cut] = await ctx.readRemovals();

  expect(cut).toMatchObject({ targetId: imp.id, state: 'running', currentStep: 'stop' });

  await ctx.restartImpd();
  await ctx.waitForEnd();

  const gone = await readImpById(ctx.db, imp.id);

  expect(gone).toBeUndefined();
});

test('it charges and stops a replacement adoption ID after losing the group record', async () => {
  const cut = buildOperationKiller({
    step: { kind: 'imp.remove', name: 'stop', state: 'queued' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const ctx = await setupTest({ wrapDatabase: cut.wrap });
  const imp = await ctx.imps.createImp({ name: 'elm', image: 'base' });

  const paths = buildTestVmPaths(ctx.dataDir, imp.id);
  const group = readGroupRecord(paths);

  invariant(group?.vmm);

  const pid = group.vmm.pid;

  const start = await ctx.governor.readUsage();

  await Promise.race([cut.stopped, ctx.client.imps.remove({ name: imp.name })]);

  removeGroupRecord(paths);

  ctx.fake.queue('stop', 'fail', 'fail', 'fail');

  await ctx.restartImpd();
  await ctx.imps.waitForLifecycle();

  const [work] = await ctx.readRemovals();

  invariant(work);

  const replacement = readGroupRecord(paths);

  const held = await ctx.governor.readUsage();

  expect(replacement?.vmm?.pid).toBe(pid);
  expect(replacement?.vmId).not.toBe(group.vmId);
  expect(work.params).toMatchObject({ vmIds: [group.vmId] });
  expect(ctx.impd.governed.operations.readParked(work.id)).not.toBeNull();
  expect(ctx.fake.alive.has(pid)).toBeTrue();
  expect(start.usedMib).toBe(300);
  expect(held.usedMib).toBe(imp.maxMemoryMib ?? imp.memoryMib);
  expect(existsSync(paths.disk)).toBeTrue();

  ctx.advance(60_000);

  await ctx.waitForEnd();

  expect(ctx.fake.alive.has(pid)).toBeFalse();
  expect(existsSync(paths.disk)).toBeFalse();

  const done = await ctx.governor.readUsage();

  expect(done.usedMib).toBe(0);
});

test.each([{ reading: null }, { reading: { ramMib: 175, hugetlbMib: 0 } }])(
  'it charges the maximum for an uncertain removal with reading $reading',
  async (row) => {
    const ctx = await setupTest({
      boundaries: { host: { readVmRam: () => Promise.resolve(row.reading) } },
    });

    const imp = await ctx.imps.createImp({ name: 'maple', image: 'base', memoryMib: 512 });
    const record = await readImpById(ctx.db, imp.id);

    invariant(record);

    const pid = getStubPid(ctx.fake, record);

    ctx.fake.setOwner(pid, { uid: null, cgroup: null });

    await expect(ctx.client.imps.remove({ name: imp.name })).rejects.toMatchObject({
      code: 'PARKED',
    });

    const before = await ctx.governor.readUsage();

    expect(before.usedMib).toBe(512);
    expect(ctx.fake.alive.has(pid)).toBeTrue();

    ctx.fake.setOwner(pid, { uid: null, cgroup: `/imps/${imp.id}` });

    await ctx.client.imps.remove({ name: imp.name });

    const after = await ctx.governor.readUsage();

    expect(after.usedMib).toBe(0);
    expect(ctx.fake.alive.has(pid)).toBeFalse();
  },
);

test('it frees pool pages when the VM stops and keeps a disk error private during cleanup', async () => {
  const hidden = '/store/private/elm';

  const ctx = await setupTest({
    env: { IMP_HUGE_PAGES: '2M' },
    readHugePagePool: () => ({ totalMib: 256, freeMib: 256 }),
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return { ...storage, removeImpDisk: () => Promise.reject(new Error(hidden)) };
    },
  });

  const imp = await ctx.imps.createImp({ name: 'elm', image: 'base', memoryMib: 256 });
  const reader = await ctx.client.tokens.create({ name: 'viewer', scope: 'read', imps: ['elm'] });

  const view = ctx.buildClient(reader.secret);
  const message = 'The removal needs recovery before it can finish.';

  await expect(ctx.client.imps.remove({ name: imp.name })).rejects.toMatchObject({
    code: 'PARKED',
    message,
    data: { why: message },
  });

  const [work] = await ctx.readRemovals();

  invariant(work);

  const visible = await view.operations.get({ id: work.id });

  expect(visible).toMatchObject({
    currentStep: 'disk',
    parked: { why: message },
    error: { code: 'PARKED', message },
  });

  expect(JSON.stringify(visible)).not.toContain(hidden);

  await expect(ctx.client.imps.start({ name: imp.name })).rejects.toMatchObject({
    code: 'PARKED',
    data: { why: message },
  });

  expect(ctx.logs).toContainEqual(expect.toInclude(hidden));
  expect(ctx.fake.alive.size).toBe(0);
  expect(ctx.governor.isAdmitted(imp.id)).toBeFalse();

  const peer = await ctx.imps.createImp({ name: 'juniper', image: 'base', memoryMib: 256 });

  expect(peer.state).toBe('running');
});
