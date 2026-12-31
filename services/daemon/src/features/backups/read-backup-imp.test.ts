import { expect, test } from 'bun:test';
import invariant from 'tiny-invariant';
import { adoptCheckpoint } from '../../platform/db/checkpoint-record';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { writeMember, writeNetwork } from '../../platform/db/list-networks';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createCheckedGrant } from '../../test-utils/platform/create-checked-grant';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import { seedImageContent } from '../../test-utils/platform/seed-image-content';
import { seedImageUnnamed } from '../../test-utils/platform/seed-image-unnamed';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { readBackupImp } from './read-backup-imp';

test('it reads the settings of an imp, and its networks by name', async () => {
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
      egress: { mode: 'box', allow: ['github.com'] },
      isIdentityResetPending: true,
      owner: { iss: 'host:h1', sub: 'token:tok-1' },
      project: 'shop',
      labels: { tier: 'web' },
      servicePorts: { api: 3000 },
      cpu: { limit: 0.5, weight: 20 },
    }),
  );

  const web = await writeNetwork(ctx.db, 'web');
  const db = await writeNetwork(ctx.db, 'db');

  invariant(web);
  invariant(db);

  await writeMember(ctx.db, web.id, imp.id);
  await writeMember(ctx.db, db.id, imp.id);

  const saved = await readBackupImp(ctx.db, imp);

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
      grants: { grants: [], filteredGrants: [], scopedGrants: [] },
      'network-policy': { mode: 'box', allow: ['github.com'], networks: ['db', 'web'] },
    },
    left: [],
    checkpoints: [],
    imageID: image.id,
    image: expect.objectContaining({ id: image.id, digest: image.digest }),
  });
});

test('it keeps settled ports and omits ports that another host cannot reconcile', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp({ servicePorts: { api: 3000, web: 4000 } }));

  await runSql(
    ctx.db,
    "INSERT INTO unsettled_addresses (imp_id, service, attempt, former_port, kind, may_have_sent) VALUES (?, 'web', 'local-attempt', 3100, 'add', 1)",
    [imp.id],
  );

  const saved = await readBackupImp(ctx.db, imp);

  expect(saved.definition.servicePorts).toStrictEqual({ api: 3000 });
});

test.each([4096.5, 0, -1])('it rejects a checkpoint size of %p bytes', async (diskBytes) => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, diskBytes }));

  await expect(readBackupImp(ctx.db, imp)).rejects.toThrow();
});

test('it reads the checkpoints oldest first', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-newer',
      impId: imp.id,
      diskBytes: 4096,
      createdAt: new Date('2026-10-02T00:00:00Z'),
    }),
  );

  await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-older',
      impId: imp.id,
      diskBytes: 4096,
      createdAt: new Date('2026-10-01T00:00:00Z'),
    }),
  );

  const saved = await readBackupImp(ctx.db, imp);

  expect(saved.checkpoints.map((checkpoint) => checkpoint.id)).toStrictEqual([
    'cp-older',
    'cp-newer',
  ]);
});

test('it leaves out a deleted checkpoint that only a fork holds', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());
  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id }));

  await seedCheckpointForkHeld(ctx, {
    checkpointId: checkpoint.id,
    impId: imp.id,
    forkId: 'fork',
  });

  const saved = await readBackupImp(ctx.db, imp);

  expect(saved.checkpoints).toStrictEqual([]);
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

  const saved = await readBackupImp(ctx.db, imp);

  expect(saved.image).toMatchObject({
    id: image.id,
    ref: 'registry.example/web:v2',
    arch: 'arm64',
    digest: image.digest,
  });
});

test('it reads the grants by secret name', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await createCheckedGrant(ctx.db, { impId: imp.id, secretName: 'npm', authority: null });
  await createCheckedGrant(ctx.db, { impId: imp.id, secretName: 'gh', authority: null });

  const saved = await readBackupImp(ctx.db, imp);

  expect(saved.parts.grants).toStrictEqual({
    grants: ['gh', 'npm'],
    filteredGrants: [],
    scopedGrants: [],
  });
});
