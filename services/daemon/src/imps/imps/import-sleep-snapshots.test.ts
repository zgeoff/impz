import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpByName } from '../../platform/db/list-imps';
import { updateImpState } from '../../platform/db/update-imp-state';
import { readArtifacts } from '../../test-utils/vm/read-artifacts';
import { seedLegacySleepFolder } from '../../test-utils/vm/seed-legacy-sleep-folder';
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

  return Object.assign(harness, { readSleeps });
}

test('it imports the snapshot folder of an older impd as the sleep artifact of its imp, and wakes from it', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedLegacySleepFolder(ctx, created.id);

  await ctx.restartImpd();

  const imported = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));
  const woken = await ctx.client.imps.wake({ name: 'dev' });

  expect({
    storageKey: imported?.storageKey,
    kind: imported?.kind,
    wakes: ctx.fake.wakes.length,
    state: woken.state,
  }).toStrictEqual({
    storageKey: `${created.id}/sleep`,
    kind: 'sleep',
    wakes: 1,
    state: 'running',
  });
});

test('it removes the memory of an older impd whose wake was cut in its load, and boots the imp cold', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  // an older impd renamed meta.json while a wake loaded the memory
  await seedLegacySleepFolder(ctx, created.id, 'meta.json.loading');

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');
  const taggedSleep = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));
  const sleeps = await ctx.readSleeps();

  expect({
    state: imp?.state,
    isLoadable: taggedSleep !== undefined,
    sleeps: sleeps.length,
  }).toStrictEqual({ state: 'stopped', isLoadable: false, sleeps: 0 });
});

test('it removes the memory of an older impd that lies beside an imp that is not asleep', async () => {
  const ctx = await setupTest();
  const created = await createReadyImp(ctx.client, { name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  await seedLegacySleepFolder(ctx, created.id);
  await updateImpState(ctx.db, created.id, { reason: 'repaired', state: 'stopped', vmId: null });

  await ctx.restartImpd();

  const sleeps = await ctx.readSleeps();

  expect({
    sleeps: sleeps.length,
    isMemoryKept: existsSync(ctx.storage.resolveImpPaths(created.id).memFile),
  }).toStrictEqual({ sleeps: 0, isMemoryKept: false });
});
