import { expect, test } from 'bun:test';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { createImage } from './create-image';
import { createImp } from './list-imps';
import { readSpentMemoryAt } from './read-spent-memory-at';

test('it reads null for an imp no guest has resumed a memory for', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const spentAt = await readSpentMemoryAt(ctx.db, imp.id);

  expect(spentAt).toBeNull();
});

test('it reads null for an imp that does not exist', async () => {
  const ctx = await createTestDatabase();
  const spentAt = await readSpentMemoryAt(ctx.db, 'imp-missing');

  expect(spentAt).toBeNull();
});
