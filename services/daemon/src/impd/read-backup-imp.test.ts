import { expect, test } from 'bun:test';
import { toStoredImp } from '../core/write-imp/to-stored-imp';
import { buildMockNewImp } from '../test-utils/core/build-mock-new-imp';
import { buildMockCheckpointRecord } from '../test-utils/features/build-mock-checkpoint-record';
import { createImp } from '../test-utils/platform/create-imp';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { seedImageContent } from '../test-utils/platform/seed-image-content';
import { seedImageUnnamed } from '../test-utils/platform/seed-image-unnamed';
import { seedUnsettledPort } from '../test-utils/platform/seed-unsettled-port';
import { buildMockNewImage } from '../test-utils/services/build-mock-new-image';
import { createImage } from './images/create-image';
import { readBackupImp } from './read-backup-imp';

test('it reads the settings of an imp, and keeps the grants and the policy that it is given', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({
      name: 'marble',
      imageName: image.name,
      imageArtifactId: image.id,
      imageDigest: 'sha256:cloned',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 2048,
      httpPort: 8080,
      diskBytes: 4096,
      isIdentityResetPending: true,
      owner: { iss: 'host:h1', sub: 'token:tok-1' },
      project: 'shop',
      labels: { tier: 'web' },
      servicePorts: { api: 3000 },
      cpu: { limit: 0.5, weight: 20 },
    }),
  );

  const checkpoint = buildMockCheckpointRecord({ impId: imp.id });

  const saved = await readBackupImp(ctx.db, toStoredImp(imp), {
    grants: { grants: ['npm'], filteredGrants: [], scopedGrants: [] },
    'network-policy': { mode: 'box', allow: ['github.com'], networks: ['db', 'web'] },
    checkpoints: [checkpoint],
    left: [{ what: 'exposure', why: 'A restored imp starts private.' }],
  });

  expect(saved).toStrictEqual({
    definition: {
      name: 'marble',
      project: 'shop',
      owner: { iss: 'host:h1', sub: 'token:tok-1' },
      labels: { tier: 'web' },
      imageName: image.name,
      imageDigest: 'sha256:cloned',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 2048,
      cpuLimit: 0.5,
      cpuWeight: 20,
      diskBytes: 4096,
      httpPort: 8080,
      servicePorts: { api: 3000 },
      isBackedUp: true,
      needsNewIdentity: true,
      needsDiskGrow: false,
      coldBoots: [],
    },
    parts: {
      grants: { grants: ['npm'], filteredGrants: [], scopedGrants: [] },
      'network-policy': { mode: 'box', allow: ['github.com'], networks: ['db', 'web'] },
    },
    left: [{ what: 'exposure', why: 'A restored imp starts private.' }],
    checkpoints: [checkpoint],
    image: expect.objectContaining({ id: image.id, digest: image.digest }),
  });
});

test('it keeps settled ports and omits ports that another host cannot reconcile', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ servicePorts: { api: 3000, web: 4000 } }));

  await seedUnsettledPort(ctx, { impId: imp.id, service: 'web', formerPort: 3100 });

  const saved = await readBackupImp(ctx.db, toStoredImp(imp), {
    grants: { grants: [], filteredGrants: [], scopedGrants: [] },
    'network-policy': { mode: 'open', allow: [], networks: [] },
    checkpoints: [],
    left: [],
  });

  expect(saved.definition.servicePorts).toStrictEqual({ api: 3000 });
});

test.each([4096.5, 0, -1])('it rejects a checkpoint size of %p bytes', async (diskBytes) => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await expect(
    readBackupImp(ctx.db, toStoredImp(imp), {
      grants: { grants: [], filteredGrants: [], scopedGrants: [] },
      'network-policy': { mode: 'open', allow: [], networks: [] },
      checkpoints: [buildMockCheckpointRecord({ impId: imp.id, diskBytes })],
      left: [],
    }),
  ).rejects.toThrow();
});

test('it reads the original ref and arch of an image that lost its last name', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedImageUnnamed(ctx, { artifactId: image.id });
  await seedImageContent(ctx, image.id, { ref: 'registry.example/web:v2', arch: 'arm64' });

  const saved = await readBackupImp(ctx.db, toStoredImp(imp), {
    grants: { grants: [], filteredGrants: [], scopedGrants: [] },
    'network-policy': { mode: 'open', allow: [], networks: [] },
    checkpoints: [],
    left: [],
  });

  expect(saved.image).toMatchObject({
    id: image.id,
    ref: 'registry.example/web:v2',
    arch: 'arm64',
    digest: image.digest,
  });
});
