import { expect, test } from 'bun:test';
import { createTestArtifactSets } from '../../test-utils/imp-ops/create-test-artifact-sets';
import { readArtifactHolders } from '../../test-utils/vm/read-artifact-holders';
import { readPartDigest } from '../../test-utils/vm/read-part-digest';
import { seedMissingPartDigests } from '../../test-utils/vm/seed-missing-part-digests';
import { createLocalPeerRepository } from './create-local-peer-repository';
import { OciIndexSchema } from './oci-index-schema';

async function setupTest() {
  const host = await createTestArtifactSets();

  const signal = new AbortController().signal;

  const image = await host.createImage('imp-a', 'the disk', 'base');

  const descriptor = await host.sets.publishSet({
    name: 'move/t1',
    repository: 'peer',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: { 'example.note': 'one artifact' },
  });

  const repository = createLocalPeerRepository({ db: host.db, now: host.clock.now });
  const readDiskDigest = () => readPartDigest(host.db, image.id, 'disk');

  return { host, signal, image, descriptor, repository, readDiskDigest };
}

test('it stores the index of a publish to peer under the set name, with the index digest', async () => {
  const ctx = await setupTest();
  const row = await ctx.host.db.selectFrom('set_indexes').selectAll().executeTakeFirstOrThrow();

  expect({
    name: row.name,
    digest: row.digest,
    holder: row.holder,
    createdAt: row.created_at,
    index: OciIndexSchema.parse(JSON.parse(row.index_json)).annotations,
  }).toStrictEqual({
    name: 'move/t1',
    digest: ctx.descriptor.digest,
    holder: 'set:move/t1',
    createdAt: ctx.host.clock.now(),
    index: { 'example.note': 'one artifact' },
  });
});

test('it reads back the index that a publish stored', async () => {
  const ctx = await setupTest();
  const index = await ctx.repository.readIndex('move/t1', ctx.signal);

  expect(index?.manifests.map((entry) => entry.digest)).toStrictEqual(
    ctx.descriptor.artifacts.map((artifact) => artifact.digest),
  );
});

test('it reads no index for a set that was never published', async () => {
  const ctx = await setupTest();

  await expect(ctx.repository.readIndex('move/other', ctx.signal)).resolves.toBeUndefined();
});

test('it has the blobs that an artifact of this host serves', async () => {
  const ctx = await setupTest();
  const digest = await ctx.readDiskDigest();

  await expect(
    ctx.repository.hasBlob(
      { mediaType: 'application/vnd.impz.part.disk.v1', digest, sizeBytes: 8 },
      ctx.signal,
    ),
  ).resolves.toBe(true);
});

test('it lacks a blob that no artifact serves', async () => {
  const ctx = await setupTest();

  await expect(
    ctx.repository.hasBlob(
      {
        mediaType: 'application/vnd.impz.part.disk.v1',
        digest: `sha256:${'0'.repeat(64)}`,
        sizeBytes: 8,
      },
      ctx.signal,
    ),
  ).resolves.toBe(false);
});

test('it refuses to take the body of a blob that no artifact serves, and reads none of it', async () => {
  const ctx = await setupTest();

  let isRead = false;

  const body = new ReadableStream<Uint8Array>({
    pull: () => {
      isRead = true;
    },
    cancel: () => {},
  });

  const putting = ctx.repository.putBlob(
    {
      mediaType: 'application/vnd.impz.part.disk.v1',
      digest: `sha256:${'1'.repeat(64)}`,
      sizeBytes: 8,
    },
    body,
    ctx.signal,
  );

  await expect(putting).rejects.toMatchObject({ code: 'BLOB_MISSING' });

  await Promise.allSettled([putting]);

  expect(isRead).toBe(false);
});

test('it lacks the blobs of an artifact that has no part digests', async () => {
  const ctx = await setupTest();
  const digest = await ctx.readDiskDigest();

  await seedMissingPartDigests(ctx.host.db);

  await expect(
    ctx.repository.hasBlob(
      { mediaType: 'application/vnd.impz.part.disk.v1', digest, sizeBytes: 8 },
      ctx.signal,
    ),
  ).resolves.toBe(false);
});

test('it drops the index and every holder row of the set together on release', async () => {
  const ctx = await setupTest();

  await ctx.host.sets.releaseSet('move/t1');

  const indexes = await ctx.host.db.selectFrom('set_indexes').selectAll().execute();
  const holders = await readArtifactHolders(ctx.host.db, ctx.image.id);

  expect({ indexes, holders }).toStrictEqual({ indexes: [], holders: ['pin:test'] });
});

test('it keeps the hold of a shared holder on an artifact that the released set does not name', async () => {
  const ctx = await setupTest();
  const other = await ctx.host.createImage('imp-b', 'the other disk');

  await ctx.host.sets.publishSet({
    name: 'move/shared',
    repository: 'peer',
    artifactIds: [ctx.image.id],
    holder: 'pin:test',
    annotations: {},
  });

  await ctx.host.sets.releaseSet('move/shared');

  const holders = await readArtifactHolders(ctx.host.db, other.id);

  expect(holders).toStrictEqual(['pin:test']);
});

test('it leaves no holder of a name that was published under two holders once it is released', async () => {
  const ctx = await setupTest();

  await ctx.host.sets.publishSet({
    name: 'move/t1',
    repository: 'peer',
    artifactIds: [ctx.image.id],
    holder: 'set:other',
    annotations: {},
  });

  await ctx.host.sets.releaseSet('move/t1');

  const holders = await readArtifactHolders(ctx.host.db, ctx.image.id);

  expect(holders).toStrictEqual(['pin:test']);
});

test('it keeps the hold that another set of the same holder names on the same artifact once one is released', async () => {
  const ctx = await setupTest();

  for (const name of ['move/a', 'move/b']) {
    await ctx.host.sets.publishSet({
      name,
      repository: 'peer',
      artifactIds: [ctx.image.id],
      holder: 'set:shared',
      annotations: {},
    });
  }

  await ctx.host.sets.releaseSet('move/a');

  const holders = await readArtifactHolders(ctx.host.db, ctx.image.id);

  expect(holders).toStrictEqual(['pin:test', 'set:move/t1', 'set:shared']);
});

test('it keeps the hold that another set names when a set republishes under a new holder', async () => {
  const ctx = await setupTest();

  for (const name of ['move/a', 'move/b']) {
    await ctx.host.sets.publishSet({
      name,
      repository: 'peer',
      artifactIds: [ctx.image.id],
      holder: 'set:shared',
      annotations: {},
    });
  }

  await ctx.host.sets.publishSet({
    name: 'move/a',
    repository: 'peer',
    artifactIds: [ctx.image.id],
    holder: 'set:moved',
    annotations: {},
  });

  const holders = await readArtifactHolders(ctx.host.db, ctx.image.id);

  expect(holders).toStrictEqual(['pin:test', 'set:moved', 'set:move/t1', 'set:shared'].toSorted());
});

test('it keeps the index when one artifact drops the set holder alone', async () => {
  const ctx = await setupTest();

  await ctx.host.artifacts.releaseArtifact(ctx.image.id, { holder: 'set:move/t1' });

  const indexes = await ctx.host.db.selectFrom('set_indexes').select('name').execute();

  expect(indexes).toStrictEqual([{ name: 'move/t1' }]);
});

test('it releases a set with no index as a no-op', async () => {
  const ctx = await setupTest();

  await ctx.host.sets.releaseSet('move/none');

  const holders = await readArtifactHolders(ctx.host.db, ctx.image.id);

  expect(holders).toStrictEqual(['pin:test', 'set:move/t1']);
});

test('it writes the part digests of an artifact that had none when a publish hashes its parts', async () => {
  const ctx = await setupTest();
  const before = await ctx.readDiskDigest();

  await seedMissingPartDigests(ctx.host.db);

  await ctx.host.sets.publishSet({
    name: 'move/t2',
    repository: 'peer',
    artifactIds: [ctx.image.id],
    holder: 'set:move/t2',
    annotations: {},
  });

  const after = await ctx.readDiskDigest();

  expect(after).toBe(before);
});
