import { expect, test } from 'bun:test';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createImage } from './create-image';
import { createImp } from './list-imps';
import { readSpentMemoryAt } from './read-spent-memory-at';
import { writeSpentMemory } from './write-spent-memory';

test('it names the memory that a guest resumed from, and reads it back', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeSpentMemory(ctx.db, imp.id, 1_800_000_000_000);

  const spentAt = await readSpentMemoryAt(ctx.db, imp.id);

  expect(spentAt).toBe(1_800_000_000_000);
});

test('it replaces the memory that an earlier wake spent', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await writeSpentMemory(ctx.db, imp.id, 1000);
  await writeSpentMemory(ctx.db, imp.id, 2000);

  const spentAt = await readSpentMemoryAt(ctx.db, imp.id);

  expect(spentAt).toBe(2000);
});
