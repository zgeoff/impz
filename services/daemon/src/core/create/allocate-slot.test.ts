import { expect, test } from 'bun:test';
import { createImage } from '../../impd/images/create-image';
import { buildMockNewImp } from '../../test-utils/core/build-mock-new-imp';
import { requireAnswer } from '../../test-utils/core/require-answer';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { buildMockNewImage } from '../../test-utils/services/build-mock-new-image';
import { allocateSlot } from './allocate-slot';
import { createImpInFreeSlot } from './create-imp-in-free-slot';

test('#allocateSlot takes the lowest free slot, reusing a gap', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 2, ip: '10.66.0.4' }),
  );

  const slot = await allocateSlot(ctx.db, 16);

  expect(slot).toBe(1);
});

test('#allocateSlot gives concurrent creates distinct slots', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imps = await Promise.all(
    ['a', 'b', 'c', 'd'].map((name) =>
      createImpInFreeSlot(
        ctx.db,
        {
          name,
          imageName: image.name,
          imageArtifactId: image.id,
          imageDigest: image.digest,
          vcpus: 1,
          memoryMib: 512,
        },
        { count: 16, findIp: (slot) => `10.66.0.${String(slot + 2)}` },
      ),
    ),
  );

  expect(imps.map((imp) => requireAnswer(imp).slot)).toIncludeSameMembers([0, 1, 2, 3]);
});

test('#allocateSlot throws when every slot is taken', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await expect(allocateSlot(ctx.db, 2)).rejects.toThrowWithMessage(
    Error,
    'every one of the 2 slots is taken',
  );
});
