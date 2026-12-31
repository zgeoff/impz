import { expect, test } from 'bun:test';
import { listCheckpoints, listKeptCheckpoints } from '../../features/checkpoints/checkpoint-record';
import { CHECKPOINT_ID, DISK_ID, FILES_ID, IMAGE, REPLAY_ID, TEMPLATE, WORK_ID } from './constants';
import { createDiskFixture } from './create-disk-fixture';
import { seedDiskRetention } from './seed-disk-retention';

test('it leaves the migrated checkpoint with a pin and no imp hold and retains all names at startup', async () => {
  const ctx = await createDiskFixture('stand-in');
  const retention = await seedDiskRetention(ctx);

  const db = retention.daemon.db;

  const kept = await listKeptCheckpoints(db, [CHECKPOINT_ID]);

  await expect(listCheckpoints(db, DISK_ID)).resolves.toStrictEqual([]);

  expect(kept.map((entry) => entry.checkpoint.id)).toStrictEqual([CHECKPOINT_ID]);

  expect(retention.starts).toStrictEqual([
    {
      impIds: new Set([DISK_ID, REPLAY_ID]),
      checkpointIds: new Set([CHECKPOINT_ID]),
      imageDigests: new Set([IMAGE]),
      artifactKeys: new Set([FILES_ID, `sl-${WORK_ID}`]),
      templateKeys: new Set([TEMPLATE]),
      openOperationIds: new Set([WORK_ID]),
    },
  ]);
});
