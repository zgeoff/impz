import { expect, test } from 'bun:test';
import { listImages } from '../../services/images/storage/create-image';
import { createNamedImageArtifact } from './create-named-image-artifact';
import { createTestArtifacts } from './create-test-artifacts';
import { readArtifactHolders } from './read-artifact-holders';
import { readArtifacts } from './read-artifacts';

async function setupTest() {
  const ctx = await createTestArtifacts();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  return ctx;
}

test('it makes an image that only its name holds', async () => {
  const ctx = await setupTest();

  const result = await createNamedImageArtifact(ctx, {
    name: 'ubuntu',
    ref: 'ubuntu:latest',
    files: { kind: 'image', origin: null, source: { kind: 'imp-disk', impId: 'imp-a' } },
  });

  const created = ctx.requireCreated(result);

  const images = await listImages(ctx.db);

  expect({
    images: images.map((image) => ({ name: image.name, id: image.id, ref: image.ref })),
    holders: await readArtifactHolders(ctx.db, created.id),
  }).toStrictEqual({
    images: [{ name: 'ubuntu', id: created.id, ref: 'ubuntu:latest' }],
    holders: [],
  });
});

test('it leaves files that nothing holds when its check refuses the name', async () => {
  const ctx = await setupTest();

  const create = createNamedImageArtifact(ctx, {
    name: 'ubuntu',
    ref: null,
    files: { kind: 'image', origin: null, source: { kind: 'imp-disk', impId: 'imp-a' } },
    check: () => Promise.reject(new Error('the name is taken')),
  });

  await expect(create).rejects.toThrow('the name is taken');

  await ctx.retention.reconcile(ctx.reconcilerContext);

  const artifacts = await readArtifacts(ctx.db);

  expect(artifacts).toStrictEqual([]);
});
