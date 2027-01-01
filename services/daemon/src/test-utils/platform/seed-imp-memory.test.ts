import { expect, test } from 'bun:test';
import { readImpById } from '../../core/rows/list-imps';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../core/build-mock-new-imp';
import { buildMockNewImage } from '../services/build-mock-new-image';
import { createImp } from './create-imp';
import { createTestDatabase } from './create-test-database';
import { seedImpMemory } from './seed-imp-memory';

test('it sets the memory and the memory ceiling of the imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImpMemory(ctx, imp.id, { memoryMib: 256, maxMemoryMib: 1024 });

  const seeded = await readImpById(ctx.db, imp.id);

  expect(seeded).toMatchObject({ memoryMib: 256, maxMemoryMib: 1024 });
});
