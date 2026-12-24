import { truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { runSql } from '../platform/run-sql';

const MIB = 1024 ** 2;

export interface RestorableImp {
  readonly impId: string;
  readonly disk: string;
  readonly checkpointId: string;
}

// The imp `dev` on a 2 MiB disk that starts with B, whose checkpoint `v1` holds a 1 MiB disk that
// starts with A
export async function seedRestorableImp(
  ctx: TestImpd,
  state: 'running' | 'sleeping' | 'stopped',
): Promise<RestorableImp> {
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      diskBytes: MIB,
    }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });

  const disk = ctx.storage.resolveImpPaths(imp.id).disk;

  writeFileSync(disk, 'A');
  truncateSync(disk, MIB);

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });

  // a disk below the least that the API takes, so each copy of it is quick
  await ctx.impd.imps.resizeDisk({ kind: 'name', name: 'dev' }, 2);

  const file = await open(disk, 'r+');

  await file.write('B', 0);
  await file.close();

  if (state !== 'stopped') {
    await ctx.client.imps.start({ name: 'dev' });
  }

  if (state === 'sleeping') {
    await ctx.client.imps.sleep({ name: 'dev' });
  }

  return { impId: imp.id, disk, checkpointId: checkpoint.id };
}
