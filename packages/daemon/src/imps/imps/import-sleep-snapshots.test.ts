import { expect, onTestFinished, test } from 'bun:test';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpByName } from '../../platform/db/list-imps';
import { readArtifacts } from '../../test-utils/vm/read-artifacts';
import { readSleepFiles } from '../../test-utils/vm/read-sleep-files';
import { buildSleepTag } from '../../vm/sleep/create-sleep-memory';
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
  const created = await ctx.client.imps.create({ name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  invariant(tagged);

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  // the layout of an older impd: the files and meta.json in the imp's snapshot folder
  const paths = ctx.storage.resolveImpPaths(created.id);

  mkdirSync(paths.snapshotDir, { recursive: true });
  copyFileSync(files.vmstate, paths.vmstate);
  copyFileSync(files.memFile, paths.memFile);
  writeFileSync(paths.snapshotMeta, JSON.stringify(tagged.meta));

  await ctx.db.deleteFrom('artifact_tags').where('artifact_id', '=', tagged.id).execute();
  await ctx.db.deleteFrom('artifacts').where('id', '=', tagged.id).execute();

  rmSync(dirname(files.memFile), { recursive: true, force: true });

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
  const created = await ctx.client.imps.create({ name: 'dev' });

  await ctx.client.imps.sleep({ name: 'dev' });

  const tagged = await readTaggedArtifact(ctx.db, buildSleepTag(created.id));

  invariant(tagged);

  const files = await readSleepFiles(ctx, created.id);

  invariant(files);

  const paths = ctx.storage.resolveImpPaths(created.id);

  mkdirSync(paths.snapshotDir, { recursive: true });
  copyFileSync(files.vmstate, paths.vmstate);
  copyFileSync(files.memFile, paths.memFile);

  // an older impd renamed meta.json while a wake loaded the memory
  writeFileSync(`${paths.snapshotMeta}.loading`, JSON.stringify(tagged.meta));

  await ctx.db.deleteFrom('artifact_tags').where('artifact_id', '=', tagged.id).execute();
  await ctx.db.deleteFrom('artifacts').where('id', '=', tagged.id).execute();

  rmSync(dirname(files.memFile), { recursive: true, force: true });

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
