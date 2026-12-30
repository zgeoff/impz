import { expect, onTestFinished, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { adoptCheckpoint } from '../../platform/db/checkpoint-record';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { writeMember, writeNetwork } from '../../platform/db/list-networks';
import { writeMoveTicket } from '../../platform/db/read-move-ticket';
import { updateImageAlias } from '../../platform/db/update-image-alias';
import { buildMockMoveTicketRow } from '../../test-utils/imp-ops/build-mock-move-ticket-row';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createCheckedGrant } from '../../test-utils/platform/create-checked-grant';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import { seedImageUnnamed } from '../../test-utils/platform/seed-image-unnamed';
import { seedSecret } from '../../test-utils/platform/seed-secret';
import { readDatabaseCopy } from './read-database-copy';

async function setupTest() {
  const database = await createTestDatabase();
  const directory = await mkdtemp(join(tmpdir(), 'imp-db-copy-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { db: database.db, directoryPath: directory };
}

test('it keeps settled ports and omits ports that the backup cannot reconcile', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp({ servicePorts: { api: 3000, web: 4000 } }));

  await runSql(
    ctx.db,
    "INSERT INTO unsettled_addresses (imp_id, service, attempt, former_port, kind, may_have_sent) VALUES (?, 'web', 'local-attempt', 3100, 'add', 1)",
    [imp.id],
  );

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.imps.map((entry) => entry.servicePorts)).toStrictEqual([{ api: 3000 }]);
});

test('it copies the user imps and leaves out image builders', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const newDev = buildMockNewImp({
    imageName: image.name,
    imageArtifactId: image.id,
    imageDigest: 'sha256:cloned',
    vcpus: 2,
    memoryMib: 1024,
    maxMemoryMib: 2048,
    slot: 1,
    ip: '10.66.0.3',
    httpPort: 8080,
    diskBytes: 4096,
    egress: { mode: 'box', allow: ['github.com'] },
    isIdentityResetPending: true,
    isBackedUp: false,
    owner: { iss: 'host:h1', sub: 'token:tok-1' },
    project: 'shop',
    labels: { tier: 'web' },
    servicePorts: { api: 3000 },
    cpu: { limit: 0.5, weight: 20 },
  });

  const dev = await createImp(ctx.db, newDev);

  await createImp(
    ctx.db,
    buildMockNewImp({
      imageName: image.name,
      imageArtifactId: image.id,
      slot: 2,
      ip: '10.66.0.4',
      kind: 'builder',
    }),
  );

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.imps).toStrictEqual([
    {
      id: dev.id,
      name: newDev.name,
      imageId: image.id,
      imageName: image.name,
      imageDigest: 'sha256:cloned',
      state: 'creating',
      vcpus: 2,
      memoryMib: 1024,
      maxMemoryMib: 2048,
      httpPort: 8080,
      egressPolicy: 'box',
      diskBytes: 4096,
      egressAllow: '["github.com"]',
      backup: 0,
      ownerIss: 'host:h1',
      ownerSub: 'token:tok-1',
      project: 'shop',
      labels: { tier: 'web' },
      servicePorts: { api: 3000 },
      cpuLimit: 0.5,
      cpuWeight: 20,
      exposure: 'tailnet',
    },
  ]);
});

test.each([4096.5, 0, -1])(
  'it rejects a checkpoint size of %p bytes before writing a backup manifest',
  async (diskBytes) => {
    const ctx = await setupTest();
    const image = await createImage(ctx.db, buildMockNewImage());

    const imp = await createImp(
      ctx.db,
      buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
    );

    await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, diskBytes }));

    const reading = readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

    await expect(reading).rejects.toThrow();
  },
);

test('it copies the checkpoints oldest first', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const newer = buildMockNewCheckpoint({
    impId: imp.id,
    label: null,
    diskBytes: 8192,
    createdAt: new Date('2026-10-02T00:00:00Z'),
  });

  const older = buildMockNewCheckpoint({
    impId: imp.id,
    diskBytes: 4096,
    createdAt: new Date('2026-10-01T00:00:00Z'),
  });

  await adoptCheckpoint(ctx.db, newer);
  await adoptCheckpoint(ctx.db, older);

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.checkpoints).toStrictEqual([
    {
      id: older.id,
      impId: imp.id,
      label: older.label,
      createdAt: Date.parse('2026-10-01T00:00:00Z'),
      diskBytes: 4096,
      key: `${imp.id}/${older.id}`,
    },
    {
      id: newer.id,
      impId: imp.id,
      label: null,
      createdAt: Date.parse('2026-10-02T00:00:00Z'),
      diskBytes: 8192,
      key: `${imp.id}/${newer.id}`,
    },
  ]);
});

test('it copies the images by name', async () => {
  const ctx = await setupTest();

  const newUbuntu = buildMockNewImage({ name: 'ubuntu' });
  const newSaved = buildMockNewImage({ name: 'saved', source: 'imp', sourceImp: 'dev' });

  const ubuntu = await createImage(ctx.db, newUbuntu);
  const saved = await createImage(ctx.db, newSaved);
  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.images).toStrictEqual([
    {
      id: saved.id,
      name: 'saved',
      ref: newSaved.ref,
      digest: newSaved.digest,
      source: 'imp',
      sourceImp: 'dev',
      arch: saved.arch,
      sizeBytes: newSaved.sizeBytes,
      key: newSaved.digest,
    },
    {
      id: ubuntu.id,
      name: 'ubuntu',
      ref: newUbuntu.ref,
      digest: newUbuntu.digest,
      source: 'oci',
      sourceImp: null,
      arch: ubuntu.arch,
      sizeBytes: newUbuntu.sizeBytes,
      key: newUbuntu.digest,
    },
  ]);
});

test('it copies two names of one digest as two images of one id', async () => {
  const ctx = await setupTest();
  const one = await createImage(ctx.db, buildMockNewImage({ name: 'one', digest: 'sha256:1111' }));

  await createImage(ctx.db, buildMockNewImage({ name: 'two', digest: 'sha256:1111' }));

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.images.map((image) => [image.name, image.id, image.digest])).toStrictEqual([
    ['one', one.id, 'sha256:1111'],
    ['two', one.id, 'sha256:1111'],
  ]);
});

test('it copies an image that lost its last name but an imp still holds, under its own id', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'old' }));

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));
  await seedImageUnnamed(ctx, { artifactId: image.id });

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.images.map((held) => [held.id, held.name, held.digest])).toStrictEqual([
    [image.id, image.id, image.digest],
  ]);
});

test('it copies the original ref and arch of an unnamed image from its files ID', async () => {
  const ctx = await setupTest();
  const legacy = await createImage(ctx.db, buildMockNewImage({ name: 'legacy' }));
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  const arch = readHostGuestArch() === 'arm64' ? 'x86_64' : 'arm64';

  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }));
  await seedImageUnnamed(ctx, { artifactId: image.id });

  await runSql(ctx.db, 'INSERT INTO image_file_metadata (files_id, ref, arch) VALUES (?, ?, ?)', [
    image.id,
    'registry.example/web:v2',
    arch,
  ]);

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  const readByID = new Map(copy.images.map((entry) => [entry.id, entry]));

  expect({ image: readByID.get(image.id), legacy: readByID.get(legacy.id) }).toStrictEqual({
    image: {
      id: image.id,
      name: image.id,
      ref: 'registry.example/web:v2',
      arch,
      digest: image.digest,
      sizeBytes: image.sizeBytes,
      key: image.storageKey,
      source: 'oci',
      sourceImp: null,
    },
    legacy: {
      id: legacy.id,
      name: legacy.name,
      ref: legacy.ref,
      arch: legacy.arch,
      digest: legacy.digest,
      sizeBytes: legacy.sizeBytes,
      key: legacy.storageKey,
      source: 'oci',
      sourceImp: null,
    },
  });
});

test('it leaves out an image that lost its last name and no imp holds', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage({ name: 'old' }));

  await seedImageUnnamed(ctx, { artifactId: image.id });

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.images).toStrictEqual([]);
});

test('it leaves out a deleted checkpoint that only a fork holds', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id }));

  await seedCheckpointForkHeld(ctx, {
    checkpointId: checkpoint.id,
    impId: imp.id,
    forkId: 'fork',
  });

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.checkpoints).toStrictEqual([]);
});

test('it leaves out an alias, which no host takes with an image', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'one' }));
  await updateImageAlias(ctx.db, 'agent', 'one', {});

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.images.map((image) => image.name)).toStrictEqual(['one']);
});

test('it copies the grants by secret name', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedSecret(ctx, { name: 'npm', kind: 'static', rules: [], valueFile: 'npm' });
  await seedSecret(ctx, { name: 'gh', kind: 'static', rules: [], valueFile: 'gh' });
  await createCheckedGrant(ctx.db, { impId: imp.id, secretName: 'npm', authority: null });
  await createCheckedGrant(ctx.db, { impId: imp.id, secretName: 'gh', authority: null });

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.grants).toStrictEqual([
    { impId: imp.id, secretName: 'gh', filter: null, scope: null, repoPins: null },
    { impId: imp.id, secretName: 'npm', filter: null, scope: null, repoPins: null },
  ]);
});

test('it copies the network members by network name', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const web = await writeNetwork(ctx.db, 'web');
  const db = await writeNetwork(ctx.db, 'db');

  invariant(web);
  invariant(db);

  await writeMember(ctx.db, web.id, imp.id);
  await writeMember(ctx.db, db.id, imp.id);

  const copy = await readDatabaseCopy(ctx.db, join(ctx.directoryPath, 'copy.sqlite'), Date.now);

  expect(copy.members).toStrictEqual([
    { impId: imp.id, network: 'db' },
    { impId: imp.id, network: 'web' },
  ]);
});

test('it keeps no byte of a set ticket secret in the copy, and leaves the live row its secret', async () => {
  const ctx = await setupTest();

  const secret = 'zq9-the-live-secret-of-a-set-ticket-zq9';

  await writeMoveTicket(ctx.db, buildMockMoveTicketRow({ kind: 'set', set_secret: secret }));

  const path = join(ctx.directoryPath, 'copy.sqlite');

  await readDatabaseCopy(ctx.db, path, Date.now);

  const bytes = await readFile(path);
  const live = await ctx.db.selectFrom('move_tickets').select('set_secret').execute();

  expect({ isInCopy: bytes.includes(secret), live }).toStrictEqual({
    isInCopy: false,
    live: [{ set_secret: secret }],
  });
});

test('it removes the files of a copy that an earlier run left half made', async () => {
  const ctx = await setupTest();

  const path = join(ctx.directoryPath, 'copy.sqlite');

  await writeFile(`${path}.partial`, 'half a copy');
  await writeFile(`${path}.partial-journal`, 'half a journal');
  await readDatabaseCopy(ctx.db, path, Date.now);

  expect([existsSync(`${path}.partial`), existsSync(`${path}.partial-journal`)]).toStrictEqual([
    false,
    false,
  ]);
});
