import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../../test-utils/platform/build-operation-trace';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { dialStubAgent } from '../../../test-utils/vm/dial-stub-agent';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { seedSpentSleepMemory } from '../../../test-utils/vm/seed-spent-sleep-memory';
import { openExecStream } from '../../../vm/agent-client/exec-stream';
import { sendActivity } from '../../../vm/agent-client/send-agent-request';
import { readTaggedArtifact } from '../../files/artifacts/read-tagged-artifact';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { readImpByName } from '../../rows/list-imps';

async function setupTest(options: Pick<TestImpdOptions, 'frozenClockMs' | 'wrapDatabase'> = {}) {
  const stack = new AsyncDisposableStack();

  // In Bun, an arrow here keeps the test daemon reachable until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const harness = await startTestImpd(stack, { env: readImpEnv(), ...options });

  await harness.createTestImage('ubuntu');

  const readSleeps = async () => {
    const artifacts = await readArtifacts(harness.db);

    return artifacts.filter((artifact) => artifact.kind === 'sleep');
  };

  // the interval of the retention reconciler, which the clock passes
  const advancePastRetention = () => {
    harness.advance(30_001);
  };

  return Object.assign(harness, { readSleeps, advancePastRetention });
}

// A sleep makes 14 operation writes, and a forced one 16. One falls between each two driver calls of
// its steps, so a cut on each side of every write is a cut on each side of every call. A cut while
// the memory is written leaves a part of it, so that guest runs on.
test.each([
  { force: false, moment: 'before-commit', stop: 1, state: 'running', vms: 1 },
  { force: false, moment: 'after-commit', stop: 1, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 2, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 2, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 3, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 3, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 4, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 4, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 5, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 5, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 6, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 6, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 7, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 7, state: 'running', vms: 1 },
  { force: false, moment: 'before-commit', stop: 8, state: 'running', vms: 1 },
  { force: false, moment: 'after-commit', stop: 8, state: 'running', vms: 1 },
  { force: false, moment: 'before-commit', stop: 9, state: 'running', vms: 1 },
  { force: false, moment: 'after-commit', stop: 9, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 10, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 10, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 11, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 11, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 12, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 12, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 13, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 13, state: 'sleeping', vms: 0 },
  { force: false, moment: 'before-commit', stop: 14, state: 'sleeping', vms: 0 },
  { force: false, moment: 'after-commit', stop: 14, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 1, state: 'running', vms: 1 },
  { force: true, moment: 'after-commit', stop: 1, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 2, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 2, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 3, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 3, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 4, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 4, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 5, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 5, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 6, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 6, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 7, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 7, state: 'running', vms: 1 },
  { force: true, moment: 'before-commit', stop: 8, state: 'running', vms: 1 },
  { force: true, moment: 'after-commit', stop: 8, state: 'running', vms: 1 },
  { force: true, moment: 'before-commit', stop: 9, state: 'running', vms: 1 },
  { force: true, moment: 'after-commit', stop: 9, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 10, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 10, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 11, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 11, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 12, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 12, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 13, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 13, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 14, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 14, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 15, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 15, state: 'sleeping', vms: 0 },
  { force: true, moment: 'before-commit', stop: 16, state: 'sleeping', vms: 0 },
  { force: true, moment: 'after-commit', stop: 16, state: 'sleeping', vms: 0 },
] as const)(
  'it leaves the imp $state with $vms VMs when impd dies in write $stop $moment of a sleep with force $force, and its guest lives through the next wake, sleep and wake',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest({ wrapDatabase: killer.wrap });

    await createReadyImp(ctx.client, { name: 'dev' });

    const bootsBeforeSleep = ctx.fake.boots.length;
    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.sleep({ name: 'dev', force: row.force }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = row.force
      ? [
          'vm.forced-sleep queued',
          'vm.forced-sleep running, checkMemory running',
          'checkMemory succeeded, copyMemoryBase running',
          'copyMemoryBase undo',
          'copyMemoryBase succeeded, pause running',
          'pause undo',
          'pause succeeded, writeMemory running',
          'writeMemory undo',
          'writeMemory succeeded',
          'stop running',
          'stop succeeded',
          'commitMemory running',
          'commitMemory succeeded',
          'removeGroup running',
          'removeGroup succeeded',
          'vm.forced-sleep succeeded',
        ]
      : [
          'vm.sleep queued',
          'vm.sleep running, checkMemory running',
          'checkMemory succeeded, copyMemoryBase running',
          'copyMemoryBase undo',
          'copyMemoryBase succeeded, pause running',
          'pause undo',
          'pause succeeded, writeMemory running',
          'writeMemory undo',
          'writeMemory succeeded, stop running',
          'stop undo',
          'stop succeeded, commitMemory running',
          'commitMemory succeeded',
          'removeGroup running',
          'removeGroup succeeded, vm.sleep succeeded',
        ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.moment === 'before-commit' ? [row.stop] : [],
    });

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      error: settled?.error,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: row.state, error: null, vms: row.vms, broken: [] });

    await ctx.client.imps.wake({ name: 'dev' });
    await ctx.client.imps.sleep({ name: 'dev' });

    const slept = await readImpByName(ctx.db, 'dev');

    const vmsAsleep = ctx.fake.alive.size;

    await ctx.client.imps.wake({ name: 'dev' });

    const woken = await readImpByName(ctx.db, 'dev');

    expect({
      slept: slept?.state,
      vmsAsleep,
      woken: woken?.state,
      boots: ctx.fake.boots.length - bootsBeforeSleep,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      slept: 'sleeping',
      vmsAsleep: 0,
      woken: 'running',
      boots: 0,
      vms: 1,
      broken: [],
    });
  },
);

test('it waits until a young guest has been up for 1.5 s before it sleeps it', async () => {
  const ctx = await setupTest({ frozenClockMs: Date.parse('2026-10-09T12:00:00Z') });

  await createReadyImp(ctx.client, { name: 'dev' });

  ctx.fake.setGuestUptime(100);

  await ctx.client.imps.sleep({ name: 'dev' });

  const asleep = await readImpByName(ctx.db, 'dev');

  const waitedMs = ctx.logs
    .map((line) => /waited (?<ms>\d+)ms for a young guest/u.exec(line)?.groups?.['ms'])
    .find((durationMs) => durationMs !== undefined);

  expect({ state: asleep?.state, waitedMs }).toStrictEqual({ state: 'sleeping', waitedMs: '1400' });
});

test('it keeps the memory of a sleep as a sleep artifact of the imp, with its identity and no parent', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  invariant(tagged);

  expect({
    kind: tagged.kind,
    origin: tagged.origin,
    parts: tagged.parts,
    parentId: tagged.parentId,
    meta: tagged.meta,
  }).toStrictEqual({
    kind: 'sleep',
    origin: { impId: created.id },
    parts: ['vmstate', 'mem'],
    parentId: null,
    meta: {
      agentVersion: '0.1.0',
      arch: 'x86_64',
      cpuFlags: 'test-flags',
      cpuModel: 'Test CPU',
      createdAt: expect.any(Number),
      firecrackerVersion: 'v1.17.0',
      guestKernel: 'k',
      hostKernel: 'test',
      memoryMib: 2048,
      ramMib: 300,
      sessions: [],
      snapshotVersion: 'v12.0.0',
      subnet: '10.66.0.0/16',
      systemDrive: expect.any(String),
      systemDrivePath: expect.any(String),
    },
  });
});

test('it keeps the sessions impd saw last, as detached, when the agent does not answer at the sleep', async () => {
  const ctx = await setupTest({ frozenClockMs: 1_760_000_000_000 });
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  const vsockPath = buildTestVmPaths(ctx.dataDir, created.id).vsockSocket;

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const agent = await startTestGuest(vsockPath, { stack });

  const main = await openExecStream(dialStubAgent(vsockPath), {
    argv: ['sh'],
    tty: true,
    session: 'main',
  });

  stack.defer(() => {
    main.close();
  });

  const activity = await sendActivity(dialStubAgent(vsockPath));

  const [seen] = activity.sessions;

  invariant(seen);

  await ctx.client.sessions.list({ name: 'dev' });

  agent.close();
  ctx.advance(1000);

  await ctx.client.imps.sleep({ name: 'dev' });

  const meta = await readSleepMeta(ctx.db, created.id);

  expect(meta?.sessions).toStrictEqual([
    { ...seen, attached: false, observedUnixMs: 1_760_000_000_000 },
  ]);
});

test('it takes a full snapshot for a cold boot and a diff of the woken memory for the next sleep', async () => {
  const ctx = await setupTest();

  await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect(ctx.fake.snapshotTypes).toStrictEqual(['Full', 'Diff']);
});

test('it keeps at most two sleep artifacts and no staging once ten sleeps and wakes have run and retention has run', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  for (let cycle = 0; cycle < 10; cycle += 1) {
    await ctx.client.imps.sleep({ name: 'dev' });
    await ctx.client.imps.wake({ name: 'dev' });
  }

  await ctx.client.imps.sleep({ name: 'dev' });

  ctx.advancePastRetention();

  await waitFor(async () => {
    const sleeps = await ctx.readSleeps();

    expect(sleeps.length).toBeLessThanOrEqual(2);
  });

  const sleeps = await ctx.readSleeps();
  const broken = await readBrokenInvariants(ctx, true);
  const taggedSleep = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect({
    hasSleeps: sleeps.length > 0,
    isTagged: taggedSleep !== undefined,
    broken,
  }).toStrictEqual({ hasSleeps: true, isTagged: true, broken: [] });
});

test('it never wakes from memory that a guest resumed from, and retention removes it', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const [memory] = await ctx.readSleeps();

  invariant(memory);

  // a wake that resumed its guest and was cut before it finished
  await seedSpentSleepMemory(ctx, created.id);

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const taggedSleep = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  expect({ state: imp?.state, isLoadable: taggedSleep !== undefined }).toStrictEqual({
    state: 'stopped',
    isLoadable: false,
  });

  ctx.advancePastRetention();

  await waitFor(async () => {
    const sleeps = await ctx.readSleeps();

    expect(sleeps).toStrictEqual([]);
  });
});
