import { join } from 'node:path';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { importBootTemplates } from '../../imps/imps/import-boot-templates';
import { adoptCheckpoint } from '../../platform/db/checkpoint-record';
import { createImage } from '../../platform/db/create-image';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { removeHold } from '../../vm/storage/artifacts/remove-hold';
import { writeHolder } from '../../vm/storage/artifacts/write-holder';
import { buildImagePaths, buildTemplatesDir } from '../../vm/storage/build-imp-paths';
import type { LiveStorage, RemovedCheckpoint } from '../../vm/storage/storage-backend';
import { buildMockMoveTicketRow } from '../imp-ops/build-mock-move-ticket-row';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { seedImpFact } from '../platform/seed-imp-fact';
import { seedRunningImp } from '../platform/seed-running-imp';
import { seedLegacyZfsCheckpoint } from '../vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../vm/seed-legacy-zfs-image';
import { CHECKPOINT_ID, DISK_ID, FILES_ID, IMAGE, TEMPLATE } from './constants';
import type { createDiskFixture } from './create-disk-fixture';
import { createFixtureStorage } from './create-fixture-storage';

export async function seedDiskRetention(ctx: Awaited<ReturnType<typeof createDiskFixture>>) {
  const dataDir = ctx.resource.dataDir;
  const root = ctx.resource.root;
  const directory = ctx.resource.directory;
  const backend = createFixtureStorage(ctx.resource);
  const path = join(directory, 'daemon.sqlite');

  const db = await openSharedDatabase(path);

  const image = buildImagePaths(dataDir, IMAGE).rootfs;
  const template = join(buildTemplatesDir(dataDir), TEMPLATE);
  const disk = backend.resolveImpPaths(DISK_ID);

  try {
    await seedRunningImp({ db }, { id: DISK_ID, name: 'reed' });
    await seedImpFact(db, DISK_ID, { kind: 'stopped' });

    if (root === null) {
      await Bun.write(join(disk.checkpointsDir, CHECKPOINT_ID, 'disk.ext4'), 'before');
      await Bun.write(image, 'image');
    } else {
      const host = { root, dataDir, run: ctx.command };

      await seedLegacyZfsCheckpoint(host, DISK_ID, CHECKPOINT_ID);

      await seedLegacyZfsImage(host, IMAGE, async () => {
        await Bun.write(image, 'image');
      });
    }

    await adoptCheckpoint(db, { impId: DISK_ID, id: CHECKPOINT_ID, label: null, sizeBytes: 6 });

    await db.transaction().execute(async (trx) => {
      await writeHolder(trx, CHECKPOINT_ID, 'pin:archive');
      await removeHold(trx, CHECKPOINT_ID, { holder: `imp:${DISK_ID}` });
    });

    await createImage(db, buildMockNewImage({ digest: IMAGE }));
    await createImage(db, buildMockNewImage({ digest: FILES_ID }));

    await Bun.write(join(template, 'mem'), 'template');
    await Bun.write(join(template, 'vmstate'), 'state');

    await Bun.write(
      join(template, 'meta.json'),
      JSON.stringify({ buildId: 'elm', vcpus: 1, memoryMib: 256, systemDrivePath: '/system' }),
    );

    await importBootTemplates({ db, dataDir });

    await writeMoveTicket(
      db,
      buildMockMoveTicketRow({
        id: 'pond',
        kind: 'set',
        checkpoints: 1,
        checkpoint_bytes: 4096,
        issued_at: Date.now(),
      }),
    );
  } finally {
    await db.destroy();
  }

  const starts: LiveStorage[] = [];
  const removals: (readonly RemovedCheckpoint[])[] = [];
  const sweeps: LiveStorage[] = [];

  const daemon = await startTestImpd(ctx.stack, {
    dataDir: directory,
    openDatabase: (now) => openSharedDatabase(path, now),
    createStorage: () => ({
      ...backend,
      start: (live) => {
        starts.push(live);

        return backend.start(live);
      },
      dropUnnamed: (live, options) => {
        sweeps.push(live);

        return backend.dropUnnamed(live, options);
      },
      removeImpDisk: (id, pins) => {
        removals.push(pins);

        return backend.removeImpDisk(id, pins);
      },
    }),
  });

  return { daemon, starts, removals, sweeps, image, template: join(template, 'mem') };
}
