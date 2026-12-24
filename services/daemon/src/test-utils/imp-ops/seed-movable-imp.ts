import { truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { runSql } from '../platform/run-sql';

const MIB = 1024 ** 2;

// The imp `dev`, whose 1 MiB disk starts with B and whose checkpoint `v1` starts with A, with a
// value of its own in each setting that a move brings
export async function seedMovableImp(
  ctx: TestImpd,
  state: 'running' | 'stopped' = 'running',
): Promise<{ impId: string; checkpointId: string }> {
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'base' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'dev',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: image.digest,
      diskBytes: MIB,
      vcpus: 3,
      memoryMib: 768,
      maxMemoryMib: 1536,
      httpPort: 3456,
      cpu: { limit: 1.5, weight: 250 },
      labels: { tier: 'green' },
      servicePorts: { docs: 4321 },
      isBackedUp: false,
      egress: { mode: 'box', allow: ['example.com'] },
    }),
  );

  await runSql(ctx.db, `UPDATE imps SET state = 'stopped' WHERE id = '${imp.id}'`);

  await ctx.storage.createImpDisk(imp.id, { kind: 'empty' });

  const disk = ctx.storage.resolveImpPaths(imp.id).disk;

  writeFileSync(disk, 'A');
  truncateSync(disk, MIB);

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'v1' });
  const file = await open(disk, 'r+');

  await file.write('B', 0);
  await file.close();

  if (state === 'running') {
    await ctx.client.imps.start({ name: 'dev' });
  }

  return { impId: imp.id, checkpointId: checkpoint.id };
}
