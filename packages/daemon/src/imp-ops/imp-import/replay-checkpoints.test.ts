import { expect, test } from 'bun:test';
import { listCheckpoints } from '../../platform/db/checkpoint-record';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { replayCheckpoints } from './replay-checkpoints';

async function setupTest() {
  const stack = await createTestArtifacts();
  const image = await createImage(stack.db, buildMockNewImage());

  const imp = await createImp(
    stack.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const deps = { db: stack.db, storage: stack.storage, artifacts: stack.artifacts };

  return {
    ...stack,
    imp,
    replay: (labels: readonly (string | null)[]) =>
      replayCheckpoints(deps, {
        impId: imp.id,
        checkpoints: labels.map((label, index) => ({
          label,
          createdAt: new Date(1_800_000_000_000 + index),
          diskBytes: 4096,
        })),
        writeCheckpoint: () => Promise.resolve(),
      }),
  };
}

test('it replays each checkpoint with its label, oldest first', async () => {
  const ctx = await setupTest();

  await ctx.replay(['clean', null]);

  const replayed = await listCheckpoints(ctx.db, ctx.imp.id);

  expect(replayed.map((checkpoint) => checkpoint.label)).toStrictEqual([null, 'clean']);
});

test('it replays a checkpoint that an older impd labelled sleep, without the label', async () => {
  const ctx = await setupTest();

  await ctx.replay(['sleep']);

  const replayed = await listCheckpoints(ctx.db, ctx.imp.id);

  expect(replayed.map((checkpoint) => checkpoint.label)).toStrictEqual([null]);
});
