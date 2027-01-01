import { expect, test } from 'bun:test';
import { listCheckpoints, listKeptCheckpoints } from '../../features/checkpoints/checkpoint-record';
import { buildCheckpointStore } from '../../impd/build-checkpoint-store';
import { CHECKPOINT_ID, DISK_ID, FILES_ID, IMAGE, TEMPLATE, WORK_ID } from './constants';
import { createDiskFixture } from './create-disk-fixture';
import { seedDiskRetention } from './seed-disk-retention';

test('it leaves the migrated checkpoint with a pin and no imp hold and retains all names at startup', async () => {
  const ctx = await createDiskFixture('stand-in');
  const retention = await seedDiskRetention(ctx);

  const store = buildCheckpointStore(retention.daemon.db);

  const kept = await listKeptCheckpoints(store, [CHECKPOINT_ID]);

  await expect(listCheckpoints(store, DISK_ID)).resolves.toStrictEqual([]);

  expect(kept).toStrictEqual([
    {
      checkpoint: {
        id: CHECKPOINT_ID,
        impId: DISK_ID,
        label: null,
        createdAt: expect.any(Date),
        sizeBytes: 6,
        diskBytes: 32 * 1024 ** 3,
        storageKey: `${DISK_ID}/${CHECKPOINT_ID}`,
      },
      isPinned: true,
      digest: null,
    },
  ]);

  expect(retention.starts).toStrictEqual([
    {
      impIds: new Set([DISK_ID]),
      checkpointIds: new Set([CHECKPOINT_ID]),
      imageDigests: new Set([IMAGE]),
      artifactKeys: new Set([FILES_ID, `sl-${WORK_ID}`]),
      templateKeys: new Set([TEMPLATE]),
      openOperationIds: new Set([WORK_ID]),
    },
  ]);
});
