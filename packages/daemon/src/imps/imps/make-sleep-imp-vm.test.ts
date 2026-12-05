import { expect, onTestFinished, test } from 'bun:test';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { readArtifacts } from '../../test-utils/vm/read-artifacts';
import { seedSpentSleepMemory } from '../../test-utils/vm/seed-spent-sleep-memory';
import { buildSleepTag } from '../../vm/sleep/build-sleep-tag';
import { readTaggedArtifact } from '../../vm/storage/artifacts/read-tagged-artifact';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, { env: readImpEnv() });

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

test('it keeps the memory of a sleep as a sleep artifact of the imp, with its identity and no parent', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });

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

test('it takes a full snapshot for a cold boot and a diff of the woken memory for the next sleep', async () => {
  const ctx = await setupTest();

  await ctx.client.imps.create({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });
  await ctx.client.imps.sleep({ name: 'dev' });

  expect(ctx.fake.snapshotTypes).toStrictEqual(['Full', 'Diff']);
});

test('it keeps at most two sleep artifacts and no staging once ten sleeps and wakes have run and retention has run', async () => {
  const ctx = await setupTest();
  const created = await ctx.client.imps.create({ name: 'dev' });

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
  const created = await ctx.client.imps.create({ name: 'dev' });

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
