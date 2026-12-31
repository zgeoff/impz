import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createSavedFiles } from '../../../core/files/create-saved-files';
import { createTransactions } from '../../../core/tables/create-transactions';
import type { FilesID } from '../../../core/tables/types';
import { createImpdFileStorage } from '../../../impd/create-impd-file-storage';
import { buildArrivalKeys } from '../../../platform/build-arrival-keys';
import { createMemoryArtifactRepository } from '../../../test-utils/imp-ops/create-memory-artifact-repository';
import { createStubRegistry } from '../../../test-utils/imp-ops/create-stub-registry';
import { createTestArtifactSets } from '../../../test-utils/imp-ops/create-test-artifact-sets';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { buildArtifactManifest } from '../../../vm/storage/artifacts/build-artifact-manifest';
import { buildArtifactsDir, buildImagePaths } from '../../../vm/storage/build-imp-paths';
import { createDiskBudget } from '../../../vm/storage/disk-budget';
import { isDiskFullError } from '../../../vm/storage/disk-full-error';

async function setupTest() {
  // /var/tmp sits on disk, where a fetched file keeps its holes; a tmpfs has none
  const parentDir = mkdtempSync(join('/var/tmp', 'fetch-operation-test-'));

  onTestFinished(() => {
    rmSync(parentDir, { recursive: true, force: true });
  });

  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository }, parentDir };

  const source = await createTestArtifactSets(options);
  const target = await createTestArtifactSets(options);

  const signal = new AbortController().signal;

  const request = {
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  } as const;

  const publish = async (artifactIds: readonly string[]) => {
    await source.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds,
      holder: 'pin:test',
      annotations: {},
    });
  };

  // a set that a conforming host would never publish: one image whose config names these parts
  const putCraftedSet = async (id: string, parts: readonly 'disk'[]) => {
    const layers = parts.map((part, at) => ({ part, bytes: `${part} ${String(at)}` }));

    const built = buildArtifactManifest({
      kind: 'image',
      parts: layers.map((layer) => ({
        part: layer.part,
        sizeBytes: Buffer.byteLength(layer.bytes),
        sha256: new Bun.CryptoHasher('sha256').update(layer.bytes).digest('hex'),
      })),
      parentDigest: null,
      meta: null,
    });

    const blobs = [
      { mediaType: 'application/vnd.impz.artifact.config.v1+json', text: built.config },
      ...layers.map((layer) => ({
        mediaType: `application/vnd.impz.part.${layer.part}.v1`,
        text: layer.bytes,
      })),
      { mediaType: 'application/vnd.oci.image.manifest.v1+json', text: built.manifest },
    ];

    for (const blob of blobs) {
      const digest = `sha256:${new Bun.CryptoHasher('sha256').update(blob.text).digest('hex')}`;

      await memory.repository.putBlob(
        { mediaType: blob.mediaType, digest, sizeBytes: Buffer.byteLength(blob.text) },
        new Response(blob.text).body ?? new ReadableStream(),
        signal,
      );
    }

    await memory.repository.putIndex(
      'set-1',
      {
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: built.digest,
            size: Buffer.byteLength(built.manifest),
            artifactType: 'application/vnd.impz.image.v1',
            annotations: {
              'dev.impz.artifact.id': id,
              'dev.impz.artifact.kind': 'image',
              'dev.impz.artifact.tags': '[]',
            },
          },
        ],
        annotations: {},
      },
      signal,
      'set:test',
    );
  };

  return { memory, source, target, request, publish, putCraftedSet, signal };
}

test('it fetches checkpoint identity without assigning the source imp as its owner', async () => {
  const ctx = await setupTest();

  const origin = Bun.randomUUIDv7();

  await ctx.source.seed.impDisk(origin, 'snapshot');

  const created = await ctx.source.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: origin },
    source: { kind: 'imp-disk', impId: origin },
    holder: 'pin:test',
    meta: { diskBytes: 8, identity: { origin, wasPending: true } },
  });

  const published = ctx.source.requireCreated(created);

  await ctx.publish([published.id]);
  await ctx.target.sets.fetchSet(ctx.request);

  const fetched = await readArtifacts(ctx.target.db);

  expect(
    fetched.map((artifact) => ({ id: artifact.id, origin: artifact.origin, meta: artifact.meta })),
  ).toStrictEqual([
    {
      id: published.id,
      origin: null,
      meta: { diskBytes: 8, identity: { origin, wasPending: true } },
    },
  ]);
});

test.each([
  ['an image with no part', 'img-0197a2b4c6d87e9f8a1b2c3d4e5f6071', [], 'names parts []'],
  [
    'an image with two disk layers',
    'img-0197a2b4c6d87e9f8a1b2c3d4e5f6072',
    ['disk', 'disk'],
    'names parts [disk, disk]',
  ],
] as const)(
  'it refuses a set with %s before it commits a row',
  async (_name, id, parts, message) => {
    const ctx = await setupTest();

    await ctx.putCraftedSet(id, parts);

    const fetching = ctx.target.sets.fetchSet(ctx.request);

    await expect(fetching).rejects.toThrow(message);

    expect({
      rows: await readArtifacts(ctx.target.db),
      keys: ctx.target.readStoredKeys(),
    }).toStrictEqual({ rows: [], keys: [] });
  },
);

test('it refuses an ID that reads as a legacy image key and leaves the files of a legacy image alone', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.publish([image.id]);

  const index = await ctx.memory.repository.readIndex('set-1', ctx.signal);

  invariant(index, 'the set was published');

  const [entry] = index.manifests;

  invariant(entry, 'the set names the image');

  await ctx.memory.repository.putIndex(
    'set-1',
    {
      ...index,
      manifests: [
        { ...entry, annotations: { ...entry.annotations, 'dev.impz.artifact.id': 'imp-example' } },
      ],
    },
    ctx.signal,
    'set:test',
  );

  const legacy = buildImagePaths(ctx.target.dataDir, 'imp-example').directory;

  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'rootfs.ext4'), 'a live legacy image');

  const fetching = ctx.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toThrow('"imp-example" cannot name an artifact');

  const kept = await Bun.file(join(legacy, 'rootfs.ext4')).text();

  expect(kept).toBe('a live legacy image');
});

test('it refuses a fetch whose image tag names another artifact here, and leaves that tag and its files', async () => {
  const ctx = await setupTest();
  const published = await ctx.source.createImage('imp-a', 'the published disk', 'base');
  const local = await ctx.target.createImage('imp-b', 'a local disk', 'base');

  await ctx.publish([published.id]);

  const fetching = ctx.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toThrow('ARTIFACT_TAG_TAKEN');

  const tags = await ctx.target.db
    .selectFrom('artifact_tags')
    .select(['scope', 'name', 'artifact_id'])
    .execute();

  const rows = await readArtifacts(ctx.target.db);

  expect({
    tags,
    ids: rows.map((artifact) => artifact.id),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({
    tags: [{ scope: 'images', name: 'base', artifact_id: local.id }],
    ids: [local.id],
    keys: [local.id],
  });
});

test('it refuses a fetch whose sleep tag names another artifact here, and leaves that tag and its files', async () => {
  const ctx = await setupTest();

  const sleepTag = { scope: { imp: 'imp-a' }, name: 'sleep' } as const;

  const published = await ctx.source.createSleep(
    'imp-a',
    { vmstate: 'published state', mem: 'published memory' },
    sleepTag,
  );

  const local = await ctx.target.createSleep(
    'imp-a',
    { vmstate: 'local state', mem: 'local memory' },
    sleepTag,
  );

  await ctx.publish([published.id]);

  const fetching = ctx.target.sets.fetchSet(ctx.request);

  await expect(fetching).rejects.toThrow('ARTIFACT_TAG_TAKEN');

  const tags = await ctx.target.db
    .selectFrom('artifact_tags')
    .select(['scope', 'name', 'artifact_id'])
    .execute();

  expect({ tags, keys: ctx.target.readStoredKeys() }).toStrictEqual({
    tags: [{ scope: 'imp:imp-a', name: 'sleep', artifact_id: local.id }],
    keys: [local.id],
  });
});

test('it refuses a fetch that would eat into the disk reserve before it stages a file', async () => {
  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository } };

  const source = await createTestArtifactSets(options);

  const target = await createTestArtifactSets({
    ...options,
    diskBudget: createDiskBudget({
      storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 3 }) },
      reserveBytes: 1024 ** 3,
    }),
  });

  const image = await source.createImage('imp-a', 'a disk');

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetching = target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow('not enough free disk');

  expect({ rows: await readArtifacts(target.db), keys: target.readStoredKeys() }).toStrictEqual({
    rows: [],
    keys: [],
  });
});

test('it holds the room it was given while it stages a sparse disk whose data fits it, in place of the length the layer declares', async () => {
  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository } };
  const asked: number[] = [];

  const source = await createTestArtifactSets(options);

  const target = await createTestArtifactSets({
    ...options,
    diskBudget: {
      withRoom: (bytes, task) => {
        asked.push(bytes);

        return task();
      },
    },
  });

  const image = await source.createImage('imp-a', `${'a'.repeat(4096)}${'\0'.repeat(2_097_152)}`);

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetched = await target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
    roomBytes: 1_048_576,
  });

  expect({ asked, ids: fetched.artifacts.map((artifact) => artifact.id) }).toStrictEqual({
    asked: [1_048_576],
    ids: [image.id],
  });
});

test('it holds no room of its own while its caller holds the room it was given', async () => {
  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository } };
  const asked: number[] = [];

  const source = await createTestArtifactSets(options);

  const target = await createTestArtifactSets({
    ...options,
    diskBudget: {
      withRoom: (bytes, task) => {
        asked.push(bytes);

        return task();
      },
    },
  });

  const image = await source.createImage('imp-a', `${'a'.repeat(4096)}${'\0'.repeat(65_536)}`);

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetched = await target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
    roomBytes: 1_048_576,
    isRoomHeld: true,
  });

  expect({ asked, ids: fetched.artifacts.map((artifact) => artifact.id) }).toStrictEqual({
    asked: [],
    ids: [image.id],
  });
});

test('it refuses a fetch whose data passes the room it was given, and removes what it staged', async () => {
  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository } };

  const source = await createTestArtifactSets(options);

  const target = await createTestArtifactSets({
    ...options,
    diskBudget: { withRoom: (_bytes, task) => task() },
  });

  const image = await source.createImage(
    'imp-a',
    `${'a'.repeat(4096)}${'\0'.repeat(1_048_576)}${'b'.repeat(4096)}`,
  );

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetching = target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
    roomBytes: 1_048_576,
  });

  await expect(fetching).rejects.toThrow(
    'more data than the 1048576 bytes of room its fetch holds',
  );

  expect({ rows: await readArtifacts(target.db), keys: target.readStoredKeys() }).toStrictEqual({
    rows: [],
    keys: [],
  });
});

test('it commits one row and readable files when two fetches of the same absent ID commit together', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.publish([image.id]);

  // the second fetch holds its commit until the first has moved its files to their key; impd's one
  // database connection runs the two commits one after the other, so the second finds the row
  const moved = Promise.withResolvers<void>();
  const readAfterMove: { bytes: string | null } = { bytes: null };

  const first = ctx.target.createHost({
    repositories: { registry: ctx.memory.repository },
    storage: {
      ...ctx.target.storage,
      renameArtifact: async (from, to) => {
        await ctx.target.storage.renameArtifact(from, to);

        readAfterMove.bytes = ctx.target.readStoredFile(image.id, 'disk.ext4');

        moved.resolve();
      },
    },
  });

  const secondRenames: string[] = [];

  const second = ctx.target.createHost({
    repositories: { registry: ctx.memory.repository },
    storage: {
      ...ctx.target.storage,
      writeArtifactTree: async (key, write) => {
        const bytes = await ctx.target.storage.writeArtifactTree(key, write);

        await moved.promise;

        return bytes;
      },
      renameArtifact: async (from, to) => {
        secondRenames.push(to);

        await ctx.target.storage.renameArtifact(from, to);
      },
    },
  });

  const results = await Promise.allSettled([
    first.sets.fetchSet({ ...ctx.request, holder: 'pin:first' }),
    second.sets.fetchSet({ ...ctx.request, holder: 'pin:second' }),
  ]);

  const rows = await readArtifacts(ctx.target.db);

  expect({
    statuses: results.map((result) => result.status),
    readAfterMove: readAfterMove.bytes,
    secondRenames,
    ids: rows.map((artifact) => artifact.id),
    keys: ctx.target.readStoredKeys(),
    bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
    holders: await readArtifactHolders(ctx.target.db, image.id),
  }).toStrictEqual({
    statuses: ['fulfilled', 'fulfilled'],
    readAfterMove: 'a disk',
    secondRenames: [],
    ids: [image.id],
    keys: [image.id],
    bytes: 'a disk',
    holders: ['pin:first', 'pin:second'],
  });
});

test('it preserves Files bytes when a legacy fetch targets their private storage key', async () => {
  const ctx = await setupTest();

  const budget = createDiskBudget({ storage: ctx.target.storage, reserveBytes: 0 });

  const saved = createSavedFiles({
    transactions: createTransactions(ctx.target.db),
    storage: createImpdFileStorage({
      dataDir: ctx.target.dataDir,
      run: runCommand,
      storage: ctx.target.storage,
    }),
    now: ctx.target.clock.now,
    withGrowingRoom: budget.withGrowingRoom,
    checkRoom: budget.checkRoom,
    isDiskFull: isDiskFullError,
    seal: () => Promise.resolve(),
    sweep: () => Promise.resolve({ kept: [], removed: [] }),
    readDiskUse: () =>
      Promise.resolve({ room: { freeBytes: 0, totalBytes: 0, reservedBytes: 0 }, imps: null }),
  });

  const id = toTagged<FilesID>('f-held-disk');
  const hold = { holder: saved.openHolds('fetch-review').buildHolder('held-disk') };

  await saved.files.createFiles({ id, hold, kind: 'image', roomBytes: 4096 }, (paths) =>
    writeFile(paths.disk, 'held disk'),
  );

  const stored = await ctx.target.db
    .selectFrom('artifacts')
    .select('storage_key')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

  await ctx.putCraftedSet(stored.storage_key, ['disk']);

  const fetched = await toSettledResult(ctx.target.sets.fetchSet(ctx.request));

  expect({
    result: fetched.status,
    keys: ctx.target.readStoredKeys(),
    listed: await saved.files.listFiles({ id }),
  }).toMatchObject({
    result: 'rejected',
    keys: [stored.storage_key],
    listed: [{ id, diskBytes: 9 }],
  });
});

test('it cannot roll back over a private disk renamed before its Files row commits', async () => {
  const ctx = await setupTest();

  const keys = buildArrivalKeys(Bun.randomUUIDv7());

  await ctx.target.storage.writeArtifactTree(keys.stage, (directory) =>
    writeFile(join(directory, 'rootfs.ext4'), 'arrival disk'),
  );

  await ctx.target.storage.renameArtifact(keys.stage, keys.final);
  await ctx.putCraftedSet(keys.final, ['disk']);

  const fetched = await toSettledResult(ctx.target.sets.fetchSet(ctx.request));

  expect({ result: fetched.status, keys: ctx.target.readStoredKeys() }).toStrictEqual({
    result: 'rejected',
    keys: [keys.final],
  });
});

test('it releases the staging of an ID that another fetch committed first', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.publish([image.id]);

  const resume = Promise.withResolvers<void>();

  const waiting = ctx.target.createHost({
    repositories: { registry: ctx.memory.repository },
    storage: {
      ...ctx.target.storage,
      writeArtifactTree: async (key, write) => {
        const bytes = await ctx.target.storage.writeArtifactTree(key, write);

        await resume.promise;

        return bytes;
      },
    },
  });

  const fetching = waiting.sets.fetchSet({ ...ctx.request, holder: 'pin:waiting' });

  await waitFor(() => {
    expect(ctx.target.readStoredKeys().some((key) => key.startsWith('fetch-'))).toBe(true);
  });

  await ctx.target.sets.fetchSet({ ...ctx.request, holder: 'pin:other' });

  resume.resolve();

  await fetching;

  expect({
    keys: ctx.target.readStoredKeys(),
    holders: await readArtifactHolders(ctx.target.db, image.id),
  }).toStrictEqual({ keys: [image.id], holders: ['pin:other', 'pin:waiting'] });
});

test('it fetches a sleep through a registry with its ID, digest and bytes, and stores its memory with holes where the source has them', async () => {
  const registry = createStubRegistry();
  const repositories = { registry: registry.createRepository() };
  const parentDir = mkdtempSync(join('/var/tmp', 'fetch-operation-test-'));

  onTestFinished(() => {
    rmSync(parentDir, { recursive: true, force: true });
  });

  const source = await createTestArtifactSets({ repositories, parentDir });
  const target = await createTestArtifactSets({ repositories, parentDir });

  const pageBytes = 4096;

  // data in the first and the third page, a hole between them and a hole at the end
  const memory = {
    sizeBytes: pageBytes * 1024,
    extents: [
      { offset: 0, bytes: new Uint8Array(pageBytes).fill(7) },
      { offset: pageBytes * 2, bytes: new Uint8Array(pageBytes).fill(9) },
    ],
  };

  const sleep = await source.createSleep(
    'imp-a',
    { vmstate: 'the vm state', mem: memory },
    { scope: { imp: 'imp-a' }, name: 'sleep' },
  );

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [sleep.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetchedSet = await target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  const [fetched] = fetchedSet.artifacts;

  invariant(fetched, 'the fetch returned the sleep');

  const sourceMemory = statSync(join(buildArtifactsDir(source.dataDir), sleep.id, 'mem'));
  const targetMemory = statSync(join(buildArtifactsDir(target.dataDir), sleep.id, 'mem'));
  const targetVmstate = statSync(join(buildArtifactsDir(target.dataDir), sleep.id, 'vmstate'));

  const sourceDigest = await source.db
    .selectFrom('artifacts')
    .select('digest')
    .where('id', '=', sleep.id)
    .executeTakeFirstOrThrow();

  const sourceBytes = readFileSync(join(buildArtifactsDir(source.dataDir), sleep.id, 'mem'));
  const targetBytes = readFileSync(join(buildArtifactsDir(target.dataDir), sleep.id, 'mem'));

  expect({
    id: fetched.id,
    digest: fetched.digest,
    parts: fetched.parts,
    vmstate: target.readStoredFile(sleep.id, 'vmstate'),
    memoryBytes: Buffer.compare(targetBytes, sourceBytes),
    sourceHasHoles: sourceMemory.blocks * 512 < sourceMemory.size,
    memorySize: targetMemory.size,
    hasHoles: targetMemory.blocks * 512 < targetMemory.size,
    recordedBytes: fetched.sizeBytes,
  }).toStrictEqual({
    id: sleep.id,
    digest: sourceDigest.digest,
    parts: ['vmstate', 'mem'],
    vmstate: 'the vm state',
    memoryBytes: 0,
    sourceHasHoles: true,
    memorySize: memory.sizeBytes,
    hasHoles: true,
    recordedBytes: (targetMemory.blocks + targetVmstate.blocks) * 512,
  });
});

test('it fetches the disk of an image into a file with holes where the source has zeros', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', `data${'\0'.repeat(1024 * 1024)}`);

  await ctx.publish([image.id]);
  await ctx.target.sets.fetchSet(ctx.request);

  const stored = statSync(join(buildArtifactsDir(ctx.target.dataDir), image.id, 'disk.ext4'));

  expect({ size: stored.size, hasHoles: stored.blocks * 512 < stored.size }).toStrictEqual({
    size: 4 + 1024 * 1024,
    hasHoles: true,
  });
});

test('it reads the params that an older impd stored for a registry fetch', async () => {
  const ctx = await setupTest();

  const [, fetch] = ctx.target.sets.definitions;

  const parsed = fetch?.parseParams({
    requestId: 'request-1',
    name: 'set-1',
    repositoryKind: 'registry',
    holder: 'pin:fetched',
    tags: 'keep',
  });

  expect(parsed).toStrictEqual({
    requestId: 'request-1',
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
    maxBytes: null,
    roomBytes: null,
    stream: null,
    history: null,
    indexDigest: null,
  });
});

test('it keeps the peer, its issuer, its ticket ID, its stream, its history and its index, never the secret, in the stored params of a fetch', async () => {
  const ctx = await setupTest();

  const [, fetch] = ctx.target.sets.definitions;

  const stored = {
    requestId: 'request-1',
    name: 'move/t1',
    repository: { kind: 'peer', url: 'http://100.64.0.2:3000', issuer: 'host:abc', ticketId: 't1' },
    holder: 'set:move/t1',
    tags: 'drop',
    maxBytes: 1024,
    roomBytes: 512,
    stream: { quotaBytes: 2048, diskBytes: 4096 },
    history: { layers: 3, maxBytes: 3 * 1024 ** 2 },
    indexDigest: 'sha256:aa',
  } as const;

  expect(fetch?.parseParams(stored)).toStrictEqual(stored);
});
